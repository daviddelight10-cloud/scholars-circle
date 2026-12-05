import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { gradeObjectiveAnswer, isWrittenType, countByType, QUESTION_TYPES } from "./examSchema";
import { getExamAttempts, addMissedToDeck } from "./examApi";
import { canUse } from "../../lib/freeTier.js";
import { openPremium } from "../../lib/premium.js";
import { questEvent, loadSave } from "../streak-survival/survivalStore.js";
import { sound, setSoundEnabled } from "../streak-survival/survivalAudio.js";
import useConfetti from "../streak-survival/useConfetti.js";
import ChallengeFinish from "./ChallengeFinish";

// Result insights are a paid feature: free users keep their score, marks and
// the first two missed-question explanations; the rest blurs behind unlock.
function LockedInsight({ children }) {
  return (
    <div className="exr-insight-lock">
      <div className="exr-insight-blur" aria-hidden="true">{children}</div>
      <button type="button" className="exr-insight-cta" onClick={() => openPremium("resultInsights")}>
        🔓 Premium — unlock this insight
      </button>
    </div>
  );
}

function fmtTime(ms) {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export default function ExamResults({ result, exam, sourceTitle, examResourceId, challenge = null, onBack, onRetake }) {
  const navigate = useNavigate();
  const revealLocked = !!(challenge?.revealAt && new Date(challenge.revealAt) > new Date());
  const challengePlaced = result.challengeRank != null
    ? { rank: result.challengeRank, takers: result.challengeTakers }
    : null;
  const [filter, setFilter] = useState("all"); // all | wrong | written
  const [showAttempts, setShowAttempts] = useState(false);
  const [attempts, setAttempts] = useState(null);
  const [attemptsError, setAttemptsError] = useState(false);
  const [deckBusy, setDeckBusy] = useState(false);
  const [deckMsg, setDeckMsg] = useState(null); // {type, text}

  useEffect(() => {
    if (!examResourceId) return;
    let cancelled = false;
    getExamAttempts(examResourceId)
      .then((data) => { if (!cancelled) setAttempts(data); })
      .catch(() => { if (!cancelled) setAttemptsError(true); });
    return () => { cancelled = true; };
  }, [examResourceId]);

  // Arena quest: finishing a daily challenge counts once per results mount.
  useEffect(() => {
    if (exam?.config?.daily) questEvent("arenaDaily", 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const { items, answers, objective, aiGrading, gradingFailed, score, total, timeMs } = result;
  const pct = total > 0 ? Math.round((score / total) * 100) : 0;
  const passMark = exam?.config?.passMarkPct ?? 50;
  const passed = pct >= passMark;

  // ── The reveal ───────────────────────────────────────────────────────────
  // Confetti + fanfare scaled to the score. Below the pass mark: silence —
  // a sad trombone on failure is demotivating, not fun. Topping a challenge
  // leaderboard earns the full ceremony regardless of pct.
  const { canvasRef: confettiRef, fire: fireConfetti } = useConfetti();
  const celebratedRef = useRef(false);
  useEffect(() => {
    if (celebratedRef.current) return;
    celebratedRef.current = true;
    try { setSoundEnabled(loadSave().soundOn !== false); } catch { /* private mode */ }
    const rank = result.challengeRank;
    const timers = [];
    const t = setTimeout(() => {
      if (rank === 1) {
        sound.perfect();
        fireConfetti(160);
        timers.push(setTimeout(() => fireConfetti(100), 650));
      } else if (pct >= 90) {
        sound.perfect();
        fireConfetti(160);
        timers.push(setTimeout(() => fireConfetti(80), 600));
      } else if (pct >= 70) {
        sound.levelup();
        fireConfetti(90);
      } else if (pct >= passMark) {
        sound.milestone();
        fireConfetti(40);
      }
    }, 450); // let the score land first, then the moment
    return () => { clearTimeout(t); timers.forEach(clearTimeout); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const byType = countByType(items);
  const writtenCount = (byType.shortanswer || 0) + (byType.essay || 0);

  const rows = items.map((q, i) => {
    const obj = objective[i] || gradeObjectiveAnswer(q, answers[i]);
    const ai = aiGrading?.[i];
    return { q, i, obj, ai, answer: answers[i], photo: result.photos?.[i] };
  });

  const isMissed = (r) => (r.obj && !r.obj.correct) || (r.ai && r.ai.marksAwarded < r.ai.maxMarks * 0.5);
  const wrongCount = rows.filter(isMissed).length;

  // Insight lock — first 2 missed questions explain themselves for free.
  const insightsOpen = canUse("resultInsights");
  const lockedInsightIds = new Set();
  if (!insightsOpen) {
    let shown = 0;
    for (const r of rows) {
      if (isMissed(r)) { shown += 1; if (shown > 2) lockedInsightIds.add(r.i); }
    }
  }

  // Missed objective questions that can be added to the practice deck
  // (mcq + truefalse only — written types don't map to the deck format).
  const missedDeckQuestions = useMemo(() => {
    const out = [];
    for (const { q, obj } of rows) {
      if (!obj || obj.correct) continue;
      if (q.type === "mcq") {
        out.push({ question: q.question, options: q.options, correct: q.correct, explanation: q.explanation || "" });
      } else if (q.type === "truefalse") {
        out.push({
          question: q.question,
          options: { A: "True", B: "False" },
          correct: q.correct ? "A" : "B",
          explanation: q.explanation || "",
        });
      }
    }
    return out;
  }, [rows]);

  const practiceMisses = async () => {
    if (deckBusy || !missedDeckQuestions.length) return;
    setDeckBusy(true);
    setDeckMsg(null);
    try {
      const data = await addMissedToDeck({
        sourceResourceId: examResourceId || null,
        sourceTitle: sourceTitle || exam?.config?.name || "Exam",
        questions: missedDeckQuestions,
      });
      setDeckMsg({ type: "ok", text: `✓ ${data?.added ?? missedDeckQuestions.length} question${(data?.added ?? missedDeckQuestions.length) !== 1 ? "s" : ""} added to your deck — they'll come up in Survival Quiz.` });
    } catch (e) {
      setDeckMsg({ type: "error", text: e.message || "Couldn't save to deck." });
    } finally {
      setDeckBusy(false);
    }
  };

  const visible = rows.filter((r) => {
    if (filter === "wrong") {
      if (r.obj) return !r.obj.correct;
      if (r.ai) return r.ai.marksAwarded < r.ai.maxMarks * 0.5;
      return true; // ungraded written — show
    }
    if (filter === "written") return isWrittenType(r.q.type);
    return true;
  });

  return (
    <div className="exr-root exr-scroll">
      <div className="exr-results">
        {/* Score card */}
        <div className="exr-score-card">
          <div className="exr-score-emoji">{passed ? "🏆" : pct >= 40 ? "📊" : "📚"}</div>
          <div className="exr-score-title">
            {result.autoSubmitted ? "Time's up — exam submitted" : challenge ? "Challenge complete" : "Exam complete"}
          </div>
          <ScoreRing pct={pct} score={score} total={total} passed={passed} />
          <div className={`exr-score-pct${passed ? " pass" : ""}`}>
            {exam?.config?.daily
              ? `${pct}%`
              : `${pct}% · pass mark ${passMark}% · ${passed ? "PASSED" : "Below pass mark"}`}
          </div>
          {challengePlaced && (
            <div className="exr-placed">
              🏁 You placed <b>#{challengePlaced.rank}</b> of {challengePlaced.takers} challenger{challengePlaced.takers !== 1 ? "s" : ""}
            </div>
          )}

          <div className="exr-score-grid">
            <div className="exr-score-cell"><b>{items.length}</b><span>questions</span></div>
            <div className="exr-score-cell"><b>{fmtTime(timeMs)}</b><span>time</span></div>
            {result.xpAwarded != null && (
              <div className="exr-score-cell gold">
                <b>+{result.xpAwarded}</b>
                <span>{result.boostApplied ? "XP · 2x boost applied!" : result.dailyBonus > 0 ? `XP · incl. ${result.dailyBonus} bonus` : "XP"}</span>
              </div>
            )}
            {result.streak > 0 && <div className="exr-score-cell"><b>🔥 {result.streak}</b><span>streak</span></div>}
          </div>

          {/* Per-type breakdown — an insight: free users see it blurred */}
          {insightsOpen ? (
            <div className="exr-type-chips">
              {Object.entries(byType).map(([t, n]) => (
                <span key={t} className={`exr-chip t-${t}`}>{QUESTION_TYPES[t]?.icon} {n} {QUESTION_TYPES[t]?.label || t}</span>
              ))}
            </div>
          ) : (
            <LockedInsight>
              <div className="exr-type-chips">
                {Object.entries(byType).map(([t, n]) => (
                  <span key={t} className={`exr-chip t-${t}`}>{QUESTION_TYPES[t]?.icon} {n} {QUESTION_TYPES[t]?.label || t}</span>
                ))}
              </div>
            </LockedInsight>
          )}
          {gradingFailed && (
            <div className="exr-warn">
              ⚠️ Some written answers couldn't be AI-marked — compare them to the model answers below and grade yourself.
            </div>
          )}

          {missedDeckQuestions.length > 0 && (
            <button
              className="exr-misses"
              onClick={insightsOpen ? practiceMisses : () => openPremium("resultInsights")}
              disabled={deckBusy}
            >
              <span className="exr-misses-ic">{insightsOpen ? "🧠" : "🔒"}</span>
              <span className="exr-misses-body">
                <b>Practice your misses</b>
                <span>{insightsOpen ? `Add ${missedDeckQuestions.length} wrong question${missedDeckQuestions.length !== 1 ? "s" : ""} to your deck` : "Premium — your misses become flashcards"}</span>
              </span>
              <span className="exr-misses-go">{deckBusy ? "…" : insightsOpen ? "＋" : "🔓"}</span>
            </button>
          )}
          {deckMsg && <div className={`exr-deckmsg ${deckMsg.type}`}>{deckMsg.text}</div>}

          <div className="exr-modal-row" style={{ marginTop: 14 }}>
            <button className="exr-btn ghost" onClick={onBack}>{challenge ? "← Back" : "← My Space"}</button>
            {attempts?.attempts?.length > 1 && !challenge && (
              <button className="exr-btn ghost" onClick={() => setShowAttempts((v) => !v)}>
                {showAttempts ? "Hide attempts" : `Attempts (${attempts.attempts.length})`}
              </button>
            )}
            {challenge?.token ? (
              <button className="exr-btn primary" onClick={() => navigate(`/exam/${challenge.token}`)}>
                🏁 Leaderboard
              </button>
            ) : (
              <button className="exr-btn primary" onClick={onRetake}>↻ Retake</button>
            )}
          </div>
        </div>

        {/* Challenge: where you landed, who else took it, dare friends, app pitch */}
        {challenge?.token && <ChallengeFinish token={challenge.token} result={{ ...result, score, total }} />}

        {/* Answers locked until the challenge closes */}
        {revealLocked && (
          <div className="exr-reveal-lock">
            🔒 Answers stay hidden until the challenge ends
            {challenge?.revealAt ? ` (${new Date(challenge.revealAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })})` : ""}
            — everyone's paper reveals at once.
          </div>
        )}

        {/* Attempts history */}
        {showAttempts && attempts?.attempts && (
          <div className="exr-score-card" style={{ marginTop: 12 }}>
            <div className="exr-score-title">Your attempts</div>
            {attemptsError && <div className="exr-warn">⚠️ Couldn't load attempt history.</div>}
            <div className="exr-filter" style={{ marginTop: 10 }}>
              {attempts.attempts.map((a, i) => {
                const pct = a.total > 0 ? Math.round((a.score / a.total) * 100) : 0;
                const date = new Date(a.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric" });
                return (
                  <div key={a.id || i} className="exr-fchip">
                    {date} · {a.score}/{a.total} · {pct}% · {a.mode === "exam" ? "Exam" : "Practice"}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Filter row */}
        {!revealLocked && (
        <div className="exr-filter">
          {[["all", `All (${rows.length})`], ["wrong", `Needs work (${wrongCount})`], ...(writtenCount ? [["written", `Written (${writtenCount})`]] : [])].map(([k, l]) => (
            <button key={k} className={`exr-fchip${filter === k ? " on" : ""}`} onClick={() => setFilter(k)}>{l}</button>
          ))}
        </div>
        )}

        {/* Locked-insights banner */}
        {!revealLocked && !insightsOpen && (
          <div className="exr-insight-banner">
            🔒 Answer review is Premium — see every answer, mark &amp; explanation
            <button type="button" onClick={() => openPremium("resultInsights")}>unlock with Premium</button>
          </div>
        )}

        {/* Review list — non-premium gets the score but every answer/grade blurs */}
        {!revealLocked && visible.map(({ q, i, obj, ai, answer, photo }) => (
          <ReviewRow key={q.id || i} q={q} n={i + 1} obj={obj} ai={ai} answer={answer} photo={photo} lockInsights={!insightsOpen || lockedInsightIds.has(i)} hardLock={!insightsOpen} />
        ))}
      </div>
      <canvas ref={confettiRef} className="confetti-canvas" />
    </div>
  );
}

function ScoreRing({ pct, score, total, passed }) {
  const r = 42;
  const c = 2 * Math.PI * r;
  const offset = c - (Math.min(100, Math.max(0, pct)) / 100) * c;
  // Adaptive vars — the arc stays readable on cream in light mode.
  const color = passed ? "var(--c-66bb6a)" : "var(--app-warm-text)";
  return (
    <div className="exr-ring-wrap" role="img" aria-label={`Score ${pct}%`}>
      <svg viewBox="0 0 100 100" className="exr-ring">
        <circle cx="50" cy="50" r={r} className="exr-ring-track" />
        <circle
          cx="50" cy="50" r={r}
          className="exr-ring-arc"
          style={{ strokeDasharray: c, strokeDashoffset: offset, stroke: color }}
        />
      </svg>
      <div className="exr-ring-text">
        <b>{Number.isInteger(score) ? score : score.toFixed(1)}</b>
        <span>/{total}</span>
      </div>
    </div>
  );
}

function ReviewRow({ q, n, obj, ai, answer, photo, lockInsights, hardLock }) {
  const status = hardLock ? "na" : (obj ? (obj.correct ? "ok" : "bad") : ai ? (ai.marksAwarded >= ai.maxMarks * 0.5 ? "ok" : "bad") : "na");
  const marksText = hardLock
    ? `?/${q.marks}`
    : obj
      ? `${obj.marksAwarded}/${obj.maxMarks}`
      : ai
        ? `${ai.marksAwarded}/${ai.maxMarks}`
        : `–/${q.marks}`;

  return (
    <div className={`exr-review ${status}`}>
      <div className="exr-review-head">
        <span className={`exr-qtype t-${q.type}`}>{QUESTION_TYPES[q.type]?.icon} {QUESTION_TYPES[q.type]?.label || q.type}</span>
        <span className="exr-qmarks">{marksText} marks</span>
      </div>
      <div className="exr-review-q">Q{n}. {q.question}</div>

      {/* Objective answers */}
      {q.type === "mcq" && (
        <div className="exr-opts review">
          {Object.entries(q.options).map(([k, v]) => (
            <div
              key={k}
              className={`exr-opt ro${!hardLock && k === q.correct ? " ok" : ""}${!hardLock && answer === k && k !== q.correct ? " bad" : ""}`}
            >
              <span className="exr-opt-key">{k}</span>
              <span className="exr-opt-val">{v}</span>
            </div>
          ))}
        </div>
      )}
      {q.type === "truefalse" && (hardLock ? (
        <LockedInsight><div className="exr-answers-line">Your answer + the correct one</div></LockedInsight>
      ) : (
        <div className="exr-answers-line">
          You answered <b className={obj?.correct ? "ok" : "bad"}>{answer == null ? "—" : answer === true || answer === "true" ? "True" : "False"}</b>
          {" · "}Correct: <b className="ok">{q.correct ? "True" : "False"}</b>
        </div>
      ))}
      {q.type === "fillblank" && (hardLock ? (
        <LockedInsight><div className="exr-answers-line">Your answer + accepted answers</div></LockedInsight>
      ) : (
        <div className="exr-answers-line">
          You answered <b className={obj?.correct ? "ok" : "bad"}>{answer || "—"}</b>
          {" · "}Accepted: <b className="ok">{(q.acceptableAnswers || []).join(", ")}</b>
        </div>
      ))}

      {/* Written answers */}
      {isWrittenType(q.type) && (
        <>
          <div className="exr-your-answer">
            <div className="exr-ans-label">Your answer</div>
            {photo && <img src={photo} className="exr-review-photo" alt="Your snapped written work" />}
            <p>{answer?.trim() ? answer : (photo ? <i>Answer submitted as a photo of your written work.</i> : <i>No answer given.</i>)}</p>
          </div>
          {(() => {
            const gradeBlock = ai ? (
              <div className="exr-ai-grade">
                <div className="exr-ans-label ai">🤖 AI marking — {ai.marksAwarded}/{ai.maxMarks}</div>
                {ai.feedback && <p>{ai.feedback}</p>}
                {ai.coveredPoints?.length > 0 && (
                  <div className="exr-scheme ok">✓ {ai.coveredPoints.join(" · ")}</div>
                )}
                {ai.missedPoints?.length > 0 && (
                  <div className="exr-scheme bad">✗ missed: {ai.missedPoints.join(" · ")}</div>
                )}
              </div>
            ) : (
              <div className="exr-ai-grade">
                <div className="exr-ans-label">Model answer — grade yourself</div>
                <p>{q.modelAnswer}</p>
                {Array.isArray(q.markingScheme) && q.markingScheme.length > 0 && (
                  <ul className="exr-scheme-list">
                    {q.markingScheme.map((p, j) => <li key={j}>{p}</li>)}
                  </ul>
                )}
              </div>
            );
            return lockInsights ? <LockedInsight>{gradeBlock}</LockedInsight> : gradeBlock;
          })()}
        </>
      )}

      {q.explanation && !isWrittenType(q.type) && (
        lockInsights
          ? <LockedInsight><div className="exr-review-exp"><b>Explanation:</b> {q.explanation}</div></LockedInsight>
          : <div className="exr-review-exp"><b>Explanation:</b> {q.explanation}</div>
      )}
    </div>
  );
}
