-- Migration: gem_sinks_and_streak_pairs
-- Gem-sink inventory (XP boosts, hint tokens) + friend streak pairs.

ALTER TABLE "UserProgress" ADD COLUMN IF NOT EXISTS "xpBoosts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "UserProgress" ADD COLUMN IF NOT EXISTS "hintTokens" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS "StreakPair" (
  "id"          TEXT PRIMARY KEY,
  "userAId"     TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
  "userBId"     TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
  "status"      TEXT NOT NULL DEFAULT 'pending',
  "streak"      INTEGER NOT NULL DEFAULT 0,
  "best"        INTEGER NOT NULL DEFAULT 0,
  "lastBothDay" TEXT,
  "aStudiedDay" TEXT,
  "lastNudgeDay" TEXT,
  "inviterId"   TEXT,
  "bStudiedDay" TEXT,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS "StreakPair_userAId_userBId_key" ON "StreakPair"("userAId", "userBId");
CREATE INDEX IF NOT EXISTS "StreakPair_userBId_status_idx" ON "StreakPair"("userBId", "status");
