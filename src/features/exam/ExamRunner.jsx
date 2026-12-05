import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import {
  normalizeExamPayload, shuffleArray, shuffleMcqOptions, gradeObjectiveAnswer,
  isObjectiveType, isWrittenType, totalMarks, countByType,
  saveExamSession, loadExamSession, clearExamSession,
  saveExamPhotos, loadExamPhotos,
} from "./examSchema";
import { downscaleImage } from "../../lib/imageUtils.js";
import { gradeWrittenAnswers, submitExamAttempt, getShopInventory, spendHintToken } from "./examApi";
import ExamResults from "./ExamResults";
import { sound, setSoundEnabled } from "../streak-survival/survivalAudio.js";
import { loadSave } from "../streak-survival/survivalStore.js";
import { useOverlayBackClose } from "../../hooks/useOverlayBackClose.js";
import "./exam.css";

function fmt(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

/** Prepare the item order for a fresh run: shuffle questions + mcq options per config. */
function prepareItems(questions, config) {
  let items = [...questions];
  if (config.shuffleQuestions) items = shuffleArray(items);
  if (config.shuffleOptions) items = items.map((q) => (q.type === "mcq" ? shuffleMcqOptions(q) : q));
  return items;
}

export default function ExamRunner({ exam, examResourceId, sourceTitle, challenge = null, onBack, onStreakUpdate, onXpUpdate }) {
  // Device/browser back exits the exam runner instead of leaving the app.
  useOverlayBackClose(onBack, { open: !!onBack });

  const payload = useMemo(() => normalizeExamPayload(exam), [exam]);
  const config = payload?.config || {};
  const timed = (config.timeLimitMin || 0) > 0;
  const practiceMode = config.mode === "practice";

  useEffect(() => {
    if (!practiceMode) return;
    getShopInventory()
      .then((d) => setHintCount(d.hintTokens || 0))
      .catch(() => {});
  }, [practiceMode]);

  const isDaily = config.daily === true;
  // Challenge runs (esp. dailies) get the fun layer: tactile clicks, progress
  // milestones, submission drumroll. Correct/wrong sounds stay silent — they
  // would leak the answer key before the one-shot submit.
  const funMode = isDaily || !!challenge;

  useEffect(() => {
    try { setSoundEnabled(loadSave().soundOn !== false); } catch { /* private mode */ }
  }, []);
  // Sessions are scoped per challenge so a solo attempt on the same exam
  // can't wrongly resume inside a challenge (or the reverse).
  const examId = (examResourceId || `local-${sourceTitle || "exam"}`) + (challenge?.id ? `:ch:${challenge.id}` : "");
  const limitMs = timed ? config.timeLimitMin * 60000 : 0;

  const [resumeOffer, setResumeOffer] = useState(null); // saved session
  const [items, setItems] = useState(null);
  const [started, setStarted] = useState(false); // cover page → exam
  const [idx, setIdx] = useState(0);
  const [answers, setAnswers] = useState({});
  const [photos, setPhotos] = useState({}); // { [idx]: jpeg dataUrl — snapped written work
  const [scratch, setScratch] = useState({}); // { [idx]: rough work text — saved, never graded
  const [flagged, setFlagged] = useState(new Set());
  const [locked, setLocked] = useState({}); // practice mode: answered-and-revealed
  const [elims, setElims] = useState({});     // idx → eliminated mcq keys (hint token)
  const [hintCount, setHintCount] = useState(0);
  const [timeLeft, setTimeLeft] = useState(limitMs);
  const [elapsed, setElapsed] = useState(0);
  const [paused, setPaused] = useState(false);
  const [showNav, setShowNav] = useState(false);
  const [confirmSubmit, setConfirmSubmit] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [gradingStage, setGradingStage] = useState("");
  const [result, setResult] = useState(null);
  const [toast, setToast] = useState(null);
  const [savedAt, setSavedAt] = useState(0);
  const startRef = useRef(Date.now());
  const submitRef = useRef(null);
  const warnRef = useRef({ m5: false, m1: false });
  const toastTimerRef = useRef(null);

  const showToast = useCallback((text) => {
    setToast(text);
    clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 2600);
  }, []);

  // Lives below the useState block: the deps array evaluates at render time,
  // so referencing items/idx/locked/elims before their const declaration is
  // a temporal-dead-zone crash that took down every exam run.
  const useHint = useCallback(async () => {
    const q = items?.[idx];
    if (!q || q.type !== "mcq" || locked[idx] || elims[idx] || hintCount < 1) return;
    try {
      const d = await spendHintToken();
      setHintCount(d.hintTokens ?? hintCount - 1);
      const wrong = Object.keys(q.options || {}).filter((k) => k !== q.correct).sort(() => Math.random() - 0.5).slice(0, 2);
      setElims((m) => ({ ...m, [idx]: wrong }));
    } catch { /* offline or out of tokens — no spend, no hint */ setHintCount((c) => Math.max(0, c)); }
  }, [items, idx, locked, elims, hintCount]);

  // ── Init: offer resume if a saved session exists ─────────────────────────
  useEffect(() => {
    if (!payload) return;
    const saved = loadExamSession(examId);
    if (saved && Array.isArray(saved.order) && saved.order.length) {
      setResumeOffer(saved);
      return;
    }
    setItems(prepareItems(payload.questions, config));
  }, [payload, examId]); // eslint-disable-line react-hooks/exhaustive-deps

  const startFresh = useCallback(() => {
    clearExamSession(examId);
    setResumeOffer(null);
    setItems(prepareItems(payload.questions, config));
    setIdx(0);
    setAnswers({});
    setPhotos({});
    setScratch({});
    setFlagged(new Set());
    setLocked({});
    setElapsed(0);
    setTimeLeft(limitMs);
    setPaused(false);
    setShowNav(false);
    setConfirmSubmit(false);
    setSubmitting(false);
    setResult(null);
    warnRef.current = { m5: false, m1: false };
    milestoneRef.current = new Set();
    setSavedAt(0);
    setStarted(false); // back to the cover page
  }, [payload, config, examId, limitMs]);

  const resume = useCallback(() => {
    const saved = resumeOffer;
    if (!saved) return;
    const byId = {};
    for (const q of payload.questions) byId[q.id] = q;
    const restored = saved.order.map((id) => byId[id]).filter(Boolean);
    if (!restored.length) return startFresh();
    setItems(restored);
    setAnswers(saved.answers || {});
    setPhotos(loadExamPhotos(examId));
    setScratch(saved.scratch || {});
    setFlagged(new Set(saved.flagged || []));
    setLocked(saved.locked || {});
    setIdx(Math.min(saved.idx || 0, restored.length - 1));
    if (timed) setTimeLeft(Math.max(1000, saved.timeLeft ?? limitMs));
    setElapsed(saved.elapsed || 0);
    startRef.current = Date.now() - (saved.elapsed || 0);
    setResumeOffer(null);
    setStarted(true); // resume skips the cover page
  }, [resumeOffer, payload, timed, limitMs, startFresh, examId]);

  const begin = useCallback(() => {
    startRef.current = Date.now();
    setElapsed(0);
    setStarted(true);
  }, []);

  // ── Autosave every few seconds ────────────────────────────────────────────
  const stateSnapshot = useCallback(() => ({
    order: (items || []).map((q) => q.id),
    answers, scratch, flagged: [...flagged], locked, idx,
    timeLeft, elapsed: Date.now() - startRef.current,
  }), [items, answers, scratch, flagged, locked, idx, timeLeft]);

  useEffect(() => {
    if (!items || !started || result) return;
    const t = setInterval(() => {
      saveExamSession(examId, stateSnapshot());
      saveExamPhotos(examId, photos);
      setSavedAt(Date.now());
    }, 4000);
    return () => clearInterval(t);
  }, [items, started, result, examId, stateSnapshot, photos]);

  // ── Timer ─────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!items || !started || paused || result) return;
    const t = setInterval(() => {
      setElapsed(Date.now() - startRef.current);
      if (timed) {
        setTimeLeft((prev) => {
          if (prev <= 1000) {
            submitRef.current?.(true);
            return 0;
          }
          return prev - 1000;
        });
      }
    }, 1000);
    return () => clearInterval(t);
  }, [items, started, paused, result, timed]);

  // Time warnings: one-shot toast at 5 min and 1 min remaining.
  useEffect(() => {
    if (!timed || !started || result) return;
    if (limitMs > 6 * 60000 && !warnRef.current.m5 && timeLeft <= 5 * 60000 && timeLeft > 60000) {
      warnRef.current.m5 = true;
      showToast("⏱ 5 minutes left");
    }
    if (limitMs > 2 * 60000 && !warnRef.current.m1 && timeLeft <= 60000 && timeLeft > 0) {
      warnRef.current.m1 = true;
      showToast("⏱ 1 minute left — wrap up");
    }
  }, [timed, started, result, limitMs, timeLeft, showToast]);

  // ── Answers ───────────────────────────────────────────────────────────────
  // lock:false lets text inputs update without triggering practice-mode reveal
  const setAnswer = useCallback((value, { lock } = {}) => {
    setAnswers((prev) => ({ ...prev, [idx]: value }));
    // Objective taps tick — text typing (lock:false) must not click per keystroke
    if (funMode && lock !== false) sound.click();
    if (lock !== false && practiceMode && isObjectiveType(items?.[idx]?.type)) {
      setLocked((prev) => ({ ...prev, [idx]: true }));
    }
  }, [idx, items, practiceMode, funMode]);

  const setPhoto = useCallback((dataUrl) => {
    setPhotos((prev) => {
      const next = { ...prev };
      if (dataUrl) next[idx] = dataUrl;
      else delete next[idx];
      return next;
    });
  }, [idx]);

  const setScratchPad = useCallback((value) => {
    setScratch((prev) => ({ ...prev, [idx]: value }));
  }, [idx]);

  // A written question counts as answered when the student typed something OR
  // snapped a photo of their work.
  const isAnswered = useCallback((i) => {
    const a = answers[i];
    return (a != null && a !== "") || !!photos[i];
  }, [answers, photos]);

  // Progress milestones in challenge runs — encouragement, never feedback.
  const milestoneRef = useRef(new Set());
  useEffect(() => {
    if (!funMode || !items?.length || !started || result) return;
    const answeredCount = items.reduce((n, _, i) => n + (isAnswered(i) ? 1 : 0), 0);
    const frac = answeredCount / items.length;
    for (const [at, msg] of [[0.25, "⚡ 25% in — nice pace"], [0.5, "🔥 Halfway there — keep pushing"], [0.75, "🚀 75% — almost home"]]) {
      if (frac >= at && !milestoneRef.current.has(at)) {
        milestoneRef.current.add(at);
        sound.milestone();
        showToast(msg);
        break; // one milestone per render — the next fires on the next answer
      }
    }
  }, [answers, photos, items, started, result, funMode, isAnswered, showToast]);

  const pauseBankRef = useRef(0);
  const togglePause = useCallback(() => {
    setPaused((p) => {
      const next = !p;
      if (next) pauseBankRef.current = Date.now() - startRef.current;
      else startRef.current = Date.now() - (pauseBankRef.current || 0);
      return next;
    });
  }, []);

  const toggleFlag = useCallback(() => {
    setFlagged((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }, [idx]);

  const firstUnanswered = useCallback(() => {
    if (!items) return 0;
    for (let i = 0; i < items.length; i++) {
      if (!isAnswered(i)) return i;
    }
    return -1;
  }, [items, isAnswered]);

  const jumpToFirstUnanswered = useCallback(() => {
    const i = firstUnanswered();
    if (i >= 0) setIdx(i);
    setShowNav(false);
    setConfirmSubmit(false);
  }, [firstUnanswered]);

  // ── Submit ────────────────────────────────────────────────────────────────
  const handleSubmit = useCallback(async (auto = false) => {
    if (submitting || !items) return;
    setSubmitting(true);
    setConfirmSubmit(false);
    clearExamSession(examId);
    if (funMode) sound.chest(); // hand-in drumroll

    // 1. Objective grading (instant, local)
    const objective = {};
    let marks = 0;
    for (let i = 0; i < items.length; i++) {
      const g = gradeObjectiveAnswer(items[i], answers[i]);
      if (g) {
        objective[i] = g;
        marks += g.marksAwarded;
      }
    }

    // 2. Written grading (batched AI)
    let aiGrading = {};
    const writtenIdx = items.map((q, i) => (isWrittenType(q.type) ? i : -1)).filter((i) => i >= 0);
    let gradingFailed = false;
    if (writtenIdx.length) {
      const photoCount = writtenIdx.filter((i) => photos[i]).length;
      setGradingStage(`AI is marking ${writtenIdx.length} written answer${writtenIdx.length > 1 ? "s" : ""}${photoCount ? ` (reading ${photoCount} photo${photoCount > 1 ? "s" : ""})` : ""}…`);
      try {
        const byId = await gradeWrittenAnswers(items, answers, photos);
        for (const i of writtenIdx) {
          const g = byId[items[i].id];
          if (g) {
            aiGrading[i] = g;
            marks += g.marksAwarded;
          }
        }
        if (Object.keys(aiGrading).length < writtenIdx.length) gradingFailed = true;
      } catch (err) {
        gradingFailed = true;
        console.warn("[exam] grading failed:", err?.message);
      }
    }
    setGradingStage("");

    const total = totalMarks(items);
    const details = items.map((q, i) => ({
      questionIndex: i,
      questionId: q.id,
      type: q.type,
      correct: objective[i]?.correct ?? null,
      selected: (answers[i] != null && answers[i] !== "") ? answers[i] : (photos[i] ? "📷 (photo of written work)" : null),
      marksAwarded: objective[i]?.marksAwarded ?? aiGrading[i]?.marksAwarded ?? 0,
      maxMarks: q.marks,
      feedback: aiGrading[i]?.feedback || null,
    }));

    let serverData = {};
    if (examResourceId) {
      try {
        serverData = await submitExamAttempt(examResourceId, {
          score: marks, total, details,
          challengeId: challenge?.id || null,
          durationMs: Date.now() - startRef.current,
        });
        if (serverData.streak != null && onStreakUpdate) onStreakUpdate(serverData.streak, serverData.longestStreak);
        if (serverData.xpAwarded > 0 && onXpUpdate) onXpUpdate(serverData.xpAwarded);
      } catch (err) {
        console.error("[exam] submit error:", err);
      }
    }

    setResult({
      items, answers, photos, objective, aiGrading, gradingFailed,
      score: marks, total,
      autoSubmitted: auto,
      timeMs: Date.now() - startRef.current,
      ...serverData,
    });
    setSubmitting(false);
  }, [submitting, items, answers, photos, examId, examResourceId, challenge?.id, onStreakUpdate, onXpUpdate]);

  useEffect(() => {
    submitRef.current = handleSubmit;
  }, [handleSubmit]);

  // ── Keyboard shortcuts (desktop) ─────────────────────────────────────────
  useEffect(() => {
    if (!started || paused || result || !items) return;
    const lockedNow = practiceMode && !!locked[idx] && isObjectiveType(items[idx]?.type);
    const onKey = (e) => {
      if (showNav || confirmSubmit) return;
      const tag = e.target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.isComposing) return;
      const q = items[idx];
      if (!q) return;
      if (e.key === "ArrowLeft" && idx > 0) { setIdx((i) => Math.max(0, i - 1)); return; }
      if (e.key === "ArrowRight" && idx < items.length - 1) { setIdx((i) => Math.min(items.length - 1, i + 1)); return; }
      if ((e.key === "f" || e.key === "F")) { toggleFlag(); return; }
      if (e.key === "Enter") {
        if (tag === "BUTTON") return; // let the focused button click normally
        if (idx === items.length - 1) setConfirmSubmit(true);
        else setIdx((i) => Math.min(items.length - 1, i + 1));
        return;
      }
      if (q.type === "mcq" && !lockedNow) {
        const k = e.key.toUpperCase();
        if (/^[A-F]$/.test(k) && q.options && k in q.options) setAnswer(k);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [started, paused, result, items, idx, locked, showNav, confirmSubmit, setAnswer, toggleFlag, practiceMode]);

  // ── Render ────────────────────────────────────────────────────────────────
  if (!payload) {
    return (
      <div className="exr-root exr-center">
        <div className="exr-empty">⚠️ This exam couldn't be loaded.</div>
        <button className="exr-btn ghost" onClick={onBack}>← Back</button>
      </div>
    );
  }

  if (resumeOffer) {
    const n = Object.keys(resumeOffer.answers || {}).length;
    return (
      <div className="exr-root exr-center">
        <div className="exr-resume-card">
          <div className="exr-resume-ic">⏸</div>
          <div className="exr-resume-title">Resume your {isDaily ? "challenge" : "exam"}?</div>
          <p className="exr-resume-sub">
            You have an unfinished attempt — {n} of {payload.questions.length} answered
            {timed ? `, ${fmt(resumeOffer.timeLeft)} left` : ""}.
          </p>
          <button className="exr-btn primary" onClick={resume}>Resume exam</button>
          <button className="exr-btn ghost" onClick={startFresh}>Start over</button>
        </div>
      </div>
    );
  }

  if (!items) return <div className="exr-root exr-center"><div className="exr-empty">Preparing…</div></div>;

  // ── Cover page ────────────────────────────────────────────────────────────
  if (!started) {
    const marks = totalMarks(items);
    const byTypeC = countByType(items);
    return (
      <div className="exr-root exr-center exr-scroll">
        <div className="exr-cover">
          <div className="exr-cover-badge">{isDaily ? "⚡" : "🎓"}</div>
          <h1 className="exr-cover-title">{config.name || sourceTitle || "Exam"}</h1>
          <div className="exr-cover-meta">
            <span className="exr-chip">{items.length} question{items.length !== 1 ? "s" : ""}</span>
            <span className="exr-chip">{marks} marks</span>
            <span className="exr-chip">{timed ? `${config.timeLimitMin} min` : "Untimed"}</span>
            <span className="exr-chip">{isDaily ? "Challenge" : practiceMode ? "Practice" : "Exam"} mode</span>
            {!isDaily && (config.passMarkPct || 0) > 0 && <span className="exr-chip">Pass {config.passMarkPct}%</span>}
          </div>
          <ul className="exr-cover-rules">
            <li>{practiceMode ? "Instant feedback on each answer." : "No feedback until you submit."}</li>
            <li>Tap the question counter to jump to any question — flag ones to revisit.</li>
            <li>Your answers autosave, so you can leave and resume.</li>
            {timed && <li>The {isDaily ? "challenge" : "exam"} submits automatically when time runs out.</li>}
            {(byTypeC.shortanswer || byTypeC.essay) ? <li>Written answers are AI-marked against a scheme.</li> : null}
          </ul>
          <button className="exr-btn primary big" onClick={begin}>{isDaily ? "Begin challenge →" : "Begin exam →"}</button>
          <button className="exr-btn ghost" onClick={onBack}>← Back</button>
        </div>
      </div>
    );
  }

  if (result) {
    return (
      <ExamResults
        result={result}
        exam={payload}
        sourceTitle={sourceTitle}
        examResourceId={examResourceId}
        challenge={challenge}
        onBack={onBack}
        onRetake={startFresh}
      />
    );
  }

  const q = items[idx];
  const answered = items.filter((_, i) => isAnswered(i)).length;
  const unanswered = items.length - answered;
  const byType = countByType(items);
  const isLocked = practiceMode && locked[idx] && isObjectiveType(q.type);
  const lowTime = timed && timeLeft < 60000;
  const isLast = idx === items.length - 1;

  // Pace: expected done = elapsed / (limit / len); within one question = on pace.
  const paceText = timed && elapsed > 30000
    ? (answered >= (elapsed / (limitMs / items.length)) - 1 ? "on pace" : "behind pace")
    : null;

  return (
    <div className="exr-root">
      {/* Slim header: exit · title · saved · timer · pause */}
      <div className="exr-top">
        <div className="exr-top-left">
          <button className="exr-chip-btn danger" onClick={onBack} aria-label="Exit exam">✕</button>
          <span className="exr-title" title={config.name || sourceTitle}>{config.name || sourceTitle || "Exam"}</span>
        </div>
        <div className="exr-top-right">
          {savedAt > 0 && <span className="exr-saved" key={savedAt}>Saved ✓</span>}
          <span className={`exr-timer${lowTime ? " low" : ""}`}>
            ⏱ {timed ? fmt(timeLeft) : fmt(elapsed)}
          </span>
          {timed && (
            <button className={`exr-chip-btn${paused ? " on" : ""}`} onClick={togglePause}>
              {paused ? "▶" : "⏸"}
            </button>
          )}
        </div>
      </div>

      <div className="exr-progress"><div style={{ width: `${(answered / items.length) * 100}%` }} /></div>

      {/* Toast (time warnings) */}
      {toast && <div className="exr-toast">{toast}</div>}

      {/* Paused overlay */}
      {paused && (
        <div className="exr-paused">
          <div className="exr-resume-ic">⏸</div>
          <div className="exr-resume-title">Exam paused</div>
          <div className="exr-resume-sub">⏱ {fmt(timeLeft)} remaining</div>
          <button className="exr-btn primary" onClick={togglePause}>Resume</button>
        </div>
      )}

      {/* Question body — keyed for a subtle transition between questions */}
      {!paused && (
        <div className="exr-body">
          <div className="exr-swap" key={idx}>
            <div className="exr-qcard">
              <div className="exr-qhead">
                <span className="exr-qnum">Question {idx + 1}</span>
                <span className={`exr-qtype t-${q.type}`}>{typeBadge(q.type)}</span>
                <span className="exr-qmarks">{q.marks} mark{q.marks > 1 ? "s" : ""}</span>
                <button
                  className={`exr-flagbtn${flagged.has(idx) ? " on" : ""}`}
                  onClick={toggleFlag}
                  aria-label={flagged.has(idx) ? "Unflag question" : "Flag question for review"}
                >
                  {flagged.has(idx) ? "🚩 Flagged" : "🏳 Flag"}
                </button>
              </div>
              <div className="exr-qtext">{q.question}</div>
              {q.type === "fillblank" && <div className="exr-qhint">Type the missing word or phrase</div>}
              {(q.type === "shortanswer" || q.type === "essay") && (
                <div className="exr-qhint">Written answer — the AI marks it against a scheme at the end</div>
              )}
            </div>

            <AnswerInput
              q={q}
              value={answers[idx]}
              photo={photos[idx]}
              scratch={scratch[idx]}
              locked={isLocked}
              practiceMode={practiceMode}
              onChange={setAnswer}
              onPhoto={setPhoto}
              onScratch={setScratchPad}
            />

            {/* Practice-mode instant feedback */}
            {practiceMode && isLocked && (
              <PracticeFeedback q={q} answer={answers[idx]} />
            )}
            <div className="exr-body-gap" />
          </div>
        </div>
      )}

      {/* Sticky action bar */}
      {!paused && (
        <div className="exr-bar">
          <button
            className="exr-bar-btn"
            disabled={idx === 0}
            onClick={() => setIdx((i) => Math.max(0, i - 1))}
            aria-label="Previous question"
          >
            ← Prev
          </button>
          <button
            className="exr-bar-mid"
            onClick={() => setShowNav(true)}
            aria-label="Open question navigator"
          >
            <span className="exr-bar-q">Q {idx + 1} <i>of {items.length}</i></span>
            <span className="exr-bar-sub">
              {answered} answered{flagged.size > 0 ? ` · 🚩 ${flagged.size}` : ""}{paceText ? ` · ${paceText}` : ""}
            </span>
          </button>
          {!isLast && (
            <button className="exr-bar-link" onClick={() => setConfirmSubmit(true)}>
              Submit
            </button>
          )}
          {isLast ? (
            <button className="exr-bar-btn submit" onClick={() => setConfirmSubmit(true)} disabled={submitting}>
              {submitting ? "…" : "Submit ✓"}
            </button>
          ) : (
            <button
              className="exr-bar-btn primary"
              onClick={() => setIdx((i) => Math.min(items.length - 1, i + 1))}
              aria-label="Next question"
            >
              Next →
            </button>
          )}
        </div>
      )}

      {/* Question palette sheet */}
      {showNav && (
        <div className="exr-sheet-bg" onClick={() => setShowNav(false)}>
          <div className="exr-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="exr-sheet-head">
              <b>Jump to question</b>
              <button className="exr-chip-btn" onClick={() => setShowNav(false)} aria-label="Close navigator">✕</button>
            </div>
            <div className="exr-sheet-grid">
              {items.map((it, i) => {
                const cls = [
                  "exr-cell",
                  i === idx ? "cur" : "",
                  isAnswered(i) ? "done" : "",
                  flagged.has(i) ? "flag" : "",
                ].join(" ");
                return (
                  <button
                    key={it.id || i}
                    className={cls}
                    aria-label={`Question ${i + 1}${isAnswered(i) ? ", answered" : ""}${photos[i] ? ", photo attached" : ""}${flagged.has(i) ? ", flagged" : ""}`}
                    onClick={() => { setIdx(i); setShowNav(false); }}
                  >
                    {i + 1}
                    {photos[i] && <span className="exr-cell-photo" aria-hidden="true">📷</span>}
                  </button>
                );
              })}
            </div>
            <div className="exr-sheet-legend">
              <span><i className="exr-lg done" /> Answered</span>
              <span><i className="exr-lg cur" /> Current</span>
              <span><i className="exr-lg flag" /> Flagged</span>
            </div>
            <div className="exr-sheet-foot">
              {unanswered > 0 ? (
                <button className="exr-btn ghost" onClick={jumpToFirstUnanswered}>
                  {unanswered} unanswered — jump to first
                </button>
              ) : (
                <span className="exr-sheet-all">All questions answered ✓</span>
              )}
              <button className="exr-btn submit" onClick={() => { setShowNav(false); setConfirmSubmit(true); }}>
                Submit exam
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Submit confirm */}
      {confirmSubmit && (
        <div className="exr-modal-bg" onClick={() => setConfirmSubmit(false)}>
          <div className="exr-modal" onClick={(e) => e.stopPropagation()}>
            <div className="exr-resume-ic">📝</div>
            <div className="exr-resume-title">Submit exam?</div>
            <p className="exr-resume-sub">
              {flagged.size > 0 && `${flagged.size} flagged.`}
              {writtenSummary(byType)}
            </p>
            {unanswered > 0 ? (
              <button className="exr-unans" onClick={jumpToFirstUnanswered}>
                {unanswered} unanswered question{unanswered > 1 ? "s" : ""} will score 0 — tap to review →
              </button>
            ) : (
              <p className="exr-resume-sub ok">All questions answered ✓</p>
            )}
            <div className="exr-modal-row">
              <button className="exr-btn ghost" onClick={() => setConfirmSubmit(false)}>Go back</button>
              <button className="exr-btn submit" onClick={() => handleSubmit(false)}>Submit now</button>
            </div>
          </div>
        </div>
      )}

      {/* AI marking overlay */}
      {gradingStage && (
        <div className="exr-modal-bg">
          <div className="exr-modal">
            <div className="exr-spinner" />
            <div className="exr-resume-title">{gradingStage}</div>
            <p className="exr-resume-sub">Hang tight — objective answers are already scored.</p>
          </div>
        </div>
      )}
    </div>
  );
}

function typeBadge(type) {
  const map = {
    mcq: "MCQ",
    truefalse: "T/F",
    fillblank: "Fill blank",
    shortanswer: "Short",
    essay: "Theory",
  };
  return map[type] || type;
}

function writtenSummary(byType) {
  const written = (byType.shortanswer || 0) + (byType.essay || 0);
  return written > 0 ? ` ${written} written answer${written > 1 ? "s" : ""} will be AI-marked.` : "";
}

function AnswerInput({ q, value, photo, scratch, locked, practiceMode, eliminated = [], onChange, onPhoto, onScratch }) {
  const fileRef = useRef(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoErr, setPhotoErr] = useState(null);
  const [cropSrc, setCropSrc] = useState(null); // picked image awaiting crop/use
  const [scratchOpen, setScratchOpen] = useState(false);

  async function handlePhotoFile(e) {
    const file = e.target.files?.[0];
    e.target.value = ""; // reset so re-picking the same file still fires
    if (!file) return;
    setPhotoBusy(true);
    setPhotoErr(null);
    try {
      // 1600px preview — enough detail to judge the crop; final save is ≤1400.
      setCropSrc(await downscaleImage(file, 1600, 0.85));
    } catch (err) {
      setPhotoErr(err?.message || "Couldn't read that photo — try again.");
    } finally {
      setPhotoBusy(false);
    }
  }

  if (q.type === "mcq") {
    return (
      <div className="exr-opts">
        {Object.entries(q.options).map(([key, val]) => {
          const isSel = value === key;
          const showCorrect = locked && key === q.correct;
          const showWrong = locked && isSel && key !== q.correct;
          return (
            <button
              key={key}
              className={`exr-opt${isSel ? " sel" : ""}${showCorrect ? " ok" : ""}${showWrong ? " bad" : ""}`}
              disabled={locked}
              onClick={() => onChange(key)}
            >
              <span className="exr-opt-key">{key}</span>
              <span className="exr-opt-val">{val}</span>
            </button>
          );
        })}
      </div>
    );
  }

  if (q.type === "truefalse") {
    return (
      <div className="exr-opts row">
        {[true, false].map((v) => {
          const isSel = value === v || String(value) === String(v);
          const showCorrect = locked && v === q.correct;
          const showWrong = locked && isSel && v !== q.correct;
          return (
            <button
              key={String(v)}
              className={`exr-opt tf${isSel ? " sel" : ""}${showCorrect ? " ok" : ""}${showWrong ? " bad" : ""}`}
              disabled={locked}
              onClick={() => onChange(v)}
            >
              {v ? "✓ True" : "✕ False"}
            </button>
          );
        })}
      </div>
    );
  }

  if (q.type === "fillblank") {
    return (
      <div className="exr-fillblank">
        <input
          className={`exr-text-input${locked ? (value && gradeObjectiveAnswer(q, value)?.correct ? " ok" : " bad") : ""}`}
          type="text"
          value={value || ""}
          disabled={locked}
          placeholder="Type the missing word/phrase…"
          onChange={(e) => onChange(e.target.value, { lock: false })}
          onKeyDown={(e) => {
            if (e.key === "Enter" && practiceMode && !locked) onChange(e.target.value);
          }}
          onBlur={(e) => {
            if (practiceMode && !locked && e.target.value.trim()) onChange(e.target.value);
          }}
        />
        {locked && <div className="exr-qhint">Answer: {(q.acceptableAnswers || [])[0]}</div>}
      </div>
    );
  }

  // shortanswer / essay — type, snap a photo of written work, or both
  const words = String(value || "").trim().split(/\s+/).filter(Boolean).length;
  return (
    <div className="exr-answerbox">
      <div className="exr-anslabel-row">
        <span className="exr-ans-label">Your answer</span>
        {q.type === "essay" && <span className="exr-wc">{words} word{words !== 1 ? "s" : ""}</span>}
      </div>
      <textarea
        className="exr-textarea"
        rows={q.type === "essay" ? 9 : 4}
        value={value || ""}
        placeholder={q.type === "essay" ? "Write a structured answer — cover all parts of the question…" : "Type a short answer…"}
        onChange={(e) => onChange(e.target.value)}
      />

      {/* Snap written work — camera on phones, file picker on desktop */}
      <div className="exr-photo-row">
        {photo ? (
          <div className="exr-photo-attach">
            <img src={photo} className="exr-photo-thumb" alt="Snapped written work" />
            <div className="exr-photo-actions">
              <button type="button" className="exr-photo-mini" onClick={() => fileRef.current?.click()}>📷 Retake</button>
              <button type="button" className="exr-photo-mini danger" onClick={() => onPhoto?.(null)}>✕ Remove</button>
            </div>
          </div>
        ) : (
          <button type="button" className="exr-photo-btn" disabled={photoBusy} onClick={() => fileRef.current?.click()}>
            {photoBusy ? "Processing photo…" : "📷 Snap your written work"}
          </button>
        )}
        <input ref={fileRef} type="file" accept="image/*" capture="environment" hidden onChange={handlePhotoFile} />
      </div>
      {photoErr && <div className="exr-qhint bad">{photoErr}</div>}
      {photo && <div className="exr-qhint">📷 Photo attached — the AI reads your handwriting and marks it{value?.trim() ? " alongside your typed text" : ""}.</div>}

      {/* Rough work — like the margin of an answer booklet. Saved, never graded. */}
      <button type="button" className="exr-scratch-toggle" onClick={() => setScratchOpen((o) => !o)}>
        ✏ Rough work <i>(not graded)</i> {scratchOpen ? "▲" : "▼"}
      </button>
      {scratchOpen && (
        <textarea
          className="exr-scratch"
          rows={3}
          value={scratch || ""}
          placeholder="Jot down workings, a plan, or points to cover — this is never sent for marking…"
          onChange={(e) => onScratch?.(e.target.value)}
        />
      )}

      {/* Crop the snapped photo before attaching */}
      {cropSrc && (
        <PhotoCrop
          src={cropSrc}
          onUse={(dataUrl) => { onPhoto?.(dataUrl); setCropSrc(null); }}
          onRetake={() => { setCropSrc(null); fileRef.current?.click(); }}
          onCancel={() => setCropSrc(null)}
        />
      )}
    </div>
  );
}

/**
 * Crop modal for snapped written work. Drag a rectangle over the photo, or
 * use it whole. Coordinates are captured in display px and mapped to the
 * image's natural pixels; the result is a ≤1400px JPEG.
 */
function PhotoCrop({ src, onUse, onRetake, onCancel }) {
  const stageRef = useRef(null);
  const imgRef = useRef(null);
  const dragRef = useRef(null);
  const [rect, setRect] = useState(null); // {x,y,w,h} display px

  const toLocal = (e) => {
    const r = stageRef.current.getBoundingClientRect();
    return {
      x: Math.min(Math.max(0, e.clientX - r.left), r.width),
      y: Math.min(Math.max(0, e.clientY - r.top), r.height),
    };
  };

  function onPointerDown(e) {
    e.preventDefault();
    stageRef.current?.setPointerCapture?.(e.pointerId);
    const p = toLocal(e);
    dragRef.current = p;
    setRect({ x: p.x, y: p.y, w: 0, h: 0 });
  }
  function onPointerMove(e) {
    if (!dragRef.current) return;
    const p = toLocal(e);
    const s = dragRef.current;
    setRect({ x: Math.min(s.x, p.x), y: Math.min(s.y, p.y), w: Math.abs(p.x - s.x), h: Math.abs(p.y - s.y) });
  }
  function onPointerUp() {
    dragRef.current = null;
    setRect((r) => (r && r.w > 12 && r.h > 12 ? r : null)); // discard taps
  }

  function useCrop() {
    const img = imgRef.current;
    if (!rect || !img?.naturalWidth) return;
    const k = img.naturalWidth / img.getBoundingClientRect().width;
    const sx = Math.round(rect.x * k);
    const sy = Math.round(rect.y * k);
    const sw = Math.round(rect.w * k);
    const sh = Math.round(rect.h * k);
    const cap = Math.min(1, 1400 / Math.max(sw, sh));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(sw * cap));
    c.height = Math.max(1, Math.round(sh * cap));
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, c.width, c.height);
    onUse(c.toDataURL("image/jpeg", 0.78));
  }

  return (
    <div className="exr-modal-bg" onClick={onCancel}>
      <div className="exr-modal exr-crop" onClick={(e) => e.stopPropagation()}>
        <div className="exr-resume-title">Crop your work</div>
        <p className="exr-resume-sub">Drag a box around the part to mark — or use the whole photo.</p>
        <div
          ref={stageRef}
          className="exr-crop-stage"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        >
          <img ref={imgRef} src={src} alt="Snapped work preview" draggable={false} />
          {rect && <div className="exr-crop-rect" style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }} />}
        </div>
        <div className="exr-crop-btns">
          <button type="button" className="exr-photo-mini" onClick={onRetake}>📷 Retake</button>
          <button
            type="button"
            className="exr-btn ghost"
            onClick={() => downscaleImage(src, 1400, 0.78).then(onUse).catch(() => onUse(src))}
          >Use full photo</button>
          <button type="button" className="exr-btn primary" disabled={!rect} onClick={useCrop}>✂ Crop &amp; use</button>
        </div>
      </div>
    </div>
  );
}

function PracticeFeedback({ q, answer }) {
  const g = gradeObjectiveAnswer(q, answer);
  if (!g) return null;
  return (
    <div className={`exr-feedback${g.correct ? " ok" : " bad"}`}>
      <b>{g.correct ? "✓ Correct" : "✗ Incorrect"}</b>
      {q.type === "fillblank" && !g.correct && (
        <span> — accepted: {(q.acceptableAnswers || []).slice(0, 3).join(", ")}</span>
      )}
      {q.explanation && <p>{q.explanation}</p>}
    </div>
  );
}
