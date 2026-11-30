import { useState, useMemo, useEffect, useRef, useCallback } from "react";
import SubjectDetailView from "./SubjectDetailView";
import EmptyState from "./EmptyState";
import LoadingState from "./LoadingState";
import ErrorState from "./ErrorState";
import SpaceCard from "./SpaceCard.jsx";
import SpaceMenu from "./SpaceMenu.jsx";
import SmartViewsSheet from "./SmartViewsSheet.jsx";
import McIcon from "./McIcon.jsx";
import { getSubjectIcon, getSubjectColor } from "./subjectColors";

function groupBySubject(resources, currentUserId, bookmarkedIds, bookmarkFolderMap) {
  const filtered = resources.filter((r) => {
    const isOwned = String(r.uploadedBy) === currentUserId;
    if (isOwned && r.folderId) return false;
    if (r.status === "rejected" && !isOwned) return false;
    if (r.status === "pending" && !isOwned) return false;
    const isBookmarked = bookmarkedIds && bookmarkedIds.has(r.id);
    if (!isOwned && !isBookmarked) return false;
    if (isBookmarked && !isOwned && bookmarkFolderMap && bookmarkFolderMap[r.id]) return false;
    return true;
  });

  const bySubject = {};
  for (const r of filtered) {
    const subject = r.subject || "General";
    if (!bySubject[subject]) bySubject[subject] = [];
    bySubject[subject].push(r);
  }

  return Object.keys(bySubject).sort().map((subject) => ({
    subject,
    resources: bySubject[subject],
  }));
}

const SORT_OPTIONS = [
  { key: "attention", label: "Needs attention" },
  { key: "recent", label: "Recent" },
  { key: "name", label: "Name A–Z" },
  { key: "items", label: "Most items" },
];

export default function LibraryView({
  resources,
  resourcesLoading,
  resourcesError,
  onRetry,
  currentUserId,
  folders,
  bookmarkedIds,
  bookmarkFolderMap,
  bookmarkBusyId,
  mcqProgress,
  onOpen,
  onToggleBookmark,
  onShare,
  onCreateFolder,
  onOpenFolder,
  folderBookmarkedIds,
  folderBookmarkBusyId,
  onToggleFolderBookmark,
  onOpenRecycleBin,
  recycleCount = 0,
  onRequestDeleteSpace,
  onReviewSpace,
  onRenameSpace,
  onShareSpace,
  onToggleArchiveSpace,
  archivedIds = [],
  dueByFolder = {},
  masteryByFolder = {},
  onUpload,
  onBrowseCommunity,
  suggestions = [],
  onReviewSuggestions,
  onDismissSuggestions,
  search = "",
  fsrsStats,
  onStudySubject,
  onAdaptiveDrill,
  onExamSimulation,
  onExamRegenerate,
}) {
  const [selectedSubject, setSelectedSubject] = useState(null);
  const [smartView, setSmartView] = useState(null); // null | "pastq" | "week" | "review"
  const [sortOpen, setSortOpen] = useState(false);
  const [spaceSort, setSpaceSort] = useState("attention");
  // Local pins for own spaces (the backend bookmark is reserved for others' folders)
  const [ownPins, setOwnPins] = useState(() => {
    try { return new Set(JSON.parse(localStorage.getItem("mc_own_pins") || "[]")); } catch { return new Set(); }
  });
  const sortRef = useRef(null);
  const [archOpen, setArchOpen] = useState(false);
  const [menuFolder, setMenuFolder] = useState(null);
  const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds]);

  useEffect(() => {
    try { localStorage.setItem("mc_own_pins", JSON.stringify([...ownPins])); } catch {}
  }, [ownPins]);

  const toggleOwnPin = useCallback((folder) => {
    if (!folder?.id) return;
    setOwnPins((prev) => {
      const next = new Set(prev);
      if (next.has(folder.id)) next.delete(folder.id);
      else next.add(folder.id);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!sortOpen) return;
    const onDoc = (e) => {
      if (sortRef.current && !sortRef.current.contains(e.target)) setSortOpen(false);
    };
    document.addEventListener("pointerdown", onDoc);
    return () => document.removeEventListener("pointerdown", onDoc);
  }, [sortOpen]);

  const grouped = useMemo(() => {
    let result = groupBySubject(resources, currentUserId, bookmarkedIds, bookmarkFolderMap);
    if (search) {
      const q = search.toLowerCase();
      result = result
        .filter((s) =>
          s.subject.toLowerCase().includes(q) ||
          s.resources.some((r) => r.title?.toLowerCase().includes(q))
        );
    }
    return result;
  }, [resources, currentUserId, bookmarkedIds, bookmarkFolderMap, search]);

  const filteredOwnFolders = useMemo(() => {
    if (!folders?.own) return [];
    if (!search) return folders.own;
    const q = search.toLowerCase();
    return folders.own.filter((f) => f.name.toLowerCase().includes(q) || (f.courseCode || "").toLowerCase().includes(q));
  }, [folders, search]);

  const filteredBookmarkedFolders = useMemo(() => {
    if (!folders?.bookmarked) return [];
    if (!search) return folders.bookmarked;
    const q = search.toLowerCase();
    return folders.bookmarked.filter((f) => f.name.toLowerCase().includes(q) || (f.courseCode || "").toLowerCase().includes(q));
  }, [folders, search]);

  const sortFolders = (list) => {
    const arr = [...list];
    if (spaceSort === "attention") arr.sort((a, b) => (dueByFolder[b.id] || 0) - (dueByFolder[a.id] || 0)); // ties keep API recency order (stable sort)
    else if (spaceSort === "name") arr.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    else if (spaceSort === "items") arr.sort((a, b) => (((b._count?.resources || 0) + (b._count?.bookmarks || 0)) - ((a._count?.resources || 0) + (a._count?.bookmarks || 0))));
    return arr; // "recent" = API order (updatedAt desc)
  };

  const hasFolders = (filteredOwnFolders.length > 0 || filteredBookmarkedFolders.length > 0);
  const activeOwn = filteredOwnFolders.filter((f) => !archivedSet.has(f.id));
  const activeSaved = filteredBookmarkedFolders.filter((f) => !archivedSet.has(f.id));
  const archivedSpaces = sortFolders([...filteredOwnFolders, ...filteredBookmarkedFolders].filter((f) => archivedSet.has(f.id)));
  const hasLooseMaterials = grouped.length > 0;
  const isEmpty = !hasFolders && !hasLooseMaterials && !search;
  const ownIds = new Set(filteredOwnFolders.map((f) => f.id));
  // One flat list: pinned own → saved (bookmarked) → rest of own
  const pinnedOwn = sortFolders(activeOwn).filter((f) => ownPins.has(f.id));
  const restOwn = sortFolders(activeOwn).filter((f) => !ownPins.has(f.id));
  const allSpaces = [...pinnedOwn, ...sortFolders(activeSaved), ...restOwn];

  // ── Smart views — cross-sections across every space ─────────────────────
  // folderId → space name, so flattened rows keep their context.
  const folderNames = useMemo(() => {
    const map = {};
    for (const f of [...filteredOwnFolders, ...filteredBookmarkedFolders]) map[f.id] = f.name;
    return map;
  }, [filteredOwnFolders, filteredBookmarkedFolders]);

  // Past questions: union of explicit tags and the naming heuristic — the
  // view is useful before tagging adoption because students name files
  // things like "BIO211 PQ 2019-2023" already.
  const pastqResources = useMemo(() => {
    const rx = /past.?q|\bpq\b|\bpyq\b|\b20[12]\d\b.*(exam|test|cat)/i;
    return (resources || []).filter((r) => {
      const tags = r.tags || [];
      return tags.includes("past-question") || tags.includes("exam") || rx.test(r.title || "") || rx.test(r.fileName || "");
    }).slice(0, 60);
  }, [resources]);

  const weekResources = useMemo(() => {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    return (resources || [])
      .filter((r) => new Date(r.createdAt || 0).getTime() >= cutoff)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 60);
  }, [resources]);

  const reviewSpaces = useMemo(() => {
    return [...filteredOwnFolders, ...filteredBookmarkedFolders]
      .filter((f) => !archivedSet.has(f.id) && (dueByFolder[f.id] || 0) > 0)
      .map((f) => ({ id: f.id, name: f.name, courseCode: f.courseCode, due: dueByFolder[f.id] }))
      .sort((a, b) => b.due - a.due);
  }, [filteredOwnFolders, filteredBookmarkedFolders, dueByFolder, archivedSet]);

  if (selectedSubject) {
    return (
      <SubjectDetailView
        subject={selectedSubject.subject}
        level={selectedSubject.level}
        resources={selectedSubject.resources}
        onBack={() => setSelectedSubject(null)}
        onOpen={onOpen}
        onToggleBookmark={onToggleBookmark}
        onShare={onShare}
        bookmarkedIds={bookmarkedIds}
        bookmarkBusyId={bookmarkBusyId}
        mcqProgress={mcqProgress}
        backLabel="My Space"
        onStudySubject={onStudySubject}
        onAdaptiveDrill={onAdaptiveDrill}
        onExamSimulation={onExamSimulation}
        onExamRegenerate={onExamRegenerate}
      />
    );
  }

  if (resourcesLoading) {
    return <LoadingState grid count={4} />;
  }
  if (resourcesError) {
    return <ErrorState message={resourcesError} onRetry={onRetry} />;
  }

  return (
    <div className="mc-root">
      {/* Sort row */}
      <div className="mc-sort-row">
        <div ref={sortRef} style={{ position: "relative" }}>
          <button className="mc-chip-sm" onClick={() => setSortOpen((v) => !v)}>
            {SORT_OPTIONS.find((o) => o.key === spaceSort)?.label || "Recent"}
            <McIcon name="chev" size={12} />
          </button>
          {sortOpen && (
            <div className="mc-sort-menu">
              {SORT_OPTIONS.map((o) => (
                <button key={o.key} className={spaceSort === o.key ? "active" : ""} onClick={() => { setSpaceSort(o.key); setSortOpen(false); }}>
                  {o.label}
                </button>
              ))}
            </div>
          )}
        </div>
        <span className="mc-spacer" />
        {onOpenRecycleBin && (
          <button className="mc-icon-btn" title="Recycle bin" onClick={onOpenRecycleBin}>
            <McIcon name="trash" />
            {recycleCount > 0 && <span className="mc-tn">{recycleCount}</span>}
          </button>
        )}
      </div>

      {/* Due recall banner — the momentum the home hero promised, delivered
          at the moment of intent. Leads the eye straight to what memory
          science says matters today. */}
      {reviewSpaces.length > 0 && !search && (
        <button type="button" className="smv-recall-banner" onClick={() => setSmartView("review")}>
          <span className="smv-recall-icon">⏰</span>
          <span className="smv-recall-text">
            <b>{reviewSpaces.reduce((a, s) => a + s.due, 0)} cards due for recall</b>
            <span>
              across {reviewSpaces.length} space{reviewSpaces.length === 1 ? "" : "s"} — catch them now and they stick for weeks
            </span>
          </span>
          <span className="smv-recall-cta">Review ›</span>
        </button>
      )}

      {/* Smart views — cross-space shortcuts. Each chip renders only when it
          has content: zero clutter for new users. */}
      {(pastqResources.length > 0 || reviewSpaces.length > 0 || weekResources.length > 0) && !search && (
        <div className="mc-tagrow smv-chips">
          {pastqResources.length > 0 && (
            <button type="button" className="sp-tagfilter hot" onClick={() => setSmartView("pastq")}>
              📋 Past questions · {pastqResources.length}
            </button>
          )}
          {reviewSpaces.length > 0 && (
            <button type="button" className="sp-tagfilter" onClick={() => setSmartView("review")}>
              ⏰ Needs review · {reviewSpaces.reduce((a, s) => a + s.due, 0)}
            </button>
          )}
          {weekResources.length > 0 && (
            <button type="button" className="sp-tagfilter" onClick={() => setSmartView("week")}>
              🕐 This week · {weekResources.length}
            </button>
          )}
        </div>
      )}

      <div className="mc-content">
        {isEmpty ? (
          <div className="px-5 py-16 text-center">
            <div className="mb-6 text-6xl">📚</div>
            <div className="mb-2 text-xl font-extrabold text-hub-text-muted">Your space is empty</div>
            <div className="mx-auto mb-8 max-w-md text-[13px] leading-relaxed text-hub-text-dim">
              Upload a PDF or past question and it becomes flashcards, quizzes and a review plan — in about a minute.
            </div>
            <div className="mx-auto flex max-w-md flex-col items-stretch gap-3">
              <button
                onClick={onUpload || onCreateFolder}
                className="flex flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-gold-border bg-gold-dim px-6 py-8 text-gold transition-all active:scale-[0.98]"
              >
                <span className="text-3xl">⬆️</span>
                <span className="text-[15px] font-bold">Upload your first material</span>
                <span className="text-[11px] font-normal text-hub-text-dim">PDF, notes, past questions — AI does the rest</span>
              </button>
              <div className="flex items-center justify-center gap-4 text-[12px]">
                {onBrowseCommunity && (
                  <button onClick={onBrowseCommunity} className="font-semibold text-hub-text-dim underline decoration-dotted underline-offset-4 active:text-hub-text">
                    or grab a deck from Community →
                  </button>
                )}
                <button onClick={onCreateFolder} className="font-semibold text-hub-text-dim underline decoration-dotted underline-offset-4 active:text-hub-text">
                  create an empty space
                </button>
              </div>
            </div>
          </div>
        ) : (
        <>
          {/* SPACES — pinned own, saved, then the rest */}
          {(allSpaces.length > 0 || !search) && (
            <>
              <div className="mc-section-label">SPACES</div>
              {!search && suggestions.length > 0 && (
                <div className="mc-suggest" role="status">
                  <p>{suggestions.length} space{suggestions.length === 1 ? "" : "s"} not used for 30+ days. Archive to keep Home focused?</p>
                  <button className="go" onClick={onReviewSuggestions}>Review</button>
                  <button className="no" onClick={onDismissSuggestions} aria-label="Dismiss suggestion">Not now</button>
                </div>
              )}
              <div className="mc-rows">
                {!search && (
                  <button className="mc-row mc-row-new" onClick={onCreateFolder}>
                    <span className="mc-row-new-ic"><McIcon name="plus" /></span>
                    <span className="mc-row-new-txt">Create new space</span>
                  </button>
                )}
                {allSpaces.map((folder) => {
                  const isOwn = ownIds.has(folder.id);
                  return (
                    <SpaceCard
                      key={folder.id}
                      folder={folder}
                      onClick={() => onOpenFolder(folder.id)}
                      isBookmarked={isOwn ? ownPins.has(folder.id) : true}
                      bookmarkBusy={folderBookmarkBusyId === folder.id}
                      onToggleBookmark={isOwn ? toggleOwnPin : onToggleFolderBookmark}
                      onOpenMenu={setMenuFolder}
                      dueCount={dueByFolder[folder.id] || 0}
                      mastery={masteryByFolder[folder.id] || null}
                    />
                  );
                })}
              </div>
            </>
          )}

          {/* ARCHIVED — hidden from review; collapsed by default */}
          {archivedSpaces.length > 0 && (
            <>
              <button className="mc-arch-toggle" aria-expanded={archOpen} onClick={() => setArchOpen((v) => !v)}>
                ARCHIVED · {archivedSpaces.length}
                <McIcon name="chev" />
              </button>
              {archOpen && (
                <>
                  <p className="mc-arch-note">Archived spaces are hidden from Home and Daily Review. Open the ⋮ menu to unarchive.</p>
                  <div className="mc-rows">
                    {archivedSpaces.map((folder) => (
                      <SpaceCard
                        key={folder.id}
                        folder={folder}
                        archived
                        onClick={() => onOpenFolder(folder.id)}
                        onOpenMenu={setMenuFolder}
                      />
                    ))}
                  </div>
                </>
              )}
            </>
          )}

          {/* MATERIALS — loose (folder-less) subject groups */}
          {grouped.length > 0 && (
            <>
              <div className="mc-section-label">MATERIALS</div>
              <div className="mc-rows">
                {grouped.map((s) => {
                  const sc = getSubjectColor(s.subject);
                  const st = fsrsStats?.bySubject?.[s.subject];
                  const pct = st && st.total > 0 ? Math.round((st.mastered / st.total) * 100) : null;
                  return (
                    <div
                      key={s.subject}
                      className="mc-row"
                      onClick={() => setSelectedSubject({ subject: s.subject, resources: s.resources })}
                    >
                      <span className="mc-row-edge" style={{ background: sc.accent }} />
                      <span className="mc-row-ic">{getSubjectIcon(s.subject)}</span>
                      <div className="mc-row-body">
                        <h3>{s.subject}</h3>
                        <span className="mc-row-sub"><b>{s.resources.length}</b> item{s.resources.length === 1 ? "" : "s"} · Loose</span>
                        {st && st.total > 0 && (
                          <span className="mc-fill"><i style={{ width: `${Math.max(2, Math.round((st.mastered / st.total) * 100))}%` }} /></span>
                        )}
                      </div>
                      {pct != null && <span className="mc-row-pct">{pct}%</span>}
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {search && !hasFolders && !hasLooseMaterials && (
            <EmptyState icon="🔍" message={`No results for "${search}"`} />
          )}
        </>
        )}
      </div>

      <SmartViewsSheet
        view={smartView}
        files={smartView === "week" ? weekResources : pastqResources}
        spaces={reviewSpaces}
        folderNames={folderNames}
        onOpenFile={(f) => { setSmartView(null); onOpen?.(f.shareToken); }}
        onOpenSpace={(id) => { setSmartView(null); onOpenFolder?.(id); }}
        onClose={() => setSmartView(null)}
      />

      <SpaceMenu
        folder={menuFolder}
        isOwn={!!menuFolder && ownIds.has(menuFolder.id)}
        isPinned={!!menuFolder && ownPins.has(menuFolder.id)}
        isArchived={!!menuFolder && archivedSet.has(menuFolder.id)}
        dueCount={menuFolder ? dueByFolder[menuFolder.id] || 0 : 0}
        onClose={() => setMenuFolder(null)}
        onReview={(f) => { setMenuFolder(null); onReviewSpace?.(f); }}
        onTogglePin={(f) => { setMenuFolder(null); toggleOwnPin(f); }}
        onRename={async (f, name) => { if (await onRenameSpace?.(f, name)) setMenuFolder(null); }}
        onShare={(f) => { setMenuFolder(null); onShareSpace?.(f); }}
        onToggleArchive={(f) => { setMenuFolder(null); onToggleArchiveSpace?.(f); }}
        onDelete={(f) => { setMenuFolder(null); onRequestDeleteSpace?.(f); }}
        onRemoveSaved={(f) => { setMenuFolder(null); onToggleFolderBookmark?.(f); }}
      />
    </div>
  );
}
