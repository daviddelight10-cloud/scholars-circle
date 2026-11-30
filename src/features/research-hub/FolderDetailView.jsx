import { useEffect, useMemo, useRef, useState } from "react";
import EmptyState from "./EmptyState";
import LoadingState from "./LoadingState";
import EmbeddedRoadmapView from "../../components/home/EmbeddedRoadmapView";
import SpaceFileCard from "./SpaceFileCard.jsx";
import PracticeSheet from "./PracticeSheet.jsx";
import { getPins, togglePin, prunePins } from "./filePins.js";
import TagEditor from "./TagEditor.jsx";
import SectionPicker from "./SectionPicker.jsx";
import { useOverlayBackClose } from "../../hooks/useOverlayBackClose.js";

export default function FolderDetailView({
  folderDetail, folderLoading, folderDeleted, folderCategorized, activeFolderTab, setActiveFolderTab,
  folderIsOwner, onClose, onShareFolder, onDeleteFolder,
  onUploadToFolder, onToggleFolderBookmark, folderBookmarkedIds, folderBookmarkBusyId,
  bookmarkedIds, bookmarkBusyId, onOpen, onToggleBookmark, onShare, mcqProgress, guidedProgress,
  onSpacedReview, onAdaptiveDrill, onExamSimulation, onExamRegenerate, onPracticeAll,
  onGenerate, generatingId, genProgress, genError, genErrorId, onRetry, onDismissGenError,
  uploadModal, createFolderModal, bookmarkPicker,
  onStartStudying,
  onGuidedStudy, onDeleteResource, canDeleteFile, preparingStudy, onRenameResource, onMoveResource,
  onGoLive, goingLive, onSetCourseCode, onJoinLive,
  onBatchMove, onBatchDelete, onSaveTags,
  onMoveToSection, onRenameSection, onDeleteSection, dueByResource = {},
}) {
  const [sheetFile, setSheetFile] = useState(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [fileSearch, setFileSearch] = useState("");
  const [pins, setPins] = useState([]);
  const [selected, setSelected] = useState(null); // null = off, Set = selection mode
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [tagTarget, setTagTarget] = useState(null); // array of files in the tag editor
  const [tagBusy, setTagBusy] = useState(false);
  const [activeTag, setActiveTag] = useState(null); // tag filter chip
  const [sectionTarget, setSectionTarget] = useState(null); // array of files in the section picker
  const [secMenuFor, setSecMenuFor] = useState(null); // section name with its ⋯ menu open
  const [renamingSection, setRenamingSection] = useState(null); // section name being renamed inline
  const [renameValue, setRenameValue] = useState("");
  const [collapsedMap, setCollapsedMap] = useState({}); // section name -> explicit user collapse choice
  const menuRef = useRef(null);

  // Collapse choices persist per folder — cheap, nonessential, device-local
  const COLLAPSE_KEY = "sc_section_collapsed";
  useEffect(() => {
    if (!folderDetail?.id) { setCollapsedMap({}); return; }
    try {
      setCollapsedMap(JSON.parse(localStorage.getItem(COLLAPSE_KEY) || "{}")[folderDetail.id] || {});
    } catch { setCollapsedMap({}); }
  }, [folderDetail?.id]);

  const isSectionCollapsed = (name, totalFiles) => {
    if (name in collapsedMap) return collapsedMap[name];
    // Default: large folders collapse named sections so the grid stays
    // scannable on a phone; Unsorted (the inbox) always starts open.
    return name !== null && totalFiles > 12;
  };

  const toggleSectionCollapsed = (name, totalFiles) => {
    setCollapsedMap((prev) => {
      const current = name in prev ? prev[name] : (name !== null && totalFiles > 12);
      const next = { ...prev, [name]: !current };
      try {
        const all = JSON.parse(localStorage.getItem(COLLAPSE_KEY) || "{}");
        all[folderDetail.id] = next;
        localStorage.setItem(COLLAPSE_KEY, JSON.stringify(all));
      } catch { /* quota — collapse state is nonessential */ }
      return next;
    });
  };

  // Tag vocabulary in this folder — feeds autocomplete convergence + filter chips
  const tagVocabulary = useMemo(() => {
    const counts = new Map();
    for (const key of ["materials", "mcqs", "summaries", "flashcards"]) {
      for (const f of folderCategorized?.[key] || []) {
        for (const t of f.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
  }, [folderCategorized]);

  const handleSaveTags = async (tags) => {
    if (!tagTarget?.length) return;
    setTagBusy(true);
    try {
      await onSaveTags?.(tagTarget, tags);
      setTagTarget(null);
    } finally {
      setTagBusy(false);
    }
  };

  const selectionMode = selected !== null;
  const toggleSelect = (file) => {
    setSelected((prev) => {
      if (!prev) return prev;
      const next = new Set(prev);
      if (next.has(file.id)) next.delete(file.id);
      else next.add(file.id);
      return next;
    });
  };
  const exitSelection = () => { setSelected(null); setConfirmingDelete(false); };

  // Leaving the folder or switching tabs exits selection mode
  useEffect(() => { exitSelection(); }, [folderDetail?.id, activeFolderTab]);

  // Load this folder's pins and prune ids that no longer exist in it
  useEffect(() => {
    if (!folderDetail?.id) { setPins([]); return; }
    const valid = new Set((folderCategorized?.materials || []).map((f) => f.id));
    setPins(valid.size ? prunePins(folderDetail.id, valid) : getPins(folderDetail.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folderDetail?.id, folderCategorized]);

  const handleTogglePin = (file) => {
    if (!folderDetail?.id || !file?.id) return;
    setPins(togglePin(folderDetail.id, file.id));
  };

  // Device/browser back: close an open practice sheet/menu first, else leave
  // the folder view — the folder sits between the hub and its overlays in the
  // history stack so back steps out one level at a time.
  useOverlayBackClose(() => {
    if (selectionMode) { exitSelection(); return; }
    if (sheetFile) { setSheetFile(null); return; }
    if (menuOpen) { setMenuOpen(false); return; }
    onClose?.();
  }, { open: !!onClose });

  useEffect(() => {
    if (!menuOpen) return;
    const onDocDown = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onDocDown);
    return () => document.removeEventListener("pointerdown", onDocDown);
  }, [menuOpen]);

  const counts = folderCategorized.counts || { materials: 0, summaries: 0, flashcards: 0, mcqs: 0 };

  // Files tab = one card per document: source files plus standalone items
  // with no source. AI-generated variants (MCQs / flashcards / summaries)
  // nest inside their source card as badges and open via the practice sheet.
  const allFiles = useMemo(() => {
    const docs = [...(folderCategorized.materials || [])];
    const seen = new Set(docs.map((d) => d.id));
    for (const list of ["mcqs", "summaries"]) {
      for (const f of folderCategorized[list] || []) {
        // Standalone items the PDF viewer's study tool auto-saves are titled
        // "[AI] …" — keep them out of the Files grid (they live in library).
        if (f.standalone && f.title?.startsWith("[AI]")) { seen.add(f.id); continue; }
        if (f.standalone && !seen.has(f.id)) { docs.push(f); seen.add(f.id); }
      }
    }
    return docs;
  }, [folderCategorized]);

  const files = useMemo(() => {
    // Pinned files float to the top in pin order; the rest keep API order
    const sorted = pins.length
      ? [...allFiles].sort((a, b) => {
          const ai = pins.indexOf(a.id);
          const bi = pins.indexOf(b.id);
          if (ai >= 0 && bi >= 0) return ai - bi;
          if (ai >= 0) return -1;
          if (bi >= 0) return 1;
          return 0;
        })
      : allFiles;
    let out = sorted;
    if (activeTag) out = out.filter((f) => (f.tags || []).includes(activeTag));
    const q = fileSearch.trim().toLowerCase();
    if (!q) return out;
    return out.filter((f) =>
      (f.title || "").toLowerCase().includes(q) ||
      (f.fileName || "").toLowerCase().includes(q) ||
      (f.subject || "").toLowerCase().includes(q) ||
      (f.courseCode || "").toLowerCase().includes(q)
    );
  }, [allFiles, fileSearch, pins, activeTag]);

  // Sections — named groups inside the folder. Files without a section land
  // in Unsorted, which always renders last and open by default. Grouping
  // only activates when at least one file actually has a section: folders
  // stay completely flat (zero chrome) until the user creates structure.
  const sectioned = useMemo(() => {
    if (!files.some((f) => f.section)) return null;
    const order = folderDetail?.sectionOrder || [];
    const groups = new Map();
    const unsorted = [];
    for (const f of files) {
      if (f.section) {
        if (!groups.has(f.section)) groups.set(f.section, []);
        groups.get(f.section).push(f);
      } else unsorted.push(f);
    }
    const names = [
      ...order.filter((n) => groups.has(n)),
      ...[...groups.keys()].filter((n) => !order.includes(n)).sort(),
    ];
    return { names, groups, unsorted };
  }, [files, folderDetail?.sectionOrder]);

  const submitSectionRename = () => {
    const to = renameValue.trim();
    if (!to || !renamingSection) { setRenamingSection(null); return; }
    if (to !== renamingSection) onRenameSection?.(renamingSection, to);
    setRenamingSection(null);
  };

  const allMcqIds = (folderCategorized.allMcqResources || []).map((r) => r.id);
  const generatingFile = generatingId ? allFiles.find((f) => f.id === generatingId) : null;
  // Roadmap is available for every folder — the effective code is the folder's
  // own courseCode, or the caller's personal one for bookmarked folders.
  const effectiveCourseCode = folderDetail?.courseCode || folderDetail?.myCourseCode || "";
  const codeEditable = folderIsOwner || folderBookmarkedIds?.has(folderDetail?.id);
  const masteryPct = folderDetail?.masteryPct || 0;

  const tab = activeFolderTab === "topics" ? "topics" : "materials";
  const levelSem = [folderDetail?.level, folderDetail?.semester].filter(Boolean).join(" · ");

  const menuItem = (label, fn, opts = {}) => (
    <button
      role="menuitem"
      className={`cs-menu-item${opts.danger ? " cs-menu-danger" : ""}`}
      disabled={opts.disabled}
      onClick={() => { setMenuOpen(false); fn?.(); }}
    >
      {label}
    </button>
  );

  if (folderDeleted) {
    return (
      <div className="mx-auto w-full max-w-[1400px]" style={{ paddingBottom: "96px" }}>
        <div className="sp-header px-5 md:px-8 lg:px-12">
          <button
            onClick={onClose}
            aria-label="Back to My Space"
            className="flex h-9 w-9 items-center justify-center rounded-full border text-[var(--app-dim)] transition-colors"
            style={{ background: "var(--app-card)", borderColor: "var(--app-tint-med)" }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M19 12H5" /><path d="M12 19l-7-7 7-7" />
            </svg>
          </button>
        </div>
        <EmptyState
          icon="🗑️"
          title="This space has been deleted"
          message="The owner removed this space and everything in it. Any materials you saved from it are gone too."
        />
      </div>
    );
  }

  return (
    <>
      <div className="mx-auto w-full max-w-[1400px]" style={{ paddingBottom: "96px" }}>

        {/* Sticky app header */}
        <div className="sp-header px-5 md:px-8 lg:px-12">
          <div className="flex items-center justify-between">
            <button
              onClick={onClose}
              aria-label="Back to My Space"
              className="flex h-9 w-9 items-center justify-center rounded-full border text-[var(--app-dim)] transition-colors"
              style={{ background: "var(--app-card)", borderColor: "var(--app-tint-med)" }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M19 12H5" /><path d="M12 19l-7-7 7-7" />
              </svg>
            </button>

            <div className="min-w-0 flex-1 text-center">
              <div className="text-[9px] font-bold uppercase tracking-[0.18em] text-[var(--app-faint)]">Course Space</div>
              <div className="mt-0.5 truncate text-[13px] font-semibold text-[var(--app-text)]">
                {levelSem || folderDetail?.courseCode || folderDetail?.name || ""}
              </div>
            </div>

            <div className="cs-menu-wrap shrink-0" ref={menuRef}>
              <button
                onClick={() => setMenuOpen((o) => !o)}
                className="flex h-9 w-9 items-center justify-center rounded-full border text-[var(--app-dim)] transition-colors"
                style={{ background: "var(--app-card)", borderColor: "var(--app-tint-med)" }}
                aria-label="Space options"
                aria-expanded={menuOpen}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" style={{ pointerEvents: "none" }}>
                  <circle cx="12" cy="5" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="12" cy="19" r="1.5" />
                </svg>
              </button>
              {menuOpen && folderDetail && (
                <div className="cs-menu" role="menu">
                    {!folderIsOwner && folderDetail.visibility !== "private" &&
                      menuItem(
                        folderBookmarkedIds?.has(folderDetail.id) ? "★ Remove from my space" : "☆ Save to my space",
                        () => onToggleFolderBookmark(folderDetail),
                        { disabled: folderBookmarkBusyId === folderDetail.id }
                      )}
                    {folderDetail.shareToken &&
                      menuItem("⤴ Share folder", () => onShareFolder(folderDetail))}
                    {allMcqIds.length > 0 &&
                      menuItem(`▶ Practice all (${counts.mcqs} sets)`, () => onPracticeAll?.())}
                    {allMcqIds.length > 0 &&
                      menuItem("🔁 Spaced review", () => onSpacedReview?.(allMcqIds))}
                    {allMcqIds.length > 0 &&
                      menuItem("� Adaptive drill", () => onAdaptiveDrill?.(allMcqIds))}
                    {allFiles.length > 0 &&
                      menuItem("🎓 Mock exam", () => onExamSimulation?.(allFiles))}
                    {allFiles.length > 0 &&
                      menuItem("☑ Select files", () => setSelected(new Set()))}
                    {folderIsOwner &&
                      menuItem("🗑 Delete folder", () => onDeleteFolder(folderDetail.id), { danger: true })}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Course hero card */}
        <div className="px-5 md:px-8 lg:px-12">
          <div className="sp-hero">
            <div className="sp-hero-glow-a" />
            <div className="sp-hero-glow-b" />
            <div className="relative">
              <div className="mb-3 flex items-center gap-2">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full" style={{ background: "#F5A623" }} />
                <span className="text-[9px] font-bold uppercase tracking-[0.2em]" style={{ color: "#F5A623" }}>Active Course</span>
              </div>
              <h2 className="sp-hero-title">{folderDetail?.courseCode || folderDetail?.name || "Loading…"}</h2>
              <p className="sp-hero-sub">
                {folderDetail?.name && folderDetail?.courseCode
                  ? folderDetail.name
                  : (folderDetail?.description || "Your study space")}
              </p>
              <div className="sp-hero-bar">
                <div style={{ width: `${masteryPct}%` }} />
              </div>
            </div>

            <div className="sp-hero-stats relative">
              <div>
                <div className="sp-hero-stat-num">{allFiles.length}</div>
                <div className="sp-hero-stat-label">Files</div>
              </div>
              <div className="sp-hero-divider" />
              <div>
                <div className="sp-hero-stat-num">{folderDetail?.topicCount || 0}</div>
                <div className="sp-hero-stat-label">Topics</div>
              </div>
              <div className="sp-hero-divider" />
              <div>
                <div className="sp-hero-stat-num">{masteryPct}<span className="text-sm md:text-base">%</span></div>
                <div className="sp-hero-stat-label">Mastered</div>
              </div>
            </div>
          </div>
        </div>

        {/* Tabs */}
        <div className="mt-5 px-5 md:px-8 lg:px-12">
          <div className="sp-tabs" role="tablist" aria-label="Space sections">
            <button
              role="tab"
              aria-selected={tab !== "topics"}
              className={`sp-tab${tab !== "topics" ? " active" : ""}`}
              onClick={() => setActiveFolderTab("materials")}
            >
              Files
            </button>
            <button
              role="tab"
              aria-selected={tab === "topics"}
              className={`sp-tab${tab === "topics" ? " active" : ""}`}
              onClick={() => setActiveFolderTab("topics")}
            >
              Topics
            </button>
          </div>
        </div>

        {/* Search + Add */}
        {tab !== "topics" && (
          <div className="mt-4 flex items-center gap-2 px-5 md:px-8 lg:px-12">
            <div className="sp-search">
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#646E84" strokeWidth="2.4" strokeLinecap="round">
                <circle cx="11" cy="11" r="7" /><path d="M21 21l-4.3-4.3" />
              </svg>
              <input
                type="text"
                value={fileSearch}
                onChange={(e) => setFileSearch(e.target.value)}
                placeholder="Search files…"
                aria-label="Search files in this space"
              />
            </div>
          </div>
        )}

        {/* Tag filter chips — appear only when the folder has tagged files */}
        {tab !== "topics" && tagVocabulary.length > 0 && (
          <div className="mt-2 flex gap-1.5 overflow-x-auto px-5 pb-1 md:px-8 lg:px-12" style={{ scrollbarWidth: "none" }}>
            {tagVocabulary.map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setActiveTag((cur) => (cur === t ? null : t))}
                className={`sp-tagfilter${activeTag === t ? " active" : ""}${t === "past-question" || t === "exam" ? " hot" : ""}`}
              >
                {t === "past-question" ? "📋 " : ""}{t}
              </button>
            ))}
            {activeTag && (
              <button type="button" onClick={() => setActiveTag(null)} className="sp-tagfilter clear">✕ clear</button>
            )}
          </div>
        )}

        {/* Files grid — flat until the folder gains sections, then grouped
            under collapsible headers (Unsorted always last, always starts open) */}
        {tab !== "topics" && (() => {
          // Due cards for this file: review items key off the MCQ variant
          // resource, not the source document — so check both the file's own
          // id and every nested variant id.
          const dueFor = (file) => {
            let n = dueByResource[file.id] || 0;
            for (const v of Object.values(file.variants || {})) {
              if (v?.id) n += dueByResource[v.id] || 0;
            }
            return n;
          };
          const renderFile = (file, i) => (
            <SpaceFileCard
              key={file.id}
              file={file}
              isBookmarked={bookmarkedIds.has(file.id)}
              bookmarkBusy={bookmarkBusyId === file.id}
              onToggleBookmark={onToggleBookmark}
              onShare={onShare}
              onDelete={onDeleteResource}
              canDelete={canDeleteFile?.(file)}
              onRename={onRenameResource}
              onMove={onMoveResource}
              onPractice={(f) => f?.contentType === "exam" ? onOpen?.(f.shareToken) : setSheetFile(f)}
              mcqProgress={mcqProgress}
              index={i}
              isPinned={pins.includes(file.id)}
              dueCount={dueFor(file)}
              onEditTags={(f) => setTagTarget([f])}
              onTogglePin={handleTogglePin}
              onMoveSection={(f) => setSectionTarget([f])}
              selecting={selectionMode}
              selected={selected?.has(file.id)}
              onToggleSelect={toggleSelect}
            />
          );

          const sectionHeader = (name, count) => (
            <div className="sp-sec-head" key={`head-${name || "unsorted"}`}>
              {renamingSection === name ? (
                <div className="sp-sec-rename">
                  <input
                    autoFocus
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") submitSectionRename(); if (e.key === "Escape") setRenamingSection(null); }}
                    maxLength={60}
                    className="sp-sec-rename-input"
                  />
                  <button type="button" className="sp-sec-rename-save" onClick={submitSectionRename}>✓</button>
                  <button type="button" className="sp-sec-rename-cancel" onClick={() => setRenamingSection(null)}>✕</button>
                </div>
              ) : (
                <>
                  <button type="button" className="sp-sec-toggle" onClick={() => toggleSectionCollapsed(name, files.length)}>
                    <span className={`sp-sec-chev${isSectionCollapsed(name, files.length) ? "" : " open"}`}>▸</span>
                    <span className="sp-sec-name">{name || "Unsorted"}</span>
                    <span className="sp-sec-count">{count}</span>
                  </button>
                  {name && folderIsOwner && (
                    <button
                      type="button"
                      className="sp-sec-menubtn"
                      aria-label={`Manage section ${name}`}
                      onClick={() => setSecMenuFor((cur) => (cur === name ? null : name))}
                    >⋯</button>
                  )}
                  {secMenuFor === name && (
                    <>
                      <div className="sp-sec-menu-backdrop" onClick={() => setSecMenuFor(null)} />
                      <div className="sp-sec-menu">
                        <button type="button" onClick={() => { setSecMenuFor(null); setRenamingSection(name); setRenameValue(name); }}>
                          ✏️ Rename
                        </button>
                        <button
                          type="button"
                          className="sp-sec-menu-danger"
                          onClick={() => { setSecMenuFor(null); onDeleteSection?.(name); }}
                        >
                          🗑 Delete section <span className="sp-sec-menu-hint">files stay in Unsorted</span>
                        </button>
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          );

          if (folderLoading) {
            return <div className="mt-4 px-5 md:px-8 lg:px-12"><LoadingState grid count={4} /></div>;
          }
          if (files.length === 0) {
            return (
              <div className="mt-4 px-5 md:px-8 lg:px-12">
                {fileSearch ? (
                  <EmptyState icon="🔍" title={`No files match "${fileSearch}"`} message="Try a different search term." />
                ) : (
                  <EmptyState icon="📄" title="No materials in this space yet." message="Upload PDFs, notes, or other files to get started." />
                )}
              </div>
            );
          }
          if (!sectioned) {
            return (
              <div className="mt-4 grid grid-cols-1 gap-2 px-5 md:grid-cols-2 md:px-8 lg:px-12 xl:grid-cols-3">
                {files.map(renderFile)}
              </div>
            );
          }
          const gridCls = "grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3";
          return (
            <div className="mt-4 px-5 md:px-8 lg:px-12">
              {sectioned.names.map((name) => {
                const groupFiles = sectioned.groups.get(name) || [];
                const collapsed = isSectionCollapsed(name, files.length);
                return (
                  <div key={name} className="sp-sec">
                    {sectionHeader(name, groupFiles.length)}
                    {!collapsed && <div className={gridCls}>{groupFiles.map(renderFile)}</div>}
                  </div>
                );
              })}
              {sectioned.unsorted.length > 0 && (
                <div className="sp-sec">
                  {sectionHeader(null, sectioned.unsorted.length)}
                  {!isSectionCollapsed(null, files.length) && (
                    <div className={gridCls}>{sectioned.unsorted.map(renderFile)}</div>
                  )}
                </div>
              )}
            </div>
          );
        })()}

        {/* Topics roadmap — stays mounted (hidden) so tab switches don't refetch.
            Rendered for every folder; EmbeddedRoadmapView shows the
            course-code setup card when no code exists yet. */}
        {folderDetail && (
          <div
            className="mt-4 px-5 md:px-8 lg:px-12"
            style={{ display: tab === "topics" ? undefined : "none" }}
            aria-hidden={tab !== "topics"}
          >
            {folderLoading ? (
              <LoadingState grid count={4} />
            ) : (
              <EmbeddedRoadmapView
                courseCode={effectiveCourseCode}
                folderId={folderDetail.id}
                folderResources={allFiles}
                onOpenResource={onOpen}
                onStartStudying={onStartStudying}
                onPracticeFile={(f) => f?.contentType === "exam" ? onOpen?.(f.shareToken) : setSheetFile(f)}
                onSetCourseCode={onSetCourseCode}
                codeEditable={codeEditable}
                mcqProgress={mcqProgress}
                fileActions={{
                  bookmarkedIds,
                  bookmarkBusyId,
                  onToggleBookmark,
                  onShare,
                  onDeleteResource,
                  canDeleteFile,
                  onRenameResource,
                }}
              />
            )}
          </div>
        )}
      </div>

      {/* Selection action bar — batch move/delete without leaving the grid */}
      {selectionMode && (
        <div className="sp-selbar" role="toolbar" aria-label="Selection actions">
          {confirmingDelete ? (
            <>
              <span className="sp-selbar-count danger-t">Delete {selected.size}?</span>
              <button
                className="sp-selbar-btn danger"
                onClick={() => { onBatchDelete?.([...selected]); exitSelection(); }}
              >
                Yes, delete
              </button>
              <button className="sp-selbar-btn" onClick={() => setConfirmingDelete(false)}>Cancel</button>
            </>
          ) : (
            <>
              <span className="sp-selbar-count">{selected.size}</span>
              <button
                className="sp-selbar-btn"
                disabled={!selected.size}
                onClick={() => { onBatchMove?.([...selected]); exitSelection(); }}
              >
                📁 Move
              </button>
              <button
                className="sp-selbar-btn"
                disabled={!selected.size}
                onClick={() => { setTagTarget(files.filter((f) => selected.has(f.id))); exitSelection(); }}
              >
                🏷 Tag
              </button>
              <button
                className="sp-selbar-btn"
                disabled={!selected.size}
                onClick={() => { setSectionTarget(files.filter((f) => selected.has(f.id))); exitSelection(); }}
              >
                ▤ Section
              </button>
              <button
                className="sp-selbar-btn danger"
                disabled={!selected.size}
                onClick={() => setConfirmingDelete(true)}
              >
                🗑 Delete
              </button>
              <button
                className="sp-selbar-btn edge"
                onClick={() => setSelected((prev) => new Set(prev && prev.size === files.length ? [] : files.map((f) => f.id)))}
              >
                {selected.size === files.length ? "None" : "All"}
              </button>
              <button className="sp-selbar-btn edge" onClick={exitSelection} aria-label="Done selecting">✕</button>
            </>
          )}
        </div>
      )}

      {/* Drive-style upload FAB — uploads land in this folder */}
      {folderDetail && !selectionMode && (
        <button
          className="sp-uploadfab"
          onClick={() => onUploadToFolder(folderDetail.id)}
          aria-label="Upload material to this folder"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
            <path d="M12 5v14" /><path d="M5 12h14" />
          </svg>
          Upload
        </button>
      )}

      {/* File action sheet */}
      <PracticeSheet
        file={sheetFile}
        onClose={() => setSheetFile(null)}
        onOpen={onOpen}
        onGenerate={onGenerate}
        onGuidedStudy={onGuidedStudy}
        onExamSimulation={onExamSimulation}
        onExamRegenerate={onExamRegenerate}
        onGoLive={onGoLive}
        goingLive={goingLive}
        generating={sheetFile ? generatingId === sheetFile.id : false}
        preparingStudy={preparingStudy}
        mcqProgress={mcqProgress}
        guidedProgress={guidedProgress}
        onJoinLive={onJoinLive}
        dueByResource={dueByResource}
        onSpacedReview={onSpacedReview}
      />

      {/* Guided-study extraction indicator — persists until study opens */}
      {preparingStudy && (
        <div
          className="fixed bottom-24 left-1/2 z-[1002] flex -translate-x-1/2 items-center gap-2.5 rounded-full border px-4 py-2.5 text-[13px] font-semibold shadow-lg"
          style={{ background: "var(--app-surface)", borderColor: "rgba(245,166,35,0.35)", color: "#F5A623", animation: "fade-up 0.2s ease both" }}
          role="status"
        >
          <span className="animate-spin" style={{ display: "inline-block" }}>⏳</span>
          Preparing guided study…
        </div>
      )}

      {/* AI generation indicator — the action sheet closes before generation
          starts, so this toast is the only visible feedback while it runs */}
      {generatingId && (
        <div
          className="fixed bottom-24 left-1/2 z-[1002] flex -translate-x-1/2 items-center gap-2.5 rounded-full border px-4 py-2.5 text-[13px] font-semibold shadow-lg"
          style={{ background: "var(--app-surface)", borderColor: "rgba(245,166,35,0.35)", color: "#F5A623", animation: "fade-up 0.2s ease both", maxWidth: "calc(100vw - 32px)" }}
          role="status"
        >
          <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-t-transparent" style={{ borderColor: "#F5A623", borderTopColor: "transparent" }} />
          <span className="truncate">
            {genProgress || "Generating…"}{generatingFile?.title ? ` · ${generatingFile.title}` : ""}
          </span>
        </div>
      )}

      {/* Generation error — with retry */}
      {!generatingId && genError && genErrorId && (
        <div
          className="fixed bottom-24 left-1/2 z-[1002] flex -translate-x-1/2 items-center gap-2.5 rounded-full border px-4 py-2.5 text-[13px] font-semibold shadow-lg"
          style={{ background: "var(--c-1a0808)", borderColor: "rgba(255,84,112,0.4)", color: "var(--c-ff9aa8)", animation: "fade-up 0.2s ease both", maxWidth: "calc(100vw - 32px)" }}
          role="alert"
        >
          <span className="truncate">{genError}</span>
          {onRetry && (
            <button
              onClick={onRetry}
              className="shrink-0 rounded-full px-2.5 py-1 text-[11px] font-bold"
              style={{ background: "rgba(255,84,112,0.15)", border: "0.5px solid rgba(255,84,112,0.4)", color: "var(--c-ff9aa8)" }}
            >
              Retry
            </button>
          )}
          {onDismissGenError && (
            <button
              onClick={onDismissGenError}
              aria-label="Dismiss"
              className="shrink-0 text-[15px] leading-none"
              style={{ background: "none", border: "none", color: "var(--c-ff9aa8)", cursor: "pointer", padding: "0 2px" }}
            >
              ✕
            </button>
          )}
        </div>
      )}

      {tagTarget && (
        <TagEditor
          files={tagTarget}
          initialTags={
            tagTarget.length === 1
              ? (tagTarget[0].tags || [])
              // batch mode: prefill with the tags every selected file shares
              : tagTarget.reduce((acc, f) => acc.filter((t) => (f.tags || []).includes(t)), tagTarget[0]?.tags || [])
          }
          vocabulary={tagVocabulary}
          busy={tagBusy}
          onSave={handleSaveTags}
          onClose={() => setTagTarget(null)}
        />
      )}

      {sectionTarget && (
        <SectionPicker
          count={sectionTarget.length}
          sections={[
            ...(folderDetail?.sectionOrder || []),
            ...[...new Set(files.map((f) => f.section).filter(Boolean))].filter(
              (s) => !(folderDetail?.sectionOrder || []).includes(s)
            ).sort(),
          ]}
          onPick={(section) => { onMoveToSection?.(sectionTarget, section); setSectionTarget(null); }}
          onClose={() => setSectionTarget(null)}
        />
      )}

      {uploadModal}
      {createFolderModal}
      {bookmarkPicker}
    </>
  );
}
