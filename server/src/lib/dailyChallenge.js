// Pure helpers for the daily challenge: turning stored question rows (MCQ sets
// or mock-exam questions) into the exam runner's shape, de-duping, and a
// crypto-fair shuffle. DB access stays in the route.
import crypto from "node:crypto";

export const qKey = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function shuffled(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function resolveCorrectKey(c, keys) {
  const s = String(c ?? "").trim();
  if (keys.includes(s)) return s;
  const up = s.toUpperCase().slice(0, 1);
  if (keys.includes(up)) return up;
  if (/^\d+$/.test(s) && +s < keys.length) return keys[+s];
  return null;
}

const NON_OBJECTIVE = ["shortanswer", "essay", "fillblank"];

/** One stored question (MCQ-set row or exam question) → exam-runner shape, or null if unusable. */
export function toExamQuestion(raw) {
  if (!raw || typeof raw !== "object") return null;
  const question = String(raw.question || raw.q || "").trim().slice(0, 1000);
  if (!question) return null;
  const explanation = String(raw.explanation || "").trim().slice(0, 600) || null;
  const topic = typeof raw.topic === "string" && raw.topic.trim() ? raw.topic.trim().slice(0, 120) : null;

  if (raw.type === "truefalse") {
    return typeof raw.correct === "boolean" ? { type: "truefalse", question, correct: raw.correct, explanation, topic } : null;
  }
  if (NON_OBJECTIVE.includes(raw.type)) return null; // written types don't suit a quick daily

  const opts = raw.options && typeof raw.options === "object" && !Array.isArray(raw.options) ? raw.options : null;
  if (!opts) return null;
  const entries = Object.entries(opts)
    .map(([k, v]) => [String(k).trim(), String(v ?? "").trim()])
    .filter(([k, v]) => k && v)
    .sort(([a], [b]) => a.localeCompare(b));
  const correctKey = resolveCorrectKey(raw.correct, entries.map(([k]) => k));
  if (correctKey == null) return null;

  const lower = entries.map(([, v]) => v.toLowerCase());
  if (entries.length === 2 && lower.includes("true") && lower.includes("false")) {
    const isTrue = entries.find(([k]) => k === correctKey)[1].toLowerCase() === "true";
    return { type: "truefalse", question, correct: isTrue, explanation, topic };
  }
  if (entries.length !== 4) return null; // the runner renders exactly A–D
  const options = {};
  let correct = null;
  entries.forEach(([k, v], i) => {
    const letter = "ABCD"[i];
    options[letter] = v.slice(0, 500);
    if (k === correctKey) correct = letter;
  });
  return { type: "mcq", question, options, correct, explanation, topic };
}
