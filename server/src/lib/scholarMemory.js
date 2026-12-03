// Scholar's long-term memory — a compact, student-visible, deletable summary.
//
// Design: the model never sees raw old transcripts (cost, privacy, drift). It
// sees one short rolling summary, rewritten every few turns from the latest
// exchange. Facts only — what the student studies, what they struggle with,
// how they like to be taught. No sensitive personal data is stored: the
// refresh prompt forbids it and the student can read and wipe the summary.

import { prisma } from "../db.js";
import { getProfileLine, getWeakTopics } from "./scholarRetrieval.js";

const MODEL = process.env.SCHOLAR_MODEL || "z-ai/glm-5.3-flash";
const REFRESH_EVERY_TURNS = 4;
const MAX_SUMMARY = 900;
const MAX_CHAT_MESSAGES = 40;

export async function loadMemory(userId) {
  const row = await prisma.scholarMemory.findUnique({ where: { userId } }).catch(() => null);
  return { summary: row?.summary || "", style: row?.style || {}, turns: row?.turns || 0 };
}

export async function saveStyle(userId, patch) {
  const cur = await loadMemory(userId);
  const style = { ...(cur.style || {}), ...patch };
  await prisma.scholarMemory.upsert({
    where: { userId },
    create: { userId, style },
    update: { style },
  });
  return style;
}

export async function wipeMemory(userId) {
  await prisma.scholarMemory.deleteMany({ where: { userId } });
  await prisma.scholarChat.deleteMany({ where: { userId } });
}

export async function loadChat(userId) {
  const row = await prisma.scholarChat.findUnique({ where: { userId } }).catch(() => null);
  return Array.isArray(row?.messages) ? row.messages : [];
}

// Trim what the client sends: persisted rows must stay small and well-formed.
export function sanitizeChat(messages) {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-MAX_CHAT_MESSAGES)
    .map((m) => ({
      role: m.role,
      content: m.content.slice(0, 6000),
      ...(Array.isArray(m.materials) && m.materials.length ? { materials: m.materials.slice(0, 6) } : {}),
      ...(Array.isArray(m.actions) && m.actions.length ? { actions: m.actions.slice(0, 4) } : {}),
    }));
}

export async function saveChat(userId, messages) {
  const clean = sanitizeChat(messages);
  await prisma.scholarChat.upsert({
    where: { userId },
    create: { userId, messages: clean },
    update: { messages: clean },
  });
  return clean.length;
}

/**
 * Everything the model should know about the student, built server-side so a
 * tampered client can't inject fake "facts" into the system prompt.
 */
export async function buildStudentContext(userId, { clientMood } = {}) {
  const now = new Date();
  const [profile, memory, weak, exams, due] = await Promise.all([
    getProfileLine(userId).catch(() => ""),
    loadMemory(userId),
    getWeakTopics(userId, 4).catch(() => []),
    prisma.userCoursePref.findMany({
      where: { userId, examDate: { gte: now } },
      select: { courseCode: true, examDate: true },
      orderBy: { examDate: "asc" },
      take: 3,
    }).catch(() => []),
    prisma.pdfReviewItem.count({ where: { userId, dueAt: { lte: now } } }).catch(() => 0),
  ]);
  const lines = [];
  if (profile) lines.push(`- ${profile}`);
  if (memory.summary) lines.push(`- What you remember about them from past sessions: ${memory.summary}`);
  if (due > 0) lines.push(`- ${due} flashcards due for review`);
  for (const e of exams) {
    const d = Math.max(0, Math.ceil((new Date(e.examDate) - now) / 86400000));
    lines.push(`- ${e.courseCode} exam in ${d} day${d === 1 ? "" : "s"}`);
  }
  if (weak.length) {
    lines.push(`- Keeps missing: ${weak.map((w) => w.misses ? `${w.topic} (${w.misses} misses)` : `${w.topic} (${w.masteryPct}% mastery)`).join("; ")}`);
  }
  if (clientMood && /^[\p{L}\p{N} '’-]{1,24}$/u.test(clientMood)) lines.push(`- Mood check-in today: ${clientMood}`);
  return { text: lines.join("\n"), style: memory.style || {}, turnsSinceRefresh: memory.turns };
}

// ── Rolling summary refresh ───────────────────────────────────────────────
async function callSummarizer(prompt) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) return "";
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}`, "X-Title": "Scholar's Circle" },
    body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: prompt }], max_tokens: 500, reasoning: { effort: "low" } }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) return "";
  const data = await response.json().catch(() => ({}));
  return String(data.choices?.[0]?.message?.content || "").trim();
}

/**
 * Called after each chat turn (fire-and-forget). Counts turns and, every few,
 * rewrites the summary from the old summary + the recent exchange.
 */
export async function noteTurn(userId, recent) {
  const row = await prisma.scholarMemory.upsert({
    where: { userId },
    create: { userId, turns: 1 },
    update: { turns: { increment: 1 } },
  });
  if (row.turns < REFRESH_EVERY_TURNS) return;

  const transcript = recent
    .slice(-8)
    .map((m) => `${m.role === "user" ? "Student" : "Scholar"}: ${String(m.content || "").slice(0, 500)}`)
    .join("\n");
  const prompt =
    `You maintain a short memory note about a university student, for their study assistant.\n` +
    `Update the note using the recent conversation. Keep ONLY durable study-relevant facts: courses/topics they study, ` +
    `what they find hard, what they already know well, how they like to be taught (e.g. wants analogies, prefers short answers), ` +
    `exam goals. NEVER store contact details, health/medical history of the student, finances, passwords, relationships or any ` +
    `other personal data. Drop anything outdated. Max ${MAX_SUMMARY} characters, plain sentences, no preamble.\n\n` +
    `CURRENT NOTE:\n${row.summary || "(empty)"}\n\nRECENT CONVERSATION:\n${transcript}\n\nUPDATED NOTE:`;
  const next = (await callSummarizer(prompt)).replace(/^["'\s]+|["'\s]+$/g, "").slice(0, MAX_SUMMARY);
  if (!next) return;
  await prisma.scholarMemory.update({ where: { userId }, data: { summary: next, turns: 0 } });
}
