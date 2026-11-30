// Promise locks and the wake-time rehydration barrier.

// ---------- Promise lock ----------

export const lockChains = new Map();

export function withLock(key, fn) {
  const prev = lockChains.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => fn());
  const chain = next.finally(() => {
    if (lockChains.get(key) === chain) lockChains.delete(key);
  });
  // NEW-BUG-3 — `chain` (the finallyPromise stored in lockChains) has no
  // rejection handler between lock tasks: it's only "handled" when the NEXT
  // withLock call does prev.catch(()=>{}) on it. In the window between those
  // two calls DevTools reports an unhandled rejection. Attaching .catch here
  // closes that window without swallowing the rejection seen by awaiting callers
  // (those await `next`, a separate promise branch).
  chain.catch(() => {});
  lockChains.set(key, chain);
  // M-1 / L-7 — guard `next` too so a future non-awaited withLock() call
  // surfaces its rejection as a visible warning instead of silence.
  next.catch(e => console.warn('[Potatofy] lock task rejected:', key, e && e.message ? e.message : e));
  return next;
}

// Every SW wake re-runs the entry module. startWake() kicks off rehydration
// eagerly; anything that needs the restored in-memory state (tab activity,
// stats hot buffer, boosted tabs, calibration, dirty tabs) awaits
// _wakeReady first. It resolves even if rehydration fails (logged).
export let _resolveWake;
export const _wakeReady = new Promise((resolve) => { _resolveWake = resolve; });

export function startWake(rehydrate) {
  rehydrate()
    .catch(e => console.error('[Potatofy] wake-rehydrate failed', e))
    .then(() => _resolveWake());
}
