// Doc Tutor generation engine — text-only calls (the extracted document text
// is the input; no page images needed for course writing). Gemini first for
// proven structured-output adherence, GLM via OpenRouter as fallback — same
// orchestration pattern as the page tutor, minus the visual inputs.
import { ANALYSIS_SYSTEM, ANALYSIS_SCHEMA, CHAPTER_SYSTEM, CHAPTER_SCHEMA } from "./prompts.js";

const GEMINI_MODEL = process.env.DOC_TUTOR_MODEL || "gemini-3.8-flash";
const GLM_MODEL = process.env.DOC_TUTOR_GLM_MODEL || "z-ai/glm-5.3-flash";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extractJson(text) {
  const clean = String(text || "").replace(/```(?:json)?/gi, "").trim();
  try { return JSON.parse(clean); } catch {}
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try { return JSON.parse(clean.slice(start, end + 1)); } catch {}
  }
  return null;
}

// ── Gemini structured call ────────────────────────────────────────────────
async function callGemini({ system, schema, userText, maxTokens = 8192 }) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { ok: false, error: "no-key", retriable: false };
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts: [{ text: userText }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: schema,
      temperature: 0.4,
      maxOutputTokens: maxTokens,
      thinkingConfig: { thinkingLevel: "low" },
    },
  };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${key}`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000), // chapters write up to 8k tokens — needs headroom
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        error: data?.error?.message || `gemini ${res.status}`,
        retriable: res.status === 429 || res.status >= 500,
      };
    }
    const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    const usage = data?.usageMetadata || {};
    return {
      ok: true,
      text,
      tokensIn: usage.promptTokenCount || 0,
      tokensOut: (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0),
      model: GEMINI_MODEL,
    };
  } catch (err) {
    return { ok: false, error: err.message, retriable: true };
  }
}

// ── GLM fallback ──────────────────────────────────────────────────────────
async function callGLM({ system, schema, userText, maxTokens = 8192 }) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return { ok: false, error: "no-openrouter-key", retriable: false };
  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
        "HTTP-Referer": process.env.FRONTEND_URL || "https://scholars-circle.vercel.app",
        "X-Title": "Scholar's Circle Doc Tutor",
      },
      body: JSON.stringify({
        model: GLM_MODEL,
        messages: [
          { role: "system", content: system },
          { role: "user", content: `${userText}\n\nRespond with a single JSON object (no markdown, no commentary) with exactly this shape:\n${JSON.stringify(schema)}` },
        ],
        temperature: 0.4,
        max_tokens: maxTokens,
        response_format: { type: "json_object" },
        reasoning: { effort: "low" },
      }),
      signal: AbortSignal.timeout(90_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        error: data?.error?.message || `openrouter ${res.status}`,
        retriable: res.status === 429 || res.status === 402 || res.status >= 500,
      };
    }
    const text = data?.choices?.[0]?.message?.content || "";
    const usage = data?.usage || {};
    return {
      ok: true,
      text,
      tokensIn: usage.prompt_tokens || 0,
      tokensOut: usage.completion_tokens || 0,
      model: data?.model || GLM_MODEL,
    };
  } catch (err) {
    return { ok: false, error: err.message, retriable: true };
  }
}

// Generate structured JSON with the Gemini→GLM fallback chain and one retry
// per engine. Returns { ok, parsed, source, model, tokensIn, tokensOut, error }.
export async function generateStructured({ system, schema, userText, maxTokens = 8192 }) {
  const engines = [];
  if (process.env.GEMINI_API_KEY) engines.push({ name: "gemini", fn: callGemini });
  if (process.env.OPENROUTER_API_KEY && process.env.DOC_TUTOR_FALLBACK !== "off") engines.push({ name: "glm", fn: callGLM });
  if (!engines.length) return { ok: false, error: "no AI keys configured" };

  let lastErr = "generation failed";
  for (const engine of engines) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await sleep(2500);
      const r = await engine.fn({ system, schema, userText, maxTokens });
      if (!r.ok) { lastErr = `${engine.name}: ${r.error}`; if (!r.retriable) break; continue; }
      const parsed = extractJson(r.text);
      if (parsed) {
        return { ok: true, parsed, source: engine.name, model: r.model, tokensIn: r.tokensIn, tokensOut: r.tokensOut };
      }
      lastErr = `${engine.name}: unparseable JSON`;
    }
  }
  return { ok: false, error: lastErr };
}

// ── Validation + normalization ────────────────────────────────────────────
// The cache serves whatever we persist — normalize hard here so bad shapes
// can never reach students.

export function validateAnalysis(raw, totalPages) {
  if (!raw || typeof raw !== "object") return { ok: false, problems: ["not an object"] };
  const problems = [];
  const chapters = (Array.isArray(raw.chapters) ? raw.chapters : []).map((c, i) => {
    let ps = Math.max(1, Math.round(Number(c?.pageStart) || 1));
    let pe = Math.max(ps, Math.round(Number(c?.pageEnd) || ps));
    if (totalPages > 0) {
      ps = Math.min(ps, totalPages);
      pe = Math.min(pe, totalPages);
    }
    return {
      index: i,
      title: String(c?.title || `Chapter ${i + 1}`).slice(0, 120),
      subtitle: String(c?.subtitle || "").slice(0, 200),
      hook: String(c?.hook || "").slice(0, 240),
      pageStart: ps,
      pageEnd: pe,
    };
  });
  if (chapters.length < 2) problems.push("too few chapters");
  const out = {
    course_title: String(raw.course_title || "Document course").slice(0, 120),
    pitch: String(raw.pitch || "").slice(0, 300),
    doc_type: ["lecture_slides", "textbook", "notes", "past_questions"].includes(raw.doc_type) ? raw.doc_type : "notes",
    chapters: chapters.slice(0, 12),
  };
  if (!problems.length && out.chapters.length >= 2) return { ok: true, analysis: out };
  return { ok: false, problems: problems.length ? problems : ["no usable chapters"], analysis: out };
}

export function validateChapter(raw, { pageStart, pageEnd } = {}) {
  if (!raw || typeof raw !== "object") return { ok: false, problems: ["not an object"] };
  const problems = [];
  const clampPage = (p) => {
    const n = Math.round(Number(p) || 0);
    if (pageStart && pageEnd) return Math.max(pageStart, Math.min(pageEnd, n));
    return n;
  };
  const sections = (Array.isArray(raw.sections) ? raw.sections : []).slice(0, 5).map((s, i) => ({
    id: typeof s?.id === "string" && s.id ? s.id : `s${i + 1}`,
    heading: String(s?.heading || `Part ${i + 1}`).slice(0, 140),
    explanation: String(s?.explanation || "").trim().slice(0, 5000),
    narration: String(s?.narration || s?.explanation || "").trim().slice(0, 2200),
    terms: (Array.isArray(s?.terms) ? s.terms : []).slice(0, 6).map((t) => ({
      term: String(t?.term || "").slice(0, 80),
      meaning: String(t?.meaning || "").slice(0, 200),
    })).filter((t) => t.term && t.meaning),
    anchor_pages: (Array.isArray(s?.anchor_pages) ? s.anchor_pages : []).map(clampPage).filter((n) => n > 0).slice(0, 8),
    memory_hook: typeof s?.memory_hook === "string" && s.memory_hook.trim() ? s.memory_hook.trim().slice(0, 600) : null,
    exam_trap: typeof s?.exam_trap === "string" && s.exam_trap.trim() ? s.exam_trap.trim().slice(0, 600) : null,
    source: s?.source === "added_context" ? "added_context" : "on_page",
  })).filter((s) => s.explanation.length > 40);
  if (!sections.length) problems.push("no usable sections");

  const ca = raw.clinical_anchor || {};
  const clinical_anchor = {
    scenario: String(ca.scenario || "").trim().slice(0, 1200),
    question: String(ca.question || "").trim().slice(0, 300),
    answer: String(ca.answer || "").trim().slice(0, 900),
  };
  if (!clinical_anchor.scenario || !clinical_anchor.answer) problems.push("no clinical anchor");

  const recall = (Array.isArray(raw.recall) ? raw.recall : []).map((r) => {
    const options = (Array.isArray(r?.options) ? r.options : []).map((o) => String(o || "").trim()).filter(Boolean).slice(0, 4);
    const ci = Number.isInteger(r?.correct_index) ? r.correct_index : -1;
    const isMcq = options.length === 4 && ci >= 0 && ci < 4;
    return {
      question: String(r?.question || "").trim().slice(0, 500),
      answer: String(r?.answer || "").trim().slice(0, 500),
      options: isMcq ? options : null,
      correct_index: isMcq ? ci : -1,
    };
  }).filter((r) => r.question && r.answer).slice(0, 4);
  if (recall.length < 2) problems.push("too few recall items");

  const content = {
    sections,
    clinical_anchor: clinical_anchor.scenario ? clinical_anchor : null,
    key_points: (Array.isArray(raw.key_points) ? raw.key_points : []).map((k) => String(k || "").trim()).filter(Boolean).slice(0, 5),
    recall,
    diagram_refs: (Array.isArray(raw.diagram_refs) ? raw.diagram_refs : []).slice(0, 6).map((d) => ({
      page: clampPage(d?.page),
      what: String(d?.what || "").slice(0, 160),
    })).filter((d) => d.page > 0 && d.what),
  };
  return { ok: problems.length === 0, problems, content };
}

export { ANALYSIS_SYSTEM, ANALYSIS_SCHEMA, CHAPTER_SYSTEM, CHAPTER_SCHEMA };
