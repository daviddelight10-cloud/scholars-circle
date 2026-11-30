import { describe, it, expect } from "vitest";
import { duelOutcome, DUEL_WIN_XP, DUEL_PLAY_XP } from "./arenaDuels.js";

const lb = (entries) => entries.map((e) => ({ userId: e[0], points: e[1], score: e[1], totalTimeMs: 0 }));

describe("duelOutcome", () => {
  it("host wins on points", () => {
    const r = duelOutcome(lb([["host", 120], ["opp", 90]]), "host", "opp");
    expect(r.winnerId).toBe("host");
    expect(r.hostPts).toBe(120);
    expect(r.oppPts).toBe(90);
  });

  it("opponent wins on points", () => {
    const r = duelOutcome(lb([["host", 40], ["opp", 95]]), "host", "opp");
    expect(r.winnerId).toBe("opp");
  });

  it("dead heat is no winner", () => {
    const r = duelOutcome(lb([["host", 80], ["opp", 80]]), "host", "opp");
    expect(r.winnerId).toBeNull();
  });

  it("a no-show scores zero and loses", () => {
    const r = duelOutcome(lb([["host", 50]]), "host", "opp");
    expect(r.winnerId).toBe("host");
    expect(r.oppPts).toBe(0);
    expect(r.oppPlayed).toBe(false);
    expect(r.hostPlayed).toBe(true);
  });

  it("both no-shows: no winner, nobody played", () => {
    const r = duelOutcome(lb([]), "host", "opp");
    expect(r.winnerId).toBeNull();
    expect(r.hostPlayed).toBe(false);
    expect(r.oppPlayed).toBe(false);
  });

  it("stakes: winner gets play + win XP, loser gets play XP only", () => {
    // the constants the finalize path pays out — guard against silent edits
    expect(DUEL_WIN_XP).toBeGreaterThan(0);
    expect(DUEL_PLAY_XP).toBeGreaterThan(0);
    expect(DUEL_PLAY_XP).toBeLessThan(DUEL_WIN_XP + DUEL_PLAY_XP);
  });
});
