import { prisma } from "../db.js";
import { recordGroupXp } from "./groupXp.js";
import { getWeekStart } from "./tiers.js";

// Competitive league tiers/tier math now lives in ./tiers.js — re-exported so
// existing importers (gamification.js) keep working.
export { TIERS, tierForWeeklyXP as computeTier } from "./tiers.js";

// ─── Badge Catalogue ───────────────────────────────────────────────
export const BADGE_DEFS = [
  // Streak badges
  { key: "streak_3", name: "3-Day Streak", description: "Study 3 days in a row", icon: "🔥", category: "streak" },
  { key: "streak_7", name: "Week Warrior", description: "7-day study streak", icon: "⚡", category: "streak" },
  { key: "streak_14", name: "Fortnight Focus", description: "14-day streak", icon: "💪", category: "streak" },
  { key: "streak_30", name: "Monthly Machine", description: "30-day streak", icon: "🏆", category: "streak" },
  // League badges
  { key: "league_silver", name: "Silver Tier", description: "Promoted to Silver league", icon: "🥈", category: "league" },
  { key: "league_gold", name: "Gold Tier", description: "Promoted to Gold league", icon: "🥇", category: "league" },
  { key: "league_platinum", name: "Platinum Tier", description: "Promoted to Platinum league", icon: "💎", category: "league" },
  { key: "league_diamond", name: "Diamond Tier", description: "Promoted to Diamond league", icon: "👑", category: "league" },
  // Duel badges
  { key: "first_duel_win", name: "First Blood", description: "Win your first duel", icon: "⚔️", category: "duel" },
  { key: "duel_5_wins", name: "Duelist", description: "Win 5 duels", icon: "🗡️", category: "duel" },
  { key: "duel_perfect", name: "Flawless Victory", description: "Score 10/10 in a duel", icon: "✨", category: "duel" },
  // Study badges
  { key: "first_session", name: "First Steps", description: "Complete your first study session", icon: "📖", category: "study" },
  { key: "sessions_10", name: "Studious", description: "Complete 10 sessions", icon: "📚", category: "study" },
  { key: "sessions_50", name: "Scholar", description: "Complete 50 sessions", icon: "🎓", category: "study" },
  { key: "perfect_score", name: "100% Club", description: "Score 100% on any exam", icon: "💯", category: "study" },
  { key: "xp_1000", name: "XP Hunter", description: "Earn 1000 total XP", icon: "🌟", category: "study" },
  // Social badges
  { key: "first_post", name: "Social Butterfly", description: "Make your first wall post", icon: "🦋", category: "social" },
  { key: "challenge_winner", name: "Challenge Champion", description: "Win a weekly challenge", icon: "🏅", category: "social" },
  // Live quiz badges
  { key: "live_first", name: "Live Wire", description: "Play your first live quiz", icon: "⚡", category: "social" },
  { key: "live_win", name: "Giant Slayer", description: "Top the leaderboard in a live quiz", icon: "🏆", category: "social" },
  { key: "live_calibrated", name: "Calibrated", description: "3+ high-confidence correct answers with zero overconfident misses in a live quiz", icon: "🎯", category: "social" },
  { key: "live_teacher", name: "Teach Back", description: "Explain an answer to the group in a live quiz", icon: "🗣️", category: "social" },
  // Clan battle badges (Study Groups 2.0)
  { key: "battle_first_win", name: "Clan Victor", description: "Win your first group battle", icon: "⚔️", category: "social" },
  { key: "battle_veteran_10", name: "Battle Veteran", description: "Play 10 group battles", icon: "🎖️", category: "social" },
  { key: "group_week_top3", name: "Podium Clan", description: "Your group finished top 3 on the weekly board", icon: "🏅", category: "social" },
  // Arena badges — daily challenges and live duels
  { key: "arena_first_daily", name: "Challenger", description: "Finish your first daily challenge", icon: "⚡", category: "arena" },
  { key: "arena_podium", name: "Podium Finish", description: "Place top 3 in a daily challenge", icon: "🏅", category: "arena" },
  { key: "arena_streak_7", name: "Arena Regular", description: "Finish a daily challenge 7 days in a row", icon: "🔥", category: "arena" },
  { key: "crowd_pleaser", name: "Crowd Pleaser", description: "Your daily challenge was finished by 10 people", icon: "🎉", category: "arena" },
  { key: "pact_7", name: "Pact Keeper", description: "Keep a streak pact alive for 7 days", icon: "🤝", category: "social" },
  { key: "pact_30", name: "Unbreakable Bond", description: "Keep a streak pact alive for 30 days", icon: "💞", category: "social" },
  { key: "duel_flawless", name: "Untouchable", description: "Win a duel without a single miss", icon: "🛡️", category: "duel" },
];

// Ensure all badges exist in DB
export async function seedBadges() {
  for (const def of BADGE_DEFS) {
    await prisma.badge.upsert({
      where: { key: def.key },
      update: { name: def.name, description: def.description, icon: def.icon, category: def.category },
      create: def,
    });
  }
  console.log(`[badges] seeded ${BADGE_DEFS.length} badges`);
}

// Award a badge to user (idempotent)
export async function awardBadge(userId, badgeKey) {
  const badge = await prisma.badge.findUnique({ where: { key: badgeKey } });
  if (!badge) return null;
  const existing = await prisma.userBadge.findUnique({
    where: { userId_badgeId: { userId, badgeId: badge.id } },
  });
  if (existing) return null; // already has it
  const ub = await prisma.userBadge.create({
    data: { userId, badgeId: badge.id },
    include: { badge: true },
  });

  // Emit an activity post so the user's circle sees the milestone (best-effort)
  try {
    const profile = await prisma.userProfile.findUnique({
      where: { userId },
      select: { universityId: true },
    });
    await prisma.feedPost.create({
      data: {
        authorId: userId,
        kind: "activity",
        text: `earned the ${badge.name} badge ${badge.icon || ""}`.trim(),
        universityId: profile?.universityId || null,
      },
    });
  } catch (e) {
    console.warn("[badges] activity post failed:", e?.message);
  }

  return ub;
}

// Check & award streak badges for a user
export async function checkStreakBadges(userId) {
  const progress = await prisma.userProgress.findUnique({ where: { userId } });
  if (!progress) return [];
  const streak = progress.streak || 0;
  const awarded = [];
  if (streak >= 3) { const r = await awardBadge(userId, "streak_3"); if (r) awarded.push(r); }
  if (streak >= 7) { const r = await awardBadge(userId, "streak_7"); if (r) awarded.push(r); }
  if (streak >= 14) { const r = await awardBadge(userId, "streak_14"); if (r) awarded.push(r); }
  if (streak >= 30) { const r = await awardBadge(userId, "streak_30"); if (r) awarded.push(r); }
  return awarded;
}

// Check & award study badges
export async function checkStudyBadges(userId) {
  const progress = await prisma.userProgress.findUnique({ where: { userId } });
  if (!progress) return [];
  const awarded = [];
  if (progress.sessions >= 1) { const r = await awardBadge(userId, "first_session"); if (r) awarded.push(r); }
  if (progress.sessions >= 10) { const r = await awardBadge(userId, "sessions_10"); if (r) awarded.push(r); }
  if (progress.sessions >= 50) { const r = await awardBadge(userId, "sessions_50"); if (r) awarded.push(r); }
  if (progress.xp >= 1000) { const r = await awardBadge(userId, "xp_1000"); if (r) awarded.push(r); }
  return awarded;
}

// Check duel badges
export async function checkDuelBadges(userId) {
  const wins = await prisma.challengeDuel.count({ where: { winnerId: userId, status: "completed" } });
  const awarded = [];
  if (wins >= 1) { const r = await awardBadge(userId, "first_duel_win"); if (r) awarded.push(r); }
  if (wins >= 5) { const r = await awardBadge(userId, "duel_5_wins"); if (r) awarded.push(r); }
  return awarded;
}

// ─── League Tiers ──────────────────────────────────────────────────
// Get or create user's league row
export async function getUserLeague(userId) {
  let league = await prisma.userLeague.findUnique({ where: { userId } });
  if (!league) {
    league = await prisma.userLeague.create({ data: { userId } });
  }
  return league;
}

// Add XP to the weekly league counter only. Tier changes are owned by the
// weekly reset job — writing a computed tier here demoted users back to a
// lower league the first time they earned XP after a promotion.
export async function addLeagueXP(userId, xpGained, { source = "xp", dedupeKey = null } = {}) {
  const existing = await getUserLeague(userId);
  const weekStart = getWeekStart();
  let league;
  if (new Date(existing.weekStart) < weekStart) {
    // Stale row: its accumulated weeklyXP belongs to a finished week — the
    // leaderboard filters those rows out and the next assignment pass resets
    // them to 0, silently eating XP earned in the gap. Restamp instead of
    // incrementing: the week starts with this award, and nulling the cohort
    // lets ensureLeagueAssignments re-shard the row into a live circle.
    league = await prisma.userLeague.update({
      where: { userId },
      data: { weeklyXP: xpGained, weekStart, cohort: null, promoted: false, demoted: false },
    });
  } else {
    league = await prisma.userLeague.update({
      where: { userId },
      data: { weeklyXP: { increment: xpGained } },
    });
  }
  // Universal XP ledger — powers daily/monthly leaderboard periods and
  // positions-climbed-today trend math. Best-effort, deduped by dedupeKey.
  if (Number.isInteger(xpGained) && xpGained > 0) {
    prisma.xpEvent.createMany({
      data: [{ userId, xp: xpGained, source, dedupeKey }],
      skipDuplicates: true,
    }).catch((e) => console.warn("[xp-event] record failed:", e?.message));
  }
  // Fan the same XP out to the user's study groups — group XP is the fuel
  // for the weekly groups leaderboard. Idempotent when dedupeKey is given.
  recordGroupXp(userId, xpGained, { source, dedupeKey }).catch((e) =>
    console.warn("[group-xp] record failed:", e?.message)
  );
  notifyOvertaken(userId, league, xpGained).catch((e) =>
    console.warn("[overtake] notify failed:", e?.message)
  );
  return league;
}

// "Amina just passed you" — the most effective competitive retention nudge.
// Detects cohort-mates the earner strictly passed with this award and pushes
// them, once per passer/passed pair per week (durable dedupe via notice tag).
// Noise control: only victims in the cohort's top 10, at most 3 per award.
async function notifyOvertaken(passerId, leagueRow, xpGained) {
  try {
    if (!leagueRow || leagueRow.cohort == null || !Number.isInteger(xpGained) || xpGained <= 0) return;
    const newXP = leagueRow.weeklyXP;
    const oldXP = newXP - xpGained;
    const mates = await prisma.userLeague.findMany({
      where: {
        tier: leagueRow.tier,
        cohort: leagueRow.cohort,
        weekStart: leagueRow.weekStart,
        userId: { not: passerId },
      },
      select: { userId: true, weeklyXP: true },
    });
    if (!mates.length) return;
    // Strictly passed: ahead of the earner before, behind now.
    const victims = mates
      .filter((m) => m.weeklyXP > oldXP && m.weeklyXP < newXP)
      .sort((a, b) => b.weeklyXP - a.weeklyXP);
    if (!victims.length) return;

    // Cohort rank ladder (earner included) — only victims in the top 10 care.
    const ladder = [...mates, { userId: passerId, weeklyXP: newXP }].sort((a, b) => b.weeklyXP - a.weeklyXP);
    const rankOf = new Map(ladder.map((m, i) => [m.userId, i + 1]));
    const eligible = victims.filter((v) => (rankOf.get(v.userId) || 99) <= 10).slice(0, 3);
    if (!eligible.length) return;

    const passer = await prisma.user.findUnique({
      where: { id: passerId },
      select: { fullName: true, username: true },
    });
    const passerName = passer?.fullName || passer?.username || "A rival";
    const weekKey = new Date(leagueRow.weekStart).toISOString().slice(0, 10);
    const { sendPushToUser } = await import("./pushSender.js");

    for (const v of eligible) {
      const tag = `overtake:${weekKey}:${passerId}:${v.userId}`;
      // Durable dedupe — a notice with this tag already existing means the
      // pair was notified this week, read or not.
      const existing = await prisma.arenaNotice.findFirst({ where: { userId: v.userId, tag } });
      if (existing) continue;
      const theirRank = rankOf.get(v.userId);
      await sendPushToUser(v.userId, {
        title: `${passerName} just passed you ⚔️`,
        body: `You're now #${theirRank} in your circle this week — reclaim it`,
        tag,
        data: { tab: "analytics" },
      }, { category: "social", inbox: true });
    }
  } catch (e) {
    console.warn("[overtake] detection failed:", e?.message);
  }
}
