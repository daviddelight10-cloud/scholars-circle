import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useParams, useNavigate, useLocation } from "react-router-dom";
import { ChevronLeft, Share2 } from "lucide-react";
import { getResourceByShareToken, unbookmarkResource } from "../lib/resourcesApi";
import { ensureAppSession } from "../lib/authToken.js";
import { formatViewCount } from "../lib/researchUtils";
import { formatRelativeDate } from "./research-hub/constants.js";
import { createLiveRoom } from "./live-quiz/liveQuizApi.js";
import { examFromResource } from "./exam/examApi.js";
import ExamRunner from "./exam/ExamRunner.jsx";
import ResourceViewer from "./ResourceViewer";
import PracticeSheet from "./research-hub/PracticeSheet.jsx";
import ShareSheet from "./research-hub/ShareSheet.jsx";
import SaveToSpaceSheet from "./research-hub/SaveToSpaceSheet.jsx";
import { useMaterialGenerate, extractResourceText } from "./research-hub/useMaterialGenerate.js";
import { canUse } from "../lib/freeTier.js";
import { authFetch } from "../lib/authToken.js";
import { API_BASE } from "../lib/constants.js";
import EmptyState from "./research-hub/EmptyState.jsx";
import { IC } from "./research-hub/spaceRowIcons.jsx";
import { ProgressRing } from "./research-hub/spaceRowUi.jsx";
import "../research-hub.css";

function getAuth() {
  try {
    return JSON.parse(localStorage.getItem("scholars-circle-auth") || "{}");
  } catch {
    return {};
  }
}

const questionCount = (v) => {
  if (!v) return 0;
  if (v.questionCount != null) return v.questionCount;
  try {
    const raw = v.mcqData ?? v.flashcardData;
    const data = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (Array.isArray(data)) return data.length;
    if (Array.isArray(data?.questions)) return data.questions.length;
  } catch {}
  return 0;
};

const buildVariants = (file, derived) => {
  const variants = { summary: null, mcq: null, exam: null };
  for (const d of derived || []) {
    if (d.contentType === "mcq") variants.mcq = d;
    else if (d.contentType === "exam") variants.exam = d;
    else if (d.contentType === "pdf" && d.fileName?.startsWith("[AI] Summary")) variants.summary = d;
    else if (d.contentType === "note" && d.title?.startsWith("[AI] Summary")) variants.summary = d;
    else if (d.contentType === "pdf" && d.description && d.title === file.title) variants.summary = d;
  }
  return variants;
};

const isAiSummaryItem = (r) =>
  (r?.contentType === "pdf" || r?.contentType === "note") &&
  (r?.fileName?.startsWith("[AI] Summary") || r?.title?.startsWith("[AI] Summary"));

/**
 * Shared material landing view (/resources/:token) — public link target.
 * Mirrors SharedFolderView: hero + a single file row that opens the same
 * practice sheet, with a "Save to my space" CTA. The viewer itself stays
 * ResourceViewer, rendered inline like the folder view does.
 */
export default function SharedResourceView({ tokenOverride, initialSheetOpen = false, onBack } = {}) {
  const params = useParams();
  const token = tokenOverride || params.token;
  const navigate = useNavigate();
  const location = useLocation();
  const [resource, setResource] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [viewerToken, setViewerToken] = useState(null);
  const [auth, setAuth] = useState(getAuth);
  const isAuthenticated = !!auth.authToken;

  // OAuth returns and cleared-storage sessions land here with a live
  // Supabase session but no scholars-circle-auth — recover it once.
  useEffect(() => {
    if (auth.authUser) return;
    let live = true;
    ensureAppSession().then((u) => {
      if (live && u) setAuth(getAuth());
    });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [bookmarked, setBookmarked] = useState(false);
  const [savedFolderId, setSavedFolderId] = useState(null);
  const [bookmarkBusy, setBookmarkBusy] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(initialSheetOpen);
  const [goingLive, setGoingLive] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [saveSheetOpen, setSaveSheetOpen] = useState(false);
  const [examTake, setExamTake] = useState(null); // exam resource being taken from the shared page
  const [savePurpose, setSavePurpose] = useState("save"); // "save" | "study" — drives the toast
  const [descExpanded, setDescExpanded] = useState(false);
  const [toast, setToast] = useState(null);
  // Real generation infrastructure — the same self-contained hook My Space
  // uses, so practice tiles here are as live as there.
  const gen = useMaterialGenerate();
  const [preparingStudy, setPreparingStudy] = useState(false);
  const pendingActionRef = useRef(null);

  useEffect(() => {
    let alive = true;
    getResourceByShareToken(token)
      .then((data) => {
        if (!alive) return;
        setResource(data);
        setBookmarked(!!data.bookmarked);
        setSavedFolderId(data.bookmarkFolderId || null);
        setLoading(false);
      })
      .catch((err) => {
        if (!alive) return;
        setError(err.message || "Failed to load material");
        setLoading(false);
      });
    return () => { alive = false; };
  }, [token]);

  const toastTimer = useRef(null);
  const say = useCallback((msg) => {
    setToast(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2600);
  }, []);

  // Generation failures surface as a toast — silently swallowed errors are
  // exactly the "does nothing" experience this wiring exists to kill.
  useEffect(() => {
    if (gen.genError) { say(gen.genError); gen.clearError(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gen.genError, say]);

  const loginRedirect = useCallback(() => {
    navigate("/login?redirect=" + encodeURIComponent(`/resources/${token}`));
  }, [navigate, token]);

  // In-app navigations leave a history entry we can pop back to; a link
  // opened fresh (new tab, external app) has key "default" — then the exit
  // is /app for members and the landing page for guests, never the bare
  // /resources route that strands users outside the shell.
  const goBack = useCallback(() => {
    if (onBack) { onBack(); return; }
    if (location.key !== "default") navigate(-1);
    else navigate(isAuthenticated ? "/app" : "/");
  }, [onBack, location.key, navigate, isAuthenticated]);

  // Deep-link into the app's research-hub tab — with the space open when we
  // know it — instead of the standalone /resources mount of ResearchHub.
  const openMySpace = useCallback((folderId) => {
    const detail = { tab: "space", ...(folderId ? { folderId } : {}) };
    window.__sc_pending_hub_tab = detail;
    window.dispatchEvent(new CustomEvent("sc-open-research-hub", { detail }));
    navigate("/app");
  }, [navigate]);

  const isOwner = !!auth.authUser?.id && String(resource?.uploadedBy) === String(auth.authUser.id);

  // Normalize into the file+variants shape the practice sheet expects.
  // The shared item can be a source file, a derived variant (quiz/summary
  // shared directly → show its parent), or a standalone item.
  const file = useMemo(() => {
    if (!resource) return null;
    const parent = resource.sourceResource;
    if (resource.sourceResourceId && parent && parent.linkShared !== false) {
      return { ...parent, variants: buildVariants(parent, parent.derivedResources) };
    }
    const variants = buildVariants(resource, resource.derivedResources);
    if (!variants.mcq && resource.contentType === "mcq") variants.mcq = resource;
    if (!variants.exam && resource.contentType === "exam") variants.exam = resource;
    if (!variants.summary && isAiSummaryItem(resource)) variants.summary = resource;
    return { ...resource, variants };
  }, [resource]);

  // The bookmarkable id — saving a shared variant should save its source
  // material so the cascade picks up every study tool under it.
  const saveTargetId = file?.id || resource?.id;

  const handleToggleBookmark = useCallback(async () => {
    if (!resource || !saveTargetId) return;
    if (!isAuthenticated) { loginRedirect(); return; }
    if (!bookmarked) {
      // No loose saves — picking a space is required, same as My Space.
      setSavePurpose("save");
      setSaveSheetOpen(true);
      return;
    }
    setBookmarkBusy(true);
    try {
      await unbookmarkResource(saveTargetId);
      setBookmarked(false);
      say("Removed from your space");
    } catch {
      say("Couldn't update — try again");
    } finally {
      setBookmarkBusy(false);
    }
  }, [resource, saveTargetId, bookmarked, isAuthenticated, loginRedirect, say]);

  // After SaveToSpaceSheet bookmarks into the chosen space. A study tap that
  // was waiting on the save continues automatically — save-first, then practice.
  const handleSaved = useCallback((result, folderId, folderName) => {
    setBookmarked(true);
    setSavedFolderId(folderId || null);
    const extra = (result?.bookmarkedIds?.length || 1) - 1;
    const into = folderName ? ` to "${folderName}"` : "";
    const pending = pendingActionRef.current;
    pendingActionRef.current = null;
    if (savePurpose === "study") {
      say(pending ? `Saved${into} ✓ — starting…` : `Saved${into} ✓`);
    } else {
      say(extra > 0
        ? `Material + ${extra} study tool${extra > 1 ? "s" : ""} saved${into} ✓`
        : `Saved${into} ✓`);
    }
    if (pending) setTimeout(pending, 400);
  }, [say, savePurpose]);

  // Study-action gate: guests log in; members who haven't saved the material
  // save it into a space first — then the action they tapped continues on its
  // own (handleSaved runs the pending action). Owners and savers go straight in.
  const withStudyAccess = useCallback((action) => {
    if (!isAuthenticated) { loginRedirect(); return; }
    if (!bookmarked && !isOwner) {
      pendingActionRef.current = action;
      setSavePurpose("study");
      setSaveSheetOpen(true);
      return;
    }
    action();
  }, [isAuthenticated, bookmarked, isOwner, loginRedirect]);

  // Receives the generated study-tool payload from useMaterialGenerate and
  // persists it through the canonical endpoint (auto-bookmarks into the
  // saver's space), then lands the student directly in what they waited for.
  const handleGenSave = useCallback(async (payload) => {
    try {
      const res = await authFetch(`${API_BASE}/api/resources/study-tool-save`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Couldn't save the generated material");
      // Refresh in the background so the practice sheet's variants pick up
      // the new study tool when the student comes back to it.
      getResourceByShareToken(token).then((fresh) => {
        setResource(fresh);
        setBookmarked((b) => b || !!fresh.bookmarked);
      }).catch(() => {});
      if (data?.shareToken) {
        setViewerToken(data.shareToken);
      } else {
        setSheetOpen(true);
        say("Ready ✓ — tap practice to start");
      }
    } catch (e) {
      say(e.message || "Couldn't save — try again");
    }
  }, [token, say]);

  // Ungated generation core — callers inside a gate use this directly so a
  // continued action never re-opens the save sheet on a stale closure.
  const startGeneration = useCallback((f, kind) => {
    const target = f || file;
    if (!target || gen.generatingId) return;
    const feature = kind === "summary" ? "summary" : "mcqGen";
    if (!canUse(feature)) {
      say(`Free plan limit reached — upgrade for unlimited ${kind === "summary" ? "summaries" : "practice questions"}`);
      return;
    }
    gen.generate(target, kind, handleGenSave);
  }, [file, gen, handleGenSave, say]);

  const handleGenerate = useCallback((f, kind) => {
    withStudyAccess(() => startGeneration(f, kind));
  }, [withStudyAccess, startGeneration]);

  // Guided study — same launch path My Space uses: extract the document and
  // hand it to the app-level study surface. Inside the orb portal the portal
  // closes first, or the study surface would open underneath it.
  const handleGuidedStudy = useCallback((f) => {
    withStudyAccess(async () => {
      const target = f || file;
      if (!target || preparingStudy) return;
      if (!canUse("guidedStudy")) {
        say("Free plan: Guided Study limit reached — upgrade for unlimited");
        return;
      }
      setPreparingStudy(true);
      try {
        const { text, images, pageStarts } = await extractResourceText(target);
        const content = (text || "").trim();
        if (!content && !images?.length) { say("Couldn't extract text from this file"); return; }
        window.dispatchEvent(new CustomEvent("sc-open-study", {
          detail: {
            topic: target.title,
            mode: "auto-roadmap",
            attachment: { name: target.fileName || target.title, content, pageStarts, shareToken: target.shareToken, images: images || [] },
            context: { resourceId: target.id, matches: [{ title: target.title, contentType: target.contentType }] },
          },
        }));
        onBack?.();
      } catch (e) {
        say(e.message || "Couldn't prepare guided study");
      } finally {
        setPreparingStudy(false);
      }
    });
  }, [withStudyAccess, file, preparingStudy, say, onBack]);

  // Mock exam — runs inline when an exam variant exists. Without one the
  // honest first step is building the question pool it draws from.
  const handleExamSim = useCallback((examOrFile) => {
    withStudyAccess(() => {
      if (!isAuthenticated) return;
      const examRes = examOrFile?.contentType === "exam" && examOrFile?.mcqData ? examOrFile : file?.variants?.exam;
      if (examRes?.mcqData) { setExamTake(examRes); return; }
      if (!gen.generatingId) {
        say("Building your question pool first — the mock exam unlocks after");
        startGeneration(file, "mcqs");
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [withStudyAccess, file, isAuthenticated, startGeneration, gen.generatingId, say]);

  const handleGoLive = useCallback(async (f) => {
    if (!isAuthenticated) { loginRedirect(); return; }
    const mcq = f?.variants?.mcq;
    if (!mcq || goingLive) return;
    setGoingLive(true);
    say("Creating live session…");
    try {
      const [res] = await Promise.all([
        createLiveRoom(mcq.id),
        import("./live-quiz/LiveQuizPage"),
      ]);
      navigate(`/live/${res.code}`, { state: { ticket: res.ticket, roomId: res.roomId, returnTo: `/resources/${token}` } });
    } catch (e) {
      say(e.message || "Couldn't start live session");
    } finally {
      setGoingLive(false);
    }
  }, [isAuthenticated, goingLive, loginRedirect, navigate, say, token]);

  const shareTarget = useMemo(() => resource && ({
    type: "resource",
    id: resource.id,
    shareToken: resource.shareToken || token,
    title: file?.title || resource.title,
    meta: [resource.subject, resource.courseCode].filter(Boolean).join(" · "),
    contentType: resource.contentType,
    linkShared: resource.linkShared,
    isOwner,
  }), [resource, file, token, isOwner]);

  if (examTake) {
    return (
      <ExamRunner
        exam={examFromResource(examTake)}
        examResourceId={examTake.id}
        sourceTitle={file?.title || examTake.title}
        onBack={() => setExamTake(null)}
      />
    );
  }

  if (viewerToken) {
    return <ResourceViewer token={viewerToken} onBack={() => setViewerToken(null)} />;
  }

  if (loading) {
    return (
      <div className="mc-root" style={{ minHeight: "100dvh", background: "var(--app-bg)" }}>
        <div style={{ padding: "80px 20px", textAlign: "center", color: "var(--app-dim)", fontSize: 14 }}>
          Loading shared material…
        </div>
      </div>
    );
  }

  if (error || !resource || !file) {
    return (
      <div className="mc-root" style={{ minHeight: "100dvh", background: "var(--app-bg)" }}>
        <div style={{ padding: "80px 20px", textAlign: "center" }}>
          <div style={{ fontSize: 44, marginBottom: 12 }}>🔒</div>
          <div style={{ fontSize: 15, fontWeight: 800, color: "var(--app-text)", marginBottom: 6 }}>Material not accessible</div>
          <div style={{ fontSize: 13, color: "var(--app-faint)", marginBottom: 18 }}>{error || "The owner may have turned off link sharing, or this link expired."}</div>
          <button
            onClick={goBack}
            style={{ padding: "10px 22px", background: "rgba(255,179,0,0.12)", border: "1px solid rgba(255,179,0,0.35)", borderRadius: "10px", fontSize: 13, fontWeight: 800, color: "#FFB300", cursor: "pointer" }}
          >
            {isAuthenticated ? "Go to My Space" : "Back home"}
          </button>
        </div>
      </div>
    );
  }

  const ownerName = resource.uploader?.username || "a scholar";
  const metaLine = [resource.subject, resource.courseCode].filter(Boolean).join(" · ");
  const mcqQCount = questionCount(file.variants?.mcq);
  const hasSummary = !!file.variants?.summary;
  const tools = [file.variants?.mcq ? IC.pencil : null, hasSummary ? IC.notes : null].filter(Boolean);

  return (
    <div className="mc-root" style={{ minHeight: "100dvh", background: "var(--app-bg)" }}>
      <div className="mx-auto w-full max-w-[1400px]" style={{ paddingBottom: "96px" }}>

        {/* Header */}
        <div className="sp-header px-5 md:px-8 lg:px-12">
          <div className="sp-navrow">
            <div className="sp-navside">
              <button
                onClick={goBack}
                aria-label="Back"
                className="sp-navbtn"
              >
                <ChevronLeft size={22} strokeWidth={2.2} />
              </button>
            </div>
            <div className="sp-navtitle">
              <div className="sp-navtitle-eyebrow">Shared Material</div>
              <div className="sp-navtitle-main">
                {metaLine || file.title}
              </div>
            </div>
            <div className="sp-navside sp-navside-end">
              <button
                onClick={() => setShareOpen(true)}
                aria-label="Share this material"
                className="sp-navbtn"
              >
                <Share2 size={18} strokeWidth={2} />
              </button>
            </div>
          </div>
        </div>

        {/* Hero */}
        <div className="px-5 md:px-8 lg:px-12">
          <div className="sp-hero">
            <div className="sp-hero-glow-a" />
            <div className="sp-hero-glow-b" />
            <div className="relative">
              <div className="mb-3 flex items-center gap-2">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full" style={{ background: "#F5A623" }} />
                <span className="text-[9px] font-bold uppercase tracking-[0.2em]" style={{ color: "#F5A623" }}>Shared Material</span>
              </div>
              <h2 className="sp-hero-title">{file.title}</h2>
              <p className="sp-hero-sub">
                Shared by {ownerName}{resource.university?.name ? ` · ${resource.university.name}` : ""}
              </p>
              <div className="mt-4 flex flex-wrap items-center gap-2 relative">
                {isOwner ? (
                  <button
                    onClick={() => openMySpace(resource.folderId)}
                    className="rounded-xl px-5 py-2.5 text-[13px] font-bold transition-all active:scale-95"
                    style={{ background: "var(--app-tint-med)", color: "var(--app-text)", border: "1px solid var(--app-tint-med)", cursor: "pointer" }}
                  >
                    Open in My Space
                  </button>
                ) : (
                  <button
                    onClick={bookmarked ? () => openMySpace(savedFolderId) : handleToggleBookmark}
                    disabled={bookmarkBusy}
                    className="rounded-xl px-5 py-2.5 text-[13px] font-bold transition-all active:scale-95"
                    style={{
                      background: bookmarked ? "var(--app-tint-med)" : "linear-gradient(135deg,#d98f0f,#F5A623)",
                      color: bookmarked ? "var(--app-text)" : "var(--app-ink)",
                      border: bookmarked ? "1px solid var(--app-tint-med)" : "none",
                      cursor: bookmarkBusy ? "wait" : "pointer",
                      opacity: bookmarkBusy ? 0.6 : 1,
                    }}
                  >
                    {bookmarkBusy ? "Saving…" : bookmarked ? "✓ Saved — open My Space" : isAuthenticated ? "☆ Save to my space" : "🔑 Log in to save"}
                  </button>
                )}
                <button
                  onClick={() => setSheetOpen(true)}
                  className="rounded-xl px-5 py-2.5 text-[13px] font-bold transition-all active:scale-95"
                  style={{ background: "var(--app-tint-med)", color: "var(--app-text)", border: "1px solid var(--app-tint-med)", cursor: "pointer" }}
                >
                  ⚡ Practice
                </button>
              </div>
            </div>
            <div className="sp-hero-stats relative">
              <div>
                <div className="sp-hero-stat-num">{formatViewCount(resource.viewCount || 0)}</div>
                <div className="sp-hero-stat-label">Views</div>
              </div>
              <div className="sp-hero-divider" />
              <div>
                <div className="sp-hero-stat-num">{mcqQCount || "—"}</div>
                <div className="sp-hero-stat-label">Questions</div>
              </div>
              <div className="sp-hero-divider" />
              <div>
                <div className="sp-hero-stat-num">{hasSummary ? "✓" : "—"}</div>
                <div className="sp-hero-stat-label">Summary</div>
              </div>
            </div>
          </div>
        </div>

        {/* The material — tap to open the practice sheet */}
        <div className="mt-4 grid grid-cols-1 gap-2 px-5 md:grid-cols-2 md:px-8 lg:px-12 xl:grid-cols-3">
          <div
            className="sp-row sp-fade-up"
            role="button"
            tabIndex={0}
            aria-label={`Open ${file.title}`}
            onClick={() => setSheetOpen(true)}
            onKeyDown={(e) => {
              if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
                e.preventDefault();
                setSheetOpen(true);
              }
            }}
          >
            <ProgressRing pct={0} />
            <div className="sp-row-body">
              <div className="sp-row-title-row">
                <p className="sp-row-title">{file.title}</p>
              </div>
              <div className="sp-row-meta">
                {metaLine && <><span className="sub">{metaLine}</span><span>·</span></>}
                <span>{formatRelativeDate(file.createdAt)}</span>
                <span>·</span>
                {IC.eye}
                <span>{formatViewCount(file.viewCount || 0)}</span>
                <span className="grow" />
                {tools.length > 0 && <span className="sp-row-tools">{tools.map((t, ti) => <span key={ti}>{t}</span>)}</span>}
              </div>
            </div>
            <span style={{ color: "var(--app-faint)", flexShrink: 0, display: "flex" }}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m9 6 6 6-6 6" />
              </svg>
            </span>
          </div>
          {resource.description && (
            <div className="col-span-full mt-1 px-1" style={{ color: "var(--app-dim)", fontSize: 13, lineHeight: 1.6 }}>
              <div
                style={descExpanded
                  ? { whiteSpace: "pre-wrap" }
                  : { display: "-webkit-box", WebkitLineClamp: 3, WebkitBoxOrient: "vertical", overflow: "hidden", whiteSpace: "pre-wrap" }}
              >
                {resource.description}
              </div>
              {resource.description.length > 180 && (
                <button
                  onClick={() => setDescExpanded((v) => !v)}
                  style={{ background: "none", border: "none", color: "#F5A623", fontSize: 12, fontWeight: 700, cursor: "pointer", padding: "4px 0" }}
                >
                  {descExpanded ? "Show less" : "Show more"}
                </button>
              )}
            </div>
          )}
        </div>

        <div className="px-5 md:px-8 lg:px-12 mt-6">
          <EmptyState
            icon="💡"
            title="Tap the card to practice"
            message="Practice questions, guided study, summaries and live quizzes open from the practice menu."
          />
        </div>

        {/* Report / legal — the copyright form is public, no account needed */}
        <div className="px-5 md:px-8 lg:px-12 mt-8" style={{ textAlign: "center" }}>
          <button
            onClick={() => navigate(`/copyright?u=${encodeURIComponent(window.location.href)}`)}
            style={{ background: "none", border: "none", color: "#4a5080", fontSize: 11.5, fontWeight: 600, cursor: "pointer", padding: 0 }}
          >
            ⚑ Report this content
          </button>
        </div>
      </div>

      {/* Practice sheet — same one My Space uses, with the same live actions */}
      <PracticeSheet
        file={sheetOpen ? file : null}
        onClose={() => setSheetOpen(false)}
        onOpen={(t) => withStudyAccess(() => setViewerToken(t))}
        onGenerate={handleGenerate}
        onGuidedStudy={handleGuidedStudy}
        onExamSimulation={handleExamSim}
        onGoLive={(f) => withStudyAccess(() => handleGoLive(f))}
        goingLive={goingLive}
        generating={gen.generatingId != null && gen.generatingId === file?.id}
        preparingStudy={preparingStudy}
        onJoinLive={(code) => (isAuthenticated ? navigate(`/live/${code}`, { state: { returnTo: `/resources/${token}` } }) : loginRedirect())}
      />

      {/* Generation progress — the sheet closes when a tile is tapped, so the
          wait needs its own visible surface or generation feels like nothing */}
      {(gen.generatingId || gen.genProgress) && (
        <div
          className="fixed bottom-24 left-1/2 z-[1002] flex -translate-x-1/2 items-center gap-2.5 rounded-full border px-4 py-2.5 text-[13px] font-semibold shadow-lg"
          style={{ background: "var(--app-surface)", borderColor: "rgba(245,166,35,0.45)", color: "var(--app-text)", maxWidth: "calc(100vw - 32px)" }}
          role="status"
        >
          <span className="h-2 w-2 animate-pulse rounded-full" style={{ background: "#F5A623", flexShrink: 0 }} />
          <span style={{ whiteSpace: "normal" }}>{gen.genProgress || "Generating…"}</span>
        </div>
      )}

      {/* Save — pick a space (or create one) before the material lands */}
      <SaveToSpaceSheet
        open={saveSheetOpen}
        resource={file ? { id: saveTargetId, title: file.title, subject: resource.subject } : null}
        onClose={() => setSaveSheetOpen(false)}
        onSaved={handleSaved}
        notify={say}
      />

      {/* Re-share */}
      <ShareSheet
        open={shareOpen}
        onClose={() => setShareOpen(false)}
        target={shareTarget}
        notify={say}
        onRequireAuth={loginRedirect}
        onOpenDestination={(dest) => {
          window.__sc_pending_feed_tab = dest === "chats" ? "chats" : "feed";
          window.dispatchEvent(new CustomEvent("sc-open-feed"));
          navigate("/app");
        }}
      />

      {/* Toast */}
      {toast && (
        <div
          className="fixed bottom-24 left-1/2 z-[1002] flex -translate-x-1/2 items-center gap-2.5 rounded-full border px-4 py-2.5 text-[13px] font-semibold shadow-lg"
          style={{ background: "var(--app-surface)", borderColor: "rgba(245,166,35,0.35)", color: "#F5A623", animation: "fade-up 0.2s ease both", maxWidth: "calc(100vw - 32px)" }}
          role="status"
        >
          <span style={{ whiteSpace: "normal", textAlign: "center" }}>{toast}</span>
        </div>
      )}
    </div>
  );
}
