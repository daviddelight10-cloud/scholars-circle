-- Migration: arena_notices
CREATE TABLE IF NOT EXISTS "ArenaNotice" (
  "id"        TEXT PRIMARY KEY,
  "userId"    TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
  "title"     TEXT NOT NULL,
  "body"      TEXT NOT NULL DEFAULT '',
  "tag"       TEXT,
  "data"      JSONB,
  "readAt"    TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "ArenaNotice_userId_readAt_createdAt_idx" ON "ArenaNotice"("userId", "readAt", "createdAt");
