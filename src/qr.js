// QR sign-in: a signed-in phone lets another device in, and that device must type a code the phone shows.
// Self-contained, like kit/bmUpdate.js: apps on an older @bm/client carry a copy (src/lib/qr.js + qrHooks.js). Change it HERE, run
// `node --test src/qr.test.mjs`, then copy both files.
// The QR carries only a public pairing id. The poll_key that collects the sign-in never leaves the waiting device, and it is not enough
// without the code. Not for mode 'redirect': there BM ID's own page does this. `bm` is the whole package: import * as bm from '@bm/client'.

// Only this kind asks for a code. The older kind is never approved.
export const isCodePairing = (pid) => typeof pid === 'string' && pid.startsWith('k.');

export async function startPairing(bm, { fetchImpl = fetch, origin = globalThis.location?.origin, signal } = {}) {
  const { status, ok, data: d } = await post(fetchImpl, bm, '/auth/qr/start', { app: bm.bmConfig().app, bind: true }, signal);
  if (!ok || !d.poll_key || !isCodePairing(d.pairing_id)) throw new Error(d.error || `BM ID ${status}`);
  return { pairingId: d.pairing_id, pollKey: d.poll_key, qrValue: `${origin}/pair?pid=${d.pairing_id}` };
}

// One question to BM ID. It gives up after 15 seconds, and at once when `signal` (the screen was left) fires.
async function post(fetchImpl, bm, path, body, signal) {
  const ctl = new AbortController(), stop = () => ctl.abort(), timer = setTimeout(stop, 15000);
  if (signal?.aborted) stop();
  signal?.addEventListener('abort', stop);
  try {
    const r = await fetchImpl(`${bm.bmConfig().idpUrl}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal,
    });
    return { status: r.status, ok: r.ok, data: await r.json().catch(() => ({})) };
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', stop); }
}

/** Resolves once the phone shows its code, with the seconds that code lasts; false if it expired or the screen was left.
 *  BM ID ends it after 120 seconds; waiting a little longer means an approval in the last second is still heard. */
export async function waitForApproval(bm, pairing, { intervalMs = 2000, timeoutMs = 130000, signal, fetchImpl = fetch, sleep = (ms) => new Promise((res) => setTimeout(res, ms)) } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (signal?.aborted) return false;
    const r = await post(fetchImpl, bm, '/auth/qr/poll', { poll_key: pairing.pollKey }, signal).catch(() => null);   // no signal for a moment: ask again
    if (signal?.aborted || r?.status === 404) return false;
    if (r?.data.status === 'code_needed') return r.data.expires_in || 120;
    await sleep(intervalMs);
  }
  return false;
}

/** Send the code the phone shows. { ok } signed in · { left } wrong, tries left · { expired } start again · { failed } the code was right but the
 *  app did not open (start again: a code works once) · { left_screen } they went back meanwhile. Throws if there is no answer. */
export async function sendCode(bm, pairing, code, { signal, fetchImpl = fetch } = {}) {
  const { status, ok, data: d } = await post(fetchImpl, bm, '/auth/qr/poll', { poll_key: pairing.pollKey, code: String(code ?? '').replace(/\D/g, '') }, signal)
    .catch((e) => { if (signal?.aborted) return { data: {} }; throw e; });
  if (signal?.aborted) return { left_screen: true };
  if (status === 404) return { expired: true };
  if (d.error === 'code_wrong') return d.tries_left > 0 ? { left: d.tries_left } : { expired: true };
  if (status === 403) return { failed: true };   // refused for good (the app is not open in their country): asking again will not help
  if (!ok || !d.access_token || !d.refresh_token) throw new Error(d.error || 'No answer');
  const s = await Promise.resolve(bm.bmSignIn(d.access_token)).catch((error) => ({ error }));
  if (signal?.aborted) {   // they left while the database was answering: nobody is signed in
    try { await bm.supabase?.auth.signOut({ scope: 'local' }); } catch { /* this app keeps no database session */ }
    return { left_screen: true };
  }
  if (s?.error) return { failed: true };
  bm.adoptBmTokens(d.access_token, d.refresh_token);   // last: the database session is in place before any screen asks for data
  return { ok: true };
}

/** The signed-in phone says yes. { code, lasts } or { problem: 'old' | 'expired' | 'error' }. */
export async function approvePairing(bm, pid, { timeoutMs = 15000 } = {}) {
  if (!isCodePairing(pid)) return { problem: 'old' };
  let timer;
  const slow = new Promise((_, no) => { timer = setTimeout(() => no(new Error('No answer')), timeoutMs); });
  try {
    const r = await Promise.race([slow, bm.getToken().then((tok) => (tok ? bm.approveQrPairing(pid) : {}))]);   // getToken renews a sign-in that has run out
    return r.ok && r.code ? { code: r.code, lasts: r.expires_in || 120 } : { problem: 'error' };
  } catch (e) { return { problem: e.status === 404 || e.status === 409 ? 'expired' : 'error' }; }
  finally { clearTimeout(timer); }
}

const EN = {
  then: 'Tap Approve on your phone. It then shows a code to type here.',
  type: 'Type the code your phone shows', enter: 'Sign in', checking: 'Checking…', again: 'Show a new QR code',
  wrong: 'That is not the code on your phone. Tries left:',
  expired: 'That code has finished. Show a new QR code.',
  failed: 'Could not sign in. Show a new QR code and try again.',
  no_answer: 'No answer. Check your connection and try again.',
  only_you: 'Only approve if YOU are signing in now, on a device in front of you. If someone sent you this link, close this page.',
  type_there: 'Type this code on your other device', never_tell: 'Never tell anyone this code.',
  never_why: 'If someone asks you for it, they are trying to get into your account.', two_min: 'It lasts 2 minutes.',
  finished: 'This code has finished. You can close this page.',
  pair_old: 'This QR code is from an older version of the app. Refresh the app on your other device, then scan again.',
  pair_expired: 'This QR code has finished. Show a new one on your other device.', pair_error: 'Could not approve. Try again.',
};
const TPI = {
  then: 'Presim Orait long fon bilong yu. Bihain em bai soim wanpela kod long raitim hia.',
  type: 'Raitim kod i stap long fon bilong yu', enter: 'Login', checking: 'Sekim…', again: 'Soim nupela QR kod',
  wrong: 'Dispela i no kod i stap long fon. Yu ken traim moa:',
  expired: 'Dispela kod i pinis. Soim nupela QR kod.',
  failed: 'No inap login. Soim nupela QR kod na traim gen.',
  no_answer: 'I no gat bekim. Sekim intanet na traim gen.',
  only_you: 'Orait tasol sapos YU yet i login nau, long divais i stap long ai bilong yu. Sapos wanpela man i salim dispela link long yu, pasim dispela pes.',
  type_there: 'Raitim dispela kod long narapela divais bilong yu', never_tell: 'No ken tokim wanpela man long dispela kod.',
  never_why: 'Sapos wanpela man i askim yu long en, em i traim long go insait long akaun bilong yu.', two_min: 'Em i stap 2 minit tasol.',
  finished: 'Dispela kod i pinis. Yu ken pasim dispela pes.',
  pair_old: 'Dispela QR kod i bilong olpela app. Opim gen app long narapela divais, na skelim gen.',
  pair_expired: 'Dispela QR kod i pinis. Soim nupela long narapela divais.', pair_error: 'No inap orait. Traim gen.',
};
export const qrText = (lang) => (lang === 'en' ? EN : TPI);
