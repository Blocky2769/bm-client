# @bm/client

Shared Blockchain Melanesia client for all BM apps: BM IdP auth (phone-OTP,
email/password/TOTP, WebAuthn/passkey, QR device-link), the Supabase custom-OIDC
session bridge, the Konekt voucher client, and the E.164 `PhoneInput`.

One codebase serves every app — there is **no hardcoded app id and no
`import.meta.env`** inside the package. Each app configures it once at startup.

## Use it

```js
// main.jsx — before anything renders:
import { configureBm } from '@bm/client';
configureBm({
  app:         'wanbung',                        // → token aud + custom:wanbung provider
  // provider: 'custom:bm',                      // override when apps share one OIDC provider (Konekt, Bisnis, Bihain)
  // mode:     'accessToken',                     // Supabase auth model (see below); default 'bridge'
  // idleTimeoutMs: 3600000,                      // idle→re-login (see below); default 1h, 0 disables
  idpUrl:      import.meta.env.VITE_IDP_URL || import.meta.env.VITE_BM_IDP_URL,
  supabaseUrl: import.meta.env.VITE_SUPABASE_URL,
  supabaseKey: import.meta.env.VITE_SUPABASE_KEY, // or VITE_SUPABASE_ANON_KEY — the app resolves it
});
```

### Passkeys (v1.11.0)
`webauthnLogin()` now works **without an email** — the browser offers any BM passkey on the device and the passkey says whose account it is
(it sends the IdP's `challenge_id`; older versions needed the email typed). A passkey is bound to `blockchainmelanesia.com`, so it only works on a page at
that domain or a subdomain: show the option only when `passkeysAvailable()` is true. People add a passkey on the IdP's hosted page — link them to
`passkeyAddUrl()` (a fresh phone/email sign-in is needed there).

### Supabase auth `mode`
- **`'bridge'`** (default) — exchanges the BM JWT for a real Supabase session via
  `signInWithIdToken`; RLS reads `user_metadata.phone`. Needs the app's `custom:<app>`
  OIDC provider configured on the Supabase project. Used by WanBung/Rentim/SkulFi/
  Konekt/Bisnis/Bihain. ⚠️ Managed Supabase does not support `signInWithIdToken` for
  custom providers — new integrations should use `'redirect'`.
- **`'accessToken'`** — hands the BM JWT to Supabase as a third-party access token on
  every request (no session); RLS reads `auth.jwt()->>'sub'`. `bmSignIn`/`bmSignOut`
  become no-ops. Used by WanPMV/Niubalus.
- **`'redirect'`** — Supabase's native Custom-OIDC flow: `signInWithBM()` (see `oidc.js`)
  redirects to the BM IdP hosted login page and Supabase mints its own session; RLS reads
  `user_metadata->>'sub'`. Used by Haus Stap.

### Idle-session timeout (`idleTimeoutMs`, default 1 hour)
Phone theft is common in PNG — a BM app left logged in on a stolen handset is an open
door across the ecosystem. After `idleTimeoutMs` with **no user activity** the session is
force logged out (BM token cleared + Supabase signed out) and the app drops to its login
screen. Any interaction resets the clock, so an operator working a full shift is never
interrupted — which matters because each forced re-login costs a Twilio OTP SMS.

Deliberately **idle**, not absolute: a stolen phone is idle by the time a thief opens it.
It works in all three modes, is enforced on cold start (a session that idled out while the
app was closed does not come back), and the activity stamp is shared across tabs via
`localStorage` (`${app}_bm_activity`). No per-app wiring — `configureBm()` starts it.
Pass `idleTimeoutMs: 0` to disable.

**v1.18.1:** coming back to the foreground (a tablet whose screen slept) first checks whether the idle limit has passed; it used to count the return as
activity and start a fresh hour, so a tablet left signed in overnight stayed open for the next person.

### Weak signal, and signing out (v1.18.1)
- **Only a refusal ends the sign-in.** When the 15-minute token is renewed, a reply of 400, 401 or 403 from the IdP (the refresh token is invalid, already used
  or revoked) signs the person out. No signal, a timeout, a 5xx, or a reply that does not carry both tokens (a captive-portal page) keeps the sign-in:
  `getToken()` simply has no fresh token for now and the next call tries again. (These used to sign the person out.)
- **Logging out ends the cloud session too, with or without signal.** `bmSignOut` removes the stored Supabase session (`sb-*-auth-token`) as well, because
  `supabase.auth.signOut()` does nothing offline and the session would renew itself later. `logout()` ends THIS device only (scope `local`);
  `logoutEverywhere()` asks for every device (scope `global`).
- A refresh token the IdP has already used is not sent twice: while a retry with tokens adopted from another open copy of the app is running, other
  callers wait for it.

### Sign-in can now answer "signed out" (v1.18.2) — check every sign-in call
If the person logs out (or another tab signs them out) while a sign-in is still finishing, the logout wins: nothing is
saved and the sign-in call tells you so instead of reporting success. Since v1.18.2:

- `verifyOtp`, `loginEmail`, `registerEmail`, `webauthnLogin`, `webauthnRegister` can resolve
  `{ ok: false, error: 'signed_out' }` (before, they only ever resolved `{ ok: true, … }` or threw).

What each app must do: treat it as "not signed in" and **show the sign-in screen again** — clear the "Checking…" spinner,
don't show an error, don't navigate as if the person were signed in. Code that only checks for a thrown error, or reads
`res.claims` / `res.user_id` without looking at `res.ok`, must check `res.ok` first:

```js
const res = await verifyOtp(phone, code);
if (!res.ok) { setBusy(false); return showSignIn(); }   // 'signed_out': start again, no error message
```

Since v2.1.0, `loginEmail` can also resolve `{ ok: false, error: 'mfa_required', mfa_required: true }`: the password was right, nobody is
signed in yet, and the account's 6-digit Authenticator code comes next. Show the code field and call `verifyTotp(code)`; on
`{ expired: true }` go back to the password (show `error` unless it is `signed_out`). BM ID only answers this way for apps named in its `BM_MFA_FIRST_APPS`.

Worked example: Konekt [PR #3](https://github.com/Blocky2769/konekt-app/pull/3) handles it in 7 places (`src/auth.jsx`,
`src/agentAuth.jsx`, `src/components/VerifyPhone.jsx`, the captive portal and the buyer screens). Check this when you bump an
app to v1.18.2 or later.

```js
// anywhere:
import { requestOtp, verifyOtp, requestOtpSms, getToken, logout, onAuthChange,
         currentClaims, supabase, isBM, PhoneInput, isValidPhone, toE164,
         myVouchers, transferVoucher } from '@bm/client';
```

### Login codes by WhatsApp (v1.9.0)
`requestOtp()` now tells the IdP which app is asking, so the IdP can send the code by
WhatsApp for apps that are switched on (`WHATSAPP_APPS` on the IdP) and record the
delivery per app. Nothing to configure per app — the id comes from `configureBm()`.
The reply carries `channel` (`'whatsapp'` or `'sms'`). When it is `'whatsapp'`, show a
"No WhatsApp? Send it by SMS instead" link that calls `requestOtpSms(phone)`: that
re-sends the SAME code once, after a short wait, so it can never cost more than one
extra message. It resolves `false` when there is nothing to re-send — hide the link.

### Bank + SWIFT top-up card (v1.12.0) — required in every app
Martin, 15 Oct 2026: every app integrated with BM IdP + BM Pay + BM Com shows this, so overseas (diaspora)
customers can always fund their BM Wallet. Put it wherever the app shows the user's wallet/account:

```jsx
import { BankTopUp } from '@bm/client';
<BankTopUp lang={lang} />          // 'en' | 'tpi'; renders nothing when signed out
<BankTopUp lang={lang} tone="dark" />  // 3D emerald key for dark home screens (default 'light' is unchanged)
```

It shows BM's biller code + the user's permanent CRN ("Pay a bill" at any PNG bank), the fee, recent bank top-ups,
and **Paying from overseas? (SWIFT)** — BM's BSP account + BIC with the CRN as the reference. Data comes from
`bankTopUp()` / `bankTopUpDeposits()` → BM IdP `GET /wallet/topup` (1.8.0+), which forwards the user's own token to
BM Pay `/biller/account`. Never call BM Pay `/biller/*` from the browser (BM Pay allows no app origins).
Own UI instead? `useBankTopUp()` + `<SwiftDetails swift crn lang />`. Inline styles, so it works with or without Tailwind.
The **Pay now** button only opens an https link on `blockchainmelanesia.com` (v1.18.2). A staging BM Pay on another host must be named
in `configureBm({ payHosts: ['bm-pay-staging.example.app'] })`, or the button stays hidden.

**Before BSP issues the biller code (v1.14.0):** while BM Pay has no `BSP_BILLER_CODE`, the card shows **Pay by bank
transfer** instead of "Pay a bill": BM's BSP account name + number with the customer's CRN as the reference (BM Pay
matches the CRN on the statement either way), plus "Pay a bill is coming". When the code is set on BM Pay it
switches to "Pay a bill" by itself — no app release. Preview any mode with `<BankTopUp demo={{ billerCode: '123' }} />`.

**Redirect-mode apps (v1.13.0, needs BM IdP 1.9.0+):** apps that sign in through Supabase's custom OIDC (Haus Stap,
Wan PMV, Singsing, Yumitu, Niubalus Academy) now hold a BM token too: the IdP returns a refresh token from
`/oauth/token`, Supabase passes `provider_token` + `provider_refresh_token` to the app once after sign-in, and
`oidc.js` adopts them (`getToken()` then refreshes at the IdP like every other mode). Sessions from before this
change have no BM token: the card says "sign out and sign in again" until the user does.

### In-app messages (v1.10.0) — `@bm/client/notices`

The standard BM inbox. WhatsApp (through the IdP's `/notify`) is how a message
*travels*; this is where it *lives*, because WhatsApp can't always arrive — no
WhatsApp, no data, wrong number, and a Konekt customer whose voucher just ran out
has no internet at all. So the app writes the message to its own table as well.

Each app keeps its own table with the same shape — apply [`sql/bm_notices.sql`](sql/bm_notices.sql)
to the app's Supabase and adapt only the two marked identity lines. Both languages are
stored when the message is written, so wording never drifts and nothing re-renders.
Only a server (service key) writes rows; a person may read their own and set `read_at`.

```jsx
import { useNotices, NoticeBell, NoticeList } from '@bm/client/notices';

const { notices, unread, loading, markAllRead, text } = useNotices({ lang });
<NoticeBell count={unread} onClick={() => navigate('/messages')} />
<NoticeList notices={notices} lang={lang} renderIcon={k => (k === 'voucher_low' ? '📶' : '🔔')} />
```

The same row is also the **outbox**: give it `type` + `values` and a drain (a small edge
function or server tick) sends it through BM Com and stamps `sent_at`/`channel`. The app
writes the message once; the in-app copy exists whether or not WhatsApp could carry it.

`useNotices` updates live while the screen is open. `listNotices`, `unreadNoticeCount`,
`markNoticesRead`, `onNotices` and `noticeText` are there for a custom screen.

`supabase`, `isBM`, `isSupabase`, `isVoucherEnabled` are **live bindings** — read
them after `configureBm()` has run (it runs in `main.jsx` before render, so they're
correct on first use).

### QR sign-in (v2.0.0) — `src/qr.js` + `src/qrHooks.js`
Change them HERE, run `node --test src/qr.test.mjs`, then copy both files to `src/lib/` in each app that carries its own copy.
```jsx
const qr = useQrSignIn(bm, method === 'qr', () => afterLogin());   // the sign-in screen: draw qr.step 'loading' | 'scan' | 'code' | 'ended'
const ok = useQrApprove(bm, pid);                                  // /pair on the signed-in phone: 'ask' | 'busy' | 'code' | 'finished'
const q = qrText(lang);                                            // every sentence, in English and Tok Pisin
```

### Update check (kit 1.0) — `kit/bmUpdate.js`, required in every app

An installed app left open in the background stays on its old version for days. This finds the newer one through the app's own `/version.json`.
Change it HERE, run `node kit/bmUpdate.test.mjs`, then copy it to `src/lib/bmUpdate.js` in every app. In the app:

1. `vite.config.js` writes `/version.json` with `build` (the same text as the app's build stamp) and `min: pkg.minVersion`.
2. `main.jsx`: `if (import.meta.env.PROD) startUpdateCheck({ current: __BM_APP_VERSION__, auto: false, lang, colour, ink })`.
   `auto: true` (quiet updates) only where a reload can lose nothing: today Singsing and Sainim. Pass `isBusy` for uploads, recordings and the like.
3. A hand-written service worker must never answer for `version.json` from its saved copy.
4. A release old copies must not be used with: set `"minVersion": "x.y.z"` in that app's package.json, no higher than the version being released.

## Peer dependencies
The consuming app provides these (all BM apps already have them):
`react`, `@supabase/supabase-js`, `@simplewebauthn/browser`.

## Install (per app)
```jsonc
// package.json — pin an exact tag; bump deliberately per app:
"@bm/client": "github:Blocky2769/bm-client#v1.0.0"
```
Then `npm install`. No npm registry / publish step — npm installs straight from the
GitHub tag, and Netlify's normal `npm install` picks it up.

## Release a change
1. Edit `src/*`, commit.
2. `git tag v1.1.0 && git push --tags` (or GitHub Desktop).
3. In each app you want to update: bump the `#v1.x.x` in package.json → `npm install`
   → commit → redeploy. Apps you don't touch stay on their pinned version.

## Local development against an app (before this repo is on GitHub)
Install as a local file dep — `--install-links` copies it in (so peer deps resolve):
```
npm install "file:../../bm-client" --install-links
```
⚠️ A `file:` dependency will NOT build on Netlify. Switch package.json to the
`github:…#tag` form (above) before deploying.
