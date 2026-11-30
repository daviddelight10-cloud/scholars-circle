import { useEffect, useState } from "react";
import { Flame, Zap, Bell, ShieldCheck, ChevronRight } from "lucide-react";
import { getStreakPair, nudgeStreakPair } from "./arenaApi.js";
import { practiceNow } from "./practice.js";
import { toast } from "../../components/Toast.jsx";

const DISMISS_KEY = "sc_pact_pitch_dismissed";

// Feed-top strip: keeps the shared flame in front of the user every time they
// open Social, with the one action that saves it. With no pact it pitches one.
export function PactStrip({ onOpenTab, onFindPartner }) {
  const [pair, setPair] = useState(undefined);
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState(() => { try { return localStorage.getItem(DISMISS_KEY) === "1"; } catch { return false; } });

  useEffect(() => {
    const load = () => getStreakPair().then((d) => setPair(d.pair)).catch(() => setPair(null));
    load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, []);

  if (pair === undefined) return null;

  if (!pair) {
    if (dismissed) return null;
    return (
      <div className="pstrip pitch">
        <button type="button" className="pstrip-main" onClick={onFindPartner}>
          <span className="pstrip-ic"><Flame size={20} /></span>
          <span className="pstrip-t"><b>Start a streak pact</b><small>Study daily with a friend — miss a day and the flame dies</small></span>
          <ChevronRight size={16} />
        </button>
        <button type="button" className="pstrip-x" aria-label="Dismiss" onClick={() => { try { localStorage.setItem(DISMISS_KEY, "1"); } catch { /* storage unavailable */ } setDismissed(true); }}>✕</button>
      </div>
    );
  }

  const name = (pair.partner?.name || pair.partner?.username || "your partner").split(" ")[0];

  if (pair.status === "pending") {
    if (pair.iAmInviter) return null;
    return (
      <div className="pstrip hot">
        <button type="button" className="pstrip-main" onClick={() => onOpenTab?.("arena")}>
          <span className="pstrip-ic"><Flame size={20} /></span>
          <span className="pstrip-t"><b>{name} wants a streak pact</b><small>Tap to accept and light the flame</small></span>
          <ChevronRight size={16} />
        </button>
      </div>
    );
  }

  const poke = async () => {
    setBusy(true);
    try { await nudgeStreakPair(pair.id); toast.success(`Poke sent to ${name}`); }
    catch (e) { toast.error(e.message === "too_soon" ? "You already poked them recently" : "Couldn't send the poke"); }
    finally { setBusy(false); }
  };

  const state = pair.bothToday ? "safe" : pair.atRisk ? "risk" : "";
  return (
    <div className={`pstrip ${state}`}>
      <button type="button" className="pstrip-main" onClick={() => onOpenTab?.("arena")}>
        <span className="pstrip-ic"><Flame size={20} /><i>{pair.streak}</i></span>
        <span className="pstrip-t">
          <b>{pair.streak}-day pact with {name}</b>
          <small>
            {pair.bothToday ? "Both in today — flame is safe"
              : !pair.iStudiedToday ? `${pair.partnerStudiedToday ? `${name} is in — ` : ""}you haven't studied yet today`
              : `You're in — waiting on ${name}`}
          </small>
        </span>
      </button>
      {pair.bothToday ? (
        <span className="pstrip-ok"><ShieldCheck size={18} /></span>
      ) : !pair.iStudiedToday ? (
        <button type="button" className="pstrip-cta" onClick={() => practiceNow(onOpenTab)}><Zap size={13} /> Practice</button>
      ) : (
        <button type="button" className="pstrip-cta" disabled={busy} onClick={poke}><Bell size={13} /> Poke</button>
      )}
    </div>
  );
}
