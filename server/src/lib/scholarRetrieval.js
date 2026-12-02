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

const VISIBILITY_AND = (userId) => ({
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
  let ftsRows = [];
  try {
    ftsRows = await prisma.$queryRaw`
      SELECT "resourceId",
             ts_rank(to_tsvector('english', text), to_tsquery('english', ${tsqueryStr})) AS rank,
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
    // Owned + bookmarked decks only — scanning every community deck's JSON
    // doesn't scale, and personal decks are what "quiz me from my deck" means.
    prisma.resource.findMany({
      where: {
        contentType: { in: ["mcq", "flashcard_deck"] },
        OR: [
          { uploadedBy: userId },
          { bookmarks: { some: { userId } } },
        ],
      },
      select: CARD_SELECT,
      take: 80,
    }).catch(() => []),
  ]);

  // Merge candidates by id
  const byId = new Map();
  for (const r of [...metaCandidates, ...ftsCandidates, ...deckCandidates]) {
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
    const isDeck = ["mcq", "flashcard_deck"].includes(r.contentType);
    const scan = isDeck ? questionScanScore(r, words) : { score: 0, snippet: null };

    let score = meta + ftsScore + scan.score;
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
