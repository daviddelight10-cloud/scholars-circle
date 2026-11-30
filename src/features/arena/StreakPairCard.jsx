import { useCallback, useEffect, useRef, useState } from "react";
import { Flame, UserPlus, X, Check, Bell, Zap, ShieldCheck, Timer } from "lucide-react";
import { getStreakPair, inviteStreakPair, respondStreakPair, endStreakPair, nudgeStreakPair, searchPeers } from "./arenaApi.js";
import { practiceNow } from "./practice.js";
import { Avatar } from "../feed/feedUi.jsx";

function hm(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  const h = Math.floor(m / 60);
  return h > 0 ? `${h}h ${m % 60}m` : `${m}m`;
}

// Streak pact — the bigger-stake flame. Both partners must study each UTC
// day; the shared streak dies when either misses. Lives in the Arena hub.
export default function StreakPairCard({ onToast, onOpenTab, me }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [inviting, setInviting] = useState(false);
  const [q, setQ] = useState("");
  const [peers, setPeers] = useState([]);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const loadedAt = useRef(Date.now());
  const debounce = useRef(null);

  const load = useCallback(() => {
    getStreakPair()
      .then((d) => { setData(d.pair); loadedAt.current = Date.now(); })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000);
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);
    return () => { clearInterval(t); window.removeEventListener("focus", onFocus); };
  }, [load]);

  useEffect(() => {
    if (!inviting) return;
    clearTimeout(debounce.current);
    debounce.current = setTimeout(() => {
      searchPeers(q).then((list) => setPeers(Array.isArray(list) ? list : [])).catch(() => {});
    }, 250);
    return () => clearTimeout(debounce.current);
  }, [q, inviting]);

  const run = async (fn, okMsg, failMsg) => {
    setBusy(true);
    try { await fn(); if (okMsg) onToast?.(okMsg); return true; }
    catch (e) { onToast?.(failMsg(e)); return false; }
    finally { setBusy(false); }
  };

  const invite = async (userId) => {
    if (await run(() => inviteStreakPair(userId), "Pact sent — they accept, the flame begins", (e) => (e.message === "pair_exists" ? "A pact already exists between you two" : "Couldn't send the pact"))) {
      setInviting(false);
      load();
    }
  };
  const respond = async (accept) => {
    if (await run(() => respondStreakPair(data.id, accept), accept ? "Pact sealed — study today to light the flame" : "Invite declined", () => "Couldn't respond — try again")) load();
  };
  const end = async () => {
    if (await run(() => endStreakPair(data.id), "Pact ended", () => "Couldn't end it — try again")) setData(null);
  };
  const poke = () => run(() => nudgeStreakPair(data.id), `Poke sent to ${firstName}`, (e) => (e.message === "too_soon" ? "You already poked them recently — give it a few hours" : e.message === "already_in" ? "They're already in today" : "Couldn't send the poke"));

  if (loading) return null;
  const partner = data?.partner;
  const firstName = (partner?.name || partner?.fullName || partner?.username || "your partner").split(" ")[0];
  const msLeft = data ? Math.max(0, data.msLeftToday - (now - loadedAt.current)) : 0;
  const next = data?.next;
  const pct = next ? Math.min(100, Math.round(((data.streak - next.from) / (next.days - next.from)) * 100)) : 100;

  return (
    <section className="arena-sec arena-pact">
      <h2><Flame size={14} /> Streak pact</h2>

      {!data && !inviting && (
        <button type="button" className="arena-pact-pitch" onClick={() => setInviting(true)}>
          <span className="arena-pact-pitch-ic"><Flame size={26} strokeWidth={2.2} /></span>
          <span className="arena-row-t">
            <strong>Keep a flame alive with a friend</strong>
            <small>Both study daily or the flame dies. Hit 3, 7, 14, 30 days for bonus XP, badges and a shout-out in the feed.</small>
          </span>
          <span className="arena-pact-pitch-go"><UserPlus size={15} /> Pick</span>
        </button>
      )}

      {inviting && !data && (
        <div className="arena-pact-invite">
          <input className="arena-pact-search" placeholder="Search scholars…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
          <div className="arena-pact-peers">
            {peers.slice(0, 5).map((p) => (
              <button key={p.id} type="button" className="arena-row compact" disabled={busy} onClick={() => invite(p.id)}>
                <Avatar user={p} size={30} />
                <span className="arena-row-t">
                  <strong>{p.name || p.fullName || p.username}</strong>
                  <small>{p.xp || 0} XP{p.streak > 0 ? ` · 🔥 ${p.streak}` : ""}</small>
                </span>
                <UserPlus size={15} className="arena-row-go" />
              </button>
            ))}
            {peers.length === 0 && <p className="arena-pact-empty">No scholars found — try a name</p>}
          </div>
          <button type="button" className="arena-pact-cancel" onClick={() => setInviting(false)}>Cancel</button>
        </div>
      )}

      {data?.status === "pending" && (
        <div className="arena-row arena-pact-pending">
          <Avatar user={partner} size={38} />
          <span className="arena-row-t">
            <strong>{partner?.name || partner?.username || "Partner"}</strong>
            <small>{data.iAmInviter ? "Pact sent — waiting on them to accept" : "wants a streak pact — accept to light the flame"}</small>
          </span>
          {data.iAmInviter ? (
            <button type="button" className="arena-pact-end" disabled={busy} onClick={end}>Cancel</button>
          ) : (
            <span className="arena-pact-actions">
              <button type="button" className="arena-pact-yes" disabled={busy} onClick={() => respond(true)} aria-label="Accept pact"><Check size={16} /></button>
              <button type="button" className="arena-pact-no" disabled={busy} onClick={() => respond(false)} aria-label="Decline pact"><X size={16} /></button>
            </span>
          )}
        </div>
      )}

      {data?.status === "active" && (
        <div className={`arena-pact-hero${data.bothToday ? " safe" : data.atRisk ? " risk" : ""}`}>
          <div className="arena-pact-duo">
            <span className={`arena-pact-seat${data.iStudiedToday ? " in" : ""}`}>
              <Avatar user={me || { name: "You" }} size={46} />
              <i>{data.iStudiedToday ? <Check size={11} strokeWidth={3.5} /> : null}</i>
              <small>You</small>
            </span>
            <span className={`arena-pact-flame big${data.streak > 0 ? " lit" : ""}`}>
              <Flame size={34} strokeWidth={2.1} />
              <b>{data.streak}</b>
            </span>
            <span className={`arena-pact-seat${data.partnerStudiedToday ? " in" : ""}`}>
              <Avatar user={partner} size={46} />
              <i>{data.partnerStudiedToday ? <Check size={11} strokeWidth={3.5} /> : null}</i>
              <small>{firstName}</small>
            </span>
          </div>

          <div className="arena-pact-status">
            {data.bothToday ? (
              <span className="ok"><ShieldCheck size={14} /> Both in today — your {data.streak}-day flame is safe</span>
            ) : data.atRisk ? (
              <span className="warn"><Timer size={14} /> {data.streak}-day flame dies in {hm(msLeft)} unless you both study</span>
            ) : (
              <span><Timer size={14} /> Study together today to {data.streak > 0 ? "grow" : "light"} the flame · {hm(msLeft)} left</span>
            )}
          </div>

          {next && (
            <div className="arena-pact-ladder">
              <div className="arena-pact-bar"><div style={{ width: `${pct}%` }} /></div>
              <small>{next.days - data.streak} day{next.days - data.streak === 1 ? "" : "s"} to the {next.days}-day mark · +{next.xp} XP each{data.best > data.streak ? ` · best ${data.best}` : ""}</small>
            </div>
          )}

          <div className="arena-pact-ctas">
            {!data.iStudiedToday && (
              <button type="button" className="arena-pact-go" onClick={() => practiceNow(onOpenTab)}><Zap size={15} /> Practice now</button>
            )}
            {data.iStudiedToday && !data.partnerStudiedToday && (
              <button type="button" className="arena-pact-go" disabled={busy} onClick={poke}><Bell size={15} /> Poke {firstName}</button>
            )}
            {!data.iStudiedToday && !data.partnerStudiedToday && (
              <button type="button" className="arena-pact-ghost" disabled={busy} onClick={poke}><Bell size={14} /> Poke {firstName}</button>
            )}
          </div>
          <button type="button" className="arena-pact-endlink" disabled={busy} onClick={end}>End pact</button>
        </div>
      )}
    </section>
  );
}
