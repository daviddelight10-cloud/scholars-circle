-- Migration: arena_duels
-- Durable record for live 1v1 duels in the Arena. The quiz itself runs in an
-- in-memory two-seat live room; this table keeps the invite, scores, winner.

CREATE TABLE IF NOT EXISTS "ArenaDuel" (
  "id"            TEXT PRIMARY KEY,
  "hostId"        TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
  "opponentId"    TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
  "mcqResourceId" TEXT NOT NULL,
  "liveCode"      TEXT NOT NULL,
  "status"        TEXT NOT NULL DEFAULT 'pending',
  "numQuestions"  INTEGER NOT NULL DEFAULT 5,
  "hostScore"     INTEGER NOT NULL DEFAULT 0,
  "oppScore"      INTEGER NOT NULL DEFAULT 0,
  "winnerId"      TEXT,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt"   TIMESTAMP(3)
);

CREATE INDEX IF NOT EXISTS "ArenaDuel_hostId_status_idx" ON "ArenaDuel"("hostId", "status");
CREATE INDEX IF NOT EXISTS "ArenaDuel_opponentId_status_idx" ON "ArenaDuel"("opponentId", "status");
CREATE INDEX IF NOT EXISTS "ArenaDuel_liveCode_idx" ON "ArenaDuel"("liveCode");
