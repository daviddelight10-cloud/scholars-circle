// Content-aware material retrieval for the Scholar agent.
//
// Every other search in the app is metadata-only (title/subject/code contains)
// — a document named "document(3).pdf" is invisible no matter what it teaches.
// This blends three signals so materials surface by what they CONTAIN:
//
//   1. metadata score   — title/courseCode/subject/tags (proven /tutor weights)
//   2. content FTS      — Postgres tsvector over persisted extracted text,
//                         with ts_headline snippets as the visible proof
//   3. question scan    — term hits inside mcq/flashcard JSON of the user's
//                         own + bookmarked decks (their content IS the deck)
//
// Visibility mirrors GET /api/resources: own everything, others' approved +
// link-shared, exams never leak, arena artifacts excluded. Premium-gated
// materials are invisible to non-premium viewers — the paywall is not a
// search result away from bypassing.

import { prisma } from "../db.js";
import { isPremiumUser } from "./social.js";
import { indexResourceText, ensureUserIndexed } from "./documentTextIndex.js";

const QUERY_STOPWORDS = new Set([
  "the", "and", "for", "are", "was", "were", "what", "when", "where", "which", "who", "whom", "why", "how",
  "explain", "tell", "show", "give", "find", "get", "use", "using", "about", "with", "from",
  "this", "that", "these", "those", "your", "yours", "mine", "our", "ours", "their", "its",
  "please", "help", "want", "need", "know", "does", "did", "can", "could", "would", "should",
  "into", "onto", "between", "under", "over", "again", "once", "here", "there", "material", "materials",
  "notes", "note", "pdf", "pdfs", "document", "documents", "doc", "docs", "me", "my", "have", "has",
]);

export function queryTerms(query, cap = 8) {
  return String(query || "").toLowerCase().split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !QUERY_STOPWORDS.has(w))
    .slice(0, cap);
}

// Metadata relevance — same weights as the /tutor endpoint's proven scorer.
function metaScore(r, words) {
  const title = (r.title || "").toLowerCase();
  const subject = (r.subject || "").toLowerCase();
  const code = (r.courseCode || "").toLowerCase();
  const tags = (r.tags || []).map((t) => String(t).toLowerCase());
  let score = 0;
  let titleHits = 0;
  for (const w of words) {
    if (code && code.includes(w)) score += 4;
    if (title.includes(w)) { score += 3; titleHits++; }
    if (subject && subject.includes(w)) score += 2;
    if (tags.some((t) => t === w || t.includes(w))) score += 2;
  }
  if (titleHits >= 2) score += 2;
  return score;
}

// Term hits inside a deck's question/flashcard JSON — the deck's content.
function questionScanScore(r, words) {
  const data = r.mcqData || r.flashcardData;
  if (!data) return { score: 0, snippet: null };
  let text;
  try {
    const arr = Array.isArray(data) ? data : data.questions || data.cards || [];
    text = arr.map((q) => `${q.question || q.q || q.front || ""} ${(q.options || []).join(" ")} ${q.explanation || q.back || q.answer || ""}`).join("\n").toLowerCase();
  } catch { return { score: 0, snippet: null }; }
  if (!text) return { score: 0, snippet: null };
  let hits = 0;
  let snippet = null;
  for (const w of words) {
    const idx = text.indexOf(w);
    if (idx >= 0) {
      hits++;
      if (!snippet) {
        const start = Math.max(0, idx - 40);
        snippet = (start > 0 ? "…" : "") + text.slice(start, idx + w.length + 60).replace(/\s+/g, " ").trim() + "…";
      }
    }
  }
  return { score: Math.min(6, hits * 2), snippet };
}

export const VISIBILITY_AND = (userId) => ({
  AND: [
    {
      OR: [
        { uploadedBy: userId },
        { AND: [{ status: "approved" }, { linkShared: true }] },
      ],
    },
    { NOT: { contentType: "exam", uploadedBy: { not: userId } } },
    { NOT: { tags: { has: "arena-daily" } } },
  ],
});

const CARD_SELECT = {
  id: true, shareToken: true, title: true, subject: true, courseCode: true,
  contentType: true, tags: true, isPremium: true, uploadedBy: true,
  mcqData: true, flashcardData: true, createdAt: true,
  folder: { select: { name: true } },
  uploader: { select: { username: true, fullName: true } },
};

function toCard(r, { viewerId, snippet, score }) {
  const questions = Array.isArray(r.mcqData) ? r.mcqData.length
    : Array.isArray(r.flashcardData) ? r.flashcardData.length : 0;
  return {
    id: r.id,
    shareToken: r.shareToken,
    title: r.title,
    subject: r.subject || null,
    courseCode: r.courseCode || null,
    contentType: r.contentType,
    questionCount: questions || null,
    tags: Array.isArray(r.tags) ? r.tags : [],
    folderName: r.folder?.name || null,
    mine: r.uploadedBy === viewerId,
    ownerName: r.uploader?.fullName || r.uploader?.username || null,
    isPremium: !!r.isPremium,
    matchSnippet: snippet || null,
    score,
  };
}

/**
 * Blended content-aware search. Returns ranked card payloads for the agent
 * (and directly renderable by the client).
 *   scope: "all" | "mine" | "community"
 */
export async function searchMaterials(userId, query, { scope = "all", limit = 6 } = {}) {
  const words = queryTerms(query);
  if (!words.length) return { results: [], indexed: false };
  // Past-question-flavoured hunts ("past questions on X", "BIO211 PQ") —
  // tagged papers are what the student actually means.
  const pqHunt = /past|\bpq\b|\bpyq\b|\bexam/i.test(String(query || ""));

  const viewer = await prisma.user.findUnique({
    where: { id: userId },
    select: { role: true, isActivated: true, activationExpiry: true },
  });
  const viewerPremium = isPremiumUser(viewer);

  // Lazy coverage growth — fire-and-forget, never blocks the search.
  ensureUserIndexed(userId, 6);

  // ── Channel 2: content FTS (raw — Prisma can't express tsvector queries) ──
  // OR semantics for recall; ts_rank still favors multi-term coverage. Terms
  // are alphanumeric-only by queryTerms, so tsquery syntax is safe.
  const tsqueryStr = words.join(" | ");
  // Phrase awareness — "brachial plexus injury" as adjacent terms must crush
  // documents that merely scatter the words pages apart. phraseto_tsquery
  // builds a <-> (followed-by) query; stopword-only input safely ranks 0.
  const phraseStr = words.join(" ");
  let ftsRows = [];
  try {
    ftsRows = await prisma.$queryRaw`
      SELECT "resourceId",
             ts_rank(to_tsvector('english', text), to_tsquery('english', ${tsqueryStr})) AS rank,
             ts_rank(to_tsvector('english', text), phraseto_tsquery('english', ${phraseStr})) AS prank,
             ts_headline('english', text, to_tsquery('english', ${tsqueryStr}),
               'MaxWords=18, MinWords=8, MaxFragments=1, FragmentDelimiter=" … "') AS snippet
      FROM "ResourceTextContent"
      WHERE status = 'ready'
        AND to_tsvector('english', text) @@ to_tsquery('english', ${tsqueryStr})
      ORDER BY rank DESC
      LIMIT 40
    `;
  } catch (err) {
    // Table/index may not exist yet on a fresh deploy — degrade to metadata.
    console.warn("[scholarRetrieval] FTS query failed:", err.message);
  }
  const ftsById = new Map(ftsRows.map((r) => [r.resourceId, r]));

  // ── Channel 1+3: metadata candidates (+ owned/bookmarked decks for scan) ──
  const visibility = VISIBILITY_AND(userId);
  const scopeFilter = scope === "mine" ? { uploadedBy: userId }
    : scope === "community" ? { uploadedBy: { not: userId } } : {};

  const [metaCandidates, ftsCandidates, deckCandidates] = await Promise.all([
    prisma.resource.findMany({
      where: {
        ...visibility,
        ...scopeFilter,
        OR: [
          ...words.map((w) => ({ title: { contains: w, mode: "insensitive" } })),
          ...words.map((w) => ({ subject: { contains: w, mode: "insensitive" } })),
          ...words.map((w) => ({ courseCode: { contains: w, mode: "insensitive" } })),
          ...words.map((w) => ({ tags: { has: w } })),
          ...words.map((w) => ({ description: { contains: w, mode: "insensitive" } })),
        ],
      },
      select: CARD_SELECT,
      orderBy: { createdAt: "desc" },
      take: 60,
    }),
    ftsRows.length
      ? prisma.resource.findMany({
          where: { ...visibility, ...scopeFilter, id: { in: ftsRows.map((r) => r.resourceId) } },
          select: CARD_SELECT,
        })
      : Promise.resolve([]),
    // Quiz decks are deliberately EXCLUDED — search surfaces documents
    // only. "Quiz me from my deck" flows resolve decks by title through
    // read_document instead of content search.
    Promise.resolve([]),
  ]);

  // Merge candidates by id
  const byId = new Map();
  for (const r of [...metaCandidates, ...ftsCandidates, ...deckCandidates]) {
    if (["mcq", "flashcard_deck"].includes(r.contentType)) continue; // documents only
    if (!byId.has(r.id)) byId.set(r.id, r);
  }

  const results = [];
  for (const r of byId.values()) {
    // Premium gate — free viewers don't see premium materials they don't own.
    if (r.isPremium && !viewerPremium && r.uploadedBy !== userId) continue;
    if (scope === "mine" && r.uploadedBy !== userId) continue;
    if (scope === "community" && r.uploadedBy === userId) continue;

    const meta = metaScore(r, words);
    const fts = ftsById.get(r.id);
    const ftsScore = fts ? Math.min(10, Number(fts.rank) * 40) : 0;
    // Phrase boost — adjacent-term matches are worth far more than scattered.
    const phraseScore = fts ? Math.min(12, Number(fts.prank || 0) * 300) : 0;
    const isDeck = ["mcq", "flashcard_deck"].includes(r.contentType);
    const scan = isDeck ? questionScanScore(r, words) : { score: 0, snippet: null };

    let score = meta + ftsScore + phraseScore + scan.score;
    // Coverage-ratio re-ranking — a document matching most of the query's
    // meaningful terms must crush single-word noise. Count distinct metadata
    // term hits; FTS presence counts as coverage evidence too.
    if (words.length > 1) {
      const hay = `${(r.title || "").toLowerCase()} ${(r.subject || "").toLowerCase()} ${(r.courseCode || "").toLowerCase()}`;
      const covered = words.filter((w) => hay.includes(w)).length + (fts ? 1 : 0);
      const ratio = Math.min(1, covered / words.length);
      if (ratio >= 0.75) score *= 1.5;
      else if (ratio <= 0.25 && !fts) score *= 0.5;
    }
    // Tagged past papers win past-question hunts — a random document that
    // merely mentions the topic must never outrank the real paper.
    if (pqHunt && (r.tags || []).some((t) => t === "past-question" || t === "exam")) score += 6;
    if (score < 3) continue; // noise floor — single weak hits don't surface

    // Ownership boost: personal materials win ties — "my materials" intent.
    if (r.uploadedBy === userId) score *= 1.4;

    const snippet = fts?.snippet
      ? String(fts.snippet).replace(/\s+/g, " ").trim()
      : scan.snippet;

    results.push(toCard(r, { viewerId: userId, snippet, score: Math.round(score * 10) / 10 }));
  }

  results.sort((a, b) => b.score - a.score);
  return { results: results.slice(0, limit), indexed: ftsRows.length > 0 };
}

/**
 * The user's space: folders with document counts and the most recent titles.
 * Compact — this goes into an LLM context, not a UI.
 */
export async function listMySpace(userId) {
  const [folders, looseCount, recentLoose] = await Promise.all([
    prisma.folder.findMany({
      where: { ownerId: userId, deletedAt: null },
      select: {
        id: true, name: true, courseCode: true, level: true, semester: true,
        _count: { select: { resources: true } },
        resources: {
          select: { title: true, contentType: true },
          orderBy: { createdAt: "desc" },
          take: 4,
        },
      },
      orderBy: { updatedAt: "desc" },
      take: 30,
    }),
    prisma.resource.count({ where: { uploadedBy: userId, folderId: null } }),
    prisma.resource.findMany({
      where: { uploadedBy: userId, folderId: null },
      select: { title: true, contentType: true },
      orderBy: { createdAt: "desc" },
      take: 4,
    }),
  ]);
  return {
    folders: folders.map((f) => ({
      name: f.name,
      courseCode: f.courseCode || null,
      level: f.level || null,
      semester: f.semester || null,
      documentCount: f._count.resources,
      recentDocuments: f.resources.map((r) => r.title),
    })),
    looseDocuments: looseCount,
    recentLoose: recentLoose.map((r) => r.title),
  };
}

/**
 * Documents inside one of the user's folders (fuzzy name match).
 */
export async function listFolderDocuments(userId, folderName) {
  const folder = await prisma.folder.findFirst({
    where: {
      ownerId: userId,
      deletedAt: null,
      OR: [
        { name: { equals: folderName, mode: "insensitive" } },
        { name: { contains: folderName, mode: "insensitive" } },
        { courseCode: { equals: folderName, mode: "insensitive" } },
      ],
    },
    select: { id: true, name: true, courseCode: true },
  });
  if (!folder) return { error: `No folder matching "${folderName}" in your space`, documents: [] };
  const docs = await prisma.resource.findMany({
    where: { folderId: folder.id, contentType: { notIn: ["exam"] } },
    select: {
      id: true, title: true, contentType: true, subject: true, createdAt: true,
      mcqData: true, flashcardData: true, textContent: { select: { status: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 60,
  });
  return {
    folderName: folder.name,
    courseCode: folder.courseCode || null,
    documents: docs.map((d) => ({
      id: d.id,
      title: d.title,
      contentType: d.contentType,
      subject: d.subject || null,
      questionCount: Array.isArray(d.mcqData) ? d.mcqData.length : Array.isArray(d.flashcardData) ? d.flashcardData.length : null,
      hasTextIndex: !!d.textContent,
      addedAt: d.createdAt,
    })),
  };
}

/**
 * Resolve a document reference (title fragment or id) within the user's
 * visible set and return its extracted text — query-relevant chunks when a
 * query is given. On-demand indexes when missing. Premium-gated for free users.
 */
export async function readDocumentText(userId, ref, query, { maxChars = 4500 } = {}) {
  const viewer = await prisma.user.findUnique({
    where: { id: userId },
    select: { role: true, isActivated: true, activationExpiry: true },
  });
  const viewerPremium = isPremiumUser(viewer);

  // Resolve: exact id, then best title match inside visible materials.
  let resource = null;
  if (/^c[a-z0-9]{20,}$/i.test(ref) || ref.length > 25) {
    resource = await prisma.resource.findUnique({
      where: { id: ref },
      select: { id: true, title: true, contentType: true, uploadedBy: true, isPremium: true, fileUrl: true, status: true, linkShared: true, mcqData: true, flashcardData: true },
    }).catch(() => null);
  }
  if (!resource) {
    const words = queryTerms(ref, 5);
    if (!words.length) return { error: "Tell me which document — a title or part of it." };
    const candidates = await prisma.resource.findMany({
      where: {
        ...VISIBILITY_AND(userId),
        OR: words.map((w) => ({ title: { contains: w, mode: "insensitive" } })),
      },
      select: { id: true, title: true, contentType: true, uploadedBy: true, isPremium: true, fileUrl: true, status: true, linkShared: true, mcqData: true, flashcardData: true },
      orderBy: { createdAt: "desc" },
      take: 8,
    });
    if (!candidates.length) return { error: `No document matching "${ref}" in your visible materials.` };
    // Own docs win; otherwise most words matched wins.
    const ranked = candidates
      .map((r) => ({ r, s: metaScore(r, words) + (r.uploadedBy === userId ? 5 : 0) }))
      .sort((a, b) => b.s - a.s);
    resource = ranked[0].r;
  }

  // Visibility check for direct-id resolution.
  const visible = resource.uploadedBy === userId || (resource.status === "approved" && resource.linkShared);
  if (!visible) return { error: "That document isn't visible to you." };
  if (resource.isPremium && !viewerPremium && resource.uploadedBy !== userId) {
    return { error: `"${resource.title}" is a premium material — upgrade to read it.` };
  }

  // Deck-type documents: their content is the question JSON itself.
  if (["mcq", "flashcard_deck"].includes(resource.contentType)) {
    const data = resource.mcqData || resource.flashcardData;
    const arr = Array.isArray(data) ? data : [];
    if (!arr.length) return { title: resource.title, error: "This deck has no questions stored." };
    const sample = arr.slice(0, 25).map((q, i) => ({
      n: i + 1,
      question: q.question || q.q || q.front || "",
      options: q.options || undefined,
      answer: q.answer ?? q.back ?? undefined,
      explanation: q.explanation || undefined,
    }));
    return {
      resourceId: resource.id,
      title: resource.title,
      contentType: resource.contentType,
      totalQuestions: arr.length,
      questions: sample,
      note: arr.length > 25 ? `Showing 25 of ${arr.length} questions.` : undefined,
    };
  }

  // Text documents: use the persisted index, extracting on demand if missing.
  let row = await prisma.resourceTextContent.findUnique({ where: { resourceId: resource.id } }).catch(() => null);
  if (!row) {
    row = await indexResourceText(resource.id);
  }
  if (!row || row.status === "failed") return { resourceId: resource.id, title: resource.title, error: "Couldn't extract this document's text." };
  if (row.status === "empty" || !row.text) {
    return { title: resource.title, error: "This document is a scan or image-only — there's no readable text layer for me to use." };
  }

  // Query-relevant slicing: windows around the densest term coverage,
  // otherwise the document's opening.
  const text = row.text;
  const words = queryTerms(query || "", 6);
  if (!words.length) {
    return { resourceId: resource.id, title: resource.title, contentType: resource.contentType, excerpt: text.slice(0, maxChars), truncated: text.length > maxChars };
  }
  const lower = text.toLowerCase();
  const windows = [];
  const used = [];
  for (const w of words) {
    let idx = lower.indexOf(w);
    let guard = 0;
    while (idx >= 0 && guard < 10) {
      const start = Math.max(0, idx - 500);
      if (!used.some((u) => Math.abs(u - start) < 700)) {
        used.push(start);
        windows.push({ start, hits: 1, text: text.slice(start, Math.min(text.length, start + 1400)) });
        break;
      }
      idx = lower.indexOf(w, idx + w.length);
      guard++;
    }
    if (windows.length >= 3) break;
  }
  if (!windows.length) {
    return { resourceId: resource.id, title: resource.title, contentType: resource.contentType, excerpt: text.slice(0, maxChars), truncated: text.length > maxChars, note: "No direct hits for the query terms — this is the document opening." };
  }
  windows.sort((a, b) => a.start - b.start);
  const excerpt = windows.slice(0, 3).map((w) => w.text).join("\n\n[…]\n\n").slice(0, maxChars);
  return { resourceId: resource.id, title: resource.title, contentType: resource.contentType, excerpt, truncated: text.length > maxChars, matchedTerms: words };
}

/**
 * Live study state for personalization — due cards, streak, league race,
 * upcoming exams. Compact, one DB round where possible.
 */
export async function getStudyStatus(userId) {
  const now = new Date();
  const [progress, dueCount, league, examPrefs, cohortAhead] = await Promise.all([
    prisma.userProgress.findUnique({ where: { userId }, select: { xp: true, streak: true } }).catch(() => null),
    prisma.pdfReviewItem.count({ where: { userId, dueAt: { lte: now } } }).catch(() => 0),
    prisma.userLeague.findUnique({ where: { userId }, select: { tier: true, weeklyXP: true, cohort: true } }).catch(() => null),
    prisma.userCoursePref.findMany({
      where: { userId, examDate: { gte: now } },
      select: { courseCode: true, examDate: true },
      orderBy: { examDate: "asc" },
      take: 3,
    }).catch(() => []),
    leagueAheadCount(userId).catch(() => null),
  ]);

  let leagueLine = null;
  if (league) {
    leagueLine = {
      tier: league.tier,
      weeklyXP: league.weeklyXP,
      rankInCohort: cohortAhead != null ? cohortAhead + 1 : null,
    };
  }
  return {
    totalXP: progress?.xp || 0,
    streakDays: progress?.streak || 0,
    flashcardsDue: dueCount,
    league: leagueLine,
    weakTopics: await getWeakTopics(userId),
    upcomingExams: examPrefs.map((e) => ({
      courseCode: e.courseCode,
      inDays: Math.max(0, Math.ceil((new Date(e.examDate) - now) / 86400000)),
    })),
  };
}

async function leagueAheadCount(userId) {
  const me = await prisma.userLeague.findUnique({ where: { userId }, select: { tier: true, weeklyXP: true, cohort: true, weekStart: true } });
  if (!me || me.cohort == null) return null;
  return prisma.userLeague.count({
    where: { tier: me.tier, cohort: me.cohort, weekStart: me.weekStart, weeklyXP: { gt: me.weeklyXP } },
  });
}

/**
 * Topics the student keeps missing — lapses on spaced-repetition items grouped
 * by topic, plus the lowest-mastery subjects with enough attempts to mean
 * something. Feeds both the agent's context and its proactive drills.
 */
export async function getWeakTopics(userId, limit = 5) {
  const out = [];
  try {
    const rows = await prisma.pdfReviewItem.groupBy({
      by: ["topic", "subject"],
      where: { userId, lapses: { gt: 0 }, topic: { not: null } },
      _sum: { lapses: true },
      _count: { _all: true },
      orderBy: { _sum: { lapses: "desc" } },
      take: limit,
    });
    for (const r of rows) out.push({ topic: r.topic, subject: r.subject || null, misses: r._sum.lapses || 0, items: r._count._all });
  } catch {}
  try {
    const mastery = await prisma.subjectMastery.findMany({
      where: { userId, totalQuestions: { gte: 5 } },
      orderBy: { masteryPct: "asc" },
      take: 3,
      select: { masteryPct: true, totalQuestions: true, subject: { select: { label: true } } },
    });
    for (const m of mastery) {
      if (m.masteryPct < 70) out.push({ topic: m.subject?.label, subject: m.subject?.label, masteryPct: Math.round(m.masteryPct), attempts: m.totalQuestions });
    }
  } catch {}
  return out.slice(0, limit);
}

/** Profile line for the system prompt — program, level, institution. */
export async function getProfileLine(userId) {
  const p = await prisma.userProfile.findUnique({
    where: { userId },
    select: { discipline: true, level: true, programme: true, department: true, institution: true, schoolName: true, university: { select: { name: true } }, goals: true, learningStyle: true, targetGrade: true },
  }).catch(() => null);
  if (!p) return "";
  const bits = [
    p.programme || p.department || p.discipline,
    p.level ? `level ${p.level}` : null,
    p.university?.name || p.institution || p.schoolName,
  ].filter(Boolean);
  const extra = [
    p.learningStyle && `learning style: ${p.learningStyle}`,
    p.targetGrade && `target: ${p.targetGrade}`,
    p.goals && `goals: ${String(p.goals).slice(0, 120)}`,
  ].filter(Boolean);
  return [bits.length ? `Studies ${bits.join(", ")}` : null, ...extra].filter(Boolean).join(". ");
}

function textOfChapter(content) {
  const parts = [];
  for (const sec of content?.sections || []) parts.push(sec.heading, sec.explanation, sec.memory_hook, sec.exam_trap);
  for (const k of content?.key_points || []) parts.push(k);
  if (content?.clinical_anchor) parts.push(content.clinical_anchor.scenario, content.clinical_anchor.answer);
  return parts.filter(Boolean).join(" ");
}

/**
 * Search the generated Doc Tutor courses the student can see. Free viewers
 * only get the first FREE chapters — the same wall the course API enforces.
 */
export async function searchCourseContent(userId, query, { limit = 4 } = {}) {
  const words = queryTerms(query);
  if (!words.length) return { results: [] };
  const viewer = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, isActivated: true, activationExpiry: true } });
  const premium = isPremiumUser(viewer);
  const freeRead = Math.max(1, Number(process.env.DOC_TUTOR_FREE_READ_CHAPTERS) || 2);
  const courses = await prisma.docCourse.findMany({
    where: { hidden: false, status: { in: ["ready", "partial", "generating"] }, resource: VISIBILITY_AND(userId) },
    select: {
      id: true, title: true, resourceId: true,
      resource: { select: { shareToken: true } },
      chapters: { where: { status: "ready" }, orderBy: { idx: "asc" }, select: { idx: true, title: true, pageStart: true, pageEnd: true, content: true } },
    },
    orderBy: { updatedAt: "desc" },
    take: 40,
  }).catch(() => []);
  const hits = [];
  for (const c of courses) {
    for (const ch of c.chapters) {
      if (!premium && ch.idx >= freeRead) continue;
      const text = textOfChapter(ch.content).toLowerCase();
      const title = String(ch.title || "").toLowerCase();
      let score = 0, firstIdx = -1;
      for (const w of words) {
        const i = text.indexOf(w);
        if (i >= 0) { score += 2; if (firstIdx < 0) firstIdx = i; }
        if (title.includes(w)) score += 3;
      }
      if (score < 3) continue;
      const start = Math.max(0, firstIdx - 60);
      hits.push({
        score,
        courseId: c.id, courseTitle: c.title, resourceId: c.resourceId, shareToken: c.resource?.shareToken || null,
        chapterIdx: ch.idx, chapterTitle: ch.title, pages: `${ch.pageStart}-${ch.pageEnd}`,
        excerpt: firstIdx >= 0 ? text.slice(start, firstIdx + 220).replace(/\s+/g, " ").trim() : "",
        keyPoints: (ch.content?.key_points || []).slice(0, 3),
      });
    }
  }
  hits.sort((a, b) => b.score - a.score);
  return { results: hits.slice(0, limit) };
}

/** Resolve a PDF by title/id among visible materials — used by open_course. */
export async function findPdfByRef(userId, ref) {
  const words = queryTerms(ref, 5);
  const where = /^c[a-z0-9]{20,}$/i.test(ref)
    ? { id: ref, ...VISIBILITY_AND(userId) }
    : words.length ? { ...VISIBILITY_AND(userId), contentType: "pdf", OR: words.map((w) => ({ title: { contains: w, mode: "insensitive" } })) } : null;
  if (!where) return null;
  const rows = await prisma.resource.findMany({
    where,
    select: { id: true, title: true, shareToken: true, uploadedBy: true, contentType: true, subject: true, courseCode: true, tags: true },
    orderBy: { createdAt: "desc" },
    take: 8,
  });
  if (!rows.length) return null;
  return rows.map((r) => ({ r, s: metaScore(r, words) + (r.uploadedBy === userId ? 5 : 0) })).sort((a, b) => b.s - a.s)[0].r;
}

/** Past-question bank lookup (year/topic/difficulty) — non-secure MCQs only. */
export async function pastQuestions(userId, topic, { year, limit = 5 } = {}) {
  const words = queryTerms(topic || "");
  const where = {
    secure: false,
    questionType: "mcq",
    ...(year ? { year: Number(year) } : {}),
    ...(words.length ? {
      OR: [
        ...words.map((w) => ({ topic: { contains: w, mode: "insensitive" } })),
        ...words.map((w) => ({ question: { contains: w, mode: "insensitive" } })),
        ...words.map((w) => ({ subject: { label: { contains: w, mode: "insensitive" } } })),
      ],
    } : {}),
  };
  const rows = await prisma.question.findMany({
    where, take: 40,
    select: { id: true, topic: true, question: true, optionA: true, optionB: true, optionC: true, optionD: true, answerIndex: true, difficulty: true, year: true, explanation: true, subject: { select: { label: true, departmentId: true } } },
  }).catch(() => []);
  if (!rows.length) return { results: [] };
  const [seen, myDept] = await Promise.all([
    prisma.questionAttempt.findMany({ where: { userId, questionId: { in: rows.map((r) => r.id) } }, select: { questionId: true, everCorrect: true } }).catch(() => []),
    prisma.userDepartment.findUnique({ where: { userId }, select: { departmentId: true } }).catch(() => null),
  ]);
  const attempted = new Map(seen.map((a) => [a.questionId, a.everCorrect]));
  // Own-department questions first (per-school/department relevance), then
  // unseen → missed → already-correct.
  const deptRank = (r) => (myDept?.departmentId && r.subject?.departmentId === myDept.departmentId ? 0 : 1);
  const rank = (r) => (!attempted.has(r.id) ? 0 : attempted.get(r.id) ? 2 : 1);
  rows.sort((a, b) => deptRank(a) - deptRank(b) || rank(a) - rank(b) || Math.random() - 0.5);
  return {
    results: rows.slice(0, limit).map((r) => ({
      subject: r.subject?.label || null, topic: r.topic, year: r.year, difficulty: r.difficulty,
      question: r.question, options: [r.optionA, r.optionB, r.optionC, r.optionD],
      answer: r.answerIndex, explanation: r.explanation || null,
      status: !attempted.has(r.id) ? "unseen" : attempted.get(r.id) ? "answered-before" : "missed-before",
    })),
  };
}

/**
 * Community past-question papers — resources carrying the "past-question"/
 * "exam" tag (auto-classified at upload or tagged by hand) — together with
 * the real questions extracted from them into their mcq variant. This is the
 * corpus students actually mean when they ask for past questions; the curated
 * bank (pastQuestions above) is the fallback, not the other way round.
 */
export async function pastPapers(userId, topic, { limit = 3, questionsPerPaper = 4 } = {}) {
  const words = queryTerms(topic || "");
  if (!words.length) return { papers: [] };
  const papers = await prisma.resource.findMany({
    where: {
      ...VISIBILITY_AND(userId),
      contentType: { notIn: ["mcq", "flashcard_deck"] },
      tags: { hasSome: ["past-question", "exam"] },
      OR: [
        ...words.map((w) => ({ title: { contains: w, mode: "insensitive" } })),
        ...words.map((w) => ({ subject: { contains: w, mode: "insensitive" } })),
        ...words.map((w) => ({ courseCode: { contains: w, mode: "insensitive" } })),
        ...words.map((w) => ({ description: { contains: w, mode: "insensitive" } })),
      ],
    },
    select: {
      id: true, title: true, shareToken: true, subject: true, courseCode: true, tags: true,
      contentType: true, viewCount: true, createdAt: true, uploadedBy: true, universityId: true,
      isPremium: true, linkShared: true,
      uploader: { select: { username: true, fullName: true } },
    },
    orderBy: { viewCount: "desc" },
    take: 30,
  }).catch(() => []);
  if (!papers.length) return { papers: [] };

  // The upload pipeline extracts a past paper's questions into a linked mcq
  // variant (sourceResourceId → the paper) — those are real exam questions,
  // not generated ones.
  const variants = await prisma.resource.findMany({
    where: { sourceResourceId: { in: papers.map((p) => p.id) }, contentType: "mcq" },
    select: { sourceResourceId: true, mcqData: true, uploadedBy: true },
  }).catch(() => []);
  // Prefer the uploader's own extracted set when several exist for one paper.
  const bySource = new Map();
  for (const v of variants) {
    const cur = bySource.get(v.sourceResourceId);
    const curLen = cur && Array.isArray(cur.mcqData) ? cur.mcqData.length : 0;
    const vLen = Array.isArray(v.mcqData) ? v.mcqData.length : 0;
    if (!cur || vLen > curLen) bySource.set(v.sourceResourceId, v);
  }

  const me = await prisma.userProfile.findUnique({ where: { userId }, select: { universityId: true } }).catch(() => null);
  const yearOf = (t) => { const m = String(t || "").match(/20[012]\d/); return m ? Number(m[0]) : 0; };

  const LETTERS = "ABCDEF";
  const normalizeQ = (q) => {
    if (!q || !q.question || !q.options) return null;
    // Canonical stored shape: options {A:..,B:..}, correct letter. Tolerate arrays.
    let optsArr; let answerIdx;
    if (Array.isArray(q.options)) {
      optsArr = q.options.map(String);
      answerIdx = typeof q.answer === "number" ? q.answer : LETTERS.indexOf(String(q.correct || "").toUpperCase());
    } else {
      const keys = Object.keys(q.options).sort();
      optsArr = keys.map((k) => String(q.options[k]));
      answerIdx = keys.indexOf(String(q.correct || "").toUpperCase());
    }
    if (optsArr.length < 2 || answerIdx < 0 || answerIdx >= optsArr.length) return null;
    return {
      question: String(q.question).slice(0, 600),
      options: optsArr.slice(0, 6),
      answer: answerIdx,
      explanation: q.explanation ? String(q.explanation).slice(0, 400) : null,
    };
  };

  const scored = papers.map((p) => {
    const v = bySource.get(p.id);
    const qs = (v && Array.isArray(v.mcqData) ? v.mcqData : []).map(normalizeQ).filter(Boolean);
    let s = metaScore(p, words);
    if (qs.length) s += 30;                        // practisable — the whole point
    if (p.tags.includes("past-question")) s += 8;  // strongest classifier signal
    if (me?.universityId && p.universityId === me.universityId) s += 10;
    if (p.uploadedBy === userId) s += 4;
    const yr = yearOf(p.title);
    if (yr) s += Math.min(8, Math.max(0, yr - 2016)); // recency, capped
    return { p, qs, s };
  }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);

  return {
    papers: scored.slice(0, limit).map(({ p, qs }) => ({
      resourceId: p.id,
      shareToken: p.shareToken,
      title: p.title,
      contentType: p.contentType,
      subject: p.subject || null,
      courseCode: p.courseCode || null,
      tags: p.tags,
      year: yearOf(p.title) || null,
      mine: p.uploadedBy === userId,
      ownerName: p.uploadedBy === userId ? null : (p.uploader?.fullName || p.uploader?.username || null),
      totalExtracted: qs.length,
      extractedQuestions: qs.slice(0, questionsPerPaper),
    })),
  };
}
