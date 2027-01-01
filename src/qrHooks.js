// The two sides of a QR sign-in, for an app's own screens (see qr.js). The app draws; these keep the state.
import { useState, useEffect, useRef } from 'react';
import { startPairing, waitForApproval, sendCode, approvePairing } from './qr.js';

/** The waiting device. `active` = the QR tab is open. step: 'loading' | 'scan' | 'code' | 'ended'. problem: null or a qrText() key.
 *  While busy, keep the other sign-in tabs disabled. */
export function useQrSignIn(bm, active, onSignedIn) {
  const [s, setS] = useState({ step: 'loading', problem: null });
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState(0);
  const live = useRef(null);   // the pairing on screen, and the switch that ends it
  useEffect(() => {
    if (!active) return undefined;
    const ctl = new AbortController(), { signal } = ctl;
    let ends;
    const end = (problem) => { if (!signal.aborted) setS({ step: 'ended', problem }); };
    (async () => {
      let pairing;
      try { pairing = await startPairing(bm, { signal }); } catch { end('no_answer'); return; }
      if (signal.aborted) return;
      live.current = { pairing, signal };
      setS({ step: 'scan', problem: null, qrValue: pairing.qrValue });
      const lasts = await waitForApproval(bm, pairing, { signal });
      if (!lasts) { end('expired'); return; }
      if (signal.aborted) return;
      setS({ step: 'code', problem: null });
      ends = setTimeout(() => setS((x) => (x.step === 'code' ? { step: 'ended', problem: 'expired' } : x)), lasts * 1000);
    })();
    return () => { clearTimeout(ends); ctl.abort(); live.current = null; setS({ step: 'loading', problem: null }); setCode(''); };
  }, [active, run]);   // eslint-disable-line react-hooks/exhaustive-deps

  async function submit() {
    if (busy || code.length !== 6 || !live.current) return;
    const { pairing, signal } = live.current;
    setBusy(true); setS((x) => ({ ...x, problem: null }));
    try {
      const r = await sendCode(bm, pairing, code, { signal });
      if (signal.aborted) return;
      if (r.ok) { onSignedIn(); return; }
      setCode('');
      setS(r.left ? { step: 'code', problem: 'wrong', left: r.left } : { step: 'ended', problem: r.failed ? 'failed' : 'expired' });
    } catch { if (!signal.aborted) setS((x) => ({ ...x, problem: 'no_answer' })); }
    finally { setBusy(false); }
  }
  return {
    ...s, code, busy, submit,
    type: (v) => { setCode(String(v).replace(/\D/g, '').slice(0, 6)); setS((x) => ({ ...x, problem: null })); },
    again: () => { if (!busy) setRun((n) => n + 1); },
  };
}

/** The signed-in phone. step: 'ask' | 'busy' | 'code' | 'finished'. problem: null | 'old' | 'expired' | 'error' (qrText() key: 'pair_' + problem). */
export function useQrApprove(bm, pid) {
  const [last, setLast] = useState({});   // what happened to last.pid: another link starts afresh
  const s = last.pid === pid ? last : { step: 'ask', problem: null };
  useEffect(() => {
    if (s.step !== 'code') return undefined;
    const timer = setTimeout(() => setLast({ pid, step: 'finished', problem: null }), s.lasts * 1000);
    return () => clearTimeout(timer);
  }, [s.step, s.lasts, pid]);
  async function approve() {
    setLast({ pid, step: 'busy', problem: null });
    const r = await approvePairing(bm, pid);
    setLast((x) => (x.pid !== pid ? x : r.code ? { pid, step: 'code', problem: null, ...r } : { pid, step: 'ask', problem: r.problem }));
  }
  return { ...s, approve };
}
