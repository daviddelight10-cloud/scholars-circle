// Friend streak pairs — two users building a shared flame.
// Day definition: UTC. A pair is a shared clock, so per-user timezones can't
// apply — both partners are judged against the same midnight.
import { prisma } from "../db.js";

const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);
const utcYesterday = () => utcDay(new Date(Date.now() - 86400000));

// Canonical pair ordering keeps the unique constraint simple — lower id is A.
// Shared-streak milestones: both partners are paid, the circle sees it.
export const PACT_MILESTONES = [
  { days: 3, xp: 20 },
  { days: 7, xp: 50, badge: "pact_7" },
  { days: 14, xp: 100 },
  { days: 30, xp: 250, badge: "pact_30" },
  { days: 60, xp: 500 },
  { days: 100, xp: 1000 },
];
export const nextMilestone = (streak) => PACT_MILESTONES.find((m) => m.days > streak) || null;

async function payMilestone(pair, finisherId, m) {
  try {
    const { addLeagueXP, awardBadge } = await import("./badges.js");
    const { sendPushToUser } = await import("./pushSender.js");
    const { postArenaActivity } = await import("./arenaFeed.js");
    const ids = [pair.userAId, pair.userBId];
    const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true, username: true } });
    const nameOf = (id) => users.find((u) => u.id === id)?.fullName || users.find((u) => u.id === id)?.username || "Your partner";
    for (const id of ids) {
      await prisma.userProgress.upsert({ where: { userId: id }, update: { xp: { increment: m.xp } }, create: { userId: id, xp: m.xp } });
      // Both ledgers — keep totalXp in step with progress.xp or the profile
      // and the leaderboard tell different stories.
      await prisma.user.update({ where: { id }, data: { totalXp: { increment: m.xp } } }).catch(() => {});
      await addLeagueXP(id, m.xp, { source: "pact", dedupeKey: `pact:${pair.id}:${m.days}:${id}` }).catch(() => {});
      if (m.badge) await awardBadge(id, m.badge).catch(() => {});
      const other = id === pair.userAId ? pair.userBId : pair.userAId;
      sendPushToUser(id, {
        title: `${m.days}-day pact with ${nameOf(other)} 🔥`,
        body: `Both of you showed up ${m.days} days running — +${m.xp} XP each.`,
        tag: `pact-milestone-${pair.id}`,
        data: { tab: "arena" },
      }, { category: "social", inbox: true }).catch(() => {});
    }
    await postArenaActivity(finisherId, `and ${nameOf(finisherId === pair.userAId ? pair.userBId : pair.userAId)} hit a ${m.days}-day streak pact 🔥`);
  } catch (e) {
    console.warn("[streakPairs] milestone failed:", e?.message);
  }
}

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
      const hit = data.streak && PACT_MILESTONES.find((m) => m.days === data.streak);
      if (hit) payMilestone(p, userId, hit);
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
