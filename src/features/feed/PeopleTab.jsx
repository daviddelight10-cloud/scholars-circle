import { useCallback, useEffect, useRef, useState } from "react";
import { Search, Flame, UserPlus, UserCheck, Handshake } from "lucide-react";
import { feedApi } from "./feedApi";
import { Avatar } from "./feedUi";
import { searchPeople, listPeople, getPeopleCounts, getStreakPair, inviteStreakPair } from "../arena/arenaApi.js";
import { toast } from "../../components/Toast.jsx";
import "./people.css";

const VIEWS = [
  { key: "discover", label: "Discover" },
  { key: "following", label: "Following" },
  { key: "followers", label: "Followers" },
];

export function PeopleTab({ token, onOpenProfile }) {
  const [view, setView] = useState("discover");
  const [q, setQ] = useState("");
  const [people, setPeople] = useState(null);
  const [counts, setCounts] = useState({ followers: 0, following: 0 });
  const [pair, setPair] = useState(undefined); // undefined = loading, null = none
  const [busy, setBusy] = useState({});
  const seq = useRef(0);

  const refreshCounts = useCallback(() => getPeopleCounts().then(setCounts).catch(() => {}), []);

  useEffect(() => {
    refreshCounts();
    getStreakPair().then((d) => setPair(d.pair)).catch(() => setPair(null));
  }, [refreshCounts]);

  useEffect(() => {
    const id = ++seq.current;
    setPeople(null);
    const t = setTimeout(() => {
      const req = view === "discover" ? searchPeople(q) : listPeople(view);
      req
        .then((d) => { if (id === seq.current) setPeople(d.people || []); })
        .catch(() => { if (id === seq.current) setPeople([]); });
    }, view === "discover" && q ? 250 : 0);
    return () => clearTimeout(t);
  }, [view, q]);

  const toggleFollow = async (u) => {
    if (busy[u.id]) return;
    setBusy((b) => ({ ...b, [u.id]: true }));
    const next = !u.isFollowing;
    try {
      await (next ? feedApi.follow({ token, userId: u.id }) : feedApi.unfollow({ token, userId: u.id }));
      setPeople((list) => (list || []).map((p) => (p.id === u.id ? { ...p, isFollowing: next, followers: Math.max(0, p.followers + (next ? 1 : -1)) } : p)));
      setCounts((c) => ({ ...c, following: Math.max(0, c.following + (next ? 1 : -1)) }));
    } catch {
      toast.error("Couldn't update follow — try again");
    } finally {
      setBusy((b) => ({ ...b, [u.id]: false }));
    }
  };

  const invitePact = async (u) => {
    if (busy["p" + u.id]) return;
    setBusy((b) => ({ ...b, ["p" + u.id]: true }));
    try {
      await inviteStreakPair(u.id);
      toast.success(`Pact sent to ${u.name.split(" ")[0]} — the flame starts when they accept`);
      getStreakPair().then((d) => setPair(d.pair)).catch(() => {});
    } catch (e) {
      toast.error(e.message === "pair_exists" ? "You already have a pact with them" : "Couldn't send the pact");
    } finally {
      setBusy((b) => ({ ...b, ["p" + u.id]: false }));
    }
  };

  const empty = {
    discover: q ? "Nobody matches that search." : "No suggestions right now — try searching a name or @username.",
    following: "You're not following anyone yet. Switch to Discover and follow a few classmates.",
    followers: "No followers yet. Practice, post and join challenges — people follow active scholars.",
  }[view];

  return (
    <div className="ppl">
      <div className="ppl-counts">
        <button type="button" onClick={() => setView("followers")}><b>{counts.followers}</b><span>followers</span></button>
        <i />
        <button type="button" onClick={() => setView("following")}><b>{counts.following}</b><span>following</span></button>
      </div>

      <div className="ppl-seg">
        {VIEWS.map((v) => (
          <button key={v.key} type="button" className={view === v.key ? "on" : ""} onClick={() => setView(v.key)}>{v.label}</button>
        ))}
      </div>

      {view === "discover" && (
        <div className="ppl-search">
          <Search size={15} />
          <input placeholder="Search scholars by name or @username" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      )}

      <div className="ppl-list">
        {people === null && [0, 1, 2, 3].map((i) => <div key={i} className="ppl-row ppl-skel" />)}
        {people?.length === 0 && <div className="ppl-empty">{empty}</div>}
        {(people || []).map((u) => (
          <div key={u.id} className="ppl-row">
            <button type="button" className="ppl-who" onClick={() => onOpenProfile?.(u.id)}>
              <Avatar user={u} size={44} />
              <span className="ppl-t">
                <b>{u.name}{u.followsMe && !u.isMe ? <em>follows you</em> : null}</b>
                <small>{[u.handle, u.sameUni ? "your school" : u.uni].filter(Boolean).join(" · ")}</small>
                <small className="ppl-stats">
                  {u.streak > 0 && <span className="fire"><Flame size={10} />{u.streak}</span>}
                  <span>{u.xp} XP</span>
                  <span>{u.followers} follower{u.followers === 1 ? "" : "s"}</span>
                </small>
              </span>
            </button>
            {!u.isMe && (
              <div className="ppl-act">
                <button type="button" className={`ppl-follow${u.isFollowing ? " on" : ""}`} disabled={busy[u.id]} onClick={() => toggleFollow(u)}>
                  {u.isFollowing ? <><UserCheck size={13} /> Following</> : <><UserPlus size={13} /> Follow</>}
                </button>
                {pair === null && (
                  <button type="button" className="ppl-pact" disabled={busy["p" + u.id]} onClick={() => invitePact(u)} title="Start a streak pact">
                    <Handshake size={13} /> Pact
                  </button>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
