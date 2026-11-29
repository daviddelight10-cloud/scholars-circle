// Scholar's golden orb — the app's AI mascot. Shared by the PDF reader chat,
// the global Scholar sheet, the AI tutor, and any surface that speaks for the AI.
//
// `state` drives both motion AND expression — the orb has a face (glossy dark
// eyes + mouth inside the glass) and each mood changes it:
//   "thinking"  pulse + eyes glance up, flat mouth
//   "greeting"  entrance pop
//   "celebrate" spin + ^_^ eyes + open grin
//   "oops"      wobble + squinted worried eyes + wince
//   "excited"   bounce + wide eyes + grin
//   "sleepy"    dimmed settle + closed lids + tiny yawn
//   "speaking"  irregular mouth flutter — use while TTS/audio plays
//   "listening" attentive sway, slight head tilt, wide eyes — use while recording
// Open eyes blink on a ~4.4s cycle, desynchronized per instance — the small
// detail that reads "alive". One-shot states (greeting/celebrate/oops) replay
// by remounting or re-setting the state after clearing it.
//
// `alive` opts the orb into its idle life — a slow breath-bob with an occasional
// squash-and-stretch hop baked into a 9s cycle. Use it for hero placements
// (FABs, empty states); chat-row orbs stay still so a thread doesn't boil.
//
// The orb is layered: deep gold marble base, a slowly-rotating iridescent
// sheen (oil-on-water shimmer), a specular hotspot for a glass look, and the
// face on top. The face scales sub-linearly — small orbs get proportionally
// bigger features so expressions survive at chat-row sizes. Eyes follow the
// cursor, and pressing the orb squashes it (scale composes with transform
// animations, so squash survives moods). Offscreen orbs pause every animation
// via a shared IntersectionObserver.

import { useEffect, useRef, useState } from "react";

let injected = false;
function ensureOrbStyles() {
  if (injected || typeof document === "undefined") return;
  injected = true;
  const el = document.createElement("style");
  el.dataset.scOrbStyles = "1";
  el.textContent = `
@keyframes sc-orb-pulse { 0%,100% { transform: scale(1); filter: brightness(1); } 50% { transform: scale(1.12); filter: brightness(1.15); } }
@keyframes sc-orb-greet { 0% { transform: scale(0) rotate(-30deg); opacity: 0; } 55% { transform: scale(1.18) rotate(8deg); opacity: 1; } 75% { transform: scale(0.94) rotate(-4deg); } 100% { transform: scale(1) rotate(0); opacity: 1; } }
@keyframes sc-orb-celebrate { 0% { transform: scale(1) rotate(0); filter: brightness(1); } 30% { transform: scale(1.28) rotate(140deg); filter: brightness(1.55); } 60% { transform: scale(0.92) rotate(300deg); filter: brightness(1.2); } 100% { transform: scale(1) rotate(360deg); filter: brightness(1); } }
@keyframes sc-orb-oops { 0%,100% { transform: translateX(0) rotate(0); } 20% { transform: translateX(-14%) rotate(-12deg); } 45% { transform: translateX(12%) rotate(10deg); } 65% { transform: translateX(-8%) rotate(-7deg); } 85% { transform: translateX(5%) rotate(4deg); } }
@keyframes sc-orb-excited { 0%,100% { transform: translateY(0) scale(1); } 30% { transform: translateY(-16%) scale(1.05); } 55% { transform: translateY(0) scale(0.96); } 75% { transform: translateY(-8%) scale(1.02); } }
@keyframes sc-orb-sleepy { 0%,100% { transform: translateY(0) scale(0.94); filter: brightness(0.55) saturate(0.8); } 50% { transform: translateY(1.5px) scale(0.93); filter: brightness(0.62) saturate(0.8); } }
@keyframes sc-orb-speak-body { 0%,100% { transform: translateY(0) scale(1); } 50% { transform: translateY(-1.5%) scale(1.015); } }
@keyframes sc-orb-listen { 0%,100% { transform: rotate(-2.5deg) scale(1.01); } 50% { transform: rotate(-5deg) scale(1.045); } }
@keyframes sc-orb-talk { 0% { transform: scaleY(0.5); } 28% { transform: scaleY(1.15); } 44% { transform: scaleY(0.7); } 62% { transform: scaleY(1.2); } 80% { transform: scaleY(0.55); } 100% { transform: scaleY(0.9); } }
@keyframes sc-orb-nod { 0%,100% { transform: translateY(0) scale(1); } 35% { transform: translateY(7%) scale(0.97,0.93); } 70% { transform: translateY(-2%) scale(1.01); } }
@keyframes sc-orb-satisfied { 0% { transform: scale(1.05); filter: brightness(1.18); } 100% { transform: scale(1); filter: brightness(1); } }
@keyframes sc-orb-ecstatic { 0% { transform: scale(1) rotate(0); filter: brightness(1); } 25% { transform: scale(1.35) rotate(180deg) translateY(-5%); filter: brightness(1.7); } 52% { transform: scale(0.94) rotate(360deg); filter: brightness(1.15); } 74% { transform: scale(1.16) rotate(360deg) translateY(-8%); filter: brightness(1.45); } 100% { transform: scale(1) rotate(360deg); filter: brightness(1); } }
@keyframes sc-orb-concerned { 0%,100% { transform: rotate(3deg) translateY(1%); filter: brightness(0.94); } 50% { transform: rotate(5.5deg) translateY(2.5%); filter: brightness(0.9); } }
/* Reading sweep — the eyes scan a line left→right, snap back, micro-pause.
   Percentages are of each eye's own width, so the sweep scales with size. */
@keyframes sc-orb-reading { 0% { transform: translateX(-42%); } 68% { transform: translateX(42%); } 76% { transform: translateX(-42%); } 100% { transform: translateX(-42%); } }
@keyframes sc-orb-alive { 0%,60%,100% { transform: translateY(0) scale(1,1); } 14% { transform: translateY(-2.2%) scale(1,1); } 28% { transform: translateY(0) scale(1,1); } 42% { transform: translateY(-1.8%) scale(1,1); } 56% { transform: translateY(0) scale(1,1); } 66% { transform: translateY(0) scale(1.08,0.85); } 73% { transform: translateY(-9%) scale(0.96,1.06); } 80% { transform: translateY(0) scale(1.05,0.88); } 86% { transform: translateY(-1.6%) scale(0.99,1.02); } 92% { transform: translateY(0) scale(1,1); } }
@keyframes sc-orb-sheen { to { transform: rotate(360deg); } }
@keyframes sc-orb-blink { 0%, 90%, 100% { transform: scaleY(1); } 94% { transform: scaleY(0.06); } }
@keyframes sc-orb-face-in { from { opacity: 0; transform: scale(0.92); } to { opacity: 1; transform: scale(1); } }
.sc-orb-mood-thinking { animation: sc-orb-pulse 1.4s ease-in-out infinite; }
.sc-orb-mood-greeting { animation: sc-orb-greet 0.55s cubic-bezier(0.3,1.5,0.5,1) both; }
.sc-orb-mood-celebrate { animation: sc-orb-celebrate 0.9s cubic-bezier(0.34,1.4,0.5,1) 1; }
.sc-orb-mood-oops { animation: sc-orb-oops 0.55s ease-in-out 1; }
.sc-orb-mood-excited { animation: sc-orb-excited 0.7s ease-in-out infinite; }
.sc-orb-mood-sleepy { animation: sc-orb-sleepy 4.5s ease-in-out infinite; }
.sc-orb-mood-speaking { animation: sc-orb-speak-body 0.9s ease-in-out infinite; }
.sc-orb-mood-listening { animation: sc-orb-listen 2.6s ease-in-out infinite; }
.sc-orb-mood-nod { animation: sc-orb-nod 0.5s ease-in-out 1; }
.sc-orb-mood-satisfied { animation: sc-orb-satisfied 0.8s ease-out 1; }
.sc-orb-mood-ecstatic { animation: sc-orb-ecstatic 1.3s cubic-bezier(0.34,1.4,0.5,1) 1; }
.sc-orb-mood-concerned { animation: sc-orb-concerned 3s ease-in-out infinite; }
.sc-orb-eye-reading { animation: sc-orb-reading 1.9s ease-in-out infinite; }
.sc-orb-alive { animation: sc-orb-alive 9s ease-in-out infinite; }
.sc-orb-face-in { animation: sc-orb-face-in 0.16s ease-out both; }
.sc-orb-mouth-talk { animation: sc-orb-talk 0.42s linear infinite; transform-origin: center; }
/* Frozen when scrolled out of view — a long thread of orbs costs nothing */
.sc-orb-offscreen, .sc-orb-offscreen * { animation-play-state: paused !important; }
.sc-orb-sheen {
  position: absolute; inset: -35%; pointer-events: none;
  background: conic-gradient(from 0deg,
    transparent 0deg, rgba(130,205,255,0.30) 55deg, rgba(255,140,235,0.26) 135deg,
    rgba(150,255,175,0.24) 215deg, rgba(255,205,130,0.28) 295deg, transparent 360deg);
  animation: sc-orb-sheen 7.5s linear infinite;
}
.sc-orb-spec {
  position: absolute; top: 10%; left: 17%; width: 36%; height: 24%;
  border-radius: 50%; pointer-events: none;
  background: radial-gradient(closest-side, rgba(255,255,255,0.9), rgba(255,255,255,0));
}
`;
  document.head.appendChild(el);
}
ensureOrbStyles();

const MOOD_CLASS = {
  thinking: "sc-orb-mood-thinking",
  greeting: "sc-orb-mood-greeting",
  celebrate: "sc-orb-mood-celebrate",
  oops: "sc-orb-mood-oops",
  excited: "sc-orb-mood-excited",
  sleepy: "sc-orb-mood-sleepy",
  speaking: "sc-orb-mood-speaking",
  listening: "sc-orb-mood-listening",
  nod: "sc-orb-mood-nod",
  satisfied: "sc-orb-mood-satisfied",
  ecstatic: "sc-orb-mood-ecstatic",
  concerned: "sc-orb-mood-concerned",
};

// Face expressions per mood — eyes and mouth shapes drawn as divs, scaled off
// a 52px design unit so the face holds at any `size`.
const FACES = {
  idle:      { eye: "open",   mouth: "smile" },
  thinking:  { eye: "lookup", mouth: "flat"  },
  greeting:  { eye: "open",   mouth: "smile" },
  celebrate: { eye: "happy",  mouth: "grin"  },
  oops:      { eye: "squint", mouth: "wince" },
  excited:   { eye: "wide",   mouth: "grin"  },
  sleepy:    { eye: "closed", mouth: "yawn"  },
  speaking:  { eye: "reading", mouth: "talk" },
  listening: { eye: "wide",   mouth: "smile" },
  nod:       { eye: "happy",  mouth: "smile" },
  satisfied: { eye: "happy",  mouth: "smile" },
  ecstatic:  { eye: "happy",  mouth: "grin"  },
  concerned: { eye: "soft",   mouth: "frown" },
};

const INK = "#37260a";

// ── Shared tracking: cursor gaze + offscreen pause ──────────────────────────
// One pointer listener and one IntersectionObserver serve every orb instance —
// per-orb listeners would multiply cost with thread length. Gaze writes to the
// DOM imperatively (no React re-renders on mousemove).
const orbRegistry = new Set();
let pointerActive = false;
let lastPointer = null;
let gazeRaf = 0;
let io = null;

function applyGaze() {
  gazeRaf = 0;
  if (!lastPointer) return;
  for (const rec of orbRegistry) {
    // eyesRef is read live — the face remounts on mood change, so a snapshot
    // element would go stale after the first expression swap.
    const eyesEl = rec.eyesRef?.current;
    if (!rec.el || !eyesEl || rec.el.classList.contains("sc-orb-offscreen")) continue;
    const r = rec.el.getBoundingClientRect();
    if (!r.width) continue;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height * 0.36; // gaze pivots around the eye line
    const dx = lastPointer.x - cx;
    const dy = lastPointer.y - cy;
    const dist = Math.hypot(dx, dy) || 1;
    const max = 2.2 * rec.u;
    const reach = Math.min(dist, 110) / 110; // eyes pin to edge direction ~110px out
    eyesEl.style.transform = `translate(${((dx / dist) * max * reach).toFixed(1)}px, ${((dy / dist) * max * reach).toFixed(1)}px)`;
  }
}

function attachPointer() {
  if (pointerActive || typeof window === "undefined") return;
  pointerActive = true;
  window.addEventListener("pointermove", (e) => {
    lastPointer = { x: e.clientX, y: e.clientY };
    if (!gazeRaf) gazeRaf = requestAnimationFrame(applyGaze);
  }, { passive: true });
}

function getObserver() {
  if (!io && typeof IntersectionObserver !== "undefined") {
    io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        en.target.classList.toggle("sc-orb-offscreen", !en.isIntersecting);
      }
    });
  }
  return io;
}

function registerOrb(rec) {
  orbRegistry.add(rec);
  attachPointer();
  getObserver()?.observe(rec.el);
}
function unregisterOrb(rec) {
  orbRegistry.delete(rec);
  io?.unobserve(rec.el);
}

function Eye({ kind, u, blink, blinkDelay, flip }) {
  const w = 9.5 * u, h = 11.5 * u;
  if (kind === "happy") return (
    <span style={{ width: w * 1.1, height: h * 0.6, borderTop: `${Math.max(1.6, 2.4 * u)}px solid ${INK}`, borderRadius: "50%" }} />
  );
  if (kind === "closed") return (
    <span style={{ width: w * 1.1, height: h * 0.6, borderBottom: `${Math.max(1.6, 2.4 * u)}px solid ${INK}`, borderRadius: "50%" }} />
  );
  const extra =
    kind === "squint" ? `scaleY(0.55) rotate(${flip ? -9 : 9}deg)` :
    kind === "wide"   ? "scale(1.14)" :
    kind === "soft"   ? "scaleY(0.82) translateY(5%)" :
    kind === "lookup" ? "scaleY(0.9) translateY(-14%)" : "";
  // Outer span carries the pose transform — the blink animates the inner eye's
  // own transform, so the pose survives the blink. Reading eyes instead sweep
  // the outer span horizontally (same composition, motion instead of pose).
  return (
    <span className={kind === "reading" ? "sc-orb-eye-reading" : undefined} style={{ display: "inline-flex", transform: extra || undefined }}>
      <span style={{
        width: w, height: h, borderRadius: "50%", position: "relative", flexShrink: 0,
        background: `radial-gradient(circle at 38% 30%, #7a5518, ${INK} 75%)`,
        animation: blink ? "sc-orb-blink 4.4s ease-in-out infinite" : undefined,
        animationDelay: blink ? `${blinkDelay + (flip ? 0.06 : 0)}s` : undefined,
      }}>
        <span style={{
          position: "absolute", top: "17%", right: "15%", width: "27%", height: "24%",
          borderRadius: "50%", background: "rgba(255,255,255,0.9)",
        }} />
      </span>
    </span>
  );
}

function Mouth({ kind, u }) {
  const shape = {
    smile: { width: 15 * u, height: 8 * u, borderRadius: "10% 10% 50% 50% / 12% 12% 95% 95%", background: INK },
    grin:  { width: 15 * u, height: 10.5 * u, borderRadius: "22% 22% 55% 55% / 28% 28% 80% 80%", background: INK },
    flat:  { width: 11 * u, height: Math.max(1.6, 2.4 * u), borderRadius: 99, background: INK },
    wince: { width: 9 * u, height: Math.max(1.5, 2.2 * u), borderRadius: 99, background: INK, transform: "rotate(-7deg)" },
    yawn:  { width: 5 * u, height: 5.6 * u, borderRadius: "50%", background: INK },
    talk:  { width: 8.5 * u, height: 9 * u, borderRadius: "46% 46% 54% 54% / 40% 40% 60% 60%", background: INK },
    frown: { width: 13 * u, height: 7 * u, borderRadius: "50% 50% 10% 10% / 95% 95% 12% 12%", background: INK },
  }[kind] || {};
  return (
    <span
      className={kind === "talk" ? "sc-orb-mouth-talk" : undefined}
      style={{ display: "block", ...shape }}
    />
  );
}

export default function AiOrb({ size = 18, pulsing = false, state, alive = false, style }) {
  // `pulsing` is the legacy alias for the thinking state — motion AND face
  // must agree, so it maps onto the full thinking mood rather than just the
  // animation class.
  const effState = state || (pulsing ? "thinking" : "idle");
  const mood = MOOD_CLASS[effState] || "";
  const face = FACES[effState] || FACES.idle;
  // Sub-linear feature scaling: below ~26px the face would shrink into noise,
  // so small orbs get proportionally bigger eyes and mouth (mascot proportions).
  const u = Math.max(size / 52, 0.5);
  // Negative random delay desynchronizes blinks across orbs — a row of them
  // no longer blinks in lockstep.
  const [blinkDelay] = useState(() => -(Math.random() * 4.4));
  const [pressed, setPressed] = useState(false);
  const rootRef = useRef(null);
  const eyesRef = useRef(null);

  useEffect(() => {
    const rec = { el: rootRef.current, eyesRef, u };
    if (rec.el) registerOrb(rec);
    return () => unregisterOrb(rec);
  }, [u]);

  // Hosts that drag (the Scholar FAB) capture the pointer mid-press — the
  // orb's own pointerup/leave may never fire. A window-level release while
  // pressed guarantees the squash always relaxes.
  useEffect(() => {
    if (!pressed) return;
    const release = () => setPressed(false);
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
    };
  }, [pressed]);

  const faceKey = `${face.eye}-${face.mouth}`;
  return (
    <div
      ref={rootRef}
      aria-hidden="true"
      className={alive ? "sc-orb-alive" : undefined}
      onPointerDown={() => setPressed(true)}
      onPointerUp={() => setPressed(false)}
      onPointerCancel={() => setPressed(false)}
      onPointerLeave={() => setPressed(false)}
      style={{
        width: size,
        height: size,
        flexShrink: 0,
        position: "relative",
        // `scale` is independent of `transform` — the press squash composes
        // with the mood/alive animations instead of fighting them.
        scale: pressed ? "1.1 0.84" : "1 1",
        transition: "scale 0.13s ease-out",
        ...style,
      }}
    >
      <div
        className={mood || undefined}
        style={{
          position: "absolute", inset: 0,
          borderRadius: "50%",
          overflow: "hidden",
          isolation: "isolate",
          background: "radial-gradient(circle at 30% 26%, #FFF3D0, #FFCA5F 30%, #F5A623 55%, #B06F0A 88%, #7A4D06 100%)",
          boxShadow:
            "inset 0 -3px 5px rgba(95,48,0,0.4), inset 0 1px 2px rgba(255,255,255,0.6), 0 0 10px rgba(245,166,35,0.5)",
        }}
      >
        <span className="sc-orb-sheen" />
        <span className="sc-orb-spec" />
        {/* Keyed remount — the fast fade-in masks the shape swap when the
            mood changes, reading as a micro-expression instead of a pop. */}
        <div key={faceKey} className="sc-orb-face-in" style={{ position: "absolute", inset: 0 }}>
          <span
            ref={eyesRef}
            style={{
              position: "absolute", top: size * 0.30, left: 0, right: 0,
              display: "flex", justifyContent: "center", gap: 7 * u,
            }}>
            <Eye kind={face.eye} u={u} blink={["open", "lookup", "reading", "soft"].includes(face.eye)} blinkDelay={blinkDelay} />
            <Eye kind={face.eye} u={u} blink={["open", "lookup", "reading", "soft"].includes(face.eye)} blinkDelay={blinkDelay} flip />
          </span>
          <span style={{ position: "absolute", top: size * 0.60, left: 0, right: 0, display: "flex", justifyContent: "center" }}>
            <Mouth kind={face.mouth} u={u} />
          </span>
        </div>
      </div>
    </div>
  );
}
