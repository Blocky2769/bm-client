// node --test src/qr.test.mjs (no packages needed)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startPairing, waitForApproval, sendCode, approvePairing, qrText } from './qr.js';

const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const fake = (over = {}) => ({ bmConfig: () => ({ idpUrl: 'https://idp.example', app: 'rentim' }), bmSignIn: async () => ({ error: null }), adoptBmTokens() {}, getToken: async () => 'AT', ...over });
const P = { pollKey: 'SECRET' };

test('start: asks for the kind with a code, and the QR never carries the poll key', async () => {
  let seen;
  const p = await startPairing(fake(), { origin: 'https://app.example', fetchImpl: async (url, i) => { seen = { url, body: JSON.parse(i.body) }; return reply(200, { pairing_id: 'k.PUBLIC', poll_key: 'SECRET' }); } });
  assert.deepEqual(seen, { url: 'https://idp.example/auth/qr/start', body: { app: 'rentim', bind: true } });
  assert.equal(p.qrValue, 'https://app.example/pair?pid=k.PUBLIC');
  assert.equal(p.pollKey, 'SECRET');
});

test('start: refuses an answer of the older kind, and a refusal', async () => {
  const start = (r) => startPairing(fake(), { origin: 'https://a', fetchImpl: async () => r });
  await assert.rejects(start(reply(200, { pairing_id: 'old' })));
  await assert.rejects(start(reply(200, { pairing_id: 'old', poll_key: 'x' })));
  await assert.rejects(start(reply(429, { error: 'rate limit' })), /rate limit/);
});

test('wait: key in the body, rides out a lost connection, gives the seconds left', async () => {
  const calls = []; let n = 0;
  const fetchImpl = async (url, i) => { calls.push([url, i.method, i.body]); if (++n === 2) throw new TypeError('offline'); return reply(200, n < 4 ? { status: 'pending' } : { status: 'code_needed', expires_in: 90 }); };
  assert.equal(await waitForApproval(fake(), P, { fetchImpl, sleep: async () => {} }), 90);
  assert.equal(calls.length, 4);
  for (const c of calls) assert.deepEqual(c, ['https://idp.example/auth/qr/poll', 'POST', '{"poll_key":"SECRET"}']);
});

test('wait: expired, left and timed out all end it', async () => {
  const sleep = async () => {}, gone = new AbortController(); gone.abort();
  assert.equal(await waitForApproval(fake(), P, { sleep, fetchImpl: async () => reply(404, {}) }), false);
  assert.equal(await waitForApproval(fake(), P, { sleep, signal: gone.signal, fetchImpl: async () => reply(200, { status: 'code_needed' }) }), false);
  assert.equal(await waitForApproval(fake(), P, { sleep, timeoutMs: 0, fetchImpl: async () => reply(200, {}) }), false);
});

test('code: only the right one signs in, and the database session comes first', async () => {
  const order = [], yes = reply(200, { status: 'approved', access_token: 'AT', refresh_token: 'RT' }); let sent;
  const bm = fake({ bmSignIn: async (t) => { order.push('signIn:' + t); return { error: null }; }, adoptBmTokens: (a, r) => order.push(`adopt:${a}:${r}`) });
  const send = (r, b = bm, o = {}) => sendCode(b, P, '123 456', { fetchImpl: async (_u, i) => { sent = JSON.parse(i.body); return r; }, ...o });
  assert.deepEqual(await send(reply(400, { error: 'code_wrong', tries_left: 3 })), { left: 3 });
  assert.deepEqual(await send(reply(400, { error: 'code_wrong', tries_left: 0 })), { expired: true });
  assert.deepEqual(await send(reply(404, {})), { expired: true });
  await assert.rejects(send(reply(503, {})));
  await assert.rejects(send(reply(200, { access_token: 'AT' })));   // half an answer would leave the last person's refresh token in place
  assert.deepEqual(await send(reply(403, { error: 'country_not_open' })), { failed: true });
  const left = new AbortController();
  assert.deepEqual(await send(yes, bm, { signal: left.signal, fetchImpl: async () => { left.abort(); return yes; } }), { left_screen: true });
  const late = new AbortController(); let ended = 0;   // they leave while the database is answering
  assert.deepEqual(await send(yes, { ...bm, bmSignIn: async () => { late.abort(); return { error: null }; }, supabase: { auth: { signOut: async (o) => { ended += o.scope === 'local'; } } } }, { signal: late.signal }), { left_screen: true });
  assert.equal(ended, 1);
  for (const bmSignIn of [async () => ({ error: new Error('no') }), async () => { throw new Error('offline'); }]) assert.deepEqual(await send(yes, { ...bm, bmSignIn }), { failed: true });
  assert.deepEqual(order, []);
  assert.deepEqual(await send(yes), { ok: true });
  assert.deepEqual(sent, { poll_key: 'SECRET', code: '123456' });
  assert.deepEqual(order, ['signIn:AT', 'adopt:AT:RT']);
});

test('approve: a link of the older kind is never sent to BM ID', async () => {
  let asked = 0;
  const bm = (f) => fake({ approveQrPairing: async () => { asked++; return f(); } }), fail = (status) => () => { throw Object.assign(new Error('x'), { status }); };
  for (const pid of ['abcdefghijklmnop1234', '', null, undefined]) assert.deepEqual(await approvePairing(bm(() => ({ ok: true })), pid), { problem: 'old' });
  assert.equal(asked, 0);
  assert.deepEqual(await approvePairing(bm(() => ({ ok: true, code: '012345', expires_in: 120 })), 'k.x'), { code: '012345', lasts: 120 });
  assert.deepEqual(await approvePairing(bm(() => ({ ok: true })), 'k.x'), { problem: 'error' });
  assert.deepEqual(await approvePairing(bm(fail(404)), 'k.x'), { problem: 'expired' });
  assert.deepEqual(await approvePairing(bm(fail(undefined)), 'k.x'), { problem: 'error' });
  assert.deepEqual(await approvePairing({ ...bm(() => ({ ok: true, code: '1' })), getToken: async () => null }, 'k.x'), { problem: 'error' });
  assert.deepEqual(await approvePairing(bm(() => new Promise(() => {})), 'k.x', { timeoutMs: 20 }), { problem: 'error' });
});

test('every line is there in both languages', () => {
  assert.deepEqual(Object.keys(qrText('en')).sort(), Object.keys(qrText('tpi')).sort());
  assert.equal(qrText('tp'), qrText('tpi'));   // Dinau's name for Tok Pisin
});
