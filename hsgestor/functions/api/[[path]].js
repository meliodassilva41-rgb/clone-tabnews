// HSgestor · servidor (Cloudflare Pages Functions)
// Guarda a chave da Asaas longe do navegador, cria cobranças Pix, recebe o aviso de pagamento
// e guarda os dados do gestor para abrir igual no celular e no computador.
//
// Variáveis no Cloudflare (Settings → Variables and Secrets):
//   ASAAS_API_KEY   chave da Asaas (secreta)
//   ASAAS_ENV       "sandbox" (teste) ou "production"
//   ADMIN_PASSWORD  senha para entrar no HSgestor (secreta)
//   SESSION_SECRET  texto aleatório longo (secreto)
//   WEBHOOK_TOKEN   texto aleatório de 32+ caracteres (secreto)
//   PIX_DESTINO     sua chave Pix no banco principal (para onde o dinheiro vai)
//   REPASSE_AUTO    "sim" para mandar cada pagamento recebido para o PIX_DESTINO
// Ligação KV: HSG

const J = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
const enc = new TextEncoder();

async function hmac(secret, msg) {
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function safeEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function makeToken(env) {
  const exp = String(Date.now() + 30 * 24 * 3600e3);
  return exp + "." + (await hmac(env.SESSION_SECRET, exp));
}
async function authed(env, req) {
  const t = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const [p, s] = t.split(".");
  if (!p || !s || !(Number(p) > Date.now())) return false;
  return safeEq(s, await hmac(env.SESSION_SECRET, p));
}

/* ---------- Asaas ---------- */
const isProd = (env) => env.ASAAS_ENV === "production";
const base = (env) => env.ASAAS_BASE || (isProd(env) ? "https://api.asaas.com/v3" : "https://api-sandbox.asaas.com/v3");
async function asaas(env, method, path, body) {
  const r = await fetch(base(env) + path, {
    method,
    headers: { access_token: env.ASAAS_API_KEY, "User-Agent": "HSgestor/1.0", ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const txt = await r.text();
  let data = {};
  try { data = txt ? JSON.parse(txt) : {}; } catch { data = {}; }
  if (!r.ok) {
    const e = new Error((data.errors && data.errors[0] && data.errors[0].description) || `A Asaas respondeu com erro ${r.status}.`);
    e.status = r.status;
    throw e;
  }
  return data;
}
const ST_MAP = { PENDING: "pend", AWAITING_RISK_ANALYSIS: "pend", OVERDUE: "venc", RECEIVED: "pago", CONFIRMED: "pago", RECEIVED_IN_CASH: "pago", DUNNING_RECEIVED: "pago", REFUNDED: "estorno", REFUND_REQUESTED: "estorno", REFUND_IN_PROGRESS: "estorno", CHARGEBACK_REQUESTED: "estorno", CHARGEBACK_DISPUTE: "estorno", AWAITING_CHARGEBACK_REVERSAL: "estorno" };
const brToday = (plus = 0) => new Date(Date.now() - 3 * 3600e3 + plus * 86400e3).toISOString().slice(0, 10);

/* ---------- cobranças no KV: resumo em metadata (lista rápida), QR no valor ---------- */
async function saveChg(env, meta, full) {
  const key = "chg:" + meta.id;
  if (!full) full = (await env.HSG.get(key, "json")) || {};
  await env.HSG.put(key, JSON.stringify(full), { metadata: meta });
}
async function listChg(env) {
  const out = [];
  let cursor;
  do {
    const r = await env.HSG.list({ prefix: "chg:", cursor });
    r.keys.forEach((k) => k.metadata && out.push(k.metadata));
    cursor = r.list_complete ? null : r.cursor;
  } while (cursor);
  return out.sort((a, b) => (b.t || 0) - (a.t || 0));
}
async function applyStatus(env, meta, payment) {
  const st = payment.deleted ? "cancel" : ST_MAP[payment.status] || meta.st;
  if (st === meta.st) return meta;
  let next = { ...meta, st, ...(st === "pago" ? { pagoEm: payment.paymentDate || payment.clientPaymentDate || brToday() } : {}) };
  await saveChg(env, next);
  if (st === "pago" && repasseAuto(env)) {
    const r = await repasse(env, payment.netValue || meta.v, "HSgestor " + meta.id);
    next = { ...next, rep: r.ok ? "ok" : "erro", ...(r.ok ? { repV: r.valor } : { repErr: r.erro }) };
    await saveChg(env, next);
  }
  return next;
}

/* ---------- repasse: Pix da Asaas para a chave fixa do banco principal ---------- */
// O destino só existe na variável PIX_DESTINO do Cloudflare: ninguém muda pelo app.
function destino(env) {
  const k = String(env.PIX_DESTINO || "").trim();
  if (!k) return null;
  const d = k.replace(/\D/g, "");
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(k)) return { key: k.toLowerCase(), type: "EVP" };
  if (k.includes("@")) return { key: k.toLowerCase(), type: "EMAIL" };
  if (k.startsWith("+")) return { key: "+" + d, type: "PHONE" };
  if (d.length === 11 && /^[\d.\-\s]+$/.test(k)) return { key: d, type: "CPF" };
  if (d.length === 14 && /^[\d.\-/\s]+$/.test(k)) return { key: d, type: "CNPJ" };
  return null;
}
const repasseAuto = (env) => /^(sim|s|true|1|on)$/i.test(String(env.REPASSE_AUTO || "").trim()) && !!destino(env);
const mask = (d) => (d.type === "CPF" ? "CPF ***." + d.key.slice(3, 6) + "." + d.key.slice(6, 9) + "-**" : d.type === "PHONE" ? "celular ****" + d.key.slice(-4) : d.type === "EMAIL" ? "e-mail " + d.key.replace(/^(.).*@/, "$1***@") : d.type + " ****" + d.key.slice(-4));
async function repasse(env, quanto, desc) {
  const d = destino(env);
  if (!d) return { ok: false, erro: "PIX_DESTINO não configurado ou inválido." };
  try {
    const saldo = Number((await asaas(env, "GET", "/finance/balance")).balance) || 0;
    const valor = Math.floor(Math.min(quanto == null ? saldo : Number(quanto), saldo) * 100) / 100;
    if (!(valor > 0)) return { ok: false, erro: "Sem saldo disponível na Asaas." };
    const t = await asaas(env, "POST", "/transfers", { value: valor, operationType: "PIX", pixAddressKey: d.key, pixAddressKeyType: d.type, description: desc });
    await env.HSG.put("rep:" + Date.now(), JSON.stringify({ valor, id: t.id, st: t.status, desc }), { expirationTtl: 90 * 86400 });
    return { ok: true, valor, id: t.id };
  } catch (e) {
    return { ok: false, erro: e.message || "Falha ao transferir." };
  }
}

/* ---------- rotas ---------- */
export async function onRequest({ request, env, params }) {
  const path = [].concat(params.path || []).join("/").replace(/\/+$/, "");
  const method = request.method;
  try {
    if (!env.HSG || !env.SESSION_SECRET || !env.ADMIN_PASSWORD) return J({ erro: "Servidor sem configuração: falta KV HSG, SESSION_SECRET ou ADMIN_PASSWORD." }, 500);

    // Aviso de pagamento da Asaas (não usa a senha do app, usa o token do webhook)
    if (path === "webhook" && method === "POST") {
      if (!env.WEBHOOK_TOKEN || !safeEq(request.headers.get("asaas-access-token") || "", env.WEBHOOK_TOKEN)) return J({ erro: "não autorizado" }, 401);
      const ev = await request.json().catch(() => ({}));
      const p = ev && ev.payment;
      if (p && p.id) {
        const meta = (await env.HSG.getWithMetadata("chg:" + p.id)).metadata;
        if (meta) await applyStatus(env, meta, ev.event === "PAYMENT_DELETED" ? { deleted: true } : p);
      }
      return J({ ok: true });
    }

    if (path === "login" && method === "POST") {
      const ip = request.headers.get("cf-connecting-ip") || "x";
      const fails = Number(await env.HSG.get("fail:" + ip)) || 0;
      if (fails >= 8) return J({ erro: "Muitas tentativas. Espere 15 minutos." }, 429);
      const { senha } = await request.json().catch(() => ({}));
      if (!safeEq(String(senha || ""), env.ADMIN_PASSWORD)) {
        await env.HSG.put("fail:" + ip, String(fails + 1), { expirationTtl: 900 });
        await new Promise((r) => setTimeout(r, 600));
        return J({ erro: "Senha incorreta." }, 401);
      }
      return J({ token: await makeToken(env) });
    }

    if (!(await authed(env, request))) return J({ erro: "Entre com sua senha." }, 401);
    const asaasOk = !!env.ASAAS_API_KEY;

    if (path === "status" && method === "GET") {
      let saldo = null, erro = null;
      if (asaasOk) { try { saldo = (await asaas(env, "GET", "/finance/balance")).balance; } catch (e) { erro = e.message; } }
      const d = destino(env);
      return J({ ok: true, asaas: asaasOk, ambiente: isProd(env) ? "producao" : "teste", saldo, erro, repasse: { auto: repasseAuto(env), destino: d ? mask(d) : null } });
    }

    // Dados do gestor (lançamentos, metas...) para abrir em qualquer aparelho
    if (path === "dados" && method === "GET") {
      const docs = {};
      const r = await env.HSG.list({ prefix: "doc:" });
      await Promise.all(r.keys.map(async (k) => { docs[k.name.slice(4)] = await env.HSG.get(k.name, "json"); }));
      return J({ docs });
    }
    const md = path.match(/^dados\/([A-Za-z0-9_-]{1,40})$/);
    if (md && method === "PUT") {
      const txt = await request.text();
      if (txt.length > 200000) return J({ erro: "Documento grande demais." }, 413);
      const body = JSON.parse(txt);
      if (!body || typeof body !== "object" || Array.isArray(body)) return J({ erro: "Formato inválido." }, 400);
      await env.HSG.put("doc:" + md[1], JSON.stringify(body));
      return J({ ok: true });
    }

    if (!asaasOk) return J({ erro: "Falta configurar a chave da Asaas no Cloudflare." }, 503);

    if (path === "cobrancas" && method === "GET") {
      let list = await listChg(env);
      const abertas = list.filter((c) => c.st === "pend" || c.st === "venc").slice(0, 8);
      await Promise.all(abertas.map(async (c) => {
        try { const p = await asaas(env, "GET", "/payments/" + c.id); const n = await applyStatus(env, c, p); Object.assign(c, n); }
        catch (e) { if (e.status === 404) Object.assign(c, await applyStatus(env, c, { deleted: true })); }
      }));
      return J({ list });
    }

    if (path === "cobrancas" && method === "POST") {
      const b = await request.json().catch(() => ({}));
      const nome = String(b.nome || "").trim().slice(0, 60), doc = String(b.cpfCnpj || "").replace(/\D/g, ""), valor = Math.round(Number(b.valor) * 100) / 100;
      const desc = String(b.descricao || "").trim().slice(0, 120), whats = String(b.whats || "").replace(/\D/g, "").slice(0, 13);
      if (!nome || !(valor > 0) || !(doc.length === 11 || doc.length === 14)) return J({ erro: "Preencha nome, CPF/CNPJ do cliente e um valor." }, 400);
      const found = await asaas(env, "GET", "/customers?cpfCnpj=" + doc + "&limit=1");
      const customer = (found.data && found.data[0] && found.data[0].id) || (await asaas(env, "POST", "/customers", { name: nome, cpfCnpj: doc, ...(whats ? { mobilePhone: whats.slice(-11) } : {}), notificationDisabled: true })).id;
      const pay = await asaas(env, "POST", "/payments", { customer, billingType: "PIX", value: valor, dueDate: brToday(3), description: desc || `Cobrança para ${nome}`, externalReference: "hsgestor" });
      const qr = await asaas(env, "GET", "/payments/" + pay.id + "/pixQrCode");
      const meta = { id: pay.id, n: nome, d: desc, v: valor, w: whats, st: ST_MAP[pay.status] || "pend", criado: brToday(), venc: pay.dueDate, t: Date.now() };
      await saveChg(env, meta, { payload: qr.payload, img: qr.encodedImage, url: pay.invoiceUrl, exp: qr.expirationDate });
      return J({ ...meta, payload: qr.payload, img: qr.encodedImage, url: pay.invoiceUrl });
    }

    const mc = path.match(/^cobrancas\/([A-Za-z0-9_-]{1,64})(?:\/(cancelar|simular))?$/);
    if (mc) {
      const r = await env.HSG.getWithMetadata("chg:" + mc[1], "json");
      if (!r.metadata) return J({ erro: "Cobrança não encontrada." }, 404);
      if (!mc[2] && method === "GET") return J({ ...r.metadata, ...(r.value || {}) });
      if (mc[2] === "cancelar" && method === "POST") {
        try { await asaas(env, "DELETE", "/payments/" + mc[1]); } catch (e) { if (e.status !== 404) throw e; }
        return J(await applyStatus(env, r.metadata, { deleted: true }));
      }
      if (mc[2] === "simular" && method === "POST") {
        if (isProd(env)) return J({ erro: "Simulação só existe no ambiente de teste." }, 400);
        const p = await asaas(env, "POST", "/sandbox/payment/" + mc[1] + "/confirm");
        return J(await applyStatus(env, r.metadata, p));
      }
    }

    // Manda todo o saldo da Asaas para o banco principal (sempre para a chave fixa PIX_DESTINO)
    if (path === "repasse" && method === "POST") {
      const r = await repasse(env, null, "HSgestor saldo");
      return r.ok ? J(r) : J({ erro: r.erro }, 400);
    }

    if (path === "webhook/ativar" && method === "POST") {
      if (!env.WEBHOOK_TOKEN || env.WEBHOOK_TOKEN.length < 32) return J({ erro: "Falta o WEBHOOK_TOKEN (32+ caracteres) no Cloudflare." }, 400);
      const url = new URL(request.url).origin + "/api/webhook";
      let { email } = await request.json().catch(() => ({}));
      // A Asaas de produção exige um e-mail para avisar se o webhook falhar: usa o da própria conta.
      if (!email) email = env.WEBHOOK_EMAIL;
      if (!email) {
        const info = await asaas(env, "GET", "/myAccount/commercialInfo").catch(() => null);
        email = info && info.email;
      }
      if (!email) return J({ erro: "A Asaas pede um e-mail: crie a variável WEBHOOK_EMAIL no Cloudflare com o seu e-mail e implante de novo." }, 400);
      await asaas(env, "POST", "/webhooks", { name: "HSgestor", url, ...(email ? { email } : {}), enabled: true, interrupted: false, apiVersion: 3, authToken: env.WEBHOOK_TOKEN, sendType: "SEQUENTIALLY", events: ["PAYMENT_RECEIVED", "PAYMENT_CONFIRMED", "PAYMENT_OVERDUE", "PAYMENT_DELETED", "PAYMENT_REFUNDED"] });
      return J({ ok: true, url });
    }

    return J({ erro: `Rota não encontrada: ${method} /api/${path}` }, 404);
  } catch (e) {
    return J({ erro: e.message || "Erro no servidor." }, e.status && e.status < 500 ? 400 : 502);
  }
}
