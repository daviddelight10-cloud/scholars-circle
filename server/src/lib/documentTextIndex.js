// Persisted document-text index — the foundation of the Scholar agent's
// content-aware retrieval. One row per document resource, extracted once,
// deduped by contentHash (the same PDF passed around a campus extracts once
// no matter how many students upload it).
//
// Write paths:
//   - fire-and-forget after upload (resources.js POST /)
//   - lazy self-healing via ensureUserIndexed when a search finds thin coverage
//   - on-demand inside the agent's read_document tool
//
// Failure is always silent: indexing is an enhancement, never a blocker.

import crypto from "crypto";
import { prisma } from "../db.js";
import { downloadFile, extractTextFromBuffer } from "./voiceGrounding.js";

const MAX_STORE_CHARS = 60000; // ~15-20 dense pages — plenty for FTS ranking
const MIN_TEXT_CHARS = 100;    // below this it's a scan with no text layer
const DOWNLOAD_TIMEOUT_MS = 30000;

// File-backed document types. mcq/flashcard_deck/exam are JSON-content rows —
// retrieval scans those directly, no extraction needed. Images have no text.
const INDEXABLE_TYPES = new Set(["pdf", "docx", "pptx", "txt", "note", "notes", "summary"]);

function isIndexable(resource) {
  if (!INDEXABLE_TYPES.has(resource.contentType)) return false;
  return !!(resource.fileUrl || resource.description);
}

/**
 * Idempotently index one resource. Returns the row (or null when the resource
 * isn't a document type). Never throws — callers are fire-and-forget.
 */
export async function indexResourceText(resourceId) {
  try {
    const resource = await prisma.resource.findUnique({
      where: { id: resourceId },
      select: {
        id: true, contentType: true, fileUrl: true, fileName: true,
        mimeType: true, contentHash: true, description: true,
      },
    });
    if (!resource || !isIndexable(resource)) return null;

    // File-less text notes index their description directly.
    if (!resource.fileUrl) {
      const text = (resource.description || "").slice(0, MAX_STORE_CHARS);
      if (text.length < MIN_TEXT_CHARS) return null;
      return await upsertText(resource.id, null, text, 0);
    }

    // Already indexed and the file hasn't changed — nothing to do.
    const existing = await prisma.resourceTextContent.findUnique({ where: { resourceId } });
    if (existing && existing.status === "ready" && resource.contentHash && existing.contentHash === resource.contentHash) {
      return existing;
    }

    const buffer = await Promise.race([
      downloadFile(resource.fileUrl),
      new Promise((_, rej) => setTimeout(() => rej(new Error("download timeout")), DOWNLOAD_TIMEOUT_MS)),
    ]);

    // contentHash is lazily backfilled across the app (classifier/page tutor
    // do the same) — compute once here when missing so dedupe can use it.
    let contentHash = resource.contentHash;
    if (!contentHash) {
      contentHash = crypto.createHash("sha256").update(buffer).digest("hex");
      prisma.resource.update({ where: { id: resource.id }, data: { contentHash } }).catch(() => {});
    }

    // Dedupe: another resource with the same bytes already extracted → copy.
    if (contentHash) {
      const twin = await prisma.resourceTextContent.findFirst({
        where: { contentHash, resourceId: { not: resourceId }, status: "ready" },
      });
      if (twin) {
        return await upsertText(resource.id, contentHash, twin.text, twin.pageCount, "ready");
      }
    }

    const text = await extractTextFromBuffer(buffer, resource.mimeType, resource.fileName || "");
    const clean = (text || "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    if (clean.length < MIN_TEXT_CHARS) {
      return await upsertText(resource.id, contentHash, "", 0, "empty");
    }
    return await upsertText(resource.id, contentHash, clean.slice(0, MAX_STORE_CHARS), 0, "ready");
  } catch (err) {
    console.warn(`[documentTextIndex] index failed for ${resourceId}:`, err.message);
    try {
      await upsertText(resourceId, null, "", 0, "failed");
    } catch {}
    return null;
  }
}

async function upsertText(resourceId, contentHash, text, pageCount, status = "ready") {
  return prisma.resourceTextContent.upsert({
    where: { resourceId },
    update: { contentHash, text, pageCount, charCount: text.length, status, extractedAt: new Date() },
    create: { resourceId, contentHash, text, pageCount, charCount: text.length, status },
  });
}

/**
 * Lazy self-healing backfill: index a bounded batch of the user's own
 * unindexed documents. Fire-and-forget from the search path — coverage grows
 * organically per user instead of needing a migration-time batch job.
 */
export function ensureUserIndexed(userId, limit = 6) {
  (async () => {
    try {
      const docs = await prisma.resource.findMany({
        where: {
          uploadedBy: userId,
          contentType: { in: [...INDEXABLE_TYPES] },
          fileUrl: { not: null },
          textContent: { is: null },
        },
        select: { id: true },
        orderBy: { createdAt: "desc" },
        take: limit,
      });
      // Serial on purpose — extraction is CPU-bound; a burst per search would
      // stampede the small Railway box when a heavy user first appears.
      for (const d of docs) {
        await indexResourceText(d.id).catch(() => {});
      }
    } catch {}
  })().catch(() => {});
}

/**
 * Boot-time FTS index ensure. Prisma schema can't express a GIN index over
 * to_tsvector('english', text), and Railway applies schema with `db push`
 * (which never runs migration.sql files) — so the index is created here,
 * idempotently, on every boot. IF NOT EXISTS makes it a no-op after first run.
 * Querying must use the same 'english' config or the index won't be used.
 */
export function ensureTextIndex() {
  prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS resource_text_fts ON "ResourceTextContent" USING gin(to_tsvector('english', text))`
  ).then(() => console.log("[documentTextIndex] FTS index ensured"))
   .catch((err) => console.warn("[documentTextIndex] FTS index ensure failed (table may not exist yet):", err.message));
}
