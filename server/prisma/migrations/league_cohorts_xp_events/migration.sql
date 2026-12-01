-- Migration: league_cohorts_xp_events
-- 1. UserLeague.cohort — shards each tier into small weekly cohorts (~28
--    scholars) so the leaderboard race is against people you can see, not an
--    anonymous tier-wide crowd. Null = legacy/unassigned; the league job
--    backfills lazily and re-shuffles at every Monday reset.
-- 2. XpEvent — universal XP ledger. Every XP award (quiz, duel, live, page
--    tutor, session, pact, challenge) funnels through addLeagueXP, which now
--    also writes one row here. Powers the daily/monthly leaderboard periods
--    consistently across all XP sources (quizAttempt only covers quizzes).

ALTER TABLE "UserLeague" ADD COLUMN IF NOT EXISTS "cohort" INTEGER;

CREATE TABLE IF NOT EXISTS "XpEvent" (
  "id"         TEXT PRIMARY KEY,
  "userId"     TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
  "xp"         INTEGER NOT NULL,
  "source"     TEXT NOT NULL DEFAULT 'xp',
  "dedupeKey"  TEXT UNIQUE,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "XpEvent_userId_createdAt_idx" ON "XpEvent"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "XpEvent_createdAt_idx" ON "XpEvent"("createdAt");
