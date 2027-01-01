// node --test src/auth.test.mjs (no packages needed: the two libraries are stood in for below)
// The cloud (Supabase) login must never outlive, or belong to someone other than, the BM login.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const SB = 'sb-test-auth-token';
const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k),
  key: i => [...store.keys()][i] ?? null, get length() { return store.size; },
};
// Like supabase-js: a sign-in that fails leaves the stored session alone; so does a sign-out with no signal.
globalThis.fakeAuth = { signInFails: false, offline: false,
  async signInWithIdToken({ token }) { if (this.signInThrows) throw new Error('boom'); if (this.signInFails) return { error: new Error('database away') }; store.set(SB, token); return { error: null }; },
  async signOut() { if (this.offline) return { error: new Error('no signal') }; store.delete(SB); return { error: null }; } };
const stand = { '@supabase/supabase-js': 'export const createClient = () => ({ auth: globalThis.fakeAuth });',
  '@simplewebauthn/browser': 'export const startRegistration = 0, startAuthentication = 0;' };
registerHooks({
  resolve: (s, c, next) => (stand[s] ? { url: `data:text/javascript,${encodeURIComponent(stand[s])}`, shortCircuit: true }
    : next(s.startsWith('./') && !/\.m?js$/.test(s) ? `${s}.js` : s, c)),
});

const jwt = (sub, secs = 900) => `h.${Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + secs })).toString('base64url')}.s`;
let idp;   // path -> { status, body } | 'offline'
globalThis.fetch = async url => {
  const a = idp[new URL(url).pathname];
  if (!a || a === 'offline') throw new TypeError('no signal');
  return { ok: a.status < 300, status: a.status, json: async () => a.body };
};
const config = await import('./config.js');
const auth = await import('./auth.js');
const set = over => config.configureBm({ app: 'wanbung', idpUrl: 'https://idp.example', supabaseUrl: 'https://db.example', supabaseKey: 'k', mode: 'bridge', idleTimeoutMs: 0, requireDbSession: false, ...over });
const login = (sub, secs) => { idp['/auth/verify-otp'] = { status: 200, body: { access_token: jwt(sub, secs), refresh_token: 'R-' + sub, user_id: sub } }; return auth.verifyOtp('+67570000001', '123456'); };
const settled = () => new Promise(r => setTimeout(r, 20));

beforeEach(async () => { idp = { '/auth/logout': { status: 200, body: {} } }; Object.assign(fakeAuth, { signInFails: false, signInThrows: false, offline: false }); set(); auth.logout(); await settled(); store.clear(); });

test('a renewal BM ID refuses ends the cloud login too, with or without a signal', async () => {
  for (const offline of [false, true]) {
    fakeAuth.offline = false; await login('usr_A', 30); assert.ok(store.get(SB));
    fakeAuth.offline = offline;
    idp['/auth/refresh'] = { status: 401, body: { error: 'revoked' } };
    assert.equal(await auth.getToken(), null);
    await settled();
    assert.equal(store.has(SB), false, `cloud login gone (offline: ${offline})`);
    assert.equal(auth.currentClaims(), null);
  }
});

test('a renewal that could not be made (no signal) keeps both logins', async () => {
  await login('usr_A', 30);
  idp['/auth/refresh'] = 'offline';
  await auth.getToken(); await settled();
  assert.ok(store.has(SB));
  assert.equal(auth.currentClaims().sub, 'usr_A');
});

test("redirect mode: the app's own Supabase login is left alone when a BM renewal is refused", async () => {
  set({ mode: 'redirect' });
  store.set(SB, 'own-session'); auth.adoptBmTokens(jwt('usr_A', 30), 'R');
  idp['/auth/refresh'] = { status: 401, body: {} };
  await auth.getToken(); await settled();
  assert.equal(store.get(SB), 'own-session');
});

test("when the cloud sign-in fails, the last person's cloud login is not left for the new person", async () => {
  await login('usr_A'); fakeAuth.signInFails = true; fakeAuth.offline = true;
  const r = await login('usr_B');
  assert.equal(r.ok, true, 'apps that did not ask for more still sign in to BM');
  assert.equal(store.has(SB), false);
});

test('requireDbSession: a failed cloud sign-in is a failed sign-in, and nobody is left signed in', async () => {
  set({ requireDbSession: true });
  await login('usr_A'); fakeAuth.signInFails = true;
  await assert.rejects(login('usr_B'), /try again/i);
  assert.equal(auth.currentClaims(), null);
  assert.equal(store.has(SB), false);
  assert.equal(store.has('wanbung_bm_auth'), false);
  fakeAuth.signInFails = false;
  assert.equal((await login('usr_B')).ok, true);
  assert.equal(JSON.parse(store.get('wanbung_bm_auth')).refresh, 'R-usr_B');
});

test('logout with no signal ends both logins', async () => {
  await login('usr_A'); fakeAuth.offline = true;
  auth.logout(); await settled();
  assert.equal(store.size - (store.has('bm_device_key') ? 1 : 0), 0, [...store.keys()].join());
});

// ── No login before the Authenticator code (BM ID 1.28.0 answers with a ticket in place of a login) ──
const ticket = () => { idp['/auth/login-email'] = { status: 200, body: { mfa_required: true, mfa_token: 'mfa_T', expires_in: 300 } }; return auth.loginEmail('a@example.com', 'pw'); };

test('a password that still needs the code signs nobody in; the right code then signs in to both', async () => {
  const r = await ticket();
  assert.deepEqual([r.ok, r.mfa_required, r.error], [false, true, 'mfa_required']);
  assert.equal(await auth.getToken(), null);
  assert.equal([...store.values()].join().includes('mfa_T'), false, 'the ticket is never saved');
  let bearer; const real = globalThis.fetch;
  globalThis.fetch = (u, i) => { bearer = i.headers.authorization; return real(u); };
  try {
    idp['/mfa/totp/verify'] = { status: 401, body: { error: 'bad_totp_code' } };
    assert.deepEqual(await auth.verifyTotp('000000'), { ok: false, badCode: true });
    idp['/mfa/totp/verify'] = { status: 200, body: { access_token: jwt('usr_M'), refresh_token: 'R-M' } };
    assert.deepEqual(await auth.verifyTotp('123456'), { ok: true });
  } finally { globalThis.fetch = real; }
  assert.equal(bearer, 'Bearer mfa_T');
  assert.equal(auth.currentClaims().sub, 'usr_M');
  assert.equal(store.get(SB), auth.currentClaims() && await auth.getToken(), 'the database login is made from the full login');
});

test('a ticket that ran out says so, instead of "wrong code"', async () => {
  await ticket();
  idp['/mfa/totp/verify'] = { status: 401, body: { error: 'invalid token' } };
  const r = await auth.verifyTotp('123456');
  assert.deepEqual([r.ok, r.expired, r.badCode], [false, true, undefined]);
});

test("asking for a code ends the last person's login on this device first", async () => {
  await login('usr_A');
  await ticket(); await settled();
  assert.equal(auth.currentClaims(), null);
  assert.equal(store.has(SB), false);
});

test('logout while the code is being checked wins', async () => {
  await ticket();
  idp['/mfa/totp/verify'] = { status: 200, body: { access_token: jwt('usr_M'), refresh_token: 'R-M' } };
  const p = auth.verifyTotp('123456'); auth.logout();
  assert.equal((await p).ok, false);
  await settled();
  assert.equal(auth.currentClaims(), null);
});

test('with requireDbSession, a failed cloud sign-in after the code is a failed code step, never a throw', async () => {
  set({ requireDbSession: true }); await ticket(); fakeAuth.signInFails = true;
  idp['/mfa/totp/verify'] = { status: 200, body: { access_token: jwt('usr_M'), refresh_token: 'R-M' } };
  const r = await auth.verifyTotp('123456');
  assert.equal(r.ok, false); assert.match(r.error, /try again/i);
  assert.equal(auth.currentClaims(), null);
});

// ── Answers that are unusable, late or out of order ──
test('an answer without a usable login, or asking for a code without a ticket, signs nobody in', async () => {
  for (const body of [{ mfa_required: true }, {}, { access_token: 5 }]) {
    await login('usr_A');
    idp['/auth/login-email'] = { status: 200, body };
    await assert.rejects(auth.loginEmail('b@example.com', 'pw'), /try again/i);
    assert.equal(auth.currentClaims()?.sub, 'usr_A', 'nothing changed');
  }
  await ticket();
  idp['/mfa/totp/verify'] = { status: 200, body: {} };
  assert.equal((await auth.verifyTotp('123456')).ok, false);
  assert.equal(auth.currentClaims(), null);
});

test('a cloud sign-in that throws is cleaned up like one that fails', async () => {
  await login('usr_A');
  set({ requireDbSession: true }); fakeAuth.signInThrows = true;
  await assert.rejects(login('usr_B'), /try again/i);
  await settled();
  assert.equal(auth.currentClaims(), null);
  assert.equal(store.has(SB), false);
});

test('a slow password answer cannot sign out, or ask a code of, whoever signed in meanwhile', async () => {
  idp['/auth/login-email'] = { status: 200, body: { mfa_required: true, mfa_token: 'mfa_T' } };
  const real = globalThis.fetch;
  globalThis.fetch = async u => { if (/login-email/.test(u)) await new Promise(r => setTimeout(r, 30)); return real(u); };
  let r;
  try { const slow = auth.loginEmail('a@example.com', 'pw'); await login('usr_B'); r = await slow; } finally { globalThis.fetch = real; }
  assert.notEqual(r.mfa_required, true);
  assert.equal(auth.currentClaims().sub, 'usr_B');
});

test('taking on, or dropping, another login ends a code step that was open', async () => {
  for (const change of [() => auth.adoptBmTokens(jwt('usr_C'), 'R-C'), () => { auth.adoptBmTokens(jwt('usr_D'), 'R-D'); auth.dropBmTokens(); }]) {
    await ticket(); change();
    let bearer; const real = globalThis.fetch;
    globalThis.fetch = (u, i) => { bearer = i.headers.authorization; return real(u); };
    idp['/mfa/totp/verify'] = { status: 401, body: { error: 'bad_totp_code' } };
    try { await auth.verifyTotp('123456'); } finally { globalThis.fetch = real; }
    assert.notEqual(bearer, 'Bearer mfa_T');
  }
});

test('a pause on payments (new device) reported with the code reaches the app', async () => {
  await ticket();
  idp['/mfa/totp/verify'] = { status: 200, body: { access_token: jwt('usr_M'), refresh_token: 'R-M', new_device_hold: { until: 'X' } } };
  assert.deepEqual((await auth.verifyTotp('123456')).new_device_hold, { until: 'X' });
});

test('requireDbSession with no database set up: a failed sign-in, not a quiet yes', async () => {
  set({ requireDbSession: true, supabaseUrl: '', supabaseKey: '' });
  await assert.rejects(login('usr_A'), /try again/i);
  assert.equal(auth.currentClaims(), null);
});

// A code check still on its way when the login ends must not bring anybody back.
const slowCode = async (during, sub = 'usr_M') => {
  idp['/mfa/totp/verify'] = { status: 200, body: { access_token: jwt(sub), refresh_token: 'R-slow' } };
  const real = globalThis.fetch;
  globalThis.fetch = async u => { if (/totp\/verify/.test(u)) await new Promise(r => setTimeout(r, 30)); return real(u); };
  try { const p = auth.verifyTotp('123456'); await during(); return await p; } finally { globalThis.fetch = real; }
};
test('logout, or dropping the login, during a code check wins - with or without a ticket', async () => {
  await login('usr_A');
  assert.equal((await slowCode(() => auth.logout(), 'usr_A')).ok, false);
  assert.equal(auth.currentClaims(), null);
  await ticket();
  assert.equal((await slowCode(() => auth.dropBmTokens())).ok, false);
  assert.equal(auth.currentClaims(), null);
});

test('when the cloud sign-in after the code fails, the app is told to start from the password again', async () => {
  set({ requireDbSession: true }); await ticket(); fakeAuth.signInFails = true;
  idp['/mfa/totp/verify'] = { status: 200, body: { access_token: jwt('usr_M'), refresh_token: 'R-M' } };
  const r = await auth.verifyTotp('123456');
  assert.equal(r.expired, true); assert.match(r.error, /Could not open your account/);
});
