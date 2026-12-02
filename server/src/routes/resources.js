import express from "express";
import crypto from "crypto";
import { Readable } from "stream";
import { prisma } from "../db.js";
import { requireAuth, requireRole, optionalAuth } from "../middleware/auth.js";
import { aiRateLimit } from "../middleware/aiRateLimit.js";
import multer from "multer";
import path from "path";
import { uploadFile, deleteFile } from "../lib/supabaseStorage.js";
import { classifyResourceTags } from "../lib/classifyDocument.js";
import { indexResourceText } from "../lib/documentTextIndex.js";
import { updateUniversalStreak } from "../lib/streak.js";
import { fsrsRate, fsrsNewCard, intervalLabel, stateLabel, isMastered } from "../lib/fsrs.js";
import { pptxToPdf } from "../lib/pptxToPdf.js";
import { matchDocumentToSkeleton } from "../lib/topicExtractionService.js";
import { logError } from "../lib/logger.js";
import { addLeagueXP } from "../lib/badges.js";
import { parseScore, xpAttemptLimiter } from "../lib/validateScore.js";
import { rankAttempts, isDailyPayload, DAILY_BONUS_XP } from "../lib/challengeRank.js";
import { loadReviewScope, reviewFolderOf } from "../lib/reviewScope.js";

const router = express.Router();

// Memory storage — file buffer sent directly to Supabase, never written to disk
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB
  fileFilter: (req, file, cb) => {
    const allowedExtensions = [".pdf", ".docx", ".doc", ".txt", ".json", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".pptx"];
    const allowedMimeTypes = [
      "application/pdf",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/msword",
      "text/plain",
      "application/json",
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/gif",
      "image/bmp",
    ];
    const ext = path.extname(file.originalname).toLowerCase();
    const mime = (file.mimetype || "").toLowerCase();
    if (allowedExtensions.includes(ext) || allowedMimeTypes.includes(mime)) {
      cb(null, true);
    } else {
      cb(new Error("Only PDF, DOCX, PPTX, TXT, JSON, and image files are allowed (max 50MB)"));
    }
  },
});

// Helper: Generate unique share token — crypto-random, URL-safe base64url.
// 9 bytes → 12 chars (~72 bits), vs the old 6-char Math.random tokens
// (~31 bits) which were enumerable by guessing.
async function generateShareToken() {
  while (true) {
    const token = crypto.randomBytes(9).toString("base64url");
    const existing = await prisma.resource.findUnique({
      where: { shareToken: token },
      select: { id: true },
    }).catch(() => null);
    if (!existing) return token;
  }
}

// ── MCQ row sanitizer ───────────────────────────────────
// Stored mcqData rows are rendered verbatim by practice surfaces; a malformed
// row (stem under a nonstandard key, missing/short options, unresolvable
// `correct`) shows up as a card with options but no question. Coerce each row
// into the app shape { question, options, correct, explanation, ... } and drop
// the ones that can't be fixed. Lighter-touch than /deck/add: option keys are
// preserved, and metadata (topic/difficulty/qtype/format) plus PDF provenance
// (_src*) survive.
const MCQ_STEM_KEYS = ["question", "q", "stem", "text", "questionText", "body"];

function sanitizeMcqRow(raw) {
  if (!raw || typeof raw !== "object") return null;

  let question = "";
  for (const k of MCQ_STEM_KEYS) {
    const v = raw[k];
    if (v == null || typeof v === "object") continue;
    const s = String(v).trim();
    if (s) { question = s.slice(0, 1000); break; }
  }
  if (!question) return null;

  const rawOpts = raw.options;
  const entries = rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts)
    ? Object.entries(rawOpts)
    : (Array.isArray(rawOpts) ? rawOpts : []).map((v, i) => ["ABCDEF"[i], v]);
  const opts = Object.fromEntries(
    entries.slice(0, 8)
      .map(([k, v]) => [String(k).trim(), String(v ?? "").slice(0, 500)])
      .filter(([k, v]) => k && v.trim())
  );
  const keys = Object.keys(opts).sort();
  if (keys.length < 2) return null;

  const s = String(raw.correct ?? "").trim();
  let correct = null;
  if (Object.hasOwn(opts, s)) correct = s;
  else if (Object.hasOwn(opts, s.toUpperCase().slice(0, 1))) correct = s.toUpperCase().slice(0, 1);
  else if (/^\d+$/.test(s) && +s < keys.length) correct = keys[+s];
  else if (Number.isInteger(raw.correct) && raw.correct >= 0 && raw.correct < keys.length) correct = keys[raw.correct];
  else if (s.toLowerCase() === "true" || s.toLowerCase() === "false") {
    const k = keys.find((key) => opts[key].trim().toLowerCase() === s.toLowerCase());
    if (k) correct = k;
  }
  if (correct == null) return null;

  const entry = { question, options: opts, correct, explanation: String(raw.explanation || "").slice(0, 600) };
  if (raw.hint) entry.hint = String(raw.hint).slice(0, 300);
  if (typeof raw.topic === "string" && raw.topic.trim()) entry.topic = raw.topic.trim().slice(0, 120);
  if (["easy", "medium", "hard"].includes(raw.difficulty)) entry.difficulty = raw.difficulty;
  if (["recall", "applied", "vignette"].includes(raw.qtype || raw.type)) entry.qtype = raw.qtype || raw.type;
  if (raw.format === "tf") entry.format = "tf";
  if (raw._src) entry._src = String(raw._src).slice(0, 120);
  if (raw._srcTitle) entry._srcTitle = String(raw._srcTitle).slice(0, 200);
  if (raw._srcPage != null) entry._srcPage = Math.max(1, Math.round(Number(raw._srcPage) || 0)) || null;
  if (raw._srcToken) entry._srcToken = String(raw._srcToken).slice(0, 64);
  if (raw._quote) entry._quote = String(raw._quote).slice(0, 300);
  return entry;
}

function sanitizeMcqRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map(sanitizeMcqRow).filter(Boolean);
}

// Case-convergence for user-typed vocabulary (subject, department): when any
// resource already carries the value in some casing, reuse that exact
// spelling — the filter vocabulary converges on one variant instead of
// fragmenting into "BIOCHEMISTRY" / "biochemistry" duplicates.
async function canonicalFieldValue(field, value) {
  const exact = (value || "").trim();
  if (!exact) return value;
  try {
    const existing = await prisma.resource.findFirst({
      where: { [field]: { equals: exact, mode: "insensitive" } },
      select: { [field]: true },
    });
    return existing?.[field] || exact;
  } catch {
    return exact;
  }
}

// GET /api/resources - List resources with filters
router.get("/", requireAuth, async (req, res) => {
  try {
    const { search, type, subject, department, level, semester, universityId, university, courseCode, mine, tags, feed, take: takeRaw, cursor } = req.query;

    // Pagination + feed split — browse mode loads the user's school corpus
    // fully (naturally bounded) plus a windowed newest-first global stream,
    // so the initial payload stays flat as the catalog grows. Legacy callers
    // (no feed/take) get the full list exactly as before.
    const take = Math.min(parseInt(takeRaw, 10) || 0, 200);
    let userUniId = null;
    if (feed) {
      const prof = await prisma.userProfile.findUnique({ where: { userId: req.user.sub }, select: { universityId: true } });
      userUniId = prof?.universityId || null;
    }

    // Filter matching folds case — user-typed values fragment across casing
    // ("BIOCHEMISTRY" vs "biochemistry") but mean one thing.
    const where = {
      ...(mine === "1" && { uploadedBy: req.user.sub }),
      ...(search && {
        OR: [
          { title: { contains: search, mode: "insensitive" } },
          { subject: { contains: search, mode: "insensitive" } },
          { courseCode: { contains: search, mode: "insensitive" } },
          { description: { contains: search, mode: "insensitive" } },
        ],
      }),
      // Tag filters use OR semantics — a student hunting cat materials
      // wants cat1 OR cat2, not files tagged with both.
      ...(tags && { tags: { hasSome: String(tags).split(",").map((t) => t.trim()).filter(Boolean) } }),
      ...(type && type !== "all" && { contentType: type }),
      ...(subject && subject !== "all" && { subject: { equals: subject, mode: "insensitive" } }),
      ...(level && level !== "all" && { level }),
      ...(semester && semester !== "all" && { semester }),
      ...(universityId && universityId !== "all" && { universityId }),
      ...(university && university !== "all" && { university: { name: { equals: university, mode: "insensitive" } } }),
      ...(feed === "uni" && userUniId && { universityId: userUniId }),
      ...(feed === "uni" && !userUniId && { universityId: "__none__" }), // no school → empty uni feed
      ...(feed === "global" && userUniId && { OR: [{ universityId: null }, { universityId: { not: userUniId } }] }),
      ...(courseCode && courseCode !== "all" && { courseCode }),
      ...(department && department !== "all" && {
        OR: [
          { department },
          { resourceDepts: { some: { department: { name: department } } } },
        ],
      }),
    };

    const resources = await prisma.resource.findMany({
      where: {
        AND: [
          where,
          {
            // Users always see their own resources (including private/pending
            // AI-generated exams). Others only see approved, link-shared items.
            OR: [
              { uploadedBy: req.user.sub },
              {
                AND: [
                  { status: "approved" },
                  { linkShared: true },
                ],
              },
            ],
          },
          // Exams belong to their creator — never listed as flat rows for
          // other users (folder-saved exams are auto-approved and would leak).
          { NOT: { contentType: "exam", uploadedBy: { not: req.user.sub } } },
          // Frozen daily-challenge papers are challenge artifacts, not library
          // items — they stay reachable through the challenge itself.
          { NOT: { tags: { has: "arena-daily" } } },
        ],
      },
      include: {
        // Rich uploader shape — powers the document card's owner footer and
        // the profile sheet, same as the folder community endpoints return.
        uploader: {
          select: {
            id: true, username: true, role: true,
            lecturerProfile: { select: { fullName: true, title: true, department: true, institution: true, bio: true, isVerified: true } },
            userProfile: { select: { fullName: true, level: true, programme: true, department: true, bio: true, avatar: true } },
          },
        },
        university: { select: { id: true, name: true, type: true } },
        _count: { select: { bookmarks: true } },
        resourceDepts: { include: { department: { select: { id: true, name: true } } } },
        derivedResources: {
          // Only the caller's own exams surface as variants on a material.
          where: { OR: [{ contentType: { not: "exam" } }, { uploadedBy: req.user.sub }] },
          select: { id: true, contentType: true, title: true, shareToken: true, mcqData: true, flashcardData: true, fileName: true, description: true }
        },
      },
      orderBy: { createdAt: "desc" },
      ...(take > 0 && {
        take: take + 1, // one extra row is the hasMore probe
        ...(cursor && { cursor: { id: cursor }, skip: 1 }),
      }),
    });

    if (take > 0) {
      const hasMore = resources.length > take;
      const items = hasMore ? resources.slice(0, take) : resources;
      return res.json({ items, nextCursor: hasMore ? items[items.length - 1]?.id || null : null });
    }
    res.json(resources);
  } catch (error) {
    console.error("Error fetching resources:", error);
    res.status(500).json({ error: "Failed to fetch resources" });
  }
});

// GET /api/resources/teacher/my - Get user's own uploaded resources (MUST be before /:token)
router.get("/teacher/my", requireAuth, async (req, res) => {
  try {
    const resources = await prisma.resource.findMany({
      where: { uploadedBy: req.user.sub },
      include: { uploader: { select: { id: true, username: true, role: true } }, university: { select: { id: true, name: true, type: true } }, _count: { select: { bookmarks: true } }, resourceDepts: { include: { department: { select: { id: true, name: true } } } } },
      orderBy: { createdAt: "desc" },
    });
    res.json(resources);
  } catch (error) {
    console.error("Error fetching teacher resources:", error);
    res.status(500).json({ error: "Failed to fetch resources" });
  }
});

// GET /api/resources/teacher/insights — aggregate analytics for the uploader's materials (LECTURER)
router.get("/teacher/insights", requireAuth, requireRole("TEACHER", "LECTURER"), async (req, res) => {
  try {
    const uid = req.user.sub;
    const mine = await prisma.resource.findMany({
      where: { uploadedBy: uid },
      select: { id: true, title: true, contentType: true, viewCount: true, avgRating: true, ratingCount: true, shareToken: true, status: true, linkShared: true, createdAt: true },
      orderBy: { viewCount: "desc" },
    });
    const ids = mine.map((r) => r.id);
    if (!ids.length) return res.json({ empty: true, materials: [], days: [], viewsPerDay: [], totals: { materials: 0, views: 0, students: 0, attempts: 0, bookmarks: 0, likes: 0, avgRating: 0, comments: 0 }, topMaterials: [], comments: [], struggling: [] });

    const since = new Date(); since.setDate(since.getDate() - 30);
    const [views, bookmarks, likes, ratings, comments, attempts] = await Promise.all([
      prisma.resourceView.findMany({ where: { resourceId: { in: ids }, viewedAt: { gte: since } }, select: { userId: true, resourceId: true, viewedAt: true } }),
      prisma.resourceBookmark.count({ where: { resourceId: { in: ids } } }),
      prisma.resourceLike.count({ where: { resourceId: { in: ids } } }),
      prisma.resourceRating.findMany({ where: { resourceId: { in: ids } }, select: { stars: true } }),
      prisma.resourceComment.findMany({
        where: { resourceId: { in: ids } },
        orderBy: { createdAt: "desc" },
        take: 10,
        select: { id: true, text: true, createdAt: true, user: { select: { username: true } }, resource: { select: { id: true, title: true } } },
      }),
      prisma.quizAttempt.findMany({ where: { resourceId: { in: ids } }, select: { userId: true, score: true, total: true } }),
    ]);

    const days = Array.from({ length: 30 }, (_, i) => {
      const d = new Date(); d.setDate(d.getDate() - (29 - i));
      return d.toDateString();
    });
    const viewsPerDay = days.map((day) => views.filter((v) => new Date(v.viewedAt).toDateString() === day).length);

    // Students struggling across the uploader's materials (avg < 50% on 2+ attempts)
    const byUser = {};
    attempts.forEach((a) => {
      (byUser[a.userId] = byUser[a.userId] || { score: 0, total: 0, n: 0 });
      byUser[a.userId].score += a.score; byUser[a.userId].total += a.total; byUser[a.userId].n++;
    });
    const strugglingIds = Object.entries(byUser)
      .filter(([, s]) => s.n >= 2 && s.total > 0 && s.score / s.total < 0.5)
      .sort((a, b) => a[1].score / a[1].total - b[1].score / b[1].total)
      .slice(0, 10)
      .map(([id]) => id);
    const strugglingUsers = strugglingIds.length
      ? await prisma.user.findMany({ where: { id: { in: strugglingIds } }, select: { id: true, username: true, email: true } })
      : [];
    const struggling = strugglingIds.map((id) => ({
      ...(strugglingUsers.find((u) => u.id === id) || { id, username: "?" }),
      attempts: byUser[id].n,
      avgPct: Math.round((byUser[id].score / byUser[id].total) * 100),
    }));

    const avgRating = ratings.length ? ratings.reduce((s, r) => s + r.stars, 0) / ratings.length : 0;
    const viewsByRes = {};
    views.forEach((v) => { viewsByRes[v.resourceId] = (viewsByRes[v.resourceId] || 0) + 1; });

    res.json({
      days,
      viewsPerDay,
      totals: {
        materials: mine.length,
        views: mine.reduce((s, r) => s + r.viewCount, 0),
        students: new Set(views.map((v) => v.userId).filter(Boolean)).size,
        attempts: attempts.length,
        bookmarks,
        likes,
        comments: comments.length,
        avgRating: Math.round(avgRating * 10) / 10,
      },
      topMaterials: mine.slice(0, 6).map((r) => ({ ...r, views30d: viewsByRes[r.id] || 0 })),
      comments,
      struggling,
    });
  } catch (e) {
    console.error("teacher/insights:", e);
    res.status(500).json({ error: "Failed to load insights" });
  }
});

// GET /api/resources/:id/analytics — per-material analytics (uploader or staff)
router.get("/:id/analytics", requireAuth, async (req, res, next) => {
  if (req.params.id === "fsrs") return next();
  try {
    const resource = await prisma.resource.findUnique({
      where: { id: req.params.id },
      select: { id: true, title: true, uploadedBy: true, contentType: true, viewCount: true, mcqData: true, avgRating: true, ratingCount: true, shareToken: true, linkShared: true, createdAt: true },
    });
    if (!resource) return res.status(404).json({ error: "Resource not found" });
    const isStaff = req.user.role === "TEACHER" || req.user.role === "LECTURER";
    if (resource.uploadedBy !== req.user.sub && !isStaff) {
      return res.status(403).json({ error: "Only the uploader can view analytics" });
    }

    const since = new Date(); since.setDate(since.getDate() - 30);
    const [views, viewsAllTime, bookmarks, likes, ratings, comments, attempts, reviewItems, masteredItems] = await Promise.all([
      prisma.resourceView.findMany({ where: { resourceId: resource.id, viewedAt: { gte: since } }, select: { userId: true, viewedAt: true } }),
      prisma.resourceView.groupBy({ by: ["userId"], where: { resourceId: resource.id, userId: { not: null } }, _count: { _all: true } }),
      prisma.resourceBookmark.findMany({ where: { resourceId: resource.id }, select: { userId: true } }),
      prisma.resourceLike.findMany({ where: { resourceId: resource.id }, select: { userId: true } }),
      prisma.resourceRating.findMany({ where: { resourceId: resource.id }, select: { userId: true, stars: true, createdAt: true } }),
      prisma.resourceComment.findMany({
        where: { resourceId: resource.id },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: { id: true, text: true, createdAt: true, flagged: true, userId: true, user: { select: { username: true } } },
      }),
      prisma.quizAttempt.findMany({
        where: { resourceId: resource.id },
        select: { userId: true, score: true, total: true, mode: true, details: true, createdAt: true },
        orderBy: { createdAt: "desc" },
      }),
      // FSRS work on this material — items touched + mastered per student
      prisma.pdfReviewItem.groupBy({ by: ["userId"], where: { resourceId: resource.id }, _count: { _all: true }, _sum: { reps: true }, _max: { lastReviewAt: true } }),
      prisma.pdfReviewItem.groupBy({ by: ["userId"], where: { resourceId: resource.id, state: 2 }, _count: { _all: true } }),
    ]);

    const days = Array.from({ length: 30 }, (_, i) => {
      const d = new Date(); d.setDate(d.getDate() - (29 - i));
      return d.toDateString();
    });
    const viewsPerDay = days.map((day) => views.filter((v) => new Date(v.viewedAt).toDateString() === day).length);

    // Named viewers: most recent view per user
    const latestByUser = {};
    views.forEach((v) => {
      if (!v.userId) return;
      if (!latestByUser[v.userId] || new Date(v.viewedAt) > new Date(latestByUser[v.userId].viewedAt)) {
        latestByUser[v.userId] = { viewedAt: v.viewedAt, count: 0 };
      }
      latestByUser[v.userId].count++;
    });
    const viewerIds = Object.keys(latestByUser);
    const USER_DETAIL_SELECT = {
      id: true, username: true, email: true, fullName: true,
      userProfile: { select: { avatar: true, institution: true, schoolName: true, department: true, level: true, programme: true, university: { select: { name: true } } } },
      userDepartment: { select: { yearLevel: true, department: { select: { name: true } }, university: { select: { name: true } } } },
    };
    const viewers = viewerIds.length
      ? await prisma.user.findMany({ where: { id: { in: viewerIds } }, select: USER_DETAIL_SELECT })
      : [];
    const viewerList = viewers
      .map((u) => ({ id: u.id, username: u.username, email: u.email, lastViewed: latestByUser[u.id].viewedAt, viewCount: latestByUser[u.id].count }))
      .sort((a, b) => new Date(b.lastViewed) - new Date(a.lastViewed));

    // Quiz analytics — per-question miss rate from attempt details
    let quiz = null;
    if (attempts.length) {
      const totalScore = attempts.reduce((s, a) => s + (a.total ? a.score / a.total : 0), 0);
      const avgPct = Math.round((totalScore / attempts.length) * 100);
      const missCount = {};
      const seenCount = {};
      attempts.forEach((a) => {
        const det = Array.isArray(a.details) ? a.details : [];
        det.forEach((d) => {
          const qi = d.questionIndex;
          if (qi == null) return;
          seenCount[qi] = (seenCount[qi] || 0) + 1;
          if (!d.correct) missCount[qi] = (missCount[qi] || 0) + 1;
        });
      });
      const mcqs = Array.isArray(resource.mcqData) ? resource.mcqData : [];
      const questionStats = Object.keys(seenCount)
        .map((qi) => ({
          index: Number(qi),
          question: mcqs[qi]?.question || `Question ${Number(qi) + 1}`,
          missRate: Math.round(((missCount[qi] || 0) / seenCount[qi]) * 100),
          attempts: seenCount[qi],
        }))
        .sort((a, b) => b.missRate - a.missRate);

      // Struggling students on THIS material (avg < 50%)
      const byUser = {};
      attempts.forEach((a) => {
        (byUser[a.userId] = byUser[a.userId] || { score: 0, total: 0, n: 0 });
        byUser[a.userId].score += a.score; byUser[a.userId].total += a.total; byUser[a.userId].n++;
      });
      const strugglingIds = Object.entries(byUser)
        .filter(([, s]) => s.total > 0 && s.score / s.total < 0.5)
        .map(([id]) => id);
      const strugglingUsers = strugglingIds.length
        ? await prisma.user.findMany({ where: { id: { in: strugglingIds } }, select: { id: true, username: true, email: true, fullName: true } })
        : [];
      const struggling = strugglingIds.map((id) => ({
        ...(strugglingUsers.find((u) => u.id === id) || { id, username: "?" }),
        attempts: byUser[id].n,
        avgPct: Math.round((byUser[id].score / byUser[id].total) * 100),
      }));

      quiz = { attempts: attempts.length, uniqueTakers: Object.keys(byUser).length, avgPct, questionStats, struggling };
    }

    const avgRating = ratings.length ? ratings.reduce((s, r) => s + r.stars, 0) / ratings.length : 0;

    // ── Per-student rollup — powers the clickable student detail panel.
    // Union of everyone who touched this material: viewed, attempted,
    // bookmarked, liked, rated, commented or has FSRS items on it.
    const allTimeViews = Object.fromEntries(viewsAllTime.map((v) => [v.userId, v._count._all]));
    const reviewedByUser = Object.fromEntries(reviewItems.map((r) => [r.userId, r]));
    const masteredByUser = Object.fromEntries(masteredItems.map((r) => [r.userId, r._count._all]));
    const bookmarkedIds = new Set(bookmarks.map((b) => b.userId));
    const likedIds = new Set(likes.map((l) => l.userId));
    const ratedByUser = Object.fromEntries(ratings.map((r) => [r.userId, r.stars]));
    const commentedByUser = comments.reduce((m, c) => { if (c.userId) m[c.userId] = (m[c.userId] || 0) + 1; return m; }, {});

    const attemptsByUser = {};
    attempts.forEach((a) => {
      (attemptsByUser[a.userId] = attemptsByUser[a.userId] || []).push(a);
    });

    const studentIds = new Set([
      ...viewerIds,
      ...Object.keys(allTimeViews),
      ...Object.keys(attemptsByUser),
      ...bookmarkedIds, ...likedIds, ...Object.keys(ratedByUser), ...Object.keys(commentedByUser),
      ...reviewItems.map((r) => r.userId),
    ]);
    // Viewers were already fetched with profiles; fetch anyone else (people who
    // only practiced/bookmarked without a 30d view, etc.).
    const missingIds = [...studentIds].filter((id) => !latestByUser[id]);
    const extraUsers = missingIds.length
      ? await prisma.user.findMany({ where: { id: { in: missingIds } }, select: USER_DETAIL_SELECT })
      : [];
    const userById = new Map([...viewers, ...extraUsers].map((u) => [u.id, u]));

    const students = {};
    for (const uid of studentIds) {
      const u = userById.get(uid);
      if (!u) continue;
      const p = u.userProfile || {};
      const d = u.userDepartment || {};
      const ua = attemptsByUser[uid] || [];
      const totalQ = ua.reduce((s, a) => s + a.total, 0);
      const scoreQ = ua.reduce((s, a) => s + a.score, 0);
      const best = ua.reduce((m, a) => Math.max(m, a.total ? a.score / a.total : 0), 0);
      const rev = reviewedByUser[uid];
      students[uid] = {
        name: u.fullName || u.username || (u.email ? u.email.split("@")[0] : "Student"),
        username: u.username || null,
        avatar: p.avatar || null,
        university: p.university?.name || p.institution || p.schoolName || d.university?.name || null,
        department: p.department || d.department?.name || null,
        level: p.level || (d.yearLevel ? `Year ${d.yearLevel}` : null),
        programme: p.programme || null,
        views: {
          total: allTimeViews[uid] || 0,
          d30: latestByUser[uid]?.count || 0,
          last: latestByUser[uid]?.viewedAt || null,
        },
        practice: {
          attempts: ua.length,
          avgPct: totalQ > 0 ? Math.round((scoreQ / totalQ) * 100) : null,
          bestPct: totalQ > 0 ? Math.round(best * 100) : null,
          lastAt: ua[0]?.createdAt || null, // attempts are newest-first
          recent: ua.slice(0, 5).map((a) => ({ score: a.score, total: a.total, mode: a.mode, at: a.createdAt })),
        },
        cards: {
          reviewed: rev?._count?._all || 0,
          mastered: masteredByUser[uid] || 0,
          reviews: rev?._sum?.reps || 0,
          lastAt: rev?._max?.lastReviewAt || null,
        },
        engagement: {
          bookmarked: bookmarkedIds.has(uid),
          liked: likedIds.has(uid),
          stars: ratedByUser[uid] || null,
          comments: commentedByUser[uid] || 0,
        },
      };
    }

    res.json({
      resource: { id: resource.id, title: resource.title, contentType: resource.contentType, shareToken: resource.shareToken, createdAt: resource.createdAt },
      views: { total: resource.viewCount, unique30d: viewerIds.length, perDay: viewsPerDay, days },
      engagement: { bookmarks: bookmarks.length, likes: likes.length, comments: comments.length, avgRating: Math.round(avgRating * 10) / 10, ratingCount: ratings.length },
      viewers: viewerList.slice(0, 50),
      students,
      comments,
      quiz,
    });
  } catch (e) {
    console.error("resource analytics:", e);
    res.status(500).json({ error: "Failed to load analytics" });
  }
});

// PATCH /api/resources/bulk — bulk metadata update (owner only; must precede PATCH /:id)
router.patch("/bulk", requireAuth, requireRole("TEACHER", "LECTURER"), async (req, res) => {
  try {
    const { ids, fields } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: "ids required" });
    if (ids.length > 100) return res.status(400).json({ error: "Max 100 resources per bulk edit" });

    const allowed = {};
    ["subject", "level", "semester", "courseCode", "isPremium", "department"].forEach((k) => {
      if (fields && fields[k] !== undefined && fields[k] !== "") allowed[k] = fields[k];
    });
    if (!Object.keys(allowed).length) return res.status(400).json({ error: "No editable fields provided" });

    // Owners only — a TEACHER admin can bulk-edit anything, lecturers only their own
    const where = { id: { in: ids } };
    if (req.user.role !== "TEACHER") where.uploadedBy = req.user.sub;
    const result = await prisma.resource.updateMany({ where, data: allowed });
    res.json({ updated: result.count });
  } catch (e) {
    console.error("bulk patch:", e);
    res.status(500).json({ error: "Bulk update failed" });
  }
});

// GET /api/resources/bookmarks - Get current user's bookmarked resources (with folderId)
router.get("/bookmarks", requireAuth, async (req, res) => {
  try {
    const bookmarks = await prisma.resourceBookmark.findMany({
      where: {
        userId: req.user.sub,
        // Exams belong to their creator — hide rows bookmarked via the old
        // cascade (which copied every derived resource to the saver).
        resource: {
          NOT: [
            { contentType: "exam", uploadedBy: { not: req.user.sub } },
            // Frozen daily-challenge papers (older ones were auto-bookmarked)
            // are challenge artifacts, not library items.
            { tags: { has: "arena-daily" } },
          ],
        },
      },
      include: {
        resource: {
          include: {
            uploader: { select: { id: true, username: true, role: true } },
            _count: { select: { bookmarks: true } },
            resourceDepts: { include: { department: { select: { id: true, name: true } } } },
            derivedResources: {
              where: { OR: [{ contentType: { not: "exam" } }, { uploadedBy: req.user.sub }] },
              select: { id: true, contentType: true, title: true, shareToken: true, mcqData: true, flashcardData: true, fileName: true, description: true }
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    res.json(bookmarks.map((b) => ({ ...b.resource, bookmarkFolderId: b.folderId })));
  } catch (error) {
    console.error("Error fetching bookmarks:", error);
    res.status(500).json({ error: "Failed to fetch bookmarks" });
  }
});

// POST /api/resources/:id/bookmark - Bookmark a resource (optionally into a folder)
// Cascades to derived resources (MCQs, Flashcards, Summaries) so bundling works
router.post("/:id/bookmark", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { folderId } = req.body;

    // If folderId provided, verify the user owns or has access to that folder
    if (folderId) {
      const folder = await prisma.folder.findUnique({ where: { id: folderId } });
      if (!folder) {
        return res.status(404).json({ error: "Folder not found" });
      }
      if (folder.ownerId !== req.user.sub && folder.visibility !== "link") {
        return res.status(403).json({ error: "You don't have access to this folder" });
      }
    }

    // Fetch derived resources for cascade bookmarking — except exams owned by
    // someone else: exams are creator-scoped, they don't copy to the saver.
    const source = await prisma.resource.findUnique({
      where: { id },
      select: {
        title: true, description: true, contentType: true, subject: true, uploadedBy: true,
        derivedResources: { select: { id: true, contentType: true, uploadedBy: true } },
      },
    });
    const derivedIds = (source?.derivedResources || [])
      .filter((d) => d.contentType !== "exam" || d.uploadedBy === req.user.sub)
      .map((r) => r.id);

    // Bookmark the source + all derived resources in a transaction
    const allIds = [id, ...derivedIds];
    await prisma.$transaction(
      allIds.map((rid) =>
        prisma.resourceBookmark.upsert({
          where: { resourceId_userId: { resourceId: rid, userId: req.user.sub } },
          create: { resourceId: rid, userId: req.user.sub, folderId: folderId || null },
          update: { folderId: folderId || null },
        })
      )
    );

    // Contributor reward — the core community loop. The uploader earns XP
    // and a push when someone else saves their work, so contributing pays
    // for quality rather than volume. The SaveXpAward ledger allows exactly
    // one award per (resource, saver) pair ever: un-save/re-save cycles
    // can't farm it. Fire-and-forget — a failure never blocks the save.
    if (source?.uploadedBy && source.uploadedBy !== req.user.sub) {
      (async () => {
        try {
          await prisma.saveXpAward.create({ data: { resourceId: id, saverId: req.user.sub } });
        } catch {
          return; // unique violation — this pair already earned its award
        }
        try {
          await addLeagueXP(source.uploadedBy, 5, { source: "contribution", dedupeKey: `savexp:${id}:${req.user.sub}` });
        } catch (e) {
          console.warn("[contributor-xp] award failed:", e?.message);
        }
        try {
          const { sendPushToUser, isPushConfigured } = await import("../lib/pushSender.js");
          if (!isPushConfigured()) return;
          const saver = await prisma.user.findUnique({
            where: { id: req.user.sub },
            select: { username: true, userProfile: { select: { fullName: true } } },
          });
          const saverName = saver?.userProfile?.fullName || saver?.username || "A student";
          await sendPushToUser(source.uploadedBy, {
            title: "📚 Your material is helping coursemates",
            body: `${saverName} saved "${(source.title || "your document").slice(0, 80)}"`,
            tag: `save-${id}-${req.user.sub}`,
            data: { type: "resource-saved", resourceId: id },
          });
        } catch (pushErr) {
          console.error("[push] contributor save notification failed:", pushErr?.message);
        }
      })();
    }

    // Auto-match the bookmarked doc to the caller's topic skeleton (if one
    // exists for its course). Fire-and-forget — failure just leaves the doc
    // unsorted; "Match Docs" in the roadmap can retry it.
    (async () => {
      try {
        const codes = new Set();
        if (folderId) {
          const folder = await prisma.folder.findUnique({ where: { id: folderId }, select: { courseCode: true } });
          if (folder?.courseCode) codes.add(folder.courseCode);
        }
        if (source?.subject) codes.add(source.subject);
        for (const code of codes) {
          const hasSkeleton = await prisma.curriculumTopic.count({
            where: { courseCode: code, createdBy: req.user.sub },
          });
          if (hasSkeleton > 0) {
            await matchDocumentToSkeleton({ id, ...source }, code, req.user.sub);
          }
        }
      } catch (err) {
        logError(err, { context: "bookmark auto-match", resourceId: id });
      }
    })();

    res.status(201).json({ success: true, bookmarkedIds: allIds });
  } catch (error) {
    console.error("Error bookmarking resource:", error);
    res.status(500).json({ error: "Failed to bookmark resource" });
  }
});

// DELETE /api/resources/:id/bookmark - Remove bookmark (cascades to derived resources)
router.delete("/:id/bookmark", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;

    // Fetch derived resources for cascade un-bookmarking (same owner filter
    // as the bookmark cascade — other users' exams were never copied).
    const source = await prisma.resource.findUnique({
      where: { id },
      select: { derivedResources: { select: { id: true, contentType: true, uploadedBy: true } } },
    });
    const derivedIds = (source?.derivedResources || [])
      .filter((d) => d.contentType !== "exam" || d.uploadedBy === req.user.sub)
      .map((r) => r.id);
    const allIds = [id, ...derivedIds];

    await prisma.resourceBookmark.deleteMany({
      where: { resourceId: { in: allIds }, userId: req.user.sub },
    });
    res.json({ success: true, removedIds: allIds });
  } catch (error) {
    console.error("Error removing bookmark:", error);
    res.status(500).json({ error: "Failed to remove bookmark" });
  }
});

// POST /api/resources/:id/like - Toggle a cheer on a resource
router.post("/:id/like", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const uid = req.user.sub;
    const existing = await prisma.resourceLike.findUnique({
      where: { resourceId_userId: { resourceId: id, userId: uid } },
    });
    if (existing) {
      await prisma.resourceLike.delete({ where: { id: existing.id } });
    } else {
      await prisma.resourceLike.create({ data: { resourceId: id, userId: uid } });
    }
    const count = await prisma.resourceLike.count({ where: { resourceId: id } });
    if (!existing) {
      const resource = await prisma.resource.findUnique({
        where: { id },
        select: { uploadedBy: true, title: true },
      });
      if (resource && resource.uploadedBy !== uid) {
        (async () => {
          try {
            const liker = await prisma.user.findUnique({
              where: { id: uid },
              select: { fullName: true, username: true },
            });
            const who = liker?.fullName || liker?.username || "Someone";
            const { sendPushToUser } = await import("../lib/pushSender.js");
            await sendPushToUser(
              resource.uploadedBy,
              { title: `${who} cheered your resource`, body: (resource.title || "").slice(0, 80), tag: "social", data: { tab: "discuss" } },
              { category: "social" }
            );
          } catch (e) {
            console.warn("[resources] like push failed:", e?.message);
          }
        })();
      }
    }
    res.json({ liked: !existing, count });
  } catch (error) {
    console.error("Error liking resource:", error);
    res.status(500).json({ error: "Failed to toggle like" });
  }
});

// GET /api/resources/all - Get ALL resources (teacher/lecturer only)
router.get("/all", requireAuth, requireRole("TEACHER", "LECTURER"), async (req, res) => {
  try {
    const resources = await prisma.resource.findMany({
      include: {
        uploader: { select: { id: true, username: true, role: true } },
        university: { select: { id: true, name: true, type: true } },
        resourceDepts: { include: { department: { select: { id: true, name: true } } } },
        _count: { select: { bookmarks: true } },
      },
      orderBy: { createdAt: "desc" },
    });
    res.json(resources);
  } catch (error) {
    console.error("Error fetching all resources:", error);
    res.status(500).json({ error: "Failed to fetch all resources" });
  }
});

// GET /api/resources/pending - Get all pending resources for teacher/lecturer approval
router.get("/pending", requireAuth, requireRole("TEACHER", "LECTURER"), async (req, res) => {
  try {
    const resources = await prisma.resource.findMany({
      where: { status: "pending" },
      include: { uploader: { select: { id: true, username: true, role: true } }, university: { select: { id: true, name: true, type: true } }, resourceDepts: { include: { department: { select: { id: true, name: true } } } } },
      orderBy: { createdAt: "desc" },
    });
    res.json(resources);
  } catch (error) {
    console.error("Error fetching pending resources:", error);
    res.status(500).json({ error: "Failed to fetch pending resources" });
  }
});

// PATCH /api/resources/:id/approve - Approve a pending resource
router.patch("/:id/approve", requireAuth, requireRole("TEACHER", "LECTURER"), async (req, res) => {
  try {
    const { id } = req.params;
    const resource = await prisma.resource.findUnique({ where: { id } });
    if (!resource) return res.status(404).json({ error: "Resource not found" });

    const updated = await prisma.resource.update({
      where: { id },
      data: { status: "approved" },
      include: { uploader: { select: { id: true, username: true, role: true } } },
    });
    res.json(updated);
  } catch (error) {
    console.error("Error approving resource:", error);
    res.status(500).json({ error: "Failed to approve resource" });
  }
});

// PATCH /api/resources/:id/reject - Reject a pending resource
router.patch("/:id/reject", requireAuth, requireRole("TEACHER", "LECTURER"), async (req, res) => {
  try {
    const { id } = req.params;
    const resource = await prisma.resource.findUnique({ where: { id } });
    if (!resource) return res.status(404).json({ error: "Resource not found" });

    const updated = await prisma.resource.update({
      where: { id },
      data: { status: "rejected" },
      include: { uploader: { select: { id: true, username: true, role: true } } },
    });
    res.json(updated);
  } catch (error) {
    console.error("Error rejecting resource:", error);
    res.status(500).json({ error: "Failed to reject resource" });
  }
});

// POST /api/quiz-attempts - Submit quiz attempt, award XP, return stats
router.post("/quiz-attempts", requireAuth, xpAttemptLimiter, async (req, res) => {
  try {
    const { resourceId, details, mode, skipFsrs, challengeId, durationMs } = req.body;
    if (!resourceId || req.body.score === undefined || req.body.total === undefined) {
      return res.status(400).json({ error: "resourceId, score, and total are required" });
    }
    const parsed = parseScore(req.body.score, req.body.total);
    if (!parsed) return res.status(400).json({ error: "Invalid score or total" });
    const { score, total } = parsed;

    const attemptMode = mode === "exam" ? "exam" : "practice";

    // Exam-challenge attempts: validate the challenge is open and, for
    // "first attempt counts" scoring, that the user hasn't taken it yet.
    let challenge = null;
    if (challengeId) {
      challenge = await prisma.examChallenge.findUnique({ where: { id: challengeId } });
      if (!challenge) return res.status(404).json({ error: "Challenge not found" });
      if (challenge.deadline && new Date(challenge.deadline) < new Date()) {
        return res.status(410).json({ error: "This challenge has ended" });
      }
      if (challenge.scoring === "first") {
        const prior = await prisma.quizAttempt.findFirst({
          where: { challengeId, userId: req.user.sub },
          select: { id: true },
        });
        if (prior) return res.status(409).json({ error: "You've already taken this challenge" });
      }
    }

    // Check if this is the user's first attempt on this resource
    const existingAttempts = await prisma.quizAttempt.findMany({
      where: { resourceId, userId: req.user.sub },
      select: { id: true },
    });
    const isFirstAttempt = existingAttempts.length === 0;

    // Daily challenges pay a flat participation bonus to finishers (never the
    // creator — they could otherwise mint XP by spinning up their own dailies).
    let dailyBonus = 0;
    if (challenge && challenge.creatorId !== req.user.sub) {
      const examRes = await prisma.resource.findUnique({ where: { id: challenge.examResourceId }, select: { mcqData: true } });
      if (isDailyPayload(examRes?.mcqData)) dailyBonus = DAILY_BONUS_XP;
    }

    // Award XP on every attempt (10 XP per correct) so users can always farm XP by practicing
    let xpAwarded = score * 10 + dailyBonus;

    // XP Boost gem sink: holding a boost doubles this finish and consumes one.
    let boostApplied = false;
    {
      const up = await prisma.userProgress.findUnique({ where: { userId: req.user.sub }, select: { xpBoosts: true } });
      if ((up?.xpBoosts || 0) > 0 && xpAwarded > 0) {
        await prisma.userProgress.update({
          where: { userId: req.user.sub },
          data: { xpBoosts: { decrement: 1 } },
        });
        xpAwarded *= 2;
        boostApplied = true;
      }
    }

    // Create attempt record
    const attempt = await prisma.quizAttempt.create({
      data: {
        resourceId, userId: req.user.sub, score, total, xpAwarded,
        mode: attemptMode, details: details || null,
        ...(challenge ? { challengeId: challenge.id } : {}),
        ...(Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs: Math.round(durationMs) } : {}),
      },
    });

    // Feed the weekly league so XP earned here counts toward standings/promotion
    if (xpAwarded > 0) {
      addLeagueXP(req.user.sub, xpAwarded, { source: "quiz", dedupeKey: `quiz:${attempt.id}` })
        .catch((e) => console.error("League XP error:", e.message));
    }

    // Increment takenCount on first attempt only
    if (isFirstAttempt) {
      await prisma.resource.update({
        where: { id: resourceId },
        data: { takenCount: { increment: 1 } },
      });
    }

    // Update FSRS spaced repetition for each MCQ question — skipped for
    // generated-exam attempts (their questions aren't part of the review pool)
    if (details && Array.isArray(details) && !skipFsrs) {
      const now = new Date();
      const valid = details.filter((d) => Number.isInteger(d?.questionIndex));
      // One batched read for all touched cards (was a findUnique per question).
      const existingRows = valid.length
        ? await prisma.pdfReviewItem.findMany({
            where: {
              userId: req.user.sub,
              resourceId,
              itemType: "mcq",
              flashcardId: "none",
              pageIndex: { in: [...new Set(valid.map((d) => d.questionIndex))] },
            },
          }).catch(() => [])
        : [];
      const byIdx = new Map(existingRows.map((r) => [r.pageIndex, r]));

      const writes = [];
      for (const d of valid) {
        // Map quiz result to FSRS grade (1=Again, 2=Hard, 3=Good, 4=Easy)
        const grade = d.correct ? (d.timeSpentMs && d.timeSpentMs < 5000 ? 4 : 3) : 1;

        const existing = byIdx.get(d.questionIndex);
        const card = existing
          ? {
              state: existing.state,
              stability: existing.stability,
              difficulty: existing.difficulty,
              reps: existing.reps,
              lapses: existing.lapses,
              lastReviewAt: existing.lastReviewAt,
            }
          : fsrsNewCard();

        const result = fsrsRate(card, grade, now);

        writes.push(prisma.pdfReviewItem.upsert({
          where: {
            userId_resourceId_itemType_pageIndex_flashcardId: {
              userId: req.user.sub,
              resourceId,
              itemType: "mcq",
              pageIndex: d.questionIndex,
              flashcardId: "none",
            },
          },
          create: {
            userId: req.user.sub,
            resourceId,
            itemType: "mcq",
            pageIndex: d.questionIndex,
            flashcardId: "none",
            state: result.state,
            stability: result.stability,
            difficulty: result.difficulty,
            reps: result.reps,
            lapses: result.lapses,
            lastReviewAt: result.lastReviewAt,
            nextReviewAt: result.nextReviewDate,
            dueAt: result.nextReviewDate,
          },
          update: {
            state: result.state,
            stability: result.stability,
            difficulty: result.difficulty,
            reps: result.reps,
            lapses: result.lapses,
            lastReviewAt: result.lastReviewAt,
            nextReviewAt: result.nextReviewDate,
            dueAt: result.nextReviewDate,
          },
        }));
      }
      // All card writes in one transaction — a single round trip, not N.
      if (writes.length) await prisma.$transaction(writes).catch(() => {});
    }

    // Update universal daily streak (synced across the whole app)
    const streakInfo = await updateUniversalStreak(req.user.sub, prisma);

    // Write XP to both ledgers so totalXp and userProgress.xp stay in sync
    if (xpAwarded > 0) {
      await prisma.user.update({
        where: { id: req.user.sub },
        data: { totalXp: { increment: xpAwarded } },
      });
      await prisma.userProgress.upsert({
        where: { userId: req.user.sub },
        create: { userId: req.user.sub, xp: xpAwarded },
        update: { xp: { increment: xpAwarded } },
      }).catch(() => {});
    }

    // Compute percentile and rank
    const allAttempts = await prisma.quizAttempt.findMany({
      where: { resourceId },
      select: { score: true, userId: true },
      orderBy: { score: "desc" },
    });

    const totalTakers = allAttempts.length;
    const worseCount = allAttempts.filter((a) => a.score < score).length;
    const percentile = totalTakers > 1 ? Math.round((worseCount / (totalTakers - 1)) * 100) : 100;

    // Find user's rank (1-based, ties share the same rank)
    let rank = 1;
    for (const a of allAttempts) {
      if (a.score > score) rank++;
      else break;
    }

    // Challenge-scoped rank + a heads-up push to the creator.
    let challengeRank = null;
    let challengeTakers = null;
    if (challenge) {
      const chAttempts = await prisma.quizAttempt.findMany({
        where: { challengeId: challenge.id },
        select: { userId: true, score: true, total: true, durationMs: true, createdAt: true },
      });
      const ranked = rankAttempts(chAttempts, challenge.scoring);
      const mine = ranked.find((a) => a.userId === req.user.sub);
      challengeRank = mine?.rank ?? null;
      challengeTakers = ranked.length;

      if (challenge.creatorId !== req.user.sub) {
        const { sendPushToUser } = await import("../lib/pushSender.js");
        const me = await prisma.user.findUnique({ where: { id: req.user.sub }, select: { fullName: true, username: true } });
        const pct = total > 0 ? Math.round((score / total) * 100) : 0;
        sendPushToUser(
          challenge.creatorId,
          {
            title: `📝 ${me?.fullName || me?.username || "Someone"} finished your exam challenge`,
            body: `Scored ${pct}% — ${challengeTakers} taken so far.`,
            tag: `exam-challenge-${challenge.id}`,
            data: { url: `/exam/${challenge.token}`, examChallenge: challenge.token },
          },
          { category: "examAlerts" }
        ).catch(() => {});
      }

      // ── Daily-challenge arena layer: badges, the crown-overtake nudge,
      // crowd-pleaser. All fire-and-forget — never blocks the result.
      (async () => {
        try {
          const examRes = await prisma.resource.findUnique({
            where: { id: challenge.examResourceId },
            select: { mcqData: true },
          });
          if (!isDailyPayload(examRes?.mcqData)) return;

          const { awardBadge } = await import("../lib/badges.js");
          const { sendPushToUser } = await import("../lib/pushSender.js");
          const uid = req.user.sub;

          // Finishing a daily at all — the first step of the arena habit.
          await awardBadge(uid, "arena_first_daily").catch(() => {});

          // Podium — top 3 with at least 3 finishers on the board.
          if (challengeRank && challengeRank <= 3 && challengeTakers >= 3) {
            await awardBadge(uid, "arena_podium").catch(() => {});
            const { postArenaActivity } = await import("../lib/arenaFeed.js");
            const medal = challengeRank === 1 ? "🥇 took #1" : challengeRank === 2 ? "🥈 placed #2" : "🥉 placed #3";
            const pctNow = total > 0 ? Math.round((score / total) * 100) : 0;
            await postArenaActivity(uid, `${medal} of ${challengeTakers} in the daily challenge with ${pctNow}% ⚡`);
          }

          // Arena regular — daily finishes on 7 distinct UTC days in the last week.
          const since = new Date(Date.now() - 7 * 24 * 3600000);
          const weekAttempts = await prisma.quizAttempt.findMany({
            where: { userId: uid, challengeId: { not: null }, createdAt: { gte: since } },
            select: { createdAt: true, challenge: { select: { examResource: { select: { mcqData: true } } } } },
          });
          const dailyDays = new Set(
            weekAttempts
              .filter((a) => isDailyPayload(a.challenge?.examResource?.mcqData))
              .map((a) => a.createdAt.toISOString().slice(0, 10))
          );
          if (dailyDays.size >= 7) await awardBadge(uid, "arena_streak_7").catch(() => {});

          // Crowd pleaser — the creator's daily hit 10 finishers.
          if (challengeTakers >= 10) {
            await awardBadge(challenge.creatorId, "crowd_pleaser").catch(() => {});
          }

          // Crown-overtake nudge: first-attempt scoring means one attempt per
          // user, so the previous leader can only lose the crown once — the
          // nudge dedupes itself. Only fires when the new finish is the board's
          // new #1 and someone else held it before.
          if (challengeRank === 1 && challengeTakers >= 2 && ranked[0]?.userId === uid) {
            const dethroned = ranked.find((a) => a.userId !== uid);
            if (dethroned) {
              const me = await prisma.user.findUnique({ where: { id: uid }, select: { fullName: true, username: true } });
              const myPct = total > 0 ? Math.round((score / total) * 100) : 0;
              const theirPct = dethroned.total > 0 ? Math.round((dethroned.score / dethroned.total) * 100) : 0;
              const msLeft = challenge.deadline ? new Date(challenge.deadline) - Date.now() : 0;
              const hoursLeft = Math.max(1, Math.round(msLeft / 3600000));
              sendPushToUser(
                dethroned.userId,
                {
                  title: `${me?.fullName || me?.username || "Someone"} just beat your ${theirPct}%`,
                  body: `They scored ${myPct}% in the daily — ${hoursLeft}h left, but your attempt is spent. Share it wider and take the board back.`,
                  tag: `overtaken-${challenge.id}`,
                  data: { tab: "arena", url: `/exam/${challenge.token}`, examChallenge: challenge.token },
                },
                { category: "social", inbox: true }
              ).catch(() => {});
            }
          }
        } catch (e) {
          console.warn("[arena] daily badges/nudges failed:", e?.message);
        }
      })();
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user.sub },
      select: { totalXp: true },
    });

    res.json({
      xpAwarded,
      dailyBonus,
      boostApplied,
      totalXp: user?.totalXp ?? 0,
      percentile,
      rank,
      totalTakers,
      challengeRank,
      challengeTakers,
      streak: streakInfo.streak,
      longestStreak: streakInfo.longestStreak,
      streakIsNewDay: streakInfo.isNewDay,
    });
  } catch (error) {
    console.error("Error saving quiz attempt:", error);
    res.status(500).json({ error: "Failed to save quiz attempt" });
  }
});

// GET /api/quiz-attempts/:resourceId/stats - Get quiz stats for a resource
router.get("/quiz-attempts/:resourceId/stats", requireAuth, async (req, res) => {
  try {
    const { resourceId } = req.params;
    const attempts = await prisma.quizAttempt.findMany({
      where: { resourceId },
      select: { score: true, total: true },
    });
    const totalTakers = attempts.length;
    const avgScore = totalTakers > 0 ? (attempts.reduce((sum, a) => sum + a.score, 0) / totalTakers).toFixed(1) : 0;
    res.json({ totalTakers, avgScore });
  } catch (error) {
    console.error("Error fetching quiz stats:", error);
    res.status(500).json({ error: "Failed to fetch quiz stats" });
  }
});

// GET /api/quiz-attempts/:resourceId/mine - Get current user's attempts for a resource
router.get("/quiz-attempts/:resourceId/mine", requireAuth, async (req, res) => {
  try {
    const { resourceId } = req.params;
    const attempts = await prisma.quizAttempt.findMany({
      where: { resourceId, userId: req.user.sub },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        score: true,
        total: true,
        mode: true,
        createdAt: true,
        details: true,
      },
    });
    res.json({ attempts });
  } catch (error) {
    console.error("Error fetching user quiz attempts:", error);
    res.status(500).json({ error: "Failed to fetch attempts" });
  }
});

// GET /api/resources/proxy-pdf?url=... - Proxy file from R2 to avoid CORS issues
router.get("/proxy-pdf", requireAuth, async (req, res) => {
  try {
    const { url } = req.query;
    if (!url) return res.status(400).json({ error: "URL is required" });

    // Only allow proxying from R2 public URL or known storage domains
    const r2PublicUrl = process.env.R2_PUBLIC_URL || "";
    const allowedPrefixes = [
      r2PublicUrl,
      "https://r2.cloudflarestorage.com",
      "https://pub-",
    ].filter(Boolean);

    // Also allow any URL that starts with the R2 public URL domain
    let isAllowed = allowedPrefixes.some((p) => url.startsWith(p));
    if (!isAllowed && r2PublicUrl) {
      try {
        const r2Host = new URL(r2PublicUrl).hostname;
        const urlHost = new URL(url).hostname;
        if (r2Host === urlHost) isAllowed = true;
      } catch {}
    }
    if (!isAllowed) {
      return res.status(403).json({ error: "URL domain not allowed" });
    }

    // Forward the client's Range header — pdf.js range-requests chunks so the
    // first page paints without downloading the whole file. When storage
    // honours it (206) we pass the range metadata straight through.
    const range = req.headers.range;
    const response = await fetch(url, range ? { headers: { Range: range } } : {});
    if (!response.ok && response.status !== 206) {
      return res.status(response.status).json({ error: "Failed to fetch file from storage" });
    }

    const contentType = response.headers.get("content-type") || "application/octet-stream";
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("Access-Control-Allow-Origin", "*");
    // Only claim range support when upstream proved it (206) or advertises it —
    // a false Accept-Ranges would send pdf.js into range mode on a server that
    // can't serve ranges.
    if (response.status === 206 || response.headers.get("accept-ranges")) {
      res.setHeader("Accept-Ranges", "bytes");
    }
    for (const h of ["content-length", "content-range"]) {
      const v = response.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    res.status(response.status === 206 ? 206 : 200);

    // Stream the body — no buffering, so range reads stay cheap on the proxy.
    if (response.body) {
      const stream = Readable.fromWeb(response.body);
      stream.on("error", () => { try { res.destroy(); } catch {} });
      return stream.pipe(res);
    }
    return res.end();
  } catch (error) {
    console.error("File proxy error:", error);
    res.status(500).json({ error: "Failed to proxy file" });
  }
});

// GET /api/resources/my-mcq-progress — Per-resource MCQ attempt progress for the current user
router.get("/my-mcq-progress", requireAuth, async (req, res) => {
  try {
    const attempts = await prisma.quizAttempt.findMany({
      where: { userId: req.user.sub },
      select: { resourceId: true, score: true, total: true, createdAt: true },
      orderBy: { createdAt: "desc" },
    });

    const progress = {};
    for (const a of attempts) {
      if (!progress[a.resourceId]) {
        progress[a.resourceId] = {
          bestScore: a.score,
          bestTotal: a.total, // paired: score and total always from the same attempt
          attempts: 1,
          lastAttemptedAt: a.createdAt,
        };
      } else {
        progress[a.resourceId].attempts += 1;
        if (a.score > progress[a.resourceId].bestScore) {
          progress[a.resourceId].bestScore = a.score;
          progress[a.resourceId].bestTotal = a.total;
        }
        if (a.createdAt > progress[a.resourceId].lastAttemptedAt) {
          progress[a.resourceId].lastAttemptedAt = a.createdAt;
        }
      }
    }

    // FSRS review items are seeded for the whole user — survival-runner and
    // Daily Review practice rates questions without a QuizAttempt row, so
    // union their resourceIds in or those decks would show an empty ring.
    const reviewItems = await prisma.pdfReviewItem.findMany({
      where: { userId: req.user.sub, itemType: { in: ["mcq", "legacy_mcq"] } },
      select: { resourceId: true, state: true, stability: true },
    });
    for (const it of reviewItems) {
      if (!progress[it.resourceId]) {
        progress[it.resourceId] = { bestScore: 0, bestTotal: 0, attempts: 0, lastAttemptedAt: null };
      }
    }

    // Mastery-based progress: staged score per question (0 → 1 as memory
    // strengthens) plus the raw mastered count (isMastered: state=review &
    // stability >= 21d), over the resource's total question count.
    const ids = Object.keys(progress);
    if (ids.length) {
      const masteredByRes = {};
      const scoreByRes = {};
      for (const it of reviewItems) {
        const s = it.stability || 0;
        // Stages mirror the client's masteryDots tiers: learning/relearning
        // 0.3, young review 0.5, strong (>= 7d) 0.75, mastered 1.0.
        const stage = it.state === 2 ? (s >= 21 ? 1 : s >= 7 ? 0.75 : 0.5) : 0.3;
        scoreByRes[it.resourceId] = (scoreByRes[it.resourceId] || 0) + stage;
        if (isMastered(it)) {
          masteredByRes[it.resourceId] = (masteredByRes[it.resourceId] || 0) + 1;
        }
      }
      const resources = await prisma.resource.findMany({
        where: { id: { in: ids } },
        select: { id: true, mcqData: true },
      });
      for (const r of resources) {
        let total = 0;
        try {
          const arr = typeof r.mcqData === "string" ? JSON.parse(r.mcqData) : r.mcqData;
          total = Array.isArray(arr) ? arr.length : 0;
        } catch { /* unparseable mcqData — leave total 0 */ }
        if (progress[r.id]) {
          progress[r.id].mastered = masteredByRes[r.id] || 0;
          progress[r.id].total = total;
          progress[r.id].learnedPct = total > 0
            ? Math.min(100, Math.round(((scoreByRes[r.id] || 0) / total) * 100))
            : 0;
        }
      }
    }

    res.json(progress);
  } catch (error) {
    console.error("Error fetching MCQ progress:", error);
    res.status(500).json({ error: "Failed to fetch MCQ progress" });
  }
});


router.get("/progress", requireAuth, async (req, res) => {
  try {
    const attempts = await prisma.quizAttempt.findMany({
      where: { userId: req.user.sub },
      include: {
        resource: { select: { id: true, subject: true, mcqData: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    const subjectStats = {};
    for (const attempt of attempts) {
      const subject = attempt.resource.subject;
      if (!subjectStats[subject]) {
        subjectStats[subject] = { correctSet: new Set(), totalQ: 0 };
      }
      let totalQ = 0;
      if (attempt.resource.mcqData) {
        const mcqData = typeof attempt.resource.mcqData === "string"
          ? JSON.parse(attempt.resource.mcqData)
          : attempt.resource.mcqData;
        if (Array.isArray(mcqData)) totalQ = mcqData.length;
      }
      subjectStats[subject].totalQ = Math.max(subjectStats[subject].totalQ, totalQ);
      if (attempt.details && Array.isArray(attempt.details)) {
        for (const d of attempt.details) {
          if (d.correct) subjectStats[subject].correctSet.add(`${attempt.resourceId}:${d.questionIndex}`);
        }
      }
    }

    const allMcqResources = await prisma.resource.findMany({
      where: { contentType: "mcq", status: "approved" },
      select: { id: true, subject: true, mcqData: true },
    });

    for (const r of allMcqResources) {
      if (!subjectStats[r.subject]) {
        subjectStats[r.subject] = { correctSet: new Set(), totalQ: 0 };
      }
      let totalQ = 0;
      if (r.mcqData) {
        const mcqData = typeof r.mcqData === "string" ? JSON.parse(r.mcqData) : r.mcqData;
        if (Array.isArray(mcqData)) totalQ = mcqData.length;
      }
      subjectStats[r.subject].totalQ += totalQ;
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user.sub },
      select: { totalXp: true },
    });

    const subjects = Object.entries(subjectStats).map(([subject, s]) => ({
      subject,
      correct: s.correctSet.size,
      total: s.totalQ,
      masteryPct: s.totalQ > 0 ? Math.round((s.correctSet.size / s.totalQ) * 100) : 0,
    }));

    res.json({
      totalXp: user?.totalXp || 0,
      level: Math.floor((user?.totalXp || 0) / 100) + 1,
      subjects,
    });
  } catch (error) {
    console.error("Error fetching progress:", error);
    res.status(500).json({ error: "Failed to fetch progress" });
  }
});

// GET /api/resources/:token - Get resource by share token
// Uses optionalAuth so guests can load metadata and see the login overlay
router.get("/:token", optionalAuth, async (req, res) => {
  try {
    const { token } = req.params;

    // Derived study variants (MCQ sets, AI summaries, exams) — the shared
    // view groups these under their source material. mcqData/flashcardData
    // are needed for question counts; they're withheld from guests below.
    const derivedSelect = {
      id: true, contentType: true, title: true, shareToken: true,
      fileName: true, description: true, mcqData: true, flashcardData: true,
      linkShared: true, uploadedBy: true,
      uploader: { select: { username: true } },
    };

    const resource = await prisma.resource.findUnique({
      where: { shareToken: token },
      include: {
        uploader: { select: { id: true, username: true, role: true } },
        university: { select: { id: true, name: true } },
        bookmarks: { where: { userId: req.user?.sub || "" }, take: 1, select: { id: true, folderId: true } },
        derivedResources: { select: derivedSelect },
        sourceResource: {
          select: {
            id: true, title: true, shareToken: true, contentType: true,
            subject: true, courseCode: true, viewCount: true, createdAt: true,
            uploadedBy: true, linkShared: true, fileName: true,
            derivedResources: { select: derivedSelect },
          },
        },
      },
    });

    if (!resource) {
      return res.status(404).json({ error: "Resource not found" });
    }

    // Link sharing off — the share token only resolves for the uploader
    const isOwner = req.user?.sub === resource.uploadedBy;
    if (resource.linkShared === false && !isOwner) {
      return res.status(404).json({ error: "Resource not found" });
    }
    // Moderation-rejected material must never be reachable by link.
    // "private" (AI study-tool saves) stays link-shareable — linkShared is
    // the owner's control for that.
    if (resource.status === "rejected" && !isOwner) {
      return res.status(404).json({ error: "Resource not found" });
    }

    const countQuestions = (d) => {
      try {
        const raw = d.mcqData ?? d.flashcardData;
        const data = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (Array.isArray(data)) return data.length;
        if (Array.isArray(data?.questions)) return data.questions.length;
      } catch {}
      return null;
    };

    // Recipients don't see variants whose link sharing was switched off.
    // Guests never receive question payloads — just the count.
    const shapeDerived = (list) =>
      (list || [])
        .filter((d) => d.linkShared !== false || isOwner)
        .map((d) => {
          const { mcqData, flashcardData, fileUrl, storagePath, ...rest } = d;
          return req.user
            ? { ...rest, mcqData, flashcardData }
            : { ...rest, questionCount: countQuestions(d) };
        });

    const { bookmarks, ...rest } = resource;
    const payload = {
      ...rest,
      derivedResources: shapeDerived(resource.derivedResources),
      sourceResource: resource.sourceResource
        ? { ...resource.sourceResource, derivedResources: shapeDerived(resource.sourceResource.derivedResources) }
        : null,
      bookmarked: (bookmarks?.length || 0) > 0,
      bookmarkFolderId: bookmarks?.[0]?.folderId || null,
    };

    // Unauthenticated guests get safe metadata only — fileUrl/mcqData withheld
    // The frontend shows its login/signup overlay for the actual content
    if (!req.user) {
      const { fileUrl, storagePath, mcqData, flashcardData, ...safe } = payload;
      return res.json({ ...safe, _requiresAuth: true });
    }

    res.json(payload);
  } catch (error) {
    console.error("Error fetching resource by token:", error);
    res.status(500).json({ error: "Failed to fetch resource" });
  }
});

// POST /api/resources/study-tool-save - Save AI-generated study tool (any authenticated user)
// Creates a resource with status "private" (default) or "approved" (if isPublic=true)
// Auto-bookmarks for the creator so it appears in "My Space"
router.post("/study-tool-save", requireAuth, async (req, res) => {
  try {
    const { title, subject, contentType, description, mcqData, flashcardData, fileBuffer, fileName, isPublic, folderId, sourceResourceId } = req.body;

    if (!title || !contentType) {
      return res.status(400).json({ error: "Title and content type are required" });
    }

    const finalSubject = await canonicalFieldValue("subject", subject || "");

    // If folderId is provided, fetch folder for metadata inheritance
    let folder = null;
    let folderDeptIds = [];
    if (folderId) {
      folder = await prisma.folder.findUnique({
        where: { id: folderId },
        include: { folderDepts: { select: { departmentId: true } } },
      });
      if (!folder) {
        return res.status(404).json({ error: "Folder not found" });
      }
      folderDeptIds = folder.folderDepts.map((fd) => fd.departmentId);
    }

    const user = await prisma.user.findUnique({ where: { id: req.user.sub }, select: { role: true } });
    const isStudent = user?.role === "STUDENT";

    const shareToken = await generateShareToken();
    // If saving into a shared folder, status follows uploader role (pending for students)
    // Otherwise respect isPublic flag
    let status;
    if (folderId) {
      status = "approved";
    } else {
      status = isPublic ? "approved" : "private";
    }

    let fileUrl = null;
    let storagePath = null;
    let storedFileName = null;
    let mimeType = null;

    // For PDF type: decode base64 buffer and upload to R2
    if (contentType === "pdf" && fileBuffer) {
      const buffer = Buffer.from(fileBuffer, "base64");
      const result = await uploadFile(buffer, fileName || "study-summary.pdf", "application/pdf");
      fileUrl = result.publicUrl;
      storagePath = result.storagePath;
      storedFileName = fileName || "study-summary.pdf";
      mimeType = "application/pdf";
    }

    // For MCQ type: validate + sanitize mcqData rows
    let parsedMcqData = null;
    if (contentType === "mcq") {
      if (!mcqData) {
        return res.status(400).json({ error: "MCQ data is required for MCQ type" });
      }
      let raw;
      try { raw = typeof mcqData === "string" ? JSON.parse(mcqData) : mcqData; }
      catch { return res.status(400).json({ error: "Invalid MCQ data format" }); }
      parsedMcqData = sanitizeMcqRows(raw);
      if (!parsedMcqData.length) {
        return res.status(400).json({ error: "MCQ data must contain at least one valid question" });
      }
    }

    // For exam type: mcqData carries the exam payload object { kind:"exam", questions[] }
    if (contentType === "exam") {
      if (!mcqData) {
        return res.status(400).json({ error: "Exam data is required for exam type" });
      }
      parsedMcqData = typeof mcqData === "string" ? JSON.parse(mcqData) : mcqData;
      if (!parsedMcqData || typeof parsedMcqData !== "object" || Array.isArray(parsedMcqData)
          || !Array.isArray(parsedMcqData.questions) || parsedMcqData.questions.length === 0) {
        return res.status(400).json({ error: "Exam data must be an object with a non-empty questions array" });
      }
    }

    // For flashcard_deck type: validate flashcardData
    let parsedFlashcardData = null;
    if (contentType === "flashcard_deck") {
      if (!flashcardData) {
        return res.status(400).json({ error: "Flashcard data is required for flashcard_deck type" });
      }
      parsedFlashcardData = typeof flashcardData === "string" ? JSON.parse(flashcardData) : flashcardData;
      if (!Array.isArray(parsedFlashcardData) || parsedFlashcardData.length === 0) {
        return res.status(400).json({ error: "Flashcard data must be a non-empty array of {front, back} objects" });
      }
    }

    const resource = await prisma.resource.create({
      data: {
        title,
        subject: finalSubject || folder?.courseCode || "",
        contentType,
        fileUrl,
        storagePath,
        fileName: storedFileName,
        mimeType,
        description: description || null,
        uploadedBy: req.user.sub,
        isPremium: false,
        shareToken,
        mcqData: parsedMcqData,
        flashcardData: parsedFlashcardData,
        status,
        folderId: folderId || null,
        sourceResourceId: sourceResourceId || null,
        resourceDepts: folderDeptIds.length > 0 ? {
          create: folderDeptIds.map((deptId) => ({ departmentId: deptId })),
        } : undefined,
      },
      include: { uploader: { select: { id: true, username: true, role: true } } },
    });

    // Flashcard decks no longer seed FSRS items — the dedicated flashcard
    // feature was removed; card-style practice runs inside the MCQ runner.

    // Auto-bookmark for the creator so it appears in "My Space"
    await prisma.resourceBookmark.upsert({
      where: { resourceId_userId: { resourceId: resource.id, userId: req.user.sub } },
      create: { resourceId: resource.id, userId: req.user.sub },
      update: {},
    }).catch(() => {});

    // Background: auto-match document to curriculum topics if a skeleton exists
    // Skip for AI-generated variants (MCQs, flashcards, summaries) — they inherit
    // topic matching from their source resource via sourceResourceId
    const courseCode = resource.subject || folder?.courseCode;
    if (courseCode && !sourceResourceId) {
      prisma.curriculumTopic.count({ where: { courseCode } })
        .then(async (topicCount) => {
          if (topicCount > 0) {
            try {
              await matchDocumentToSkeleton(
                { id: resource.id, title: resource.title, description: resource.description, contentType: resource.contentType },
                courseCode,
                req.user.sub
              );
            } catch (matchErr) {
              logError(matchErr, { context: "auto-match on study-tool-save", resourceId: resource.id, courseCode });
            }
          }
        })
        .catch(() => {});
    }

    res.status(201).json(resource);
  } catch (error) {
    console.error("Error saving study tool:", error);
    res.status(500).json({ error: error.message || "Failed to save study tool" });
  }
});

// ============ FSRS SPACED REPETITION (Unified) ============

// ── Helpers ──────────────────────────────────────────────────────────────────

async function getUserFsrsWeights(userId) {
  const profile = await prisma.userFsrsProfile.findUnique({ where: { userId } }).catch(() => null);
  const out = {
    weights: null,
    targetRetention: profile?.targetRetention || 0.9,
    dailyGoal: profile?.dailyGoal || 20,
    totalReviews: profile?.totalReviews || 0,
  };
  if (profile?.weights && Array.isArray(profile.weights) && profile.weights.length === 21) {
    out.weights = profile.weights;
  }
  return out;
}

// ── POST /api/resources/fsrs/init — Initialize FSRS tracking for any resource ──
router.post("/fsrs/init", requireAuth, async (req, res) => {
  try {
    const { resourceId, totalPages, topic, subject } = req.body;
    if (!resourceId) return res.status(400).json({ error: "resourceId is required" });

    const resource = await prisma.resource.findUnique({ where: { id: resourceId } });
    if (!resource) return res.status(404).json({ error: "Resource not found" });

    const subj = subject || resource.subject || null;
    const top = topic || resource.title || null;
    let created = 0;

    // NOTE: "whole_pdf" and "page" item types have been removed — they
    // flooded the review queue with one item per PDF page and tested
    // rereading (the weakest study technique). Only MCQ items are seeded.

    // Create MCQ items for MCQ resources
    if (resource.contentType === "mcq" && resource.mcqData) {
      const mcqData = typeof resource.mcqData === "string" ? JSON.parse(resource.mcqData) : resource.mcqData;
      if (Array.isArray(mcqData)) {
        for (let i = 0; i < mcqData.length; i++) {
          const exists = await prisma.pdfReviewItem.findUnique({
            where: { userId_resourceId_itemType_pageIndex_flashcardId: { userId: req.user.sub, resourceId, itemType: "mcq", pageIndex: i, flashcardId: "none" } },
          }).catch(() => null);
          if (!exists) {
            await prisma.pdfReviewItem.create({
              data: { userId: req.user.sub, resourceId, itemType: "mcq", pageIndex: i, flashcardId: "none", topic: top, subject: subj },
            }).catch(() => {});
            created++;
          }
        }
      }
    }

    res.json({ initialized: true, itemCount: created });
  } catch (error) {
    console.error("Error initializing FSRS tracking:", error);
    res.status(500).json({ error: "Failed to initialize FSRS tracking" });
  }
});

// ── GET /api/resources/deck/:sourceId — Fetch the user's linked quiz deck for
// a source material. Returns deck id + mcqData so the runner can merge
// chat-saved questions and attribute FSRS ratings to the deck correctly.
router.get("/deck/:sourceId", requireAuth, async (req, res) => {
  try {
    const { sourceId } = req.params;
    const deck = await prisma.resource.findFirst({
      where: {
        uploadedBy: req.user.sub,
        contentType: "mcq",
        fileName: "__quiz_deck__",
        sourceResourceId: sourceId,
      },
      select: { id: true, mcqData: true, shareToken: true },
    });
    // The AI-generated Rapid Recall set for this material (separate from the
    // chat-saved deck) so the viewer's Deck tab can show both.
    const gen = await prisma.resource.findFirst({
      where: {
        uploadedBy: req.user.sub,
        contentType: "mcq",
        sourceResourceId: sourceId,
        NOT: { fileName: "__quiz_deck__" },
      },
      orderBy: { createdAt: "desc" },
      select: { id: true, mcqData: true, shareToken: true },
    });
    const parse = (v) => (Array.isArray(v) ? v : typeof v === "string" ? JSON.parse(v) : []);
    const generated = gen ? { id: gen.id, shareToken: gen.shareToken, mcqData: parse(gen.mcqData) } : null;
    if (!deck) return res.json({ id: null, mcqData: [], shareToken: null, generated });
    res.json({ id: deck.id, mcqData: parse(deck.mcqData), shareToken: deck.shareToken, generated });
  } catch (err) {
    console.error("Deck fetch error:", err);
    res.status(500).json({ error: "Failed to fetch deck" });
  }
});

// ── POST /api/resources/deck/add — Save PDF-generated questions into the
// user's per-source "Survival Quiz deck" (a private MCQ resource), then seed
// FSRS review items so the questions enter spaced repetition. ──
router.post("/deck/add", requireAuth, async (req, res) => {
  try {
    const { sourceResourceId, sourceTitle, questions } = req.body;
    if (!Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({ error: "questions must be a non-empty array" });
    }
    if (questions.length > 20) {
      return res.status(400).json({ error: "Too many questions at once (max 20)" });
    }

    // Validate + normalize each question into the app MCQ shape
    const LETTERS = "ABCDEF";
    const clean = [];
    for (const q of questions) {
      const question = String(q.question || "").trim().slice(0, 1000);
      const rawOpts = q.options;
      const opts = rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts)
        ? Object.fromEntries(Object.entries(rawOpts).slice(0, 6).map(([k, v]) => [String(k).trim().toUpperCase().slice(0, 1), String(v).slice(0, 500)]))
        : Object.fromEntries((Array.isArray(rawOpts) ? rawOpts : []).slice(0, 6).map((o, i) => [LETTERS[i], String(o).slice(0, 500)]));
      const correct = String(q.correct ?? "").trim().toUpperCase().slice(0, 1);
      if (!question || Object.keys(opts).length < 2 || !opts[correct]) continue;
      const entry = { question, options: opts, correct, explanation: String(q.explanation || "").slice(0, 600) };
      if (q.hint) entry.hint = String(q.hint).slice(0, 300);
      if (q.sourcePage != null) entry._srcPage = Math.max(1, Math.round(Number(q.sourcePage) || 0)) || null;
      if (q.quote) entry._quote = String(q.quote).slice(0, 300);
      clean.push(entry);
    }
    if (!clean.length) return res.status(400).json({ error: "No valid questions provided" });

    // Resolve the source resource for deck naming, filing and provenance
    let source = null;
    if (sourceResourceId) {
      source = await prisma.resource.findUnique({
        where: { id: sourceResourceId },
        select: { id: true, title: true, subject: true, folderId: true, shareToken: true },
      }).catch(() => null);
    }
    const deckTitle = source ? `Quiz · ${source.title}`.slice(0, 120) : "My PDF Quizzes";

    // Find-or-create deck. fileName="__quiz_deck__" is a stable identity
    // marker so a user rename can't orphan the deck.
    let deck = await prisma.resource.findFirst({
      where: {
        uploadedBy: req.user.sub,
        contentType: "mcq",
        fileName: "__quiz_deck__",
        sourceResourceId: source?.id || null,
      },
    });
    if (!deck) {
      deck = await prisma.resource.create({
        data: {
          title: deckTitle,
          subject: source?.subject || "",
          contentType: "mcq",
          fileName: "__quiz_deck__",
          mcqData: [],
          uploadedBy: req.user.sub,
          isPremium: false,
          status: "private",
          folderId: source?.folderId || null,
          sourceResourceId: source?.id || null,
          shareToken: await generateShareToken(),
        },
      });
      await prisma.resourceBookmark.upsert({
        where: { resourceId_userId: { resourceId: deck.id, userId: req.user.sub } },
        create: { resourceId: deck.id, userId: req.user.sub },
        update: {},
      }).catch(() => {});
    }

    // mcqData is position-indexed by PdfReviewItem.pageIndex — APPEND ONLY.
    const existing = Array.isArray(deck.mcqData)
      ? deck.mcqData
      : typeof deck.mcqData === "string" ? JSON.parse(deck.mcqData) : [];
    const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const seen = new Set(existing.map((m) => norm(m.question)));
    const toAdd = clean.filter((q) => {
      const k = norm(q.question);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const skipped = clean.length - toAdd.length;
    if (!toAdd.length) {
      return res.json({ deckId: deck.id, deckToken: deck.shareToken, added: 0, skipped, total: existing.length });
    }
    const merged = [...existing, ...toAdd.map((q) => ({
      ...q,
      _gen: "pdf",
      _src: source?.id || null,
      _srcTitle: source?.title || (sourceTitle ? String(sourceTitle).slice(0, 120) : null),
      _srcToken: source?.shareToken || null,
    }))];
    if (merged.length > 400) {
      return res.status(400).json({ error: "This deck is full (400 questions) — trim it first." });
    }
    await prisma.resource.update({ where: { id: deck.id }, data: { mcqData: merged } });

    // Seed FSRS items for the appended indexes — they arrive "new" and due now
    const startIdx = existing.length;
    for (let i = 0; i < toAdd.length; i++) {
      await prisma.pdfReviewItem.create({
        data: {
          userId: req.user.sub,
          resourceId: deck.id,
          itemType: "mcq",
          pageIndex: startIdx + i,
          flashcardId: "none",
          topic: source?.title || deckTitle,
          subject: source?.subject || null,
        },
      }).catch(() => {});
    }

    res.json({ deckId: deck.id, deckToken: deck.shareToken, added: toAdd.length, skipped, total: merged.length });
  } catch (error) {
    console.error("Error adding to deck:", error);
    res.status(500).json({ error: "Failed to add to deck" });
  }
});

// ── GET /api/resources/reader-state/:docKey — hydrate per-doc reader state ──
// docKey = the client's hash of the file URL (same key the reader uses for
// localStorage), so a user's annotations follow the document across devices.
router.get("/reader-state/:docKey", requireAuth, async (req, res) => {
  try {
    const docKey = String(req.params.docKey || "").slice(0, 200);
    if (!docKey) return res.status(400).json({ error: "docKey required" });
    const row = await prisma.pdfReaderState.findUnique({
      where: { userId_docKey: { userId: req.user.sub, docKey } },
    });
    res.json({ state: row || null });
  } catch (error) {
    console.error("Error loading reader state:", error);
    res.status(500).json({ error: "Failed to load reader state" });
  }
});

// ── PUT /api/resources/reader-state/:docKey — upsert reader state ──
// Client sends only the fields that changed; each replaces wholesale.
// Size-guarded so a huge doc can't blow up the row.
const READER_STATE_FIELDS = ["lastPage", "scrollMode", "annotations", "marks", "bookmarks", "stats", "chat", "resourceId"];
const READER_STATE_MAX_BYTES = 600_000;
router.put("/reader-state/:docKey", requireAuth, async (req, res) => {
  try {
    const docKey = String(req.params.docKey || "").slice(0, 200);
    if (!docKey) return res.status(400).json({ error: "docKey required" });

    const patch = {};
    for (const k of READER_STATE_FIELDS) {
      if (!(k in (req.body || {}))) continue;
      const v = req.body[k];
      if (v === undefined) continue;
      patch[k] = v;
    }
    if (patch.lastPage != null) {
      const n = Math.round(Number(patch.lastPage));
      patch.lastPage = Number.isFinite(n) && n > 0 ? Math.min(n, 100000) : null;
    }
    if (patch.scrollMode != null && !["vertical", "horizontal", "single"].includes(patch.scrollMode)) {
      delete patch.scrollMode;
    }
    if (patch.resourceId != null && typeof patch.resourceId !== "string") delete patch.resourceId;
    if (Array.isArray(patch.chat)) patch.chat = patch.chat.slice(-60); // cap history
    if (!Object.keys(patch).length) return res.status(400).json({ error: "No state fields provided" });

    const serialized = JSON.stringify(patch);
    if (serialized.length > READER_STATE_MAX_BYTES) {
      return res.status(413).json({ error: "Reader state too large" });
    }

    const row = await prisma.pdfReaderState.upsert({
      where: { userId_docKey: { userId: req.user.sub, docKey } },
      create: { userId: req.user.sub, docKey, ...patch },
      update: patch,
    });
    res.json({ ok: true, updatedAt: row.updatedAt });
  } catch (error) {
    console.error("Error saving reader state:", error);
    res.status(500).json({ error: "Failed to save reader state" });
  }
});

// ── Shared annotations: community highlights + page comments on a document ──
// Same docKey convention as reader-state, but the board is shared across all
// readers of the document — each row carries its author.

const sharedAnnotDto = (r, userId) => ({
  id: r.id,
  page: r.page,
  kind: r.kind,
  color: r.color,
  rects: r.rects,
  excerpt: r.excerpt,
  body: r.body,
  createdAt: r.createdAt,
  mine: r.userId === userId,
  author: r.user?.fullName || r.user?.username || "Student",
});

// GET /api/resources/shared-annotations/:docKey — the doc's shared board
router.get("/shared-annotations/:docKey", requireAuth, async (req, res) => {
  try {
    const docKey = String(req.params.docKey || "").slice(0, 200);
    if (!docKey) return res.status(400).json({ error: "docKey required" });
    const rows = await prisma.pdfSharedAnnotation.findMany({
      where: { docKey },
      orderBy: [{ page: "asc" }, { createdAt: "asc" }],
      take: 3000,
      include: { user: { select: { fullName: true, username: true } } },
    });
    res.json({ annotations: rows.map((r) => sharedAnnotDto(r, req.user.sub)) });
  } catch (error) {
    console.error("Error loading shared annotations:", error);
    res.status(500).json({ error: "Failed to load shared annotations" });
  }
});

// POST /api/resources/shared-annotations — share a highlight or page comment
router.post("/shared-annotations", requireAuth, async (req, res) => {
  try {
    const { docKey, page, kind, color, rects, excerpt, body } = req.body || {};
    const dk = String(docKey || "").slice(0, 200);
    const pg = Math.round(Number(page));
    if (!dk || !Number.isFinite(pg) || pg < 1 || pg > 100000) {
      return res.status(400).json({ error: "docKey and valid page required" });
    }
    if (!["highlight", "comment"].includes(kind)) {
      return res.status(400).json({ error: "kind must be highlight or comment" });
    }

    const data = { docKey: dk, userId: req.user.sub, page: pg, kind };
    if (kind === "highlight") {
      const clean = (Array.isArray(rects) ? rects : [])
        .slice(0, 60)
        .map((r) => (Array.isArray(r) ? r.slice(0, 4).map((n) => Math.max(0, Math.min(1, Number(n) || 0))) : null))
        .filter((r) => r && r.length === 4 && r[2] > r[0] && r[3] > r[1]);
      if (!clean.length) return res.status(400).json({ error: "rects required for highlights" });
      data.rects = clean;
      data.color = typeof color === "string" ? color.slice(0, 80) : null;
      data.excerpt = typeof excerpt === "string" ? excerpt.slice(0, 500) : null;
    } else {
      const txt = String(body || "").trim();
      if (!txt) return res.status(400).json({ error: "Comment text required" });
      if (txt.length > 2000) return res.status(400).json({ error: "Comment too long (max 2000 chars)" });
      data.body = txt;
      data.excerpt = typeof excerpt === "string" ? excerpt.slice(0, 500) : null;
    }

    // Per-user cap on a document — guards against spam/unbounded growth.
    const mineCount = await prisma.pdfSharedAnnotation.count({
      where: { docKey: dk, userId: req.user.sub },
    });
    if (mineCount >= 500) {
      return res.status(429).json({ error: "Annotation limit reached for this document" });
    }

    const row = await prisma.pdfSharedAnnotation.create({
      data,
      include: { user: { select: { fullName: true, username: true } } },
    });
    res.json({ annotation: sharedAnnotDto(row, req.user.sub) });
  } catch (error) {
    console.error("Error creating shared annotation:", error);
    res.status(500).json({ error: "Failed to share annotation" });
  }
});

// DELETE /api/resources/shared-annotations/:id — author removes their own mark
router.delete("/shared-annotations/:id", requireAuth, async (req, res) => {
  try {
    const row = await prisma.pdfSharedAnnotation.findUnique({ where: { id: req.params.id } });
    if (!row) return res.status(404).json({ error: "Annotation not found" });
    if (row.userId !== req.user.sub) {
      return res.status(403).json({ error: "You can only delete your own annotations" });
    }
    await prisma.pdfSharedAnnotation.delete({ where: { id: row.id } });
    res.json({ ok: true });
  } catch (error) {
    console.error("Error deleting shared annotation:", error);
    res.status(500).json({ error: "Failed to delete annotation" });
  }
});

// ── POST /api/resources/fsrs/rate — Rate any review item ──
router.post("/fsrs/rate", requireAuth, async (req, res) => {
  try {
    const { resourceId, itemType, pageIndex, flashcardId, grade, topic, subject } = req.body;
    if (!resourceId || !itemType || grade === undefined) {
      return res.status(400).json({ error: "resourceId, itemType, and grade are required" });
    }
    // "page" and "whole_pdf" item types are deprecated — reject to prevent
    // silent re-creation via the auto-create path.
    if (itemType === "page" || itemType === "whole_pdf") {
      return res.status(400).json({ error: "Page and whole-PDF review items are no longer supported. Use MCQs or flashcards instead." });
    }
    const g = Math.max(1, Math.min(4, Math.round(grade)));
    const pIdx = (itemType === "page" || itemType === "mcq" || itemType === "legacy_mcq") ? (pageIndex ?? -1) : -1;
    const fId = itemType === "flashcard" ? (flashcardId || "none") : "none";

    const existing = await prisma.pdfReviewItem.findUnique({
      where: { userId_resourceId_itemType_pageIndex_flashcardId: { userId: req.user.sub, resourceId, itemType, pageIndex: pIdx, flashcardId: fId } },
    });

    let item;
    if (!existing) {
      // Auto-create if not exists
      const resource = await prisma.resource.findUnique({ where: { id: resourceId }, select: { subject: true, title: true } }).catch(() => null);
      item = await prisma.pdfReviewItem.create({
        data: {
          userId: req.user.sub, resourceId, itemType, pageIndex: pIdx, flashcardId: fId,
          topic: topic || resource?.title || null,
          subject: subject || resource?.subject || null,
        },
      });
    } else {
      item = existing;
    }

    const card = {
      state: item.state,
      stability: item.stability,
      difficulty: item.difficulty,
      reps: item.reps,
      lapses: item.lapses,
      lastReviewAt: item.lastReviewAt,
    };

    const { weights } = await getUserFsrsWeights(req.user.sub);
    const result = fsrsRate(card, g, new Date(), weights || undefined);

    await prisma.pdfReviewItem.update({
      where: { id: item.id },
      data: {
        state: result.state,
        stability: result.stability,
        difficulty: result.difficulty,
        reps: result.reps,
        lapses: result.lapses,
        lastReviewAt: result.lastReviewAt,
        nextReviewAt: result.nextReviewDate,
        dueAt: result.nextReviewDate,
        topic: topic || item.topic || undefined,
        subject: subject || item.subject || undefined,
      },
    });

    // Increment review count for weight optimization
    await prisma.userFsrsProfile.upsert({
      where: { userId: req.user.sub },
      create: { userId: req.user.sub, totalReviews: 1 },
      update: { totalReviews: { increment: 1 } },
    }).catch(() => {});

    const streakInfo = await updateUniversalStreak(req.user.sub, prisma).catch(() => null);

    // Award XP for correct answers (grade >= 3): 10 XP per correct, same as session rate
    const xpAwarded = g >= 3 ? 10 : 0;
    if (xpAwarded > 0) {
      await prisma.user.update({
        where: { id: req.user.sub },
        data: { totalXp: { increment: xpAwarded } },
      }).catch(() => {});
      await prisma.userProgress.upsert({
        where: { userId: req.user.sub },
        create: { userId: req.user.sub, xp: xpAwarded },
        update: { xp: { increment: xpAwarded } },
      }).catch(() => {});
      // League + leaderboard + group XP — practice ratings were the only XP
      // source skipping this, so daily/weekly/monthly boards never saw them.
      // No dedupeKey: every rating is a fresh event (re-asks, re-reviews).
      addLeagueXP(req.user.sub, xpAwarded, { source: "practice" }).catch(() => {});
    }

    res.json({
      nextReviewAt: result.nextReviewDate,
      intervalDays: result.intervalDays,
      intervalLabel: intervalLabel(result.intervalDays),
      state: result.state,
      stateLabel: stateLabel(result.state),
      stability: result.stability,
      difficulty: result.difficulty,
      reps: result.reps,
      retrievability: result.retrievability,
      streak: streakInfo?.streak ?? 0,
      longestStreak: streakInfo?.longestStreak ?? 0,
      xpAwarded,
    });
  } catch (error) {
    console.error("Error rating review item:", error);
    res.status(500).json({ error: "Failed to rate review item" });
  }
});

// ── GET /api/resources/fsrs/folders — Uncapped per-folder review aggregates ──
// /fsrs/due caps its items at the daily goal, so its per-folder counts can't
// drive the Home chips; this returns the real due/deck numbers.
router.get("/fsrs/folders", requireAuth, async (req, res) => {
  try {
    const now = new Date();
    const userId = req.user.sub;
    const items = await prisma.pdfReviewItem.findMany({
      where: { userId, itemType: { notIn: ["page", "whole_pdf", "flashcard", "chat_mcq"] } },
      select: {
        state: true, stability: true, difficulty: true, dueAt: true, lastReviewAt: true, reps: true, lapses: true, resourceId: true,
        resource: {
          select: {
            id: true, title: true, folderId: true, uploadedBy: true, sourceResourceId: true,
            folder: { select: { id: true, name: true, courseCode: true, deletedAt: true } },
            bookmarks: { where: { userId }, take: 1, select: { folderId: true, folder: { select: { id: true, name: true, courseCode: true, deletedAt: true } } } },
          },
        },
      },
    });
    const scope = await loadReviewScope(userId);
    const buckets = new Map();
    for (const it of items) {
      const f = reviewFolderOf(it, userId, scope);
      if (!f) continue;
      let b = buckets.get(f.key);
      if (!b) {
        b = { ...f, due: 0, total: 0, mastered: 0, learning: 0, _r: 0, _rn: 0, _mats: new Map() };
        buckets.set(f.key, b);
      }
      const isDue = new Date(it.dueAt) <= now;
      b.total++;
      if (isDue) b.due++;
      if (isMastered(it)) b.mastered++;
      if (it.state === 1 || it.state === 3) b.learning++;
      if (it.state === 2 && it.stability > 0 && it.lastReviewAt) {
        const elapsed = Math.max(0, Math.round((now - new Date(it.lastReviewAt)) / 86400000));
        b._r += Math.pow(1 + elapsed / (9 * it.stability), -1);
        b._rn++;
      }
      // Materials carry both ids: `id` is the practiced resource (deck or
      // variant — needed to launch review sessions, since review items key
      // off it), `srcId` is the source document the user sees as a file card
      // in the folder — where due badges must land.
      const rid = it.resource?.id || it.resourceId;
      const srcId = it.resource?.sourceResourceId || null;
      if (rid) {
        const m = b._mats.get(rid) || { id: rid, srcId, title: it.resource?.title || "Untitled", due: 0, total: 0 };
        m.total++;
        if (isDue) m.due++;
        b._mats.set(rid, m);
      }
    }
    const folders = [...buckets.values()].map((b) => ({
      key: b.key,
      folderId: b.folderId,
      folderName: b.folderName,
      courseCode: b.courseCode,
      due: b.due,
      total: b.total,
      mastered: b.mastered,
      learning: b.learning,
      retention: b._rn ? Math.round((b._r / b._rn) * 1000) / 1000 : 1,
      materialCount: b._mats.size,
      materials: [...b._mats.values()].sort((x, y) => y.due - x.due).slice(0, 200),
    })).sort((a, b) => b.due - a.due || a.folderName.localeCompare(b.folderName));
    res.json({ folders });
  } catch (error) {
    console.error("Error fetching FSRS folder summary:", error);
    res.status(500).json({ error: "Failed to fetch folder summary" });
  }
});

// ── GET /api/resources/fsrs/due — All due items, interleaved ──
// Optional: ?folder=<key> scopes to one folder bucket; ?size=N sets the
// session length explicitly (overrides the daily-goal cap).
router.get("/fsrs/due", requireAuth, async (req, res) => {
  try {
    const now = new Date();
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit) || 50));
    const sizeParam = parseInt(req.query.size);
    const folderParam = req.query.folder ? String(req.query.folder) : null;
    const subjectFilter = req.query.subject || null;
    const resourceIds = req.query.resources ? String(req.query.resources).split(",").map((x) => x.trim()).filter(Boolean).slice(0, 100) : [];
    const practiceAhead = resourceIds.length > 0 && req.query.practice === "1";

    // chat_mcq items are aggregate per-document cards fed by in-chat quiz
    // answers — they track document-level mastery but carry no question
    // content, so they must never surface as daily-review cards.
    const where = {
      userId: req.user.sub,
      itemType: { notIn: ["page", "whole_pdf", "flashcard", "chat_mcq"] },
    };
    if (!practiceAhead) where.dueAt = { lte: now };
    if (resourceIds.length) where.resourceId = { in: resourceIds };
    if (subjectFilter) where.subject = subjectFilter;

    // Fetch ALL due items (not just `limit`) so we can prioritize properly before capping
    const items = await prisma.pdfReviewItem.findMany({
      where,
      include: {
        resource: {
          select: {
            id: true, title: true, subject: true, shareToken: true, fileUrl: true, contentType: true, mcqData: true, folderId: true, uploadedBy: true,
            folder: { select: { id: true, name: true, deletedAt: true } },
            bookmarks: { where: { userId: req.user.sub }, take: 1, select: { folderId: true, folder: { select: { id: true, name: true, deletedAt: true } } } },
          },
        },
      },
      orderBy: [{ lapses: "desc" }, { dueAt: "asc" }],
    });

    // Priority sort: lapsed first, then weakest stability, then highest difficulty, then earliest due
    items.sort((a, b) => {
      if (practiceAhead) {
        const da = new Date(a.dueAt) <= now ? 0 : 1;
        const db = new Date(b.dueAt) <= now ? 0 : 1;
        if (da !== db) return da - db;
      }
      const pa = a.lapses > 0 ? 0 : 1;
      const pb = b.lapses > 0 ? 0 : 1;
      if (pa !== pb) return pa - pb;
      // Weakest stability first (lower = more likely to forget)
      if (a.stability !== b.stability) return a.stability - b.stability;
      // Highest difficulty first (harder items need more attention)
      if (a.difficulty !== b.difficulty) return b.difficulty - a.difficulty;
      return new Date(a.dueAt) - new Date(b.dueAt);
    });

    // Apply daily cap after sorting — most important items first
    const { dailyGoal } = await getUserFsrsWeights(req.user.sub);
    const scope = await loadReviewScope(req.user.sub);
    const pool = items.filter((i) => {
      const f = reviewFolderOf(i, req.user.sub, scope);
      return !!f && (!folderParam || f.key === folderParam);
    });
    const dailyCap = sizeParam > 0 ? Math.min(sizeParam, 100) : Math.min(dailyGoal || limit, limit);
    const cappedItems = pool.slice(0, dailyCap);

    // Enrich items
    const enriched = cappedItems.map((i) => {
      const base = {
        id: i.id,
        itemType: i.itemType,
        pageIndex: i.pageIndex,
        state: i.state,
        stability: i.stability,
        difficulty: i.difficulty,
        reps: i.reps,
        lapses: i.lapses,
        dueAt: i.dueAt,
        topic: i.topic,
        subject: i.subject,
        resource: i.resource,
      };
      if ((i.itemType === "mcq" || i.itemType === "legacy_mcq") && i.resource?.mcqData) {
        const mcqData = typeof i.resource.mcqData === "string" ? JSON.parse(i.resource.mcqData) : i.resource.mcqData;
        if (Array.isArray(mcqData) && mcqData[i.pageIndex]) {
          base.mcq = mcqData[i.pageIndex];
        }
      }
      return base;
    });

    // Group by topic for the response
    const byTopic = {};
    for (const item of enriched) {
      const key = item.topic || item.subject || "General";
      if (!byTopic[key]) byTopic[key] = [];
      byTopic[key].push(item);
    }

    // Group by folder for folder-tab navigation. Owned resources group under
    // the resource's folder; bookmarked community resources group under the
    // caller's bookmark folder (or "Community" when unfiled) — the resource's
    // own folderId belongs to the uploader, not the reviewer.
    const byFolder = {};
    for (const item of enriched) {
      const bucket = reviewFolderOf(item, req.user.sub, scope);
      if (!bucket) continue;
      const { key, folderId, folderName } = bucket;
      if (!byFolder[key]) {
        byFolder[key] = { folderId, folderName, items: [], dueCount: 0 };
      }
      byFolder[key].items.push(item);
      byFolder[key].dueCount++;
    }

    res.json({
      items: enriched,
      byTopic,
      byFolder,
      totalDue: pool.length,
      dailyGoal,
      dailyCap,
      dailyProgress: Math.min(pool.length, dailyGoal),
    });
  } catch (error) {
    console.error("Error fetching FSRS due items:", error);
    res.status(500).json({ error: "Failed to fetch due items" });
  }
});

// ── GET /api/resources/fsrs/stats — Enhanced FSRS stats ──
router.get("/fsrs/stats", requireAuth, async (req, res) => {
  try {
    const now = new Date();
    const raw = await prisma.pdfReviewItem.findMany({
      where: {
        userId: req.user.sub,
        itemType: { notIn: ["page", "whole_pdf", "flashcard", "chat_mcq"] },
      },
      select: {
        state: true, stability: true, difficulty: true, dueAt: true, itemType: true, reps: true, lapses: true, subject: true, lastReviewAt: true,
        resource: {
          select: {
            uploadedBy: true, folderId: true,
            folder: { select: { id: true, deletedAt: true } },
            bookmarks: { where: { userId: req.user.sub }, take: 1, select: { folderId: true, folder: { select: { id: true, deletedAt: true } } } },
          },
        },
      },
    });
    const scope = await loadReviewScope(req.user.sub);
    const items = raw.filter((i) => reviewFolderOf(i, req.user.sub, scope));

    // Progress row: streak numbers + the stored tz offset for local-day math
    const up = await prisma.userProgress.findUnique({
      where: { userId: req.user.sub },
      select: { streak: true, longestStreak: true, lastStudied: true, freezes: true, tzOffsetMinutes: true },
    }).catch(() => null);
    const offsetMin = up?.tzOffsetMinutes || 0;
    // Instant at which the user's local "today" began (UTC ms)
    const todayStartMs = Math.floor((now.getTime() + offsetMin * 60000) / 86400000) * 86400000 - offsetMin * 60000;

    const dueCount = items.filter((i) => new Date(i.dueAt) <= now).length;
    const reviewedToday = items.filter((i) => i.lastReviewAt && new Date(i.lastReviewAt).getTime() >= todayStartMs).length;
    const learningCount = items.filter((i) => i.state === 1 || i.state === 3).length;
    const masteredCount = items.filter((i) => isMastered(i)).length;
    const newCount = items.filter((i) => i.state === 0).length;
    const reviewCount = items.filter((i) => i.state === 2 && !isMastered(i)).length;

    // By subject
    const bySubject = {};
    for (const i of items) {
      const s = i.subject || "General";
      if (!bySubject[s]) bySubject[s] = { total: 0, due: 0, mastered: 0, learning: 0 };
      bySubject[s].total++;
      if (new Date(i.dueAt) <= now) bySubject[s].due++;
      if (isMastered(i)) bySubject[s].mastered++;
      if (i.state === 1 || i.state === 3) bySubject[s].learning++;
    }

    // Average retrievability for review-state items
    const reviewItems = items.filter((i) => i.state === 2 && i.stability > 0 && i.lastReviewAt);
    let avgRetrievability = 1;
    if (reviewItems.length > 0) {
      const totalR = reviewItems.reduce((sum, i) => {
        const elapsedDays = Math.max(0, Math.round((now - new Date(i.lastReviewAt)) / 86400000));
        const R = Math.pow(1 + elapsedDays / (9 * i.stability), -1);
        return sum + R;
      }, 0);
      avgRetrievability = Math.round((totalR / reviewItems.length) * 1000) / 1000;
    }

    const nextDue = items.length > 0
      ? items.sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt))[0].dueAt
      : null;

    const { dailyGoal, totalReviews } = await getUserFsrsWeights(req.user.sub);

    res.json({
      totalItems: items.length,
      totalReviews,
      dueCount,
      reviewedToday,
      learningCount,
      masteredCount,
      newCount,
      reviewCount,
      mcqCount: items.filter((i) => i.itemType === "mcq" || i.itemType === "legacy_mcq").length,
      bySubject,
      avgRetrievability,
      dailyGoal,
      nextDueAt: nextDue,
      streak: up?.streak ?? 0,
      longestStreak: up?.longestStreak ?? 0,
      freezes: up?.freezes ?? 0,
    });
  } catch (error) {
    console.error("Error fetching FSRS stats:", error);
    res.status(500).json({ error: "Failed to fetch FSRS stats" });
  }
});

// ── GET /api/resources/fsrs/analytics — Retention analytics ──
router.get("/fsrs/analytics", requireAuth, async (req, res) => {
  try {
    const days = Math.max(7, Math.min(90, parseInt(req.query.days) || 30));
    const now = new Date();
    const since = new Date(now);
    since.setDate(since.getDate() - days);

    const raw = await prisma.pdfReviewItem.findMany({
      where: {
        userId: req.user.sub,
        itemType: { notIn: ["page", "whole_pdf", "flashcard", "chat_mcq"] },
      },
      select: {
        state: true, stability: true, difficulty: true, dueAt: true, itemType: true, reps: true, lapses: true, subject: true, lastReviewAt: true, createdAt: true,
        resource: {
          select: {
            uploadedBy: true, folderId: true,
            folder: { select: { id: true, deletedAt: true } },
            bookmarks: { where: { userId: req.user.sub }, take: 1, select: { folderId: true, folder: { select: { id: true, deletedAt: true } } } },
          },
        },
      },
    });
    const scope = await loadReviewScope(req.user.sub);
    const items = raw.filter((i) => reviewFolderOf(i, req.user.sub, scope));

    // Day buckets are in the user's LOCAL calendar — same notion of "day" as
    // updateUniversalStreak (UserProgress.tzOffsetMinutes).
    const tzRow = await prisma.userProgress.findUnique({
      where: { userId: req.user.sub },
      select: { tzOffsetMinutes: true },
    }).catch(() => null);
    const offsetMin = tzRow?.tzOffsetMinutes || 0;
    const localKey = (ms) => new Date(ms + offsetMin * 60000).toISOString().slice(0, 10);

    // Daily review counts for heatmap
    const dailyReviews = {};
    const nowMs = now.getTime();
    for (let d = 0; d < days; d++) {
      dailyReviews[localKey(nowMs - d * 86400000)] = 0;
    }
    for (const i of items) {
      if (i.lastReviewAt && new Date(i.lastReviewAt) >= since) {
        const key = localKey(new Date(i.lastReviewAt).getTime());
        if (dailyReviews[key] !== undefined) dailyReviews[key]++;
      }
    }

    // Items mastered this period
    const masteredThisPeriod = items.filter((i) => isMastered(i) && i.lastReviewAt && new Date(i.lastReviewAt) >= since).length;

    // Average difficulty by subject
    const difficultyBySubject = {};
    for (const i of items) {
      const s = i.subject || "General";
      if (!difficultyBySubject[s]) difficultyBySubject[s] = { total: 0, count: 0 };
      if (i.difficulty > 0) {
        difficultyBySubject[s].total += i.difficulty;
        difficultyBySubject[s].count++;
      }
    }
    for (const s of Object.keys(difficultyBySubject)) {
      const d = difficultyBySubject[s];
      d.avg = d.count > 0 ? Math.round((d.total / d.count) * 100) / 100 : 0;
    }

    // Lapse rate by subject
    const lapseBySubject = {};
    for (const i of items) {
      const s = i.subject || "General";
      if (!lapseBySubject[s]) lapseBySubject[s] = { total: 0, lapsed: 0 };
      lapseBySubject[s].total++;
      if (i.lapses > 0) lapseBySubject[s].lapsed++;
    }

    // Due forecast: items scheduled per day over the next 7 days (local days)
    const dueForecast = {};
    for (let d = 0; d < 7; d++) {
      dueForecast[localKey(nowMs + d * 86400000)] = 0;
    }
    for (const i of items) {
      const key = localKey(new Date(i.dueAt).getTime());
      if (dueForecast[key] !== undefined) dueForecast[key]++;
    }

    res.json({
      dailyReviews,
      dueForecast,
      totalItems: items.length,
      masteredThisPeriod,
      difficultyBySubject,
      lapseBySubject,
      days,
    });
  } catch (error) {
    console.error("Error fetching FSRS analytics:", error);
    res.status(500).json({ error: "Failed to fetch analytics" });
  }
});

// ── GET /api/resources/fsrs/status/:resourceId ──
router.get("/fsrs/status/:resourceId", requireAuth, async (req, res) => {
  try {
    const { resourceId } = req.params;
    const items = await prisma.pdfReviewItem.findMany({
      where: { userId: req.user.sub, resourceId, itemType: { notIn: ["page", "whole_pdf", "flashcard"] } },
      orderBy: { itemType: "asc" },
    });

    const flashcardItems = items.filter((i) => i.itemType === "flashcard");
    const mcqItems = items.filter((i) => i.itemType === "mcq" || i.itemType === "legacy_mcq");

    const flashcardIds = flashcardItems.map((f) => f.flashcardId).filter(Boolean);
    const fcData = await prisma.pdfFlashcard.findMany({ where: { id: { in: flashcardIds } } });
    const fcMap = new Map(fcData.map((f) => [f.id, f]));

    const now = new Date();
    const dueCount = items.filter((i) => new Date(i.dueAt) <= now).length;

    res.json({
      flashcards: flashcardItems.map((i) => ({ ...i, flashcard: fcMap.get(i.flashcardId) || null })),
      mcqs: mcqItems.map((i) => ({ ...i, isDue: new Date(i.dueAt) <= now, isMastered: isMastered(i) })),
      totalItems: items.length,
      dueCount,
    });
  } catch (error) {
    console.error("Error fetching FSRS status:", error);
    res.status(500).json({ error: "Failed to fetch FSRS status" });
  }
});

// ── POST /api/resources/fsrs/flashcards/generate ──
router.post("/fsrs/flashcards/generate", requireAuth, aiRateLimit, async (req, res) => {
  try {
    const { resourceId, pages, count } = req.body;
    if (!resourceId || !pages || !Array.isArray(pages) || pages.length === 0) {
      return res.status(400).json({ error: "resourceId and pages array are required" });
    }
    const resource = await prisma.resource.findUnique({ where: { id: resourceId } });
    if (!resource) return res.status(404).json({ error: "Resource not found" });

    const numCards = Math.max(3, Math.min(30, count || 10));
    const combinedText = pages.map((p) => p.text).join("\n\n").slice(0, 20000);

    const aiRes = await fetch(`${process.env.API_BASE || "http://localhost:4000"}/ai-proxy/generate-multimodal`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: req.headers.authorization || "" },
      body: JSON.stringify({
        prompt: `You are an expert flashcard creator for university students. Generate exactly ${numCards} flashcards from the text below.\n\nFORMAT — return as a JSON array:\n[{"front": "question or prompt", "back": "concise answer"}]\n\nRules:\n- Front should be a clear question, definition prompt, or concept name\n- Back should be a concise but complete answer (1-3 sentences)\n- Cover the most important concepts from the text\n- Return ONLY the JSON array, no markdown or explanation\n\nTEXT:\n"""\n${combinedText}\n"""`,
        provider: "openrouter",
        model: "z-ai/glm-5.3-flash",
      }),
    }).catch(() => null);

    if (!aiRes || !aiRes.ok) return res.status(500).json({ error: "AI generation failed. Please try again." });

    const aiData = await aiRes.json();
    const rawText = aiData.text || "";
    let flashcards = [];
    try {
      const jsonMatch = rawText.match(/\[[\s\S]*\]/);
      flashcards = JSON.parse(jsonMatch ? jsonMatch[0] : rawText);
    } catch {
      return res.status(500).json({ error: "Failed to parse AI flashcard response" });
    }
    if (!Array.isArray(flashcards) || flashcards.length === 0) {
      return res.status(500).json({ error: "AI returned no valid flashcards" });
    }

    const created = [];
    for (const fc of flashcards) {
      if (!fc.front || !fc.back) continue;
      const flashcard = await prisma.pdfFlashcard.create({
        data: { userId: req.user.sub, resourceId, front: fc.front, back: fc.back, sourcePage: pages[0]?.page || null },
      });
      await prisma.pdfReviewItem.create({
        data: { userId: req.user.sub, resourceId, itemType: "flashcard", pageIndex: -1, flashcardId: flashcard.id, topic: resource.title, subject: resource.subject },
      }).catch(() => {});
      created.push(flashcard);
    }
    res.status(201).json({ flashcards: created, count: created.length });
  } catch (error) {
    console.error("Error generating flashcards:", error);
    res.status(500).json({ error: "Failed to generate flashcards" });
  }
});

// ── POST /api/resources/fsrs/flashcards ── single manual card (selection → card)
router.post("/fsrs/flashcards", requireAuth, async (req, res) => {
  try {
    const { resourceId, front, back, sourcePage } = req.body || {};
    const f = String(front || "").trim(), b = String(back || "").trim();
    if (!resourceId || !f || !b) return res.status(400).json({ error: "resourceId, front and back are required" });
    const resource = await prisma.resource.findUnique({ where: { id: resourceId } });
    if (!resource) return res.status(404).json({ error: "Resource not found" });
    const card = await prisma.pdfFlashcard.create({
      data: { userId: req.user.sub, resourceId, front: f.slice(0, 2000), back: b.slice(0, 2000), sourcePage: sourcePage ?? null },
    });
    await prisma.pdfReviewItem.create({
      data: { userId: req.user.sub, resourceId, itemType: "flashcard", pageIndex: -1, flashcardId: card.id, topic: resource.title, subject: resource.subject },
    }).catch(() => {});
    res.status(201).json({ flashcard: card });
  } catch (error) {
    console.error("Error saving flashcard:", error);
    res.status(500).json({ error: "Failed to save flashcard" });
  }
});

// ── GET /api/resources/fsrs/flashcards/:resourceId ──
router.get("/fsrs/flashcards/:resourceId", requireAuth, async (req, res) => {
  try {
    const { resourceId } = req.params;
    const flashcards = await prisma.pdfFlashcard.findMany({
      where: { userId: req.user.sub, resourceId },
      orderBy: { createdAt: "desc" },
    });
    const reviewItems = await prisma.pdfReviewItem.findMany({
      where: { userId: req.user.sub, resourceId, itemType: "flashcard" },
    });
    const reviewMap = new Map(reviewItems.map((r) => [r.flashcardId, r]));
    const now = new Date();
    const result = flashcards.map((fc) => {
      const review = reviewMap.get(fc.id);
      return {
        ...fc,
        fsrs: review ? {
          state: review.state, stability: review.stability, difficulty: review.difficulty,
          reps: review.reps, lapses: review.lapses, dueAt: review.dueAt,
          isDue: new Date(review.dueAt) <= now, isMastered: isMastered(review),
        } : null,
      };
    });
    res.json({ flashcards: result });
  } catch (error) {
    console.error("Error fetching flashcards:", error);
    res.status(500).json({ error: "Failed to fetch flashcards" });
  }
});

// ── DELETE /api/resources/fsrs/flashcards/:resourceId ──
// Removes all FSRS flashcards for a resource — the reader's flashcard feature is
// local-only now, so this clears legacy cards out of the daily review queue.
router.delete("/fsrs/flashcards/:resourceId", requireAuth, async (req, res) => {
  try {
    const { resourceId } = req.params;
    await prisma.pdfReviewItem.deleteMany({
      where: { userId: req.user.sub, resourceId, itemType: "flashcard" },
    });
    const deleted = await prisma.pdfFlashcard.deleteMany({
      where: { userId: req.user.sub, resourceId },
    });
    res.json({ deleted: deleted.count });
  } catch (error) {
    console.error("Error deleting flashcards:", error);
    res.status(500).json({ error: "Failed to delete flashcards" });
  }
});

// ── GET/PUT /api/resources/fsrs/daily-goal ──
router.get("/fsrs/daily-goal", requireAuth, async (req, res) => {
  try {
    const profile = await prisma.userFsrsProfile.findUnique({ where: { userId: req.user.sub } });
    res.json({ dailyGoal: profile?.dailyGoal || 20 });
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch daily goal" });
  }
});

router.put("/fsrs/daily-goal", requireAuth, async (req, res) => {
  try {
    const { dailyGoal } = req.body;
    const goal = Math.max(5, Math.min(100, parseInt(dailyGoal) || 20));
    const profile = await prisma.userFsrsProfile.upsert({
      where: { userId: req.user.sub },
      create: { userId: req.user.sub, dailyGoal: goal },
      update: { dailyGoal: goal },
    });
    res.json({ dailyGoal: profile.dailyGoal });
  } catch (error) {
    res.status(500).json({ error: "Failed to update daily goal" });
  }
});

// ── POST /api/resources/fsrs/freeze — Buy a streak freeze ──
// The server charges UserProgress.gems itself — the client balance is a
// mirror, never the authority. Consumption happens in updateUniversalStreak()
// when the user studies again after missing day(s) — one freeze per missed
// day. FREEZE_CAP keeps the streak meaningful (no stacking to unbreakable).
const FREEZE_GEM_COST = 15;
const FREEZE_CAP = 3;

router.post("/fsrs/freeze", requireAuth, async (req, res) => {
  try {
    const result = await prisma.$transaction(async (tx) => {
      const up = await tx.userProgress.findUnique({ where: { userId: req.user.sub } });
      if (!up) return { code: "no_progress" };
      if ((up.freezes || 0) >= FREEZE_CAP) return { code: "cap", freezes: up.freezes, gems: up.gems };
      if ((up.gems || 0) < FREEZE_GEM_COST) return { code: "gems", gems: up.gems || 0 };
      const updated = await tx.userProgress.update({
        where: { userId: req.user.sub },
        data: { freezes: { increment: 1 }, gems: { decrement: FREEZE_GEM_COST } },
        select: { freezes: true, gems: true },
      });
      return { code: "ok", ...updated };
    });
    if (result.code === "cap") return res.status(409).json({ error: "freeze_cap", message: `You can hold at most ${FREEZE_CAP} freezes`, freezes: result.freezes, gems: result.gems });
    if (result.code === "gems") return res.status(402).json({ error: "not_enough_gems", needed: FREEZE_GEM_COST, gems: result.gems });
    if (result.code === "no_progress") return res.status(404).json({ error: "no progress" });
    res.json({ freezes: result.freezes, gems: result.gems });
  } catch (error) {
    res.status(500).json({ error: "Failed to buy streak freeze" });
  }
});

// ── POST /api/resources/fsrs/shop/buy — Gem sinks: XP boosts + hint tokens ──
// Same rule as freezes: the server is the gem authority. XP boosts auto-consume
// on the next quiz/challenge finish (2x XP); hint tokens are spent in practice
// runs to eliminate two wrong options.
const SHOP_ITEMS = {
  xpboost: { cost: 30, field: "xpBoosts", amount: 1, cap: 5, label: "XP Boost" },
  hintpack: { cost: 12, field: "hintTokens", amount: 3, cap: 15, label: "Hint tokens" },
};

router.post("/fsrs/shop/buy", requireAuth, async (req, res) => {
  try {
    const item = SHOP_ITEMS[req.body?.item];
    if (!item) return res.status(400).json({ error: "unknown_item" });
    const result = await prisma.$transaction(async (tx) => {
      const up = await tx.userProgress.findUnique({ where: { userId: req.user.sub } });
      if (!up) return { code: "no_progress" };
      if ((up[item.field] || 0) >= item.cap) return { code: "cap", gems: up.gems, count: up[item.field] };
      if ((up.gems || 0) < item.cost) return { code: "gems", gems: up.gems || 0 };
      const updated = await tx.userProgress.update({
        where: { userId: req.user.sub },
        data: { [item.field]: { increment: item.amount }, gems: { decrement: item.cost } },
        select: { gems: true, xpBoosts: true, hintTokens: true },
      });
      return { code: "ok", ...updated };
    });
    if (result.code === "cap") return res.status(409).json({ error: "cap", message: `You already hold the max — use some first`, gems: result.gems });
    if (result.code === "gems") return res.status(402).json({ error: "not_enough_gems", needed: item.cost, gems: result.gems });
    if (result.code === "no_progress") return res.status(404).json({ error: "no progress" });
    res.json({ gems: result.gems, xpBoosts: result.xpBoosts, hintTokens: result.hintTokens, item: req.body.item });
  } catch (error) {
    res.status(500).json({ error: "Failed to buy item" });
  }
});

// POST /api/resources/fsrs/shop/use-hint — spend one hint token (practice runs).
router.post("/fsrs/shop/use-hint", requireAuth, async (req, res) => {
  try {
    const result = await prisma.$transaction(async (tx) => {
      const up = await tx.userProgress.findUnique({ where: { userId: req.user.sub } });
      if (!up || (up.hintTokens || 0) < 1) return { code: "empty" };
      const updated = await tx.userProgress.update({
        where: { userId: req.user.sub },
        data: { hintTokens: { decrement: 1 } },
        select: { hintTokens: true },
      });
      return { code: "ok", hintTokens: updated.hintTokens };
    });
    if (result.code === "empty") return res.status(409).json({ error: "no_tokens" });
    res.json({ hintTokens: result.hintTokens });
  } catch (error) {
    res.status(500).json({ error: "Failed to use hint" });
  }
});

// GET /api/resources/fsrs/shop — inventory mirror for the shop UI.
router.get("/fsrs/shop", requireAuth, async (req, res) => {
  try {
    const up = await prisma.userProgress.findUnique({
      where: { userId: req.user.sub },
      select: { gems: true, freezes: true, xpBoosts: true, hintTokens: true },
    });
    res.json({
      gems: up?.gems || 0, freezes: up?.freezes || 0,
      xpBoosts: up?.xpBoosts || 0, hintTokens: up?.hintTokens || 0,
      prices: Object.fromEntries(Object.entries(SHOP_ITEMS).map(([k, v]) => [k, { cost: v.cost, amount: v.amount }])),
    });
  } catch (error) {
    res.status(500).json({ error: "Failed to load shop" });
  }
});

// ── GET /api/resources/fsrs/warmup-question — One recall question for the ──
// daily streak-moment sheet. Prefers due, previously-missed MCQs the user has
// reviewed in the last 14 days; excludes anything already reviewed today in
// the user's local day. { item: null } for users with no practice history.
router.get("/fsrs/warmup-question", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const nowMs = Date.now();
    const since = new Date(nowMs - 14 * 86400000);

    const up = await prisma.userProgress.findUnique({
      where: { userId },
      select: { tzOffsetMinutes: true },
    }).catch(() => null);
    const off = up?.tzOffsetMinutes || 0;
    const localDayStartMs = Math.floor((nowMs + off * 60000) / 86400000) * 86400000 - off * 60000;

    const rawItems = await prisma.pdfReviewItem.findMany({
      where: {
        userId,
        itemType: { in: ["mcq", "legacy_mcq"] },
        lastReviewAt: { gte: since, lt: new Date(localDayStartMs) },
      },
      include: {
        resource: {
          select: {
            id: true, title: true, subject: true, mcqData: true, uploadedBy: true, folderId: true,
            folder: { select: { id: true, deletedAt: true } },
            bookmarks: { where: { userId }, take: 1, select: { folderId: true, folder: { select: { id: true, deletedAt: true } } } },
          },
        },
      },
      orderBy: [{ lapses: "desc" }, { dueAt: "asc" }],
      take: 25,
    });
    const scope = await loadReviewScope(userId);
    const items = rawItems.filter((i) => reviewFolderOf(i, userId, scope));

    const due = items.filter((i) => new Date(i.dueAt).getTime() <= nowMs);
    const pool = due.length ? due : items;

    // Attach the question data; skip items whose mcq is missing or needs media.
    let picked = null;
    for (const i of pool) {
      try {
        const mcqData = typeof i.resource?.mcqData === "string" ? JSON.parse(i.resource.mcqData) : i.resource?.mcqData;
        const mcq = Array.isArray(mcqData) ? mcqData[i.pageIndex] : null;
        if (!mcq || !mcq.question) continue;
        const optVals = Object.values(mcq.options || {});
        if (optVals.length < 2) continue;
        if (mcq.image || optVals.some((o) => typeof o === "string" && o.startsWith("data:"))) continue;
        picked = {
          id: i.id,
          resourceId: i.resourceId,
          pageIndex: i.pageIndex,
          topic: i.topic || null,
          subject: i.subject || i.resource?.subject || null,
          resourceTitle: i.resource?.title || null,
          mcq,
        };
        break;
      } catch { /* malformed mcqData — try the next item */ }
    }

    res.json({ item: picked });
  } catch (error) {
    console.error("Error fetching warmup question:", error);
    res.status(500).json({ error: "Failed to fetch warmup question" });
  }
});

// ── Backward-compatible aliases for old /pdf-review/* routes ──
// These re-dispatch to the /fsrs/* handlers by re-entering the router
router.post("/pdf-review/init", requireAuth, (req, res) => { req.url = "/fsrs/init"; router.handle(req, res, () => {}); });
router.post("/pdf-review/rate", requireAuth, (req, res) => { req.url = "/fsrs/rate"; router.handle(req, res, () => {}); });
router.get("/pdf-review/due", requireAuth, (req, res) => { req.url = "/fsrs/due"; router.handle(req, res, () => {}); });
router.get("/pdf-review/stats", requireAuth, (req, res) => { req.url = "/fsrs/stats"; router.handle(req, res, () => {}); });
router.get("/pdf-review/status/:resourceId", requireAuth, (req, res) => { req.url = req.url.replace("/pdf-review/", "/fsrs/"); router.handle(req, res, () => {}); });
router.post("/pdf-review/flashcards/generate", requireAuth, aiRateLimit, (req, res) => { req.url = "/fsrs/flashcards/generate"; router.handle(req, res, () => {}); });
router.get("/pdf-review/flashcards/:resourceId", requireAuth, (req, res) => { req.url = req.url.replace("/pdf-review/", "/fsrs/"); router.handle(req, res, () => {}); });
router.delete("/pdf-review/flashcards/:resourceId", requireAuth, (req, res) => { req.url = req.url.replace("/pdf-review/", "/fsrs/"); router.handle(req, res, () => {}); });

// POST /api/resources/convert-pptx — Convert PPTX to PDF (server-side)
router.post("/convert-pptx", requireAuth, upload.single("file"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "PPTX file is required" });
    }

    const pdfBuffer = await pptxToPdf(req.file.buffer);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${path.basename(req.file.originalname, ".pptx")}.pdf"`);
    res.send(pdfBuffer);
  } catch (error) {
    console.error("Error converting PPTX to PDF:", error);
    res.status(500).json({ error: error.message || "Failed to convert PPTX to PDF" });
  }
});

// POST /api/resources - Create new resource (any authenticated user)
router.post("/", requireAuth, upload.single("file"), async (req, res) => {
  try {
    const { title, subject, contentType, description, isPremium, mcqData, department, level, semester, departmentIds, folderId, universityId, isPublic, courseCode, tags } = req.body;

    if (!title || !contentType) {
      return res.status(400).json({ error: "Title and content type are required" });
    }

    if (!subject || !subject.trim()) {
      return res.status(400).json({ error: "Subject is required" });
    }

    const finalSubject = await canonicalFieldValue("subject", subject);

    // Fetch user's department info for auto-filling if not provided
    const userDept = await prisma.userDepartment.findUnique({
      where: { userId: req.user.sub },
      include: { department: { select: { name: true } }, university: { select: { id: true, name: true } } },
    });
    // Also fetch user profile for university info
    const userProfile = await prisma.userProfile.findUnique({
      where: { userId: req.user.sub },
      select: { universityId: true, isUniversityStudent: true, schoolName: true },
    });
    const user = await prisma.user.findUnique({ where: { id: req.user.sub }, select: { role: true } });
    const isStudent = user?.role === "STUDENT";

    // If folderId is provided, fetch the folder to inherit metadata and department associations
    let folder = null;
    let folderDeptIds = [];
    if (folderId) {
      folder = await prisma.folder.findUnique({
        where: { id: folderId },
        include: { folderDepts: { select: { departmentId: true } } },
      });
      if (!folder) {
        return res.status(404).json({ error: "Folder not found" });
      }
      folderDeptIds = folder.folderDepts.map((fd) => fd.departmentId);
    }

    // Auto-fill department/level/semester from user's profile if not provided
    const finalDept = await canonicalFieldValue("department", department || userDept?.department?.name || null);
    const levelMap = { 1: "100 Level", 2: "200 Level", 3: "300 Level", 4: "400 Level", 5: "500 Level", 6: "600 Level" };
    const finalLevel = level || (userDept ? levelMap[userDept.yearLevel] || null : null);
    const finalSemester = semester || userDept?.semester || null;
    // Auto-fill universityId from user's profile or userDepartment
    const finalUniversityId = universityId || userDept?.universityId || userProfile?.universityId || null;

    // Parse departmentIds — can be a JSON array string or repeated form fields
    // If uploading into a shared folder, inherit the folder's department associations
    let parsedDeptIds = [];
    if (folderId && folderDeptIds.length > 0) {
      parsedDeptIds = folderDeptIds;
    } else if (departmentIds) {
      if (typeof departmentIds === "string") {
        try { parsedDeptIds = JSON.parse(departmentIds); } catch { parsedDeptIds = [departmentIds]; }
      } else if (Array.isArray(departmentIds)) {
        parsedDeptIds = departmentIds;
      }
    }

    // For MCQ type, mcqData is required instead of file
    let parsedMcqData = null;
    if (contentType === "mcq") {
      if (!mcqData) {
        return res.status(400).json({ error: "MCQ data is required for MCQ type" });
      }
      let raw;
      try { raw = typeof mcqData === "string" ? JSON.parse(mcqData) : mcqData; }
      catch { return res.status(400).json({ error: "Invalid MCQ data format" }); }
      parsedMcqData = sanitizeMcqRows(raw);
      if (!parsedMcqData.length) {
        return res.status(400).json({ error: "MCQ data must contain at least one valid question" });
      }
    } else if (contentType !== "note") {
      // For non-MCQ, non-note types, file is required
      if (!req.file) {
        return res.status(400).json({ error: "File is required for this content type" });
      }
    }

    const shareToken = await generateShareToken();

    // Upload file to Supabase Storage (for non-MCQ types)
    let fileUrl = null;
    let storagePath = null;
    let fileName = null;
    let mimeType = null;

    if (req.file) {
      const result = await uploadFile(req.file.buffer, req.file.originalname, req.file.mimetype);
      fileUrl = result.publicUrl;
      storagePath = result.storagePath;
      fileName = req.file.originalname;
      mimeType = req.file.mimetype;
    }

    const resource = await prisma.resource.create({
      data: {
        title,
        subject: folder?.courseCode || finalSubject,
        contentType,
        fileUrl,
        storagePath,
        fileName,
        mimeType,
        description: description || null,
        uploadedBy: req.user.sub,
        isPremium: isPremium === "true",
        shareToken,
        mcqData: parsedMcqData,
        flashcardData: contentType === "flashcard_deck" ? (typeof req.body.flashcardData === "string" ? JSON.parse(req.body.flashcardData) : req.body.flashcardData) : null,
        status: isPublic === "true" || isPublic === true ? "approved" : "private",
        department: finalDept,
        level: finalLevel,
        semester: finalSemester,
        courseCode: courseCode || null,
        tags: tags ? (typeof tags === "string" ? JSON.parse(tags) : tags) : [],
        universityId: finalUniversityId,
        folderId: folderId || null,
        resourceDepts: parsedDeptIds.length > 0 ? {
          create: parsedDeptIds.map((deptId) => ({ departmentId: deptId })),
        } : undefined,
      },
      include: {
        uploader: { select: { id: true, username: true, role: true } },
        university: { select: { id: true, name: true, type: true } },
        resourceDepts: { include: { department: { select: { id: true, name: true } } } },
      },
    });

    // Background: Layer-2 AI classification — reads the document's opening
    // text and tags it (past-question / cat1 / lecture…) when the user
    // didn't tag it themselves. Fire-and-forget: never affects the upload.
    if ((resource.tags || []).length === 0) {
      classifyResourceTags(resource.id).catch(() => {});
    }

    // Background: extract + persist document text for Scholar content search.
    // Same fire-and-forget pattern as classification — never blocks the upload.
    indexResourceText(resource.id).catch(() => {});

    // Background: auto-match document to curriculum topics if a skeleton exists
    const uploadCourseCode = resource.subject || folder?.courseCode;
    if (uploadCourseCode) {
      prisma.curriculumTopic.count({ where: { courseCode: uploadCourseCode } })
        .then(async (topicCount) => {
          if (topicCount > 0) {
            try {
              await matchDocumentToSkeleton(
                { id: resource.id, title: resource.title, description: resource.description, contentType: resource.contentType },
                uploadCourseCode,
                req.user.sub
              );
            } catch (matchErr) {
              logError(matchErr, { context: "auto-match on file upload", resourceId: resource.id, courseCode: uploadCourseCode });
            }
          }
        })
        .catch(() => {});
    }

    res.status(201).json(resource);
  } catch (error) {
    console.error("Error creating resource:", error);
    res.status(500).json({ error: error.message || "Failed to create resource" });
  }
});

// POST /api/resources/:token/view - Log view, enforce free trial, return allowed status
router.post("/:token/view", requireAuth, async (req, res) => {
  try {
    const { token } = req.params;
    const userId = req.user.sub;

    const resource = await prisma.resource.findUnique({ where: { shareToken: token } });
    if (!resource) return res.status(404).json({ error: "Resource not found" });

    // Increment resource view count (always)
    await prisma.resource.update({
      where: { id: resource.id },
      data: { viewCount: { increment: 1 } },
    });

    // Log view record (ignore duplicates)
    prisma.resourceView.create({ data: { resourceId: resource.id, userId: userId || null } }).catch(() => {});

    // Authenticated user — check access based on premium flag
    if (userId) {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { isActivated: true, freeTrialViews: true, freeTrialLimit: true },
      });

      if (user) {
        // Non-premium resources: unlimited access for everyone
        if (!resource.isPremium) {
          return res.json({ allowed: true, unlimited: true, isPremium: false, freeTrialViews: user.freeTrialViews, freeTrialLimit: user.freeTrialLimit });
        }

        // Premium resources: only activated/paid users get access
        if (user.isActivated) {
          return res.json({ allowed: true, unlimited: true, isPremium: true, freeTrialViews: user.freeTrialViews, freeTrialLimit: user.freeTrialLimit });
        }

        // Non-activated user trying to view premium resource — blocked
        return res.json({ allowed: false, unlimited: false, isPremium: true, freeTrialViews: user.freeTrialViews, freeTrialLimit: user.freeTrialLimit });
      }
    }

    // Guest user — no access to premium, free access to non-premium
    if (!resource.isPremium) {
      return res.json({ allowed: true, unlimited: true, isPremium: false, freeTrialViews: 0, freeTrialLimit: 3 });
    }
    return res.json({ allowed: false, unlimited: false, isPremium: true, freeTrialViews: 0, freeTrialLimit: 3 });
  } catch (error) {
    console.error("Error logging view:", error);
    res.status(500).json({ error: "Failed to log view" });
  }
});

// POST /api/resources/:id/move - Move a resource into a folder (or out to loose).
// Owned resources update Resource.folderId; bookmarked resources re-point the
// caller's bookmark folder.
router.post("/:id/move", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.sub;
    const folderId = req.body.folderId || null;

    if (folderId) {
      const folder = await prisma.folder.findUnique({ where: { id: folderId }, select: { ownerId: true, deletedAt: true, visibility: true } });
      if (!folder || folder.deletedAt) return res.status(404).json({ error: "Folder not found" });
      if (folder.ownerId !== userId && folder.visibility !== "link") {
        return res.status(403).json({ error: "You can't add materials to that folder" });
      }
    }

    const resource = await prisma.resource.findUnique({ where: { id }, select: { uploadedBy: true } });
    if (!resource) return res.status(404).json({ error: "Resource not found" });

    if (resource.uploadedBy === userId) {
      await prisma.resource.update({ where: { id }, data: { folderId } });
    } else {
      const existing = await prisma.resourceBookmark.findUnique({ where: { resourceId_userId: { resourceId: id, userId } } });
      if (!existing) return res.status(403).json({ error: "Save this material to your space before moving it" });
      await prisma.resourceBookmark.update({ where: { id: existing.id }, data: { folderId } });
    }
    res.json({ success: true, folderId });
  } catch (error) {
    console.error("Error moving resource:", error);
    res.status(500).json({ error: "Failed to move resource" });
  }
});

// POST /api/resources/batch - Move or delete many resources in one request.
// Built for flaky connections: the server loops internally instead of the
// client making N sequential round trips. Per-id results come back so the
// client can report partial skips honestly.
router.post("/batch", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const { ids, action } = req.body || {};
    const folderId = req.body?.folderId || null;

    if (!Array.isArray(ids) || !ids.length || ids.length > 100) {
      return res.status(400).json({ error: "ids must be an array of 1-100 resource ids" });
    }
    if (!["move", "delete", "section"].includes(action)) {
      return res.status(400).json({ error: "action must be move, delete or section" });
    }
    const section = action === "section"
      ? (typeof req.body?.section === "string" && req.body.section.trim() ? req.body.section.trim().slice(0, 60) : null)
      : undefined;

    if (action === "move" && folderId) {
      const folder = await prisma.folder.findUnique({ where: { id: folderId }, select: { ownerId: true, deletedAt: true, visibility: true } });
      if (!folder || folder.deletedAt) return res.status(404).json({ error: "Folder not found" });
      if (folder.ownerId !== userId && folder.visibility !== "link") {
        return res.status(403).json({ error: "You can't add materials to that folder" });
      }
    }

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
    const isTeacher = user?.role === "TEACHER" || user?.role === "LECTURER";

    const resources = await prisma.resource.findMany({
      where: { id: { in: ids } },
      select: { id: true, uploadedBy: true, storagePath: true },
    });
    const byId = new Map(resources.map((r) => [r.id, r]));

    const results = {};
    for (const id of ids) {
      const resource = byId.get(id);
      if (!resource) { results[id] = "skipped"; continue; }
      try {
        if (action === "delete") {
          if (resource.uploadedBy !== userId && !isTeacher) { results[id] = "skipped"; continue; }
          if (resource.storagePath) await deleteFile(resource.storagePath);
          await prisma.resource.delete({ where: { id } });
          results[id] = "ok";
        } else if (action === "section") {
          // Sections live on the resource row itself, so they only apply to
          // files the user owns — bookmarked files stay Unsorted (their
          // section would leak into the owner's organization otherwise).
          if (resource.uploadedBy !== userId) { results[id] = "skipped"; continue; }
          await prisma.resource.update({ where: { id }, data: { section } });
          results[id] = "ok";
        } else {
          // move — mirror the single-move semantics: owners move the resource,
          // bookmarkers re-point their own bookmark
          if (resource.uploadedBy === userId) {
            await prisma.resource.update({ where: { id }, data: { folderId } });
            results[id] = "ok";
          } else {
            const existing = await prisma.resourceBookmark.findUnique({ where: { resourceId_userId: { resourceId: id, userId } } });
            if (!existing) { results[id] = "skipped"; continue; }
            await prisma.resourceBookmark.update({ where: { id: existing.id }, data: { folderId } });
            results[id] = "ok";
          }
        }
      } catch (err) {
        console.error(`Batch ${action} failed for ${id}:`, err);
        results[id] = "error";
      }
    }

    const done = Object.values(results).filter((r) => r === "ok").length;
    const skipped = Object.values(results).filter((r) => r === "skipped").length;
    res.json({ results, done, skipped });
  } catch (error) {
    console.error("Error in batch resource operation:", error);
    res.status(500).json({ error: "Batch operation failed" });
  }
});

// PATCH /api/resources/:id - Update resource (uploader or teacher/lecturer)
router.patch("/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { title, subject, description, isPremium, department, level, semester, departmentIds, mcqData, universityId, linkShared, tags, section } = req.body;

    const resource = await prisma.resource.findUnique({
      where: { id },
    });

    if (!resource) {
      return res.status(404).json({ error: "Resource not found" });
    }

    const user = await prisma.user.findUnique({ where: { id: req.user.sub }, select: { role: true } });
    const isTeacher = user?.role === "TEACHER" || user?.role === "LECTURER";

    if (resource.uploadedBy !== req.user.sub && !isTeacher) {
      return res.status(403).json({ error: "You can only edit your own resources" });
    }

    // Parse departmentIds if provided
    let parsedDeptIds = null;
    if (departmentIds) {
      if (typeof departmentIds === "string") {
        try { parsedDeptIds = JSON.parse(departmentIds); } catch { parsedDeptIds = [departmentIds]; }
      } else if (Array.isArray(departmentIds)) {
        parsedDeptIds = departmentIds;
      }
    }

    // Parse + sanitize mcqData if provided (for MCQ-type resources)
    let parsedMcqData = null;
    if (mcqData) {
      let data;
      try {
        data = typeof mcqData === "string" ? JSON.parse(mcqData) : mcqData;
      } catch {
        return res.status(400).json({ error: "Invalid MCQ data format" });
      }
      if (!Array.isArray(data) || data.length === 0) {
        return res.status(400).json({ error: "MCQ data must be a non-empty array" });
      }
      parsedMcqData = sanitizeMcqRows(data);
      if (!parsedMcqData.length) {
        return res.status(400).json({ error: "MCQ data must contain at least one valid question" });
      }
    }

    // Tags: array of short lowercase strings; also accepts a JSON string (multipart clients)
    let parsedTags = undefined;
    if (tags !== undefined) {
      let arr = tags;
      if (typeof arr === "string") { try { arr = JSON.parse(arr); } catch { arr = null; } }
      if (!Array.isArray(arr)) return res.status(400).json({ error: "tags must be an array" });
      parsedTags = arr
        .map((t) => String(t || "").trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "").slice(0, 32))
        .filter(Boolean)
        .slice(0, 12);
    }

    // Case-converge user-typed vocabulary against existing rows so filter
    // fragments merge instead of multiplying
    const canonSubject = subject ? await canonicalFieldValue("subject", subject) : undefined;
    const canonDept = department ? await canonicalFieldValue("department", department) : undefined;

    const updated = await prisma.resource.update({
      where: { id },
      data: {
        ...(title && { title }),
        ...(subject && { subject: canonSubject }),
        ...(parsedTags !== undefined && { tags: parsedTags, tagsAutoApplied: false }),
        ...(section !== undefined && { section: typeof section === "string" && section.trim() ? section.trim().slice(0, 60) : null }),
        ...(description !== undefined && { description }),
        ...(isPremium !== undefined && { isPremium: isPremium === "true" }),
        ...(department !== undefined && { department: canonDept ?? department }),
        ...(level !== undefined && { level }),
        ...(semester !== undefined && { semester }),
        ...(universityId !== undefined && { universityId: universityId || null }),
        ...(linkShared !== undefined && { linkShared: linkShared === true || linkShared === "true" }),
        ...(parsedMcqData && { mcqData: parsedMcqData }),
        ...(parsedDeptIds !== null && {
          resourceDepts: {
            deleteMany: {},
            create: parsedDeptIds.map((deptId) => ({ departmentId: deptId })),
          },
        }),
      },
      include: {
        uploader: { select: { id: true, username: true, role: true } },
        university: { select: { id: true, name: true, type: true } },
        resourceDepts: { include: { department: { select: { id: true, name: true } } } },
      },
    });

    res.json(updated);
  } catch (error) {
    console.error("Error updating resource:", error);
    res.status(500).json({ error: "Failed to update resource" });
  }
});

// DELETE /api/resources/:id - Delete resource (uploader or teacher/lecturer)
router.delete("/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;

    const resource = await prisma.resource.findUnique({
      where: { id },
    });

    if (!resource) {
      return res.status(404).json({ error: "Resource not found" });
    }

    const user = await prisma.user.findUnique({ where: { id: req.user.sub }, select: { role: true } });

    // Teachers can delete any resource (including student uploads); uploaders can delete their own
    if (resource.uploadedBy !== req.user.sub && user?.role !== "TEACHER" && user?.role !== "LECTURER") {
      return res.status(403).json({ error: "You can only delete your own resources" });
    }

    // Delete file from Supabase Storage
    if (resource.storagePath) {
      await deleteFile(resource.storagePath);
    }

    await prisma.resource.delete({ where: { id } });

    res.json({ success: true });
  } catch (error) {
    console.error("Error deleting resource:", error);
    res.status(500).json({ error: "Failed to delete resource" });
  }
});

// ============ RATINGS ============

// POST /api/resources/:id/rate - Rate a resource (1-5 stars)
router.post("/:id/rate", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { stars } = req.body;
    if (!stars || stars < 1 || stars > 5) {
      return res.status(400).json({ error: "Stars must be between 1 and 5" });
    }

    const resource = await prisma.resource.findUnique({ where: { id } });
    if (!resource) return res.status(404).json({ error: "Resource not found" });

    await prisma.resourceRating.upsert({
      where: { resourceId_userId: { resourceId: id, userId: req.user.sub } },
      create: { resourceId: id, userId: req.user.sub, stars: parseInt(stars) },
      update: { stars: parseInt(stars) },
    });

    const ratings = await prisma.resourceRating.aggregate({
      where: { resourceId: id },
      _avg: { stars: true },
      _count: { stars: true },
    });

    await prisma.resource.update({
      where: { id },
      data: {
        avgRating: ratings._avg.stars || 0,
        ratingCount: ratings._count.stars || 0,
      },
    });

    res.json({ avgRating: ratings._avg.stars || 0, ratingCount: ratings._count.stars || 0 });
  } catch (error) {
    console.error("Error rating resource:", error);
    res.status(500).json({ error: "Failed to rate resource" });
  }
});

// ============ COMMENTS ============

// GET /api/resources/:id/comments - List comments for a resource
router.get("/:id/comments", async (req, res) => {
  try {
    const { id } = req.params;
    const comments = await prisma.resourceComment.findMany({
      where: { resourceId: id },
      include: { user: { select: { id: true, username: true, fullName: true } } },
      orderBy: { createdAt: "desc" },
    });
    res.json(comments);
  } catch (error) {
    console.error("Error fetching comments:", error);
    res.status(500).json({ error: "Failed to fetch comments" });
  }
});

// POST /api/resources/:id/comments - Add a comment
router.post("/:id/comments", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { text, flagged } = req.body;
    if (!text || !text.trim()) {
      return res.status(400).json({ error: "Comment text is required" });
    }

    const resource = await prisma.resource.findUnique({ where: { id } });
    if (!resource) return res.status(404).json({ error: "Resource not found" });

    const comment = await prisma.resourceComment.create({
      data: {
        resourceId: id,
        userId: req.user.sub,
        text: text.trim(),
        flagged: flagged || false,
      },
      include: { user: { select: { id: true, username: true, fullName: true } } },
    });

    if (flagged) {
      await prisma.resource.update({
        where: { id },
        data: { flagCount: { increment: 1 } },
      });
    }

    res.status(201).json(comment);
  } catch (error) {
    console.error("Error adding comment:", error);
    res.status(500).json({ error: "Failed to add comment" });
  }
});

// POST /api/resources/:id/flag - Flag a resource as outdated/wrong
router.post("/:id/flag", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { text } = req.body;

    const resource = await prisma.resource.findUnique({ where: { id } });
    if (!resource) return res.status(404).json({ error: "Resource not found" });

    if (text && text.trim()) {
      await prisma.resourceComment.create({
        data: {
          resourceId: id,
          userId: req.user.sub,
          text: text.trim(),
          flagged: true,
        },
      });
    }

    await prisma.resource.update({
      where: { id },
      data: { flagCount: { increment: 1 } },
    });

    res.json({ success: true, flagCount: resource.flagCount + 1 });
  } catch (error) {
    console.error("Error flagging resource:", error);
    res.status(500).json({ error: "Failed to flag resource" });
  }
});

// ============ PHASE 11: SCOPED SESSION ENDPOINTS ============

// ── GET /api/resources/fsrs/due-mcqs — Due MCQ items scoped by subject or resourceIds ──
router.get("/fsrs/due-mcqs", requireAuth, async (req, res) => {
  try {
    const now = new Date();
    const { subject, resourceIds } = req.query;
    const limit = Math.max(1, Math.min(20, parseInt(req.query.limit) || 20));

    const where = {
      userId: req.user.sub,
      itemType: { in: ["mcq", "legacy_mcq"] },
      dueAt: { lte: now },
    };

    if (subject) {
      where.subject = subject;
    }

    if (resourceIds) {
      const ids = resourceIds.split(",").filter(Boolean);
      if (ids.length > 0) where.resourceId = { in: ids };
    }

    const rawItems = await prisma.pdfReviewItem.findMany({
      where,
      include: {
        resource: {
          select: {
            id: true, title: true, subject: true, shareToken: true, mcqData: true, uploadedBy: true, folderId: true,
            folder: { select: { id: true, deletedAt: true } },
            bookmarks: { where: { userId: req.user.sub }, take: 1, select: { folderId: true, folder: { select: { id: true, deletedAt: true } } } },
          },
        },
      },
      orderBy: [{ lapses: "desc" }, { dueAt: "asc" }],
      take: limit,
    });
    const scope = await loadReviewScope(req.user.sub);
    const items = rawItems.filter((i) => reviewFolderOf(i, req.user.sub, scope));

    const enriched = items.map((i) => {
      const base = {
        id: i.id,
        resourceId: i.resourceId,
        pageIndex: i.pageIndex,
        state: i.state,
        stability: i.stability,
        difficulty: i.difficulty,
        reps: i.reps,
        lapses: i.lapses,
        dueAt: i.dueAt,
        topic: i.topic,
        subject: i.subject,
        resource: i.resource,
      };
      if (i.resource?.mcqData) {
        const mcqData = typeof i.resource.mcqData === "string" ? JSON.parse(i.resource.mcqData) : i.resource.mcqData;
        if (Array.isArray(mcqData) && mcqData[i.pageIndex]) {
          base.mcq = mcqData[i.pageIndex];
        }
      }
      return base;
    }).filter((i) => i.mcq);

    res.json({ items: enriched, totalDue: enriched.length });
  } catch (error) {
    console.error("Error fetching due MCQs:", error);
    res.status(500).json({ error: "Failed to fetch due MCQs" });
  }
});

// ── GET /api/resources/fsrs/weak-topics — Ranked weak topics scoped by subject or resourceIds ──
router.get("/fsrs/weak-topics", requireAuth, async (req, res) => {
  try {
    const { subject, resourceIds } = req.query;

    const where = {
      userId: req.user.sub,
      itemType: { in: ["mcq", "legacy_mcq"] },
    };

    if (subject) {
      where.subject = subject;
    }

    if (resourceIds) {
      const ids = resourceIds.split(",").filter(Boolean);
      if (ids.length > 0) where.resourceId = { in: ids };
    }

    const rawItems = await prisma.pdfReviewItem.findMany({
      where,
      select: {
        topic: true, subject: true, lapses: true, difficulty: true, state: true, dueAt: true,
        resource: {
          select: {
            uploadedBy: true, folderId: true,
            folder: { select: { id: true, deletedAt: true } },
            bookmarks: { where: { userId: req.user.sub }, take: 1, select: { folderId: true, folder: { select: { id: true, deletedAt: true } } } },
          },
        },
      },
    });
    const scope = await loadReviewScope(req.user.sub);
    const items = rawItems.filter((i) => reviewFolderOf(i, req.user.sub, scope));

    // Group by topic
    const topicMap = {};
    for (const i of items) {
      const key = i.topic || i.subject || "General";
      if (!topicMap[key]) {
        topicMap[key] = { topic: key, dueCount: 0, totalItems: 0, sumDifficulty: 0, sumLapses: 0 };
      }
      const t = topicMap[key];
      t.totalItems++;
      t.sumDifficulty += i.difficulty || 0;
      t.sumLapses += i.lapses || 0;
      if (new Date(i.dueAt) <= new Date()) t.dueCount++;
    }

    const ranked = Object.values(topicMap).map((t) => ({
      topic: t.topic,
      dueCount: t.dueCount,
      avgDifficulty: t.totalItems > 0 ? Math.round((t.sumDifficulty / t.totalItems) * 100) / 100 : 0,
      lapseRate: t.totalItems > 0 ? Math.round((t.sumLapses / t.totalItems) * 100) / 100 : 0,
    })).sort((a, b) => (b.dueCount + b.lapseRate * 2) - (a.dueCount + a.lapseRate * 2));

    res.json({ topics: ranked.slice(0, 15) });
  } catch (error) {
    console.error("Error fetching weak topics:", error);
    res.status(500).json({ error: "Failed to fetch weak topics" });
  }
});

// ── POST /api/resources/folders/:folderId/quiz-attempts — Combined folder-wide quiz attempt ──
router.post("/folders/:folderId/quiz-attempts", requireAuth, async (req, res) => {
  try {
    const { folderId } = req.params;
    const { score, total, details, mode } = req.body;

    if (score === undefined || total === undefined) {
      return res.status(400).json({ error: "score and total are required" });
    }

    const folder = await prisma.folder.findUnique({ where: { id: folderId } });
    if (!folder) return res.status(404).json({ error: "Folder not found" });

    const attemptMode = mode === "exam" ? "exam" : "practice";

    // Check if this is the user's first folder attempt
    const existingAttempts = await prisma.folderQuizAttempt.findMany({
      where: { folderId, userId: req.user.sub },
      select: { id: true },
    });
    const isFirstAttempt = existingAttempts.length === 0;
    // Award XP on every attempt (10 XP per correct) so users can always farm XP by practicing
    const xpAwarded = score * 10;

    const attempt = await prisma.folderQuizAttempt.create({
      data: { folderId, userId: req.user.sub, score, total, xpAwarded, mode: attemptMode, details: details || null },
    });

    // Update FSRS for each question in details
    if (details && Array.isArray(details)) {
      const now = new Date();
      for (const d of details) {
        if (!d.resourceId) continue;
        const grade = d.correct ? (d.timeSpentMs && d.timeSpentMs < 5000 ? 4 : 3) : 1;

        const existing = await prisma.pdfReviewItem.findUnique({
          where: {
            userId_resourceId_itemType_pageIndex_flashcardId: {
              userId: req.user.sub,
              resourceId: d.resourceId,
              itemType: "mcq",
              pageIndex: d.questionIndex,
              flashcardId: "none",
            },
          },
        }).catch(() => null);

        const card = existing
          ? { state: existing.state, stability: existing.stability, difficulty: existing.difficulty, reps: existing.reps, lapses: existing.lapses, lastReviewAt: existing.lastReviewAt }
          : fsrsNewCard();

        const result = fsrsRate(card, grade, now);

        await prisma.pdfReviewItem.upsert({
          where: {
            userId_resourceId_itemType_pageIndex_flashcardId: {
              userId: req.user.sub,
              resourceId: d.resourceId,
              itemType: "mcq",
              pageIndex: d.questionIndex,
              flashcardId: "none",
            },
          },
          create: {
            userId: req.user.sub,
            resourceId: d.resourceId,
            itemType: "mcq",
            pageIndex: d.questionIndex,
            flashcardId: "none",
            state: result.state,
            stability: result.stability,
            difficulty: result.difficulty,
            reps: result.reps,
            lapses: result.lapses,
            lastReviewAt: result.lastReviewAt,
            nextReviewAt: result.nextReviewDate,
            dueAt: result.nextReviewDate,
          },
          update: {
            state: result.state,
            stability: result.stability,
            difficulty: result.difficulty,
            reps: result.reps,
            lapses: result.lapses,
            lastReviewAt: result.lastReviewAt,
            nextReviewAt: result.nextReviewDate,
            dueAt: result.nextReviewDate,
          },
        }).catch(() => {});
      }
    }

    // Update streak
    const streakInfo = await updateUniversalStreak(req.user.sub, prisma);

    // Award XP
    if (xpAwarded > 0) {
      await prisma.user.update({
        where: { id: req.user.sub },
        data: { totalXp: { increment: xpAwarded } },
      });
      await prisma.userProgress.upsert({
        where: { userId: req.user.sub },
        create: { userId: req.user.sub, xp: xpAwarded },
        update: { xp: { increment: xpAwarded } },
      }).catch(() => {});
      addLeagueXP(req.user.sub, xpAwarded, { source: "quiz", dedupeKey: `folderquiz:${attempt.id}` }).catch(() => {});
    }

    res.json({
      xpAwarded,
      streak: streakInfo.streak,
      longestStreak: streakInfo.longestStreak,
      streakIsNewDay: streakInfo.isNewDay,
    });
  } catch (error) {
    console.error("Error saving folder quiz attempt:", error);
    res.status(500).json({ error: "Failed to save folder quiz attempt" });
  }
});

// ============ FSRS PAGE REVIEW QUESTIONS (AI-generated) ============

// Subject-specific prompt templates
const SUBJECT_PROMPTS = {
  medical: "You are an expert medical educator creating review questions for medical, nursing, and health sciences students.",
  engineering: "You are an expert engineering educator creating review questions for engineering and technology students.",
  science: "You are an expert science educator creating review questions for biology, chemistry, and physics students.",
  humanities: "You are an expert humanities educator creating review questions for arts, history, and social science students.",
  business: "You are an expert business educator creating review questions for business, economics, and management students.",
  general: "You are an expert educator creating review questions for university students.",
};

function getSubjectPrompt(subject) {
  const s = (subject || "").toLowerCase();
  if (s.includes("med") || s.includes("nurs") || s.includes("health") || s.includes("anatomy") || s.includes("physio") || s.includes("pharm") || s.includes("bio") || s.includes("patho")) return SUBJECT_PROMPTS.medical;
  if (s.includes("engin") || s.includes("tech") || s.includes("computer") || s.includes("program")) return SUBJECT_PROMPTS.engineering;
  if (s.includes("chem") || s.includes("physic") || s.includes("math") || s.includes("stat")) return SUBJECT_PROMPTS.science;
  if (s.includes("hist") || s.includes("art") || s.includes("philo") || s.includes("socio") || s.includes("polit")) return SUBJECT_PROMPTS.humanities;
  if (s.includes("econ") || s.includes("busin") || s.includes("manag") || s.includes("market") || s.includes("financ") || s.includes("account")) return SUBJECT_PROMPTS.business;
  return SUBJECT_PROMPTS.general;
}

// ── POST /api/resources/fsrs/page-questions/generate ──
// Generate AI questions (MCQ + short-answer) for pages with real text.
// Accepts { resourceId, pages: [{ pageIndex, text }], subject? }
// Skips pages that already have questions (supports lazy/incremental generation).
router.post("/fsrs/page-questions/generate", requireAuth, aiRateLimit, async (req, res) => {
  try {
    const { resourceId, pages, subject } = req.body;
    if (!resourceId || !pages || !Array.isArray(pages) || pages.length === 0) {
      return res.status(400).json({ error: "resourceId and pages array are required" });
    }

    const resource = await prisma.resource.findUnique({ where: { id: resourceId } });
    if (!resource) return res.status(404).json({ error: "Resource not found" });

    // Filter out pages that already have questions
    const existingPageIndices = new Set(
      (await prisma.pageReviewQuestion.findMany({
        where: { resourceId },
        select: { pageIndex: true },
        distinct: ["pageIndex"],
      })).map(r => r.pageIndex)
    );

    const newPages = pages.filter(p => !existingPageIndices.has(p.pageIndex));
    if (newPages.length === 0) {
      return res.json({ generated: false, message: "All pages already have questions", skippedCount: pages.length });
    }

    const pagesToProcess = newPages.slice(0, 50); // Cap at 50 new pages for cost control
    let totalGenerated = 0;
    const failedPages = [];
    const subjectRole = getSubjectPrompt(subject || resource.subject || "");

    // Process pages in batches of 3, with retry (2 attempts per batch)
    for (let i = 0; i < pagesToProcess.length; i += 3) {
      const batch = pagesToProcess.slice(i, i + 3);
      let batchSuccess = false;
      let batchError = null;

      for (let attempt = 0; attempt < 2 && !batchSuccess; attempt++) {
        const prompt = `${subjectRole} For each page below, generate exactly 5 questions — 3 multiple-choice (MCQ) and 2 short-answer — based ONLY on the provided page text.

FORMAT — return as a JSON object with page numbers as keys:
{
  "PAGE_INDEX": [
    {"type": "mcq", "question": "...", "options": {"A": "...", "B": "...", "C": "...", "D": "..."}, "correct": "A", "explanation": "..."},
    {"type": "mcq", "question": "...", "options": {"A": "...", "B": "...", "C": "...", "D": "..."}, "correct": "B", "explanation": "..."},
    {"type": "mcq", "question": "...", "options": {"A": "...", "B": "...", "C": "...", "D": "..."}, "correct": "C", "explanation": "..."},
    {"type": "short_answer", "question": "...", "modelAnswer": "...", "explanation": "..."},
    {"type": "short_answer", "question": "...", "modelAnswer": "...", "explanation": "..."}
  ]
}

Rules:
- MCQs must have exactly 4 options (A, B, C, D) with one clearly correct answer
- Questions must be based on the actual page text provided — do NOT invent unrelated content
- Test understanding and application, not just recall
- Short-answer questions should require 1-3 sentence responses
- Include brief explanations for all questions
- Return ONLY the JSON object, no markdown or extra text

PAGES:
${batch.map(p => `--- PAGE ${p.pageIndex} ---\n${(p.text || "").slice(0, 4000)}`).join("\n\n")}`;

        try {
          const aiRes = await fetch(`${process.env.API_BASE || "http://localhost:4000"}/ai-proxy/generate-multimodal`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: req.headers.authorization || "" },
            body: JSON.stringify({
              prompt,
              provider: "openrouter",
              model: "z-ai/glm-5.3-flash",
            }),
          });

          if (!aiRes || !aiRes.ok) {
            batchError = `AI request failed: ${aiRes ? aiRes.status : "no response"}`;
            if (attempt === 0) await new Promise(r => setTimeout(r, 1500));
            continue;
          }

          const aiData = await aiRes.json();
          const rawText = aiData.text || "";
          let pageQuestions;
          try {
            const jsonMatch = rawText.match(/\{[\s\S]*\}/);
            pageQuestions = JSON.parse(jsonMatch ? jsonMatch[0] : rawText);
          } catch {
            batchError = "Failed to parse AI response as JSON";
            if (attempt === 0) await new Promise(r => setTimeout(r, 1500));
            continue;
          }

          batchSuccess = true;
          for (const [pageStr, questions] of Object.entries(pageQuestions)) {
            const pageIndex = parseInt(pageStr, 10);
            if (isNaN(pageIndex) || !Array.isArray(questions)) continue;

            for (let qi = 0; qi < questions.length; qi++) {
              const q = questions[qi];
              const isMcq = q.type === "mcq";
              await prisma.pageReviewQuestion.create({
                data: {
                  resourceId,
                  pageIndex,
                  questionType: isMcq ? "mcq" : "short_answer",
                  question: q.question || "",
                  options: isMcq && q.options ? q.options : null,
                  correctAnswer: isMcq ? (q.correct || null) : (q.modelAnswer || null),
                  explanation: q.explanation || null,
                  order: qi,
                },
              }).catch(() => {});
              totalGenerated++;
            }
          }
        } catch (err) {
          batchError = err.message || "Unknown error";
          if (attempt === 0) await new Promise(r => setTimeout(r, 1500));
        }
      }

      if (!batchSuccess) {
        for (const p of batch) failedPages.push({ pageIndex: p.pageIndex, error: batchError });
      }
    }

    res.json({
      generated: true,
      pageCount: pagesToProcess.length,
      questionCount: totalGenerated,
      skippedCount: pages.length - pagesToProcess.length,
      failedPages: failedPages.length > 0 ? failedPages : undefined,
      allSuccess: failedPages.length === 0,
    });
  } catch (error) {
    console.error("Error generating page questions:", error);
    res.status(500).json({ error: "Failed to generate page questions" });
  }
});

// ── DELETE /api/resources/fsrs/page-questions/:resourceId ──
// Delete all questions for a resource, or for a specific page (?pageIndex=N)
router.delete("/fsrs/page-questions/:resourceId", requireAuth, async (req, res) => {
  try {
    const { resourceId } = req.params;
    const pageIndex = req.query.pageIndex ? parseInt(req.query.pageIndex, 10) : null;

    const resource = await prisma.resource.findUnique({ where: { id: resourceId } });
    if (!resource) return res.status(404).json({ error: "Resource not found" });

    // Only the uploader can regenerate questions
    if (resource.uploadedBy !== req.user.sub) {
      return res.status(403).json({ error: "Only the resource owner can regenerate questions" });
    }

    const where = pageIndex != null && !isNaN(pageIndex)
      ? { resourceId, pageIndex }
      : { resourceId };

    const { count } = await prisma.pageReviewQuestion.deleteMany({ where });
    res.json({ deleted: true, count, resourceId, pageIndex });
  } catch (error) {
    console.error("Error deleting page questions:", error);
    res.status(500).json({ error: "Failed to delete page questions" });
  }
});

// ── GET /api/resources/fsrs/page-questions/:resourceId/:pageIndex ──
router.get("/fsrs/page-questions/:resourceId/:pageIndex", requireAuth, async (req, res) => {
  try {
    const { resourceId, pageIndex } = req.params;
    const pageNum = parseInt(pageIndex, 10);
    if (isNaN(pageNum)) return res.status(400).json({ error: "Invalid pageIndex" });

    const questions = await prisma.pageReviewQuestion.findMany({
      where: { resourceId, pageIndex: pageNum },
      orderBy: { order: "asc" },
    });

    res.json({ questions, pageIndex: pageNum, resourceId });
  } catch (error) {
    console.error("Error fetching page questions:", error);
    res.status(500).json({ error: "Failed to fetch page questions" });
  }
});

export default router;
