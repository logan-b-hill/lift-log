// Lift Log rest-timer push. Stores only a push subscription and a timer end time,
// fires one Web Push when the time is up, then forgets the time.
// VAPID keys are made by the Worker itself on first use and kept in a Durable Object, so no secrets are needed.
import { DurableObject } from "cloudflare:workers";

const ORIGINS = ["https://logan-b-hill.github.io"];
const PUSH_HOSTS = [/\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /\.googleapis\.com$/, /\.mozilla\.com$/, /\.notify\.windows\.com$/];
const SUBJECT = "https://logan-b-hill.github.io/lift-log/";
const MAX_REST = 30 * 60 * 1000;

const enc = new TextEncoder();
const b64u = {
  enc(buf) { let s = ""; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); },
  dec(str) { str = str.replace(/-/g, "+").replace(/_/g, "/"); while (str.length % 4) str += "="; const s = atob(str); const out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; }
};
const cat = (...a) => { const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let o = 0; for (const x of a) { out.set(x, o); o += x.length; } return out; };

function cors(req) {
  const o = req.headers.get("Origin");
  return { "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0], "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400", "Vary": "Origin" };
}
const json = (req, body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...cors(req) } });

function validSub(s) {
  try {
    if (!s || typeof s.endpoint !== "string" || !s.keys || !s.keys.p256dh || !s.keys.auth) return false;
    const u = new URL(s.endpoint);
    return u.protocol === "https:" && PUSH_HOSTS.some(r => r.test(u.hostname)) && b64u.dec(s.keys.p256dh).length === 65 && b64u.dec(s.keys.auth).length === 16;
  } catch { return false; }
}

async function idFor(env, endpoint) {
  const h = await crypto.subtle.digest("SHA-256", enc.encode(endpoint));
  return env.TIMERS.idFromName(b64u.enc(h));
}

// Small rolling log of timings and push results (no subscriptions, no labels) to debug late alerts.
function logStub(env) { return env.TIMERS.get(env.TIMERS.idFromName("__log__")); }

async function getKeys(env) {
  return env.TIMERS.get(env.TIMERS.idFromName("__vapid_keys__")).keys();
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path === "/log") return json(req, { ok: true, events: await logStub(env).events() });
    if (req.method === "GET" && (path === "/" || path === "/vapid")) return json(req, { ok: true, key: (await getKeys(env)).pub });
    if (req.method !== "POST") return json(req, { error: "not found" }, 404);
    const o = req.headers.get("Origin");
    if (o && !ORIGINS.includes(o)) return json(req, { error: "origin" }, 403);
    let body; try { body = await req.json(); } catch { return json(req, { error: "bad json" }, 400); }
    const sub = body && body.sub;
    if (!validSub(sub)) return json(req, { error: "bad subscription" }, 400);
    const stub = env.TIMERS.get(await idFor(env, sub.endpoint));
    const clean = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
    // "at" is when the phone made the change; an older change that arrives late is ignored.
    const at = Number.isFinite(Number(body.at)) ? Number(body.at) : Date.now();
    if (path === "/schedule") {
      const end = Number(body.end);
      if (!Number.isFinite(end) || end < Date.now() - 5000 || end > Date.now() + MAX_REST) return json(req, { error: "bad end" }, 400);
      const applied = await stub.schedule(clean, end, at);
      await logStub(env).add({ ev: "schedule", id: stub.id.toString().slice(0, 6), lead: end - Date.now(), applied, beacon: !req.headers.get("Content-Type")?.includes("json") });
      return json(req, { ok: true, end, applied });
    }
    if (path === "/cancel") { const applied = await stub.cancel(at); await logStub(env).add({ ev: "cancel", id: stub.id.toString().slice(0, 6), applied }); return json(req, { ok: true, applied }); }
    if (path === "/test") { await stub.schedule(clean, Date.now() + 3000, Date.now()); return json(req, { ok: true }); }
    if (path === "/status") { const s = await stub.status(); return json(req, { ok: true, ...s }); }
    return json(req, { error: "not found" }, 404);
  }
};

export class Timer extends DurableObject {
  async keys() {
    let k = await this.ctx.storage.get("vapid");
    if (!k) {
      const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
      k = { pub: b64u.enc(cat(new Uint8Array([4]), b64u.dec(jwk.x), b64u.dec(jwk.y))), priv: jwk.d };
      await this.ctx.storage.put("vapid", k);
    }
    return k;
  }
  async schedule(sub, end, at) {
    const last = (await this.ctx.storage.get("at")) || 0;
    if (at < last) return false;
    await this.ctx.storage.put({ sub, end, at });
    await this.ctx.storage.setAlarm(Math.max(end, Date.now()));
    return true;
  }
  async cancel(at) {
    const last = (await this.ctx.storage.get("at")) || 0;
    if (at < last) return false;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.delete(["sub", "end"]);
    await this.ctx.storage.put("at", at);
    return true;
  }
  async add(e) {
    const list = (await this.ctx.storage.get("events")) || [];
    list.push({ t: new Date().toISOString(), ...e });
    await this.ctx.storage.put("events", list.slice(-80));
  }
  async events() { return (await this.ctx.storage.get("events")) || []; }
  async status() {
    return { pending: !!(await this.ctx.storage.get("end")), last: (await this.ctx.storage.get("last")) || null };
  }
  async alarm() {
    const sub = await this.ctx.storage.get("sub");
    const end = await this.ctx.storage.get("end");
    if (!sub) return;
    // A rest alert more than 2 minutes late is no use; drop it.
    const lg = (e) => logStub(this.env).add({ id: this.ctx.id.toString().slice(0, 6), late: end ? Date.now() - end : null, ...e }).catch(() => {});
    if (end && Date.now() - end > 120000) { await this.ctx.storage.delete(["sub", "end"]); await this.ctx.storage.put("last", { status: "late", at: Date.now() }); await lg({ ev: "dropped-late" }); return; }
    let status;
    try { status = (await sendPush(await getKeys(this.env), sub, JSON.stringify({ t: "rest", end }))).status; }
    catch (e) { status = "network"; }
    await this.ctx.storage.put("last", { status, at: Date.now() });
    await lg({ ev: "push", status });
    // Keep the timer until the push lands, so a retry still has it. Network, rate-limit or server errors retry.
    if (status === "network" || status === 429 || status >= 500) {
      await this.ctx.storage.setAlarm(Date.now() + 2000);
      return;
    }
    await this.ctx.storage.delete(["sub", "end"]);
  }
}

// ---------- Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID) ----------
export async function vapidAuth(keys, endpoint) {
  const pub = b64u.dec(keys.pub);
  const key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: b64u.enc(pub.slice(1, 33)), y: b64u.enc(pub.slice(33, 65)), d: keys.priv, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const aud = new URL(endpoint).origin;
  const head = b64u.enc(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u.enc(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SUBJECT })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(head + "." + claims));
  return `vapid t=${head}.${claims}.${b64u.enc(sig)}, k=${keys.pub}`;
}

async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}

export async function encrypt(sub, text) {
  const uaPub = b64u.dec(sub.keys.p256dh), authSecret = b64u.dec(sub.keys.auth);
  const as = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, cat(enc.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

export async function sendPush(keys, sub, text) {
  const body = await encrypt(sub, text);
  return fetch(sub.endpoint, {
    method: "POST",
    headers: { "Authorization": await vapidAuth(keys, sub.endpoint), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", "TTL": "120", "Urgency": "high" },
    body
  });
}
