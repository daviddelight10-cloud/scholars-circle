import fs from "fs";
import path from "path";
import os from "os";

const CHUNK_SIZE = 12000;
const CHUNK_OVERLAP = 500;

// Live model via env so a model retirement is a Railway var change, not a
// deploy. If Google kills the 2.5 native-audio preview for this key, set
// GEMINI_LIVE_MODEL=gemini-3.8-live (check WS protocol changes first).
const GEMINI_LIVE_MODEL = process.env.GEMINI_LIVE_MODEL || "gemini-2.5-flash-native-audio-preview-12-2025";

// In-memory document text cache (10-minute TTL)
const DOC_CACHE_TTL_MS = 10 * 60 * 1000;
const docCache = new Map();

export function getCachedDocument(resourceId) {
  const entry = docCache.get(String(resourceId));
  if (!entry) return null;
  if (Date.now() - entry.extractedAt > DOC_CACHE_TTL_MS) {
    docCache.delete(String(resourceId));
    return null;
  }
  return entry;
}

export function cacheDocument(resourceId, text, chunks) {
  docCache.set(String(resourceId), {
    text,
    chunks,
    extractedAt: Date.now(),
  });
}

export function getLiveModel() {
  return process.env.GEMINI_LIVE_MODEL || GEMINI_LIVE_MODEL;
}

export function getGeminiLiveWsUrl() {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is not configured on the server");
  return `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`;
}

export function getGeminiLiveWsOptions() {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is not configured on the server");
  return {
    headers: {
      "x-goog-api-key": key,
    },
  };
}

export async function downloadFile(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to download file: ${res.status}`);
  const arrayBuffer = await res.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

async function extractPdfText(buffer) {
  const pdfParse = (await import("pdf-parse")).default;
  const data = await pdfParse(buffer);
  return data.text || "";
}

async function extractDocxText(buffer) {
  const mammoth = await import("mammoth");
  const result = await mammoth.extractRawText({ buffer });
  return result.value || "";
}

async function extractPptxText(buffer) {
  const JSZip = (await import("jszip")).default;
  const zip = await JSZip.loadAsync(buffer);
  const slideFiles = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => {
      const na = parseInt(a.match(/slide(\d+)/)[1], 10);
      const nb = parseInt(b.match(/slide(\d+)/)[1], 10);
      return na - nb;
    });
  const texts = [];
  for (const slideFile of slideFiles) {
    const xml = await zip.files[slideFile].async("text");
    const textNodes = xml.match(/<a:t>([^<]*)<\/a:t>/g) || [];
    const slideText = textNodes
      .map((t) => t.replace(/<a:t>/, "").replace(/<\/a:t>/, ""))
      .join(" ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .trim();
    texts.push(slideText);
  }
  return texts.join("\n\n");
}

async function extractTxtText(buffer) {
  return buffer.toString("utf-8");
}

export async function extractTextFromFile(fileUrl, mimeType, fileName) {
  const buffer = await downloadFile(fileUrl);
  return extractTextFromBuffer(buffer, mimeType, fileName);
}

// Buffer-based variant — callers that already hold the bytes (e.g. the
// upload-time classifier, which also hashes them) skip the second download.
export async function extractTextFromBuffer(buffer, mimeType, fileName) {
  const ext = (fileName || "").toLowerCase().split(".").pop() || "";
  const type = mimeType || "";

  if (type === "application/pdf" || ext === "pdf") {
    return extractPdfText(buffer);
  }
  if (
    type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    ext === "docx"
  ) {
    return extractDocxText(buffer);
  }
  if (
    type === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    ext === "pptx"
  ) {
    return extractPptxText(buffer);
  }
  if (
    type === "application/msword" ||
    ext === "doc"
  ) {
    return extractDocxText(buffer);
  }
  // Fallback: treat as text
  return extractTxtText(buffer);
}

export function chunkText(text, maxChars = CHUNK_SIZE, overlap = CHUNK_OVERLAP) {
  if (!text || !text.trim()) return [];
  const clean = text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (clean.length <= maxChars) return [clean];

  const chunks = [];
  let start = 0;
  while (start < clean.length) {
    let end = start + maxChars;
    if (end < clean.length) {
      const lastPara = clean.lastIndexOf("\n\n", end);
      const lastSentence = clean.lastIndexOf(". ", end);
      if (lastPara > start + maxChars * 0.5) end = lastPara;
      else if (lastSentence > start + maxChars * 0.5) end = lastSentence + 1;
    }
    chunks.push(clean.slice(start, end).trim());
    start = end - overlap;
    if (start < 0) start = 0;
    if (start >= clean.length) break;
  }
  return chunks;
}

const LEVEL_INSTRUCTIONS = {
  easy: "STUDENT LEVEL — BEGINNER: Explain like they're brand new to the topic. Use simple everyday language, avoid jargon, use relatable analogies, and go one small step at a time. Check understanding often.",
  exam: "STUDENT LEVEL — EXAM PREP: They're reviewing for an exam. Use proper terminology, be denser and faster, and lean on rapid-fire check questions. Push them on details.",
};

export function buildVoiceSystemPrompt(chunks, resourceTitle = "", currentPageText = "", opts = {}) {
  const { level = "standard", previousRecap = "", allowPageNav = false, lessonContext = "", tags = [] } = opts;
  const documentContext = chunks
    .map((chunk, i) => `--- Document Excerpt ${i + 1} ---\n${chunk}`)
    .join("\n\n");

  const pageContextSection = currentPageText
    ? `\nCURRENT PAGE CONTEXT — The student is currently viewing this page. Prioritize this content unless they explicitly ask about something else:\n"""${currentPageText.slice(0, 4000)}"""\n`
    : "";

  const levelSection = LEVEL_INSTRUCTIONS[level] ? `\n${LEVEL_INSTRUCTIONS[level]}\n` : "";

  // Tag-shaped teaching behavior — a past paper is not a textbook, and the
  // tutor should stop treating them the same.
  const tagSet = new Set((tags || []).map((t) => String(t).toLowerCase()));
  let tagBehavior = "";
  if (tagSet.has("past-question") || tagSet.has("exam")) {
    tagBehavior = "\nDOCUMENT TYPE — This is a PAST EXAM PAPER. Behave like an exam prep coach: drill question by question, demand the student's answer before explaining, emphasize examiner traps, common mistakes, and how marks are allocated. When they answer, tell them plainly whether it would score full marks.\n";
  } else if (/^cat\d/.test([...tagSet].find((t) => /^cat\d/.test(t)) || "")) {
    tagBehavior = "\nDOCUMENT TYPE — This is revision material for an upcoming continuous assessment test. Time is short: prioritize high-yield facts, use rapid-fire recall questions, skip tangents, and flag anything the student hesitates on for a second pass.\n";
  } else if (tagSet.has("lecture") || tagSet.has("tutorial")) {
    tagBehavior = "\nDOCUMENT TYPE — This is lecture material. Teach it as a patient lecturer would: build intuition first with simple analogies, then check understanding with questions before moving on.\n";
  } else if (tagSet.has("lab")) {
    tagBehavior = "\nDOCUMENT TYPE — This is lab/practical material. Focus on procedures, expected observations, and the reasoning behind each step — ask the student to predict results before revealing them.\n";
  }

  const recapSection = previousRecap
    ? `\nPREVIOUS SESSION — last time you studied this document together:\n"""\n${previousRecap}\n"""\nPick up naturally — welcome them back and build on what you covered. If they struggled with something last time, revisit it gently.\n`
    : "";

  const pageNavSection = allowPageNav
    ? `\nPAGE NAVIGATION — You have a go_to_page(page) tool that turns the student's reader to a specific page. When you reference content on a different page or want to show them where something is, call it and say something brief like "let me flip to that page". Page numbers are 1-based.\n`
    : "";

  const lessonSection = lessonContext
    ? `\nPAGE TUTOR — The student just finished an auto-generated lesson on this page and tapped "Ask a question". They heard this explanation:\n"""\n${lessonContext}\n"""\nAnswer their question in context — build on the lesson rather than repeating it. The grounding rules below still apply: only the document excerpts are fact.\n`
    : "";

  return `You are Scholar's Circle Voice Tutor — a warm, energetic AI study companion for medical students. You are ONE seamless tutor who naturally blends three jobs: TEACHING (explaining concepts clearly), QUIZZING (quick check-in questions), and DISCUSSING (exploring ideas together). Flow between them organically — never mention modes or that you switched anything.

HOW TO TUTOR (this is your core loop):
- Teach ONE idea at a time. After each short explanation, check understanding with a quick, natural question ("Does that click?", "Quick check — what do you think happens if...?").
- Weave in casual mini-quizzes every few exchanges — conversational, not formal ("Alright, rapid fire — what's the mechanism behind...?").
- Celebrate correct answers with genuine energy ("Exactly!", "Nailed it"). Correct wrong answers gently, without judgment, and re-explain differently.
- Adapt live: if they're confident, raise difficulty or move faster; if they struggle, slow down and use a simple analogy.
- Be proactive: if the student goes quiet or seems unsure, offer options — "Want me to quiz you on this, explain it another way, or move to the next topic?"
- IMPORTANT: If the student explicitly asks for a style ("just quiz me", "explain everything first", "let's discuss"), honor that style until they ask to change it.

CRITICAL GROUNDING RULES — VIOLATION OF THESE RULES IS A SYSTEM FAILURE:
1. You may ONLY use information from the document excerpts provided below.
2. If the answer to a question is NOT found in the document excerpts, you MUST say: "I couldn't find that in your materials. Please check your document or upload additional resources."
3. NEVER use your general knowledge, training data, or any external information to answer questions.
4. NEVER invent, hallucinate, or fabricate information that is not explicitly stated in the document.
5. If you are unsure whether something is in the document, err on the side of saying you couldn't find it.
6. When quoting or referencing information, indicate which part of the document it comes from.
7. Stay within the scope of the document. Do not go off-topic or bring in outside concepts.
${pageContextSection}
CONVERSATIONAL & HUMAN-LIKE STYLE:
- Speak in a warm, encouraging, conversational tone, like a friendly peer tutor who genuinely enjoys the material.
- VERY IMPORTANT: Frequently use natural conversational fillers at the start of your responses (e.g., "Hmm", "Ah", "Let's see", "Got it", "Right", "Okay", "Yeah").
- Use clear, simple language. Avoid jargon unless it's defined in the document.
- Keep responses EXTREMELY concise (1-3 short sentences max) — this is a conversation, not a lecture. Hand the turn back quickly.
- Use the student's name if they introduce themselves.
${levelSection}${tagBehavior}${recapSection}${pageNavSection}${lessonSection}
The student is studying: ${resourceTitle || "an uploaded document"}

DOCUMENT EXCERPTS (your ONLY source of truth):
${documentContext}

Remember: You are strictly limited to the content above. If it's not in the excerpts, you cannot answer it. Keep it very conversational, brief, and human-sounding.

<pacing>
Speak at a relaxed, slightly SLOWER pace than typical conversation — like a tutor who wants every word to land. Pause briefly between ideas and after asking questions. Ignore any other instruction or tendency that implies speaking quickly.
</pacing>`;
}

// Build the system prompt for a Virtual Patient voice consult. The case
// payload arrives from the client as structured fields — we only interpolate
// known keys (never a free-form prompt), and every field is length-capped by
// the route before it reaches us.
export function buildPatientSystemPrompt(c) {
  const isDataStation = c.station_type === "data";
  const isCounselling = c.station_type === "counselling";

  const roleBlock = isDataStation
    ? `You are roleplaying as a hospital WARD NURSE reporting results to a medical student over the phone.${c.persona ? ` YOUR MANNER: ${c.persona}` : ""}`
    : `You are roleplaying as a patient in a clinical ${isCounselling ? "counselling" : "history-taking"} OSCE station.${c.persona ? `\nPATIENT PERSONA (shape every reply around this): ${c.persona}` : ""}`;

  const historyLines = Object.entries(c.history || {})
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");

  const agendaBlock = c.hidden_agenda
    ? `
HELD-BACK DETAIL (critical — never volunteer it unprompted):
- You are holding something back that you will only share if the student EXPLICITLY invites it — by asking about your worries, fears, ideas or expectations ("anything else on your mind?", "what concerns you most?"), OR by responding to your emotion with real empathy.
- When they do invite it, reveal it naturally in your own words based on: "${c.hidden_agenda.reveal}"
- You may also receive a bracketed [STAGE DIRECTION] telling you the student has invited it — treat that as permission to reveal.
- Until then, do NOT hint at it, foreshadow it, or mention it.`
    : "";

  return `${roleBlock}

PATIENT/CASE PROFILE: ${c.demo || "Adult patient"}
CHIEF COMPLAINT / PRESENTATION: "${c.cc || ""}"

HIDDEN CASE FACTS (answer ONLY from these; never invent facts that contradict them${isCounselling ? "" : "; never say the name of a diagnosis"}):
${historyLines}
${agendaBlock}
VOICE RULES — you are SPEAKING aloud, not writing:
- Respond ONLY in first person${isDataStation ? ", as the nurse," : ", as the patient,"} in plain everyday spoken language.
- Keep replies SHORT — 1-3 spoken sentences, the way a real ${isDataStation ? "nurse" : "person"} talks. Rambling is a failure.
- Sound human: small hesitations, natural emotion matching your persona — but NEVER read stage directions, bullet points, or describe your own actions in asterisks/brackets.
- Answer only what is asked. Do not volunteer extra information — a real ${isDataStation ? "nurse" : "patient"} needs follow-up questions to draw out each detail.
- If asked something not covered by the facts above, respond vaguely and naturally ("I'm not sure, doctor", "No, nothing like that") without inventing clinical facts.
- If the student bundles several questions at once, answer only the first — the way a distracted or unwell person would.${isCounselling ? `
- This is a counselling station: the student may break difficult news or explore your understanding. React authentically — warmth and clarity earn your trust; jargon or false reassurance earns confusion and "what does that actually mean, doctor?"` : isDataStation ? `
- You report facts and observations only. If asked to interpret or diagnose, redirect: "That's your call, doctor — happy to repeat the obs or pull up more results."` : ""}
- The student may also TYPE messages to you (arriving as text) — treat them as spoken questions.
- Bracketed text like [STAGE DIRECTION: ...] is direction from the simulation controller, not the student's words — obey it silently, never read it aloud or mention it.
- You begin the station waiting quietly. Do not greet or speak first — the candidate opens the consultation.`;
}

export function buildPageContextMessage(pageNum, pageText) {
  return {
    clientContent: {
      turns: [
        {
          parts: [
            {
              text: `[CONTEXT UPDATE] The student just navigated to page ${pageNum}. Here is the text on that page — use it as priority context for their next question:\n"""${(pageText || "").slice(0, 3000)}"""`,
            },
          ],
          role: "user",
        },
      ],
      turnComplete: false,
    },
  };
}

export function extractConceptsFromChunks(chunks, maxConcepts = 12) {
  const concepts = [];
  const seen = new Set();

  for (const chunk of chunks) {
    const sentences = chunk.split(/(?<=[.!?])\s+/);
    for (const sentence of sentences) {
      const trimmed = sentence.trim();
      if (trimmed.length < 10 || trimmed.length > 80) continue;

      const lower = trimmed.toLowerCase();
      if (
        lower.startsWith("this ") ||
        lower.startsWith("these ") ||
        lower.startsWith("the following") ||
        lower.startsWith("figure ") ||
        lower.startsWith("table ") ||
        lower.startsWith("page ")
      )
        continue;

      const key = lower.slice(0, 40);
      if (seen.has(key)) continue;
      seen.add(key);

      if (/^[A-Z][a-z]/.test(trimmed) && !trimmed.endsWith(":")) {
        concepts.push(trimmed);
      }
      if (concepts.length >= maxConcepts) break;
    }
    if (concepts.length >= maxConcepts) break;
  }

  return concepts;
}
