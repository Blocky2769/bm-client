# Changelog — @bm/client

- **kit 1.0** (24 Dec 2026) — `kit/bmUpdate.js`: the update check every BM app carries (a copy, not an import, so apps on an older @bm/client get it without a sign-in upgrade). No change to `src/`, so no new package version.
- **v1.19.1** (7 Dec 2026) — `wallet.pay(payee, amount, ref, idem?)` now always sends an idempotency key (yours, or a new one) and retries once, with the same key, if the network drops. Needed before BM IdP turns on `BM_WALLET_REQUIRE_IDEM`.
- **v1.19.0** (7 Dec 2026) — S3: every sign-in (`verifyOtp`, `loginEmail`, `webauthnLogin`) sends this device's random BM device key (`deviceKey()`, kept in localStorage as `bm_device_key`). A sign-in from a phone or browser the BM ID has never used makes BM ID 1.15.0 pause cash-outs and payments to other people for 72 hours; the sign-in still works and resolves with `new_device_hold: { until }` so the app can say so. Wallet calls refused during a hold throw an error with `status` 423, `message` 'new_device_hold' and `until`.
- **v1.18.3** (8 Nov 2026) — docs only, no code change: README section on the `signed_out` answer that sign-in calls can give since v1.18.2, and what apps must do with it.
- **v1.18.2** (8 Nov 2026) — map labels shown as text (cross-site scripting fix); a logout beats a token refresh in flight; a sign-out in one tab signs the others out; "Pay now" top-up link only to https on blockchainmelanesia.com (or `payHosts`). Sign-in calls can now resolve `{ ok: false, error: 'signed_out' }`.
- Earlier versions: see the git tags and commit messages.
