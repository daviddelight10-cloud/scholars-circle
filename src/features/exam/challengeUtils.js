// Shared display helpers for exam challenges (landing page, ExamHub strip,
// group Play cards). Pure functions so they're unit-testable.

/** "3h 20m left" | "2d left" | "Ended" | null when there's no deadline. */
export function fmtDeadline(deadline, now = new Date()) {
  if (!deadline) return null;
  const ms = new Date(deadline) - now;
  if (ms <= 0) return "Ended";
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  if (h >= 48) return `${Math.floor(h / 24)}d left`;
  if (h >= 1) return `${h}h ${m}m left`;
  return `${Math.max(1, m)}m left`;
}

/** "42s" | "3m 5s" | "—" */
export function fmtDuration(ms) {
  if (ms == null) return "—";
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** Absolute origin-qualified share URL for a challenge token.
 *  Daily challenges link under /daily/ — the URL should read as fun as the thing it points to. */
export function challengeUrl(token, { daily = false, origin = (typeof window !== "undefined" ? window.location.origin : "") } = {}) {
  return `${origin}/${daily ? "daily" : "exam"}/${token}`;
}

/** Copy for sharing a daily challenge (WhatsApp / native share / copy). */
export function dailyShareText({ questions, url, pct = null } = {}) {
  const head = pct != null
    ? `I scored ${pct}% on today's Scholar's Circle Daily Challenge ⚡ Think you can beat me?`
    : `⚡ Today's Scholar's Circle Daily Challenge${questions ? ` — ${questions} questions` : ""}. Take it and see where you rank!`;
  return `${head} ${url}`;
}

export const whatsappShareUrl = (text) => `https://wa.me/?text=${encodeURIComponent(text)}`;

/** Motivation line for a finisher, from where they landed on the board. */
export function finishMessage({ rank, takers, pct }) {
  if (takers > 1 && rank === 1) return { tone: "gold", title: "You're #1 right now", sub: "Defend your crown — share the link and watch who tries to take it." };
  if (takers > 2 && rank <= 3) return { tone: "gold", title: "On the podium!", sub: "Top three. One sharper run and the crown is yours." };
  if (takers <= 1) return { tone: "gold", title: "First one in — you set the bar", sub: "Everyone who joins now has to beat you. Send the link." };
  if (pct >= 80) return { tone: "green", title: "Sharp. Really sharp.", sub: "That score puts you well ahead of the pack." };
  if (pct >= 50) return { tone: "green", title: "Solid run", sub: "A little more revision and you're on the podium tomorrow." };
  return { tone: "blue", title: "Every miss is a map", sub: "Review the ones you missed below — that's exactly how top scorers are made." };
}

/** Can the current user still enter the runner for this challenge meta? */
export function canTakeChallenge(meta, mine = meta?.mine) {
  if (!meta || meta.closed) return false;
  if (meta.scoring === "first" && mine) return false; // first attempt already used
  return true;
}
