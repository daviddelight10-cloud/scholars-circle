// Layer-1 auto-tagging — instant heuristic inference from filename/title.
// Free, synchronous, offline. Layer 2 (AI classification) refines later.
// Tags are lowercase, dash-separated; keep the vocabulary convergent.

const TAG_RULES = [
  [/\bpast[\s_-]?q(?:uestions?)?\b|\bpq\b|\bpyq\b|\bpast\s?questions?\b/i, "past-question"],
  [/\bcat\s?1\b|\bcat[\s_-]?one\b/i, "cat1"],
  [/\bcat\s?2\b|\bcat[\s_-]?two\b/i, "cat2"],
  [/\bcat\s?3\b|\bcat[\s_-]?three\b/i, "cat3"],
  [/\bcat\s?4\b|\bcat[\s_-]?four\b/i, "cat4"],
  [/\b(20\d\d)\s?(exam|paper)\b|\bexam\s?(20\d\d)\b|\bexams?\b|\bfinal\s?exam/i, "exam"],
  [/\b(?:week|wk|lecture|lec|module|unit|chapter|ch)[\s_-]?\d{1,2}\b/i, "lecture"],
  [/\blab\b|\bpracticals?\b|\bexperiment/i, "lab"],
  [/\btutorial?s?\b|\btut\s?\d/i, "tutorial"],
  [/\bsummar(?:y|ies)\b|\bhandout\b|\bnotes?\b/i, "notes"],
];

const SECTION_RULES = [
  [/\bpast[\s_-]?q|\bpq\b|\bpyq\b|\bpast\s?questions?\b/i, "Past questions"],
  [/\bcat\s?[1-4]\b/i, "CATs"],
  [/\bexam/i, "Exams"],
  [/\b(?:week|wk|lecture|lec)[\s_-]?\d/i, "Lectures"],
  [/\blab\b|\bpracticals?\b/i, "Lab work"],
];

// Infer tags from a filename and/or title. Returns a deduped array.
export function inferTags(...texts) {
  const hay = texts.filter(Boolean).join(" ");
  if (!hay) return [];
  const out = [];
  for (const [re, tag] of TAG_RULES) {
    if (re.test(hay) && !out.includes(tag)) out.push(tag);
  }
  return out;
}

// Infer the most likely section name, or null when nothing matches.
export function inferSection(...texts) {
  const hay = texts.filter(Boolean).join(" ");
  if (!hay) return null;
  for (const [re, section] of SECTION_RULES) {
    if (re.test(hay)) return section;
  }
  return null;
}

export const SUGGESTED_TAGS = [
  "past-question", "cat1", "cat2", "exam", "lecture", "lab", "tutorial",
];

// Normalize user-entered tags: lowercase, dash-separated, trimmed.
export function normalizeTag(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
}
