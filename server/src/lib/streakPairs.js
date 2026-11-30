// Friend streak pairs — two users building a shared flame.
// Day definition: UTC. A pair is a shared clock, so per-user timezones can't
// apply — both partners are judged against the same midnight.
import { prisma } from "../db.js";

const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);
const utcYesterday = () => utcDay(new Date(Date.now() - 86400000));

// Canonical pair ordering keeps the unique constraint simple — lower id is A.
export const canon = (x, y) => (x < y ? [x, y] : [y, x]);

export async function findPair(a, b) {
  const [userAId, userBId] = canon(a, b);
  return prisma.streakPair.findUnique({ where: { userAId_userBId: { userAId, userBId } } });
}

export async function createInvite(fromId, toId) {
  if (fromId === toId) return { error: "self" };
  const existing = await findPair(fromId, toId);
  if (existing && existing.status !== "ended") return { error: "exists", pair: existing };
  const [userAId, userBId] = canon(fromId, toId);
  const pair = existing
    ? await prisma.streakPair.update({ where: { id: existing.id }, data: { status: "pending", streak: 0, lastBothDay: null, aStudiedDay: null, bStudiedDay: null, inviterId: fromId } })
    : await prisma.streakPair.create({ data: { userAId, userBId, inviterId: fromId } });
  return { pair, inviterId: fromId };
}

// Called from updateUniversalStreak whenever a user genuinely studies.
// Ticks every active pair they belong to: marks their day, and when both
// partners have the same UTC day, the shared streak advances once per day.
export async function tickPairsForUser(userId) {
  try {
    const today = utcDay();
    const pairs = await prisma.streakPair.findMany({
      where: { status: "active", OR: [{ userAId: userId }, { userBId: userId }] },
    });
    for (const p of pairs) {
      const isA = p.userAId === userId;
      const myField = isA ? "aStudiedDay" : "bStudiedDay";
      const partnerDay = isA ? p.bStudiedDay : p.aStudiedDay;
      const data = { [myField]: today };

      if (partnerDay === today && p.lastBothDay !== today) {
        // Both in today — the streak advances exactly once per shared day.
        const continued = p.lastBothDay === utcYesterday();
        data.streak = continued ? p.streak + 1 : 1;
        data.lastBothDay = today;
        data.best = Math.max(p.best || 0, data.streak);
      } else if (partnerDay !== today && p.lastNudgeDay !== today) {
        // I'm in, partner isn't — one nudge per pair per day.
        data.lastNudgeDay = today;
        const partnerId = isA ? p.userBId : p.userAId;
        const me = await prisma.user.findUnique({ where: { id: userId }, select: { fullName: true, username: true } });
        import("./pushSender.js").then(({ sendPushToUser }) => {
          const n = p.streak > 0 ? `your ${p.streak}-day flame` : "your friend streak";
          sendPushToUser(partnerId, {
            title: `${me?.fullName || me?.username || "Your partner"} studied today`,
            body: `Don't drop ${n} — one practice run keeps it alive.`,
            tag: `streakpair-${p.id}`,
            data: { tab: "arena" },
          }, { category: "social", inbox: true }).catch(() => {});
        }).catch(() => {});
      }
      await prisma.streakPair.update({ where: { id: p.id }, data });
    }
  } catch (e) {
    console.warn("[streakPairs] tick failed:", e?.message);
  }
}

// Display-time derivation: a streak is only alive if the last shared day is
// today or yesterday. Nothing is written — the next mutual study day resumes
// from whatever the honest streak is.
export function liveStreak(pair) {
  if (!pair?.lastBothDay) return 0;
  const today = utcDay();
  if (pair.lastBothDay === today || pair.lastBothDay === utcYesterday()) return pair.streak;
  return 0;
}
