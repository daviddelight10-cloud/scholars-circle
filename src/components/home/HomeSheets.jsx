import { useEffect, useState } from "react";
import { useUI } from "../../contexts/UIContext.jsx";
import HIcon from "./HIcon.jsx";
import { lapsedSubjects } from "../../lib/homeUtils.js";
import { levelProgress } from "../../features/streak-survival/survivalStore.js";
import { localDayKey } from "../../lib/dayKey.js";
import AvatarMark from "../AvatarMark.jsx";
import PremName from "../PremName.jsx";
import { examKeyOf, daysUntil, needPerDay, todayIso } from "../../hooks/useReviewPlan.js";

const FREEZE_COST = 15; // matches the Streak Survival in-game shop price
const FREEZE_CAP = 3; // server cap — keeps the streak meaningful
const HINTPACK_COST = 12; // 3 tokens — server is the price authority
const BOOST_COST = 30;
const HINT_CAP = 15;
const BOOST_CAP = 5;
const DAY_LABELS = ["S", "M", "T", "W", "T", "F", "S"];

const AV_COLORS = ["#FFC55C", "#9DB8E8", "#6EE7A0", "#C0B2FF", "#F9A8D4", "#7CC7FF"];
function avColor(name) {
  let h = 0;
  for (let i = 0; i < (name || "").length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return AV_COLORS[Math.abs(h) % AV_COLORS.length];
}
export function Sheet({ open, onClose, children, hideNav = true }) {
  const { setMobileNavHidden } = useUI();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => setShown(true));
    return () => { cancelAnimationFrame(raf); setShown(false); };
  }, [open]);
  // Sheets live inside #root, whose fixed children lose z-order to the
  // body-level mobile nav on iOS — unmount the nav while a sheet is open.
  // hideNav=false is for sheets that only open on top of another sheet:
  // the flag is a single boolean, so a stacked sheet's cleanup would
  // re-show the nav while the parent sheet is still open.
  useEffect(() => {
    if (!open || !hideNav) return;
    setMobileNavHidden(true);
    return () => setMobileNavHidden(false);
  }, [open, hideNav]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!open) return null;
  return (
    <>
      <div className={`hm-sheet-backdrop${shown ? " show" : ""}`} onClick={onClose} />
      <div className={`hm-sheet${shown ? " show" : ""}`} role="dialog">
        <div className="hm-sh-handle" />
        {children}
      </div>
    </>
  );
}

export function SheetHead({ title, right, onClose }) {
  return (
    <div className="hm-sh-head">
      <h3>{title}</h3>
      {right}
      <button className="hm-sh-close" onClick={onClose} aria-label="Close"><HIcon name="x" size={14} /></button>
    </div>
  );
}

/* ── Shop ── */
export function ShopSheet({ open, onClose, save, onBuyFreeze, onBuyItem, inventory }) {
  const boostCount = inventory?.xpBoosts || 0;
  const hintCount = inventory?.hintTokens || 0;
  const gems = save?.gems || 0;
  const freezes = save?.freezes || 0;
  const canAfford = gems >= FREEZE_COST && freezes < FREEZE_CAP;
  return (
    <Sheet open={open} onClose={onClose}>
      <SheetHead
        title="Rewards shop"
        onClose={onClose}
        right={<span className="hm-sh-bal"><HIcon name="gem" size={13} color="#6EC1FF" />{gems}</span>}
      />
      <p className="hm-sh-sub">Spend gems you earn from questions, quests and achievements.</p>

      <div className="hm-sh-row">
        <div className="hm-sh-ic" style={{ background: "rgba(124,199,255,.1)", color: "var(--c-7cc7ff)" }}>
          <HIcon name="freeze" size={18} />
        </div>
        <div className="hm-sh-info">
          <h4>Streak Freeze {freezes > 0 && <span className="hm-own-tag">owns {freezes}/{FREEZE_CAP}</span>}</h4>
          <p>Miss a day without losing your streak. Auto-used when needed.</p>
        </div>
        <button
          className={`hm-sh-buy${canAfford ? "" : " cant"}`}
          onClick={canAfford ? onBuyFreeze : undefined}
          title={freezes >= FREEZE_CAP ? `Max ${FREEZE_CAP} freezes` : canAfford ? `Buy for ${FREEZE_COST} gems` : "Not enough gems"}
        >
          <HIcon name="gem" size={12} />{FREEZE_COST}
        </button>
      </div>

      <div className="hm-sh-row">
        <div className="hm-sh-ic" style={{ background: "rgba(255,181,71,.1)", color: "#FFC55C" }}>
          <HIcon name="bulb" size={18} />
        </div>
        <div className="hm-sh-info">
          <h4>Hint Tokens ×3 {hintCount > 0 && <span className="hm-own-tag">owns {hintCount}</span>}</h4>
          <p>Stuck in practice? A hint eliminates two wrong options.</p>
        </div>
        <button
          className={`hm-sh-buy${gems >= HINTPACK_COST && hintCount < HINT_CAP ? "" : " cant"}`}
          onClick={gems >= HINTPACK_COST && hintCount < HINT_CAP ? () => onBuyItem?.("hintpack") : undefined}
          title={`Buy 3 for ${HINTPACK_COST} gems`}
        >
          <HIcon name="gem" size={12} />{HINTPACK_COST}
        </button>
      </div>

      <div className="hm-sh-row">
        <div className="hm-sh-ic" style={{ background: "rgba(139,108,255,.12)", color: "var(--c-c0b2ff)" }}>
          <HIcon name="bolt" size={18} />
        </div>
        <div className="hm-sh-info">
          <h4>XP Boost {boostCount > 0 && <span className="hm-own-tag">owns {boostCount}</span>}</h4>
          <p>Double XP on your next quiz or challenge finish — auto-used.</p>
        </div>
        <button
          className={`hm-sh-buy${gems >= BOOST_COST && boostCount < BOOST_CAP ? "" : " cant"}`}
          onClick={gems >= BOOST_COST && boostCount < BOOST_CAP ? () => onBuyItem?.("xpboost") : undefined}
          title={`Buy for ${BOOST_COST} gems`}
        >
          <HIcon name="gem" size={12} />{BOOST_COST}
        </button>
      </div>

      <div className="hm-sh-earn">
        <h5>EARN GEMS</h5>
        <div className="hm-earn-row"><span>Answer questions in practice</span><b><HIcon name="gem" size={11} color="#6EE7A0" />1–3 each</b></div>
        <div className="hm-earn-row"><span>Finish daily quests</span><b><HIcon name="gem" size={11} color="#6EE7A0" />8–18</b></div>
        <div className="hm-earn-row"><span>Unlock achievements</span><b><HIcon name="gem" size={11} color="#6EE7A0" />5+</b></div>
      </div>
    </Sheet>
  );
}

/* ── Leaderboard ── */
export function BoardSheet({ open, onClose, entries, userName, myIdx = -1, onInvite, onViewAll }) {
  const ranked = [...(entries || [])].sort((a, b) => (b.xp || 0) - (a.xp || 0)).slice(0, 5);
  const meEntry = myIdx >= 5 ? entries?.find((e) => e.isMe || e.username === userName) : null;
  return (
    <Sheet open={open} onClose={onClose}>
      <SheetHead title="Circle leaderboard" onClose={onClose} right={<span className="hm-lb-reset">This week</span>} />
      <p className="hm-sh-sub">Your weekly circle race — everyone starts at zero on Monday.</p>
      <div style={{ marginTop: 10 }}>
        {ranked.length === 0 && (
          <p style={{ fontSize: 12, color: "var(--hm-faint)", textAlign: "center", padding: "16px 0" }}>
            No leaderboard data yet.
          </p>
        )}
        {ranked.map((e, i) => {
          const isMe = e.isMe || e.username === userName;
          const name = isMe ? "You" : (e.fullName || e.username);
          return (
            <div key={e.userId || e.username || i} className={`hm-lb-row${isMe ? " me" : ""}`}>
              <span className="hm-lb-rank">{i + 1}</span>
              <AvatarMark avatar={e.avatar} name={name} size={32} premium={e.premium} className="hm-lb-av" style={e.avatar ? {} : { background: avColor(name) }} />
              <div className="hm-lb-name">
                <h4>{e.premium ? <PremName name={name} /> : name}</h4>
                {e.streak > 0 && (
                  <span><HIcon name="flame" size={9} color="#FF8A3D" />{e.streak}d streak</span>
                )}
              </div>
              <span className="hm-lb-xp">{(e.xp || 0).toLocaleString()} XP</span>
            </div>
          );
        })}
        {meEntry && (
          <div className="hm-lb-row me" style={{ marginTop: 6, borderTop: "1px dashed var(--hm-stroke)" }}>
            <span className="hm-lb-rank">{myIdx + 1}</span>
            <AvatarMark avatar={meEntry.avatar} name="You" size={32} premium={meEntry.premium} className="hm-lb-av" style={meEntry.avatar ? {} : { background: avColor("You") }} />
            <div className="hm-lb-name"><h4>{meEntry.premium ? <PremName name="You" /> : "You"}</h4></div>
            <span className="hm-lb-xp">{(meEntry.xp || 0).toLocaleString()} XP</span>
          </div>
        )}
      </div>
      {onViewAll && (
        <button className="hm-lb-invite" onClick={onViewAll}>
          <HIcon name="trophy" size={14} />View full leaderboard
        </button>
      )}
      <button className="hm-lb-invite secondary" onClick={onInvite}>
        <HIcon name="userPlus" size={14} />Invite friends to your circle
      </button>
    </Sheet>
  );
}

/* ── Stats — the main analytics surface ── */
export function StatsSheet({ open, onClose, fsrsStats, save, fetchAnalytics, onViewFull }) {
  const [days, setDays] = useState(7);
  const [analytics, setAnalytics] = useState(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!open || !fetchAnalytics) return;
    let live = true;
    fetchAnalytics(days).then((d) => { if (live && d) setAnalytics(d); });
    return () => { live = false; };
  }, [open, days, fetchAnalytics]);

  const retention = fsrsStats?.avgRetrievability != null ? Math.round(fsrsStats.avgRetrievability * 100) : null;
  const daily = analytics?.dailyReviews || {};
  const goal = fsrsStats?.dailyGoal || 0;
  const doneToday = fsrsStats?.reviewedToday || 0;
  const goalPct = goal > 0 ? Math.min(1, doneToday / goal) : 0;
  const { level, into: xpIn, needed: xpNeeded } = levelProgress(save?.xp || 0);

  const dayList = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    const key = localDayKey(d);
    dayList.push({ label: DAY_LABELS[d.getDay()], count: daily[key] || 0, today: i === 0 });
  }
  const max = Math.max(1, ...dayList.map((d) => d.count));
  const periodReviews = dayList.reduce((s, d) => s + d.count, 0);
  const masteredPeriod = analytics?.masteredThisPeriod ?? null;

  // Per-subject breakdown: fsrsStats.bySubject + analytics lapse/difficulty maps
  const bySubject = fsrsStats?.bySubject || {};
  const lapseMap = analytics?.lapseBySubject || {};
  const diffMap = analytics?.difficultyBySubject || {};
  const subjRows = Object.entries(bySubject)
    .map(([name, s]) => {
      const l = lapseMap[name];
      return {
        name,
        total: s.total || 0,
        due: s.due || 0,
        masteredPct: s.total ? Math.round(((s.mastered || 0) / s.total) * 100) : 0,
        lapsePct: l?.total ? Math.round((l.lapsed / l.total) * 100) : 0,
        diff: diffMap[name]?.avg,
      };
    })
    .sort((a, b) => b.lapsePct - a.lapsePct || b.due - a.due);

  const RING_R = 26;
  const RING_C = 2 * Math.PI * RING_R;

  return (
    <Sheet open={open} onClose={onClose}>
      <SheetHead
        title="Your stats"
        onClose={onClose}
        right={
          <span className="hm-range">
            {[7, 30].map((d) => (
              <button key={d} className={`hm-range-chip${days === d ? " on" : ""}`} onClick={() => setDays(d)}>
                {d}D
              </button>
            ))}
          </span>
        }
      />

      <div className="hm-an-top">
        {goal > 0 && (
          <div className="hm-goal-ring" title={`${doneToday} of ${goal} daily reviews done`}>
            <svg viewBox="0 0 64 64">
              <circle className="hm-goal-ring-bg" cx="32" cy="32" r={RING_R} />
              <circle
                className="hm-goal-ring-fg" cx="32" cy="32" r={RING_R}
                strokeDasharray={RING_C}
                strokeDashoffset={RING_C * (1 - goalPct)}
              />
            </svg>
            <div className="hm-goal-ring-lbl"><b>{doneToday}/{goal}</b><span>goal</span></div>
          </div>
        )}
        {retention != null && (
          <div className="hm-an-big">
            <b>{retention}%</b>
            <span className="hm-an-trend"><HIcon name="trendUp" size={10} />retention</span>
          </div>
        )}
      </div>
      <p className="hm-an-lbl">Average memory retrievability across your cards.</p>

      {save && (
        <div className="hm-xp-row">
          <span className="hm-lvl">LVL {level}</span>
          <div className="hm-xpbar"><i style={{ width: `${Math.min(100, (xpIn / xpNeeded) * 100)}%` }} /></div>
          <span className="hm-xptext">{xpIn}/{xpNeeded}</span>
        </div>
      )}

      <div className={`hm-an-chart${days > 7 ? " many" : ""}`}>
        {dayList.map((d, i) => (
          <div key={i} className={`hm-an-col${d.today ? " today" : ""}`}>
            <i style={{ height: `${Math.max(6, (d.count / max) * 100)}%` }} title={`${d.count} reviews`} />
            {days <= 7 && <span>{d.label}</span>}
          </div>
        ))}
      </div>
      {days > 7 && <p className="hm-an-lbl" style={{ textAlign: "center" }}>Reviews per day — last {days} days</p>}

      <div className="hm-an-duo">
        <div className="hm-an-mini"><b>{periodReviews}</b><span>reviews in {days}d</span></div>
        <div className="hm-an-mini"><b>{masteredPeriod ?? "—"}</b><span>mastered</span></div>
      </div>

      {lapsedSubjects(analytics).length > 0 && (
        <div className="hm-an-weak">
          <h5>NEEDS WORK</h5>
          <div className="hm-an-weak-row">
            {lapsedSubjects(analytics).map((s) => (
              <span key={s.name} className="hm-weak-chip">{s.name} · {s.rate}% ever missed</span>
            ))}
          </div>
        </div>
      )}

      <button className="hm-an-link" onClick={() => setExpanded((v) => !v)}>
        {expanded ? "Hide breakdown" : "Subject breakdown"}<HIcon name="arrowR" size={13} />
      </button>

      {expanded && (
        <div className="hm-subj">
          {subjRows.length === 0 && <p className="hm-an-lbl">No subject data yet.</p>}
          {subjRows.map((s) => (
            <div key={s.name} className="hm-subj-row">
              <div className="hm-subj-name">
                <h4>{s.name}</h4>
                <span>{s.total} items{s.due > 0 ? ` · ${s.due} due` : ""}{s.diff ? ` · diff ${s.diff}` : ""}</span>
              </div>
              <span className="hm-subj-stat">{s.masteredPct}% mastered</span>
              {s.lapsePct > 0 && <span className="hm-subj-lapse">{s.lapsePct}% ever missed</span>}
            </div>
          ))}
        </div>
      )}

      {onViewFull && (
        <button className="hm-an-link" onClick={onViewFull}>
          View full stats<HIcon name="arrowR" size={13} />
        </button>
      )}
    </Sheet>
  );
}

/* ── Daily goal ── */
const GOAL_OPTS = [
  { n: 10, name: "Light", sub: "≈ 10 min a day — keep the streak alive" },
  { n: 20, name: "Balanced", sub: "≈ 20 min a day — steady progress" },
  { n: 40, name: "Intense", sub: "≈ 40 min a day — exam-mode grind" },
];

export function GoalSheet({ open, onClose, dailyGoal, onSelect }) {
  return (
    <Sheet open={open} onClose={onClose}>
      <SheetHead title="Daily review goal" onClose={onClose} />
      <p className="hm-sh-sub">How many review items do you want to clear each day?</p>
      {GOAL_OPTS.map((o) => (
        <button key={o.n} className={`hm-goal-opt${dailyGoal === o.n ? " sel" : ""}`} onClick={() => onSelect(o.n)}>
          <span className="hm-g-num">{o.n}</span>
          <span className="hm-g-info"><h4>{o.name}</h4><p>{o.sub}</p></span>
          <span className="hm-g-check"><HIcon name="check" size={12} /></span>
        </button>
      ))}
      <p className="hm-goal-note">Your goal caps how many due items appear in each daily review session.</p>
    </Sheet>
  );
}

/* ── Study plan: exam dates per folder + daily goal ── */
const up5 = (n) => Math.min(100, Math.ceil(n / 5) * 5);

export function StudyPlanSheet({ open, onClose, folders, prefs, goal, focusKey, onSetExam, onSetGoal }) {
  const [err, setErr] = useState(null);
  const list = folders || [];
  const focus = list.find((f) => examKeyOf(f) === focusKey) || null;
  const focusIso = focus ? prefs?.[examKeyOf(focus)] : null;
  const focusDays = focusIso ? daysUntil(focusIso) : null;
  const need = focus && focusDays != null && focusDays >= 0 ? needPerDay(focus, focusDays) : null;

  const changeDate = async (f, value) => {
    setErr(null);
    const ok = await onSetExam(examKeyOf(f), value || null);
    if (!ok) setErr("Couldn't save that date — check your connection.");
  };

  return (
    <Sheet open={open} onClose={onClose}>
      <SheetHead title="Study plan" onClose={onClose} />
      <p className="hm-sh-sub">Set exam dates and a daily goal. Your reviews are paced around the nearest exam.</p>

      <h5 className="hm-plan-h">EXAM DATES</h5>
      {list.length === 0 && <p className="hm-sh-sub">Add study materials first — each folder can then have its own exam date.</p>}
      {list.map((f) => {
        const iso = prefs?.[examKeyOf(f)] || "";
        const d = iso ? daysUntil(iso) : null;
        const sub = d == null ? "No date set" : d < 0 ? "Date passed" : d === 0 ? "Today" : `${d} day${d === 1 ? "" : "s"} to go`;
        return (
          <div className="hm-plan-row" key={f.key}>
            <label htmlFor={`ex-${f.key}`}>
              <b>{f.folderName}</b>
              <small className={d != null && d >= 0 && d <= 7 ? "soon" : ""}>{sub}</small>
            </label>
            <input
              id={`ex-${f.key}`}
              type="date"
              className="hm-plan-date"
              value={iso}
              min={todayIso()}
              onChange={(e) => changeDate(f, e.target.value)}
            />
            {iso && <button className="hm-plan-clear" aria-label={`Clear ${f.folderName} exam date`} onClick={() => changeDate(f, "")}>×</button>}
          </div>
        );
      })}
      {err && <p className="hm-plan-err" role="alert">{err}</p>}

      <h5 className="hm-plan-h">DAILY GOAL</h5>
      <div className="hm-plan-goal">
        <button aria-label="Lower goal" disabled={goal <= 5} onClick={() => onSetGoal(Math.max(5, goal - 5))}>−</button>
        <div className="hm-plan-gv">{goal}<small>reviews a day · about {Math.max(1, Math.round(goal * 20 / 60))} min</small></div>
        <button aria-label="Raise goal" disabled={goal >= 100} onClick={() => onSetGoal(Math.min(100, goal + 5))}>+</button>
      </div>
      <p className="hm-plan-hint">
        {need != null ? (
          <>
            For {focus.folderName} you need about <b>{need} a day</b> (cards due plus cards still learning).
            {need > goal ? <button onClick={() => onSetGoal(up5(need))}>Use {up5(need)}/day</button> : " Your goal covers it."}
          </>
        ) : "Add an exam date to get a suggested daily pace."}
      </p>
      <button className="hm-plan-done" onClick={onClose}>Done</button>
    </Sheet>
  );
}

/* ── Choose materials to practise (multi-select) ── */
export function MaterialsSheet({ open, onClose, materials, selected, onChange }) {
  const [q, setQ] = useState("");
  const sel = new Set(selected);
  const term = q.trim().toLowerCase();
  const list = (materials || []).filter((m) => !term || m.title.toLowerCase().includes(term) || (m.folderName || "").toLowerCase().includes(term));
  const toggle = (id) => onChange(sel.has(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  const count = selected.length;

  return (
    // Only reachable from inside the Review-options sheet — that sheet
    // already holds the nav claim, so this one must not touch the flag.
    <Sheet open={open} onClose={onClose} hideNav={false}>
      <SheetHead title="Choose materials" onClose={onClose} />
      <p className="hm-sh-sub">Pick one or more materials to practise. Cards that are due come first; if nothing is due, you practise ahead.</p>
      {(materials || []).length > 6 && (
        <input className="hm-mat-q" type="search" placeholder="Search materials" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search materials" />
      )}
      <div className="hm-mat-tools">
        <button onClick={() => onChange([...new Set([...selected, ...list.map((m) => m.id)])])}>Select all{term ? " shown" : ""}</button>
        <button onClick={() => onChange(list.length && term ? selected.filter((id) => !list.some((m) => m.id === id)) : [])} disabled={!count}>Clear</button>
        <button onClick={() => onChange((materials || []).filter((m) => m.due > 0).map((m) => m.id))}>Due only</button>
      </div>
      <div className="hm-mat-list" role="group" aria-label="Materials">
        {list.length === 0 && <p className="hm-sh-sub">No materials match.</p>}
        {list.map((m) => (
          <label key={m.id} className={`hm-mat-row${sel.has(m.id) ? " on" : ""}`}>
            <input type="checkbox" checked={sel.has(m.id)} onChange={() => toggle(m.id)} />
            <span className="hm-mat-box" aria-hidden="true"><HIcon name="check" size={11} /></span>
            <span className="hm-mat-t"><b>{m.title}</b><small>{m.folderName}</small></span>
            <span className={`hm-mat-n${m.due > 0 ? " due" : ""}`}>{m.due > 0 ? `${m.due} due` : `${m.total} cards`}</span>
          </label>
        ))}
      </div>
      <button className="hm-mat-done" onClick={onClose}>{count ? `Done · ${count} selected` : "Done"}</button>
    </Sheet>
  );
}
