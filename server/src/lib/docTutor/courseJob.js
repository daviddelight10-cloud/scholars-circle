// Doc Tutor background jobs — chapter generation queue + per-chapter audio.
// In-process serial queues, same pattern as the page tutor's audio job:
// generation bursts must never stampede the small Railway box.
import { prisma } from "../../db.js";
import { fetchPdfBytes, pageTexts } from "../pageTutor/pdfPage.js";
import { generateChapter } from "./pipeline.js";
import { synthesizeSection } from "../pageTutor/tts.js";
import { stripStageDirections } from "../pageTutor/lessonSchema.js";
import { saveBuffer, removePrefix, AUDIO_BUCKET } from "../storage.js";

const chapterRuns = new Set();  // courseId currently generating
const audioRuns = new Set();    // chapterId currently synthesizing

// ── Chapter generation queue ──────────────────────────────────────────────
// Generates every pending/failed chapter of a course serially, then settles
// the course status. Fire-and-forget from the course endpoint; the client
// polls chapter statuses as they flip ready.
export function enqueueChapters(courseId) {
  if (chapterRuns.has(courseId)) return;
  chapterRuns.add(courseId);
  (async () => {
    try {
      const course = await prisma.docCourse.findUnique({
        where: { id: courseId },
        include: { chapters: { orderBy: { idx: "asc" } }, resource: { select: { id: true, fileUrl: true } } },
      });
      if (!course) return;
      const resource = course.resource || await prisma.resource.findFirst({
        where: { contentHash: course.contentHash },
        select: { id: true, fileUrl: true },
      });
      if (!resource?.fileUrl) {
        await prisma.docCourse.update({ where: { id: courseId }, data: { status: "failed" } }).catch(() => {});
        return;
      }

      // One download + one parse serves every chapter.
      const pdfBuf = await fetchPdfBytes({ id: resource.id, fileUrl: resource.fileUrl });
      const pages = await pageTexts(pdfBuf, resource.id);
      const outline = Array.isArray(course.outline) ? course.outline : [];
      const chapterCount = outline.length || course.chapters.length;

      let succeeded = 0;
      let failed = 0;
      for (const ch of course.chapters) {
        if (ch.status === "ready") { succeeded++; continue; }
        const outlineEntry = outline[ch.idx] || {};
        await prisma.docChapter.update({ where: { id: ch.id }, data: { status: "generating" } }).catch(() => {});
        try {
          const r = await Promise.race([
            generateChapter({
              pages,
              chapter: {
                index: ch.idx,
                title: ch.title || outlineEntry.title,
                subtitle: ch.subtitle || outlineEntry.subtitle,
                hook: outlineEntry.hook || "",
                pageStart: ch.pageStart,
                pageEnd: ch.pageEnd,
              },
              courseTitle: course.title,
              docType: course.docType,
              chapterCount,
            }),
            new Promise((_, rej) => setTimeout(() => rej(new Error("chapter timeout")), 150_000)),
          ]);
          if (!r.ok) throw new Error(r.error || "generation failed");
          await prisma.docChapter.update({
            where: { id: ch.id },
            data: {
              status: "ready",
              content: r.content,
              generationSource: r.source || "gemini",
              tokensIn: r.tokensIn || 0,
              tokensOut: r.tokensOut || 0,
            },
          });
          await prisma.docCourse.update({
            where: { id: courseId },
            data: { tokensIn: { increment: r.tokensIn || 0 }, tokensOut: { increment: r.tokensOut || 0 } },
          }).catch(() => {});
          succeeded++;
        } catch (err) {
          console.warn(`[docTutor] chapter ${courseId}/${ch.idx} failed:`, err.message);
          await prisma.docChapter.update({ where: { id: ch.id }, data: { status: "failed" } }).catch(() => {});
          failed++;
        }
      }

      const status = succeeded === course.chapters.length ? "ready"
        : succeeded > 0 ? "partial"
        : "failed";
      await prisma.docCourse.update({ where: { id: courseId }, data: { status } }).catch(() => {});
      console.log(`[docTutor] course ${courseId} settled: ${status} (${succeeded} ready, ${failed} failed)`);
    } catch (err) {
      console.error(`[docTutor] chapter queue ${courseId}:`, err.message);
      await prisma.docCourse.update({ where: { id: courseId }, data: { status: "failed" } }).catch(() => {});
    } finally {
      chapterRuns.delete(courseId);
    }
  })().catch((e) => console.warn("[docTutor] chapter job:", e.message));
}

// ── Chapter audio (on-demand) ─────────────────────────────────────────────
// Triggered when a premium student taps "listen" — sections synthesize in
// background exactly like the page tutor. Audio is then cached for everyone.
async function updateChapterAudioStatus(chapterId) {
  const rows = await prisma.docChapterAudio.findMany({ where: { chapterId }, select: { status: true } });
  const total = rows.length;
  const ready = rows.filter((r) => r.status === "ready").length;
  const status = total === 0 ? "idle"
    : ready === total ? "ready"
    : ready > 0 ? "partial"
    : rows.every((r) => r.status === "failed") ? "failed" : "pending";
  await prisma.docChapter.update({ where: { id: chapterId }, data: { audioStatus: status } }).catch(() => {});
  return status;
}

async function processAudioSection(chapterId, row) {
  const chapter = await prisma.docChapter.findUnique({ where: { id: chapterId }, select: { content: true, voice: true, courseId: true } });
  const section = (chapter?.content?.sections || []).find((s) => s.id === row.sectionId);
  const narration = stripStageDirections(section?.narration);
  if (!narration) {
    await prisma.docChapterAudio.update({ where: { id: row.id }, data: { status: "failed" } }).catch(() => {});
    return;
  }
  const r = await synthesizeSection(narration, chapter.voice || undefined);
  if (!r.ok) {
    console.warn(`[docTutor] TTS ${chapterId}/${row.sectionId}: ${r.error}`);
    await prisma.docChapterAudio.update({ where: { id: row.id }, data: { status: "failed" } }).catch(() => {});
    return;
  }
  try {
    const objectPath = `doc/${chapterId}/${row.sectionId}.mp3`;
    const stored = await saveBuffer(r.mp3, objectPath, { bucket: AUDIO_BUCKET, contentType: "audio/mpeg" });
    await prisma.docChapterAudio.update({
      where: { id: row.id },
      data: { path: stored, bytes: r.mp3.byteLength, durationMs: r.durationMs, status: "ready" },
    });
    if (chapter.courseId) {
      await prisma.docCourse.update({ where: { id: chapter.courseId }, data: { ttsChars: { increment: r.chars } } }).catch(() => {});
    }
  } catch (err) {
    console.warn(`[docTutor] audio storage ${chapterId}/${row.sectionId}: ${err.message}`);
    await prisma.docChapterAudio.update({ where: { id: row.id }, data: { status: "failed" } }).catch(() => {});
  }
}

export function enqueueChapterAudio(chapterId) {
  if (audioRuns.has(chapterId)) return;
  audioRuns.add(chapterId);
  (async () => {
    try {
      const rows = await prisma.docChapterAudio.findMany({
        where: { chapterId, status: { in: ["pending", "failed"] } },
        orderBy: { sectionId: "asc" },
      });
      for (const row of rows) {
        await Promise.race([
          processAudioSection(chapterId, row),
          new Promise((_, reject) => setTimeout(() => reject(new Error("section timeout")), 90_000)),
        ]).catch((e) => console.warn(`[docTutor] audio ${chapterId}/${row.sectionId}:`, e.message));
      }
      await updateChapterAudioStatus(chapterId);
    } finally {
      audioRuns.delete(chapterId);
    }
  })().catch((e) => console.warn("[docTutor] audio job:", e.message));
}

export async function seedChapterAudioRows(chapterId, sections) {
  await prisma.docChapterAudio.createMany({
    data: sections.map((s) => ({ chapterId, sectionId: s.id, path: "", status: "pending" })),
    skipDuplicates: true,
  });
}

export async function resetChapterAudio(chapterId, sections) {
  await removePrefix(`doc/${chapterId}/`, { bucket: AUDIO_BUCKET }).catch(() => {});
  await prisma.docChapterAudio.deleteMany({ where: { chapterId } }).catch(() => {});
  await seedChapterAudioRows(chapterId, sections);
}

// Boot sweep — resume interrupted work: courses stuck mid-generation and
// chapters with audio mid-flight. Runs once at startup.
export async function sweepDocTutor() {
  try {
    const stuck = await prisma.docCourse.findMany({
      where: { status: { in: ["generating"] } },
      select: { id: true },
      take: 10,
    });
    for (const c of stuck) {
      // Chapters still marked "generating" were interrupted — reset them so
      // the queue picks them up as pending work.
      await prisma.docChapter.updateMany({
        where: { courseId: c.id, status: "generating" },
        data: { status: "pending" },
      }).catch(() => {});
      enqueueChapters(c.id);
    }
    const audioStuck = await prisma.docChapter.findMany({
      where: { audioStatus: { in: ["pending", "partial"] } },
      select: { id: true },
      take: 10,
    });
    for (const ch of audioStuck) enqueueChapterAudio(ch.id);
    if (stuck.length || audioStuck.length) {
      console.log(`[docTutor] sweep resumed ${stuck.length} courses, ${audioStuck.length} audio chapters`);
    }
  } catch (err) {
    console.warn("[docTutor] sweep failed:", err.message);
  }
}
