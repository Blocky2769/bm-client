// BM update check, kit 1.0. The SAME file is used in every BM app: change it in bm-client/kit/bmUpdate.js and copy it out, don't edit one copy.
//
// An installed web app that is only switched away from (never closed) stays on the old version for days. This looks at the app's own small
// /version.json when the person comes back, at the start, and every 15 minutes while open. When a newer build is live it either
//  - updates quietly: only if the app allows it (auto), and the person was away 10+ minutes or has not touched the app since it opened,
//    and nothing is in progress; or
//  - shows a small bar: "New version ready. Update now".
// If package.json has "minVersion" and this phone is older, it covers the screen and asks for the update, but never while something is in progress.
// No signal, or no answer: nothing happens. It never reloads twice by itself for the same new version.

export const EVERY_MS = 15 * 60e3, AWAY_MS = 10 * 60e3, LATER_MS = 4 * 3600e3, ARRIVE_MS = 30e3;

const WORDS = {
  en: { ready: 'A new version is ready', now: 'Update now', later: 'Later', wait: 'Updating…', need: 'Update needed', needBody: 'This version is too old to keep working properly. Updating takes a few seconds.' },
  tpi: { ready: 'Nupela version i redi', now: 'Kisim nau', later: 'Bihain', wait: 'Wet liklik…', need: 'Yu mas kisim nupela version', needBody: 'Dispela version i olpela tumas na bai i no inap wok gut. Bai i no kisim longpela taim.' },
};

const nums = v => (/^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || '')) || []).slice(1).map(Number);
/** Is version a older than version b? Unreadable versions are never "older". */
export function older(a, b) {
  const x = nums(a), y = nums(b);
  if (x.length < 3 || y.length < 3) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}
/** What the server's version file means for this copy: null (nothing to do) or { build, required }. */
export function judge(current, live) {
  if (!live || typeof live.build !== 'string' || !/^v?\d+\.\d+\.\d+/.test(live.build)) return null;
  if (!current || /local/.test(current) || /local/.test(live.build) || live.build === current) return null;
  return { build: live.build, required: older(current, live.min) && !older(live.build, live.min) };   // a minimum nobody can reach yet never locks anyone out
}
/** Quietly, or with the bar? */
export function mayBeQuiet({ auto, busy, awayMs, untouched, triedBefore }) {
  return !!auto && !busy && !triedBefore && (awayMs >= AWAY_MS || untouched);
}

const BLOCKED = 9;
/** Has a screen asked the browser to warn before leaving (an unsaved recording, unsaved rates)? Asks those same guards, without leaving. */
export function leaveGuard() {
  const e = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
}
const later = ms => new Promise(r => setTimeout(r, ms));

/** Bring in the new version's saved files first (apps that open from a saved copy would otherwise reload into the OLD one). */
async function refreshWorker() {
  const reg = await navigator.serviceWorker?.getRegistration?.();
  if (!reg) return;
  await Promise.race([reg.update().catch(() => {}), later(15e3)]);
  const w = reg.installing || reg.waiting;
  if (!w) return;
  await new Promise(done => {
    const stop = setTimeout(done, 60e3);
    const look = () => {
      if (w.state === 'activated' || w.state === 'redundant') { clearTimeout(stop); done(); }
      else if (w.state === 'installed') { w.postMessage({ type: 'SKIP_WAITING' }); setTimeout(() => { clearTimeout(stop); done(); }, 3e3); }   // some workers wait on purpose: don't hang
    };
    w.addEventListener('statechange', look); look();
  });
}

/**
 * startUpdateCheck({ current, base, auto, isBusy, lang, skip, colour, ink })
 *  current  this copy's build, e.g. "v1.2.3 · abc1234" (the same text as "build" in version.json)
 *  auto     true = may update quietly when nothing can be lost; false = always ask with the bar
 *  isBusy   () => true while the app is doing something that a reload would lose (paying, uploading, playing)
 *  lang     () => 'tpi' for Tok Pisin, anything else is English
 *  reload   how to load the app again, for an app with its own safer way
 *  skip     () => true on pages where it must stay out of the way
 */
export function startUpdateCheck({ current, base = '/', auto = false, isBusy = () => false, lang = () => document.documentElement.lang, skip = () => false, reload = () => location.reload(), colour = '#1f2937', ink = '#fff' } = {}) {
  if (typeof window === 'undefined' || !current || /local/.test(current)) return () => {};
  let last = 0, arrivedAt = Date.now(), hiddenAt = 0, awayMs = 0, touchedAt = 0, typedAt = '', found = null, laterUntil = 0, bar = null, working = false, checking = false;
  const place = () => location.pathname + location.hash;
  const safe = (f, d) => { try { return f(); } catch { return d; } };
  const w = () => WORDS[safe(lang, 'en') === 'tpi' ? 'tpi' : 'en'];
  const tries = b => Number(safe(() => sessionStorage.getItem('bm_update_try:' + b), BLOCKED) || 0);    // storage blocked: never quietly
  const noteTry = (b, by = 1) => safe(() => sessionStorage.setItem('bm_update_try:' + b, String(Math.max(0, tries(b) + by))));

  const typing = () => {
    if (typedAt === place()) return true;                                                                // something was typed or picked on this page
    const el = document.activeElement;
    return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  };
  const inUse = () => safe(isBusy, true) || typing()
    || !!document.querySelector('dialog[open],[role="dialog"]:not([data-bm-update]),[aria-modal="true"]:not([data-bm-update]),[aria-busy="true"]');
  const playing = () => [...document.querySelectorAll('audio,video')].some(m => (!m.paused && !m.ended && !m.muted) || m.srcObject);
  const busy = () => inUse() || playing();

  const clear = () => { bar?.remove(); bar = null; };
  function draw(full) {
    clear();
    const t = w(), box = document.createElement('div'), card = document.createElement('div'), text = document.createElement('div'), go = document.createElement('button');
    box.setAttribute('data-bm-update', full ? 'full' : 'bar');
    if (full) { box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true'); box.setAttribute('aria-label', t.need); } else box.setAttribute('role', 'status');
    box.style.cssText = full
      ? 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.75)'
      : 'position:fixed;left:0;right:0;top:0;z-index:2147483000;display:flex;justify-content:center;padding:max(12px,env(safe-area-inset-top)) 12px 0;pointer-events:none';
    card.style.cssText = `pointer-events:auto;box-sizing:border-box;width:100%;max-width:440px;display:flex;gap:8px;align-items:center;${full ? 'flex-direction:column;text-align:center;padding:24px;' : 'padding:8px 8px 8px 16px;'}border-radius:16px;background:${colour};color:${ink};border:1px solid rgba(255,255,255,.25);box-shadow:0 8px 28px rgba(0,0,0,.35);font:600 15px/1.35 system-ui,-apple-system,sans-serif`;
    text.style.cssText = 'flex:1;min-width:0';
    if (full) {
      const h = document.createElement('div'), p = document.createElement('div');
      h.textContent = t.need; h.style.cssText = 'font-size:20px;font-weight:800;margin-bottom:6px';
      p.textContent = t.needBody; p.style.cssText = 'font-weight:400'; text.append(h, p);
    } else text.textContent = t.ready;
    go.type = 'button'; go.textContent = t.now;
    go.style.cssText = `flex:none;min-height:44px;padding:0 16px;border:0;border-radius:12px;background:${ink};color:${colour};font:800 15px system-ui,-apple-system,sans-serif;cursor:pointer${full ? ';margin-top:12px;width:100%' : ''}`;
    go.onclick = () => { go.disabled = true; go.textContent = w().wait; apply(false); };
    card.append(text, go);
    if (!full) {
      const x = document.createElement('button');
      x.type = 'button'; x.textContent = '×'; x.setAttribute('aria-label', t.later);
      x.style.cssText = 'flex:none;width:44px;height:44px;border:0;background:transparent;color:inherit;font:400 24px system-ui;cursor:pointer';
      x.onclick = () => { laterUntil = Date.now() + (found?.required ? AWAY_MS : LATER_MS); clear(); };
      card.append(x);
    }
    box.append(card); document.body.append(box); bar = box;
    if (full) go.focus();
  }

  async function apply(quiet) {
    if (working || !found) return;
    working = true;
    const startedAt = Date.now(), build = found.build;
    try { await refreshWorker(); } catch { /* reload anyway */ }
    const ask = () => { working = false; show(); };
    // the person started using the app while the new files were coming in: ask instead
    if (quiet && (busy() || touchedAt > startedAt || document.hidden || Date.now() - arrivedAt > 2 * ARRIVE_MS)) return ask();
    if (navigator.onLine === false) return ask();
    noteTry(build);                                                                                    // 'working' stays on while the page is leaving
    try { reload(); } catch { /* handled below */ }
    setTimeout(() => { noteTry(build, -1); ask(); }, 15e3);                                                                             // still here: it did not happen, so it doesn't count; offer it again
  }

  function show() {
    if (!found || working) return;
    if (safe(skip, false)) return clear();
    const n = tries(found.build) === BLOCKED ? 0 : tries(found.build), full = found.required && n < 2 && !busy();   // updated twice and still old: let them carry on
    if (!full && (Date.now() < laterUntil || (!found.required && n >= 2))) return;            // put off, or updating twice did not help
    if (!working && bar?.isConnected && !bar.querySelector('button:disabled') && bar.getAttribute('data-bm-update') === (full ? 'full' : 'bar')) return;
    draw(full);
  }

  async function check(force) {
    if (checking || working || document.hidden || navigator.onLine === false || (!force && Date.now() - last < EVERY_MS)) return;
    checking = true;
    try {
      const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 10e3);
      const r = await fetch(`${base}version.json?u=${Date.now()}`, { cache: 'no-store', signal: stop.signal }).finally(() => clearTimeout(timer));
      if (!r.ok) return;
      const live = await r.json();                                                                      // a web page instead of the file throws: ignored
      last = Date.now();
      found = judge(current, live);
      if (!found) return clear();
      if (safe(skip, false)) return;
      const arriving = Date.now() - arrivedAt < ARRIVE_MS;                                              // never under someone who is already reading
      if (mayBeQuiet({ auto, busy: busy(), awayMs: arriving ? awayMs : 0, untouched: arriving && !touchedAt, triedBefore: tries(found.build) > 0 })) apply(true); else show();
    } catch { /* weak signal: next time */ } finally { checking = false; }
  }

  const onVisible = () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (hiddenAt) { awayMs = Date.now() - hiddenAt; arrivedAt = Date.now(); hiddenAt = 0; }
    if (found) show();
    check(awayMs >= AWAY_MS);
  };
  const onTouch = () => { touchedAt = Date.now(); awayMs = 0; };
  const onType = e => { if (e.isTrusted) typedAt = place(); };
  const onOnline = () => check(false);
  const onStale = () => check(true);                                                                    // a screen's file is gone: a new version replaced it
  let hadWorker = !!navigator.serviceWorker?.controller;
  const onWorker = () => { if (hadWorker) check(true); hadWorker = true; };
  const tick = setInterval(() => { check(false); if (found?.required) show(); }, 20e3);
  const first = setTimeout(() => check(true), 3e3);
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('pageshow', onVisible);
  window.addEventListener('online', onOnline);
  window.addEventListener('vite:preloadError', onStale);
  window.addEventListener('pointerdown', onTouch, true);
  window.addEventListener('keydown', onTouch, true);
  window.addEventListener('input', onType, true);
  window.addEventListener('change', onType, true);
  navigator.serviceWorker?.addEventListener?.('controllerchange', onWorker);
  return () => {
    clearInterval(tick); clearTimeout(first); clear();
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('pageshow', onVisible);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('vite:preloadError', onStale);
    window.removeEventListener('pointerdown', onTouch, true);
    window.removeEventListener('keydown', onTouch, true);
    window.removeEventListener('input', onType, true);
    window.removeEventListener('change', onType, true);
    navigator.serviceWorker?.removeEventListener?.('controllerchange', onWorker);
  };
}
