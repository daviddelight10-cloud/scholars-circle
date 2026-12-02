-- Migration: resource_text_index
-- Persisted extracted document text powering the Scholar agent's content-aware
-- retrieval. db push creates the table from schema.prisma; the GIN expression
-- index below cannot be expressed in Prisma schema, so server boot also runs
-- this statement idempotently (see lib/documentTextIndex.js ensureTextIndex).

CREATE TABLE IF NOT EXISTS "ResourceTextContent" (
  "resourceId"  TEXT PRIMARY KEY REFERENCES "Resource"("id") ON DELETE CASCADE,
  "contentHash" TEXT,
  "text"        TEXT NOT NULL,
  "pageCount"   INTEGER NOT NULL DEFAULT 0,
  "charCount"   INTEGER NOT NULL DEFAULT 0,
  "status"      TEXT NOT NULL DEFAULT 'ready',
  "extractedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "ResourceTextContent_contentHash_idx" ON "ResourceTextContent"("contentHash");

-- Expression index: Postgres only uses it when queries compute the tsvector
-- with the same ('english') config — scholarRetrieval.js relies on that.
CREATE INDEX IF NOT EXISTS resource_text_fts ON "ResourceTextContent" USING gin(to_tsvector('english', text));
