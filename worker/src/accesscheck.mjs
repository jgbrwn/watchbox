// Cloudflare Access "external evaluation" for the /me app: at sign-in, Access asks this Worker whether the email may
// in, so Access itself admits only people on the Users list (invited or active, not turned off) instead of any
// verified email. https://developers.cloudflare.com/cloudflare-one/policies/access/external-evaluation/
//   POST /access-check        {token}: Access's signed token (identity.email, nonce) -> {token}: our signed answer
//   GET  /access-check/keys   our public key (JWKS), for the policy's Keys URL
// The signing key is made on first use and kept in kv 'access_check_key'.
import { verifyEvaluationToken } from './access.mjs';

const KEY = 'access_check_key';
const b64u = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const enc = o => b64u(new TextEncoder().encode(JSON.stringify(o)));
const json = (d, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

async function keyset(db) {
  let row = await db.prepare('SELECT value FROM kv WHERE key = ?').bind(KEY).first();
  if (!row) {
    const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
    const pub = await crypto.subtle.exportKey('jwk', pair.publicKey), priv = await crypto.subtle.exportKey('jwk', pair.privateKey);
    const kid = b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pub.n))).slice(0, 16);
    await db.prepare('INSERT OR IGNORE INTO kv(key, value) VALUES (?, ?)').bind(KEY, JSON.stringify({ kid, public: pub, private: priv })).run();
    row = await db.prepare('SELECT value FROM kv WHERE key = ?').bind(KEY).first();   // two first requests at once: one key wins
  }
  return JSON.parse(row.value);
}

/** May this email into /me? Anyone on the Users list who isn't turned off (an expired invite still gets in to be told so). */
export async function guestAllowed(db, email) {
  if (!email || !String(email).includes('@')) return false;
  return !!(await db.prepare('SELECT 1 FROM users WHERE email = ? COLLATE NOCASE AND disabled = 0').bind(String(email)).first());
}

export async function handleAccessCheck(request, env, { fetcher } = {}) {
  const ks = await keyset(env.DB);
  if (new URL(request.url).pathname.endsWith('/keys'))
    return json({ keys: [{ kty: ks.public.kty, n: ks.public.n, e: ks.public.e, kid: ks.kid, alg: 'RS256', use: 'sig' }] });
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);
  const now = Math.floor(Date.now() / 1000);
  let claims;
  try { claims = await verifyEvaluationToken((await request.json().catch(() => ({}))).token, env, fetcher ? { fetcher } : {}); }
  catch (e) { console.log('access-check: rejected token:', e.message); return json({ error: 'bad token' }, 403); }
  const email = claims.identity?.email || claims.email;
  const ok = await guestAllowed(env.DB, email);
  if (!ok) console.log('access-check: not on the Users list; claim keys', Object.keys(claims).join(','), 'identity keys', Object.keys(claims.identity || {}).join(','));
  const payload = enc({ success: ok, nonce: claims.nonce, iat: now, exp: now + 60 });
  const head = enc({ alg: 'RS256', kid: ks.kid, typ: 'JWT' });
  const key = await crypto.subtle.importKey('jwk', ks.private, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(head + '.' + payload));
  return json({ token: head + '.' + payload + '.' + b64u(sig) });
}
