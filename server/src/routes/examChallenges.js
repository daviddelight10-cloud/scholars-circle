// Exam challenges — async group exams. A creator turns a saved exam resource
// into a shareable link (/exam/<token>) or a group Play-tab card; takers run
// the same ExamRunner and their attempts link back via QuizAttempt.challengeId.
import { Router } from "express";
import crypto from "node:crypto";
import { prisma } from "../db.js";
import { requireAuth, optionalAuth } from "../middleware/auth.js";
import { rankAttempts, questionStats, isDailyPayload, DAILY_BONUS_XP } from "../lib/challengeRank.js";
import { qKey, shuffled, toExamQuestion } from "../lib/dailyChallenge.js";
import { isPremium, premiumRequired } from "../lib/premium.js";

// Free creators run one capped challenge at a time; Premium unlocks options.
const FREE_DEADLINE_MAX_MS = 7 * 24 * 3600000;

function premiumFlag(user) {
  const role = String(user?.role || "").toUpperCase();
  return (
    ["TEACHER", "LECTURER", "ADMIN"].includes(role) ||
    (user?.isActivated === true && (!user.activationExpiry || new Date(user.activationExpiry) > new Date()))
  );
}

const router = Router();

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L
const genToken = () => crypto.randomBytes(8).toString("base64url").replace(/[-_]/g, "x").slice(0, 10);
const genCode = () => Array.from(crypto.randomBytes(6)).map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");

const isClosed = (c) => !!c.deadline && new Date(c.deadline) < new Date();

/** Parse an exam resource's mcqData into a light meta shape. */
function examMeta(resource) {
  let payload = resource?.mcqData;
  if (typeof payload === "string") { try { payload = JSON.parse(payload); } catch { payload = null; } }
  const questions = Array.isArray(payload?.questions) ? payload.questions : [];
  const config = payload?.config || {};
  return {
    name: config.name || resource?.title || "Exam",
    questionCount: questions.length,
    totalMarks: questions.reduce((s, q) => s + (q.marks || 1), 0),
    timeLimitMin: config.timeLimitMin || 0,
    mode: config.mode === "practice" ? "practice" : "exam",
    passMarkPct: config.passMarkPct ?? 50,
    daily: config.daily === true,
  };
}

// ── Daily challenge helpers ──────────────────────────────────────────────
const DAILY_MIN_QUESTIONS = 5;
const DAILY_MAX_QUESTIONS = 15;
const DAILY_DURATION_MS = 24 * 3600000;

function parseJson(v) {
  if (typeof v !== "string") return v;
  try { return JSON.parse(v); } catch { return null; }
}

/** Every usable question across the user's own + saved practice-question (MCQ)
 * sets. Mock exams are deliberately excluded — the daily is a practice
 * challenge, not an exam. Pass resourceIds to restrict the pool to the
 * materials the user picked in the Arena.
 *
 * Ownership resolves through the document layer: users own and bookmark
 * *documents* (PDFs in their spaces), while questions live on derived MCQ
 * variant resources keyed by sourceResourceId. A pool that only looks at
 * directly-owned/bookmarked MCQ rows is empty for most users — so we include
 * every MCQ variant whose SOURCE document the user owns or bookmarked, plus
 * variants derived from those. */
async function gatherDailyPool(userId, subject = null, resourceIds = null) {
  // The documents whose question variants belong in this user's pool.
  const myDocs = await prisma.resource.findMany({
    where: { OR: [{ uploadedBy: userId }, { bookmarks: { some: { userId } } }] },
    select: { id: true },
    take: 500,
  });
  const docIds = myDocs.map((d) => d.id);

  const rows = await prisma.resource.findMany({
    where: {
      contentType: "mcq",
      ...(Array.isArray(resourceIds) && resourceIds.length
        ? // Picked ids may be variant ids OR document ids — match either layer.
          { OR: [{ id: { in: resourceIds } }, { sourceResourceId: { in: resourceIds } }] }
        : {
            OR: [
              { uploadedBy: userId },
              { bookmarks: { some: { userId } } },
              // Variants derived from any document the user owns or saved —
              // this is where practice questions actually live.
              ...(docIds.length ? [{ sourceResourceId: { in: docIds } }] : []),
            ],
          }),
      ...(subject ? { subject: { equals: subject, mode: "insensitive" } } : {}),
    },
    select: { id: true, subject: true, contentType: true, mcqData: true },
    orderBy: { updatedAt: "desc" },
    take: 300,
  });
  const seen = new Set();
  const pool = [];
  for (const r of rows) {
    const data = parseJson(r.mcqData);
    const list = Array.isArray(data) ? data : [];
    for (const raw of list) {
      const q = toExamQuestion(raw);
      if (!q) continue;
      const key = qKey(q.question);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      pool.push({ ...q, _subject: (r.subject || "").trim() });
    }
  }
  return pool;
}

/** The creator's still-open daily challenge, if any (one live daily at a time). */
async function findLiveDaily(userId) {
  const live = await prisma.examChallenge.findMany({
    where: { creatorId: userId, deadline: { gt: new Date() } },
    include: { examResource: { select: { mcqData: true } }, _count: { select: { attempts: true } } },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  const hit = live.find((c) => isDailyPayload(c.examResource?.mcqData));
  if (!hit) return null;
  const { examResource, _count, ...challenge } = hit;
  return { challenge, questionCount: examMeta({ mcqData: examResource.mcqData }).questionCount, taken: _count.attempts };
}

async function memberOf(classroomId, userId) {
  if (!classroomId || !userId) return false;
  return !!(await prisma.classroomMember.findFirst({ where: { classroomId, userId } }));
}

/** Shared leaderboard builder for an array of attempt rows. */
function leaderboardEntries(attempts, scoring, currentUserId) {
  const userIds = [...new Set(attempts.map((a) => a.userId))];
  const perUserCount = attempts.reduce((m, a) => m.set(a.userId, (m.get(a.userId) || 0) + 1), new Map());
  const ranked = rankAttempts(attempts, scoring);
  return ranked.map((a) => ({
    rank: a.rank,
    userId: a.userId,
    name: a.user?.fullName || a.user?.username || "Scholar",
    username: a.user?.username || null,
    avatar: a.user?.userProfile?.avatar || null,
    premium: premiumFlag(a.user),
    score: a.score,
    total: a.total,
    pct: a.total > 0 ? Math.round((a.score / a.total) * 100) : 0,
    durationMs: a.durationMs ?? null,
    attempts: perUserCount.get(a.userId) || 1,
    you: a.userId === currentUserId,
    finishedAt: a.createdAt,
  })).filter((e) => userIds.includes(e.userId));
}

// ── Create ───────────────────────────────────────────────────────────────
router.post("/", requireAuth, async (req, res) => {
  try {
    const { examResourceId, groupId = null, deadlineHours = null, deadlineAt = null, scoring = "first", reveal = "immediate" } = req.body || {};
    if (!examResourceId) return res.status(400).json({ error: "examResourceId is required" });
    if (!["first", "best"].includes(scoring)) return res.status(400).json({ error: "scoring must be first|best" });
    if (!["immediate", "onClose"].includes(reveal)) return res.status(400).json({ error: "reveal must be immediate|onClose" });

    const exam = await prisma.resource.findUnique({ where: { id: examResourceId }, select: { id: true, contentType: true, uploadedBy: true } });
    if (!exam || exam.contentType !== "exam") return res.status(404).json({ error: "Saved exam not found" });
    if (exam.uploadedBy !== req.user.sub) return res.status(403).json({ error: "Only the exam owner can create a challenge" });
    if (groupId && !(await memberOf(groupId, req.user.sub))) {
      return res.status(403).json({ error: "You're not a member of that group" });
    }
    // Deadline: absolute `deadlineAt` (custom picker) wins, else `deadlineHours`.
    // Must be in the future; capped at 90 days so a typo can't pin a challenge open forever.
    let deadline = null;
    const maxAt = new Date(Date.now() + 90 * 24 * 3600000);
    if (deadlineAt != null) {
      const d = new Date(deadlineAt);
      if (Number.isNaN(d.getTime())) return res.status(400).json({ error: "Invalid deadline date" });
      if (d <= new Date()) return res.status(400).json({ error: "Deadline must be in the future" });
      if (d > maxAt) return res.status(400).json({ error: "Deadline can be at most 90 days away" });
      deadline = d;
    } else {
      const hours = Number(deadlineHours);
      if (Number.isFinite(hours) && hours > 0) deadline = new Date(Date.now() + hours * 3600000);
    }

    // Free creators: one active challenge, 24h–7d deadline, first-attempt
    // scoring with immediate reveal. Premium unlocks the creator options.
    if (!(await isPremium(req.user.sub))) {
      if (scoring !== "first" || reveal !== "immediate") {
        return premiumRequired(res, "challenge_options", "Best-score scoring and reveal-when-ended are Premium creator options.");
      }
      const now = Date.now();
      if (!deadline || deadline.getTime() < now + 24 * 3600000 - 60000 || deadline.getTime() > now + FREE_DEADLINE_MAX_MS + 60000) {
        return premiumRequired(res, "challenge_deadline", "Free challenges run 24 hours to 7 days — Premium unlocks custom and open-ended deadlines.");
      }
      const active = await prisma.examChallenge.count({
        where: { creatorId: req.user.sub, OR: [{ deadline: null }, { deadline: { gt: new Date() } }] },
      });
      if (active >= 1) {
        return premiumRequired(res, "unlimited_challenges", "One challenge at a time on the free plan — let it finish or go Premium for unlimited.");
      }
    }

    const challenge = await prisma.examChallenge.create({
      data: {
        token: genToken(), code: genCode(),
        examResourceId, creatorId: req.user.sub, groupId,
        scoring, reveal, deadline,
      },
    });
    res.json({ challenge, shareUrl: `/exam/${challenge.token}`, code: challenge.code });
  } catch (err) {
    console.error("exam-challenge create error:", err);
    res.status(500).json({ error: "Couldn't create the challenge" });
  }
});

// ── Daily challenge: pool preview ────────────────────────────────────────
// What the builder sheet shows before creating: how many usable questions the
// user has, per-subject counts, and any daily they already have live.
router.get("/daily/pool", requireAuth, async (req, res) => {
  try {
    const pool = await gatherDailyPool(req.user.sub);
    const counts = new Map();
    for (const q of pool) if (q._subject) counts.set(q._subject, (counts.get(q._subject) || 0) + 1);
    const subjects = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([subject, count]) => ({ subject, count }));
    const live = await findLiveDaily(req.user.sub);
    res.json({
      total: pool.length,
      min: DAILY_MIN_QUESTIONS,
      max: DAILY_MAX_QUESTIONS,
      bonusXp: DAILY_BONUS_XP,
      subjects,
      live: live ? { ...live.challenge, questionCount: live.questionCount, taken: live.taken } : null,
    });
  } catch (err) {
    console.error("daily pool error:", err);
    res.status(500).json({ error: "Couldn't check your question pool" });
  }
});

// ── Daily challenge: create ──────────────────────────────────────────────
// Samples up to 15 random questions from the creator's own question sets,
// snapshots them into a fresh exam resource (so everyone gets the identical
// paper) and opens a 24h first-attempt challenge on it. One live daily per
// creator: asking again returns the live one unless `replace` closes it.
router.post("/daily", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const { count = "surprise", subject = null, groupId = null, replace = false, resourceIds = null } = req.body || {};
    if (groupId && !(await memberOf(groupId, userId))) {
      return res.status(403).json({ error: "You're not a member of that group" });
    }

    // Material selection: when the user picks sets in the Arena, every id must
    // be an MCQ set they own, bookmarked, or that's approved/public — same rule
    // as hosting a live quiz.
    let pickIds = null;
    if (Array.isArray(resourceIds) && resourceIds.length) {
      pickIds = [...new Set(resourceIds.map(String))].slice(0, 10);
      const rows = await prisma.resource.findMany({
        where: { id: { in: pickIds } },
        select: { id: true, contentType: true, uploadedBy: true, status: true, mcqData: true, bookmarks: { where: { userId }, select: { userId: true } } },
      });
      if (rows.length !== pickIds.length) {
        return res.status(400).json({ error: "One of those materials isn't available anymore" });
      }
      for (const r of rows) {
        const accessible = r.uploadedBy === userId || r.status === "approved" || r.bookmarks.length > 0;
        // Picks may be MCQ variants or the source documents they're derived
        // from — the pool resolver maps documents to their variants.
        const usable = r.contentType === "mcq" ? !!r.mcqData : true;
        if (!usable || !accessible) {
          return res.status(403).json({ error: "You can't use one of those materials for a challenge" });
        }
      }
    }

    const live = await findLiveDaily(userId);
    if (live && !replace) {
      return res.json({
        challenge: live.challenge, shareUrl: `/daily/${live.challenge.token}`, code: live.challenge.code,
        questionCount: live.questionCount, existing: true,
      });
    }
    if (live && replace) {
      // Close (never delete) — the old board and everyone's attempts stay viewable.
      await prisma.examChallenge.update({ where: { id: live.challenge.id }, data: { deadline: new Date() } });
    }

    const wanted = count === "surprise" ? DAILY_MAX_QUESTIONS : Math.round(Number(count));
    if (!Number.isFinite(wanted) || wanted < 3) return res.status(400).json({ error: "Pick 5, 10, 15 or Surprise me" });
    const target = Math.min(wanted, DAILY_MAX_QUESTIONS);

    const subj = typeof subject === "string" && subject.trim() ? subject.trim() : null;
    const pool = await gatherDailyPool(userId, subj, pickIds);
    if (pool.length < DAILY_MIN_QUESTIONS) {
      return res.status(400).json({
        error: `You need at least ${DAILY_MIN_QUESTIONS} questions${subj ? ` in ${subj}` : ""} to run a daily challenge — you have ${pool.length}${pickIds ? " in the materials you picked" : ""}. Generate a practice set from your notes first.`,
        code: "pool_too_small",
        poolSize: pool.length,
      });
    }

    const picked = shuffled(pool).slice(0, target);
    const questions = picked.map(({ _subject, ...q }, i) => ({ id: `q${i + 1}`, marks: 1, ...q }));
    const subjectCounts = new Map();
    for (const q of picked) if (q._subject) subjectCounts.set(q._subject, (subjectCounts.get(q._subject) || 0) + 1);
    const topSubject = [...subjectCounts].sort((a, b) => b[1] - a[1])[0]?.[0] || "";

    const dateLabel = new Date().toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
    const name = `⚡ Daily Challenge · ${dateLabel}`;
    const payload = {
      version: 1,
      kind: "exam",
      config: {
        name,
        timeLimitMin: Math.max(5, Math.ceil(questions.length * 0.8)),
        mode: "practice",
        shuffleQuestions: true,
        shuffleOptions: true,
        passMarkPct: 50,
        types: ["mcq", "truefalse"],
        daily: true,
      },
      analysis: null,
      questions,
    };

    const resource = await prisma.resource.create({
      data: {
        title: name,
        subject: topSubject,
        contentType: "exam",
        description: `${questions.length} random questions from your own sets`,
        uploadedBy: userId,
        isPremium: false,
        shareToken: crypto.randomBytes(9).toString("base64url"),
        mcqData: payload,
        status: "private",
        tags: ["arena-daily"], // hidden from My Space lists — the paper lives in the challenge
      },
    });

    const challenge = await prisma.examChallenge.create({
      data: {
        token: genToken(), code: genCode(),
        examResourceId: resource.id, creatorId: userId, groupId: groupId || null,
        scoring: "first", reveal: "immediate",
        deadline: new Date(Date.now() + DAILY_DURATION_MS),
      },
    });
    res.json({
      challenge, shareUrl: `/daily/${challenge.token}`, code: challenge.code,
      questionCount: questions.length, poolSize: pool.length, existing: false,
    });
  } catch (err) {
    console.error("daily challenge create error:", err);
    res.status(500).json({ error: "Couldn't create the daily challenge" });
  }
});

// ── My challenges (creator) ──────────────────────────────────────────────
router.get("/mine", requireAuth, async (req, res) => {
  try {
    const list = await prisma.examChallenge.findMany({
      where: { creatorId: req.user.sub },
      orderBy: { createdAt: "desc" },
      take: 30,
      include: {
        examResource: { select: { title: true, mcqData: true } },
        _count: { select: { attempts: true, views: true } },
      },
    });
    res.json({
      challenges: list.map((c) => ({
        id: c.id, token: c.token, code: c.code, groupId: c.groupId,
        examResourceId: c.examResourceId,
        scoring: c.scoring, reveal: c.reveal, deadline: c.deadline,
        closed: isClosed(c), createdAt: c.createdAt,
        exam: examMeta(c.examResource),
        taken: c._count.attempts, viewed: c._count.views,
      })),
    });
  } catch (err) {
    console.error("exam-challenge mine error:", err);
    res.status(500).json({ error: "Couldn't load challenges" });
  }
});

// ── Group challenges (Play tab strip) ────────────────────────────────────
router.get("/group/:groupId", requireAuth, async (req, res) => {
  try {
    const { groupId } = req.params;
    if (!(await memberOf(groupId, req.user.sub))) {
      return res.status(403).json({ error: "Not a group member" });
    }
    const list = await prisma.examChallenge.findMany({
      where: { groupId },
      orderBy: { createdAt: "desc" },
      take: 20,
      include: {
        examResource: { select: { title: true, mcqData: true } },
        creator: { select: { fullName: true, username: true } },
        _count: { select: { attempts: true } },
        attempts: { where: { userId: req.user.sub }, orderBy: { createdAt: "asc" }, select: { score: true, total: true } },
      },
    });
    res.json({
      challenges: list.map((c) => ({
        id: c.id, token: c.token, scoring: c.scoring, reveal: c.reveal,
        deadline: c.deadline, closed: isClosed(c), createdAt: c.createdAt,
        creatorName: c.creator?.fullName || c.creator?.username || "A member",
        exam: examMeta(c.examResource),
        taken: c._count.attempts,
        myAttempt: c.attempts[0] || null,
      })),
    });
  } catch (err) {
    console.error("exam-challenge group list error:", err);
    res.status(500).json({ error: "Couldn't load group challenges" });
  }
});

// ── Join code → token ────────────────────────────────────────────────────
router.get("/code/:code", optionalAuth, async (req, res) => {
  const code = String(req.params.code || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(code)) return res.status(400).json({ error: "Invalid code" });
  const c = await prisma.examChallenge.findUnique({ where: { code }, select: { token: true } });
  if (!c) return res.status(404).json({ error: "No challenge with that code" });
  res.json({ token: c.token });
});

// ── Leaderboard (+ creator question stats) ───────────────────────────────
router.get("/:token/leaderboard", requireAuth, async (req, res) => {
  try {
    const c = await prisma.examChallenge.findUnique({
      where: { token: req.params.token },
      include: { examResource: { select: { title: true, mcqData: true } } },
    });
    if (!c) return res.status(404).json({ error: "Challenge not found" });

    const attempts = await prisma.quizAttempt.findMany({
      where: { challengeId: c.id },
      orderBy: { createdAt: "asc" },
      select: {
        userId: true, score: true, total: true, durationMs: true, createdAt: true, details: true,
        user: { select: { fullName: true, username: true, isActivated: true, activationExpiry: true, role: true, userProfile: { select: { avatar: true } } } },
      },
    });
    const entries = leaderboardEntries(attempts, c.scoring, req.user.sub);
    const viewed = await prisma.examChallengeView.count({ where: { challengeId: c.id } });

    const body = {
      closed: isClosed(c),
      daily: isDailyPayload(c.examResource?.mcqData),
      scoring: c.scoring,
      deadline: c.deadline,
      taken: attempts.length,
      viewed,
      entries,
      mine: entries.find((e) => e.you) || null,
    };
    if (c.creatorId === req.user.sub && attempts.length) {
      const pctList = attempts.map((a) => (a.total > 0 ? a.score / a.total : 0));
      const avgPct = Math.round((pctList.reduce((s, p) => s + p, 0) / pctList.length) * 100);
      if (await isPremium(req.user.sub)) {
        body.creatorStats = { ...questionStats(attempts), avgPct };
      } else {
        // Free creators see a one-line teaser; per-question stats are Premium.
        body.creatorStatsLocked = true;
        body.creatorStatsTeaser = `Your challengers average ${avgPct}%`;
      }
    }
    res.json(body);
  } catch (err) {
    console.error("exam-challenge leaderboard error:", err);
    res.status(500).json({ error: "Couldn't load the leaderboard" });
  }
});

// ── Take the exam (payload for the runner) ───────────────────────────────
router.post("/:token/take", requireAuth, async (req, res) => {
  try {
    const c = await prisma.examChallenge.findUnique({
      where: { token: req.params.token },
      include: { examResource: { select: { id: true, title: true, mcqData: true } } },
    });
    if (!c) return res.status(404).json({ error: "Challenge not found" });
    if (isClosed(c)) return res.status(410).json({ error: "This challenge has ended", closed: true });

    const prior = await prisma.quizAttempt.findFirst({
      where: { challengeId: c.id, userId: req.user.sub },
      orderBy: { createdAt: "asc" },
      select: { score: true, total: true },
    });
    if (prior && c.scoring === "first") {
      return res.status(409).json({ error: "You've already taken this challenge", alreadyTaken: true, attempt: prior });
    }
    res.json({
      challengeId: c.id,
      examResourceId: c.examResource.id,
      sourceTitle: c.examResource.title,
      payload: c.examResource.mcqData,
      reveal: c.reveal,
      revealAt: c.reveal === "onClose" ? c.deadline : null,
      scoring: c.scoring,
      deadline: c.deadline,
    });
  } catch (err) {
    console.error("exam-challenge take error:", err);
    res.status(500).json({ error: "Couldn't start the challenge" });
  }
});

// ── Challenge landing meta (public-ish) ──────────────────────────────────
router.get("/:token", optionalAuth, async (req, res) => {
  try {
    const c = await prisma.examChallenge.findUnique({
      where: { token: req.params.token },
      include: {
        examResource: { select: { title: true, mcqData: true } },
        creator: { select: { fullName: true, username: true, userProfile: { select: { avatar: true } } } },
        _count: { select: { attempts: true, views: true } },
      },
    });
    if (!c) return res.status(404).json({ error: "Challenge not found" });

    const userId = req.user?.sub || null;
    if (userId) {
      prisma.examChallengeView.upsert({
        where: { challengeId_userId: { challengeId: c.id, userId } },
        create: { challengeId: c.id, userId },
        update: { viewedAt: new Date() },
      }).catch(() => {});
    }

    // Top-3 preview (names only — full board needs auth)
    const topAttempts = await prisma.quizAttempt.findMany({
      where: { challengeId: c.id },
      orderBy: { score: "desc" },
      take: 20,
      select: { userId: true, score: true, total: true, createdAt: true, durationMs: true, user: { select: { fullName: true, username: true, userProfile: { select: { avatar: true } } } } },
    });
    const top = rankAttempts(topAttempts, c.scoring).slice(0, 3).map((a) => ({
      name: a.user?.fullName || a.user?.username || "Scholar",
      avatar: a.user?.userProfile?.avatar || null,
      pct: a.total > 0 ? Math.round((a.score / a.total) * 100) : 0,
    }));

    let mine = null;
    if (userId) {
      const myAttempts = await prisma.quizAttempt.findMany({
        where: { challengeId: c.id, userId },
        orderBy: { createdAt: "asc" },
        select: { score: true, total: true, createdAt: true },
      });
      if (myAttempts.length) {
        const best = myAttempts.reduce((m, a) => Math.max(m, a.total > 0 ? a.score / a.total : 0), 0);
        mine = { attempts: myAttempts.length, bestPct: Math.round(best * 100), first: myAttempts[0] };
      }
    }

    // A few finisher faces for the landing page's social proof.
    const faces = rankAttempts(topAttempts, c.scoring).slice(0, 5).map((a) => ({
      name: a.user?.fullName || a.user?.username || "Scholar",
      avatar: a.user?.userProfile?.avatar || null,
    }));

    res.json({
      token: c.token,
      code: c.code,
      faces,
      bonusXp: isDailyPayload(c.examResource?.mcqData) ? DAILY_BONUS_XP : 0,
      exam: examMeta(c.examResource),
      creator: {
        name: c.creator?.fullName || c.creator?.username || "A scholar",
        avatar: c.creator?.userProfile?.avatar || null,
      },
      groupId: c.groupId,
      scoring: c.scoring,
      reveal: c.reveal,
      deadline: c.deadline,
      closed: isClosed(c),
      taken: c._count.attempts,
      viewed: c._count.views,
      topPct: top[0]?.pct ?? null,
      top3: top,
      isCreator: userId === c.creatorId,
      mine,
      authed: !!userId,
    });
  } catch (err) {
    console.error("exam-challenge meta error:", err);
    res.status(500).json({ error: "Couldn't load the challenge" });
  }
});

// ── Cancel (creator only) ────────────────────────────────────────────────
router.delete("/:id", requireAuth, async (req, res) => {
  try {
    const c = await prisma.examChallenge.findUnique({ where: { id: req.params.id }, select: { creatorId: true } });
    if (!c) return res.status(404).json({ error: "Challenge not found" });
    if (c.creatorId !== req.user.sub) return res.status(403).json({ error: "Only the creator can cancel" });
    await prisma.examChallenge.delete({ where: { id: req.params.id } }); // attempts' challengeId → SetNull
    res.json({ ok: true });
  } catch (err) {
    console.error("exam-challenge delete error:", err);
    res.status(500).json({ error: "Couldn't delete the challenge" });
  }
});

export default router;
