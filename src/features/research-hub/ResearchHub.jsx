import { useState, useEffect, useMemo, useRef, useCallback } from "react";

import { useNavigate } from "react-router-dom";
import { fetchWithAuth } from "../../lib/authToken.js";
import { createLiveRoom, getMaterialLives } from "../live-quiz/liveQuizApi.js";
import { LiveJoinSheet } from "../live-quiz/LiveJoinSheet.jsx";

import { listFolders, listCommunityFolders, createFolder, getFolder, deleteFolder as apiDeleteFolder, restoreFolder as apiRestoreFolder, purgeFolder as apiPurgeFolder, getRecycleBin, bookmarkFolder as apiBookmarkFolder, unbookmarkFolder as apiUnbookmarkFolder, updateFolder as apiUpdateFolder, updateFolderBookmark as apiUpdateFolderBookmark, archiveFolder as apiArchiveFolder, unarchiveFolder as apiUnarchiveFolder, getArchiveSuggestions, moveResource as apiMoveResource, batchResources as apiBatchResources, updateResource as apiUpdateResource, manageFolderSection } from "../../lib/foldersApi";
import { submitReport } from "../../lib/reportsApi.js";
import { eqFold, canonicalVocabulary } from "../../lib/researchUtils.js";
import { getMyProfile } from "../../lib/profileApi.js";
import { setUserDepartment } from "../../lib/departments.js";
import { haptics } from "../../lib/haptics";
import { usePullToRefresh } from "../../lib/usePullToRefresh";
import ResourceViewer from "../ResourceViewer";
import { useUserData } from "../../contexts/UserDataContext";
import { useUI } from "../../contexts/UIContext.jsx";
import { useOverlayBackClose } from "../../hooks/useOverlayBackClose.js";

import { categorizeResources } from "./lib/categorize.js";
import FolderDetailView from "./FolderDetailView";
import UploadSheet from "./UploadSheet";
import BookmarkSpacePicker from "./BookmarkSpacePicker";
import CreateFolderModal from "./CreateFolderModal";
import LibraryView from "./LibraryView.jsx";
import EmptyState from "./EmptyState.jsx";
import LoadingState from "./LoadingState.jsx";
import ErrorState from "./ErrorState.jsx";
import StreakSurvival from "../streak-survival/StreakSurvival.jsx";
import DeckView from "../streak-survival/DeckView.jsx";
import { normalizeQuestion, isRenderableQuestion } from "../streak-survival/fsrsBridge.js";
import ExamBuilder from "../exam/ExamBuilder.jsx";
import ExamHub from "../exam/ExamHub.jsx";
import McIcon from "./McIcon.jsx";
import CircleSheet from "./CircleSheet.jsx";
import CardActionSheet from "./CardActionSheet.jsx";
import ShareSheet from "./ShareSheet.jsx";
import ReportSheet from "./ReportSheet.jsx";
import ProfileSheet from "./ProfileSheet.jsx";
import RecycleBinSheet from "./RecycleBinSheet.jsx";
import CommunityFolderCard from "./CommunityFolderCard.jsx";
import PdfCard from "./PdfCard.jsx";
import { useMaterialGenerate, extractResourceText } from "./useMaterialGenerate.js";
import { canUse, canCustomiseMcq, usageRemaining, isFreeTier, survivalCooldownRemaining } from "../../lib/freeTier.js";
import GenerateMcqSheet from "./GenerateMcqSheet.jsx";
import { FREE_TIER_LIMITS } from "../../lib/constants.js";
import SummaryStreamOverlay from "../SummaryStreamOverlay.jsx";
import { getGuidedProgressIndex } from "../../lib/studyCache.js";
import "../../research-hub.css";

const CACHE_TTL = 5 * 60 * 1000;

const TYPE_SEGMENTS = [
  { value: "folders", label: "Decks" },
  { value: "pdf", label: "Documents" },
];

// Documents tab shows this many PDFs until "Show all" is tapped
const DOCS_PAGE = 24;

const communityEmptyStates = {
  pdf: { icon: "📕", title: "No documents found", message: "Try a different filter or search — shared materials appear here." },
  folders: { icon: "📁", title: "No shared folders yet", message: "When teachers create shared folders, they'll appear here for you to bookmark." },
};

const ownerDisplayName = (f) =>
  f.owner?.lecturerProfile?.fullName || f.owner?.userProfile?.fullName || f.owner?.username || "";

const folderMatchesSearch = (f, q) => {
  const hay = [f.name, f.courseCode].filter(Boolean).join(" ").toLowerCase();
  return hay.includes(q);
};

// Documents are hunted by course code above everything — "BCH 201" is the
// exam-season query — so the haystack covers it plus tags and description,
// not just title/subject.
const pdfMatchesSearch = (r, q) => {
  if (!q) return true;
  const needle = q.toLowerCase();
  const hay = [r.title, r.subject, r.courseCode, r.description, ...(r.tags || [])]
    .filter(Boolean).join(" ").toLowerCase();
  return hay.includes(needle);
};

const ownerMatchesSearch = (f, q) => {
  return (ownerDisplayName(f) || "").toLowerCase().includes(q);
};

export default function ResearchHub({ onBack, onStreakUpdate, onXpUpdate, activeSemester } = {}) {
  const { setLastActivity } = useUserData();
  const navigate = useNavigate();

  // Device/browser back leaves the hub (in-app tab mode); the standalone
  // /resources route keeps natural router history.
  useOverlayBackClose(onBack, { open: !!onBack });

  const [resources, setResources] = useState(() => {
    try {
      const raw = localStorage.getItem("sc_resources_list");
      if (raw) {
        const { data } = JSON.parse(raw);
        if (Array.isArray(data)) return data;
      }
    } catch {}
    return [];
  });
  const [resourcesLoading, setResourcesLoading] = useState(() => {
    try {
      const raw = localStorage.getItem("sc_resources_list");
      if (raw) {
        const { ts } = JSON.parse(raw);
        if (Date.now() - ts < CACHE_TTL) return false;
      }
    } catch {}
    return true;
  });
  const [resourcesError, setResourcesError] = useState(null);
  const [resourcesCursor, setResourcesCursor] = useState(null);
  const [huntResults, setHuntResults] = useState(null); // server-driven hunt output — kept apart from browse resources so My Space never loses its materials
  const [resourcesHasMore, setResourcesHasMore] = useState(false);
  const [resourcesLoadingMore, setResourcesLoadingMore] = useState(false);
  const [search, setSearch] = useState("");
  const [librarySearch, setLibrarySearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInputRef = useRef(null);
  const [activeTab, setActiveTab] = useState("library");
  const [communityType, setCommunityType] = useState("folders"); // folders (decks) | pdf (documents)
  const [filterOpen, setFilterOpen] = useState(false);
  const activeQuery = activeTab === "library" ? librarySearch : search;
  const setActiveQuery = activeTab === "library" ? setLibrarySearch : setSearch;
  const [recycleItems, setRecycleItems] = useState([]);
  const [recycleBinBusyId, setRecycleBinBusyId] = useState(null);
  const [recycleBinOpen, setRecycleBinOpen] = useState(false);
  const [actionTarget, setActionTarget] = useState(null); // { id, name, kind, type, shareToken }
  const [shareTarget, setShareTarget] = useState(null); // { type, id, shareToken, title, meta, visibility }
  const [showReport, setShowReport] = useState(false);
  const [profileOwner, setProfileOwner] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null); // own space pending soft delete
  const [renameTarget, setRenameTarget] = useState(null); // file pending rename
  const [dueByFolder, setDueByFolder] = useState({});
  const [masteryByFolder, setMasteryByFolder] = useState({});
  const [folderMaterials, setFolderMaterials] = useState({});
  const [dueByResource, setDueByResource] = useState({});
  const [suggestions, setSuggestions] = useState([]);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestSel, setSuggestSel] = useState([]);
  const [moveTarget, setMoveTarget] = useState(null); // file pending move
  const [renameValue, setRenameValue] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [fileDeleteTarget, setFileDeleteTarget] = useState(null); // file pending delete
  const [toast, setToast] = useState(null); // { msg, icon, actLabel, actFn }
  const toastTimer = useRef(null);
  const [viewerToken, setViewerToken] = useState(null);
  const [generatedSummary, setGeneratedSummary] = useState(null);
  const { setMobileNavHidden } = useUI();
  const [bookmarkedIds, setBookmarkedIds] = useState(new Set());
  const [bookmarkFolderMap, setBookmarkFolderMap] = useState({});
  const [bookmarkBusyId, setBookmarkBusyId] = useState(null);
  const [showBookmarkPicker, setShowBookmarkPicker] = useState(false);
  const [bookmarkTarget, setBookmarkTarget] = useState(null);
  const [filters, setFilters] = useState({ university: "all", department: "all", level: "all", semester: "all", subject: "all" });
  const [communityTags, setCommunityTags] = useState([]); // active tag filters (OR semantics)
  const [userProfile, setUserProfile] = useState(() => {
    try {
      const raw = localStorage.getItem("sc_user_profile");
      if (raw) { const { data } = JSON.parse(raw); return data?.profile || null; }
    } catch {}
    return null;
  });
  const [fsrsStats, setFsrsStats] = useState(() => {
    try {
      const raw = localStorage.getItem("sc_fsrs_stats");
      if (raw) { const { data } = JSON.parse(raw); return data; }
    } catch {}
    return null;
  });

  const [viewerInitialPage, setViewerInitialPage] = useState(null);

  const [showUploadWizard, setShowUploadWizard] = useState(false);
  const [wizardPresetFolderId, setWizardPresetFolderId] = useState(null);
  const [showFab, setShowFab] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");

  const [folders, setFolders] = useState(() => {
    try {
      const raw = localStorage.getItem("sc_folders");
      if (raw) { const { data } = JSON.parse(raw); return data || { own: [], shared: [], bookmarked: [] }; }
    } catch {}
    return { own: [], shared: [], bookmarked: [] };
  });
  const [folderBookmarkedIds, setFolderBookmarkedIds] = useState(() => {
    try {
      const raw = localStorage.getItem("sc_folders");
      if (raw) { const { data } = JSON.parse(raw); return new Set((data?.bookmarked || []).map((f) => f.id)); }
    } catch {}
    return new Set();
  });
  const [folderBookmarkBusyId, setFolderBookmarkBusyId] = useState(null);
  const [communityFolders, setCommunityFolders] = useState(() => {
    try {
      const raw = localStorage.getItem("sc_community_folders");
      if (raw) { const { data } = JSON.parse(raw); if (Array.isArray(data)) return data; }
    } catch {}
    return [];
  });
  const [activeFolder, setActiveFolder] = useState(null);
  const [folderDetail, setFolderDetail] = useState(null);
  const [folderLoading, setFolderLoading] = useState(false);
  const [folderDeleted, setFolderDeleted] = useState(false);
  const [showCreateFolder, setShowCreateFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [newFolderCourseCode, setNewFolderCourseCode] = useState("");
  const [newFolderVisibility, setNewFolderVisibility] = useState("link");
  const [newFolderLevel, setNewFolderLevel] = useState("");
  const [newFolderSemester, setNewFolderSemester] = useState("");
  const [newFolderDeptIds, setNewFolderDeptIds] = useState([]);
  const [userDept, setUserDept] = useState(null);
  const [activeFolderTab, setActiveFolderTab] = useState("materials");
  const [mcqProgress, setMcqProgress] = useState(() => {
    try {
      const raw = localStorage.getItem("sc_mcq_progress");
      if (raw) { const { data } = JSON.parse(raw); return data || {}; }
    } catch {}
    return {};
  });
  const [guidedProgress, setGuidedProgress] = useState(() => {
    try {
      const raw = localStorage.getItem("sc_guided_progress_index");
      if (raw) return JSON.parse(raw) || {};
    } catch {}
    return {};
  });
  const [sessionMode, setSessionMode] = useState(null); // { type: 'spaced'|'adaptive'|'exam'|'folder', subject, resourceIds, folder, mcqResources }

  // Hide the bottom nav while an immersive view is open (resource viewer,
  // session runners, open folder). They render inside #root, whose fixed
  // children lose z-order to the body-level nav on iOS — so we unmount the
  // nav instead.
  useEffect(() => {
    setMobileNavHidden(Boolean(viewerToken || sessionMode || activeFolder));
    return () => setMobileNavHidden(false);
  }, [viewerToken, sessionMode, activeFolder]); // eslint-disable-line react-hooks/exhaustive-deps

  const { generatingId, genProgress, genError: materialGenError, genErrorId: materialGenErrorId, streamText, streamTitle, streamDone, draftRows, draftTitle, draftDone, generate: generateFromMaterial, analyze: analyzeMaterial, retry: retryMaterialGenerate, cancel: cancelMaterialGenerate, closeStream, closeDraft, clearError: clearMaterialGenError } = useMaterialGenerate();
  // Streaming Practice Questions deck: saved resource + active preview run
  const [savedMcqDeck, setSavedMcqDeck] = useState(null);
  const [genSheetTarget, setGenSheetTarget] = useState(null); // material awaiting Auto/Customise choice
  const [previewRun, setPreviewRun] = useState(null); // { title, rows }

  useEffect(() => {
    fetchResources();
    fetchFsrsStats();
    fetchFsrsAnalytics();
    fetchFolders();
    fetchFsrsFolders();
    fetchSuggestions();
    fetchCommunityFolders();
    fetchBookmarks();
    fetchMcqProgress();
    fetchGuidedProgress();
    fetchUserProfile();
  }, []);

  // Per-space due counts + material ids for "Review now" (My Space only).
  const fetchFsrsFolders = async () => {
    try {
      const res = await fetch(API_BASE + "/api/resources/fsrs/folders", { headers: getAuthHeaders() });
      if (!res.ok) return;
      const data = await res.json();
      const due = {}; const mats = {}; const mastery = {}; const dueRes = {};
      for (const f of data.folders || []) {
        if (!f.folderId) continue;
        due[f.folderId] = f.due || 0;
        mats[f.folderId] = (f.materials || []).map((m) => m.id).filter(Boolean);
        mastery[f.folderId] = { mastered: f.mastered || 0, total: f.total || 0, learning: f.learning || 0 };
        // Per-material due counts — powers the "N due" badges on file cards
        // inside the folder, so the folder-level number resolves into the
        // actual files that need practice.
        for (const m of f.materials || []) {
          if (m.due > 0) {
            // Badge matching keys by the source document (what the user sees
            // as a file card) AND the practiced resource itself — decks and
            // variants both covered either way.
            if (m.id) dueRes[m.id] = (dueRes[m.id] || 0) + m.due;
            if (m.srcId) dueRes[m.srcId] = (dueRes[m.srcId] || 0) + m.due;
          }
        }
      }
      setDueByFolder(due);
      setFolderMaterials(mats);
      setMasteryByFolder(mastery);
      setDueByResource(dueRes);
    } catch {}
  };

  const fetchSuggestions = async () => {
    try {
      const until = Number(localStorage.getItem("sc_arch_sugg_until") || 0);
      if (until > Date.now()) return;
    } catch {}
    try {
      const data = await getArchiveSuggestions();
      setSuggestions(data?.suggestions || []);
    } catch {}
  };

  const fetchUserProfile = async () => {
    const cacheKey = "sc_user_profile";
    try {
      const raw = localStorage.getItem(cacheKey);
      if (raw) {
        const { data, ts } = JSON.parse(raw);
        if (Date.now() - ts < CACHE_TTL) {
          if (data?.profile) setUserProfile(data.profile);
          if (data?.userDept) setUserDept(data.userDept);
        }
      }
    } catch {}
    try {
      const data = await getMyProfile();
      if (data?.profile) setUserProfile(data.profile);
      if (data?.userDept) setUserDept(data.userDept);
      try { localStorage.setItem(cacheKey, JSON.stringify({ data, ts: Date.now() })); } catch {}
    } catch {}
  };

  const refreshAll = useCallback(async () => {
    haptics.medium();
    await Promise.all([
      fetchResources(),
      fetchFsrsStats(),
      fetchFsrsAnalytics(),
      fetchFolders(),
      fetchCommunityFolders(),
      fetchBookmarks(),
      fetchMcqProgress(),
      fetchGuidedProgress(),
    ]);
  }, []);

  const ptr = usePullToRefresh(refreshAll);

  // App-feel chrome: large title collapses on scroll, the sticky bar tightens,
  // and the FAB shrinks while scrolling (Material speed-dial behavior).
  const [scrolled, setScrolled] = useState(false);
  const [fabMini, setFabMini] = useState(false);
  useEffect(() => {
    let idle;
    const onScroll = (e) => {
      const y = e.target === document
        ? (document.documentElement.scrollTop || document.body.scrollTop)
        : e.target.scrollTop;
      setScrolled(y > 24);
      setFabMini(true);
      clearTimeout(idle);
      idle = setTimeout(() => setFabMini(false), 160);
    };
    // capture: true catches inner scroll containers too, not just window
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => { window.removeEventListener("scroll", onScroll, { capture: true }); clearTimeout(idle); };
  }, []);

  useEffect(() => {
    const handler = (e) => {
      const tab = e.detail?.tab;
      if (tab === "space" || tab === "fsrs" || tab === "progress") {
        setActiveTab("library");
      } else if (tab === "department") {
        setActiveTab("community");
      } else if (tab) {
        setActiveTab(tab);
      }
      if (e.detail?.folderId) {
        setTimeout(() => openFolder(e.detail.folderId), 300);
      }
      if (e.detail?.openUpload) {
        setTimeout(() => openUpload(), 300);
      }
      if (e.detail?.openCreateFolder) {
        setTimeout(() => setShowCreateFolder(true), 300);
      }
    };
    window.addEventListener("sc-open-research-hub", handler);
    return () => window.removeEventListener("sc-open-research-hub", handler);
  }, []);

  useEffect(() => {
    if (window.__sc_pending_hub_tab) {
      const { tab, openUpload, openCreateFolder, folderId } = window.__sc_pending_hub_tab;
      if (tab === "space" || tab === "fsrs" || tab === "progress") {
        setActiveTab("library");
      } else if (tab === "department") {
        setActiveTab("community");
      } else if (tab) {
        setActiveTab(tab);
      }
      if (folderId) {
        setTimeout(() => openFolder(folderId), 300);
      }
      if (openUpload) {
        setTimeout(() => openUpload(), 300);
      }
      if (openCreateFolder) {
        setTimeout(() => setShowCreateFolder(true), 300);
      }
      window.__sc_pending_hub_tab = null;
    }
  }, []);

  useEffect(() => {
    if (activeTab === "library" || activeTab === "community") {
      fetchBookmarks();
    }
    if (activeTab === "community") {
      fetchCommunityFolders();
    }
  }, [activeTab]);

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  const getAuthHeaders = () => {
    try {
      const authData = JSON.parse(localStorage.getItem("scholars-circle-auth") || "{}");
      return authData.authToken ? { Authorization: `Bearer ${authData.authToken}` } : {};
    } catch {
      return {};
    }
  };

  // Server-driven hunting params — at catalog scale, the document being
  // hunted usually sits outside the browse window, so search/filters/tags
  // must query the server rather than filter what's loaded.
  const buildHuntParams = () => {
    const params = new URLSearchParams();
    if (search) params.set("search", search);
    for (const k of ["university", "department", "level", "semester", "subject"]) {
      if (filters[k] && filters[k] !== "all") params.set(k, filters[k]);
    }
    if (communityTags.length > 0) params.set("tags", communityTags.join(","));
    return params;
  };
  const huntActive = () =>
    !!(search || communityTags.length > 0 || ["university", "department", "level", "semester", "subject"].some((k) => filters[k] && filters[k] !== "all"));

  const fetchResources = async () => {
    setResourcesError(null);
    const cacheKey = "sc_resources_list";

    if (huntActive()) {
      setResourcesLoading(true);
      // Sequence guard — rapid filter changes race; a slow earlier response
      // must not clobber a newer one.
      const seq = ++huntSeqRef.current;
      try {
        const params = buildHuntParams();
        params.set("take", "150");
        const response = await fetch(`${API_BASE}/api/resources?${params}`, { headers: getAuthHeaders() });
        if (seq !== huntSeqRef.current) return; // a newer hunt is in flight
        if (response.ok) {
          const data = await response.json();
          const items = Array.isArray(data) ? data : data.items || [];
          setHuntResults(items);
          setResourcesCursor(Array.isArray(data) ? null : data.nextCursor || null);
          setResourcesHasMore(!Array.isArray(data) && !!data.nextCursor);
        } else if (response.status === 401) {
          setResourcesError("Your session has expired. Please log in again.");
        } else {
          setResourcesError(`Failed to load materials (HTTP ${response.status}).`);
        }
      } catch (err) {
        console.error("Failed to fetch resources:", err);
        setResourcesError("Network error — could not reach the server. Check your connection and try again.");
      } finally {
        setResourcesLoading(false);
      }
      return;
    }

    // Browse mode — cache-first for instant revisits. The payload is
    // bounded by design: the user's school corpus fully (naturally small)
    // plus a newest-first window of the global stream.
    try {
      const raw = localStorage.getItem(cacheKey);
      if (raw) {
        const { data, ts } = JSON.parse(raw);
        if (Date.now() - ts < CACHE_TTL && Array.isArray(data) && data.length > 0) {
          setResources(data);
          setResourcesLoading(false);
          return;
        }
      }
    } catch {}
    setResourcesLoading(true);
    try {
      const [uniRes, globalRes, mineRes] = await Promise.all([
        fetch(`${API_BASE}/api/resources?feed=uni`, { headers: getAuthHeaders() }),
        fetch(`${API_BASE}/api/resources?feed=global&take=120`, { headers: getAuthHeaders() }),
        // Own uploads are My Space content regardless of school tagging —
        // the feeds can't guarantee them, so they load as their own
        // (naturally bounded) stream.
        fetch(`${API_BASE}/api/resources?mine=1`, { headers: getAuthHeaders() }),
      ]);
      if (uniRes.ok && globalRes.ok) {
        const uniData = await uniRes.json();
        const globalData = await globalRes.json();
        const mineData = mineRes.ok ? await mineRes.json() : [];
        const merged = [
          ...(Array.isArray(mineData) ? mineData : []),
          ...(Array.isArray(uniData) ? uniData : []),
          ...(globalData.items || []),
        ];
        // Feeds can overlap for school-less or cross-school own docs — dedupe by id.
        const seen = new Set();
        const data = merged.filter((r) => {
          if (!r || !r.id || seen.has(r.id)) return false;
          seen.add(r.id);
          return true;
        });
        setResources(data);
        setResourcesCursor(globalData.nextCursor || null);
        setResourcesHasMore(!!globalData.nextCursor);
        if (data.length > 0) {
          try { localStorage.setItem(cacheKey, JSON.stringify({ data, ts: Date.now() })); } catch {}
        } else {
          try { localStorage.removeItem(cacheKey); } catch {}
        }
      } else if (uniRes.status === 401 || globalRes.status === 401) {
        setResourcesError("Your session has expired. Please log in again.");
      } else {
        setResourcesError("Failed to load materials — please try again.");
      }
    } catch (err) {
      console.error("Failed to fetch resources:", err);
      setResourcesError("Network error — could not reach the server. Check your connection and try again.");
    } finally {
      setResourcesLoading(false);
    }
  };

  // Continue the stream — hunting continues its filtered cursor, browse the
  // global newest-first window. Appends rather than replacing.
  const loadMoreResources = async () => {
    if (!resourcesHasMore || !resourcesCursor || resourcesLoadingMore) return;
    setResourcesLoadingMore(true);
    try {
      let url;
      if (huntActive()) {
        const params = buildHuntParams();
        params.set("take", "150");
        params.set("cursor", resourcesCursor);
        url = `${API_BASE}/api/resources?${params}`;
      } else {
        url = `${API_BASE}/api/resources?feed=global&take=120&cursor=${encodeURIComponent(resourcesCursor)}`;
      }
      const response = await fetch(url, { headers: getAuthHeaders() });
      if (response.ok) {
        const data = await response.json();
        const items = Array.isArray(data) ? data : data.items || [];
        const append = (prev) => {
          const seen = new Set(prev.map((r) => r.id));
          return [...prev, ...items.filter((r) => r && r.id && !seen.has(r.id))];
        };
        if (huntActive()) setHuntResults((prev) => append(prev || []));
        else setResources((prev) => append(prev));
        setResourcesCursor(Array.isArray(data) ? null : data.nextCursor || null);
        setResourcesHasMore(!Array.isArray(data) && !!data.nextCursor);
      }
    } catch (err) {
      console.error("Failed to load more resources:", err);
    } finally {
      setResourcesLoadingMore(false);
    }
  };

  // Hunting inputs refetch server-side — search debounced for typing,
  // pills/tags near-instant. The first run is skipped because the mount
  // effect owns the initial load.
  const huntMountedRef = useRef(false);
  const huntSeqRef = useRef(0);
  useEffect(() => {
    if (!huntMountedRef.current) { huntMountedRef.current = true; return; }
    if (!huntActive()) {
      // Hunt cleared — browse data was never clobbered, just drop the stale
      // results so the community feed reads the windowed stream again.
      setHuntResults(null);
      return;
    }
    const t = setTimeout(() => fetchResources(), search ? 350 : 60);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, filters, communityTags]);

  const loadCached = (key) => {
    try {
      const raw = localStorage.getItem(key);
      if (raw) {
        const { data, ts } = JSON.parse(raw);
        if (Date.now() - ts < CACHE_TTL) return data;
      }
    } catch {}
    return null;
  };

  const saveCached = (key, data) => {
    try { localStorage.setItem(key, JSON.stringify({ data, ts: Date.now() })); } catch {}
  };

  const fetchBookmarks = async () => {
    const cacheKey = "sc_bookmarks";
    const cached = loadCached(cacheKey);
    if (cached) {
      setBookmarkedIds(new Set(cached.map((r) => r.id)));
      const folderMap = {};
      for (const r of cached) {
        if (r.bookmarkFolderId) folderMap[r.id] = r.bookmarkFolderId;
      }
      setBookmarkFolderMap(folderMap);
    }
    try {
      const res = await fetch(`${API_BASE}/api/resources/bookmarks`, { headers: getAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        setBookmarkedIds(new Set(data.map((r) => r.id)));
        const folderMap = {};
        for (const r of data) {
          if (r.bookmarkFolderId) folderMap[r.id] = r.bookmarkFolderId;
        }
        setBookmarkFolderMap(folderMap);
        saveCached(cacheKey, data);
        // Bookmarked materials are My Space content — merge any the feeds
        // missed (windowed streams only carry the newest global slice, and
        // private saved exams never list publicly at all).
        setResources((prev) => {
          const have = new Set(prev.map((r) => r.id));
          const missing = data.filter((r) => !have.has(r.id));
          return missing.length ? [...missing, ...prev] : prev;
        });
      }
    } catch {}
  };

  const fetchFsrsStats = async () => {
    const cacheKey = "sc_fsrs_stats";
    const cached = loadCached(cacheKey);
    if (cached) setFsrsStats(cached);
    try {
      const res = await fetch(`${API_BASE}/api/resources/fsrs/stats`, { headers: getAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        setFsrsStats(data);
        saveCached(cacheKey, data);
      }
    } catch {}
  };

  // Warms the sc_fsrs_analytics cache for Home/RetentionDashboard
  const fetchFsrsAnalytics = async () => {
    const cacheKey = "sc_fsrs_analytics";
    try {
      const res = await fetch(`${API_BASE}/api/resources/fsrs/analytics?days=30`, { headers: getAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        saveCached(cacheKey, data);
      }
    } catch {}
  };

  const fetchFolders = async () => {
    const cacheKey = "sc_folders";
    const cached = loadCached(cacheKey);
    if (cached) {
      setFolders(cached);
      setFolderBookmarkedIds(new Set((cached.bookmarked || []).map((f) => f.id)));
    }
    try {
      const data = await listFolders();
      setFolders(data);
      const bmIds = new Set((data.bookmarked || []).map((f) => f.id));
      setFolderBookmarkedIds(bmIds);
      saveCached(cacheKey, data);
    } catch {}
  };

  const fetchCommunityFolders = async (searchTerm) => {
    const cacheKey = "sc_community_folders";
    if (!searchTerm) {
      const cached = loadCached(cacheKey);
      if (cached) setCommunityFolders(cached);
    }
    try {
      const data = await listCommunityFolders(searchTerm);
      setCommunityFolders(data);
      if (!searchTerm) saveCached(cacheKey, data);
    } catch {}
  };

  const fetchGuidedProgress = async () => {
    setGuidedProgress(await getGuidedProgressIndex());
  };

  const fetchMcqProgress = async () => {
    const cacheKey = "sc_mcq_progress";
    const cached = loadCached(cacheKey);
    if (cached) setMcqProgress(cached);
    try {
      const res = await fetch(`${API_BASE}/api/resources/my-mcq-progress`, { headers: getAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        setMcqProgress(data);
        saveCached(cacheKey, data);
      }
    } catch {}
  };

  const fetchFolderDetail = async (folderId) => {
    setFolderLoading(true);
    try {
      setFolderDetail(await getFolder(folderId));
      setFolderDeleted(false);
    } catch (e) {
      if (e?.deleted) setFolderDeleted(true);
      else showToast("Failed to load folder");
    } finally {
      setFolderLoading(false);
    }
  };

  // Set a course code on the open folder — owners edit the folder itself;
  // non-owners get a personal code on their bookmark (auto-bookmarking first
  // if they haven't saved the space yet).
  const handleSetFolderCourseCode = async (code) => {
    if (!folderDetail) return;
    if (folderIsOwner) {
      await apiUpdateFolder(folderDetail.id, { courseCode: code });
    } else {
      if (!folderBookmarkedIds.has(folderDetail.id)) {
        const res = await apiBookmarkFolder(folderDetail.id);
        setFolderBookmarkedIds((prev) => new Set(prev).add(folderDetail.id));
        if (res?.skeletonCloned > 0) showToast("Roadmap included — check the Topics tab");
      }
      await apiUpdateFolderBookmark(folderDetail.id, code);
    }
    await fetchFolderDetail(folderDetail.id);
  };

  const showToast = (message, opts = {}) => {
    setToast({ msg: message, icon: opts.icon || "check", actLabel: opts.actLabel || null, actFn: opts.actFn || null });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), opts.actLabel ? 4500 : 2400);
  };

  // Premium-only features (exam simulator, voice tutor post-trial)
  const guardPremiumFeature = useCallback((feature) => {
    if (canUse(feature)) return true;
    showToast("This is a Premium feature — upgrade to unlock it", { icon: "lock", actLabel: "Upgrade", actFn: () => window.dispatchEvent(new CustomEvent("sc-open-premium")) });
    return false;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Survival/practice cooldown — blocks new sessions while hearts recover
  const guardSurvivalCooldown = useCallback(() => {
    const ms = survivalCooldownRemaining();
    if (ms <= 0) return true;
    const mins = Math.ceil(ms / 60000);
    showToast(`Out of hearts — practice resumes in ${mins} min`, { icon: "heart", actLabel: "Upgrade", actFn: () => window.dispatchEvent(new CustomEvent("sc-open-premium")) });
    return false;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const dismissToast = useCallback(() => {
    clearTimeout(toastTimer.current);
    setToast(null);
  }, []);

  const runToastAction = useCallback(() => {
    const fn = toast?.actFn;
    dismissToast();
    if (fn) fn();
  }, [toast, dismissToast]);

  const handleCreateFolder = async () => {
    if (!newFolderName.trim()) { showToast("Folder name required"); return; }
    haptics.medium();
    if (newFolderVisibility === "shared" && newFolderDeptIds.length === 0) {
      showToast("Please select a department to share with");
      return;
    }
    try {
      // If user had no department and selected one, persist it
      if (newFolderVisibility === "shared" && !userDept?.departmentId && newFolderDeptIds.length > 0) {
        const yearLevel = newFolderLevel ? parseInt(newFolderLevel) : 1;
        const safeYearLevel = isNaN(yearLevel) ? 1 : yearLevel;
        const semester = newFolderSemester || null;
        try {
          await setUserDepartment(newFolderDeptIds[0], safeYearLevel, semester, userProfile?.universityId || null);
          fetchUserProfile();
        } catch {}
      }

      const data = await createFolder({
        name: newFolderName.trim(),
        courseCode: newFolderCourseCode.trim() || null,
        visibility: newFolderVisibility,
        level: newFolderLevel || null,
        semester: newFolderSemester || null,
        universityId: userProfile?.universityId || null,
        departmentIds: newFolderVisibility === "shared" ? newFolderDeptIds : undefined,
      });
      setFolders((prev) => ({ ...prev, own: [data, ...(prev.own || [])] }));
      setShowCreateFolder(false);
      setNewFolderName(""); setNewFolderCourseCode(""); setNewFolderVisibility("private");
      setNewFolderLevel(""); setNewFolderSemester("");
      setNewFolderDeptIds([]);
      showToast("Folder created ✓");
    } catch (err) {
      showToast(err.message || "Failed to create folder");
    }
  };

  const handleDeleteFolder = async (folderId) => {
    if (!confirm("Move this folder to the Recycle Bin? You can restore it for 30 days.")) return;
    try {
      await apiDeleteFolder(folderId);
      setFolders((prev) => ({ ...prev, own: (prev.own || []).filter((f) => f.id !== folderId) }));
      if (activeFolder === folderId) { setActiveFolder(null); setFolderDetail(null); }
      fetchRecycleBinData();
      showToast("Folder moved to the Recycle Bin", { icon: "trash" });
    } catch {
      showToast("Failed to delete folder");
    }
  };

  // ── Recycle bin (30-day soft delete) ──────────────────────────────────
  const fetchRecycleBinData = useCallback(async () => {
    try {
      const items = await getRecycleBin();
      setRecycleItems(Array.isArray(items) ? items : []);
    } catch {}
  }, []);

  useEffect(() => {
    fetchRecycleBinData();
  }, [fetchRecycleBinData]);

  const openRecycleBin = useCallback(() => {
    fetchRecycleBinData();
    setRecycleBinOpen(true);
  }, [fetchRecycleBinData]);

  const openProfile = useCallback((owner) => {
    haptics.light();
    setProfileOwner(owner);
  }, []);

  const requestSpaceDelete = useCallback((folder) => {
    haptics.medium();
    setDeleteTarget(folder);
  }, []);

  const confirmSpaceDelete = async () => {
    const folder = deleteTarget;
    setDeleteTarget(null);
    if (!folder) return;
    try {
      await apiDeleteFolder(folder.id);
      setFolders((prev) => ({ ...prev, own: (prev.own || []).filter((f) => f.id !== folder.id) }));
      fetchRecycleBinData();
      fetchFsrsFolders();
      fetchFsrsStats();
      showToast(`"${folder.name}" moved to bin`, {
        icon: "trash",
        actLabel: "Undo",
        actFn: async () => {
          try {
            await apiRestoreFolder(folder.id);
            setFolders((prev) => ({ ...prev, own: [folder, ...(prev.own || [])] }));
            fetchRecycleBinData();
            fetchFsrsFolders();
            fetchFsrsStats();
          } catch {
            showToast("Failed to restore folder");
          }
        },
      });
    } catch (err) {
      showToast(err.message || "Failed to delete folder");
    }
  };

  // ── Archive / rename / review / move for spaces ──────────────────────
  const setSpaceArchived = async (folder, archived, undoable = true) => {
    setFolders((prev) => {
      const cur = prev.archivedIds || [];
      return { ...prev, archivedIds: archived ? [...new Set([...cur, folder.id])] : cur.filter((i) => i !== folder.id) };
    });
    setSuggestions((prev) => prev.filter((x) => x.id !== folder.id));
    try {
      await (archived ? apiArchiveFolder(folder.id) : apiUnarchiveFolder(folder.id));
      showToast(archived ? '"' + folder.name + '" archived' : '"' + folder.name + '" unarchived', {
        icon: "check",
        ...(undoable ? { actLabel: "Undo", actFn: () => setSpaceArchived(folder, !archived, false) } : {}),
      });
      fetchFolders();
      fetchFsrsFolders();
      fetchFsrsStats();
    } catch (err) {
      setFolders((prev) => {
        const cur = prev.archivedIds || [];
        return { ...prev, archivedIds: archived ? cur.filter((i) => i !== folder.id) : [...new Set([...cur, folder.id])] };
      });
      showToast(err.message || "Couldn't update archive");
    }
  };

  const renameSpace = async (folder, name) => {
    try {
      const updated = await apiUpdateFolder(folder.id, { name });
      setFolders((prev) => ({ ...prev, own: (prev.own || []).map((f) => f.id === folder.id ? { ...f, name: updated?.name || name } : f) }));
      showToast("Space renamed", { icon: "check" });
      return true;
    } catch (err) {
      showToast(err.message || "Failed to rename space");
      return false;
    }
  };

  const reviewSpace = (folder) => {
    const ids = folderMaterials[folder.id];
    if (!ids?.length) { showToast("No review cards in this space yet"); return; }
    startSpacedReview(null, ids);
  };

  const archiveSuggested = async () => {
    const picked = suggestions.filter((x) => suggestSel.includes(x.id));
    setSuggestOpen(false);
    for (const f of picked) await setSpaceArchived({ id: f.id, name: f.name }, true, false);
    if (picked.length) showToast("Archived " + picked.length + " space" + (picked.length === 1 ? "" : "s"), { icon: "check" });
  };

  const dismissSuggestions = () => {
    try { localStorage.setItem("sc_arch_sugg_until", String(Date.now() + 7 * 86400000)); } catch {}
    setSuggestions([]);
    setSuggestOpen(false);
  };

  const confirmMove = async (folderId) => {
    const file = moveTarget;
    setMoveTarget(null);
    if (!file) return;
    const refresh = () => {
      if (activeFolder) fetchFolderDetail(activeFolder);
      fetchResources();
      fetchFolders();
      fetchFsrsFolders();
      fetchFsrsStats();
    };
    // Batch move — one server round trip for the whole selection
    if (file.batch) {
      try {
        const res = await apiBatchResources(file.ids, "move", folderId);
        showToast(
          res.skipped > 0
            ? `Moved ${res.done} — ${res.skipped} skipped (not yours)`
            : `Moved ${res.done} file${res.done === 1 ? "" : "s"} ✓`,
          { icon: "check" }
        );
        refresh();
      } catch (err) {
        showToast(err.message || "Failed to move materials");
      }
      return;
    }
    try {
      await apiMoveResource(file.id, folderId);
      showToast(folderId ? "Moved to space" : "Moved out of space", { icon: "check" });
      refresh();
    } catch (err) {
      showToast(err.message || "Failed to move material");
    }
  };

  // Save tags onto one or many files — small N, client loop is fine
  const handleSaveTags = async (files, tags) => {
    try {
      await Promise.all(files.map((f) => apiUpdateResource(f.id, { tags })));
      showToast(files.length === 1 ? "Tags saved ✓" : `Tags saved on ${files.length} files ✓`, { icon: "check" });
      // Update in place so the chips/filter row react immediately
      const ids = new Set(files.map((f) => f.id));
      setResources((prev) => prev.map((r) => (ids.has(r.id) ? { ...r, tags } : r)));
      if (activeFolder) fetchFolderDetail(activeFolder);
    } catch (err) {
      showToast(err.message || "Failed to save tags");
    }
  };

  // Move files into a named section inside the active folder. New section
  // names append to the folder's sectionOrder so ordering survives reloads.
  const handleMoveToSection = async (files, section) => {
    if (!activeFolder || !files?.length) return;
    try {
      const res = await apiBatchResources(files.map((f) => f.id), "section", null, { section });
      if (section && !(folderDetail?.sectionOrder || []).includes(section)) {
        await apiUpdateFolder(activeFolder, { sectionOrder: [...(folderDetail?.sectionOrder || []), section] }).catch(() => {});
      }
      showToast(
        res.skipped > 0
          ? `Sectioned ${res.done} — ${res.skipped} skipped (not yours)`
          : section ? `Moved to "${section}" ✓` : "Moved to Unsorted ✓",
        { icon: "check" }
      );
      if (activeFolder) fetchFolderDetail(activeFolder);
    } catch (err) {
      showToast(err.message || "Failed to move files");
    }
  };

  const handleRenameSection = async (from, to) => {
    if (!activeFolder) return;
    try {
      await manageFolderSection(activeFolder, { action: "rename", from, to });
      showToast(`Section renamed to "${to}" ✓`, { icon: "check" });
      if (activeFolder) fetchFolderDetail(activeFolder);
    } catch (err) {
      showToast(err.message || "Failed to rename section");
    }
  };

  // Deleting a section never destroys files — they fall back to Unsorted.
  const handleDeleteSection = async (name) => {
    if (!activeFolder) return;
    try {
      await manageFolderSection(activeFolder, { action: "delete", from: name });
      showToast(`"${name}" removed — files are in Unsorted`, { icon: "check" });
      if (activeFolder) fetchFolderDetail(activeFolder);
    } catch (err) {
      showToast(err.message || "Failed to delete section");
    }
  };

  // Batch delete from selection mode — same single-round-trip endpoint
  const handleBatchDelete = async (ids) => {
    try {
      const res = await apiBatchResources(ids, "delete");
      showToast(
        res.skipped > 0
          ? `Deleted ${res.done} — ${res.skipped} skipped (not yours)`
          : `Deleted ${res.done} file${res.done === 1 ? "" : "s"}`,
        { icon: "trash" }
      );
      if (activeFolder) fetchFolderDetail(activeFolder);
      fetchResources();
      fetchFsrsFolders();
      fetchFsrsStats();
    } catch (err) {
      showToast(err.message || "Failed to delete materials");
    }
  };

  const handleRestoreTrash = async (item) => {
    setRecycleBinBusyId(item.id);
    try {
      const restored = await apiRestoreFolder(item.id);
      setFolders((prev) => ({ ...prev, own: [restored, ...(prev.own || [])] }));
      fetchFsrsFolders();
      fetchFsrsStats();
      setRecycleItems((prev) => prev.filter((t) => t.id !== item.id));
      showToast(`Restored "${item.name}"`, { icon: "check" });
    } catch {
      showToast("Failed to restore folder");
    } finally {
      setRecycleBinBusyId(null);
    }
  };

  const handlePurgeTrash = async (item) => {
    setRecycleBinBusyId(item.id);
    try {
      await apiPurgeFolder(item.id);
      setRecycleItems((prev) => prev.filter((t) => t.id !== item.id));
      showToast("Deleted forever", { icon: "trash" });
    } catch {
      showToast("Failed to delete folder");
    } finally {
      setRecycleBinBusyId(null);
    }
  };

  // ── Card actions (⋮): share / copy link / report ─────────────────────
  const openCardActions = useCallback((item) => {
    const isFolder = item.visibility != null;
    const uid = getCurrentUserId();
    setActionTarget({
      id: item.id,
      name: isFolder ? item.name : item.title,
      kind: isFolder ? "Folder" : "PDF document",
      type: isFolder ? "folder" : "resource",
      shareToken: item.shareToken,
      // Carry through what the ShareSheet needs — community cards share
      // other people's items, so ownership/visibility can't be assumed.
      visibility: item.visibility,
      contentType: item.contentType,
      linkShared: item.linkShared,
      isOwner: !!(uid && String(isFolder ? item.ownerId : item.uploadedBy) === uid),
    });
  }, []);

  const handleActionShare = async () => {
    const t = actionTarget;
    setActionTarget(null);
    if (!t) return;
    setShareTarget({
      type: t.type === "folder" ? "folder" : "resource",
      id: t.id,
      shareToken: t.shareToken,
      title: t.name,
      meta: t.kind,
      contentType: t.contentType,
      linkShared: t.linkShared,
      visibility: t.visibility,
      isOwner: t.isOwner,
    });
  };

  const handleActionReport = () => {
    if (!actionTarget) return;
    setShowReport(true);
  };

  const handleReportSubmit = async ({ target, reason, note }) => {
    try {
      await submitReport({ targetType: target.type, targetId: target.id, reason, note });
      setActionTarget(null);
      setShowReport(false);
      showToast("Report received — our team will review it. Thank you!", { icon: "check" });
    } catch (err) {
      showToast(err.message || "Failed to submit report");
      throw err;
    }
  };

  const handleShareFolder = (folder) => {
    if (!folder) return;
    const uid = getCurrentUserId();
    setShareTarget({
      type: "folder",
      id: folder.id,
      shareToken: folder.shareToken || null,
      title: folder.name,
      meta: [folder.courseCode, folder.level, folder.semester].filter(Boolean).join(" · "),
      visibility: folder.visibility,
      isOwner: !!(uid && String(folder.ownerId) === uid),
    });
  };

  // Resource link toggle — keeps the resources list in sync with the sheet.
  const setResourceLinkShared = useCallback(async (id, linkShared) => {
    const res = await fetch(`${API_BASE}/api/resources/${id}`, {
      method: "PATCH",
      headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ linkShared }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || "Couldn't update link sharing");
    }
    setShareTarget((prev) => prev && prev.type === "resource" ? { ...prev, linkShared } : prev);
    setResources((prev) => (prev || []).map((r) => r.id === id ? { ...r, linkShared } : r));
  }, []);

  // Private space → generate a share token so the sheet can offer the link.
  const handleEnableLinkShare = useCallback(async (target) => {
    if (target.type === "resource") {
      await setResourceLinkShared(target.id, true);
      return target.shareToken;
    }
    const updated = await apiUpdateFolder(target.id, { generateShareToken: true, visibility: "link" });
    const token = updated?.shareToken || null;
    if (token) {
      setShareTarget((prev) => prev ? { ...prev, shareToken: token, visibility: "link" } : prev);
      setFolderDetail((prev) => prev && prev.id === target.id ? { ...prev, shareToken: token, visibility: "link" } : prev);
      setFolders((prev) => ({
        ...prev,
        own: (prev.own || []).map((f) => f.id === target.id ? { ...f, shareToken: token, visibility: "link" } : f),
      }));
    }
    return token;
  }, [setResourceLinkShared]);

  // Owner turns link sharing off — token is kept server-side, so turning it
  // back on reuses the same link.
  const handleDisableLinkShare = useCallback(async (target) => {
    if (target.type === "resource") {
      await setResourceLinkShared(target.id, false);
      return;
    }
    await apiUpdateFolder(target.id, { visibility: "private" });
    setShareTarget((prev) => prev ? { ...prev, visibility: "private" } : prev);
    setFolderDetail((prev) => prev && prev.id === target.id ? { ...prev, visibility: "private" } : prev);
    setFolders((prev) => ({
      ...prev,
      own: (prev.own || []).map((f) => f.id === target.id ? { ...f, visibility: "private" } : f),
    }));
  }, [setResourceLinkShared]);

  const handleToggleFolderBookmark = useCallback(async (folder) => {
    if (!folder?.id) return;
    const isBookmarked = folderBookmarkedIds.has(folder.id);
    haptics.light();
    setFolderBookmarkBusyId(folder.id);
    // Optimistic update
    setFolderBookmarkedIds((prev) => {
      const next = new Set(prev);
      if (isBookmarked) next.delete(folder.id);
      else next.add(folder.id);
      return next;
    });
    try {
      if (isBookmarked) {
        await apiUnbookmarkFolder(folder.id);
        showToast("Removed folder + resources from your space");
      } else {
        const result = await apiBookmarkFolder(folder.id);
        const count = result?.resourcesBookmarked;
        const cloned = result?.skeletonCloned > 0;
        showToast(
          cloned
            ? "Folder + roadmap added to your space ✓"
            : count > 0
              ? `Folder + ${count} resources added to your space ✓`
              : "Folder added to your space ✓"
        );
      }
      fetchFolders();
      fetchCommunityFolders();
      fetchBookmarks();
    } catch {
      // Revert on error
      setFolderBookmarkedIds((prev) => {
        const next = new Set(prev);
        if (isBookmarked) next.add(folder.id);
        else next.delete(folder.id);
        return next;
      });
      showToast("Failed to update bookmark");
    } finally {
      setFolderBookmarkBusyId(null);
    }
  }, [folderBookmarkedIds]);

  const openFolder = (folderId) => {
    setActiveFolder(folderId);
    setFolderDetail(null);
    setFolderDeleted(false);
    setActiveFolderTab("materials");
    fetchFolderDetail(folderId);
  };

  const closeFolder = () => {
    setActiveFolder(null);
    setFolderDetail(null);
    setFolderDeleted(false);
    setActiveFolderTab("materials");
  };

  const openUploadInFolder = (folderId) => {
    setWizardPresetFolderId(folderId);
    setUploadProgress(0);
    setShowUploadWizard(true);
  };

  const getCurrentUserId = () => {
    try {
      const id = JSON.parse(localStorage.getItem("scholars-circle-auth") || "{}")?.authUser?.id;
      return id != null ? String(id) : null;
    } catch { return null; }
  };

  const folderResources = useMemo(() => {
    if (!folderDetail) return [];
    const shared = folderDetail.sharedResources || [];
    const mine = folderDetail.myResources || [];
    const bookmarked = folderDetail.bookmarkedResources || [];
    const seen = new Set();
    const combined = [];
    for (const r of [...mine, ...shared, ...bookmarked]) {
      if (!seen.has(r.id)) {
        seen.add(r.id);
        combined.push(r);
      }
    }
    return combined;
  }, [folderDetail]);

  const FILE_TYPES = ["pdf", "docx", "pptx", "txt", "image", "doc", "note", "tutorial_question"];

  const folderCategorized = useMemo(() => {
    const sourceFiles = [];
    const standaloneItems = [];
    const derivedBySource = {};

    for (const r of folderResources) {
      if (r.sourceResourceId) {
        if (!derivedBySource[r.sourceResourceId]) derivedBySource[r.sourceResourceId] = [];
        derivedBySource[r.sourceResourceId].push(r);
      }
    }

    for (const r of folderResources) {
      if (r.sourceResourceId) continue;

      if (r.contentType === "flashcard_deck") continue; // dedicated flashcard feature removed

      if (FILE_TYPES.includes(r.contentType)) {
        const derived = derivedBySource[r.id] || [];
        const variants = { summary: null, mcq: null, flashcard: null, exam: null };
        for (const d of derived) {
          if (d.contentType === "mcq") variants.mcq = d;
          else if (d.contentType === "exam") variants.exam = d;
          else if (d.contentType === "pdf" && d.fileName?.startsWith("[AI] Summary")) variants.summary = d;
          else if (d.contentType === "note" && d.title?.startsWith("[AI] Summary")) variants.summary = d;
          else if (d.contentType === "pdf" && d.description && d.title === r.title) variants.summary = d;
        }
        sourceFiles.push({ ...r, variants, standalone: false });
      } else if (r.contentType === "mcq") {
        standaloneItems.push({ ...r, variants: { summary: null, mcq: r, flashcard: null }, standalone: true });
      } else if (r.contentType === "exam") {
        standaloneItems.push({ ...r, variants: { summary: null, mcq: null, flashcard: null, exam: r }, standalone: true });
      } else if ((r.contentType === "pdf" || r.contentType === "note") && r.title?.startsWith("[AI] Summary")) {
        standaloneItems.push({ ...r, variants: { summary: r, mcq: null, flashcard: null, exam: null }, standalone: true });
      } else {
        sourceFiles.push({ ...r, variants: { summary: null, mcq: null, flashcard: null, exam: null }, standalone: false });
      }
    }

    const allItems = [...sourceFiles, ...standaloneItems];

    const summaryCount = allItems.filter(f => f.variants.summary).length;
    const flashcardCount = allItems.filter(f => f.variants.flashcard).length;
    const mcqCount = allItems.filter(f => f.variants.mcq).length;

    const allMcqs = allItems.filter(f => f.variants.mcq).map(f => f.variants.mcq);

    return {
      materials: sourceFiles,
      summaries: allItems.filter(f => f.variants.summary),
      flashcards: allItems.filter(f => f.variants.flashcard),
      mcqs: allItems.filter(f => f.variants.mcq),
      allMcqResources: allMcqs,
      counts: {
        materials: sourceFiles.length,
        summaries: summaryCount,
        flashcards: flashcardCount,
        mcqs: mcqCount,
      },
    };
  }, [folderResources]);

  const folderIsOwner = useMemo(() => {
    if (!folderDetail) return false;
    const uid = getCurrentUserId();
    return uid && String(folderDetail.ownerId) === uid;
  }, [folderDetail]);

  const handleQuizComplete = useCallback((data) => {
    fetchFsrsStats(); fetchFsrsAnalytics();
    fetchMcqProgress();
    if (onStreakUpdate && data.streak != null) onStreakUpdate(data.streak, data.longestStreak);
    if (onXpUpdate && data.xpAwarded > 0) onXpUpdate(data.xpAwarded);
  }, [onStreakUpdate, onXpUpdate]);

  const handleSessionComplete = useCallback(() => {
    setSessionMode(null);
    fetchFsrsStats(); fetchFsrsAnalytics();
    fetchMcqProgress();
    // Due counts live only in fsrs/folders — without this, badges and folder
    // counts stayed frozen at their mount-time snapshot no matter how much
    // the user reviewed.
    fetchFsrsFolders();
  }, []);

  const handleStreakUpdate = useCallback((streak, longestStreak) => {
    if (onStreakUpdate) onStreakUpdate(streak, longestStreak);
  }, [onStreakUpdate]);

  const handleXpUpdate = useCallback((xp) => {
    if (onXpUpdate) onXpUpdate(xp);
  }, [onXpUpdate]);

  // All MCQ practice now runs through StreakSurvival — one engine for due
  // review, weak-topic drills and folder practice-all.
  const startSpacedReview = useCallback((subject, resourceIds) => {
    setSessionMode({ type: "dueItems", subject, resourceIds, recall: true });
  }, [guardSurvivalCooldown]);

  const startAdaptiveDrill = useCallback((subject, resourceIds) => {
    if (!guardSurvivalCooldown()) return;
    setSessionMode({ type: "dueItems", subject, resourceIds, weakFirst: true });
  }, [guardSurvivalCooldown]);

  const startExamBuild = useCallback((file, sources = []) => {
    if (!guardPremiumFeature("exam")) return;
    setSessionMode({ type: "examBuild", file: file || null, sources });
  }, [guardPremiumFeature]);

  const startExamRun = useCallback((examResource) => {
    if (!guardPremiumFeature("exam")) return;
    setSessionMode({ type: "examRun", examResource });
  }, [guardPremiumFeature]);

  // Exam hub — the landing page for a saved exam (retake / attempts / regenerate).
  const startExamHub = useCallback((examResource, sourceFile) => {
    if (!guardPremiumFeature("exam")) return;
    const source = sourceFile || (examResource?.sourceResourceId
      ? resources.find((r) => r.id === examResource.sourceResourceId)
      : null);
    setSessionMode({ type: "examHub", examResource, sourceFile: source || null });
  }, [guardPremiumFeature, resources]);

  const startExamRegenerate = useCallback((examResource) => {
    if (!guardPremiumFeature("exam")) return;
    const source = examResource?.sourceResourceId
      ? resources.find((r) => r.id === examResource.sourceResourceId)
      : null;
    setSessionMode({ type: "examRegenerate", examResource, sourceFile: source });
  }, [guardPremiumFeature, resources]);

  // Practice-all: flatten every folder MCQ into StreakSurvival's item shape
  // ({mcq, pageIndex, resourceId}) — the engine fetches card states itself.
  const startFolderPractice = useCallback((folder, mcqResources) => {
    if (!guardSurvivalCooldown()) return;
    const items = [];
    for (const res of mcqResources || []) {
      let mcqData = res.mcqData;
      if (typeof mcqData === "string") { try { mcqData = JSON.parse(mcqData); } catch { continue; } }
      if (!Array.isArray(mcqData)) continue;
      mcqData.forEach((mcq, i) => items.push({
        mcq, pageIndex: i, resourceId: res.id, itemType: "mcq",
        topic: res.title, subject: res.subject,
      }));
    }
    setSessionMode({ type: "items", items, title: folder?.name });
  }, [guardSurvivalCooldown]);

  const handleShare = useCallback((file) => {
    // Callers pass the whole resource object (FileMenu's onShare(file)) —
    // the sheet needs title/subject/shareToken for its destinations.
    const res = file?.shareToken != null ? file
      : resources.find((r) => r.shareToken === file || r.id === file);
    if (!res) { showToast("Share not available"); return; }
    // My Space mixes owned + bookmarked materials — deriving owner keeps the
    // link on/off control off cards the user can't actually mutate.
    const uid = getCurrentUserId();
    setShareTarget({
      type: "resource",
      id: res.id,
      shareToken: res.shareToken,
      title: res.title,
      meta: [res.subject, res.courseCode].filter(Boolean).join(" · "),
      contentType: res.contentType,
      linkShared: res.linkShared,
      isOwner: !!(uid && String(res.uploadedBy) === uid),
    });
  }, [resources]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleOpen = useCallback((token) => {
    const res = resources.find((r) => r.shareToken === token);
    if (res) {
      setLastActivity({ resourceId: res.id, resourceTitle: res.title, subjectId: res.subject });
      if (res.contentType === "exam") {
        startExamHub(res);
        return;
      }
    }
    setViewerToken(token);
  }, [resources, setLastActivity, startExamHub]);

  const toggleBookmark = useCallback((resource) => {
    const isBookmarked = bookmarkedIds.has(resource.id);
    // Collect derived resource IDs for optimistic bundle update
    const derivedIds = (resource.derivedResources || []).map((r) => r.id);
    const allIds = [resource.id, ...derivedIds];
    if (isBookmarked) {
      // Unbookmark directly — no picker needed
      haptics.light();
      setBookmarkBusyId(resource.id);
      const prevIds = bookmarkedIds;
      const prevFolderMap = bookmarkFolderMap;
      setBookmarkedIds((prev) => {
        const next = new Set(prev);
        allIds.forEach((id) => next.delete(id));
        return next;
      });
      setBookmarkFolderMap((prev) => {
        const next = { ...prev };
        allIds.forEach((id) => delete next[id]);
        return next;
      });
      // Drop it from the open space's list immediately — folderDetail is
      // server-fetched state, so without this the card lingers until refresh.
      setFolderDetail((prev) => prev ? {
        ...prev,
        bookmarkedResources: (prev.bookmarkedResources || []).filter((r) => !allIds.includes(r.id)),
      } : prev);
      fetch(`${API_BASE}/api/resources/${resource.id}/bookmark`, {
        method: "DELETE",
        headers: getAuthHeaders(),
      }).then((res) => {
        if (res.ok) {
          showToast("Removed from your space");
          if (activeFolder) fetchFolderDetail(activeFolder);
        } else {
          setBookmarkedIds(prevIds);
          setBookmarkFolderMap(prevFolderMap);
          if (activeFolder) fetchFolderDetail(activeFolder);
          showToast("Failed to remove bookmark");
        }
      }).catch(() => {
        setBookmarkedIds(prevIds);
        setBookmarkFolderMap(prevFolderMap);
        if (activeFolder) fetchFolderDetail(activeFolder);
        showToast("Network error — try again");
      }).finally(() => setBookmarkBusyId(null));
    } else {
      // Show the space picker
      haptics.selection();
      setBookmarkTarget(resource);
      setShowBookmarkPicker(true);
    }
  }, [bookmarkedIds, bookmarkFolderMap, activeFolder]);

  const handleBookmarkWithFolder = useCallback(async (resource, folderId) => {
    haptics.success();
    setBookmarkBusyId(resource.id);
    const prevIds = bookmarkedIds;
    const derivedIds = (resource.derivedResources || []).map((r) => r.id);
    const allIds = [resource.id, ...derivedIds];
    setBookmarkedIds((prev) => {
      const next = new Set(prev);
      allIds.forEach((id) => next.add(id));
      return next;
    });
    if (folderId) {
      setBookmarkFolderMap((prev) => {
        const next = { ...prev };
        allIds.forEach((id) => { next[id] = folderId; });
        return next;
      });
    }
    try {
      const res = await fetch(`${API_BASE}/api/resources/${resource.id}/bookmark`, {
        method: "POST",
        headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ folderId: folderId || null }),
      });
      if (res.ok) {
        const hasDerived = derivedIds.length > 0;
        showToast(folderId ? (hasDerived ? "Added material + MCQs + Flashcards to space ✓" : "Added to space ✓") : (hasDerived ? "Added material + MCQs + Flashcards to your space ✓" : "Added to your space ✓"));
        fetchBookmarks();
        if (folderId && activeFolder === folderId) fetchFolderDetail(folderId);
      } else {
        setBookmarkedIds(prevIds);
        showToast("Failed to bookmark");
      }
    } catch {
      setBookmarkedIds(prevIds);
      showToast("Network error — try again");
    } finally {
      setBookmarkBusyId(null);
      setShowBookmarkPicker(false);
      setBookmarkTarget(null);
    }
  }, [bookmarkedIds, activeFolder]);

  const openUpload = () => {
    setWizardPresetFolderId(null);
    setUploadProgress(0);
    setShowUploadWizard(true);
  };

  const closeUploadWizard = () => {
    if (uploading) return;
    setShowUploadWizard(false);
    setWizardPresetFolderId(null);
  };

  const handleWizardCreateFolder = async (name, courseCode) => {
    try {
      const data = await createFolder({
        name,
        courseCode: courseCode || null,
        visibility: "private",
        universityId: userProfile?.universityId || null,
      });
      setFolders((prev) => ({ ...prev, own: [data, ...(prev.own || [])] }));
      showToast("Space created ✓");
      return data;
    } catch (err) {
      showToast(err.message || "Failed to create space");
      throw err;
    }
  };

  const handleWizardFileUpload = async (data) => {
    setUploading(true);
    setUploadProgress(0);

    const formData = new FormData();
    formData.append("title", data.title);
    formData.append("subject", data.subject);
    formData.append("contentType", data.contentType);
    formData.append("isPremium", "false");
    formData.append("isPublic", data.isPublic ? "true" : "false");
    if (data.file) formData.append("file", data.file);
    if (data.description) formData.append("description", data.description);
    if (data.folderId) formData.append("folderId", data.folderId);
    if (data.tags?.length) formData.append("tags", JSON.stringify(data.tags));
    if (userProfile?.universityId) formData.append("universityId", userProfile.universityId);

    // Simulate progress since fetch() doesn't support upload progress events
    const progressInterval = setInterval(() => {
      setUploadProgress((prev) => Math.min(prev + 5, 90));
    }, 300);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 300_000);

    try {
      const response = await fetchWithAuth(`${API_BASE}/api/resources`, {
        method: "POST",
        body: formData,
        signal: controller.signal,
      });

      clearInterval(progressInterval);
      clearTimeout(timeoutId);
      setUploadProgress(100);
      setUploading(false);

      if (!response.ok) {
        let errMsg = "Upload failed — please try again";
        try { const err = await response.json(); if (err.error) errMsg = err.error; } catch {}
        setUploadError(errMsg);
        showToast(errMsg);
        return;
      }

      const resource = await response.json();
      if (resource.status === "approved") {
        try { localStorage.removeItem("sc_resources_list"); } catch {}
        setResources((prev) => [resource, ...prev]);
      }
      setShowUploadWizard(false);
      setUploadError("");
      showToast("Saved to space ✓");
      if (data.folderId) { fetchFolderDetail(data.folderId); }
      else { fetchResources(); fetchFolders(); }
    } catch (err) {
      clearInterval(progressInterval);
      clearTimeout(timeoutId);
      setUploading(false);
      console.error("[upload] fetch error:", err);
      const msg = err.name === "AbortError"
        ? "Upload timed out after 5min — check your connection and try again"
        : err.message === "Failed to fetch"
        ? "Network error — check your connection and try again"
        : (err.message || "Upload failed");
      setUploadError(msg);
      showToast(msg);
    }
  };

  const handleWizardStudyToolSave = (data) => {
    setUploading(true);
    setUploadProgress(0);

    const body = {
      title: data.title,
      subject: data.subject,
      contentType: data.contentType,
    };
    if (data.mcqData) body.mcqData = data.mcqData;
    if (data.flashcardData) body.flashcardData = data.flashcardData;
    if (data.description) body.description = data.description;
    if (data.fileBuffer) body.fileBuffer = data.fileBuffer;
    if (data.fileName) body.fileName = data.fileName;
    if (data.folderId) body.folderId = data.folderId;
    if (data.sourceResourceId) body.sourceResourceId = data.sourceResourceId;
    body.isPublic = data.isPublic !== undefined ? data.isPublic : true;

    const authData = JSON.parse(localStorage.getItem("scholars-circle-auth") || "{}");
    const token = authData.authToken;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 300_000);

    fetch(`${API_BASE}/api/resources/study-tool-save`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
      .then((res) => {
        clearTimeout(timeoutId);
        if (!res.ok) throw new Error("Failed to save");
        return res.json();
      })
      .then((resource) => {
        setUploadError("");
        try { localStorage.removeItem("sc_resources_list"); } catch {}
        setResources((prev) => [resource, ...prev]);
        if (data.contentType === "pdf" && (resource?.fileName || "").startsWith("[AI] Summary")) {
          setGeneratedSummary(resource); // stream overlay offers "Open summary"
        }
        if (data.contentType === "mcq") {
          setSavedMcqDeck(resource); // draft deck overlay enables real recall/live
        }
        if (data.folderId) { fetchFolderDetail(data.folderId); }
        else { fetchResources(); fetchFolders(); }
        setUploading(false);
        setShowUploadWizard(false);
        const toastMsg = data.contentType === "mcq" ? "Practice Questions saved to space ✓"
          : data.contentType === "flashcard_deck" ? "Flashcards saved to space ✓"
          : data.contentType === "pdf" ? "Summary saved to space ✓"
          : "Saved to space ✓";
        showToast(toastMsg);
      })
      .catch((err) => {
        clearTimeout(timeoutId);
        setUploading(false);
        const errMsg = err.name === "AbortError"
          ? "Save timed out after 5min — check your connection and try again"
          : (err.message || "Failed to save — try again");
        setUploadError(errMsg);
        showToast(errMsg);
      });
  };

  useEffect(() => {
    if (materialGenError) {
      showToast(materialGenError);
    }
  }, [materialGenError]);

  const handleStudyWithVoice = useCallback((resource) => {
    window.dispatchEvent(new CustomEvent("sc-open-voice-tutor", { detail: { resourceId: resource.id } }));
  }, []);

  const canDeleteFile = useCallback((file) => {
    const uid = getCurrentUserId();
    if (!uid || !file) return false;
    if (String(file.uploadedBy) === uid) return true;
    const role = userProfile?.role;
    return role === "TEACHER" || role === "LECTURER";
  }, [userProfile]);

  const handleRenameResource = useCallback((file) => {
    if (!file?.id) return;
    setRenameTarget(file);
    setRenameValue(file.title || "");
  }, []);

  const submitFileRename = async () => {
    const file = renameTarget;
    if (!file || renameBusy) return;
    const title = renameValue.trim();
    if (!title) { showToast("Give the file a name"); return; }
    if (title === file.title) { setRenameTarget(null); return; }
    setRenameBusy(true);
    try {
      const res = await fetch(`${API_BASE}/api/resources/${file.id}`, {
        method: "PATCH",
        headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Rename failed");
      }
      setRenameTarget(null);
      showToast("Renamed");
      if (activeFolder) fetchFolderDetail(activeFolder);
      fetchResources();
    } catch (err) {
      showToast(err.message || "Rename failed");
    } finally {
      setRenameBusy(false);
    }
  };

  const handleDeleteResource = useCallback((file) => {
    if (file?.id) setFileDeleteTarget(file);
  }, []);

  const confirmFileDelete = async () => {
    const file = fileDeleteTarget;
    if (!file) return;
    try {
      const res = await fetch(`${API_BASE}/api/resources/${file.id}`, {
        method: "DELETE",
        headers: getAuthHeaders(),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to delete file");
      }
      setFileDeleteTarget(null);
      showToast("File deleted");
      if (activeFolder) fetchFolderDetail(activeFolder);
      fetchResources();
    } catch (err) {
      showToast(err.message || "Failed to delete file");
    }
  };

  const [preparingStudy, setPreparingStudy] = useState(false);

  const handleGuidedStudy = useCallback(async (file) => {
    if (!file || preparingStudy) return;
    if (!canUse("guidedStudy")) {
      showToast(`Free plan: Guided Study limited to ${FREE_TIER_LIMITS.guidedStudiesTotal} sessions — upgrade for unlimited`, { icon: "lock", actLabel: "Upgrade", actFn: () => window.dispatchEvent(new CustomEvent("sc-open-premium")) });
      return;
    }
    setPreparingStudy(true);
    try {
      const { text, images, pageStarts } = await extractResourceText(file);
      const content = (text || "").trim();
      if (!content && !images?.length) { showToast("Couldn't extract text from this file"); return; }
      window.dispatchEvent(new CustomEvent("sc-open-study", {
        detail: {
          topic: file.title,
          mode: "auto-roadmap",
          attachment: { name: file.fileName || file.title, content, pageStarts, shareToken: file.shareToken, images: images || [] },
          context: { resourceId: file.id, matches: [{ title: file.title, contentType: file.contentType }], returnTo: { folderId: file.folderId || activeFolder } },
        },
      }));
    } catch (err) {
      showToast(err.message || "Couldn't prepare guided study");
    } finally {
      setPreparingStudy(false);
    }
  }, [preparingStudy]);

  const [goingLive, setGoingLive] = useState(false);
  const [livePicker, setLivePicker] = useState(null); // { rooms, mcq } — join-or-host choice

  const enterLive = useCallback(async (mcq) => {
    // Warm the /live route chunk in parallel: React Router v7 commits navigations
    // inside startTransition, so a cold lazy route keeps the old UI mounted until
    // the chunk loads. Awaiting it here makes the navigation commit immediately.
    const [res] = await Promise.all([
      createLiveRoom(mcq.id),
      import("../live-quiz/LiveQuizPage"),
    ]);
    navigate(`/live/${res.code}`, { state: { ticket: res.ticket, roomId: res.roomId, returnTo: window.location.pathname } });
  }, [navigate]);

  const handleGoLive = useCallback(async (file) => {
    const mcq = file?.variants?.mcq;
    if (goingLive) return;
    if (!mcq) { showToast("Generate Practice Questions on this material first"); return; }
    setGoingLive(true);
    try {
      // Someone already live on this material? Offer the join — hosting your
      // own stays available from the sheet either way.
      const rooms = await getMaterialLives(mcq.id).catch(() => []);
      if (rooms.length > 0) { setLivePicker({ rooms, mcq }); return; }
      showToast("Creating live session…");
      await enterLive(mcq);
    } catch (err) {
      showToast(err.message || "Couldn't start live session");
    } finally {
      setGoingLive(false);
    }
  }, [goingLive, enterLive]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleGenerateFromMaterial = useCallback((resource, kind) => {
    const feature = kind === "summary" ? "summary" : "mcqGen";
    if (!canUse(feature)) {
      const label = kind === "summary" ? "AI Summaries" : "Practice Questions";
      const left = FREE_TIER_LIMITS[feature === "summary" ? "summariesTotal" : "mcqGensTotal"];
      showToast(`Free plan: ${label} limited to ${left} total — upgrade for unlimited`, { icon: "lock", actLabel: "Upgrade", actFn: () => window.dispatchEvent(new CustomEvent("sc-open-premium")) });
      return;
    }
    let existingMcqData = null;
    if (resource.variants?.mcq?.mcqData) {
      try {
        const parsed = typeof resource.variants.mcq.mcqData === "string"
          ? JSON.parse(resource.variants.mcq.mcqData)
          : resource.variants.mcq.mcqData;
        if (Array.isArray(parsed) && parsed.length > 0) {
          existingMcqData = parsed;
        }
      } catch {}
    }
    if (kind === "mcqs" && !existingMcqData && resource.contentType !== "mcq") {
      setGenSheetTarget(resource);
      return;
    }
    setGeneratedSummary(null);
    setSavedMcqDeck(null);
    setPreviewRun(null);
    generateFromMaterial(resource, kind, handleWizardStudyToolSave, existingMcqData);
  }, [generateFromMaterial, handleWizardStudyToolSave]);

  const confirmGenerateMcqs = useCallback((options) => {
    const resource = genSheetTarget;
    setGenSheetTarget(null);
    if (!resource) return;
    setGeneratedSummary(null);
    setSavedMcqDeck(null);
    setPreviewRun(null);
    generateFromMaterial(resource, "mcqs", handleWizardStudyToolSave, null, options);
  }, [genSheetTarget, generateFromMaterial, handleWizardStudyToolSave]);

  // Case-converged vocabulary: "BIOCHEMISTRY" and "biochemistry" are one
  // logical subject — the most common exact casing becomes the chip label.
  const subjects = useMemo(() => {
    return canonicalVocabulary(resources.filter((r) => r.status !== "rejected").map((r) => r.subject));
  }, [resources]);

  const tabResources = useMemo(() => {
    if (activeTab !== "community") return [];
    // Hunt results are server-driven and complete; browse resources are the
    // windowed stream. My Space never reads either — it uses resources direct.
    return (huntResults !== null ? huntResults : resources).filter((r) => r.status !== "rejected");
  }, [activeTab, resources, huntResults]);

  const userUniId = userProfile?.universityId || userProfile?.university?.id;

  // Count of non-type filters currently narrowing the community list
  const activeFilterCount = useMemo(() =>
    ["university", "department", "level", "semester", "subject"].filter((k) => filters[k] && filters[k] !== "all").length,
    [filters]
  );
  const clearFilters = useCallback(() => {
    haptics.selection();
    setFilters({ university: "all", department: "all", level: "all", semester: "all", subject: "all" });
  }, []);

  const visibleResources = useMemo(() => {
    let list = (tabResources || []).filter((r) => {
      const matchesSearch = search === "" || pdfMatchesSearch(r, search);
      // Filter matching folds case — user-typed values fragment across
      // casing ("BIOCHEMISTRY" vs "biochemistry") but mean one thing.
      const matchesUni = filters.university === "all" || eqFold(r.university?.name, filters.university);
      const matchesDept = filters.department === "all" || eqFold(r.department, filters.department) || (r.resourceDepts && r.resourceDepts.some((rd) => eqFold(rd.department.name, filters.department)));
      const matchesLevel = filters.level === "all" || r.level === filters.level;
      const matchesSemester = filters.semester === "all" || r.semester === filters.semester;
      const matchesSubject = filters.subject === "all" || eqFold(r.subject, filters.subject);
      // Multiple active tags use OR semantics — a student hunting cat
      // materials wants cat1 OR cat2, not files tagged with both.
      const matchesTags = communityTags.length === 0 || communityTags.some((t) => (r.tags || []).includes(t));
      return matchesSearch && matchesUni && matchesDept && matchesLevel && matchesSemester && matchesSubject && matchesTags;
    });
    if (list.length === 0 && filters.semester !== "all" && (tabResources || []).length > 0) {
      list = (tabResources || []).filter((r) => {
        const matchesSearch = search === "" || pdfMatchesSearch(r, search);
        const matchesUni = filters.university === "all" || eqFold(r.university?.name, filters.university);
        const matchesDept = filters.department === "all" || eqFold(r.department, filters.department) || (r.resourceDepts && r.resourceDepts.some((rd) => eqFold(rd.department.name, filters.department)));
        const matchesLevel = filters.level === "all" || r.level === filters.level;
        const matchesSubject = filters.subject === "all" || eqFold(r.subject, filters.subject);
        return matchesSearch && matchesUni && matchesDept && matchesLevel && matchesSubject;
      });
    }
    const sorted = [...list];
    // Priority sort: same university + same level first, then same university, then same level
    const userUniId = userProfile?.universityId || userProfile?.university?.id;
    const userLevel = userProfile?.level;
    if (userUniId || userLevel) {
      sorted.sort((a, b) => {
        const aSameUni = userUniId && a.universityId && String(a.universityId) === String(userUniId);
        const bSameUni = userUniId && b.universityId && String(b.universityId) === String(userUniId);
        const aSameLevel = userLevel && a.level === userLevel;
        const bSameLevel = userLevel && b.level === userLevel;
        const aTier = (aSameUni && aSameLevel) ? 1 : aSameUni ? 2 : aSameLevel ? 3 : 4;
        const bTier = (bSameUni && bSameLevel) ? 1 : bSameUni ? 2 : bSameLevel ? 3 : 4;
        if (aTier !== bTier) return aTier - bTier;
        return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
      });
    } else {
      sorted.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    }
    return sorted;
  }, [tabResources, search, filters, communityTags, userProfile]);

  // Community tag vocabulary with counts — powers the discovery chip row.
  // Computed from the unfiltered community pool so counts stay stable while filtering.
  const communityTagVocabulary = useMemo(() => {
    if (activeTab !== "community") return [];
    const counts = new Map();
    for (const r of resources) {
      if (r.status === "rejected") continue;
      for (const t of r.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
    }
    // past-question leads — it's the highest-value discovery tag in exam season
    return [...counts.entries()]
      .sort((a, b) => (b[0] === "past-question") - (a[0] === "past-question") || b[1] - a[1])
      .map(([name, count]) => ({ name, count }));
  }, [activeTab, resources]);

  // Categorize community resources (PDFs for the community tab)
  const communityCategorized = useMemo(() => {
    if (activeTab !== "community") return { pdfs: [], counts: { pdf: 0 } };
    const cats = categorizeResources(visibleResources);
    const pdfs = cats.materials.filter((r) => r.contentType === "pdf");
    return {
      pdfs,
      counts: { pdf: pdfs.length },
    };
  }, [visibleResources, activeTab]);

  // Lecturer-owned folders (YOUR LECTURERS section)
  const lecturerFolderList = useMemo(() => {
    return communityFolders.filter((f) => f.owner?.role === "LECTURER" || f.owner?.role === "TEACHER");
  }, [communityFolders]);

  // PDFs for the community tab (visibleResources already applies search + filter pills)
  const communityPdfs = communityCategorized.pdfs;

  // Filter + group community folders (non-lecturer, searched/filter-pilled)
  const communityFolderSections = useMemo(() => {
    const userUniId = userProfile?.universityId || userProfile?.university?.id;
    const arr = communityFolders.filter((f) => !(f.owner?.role === "LECTURER" || f.owner?.role === "TEACHER"));

    let filtered = arr;
    if (search) {
      const q = search.toLowerCase();
      filtered = arr.filter((f) => folderMatchesSearch(f, q));
    }
    if (filters.university !== "all") {
      filtered = filtered.filter((f) => eqFold(f.university?.name, filters.university));
    }
    if (filters.level !== "all") {
      filtered = filtered.filter((f) => f.level === filters.level);
    }

    // Sort by bookmarks desc, then recent
    filtered = [...filtered].sort((a, b) => {
      const bmDiff = (b._count?.folderBookmarks || 0) - (a._count?.folderBookmarks || 0);
      if (bmDiff !== 0) return bmDiff;
      return new Date(b.updatedAt) - new Date(a.updatedAt);
    });

    const filtersActive = search || filters.university !== "all" || filters.level !== "all" || filters.subject !== "all";
    // Group into sections (only when browsing unfiltered)
    if (!filtersActive && userUniId) {
      const fromUni = filtered.filter((f) => f.university?.id && String(f.university.id) === String(userUniId));
      const popular = filtered.filter((f) => (f._count?.folderBookmarks || 0) >= 5 && !(f.university?.id && String(f.university.id) === String(userUniId)));
      const fromUniIds = new Set(fromUni.map((f) => f.id));
      const popularIds = new Set(popular.map((f) => f.id));
      const more = filtered.filter((f) => !fromUniIds.has(f.id) && !popularIds.has(f.id));

      return [
        ...(fromUni.length > 0 ? [{ label: userProfile?.university?.name || "Your university", folders: fromUni }] : []),
        ...(popular.length > 0 ? [{ label: "Popular", folders: popular }] : []),
        ...(more.length > 0 ? [{ label: "Explore", folders: more }] : []),
      ];
    }

    return [{ label: null, folders: filtered }];
  }, [communityFolders, filters, search, userProfile]);

  // Lecturers section (searched/filter-pilled)
  const lecturerSections = useMemo(() => {
    let filtered = lecturerFolderList;
    if (search) {
      const q = search.toLowerCase();
      filtered = lecturerFolderList.filter((f) => folderMatchesSearch(f, q) || ownerMatchesSearch(f, q));
    }
    if (filters.university !== "all") {
      filtered = filtered.filter((f) => eqFold(f.university?.name, filters.university));
    }
    if (filters.level !== "all") {
      filtered = filtered.filter((f) => f.level === filters.level);
    }
    return [...filtered].sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  }, [lecturerFolderList, filters, search]);

  // People matches (folders owned by people whose name matches the search)
  const peopleMatches = useMemo(() => {
    if (!search) return [];
    const q = search.toLowerCase();
    return communityFolders.filter((f) => ownerMatchesSearch(f, q) && !folderMatchesSearch(f, q));
  }, [communityFolders, search]);

  // Search result counts for the results bar
  const searchCounts = useMemo(() => {
    if (!search) return null;
    const q = search.toLowerCase();
    const folders = communityFolders.filter((f) => folderMatchesSearch(f, q));
    const pdfs = communityPdfs.filter((r) => pdfMatchesSearch(r, q));
    const people = peopleMatches.length;
    return { all: folders.length + pdfs.length + people, folders: folders.length, pdfs: pdfs.length, people };
  }, [search, communityFolders, communityPdfs, peopleMatches]);

  // Filtered PDF list (search + filters already applied upstream)
  const visiblePdfs = communityPdfs;

  // Documents tab — grouped like Decks (university → popular → recent),
  // capped so first paint isn't a wall of hundreds of cards.
  const [docsExpanded, setDocsExpanded] = useState(false);
  useEffect(() => { setDocsExpanded(false); }, [search, filters, communityType, communityTags]);
  const docSections = useMemo(() => {
    const list = docsExpanded ? visiblePdfs : visiblePdfs.slice(0, DOCS_PAGE);
    const uniName = userProfile?.university?.name;
    // Your school first, then proven value (saves), then recency — the
    // ordering a focused hunt wants.
    const byRelevance = (arr) => [...arr].sort((a, b) => {
      const aU = userUniId && a.universityId && String(a.universityId) === String(userUniId) ? 1 : 0;
      const bU = userUniId && b.universityId && String(b.universityId) === String(userUniId) ? 1 : 0;
      if (aU !== bU) return bU - aU;
      const bm = (b._count?.bookmarks || 0) - (a._count?.bookmarks || 0);
      if (bm !== 0) return bm;
      return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
    });
    // Tag/filter hunting skips the browse-mode university/popular/recent
    // split — a small result set fragmented into labeled slivers is noise.
    const hunting = activeFilterCount > 0 || communityTags.length > 0 || !!search;
    if (hunting) {
      // Past questions are hunted by course, not recency — "BCH 201" as a
      // group is one scan where a flat list is a dig. Group keys fold case
      // and spacing so "BCH201"/"bch 201" land together.
      if (communityTags.includes("past-question")) {
        const groups = new Map();
        for (const r of list) {
          const raw = (r.courseCode || r.subject || "").trim();
          const key = raw.toLowerCase().replace(/\s+/g, "") || "__other";
          if (!groups.has(key)) groups.set(key, { label: raw, pdfs: [] });
          groups.get(key).pdfs.push(r);
        }
        return [...groups.values()]
          .map((g) => ({ label: g.label || "Other", pdfs: byRelevance(g.pdfs) }))
          .sort((a, b) => b.pdfs.length - a.pdfs.length);
      }
      return [{ label: null, pdfs: byRelevance(list) }];
    }
    const fromUni = list.filter((r) => userUniId && r.universityId && String(r.universityId) === String(userUniId));
    const uniIds = new Set(fromUni.map((r) => r.id));
    const popular = list.filter((r) => !uniIds.has(r.id) && (r._count?.bookmarks || 0) >= 3);
    const popIds = new Set(popular.map((r) => r.id));
    const rest = list.filter((r) => !uniIds.has(r.id) && !popIds.has(r.id));
    return [
      ...(fromUni.length > 0 ? [{ label: uniName || "Your university", pdfs: fromUni }] : []),
      ...(popular.length > 0 ? [{ label: "Popular", pdfs: popular }] : []),
      ...(rest.length > 0 ? [{ label: "Recent", pdfs: rest }] : []),
    ];
  }, [visiblePdfs, docsExpanded, userUniId, userProfile, communityTags, activeFilterCount, search]);

  // Cold-start recruiting — a student whose school has no presence yet is
  // supply waiting to happen. The banner converts the gap into an upload,
  // but only in clean browse mode (never mid-hunt).
  const browsingClean = !search && activeFilterCount === 0 && communityTags.length === 0;
  const noSchoolDocs = !!(userUniId && !visiblePdfs.some((r) => r.universityId && String(r.universityId) === String(userUniId)));
  const noSchoolDecks = !!(userUniId && !communityFolders.some((f) => f.university?.id && String(f.university.id) === String(userUniId)));

  // Filter-pill option lists (levels + schools seen in the community feed)
  const levelOptions = useMemo(() => {
    const set = new Set();
    tabResources.forEach((r) => r.level && set.add(r.level));
    communityFolders.forEach((f) => f.level && set.add(f.level));
    return Array.from(set).sort();
  }, [tabResources, communityFolders]);

  // Case-converged — "Leadcity" and "leadcity" surface as one school chip
  // even before the duplicate rows are merged server-side.
  const schoolOptions = useMemo(() => {
    return canonicalVocabulary([
      ...tabResources.map((r) => r.university?.name),
      ...communityFolders.map((f) => f.university?.name),
    ]);
  }, [tabResources, communityFolders]);

  // Folders owned by the profile-sheet subject
  const profileFolders = useMemo(() => {
    if (!profileOwner) return [];
    return communityFolders.filter((f) => f.owner?.id === profileOwner.id);
  }, [communityFolders, profileOwner]);

  // The owner's community documents — their saves fold into the profile
  // impact stats, so contributing documents counts the same as decks.
  const profileDocs = useMemo(() => {
    if (!profileOwner) return [];
    return resources.filter((r) => r.uploader?.id === profileOwner.id);
  }, [resources, profileOwner]);

  const uploadWizard = (
    <UploadSheet
      show={showUploadWizard}
      onClose={closeUploadWizard}
      folders={folders}
      presetFolderId={wizardPresetFolderId}
      userProfile={userProfile}
      onUploadFile={handleWizardFileUpload}
      uploading={uploading}
      uploadProgress={uploadProgress}
      uploadError={uploadError}
      onClearUploadError={() => setUploadError("")}
      onCreateFolder={handleWizardCreateFolder}
      masteryByFolder={masteryByFolder}
      resources={resources}
    />
  );

  const createFolderModal = (
    <CreateFolderModal
      show={showCreateFolder}
      onClose={() => setShowCreateFolder(false)}
      onCreate={handleCreateFolder}
      newName={newFolderName} setNewName={setNewFolderName}
      newCourseCode={newFolderCourseCode} setNewCourseCode={setNewFolderCourseCode}
      newVisibility={newFolderVisibility} setNewVisibility={setNewFolderVisibility}
      newLevel={newFolderLevel} setNewLevel={setNewFolderLevel}
      newSemester={newFolderSemester} setNewSemester={setNewFolderSemester}
      userDept={userDept}
      newFolderDeptIds={newFolderDeptIds} setNewFolderDeptIds={setNewFolderDeptIds}
    />
  );

  const bookmarkPicker = (
    <BookmarkSpacePicker
      show={showBookmarkPicker}
      onClose={() => { setShowBookmarkPicker(false); setBookmarkTarget(null); }}
      resource={bookmarkTarget}
      folders={folders}
      onConfirm={handleBookmarkWithFolder}
      onCreateFolder={() => { setShowBookmarkPicker(false); setShowCreateFolder(true); }}
    />
  );

  // Streaming Practice Questions draft cards — normalized once; must run before the
  // sessionMode early-returns below (hook order).
  const draftCards = useMemo(
    () => (draftRows ? draftRows.map((r, i) => normalizeQuestion(r, i, null)).filter(isRenderableQuestion) : null),
    [draftRows]
  );

  if (sessionMode) {
    if (sessionMode.type === "dueItems") {
      return <DueItemsSession subject={sessionMode.subject} resourceIds={sessionMode.resourceIds} weakFirst={sessionMode.weakFirst} recall={sessionMode.recall} onBack={handleSessionComplete} onStreakUpdate={handleStreakUpdate} onXpUpdate={handleXpUpdate} />;
    }
    if (sessionMode.type === "items") {
      return <StreakSurvival items={sessionMode.items} mode="practice" onBack={handleSessionComplete} onStreakUpdate={handleStreakUpdate} onXpUpdate={handleXpUpdate} />;
    }
    if (sessionMode.type === "examBuild") {
      return (
        <ExamBuilder
          file={sessionMode.file}
          sources={sessionMode.sources}
          onExit={handleSessionComplete}
          onSaved={() => { try { localStorage.removeItem("sc_resources_list"); } catch {} fetchResources(); if (activeFolder) fetchFolderDetail(activeFolder); }}
          onStreakUpdate={handleStreakUpdate}
          onXpUpdate={handleXpUpdate}
        />
      );
    }
    if (sessionMode.type === "examRun") {
      return (
        <ExamBuilder
          existingExam={sessionMode.examResource}
          onExit={handleSessionComplete}
          onStreakUpdate={handleStreakUpdate}
          onXpUpdate={handleXpUpdate}
        />
      );
    }
    if (sessionMode.type === "examHub") {
      return (
        <ExamHub
          exam={sessionMode.examResource}
          source={sessionMode.sourceFile}
          onBack={handleSessionComplete}
          onStart={() => startExamRun(sessionMode.examResource)}
          onRegenerate={() => startExamRegenerate(sessionMode.examResource)}
          onBuild={sessionMode.sourceFile ? () => startExamBuild(sessionMode.sourceFile) : null}
        />
      );
    }
    if (sessionMode.type === "examRegenerate") {
      return (
        <ExamBuilder
          file={sessionMode.sourceFile}
          existingExam={sessionMode.examResource}
          regenerateFrom={sessionMode.examResource}
          onExit={handleSessionComplete}
          onSaved={() => { try { localStorage.removeItem("sc_resources_list"); } catch {} fetchResources(); if (activeFolder) fetchFolderDetail(activeFolder); }}
          onStreakUpdate={handleStreakUpdate}
          onXpUpdate={handleXpUpdate}
        />
      );
    }
  }

  // Streaming Practice Questions deck — mounts above whichever view is active while
  // an MCQ run is generating. Cards appear as the AI writes them; Start recall
  // runs a snapshot of the arrived rows (no FSRS credit until the deck saves).
  const deckOverlay = (draftRows !== null || previewRun) && (
    <>
      {draftRows !== null && !previewRun && (
        <DeckView
          title={draftTitle || "Practice Questions"}
          meta=""
          rows={draftCards}
          generating={!draftDone}
          progressText={genProgress}
          previewBadge={!draftDone}
          error={materialGenError}
          onRetry={retryMaterialGenerate}
          onStop={cancelMaterialGenerate}
          canStart={draftDone ? !!savedMcqDeck : draftCards.length >= 5}
          startNote={!draftDone && draftCards.length >= 5
            ? "Preview run — progress is scheduled once the deck is saved."
            : null}
          onStartRecall={() => {
            if (draftDone && savedMcqDeck) {
              closeDraft();
              handleOpen(savedMcqDeck.shareToken);
            } else {
              setPreviewRun({ title: draftTitle, rows: draftRows });
            }
          }}
          liveResourceId={draftDone && savedMcqDeck?.id ? savedMcqDeck.id : null}
          onBack={draftDone ? closeDraft : cancelMaterialGenerate}
        />
      )}
      {previewRun && (
        <StreakSurvival
          snapshot
          resource={{ title: previewRun.title, contentType: "mcq", mcqData: JSON.stringify(previewRun.rows), id: null }}
          onBack={() => {
            setPreviewRun(null);
            // If the deck finished saving meanwhile, drop straight into it.
            if (savedMcqDeck) { closeDraft(); handleOpen(savedMcqDeck.shareToken); }
          }}
          onStreakUpdate={handleStreakUpdate}
          onXpUpdate={handleXpUpdate}
        />
      )}
    </>
  );

  // Live summary stream — mounts above whichever view is active while a
  // summary is being generated (fixed inset overlay, markdown writes in live).
  const streamOverlay = streamText !== null && (
    <SummaryStreamOverlay
      title={streamTitle}
      text={streamText}
      progress={genProgress}
      done={streamDone}
      savedResource={generatedSummary}
      onCancel={cancelMaterialGenerate}
      onClose={closeStream}
      onOpen={(t) => { closeStream(); handleOpen(t); }}
    />
  );

  // ShareSheet mounts above whichever view is active — the early returns below
  // (folder detail, resource viewer) render instead of the main list, so the
  // sheet must be included there or a share triggered inside a folder only
  // becomes visible after navigating back out.
  const shareSheet = (
    <div className="mc-root" style={{ display: "contents" }}>
      <ShareSheet
        open={!!shareTarget}
        onClose={() => setShareTarget(null)}
        target={shareTarget}
        notify={(m) => showToast(m, { icon: "link" })}
        onEnableLink={handleEnableLinkShare}
        onDisableLink={handleDisableLinkShare}
        onOpenDestination={(dest) => {
          window.__sc_pending_feed_tab = dest === "chats" ? "chats" : "feed";
          window.dispatchEvent(new CustomEvent("sc-open-feed"));
          navigate("/app");
        }}
      />
    </div>
  );

  // File rename/delete confirmations — same mount-everywhere pattern as
  // shareSheet since FileMenu fires these inside the folder detail branch.
  const fileActionSheets = (
    <div className="mc-root" style={{ display: "contents" }}>
      <CircleSheet open={!!renameTarget} onClose={() => setRenameTarget(null)} title={renameTarget?.title} kind="File">
        {/* Children mount only when a file is targeted — CircleSheet renders
            them even while closed, and the input's autoFocus would pop the
            mobile keyboard the moment the hub loads. */}
        {renameTarget && (<>
          <input
            className="sh-search"
            placeholder="File name"
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") submitFileRename(); }}
            autoFocus
          />
          <button className="mc-act-row" onClick={submitFileRename} disabled={renameBusy}>
            <McIcon name="check" />
            <div>
              <div className="mc-r-t">{renameBusy ? "Renaming…" : "Rename file"}</div>
            </div>
          </button>
          <button className="mc-act-row" onClick={() => setRenameTarget(null)}>
            <McIcon name="x" />
            <div><div className="mc-r-t">Cancel</div></div>
          </button>
        </>)}
      </CircleSheet>
      <CircleSheet open={!!fileDeleteTarget} onClose={() => setFileDeleteTarget(null)} title={fileDeleteTarget?.title} kind="File">
        <p className="mc-sheet-hint">
          This file will be permanently deleted. This cannot be undone.
        </p>
        <button className="mc-act-row danger" onClick={confirmFileDelete}>
          <McIcon name="trash" />
          <div>
            <div className="mc-r-t">Delete file</div>
          </div>
        </button>
        <button className="mc-act-row" onClick={() => setFileDeleteTarget(null)}>
          <McIcon name="x" />
          <div><div className="mc-r-t">Cancel</div></div>
        </button>
      </CircleSheet>
      <GenerateMcqSheet
        open={!!genSheetTarget}
        onClose={() => setGenSheetTarget(null)}
        resource={genSheetTarget}
        analyze={analyzeMaterial}
        onGenerate={confirmGenerateMcqs}
        isPaid={canCustomiseMcq()}
        remainingFree={isFreeTier() ? usageRemaining("mcqGen") : null}
      />
      {livePicker && (
        <LiveJoinSheet
          rooms={livePicker.rooms}
          onClose={() => setLivePicker(null)}
          onHost={async () => { const mcq = livePicker.mcq; setLivePicker(null); await enterLive(mcq); }}
        />
      )}
      <CircleSheet open={!!moveTarget} onClose={() => setMoveTarget(null)} title={moveTarget?.title} kind="Move to">
        {moveTarget && (
          <>
            {(folders.own || []).filter((f) => f.id !== activeFolder).map((f) => (
              <button key={f.id} className="mc-act-row" onClick={() => confirmMove(f.id)}>
                <McIcon name="folder" />
                <div><div className="mc-r-t">{f.name}</div></div>
              </button>
            ))}
            <button className="mc-act-row" onClick={() => confirmMove(null)}>
              <McIcon name="books" />
              <div><div className="mc-r-t">No space (loose)</div><div className="mc-r-s">Keep it under Materials in My Space</div></div>
            </button>
            <button className="mc-act-row" onClick={() => setMoveTarget(null)}>
              <McIcon name="x" />
              <div><div className="mc-r-t">Cancel</div></div>
            </button>
          </>
        )}
      </CircleSheet>
    </div>
  );

  // Toasts must render in every branch (folder view early-returns before the
  // main JSX, so an inline toast there would never paint).
  const hubToast = (
    <div className="mc-root" style={{ display: "contents" }}>
      {toast && (
        <div className="mc-toast show">
          <McIcon name={toast.icon || "check"} />
          <span>{toast.msg}</span>
          {toast.actLabel && (
            <button className="mc-toast-act" onClick={runToastAction}>{toast.actLabel}</button>
          )}
        </div>
      )}
    </div>
  );

  if (viewerToken) {
    return (<>
      <ResourceViewer token={viewerToken} initialPage={viewerInitialPage} onBack={() => { setViewerToken(null); setViewerInitialPage(null); }} onOpenResource={(t) => { setViewerToken(t); setViewerInitialPage(null); }} onQuizComplete={handleQuizComplete} onStreakUpdate={handleStreakUpdate} onXpUpdate={handleXpUpdate} />
      {streamOverlay}
      {deckOverlay}
      {shareSheet}
    </>);
  }

  if (activeFolder) {
    return (<>
      <FolderDetailView
        folderDetail={folderDetail}
        folderLoading={folderLoading}
        folderDeleted={folderDeleted}
        folderCategorized={folderCategorized}
        activeFolderTab={activeFolderTab}
        setActiveFolderTab={setActiveFolderTab}
        folderIsOwner={folderIsOwner}
        onClose={closeFolder}
        onShareFolder={handleShareFolder}
        onDeleteFolder={handleDeleteFolder}
        onUploadToFolder={openUploadInFolder}
        onToggleFolderBookmark={handleToggleFolderBookmark}
        folderBookmarkedIds={folderBookmarkedIds}
        folderBookmarkBusyId={folderBookmarkBusyId}
        bookmarkedIds={bookmarkedIds}
        bookmarkFolderMap={bookmarkFolderMap}
        bookmarkBusyId={bookmarkBusyId}
        onOpen={handleOpen}
        onToggleBookmark={toggleBookmark}
        onShare={handleShare}
        mcqProgress={mcqProgress}
        guidedProgress={guidedProgress}
        onSpacedReview={(resourceIds) => startSpacedReview(null, resourceIds)}
        onAdaptiveDrill={(resourceIds) => startAdaptiveDrill(null, resourceIds)}
        onExamSimulation={(fileOrSources) => {
          if (Array.isArray(fileOrSources)) startExamBuild(null, fileOrSources);
          else if (fileOrSources?.contentType === "exam") startExamHub(fileOrSources);
          else startExamBuild(fileOrSources);
        }}
        onExamRegenerate={startExamRegenerate}
        onPracticeAll={() => startFolderPractice(folderDetail, folderCategorized.allMcqResources)}
        onGenerate={handleGenerateFromMaterial}
        onStudyWithVoice={handleStudyWithVoice}
        generatingId={generatingId}
        genProgress={genProgress}
        genErrorId={materialGenErrorId}
        genError={materialGenError}
        onRetry={retryMaterialGenerate}
        onDismissGenError={clearMaterialGenError}
        uploadModal={uploadWizard}
        createFolderModal={createFolderModal}
        bookmarkPicker={bookmarkPicker}
        onGuidedStudy={handleGuidedStudy}
        onGoLive={handleGoLive}
        goingLive={goingLive}
        onSetCourseCode={handleSetFolderCourseCode}
        preparingStudy={preparingStudy}
        onJoinLive={(code) => navigate(`/live/${code}`, { state: { returnTo: window.location.pathname } })}
        onDeleteResource={handleDeleteResource}
        onRenameResource={handleRenameResource}
        onMoveResource={(file) => setMoveTarget(file)}
        onBatchMove={(ids) => setMoveTarget({ batch: true, ids, title: `${ids.length} files` })}
        onBatchDelete={handleBatchDelete}
        onSaveTags={handleSaveTags}
        onMoveToSection={handleMoveToSection}
        onRenameSection={handleRenameSection}
        onDeleteSection={handleDeleteSection}
        dueByResource={dueByResource}
        canDeleteFile={canDeleteFile}
        onStartStudying={(topicCtx) => {
          const detail = {
            topic: topicCtx.title || (typeof topicCtx === "string" ? topicCtx : ""),
            mode: "auto-roadmap",
            context: typeof topicCtx === "object"
              ? { ...topicCtx, returnTo: { folderId: folderDetail?.id || activeFolder } }
              : { returnTo: { folderId: folderDetail?.id || activeFolder } },
          };
          window.dispatchEvent(new CustomEvent("sc-open-study", { detail }));
        }}
      />
      {streamOverlay}
      {deckOverlay}
      {shareSheet}
      {fileActionSheets}
      {hubToast}
    </>);
  }

  return (
    <div ref={ptr.ref} className="ptr-container mc-root mx-auto max-w-[1200px] p-4 sm:p-6">
      {streamOverlay}
      {deckOverlay}
      <div style={ptr.indicatorStyle} className="ptr-indicator">
        {ptr.showSpinner ? (
          <div className="ptr-spinner" />
        ) : (
          <span className="ptr-arrow" style={{ transform: `rotate(${ptr.pullDistance > ptr.THRESHOLD ? 180 : 0}deg)` }}>↓</span>
        )}
        <span>{ptr.isRefreshing ? "Refreshing…" : "Pull to refresh"}</span>
      </div>
      <div className={`mc-sticky-header${scrolled ? " scrolled" : ""} -mx-4 mb-4 px-4 sm:-mx-6 sm:px-6`}>
        {/* iOS-style large title — collapses into the compact tab bar on scroll */}
        <div className={`mc-title${scrolled ? " gone" : ""}`}>
          <div className="mc-title-txt">{activeTab === "library" ? "My Space" : "Community"}</div>
          {activeTab === "library" && fsrsStats?.dueCount > 0 && (
            <div className="mc-title-chip">{fsrsStats.dueCount} due</div>
          )}
        </div>
        <div className="mc-toprow">
          <div className="mc-tabs">
            <button className={activeTab === "library" ? "active" : ""} onClick={() => { haptics.selection(); setActiveTab("library"); }}>
              My Space
              {fsrsStats && fsrsStats.dueCount > 0 && (
                <span className="mc-count">{fsrsStats.dueCount}</span>
              )}
            </button>
            <button className={activeTab === "community" ? "active" : ""} onClick={() => { haptics.selection(); setActiveTab("community"); }}>
              Community
            </button>
          </div>
          <div className="mc-top-pills">
            <button
              className={`mc-search-toggle${searchOpen || activeQuery ? " on" : ""}`}
              aria-label={searchOpen ? "Close search" : "Search"}
              onClick={() => {
                if (searchOpen) { setActiveQuery(""); setSearchOpen(false); }
                else setSearchOpen(true);
              }}
            >
              <McIcon name={searchOpen ? "x" : "search"} size={14} />
            </button>
          </div>
        </div>
        {(searchOpen || activeQuery) && (
          <div className="mc-search mc-search-anim">
            <span className="mc-s-ic"><McIcon name="search" /></span>
            <input
              ref={searchInputRef}
              type="text"
              value={activeQuery}
              onChange={(e) => setActiveQuery(e.target.value)}
              placeholder={activeTab === "library" ? "Search your spaces…" : "Search materials, people, course codes…"}
            />
            {activeQuery && (
              <button className="mc-s-clear" aria-label="Clear search" onClick={() => setActiveQuery("")}>
                <McIcon name="x" size={13} />
              </button>
            )}
          </div>
        )}
      </div>

      {activeTab === "library" ? (
        <LibraryView
          resources={resources}
          resourcesLoading={resourcesLoading}
          resourcesError={resourcesError}
          onRetry={fetchResources}
          currentUserId={getCurrentUserId()}
          folders={folders}
          bookmarkedIds={bookmarkedIds}
          bookmarkFolderMap={bookmarkFolderMap}
          bookmarkBusyId={bookmarkBusyId}
          mcqProgress={mcqProgress}
          onOpen={handleOpen}
          onToggleBookmark={toggleBookmark}
          onShare={handleShare}
          onCreateFolder={() => setShowCreateFolder(true)}
          onOpenFolder={openFolder}
          folderBookmarkedIds={folderBookmarkedIds}
          folderBookmarkBusyId={folderBookmarkBusyId}
          onToggleFolderBookmark={handleToggleFolderBookmark}
          onOpenRecycleBin={openRecycleBin}
          recycleCount={recycleItems.length}
          onRequestDeleteSpace={requestSpaceDelete}
          archivedIds={folders.archivedIds || []}
          dueByFolder={dueByFolder}
          masteryByFolder={masteryByFolder}
          onUpload={() => setShowUploadWizard(true)}
          onBrowseCommunity={() => setActiveTab("community")}
          suggestions={suggestions}
          onReviewSuggestions={() => { setSuggestSel(suggestions.map((x) => x.id)); setSuggestOpen(true); }}
          onDismissSuggestions={dismissSuggestions}
          onReviewSpace={reviewSpace}
          onRenameSpace={renameSpace}
          onShareSpace={handleShareFolder}
          onToggleArchiveSpace={(f) => setSpaceArchived(f, !(folders.archivedIds || []).includes(f.id))}
          search={librarySearch}
          fsrsStats={fsrsStats}
          onStudySubject={(subject) => startSpacedReview(subject)}
          onAdaptiveDrill={(subject) => startAdaptiveDrill(subject)}
          onExamSimulation={(sources) => startExamBuild(null, sources || [])}
          onExamRegenerate={startExamRegenerate}
        />
      ) : (
        <div className="mc-root">
          {/* Decks | Documents switch + one filter button */}
          <div className="mc-fpills">
            <div className="mc-seg" role="tablist" aria-label="Content type">
              {TYPE_SEGMENTS.map((s) => (
                <button
                  key={s.value}
                  role="tab"
                  aria-selected={communityType === s.value}
                  className={communityType === s.value ? "on" : ""}
                  onClick={() => { haptics.selection(); setCommunityType(s.value); }}
                >
                  {s.label}
                  {s.value === "pdf" && communityTags.length > 0 && (
                    <span className={`mc-seg-count${communityType !== "pdf" ? " nudge" : ""}`}>{visiblePdfs.length}</span>
                  )}
                </button>
              ))}
            </div>
            {(levelOptions.length > 0 || subjects.length > 0 || schoolOptions.length > 0) && (
              <button
                className={`mc-fpill${activeFilterCount > 0 ? " active" : ""}`}
                onClick={() => { haptics.selection(); setFilterOpen(true); }}
              >
                <McIcon name="filter" size={12} />
                Filters{activeFilterCount > 0 ? ` · ${activeFilterCount}` : ""}
              </button>
            )}
          </div>

          {/* Tag discovery chips — one-tap filtering by material shape.
              past-question leads during exam season. */}
          {communityTagVocabulary.length > 0 && (
            <div className="mc-tagrow">
              {communityTagVocabulary.slice(0, 12).map(({ name, count }) => {
                const active = communityTags.includes(name);
                return (
                  <button
                    key={name}
                    type="button"
                    className={`sp-tagfilter${name === "past-question" ? " hot" : ""}${active ? " active" : ""}`}
                    onClick={() => {
                      haptics.selection();
                      const activating = !communityTags.includes(name);
                      setCommunityTags((cur) => activating ? [...cur, name] : cur.filter((t) => t !== name));
                      // Tags only mean something for documents — complete the
                      // gesture instead of leaving the user on a decks view
                      // the filter can't touch.
                      if (activating) setCommunityType("pdf");
                    }}
                  >
                    {name === "past-question" ? "📋 " : ""}{name} · {count}
                  </button>
                );
              })}
              {communityTags.length > 0 && (
                <button type="button" className="sp-tagfilter clear" onClick={() => setCommunityTags([])}>
                  clear ✕
                </button>
              )}
            </div>
          )}

          {/* Results count */}
          {search && searchCounts && (
            <div className="mc-results-line"><b>{searchCounts.all}</b> results for "{search}"</div>
          )}

          <div className="mc-content">
            {search ? (
                  <>
                    {(communityFolderSections[0]?.folders || []).length > 0 && (
                      <>
                        <div className="mc-section-label">FOLDERS</div>
                        <div className="mc-folders-grid">
                          {communityFolderSections[0].folders.map((folder, i) => (
                            <CommunityFolderCard
                              key={folder.id}
                              folder={folder}
                              index={i}
                              onClick={() => openFolder(folder.id)}
                              isBookmarked={folderBookmarkedIds.has(folder.id)}
                              bookmarkBusy={folderBookmarkBusyId === folder.id}
                              onToggleBookmark={handleToggleFolderBookmark}
                              onOpenProfile={openProfile}
                              onOpenActions={openCardActions}
                              isUserUni={!!(userUniId && String(folder.university?.id) === String(userUniId))}
                            />
                          ))}
                        </div>
                      </>
                    )}
                    {peopleMatches.length > 0 && (
                      <>
                        <div className="mc-section-label">PEOPLE</div>
                        <div className="mc-folders-grid">
                          {peopleMatches.map((folder, i) => (
                            <CommunityFolderCard
                              key={folder.id}
                              folder={folder}
                              index={i}
                              onClick={() => openFolder(folder.id)}
                              isBookmarked={folderBookmarkedIds.has(folder.id)}
                              bookmarkBusy={folderBookmarkBusyId === folder.id}
                              onToggleBookmark={handleToggleFolderBookmark}
                              onOpenProfile={openProfile}
                              onOpenActions={openCardActions}
                              isUserUni={!!(userUniId && String(folder.university?.id) === String(userUniId))}
                            />
                          ))}
                        </div>
                      </>
                    )}
                    {visiblePdfs.length > 0 && (
                      <>
                        <div className="mc-section-label">PDF DOCUMENTS</div>
                        <div className="mc-pdfs-grid">
                          {visiblePdfs.map((resource) => (
                            <PdfCard
                              key={resource.id}
                              resource={resource}
                              isBookmarked={bookmarkedIds.has(resource.id)}
                              bookmarkBusy={bookmarkBusyId === resource.id}
                              onOpen={(r) => handleOpen(r.shareToken)}
                              onToggleBookmark={toggleBookmark}
                              onOpenActions={openCardActions}
                              onOpenProfile={openProfile}
                              isUserUni={!!(userUniId && resource.universityId && String(resource.universityId) === String(userUniId))}
                            />
                          ))}
                        </div>
                      </>
                    )}
                    {searchCounts && searchCounts.all === 0 && (
                      <div className="mc-search-empty">
                        <McIcon name="search" />
                        <b>No results for "{search}"</b>
                        <p>
                          Try a course code like <span className="mc-code">PHY 201</span>,<br />
                          a person's name, or a subject.
                        </p>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    {/* Folders */}
                    {communityType !== "pdf" && (
                      <>
                        {communityFolderSections.every((s) => s.folders.length === 0) ? (
                          <EmptyState
                            icon={communityEmptyStates.folders.icon}
                            title={communityEmptyStates.folders.title}
                            message={communityEmptyStates.folders.message}
                          />
                        ) : (
                          <>
                            {browsingClean && noSchoolDecks && (
                              <button type="button" className="mc-recruit" onClick={() => { haptics.selection(); setShowCreateFolder(true); }}>
                                <span className="mc-recruit-emoji">📣</span>
                                <span className="mc-recruit-text">
                                  <b>No decks from {userProfile?.university?.name || "your school"} yet</b>
                                  <span>Start one for your course — coursemates will save it</span>
                                </span>
                                <span className="mc-recruit-cta">Create</span>
                              </button>
                            )}
                          {communityFolderSections.map((section, si) => (
                            <div key={section.label || si}>
                              {section.label && (
                                <div className="mc-section-label">{section.label.toUpperCase()}</div>
                              )}
                              <div className="mc-folders-grid">
                                {section.folders.map((folder, i) => (
                                  <CommunityFolderCard
                                    key={folder.id}
                                    folder={folder}
                                    index={i}
                                    onClick={() => openFolder(folder.id)}
                                    isBookmarked={folderBookmarkedIds.has(folder.id)}
                                    bookmarkBusy={folderBookmarkBusyId === folder.id}
                                    onToggleBookmark={handleToggleFolderBookmark}
                                    onOpenProfile={openProfile}
                                    onOpenActions={openCardActions}
                                    isUserUni={!!(userUniId && String(folder.university?.id) === String(userUniId))}
                                  />
                                ))}
                              </div>
                            </div>
                          ))}
                          </>
                        )}

                        {/* Lecturers section */}
                        {lecturerSections.length > 0 && (
                          <>
                            <div className="mc-section-label">LECTURERS</div>
                            <p className="mc-section-hint">Uploaded by your course lecturers.</p>
                            <div className="mc-folders-grid">
                              {lecturerSections.map((folder, i) => (
                                <CommunityFolderCard
                                  key={folder.id}
                                  folder={folder}
                                  index={i}
                                  onClick={() => openFolder(folder.id)}
                                  isBookmarked={folderBookmarkedIds.has(folder.id)}
                                  bookmarkBusy={folderBookmarkBusyId === folder.id}
                                  onToggleBookmark={handleToggleFolderBookmark}
                                  onOpenProfile={openProfile}
                                  onOpenActions={openCardActions}
                                  isUserUni={!!(userUniId && String(folder.university?.id) === String(userUniId))}
                                />
                              ))}
                            </div>
                          </>
                        )}
                      </>
                    )}

                    {/* Documents */}
                    {communityType !== "folders" && (
                      <>
                        {resourcesLoading ? (
                          <LoadingState grid count={4} />
                        ) : resourcesError ? (
                          <ErrorState message={resourcesError} onRetry={fetchResources} />
                        ) : visiblePdfs.length === 0 ? (
                          communityTags.length > 0 ? (
                            <div className="mc-empty" style={{ textAlign: "center", padding: "32px 16px" }}>
                              <div style={{ fontSize: 32, marginBottom: 8 }}>🏷</div>
                              <div style={{ fontWeight: 700, marginBottom: 4 }}>
                                Nothing tagged {communityTags.map((t) => `"${t}"`).join(" or ")} yet
                              </div>
                              <div style={{ fontSize: 13, opacity: 0.7, marginBottom: 14 }}>
                                Try widening the university or level filters — or tag your own uploads so coursemates can find them.
                              </div>
                              <button type="button" className="sp-tagfilter clear" onClick={() => setCommunityTags([])}>
                                clear tag filter ✕
                              </button>
                            </div>
                          ) : (
                          <EmptyState
                            icon={communityEmptyStates.pdf.icon}
                            title={communityEmptyStates.pdf.title}
                            message={communityEmptyStates.pdf.message}
                          />
                          )
                        ) : (
                          <>
                            {browsingClean && noSchoolDocs && (
                              <button type="button" className="mc-recruit" onClick={() => { haptics.selection(); setShowUploadWizard(true); }}>
                                <span className="mc-recruit-emoji">📣</span>
                                <span className="mc-recruit-text">
                                  <b>No documents from {userProfile?.university?.name || "your school"} yet</b>
                                  <span>Be the first to share — one past question helps your whole year</span>
                                </span>
                                <span className="mc-recruit-cta">Upload</span>
                              </button>
                            )}
                            {docSections.map((section) => (
                              <div key={section.label || "all"}>
                                {section.label && <div className="mc-section-label">{section.label.toUpperCase()}</div>}
                                <div className="mc-pdfs-grid">
                                  {section.pdfs.map((resource) => (
                                    <PdfCard
                                      key={resource.id}
                                      resource={resource}
                                      isBookmarked={bookmarkedIds.has(resource.id)}
                                      bookmarkBusy={bookmarkBusyId === resource.id}
                                      onOpen={(r) => handleOpen(r.shareToken)}
                                      onToggleBookmark={toggleBookmark}
                                      onOpenActions={openCardActions}
                                      onOpenProfile={openProfile}
                                      isUserUni={!!(userUniId && resource.universityId && String(resource.universityId) === String(userUniId))}
                                    />
                                  ))}
                                </div>
                              </div>
                            ))}
                            {!docsExpanded && visiblePdfs.length > DOCS_PAGE && (
                              <button className="mc-showall" onClick={() => setDocsExpanded(true)}>
                                {resourcesHasMore ? "Show more documents" : `Show all ${visiblePdfs.length} documents`}
                              </button>
                            )}
                            {docsExpanded && resourcesHasMore && (
                              <button className="mc-showall" onClick={loadMoreResources} disabled={resourcesLoadingMore}>
                                {resourcesLoadingMore ? "Loading…" : "Load more documents"}
                              </button>
                            )}
                          </>
                        )}
                      </>
                    )}
                  </>
                )}
          </div>
        </div>
      )}

      <CircleSheet open={filterOpen} onClose={() => setFilterOpen(false)} title="Filters" kind="Community">
        {[
          { key: "level", label: "Level", options: levelOptions, allLabel: "All levels" },
          { key: "subject", label: "Subject", options: subjects, allLabel: "All subjects" },
          { key: "university", label: "School", options: schoolOptions, allLabel: "All schools" },
        ].filter((g) => g.options.length > 0).map((g) => (
          <div key={g.key} className="mc-fgroup">
            <div className="mc-fgroup-label">{g.label}</div>
            <div className="mc-fchips">
              <button className={filters[g.key] === "all" ? "on" : ""} onClick={() => setFilters((f) => ({ ...f, [g.key]: "all" }))}>{g.allLabel}</button>
              {g.options.map((o) => (
                <button key={o} className={filters[g.key] === o ? "on" : ""} onClick={() => setFilters((f) => ({ ...f, [g.key]: o }))}>{o}</button>
              ))}
            </div>
          </div>
        ))}
        {activeFilterCount > 0 && (
          <button className="mc-clearbtn" style={{ marginTop: 16 }} onClick={() => { clearFilters(); setFilterOpen(false); }}>
            <McIcon name="x" size={11} /> Clear all filters
          </button>
        )}
      </CircleSheet>

      {hubToast}

      {showFab && activeTab === "library" && (
        <div onClick={() => setShowFab(false)} className="mc-fab-overlay fixed inset-0 z-[998] bg-black/50" style={{ animation: "fade-up 0.15s ease" }} />
      )}

      <div className="mc-fab-container fixed bottom-24 right-6 z-[999] flex flex-col items-end gap-3">
        {showFab && activeTab === "library" && (
          <>
            <FabAction
              icon="📎"
              label="Upload to Space"
              subtitle="PDF, Image, DOCX, Note, AI tools…"
              onClick={() => { openUpload(); setShowFab(false); }}
            />
            <FabAction
              icon="📁"
              label="Create New Space"
              subtitle="Organize your study materials"
              onClick={() => { setShowCreateFolder(true); setShowFab(false); }}
            />
          </>
        )}
        {activeTab === "library" && (
          <button
            onClick={() => { haptics.selection(); setShowFab((v) => !v); }}
            className={`mc-fab${showFab ? " open" : ""}${fabMini && !showFab ? " mini" : ""}`}
            title="Quick actions"
          >
            <span className="mc-fab-plus"><McIcon name="plus" /></span>
            <span>New</span>
          </button>
        )}
      </div>

      {/* My Circle sheets */}
      <CardActionSheet
        open={!!actionTarget && !showReport}
        onClose={() => setActionTarget(null)}
        target={actionTarget}
        onShare={handleActionShare}
        onReport={handleActionReport}
      />
      {shareSheet}
      {fileActionSheets}
      <ReportSheet
        open={showReport}
        onClose={() => { setShowReport(false); setActionTarget(null); }}
        target={actionTarget}
        onSubmit={handleReportSubmit}
      />
      <ProfileSheet
        open={!!profileOwner}
        onClose={() => setProfileOwner(null)}
        owner={profileOwner}
        folders={profileFolders}
        documents={profileDocs}
        onOpenFolder={openFolder}
      />
      <RecycleBinSheet
        open={recycleBinOpen}
        onClose={() => setRecycleBinOpen(false)}
        items={recycleItems}
        onRestore={handleRestoreTrash}
        onPurge={handlePurgeTrash}
        busyId={recycleBinBusyId}
      />
      <CircleSheet open={!!deleteTarget} onClose={() => setDeleteTarget(null)} title={deleteTarget?.name} kind="Space">
        <p className="mc-sheet-hint">
          This space and its items will be moved to the Recycle Bin. You can restore it any time within <b>30 days</b>.
        </p>
        <button className="mc-act-row danger" onClick={confirmSpaceDelete}>
          <McIcon name="trash" />
          <div>
            <div className="mc-r-t">Move to Recycle Bin</div>
            <div className="mc-r-s">Restorable for 30 days, then removed forever</div>
          </div>
        </button>
        <button className="mc-act-row" onClick={() => setDeleteTarget(null)}>
          <McIcon name="x" />
          <div><div className="mc-r-t">Cancel</div></div>
        </button>
      </CircleSheet>

      <CircleSheet open={suggestOpen} onClose={() => setSuggestOpen(false)} title="Archive unused spaces" kind="Suggestion">
        <p className="mc-sheet-hint">These spaces had no reviews or edits for 30+ days. Archiving hides them from Home and Daily Review. Nothing is deleted.</p>
        {suggestions.map((x) => (
          <label key={x.id} className="mc-sugg-row">
            <input
              type="checkbox"
              checked={suggestSel.includes(x.id)}
              onChange={() => setSuggestSel((prev) => prev.includes(x.id) ? prev.filter((i) => i !== x.id) : [...prev, x.id])}
            />
            <span><b>{x.name}</b><small>{x.itemCount} item{x.itemCount === 1 ? "" : "s"} · idle {x.daysIdle} days</small></span>
          </label>
        ))}
        <button className="mc-act-row" onClick={archiveSuggested} disabled={!suggestSel.length}>
          <McIcon name="inbox" />
          <div><div className="mc-r-t">Archive {suggestSel.length || ""} selected</div></div>
        </button>
        <button className="mc-act-row" onClick={dismissSuggestions}>
          <McIcon name="x" />
          <div><div className="mc-r-t">Not now</div><div className="mc-r-s">Don't suggest again for 7 days</div></div>
        </button>
      </CircleSheet>
      {uploadWizard}
      {createFolderModal}
      {bookmarkPicker}
    </div>
  );
}

function FabAction({ icon, label, subtitle, onClick }) {
  return (
    <div onClick={onClick} className="flex cursor-pointer items-center gap-3" style={{ animation: "fabslide 0.2s ease" }}>
      <div className="rounded-xl border border-gold-border bg-hub-surface px-3.5 py-2 text-right shadow-lg">
        <div className="whitespace-nowrap text-[13px] font-bold text-gold">{label}</div>
        <div className="whitespace-nowrap text-[10px] text-hub-text-dim">{subtitle}</div>
      </div>
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-gold-border bg-gold-dim text-lg">
        {icon}
      </div>
    </div>
  );
}


// Resolves due MCQ items (spaced review / adaptive drill both collapse into
// this) then hands them to StreakSurvival in practice mode — one engine.
function DueItemsSession({ subject, resourceIds, weakFirst, recall, onBack, onStreakUpdate, onXpUpdate }) {
  const [items, setItems] = useState(null); // null=loading, []=empty
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams();
    if (subject) params.set('subject', subject);
    if (resourceIds?.length) params.set('resourceIds', resourceIds.join(','));
    if (weakFirst) params.set('limit', '30');
    try {
      const authData = JSON.parse(localStorage.getItem('scholars-circle-auth') || '{}');
      fetch(`${API_BASE}/api/resources/fsrs/due-mcqs?${params.toString()}`, {
        headers: { Authorization: `Bearer ${authData.authToken}` },
      })
        .then((r) => (r.ok ? r.json() : { items: [] }))
        .then((data) => {
          if (cancelled) return;
          let list = (data.items || []).filter((i) => i.mcq);
          if (weakFirst) list = [...list].sort((a, b) => (b.lapses || 0) - (a.lapses || 0));
          setItems(list.map((i) => ({
            mcq: i.mcq, pageIndex: i.pageIndex, resourceId: i.resourceId,
            itemType: i.itemType || 'mcq', topic: i.topic, subject: i.subject,
            state: i.state, stability: i.stability, difficulty: i.difficulty, dueAt: i.dueAt,
          })));
        })
        .catch(() => { if (!cancelled) setFailed(true); });
    } catch { setFailed(true); }
    return () => { cancelled = true; };
  }, [subject, resourceIds, weakFirst]);

  if (failed || (items && items.length === 0)) {
    return (
      <div style={{ position: 'fixed', inset: 0, zIndex: 9999, background: 'var(--c-060818)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 14, color: 'var(--c-8b8fc0)' }}>
        <div style={{ fontSize: 40 }}>✅</div>
        <div style={{ fontSize: 15, fontWeight: 600 }}>{failed ? 'Could not load review items' : 'Nothing due right now'}</div>
        <button onClick={onBack} style={{ padding: '10px 24px', borderRadius: 10, border: 'none', background: '#DAA520', color: '#000', fontWeight: 700, cursor: 'pointer' }}>Back</button>
      </div>
    );
  }
  if (!items) {
    return (
      <div style={{ position: 'fixed', inset: 0, zIndex: 9999, background: 'var(--c-060818)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--c-8b8fc0)' }}>
        <div style={{ fontSize: 14 }}>Loading questions…</div>
      </div>
    );
  }
  return <StreakSurvival items={items} mode="practice" heartsExempt={!!recall} onBack={onBack} onStreakUpdate={onStreakUpdate} onXpUpdate={onXpUpdate} />;
}

import { API_BASE } from "../../lib/constants";