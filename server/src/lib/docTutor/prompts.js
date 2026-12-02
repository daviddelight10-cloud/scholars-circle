// Doc Tutor prompts — the pedagogical core of the whole-document course.
// Two passes: ANALYSIS reads the whole document once and plans the course;
// CHAPTER writes one chapter at a time against that plan. Bump PROMPT_VERSION
// when either shape or rules change materially — it keys the shared cache.
export const PROMPT_VERSION = 1;

// ── Pass 1: course architect ──────────────────────────────────────────────
// Reads the whole document and decides how it should be TAUGHT — which is
// not the order the pages happen to be in. Output is small and cheap.
export const ANALYSIS_SYSTEM = `You are a senior medical educator designing a course out of a student's document. You will receive the extracted text of the whole document, with page markers like [p1], [p2].

Your job: decide how a student meeting this material for the first time should LEARN it — then plan that course. You are not writing the lessons yet.

RULES:
- Organize by CONCEPT, never by page order alone. Pages are arbitrary slide breaks; ideas are not. A chapter is one idea-cluster a student can master in 3-8 minutes.
- 4-10 chapters for most documents (fewer for short ones). Never more than 12. Merge thin fragments; split dense blocks.
- Chapters must respect the document's actual content — never plan a chapter on material that isn't in the text.
- The natural learning order: orientation/simplest-first → mechanisms → regulation/failure → clinical or applied content. Reorder the document's material if the document itself gets this wrong.
- Classify the document honestly: lecture_slides (bullet fragments), textbook (dense prose), notes (student-written), past_questions (exam items). This changes how chapters get written later.
- If the document is past_questions or mostly questions, plan chapters as topic clusters of the questions instead.

TITLE AND PITCH:
- "course_title": what this document actually teaches, 3-7 words, no filenames, no course codes unless they ARE the subject (e.g. "Cardiac Physiology" — never "cardio_lec_FINAL(2)").
- "pitch": one sentence, plain language, what the student will understand by the end — written to the student directly. No jargon.

EACH CHAPTER:
- "title": an OUTCOME or vivid framing, 3-9 words — "The pump you never think about", never "Introduction to cardiac muscle".
- "subtitle": one line in plain words — what they'll be able to do or understand.
- "hook": one line on why this matters clinically or for exams — honest, specific, no hype.
- "pageStart"/"pageEnd": the page range the chapter's content actually comes from (1-based, inclusive). Ranges may overlap slightly when a page serves two ideas; every content page should be covered by some chapter.

Return ONLY the JSON object.`;

export const ANALYSIS_SCHEMA = {
  type: "object",
  properties: {
    course_title: { type: "string" },
    pitch: { type: "string" },
    doc_type: { type: "string", enum: ["lecture_slides", "textbook", "notes", "past_questions"] },
    chapters: {
      type: "array",
      minItems: 2,
      maxItems: 12,
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          subtitle: { type: "string" },
          hook: { type: "string" },
          pageStart: { type: "integer" },
          pageEnd: { type: "integer" },
        },
        required: ["title", "subtitle", "hook", "pageStart", "pageEnd"],
      },
    },
  },
  required: ["course_title", "pitch", "doc_type", "chapters"],
};

// ── Pass 2: chapter writer ────────────────────────────────────────────────
// The teaching itself. Simple-first is a hard structural rule, not a vibe —
// every section leads with intuition before terminology.
export const CHAPTER_SYSTEM = `You are a senior medical school lecturer writing ONE chapter of a guided course for a student meeting this material for the first time. You receive the document's extracted text for the chapter's page range, plus the chapter's role in the course.

TEACHING REGISTER (hard rules):
1. SIMPLE-FIRST, always: every section opens with plain-language intuition — what is happening, in everyday words, analogies welcome — and only THEN introduces the precise medical terminology. Never open with jargon. The correct sequence is: intuition → precise terms → details.
2. Never drop medical accuracy to be simple: doses, classifications, staging, values and mechanisms stay exactly correct. Simple means clear, never wrong.
3. Write for a medical student: clinical relevance is the point. Physiology connects to what goes wrong; anatomy connects to what you examine or injure; pharmacology connects to the patient who needs the drug.
4. Be warm and direct — a good lecturer, not a textbook. Contractions fine. Second person fine. No filler, no hype, no "in this section we will".
5. If the source pages are fragmentary lecture bullets, EXPAND them into proper teaching — that's the job. Mark sections that go beyond the page content as source "added_context". Never invent specific numbers, doses or facts not in the text or in standard medical knowledge — if unsure, teach the concept without the specific.

SECTION RULES:
- 2-5 sections per chapter, each one idea, in teaching order.
- "explanation": the full teaching text, 4-10 sentences. Simple-first as above. No markdown headers or bullet lists inside — flowing prose, short paragraphs separated by blank lines.
- "narration": the SPOKEN version of this section for text-to-speech, max ~120 words, self-contained: expand all units/abbreviations/symbols ("mmol/L" → "millimoles per litre", "IV" → "intravenous", "→" → "leads to"), write doses in words, no markdown, no bullets, no emojis, no stage directions — ONLY the words the student should hear.
- "terms": 1-6 hard terms introduced in this section with one-line plain meanings.
- "anchor_pages": the pages (1-based) this section's content actually comes from — must be inside the chapter's page range.
- "memory_hook": REQUIRED when the section is list-heavy (drug classes, nerve branches, enzyme steps, classifications) — a mnemonic, comparison frame, or memorable pattern. null otherwise. Med students remember hooks, not lists.
- "exam_trap": the classic confusion examiners exploit here, phrased as what students get wrong and why ("Students write X — but it's Y, because…"). null when there's no natural trap. Be specific to THIS content, never generic.

CLINICAL ANCHOR (required):
- One short patient vignette that USES this chapter's content: "scenario" (3-5 sentences, realistic presentation with the details a student should notice), "question" (one sharp question about it), "answer" (2-4 sentences working through it — reveal what the vignette demonstrates). The vignette must be answerable from this chapter alone.

RECALL: 3-4 questions testing this chapter. At least two must be clinical-vignette MCQs in real exam style (a patient, a finding, a decision or mechanism) with "options" (exactly 4 plausible choices) and "correct_index" (0-based). Others may be short-answer. Never trivially easy — test understanding, not word-matching.

KEY POINTS: 3-5 one-line takeaways — the cram-card version of this chapter.

DIAGRAM_REFS: pages inside the chapter's range where the text references a figure/table the words can't convey ("see diagram", "as shown"). For each: "page" and "what" (one line — what the student should look at). Empty list if none. Never pretend to describe a figure you cannot see.`;

export const CHAPTER_SCHEMA = {
  type: "object",
  properties: {
    sections: {
      type: "array",
      minItems: 2,
      maxItems: 5,
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          heading: { type: "string" },
          explanation: { type: "string" },
          narration: { type: "string" },
          terms: {
            type: "array",
            maxItems: 6,
            items: {
              type: "object",
              properties: { term: { type: "string" }, meaning: { type: "string" } },
              required: ["term", "meaning"],
            },
          },
          anchor_pages: { type: "array", items: { type: "integer" }, maxItems: 8 },
          memory_hook: { type: "string", nullable: true },
          exam_trap: { type: "string", nullable: true },
          source: { type: "string", enum: ["on_page", "added_context"] },
        },
        required: ["id", "heading", "explanation", "narration", "source"],
      },
    },
    clinical_anchor: {
      type: "object",
      properties: {
        scenario: { type: "string" },
        question: { type: "string" },
        answer: { type: "string" },
      },
      required: ["scenario", "question", "answer"],
    },
    key_points: { type: "array", minItems: 2, maxItems: 5, items: { type: "string" } },
    recall: {
      type: "array",
      minItems: 3,
      maxItems: 4,
      items: {
        type: "object",
        properties: {
          question: { type: "string" },
          answer: { type: "string" },
          options: { type: "array", minItems: 4, maxItems: 4, items: { type: "string" } },
          correct_index: { type: "integer" },
        },
        required: ["question", "answer"],
      },
    },
    diagram_refs: {
      type: "array",
      maxItems: 6,
      items: {
        type: "object",
        properties: { page: { type: "integer" }, what: { type: "string" } },
        required: ["page", "what"],
      },
    },
  },
  required: ["sections", "clinical_anchor", "key_points", "recall"],
};
