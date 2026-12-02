import { useState, useEffect, useCallback, useMemo, Fragment } from "react";
import { getMyProfile } from "../lib/profileApi.js";

import DailyReview from "../features/research-hub/DailyReview.jsx";
import { listCommunityFolders, bookmarkFolder } from "../lib/foldersApi.js";
import { loadSave, mutate, tickDay, activeQuests, claimQuest, levelFromXP, levelProgress, syncTotalXp } from "../features/streak-survival/survivalStore.js";
import { listRecentDocs, weakestSubject } from "../lib/homeUtils.js";
import { getGuidedProgressIndex } from "../lib/studyCache.js";
import { extractResourceText } from "../features/research-hub/useMaterialGenerate.js";
import { getPdfReadingProgress, tileTintStyle } from "../lib/researchUtils.js";
import GameBar from "./home/GameBar.jsx";
import HomeHero from "./home/HomeHero.jsx";
import StreakMoment from "./home/StreakMoment.jsx";
import StreakSheet from "./home/StreakSheet.jsx";
import { ShopSheet, BoardSheet, StatsSheet, GoalSheet, StudyPlanSheet } from "./home/HomeSheets.jsx";
import { useReviewPlan, subjectFolders } from "../hooks/useReviewPlan.js";
import HIcon from "./home/HIcon.jsx";
import ThemePill from "./home/ThemePill.jsx";
import ArenaCard from "./home/ArenaCard.jsx";
import PactCard from "./home/PactCard.jsx";
import AvatarMark from "./AvatarMark.jsx";
import PremName from "./PremName.jsx";
import { useStreakMoment } from "../hooks/useStreakMoment.js";
import { useUI } from "../contexts/UIContext.jsx";
import { API_BASE } from "../lib/constants";
import "../home.css";

// Weekly-league tier meta — server tiers.js owns the order/thresholds.
const TIER_META = {
  bronze: { label: "Bronze", color: "#D99B62" },
  silver: { label: "Silver", color: "#B8C4D4" },
  gold: { label: "Gold", color: "#F5A623" },
  platinum: { label: "Platinum", color: "#6EC1FF" },
  diamond: { label: "Diamond", color: "#C0B2FF" },
};

// Days until the league week resets (Monday 00:00 Lagos — mirrors server tiers.js)
function leagueDaysLeft() {
  const LAGOS = 60 * 60 * 1000;
  const shifted = new Date(Date.now() + LAGOS);
  const day = shifted.getUTCDay();
  const diff = day === 0 ? -6 : 1 - day;
  const mondayUtc = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate() + diff);
  const weekStart = mondayUtc - LAGOS;
  const nextReset = weekStart + 7 * 24 * 3600 * 1000;
  return Math.max(1, Math.ceil((nextReset - Date.now()) / (24 * 3600 * 1000)));
}

function getAuthHeaders() {
  try {
    const authData = JSON.parse(localStorage.getItem("scholars-circle-auth") || "{}");
    return { "Content-Type": "application/json", Authorization: `Bearer ${authData.authToken}` };
  } catch {
    return { "Content-Type": "application/json" };
  }
}

function relTime(ts) {
  const mins = Math.round((Date.now() - ts) / 60000);
  if (mins < 60) return `${Math.max(1, mins)}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

const AV_COLORS = ["#FFC55C", "#9DB8E8", "#6EE7A0", "#C0B2FF", "#F9A8D4", "#7CC7FF"];
function avColor(name) {
  let h = 0;
  for (let i = 0; i < (name || "").length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return AV_COLORS[Math.abs(h) % AV_COLORS.length];
}


export default function Dashboard({
  userName, stats, subjects, mastery, dueCards, history,
  onStartSubject, onOpenTab, onOpenLeaderboard, onOpenStats,
  onOpenAI, onOpenLearn, onOpenStudy, onOpenResource, token, authUser,
  momentsEnabled = true,
}) {
  const { setMobileNavHidden } = useUI();
  const [fsrsStats, setFsrsStats] = useState(() => {
    try { return JSON.parse(localStorage.getItem("sc_fsrs_stats") || "null")?.data ?? null; } catch { return null; }
  });
  const [showDailyReview, setShowDailyReview] = useState(false);
  const [reviewOpts, setReviewOpts] = useState(null); // { folder, size } from the hero; null = folder picker
  const [planFocus, setPlanFocus] = useState(null);
  const [circleAll, setCircleAll] = useState(false);
  const plan = useReviewPlan();
  const planFolders = useMemo(
    () => (plan.folders?.length ? plan.folders : subjectFolders(fsrsStats?.bySubject)),
    [plan.folders, fsrsStats?.bySubject],
  );
  const [save, setSave] = useState(() => ({ ...loadSave() }));
  const [openSheet, setOpenSheet] = useState(null); // 'shop' | 'board' | 'stats' | 'goal' | 'streak' | 'plan'
  const [toast, setToast] = useState(null);
  const [recents, setRecents] = useState(() => listRecentDocs());
  const [guidedProg, setGuidedProg] = useState({});
  const [preparingGuided, setPreparingGuided] = useState(null);
  const [hasGroup, setHasGroup] = useState(false);
  const [hasExam, setHasExam] = useState(false);
  const [setupDismissed, setSetupDismissed] = useState(() => {
    try { return localStorage.getItem("sc_setup_dismissed") === "1"; } catch { return false; }
  });
  const [challengeSeen, setChallengeSeen] = useState(() => {
    try { return localStorage.getItem("sc_setup_challenge") === "1"; } catch { return false; }
  });

  const showToast = useCallback((msg) => {
    setToast(msg);
    setTimeout(() => setToast(null), 2400);
  }, []);

  const refreshSave = useCallback(() => setSave({ ...loadSave() }), []);

  const fetchFsrsStats = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/resources/fsrs/stats`, { headers: getAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        setFsrsStats(data);
        try { localStorage.setItem("sc_fsrs_stats", JSON.stringify({ data, ts: Date.now() })); } catch {}
        // Server owns freeze inventory — keep the local save in sync
        if (typeof data.freezes === "number") {
          mutate((s) => { s.freezes = data.freezes; });
          setSave({ ...loadSave() });
        }
      }
    } catch {}
  }, []);

  useEffect(() => { fetchFsrsStats(); }, [fetchFsrsStats]);

  // Daily Review is a fullscreen overlay inside #root — hide the body-level
  // mobile nav so it can't cover the grade buttons on iOS.
  useEffect(() => {
    if (!showDailyReview) return;
    setMobileNavHidden(true);
    return () => setMobileNavHidden(false);
  }, [showDailyReview]); // eslint-disable-line react-hooks/exhaustive-deps

  // Day-rollover for quests (resets progress at local midnight)
  useEffect(() => { tickDay(); setSave({ ...loadSave() }); }, []);

  // Keep the local survival XP mirror aligned with the unified app/server total
  useEffect(() => { syncTotalXp(stats?.xp); setSave({ ...loadSave() }); }, [stats?.xp]);

  useEffect(() => {
    let live = true;
    const loadGuided = () => getGuidedProgressIndex().then((idx) => { if (live) setGuidedProg(idx || {}); }).catch(() => {});
    loadGuided();
    const onRated = () => { try { localStorage.removeItem("sc_fsrs_stats"); } catch {} fetchFsrsStats(); };
    const onRecent = () => { setRecents(listRecentDocs()); loadGuided(); };
    window.addEventListener("sc-fsrs-rated", onRated);
    window.addEventListener("sc-recent-doc", onRecent);
    window.addEventListener("sc-guided-progress", loadGuided);
    return () => {
      live = false;
      window.removeEventListener("sc-fsrs-rated", onRated);
      window.removeEventListener("sc-recent-doc", onRecent);
      window.removeEventListener("sc-guided-progress", loadGuided);
    };
  }, [fetchFsrsStats]);

  // Retention analytics for the stats sheet (7/30-day ranges, fetched on demand)
  const fetchAnalytics = useCallback(async (days = 7) => {
    try {
      const res = await fetch(`${API_BASE}/api/resources/fsrs/analytics?days=${days}`, { headers: getAuthHeaders() });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  }, []);

  // Resume a Guided Study session on a recent doc at the stopped section —
  // re-extracting the text reproduces the same docCacheKey, so the cached
  // roadmap (with studied progress) is picked up automatically.
  const resumeGuided = useCallback(async (d) => {
    if (!d?.resourceId || preparingGuided) return;
    setPreparingGuided(d.shareToken);
    try {
      const { text, images } = await extractResourceText({
        contentType: d.contentType, fileUrl: d.fileUrl, fileName: d.title, title: d.title,
      });
      const content = (text || "").trim();
      if (!content && !images?.length) { showToast("Couldn't extract text from this file"); return; }
      window.dispatchEvent(new CustomEvent("sc-open-study", {
        detail: {
          topic: d.title,
          mode: "auto-roadmap",
          attachment: { name: d.title, content, images: images || [] },
          context: { resourceId: d.resourceId, matches: [{ title: d.title, contentType: d.contentType }] },
        },
      }));
    } catch {
      showToast("Couldn't resume guided study");
    } finally {
      setPreparingGuided(null);
    }
  }, [preparingGuided, showToast]);

  const [resourceCounts, setResourceCounts] = useState({ dept: 0, saved: 0, uploads: 0 });
  const [communityFolders, setCommunityFolders] = useState([]);
  const [foldersLoaded, setFoldersLoaded] = useState(false);
  const [savedFolderIds, setSavedFolderIds] = useState(new Set());
  const [leaderboard, setLeaderboard] = useState([]);
  const [leagueInfo, setLeagueInfo] = useState(null); // { mine, rows } — weekly league standings for home
  const [userProfile, setUserProfile] = useState(null);
  const [mcqProgress, setMcqProgress] = useState(() => {
    try { return JSON.parse(localStorage.getItem("sc_mcq_progress") || "null")?.data || {}; } catch { return {}; }
  });

  // The weekly cohort race — one endpoint feeds both the home circle card
  // and the board sheet. Entries carry xp = weekly league XP; data.league
  // carries the requester's tier/promotion state, data.me the pinned row.
  const fetchBoard = useCallback(async () => {
    try {
      const lbRes = await fetch(`${API_BASE}/users/leaderboard?period=weekly`, { headers: getAuthHeaders() });
      if (lbRes.ok) {
        const data = await lbRes.json();
        const entries = data.entries || data;
        setLeaderboard(Array.isArray(entries) ? entries : []);
        if (data.league?.tier) {
          setLeagueInfo({
            mine: { tier: data.league.tier, promoted: data.league.promoted, demoted: data.league.demoted },
            entries: Array.isArray(entries) ? entries : [],
            zones: data.zones || null,
          });
        }
      }
    } catch {}
  }, []);

  useEffect(() => { fetchBoard(); }, [fetchBoard]);
  useEffect(() => { if (openSheet === "board") fetchBoard(); }, [openSheet, fetchBoard]);

  useEffect(() => {
    let cancelled = false;
    async function fetchHubData() {
      const headers = getAuthHeaders();
      let resources = [];
      try {
        const cached = localStorage.getItem("sc_resources_list");
        if (cached) {
          const parsed = JSON.parse(cached);
          resources = parsed.data || parsed;
          if (parsed.ts && Date.now() - parsed.ts > 5 * 60 * 1000) resources = [];
        }
      } catch {}
      if (resources.length === 0) {
        try {
          const res = await fetch(`${API_BASE}/api/resources`, { headers });
          if (res.ok) {
            resources = await res.json();
            try { localStorage.setItem("sc_resources_list", JSON.stringify({ data: resources, ts: Date.now() })); } catch {}
          }
        } catch {}
      }
      let profile = null;
      try {
        const profileData = await getMyProfile();
        if (profileData?.profile) profile = profileData.profile;
        if (profileData?.userDept) profile = { ...profile, ...profileData.userDept };
      } catch {}
      let saved = 0;
      try {
        const bmRes = await fetch(`${API_BASE}/api/resources/bookmarks`, { headers });
        if (bmRes.ok) saved = (await bmRes.json()).length;
      } catch {}
      let uploads = 0;
      try {
        const upRes = await fetch(`${API_BASE}/api/resources/teacher/my`, { headers });
        if (upRes.ok) uploads = (await upRes.json()).length;
      } catch {}
      let folders = [];
      try {
        folders = await listCommunityFolders();
      } catch {}
      try {
        const mpRes = await fetch(`${API_BASE}/api/resources/my-mcq-progress`, { headers });
        if (mpRes.ok) {
          const mp = await mpRes.json();
          if (!cancelled) setMcqProgress(mp);
          try { localStorage.setItem("sc_mcq_progress", JSON.stringify({ data: mp, ts: Date.now() })); } catch {}
        }
      } catch {}
      let groupCount = 0;
      try {
        const gRes = await fetch(`${API_BASE}/classroom/groups/my`, { headers });
        if (gRes.ok) { const gl = await gRes.json(); groupCount = Array.isArray(gl) ? gl.length : 0; }
      } catch {}
      if (cancelled) return;

      const deptId = profile?.departmentId || profile?.department?.id;
      const deptName = profile?.department?.name || profile?.department;
      const matchesDept = (r) => {
        if (deptId && r.resourceDepts) return r.resourceDepts.some((rd) => String(rd.department?.id) === String(deptId));
        if (deptName && r.resourceDepts) return r.resourceDepts.some((rd) => rd.department?.name === deptName);
        return false;
      };
      const deptResources = resources.filter((r) => r.status !== "rejected" && matchesDept(r));

      setUserProfile(profile);
      setResourceCounts({ dept: deptResources.length, saved, uploads });
      setHasGroup(groupCount > 0);
      setHasExam(resources.some((r) => r.contentType === "exam"));
      setCommunityFolders(Array.isArray(folders) ? folders : []);
      setFoldersLoaded(true);
    }
    fetchHubData();
    return () => { cancelled = true; };
  }, [token]);

  const bankDueCount = dueCards?.length || 0;
  const firstRun = fsrsStats != null && (fsrsStats.totalItems || 0) === 0;
  const weakest = useMemo(() => weakestSubject(fsrsStats), [fsrsStats]);

  const openResearchHub = useCallback((tab, subTab) => {
    window.dispatchEvent(new CustomEvent("sc-open-research-hub", { detail: { tab, subTab } }));
  }, []);

  // "Get set up" checklist — each row deep-links to where the action lives,
  // and marks itself done from data the app already knows.
  const setupSteps = useMemo(() => {
    const openFeedGroups = () => {
      window.__sc_pending_feed_tab = "groups";
      window.dispatchEvent(new CustomEvent("sc-open-feed"));
    };
    return [
      {
        key: "upload", name: "Upload your first PDF", sub: "Turn notes into practice questions",
        done: (fsrsStats?.totalItems || 0) > 0 || resourceCounts.uploads > 0 || resourceCounts.saved > 0,
        go: () => window.dispatchEvent(new CustomEvent("sc-open-research-hub", { detail: { openUpload: true } })),
      },
      {
        key: "practice", name: "Practice 10 questions", sub: "Spaced repetition locks it in",
        done: (fsrsStats?.totalReviews || 0) >= 10,
        go: () => openResearchHub("space"),
      },
      {
        key: "group", name: "Join a study group", sub: "Clans, live quizzes, exam challenges",
        done: hasGroup, go: openFeedGroups,
      },
      {
        key: "exam", name: "Run a mock exam", sub: "A timed paper built from your notes",
        done: hasExam, go: () => openResearchHub("space"),
      },
      {
        key: "challenge", name: "Challenge a friend", sub: "Same exam — compare scores",
        done: challengeSeen,
        go: () => {
          try { localStorage.setItem("sc_setup_challenge", "1"); } catch {}
          setChallengeSeen(true);
          openFeedGroups();
        },
      },
    ];
  }, [fsrsStats, resourceCounts, hasGroup, hasExam, challengeSeen, openResearchHub]);

  // For-you community folders: same-uni first, then bookmark count, top 3.
  const forYouFolders = useMemo(() => {
    const uniId = userProfile?.universityId || userProfile?.university?.id;
    const deptId = userProfile?.departmentId || userProfile?.department?.id;
    const weak = (weakest || "").toLowerCase();
    const scored = communityFolders
      .filter((f) => !f.deletedAt && (f._count?.resources || 0) > 0)
      .map((f) => {
        const sameUni = uniId && f.universityId && String(f.universityId) === String(uniId);
        const sameDept = deptId && (f.folderDepts || []).some((fd) => String(fd.department?.id) === String(deptId));
        const text = `${f.name || ""} ${f.courseCode || ""} ${(f.folderDepts || []).map((fd) => fd.department?.name || "").join(" ")}`.toLowerCase();
        const weakMatch = weak && text.includes(weak);
        let reason = "trend";
        if (weakMatch) reason = "weak";
        else if (sameDept) reason = "dept";
        else if (sameUni) reason = "uni";
        const score = (weakMatch ? 4 : 0) + (sameDept ? 2 : 0) + (sameUni ? 1 : 0);
        return { ...f, _reason: reason, _score: score };
      })
      .sort((a, b) => (b._score - a._score) || (b._count?.folderBookmarks || 0) - (a._count?.folderBookmarks || 0));
    // keep reason variety: if all picked are 'trend', fine — tags still render
    return scored.slice(0, 3);
  }, [communityFolders, userProfile, weakest]);

  const insightText = weakest
    ? `${weakest} retention needs work — rebuild it with these.`
    : "Folders picked for your department and courses.";

  const handleSaveFolder = useCallback(async (e, folder) => {
    e.stopPropagation();
    if (savedFolderIds.has(folder.id)) return;
    try {
      await bookmarkFolder(folder.id);
      setSavedFolderIds((s) => new Set(s).add(folder.id));
      setResourceCounts((c) => ({ ...c, saved: c.saved + 1 }));
      showToast("Saved to My Space");
    } catch {
      showToast("Couldn't save that folder");
    }
  }, [savedFolderIds, showToast]);

  const handleOpenFolder = useCallback((folder) => {
    window.dispatchEvent(new CustomEvent("sc-open-research-hub", { detail: { tab: "community", folderId: folder.id } }));
  }, []);

  const handleBuyFreeze = useCallback(async () => {
    // Server is authoritative: it charges UserProgress.gems and enforces the
    // cap, then returns the real balances.
    try {
      const res = await fetch(`${API_BASE}/api/resources/fsrs/freeze`, {
        method: "POST", headers: getAuthHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 402) { mutate((s) => { s.gems = data.gems ?? s.gems; }); refreshSave(); showToast("Not enough gems"); return; }
        if (res.status === 409) { showToast(`Max ${3} freezes held`); return; }
        throw new Error();
      }
      mutate((s) => { s.gems = data.gems; s.freezes = data.freezes; });
      refreshSave();
      showToast("Streak Freeze added");
    } catch {
      showToast("Couldn't buy freeze — check your connection");
    }
  }, [refreshSave, showToast]);

  const [shopInv, setShopInv] = useState(null);
  const fetchShopInv = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/resources/fsrs/shop`, { headers: getAuthHeaders() });
      if (res.ok) setShopInv(await res.json());
    } catch { /* offline — shop falls back to local gem mirror */ }
  }, []);
  useEffect(() => { fetchShopInv(); }, [fetchShopInv]);

  const handleBuyItem = useCallback(async (item) => {
    try {
      const res = await fetch(`${API_BASE}/api/resources/fsrs/shop/buy`, {
        method: "POST", headers: getAuthHeaders(), body: JSON.stringify({ item }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        // Server is the gem authority — mirror its balance locally
        mutate((s) => { s.gems = data.gems; });
        setShopInv((inv) => ({ ...(inv || {}), gems: data.gems, xpBoosts: data.xpBoosts, hintTokens: data.hintTokens }));
        showToast(item === "xpboost" ? "XP Boost armed — 2x on your next finish" : "+3 hint tokens");
        refreshSave();
      } else if (data.error === "not_enough_gems") {
        showToast(`Not enough gems — need ${data.needed}`);
      } else if (data.error === "cap") {
        showToast("You already hold the max — use some first");
      } else {
        showToast("Couldn't buy — try again");
      }
    } catch {
      showToast("Couldn't reach the shop — check your connection");
    }
  }, [refreshSave, showToast]);

  const handleClaimQuest = useCallback((id) => {
    const reward = claimQuest(id);
    if (reward > 0) {
      // The all-quests bonus used to only surface inside Streak Survival —
      // home claims silently lost it. Same 20💎 as the quest chest there.
      const bonus = loadSave().questBonus;
      if (bonus) {
        mutate((s) => { s.gems += 20; s.lifetimeGems += 20; s.questBonus = "claimed"; });
        showToast(`+${reward + 20} gems — all quests complete!`);
      } else {
        showToast(`+${reward} gems — quest complete`);
      }
      refreshSave();
    }
  }, [refreshSave, showToast]);

  const handleSetGoal = useCallback(async (n) => {
    try {
      const res = await fetch(`${API_BASE}/api/resources/fsrs/daily-goal`, {
        method: "PUT", headers: getAuthHeaders(), body: JSON.stringify({ dailyGoal: n }),
      });
      if (res.ok) {
        const data = await res.json();
        setFsrsStats((s) => (s ? { ...s, dailyGoal: data.dailyGoal } : s));
        showToast(`Daily goal set to ${data.dailyGoal}`);
      }
    } catch { showToast("Couldn't update goal"); }
    setOpenSheet(null);
  }, [showToast]);

  // Study plan goal stepper: saves immediately and keeps the sheet open.
  const handleGoalStep = useCallback(async (n) => {
    setFsrsStats((s) => (s ? { ...s, dailyGoal: n } : s));
    try {
      const res = await fetch(`${API_BASE}/api/resources/fsrs/daily-goal`, {
        method: "PUT", headers: getAuthHeaders(), body: JSON.stringify({ dailyGoal: n }),
      });
      if (res.ok) {
        const data = await res.json();
        setFsrsStats((s) => (s ? { ...s, dailyGoal: data.dailyGoal } : s));
      } else throw new Error();
    } catch { showToast("Couldn't update goal"); fetchFsrsStats(); }
  }, [showToast, fetchFsrsStats]);

  const handleInvite = useCallback(async () => {
    const text = "Join me on Scholars Circle — let's keep our study streaks going together.";
    try {
      if (navigator.share) { await navigator.share({ title: "Scholars Circle", text }); return; }
      await navigator.clipboard.writeText(text);
      showToast("Invite text copied");
    } catch {}
  }, [showToast]);

  const quests = useMemo(() => activeQuests(), [save]);
  const myRank = useMemo(() => {
    // Entries arrive ranked by the server already; xp is the period XP
    // (weekly league race), so sort and display on it — never lifetime XP.
    const ranked = [...leaderboard].sort((a, b) => (b.xp || 0) - (a.xp || 0));
    const me = userName || authUser?.username;
    const idx = ranked.findIndex((e) => e.isMe || e.username === me);
    return { ranked, idx };
  }, [leaderboard, userName, authUser]);

  const circleRows = useMemo(() => {
    const me = userName || authUser?.username;
    return myRank.ranked.map((e, i) => ({ ...e, rank: i + 1, xp: e.xp || 0, me: !!e.isMe || (!!me && e.username === me) }));
  }, [myRank, userName, authUser]);
  const circleMax = circleRows[0]?.xp || 0;
  // Weekly league rows — same shape as circleRows but ranked on weeklyXP.
  // The user row always stays visible even outside the top cut.
  const leagueRows = useMemo(() => {
    if (!leagueInfo?.entries?.length) return null;
    const rows = leagueInfo.entries.map((e, i) => ({
      userId: e.userId, username: e.fullName || e.username || "scholar",
      rank: i + 1, xp: e.xp || 0,
      me: !!e.isMe, avatar: e.avatar, premium: !!e.premium,
    }));
    const mine = rows.find((r) => r.me);
    const top = rows.slice(0, 5);
    const shown = mine && !top.includes(mine) ? [...top.slice(0, 4), mine] : top;
    return { rows, shown, mine, max: rows[0]?.xp || 0 };
  }, [leagueInfo]);
  // Collapsed: top 5, but your own row always stays visible.
  const circleShown = useMemo(() => {
    if (circleAll) return circleRows.slice(0, 25);
    const top = circleRows.slice(0, 5);
    const mine = circleRows.find((r) => r.me);
    return mine && !top.includes(mine) ? [...top.slice(0, 4), mine] : top;
  }, [circleRows, circleAll]);

  const displayName = userName || authUser?.username || authUser?.name || "Scholar";
  const streak = stats?.streak || fsrsStats?.streak || 0;
  const questsDone = quests.filter((q) => (save.questProgress?.[q.id] || 0) >= q.target).length;

  // ── Daily welcome popup data ──
  const level = levelFromXP(save.xp || 0);
  // null until fsrsStats resolves — never claim "0 items due" before data loads
  const dueCount = fsrsStats ? (fsrsStats.dueCount || 0) + bankDueCount : null;

  // "Practice now" from the Arena pact / feed strip: opens today's review when
  // something is due, otherwise My Space so there's always a way to study.
  const [practiceAsked, setPracticeAsked] = useState(() => !!window.__sc_pending_practice);
  useEffect(() => {
    const ask = () => setPracticeAsked(true);
    window.addEventListener("sc-practice-now", ask);
    return () => window.removeEventListener("sc-practice-now", ask);
  }, []);
  useEffect(() => {
    if (!practiceAsked || dueCount === null) return;
    window.__sc_pending_practice = false;
    setPracticeAsked(false);
    if (dueCount > 0) { setReviewOpts(null); setShowDailyReview(true); }
    else openResearchHub("space");
  }, [practiceAsked, dueCount, openResearchHub]);

  const { moment, dismiss: dismissMoment } = useStreakMoment({
    userId: authUser?.id || authUser?.username,
    streak,
    longestStreak: fsrsStats?.longestStreak,
    freezes: fsrsStats?.freezes ?? save?.freezes,
    level,
    enabled: momentsEnabled,
  });


  const reasonTag = (f) => {
    switch (f._reason) {
      case "weak": return { icon: "trendUpAlt", color: "var(--c-f9a8d4)", label: "Matches your weak topic" };
      case "dept": return { icon: "trendUp", color: "#FFC55C", label: "Popular with your department" };
      case "uni": return { icon: "trendUp", color: "var(--c-6ee7a0)", label: "Trending in your university" };
      default: return { icon: "trendUp", color: "var(--c-6ee7a0)", label: "Trending on Scholars Circle" };
    }
  };

  const { level: xpLevel, into: xpIn, needed: xpNeeded } = levelProgress(save?.xp || 0);

  return (
    <div className="hm-root" style={{ minHeight: "100dvh" }}>
      <ThemePill />
      <div className="hm-inner" style={{ paddingBottom: 28 }}>
        {/* ── Compact top bar ── */}
        <div className="hm-topbar">
          <GameBar
            streak={streak}
            save={save}
            onOpenShop={() => { refreshSave(); setOpenSheet("shop"); }}
            onOpenBoard={() => setOpenSheet("board")}
            onOpenStats={() => setOpenSheet("stats")}
            onOpenStreak={() => setOpenSheet("streak")}
          />
        </div>

        {/* Level bar — regular in-flow element; scrolls away, only the
            tappable buttons above stay pinned. */}
        <button type="button" className="hm-gb-xp" onClick={() => onOpenTab?.("analytics")} title="See your progress">
          <span className="hm-lvl">LVL {xpLevel}</span>
          <div className="hm-xpbar"><i style={{ width: `${Math.min(100, (xpIn / xpNeeded) * 100)}%` }} /></div>
          <span className="hm-xptext">{xpIn}/{xpNeeded} XP</span>
        </button>
        {firstRun && (
          <div className="hm-xp-hint">Review cards and finish cases to earn XP and gems.</div>
        )}

        <div className="hm-content">
          {/* ── Hero ── */}
          <div className="hm-sec-hero">
            <HomeHero
              firstRun={firstRun}
              fsrsStats={fsrsStats}
              bankDueCount={bankDueCount}
              folders={planFolders}
              foldersLoading={plan.folders == null && !plan.failed}
              prefs={plan.prefs}
              onStartDaily={(opts) => { setReviewOpts(opts || null); setShowDailyReview(true); }}
              onOpenPlan={(key) => { setPlanFocus(key); setOpenSheet("plan"); }}
              onOpenSpace={() => openResearchHub("library")}
              onAddFirst={() => window.dispatchEvent(new CustomEvent("sc-open-research-hub", { detail: { openUpload: true } }))}
              onTrySample={() => openResearchHub("community")}
            />
          </div>

          {/* ── Streak pact: always visible, right under the hero ── */}
          <PactCard className="hm-sec-pact" onOpenTab={onOpenTab} />

          {/* ── Arena: daily challenge, duels, live quizzes ── */}
          <ArenaCard className="hm-sec-arena" token={token} onOpen={() => onOpenTab?.("arena")} />

          {/* ── Get set up — progressive checklist; hides when dismissed or all done ── */}
          {!firstRun && !setupDismissed && setupSteps.some((s) => !s.done) && (
            <div className="hm-section">
              <div className="hm-sec-head">
                <h2><HIcon name="spark" size={15} color="#6EE7A0" />Get set up <span className="hm-count">{setupSteps.filter((s) => s.done).length}/{setupSteps.length}</span></h2>
                <button onClick={() => { try { localStorage.setItem("sc_setup_dismissed", "1"); } catch {} setSetupDismissed(true); }}>Dismiss</button>
              </div>
              <div className="hm-quests">
                {setupSteps.map((s, i) => (
                  <button
                    key={s.key}
                    type="button"
                    className={`hm-quest hm-setup${s.done ? " done" : ""}`}
                    onClick={() => { if (!s.done) s.go(); }}
                  >
                    <span className={`hm-setup-dot${s.done ? " done" : ""}`}>{s.done ? "✓" : i + 1}</span>
                    <span className="hm-q-info">
                      <span className="hm-q-name">{s.name}</span>
                      <span className="hm-q-meta">{s.sub}</span>
                    </span>
                    {!s.done && <span className="hm-q-claim">Go</span>}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* ── Jump back in ── */}
          {recents.length > 0 && (
            <div className="hm-section hm-sec-jump">
              <div className="hm-sec-head">
                <h2><HIcon name="clock" size={15} color="#9DB8E8" />Jump back in <span className="hm-count">{Math.min(recents.length, 6)}</span></h2>
                <button onClick={() => openResearchHub("library")}>History →</button>
              </div>
              <div className="hm-rail">
                {recents.slice(0, 6).map((d) => {
                  const isMcq = d.contentType === "mcq";
                  const mp = isMcq && d.resourceId ? mcqProgress[d.resourceId] : null;
                  const prog = !isMcq ? getPdfReadingProgress(d.fileUrl) : null;
                  const pct = isMcq ? (mp?.learnedPct ?? null) : (prog?.pct ?? null);
                  const gp = d.resourceId ? guidedProg[d.resourceId] : null;
                  const guideActive = !isMcq && gp && gp.total > 0 && gp.done < gp.total;
                  const left = isMcq
                    ? (mp ? `${mp.mastered || 0}/${mp.total || "?"} mastered · best ${mp.bestScore}/${mp.bestTotal}` : relTime(d.ts))
                    : (prog ? `Page ${prog.lastPage} of ${prog.numPages}` : `Opened ${relTime(d.ts)}`);
                  const gpPct = guideActive ? Math.round((gp.done / gp.total) * 100) : 0;
                  return (
                    <Fragment key={d.shareToken}>
                      <div className="hm-doc" onClick={() => onOpenResource?.(d.shareToken, prog?.lastPage)}>
                        <span className="hm-badge">{isMcq ? "Practice Questions" : d.subject || "Document"}</span>
                        <h3>{d.title}</h3>
                        <div className="hm-sub">{isMcq ? relTime(d.ts) : d.subject || relTime(d.ts)}</div>
                        {pct != null && <div className="hm-bar"><i style={{ width: `${pct}%` }} /></div>}
                        <div className="hm-meta">
                          <span>{left}</span>
                          <span>{pct != null ? `${pct}%` : ""}</span>
                        </div>
                      </div>
                      {guideActive && (
                        <button
                          className="hm-doc hm-doc-guided"
                          onClick={() => resumeGuided(d)}
                          disabled={preparingGuided === d.shareToken}
                        >
                          <span className="hm-badge">Guided study</span>
                          <h3>{gp.title || d.title}</h3>
                          <div className="hm-sub">Section {gp.done + 1} of {gp.total}</div>
                          <div className="hm-bar"><i style={{ width: `${gpPct}%` }} /></div>
                          <div className="hm-meta">
                            <span>{preparingGuided === d.shareToken ? "Preparing…" : "Continue"}</span>
                            <span className="hm-doc-go">{gpPct}% →</span>
                          </div>
                        </button>
                      )}
                    </Fragment>
                  );
                })}
              </div>
            </div>
          )}

          {/* ── Today's quests ── */}
          <div className="hm-section hm-sec-quests">
            <div className="hm-sec-head"><h2><HIcon name="target" size={15} color="#C0B2FF" />Today's quests <span className="hm-count">{questsDone}/{quests.length}</span></h2></div>
            <div className="hm-quests">
              {quests.map((q) => {
                const prog = save.questProgress?.[q.id] || 0;
                const claimed = (save.questClaimed || []).includes(q.id);
                const done = prog >= q.target;
                return (
                  <button
                    key={q.id}
                    className={`hm-quest${done && !claimed ? " ready" : ""}${claimed ? " claimed" : ""}`}
                    onClick={() => done && !claimed && handleClaimQuest(q.id)}
                    disabled={!done || claimed}
                  >
                    <span className="hm-q-ico">{q.ico}</span>
                    <span className="hm-q-info">
                      <span className="hm-q-name">{q.name}</span>
                      <span className="hm-q-bar"><i style={{ width: `${Math.min(100, (prog / q.target) * 100)}%` }} /></span>
                      <span className="hm-q-meta">{Math.min(prog, q.target)}/{q.target} · <HIcon name="gem" size={9} color="#6EC1FF" />{q.reward}</span>
                    </span>
                    {claimed
                      ? <HIcon name="check" size={14} color="#6EE7A0" />
                      : done ? <span className="hm-q-claim">Claim</span> : null}
                  </button>
                );
              })}
            </div>
          </div>

          {/* ── For you (hidden entirely when no community folders) ── */}
          {foldersLoaded && forYouFolders.length > 0 && (
          <div className="hm-section hm-sec-foryou">
            <div className="hm-sec-head">
              <h2>For you <span className="hm-count">{forYouFolders.length}</span></h2>
              <button onClick={() => openResearchHub("community")}>View all →</button>
            </div>
            <div className="hm-insight">
              <HIcon name="spark" size={13} />{insightText}
            </div>
              <div className="hm-rail">
                {forYouFolders.map((f) => {
                  const tint = tileTintStyle(f.name);
                  const r = reasonTag(f);
                  const saved = savedFolderIds.has(f.id);
                  return (
                    <div key={f.id} className="hm-folder" style={{ "--hm-accent": tint.color }} onClick={() => handleOpenFolder(f)}>
                      <div className="hm-f-head">
                        <div className="hm-f-ic" style={tint}><HIcon name="folder" size={15} /></div>
                        <div className="hm-f-name">
                          <h3>{f.name}</h3>
                          <span>{f.courseCode || (f.folderDepts?.[0]?.department?.name) || "Shared folder"}</span>
                        </div>
                        <span className="hm-f-count">{f._count?.resources || 0} files</span>
                      </div>
                      <div className="hm-f-line">
                        <span className="hm-f-comm"><HIcon name="users" size={9} />Community</span>
                        {f.owner?.username ? `@${f.owner.username}` : "Shared folder"}
                        {f.university?.name ? ` · ${f.university.name}` : ""}
                      </div>
                      <div className="hm-f-reason" style={{ color: r.color }}>
                        <HIcon name={r.icon} size={11} />{r.label}
                        <button
                          className={`hm-f-save${saved ? " saved" : ""}`}
                          onClick={(e) => handleSaveFolder(e, f)}
                          title={saved ? "Saved" : "Save to My Space"}
                        >
                          <HIcon name={saved ? "bookmarkFill" : "bookmark"} size={12} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
          </div>
          )}

          {/* ── Your library ── */}
          <div className="hm-section hm-sec-library">
            <div className="hm-sec-head"><h2>Your library</h2></div>
            <div className="hm-lib">
              <button className="hm-lib-card" onClick={() => openResearchHub("community")}>
                <div className="hm-lib-ic blue"><HIcon name="users" size={16} /></div>
                <h3>Community</h3>
                <p>{communityFolders.length} shared folders</p>
              </button>
              <button className="hm-lib-card" onClick={() => openResearchHub("space", "saved")}>
                <div className="hm-lib-ic amber"><HIcon name="folder" size={16} /></div>
                <h3>My Space</h3>
                <p>{resourceCounts.saved} saved · {resourceCounts.uploads} uploads</p>
              </button>
              <button className="hm-lib-card" onClick={() => window.dispatchEvent(new CustomEvent("sc-open-research-hub", { detail: { openUpload: true } }))}>
                <div className="hm-lib-ic green"><HIcon name="plus" size={16} /></div>
                <h3>Upload a PDF</h3>
                <p>Turn notes into practice</p>
              </button>
            </div>
          </div>

          {/* ── Study circle ── */}
          <div className="hm-section hm-sec-circle">
            <div className="hm-sec-head">
              <h2>Study circle {leaderboard.length > 0 && <span className="hm-count">{leaderboard.length}</span>}</h2>
              <button onClick={() => setOpenSheet("board")}>Leaderboard →</button>
            </div>
            <div className="hm-circ">
              {leagueRows ? (
                <>
                  <div className="hm-cs">
                    <span>
                      <b style={{ color: (TIER_META[leagueInfo.mine.tier] || TIER_META.bronze).color }}>
                        {(TIER_META[leagueInfo.mine.tier] || TIER_META.bronze).label} league
                      </b>
                      {" "}· {leagueRows.rows.length} scholar{leagueRows.rows.length === 1 ? "" : "s"} this week
                    </span>
                    {leagueRows.mine && <span>You: #{leagueRows.mine.rank}</span>}
                  </div>
                  <div className="hm-cs-sub">
                    {leagueDaysLeft()} day{leagueDaysLeft() === 1 ? "" : "s"} left · top {leagueInfo.zones?.promote || 5} promote, bottom {leagueInfo.zones?.demote || 5} drop
                    {leagueInfo.mine.promoted ? " · 🏆 promoted this week" : leagueInfo.mine.demoted ? " · demoted this week" : ""}
                  </div>
                  {leagueRows.shown.map((r) => (
                    <div key={r.userId || r.username} className={`hm-mrow${r.me ? " me" : ""}`}>
                      <span className="hm-rk">{r.rank}</span>
                      <AvatarMark avatar={r.avatar} name={r.username} size={34} premium={r.premium}
                        className="hm-av2" style={r.avatar ? {} : { background: r.me ? "#F5A623" : avColor(r.username), color: "#1B1A17" }} />
                      <div className="hm-mn">
                        {r.premium ? <PremName name={r.me ? "You" : r.username} /> : (r.me ? "You" : r.username)}
                        <div className="hm-mpb"><i style={{ width: `${leagueRows.max ? Math.max(3, Math.round((r.xp / leagueRows.max) * 100)) : 0}%` }} /></div>
                      </div>
                      <span className="hm-mc">{r.xp.toLocaleString()}<small>XP</small></span>
                    </div>
                  ))}
                  <div className="hm-cs-foot">Race resets Monday — full all-time board under Leaderboard →</div>
                </>
              ) : circleRows.length > 0 ? (
                <>
                  <div className="hm-cs">
                    <span><b>{leaderboard.length} scholar{leaderboard.length === 1 ? "" : "s"}</b> on the board</span>
                    {myRank.idx >= 0 && <span>You: #{myRank.idx + 1}</span>}
                  </div>
                  {circleShown.map((r) => (
                    <div key={r.userId || r.username} className={`hm-mrow${r.me ? " me" : ""}`}>
                      <span className="hm-rk">{r.rank}</span>
                      <AvatarMark avatar={r.avatar} name={r.username} size={34} premium={r.premium}
                        className="hm-av2" style={r.avatar ? {} : { background: r.me ? "#F5A623" : avColor(r.username), color: "#1B1A17" }} />
                      <div className="hm-mn">
                        {r.premium ? <PremName name={r.me ? "You" : r.username} /> : (r.me ? "You" : r.username)}
                        <div className="hm-mpb"><i style={{ width: `${circleMax ? Math.max(3, Math.round((r.xp / circleMax) * 100)) : 0}%` }} /></div>
                      </div>
                      <span className="hm-mc">{r.xp.toLocaleString()}<small>XP</small></span>
                    </div>
                  ))}
                  {circleRows.length > 5 && (
                    <button className="hm-showall" onClick={() => setCircleAll((v) => !v)}>
                      {circleAll ? "Show less" : `Show top ${Math.min(circleRows.length, 25)}`}
                    </button>
                  )}
                </>
              ) : (
                <div className="hm-circ-empty">
                  <h4>No leaderboard data yet</h4>
                  <p>Earn XP this week to claim the top spot.</p>
                  <button className="hm-invite" onClick={handleInvite}><HIcon name="users" size={13} />Invite friends</button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ── Sheets ── */}
      <ShopSheet open={openSheet === "shop"} onClose={() => setOpenSheet(null)} save={save} onBuyFreeze={handleBuyFreeze} onBuyItem={handleBuyItem} inventory={shopInv} />
      <BoardSheet open={openSheet === "board"} onClose={() => setOpenSheet(null)} entries={leaderboard} userName={userName || authUser?.username} myIdx={myRank.idx} onInvite={handleInvite} onViewAll={() => onOpenLeaderboard?.()} />
      <StatsSheet
        open={openSheet === "stats"} onClose={() => setOpenSheet(null)}
        fsrsStats={fsrsStats} save={save} fetchAnalytics={fetchAnalytics}
        onViewFull={() => { setOpenSheet(null); onOpenStats?.(); }}
      />
      <GoalSheet open={openSheet === "goal"} onClose={() => setOpenSheet(null)} dailyGoal={fsrsStats?.dailyGoal || 20} onSelect={handleSetGoal} />
      <StudyPlanSheet
        open={openSheet === "plan"} onClose={() => setOpenSheet(null)}
        folders={planFolders} prefs={plan.prefs} goal={fsrsStats?.dailyGoal || 20} focusKey={planFocus}
        onSetExam={plan.setExam} onSetGoal={handleGoalStep}
      />

      {/* ── Streak detail sheet (GameBar flame chip) ── */}
      <StreakSheet
        open={openSheet === "streak"}
        onClose={() => setOpenSheet(null)}
        streak={streak}
        longestStreak={fsrsStats?.longestStreak}
        freezes={fsrsStats?.freezes ?? save?.freezes}
        save={save}
        onBuyFreeze={handleBuyFreeze}
      />

      {/* ── Daily streak moment (once per day per user) ── */}
      <StreakMoment
        moment={moment}
        name={displayName}
        dueCount={dueCount}
        recentDoc={recents[0] || null}
        onClose={dismissMoment}
        onStartDaily={() => { setReviewOpts(null); setShowDailyReview(true); }}
        onOpenDoc={(shareToken) => onOpenResource?.(shareToken)}
        onOpenLibrary={() => openResearchHub("library")}
      />

      {toast && <div className="hm-toast">{toast}</div>}

      {/* ── Daily Review overlay ── */}
      {showDailyReview && (
        <div className="fixed inset-0 z-[9999] flex flex-col bg-hub-bg">
          <DailyReview
            initialFolder={reviewOpts?.folder || null}
            size={reviewOpts?.size || null}
            resources={reviewOpts?.resources || null}
            practice={!!reviewOpts?.practice}
            onBack={() => { setShowDailyReview(false); fetchFsrsStats(); refreshSave(); }}
            onComplete={() => { fetchFsrsStats(); refreshSave(); }}
          />
        </div>
      )}
    </div>
  );
}
