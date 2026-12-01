import { prisma } from "../db.js";
import { awardBadge } from "./badges.js";
import { TIERS, tierForWeeklyXP, getWeekStart } from "./tiers.js";

// Re-export so existing importers (users.js) keep working.
export { getWeekStart };

const getTierFromXP = tierForWeeklyXP;

function getSeasonWeek(date = new Date()) {
  const d = getWeekStart(date);
  const year = d.getFullYear();
  const startOfYear = new Date(year, 0, 1);
  const startWeek = getWeekStart(startOfYear);
  const diffMs = d - startWeek;
  const weekNum = Math.floor(diffMs / (7 * 24 * 60 * 60 * 1000)) + 1;
  return parseInt(`${year}${String(weekNum).padStart(2, "0")}`);
}

// Cohorts shard each tier into small weekly races (~28 scholars) — competing
// against people you can see instead of an anonymous tier-wide crowd. Cohort
// indexes are only meaningful combined with (tier, weekStart): every Monday
// reset re-shuffles and re-chunks each tier from scratch.
export const COHORT_SIZE = 28;

// Promotion/demotion zone size scales with cohort size: 28+ scholars → 5,
// small cohorts fewer, always at least 1. Shared by the reset job (which
// applies it) and the leaderboard endpoint (which displays it).
export function zoneSize(cohortCount) {
  return Math.min(5, Math.max(1, Math.floor(cohortCount / 5)));
}

function shuffled(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Re-shuffle one tier into even cohorts for the given week. Round-robin over
// shuffled ids keeps shard sizes within 1 of each other.
export async function assignCohorts(tier, weekStart) {
  const rows = await prisma.userLeague.findMany({
    where: { tier, weekStart },
    select: { userId: true },
  });
  if (!rows.length) return;
  const ids = shuffled(rows.map((r) => r.userId));
  const shards = Math.max(1, Math.ceil(ids.length / COHORT_SIZE));
  await Promise.all(
    ids.map((userId, i) =>
      prisma.userLeague.update({
        where: { userId },
        data: { cohort: i % shards },
      }).catch(() => {})
    )
  );
}

// Pick a cohort for a user joining a tier mid-week: the smallest existing
// shard, so late joiners rebalance rather than pile onto one cohort.
async function pickJoinCohort(tier, weekStart) {
  const rows = await prisma.userLeague.findMany({
    where: { tier, weekStart, cohort: { not: null } },
    select: { cohort: true },
  });
  if (!rows.length) return 0;
  const counts = new Map();
  for (const r of rows) counts.set(r.cohort, (counts.get(r.cohort) || 0) + 1);
  let best = 0;
  let bestN = Infinity;
  for (const [cohort, n] of counts) {
    if (n < bestN) { best = cohort; bestN = n; }
  }
  return best;
}

/**
 * Ensure every student has a UserLeague row for the current week.
 * Creates one based on current XP if missing.
 */
export async function ensureLeagueAssignments() {
  const weekStart = getWeekStart();
  const students = await prisma.user.findMany({
    where: { role: "STUDENT" },
    select: {
      id: true,
      totalXp: true,
      progress: { select: { xp: true } },
      league: true,
    },
  });

  const tiersNeedingCohorts = new Set();

  for (const student of students) {
    if (student.league) {
      // Check if the existing league row is for this week
      if (new Date(student.league.weekStart) >= weekStart) {
        // Legacy rows predate cohorts — flag the tier for a one-off shuffle.
        if (student.league.cohort == null) tiersNeedingCohorts.add(student.league.tier);
        continue;
      }
    }

    const currentXP = student.progress?.xp || student.totalXp || 0;
    const tier = student.league?.tier || getTierFromXP(currentXP);
    const cohort = await pickJoinCohort(tier, weekStart);

    await prisma.userLeague.upsert({
      where: { userId: student.id },
      create: {
        userId: student.id,
        tier,
        cohort,
        weeklyXP: 0,
        weekStart,
        promoted: false,
        demoted: false,
      },
      update: {
        tier,
        cohort,
        weeklyXP: 0,
        weekStart,
        promoted: false,
        demoted: false,
      },
    });
  }

  // Lazily backfill cohorts on legacy rows — runs once per tier after deploy.
  for (const tier of tiersNeedingCohorts) {
    await assignCohorts(tier, weekStart).catch((e) =>
      console.warn(`[LeagueJob] cohort backfill failed for ${tier}:`, e?.message)
    );
  }
}

/**
 * Weekly league reset: within each cohort, promote the top zone and demote
 * the bottom zone, then re-shuffle every tier into fresh cohorts.
 * Should run every Monday at 00:00.
 */
export async function runWeeklyLeagueReset() {
  console.log("[LeagueJob] Starting weekly league reset...");
  const prevWeekStart = getWeekStart(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
  const newWeekStart = getWeekStart();

  // Get all students with their current league and XP
  const students = await prisma.user.findMany({
    where: { role: "STUDENT" },
    select: {
      id: true,
      totalXp: true,
      progress: { select: { xp: true } },
      league: true,
    },
  });

  // Group by current tier, then by cohort — promotion is a per-cohort race.
  const byTier = {};
  for (const s of students) {
    const tier = s.league?.tier || getTierFromXP(s.progress?.xp || s.totalXp || 0);
    if (!byTier[tier]) byTier[tier] = [];
    byTier[tier].push(s);
  }

  // Pass 1: decide each user's new tier based on their finish inside their cohort.
  const outcomes = []; // { userId, newTier, promoted, demoted }
  for (let i = 0; i < TIERS.length; i++) {
    const tier = TIERS[i];
    const users = byTier[tier] || [];

    // Cohort key: null-cohort rows (legacy) race as one implicit cohort.
    const byCohort = new Map();
    for (const u of users) {
      const key = u.league?.cohort == null ? -1 : u.league.cohort;
      if (!byCohort.has(key)) byCohort.set(key, []);
      byCohort.get(key).push(u);
    }

    for (const cohortUsers of byCohort.values()) {
      cohortUsers.sort((a, b) => (b.league?.weeklyXP || 0) - (a.league?.weeklyXP || 0));
      const total = cohortUsers.length;
      const zone = zoneSize(total);

      for (let j = 0; j < total; j++) {
        const user = cohortUsers[j];
        let newTier = tier;
        let promoted = false;
        let demoted = false;

        // Promote the zone (if not already in diamond)
        if (j < zone && i < TIERS.length - 1) {
          newTier = TIERS[i + 1];
          promoted = true;
        }
        // Demote the zone (if not already in bronze)
        else if (j >= total - zone && i > 0) {
          newTier = TIERS[i - 1];
          demoted = true;
        }

        outcomes.push({ userId: user.id, newTier, promoted, demoted });
      }
    }
  }

  // Pass 2: group users by their NEW tier and shuffle into fresh cohorts.
  const byNewTier = new Map();
  for (const o of outcomes) {
    if (!byNewTier.has(o.newTier)) byNewTier.set(o.newTier, []);
    byNewTier.get(o.newTier).push(o);
  }

  for (const tierOutcomes of byNewTier.values()) {
    const shuffledOutcomes = shuffled(tierOutcomes);
    const shards = Math.max(1, Math.ceil(shuffledOutcomes.length / COHORT_SIZE));
    for (let k = 0; k < shuffledOutcomes.length; k++) {
      const { userId, newTier, promoted, demoted } = shuffledOutcomes[k];
      const cohort = k % shards;
      await prisma.userLeague.upsert({
        where: { userId },
        create: {
          userId,
          tier: newTier,
          cohort,
          weeklyXP: 0,
          weekStart: newWeekStart,
          promoted,
          demoted,
        },
        update: {
          tier: newTier,
          cohort,
          weeklyXP: 0,
          weekStart: newWeekStart,
          promoted,
          demoted,
        },
      });

      if (promoted && newTier !== "bronze") {
        awardBadge(userId, `league_${newTier}`).catch((e) =>
          console.warn("[LeagueJob] badge award failed:", e?.message)
        );
      }
    }
  }

  // Clan podium: members of the top-3 groups by ledger XP last week get the
  // weekly placement badge.
  try {
    const podium = await prisma.groupXpEvent.groupBy({
      by: ["classroomId"],
      where: {
        createdAt: { gte: prevWeekStart, lt: newWeekStart },
        classroom: { kind: "group" },
      },
      _sum: { xp: true },
      orderBy: { _sum: { xp: "desc" } },
      take: 3,
    });
    for (const row of podium) {
      if (!(row._sum?.xp > 0)) continue;
      const members = await prisma.classroomMember.findMany({
        where: { classroomId: row.classroomId },
        select: { userId: true },
      });
      for (const m of members) {
        awardBadge(m.userId, "group_week_top3").catch(() => {});
      }
    }
  } catch (e) {
    console.warn("[LeagueJob] group podium badges failed:", e?.message);
  }

  console.log("[LeagueJob] Weekly league reset complete.");
}

/**
 * Update weeklyXP for a user (called when XP is awarded).
 */
export async function updateUserWeeklyXP(userId, xpGained) {
  const weekStart = getWeekStart();
  const existing = await prisma.userLeague.findUnique({ where: { userId } });

  if (!existing || new Date(existing.weekStart) < weekStart) {
    // Need new week assignment
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { totalXp: true, progress: { select: { xp: true } } },
    });
    const currentXP = user?.progress?.xp || user?.totalXp || 0;
    await prisma.userLeague.upsert({
      where: { userId },
      create: {
        userId,
        tier: getTierFromXP(currentXP),
        weeklyXP: xpGained,
        weekStart,
      },
      update: {
        weeklyXP: xpGained,
        weekStart,
        promoted: false,
        demoted: false,
      },
    });
  } else {
    await prisma.userLeague.update({
      where: { userId },
      data: { weeklyXP: { increment: xpGained } },
    });
  }
}

/**
 * Start the weekly league reset cron job.
 * Runs every Monday at 00:00.
 */
export function startLeagueJob() {
  // Run ensureLeagueAssignments immediately on startup
  ensureLeagueAssignments().catch((e) => console.error("[LeagueJob] Init error:", e));

  // Check every hour if it's time for a weekly reset
  const id = setInterval(async () => {
    const now = new Date();
    const weekStart = getWeekStart();
    // Check if any league assignments are stale (weekStart < this week's Monday)
    const staleCount = await prisma.userLeague.count({
      where: { weekStart: { lt: weekStart } },
    }).catch(() => 0);

    if (staleCount > 0) {
      try {
        await runWeeklyLeagueReset();
      } catch (e) {
        console.error("[LeagueJob] Weekly reset error:", e);
      }
    }
  }, 60 * 60 * 1000); // Check every hour

  console.log("[LeagueJob] League job started — will reset weekly.");
  return () => clearInterval(id);
}
