import React, { useState, useEffect, useCallback } from "react";
import { API_BASE } from "../lib/constants";
import { Avatar } from "../features/feed/feedUi.jsx";
import { levelProgress } from "../features/streak-survival/survivalStore.js";
import { useUI } from "../contexts/UIContext.jsx";
import { useOverlayBackClose } from "../hooks/useOverlayBackClose.js";
import { getUniversities, FALLBACK_INSTITUTIONS } from "../lib/universities.js";
import { saveMyProfile } from "../lib/profileApi.js";
import { haptics } from "../lib/haptics.js";
import UniversitySelect from "./UniversitySelect.jsx";
import PremName from "./PremName.jsx";

const TIER_META = {
  bronze:   { icon: "🥉", color: "var(--c-c9824a)" },
  silver:   { icon: "🥈", color: "var(--c-a8b0be)" },
  gold:     { icon: "🥇", color: "#F5C542" },
  platinum: { icon: "💠", color: "var(--c-7cc7ff)" },
  diamond:  { icon: "💎", color: "var(--c-c0b2ff)" },
};

const SCOPES = [
  { id: "league", icon: "🏆", label: "League" },
  { id: "university", icon: "🏫", label: "My Uni" },
  { id: "global", icon: "🌍", label: "Global" },
  { id: "friends", icon: "👥", label: "Friends" },
];
const SCOPE_LS_KEY = "sc:lb-scope";
const loadScope = () => {
  try {
    const s = localStorage.getItem(SCOPE_LS_KEY);
    return SCOPES.some((x) => x.id === s) ? s : "league";
  } catch { return "league"; }
};

const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

function LvlChip({ xp }) {
  return <span className="lb-lvl">LVL {levelProgress(xp || 0).level}</span>;
}

export function Leaderboard({ token }) {
  const { setMobileNavHidden } = useUI();
  const [board, setBoard] = useState([]);
  const [loading, setLoading] = useState(true);
  const [initialLoadDone, setInitialLoadDone] = useState(false);
  const [period, setPeriod] = useState("weekly"); // daily | weekly | monthly | all
  const [scope, setScope] = useState(loadScope); // league | university | global | friends
  const [scopeMeta, setScopeMeta] = useState(null); // { universityName, memberCount }
  const [noUniversity, setNoUniversity] = useState(false);
  const [switching, setSwitching] = useState(false); // scope/period transition — dim, don't flash
  const [leagueInfo, setLeagueInfo] = useState(null);
  const [zones, setZones] = useState(null); // { promote, demote } — weekly league race only
  const [meEntry, setMeEntry] = useState(null); // server's pinned-row payload
  const [selectedUser, setSelectedUser] = useState(null);
  const [profile, setProfile] = useState(null);
  const [profileLoading, setProfileLoading] = useState(false);
  const [isFollowing, setIsFollowing] = useState(false);
  const [followBusy, setFollowBusy] = useState(false);
  const [page, setPage] = useState(1);
  const [totalCount, setTotalCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [countdown, setCountdown] = useState("");
  // Inline institution picker — users with no university on file fix it
  // without leaving the board.
  const [uniSheetOpen, setUniSheetOpen] = useState(false);
  const [uniResults, setUniResults] = useState([]);
  const [uniValue, setUniValue] = useState("");
  const [uniId, setUniId] = useState(null);
  const [uniSaving, setUniSaving] = useState(false);
  const [uniError, setUniError] = useState("");

  const fetchLeaderboard = useCallback(() => {
    if (!token) return;
    const params = new URLSearchParams({ period, page: String(page), limit: "50", scope });
    fetch(`${API_BASE}/users/leaderboard?${params}`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((data) => {
        const entries = data.entries || data || [];
        setBoard((prev) => (page === 1 ? entries : [...prev, ...entries]));
        setTotalCount(data.total || entries.length);
        setHasMore(!!data.hasMore);
        setNoUniversity(!!data.noUniversity);
        setScopeMeta(data.scopeMeta || null);
        // Non-league scopes ship league: null — clear stale tier state so the
        // decorations don't leak across scopes.
        setLeagueInfo(data.league || null);
        setZones(data.zones || null);
        setMeEntry(data.me || null);
      })
      .catch(() => {})
      .finally(() => { setLoading(false); setSwitching(false); setInitialLoadDone(true); });
  }, [token, period, scope, page]);

  useEffect(() => { fetchLeaderboard(); }, [fetchLeaderboard]);

  // Silent refresh every 30s while on page 1
  useEffect(() => {
    if (!token) return;
    const id = setInterval(() => { if (page === 1) fetchLeaderboard(); }, 30000);
    return () => clearInterval(id);
  }, [token, fetchLeaderboard, page]);

  const changePeriod = (p) => {
    if (p === period) return;
    haptics.selection();
    setPeriod(p); setPage(1); setSwitching(true);
  };
  const changeScope = (s) => {
    if (s === scope) return;
    haptics.selection();
    try { localStorage.setItem(SCOPE_LS_KEY, s); } catch { /* private mode */ }
    setScope(s); setPage(1); setSwitching(true);
  };

  // Universities for the picker — loaded once when the sheet first opens.
  useEffect(() => {
    if (!uniSheetOpen || uniResults.length) return;
    getUniversities()
      .then((rows) => {
        if (!rows?.length) return;
        const normalized = rows.map((r) => ({ id: r.id, name: r.name, type: r.type || "university", city: r.city || null }));
        const existing = new Set(normalized.map((r) => r.name.toLowerCase()));
        setUniResults([...normalized, ...FALLBACK_INSTITUTIONS.filter((f) => !existing.has(f.name.toLowerCase()))]);
      })
      .catch(() => {});
  }, [uniSheetOpen, uniResults.length]);

  const saveUniversity = async () => {
    if (!uniValue.trim() || uniSaving) return;
    setUniSaving(true);
    setUniError("");
    try {
      await saveMyProfile({ universityId: uniId || null, institution: uniValue.trim() });
      haptics.success();
      setUniSheetOpen(false);
      setNoUniversity(false);
      setSwitching(true);
      setPage(1);
      fetchLeaderboard();
    } catch (e) {
      setUniError(e?.message || "Couldn't save — try again");
    } finally {
      setUniSaving(false);
    }
  };

  // Countdown to the Monday reset — anchored to Lagos midnight like the
  // server's league job (Africa/Lagos is UTC+1 year-round, no DST), so the
  // timer hits zero exactly when tiers actually reset.
  useEffect(() => {
    const tick = () => {
      const lagosNow = new Date(Date.now() + 3600000); // shift into Lagos wall-time
      const day = lagosNow.getUTCDay();
      const diff = day === 0 ? 1 : 8 - day; // days until Monday
      const mondayLagosMidnightUtc = Date.UTC(
        lagosNow.getUTCFullYear(), lagosNow.getUTCMonth(), lagosNow.getUTCDate() + diff
      ) - 3600000; // back out of Lagos wall-time into UTC
      const ms = mondayLagosMidnightUtc - Date.now();
      if (ms <= 0) return setCountdown("soon");
      const d = Math.floor(ms / 86400000);
      const h = Math.floor((ms % 86400000) / 3600000);
      setCountdown(d > 0 ? `${d}d ${h}h` : `${h}h`);
    };
    tick();
    const id = setInterval(tick, 60000);
    return () => clearInterval(id);
  }, []);

  // The profile sheet is a fixed overlay inside #root — hide the body-level
  // mobile nav while it's open (iOS paints body children above #root), and
  // give it the standard back-gesture close.
  useOverlayBackClose(() => setSelectedUser(null), { open: !!selectedUser });
  useOverlayBackClose(() => setUniSheetOpen(false), { open: uniSheetOpen });
  useEffect(() => {
    if (!selectedUser && !uniSheetOpen) return;
    setMobileNavHidden(true);
    return () => setMobileNavHidden(false);
  }, [selectedUser, uniSheetOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fetch live profile when a row is tapped
  useEffect(() => {
    if (!selectedUser || !token) return;
    setProfile(null);
    setProfileLoading(true);
    fetch(`${API_BASE}/users/${selectedUser.userId}/profile`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((data) => { setProfile(data); setIsFollowing(!!data.isFollowing); })
      .catch(() => setProfile({
        username: selectedUser.username,
        avatar: selectedUser.avatar,
        xp: selectedUser.totalXP,
        streak: selectedUser.streak,
      }))
      .finally(() => setProfileLoading(false));
  }, [selectedUser, token]);

  const toggleFollow = async () => {
    if (!selectedUser?.userId || !token) return;
    setFollowBusy(true);
    try {
      const res = await fetch(`${API_BASE}/users/${selectedUser.userId}/follow`, {
        method: isFollowing ? "DELETE" : "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = await res.json();
        setIsFollowing(!!data.following);
      }
    } catch {} finally { setFollowBusy(false); }
  };

  const me = board.find((e) => e.isMe);
  // Server-computed rank works even when you're beyond the loaded page;
  // the board position is only a fallback.
  const myRank = meEntry?.rank || (me ? board.indexOf(me) + 1 : null);
  const tier = TIER_META[leagueInfo?.tier] || TIER_META.bronze;
  const top3 = board.slice(0, 3);
  const rest = board.slice(3);
  // Trend is positions climbed since midnight — meaningful on every window
  // except "Day", where it's trivially zero.
  const showTrend = period !== "daily";
  const zoneOf = (rank) => {
    if (!zones || scope !== "league" || period !== "weekly") return null;
    if (totalCount <= zones.promote + zones.demote) return null;
    if (rank <= zones.promote) return "promote";
    if (rank > totalCount - zones.demote) return "demote";
    return null;
  };

  const openProfile = (e) => { if (!e.isMe) setSelectedUser(e); };

  const podiumCol = (e, rank) => {
    if (!e) return null;
    const name = e.isMe ? "You" : (e.fullName || e.username);
    return (
      <button
        key={e.userId || rank}
        className={`lb-pod rank${rank}${e.isMe ? " me" : ""}${e.premium ? " prem" : ""}`}
        onClick={() => openProfile(e)}
      >
        <div className="lb-pod-av">
          {rank === 1 && <span className="lb-pod-crown">👑</span>}
          <Avatar user={e} size={rank === 1 ? 56 : 44} premium={e.premium} />
        </div>
        <span className="lb-pod-name">{e.premium ? <PremName name={name} /> : name}</span>
        {scope === "global" && e.university && (
          <span className="lb-pod-uni" title={e.university}>🏫 {e.university}</span>
        )}
        <LvlChip xp={e.totalXP} />
        <span className="lb-pod-xp">{(e.xp || 0).toLocaleString()} XP</span>
      </button>
    );
  };

  return (
    <div className={`lb-root${switching ? " lb-switching" : ""}`}>
      {/* Header: scope identity + my rank. The tier chip and reset countdown
          are league-race machinery — other scopes just get the clean rank. */}
      <div className="lb-head">
        <div className="lb-head-sub">
          {scope === "league" && (
            <span className="lb-tier" style={{ color: tier.color }}>
              {tier.icon} {cap(leagueInfo?.tier || "bronze")} Circle
            </span>
          )}
          {scope === "university" && scopeMeta?.universityName && (
            <span className="lb-scope-id" title={scopeMeta.universityName}>
              🏫 {scopeMeta.universityName}
              {scopeMeta.memberCount > 0 && <em> · {scopeMeta.memberCount} scholar{scopeMeta.memberCount === 1 ? "" : "s"}</em>}
            </span>
          )}
          {scope === "global" && (
            <span className="lb-scope-id">
              🌍 Every scholar{scopeMeta?.memberCount > 0 ? <em> · {scopeMeta.memberCount.toLocaleString()} ranked</em> : null}
            </span>
          )}
          {scope === "friends" && (
            <span className="lb-scope-id">👥 Scholars you follow</span>
          )}
          {myRank && <span className="lb-head-rank">#{myRank}</span>}
          {scope === "league" && period === "weekly" && countdown && <span className="lb-head-reset">resets in {countdown}</span>}
        </div>
      </div>

      {/* Scope — WHO you're ranked against. Period — over what time. */}
      <div className="lb-scope">
        <div className="lb-seg">
          {SCOPES.map(({ id, icon, label }) => (
            <button
              key={id}
              className={`lb-seg-btn${scope === id ? " on" : ""}`}
              onClick={() => changeScope(id)}
            >
              <span className="lb-seg-ico">{icon}</span>{label}
            </button>
          ))}
        </div>
      </div>
      <div className="lb-scope lb-period-row">
        <div className="lb-seg">
          {[["daily", "Day"], ["weekly", "Week"], ["monthly", "Month"], ["all", "All-time"]].map(([id, label]) => (
            <button
              key={id}
              className={`lb-seg-btn${period === id ? " on" : ""}`}
              onClick={() => changePeriod(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Sparse-university banner — honest about thin data, turns it into a
          growth loop instead of pretending a 3-person board is a race. */}
      {scope === "university" && !noUniversity && scopeMeta && scopeMeta.memberCount < 10 && initialLoadDone && (
        <div className="lb-sparse">
          🌱 Only {scopeMeta.memberCount} scholar{scopeMeta.memberCount === 1 ? "" : "s"} from your school here yet — invite your coursemates and make this a real race.
        </div>
      )}

      {/* Zone legend — the stakes of the weekly race, visible at a glance */}
      {zones && scope === "league" && totalCount > zones.promote + zones.demote && (
        <div className="lb-zones-legend">
          <span className="lb-zl up">▲ top {zones.promote} promote</span>
          <span className="lb-zl down">▼ bottom {zones.demote} demote</span>
        </div>
      )}

      {leagueInfo && scope === "league" && period === "weekly" && (leagueInfo.promoted || leagueInfo.demoted) && (
        <div className={`lb-league-note ${leagueInfo.promoted ? "up" : "down"}`}>
          {leagueInfo.promoted ? "⬆ Promoted last week — keep it up!" : "⬇ Demoted last week — climb back!"}
        </div>
      )}

      {/* Loading skeleton */}
      {loading && !initialLoadDone && (
        <div className="lb-skel">
          <div className="lb-skel-pods">
            <div className="lb-skel-circle" /><div className="lb-skel-circle lg" /><div className="lb-skel-circle" />
          </div>
          {[1, 2, 3, 4, 5].map((i) => <div key={i} className="lb-skel-row" />)}
        </div>
      )}

      {/* Empty states — scoped honestly: no-university gets the fix-it-here
          CTA, friends gets the follow nudge, everything else is a fresh race. */}
      {initialLoadDone && noUniversity && scope === "university" && (
        <div className="lb-empty">
          <div className="lb-empty-ico">🏫</div>
          <h3>Set your school first</h3>
          <p>Once we know your university, you'll see exactly how you rank among the scholars there.</p>
          <button className="lb-uni-cta" onClick={() => setUniSheetOpen(true)}>
            Choose my school
          </button>
        </div>
      )}
      {initialLoadDone && !noUniversity && board.length === 0 && token && (
        <div className="lb-empty">
          <div className="lb-empty-ico">🏆</div>
          <h3>No rankings yet</h3>
          <p>{scope === "friends" ? "Follow some scholars to see them here!" : "Be the first to study and claim the #1 spot!"}</p>
        </div>
      )}

      {/* Podium */}
      {top3.length > 0 && (
        <div className="lb-podium">
          {podiumCol(top3[1], 2)}
          {podiumCol(top3[0], 1)}
          {podiumCol(top3[2], 3)}
        </div>
      )}

      {/* Rank list */}
      {rest.length > 0 && (
        <div className="lb-list">
          {rest.map((e, i) => {
            const rank = i + 4;
            const z = zoneOf(rank);
            return (
              <button
                key={e.userId || e.username}
                className={`lb-row${e.isMe ? " me" : ""}${e.premium ? " prem" : ""}${z ? ` z-${z}` : ""}`}
                onClick={() => openProfile(e)}
              >
                <span className="lb-rank">{rank}</span>
                <Avatar user={e} size={34} premium={e.premium} />
                <span className="lb-name">
                  <span className="lb-nm">{e.premium ? <PremName name={e.isMe ? "You" : (e.fullName || e.username)} /> : (e.isMe ? "You" : (e.fullName || e.username))}</span>
                  <span className="lb-meta">
                    {scope === "global" && e.university && (
                      <span className="lb-meta-uni" title={e.university}>🏫 {e.university} · </span>
                    )}
                    {e.streak > 0 && <>🔥 {e.streak}d · </>}
                    {scope === "league" && e.duelWins > 0 && (
                      <span title={`${e.duelWins} duel win${e.duelWins === 1 ? "" : "s"} this week`}>⚔️ {e.duelWins} · </span>
                    )}
                    <LvlChip xp={e.totalXP} />
                  </span>
                </span>
                {showTrend && e.trend !== 0 && (
                  <span className={`lb-trend ${e.trend > 0 ? "up" : "down"}`}>
                    {e.trend > 0 ? "▲" : "▼"}{Math.abs(e.trend)}
                  </span>
                )}
                <span className="lb-xp">
                  {e.dailyXP > 0 && <em className="lb-today">+{e.dailyXP}</em>}
                  {(e.xp || 0).toLocaleString()}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {hasMore && (
        <button className="lb-more" onClick={() => setPage((p) => p + 1)}>
          Load more ({totalCount - board.length} remaining)
        </button>
      )}

      {/* Pinned self row — visible whenever you're not on the loaded page,
          with a live target: the XP gap to the rank above you. */}
      {meEntry && !board.some((e) => e.isMe) && (
        <div className="lb-pin">
          <span className="lb-rank">{meEntry.rank}</span>
          <Avatar user={meEntry} size={34} premium={meEntry.premium} />
          <span className="lb-name">
            <span className="lb-nm">{meEntry.premium ? <PremName name="You" /> : "You"}</span>
            <span className="lb-pin-sub">
              {meEntry.rank === 1
                ? "You're leading — defend it"
                : meEntry.gapToNext > 0
                  ? `${meEntry.gapToNext} XP behind #${meEntry.rank - 1}`
                  : "Tied with the rank above"}
            </span>
          </span>
          <span className="lb-xp">
            {meEntry.dailyXP > 0 && <em className="lb-today">+{meEntry.dailyXP}</em>}
            {(meEntry.xp || 0).toLocaleString()}
          </span>
        </div>
      )}

      {!token && <p className="muted" style={{ marginTop: 12, textAlign: "center" }}>Connect to the backend to see real rankings.</p>}

      {/* Institution picker — fix the missing university without leaving the board */}
      {uniSheetOpen && (
        <div className="lb-sheet-back" onClick={() => setUniSheetOpen(false)}>
          <div className="lb-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="lb-sheet-handle" />
            <div className="lb-uni-sheet">
              <h3>Where do you study?</h3>
              <p className="lb-uni-sub">Your university board ranks you against scholars at your own school — and it's how coursemates find you.</p>
              <UniversitySelect
                value={uniValue}
                onChange={(val, uni) => {
                  setUniValue(val);
                  setUniId(uni && uni.id ? uni.id : null);
                }}
                universities={uniResults}
                placeholder="Search your university, polytechnic or college…"
                autoFocus
              />
              {uniError && <p className="lb-uni-err">{uniError}</p>}
              <button
                className="lb-uni-cta"
                disabled={!uniValue.trim() || uniSaving}
                onClick={saveUniversity}
              >
                {uniSaving ? "Saving…" : "Save & see my board"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Profile sheet */}
      {selectedUser && (
        <div className="lb-sheet-back" onClick={() => setSelectedUser(null)}>
          <div className="lb-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="lb-sheet-handle" />
            {profileLoading ? (
              <p className="lb-sheet-loading">Loading profile…</p>
            ) : profile ? (
              <>
                <div className="lb-sheet-head">
                  <Avatar user={profile} size={52} premium={selectedUser.premium} />
                  <div className="lb-sheet-id">
                    <h3>{selectedUser.premium ? <PremName name={profile.fullName || profile.username} /> : (profile.fullName || profile.username)}</h3>
                    <span>
                      @{profile.username}
                      {profile.level ? ` · ${profile.level}` : ""}
                      {profile.uni ? ` · ${profile.uni}` : ""}
                    </span>
                  </div>
                  {selectedUser.userId && !selectedUser.isMe && token && (
                    <div className="lb-sheet-cta">
                      <button
                        className="lb-challenge"
                        title="Challenge to a live duel"
                        onClick={() => {
                          const u = selectedUser;
                          window.dispatchEvent(new CustomEvent("sc-open-duel", {
                            detail: {
                              opponent: {
                                id: u.userId,
                                name: u.fullName || u.username,
                                username: u.username,
                                avatar: u.avatar,
                                xp: u.totalXP,
                                streak: u.streak,
                              },
                            },
                          }));
                          setSelectedUser(null);
                        }}
                      >
                        ⚔️ Duel
                      </button>
                      <button
                        className={`lb-follow${isFollowing ? " on" : ""}`}
                        onClick={toggleFollow}
                        disabled={followBusy}
                      >
                        {followBusy ? "…" : isFollowing ? "Following" : "Follow"}
                      </button>
                    </div>
                  )}
                </div>

                {(profile.followerCount != null || profile.followingCount != null) && (
                  <div className="lb-sheet-follow">
                    <span><b>{profile.followerCount || 0}</b> followers</span>
                    <span><b>{profile.followingCount || 0}</b> following</span>
                  </div>
                )}

                <div className="lb-sheet-stats">
                  <div className="lb-sheet-stat"><b>{levelProgress(profile.xp || 0).level}</b><span>Level</span></div>
                  <div className="lb-sheet-stat"><b>{(profile.xp || 0).toLocaleString()}</b><span>Total XP</span></div>
                  <div className="lb-sheet-stat"><b>{profile.streak || 0}</b><span>🔥 Streak</span></div>
                  <div className="lb-sheet-stat"><b>{(profile.weeklyXP || 0).toLocaleString()}</b><span>This week</span></div>
                  <div className="lb-sheet-stat"><b>{profile.avgMastery || 0}%</b><span>Mastered</span></div>
                </div>
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
