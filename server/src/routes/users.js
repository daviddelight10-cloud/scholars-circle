import express from "express";
import { prisma } from "../db.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { ensureLeagueAssignments, zoneSize } from "../lib/leagueJob.js";
import { getWeekStart } from "../lib/tiers.js";

const router = express.Router();

// Leaderboard aggregates are cached for 45s — clients poll every 30s, so
// identical work otherwise runs twice per user per minute at 10x traffic.
const LB_CACHE_TTL_MS = 45 * 1000;
const lbCache = new Map();

// XP sums per user from the universal ledger — every XP source funnels
// through addLeagueXP, so XpEvent covers quizzes, duels, live rooms, page
// tutor, sessions and pacts alike (unlike quizAttempt, which is quiz-only).
async function sumXpEvents(userIds, gte, lt) {
  if (!userIds.length) return new Map();
  const rows = await prisma.xpEvent.groupBy({
    by: ["userId"],
    where: { userId: { in: userIds }, createdAt: lt ? { gte, lt } : { gte } },
    _sum: { xp: true },
  });
  return new Map(rows.map((r) => [r.userId, r._sum.xp || 0]));
}

// Returns { order, xpMap, dailyMap, trendMap } — userIds sorted by period XP
// desc. `order`/`xpMap` semantics depend on period; trend is positions
// climbed since midnight (weekly view only — computed by the caller path).
async function boardAggregates(cacheKey, { userIds, period, weekStart, todayStart, leagueRows }) {
  const hit = lbCache.get(cacheKey);
  if (hit && Date.now() - hit.ts < LB_CACHE_TTL_MS) return hit.data;
  if (lbCache.size > 200) lbCache.clear();

  let xpMap;
  if (period === "all") {
    const rows = await prisma.userProgress.findMany({
      where: { userId: { in: userIds } },
      select: { userId: true, xp: true },
    });
    xpMap = new Map(rows.map((r) => [r.userId, r.xp || 0]));
  } else if (period === "weekly") {
    // The weekly race IS the league race — userLeague.weeklyXP is the same
    // counter the Monday promotion job reads, so the visible board can never
    // diverge from what actually promotes/demotes. Only current-week rows
    // count; a stale row means the reset job hasn't reached that user yet.
    xpMap = new Map();
    for (const row of leagueRows || []) {
      if (new Date(row.weekStart) >= weekStart) xpMap.set(row.userId, row.weeklyXP || 0);
    }
    for (const id of userIds) if (!xpMap.has(id)) xpMap.set(id, 0);
  } else {
    // daily / monthly — rolling windows over the universal XP ledger.
    xpMap = await sumXpEvents(userIds, period === "daily" ? todayStart : startOfMonthWindow());
  }

  // Today's XP across all sources — powers the "+x" delta chip and trend.
  const dailyMap = period === "daily" ? xpMap : await sumXpEvents(userIds, todayStart);

  const order = [...userIds].sort((a, b) => (xpMap.get(b) || 0) - (xpMap.get(a) || 0) || (a < b ? -1 : 1));

  // Trend: positions climbed since midnight — rank on (period XP minus
  // today's XP) vs current rank. Meaningful on every period, free to compute.
  const trendMap = new Map();
  if (period !== "daily") {
    const startOfDay = new Map(userIds.map((id) => [id, Math.max(0, (xpMap.get(id) || 0) - (dailyMap.get(id) || 0))]));
    const sodOrder = [...userIds].sort((a, b) => (startOfDay.get(b) || 0) - (startOfDay.get(a) || 0) || (a < b ? -1 : 1));
    const sodRanks = new Map(sodOrder.map((id, i) => [id, i + 1]));
    const nowRanks = new Map(order.map((id, i) => [id, i + 1]));
    for (const id of userIds) trendMap.set(id, (sodRanks.get(id) || 0) - (nowRanks.get(id) || 0));
  }

  const data = { order, xpMap, dailyMap, trendMap };
  lbCache.set(cacheKey, { ts: Date.now(), data });
  return data;
}

function startOfMonthWindow() {
  const d = new Date();
  d.setMonth(d.getMonth() - 1);
  return d;
}

// GET /api/users/me/department - Get current user's department and year level
router.get("/me/department", requireAuth, async (req, res) => {
  try {
    const userDept = await prisma.userDepartment.findUnique({
      where: { userId: req.user.sub },
      include: { department: { select: { id: true, name: true } } },
    });
    if (!userDept) return res.json({ department: null, yearLevel: null, semester: null });
    res.json({
      department: userDept.department?.name || null,
      yearLevel: userDept.yearLevel || null,
      semester: userDept.semester || null,
    });
  } catch (error) {
    console.error("Error fetching user department:", error);
    res.status(500).json({ error: "Failed to fetch department" });
  }
});

// Leaderboard: accessible to all authenticated users
router.get("/leaderboard", requireAuth, async (req, res) => {
  try {
  const { period = "all", friends = "false", page = "1", limit = "50" } = req.query;

  // Ensure current user has a league assignment for this week
  const weekStart = getWeekStart();
  let myLeague = await prisma.userLeague.findUnique({ where: { userId: req.user.sub } });
  if (!myLeague || new Date(myLeague.weekStart) < weekStart || myLeague.cohort == null) {
    await ensureLeagueAssignments();
    myLeague = await prisma.userLeague.findUnique({ where: { userId: req.user.sub } });
  }
  const myTier = myLeague?.tier || "bronze";
  const myCohort = myLeague?.cohort ?? null;
  const myPromoted = myLeague?.promoted || false;
  const myDemoted = myLeague?.demoted || false;

  const now = new Date();
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);

  const isFriends = friends === "true";

  // Scope: followed users + self, or the requester's weekly cohort — the
  // small race (~28 scholars) instead of the anonymous tier-wide crowd.
  // Null-cohort rows (legacy, pre-backfill) race as one implicit cohort.
  let scopeIds;
  let leagueRows = [];
  if (isFriends) {
    const followingIds = await prisma.userFollow.findMany({
      where: { followerId: req.user.sub },
      select: { followingId: true },
    });
    scopeIds = followingIds.map((f) => f.followingId);
    scopeIds.push(req.user.sub); // include self
    leagueRows = await prisma.userLeague.findMany({
      where: { userId: { in: scopeIds } },
      select: { userId: true, weeklyXP: true, weekStart: true },
    });
  } else {
    const cohortFilter = myCohort == null ? { tier: myTier } : { tier: myTier, cohort: myCohort };
    leagueRows = await prisma.userLeague.findMany({
      where: cohortFilter,
      select: { userId: true, weeklyXP: true, weekStart: true },
    });
    scopeIds = leagueRows.map((l) => l.userId);
    if (!scopeIds.includes(req.user.sub)) scopeIds.push(req.user.sub);
  }

  const pageNum = Math.max(1, parseInt(page) || 1);
  const limitNum = Math.min(200, Math.max(1, parseInt(limit) || 50));

  // Aggregates (cached): XP per user for the period + today + rank order.
  const cacheKey = `${period}|${isFriends ? `f:${req.user.sub}` : `t:${myTier}:${myCohort ?? "legacy"}:${weekStart.toISOString().slice(0, 10)}`}`;
  const { order, xpMap, dailyMap, trendMap } = await boardAggregates(cacheKey, {
    userIds: scopeIds,
    period,
    weekStart,
    todayStart,
    leagueRows,
  });

  const totalCount = order.length;
  const myRank = (order.indexOf(req.user.sub) + 1) || null;
  const pageIds = order.slice((pageNum - 1) * limitNum, pageNum * limitNum);

  // The pinned "me" row needs the requester's entry even when they're not on
  // the loaded page — load fields for page + self in one query.
  const idsToLoad = pageIds.includes(req.user.sub) ? pageIds : [...pageIds, req.user.sub];
  const pageUsers = await prisma.user.findMany({
    where: { id: { in: idsToLoad } },
    select: {
      id: true,
      username: true,
      fullName: true,
      email: true,
      isActivated: true,
      activationExpiry: true,
      role: true,
      progress: { select: { xp: true, streak: true, mastery: true } },
      userProfile: { select: { avatar: true } },
    },
  });
  const byId = new Map(pageUsers.map((u) => [u.id, u]));

  // Duel wins this league week — row context that cross-promotes the arena.
  const duelWinRows = await prisma.arenaDuel.groupBy({
    by: ["winnerId"],
    where: { winnerId: { in: idsToLoad }, status: "completed", completedAt: { gte: weekStart } },
    _count: { winnerId: true },
  }).catch(() => []);
  const duelWins = new Map(duelWinRows.map((r) => [r.winnerId, r._count.winnerId]));

  const toEntry = (id) => {
    const user = byId.get(id);
    if (!user) return null;
    const masteryObj = user.progress?.mastery || {};
    const masteryValues = Object.values(masteryObj);
    const avgMastery = masteryValues.length > 0
      ? masteryValues.reduce((a, b) => a + b, 0) / masteryValues.length
      : 0;
    return {
      username: user.username || user.fullName?.split(/\s+/)[0] || user.email?.split("@")[0] || "scholar",
      fullName: user.fullName || null,
      userId: user.id,
      isMe: user.id === req.user.sub,
      avatar: user.userProfile?.avatar || null,
      xp: xpMap.get(id) || 0,
      totalXP: user.progress?.xp || 0,
      dailyXP: dailyMap.get(id) || 0,
      streak: user.progress?.streak || 0,
      premium: ["TEACHER", "LECTURER", "ADMIN"].includes(String(user.role || "").toUpperCase())
        || (user.isActivated === true && (!user.activationExpiry || new Date(user.activationExpiry) > new Date())),
      avgMastery: Math.round(avgMastery),
      trend: trendMap.get(id) || 0,
      duelWins: duelWins.get(id) || 0,
    };
  };

  const entries = pageIds.map(toEntry).filter(Boolean);

  // Pinned-row payload: the requester's own entry + the gap to the rank
  // above them, so the client can always render "you" with a live target.
  let me = null;
  if (myRank) {
    me = toEntry(req.user.sub);
    if (me) {
      me.rank = myRank;
      const aheadId = myRank > 1 ? order[myRank - 2] : null;
      me.gapToNext = aheadId ? Math.max(0, (xpMap.get(aheadId) || 0) - (xpMap.get(req.user.sub) || 0)) : 0;
    }
  }

  // Promotion/demotion zones — only meaningful for the league cohort race.
  const showZones = period === "weekly" && !isFriends;
  const zone = showZones ? zoneSize(totalCount) : 0;

  res.json({
    entries,
    total: totalCount,
    myRank,
    me,
    page: pageNum,
    limit: limitNum,
    hasMore: pageNum * limitNum < totalCount,
    zones: showZones ? { promote: zone, demote: zone } : null,
    league: {
      tier: myTier,
      promoted: myPromoted,
      demoted: myDemoted,
      weekStart: myLeague?.weekStart || weekStart,
      totalInLeague: totalCount,
    },
  });
  } catch (error) {
    console.error("Leaderboard error:", error);
    res.status(500).json({ error: "Failed to fetch leaderboard" });
  }
});

// Follow a user
router.post("/:userId/follow", requireAuth, async (req, res) => {
  const { userId } = req.params;
  if (userId === req.user.sub) return res.status(400).json({ error: "Cannot follow yourself" });
  try {
    const existing = await prisma.userFollow.findUnique({
      where: { followerId_followingId: { followerId: req.user.sub, followingId: userId } },
    });
    await prisma.userFollow.upsert({
      where: { followerId_followingId: { followerId: req.user.sub, followingId: userId } },
      create: { followerId: req.user.sub, followingId: userId },
      update: {},
    });
    if (!existing) {
      try {
        const me = await prisma.user.findUnique({
          where: { id: req.user.sub },
          select: { fullName: true, username: true },
        });
        const { sendPushToUser } = await import("../lib/pushSender.js");
        await sendPushToUser(
          userId,
          {
            title: `${me?.fullName || me?.username || "Someone"} started following you`,
            body: "Tap to view their profile",
            tag: "social",
            data: { tab: "discuss" },
          },
          { category: "social" }
        );
      } catch (e) {
        console.warn("[users] follow push failed:", e?.message);
      }
    }
    res.json({ following: true });
  } catch (error) {
    console.error("Follow error:", error);
    res.status(500).json({ error: "Failed to follow user" });
  }
});

// Unfollow a user
router.delete("/:userId/follow", requireAuth, async (req, res) => {
  const { userId } = req.params;
  try {
    await prisma.userFollow.deleteMany({
      where: { followerId: req.user.sub, followingId: userId },
    });
    res.json({ following: false });
  } catch (error) {
    console.error("Unfollow error:", error);
    res.status(500).json({ error: "Failed to unfollow user" });
  }
});

// Get following status + counts
router.get("/:userId/follow-info", requireAuth, async (req, res) => {
  const { userId } = req.params;
  try {
    const [isFollowing, followerCount, followingCount] = await Promise.all([
      prisma.userFollow.findUnique({
        where: { followerId_followingId: { followerId: req.user.sub, followingId: userId } },
      }),
      prisma.userFollow.count({ where: { followingId: userId } }),
      prisma.userFollow.count({ where: { followerId: userId } }),
    ]);
    res.json({ isFollowing: !!isFollowing, followerCount, followingCount });
  } catch (error) {
    console.error("Follow info error:", error);
    res.status(500).json({ error: "Failed to fetch follow info" });
  }
});

// User profile endpoint - get detailed stats for a specific user
router.get("/:userId/profile", requireAuth, async (req, res) => {
  const { userId } = req.params;

  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      username: true,
      fullName: true,
      email: true,
      createdAt: true,
      progress: {
        select: {
          xp: true,
          streak: true,
          mastery: true,
        },
      },
      userProfile: {
        select: { avatar: true, level: true, university: { select: { name: true } } },
      },
      quizAttempts: {
        where: { createdAt: { gte: weekAgo } },
        select: { xpAwarded: true },
      },
    },
  });

  if (!user) {
    return res.status(404).json({ error: "User not found" });
  }

  // Check if current user follows this user
  const followInfo = await prisma.userFollow.findUnique({
    where: { followerId_followingId: { followerId: req.user.sub, followingId: userId } },
  }).catch(() => null);
  const [followerCount, followingCount] = await Promise.all([
    prisma.userFollow.count({ where: { followingId: userId } }).catch(() => 0),
    prisma.userFollow.count({ where: { followerId: userId } }).catch(() => 0),
  ]);

  const masteryObj = user.progress?.mastery || {};
  const masteryValues = Object.values(masteryObj);
  const avgMastery = masteryValues.length > 0
    ? masteryValues.reduce((a, b) => a + b, 0) / masteryValues.length
    : 0;

  const weeklyXP = (user.quizAttempts || []).reduce((sum, q) => sum + (q.xpAwarded || 0), 0);

  res.json({
    username: user.username || user.fullName?.split(/\s+/)[0] || user.email?.split("@")[0] || "scholar",
    fullName: user.fullName || null,
    avatar: user.userProfile?.avatar || null,
    level: user.userProfile?.level || null,
    uni: user.userProfile?.university?.name || null,
    xp: user.progress?.xp || 0,
    streak: user.progress?.streak || 0,
    avgMastery: Math.round(avgMastery),
    weeklyXP,
    isFollowing: !!followInfo,
    followerCount,
    followingCount,
  });
});

// Teacher-only: list users (no password hashes)
router.get("/", requireAuth, requireRole("TEACHER"), async (_req, res) => {
  const users = await prisma.user.findMany({
    select: {
      id: true,
      email: true,
      username: true,
      role: true,
      createdAt: true,
      updatedAt: true,
      isActivated: true,
      activatedAt: true,
      activationExpiry: true,
      planType: true,
      paymentStatus: true,
      referralCode: true,
      _count: { select: { referralsGiven: true } },
    },
    orderBy: { createdAt: "desc" },
  });
  res.json(users);
});

// Teacher-only: recent login events (last 30 days)
router.get("/logins", requireAuth, requireRole("TEACHER"), async (_req, res) => {
  const since = new Date();
  since.setDate(since.getDate() - 30);
  const events = await prisma.loginEvent.findMany({
    where: { createdAt: { gte: since } },
    include: {
      user: { select: { id: true, username: true, email: true, role: true } },
    },
    orderBy: { createdAt: "desc" },
  });
  res.json(events);
});

export default router;

