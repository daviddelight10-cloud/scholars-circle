import { useEffect, useState } from "react";
import { Swords, ChevronRight } from "lucide-react";
import { getArenaSummary } from "../../features/arena/arenaApi.js";

// Home-screen entry into the Arena. Shows real activity (who's live, open
// challenges, your running daily) instead of a static advert, and falls back
// to a plain CTA when nothing is happening or the read fails.
export default function ArenaCard({ token, onOpen, className = "" }) {
  const [summary, setSummary] = useState(null);

  useEffect(() => {
    if (!token) return;
    let alive = true;
    getArenaSummary(token)
      .then((s) => { if (alive) setSummary(s); })
      .catch(() => {}); // card still renders — the CTA matters more than the stats
    return () => { alive = false; };
  }, [token]);

  const liveCount = summary?.liveCount || 0;
  const challengeCount = summary?.challengeCount || 0;
  const bits = [];
  if (liveCount > 0) bits.push(`${liveCount} live now`);
  if (challengeCount > 0) bits.push(`${challengeCount} open challenge${challengeCount === 1 ? "" : "s"}`);
  if (summary?.myDaily) bits.push("your daily is on");
  const subline = bits.length
    ? bits.join(" · ")
    : "Daily challenges · duels · live quizzes";

  return (
    <button type="button" className={`hm-arena ${className}`} onClick={onOpen}>
      <div className="hm-arena-ic"><Swords size={19} strokeWidth={2.2} /></div>
      <div className="hm-arena-t">
        <h3>The Arena</h3>
        <p>{subline}</p>
        {liveCount > 0 && (
          <span className="hm-arena-live"><i />{liveCount} room{liveCount === 1 ? "" : "s"} in progress</span>
        )}
      </div>
      <span className="hm-arena-go">Enter <ChevronRight size={13} strokeWidth={2.5} /></span>
    </button>
  );
}
