// Friend streak pairs — invites, responses, the shared flame.
// The tick itself lives in lib/streakPairs.js, hooked into updateUniversalStreak.
import { Router } from "express";
import { prisma } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { createInvite, liveStreak, nextMilestone, PACT_MILESTONES } from "../lib/streakPairs.js";
import { publicUser, AUTHOR_SELECT } from "../lib/social.js";

const router = Router();
const utcDay = () => new Date().toISOString().slice(0, 10);

// GET /api/arena/streakpair — my pair (any live state) with partner profile.
router.get("/streakpair", requireAuth, async (req, res) => {
  try {
    const pair = await prisma.streakPair.findFirst({
      where: { status: { in: ["pending", "active"] }, OR: [{ userAId: req.user.sub }, { userBId: req.user.sub }] },
    });
    if (!pair) return res.json({ pair: null });
    const partnerId = pair.userAId === req.user.sub ? pair.userBId : pair.userAId;
    const partnerRow = await prisma.user.findUnique({
      where: { id: partnerId },
      select: { ...AUTHOR_SELECT, progress: { select: { xp: true, streak: true } } },
    });
    const partner = { ...publicUser(partnerRow), fullName: partnerRow?.fullName, username: partnerRow?.username, xp: partnerRow?.progress?.xp || 0, soloStreak: partnerRow?.progress?.streak || 0 };
    const today = utcDay();
    const streak = liveStreak(pair);
    const partnerStudiedToday = (pair.userAId === partnerId ? pair.aStudiedDay : pair.bStudiedDay) === today;
    const iStudiedToday = (pair.userAId === req.user.sub ? pair.aStudiedDay : pair.bStudiedDay) === today;
    const next = nextMilestone(streak);
    const prevDays = [...PACT_MILESTONES].reverse().find((m) => m.days <= streak)?.days || 0;
    const midnight = new Date(); midnight.setUTCHours(24, 0, 0, 0);
    res.json({
      pair: {
        id: pair.id,
        status: pair.status,
        streak,
        best: pair.best,
        iAmInviter: pair.inviterId === req.user.sub,
        partnerStudiedToday,
        iStudiedToday,
        bothToday: partnerStudiedToday && iStudiedToday,
        // the flame is at risk when it's alive but today isn't complete yet
        atRisk: streak > 0 && !(partnerStudiedToday && iStudiedToday),
        msLeftToday: Math.max(0, midnight - Date.now()),
        next: next ? { days: next.days, xp: next.xp, from: prevDays } : null,
        partner,
      },
    });
  } catch (e) {
    res.status(500).json({ error: "Couldn't load streak pair" });
  }
});

// POST /api/arena/streakpair/invite { userId } — invite a partner.
router.post("/streakpair/invite", requireAuth, async (req, res) => {
  try {
    const { userId } = req.body || {};
    if (!userId) return res.status(400).json({ error: "userId required" });
    const target = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!target) return res.status(404).json({ error: "user not found" });
    const { pair, error } = await createInvite(req.user.sub, userId);
    if (error === "self") return res.status(400).json({ error: "Can't partner with yourself" });
    if (error === "exists") return res.status(409).json({ error: "pair_exists" });
    const me = await prisma.user.findUnique({ where: { id: req.user.sub }, select: { fullName: true, username: true } });
    import("../lib/pushSender.js").then(({ sendPushToUser }) => {
      sendPushToUser(userId, {
        title: `${me?.fullName || me?.username || "Someone"} wants a streak pact`,
        body: "Study every day together — miss a day and the shared flame dies.",
        tag: `streakpair-invite-${pair.id}`,
        data: { tab: "arena" },
      }, { category: "social", inbox: true }).catch(() => {});
    }).catch(() => {});
    res.json({ ok: true, pairId: pair.id });
  } catch (e) {
    res.status(500).json({ error: "Couldn't send invite" });
  }
});

// POST /api/arena/streakpair/nudge — poke a partner who hasn't studied today.
// One poke per 3 hours per pair, held in memory (a restart just resets it).
const lastPoke = new Map();
router.post("/streakpair/nudge", requireAuth, async (req, res) => {
  try {
    const pair = await prisma.streakPair.findFirst({
      where: { id: req.body?.pairId, status: "active", OR: [{ userAId: req.user.sub }, { userBId: req.user.sub }] },
    });
    if (!pair) return res.status(404).json({ error: "pair not found" });
    const partnerId = pair.userAId === req.user.sub ? pair.userBId : pair.userAId;
    const today = utcDay();
    if ((pair.userAId === partnerId ? pair.aStudiedDay : pair.bStudiedDay) === today) return res.status(409).json({ error: "already_in" });
    const key = pair.id + ":" + req.user.sub;
    if (Date.now() - (lastPoke.get(key) || 0) < 3 * 3600000) return res.status(429).json({ error: "too_soon" });
    lastPoke.set(key, Date.now());
    const me = await prisma.user.findUnique({ where: { id: req.user.sub }, select: { fullName: true, username: true } });
    const flame = liveStreak(pair);
    const { sendPushToUser } = await import("../lib/pushSender.js");
    sendPushToUser(partnerId, {
      title: `${me?.fullName || me?.username || "Your partner"} is waiting on you 🔥`,
      body: flame > 0 ? `Your ${flame}-day pact dies at midnight UTC — one practice run saves it.` : "One practice run lights your shared flame.",
      tag: `pact-poke-${pair.id}`,
      data: { tab: "arena" },
    }, { category: "social", inbox: true }).catch(() => {});
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "Couldn't send the poke" });
  }
});

// POST /api/arena/streakpair/respond { pairId, accept } — invitee answers.
router.post("/streakpair/respond", requireAuth, async (req, res) => {
  try {
    const { pairId, accept } = req.body || {};
    const pair = await prisma.streakPair.findUnique({ where: { id: pairId } });
    if (!pair || pair.status !== "pending") return res.status(404).json({ error: "invite not found" });
    if (pair.userAId !== req.user.sub && pair.userBId !== req.user.sub) return res.status(403).json({ error: "not your invite" });
    await prisma.streakPair.update({
      where: { id: pair.id },
      data: { status: accept ? "active" : "ended" },
    });
    res.json({ ok: true, status: accept ? "active" : "ended" });
  } catch (e) {
    res.status(500).json({ error: "Couldn't respond" });
  }
});

// POST /api/arena/streakpair/end { pairId } — either partner walks away.
router.post("/streakpair/end", requireAuth, async (req, res) => {
  try {
    const pair = await prisma.streakPair.findUnique({ where: { id: req.body?.pairId } });
    if (!pair) return res.status(404).json({ error: "pair not found" });
    if (pair.userAId !== req.user.sub && pair.userBId !== req.user.sub) return res.status(403).json({ error: "not your pair" });
    await prisma.streakPair.update({ where: { id: pair.id }, data: { status: "ended" } });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "Couldn't end pair" });
  }
});

export default router;
