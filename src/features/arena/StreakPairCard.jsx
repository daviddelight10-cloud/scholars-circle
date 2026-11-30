import { useCallback, useEffect, useRef, useState } from "react";
import { Flame, UserPlus, X, Check } from "lucide-react";
import { getStreakPair, inviteStreakPair, respondStreakPair, endStreakPair, searchPeers } from "./arenaApi.js";

// Streak partner — the bigger-stake flame. Both partners must study each UTC
// day; the shared streak dies when either misses. Lives in the Arena hub.
export default function StreakPairCard({ onToast }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [inviting, setInviting] = useState(false);
  const [q, setQ] = useState("");
  const [peers, setPeers] = useState([]);
  const [busy, setBusy] = useState(false);
  const debounce = useRef(null);

  const load = useCallback(() => {
    getStreakPair()
      .then((d) => setData(d.pair))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!inviting) return;
    clearTimeout(debounce.current);
    debounce.current = setTimeout(() => {
      searchPeers(q).then((list) => setPeers(Array.isArray(list) ? list : [])).catch(() => {});
    }, 250);
    return () => clearTimeout(debounce.current);
  }, [q, inviting]);

  const invite = async (userId) => {
    setBusy(true);
    try {
      await inviteStreakPair(userId);
      onToast?.("Pact sent — they accept, the flame begins");
      setInviting(false);
      load();
    } catch (e) {
      onToast?.(e.message === "pair_exists" ? "A pact already exists between you two" : "Couldn't send the pact");
    } finally {
      setBusy(false);
    }
  };

  const respond = async (accept) => {
    setBusy(true);
    try {
      await respondStreakPair(data.id, accept);
      onToast?.(accept ? "Pact sealed — study today to light the flame" : "Invite declined");
      load();
    } catch {
      onToast?.("Couldn't respond — try again");
    } finally {
      setBusy(false);
    }
  };

  const end = async () => {
    setBusy(true);
    try {
      await endStreakPair(data.id);
      onToast?.("Pact ended");
      setData(null);
    } catch {
      onToast?.("Couldn't end it — try again");
    } finally {
      setBusy(false);
    }
  };

  if (loading) return null;
  const partner = data?.partner;

  return (
    <section className="arena-sec arena-pact">
      <h2><Flame size={14} /> Streak pact</h2>

      {!data && !inviting && (
        <button type="button" className="arena-row" onClick={() => setInviting(true)}>
          <span className="arena-row-ic gold"><UserPlus size={16} /></span>
          <span className="arena-row-t">
            <strong>Start a streak pact</strong>
            <small>Pick a partner — both study daily or the shared flame dies. Higher stakes than solo.</small>
          </span>
        </button>
      )}

      {inviting && !data && (
        <div className="arena-pact-invite">
          <input
            className="arena-pact-search"
            placeholder="Search scholars…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            autoFocus
          />
          <div className="arena-pact-peers">
            {peers.slice(0, 5).map((p) => (
              <button key={p.id} type="button" className="arena-row compact" disabled={busy} onClick={() => invite(p.id)}>
                <span className="arena-row-t">
                  <strong>{p.fullName || p.username}</strong>
                  <small>{p.totalXp || 0} XP</small>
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
          <span className="arena-row-t">
            <strong>{partner?.fullName || partner?.username || "Partner"}</strong>
            <small>{data.iAmInviter ? "Pact sent — waiting on them to accept" : "Pact pending — accept to begin, or it stays unlit"}</small>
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
        <div className="arena-row arena-pact-live">
          <span className={`arena-pact-flame${data.streak > 0 ? " lit" : ""}`}>
            <Flame size={22} strokeWidth={2.2} />
            <b>{data.streak}</b>
          </span>
          <span className="arena-row-t">
            <strong>{partner?.fullName || partner?.username || "Partner"}</strong>
            <small>
              {data.iStudiedToday ? "✓ you studied" : "you haven't studied"} ·{" "}
              {data.partnerStudiedToday ? "✓ they're in" : "they're not in yet"}
              {data.best > 0 && ` · best ${data.best}`}
            </small>
          </span>
          <button type="button" className="arena-pact-end" disabled={busy} onClick={end}>End</button>
        </div>
      )}
    </section>
  );
}
