import { useEffect, useState } from "react";
import { Swords, ChevronRight, Zap, Flame } from "lucide-react";
import { getArenaSummary } from "../../features/arena/arenaApi.js";

// Home-screen entry into the Arena. The headline always carries the most
// urgent thing (a duel waiting on you beats a live room beats a generic pitch),
// and a persistent count badge stays until the invites/notices are handled.
export default function ArenaCard({ token, onOpen, className = "" }) {
  const [summary, setSummary] = useState(null);

  useEffect(() => {
    if (!token) return;
    let alive = true;
    const load = () => getArenaSummary(token).then((s) => { if (alive) setSummary(s); }).catch(() => {});
    load();
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);
    return () => { alive = false; window.removeEventListener("focus", onFocus); };
  }, [token]);

  const liveCount = summary?.liveCount || 0;
  const challengeCount = summary?.challengeCount || 0;
  const invites = summary?.duels?.pending || [];
  const attention = invites.length + (summary?.pactInvites || 0) + (summary?.inboxUnread || 0);

  let headline = "Enter the Arena";
  let subline = "Beat today's board · duel a friend · go live";
  let urgent = false;
  if (invites.length > 0) {
    const first = invites[0].rivalName || "Someone";
    headline = invites.length > 1 ? `${invites.length} duels are waiting for you` : `${first} challenged you`;
    subline = "Accept in the next few minutes — invites expire";
    urgent = true;
  } else if (summary?.pactInvites > 0) {
    headline = "A streak pact is waiting";
    subline = "Someone wants to keep a flame alive with you";
    urgent = true;
  } else if (summary?.inboxUnread > 0) {
    headline = `${summary.inboxUnread} new in the Arena`;
    subline = "Rank changes, duel results and nudges";
    urgent = true;
  } else if (liveCount > 0) {
    headline = `${liveCount} live quiz${liveCount === 1 ? "" : "zes"} happening now`;
    subline = "Jump in before it fills up";
  } else if (challengeCount > 0) {
    headline = `${challengeCount} open challenge${challengeCount === 1 ? "" : "s"} to beat`;
    subline = "Climb the board and bank bonus XP";
  } else if (summary?.myDaily) {
    headline = "Your daily challenge is live";
    subline = `${summary.myDaily.taken} taken so far — share it to climb`;
  }

  return (
    <button type="button" className={`hm-arena${urgent ? " urgent" : ""} ${className}`} onClick={onOpen}>
      <div className="hm-arena-ic">
        <Swords size={22} strokeWidth={2.2} />
        {attention > 0 && <span className="hm-arena-badge">{attention > 9 ? "9+" : attention}</span>}
      </div>
      <div className="hm-arena-t">
        <span className="hm-arena-eyebrow"><Zap size={9} strokeWidth={3} /> THE ARENA</span>
        <h3>{headline}</h3>
        <p>{subline}</p>
        <div className="hm-arena-chips">
          <span><Zap size={10} /> Daily</span>
          <span><Swords size={10} /> Duel</span>
          <span><Flame size={10} /> Pact</span>
          {liveCount > 0 && <span className="live"><i />{liveCount} live</span>}
        </div>
      </div>
      <span className="hm-arena-go"><ChevronRight size={18} strokeWidth={2.6} /></span>
    </button>
  );
}
