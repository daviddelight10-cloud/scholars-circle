import { useCallback, useEffect, useRef, useState } from "react";
import { Flame, Check, Zap, Bell, ChevronRight, UserPlus, Timer } from "lucide-react";
import { getStreakPair, nudgeStreakPair } from "../../features/arena/arenaApi.js";
import { practiceNow } from "../../features/arena/practice.js";
import { toast } from "../Toast.jsx";

function hm(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  const h = Math.floor(m / 60);
  return h > 0 ? `${h}h ${m % 60}m` : `${m}m`;
}

// Home-screen streak pact — always visible so the flame is the first thing a
// student sees. Pressure points at the action: tap while you haven't studied
// and it launches today's review; once you're in it nudges your partner.
export default function PactCard({ onOpenTab, className = "" }) {
  const [pair, setPair] = useState(undefined); // undefined = loading, null = none
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false);
  const loadedAt = useRef(Date.now());

  const load = useCallback(() => {
    getStreakPair()
      .then((d) => { setPair(d?.pair || null); loadedAt.current = Date.now(); })
      .catch(() => setPair((p) => (p === undefined ? null : p)));
  }, []);

  useEffect(() => {
    load();
    const tick = setInterval(() => setNow(Date.now()), 60000);
    const onFocus = () => load();
    // Studying flips your check mark — refresh shortly after XP lands.
    let t;
    const onXp = () => { clearTimeout(t); t = setTimeout(load, 1500); };
    window.addEventListener("focus", onFocus);
    window.addEventListener("sc-xp-gained", onXp);
    return () => {
      clearInterval(tick);
      clearTimeout(t);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("sc-xp-gained", onXp);
    };
  }, [load]);

  if (pair === undefined) return null;

  const openArena = () => onOpenTab?.("arena");

  // No pact yet — a permanent pitch beats a hidden feature.
  if (!pair) {
    return (
      <div className={`hm-pact pitch ${className}`} role="button" tabIndex={0} onClick={openArena} onKeyDown={(e) => e.key === "Enter" && openArena()}>
        <div className="hm-pact-orb"><Flame size={22} strokeWidth={2.2} /></div>
        <div className="hm-pact-t">
          <span className="hm-pact-eyebrow">STREAK PACT</span>
          <h3>Keep a flame alive with a friend</h3>
          <p>Study daily together — miss a day and it dies. Bonus XP at 3, 7, 14, 30 days.</p>
        </div>
        <span className="hm-pact-go"><UserPlus size={16} strokeWidth={2.4} /></span>
      </div>
    );
  }

  const partner = pair.partner;
  const first = (partner?.name || partner?.fullName || partner?.username || "your partner").split(" ")[0];

  if (pair.status === "pending") {
    const incoming = !pair.iAmInviter;
    return (
      <div className={`hm-pact${incoming ? " risk" : ""} ${className}`} role="button" tabIndex={0} onClick={openArena} onKeyDown={(e) => e.key === "Enter" && openArena()}>
        <div className="hm-pact-orb"><Flame size={22} strokeWidth={2.2} /></div>
        <div className="hm-pact-t">
          <span className="hm-pact-eyebrow">STREAK PACT</span>
          <h3>{incoming ? `${first} wants a streak pact` : `Pact sent to ${first}`}</h3>
          <p>{incoming ? "Accept to light the flame together" : "Waiting for them to accept"}</p>
        </div>
        <span className="hm-pact-go"><ChevronRight size={18} strokeWidth={2.6} /></span>
      </div>
    );
  }

  const msLeft = Math.max(0, (pair.msLeftToday || 0) - (now - loadedAt.current));
  const iIn = !!pair.iStudiedToday;
  const theyIn = !!pair.partnerStudiedToday;
  const safe = iIn && theyIn;
  const tone = safe ? " safe" : pair.atRisk ? " risk" : "";
  const next = pair.next;

  let headline;
  let sub;
  if (safe) {
    headline = `${pair.streak}-day flame is safe`;
    sub = next ? `${next.days - pair.streak} day${next.days - pair.streak === 1 ? "" : "s"} to the ${next.days}-day mark · +${next.xp} XP each` : "Both in today — see you tomorrow";
  } else if (!iIn) {
    headline = pair.atRisk ? `${pair.streak}-day flame dies in ${hm(msLeft)}` : `${pair.streak > 0 ? `${pair.streak}-day pact` : "Pact"} with ${first}`;
    sub = theyIn ? `${first} is already in — your turn` : `Study today to keep it alive · ${hm(msLeft)} left`;
  } else {
    headline = `You're in — waiting on ${first}`;
    sub = `${pair.streak}-day flame · ${hm(msLeft)} left today`;
  }

  const onCardTap = () => (iIn ? openArena() : practiceNow(onOpenTab));
  const poke = async (e) => {
    e.stopPropagation();
    if (busy) return;
    setBusy(true);
    try {
      await nudgeStreakPair(pair.id);
      toast.success(`Poke sent to ${first}`);
    } catch (err) {
      toast.error(err.message === "too_soon" ? "You already poked them recently" : err.message === "already_in" ? "They're already in today" : "Couldn't send the poke");
    } finally { setBusy(false); }
  };

  return (
    <div className={`hm-pact${tone} ${className}`} role="button" tabIndex={0} onClick={onCardTap} onKeyDown={(e) => e.key === "Enter" && onCardTap()}>
      <div className={`hm-pact-orb${pair.streak > 0 ? " lit" : ""}`}>
        <Flame size={22} strokeWidth={2.2} />
        <b>{pair.streak}</b>
      </div>
      <div className="hm-pact-t">
        <span className="hm-pact-eyebrow">{pair.atRisk && !safe ? <><Timer size={9} strokeWidth={3} /> STREAK AT RISK</> : "STREAK PACT"}</span>
        <h3>{headline}</h3>
        <p>{sub}</p>
        <div className="hm-pact-chips">
          <span className={iIn ? "in" : ""}>{iIn ? <Check size={10} strokeWidth={3.5} /> : <i />} You</span>
          <span className={theyIn ? "in" : ""}>{theyIn ? <Check size={10} strokeWidth={3.5} /> : <i />} {first}</span>
        </div>
      </div>
      {!iIn ? (
        <span className="hm-pact-cta"><Zap size={14} strokeWidth={2.6} /> Practice</span>
      ) : !theyIn ? (
        <button type="button" className="hm-pact-cta poke" disabled={busy} onClick={poke}><Bell size={14} strokeWidth={2.4} /> Poke</button>
      ) : (
        <span className="hm-pact-go"><ChevronRight size={18} strokeWidth={2.6} /></span>
      )}
    </div>
  );
}
