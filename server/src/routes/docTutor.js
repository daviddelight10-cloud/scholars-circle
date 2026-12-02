// Doc Tutor — whole-document courses. One analysis pass per document (shared
// cache by content hash), chapters generating progressively in background.
//
// Gating (env-tunable):
//   FREE_READ_CHAPTERS  — chapters free users can read in any course (first N)
//   FREE_GENERATE_TOTAL — lifetime fresh generations a free user can trigger
//   Audio GENERATION is premium-only; playback is free once cached.
// The lock is enforced server-side: locked chapters never leave the API.
import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { prisma } from "../db.js";
import { fetchPdfBytes, pageTexts, sha256 } from "../lib/pageTutor/pdfPage.js";
import { analyzeDocument, hasEnoughText } from "../lib/docTutor/pipeline.js";
import { PROMPT_VERSION } from "../lib/docTutor/prompts.js";
import { enqueueChapters, enqueueChapterAudio, seedChapterAudioRows, resetChapterAudio, sweepDocTutor } from "../lib/docTutor/courseJob.js";
import { signedUrl, AUDIO_BUCKET } from "../lib/storage.js";
import { updateUniversalStreak } from "../lib/streak.js";
import { addLeagueXP } from "../lib/badges.js";
import { isPremiumUser } from "../lib/social.js";

const router = Router();

const FREE_READ_CHAPTERS = Math.max(1, Number(process.env.DOC_TUTOR_FREE_READ_CHAPTERS) || 2);
const FREE_GENERATE_TOTAL = Math.max(0, Number(process.env.DOC_TUTOR_FREE_GENERATE_TOTAL) || 2);
const XP_CHAPTER = 15;
const XP_COURSE = 40;

const canAccessResource = (resource, userId) =>
  !!resource && (resource.uploadedBy === userId || resource.status === "approved" || resource.linkShared);

// A cached course may be served when the user can access ANY resource
// carrying the same content — same shared-cache rule as the page tutor.
async function canAccessCourse(course, userId) {
  const r = await prisma.resource.findFirst({
    where: {
      contentHash: course.contentHash,
      OR: [{ uploadedBy: userId }, { status: "approved" }, { linkShared: true }],
    },
    select: { id: true },
  });
  return !!r;
}

// Serialize a chapter for the response, stripping locked content for free
// users. The lock is structural — premium wall is never a client-side fiction.
function chapterPayload(ch, premium) {
  const locked = !premium && ch.idx >= FREE_READ_CHAPTERS;
  const base = {
    id: ch.id,
    idx: ch.idx,
    title: ch.title,
    subtitle: ch.subtitle,
    pageStart: ch.pageStart,
    pageEnd: ch.pageEnd,
    status: ch.status,
    locked,
    audioStatus: locked ? "locked" : ch.audioStatus,
  };
  if (locked || ch.status !== "ready" || !ch.content) return base;
  return { ...base, content: ch.content };
}

function coursePayload(course, chapters, premium, extra = {}) {
  const outline = Array.isArray(course.outline) ? course.outline : [];
  return {
    courseId: course.id,
    status: course.status,
    title: course.title,
    pitch: course.pitch,
    docType: course.docType,
    totalPages: course.totalPages,
    promptVersion: course.promptVersion,
    chapters: chapters.map((ch) => chapterPayload(ch, premium)),
    freeReadChapters: FREE_READ_CHAPTERS,
    outlineHooks: outline.map((o) => ({ hook: o.hook || "" })),
    ...extra,
  };
}

async function loadViewer(userId) {
  return prisma.user.findUnique({
    where: { id: userId },
    select: { role: true, isActivated: true, activationExpiry: true },
  });
}

const inflight = new Map(); // contentHash -> Promise — one analysis per document at a time

// ── POST /doc-tutor/course { resourceId } ─────────────────────────────────
// Serve the cached course or kick off generation. Fully async: analysis and
// chapters run in background — the client polls GET /course/:id. First
// response arrives in milliseconds; the course assembles visibly.
router.post("/course", requireAuth, async (req, res) => {
  try {
    const resource = await prisma.resource.findUnique({ where: { id: String(req.body?.resourceId || "") } });
    if (!resource) return res.status(404).json({ error: "Resource not found" });
    if (resource.contentType !== "pdf") return res.status(400).json({ error: "The Doc Tutor works on PDF documents" });
    if (!canAccessResource(resource, req.user.sub)) return res.status(403).json({ error: "No access to this resource" });

    const viewer = await loadViewer(req.user.sub);
    const premium = isPremiumUser(viewer);

    // Content hash — lazily backfilled, same as the page tutor.
    let contentHash = resource.contentHash;
    if (!contentHash) {
      const pdfBuf = await fetchPdfBytes(resource);
      contentHash = sha256(pdfBuf);
      prisma.resource.update({ where: { id: resource.id }, data: { contentHash } }).catch(() => {});
    }

    // Cache hit — serve immediately regardless of who generated it.
    const existing = await prisma.docCourse.findUnique({
      where: { contentHash_promptVersion: { contentHash, promptVersion: PROMPT_VERSION } },
      include: { chapters: { orderBy: { idx: "asc" } } },
    });
    if (existing && !existing.hidden) {
      prisma.docCourseEvent.create({ data: { userId: req.user.sub, courseId: existing.id, kind: "open" } }).catch(() => {});
      return res.json(coursePayload(existing, existing.chapters, premium, { cached: true }));
    }
    if (existing?.hidden) {
      return res.status(410).json({ error: "This course was taken down after error reports" });
    }

    // Fresh generation — gated.
    if (!premium) {
      const generated = await prisma.docCourse.count({
        where: { triggeredBy: req.user.sub, status: { notIn: ["failed"] } },
      });
      if (generated >= FREE_GENERATE_TOTAL) {
        return res.status(403).json({
          error: `Free plan includes ${FREE_GENERATE_TOTAL} full courses — upgrade for unlimited. Courses classmates already built are free to read.`,
          code: "premium_required",
        });
      }
    }

    // Dedupe concurrent triggers for the same document.
    if (inflight.has(contentHash)) {
      await inflight.get(contentHash).catch(() => {});
      const nowThere = await prisma.docCourse.findUnique({
        where: { contentHash_promptVersion: { contentHash, promptVersion: PROMPT_VERSION } },
        include: { chapters: { orderBy: { idx: "asc" } } },
      });
      if (nowThere) return res.json(coursePayload(nowThere, nowThere.chapters, premium, { cached: true }));
      return res.status(502).json({ error: "Could not start the course — try again shortly" });
    }

    const work = (async () => {
      // Extract per-page text — the same cached parser the page tutor uses.
      const pdfBuf = await fetchPdfBytes(resource);
      const pages = await pageTexts(pdfBuf, resource.id);
      if (!hasEnoughText(pages)) {
        const err = new Error("scan");
        err.scanlike = true;
        throw err;
      }
      const a = await analyzeDocument(pages, resource.title);
      if (!a.ok) throw new Error(a.error || "analysis failed");

      // Create course + chapter rows, then launch chapter generation.
      let course;
      try {
        course = await prisma.docCourse.create({
          data: {
            contentHash,
            resourceId: resource.id,
            triggeredBy: req.user.sub,
            promptVersion: PROMPT_VERSION,
            status: "generating",
            title: a.analysis.course_title,
            pitch: a.analysis.pitch,
            docType: a.analysis.doc_type,
            totalPages: a.coveredPages || pages.length,
            outline: a.analysis.chapters,
            generationSource: a.source || "gemini",
            model: a.model || null,
            tokensIn: a.tokensIn || 0,
            tokensOut: a.tokensOut || 0,
            chapters: {
              create: a.analysis.chapters.map((c, i) => ({
                idx: i,
                title: c.title,
                subtitle: c.subtitle,
                pageStart: c.pageStart,
                pageEnd: c.pageEnd,
                status: "pending",
              })),
            },
          },
        });
      } catch (e) {
        if (e.code === "P2002") return; // lost the race — the winner's row serves everyone
        throw e;
      }
      enqueueChapters(course.id);
    })().finally(() => inflight.delete(contentHash));

    inflight.set(contentHash, work);

    // Wait only for the analysis+course-row phase so the first response carries
    // the real skeleton — chapters keep generating in background after it.
    const workErr = await work.catch((err) => err);
    const course = await prisma.docCourse.findUnique({
      where: { contentHash_promptVersion: { contentHash, promptVersion: PROMPT_VERSION } },
      include: { chapters: { orderBy: { idx: "asc" } } },
    });
    if (!course) {
      if (workErr?.scanlike) {
        return res.status(422).json({
          error: "This PDF is a scan — its pages are images with no readable text. The Doc Tutor needs a text-based PDF.",
          code: "scanned_document",
        });
      }
      return res.status(502).json({ error: "Could not build the course right now — try again shortly" });
    }
    prisma.docCourseEvent.create({ data: { userId: req.user.sub, courseId: course.id, kind: "open" } }).catch(() => {});
    return res.status(201).json(coursePayload(course, course.chapters, premium, { cached: false }));
  } catch (err) {
    console.error("[docTutor] course error:", err);
    return res.status(500).json({ error: "Failed to start the course" });
  }
});

// ── GET /doc-tutor/course/:id — poll as chapters land ─────────────────────
router.get("/course/:id", requireAuth, async (req, res) => {
  try {
    const course = await prisma.docCourse.findUnique({
      where: { id: String(req.params.id) },
      include: { chapters: { orderBy: { idx: "asc" } } },
    });
    if (!course || course.hidden) return res.status(404).json({ error: "Course not found" });
    if (!(await canAccessCourse(course, req.user.sub))) return res.status(403).json({ error: "No access" });
    const viewer = await loadViewer(req.user.sub);
    res.json(coursePayload(course, course.chapters, isPremiumUser(viewer)));
  } catch {
    res.status(500).json({ error: "Failed to load the course" });
  }
});

// ── POST /doc-tutor/chapter/:id/listen — premium-only audio generation ────
router.post("/chapter/:id/listen", requireAuth, async (req, res) => {
  try {
    const chapter = await prisma.docChapter.findUnique({
      where: { id: String(req.params.id) },
      include: { course: true },
    });
    if (!chapter || chapter.course.hidden) return res.status(404).json({ error: "Chapter not found" });
    if (!(await canAccessCourse(chapter.course, req.user.sub))) return res.status(403).json({ error: "No access" });
    if (chapter.status !== "ready" || !chapter.content) return res.status(400).json({ error: "This chapter isn't ready yet" });
    const viewer = await loadViewer(req.user.sub);
    if (!isPremiumUser(viewer)) {
      return res.status(403).json({ error: "Chapter audio is a Premium feature", code: "premium_required" });
    }
    const sections = chapter.content.sections || [];
    if (!sections.length) return res.status(400).json({ error: "Nothing to narrate" });
    await resetChapterAudio(chapter.id, sections);
    await prisma.docChapter.update({ where: { id: chapter.id }, data: { audioStatus: "pending" } });
    enqueueChapterAudio(chapter.id);
    prisma.docCourseEvent.create({ data: { userId: req.user.sub, courseId: chapter.courseId, kind: "listen", chapterIdx: chapter.idx } }).catch(() => {});
    res.json({ audioStatus: "pending" });
  } catch {
    res.status(500).json({ error: "Could not start the audio" });
  }
});

// ── GET /doc-tutor/chapter/:id/audio — poll until sections settle ─────────
router.get("/chapter/:id/audio", requireAuth, async (req, res) => {
  try {
    const chapter = await prisma.docChapter.findUnique({
      where: { id: String(req.params.id) },
      include: { course: true },
    });
    if (!chapter || chapter.course.hidden) return res.status(404).json({ error: "Chapter not found" });
    if (!(await canAccessCourse(chapter.course, req.user.sub))) return res.status(403).json({ error: "No access" });
    const rows = await prisma.docChapterAudio.findMany({ where: { chapterId: chapter.id }, orderBy: { sectionId: "asc" } });
    const sections = [];
    for (const r of rows) {
      sections.push({
        sectionId: r.sectionId,
        status: r.status,
        durationMs: r.durationMs,
        url: r.status === "ready" ? await signedUrl(r.path, { bucket: AUDIO_BUCKET }) : null,
      });
    }
    res.json({ audioStatus: chapter.audioStatus, sections });
  } catch {
    res.status(500).json({ error: "Failed to load audio" });
  }
});

// ── POST /doc-tutor/chapter/:id/flashcards — recall → FSRS ────────────────
router.post("/chapter/:id/flashcards", requireAuth, async (req, res) => {
  try {
    const chapter = await prisma.docChapter.findUnique({
      where: { id: String(req.params.id) },
      include: { course: true },
    });
    if (!chapter || chapter.course.hidden) return res.status(404).json({ error: "Chapter not found" });
    if (!(await canAccessCourse(chapter.course, req.user.sub))) return res.status(403).json({ error: "No access" });
    const resourceId = String(req.body?.resourceId || chapter.course.resourceId || "");
    const resource = await prisma.resource.findUnique({ where: { id: resourceId } });
    if (!resource || !canAccessResource(resource, req.user.sub)) return res.status(403).json({ error: "No access to this resource" });

    const recall = Array.isArray(chapter.content?.recall) ? chapter.content.recall : [];
    if (!recall.length) return res.status(400).json({ error: "This chapter has no recall questions" });

    const existing = await prisma.pdfFlashcard.findMany({
      where: { userId: req.user.sub, resourceId: resource.id },
      select: { front: true },
    });
    const have = new Set(existing.map((f) => f.front.trim().toLowerCase()));
    let created = 0;
    for (const r of recall) {
      const front = String(r.question || "").trim();
      const back = String(r.answer || "").trim();
      if (!front || !back || have.has(front.toLowerCase())) continue;
      const card = await prisma.pdfFlashcard.create({
        data: { userId: req.user.sub, resourceId: resource.id, front, back, sourcePage: chapter.pageStart },
      });
      await prisma.pdfReviewItem.create({
        data: { userId: req.user.sub, resourceId: resource.id, itemType: "flashcard", pageIndex: -1, flashcardId: card.id, topic: `${chapter.course.title} — ${chapter.title}`, subject: resource.subject },
      }).catch(() => {});
      created += 1;
    }
    prisma.docCourseEvent.create({ data: { userId: req.user.sub, courseId: chapter.courseId, kind: "flashcards_saved", chapterIdx: chapter.idx } }).catch(() => {});
    res.status(201).json({ created, total: recall.length });
  } catch {
    res.status(500).json({ error: "Failed to save flashcards" });
  }
});

// ── POST /doc-tutor/course/:id/report — moderation, same pattern as pages ─
router.post("/course/:id/report", requireAuth, async (req, res) => {
  try {
    const course = await prisma.docCourse.findUnique({ where: { id: String(req.params.id) } });
    if (!course) return res.status(404).json({ error: "Course not found" });
    const reason = ["errors", "outdated", "inappropriate", "other"].includes(req.body?.reason) ? req.body.reason : "errors";
    const note = String(req.body?.note || "").slice(0, 500);
    await prisma.report.upsert({
      where: { reporterId_targetType_targetId: { reporterId: req.user.sub, targetType: "docCourse", targetId: course.id } },
      create: { reporterId: req.user.sub, targetType: "docCourse", targetId: course.id, reason, note },
      update: { reason, note },
    });
    const count = await prisma.report.count({ where: { targetType: "docCourse", targetId: course.id } });
    const hidden = count >= 3;
    await prisma.docCourse.update({
      where: { id: course.id },
      data: { reportCount: count, ...(hidden && !course.hidden ? { hidden: true, status: "hidden" } : {}) },
    });
    prisma.docCourseEvent.create({ data: { userId: req.user.sub, courseId: course.id, kind: "report" } }).catch(() => {});
    res.status(201).json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to send report" });
  }
});

// ── POST /doc-tutor/course/:id/event — metrics + completion XP ────────────
const EVENT_KINDS = new Set(["open", "chapter_complete", "course_complete", "recall_answer", "flashcards_saved", "listen", "report", "audio_finish"]);

router.post("/course/:id/event", requireAuth, async (req, res) => {
  const kind = String(req.body?.kind || "");
  if (!EVENT_KINDS.has(kind)) return res.status(400).json({ error: "bad kind" });
  try {
    const courseId = String(req.params.id);
    const chapterIdx = Number.isInteger(req.body?.chapterIdx) ? req.body.chapterIdx : null;
    let xpAwarded = 0;

    // Completion rewards — once per user per chapter / per course.
    if (kind === "chapter_complete" && chapterIdx != null) {
      const already = await prisma.docCourseEvent.findFirst({
        where: { userId: req.user.sub, courseId, kind: "chapter_complete", chapterIdx },
        select: { id: true },
      });
      if (!already) {
        xpAwarded = XP_CHAPTER;
      }
    } else if (kind === "course_complete") {
      const already = await prisma.docCourseEvent.findFirst({
        where: { userId: req.user.sub, courseId, kind: "course_complete" },
        select: { id: true },
      });
      if (!already) xpAwarded = XP_COURSE;
    }

    if (xpAwarded > 0) {
      await prisma.user.update({ where: { id: req.user.sub }, data: { totalXp: { increment: xpAwarded } } }).catch(() => {});
      await prisma.userProgress.upsert({
        where: { userId: req.user.sub },
        create: { userId: req.user.sub, xp: xpAwarded },
        update: { xp: { increment: xpAwarded } },
      }).catch(() => {});
      const dedupeKey = kind === "chapter_complete" ? `dt_ch:${courseId}:${chapterIdx}` : `dt_course:${courseId}`;
      addLeagueXP(req.user.sub, xpAwarded, { source: "docTutor", dedupeKey }).catch(() => {});
      updateUniversalStreak(req.user.sub, prisma).catch(() => {});
    }

    await prisma.docCourseEvent.create({ data: { userId: req.user.sub, courseId, kind, chapterIdx } });
    res.json({ ok: true, xpAwarded });
  } catch {
    res.status(500).json({ error: "failed" });
  }
});

export { sweepDocTutor };
export default router;
