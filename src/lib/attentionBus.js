import { useSyncExternalStore } from "react";

/**
 * Central attention orchestrator — the app's answer to "everything slides up
 * at once when you open it".
 *
 * The problem before this existed: the welcome/streak sheet, the orb's mood
 * check-in, teaser bubbles, the install prompt and the push banner each ran
 * on independent blind timers (2.6s / 2.8s / 5s / 19s…) and all fired into
 * the same first seconds of a session — overlapping each other and the orb.
 *
 * The model here is a simple claim counter:
 * - any modal-ish surface CLAIMS attention while it is open (almost all of
 *   them do so automatically through useOverlayBackClose),
 * - attention-seeking surfaces (orb bubbles, mood check-in, install prompt)
 *   subscribe and only appear while the counter is zero,
 * - sequencing emerges naturally: the welcome sheet claims first, and the
 *   orb's check-in becomes eligible the moment the user dismisses it —
 *   one thing at a time, in priority order, instead of a race.
 *
 * Counter-based rather than boolean so stacked/nested sheets can't release
 * each other's claim early.
 */

const listeners = new Set();
const claims = new Map(); // id -> debug label
let seq = 0;

function emit() {
  listeners.forEach((fn) => { try { fn(); } catch {} });
}

/**
 * Claim attention until the returned release function is called.
 * @param {string} label debug label (which surface holds the claim)
 * @returns {() => void} release — idempotent
 */
export function claimAttention(label = "surface") {
  const id = ++seq;
  claims.set(id, label);
  emit();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (claims.delete(id)) emit();
  };
}

/** Imperative read for timers/callbacks outside React. */
export function attentionBusy() {
  return claims.size > 0;
}

export function subscribeAttention(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Reactive hook — true while any surface holds a claim. */
export function useAttentionBusy() {
  return useSyncExternalStore(subscribeAttention, attentionBusy, () => false);
}
