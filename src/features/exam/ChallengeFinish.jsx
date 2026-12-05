import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Crown, Share2, Copy, Check, MessageCircle, Users, TrendingUp, Zap, Gift } from "lucide-react";
import AvatarMark from "../../components/AvatarMark.jsx";
import ChallengeAd from "./ChallengeAd.jsx";
import { getLeaderboard } from "./examApi";
import { challengeUrl, dailyShareText, whatsappShareUrl, finishMessage, fmtDuration } from "./challengeUtils";
import "./dailyChallenge.css";

const VISIBLE_ROWS = 6;

/**
 * Shown right under the score card when a challenge attempt finishes: where you
 * landed, who else took it (live — refreshes while you read), a one-tap way to
 * dare friends, and the Scholar's Circle pitch.
 */
export default function ChallengeFinish({ token, result }) {
  const navigate = useNavigate();
  const [board, setBoard] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = () => getLeaderboard(token).then((b) => alive && setBoard(b)).catch(() => {});
    load();
    const iv = setInterval(load, 20000);
    return () => { alive = false; clearInterval(iv); };
  }, [token]);

  const entries = useMemo(() => board?.entries || [], [board]);
  const you = entries.find((e) => e.you) || null;
  const pct = result.total > 0 ? Math.round((result.score / result.total) * 100) : 0;
  const takers = entries.length || result.challengeTakers || 1;
  const rank = you?.rank ?? result.challengeRank ?? 1;
  const daily = !!board?.daily || result.dailyBonus > 0;
  const msg = finishMessage({ rank, takers, pct });
  const beat = you && takers > 1 ? Math.round((entries.filter((e) => e.pct < you.pct).length / (takers - 1)) * 100) : null;
  const avg = entries.length ? Math.round(entries.reduce((s, e) => s + e.pct, 0) / entries.length) : null;

  const podium = [entries[1], entries[0], entries[2]].filter(Boolean);
  const rest = entries.slice(3);
  const shown = showAll ? rest : rest.slice(0, VISIBLE_ROWS);
  const youHidden = !!you && you.rank > 3 && !shown.includes(you);

  const url = challengeUrl(token, { daily });
  const shareText = dailyShareText({ url, pct });
  const copy = () => {
    navigator.clipboard?.writeText(shareText).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }).catch(() => {});
  };
  const shareNative = () => {
    if (navigator.share) navigator.share({ title: "Daily Challenge", text: dailyShareText({ pct }), url }).catch(() => {});
    else copy();
  };

  const row = (e) => (
    <div key={e.userId} className={`dc-row${e.you ? " you" : ""}`}>
      <span className="dc-row-rank">#{e.rank}</span>
      <AvatarMark avatar={e.avatar} name={e.name} size={32} />
      <span className="dc-row-name">{e.premium && <span title="Premium">⭐ </span>}{e.name}{e.you ? " (you)" : ""}</span>
      <span className="dc-row-score"><b>{e.pct}%</b><i>{e.durationMs != null ? fmtDuration(e.durationMs) : `${e.score}/${e.total}`}</i></span>
    </div>
  );

  return (
    <div className="dc-finish">
      <div className={`dc-msg ${msg.tone}`}>
        <div className="dc-msg-ic">{rank === 1 && takers > 1 ? <Crown size={22} /> : <Zap size={22} />}</div>
        <div>
          <div className="dc-msg-title">{msg.title}</div>
          <div className="dc-msg-sub">{msg.sub}</div>
        </div>
      </div>

      <div className="dc-stats">
        <div><b>#{rank}</b><span>your rank</span></div>
        <div><b>{takers}</b><span>{takers === 1 ? "challenger" : "challengers"}</span></div>
        <div><b>{beat != null ? `${beat}%` : "—"}</b><span>you beat</span></div>
        {avg != null && <div><b>{avg}%</b><span>average</span></div>}
      </div>

      {result.dailyBonus > 0 && (
        <div className="dc-bonus"><Gift size={15} /><span>Daily bonus <b>+{result.dailyBonus} XP</b> added to your total</span></div>
      )}

      <div className="dc-board">
        <div className="dc-board-head">
          <b><TrendingUp size={14} /> {daily ? "Today's board" : "Leaderboard"}</b>
          <span className="dc-live-dot"><i /> live</span>
        </div>

        {!board && <div className="dc-board-empty"><span className="exr-spinner" /> Loading the board…</div>}
        {board && entries.length === 0 && <div className="dc-board-empty">You're first on the board — send the link and watch it fill up.</div>}

        {podium.length > 0 && (
          <div className={`dc-podium n${podium.length}`}>
            {podium.map((e) => (
              <div key={e.userId} className={`dc-pod p${e.rank <= 3 ? e.rank : 3}${e.you ? " you" : ""}`}>
                {e.rank === 1 && <Crown size={18} className="dc-crown" />}
                <AvatarMark avatar={e.avatar} name={e.name} size={e.rank === 1 ? 54 : 44} />
                <div className="dc-pod-name">{e.name.split(" ")[0]}{e.you ? " (you)" : ""}</div>
                <div className="dc-pod-pct">{e.pct}%</div>
                <div className="dc-pod-step"><span>{e.rank}</span></div>
              </div>
            ))}
          </div>
        )}

        {shown.map(row)}
        {youHidden && (
          <>
            <div className="dc-gap">• • •</div>
            {row(you)}
          </>
        )}
        {rest.length > VISIBLE_ROWS && (
          <button className="dc-more" onClick={() => setShowAll((v) => !v)}>
            {showAll ? "Show less" : `Show all ${entries.length} challengers`}
          </button>
        )}
      </div>

      <div className="dc-dare">
        <div className="dc-dare-title"><Users size={15} /> Dare your friends to beat {pct}%</div>
        <div className="dc-sharegrid">
          <a className="dc-wa" href={whatsappShareUrl(shareText)} target="_blank" rel="noreferrer"><MessageCircle size={17} /> WhatsApp</a>
          <button className="dc-sb" onClick={shareNative}><Share2 size={16} /> Share</button>
          <button className="dc-sb" onClick={copy}>{copied ? <><Check size={16} /> Copied</> : <><Copy size={16} /> Copy</>}</button>
        </div>
      </div>

      <ChallengeAd variant="finish" onCta={() => navigate("/app")} />
    </div>
  );
}
