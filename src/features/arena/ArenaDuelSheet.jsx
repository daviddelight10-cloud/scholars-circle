import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Swords, Search, ChevronRight, Zap, Flame } from "lucide-react";
import { FdSheet } from "../feed/feedUi.jsx";
import { searchPeers, createDuel } from "./arenaApi.js";
import { MaterialPicker } from "../feed/Composer.jsx";
import { mcqVariant, mcqQuestionCount } from "../live-quiz/liveQuizApi.js";
import "./arena.css";

/**
 * Duel builder — pick a rival, pick the practice set, send the challenge.
 * The opponent gets a push and 10 minutes to take the seat; both players
 * then answer the same questions live, head to head.
 */
export default function ArenaDuelSheet({ onClose, initialOpponent = null }) {
  const navigate = useNavigate();

  const [q, setQ] = useState("");
  const [peers, setPeers] = useState(null);
  const [opponent, setOpponent] = useState(initialOpponent);
  const [material, setMaterial] = useState(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => {
      searchPeers(q)
        .then((d) => alive && setPeers(Array.isArray(d) ? d : d?.peers || d?.users || []))
        .catch(() => alive && setPeers([]));
    }, q ? 250 : 0);
    return () => { alive = false; clearTimeout(t); };
  }, [q]);

  const mcq = mcqVariant(material);
  const qCount = mcqQuestionCount(material);

  const send = async () => {
    if (!opponent || !mcq || busy) return;
    setBusy(true);
    setErr("");
    try {
      const res = await createDuel(opponent.id, mcq.id);
      if (res.existing) {
        setErr("You two already have an open duel — finish that one first");
        setBusy(false);
        return;
      }
      await import("../live-quiz/LiveQuizPage.jsx").catch(() => {});
      onClose();
      navigate(`/live/${res.code}`, {
        state: { ticket: res.ticket, roomId: res.roomId, returnTo: window.location.pathname },
      });
    } catch (e) {
      setErr(e.message || "Couldn't start the duel");
      setBusy(false);
    }
  };

  return (
    <>
      <FdSheet
        title="Duel — live 1v1"
        onClose={onClose}
        className="arena-duel-sheet"
        footer={opponent ? (
          <div>
            {err && <div className="adu-err">{err}</div>}
            <button type="button" className="adu-send" style={{ width: "100%" }} disabled={!mcq || busy} onClick={send}>
              {busy ? "Opening the arena…" : `Challenge ${(opponent.name || opponent.fullName || opponent.username || "").split(" ")[0]}`}
            </button>
            <div className="adu-note" style={{ textAlign: "center" }}>They get a push — 10 minutes to take the seat.</div>
          </div>
        ) : null}
      >
        <div className="adu-head">
          <span className="adu-orb"><Swords size={20} strokeWidth={2.3} /></span>
          <div className="adu-sub" style={{ fontSize: 12 }}>Same questions, same clock. Winner takes +20 XP.</div>
        </div>

        <div className="adu-label">Your rival</div>
        {opponent ? (
          <div className="adu-picked">
            <span className="adu-picked-name">{opponent.name || opponent.fullName || opponent.username}</span>
            {opponent.streak > 0 && <span className="adu-streak"><Flame size={11} /> {opponent.streak}</span>}
            <button type="button" className="adu-change" onClick={() => setOpponent(null)}>change</button>
          </div>
        ) : (
          <>
            <div className="adu-search">
              <Search size={14} />
              <input placeholder="Search people you follow…" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <div className="adu-peers">
              {!peers && <div className="adu-note">Loading…</div>}
              {peers?.length === 0 && <div className="adu-note">Nobody found — follow people first, or search a username.</div>}
              {(peers || []).slice(0, 8).map((u) => (
                <button key={u.id} type="button" className="adu-peer" onClick={() => setOpponent(u)}>
                  <span className="adu-peer-t">
                    <b>{u.name || u.fullName || u.username}</b>
                    <small>
                      {[u.xp ? `${u.xp} XP` : null, u.isFollowing ? "you follow" : null, u.sameUni ? "your school" : null]
                        .filter(Boolean).join(" · ")}
                    </small>
                  </span>
                  <ChevronRight size={15} />
                </button>
              ))}
            </div>
          </>
        )}

        {opponent && (
          <>
            <div className="adu-label">The battleground</div>
            {material && mcq ? (
              <div className="adu-picked">
                <Zap size={13} />
                <span className="adu-picked-name">{material.title} · {qCount} questions</span>
                <button type="button" className="adu-change" onClick={() => setMaterial(null)}>change</button>
              </div>
            ) : (
              <button type="button" className="adu-pickmat" onClick={() => setPickerOpen(true)}>
                <Zap size={14} /> Pick a practice set
              </button>
            )}
          </>
        )}
      </FdSheet>

      {pickerOpen && (
        <MaterialPicker
          mcqOnly
          onPick={(r) => { setMaterial(r); setPickerOpen(false); }}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </>
  );
}
