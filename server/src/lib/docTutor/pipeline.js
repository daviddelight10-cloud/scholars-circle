// Doc Tutor pipeline — analysis pass + per-chapter generation.
// Input prep turns the per-page extracted text into model-ready blocks;
// generation itself lives in generate.js.
import { generateStructured, validateAnalysis, validateChapter } from "./generate.js";
import { ANALYSIS_SYSTEM, ANALYSIS_SCHEMA, CHAPTER_SYSTEM, CHAPTER_SCHEMA } from "./prompts.js";

const ANALYSIS_INPUT_CAP = 55000;  // ~13k tokens — comfortable for analysis
const CHAPTER_INPUT_CAP = 24000;   // a chapter's pages rarely exceed this
const MIN_DOC_TEXT = 800;          // below this the document is effectively unreadable

// Whole-document text with page markers, truncated at a page boundary.
export function analysisInput(pages, resourceTitle) {
  let used = 0;
  const parts = [];
  let coveredPages = 0;
  for (let i = 0; i < pages.length; i++) {
    const text = (pages[i] || "").trim();
    if (!text) continue;
    const block = `[p${i + 1}] ${text}`;
    if (used + block.length > ANALYSIS_INPUT_CAP) break;
    parts.push(block);
    used += block.length;
    coveredPages = i + 1;
  }
  const truncated = coveredPages < pages.length;
  return {
    text: parts.join("\n\n"),
    coveredPages,
    truncated,
    totalChars: used,
    header: `Document: "${resourceTitle || "lecture notes"}" — ${pages.length} page${pages.length === 1 ? "" : "s"}${truncated ? ` (text beyond page ${coveredPages} did not fit — plan the course for pages 1-${coveredPages} only)` : ""}.\n\n`,
  };
}

// Chapter-range text with page markers.
export function chapterInput(pages, pageStart, pageEnd) {
  const parts = [];
  let used = 0;
  for (let i = pageStart - 1; i <= Math.min(pageEnd - 1, pages.length - 1); i++) {
    const text = (pages[i] || "").trim();
    if (!text) continue;
    const block = `[p${i + 1}] ${text}`;
    if (used + block.length > CHAPTER_INPUT_CAP) {
      // Take what fits of the final page rather than dropping it entirely.
      const room = CHAPTER_INPUT_CAP - used - 20;
      if (room > 400) parts.push(block.slice(0, room) + "…");
      break;
    }
    parts.push(block);
    used += block.length;
  }
  return parts.join("\n\n");
}

export function hasEnoughText(pages) {
  const total = (pages || []).reduce((n, p) => n + (p || "").trim().length, 0);
  return total >= MIN_DOC_TEXT;
}

// ── Pass 1: analysis ──────────────────────────────────────────────────────
export async function analyzeDocument(pages, resourceTitle) {
  const input = analysisInput(pages, resourceTitle);
  if (!input.text || input.text.length < MIN_DOC_TEXT) {
    return { ok: false, error: "not enough readable text", scanlike: true };
  }
  const userText = input.header +
    `Here is the document's full extracted text with page markers:\n"""\n${input.text}\n"""\n\n` +
    `Plan the course now — return the JSON object.`;
  const r = await generateStructured({
    system: ANALYSIS_SYSTEM,
    schema: ANALYSIS_SCHEMA,
    userText,
    maxTokens: 3000,
  });
  if (!r.ok) return { ok: false, error: r.error };
  const v = validateAnalysis(r.parsed, input.truncated ? input.coveredPages : pages.length);
  if (!v.ok) return { ok: false, error: `analysis shape: ${v.problems.join(", ")}` };
  return { ok: true, analysis: v.analysis, source: r.source, model: r.model, tokensIn: r.tokensIn, tokensOut: r.tokensOut, coveredPages: input.coveredPages || pages.length, truncated: input.truncated };
}

// ── Pass 2: one chapter ───────────────────────────────────────────────────
export async function generateChapter({ pages, chapter, courseTitle, docType, chapterCount }) {
  const rangeText = chapterInput(pages, chapter.pageStart, chapter.pageEnd);
  if (!rangeText || rangeText.length < 120) {
    return { ok: false, error: "no readable text in this chapter's page range" };
  }
  const userText =
    `Course: "${courseTitle}" (${docType || "document"}). This is chapter ${chapter.index + 1} of ${chapterCount}: "${chapter.title}" — ${chapter.subtitle}\n` +
    `Its pages in the document: ${chapter.pageStart}–${chapter.pageEnd}. Its role: ${chapter.hook}\n\n` +
    `The document text for this chapter's pages:\n"""\n${rangeText}\n"""\n\n` +
    `Write the chapter now — return the JSON object.`;
  const r = await generateStructured({
    system: CHAPTER_SYSTEM,
    schema: CHAPTER_SCHEMA,
    userText,
    maxTokens: 8192,
  });
  if (!r.ok) return { ok: false, error: r.error };
  const v = validateChapter(r.parsed, { pageStart: chapter.pageStart, pageEnd: chapter.pageEnd });
  if (!v.ok) return { ok: false, error: `chapter shape: ${v.problems.join(", ")}` };
  return { ok: true, content: v.content, source: r.source, model: r.model, tokensIn: r.tokensIn, tokensOut: r.tokensOut };
}
