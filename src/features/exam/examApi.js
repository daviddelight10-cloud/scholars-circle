import { callAI, callAIMultimodal, extractJSON } from "../../lib/aiClient";
import { API_BASE } from "../../lib/constants";
import { openPremium, premiumRequiredError } from "../../lib/premium.js";
import { isWrittenType, normalizeExamPayload } from "./examSchema";

function getAuthHeaders() {
  try {
    const authData = JSON.parse(localStorage.getItem("scholars-circle-auth") || "{}");
    return authData.authToken
      ? { Authorization: `Bearer ${authData.authToken}`, "Content-Type": "application/json" }
      : { "Content-Type": "application/json" };
  } catch {
    return { "Content-Type": "application/json" };
  }
}

/** The saved exam variant nested under a source file, if any. */
export function findExamVariant(file) {
  return file?.variants?.exam || null;
}

/** Parse a resource's exam payload (mcqData holds the exam JSON). */
export function examFromResource(resource) {
  if (!resource || resource.contentType !== "exam") return null;
  let raw = resource.mcqData;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return normalizeExamPayload(raw);
}

/**
 * Persist a generated exam as a Resource (contentType "exam") via the existing
 * study-tool-save endpoint — auto-bookmarks into My Space and links back to
 * the source file via sourceResourceId/folderId.
 */
export async function saveExamResource(payload, sourceFile) {
  const res = await fetch(`${API_BASE}/api/resources/study-tool-save`, {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({
      title: payload.config?.name || `Exam — ${sourceFile?.title || "Material"}`,
      subject: sourceFile?.subject || "",
      contentType: "exam",
      mcqData: payload,
      description: payload.analysis?.summary || null,
      folderId: sourceFile?.folderId || null,
      sourceResourceId: sourceFile?.id || null,
      isPublic: false,
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to save exam");
  }
  return res.json();
}

function buildGradingPrompt(items) {
  const rubric = items
    .map((it, i) => {
      const scheme = Array.isArray(it.question.markingScheme) && it.question.markingScheme.length
        ? it.question.markingScheme.map((p, j) => `   ${j + 1}. ${p}`).join("\n")
        : `   (No explicit scheme — award marks for accurate, relevant content matching the model answer)`;
      const answerLine = it.image
        ? `Student answer: HANDWRITTEN in the attached image — transcribe the key content, then grade what you read.${it.answer?.trim() ? ` (The student also typed: ${it.answer})` : ""}`
        : `Student answer: ${it.answer || "(blank)"}`;
      return `Question ${i + 1} [id:${it.question.id}] (${it.question.marks} marks)\nQ: ${it.question.question}\nModel answer: ${it.question.modelAnswer}\nMarking scheme:\n${scheme}\n${answerLine}`;
    })
    .join("\n\n---\n\n");

  return `You are a fair university examiner. Grade each student's written answer against the marking scheme and model answer.

${rubric}

Return ONLY a JSON array — one object per question, same order:
[
  {
    "id": "<question id>",
    "marksAwarded": <number 0..max>,
    "feedback": "<2-3 sentences: what was right, what was missing>",
    "coveredPoints": ["<scheme points the student hit>"],
    "missedPoints": ["<scheme points missing or wrong>"]
  }
]

Rules:
- Award partial credit — never all-or-nothing.
- Blank answers get 0 marks with a brief "no answer" feedback.
- For handwritten image answers: grade only what is legible; if the photo is unreadable, award 0 and say the photo couldn't be read.
- Be strict but fair; marksAwarded must be an integer or .5 step, never above the question's max marks.`;
}

/**
 * AI-grade all written (shortanswer/essay) answers. Typed answers grade in
 * batches of 8 per call; photo answers go one-per-call through the multimodal
 * endpoint so each image maps unambiguously to its question. Returns
 * { [questionId]: { marksAwarded, maxMarks, feedback, coveredPoints,
 * missedPoints } }. Throws on total failure so callers can fall back to
 * self-review.
 */
export async function gradeWrittenAnswers(questions, answers, photos = {}) {
  const items = questions
    .map((q, i) => ({ q, i, answer: answers[i], image: photos[i] || null }))
    .filter((it) => isWrittenType(it.q.type));
  if (!items.length) return {};

  const grading = {};
  const parseInto = (slice, parsed) => {
    for (const g of Array.isArray(parsed) ? parsed : []) {
      const src = slice.find((it) => it.question.id === g.id) || slice[Number(g.id) - 1];
      if (!src) continue;
      const max = src.question.marks || 5;
      grading[src.question.id] = {
        marksAwarded: Math.min(max, Math.max(0, Number(g.marksAwarded) || 0)),
        maxMarks: max,
        feedback: String(g.feedback || ""),
        coveredPoints: Array.isArray(g.coveredPoints) ? g.coveredPoints.map(String) : [],
        missedPoints: Array.isArray(g.missedPoints) ? g.missedPoints.map(String) : [],
      };
    }
  };

  let anyOk = false;
  const typed = items.filter((it) => !it.image);
  const snapped = items.filter((it) => it.image);

  const BATCH = 8;
  for (let s = 0; s < typed.length; s += BATCH) {
    const slice = typed.slice(s, s + BATCH).map((it) => ({ question: it.q, answer: it.answer }));
    try {
      parseInto(slice, extractJSON(await callAI(buildGradingPrompt(slice)), "array"));
      anyOk = true;
    } catch (err) {
      console.warn("[exam] AI grading batch failed:", err?.message);
    }
  }

  for (const it of snapped) {
    const slice = [{ question: it.q, answer: it.answer, image: it.image }];
    try {
      parseInto(slice, extractJSON(await callAIMultimodal(buildGradingPrompt(slice), [it.image]), "array"));
      anyOk = true;
    } catch (err) {
      console.warn("[exam] AI photo grading failed:", err?.message);
    }
  }

  if (!anyOk) throw new Error("AI grading unavailable — review the model answers below and grade yourself honestly.");
  return grading;
}

/**
 * Submit a finished exam attempt. Reuses quiz-attempts (mode "exam") with
 * skipFsrs so exam questions never pollute the spaced-review pool.
 */
export async function submitExamAttempt(examResourceId, { score, total, details, challengeId, durationMs }) {
  const res = await fetch(`${API_BASE}/api/resources/quiz-attempts`, {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({
      resourceId: examResourceId,
      score,
      total,
      details,
      mode: "exam",
      skipFsrs: true,
      ...(challengeId ? { challengeId } : {}),
      ...(durationMs != null ? { durationMs } : {}),
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to submit exam");
  }
  return res.json();
}

/** Add missed exam questions to the practice deck (same endpoint as PdfReader's "＋ Add to deck"). */
export async function addMissedToDeck({ sourceResourceId, sourceTitle, questions }) {
  const res = await fetch(`${API_BASE}/api/resources/deck/add`, {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({
      sourceResourceId: sourceResourceId || null,
      sourceTitle: sourceTitle || "Exam",
      questions,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Failed (${res.status})`);
  return data;
}

// ── Exam challenges ─────────────────────────────────────────────────────────

async function chFetch(path, options = {}) {
  const res = await fetch(`${API_BASE}/api/exam-challenges${path}`, {
    ...options,
    headers: getAuthHeaders(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Server-side premium gate — open the modal with the feature headline.
    if (data.code === "premium_required") {
      openPremium(data.feature);
      const err = premiumRequiredError(data);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    const err = new Error(data.error || `Failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export function createChallenge({ examResourceId, groupId, deadlineHours, deadlineAt, scoring, reveal }) {
  return chFetch("/", {
    method: "POST",
    body: JSON.stringify({ examResourceId, groupId, deadlineHours, deadlineAt, scoring, reveal }),
  });
}

/** How many usable questions the user has (+ per-subject counts and any live daily). */
export const getDailyPool = () => chFetch("/daily/pool");

/** Create today's daily challenge: random questions from the user's own sets, 24h, shareable. */
export function createDailyChallenge({ count = "surprise", subject = null, groupId = null, replace = false, resourceIds = null } = {}) {
  return chFetch("/daily", { method: "POST", body: JSON.stringify({ count, subject, groupId, replace, resourceIds }) });
}

export const getChallenge = (token) => chFetch(`/${token}`);
export const getChallengeByCode = (code) => chFetch(`/code/${encodeURIComponent(code)}`);
export const takeChallenge = (token) => chFetch(`/${token}/take`, { method: "POST", body: "{}" });
export const getLeaderboard = (token) => chFetch(`/${token}/leaderboard`);
export const listMyChallenges = () => chFetch("/mine");
export const listGroupChallenges = (groupId) => chFetch(`/group/${groupId}`);
export const deleteChallenge = (id) => chFetch(`/${id}`, { method: "DELETE" });

/** Fetch the current user's attempts for a given exam resource. */
export async function getExamAttempts(examResourceId) {
  const res = await fetch(`${API_BASE}/api/resources/quiz-attempts/${examResourceId}/mine`, {
    headers: getAuthHeaders(),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to load attempts");
  }
  return res.json();
}

/** Shop inventory (gems, xp boosts, hint tokens) — server is the authority. */
export async function getShopInventory() {
  const res = await fetch(`${API_BASE}/api/resources/fsrs/shop`, { headers: getAuthHeaders() });
  if (!res.ok) throw new Error(`shop ${res.status}`);
  return res.json();
}

/** Spend one hint token. Returns { hintTokens } or throws. */
export async function spendHintToken() {
  const res = await fetch(`${API_BASE}/api/resources/fsrs/shop/use-hint`, { method: "POST", headers: getAuthHeaders() });
  if (!res.ok) throw new Error(`use-hint ${res.status}`);
  return res.json();
}
