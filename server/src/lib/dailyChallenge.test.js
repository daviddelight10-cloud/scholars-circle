import { describe, it, expect } from "vitest";
import { toExamQuestion, shuffled, qKey } from "./dailyChallenge.js";

const mcq = (over = {}) => ({
  question: "Which enzyme unwinds DNA?",
  options: { A: "Ligase", B: "Helicase", C: "Primase", D: "Polymerase" },
  correct: "B",
  explanation: "Helicase breaks hydrogen bonds.",
  ...over,
});

describe("toExamQuestion", () => {
  it("keeps a four-option MCQ and remaps the correct letter", () => {
    const q = toExamQuestion(mcq());
    expect(q).toMatchObject({ type: "mcq", correct: "B", options: { A: "Ligase", B: "Helicase", C: "Primase", D: "Polymerase" } });
  });

  it("re-letters non-standard option keys in sorted order", () => {
    const q = toExamQuestion(mcq({ options: { a: "w", b: "x", c: "y", d: "z" }, correct: "c" }));
    expect(q.options).toEqual({ A: "w", B: "x", C: "y", D: "z" });
    expect(q.correct).toBe("C");
  });

  it("resolves a numeric correct index", () => {
    expect(toExamQuestion(mcq({ correct: 2 })).correct).toBe("C");
  });

  it("turns a True/False two-option row into a truefalse question", () => {
    const q = toExamQuestion({ question: "DNA is double stranded.", options: { A: "True", B: "False" }, correct: "A" });
    expect(q).toMatchObject({ type: "truefalse", correct: true });
    const f = toExamQuestion({ question: "RNA is double stranded.", options: { A: "True", B: "False" }, correct: "B" });
    expect(f.correct).toBe(false);
  });

  it("keeps exam-native truefalse, drops written / odd-sized / unresolvable rows", () => {
    expect(toExamQuestion({ type: "truefalse", question: "x?", correct: true })).toMatchObject({ type: "truefalse", correct: true });
    expect(toExamQuestion({ type: "essay", question: "Discuss." })).toBeNull();
    expect(toExamQuestion({ type: "fillblank", question: "The ___ is" })).toBeNull();
    expect(toExamQuestion(mcq({ options: { A: "a", B: "b", C: "c" } }))).toBeNull();
    expect(toExamQuestion(mcq({ correct: "Z" }))).toBeNull();
    expect(toExamQuestion(mcq({ question: "   " }))).toBeNull();
    expect(toExamQuestion(null)).toBeNull();
  });

  it("does not reject legacy rows tagged with a non-exam `type` like 'recall'", () => {
    expect(toExamQuestion(mcq({ type: "recall" }))).not.toBeNull();
  });
});

describe("shuffled / qKey", () => {
  it("shuffled keeps every element and never mutates the input", () => {
    const src = Array.from({ length: 30 }, (_, i) => i);
    const out = shuffled(src);
    expect([...out].sort((a, b) => a - b)).toEqual(src);
    expect(src[0]).toBe(0);
  });

  it("qKey folds case, punctuation and spacing for de-duping", () => {
    expect(qKey("Which  enzyme unwinds DNA?")).toBe(qKey("which enzyme unwinds dna"));
  });
});
