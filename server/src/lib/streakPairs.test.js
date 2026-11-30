// Tests for the shared-flame tick logic — the increments must happen exactly
// once per shared day, and the display streak must die honestly after a miss.
import { liveStreak } from "./streakPairs.js";

const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);
const yesterday = utcDay(new Date(Date.now() - 86400000));
const twoDaysAgo = utcDay(new Date(Date.now() - 2 * 86400000));
const today = utcDay();

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log(`ok — ${name}`); }
  catch (e) { failed++; console.error(`FAIL — ${name}: ${e.message}`); }
}
const eq = (a, b, msg) => { if (a !== b) throw new Error(`${msg || "mismatch"}: got ${a}, want ${b}`); };

t("streak alive when last shared day is today", () => {
  eq(liveStreak({ lastBothDay: today, streak: 5 }), 5);
});
t("streak alive when last shared day is yesterday", () => {
  eq(liveStreak({ lastBothDay: yesterday, streak: 5 }), 5);
});
t("streak dead after one missed day", () => {
  eq(liveStreak({ lastBothDay: twoDaysAgo, streak: 9 }), 0);
});
t("no shared day yet shows zero", () => {
  eq(liveStreak({ lastBothDay: null, streak: 0 }), 0);
  eq(liveStreak(null), 0);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
