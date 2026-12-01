import { memo, useEffect, useMemo, useState } from "react";
import HIcon from "./HIcon.jsx";
import { API_BASE } from "../../lib/constants";
import { examKeyOf, daysUntil, needPerDay } from "../../hooks/useReviewPlan.js";

function getAuthHeaders() {
  try {
    const authData = JSON.parse(localStorage.getItem("scholars-circle-auth") || "{}");
    return { "Content-Type": "application/json", Authorization: `Bearer ${authData.authToken}` };
  } catch {
    return { "Content-Type": "application/json" };
  }
}

const RING_C = 138.2; // 2πr for r=22
const SCOPE_KEY = "sc_home_review_scope";
const SIZE_KEY = "sc_home_review_size";
const MATS_KEY = "sc_home_review_mats";
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, String(v)); } catch {} };

function relIn(ts) {
  const mins = Math.round((new Date(ts) - Date.now()) / 60000);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.round(hrs / 24)}d`;
}

const mins = (n) => `~${Math.max(1, Math.round((n * 20) / 60))} min`;

const CalIcon = () => (
  <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="5" width="16" height="16" rx="2" /><path d="M4 10h16M9 3v4M15 3v4" /></svg>
);
const CheckIcon = () => (
  <svg className="hm-ck" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12l5 5 9-10" /></svg>
);
const Chevron = () => (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9l6 6 6-6" /></svg>
);

// Returning-user hero: the momentum mirror. Home answers "how am I doing?",
// My Space answers "what should I do?" — configuration lives there, not here.
function ReturningHero({ fsrsStats, bankDueCount, folders, foldersLoading, prefs, onOpenSpace, onOpenPlan }) {
  const [week, setWeek] = useState(null);
  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        const res = await fetch(`${API_BASE}/api/resources/fsrs/analytics?days=7`, { headers: getAuthHeaders() });
        if (res.ok && !dead) setWeek(await res.json());
      } catch {}
    })();
    return () => { dead = true; };
  }, []);

  const reduced = useMemo(() => window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false, []);
  const goal = fsrsStats?.dailyGoal || 20;
  const done = fsrsStats?.reviewedToday || 0;
  const ringPct = goal > 0 ? Math.min(1, done / goal) : 0;

  const list = useMemo(() => (Array.isArray(folders) ? folders : []).filter((f) => f && f.total > 0), [folders]);
  const due = list.reduce((sum, f) => sum + (f.due || 0), 0) + (bankDueCount || 0);
  const hasData = list.length > 0 || (fsrsStats?.totalItems || 0) > 0;
  const fallbackDue = (fsrsStats?.dueCount || 0) + (bankDueCount || 0);
  const shownDue = list.length ? due : fallbackDue;

  // Streak framing — at stake when today is untouched, alive otherwise.
  const streak = fsrsStats?.streak || 0;
  const streakLine = streak > 0
    ? done > 0
      ? `🔥 ${streak}-day streak — safe for today`
      : `🔥 ${streak}-day streak — one session keeps it alive`
    : null;

  // 7-day activity strip — intensity by review count, today last.
  const strip = useMemo(() => {
    const days = [];
    const now = Date.now();
    const keys = [];
    for (let d = 6; d >= 0; d--) keys.push(new Date(now - d * 86400000).toISOString().slice(0, 10));
    const counts = keys.map((k) => week?.dailyReviews?.[k] ?? null);
    const max = Math.max(1, ...counts.map((c) => c || 0));
    return keys.map((k, i) => ({
      key: k,
      count: counts[i],
      today: i === keys.length - 1,
      intensity: counts[i] == null ? 0 : Math.min(1, (counts[i] || 0) / max),
    }));
  }, [week]);

  const weekTotal = useMemo(() => {
    if (!week?.dailyReviews) return 0;
    return strip.reduce((sum, d) => sum + (d.count || 0), 0);
  }, [week, strip]);

  // Mastery pull — the course closest to done is the finish line in sight.
  const masteryPull = useMemo(() => {
    let best = null;
    for (const f of list) {
      if (!f.total || !f.mastered) continue;
      const pct = f.mastered / f.total;
      const left = f.total - f.mastered;
      if (pct >= 1 || left <= 0) continue;
      if (!best || pct > best.pct) best = { name: f.folderName, left, pct };
    }
    return best && best.pct >= 0.3 ? best : null;
  }, [list]);

  // Exam urgency — nearest upcoming exam across folders.
  const examInfo = useMemo(() => {
    let best = null;
    for (const f of list) {
      const iso = prefs?.[examKeyOf(f)];
      const d = iso ? daysUntil(iso) : null;
      if (d != null && d >= 0 && (!best || d < best.days)) best = { folder: f, days: d };
    }
    return best;
  }, [list, prefs]);

  const idle = done < goal && shownDue > 0;

  // Comeback detection — the user built a streak once but it's gone, meaning
  // they've been away long enough to lose it. This is the highest-churn moment
  // in the product: returning to a dead streak and a big pile. The welcome
  // must reframe the gap as a fresh start and shrink the ask, never shame.
  const longest = fsrsStats?.longestStreak || 0;
  const isComeback = streak === 0 && longest >= 3 && done === 0;

  // One coherent story for ring + CTA. The ring is the habit floor; due is
  // the memory debt — when both speak at once they must not contradict.
  const goalMet = done >= goal;
  // Bound the ask: students decide by time cost, not card count, and large
  // due numbers only shame. Chunk big debts into one session-sized piece —
  // you never need to clear 87, you need to start. Comebacks get an even
  // smaller piece — momentum matters more than volume on day one back.
  const chunk = isComeback
    ? Math.min(shownDue, 10)
    : Math.min(shownDue, Math.max(goal, 20));
  const ctaTitle = shownDue > 0
    ? isComeback
      ? `Ease back in — ${chunk} card${chunk === 1 ? "" : "s"}, ${mins(chunk)}`
      : chunk < shownDue
        ? `Start with ${chunk} — ${mins(chunk)}`
        : `Review ${shownDue.toLocaleString()} due — ${mins(shownDue)}`
    : "Practice in My Space";
  const ctaSub = shownDue > 0
    ? isComeback
      ? "your cards kept their place — one small session rebuilds the habit"
      : goalMet
        ? "goal met — every extra card is banked memory"
        : "memory fades fast — catch it today"
    : done > 0
      ? "all caught up — memory maintenance complete"
      : "pick any file and dive in";
  // Ring reconciliation: nothing due means the goal is unreachable today —
  // an incomplete ring would indict the user for something they cannot fix.
  // Caught-up reads as done.
  const ringDone = goalMet || (shownDue === 0 && done > 0);

  return (
    <div className={`hm-hero${idle ? " idle" : ""}`}>
      <div className="hm-hero-glow" aria-hidden="true" />
      <div className="hm-hero-top">
        <div>
          <div className="hm-tag"><span className="hm-dot" />{isComeback ? "WELCOME BACK" : "TODAY"}</div>
          {isComeback ? (
            <div className="hm-streakline">🏆 your best was {longest} day{longest === 1 ? "" : "s"} — the record is yours to reclaim</div>
          ) : streakLine && <div className="hm-streakline">{streakLine}</div>}
          <div className="hm-strip" role="img" aria-label="Reviews per day, last 7 days">
            {strip.map((d) => (
              <span
                key={d.key}
                className={`hm-cell${d.today ? " today" : ""}`}
                title={d.count == null ? "" : `${d.count} reviewed`}
                style={{ opacity: d.count == null ? 0.25 : 0.25 + d.intensity * 0.75 }}
              />
            ))}
          </div>
          <div className="hm-proof">
            {isComeback
              ? "A fresh week — clean slate, same deck"
              : weekTotal > 0
                ? <><b>{weekTotal}</b> reviewed this week{week?.masteredThisPeriod ? <> · <b>{week.masteredThisPeriod}</b> mastered</> : null}</>
                : done > 0 ? <><b>{done}</b> reviewed today</> : "Your week starts here"}
          </div>
          {masteryPull && (
            <div className="hm-nudge">🏁 {masteryPull.name} — <b>{masteryPull.left}</b> card{masteryPull.left === 1 ? "" : "s"} from full mastery</div>
          )}
        </div>
        <button className={`hm-ring${ringDone ? " done" : ""}`} onClick={() => onOpenPlan?.(null)} aria-label={`Daily goal: ${done} of ${goal} reviewed today`}>
          <svg width="58" height="58" viewBox="0 0 54 54" aria-hidden="true">
            <circle cx="27" cy="27" r="22" fill="none" stroke="rgba(255,255,255,.14)" strokeWidth="5" />
            <circle className="hm-ring-arc" cx="27" cy="27" r="22" fill="none" stroke={ringDone ? "#3DDC97" : "url(#hm-grad)"} strokeWidth="5" strokeLinecap="round" strokeDasharray={RING_C} strokeDashoffset={RING_C * (1 - ringPct)} style={{ transition: "stroke-dashoffset .6s" }} />
            <defs>
              <linearGradient id="hm-grad" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#FFC857" /><stop offset="100%" stopColor="#F5A623" />
                {!reduced && <animateTransform attributeName="gradientTransform" type="rotate" from="0 .5 .5" to="360 .5 .5" dur="6s" repeatCount="indefinite" />}
              </linearGradient>
            </defs>
          </svg>
          <div className="hm-ring-lbl"><b>{done}/{goal}</b><span>TODAY</span></div>
        </button>
      </div>

      {examInfo && (
        <button className="hm-exam" onClick={() => onOpenPlan?.(examKeyOf(examInfo.folder))} aria-label="Study plan">
          <CalIcon />
          <div className="hm-exam-t">
            <b>{examInfo.folder.folderName} exam {examInfo.days === 0 ? "today" : examInfo.days === 1 ? "tomorrow" : `in ${examInfo.days} days`}</b>
            <span>{examInfo.days <= 3 ? "Final stretch — every review counts double" : "Your reviews are already building toward it"}</span>
          </div>
          {examInfo.days > 0 && (
            <div className="hm-exam-r" aria-hidden="true">
              <b>{examInfo.days}</b>
              <small>{examInfo.days === 1 ? "day" : "days"}</small>
              <i><u style={{ width: `${Math.max(6, (1 - Math.min(examInfo.days, 30) / 30) * 100)}%` }} /></i>
            </div>
          )}
        </button>
      )}

      <div className="hm-act">
        <button className={`hm-cta${idle ? " idle" : ""}`} onClick={() => onOpenSpace?.()}>
          <span>{ctaTitle}</span>
          <small>{ctaSub}</small>
        </button>
      </div>
    </div>
  );
}

// First-run hero: no review data yet — nudge toward first upload + community.
function FirstRunHero({ onAddFirst, onTrySample }) {
  return (
    <div className="hm-hero">
      <div className="hm-hero-glow" aria-hidden="true" />
      <div className="hm-hero-top">
        <div className="hm-tag"><span className="hm-dot" />WELCOME TO SCHOLARS CIRCLE</div>
        <div className="hm-hero-spark"><HIcon name="spark" size={18} /></div>
      </div>
      <h2 className="hm-fr-title">Turn your notes into memory.</h2>
      <p className="hm-fr-sub">
        Scholars Circle turns every PDF you upload into practice questions and daily
        reviews — so the reading you do today actually sticks on exam day.
        Then invite your study group: live quiz rooms turn revision into a competition.
      </p>
      <div className="hm-steps">
        <span className="hm-step"><b>1</b>&nbsp;Add a PDF</span>
        <span className="hm-step-arrow">→</span>
        <span className="hm-step"><b>2</b>&nbsp;AI makes cards</span>
        <span className="hm-step-arrow">→</span>
        <span className="hm-step"><b>3</b>&nbsp;Review daily</span>
      </div>
      <button className="hm-cta hm-cta-solo" onClick={onAddFirst}>
        <HIcon name="plus" size={15} />Add your first PDF
      </button>
      <button className="hm-cta-ghost2" onClick={onTrySample}>
        <HIcon name="users" size={14} />Try a sample deck
      </button>
    </div>
  );
}

function HomeHero(props) {
  return props.firstRun ? <FirstRunHero {...props} /> : <ReturningHero {...props} />;
}

export default memo(HomeHero);
