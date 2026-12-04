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
  await prisma.scholarConversation.deleteMany({ where: { userId } }).catch(() => {});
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

// ── Multi-conversation history ────────────────────────────────────────────
// ScholarConversation replaced the single rolling ScholarChat thread. The
// legacy row migrates lazily: first access converts it into a conversation
// titled from its first user message, so nobody loses their chat.

const MAX_CONVERSATIONS = 50;

function deriveTitle(messages) {
  const firstUser = (messages || []).find((m) => m.role === "user");
  const raw = String(firstUser?.content || "").replace(/[#*`|>\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (!raw) return "New chat";
  return raw.length > 48 ? `${raw.slice(0, 48).replace(/\s+\S*$/, "")}…` : raw;
}

function derivePreview(messages) {
  const msgs = Array.isArray(messages) ? messages : [];
  const last = msgs[msgs.length - 1];
  return String(last?.content || "").replace(/\s+/g, " ").slice(0, 90);
}

async function migrateLegacyChat(userId) {
  try {
    const [legacy, count] = await Promise.all([
      prisma.scholarChat.findUnique({ where: { userId } }),
      prisma.scholarConversation.count({ where: { userId } }),
    ]);
    if (count > 0 || !legacy || !Array.isArray(legacy.messages) || !legacy.messages.length) return;
    await prisma.scholarConversation.create({
      data: {
        userId,
        title: deriveTitle(legacy.messages),
        messages: legacy.messages,
        preview: derivePreview(legacy.messages),
        msgCount: legacy.messages.length,
      },
    });
    await prisma.scholarChat.delete({ where: { userId } }).catch(() => {});
  } catch { /* table may not exist yet pre-deploy — conversations just start empty */ }
}

export async function listConversations(userId) {
  await migrateLegacyChat(userId);
  // Deliberately excludes the messages payload — the drawer only needs
  // denormalized title/preview/count, keeping this endpoint light.
  const rows = await prisma.scholarConversation.findMany({
    where: { userId },
    orderBy: { updatedAt: "desc" },
    take: MAX_CONVERSATIONS,
    select: { id: true, title: true, updatedAt: true, preview: true, msgCount: true },
  }).catch(() => []);
  return rows.map((r) => ({
    id: r.id,
    title: r.title || "New chat",
    updatedAt: r.updatedAt,
    count: r.msgCount,
    preview: r.preview,
  }));
}

export async function loadConversation(userId, id) {
  const row = await prisma.scholarConversation.findFirst({
    where: { id, userId },
    select: { id: true, title: true, messages: true, updatedAt: true },
  }).catch(() => null);
  if (!row) return null;
  return { id: row.id, title: row.title, updatedAt: row.updatedAt, messages: Array.isArray(row.messages) ? row.messages : [] };
}

export async function createConversation(userId) {
  // Reuse the newest empty conversation if one exists instead of stacking up
  // blank rows every time the ＋ button is tapped without typing.
  const empty = await prisma.scholarConversation.findFirst({
    where: { userId, msgCount: 0 },
    orderBy: { updatedAt: "desc" },
    select: { id: true, title: true, updatedAt: true },
  }).catch(() => null);
  if (empty) {
    // Bump updatedAt so the reused thread sorts to the top of the drawer.
    await prisma.scholarConversation.update({ where: { id: empty.id }, data: { updatedAt: new Date() } }).catch(() => {});
    return empty;
  }
  const row = await prisma.scholarConversation.create({
    data: { userId },
    select: { id: true, title: true, updatedAt: true },
  });
  // Prune anything beyond the cap — creation is the rare event, so the extra
  // indexed query here keeps the table bounded without taxing hot paths.
  const stale = await prisma.scholarConversation.findMany({
    where: { userId },
    orderBy: { updatedAt: "desc" },
    skip: MAX_CONVERSATIONS,
    select: { id: true },
  }).catch(() => []);
  if (stale.length) {
    await prisma.scholarConversation.deleteMany({ where: { id: { in: stale.map((r) => r.id) } } }).catch(() => {});
  }
  return row;
}

export async function saveConversation(userId, id, messages) {
  const clean = sanitizeChat(messages);
  // Ownership check is folded into the update — no row, no write.
  const existing = await prisma.scholarConversation.findFirst({ where: { id, userId }, select: { title: true } }).catch(() => null);
  if (!existing) return null;
  const data = {
    messages: clean,
    preview: derivePreview(clean),
    msgCount: clean.length,
  };
  if (!existing.title && clean.length) data.title = deriveTitle(clean);
  await prisma.scholarConversation.update({ where: { id }, data });
  return { saved: clean.length, title: data.title };
}

export async function deleteConversation(userId, id) {
  const res = await prisma.scholarConversation.deleteMany({ where: { id, userId } }).catch(() => ({ count: 0 }));
  return res.count > 0;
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
