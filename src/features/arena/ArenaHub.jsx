import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  ChevronLeft, Zap, Swords, Radio, Users, Timer, Trophy,
  ChevronRight, Flame, Share2, Bell,
} from "lucide-react";
import { getArenaSummary, declineDuel, getInbox, markInboxRead } from "./arenaApi.js";
import DailyChallengeSheet from "../exam/DailyChallengeSheet.jsx";
import ArenaDuelSheet from "./ArenaDuelSheet.jsx";
import { GoLiveSheet } from "../feed/Composer.jsx";
import "./arena.css";
import StreakPairCard from "./StreakPairCard.jsx";
import { toast } from "../../components/Toast.jsx";

function agoShort(ts) {
  const m = Math.max(0, Math.round((Date.now() - new Date(ts)) / 60000));
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h}h` : `${Math.round(h / 24)}d`;
}

function timeLeft(deadline) {
  const ms = new Date(deadline) - Date.now();
  if (ms <= 0) return "ended";
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  return h > 0 ? `${h}h ${m}m left` : `${Math.max(1, m)}m left`;
}

/**
 * The Arena — one screen for everything competitive:
 * Daily Challenge (async ranked), Duel (live 1v1), Go Live (live quiz room).
 * Below the modes: who's live right now, open challenges from your groups,
 * and your own running daily.
 */
export default function ArenaHub({ token, subjects, onBack, onOpenTab, me }) {
  const navigate = useNavigate();
  const [summary, setSummary] = useState(null);
  const [err, setErr] = useState("");
  const [sheet, setSheet] = useState(null); // "daily" | "live" | "duel"
  const [duelOpponent, setDuelOpponent] = useState(null);

  // Cross-feature deep link: "Challenge" from the leaderboard (or anywhere
  // else) lands here with a pre-picked rival. Mirrors the sc-open-feed
  // pattern — App stores the pending opponent and switches the tab, we
  // consume it once mounted.
  useEffect(() => {
    const consume = (e) => {
      const opp = e?.detail?.opponent || window.__sc_pending_duel;
      if (!opp) return;
      window.__sc_pending_duel = null;
      setDuelOpponent(opp);
      setSheet("duel");
    };
    consume();
    window.addEventListener("sc-open-duel", consume);
    return () => window.removeEventListener("sc-open-duel", consume);
  }, []);

  const load = useCallback(() => {
    getArenaSummary(token).then(setSummary).catch((e) => setErr(e.message));
  }, [token]);

  useEffect(() => { load(); }, [load]);

  const [inbox, setInbox] = useState([]);
  useEffect(() => {
    let alive = true;
    getInbox().then((d) => {
      if (!alive) return;
      setInbox(d.items || []);
      if (d.unread > 0) markInboxRead().then(() => alive && load()).catch(() => {});
    }).catch(() => {});
    return () => { alive = false; };
  }, [load]);

  const openNotice = (n) => {
    const d = n.data || {};
    if (d.liveCode) navigate(`/live/${d.liveCode}`);
    else if (d.url && d.url.startsWith("/exam/")) navigate(d.url);
  };
  // Refresh when the user comes back from a room/challenge.
  useEffect(() => {
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [load]);

  const live = summary?.liveNow || [];
  const challenges = summary?.openChallenges || [];
  const myDaily = summary?.myDaily || null;

  return (
    <div className="arena">
      <header className="arena-head">
        <button type="button" className="arena-back" onClick={onBack} aria-label="Back">
          <ChevronLeft size={22} strokeWidth={2.4} />
        </button>
        <div className="arena-head-t">
          <h1>The Arena</h1>
          <p>Compete with your circle — ranked, live, or head-to-head</p>
        </div>
      </header>

      {/* ── Mode tiles ── */}
      <div className="arena-modes">
        <button type="button" className="arena-mode daily" onClick={() => setSheet("daily")}>
          <span className="arena-mode-ic"><Zap size={22} strokeWidth={2.2} /></span>
          <span className="arena-mode-t">
            <strong>Daily Challenge</strong>
            <small>Up to 15 questions from your practice sets — everyone ranked on one board, 24h</small>
          </span>
          {myDaily && <span className="arena-mode-badge live"><i />live</span>}
        </button>

        <button type="button" className="arena-mode duel" onClick={() => setSheet("duel")}>
          <span className="arena-mode-ic"><Swords size={22} strokeWidth={2.2} /></span>
          <span className="arena-mode-t">
            <strong>Duel</strong>
            <small>Live 1v1 — same questions, same clock, winner takes +20 XP</small>
          </span>
          {(summary?.duels?.pending?.length || 0) > 0 && (
            <span className="arena-mode-badge live"><i />{summary.duels.pending.length} invite{summary.duels.pending.length === 1 ? "" : "s"}</span>
          )}
        </button>

        <button type="button" className="arena-mode golive" onClick={() => setSheet("live")}>
          <span className="arena-mode-ic"><Radio size={22} strokeWidth={2.2} /></span>
          <span className="arena-mode-t">
            <strong>Go Live</strong>
            <small>Host a live quiz room — your circle joins and answers together</small>
          </span>
        </button>
      </div>

      {inbox.length > 0 && (
        <section className="arena-sec">
          <h2><Bell size={14} /> Activity</h2>
          {inbox.slice(0, 6).map((n) => (
            <button key={n.id} type="button" className={`arena-row arena-notice${n.readAt ? "" : " unread"}`} onClick={() => openNotice(n)}>
              <span className="arena-row-t">
                <strong>{n.title}</strong>
                <small>{n.body}</small>
              </span>
              <small className="arena-notice-when">{agoShort(n.createdAt)}</small>
            </button>
          ))}
        </section>
      )}

      <StreakPairCard onOpenTab={onOpenTab} me={me} onToast={(m) => toast.info(m)} />

      {err && <div className="arena-err">{err}</div>}

      {/* ── Your running daily ── */}
      {myDaily && (
        <section className="arena-sec">
          <h2><Zap size={14} /> Your daily challenge</h2>
          <button
            type="button"
            className="arena-row"
            onClick={() => navigate(`/daily/${myDaily.token}`)}
          >
            <span className="arena-row-ic gold"><Share2 size={16} /></span>
            <span className="arena-row-t">
              <strong>{myDaily.questions} questions · {myDaily.taken} taken</strong>
              <small><Timer size={11} /> {timeLeft(myDaily.deadline)} — tap to share it again</small>
            </span>
            <ChevronRight size={16} className="arena-row-go" />
          </button>
        </section>
      )}

      {/* ── Duel invites waiting on me ── */}
      {(summary?.duels?.pending?.length || 0) > 0 && (
        <section className="arena-sec">
          <h2><Swords size={14} /> You're challenged</h2>
          {summary.duels.pending.map((d) => (
            <div key={d.id} className="arena-duelcard">
              <span className="arena-duelcard-vs">
                {d.hostName}
                <small>{d.numQuestions} questions — expires in minutes, not hours</small>
              </span>
              <span className="arena-duelcard-actions">
                <button
                  type="button"
                  className="arena-duelcard-accept"
                  onClick={() => navigate(`/live/${d.liveCode}`, { state: { returnTo: window.location.pathname } })}
                >
                  Fight
                </button>
                <button
                  type="button"
                  className="arena-duelcard-decline"
                  onClick={async () => { try { await declineDuel(d.id); load(); } catch {} }}
                >
                  Pass
                </button>
              </span>
            </div>
          ))}
        </section>
      )}

      {/* ── Duels I'm in ── */}
      {(summary?.duels?.active?.length || 0) > 0 && (
        <section className="arena-sec">
          <h2><Swords size={14} /> Your duels</h2>
          {summary.duels.active.map((d) => (
            <button
              key={d.id}
              type="button"
              className="arena-row"
              onClick={() => navigate(`/live/${d.liveCode}`, { state: { returnTo: window.location.pathname } })}
            >
              <span className="arena-row-ic red"><Swords size={16} /></span>
              <span className="arena-row-t">
                <strong>vs {d.rivalName || "…"}</strong>
                <small>{d.status === "live" ? "opponent is in — finish it" : "waiting for them to join"}</small>
              </span>
              <ChevronRight size={16} className="arena-row-go" />
            </button>
          ))}
        </section>
      )}

      {/* ── Live now ── */}
      {live.length > 0 && (
        <section className="arena-sec">
          <h2><span className="arena-live-dot" /> Live now</h2>
          {live.map((r) => (
            <button
              key={r.code}
              type="button"
              className="arena-row"
              onClick={() => navigate(`/live/${r.code}`, { state: { returnTo: window.location.pathname } })}
            >
              <span className="arena-row-ic red"><Radio size={16} /></span>
              <span className="arena-row-t">
                <strong>{r.title}</strong>
                <small><Users size={11} /> {r.players}/{r.maxPlayers} · hosted by {r.host}</small>
              </span>
              <span className="arena-join">{r.isMember ? "Rejoin" : "Join"}</span>
            </button>
          ))}
        </section>
      )}

      {/* ── Open challenges from your groups ── */}
      {challenges.length > 0 && (
        <section className="arena-sec">
          <h2><Trophy size={14} /> Open challenges</h2>
          {challenges.map((c) => (
            <button
              key={c.token}
              type="button"
              className="arena-row"
              onClick={() => navigate(`/exam/${c.token}`)}
            >
              <span className="arena-row-ic purple"><Trophy size={16} /></span>
              <span className="arena-row-t">
                <strong>{c.name}</strong>
                <small>
                  {c.groupName} · by {c.creatorName} · {c.taken} taken · {timeLeft(c.deadline)}
                </small>
              </span>
              {c.myAttempt
                ? <span className="arena-done">done</span>
                : <ChevronRight size={16} className="arena-row-go" />}
            </button>
          ))}
        </section>
      )}

      {/* ── Empty state ── */}
      {summary && !live.length && !challenges.length && !myDaily && (
        <div className="arena-empty">
          <Flame size={28} strokeWidth={1.8} />
          <strong>Quiet in here — start something.</strong>
          <p>Run a daily challenge, open a live room, and the board lights up. Your friends see it on their home screen too.</p>
        </div>
      )}

      {/* ── Sheets ── */}
      {sheet === "daily" && (
        <DailyChallengeSheet
          onClose={() => { setSheet(null); load(); }}
          onCreated={() => load()}
        />
      )}
      {sheet === "live" && (
        <GoLiveSheet
          token={token}
          subjects={subjects || []}
          onClose={() => { setSheet(null); load(); }}
          onRoomsChanged={() => load()}
        />
      )}
      {sheet === "duel" && (
        <ArenaDuelSheet
          key={duelOpponent?.id || "plain"}
          initialOpponent={duelOpponent}
          onClose={() => { setSheet(null); setDuelOpponent(null); load(); }}
        />
      )}
    </div>
  );
}
