// Layer-2 auto-tagging: reads the actual content of an uploaded document and
// classifies it (past question? CAT material? lecture notes?) so files named
// "document(3).pdf" still land in the tag system. Runs async after upload —
// failures are silent and never affect the upload itself.
//
// Hard rules:
// 1. Never overwrite human decisions — tags apply only while resource.tags
//    is empty at apply-time.
// 2. Low confidence = no tags. Bad auto-tags erode trust in the filter row.
// 3. Classify once per file content: results cache by contentHash because
//    campuses pass around the same PDFs massively.

import crypto from "crypto";
import { prisma } from "../db.js";
import { downloadFile, extractTextFromBuffer } from "./voiceGrounding.js";

const GLM_MODEL = process.env.CLASSIFIER_MODEL || "z-ai/glm-5.3-flash";
const CONFIDENCE_THRESHOLD = 0.6;
const TEXT_SAMPLE_CHARS = 4000;
const MIN_EXTRACT_CHARS = 100; // below this it's a scan with no text layer — skip

const SYSTEM_PROMPT = `You classify academic documents for Nigerian university students. Given the opening text of a document, decide what kind of study material it is.

Output a single JSON object: { "tags": [...], "confidence": 0.0-1.0, "isPastQuestion": bool }

Tag vocabulary (use ONLY these, at most 3, only when clearly applicable):
- "past-question" — an actual exam/test paper: questions numbered for candidates, instructions like "answer all questions", time allocations, mark allocations, matric-number blanks
- "cat1"/"cat2"/"cat3"/"cat4" — continuous assessment test material when the paper/notes explicitly say which CAT number
- "exam" — final examination material specifically (not a CAT)
- "lecture" — lecture notes/slides teaching course content
- "lab" — laboratory/practical manual or report
- "tutorial" — tutorial questions or worked examples for practice

Rules:
- If the document is not academic course material, return empty tags.
- If you cannot tell confidently, return empty tags and low confidence.
- "past-question" requires real evidence (question numbering for candidates, exam instructions) — a document merely containing questions is not enough.
- confidence reflects how sure you are about the STRONGEST tag you chose.`;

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

const VALID_TAGS = new Set(["past-question", "cat1", "cat2", "cat3", "cat4", "exam", "lecture", "lab", "tutorial"]);

function sanitizeResult(raw) {
  if (!raw || typeof raw !== "object") return null;
  const tags = (Array.isArray(raw.tags) ? raw.tags : [])
    .map((t) => String(t || "").trim().toLowerCase())
    .filter((t) => VALID_TAGS.has(t))
    .slice(0, 3);
  const confidence = Math.max(0, Math.min(1, Number(raw.confidence) || 0));
  return { tags, confidence, isPastQuestion: raw.isPastQuestion === true || tags.includes("past-question") };
}

async function callClassifier(textSample, title, fileName) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return { ok: false, error: "no-openrouter-key" };
  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
        "HTTP-Referer": "https://scholars-circle.vercel.app",
        "X-Title": "Scholar's Circle Doc Classifier",
      },
      body: JSON.stringify({
        model: GLM_MODEL,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: `Document title: "${title || "unknown"}"\nFilename: "${fileName || "unknown"}"\n\nOpening text:\n"""\n${textSample}\n"""` },
        ],
        temperature: 0.1,
        max_tokens: 300,
        response_format: { type: "json_object" },
        reasoning: { effort: "low" },
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return { ok: false, error: `openrouter ${res.status}` };
    const data = await res.json().catch(() => ({}));
    const parsed = sanitizeResult(extractJson(data?.choices?.[0]?.message?.content));
    if (!parsed) return { ok: false, error: "unparseable response" };
    return { ok: true, ...parsed };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Classify one resource end-to-end. Returns "tagged" | "cached" | "skipped"
// | "failed" — never throws. Safe to fire-and-forget.
export async function classifyResourceTags(resourceId) {
  try {
    const resource = await prisma.resource.findUnique({
      where: { id: resourceId },
      select: { id: true, title: true, fileName: true, fileUrl: true, mimeType: true, contentType: true, tags: true, contentHash: true },
    });
    if (!resource || !resource.fileUrl) return "skipped";
    // Notes and AI-generated types aren't documents to classify
    if (!["pdf", "docx", "pptx", "doc", "txt"].includes((resource.contentType || "").toLowerCase())) return "skipped";
    if ((resource.tags || []).length > 0) return "skipped"; // human or Layer-1 already tagged

    // Download once — hash and extract from the same bytes
    const buffer = await downloadFile(resource.fileUrl);
    const contentHash = resource.contentHash || crypto.createHash("sha256").update(buffer).digest("hex");
    if (!resource.contentHash) {
      prisma.resource.update({ where: { id: resource.id }, data: { contentHash } }).catch(() => {});
    }

    // Cache hit — re-uploads of the same file are free
    const cached = await prisma.tagClassification.findUnique({ where: { contentHash } });
    let result = cached;
    if (!result) {
      const text = await extractTextFromBuffer(buffer, resource.mimeType, resource.fileName).catch(() => "");
      if (!text || text.trim().length < MIN_EXTRACT_CHARS) return "skipped"; // scan with no text layer
      const sample = text.slice(0, TEXT_SAMPLE_CHARS);
      const ai = await callClassifier(sample, resource.title, resource.fileName);
      if (!ai.ok) return "failed";
      result = await prisma.tagClassification.upsert({
        where: { contentHash },
        create: { contentHash, tags: ai.tags, confidence: ai.confidence, isPastQuestion: ai.isPastQuestion },
        update: {},
      });
    }

    // Confidence gate — below threshold the classifier abstains
    if (!result.tags.length || result.confidence < CONFIDENCE_THRESHOLD) return "skipped";

    // Apply only while the human hasn't tagged it themselves
    const updated = await prisma.resource.updateMany({
      where: { id: resource.id, tags: { isEmpty: true } },
      data: { tags: result.tags, tagsAutoApplied: true },
    });
    return updated.count > 0 ? "tagged" : "skipped";
  } catch (err) {
    console.warn(`[classify] ${resourceId} failed silently:`, err.message);
    return "failed";
  }
}
