// Access external evaluation for /me: only emails on the Users list (not turned off) are let in by Access itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { openLocalDb } from '../tools/local-db.mjs';
import { handleAccessCheck } from '../src/accesscheck.mjs';

const MIG = new URL('../migrations/', import.meta.url).pathname;
const ISS = 'https://test-team.cloudflareaccess.com';
const b64u = b => Buffer.from(b).toString('base64url');
const dec = s => JSON.parse(Buffer.from(s, 'base64url').toString());

test('external evaluation: users (invited or active) yes, turned off or unknown no, forged tokens refused', async () => {
  const d = openLocalDb(':memory:', { migrations: readdirSync(MIG).sort().map(f => MIG + f) });
  const add = (id, email, disabled = 0, pw = 'x') => d.raw.prepare('INSERT INTO users(id,username,password_hash,created_at,email,disabled) VALUES (?,?,?,0,?,?)').run(id, id, pw, email, disabled);
  add('a', 'Guest@Example.com'); add('b', 'off@example.com', 1); add('c', 'new@example.com', 0, '!');
  const team = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', team.publicKey)), kid: 't1', alg: 'RS256' };
  const fetcher = async u => { assert.equal(String(u), ISS + '/cdn-cgi/access/certs'); return new Response(JSON.stringify({ keys: [jwk] })); };
  const sign = async (claims, key = team.privateKey, kid = 't1') => {
    const s = b64u(JSON.stringify({ alg: 'RS256', kid })) + '.' + b64u(JSON.stringify(claims));
    return s + '.' + b64u(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(s))));
  };
  const env = { DB: d, ACCESS_TEAM_DOMAIN: ISS };
  const now = Math.floor(Date.now() / 1000);
  const ask = async token => handleAccessCheck(new Request('https://w.example/access-check', { method: 'POST', body: JSON.stringify({ token }) }), env, { fetcher });
  const keys = await (await handleAccessCheck(new Request('https://w.example/access-check/keys'), env)).json();
  assert.equal(keys.keys.length, 1); assert.equal(keys.keys[0].alg, 'RS256'); assert.equal(keys.keys[0].d, undefined, 'no private parts');
  const ours = await crypto.subtle.importKey('jwk', keys.keys[0], { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const answer = async email => {
    const r = await ask(await sign({ iss: ISS, exp: now + 60, nonce: 'n-' + email, identity: { email } }));
    assert.equal(r.status, 200);
    const [h, p, s] = (await r.json()).token.split('.');
    assert.equal(dec(h).kid, keys.keys[0].kid);
    assert.ok(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', ours, Buffer.from(s, 'base64url'), new TextEncoder().encode(h + '.' + p)), 'signed with the published key');
    const c = dec(p);
    assert.equal(c.nonce, 'n-' + email); assert.ok(c.exp > c.iat);
    return c.success;
  };
  assert.equal(await answer('guest@example.com'), true, 'email case does not matter');
  assert.equal(await answer('new@example.com'), true, 'invited, has not set a password yet');
  assert.equal(await answer('off@example.com'), false, 'turned off');
  assert.equal(await answer('stranger@example.com'), false);
  const other = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign']);
  assert.equal((await ask(await sign({ iss: ISS, exp: now + 60, nonce: 'x', identity: { email: 'guest@example.com' } }, other.privateKey))).status, 403, 'not signed by the team');
  assert.equal((await ask(await sign({ iss: ISS, exp: now - 120, nonce: 'x', identity: { email: 'guest@example.com' } }))).status, 403, 'expired');
  assert.equal((await ask(await sign({ iss: 'https://evil.cloudflareaccess.com', exp: now + 60, nonce: 'x', identity: { email: 'guest@example.com' } }))).status, 403, 'other team');
  assert.equal((await ask('junk')).status, 403);
  // The key stays the same across calls.
  assert.deepEqual(await (await handleAccessCheck(new Request('https://w.example/access-check/keys'), env)).json(), keys);
});
