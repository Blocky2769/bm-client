// BM Identity Provider client — phone-OTP + email/password/TOTP + WebAuthn/passkey
// + QR device-link. Every successful method bridges into a Supabase session via
// bmSignIn(). App id + IdP URL come from configureBm() (see config.js), so this
// single module serves every BM app.
import { bmConfig, bmSignIn, bmSignOut } from './config';
import { markActivity, clearActivity, idleExpired } from './idle';
import { startRegistration, startAuthentication } from '@simplewebauthn/browser';

let access = null;
let refresh = null;
let restored = false;
const subs = new Set();

// localStorage key is per-app (matches the apps' existing `${app}_bm_auth`, so
// migrating onto this package does NOT log existing users out).
const lsKey = () => `${bmConfig().app}_bm_auth`;

// Restore the persisted token lazily on first access — configureBm() has run by
// the time anything reads auth state, so the app id (and thus lsKey) is set.
function ensureRestored() {
  if (restored) return;
  restored = true;
  // Only a pair of non-empty strings is a session; anything else in storage is dropped (v1.18.2).
  const str = v => typeof v === 'string' && v ? v : null;
  try { const r = localStorage.getItem(lsKey()); if (r) { const o = JSON.parse(r); access = str(o && o.access); refresh = str(o && o.refresh); if (!access) { refresh = null; persist(); } } }
  catch { access = null; refresh = null; persist(); }
  // A session that idled out while the app was closed must not come back to life
  // on the next open (the stolen-handset case — see idle.js).
  if (access && idleExpired()) { access = null; refresh = null; persist(); clearActivity(); bmSignOut(() => !access); }
  // v1.18.2: a sign-out in another tab / the installed PWA of this app (it removes the shared key) signs this one out too. Before,
  // this copy kept its tokens in memory, carried on, and its next refresh wrote a fresh pair back into storage - so the app was
  // signed in again on the next open. Its own refresh token may be newer than the one the other copy revoked: revoke it as well.
  try {
    window.addEventListener('storage', e => {
      if (e.key !== lsKey() || e.newValue !== null || (!access && !refresh)) return;
      const rt = refresh;
      gen++; access = null; refresh = null; refreshing = null;
      revokeAtIdp(rt, null, false);
      bmSignOut(() => !access);   // and this copy's cloud (Supabase) session - unless someone has signed in again meanwhile
      notify();
    });
  } catch { /* no window (server / tests) */ }
}
function persist() {
  try { access ? localStorage.setItem(lsKey(), JSON.stringify({ access, refresh })) : localStorage.removeItem(lsKey()); }
  catch { /* ignore */ }
}

// This device's BM device key (v1.19.0, S3): random, made once, kept in this browser and sent at every sign-in. A sign-in from a
// key the BM ID has never used pauses cash-outs and payments to other people for 72 hours (the answer carries new_device_hold).
// Storage blocked (private browsing) → no key, which the IdP treats as "app not updated": no hold. The key belongs to this app's site, so
// the IdP counts devices per app (NEW_DEVICE_SCOPE): a person's first sign-in to another BM app is not a new device.
const DEVICE_LS = 'bm_device_key';
export function deviceKey() {
  try {
    let k = localStorage.getItem(DEVICE_LS);
    if (!k || !/^[A-Za-z0-9_-]{22,128}$/.test(k)) {
      const b = new Uint8Array(24); crypto.getRandomValues(b);
      k = btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      localStorage.setItem(DEVICE_LS, k);
    }
    return k;
  } catch { return undefined; }
}
const held = res => (res && res.new_device_hold && typeof res.new_device_hold.until === 'string' ? { new_device_hold: { until: res.new_device_hold.until } } : {});

function notify() { subs.forEach(cb => { try { cb(); } catch { /* ignore */ } }); }
export function onAuthChange(cb) { subs.add(cb); return () => subs.delete(cb); }

export function decodeJwt(tok) {
  try {
    const b = tok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = decodeURIComponent(atob(b).split('').map(c => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join(''));
    return JSON.parse(json);
  } catch { return null; }
}
export function currentClaims() { ensureRestored(); return access ? decodeJwt(access) : null; }
export const lastKnownClaims = currentClaims;  // alias used by some apps (Bisnis Stoa)

// Set the caller's display name at the IdP; refreshes so the new token carries
// the `name` claim. Best-effort, returns bool. (Used by Rentim.)
export async function setBmName(name) {
  if (!bmConfig().idpUrl) return false;
  const tok = await getToken();
  if (!tok) return false;
  try {
    const r = await fetch(`${bmConfig().idpUrl}/me/name`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok },
      body: JSON.stringify({ name }),
    });
    if (!r.ok) return false;
    await doRefresh();   // new token includes the name claim
    notify();
    return true;
  } catch { return false; }
}

async function call(path, body, headers = {}) {
  const r = await fetch(`${bmConfig().idpUrl}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(data.error || `BM IdP ${r.status}`); e.status = r.status; throw e; }
  return data;
}

// phone is already E.164 (the caller normalises it — see toE164/PhoneInput).
export async function requestOtp(phone) {
  // `app` tells the IdP which app is asking, so it can pick the channel
  // (WhatsApp where that app is switched on) and label the delivery record.
  // It only picks the channel: the code still goes to the phone that owns it,
  // and the token's `aud` is set at verify-otp as before.
  // → { ok, expires_in, channel?: 'whatsapp'|'sms', dev_otp? }
  return call('/auth/request-otp', { phone, app: bmConfig().app });
}

// "Send it by SMS instead" — the user's own way out when a WhatsApp code never
// arrives (no data, basic handset). Sends the SAME code, so it can never cost
// more than one extra message, and the IdP allows it once per code after a
// short wait. Returns false when there is nothing to re-send or WhatsApp is not
// in use, so a login screen can simply hide the button.
export async function requestOtpSms(phone) {
  try {
    await call('/auth/request-otp-sms', { phone });
    return true;
  } catch { return false; }
}

// Every sign-in method ends here (v1.18.2). The cloud (Supabase) session is made while we wait; if the person logged out in that
// moment, the logout wins: the half-made cloud session is ended and nothing is saved.
async function signIn(acc, ref) {
  if (typeof acc !== 'string' || !acc) throw new Error('Could not sign in. Please try again.');   // an answer with no login in it changes nothing
  gen++; const g = gen; refreshing = null; mfaTicket = null;   // a refresh still on the wire belongs to the old session
  access = acc; refresh = ref;
  const { error } = (await bmSignIn(acc).catch(e => ({ error: e || true }))) || {};   // bridge into a Supabase session before listeners query data
  if (g !== gen) { if (!access) bmSignOut(() => !access); return false; }
  if (error) {
    // v2.1.0: a cloud sign-in that fails leaves the LAST person's cloud session in storage: this one would read and write as them.
    await bmSignOut(() => g === gen);
    if (g !== gen) return false;
    if (bmConfig().requireDbSession) {
      endHere();
      revokeAtIdp(ref, null, false);
      throw new Error('Could not open your account. Please try again.');
    }
  }
  markActivity();        // start the idle clock for this session
  persist(); notify();
  return true;
}
// The BM sign-in on this device is over without the person asking (BM ID refused to renew it). v2.1.0: in bridge mode the cloud
// session was made FROM it, so it ends too; it used to live on, renewing itself. Redirect-mode apps own their cloud session.
function endHere() {
  gen++; access = null; refresh = null; refreshing = null;
  if (bmConfig().mode === 'bridge') bmSignOut(() => !access);
  persist(); notify();
  return null;
}
const SIGNED_OUT = () => ({ ok: false, error: 'signed_out' });

export async function verifyOtp(phone, code) {
  const res = await call('/auth/verify-otp', { phone, code, app: bmConfig().app, device_key: deviceKey() });
  if (!(await signIn(res.access_token, res.refresh_token))) return SIGNED_OUT();
  return { ok: true, claims: decodeJwt(access), user_id: res.user_id, ...held(res) };
}

// SINGLE-FLIGHT + cross-instance-safe refresh (20 Oct 2026). The IdP rotates
// refresh tokens (one use, no grace) and access tokens live 15 minutes, so near
// expiry EVERY data call's getToken() wants a refresh at once — in bridge /
// accessToken mode that is every Supabase request. Without a lock, concurrent
// refreshes raced the SAME refresh token: the first won and rotated it, every
// loser got 401 invalid-refresh and wiped the session — the app "randomly"
// logged the user out mid-task (found live 20 Oct: Konekt logged Concillia out
// right after a successful Dinau repayment). One refresh now runs at a time and
// everyone awaits it; and before giving up we re-read localStorage, because an
// installed PWA and a browser tab of the same app SHARE that storage — the
// other instance may have already rotated and saved newer tokens we can adopt.
//
// v1.18.1 (23 Oct 2026, Bisnis Stoa review batch B): only a refresh the IdP REFUSED ends the sign-in (400/401/403: the refresh token is invalid,
// already used or revoked). A refresh that could not be MADE - no signal, a timeout, the IdP down (5xx) - used to end it too, so a till phone
// was signed out whenever its 15-minute token ran out in a weak-signal spot (and, from this release, its cloud session with it). Now the
// sign-in is kept, getToken() just has no fresh token for now, and the next call tries again.
const refused = err => !!err && [400, 401, 403].includes(err.status);
// A reply that does not carry BOTH tokens is not a renewal (a captive-portal page, a proxy, a half-deployed IdP answering 200 with something else).
// Accepting it wiped the tokens and ended the sign-in without a word: it is treated like any other failed attempt instead.
const goodPair = r => !!r && typeof r.access_token === 'string' && !!r.access_token && typeof r.refresh_token === 'string' && !!r.refresh_token;
const unreadable = () => Object.assign(new Error('The sign-in service sent a reply with no tokens'), { status: 0 });
let refreshing = null;
// v1.18.2 (Codex review, 8 Nov 2026): `gen` changes whenever the session changes hands - sign-in, sign-out, tokens adopted or dropped.
// A refresh captures it when it starts; an answer that comes back after it changed belongs to a session that is gone. Before, a
// logout while a refresh was on the wire was undone the moment the answer arrived: the new pair was saved and the person was
// signed in again on that phone. Such an answer is now never saved, and the refresh token it carries is revoked at the IdP.
let gen = 0;
function stale(g, res) {
  if (g === gen) return false;
  if (res && typeof res.refresh_token === 'string' && res.refresh_token) revokeAtIdp(res.refresh_token, null, false);
  return true;
}
function doRefresh() {
  if (refreshing) return refreshing;
  if (!refresh) return Promise.resolve(endHere());
  const g = gen;
  const p = (async () => {
    const used = refresh;
    try {
      const res = await call('/auth/refresh', { refresh_token: used });
      if (!goodPair(res)) throw unreadable();
      if (stale(g, res)) return null;
      access = res.access_token; refresh = res.refresh_token; persist();
      return access;
    } catch (err) {
      if (g !== gen) return null;   // signed out (or someone else signed in) meanwhile: leave that state alone
      // Another instance of this app (PWA vs tab) may have rotated first and
      // persisted the new pair — adopt it instead of logging the user out.
      try {
        const r = localStorage.getItem(lsKey());
        if (r) {
          const o = JSON.parse(r);
          if (o && o.access && o.refresh && o.refresh !== used) {
            const c = decodeJwt(o.access);
            if (c && c.exp && c.exp > Math.floor(Date.now() / 1000) + 30) {
              access = o.access; refresh = o.refresh;
              return access;
            }
            access = o.access; refresh = o.refresh;
            // awaited: `refreshing` must stay set until the retry is DONE, or a second caller starts its own refresh with the very token the retry is
            // sending (a single-use token sent twice is refused the second time) - final review of 23 Oct 2026
            return await doRefreshAgain(g);
          }
        }
      } catch { /* fall through */ }
      if (!refused(err)) return null;   // no signal / IdP down: the sign-in stays, there is just no fresh token right now
      return endHere();
    } finally { if (refreshing === p) refreshing = null; }   // a logout may already have let a newer refresh start
  })();
  refreshing = p;
  return p;
}
// One retry with tokens adopted from another instance (never recurses further:
// a second failure falls through to the signed-out state above).
async function doRefreshAgain(g) {
  if (!refresh) return endHere();
  try {
    const res = await call('/auth/refresh', { refresh_token: refresh });
    if (!goodPair(res)) throw unreadable();
    if (stale(g, res)) return null;
    access = res.access_token; refresh = res.refresh_token; persist();
    return access;
  } catch (err) {
    if (g !== gen) return null;
    if (!refused(err)) return null;
    return endHere();
  }
}

// Current BM JWT for API calls / the Supabase accessToken option.
export async function getToken() {
  ensureRestored();
  if (!access) return null;
  // Defence in depth: never hand out a token for an idled-out session. In
  // accessToken mode this runs on every Supabase request.
  if (idleExpired()) { logout(); return null; }
  const c = decodeJwt(access);
  if (c && c.exp && c.exp - Math.floor(Date.now() / 1000) < 60) return doRefresh();
  return access;
}

// ── Non-phone identity (email+password+TOTP, WebAuthn) + QR device-link ────
export async function registerEmail(email, password, name) {
  const res = await call('/auth/register-email', { email, password, name, app: bmConfig().app });
  if (!(await signIn(res.access_token, res.refresh_token))) return SIGNED_OUT();
  return { ok: true, claims: decodeJwt(access), user_id: res.user_id };
}
// v2.1.0 (BM ID 1.28.0): an account with an Authenticator may get no login yet, only a ticket for its 6-digit code. Then this resolves
// { ok: false, error: 'mfa_required', mfa_required: true } and nobody is signed in: ask for the code and call verifyTotp(code), which signs
// them in. The ticket stays in memory only.
let mfaTicket = null;
export async function loginEmail(email, password) {
  ensureRestored();
  const g = gen;
  const res = await call('/auth/login-email', { email, password, app: bmConfig().app, device_key: deviceKey() });
  if (g !== gen) { revokeAtIdp(res.refresh_token, null, false); return SIGNED_OUT(); }   // logged out, or someone signed in, while this was on its way
  if (res.mfa_required) {
    if (typeof res.mfa_token !== 'string' || !res.mfa_token) throw new Error('Could not sign in. Please try again.');
    if (access || refresh) logout();   // whoever was signed in here before is not this person
    gen++; mfaTicket = res.mfa_token;
    return { ok: false, error: 'mfa_required', mfa_required: true, ...held(res) };
  }
  if (!(await signIn(res.access_token, res.refresh_token))) return SIGNED_OUT();
  return { ok: true, claims: decodeJwt(access), user_id: res.user_id, ...held(res) };
}

// Google-Authenticator TOTP. 404 = endpoint not deployed (honest `missing`);
// 409 totp_not_enrolled = account has no authenticator yet.
export async function enrolTotp(currentCode) {
  return call('/mfa/totp/enrol', currentCode ? { code: currentCode } : {}, { authorization: 'Bearer ' + access });
}
export async function verifyTotp(code) {
  const t = mfaTicket, g = gen;
  try {
    const res = await call('/mfa/totp/verify', { code }, { authorization: 'Bearer ' + (t || access) });
    if (g !== gen) { revokeAtIdp(res.refresh_token, null, false); return SIGNED_OUT(); }   // logged out (or someone else signed in) meanwhile
    if (t) {
      // the ticket is used up: if the sign-in cannot be finished, the password comes first again
      const done = await signIn(res.access_token, res.refresh_token).catch(e => { mfaTicket = null; return e; });
      if (done instanceof Error) return { ok: false, expired: true, error: done.message };
      return done ? { ok: true, ...held(res) } : SIGNED_OUT();
    }
    if (typeof res.access_token !== 'string' || !res.access_token) return { ok: false, error: 'Could not sign in. Please try again.' };
    gen++; access = res.access_token; refresh = res.refresh_token; markActivity(); persist(); notify();
    return { ok: true };
  } catch (e) {
    if (e.status === 404) return { ok: false, missing: true };
    if (e.status === 409) return { ok: false, notEnrolled: true };
    // 401 bad_totp_code — the everyday case (mistyped, or the 30s window
    // rolled while typing). This used to RETHROW, and every app's Rentim-
    // lineage submitTotp has no try/catch around it, so one wrong code froze
    // the login button on "Checking…" forever (found live by Chris in Dinau
    // Buk, 30 Sep 2026). verifyTotp now NEVER throws: callers branch on the
    // returned shape and their existing else-path shows "wrong code".
    if (e.status === 401 && t && e.message !== 'bad_totp_code') { if (mfaTicket === t) mfaTicket = null; return { ok: false, expired: true, error: 'signed_out' }; }   // five minutes are over: the password again
    if (e.status === 401) return { ok: false, badCode: true };
    return { ok: false, error: e.message || 'network error' };
  }
}

// Passkey. Omit `email` to add a passkey to the current account; pass it for a
// brand-new passkey-first signup.
export async function webauthnRegister(email) {
  const auth = access ? { authorization: 'Bearer ' + access } : {};
  const { options } = await call('/auth/webauthn/register-options', access ? {} : { email }, auth);
  const response = await startRegistration({ optionsJSON: options });
  const res = await call('/auth/webauthn/register-verify', { email, app: bmConfig().app, response }, auth);
  if (!(await signIn(res.access_token, res.refresh_token))) return SIGNED_OUT();
  return { ok: true, claims: decodeJwt(access), user_id: res.user_id };
}
// Sign in with a passkey. `email` is OPTIONAL: without it the browser offers any BM passkey saved on this device (discoverable
// credential) and the credential itself says whose account it is. The IdP's challenge_id ties the options to the verify call.
// Only works on a page whose address ends in the passkey domain (blockchainmelanesia.com) — see `passkeysAvailable()`.
export async function webauthnLogin(email) {
  const { options, challenge_id } = await call('/auth/webauthn/login-options', email ? { email } : {});
  const response = await startAuthentication({ optionsJSON: options });
  const res = await call('/auth/webauthn/login-verify', { email: email || undefined, app: bmConfig().app, response, challenge_id, device_key: deviceKey() });
  if (!(await signIn(res.access_token, res.refresh_token))) return SIGNED_OUT();
  return { ok: true, claims: decodeJwt(access), user_id: res.user_id, ...held(res) };
}
// Passkeys are bound to blockchainmelanesia.com: a page on netlify.app (or another domain) cannot use them.
export const passkeysAvailable = (host = typeof location !== 'undefined' ? location.hostname : '') =>
  typeof window !== 'undefined' && !!window.PublicKeyCredential && (host === 'blockchainmelanesia.com' || host.endsWith('.blockchainmelanesia.com') || host === 'localhost');   // localhost: local IdP with BM_RP_ID=localhost
// The IdP's hosted page where a signed-in person adds a passkey to their account (needs a fresh code sign-in there).
export const passkeyAddUrl = () => `${bmConfig().idpUrl.replace(/\/$/, '')}/passkey`;

// QR sign-in, the phone's side: answers { ok, code } - the code to type on the waiting device. The rest is in qr.js + qrHooks.js.
export async function approveQrPairing(pairingId) {
  if (!access) return { ok: false, error: 'not_logged_in' };
  return call('/auth/qr/approve', { pairing_id: pairingId }, { authorization: 'Bearer ' + access });
}

// Redirect mode (Supabase custom OIDC — oidc.js): the BM IdP gives Supabase an access + refresh token at
// sign-in (IdP 1.9.0+), and Supabase hands them to the app once (session.provider_token /
// provider_refresh_token). Adopting them here makes getToken() work in redirect-mode apps too, so BM APIs
// (bank + SWIFT top-up card, wallet) see the user as signed in. dropBmTokens() on Supabase sign-out.
export function adoptBmTokens(acc, ref) {
  ensureRestored();
  if (!acc || acc === access) return;
  gen++; refreshing = null; mfaTicket = null; access = acc; if (ref) refresh = ref;
  markActivity(); persist(); notify();
}
export function dropBmTokens() {
  ensureRestored();
  if (mfaTicket) { mfaTicket = null; gen++; }   // a code check still on its way must not sign anyone in
  if (!access && !refresh) return;
  gen++; refreshing = null; access = null; refresh = null; persist(); notify();
}

// Sign out. Besides forgetting the tokens here, tell the IdP to revoke the refresh token (v1.18.0, independent login review 21 Oct
// 2026: a refresh token copied before "logout" used to stay valid for 30 days). Best effort and never awaited: an old IdP
// without /auth/logout, or no network, just leaves things as they were.
function revokeAtIdp(rt, at, all) {
  try {
    const base = bmConfig().idpUrl;
    if (!base || (!rt && !all)) return;
    fetch(`${base}/auth/logout`, {
      method: 'POST', keepalive: true,
      headers: { 'content-type': 'application/json', ...(all && at ? { authorization: 'Bearer ' + at } : {}) },
      body: JSON.stringify({ ...(rt ? { refresh_token: rt } : {}), ...(all ? { all: true } : {}) }),
    }).catch(() => { /* offline / old IdP */ });
  } catch { /* never block a logout */ }
}
export function logout() { gen++; refreshing = null; mfaTicket = null; const rt = refresh; revokeAtIdp(rt, null, false); access = null; refresh = null; bmSignOut(() => !access); clearActivity(); persist(); notify(); }
// "Sign out everywhere" (a lost or borrowed phone): revokes EVERY refresh token of this person at the IdP, then signs out here.
export function logoutEverywhere() { gen++; refreshing = null; mfaTicket = null; const rt = refresh, at = access; revokeAtIdp(rt, at, true); access = null; refresh = null; bmSignOut(() => !access, 'global'); clearActivity(); persist(); notify(); }
