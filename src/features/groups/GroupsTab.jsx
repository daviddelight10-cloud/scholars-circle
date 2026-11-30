import { useCallback, useEffect, useRef, useState } from "react";
import { groupsApi } from "./groupsApi";
import { GroupView } from "./GroupView";
import { ClanBattles } from "./ClanBattles.jsx";
import { SectionHeader, FdSheet } from "../feed/feedUi";
import { initials, groupGradient } from "./groupUi.js";
import { toast } from "../../components/Toast.jsx";

function relShort(ts) {
  const m = Math.max(0, Math.round((Date.now() - new Date(ts)) / 60000));
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

// Groups tab: your groups + create/join + public discovery. `joinCode` lets
// the parent deep-link an invite (?join=CODE or push payload).
export function GroupsTab({ token, me, subjects = [], isFaculty, joinCode, onJoinHandled, onOpenProfile, onOpenResource, onJoinQuiz }) {
  const [mine, setMine] = useState(null);
  const [publicGroups, setPublicGroups] = useState([]);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState(null); // group object when viewing one
  const [createOpen, setCreateOpen] = useState(false);
  const [joinOpen, setJoinOpen] = useState(false);
  const [initialJoinCode, setInitialJoinCode] = useState(null);
  const [discoverQ, setDiscoverQ] = useState("");
  const [discoverSubject, setDiscoverSubject] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [section, setSection] = useState("groups"); // "groups" | "compete" | "ranks" | "discover"
  const [board, setBoard] = useState(null);
  const [boardError, setBoardError] = useState(null);
  const [boardScope, setBoardScope] = useState("all");
  const [boardSort, setBoardSort] = useState("xp"); // "xp" weekly score | "rating" hall of fame
  const handledJoin = useRef(false);

  const loadMine = useCallback(async () => {
    try {
      const list = await groupsApi.myGroups({ token });
      setMine(list || []);
      // Keep the open group fresh (member count, code changes)
      setOpen((cur) => (cur ? (list || []).find((g) => g.id === cur.id) || cur : cur));
    } catch (e) {
      if (!mine) setError(e.message || "Couldn't load groups");
    }
  }, [token]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadDiscover = useCallback(async () => {
    try {
      const list = await groupsApi.discover({ token, q: discoverQ, subject: discoverSubject });
      setPublicGroups(list || []);
    } catch {}
  }, [token, discoverQ, discoverSubject]);

  const loadBoard = useCallback(() => {
    groupsApi
      .groupsBoard({ token, period: boardSort === "rating" ? "all" : "week", scope: boardScope, sort: boardSort })
      .then((b) => { setBoard(b); setBoardError(null); })
      .catch((e) => setBoardError(e.message || "Couldn't load the board"));
  }, [token, boardScope, boardSort]);

  useEffect(() => {
    loadMine();
    const iv = setInterval(loadMine, 30000); // keeps unread + Live chips fresh
    // Instant refresh when a chat marks itself read — otherwise pills stay
    // stale for up to 30s after the user read everything.
    const onRead = () => loadMine();
    window.addEventListener("sc-group-read", onRead);
    return () => { clearInterval(iv); window.removeEventListener("sc-group-read", onRead); };
  }, [loadMine]);
  useEffect(() => { if (section === "discover") loadDiscover(); }, [section, loadDiscover]);

  // Weekly groups leaderboard — polling, consistent with the existing boards
  useEffect(() => {
    loadBoard();
    const id = setInterval(loadBoard, 60000);
    return () => clearInterval(id);
  }, [loadBoard]);

  // Deep-linked invite code → open the join sheet pre-filled. The code is
  // captured locally first since onJoinHandled clears it in the parent.
  useEffect(() => {
    if (joinCode && !handledJoin.current) {
      handledJoin.current = true;
      setInitialJoinCode(joinCode);
      setJoinOpen(true);
      onJoinHandled?.();
    }
  }, [joinCode]); // eslint-disable-line react-hooks/exhaustive-deps

  const patchGroup = (g) => {
    setMine((prev) => (prev || []).map((x) => (x.id === g.id ? g : x)));
    setOpen((cur) => (cur?.id === g.id ? g : cur));
  };

  const removeFromList = (g) => {
    setMine((prev) => (prev || []).filter((x) => x.id !== g.id));
    setOpen(null);
  };

  if (open) {
    return (
      <GroupView
        group={open}
        token={token}
        currentUser={me}
        subjects={subjects}
        isFaculty={isFaculty}
        onBack={() => { setOpen(null); loadMine(); }}
        onChanged={patchGroup}
        onLeft={removeFromList}
        onOpenProfile={onOpenProfile}
        onOpenResource={onOpenResource}
        onJoinQuiz={onJoinQuiz}
      />
    );
  }

  return (
    <div className="fd-groups">
      {/* Single gold "+" — opens a bottom sheet with Create / Join */}
      <div className="gv-groups-head">
        <button className="gv-add-btn" onClick={() => setAddOpen(true)} aria-label="Create or join a group" title="Create or join a group">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
        </button>
      </div>

      {/* Underline sub-tabs: Mine / Compete / Discover */}
      <div className="gv-utabs">
        {[["groups", "Mine"], ["compete", "Battles"], ["ranks", "Ranks"], ["discover", "Discover"]].map(([v, l]) => (
          <button
            key={v}
            className={`gv-utab ${section === v ? "active" : ""}`}
            aria-current={section === v ? "page" : undefined}
            onClick={() => setSection(v)}
          >
            {l}
            {v === "groups" && (mine || []).some((g) => g.unread > 0) && (
              <span className="fd-tab-badge">{(mine || []).reduce((n, g) => n + (g.unread || 0), 0) > 9 ? "9+" : (mine || []).reduce((n, g) => n + (g.unread || 0), 0)}</span>
            )}
          </button>
        ))}
      </div>

      {section === "groups" && mine === null && !error && (
        <div className="fd-skeletons">
          {[0, 1].map((i) => <div key={i} className="fd-card fd-skeleton" style={{ height: 76 }} />)}
        </div>
      )}

      {section === "groups" && error && (
        <div className="fd-empty">
          <div className="fd-empty-title">Couldn't load groups</div>
          <div className="fd-empty-sub">{error}</div>
          <button className="fd-follow-btn" onClick={loadMine}>Retry</button>
        </div>
      )}

      {section === "groups" && mine?.length === 0 && (
        <div className="fd-empty">
          <div className="fd-empty-icon">👥</div>
          <div className="fd-empty-title">No study groups yet</div>
          <div className="fd-empty-sub">
            Create a group for your course or cohort — chat, set goals, run live quizzes and climb the leaderboard together.
          </div>
          <div className="fd-quick-chips" style={{ marginTop: 12, justifyContent: "center" }}>
            <button className="fd-quick-chip" onClick={() => setCreateOpen(true)}>👥 Create a group</button>
            <button className="fd-quick-chip" onClick={() => setJoinOpen(true)}>🔑 Join with code</button>
          </div>
        </div>
      )}

      {section === "groups" && (mine || []).length > 0 && (
        <>
          <SectionHeader title="Your groups" hint={`${mine.length}`} />
          {(mine || []).map((g) => (
            <button key={g.id} className="fd-group-card" onClick={() => setOpen(g)}>
              <span className="fd-group-card-avatar">
                <span className="gv-avatar" style={{ background: groupGradient(g.name) }}>{initials(g.name)}</span>
                {g.unread > 0 && <span className="fd-group-card-unread">{g.unread > 9 ? "9+" : g.unread}</span>}
              </span>
              <span className="fd-group-info">
                <span className="fd-group-card-name">
                  <span className="gv-card-nametext">{g.name}</span>
                  {g.liveNow > 0 && <span className="gv-live-chip">LIVE</span>}
                  {g.isCreator && <span className="gv-role-badge">Creator</span>}
                  {!g.isPublic && (
                    <svg className="gv-lock" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-label="Private group"><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>
                  )}
                  {g.muted && <span className="gv-mute-flag" title="Muted">🔕</span>}
                  {g.lastMessage && <span className="gv-card-time">{relShort(g.lastMessage.createdAt)}</span>}
                </span>
                <span className="fd-group-card-meta">
                  {`${g.memberCount} member${g.memberCount === 1 ? "" : "s"}`}
                </span>
                {g.lastMessage && (
                  <span className="gv-card-activity">
                    {g.lastMessage.sender.split(" ")[0]}: {g.lastMessage.text}
                  </span>
                )}
              </span>
            </button>
          ))}
        </>
      )}

      {section === "compete" && (mine || []).length > 0 && (
        <>
          <SectionHeader title="⚔️ Clan battles" hint="your group vs another group" />
          <ClanBattles token={token} me={me} onJoinQuiz={onJoinQuiz} />
        </>
      )}
      {section === "compete" && mine !== null && mine.length === 0 && (
        <div className="fd-empty">
          <div className="fd-empty-icon">⚔️</div>
          <div className="fd-empty-title">Join a group to take part in clan battles</div>
          <div className="fd-empty-sub">Clan battles pit your group against another group. Create or join one first.</div>
        </div>
      )}

      {section === "ranks" && (
      <div className="fd-groups-board">
        <SectionHeader title={boardSort === "rating" ? "Hall of fame" : "Top groups this week"}>
          <div className="gv-sort-row" style={{ margin: 0 }}>
            {[["xp", "This week"], ["rating", "🏅 All-time"]].map(([v, l]) => (
              <button
                key={v}
                className={`gv-sort ${boardSort === v ? "active" : ""}`}
                onClick={() => setBoardSort(v)}
              >
                {l}
              </button>
            ))}
            {[["all", "All"], ["university", "My uni"]].map(([v, l]) => (
              <button
                key={v}
                className={`gv-sort ${boardScope === v ? "active" : ""}`}
                onClick={() => setBoardScope(v)}
              >
                {l}
              </button>
            ))}
          </div>
        </SectionHeader>
        {boardError && (
          <div className="fd-empty-inline">
            {boardError} <button className="fd-link" onClick={loadBoard}>Retry</button>
          </div>
        )}
        {!boardError && board === null && (
          <div className="fd-skeletons">
            {[0, 1].map((i) => <div key={i} className="fd-card fd-skeleton" style={{ height: 52 }} />)}
          </div>
        )}
        {!boardError && board && (board.entries || []).length === 0 && (
          <div className="fd-empty-inline">
            {boardSort === "rating"
              ? "No ranked battles yet — challenge a rival group to put yours on the board."
              : "No group XP yet this week — earn XP and your group climbs."}
          </div>
        )}
        {(board?.entries || []).slice(0, 10).map((e) => {
          const mineRow = (mine || []).find((g) => g.id === e.id);
          return (
            <button
              key={e.id}
              className="fd-group-card"
              onClick={mineRow ? () => setOpen(mineRow) : undefined}
            >
              <span className="gv-lb-rank">#{e.rank}</span>
              <span className="gv-avatar" style={{ background: groupGradient(e.name) }}>{initials(e.name)}</span>
              <span className="fd-group-info">
                <span className="fd-group-card-name">
                  {e.name}
                  {mineRow && <span className="fd-mini-chip">yours</span>}
                  {!e.isPublic && <span className="fd-mini-chip">🔒</span>}
                </span>
                <span className="fd-group-card-meta">
                  {[e.subject, `${e.memberCount} member${e.memberCount === 1 ? "" : "s"}`].filter(Boolean).join(" · ")}
                </span>
              </span>
              {boardSort === "rating" ? (
                <span className="gv-lb-val">🏅 {e.rating ?? 1200}{(e.rankedWins || e.rankedLosses) ? ` · ${e.rankedWins || 0}W` : ""}</span>
              ) : (
                <span className="gv-lb-val">⚡ {e.xp.toLocaleString()}</span>
              )}
            </button>
          );
        })}
      </div>
      )}

      {section === "discover" && (
      <div className="fd-discover">
        <SectionHeader title="Discover public groups" hint="open to everyone" />
            <div className="fd-discover-filters">
              <input
                className="fd-sheet-search"
                placeholder="Search groups…"
                onChange={(e) => setDiscoverQ(e.target.value)}
              />
              <select
                className="fd-sheet-input"
                value={discoverSubject}
                onChange={(e) => setDiscoverSubject(e.target.value)}
              >
                <option value="">All subjects</option>
                {subjects.map((s) => (
                  <option key={s.id} value={s.label}>{s.label}</option>
                ))}
              </select>
            </div>
            {publicGroups.length === 0 && (
              <div className="fd-empty-inline">No public groups found — make yours public to be listed here.</div>
            )}
            {publicGroups.map((g) => (
              <div key={g.id} className="fd-group-card">
                <span className="gv-avatar" style={{ background: groupGradient(g.name) }}>{initials(g.name)}</span>
                <span className="fd-group-info">
                  <span className="fd-group-card-name">{g.name}</span>
                  <span className="fd-group-card-meta">
                    {[g.subject, `${g.memberCount} members`, g.creator?.name && `by ${g.creator.name}`].filter(Boolean).join(" · ")}
                  </span>
                  {g.description && <span className="fd-group-card-desc">{g.description}</span>}
                </span>
                <JoinButton token={token} group={g} onJoined={(gr) => { setMine((p) => [gr, ...(p || [])]); setPublicGroups((p) => p.filter((x) => x.id !== g.id)); }} />
              </div>
            ))}
      </div>
      )}

      {addOpen && (
        <FdSheet title={null} onClose={() => setAddOpen(false)} className="gv-addsheet">
          <div className="gv-add-rows">
            <button className="gv-add-row create" onClick={() => { setAddOpen(false); setCreateOpen(true); }}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
              Create group
            </button>
            <button className="gv-add-row join" onClick={() => { setAddOpen(false); setJoinOpen(true); }}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="8" cy="15" r="4" /><path d="M11 12l9-9M16 7l3 3" /></svg>
              Join with code
            </button>
          </div>
        </FdSheet>
      )}
      {createOpen && (
        <CreateGroupSheet
          token={token}
          subjects={subjects}
          onClose={() => setCreateOpen(false)}
          onCreated={(g) => { setCreateOpen(false); setMine((p) => [g, ...(p || [])]); setOpen(g); }}
        />
      )}
      {joinOpen && (
        <JoinGroupSheet
          token={token}
          initialCode={initialJoinCode || joinCode}
          onClose={() => { setJoinOpen(false); setInitialJoinCode(null); }}
          onJoined={(g) => { setJoinOpen(false); setMine((p) => [g, ...(p || [])]); setOpen(g); }}
        />
      )}
    </div>
  );
}

function JoinButton({ token, group, onJoined }) {
  const [busy, setBusy] = useState(false);
  const join = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await groupsApi.join({ token, groupId: group.id });
      onJoined?.(res.group);
    } catch (e) {
      toast.error(e.message);
      setBusy(false);
    }
  };
  return (
    <button className="fd-join-btn" disabled={busy} onClick={join}>
      {busy ? "…" : "Join"}
    </button>
  );
}

function CreateGroupSheet({ token, subjects, onClose, onCreated }) {
  const [name, setName] = useState("");
  const [subject, setSubject] = useState("");
  const [description, setDescription] = useState("");
  const [isPublic, setIsPublic] = useState(false);
  const [busy, setBusy] = useState(false);

  const create = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      const g = await groupsApi.create({ token, name, subject, description, isPublic });
      onCreated?.(g);
    } catch (e) {
      toast.error(e.message);
      setBusy(false);
    }
  };

  return (
    <FdSheet
      title="👥 Create a study group"
      onClose={onClose}
      footer={
        <button className="fd-go-btn" style={{ width: "100%", padding: 12 }} disabled={!name.trim() || busy} onClick={create}>
          {busy ? "Creating…" : "Create group"}
        </button>
      }
    >
      <>
        <div className="fd-sheet-sub">
          Your group gets a chat, leaderboard, shared goals and live quizzes.
        </div>
        <label className="fd-label">Group name</label>
        <input
          className="fd-sheet-input"
          placeholder="e.g. Anatomy 200L cram squad"
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
          autoFocus
        />
        <label className="fd-label">Subject (optional)</label>
        <select className="fd-sheet-input" value={subject} onChange={(e) => setSubject(e.target.value)}>
          <option value="">General study</option>
          {subjects.map((s) => (
            <option key={s.id} value={s.label}>{s.label}</option>
          ))}
        </select>
        <label className="fd-label">Description (optional)</label>
        <input
          className="fd-sheet-input"
          placeholder="What are you grinding for?"
          value={description}
          maxLength={160}
          onChange={(e) => setDescription(e.target.value)}
        />
        <label className="fd-check-row">
          <input type="checkbox" checked={isPublic} onChange={(e) => setIsPublic(e.target.checked)} />
          <span>List in Discover — anyone can join without a code</span>
        </label>
      </>
    </FdSheet>
  );
}

function JoinGroupSheet({ token, initialCode, onClose, onJoined }) {
  const [code, setCode] = useState(initialCode || "");
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const lookup = useCallback(
    async (c) => {
      setError(null);
      setPreview(null);
      try {
        const g = await groupsApi.preview({ token, code: c });
        setPreview(g);
      } catch (e) {
        setError(e.message);
      }
    },
    [token]
  );

  useEffect(() => {
    const c = (initialCode || "").toUpperCase();
    if (c.length === 6) lookup(c);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const join = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await groupsApi.join({ token, code });
      onJoined?.(res.group);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  return (
    <FdSheet
      title="🔑 Join with code"
      onClose={onClose}
      footer={!preview?.isMember ? (
        <button className="fd-go-btn" style={{ width: "100%", padding: 12 }} disabled={!preview || busy} onClick={join}>
          {busy ? "Joining…" : preview ? `Join ${preview.name}` : "Enter a code"}
        </button>
      ) : null}
    >
      <>
        <input
          className="fd-sheet-input fd-code-input"
          placeholder="6-CHARACTER CODE"
          value={code}
          maxLength={6}
          autoFocus={!initialCode}
          onChange={(e) => {
            const v = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
            setCode(v);
            setError(null);
            setPreview(null);
            if (v.length === 6) lookup(v);
          }}
        />
        {error && <div className="fd-sheet-sub" style={{ color: "var(--fd-coral)" }}>{error}</div>}
        {preview && (
          <div className="fd-group-card" style={{ cursor: "default" }}>
            <span className="gv-avatar" style={{ background: groupGradient(preview.name) }}>{initials(preview.name)}</span>
            <span className="fd-group-info">
              <span className="fd-group-card-name">{preview.name}</span>
              <span className="fd-group-card-meta">
                {[preview.subject, `${preview.memberCount} members`, preview.creator?.name && `by ${preview.creator.name}`].filter(Boolean).join(" · ")}
              </span>
              {preview.description && <span className="fd-group-card-desc">{preview.description}</span>}
            </span>
          </div>
        )}
        {preview?.isMember && (
          <div className="fd-sheet-sub" style={{ marginTop: 10 }}>✓ You're already in this group.</div>
        )}
      </>
    </FdSheet>
  );
}
