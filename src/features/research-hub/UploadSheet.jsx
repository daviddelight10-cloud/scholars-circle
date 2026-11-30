import { useState, useRef, useEffect } from "react";
import { useUploadFile, humanizeTitle, suggestSubject, DOC_ACCEPT } from "./useUploadFile.js";
import { detectFileType, typeToContentType } from "../../lib/detectMimeType";
import { inferTags, normalizeTag, SUGGESTED_TAGS } from "../../lib/uploadTags.js";
import { useOverlayBackClose } from "../../hooks/useOverlayBackClose.js";
import { PRESET_SUBJECTS } from "./constants";

function fileTintClass(name) {
  const n = (name || "").toLowerCase();
  if (/\.(png|jpe?g|webp|gif|heic)$/.test(n)) return "ups-tile-img";
  if (/\.pptx?$/.test(n)) return "ups-tile-slides";
  if (/\.docx?$/.test(n)) return "ups-tile-doc";
  return "ups-tile-pdf";
}

const FILE_INPUT_ID = "upload-sheet-file";
const IMG_INPUT_ID = "upload-sheet-image";
const MEMORY_KEY = "sc_upload_last";

function readMemory() {
  try { return JSON.parse(localStorage.getItem(MEMORY_KEY) || "{}"); } catch { return {}; }
}

// Bottom-sheet upload flow: one surface, everything prefilled, the save
// button enabled the moment a file lands. No wizard steps — progressive
// disclosure handles the rare corrections.
export default function UploadSheet({
  show,
  onClose,
  folders,
  presetFolderId,
  onUploadFile,
  uploading,
  uploadProgress,
  uploadError,
  onClearUploadError,
  onCreateFolder,
  resources,
  masteryByFolder = {},
}) {
  const up = useUploadFile();
  const [isNote, setIsNote] = useState(false);
  const [noteContent, setNoteContent] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [title, setTitle] = useState("");
  const [tags, setTags] = useState([]);
  const [tagInput, setTagInput] = useState("");
  const [tagInputOpen, setTagInputOpen] = useState(false);
  const [subject, setSubject] = useState("");
  const [subjectNeeded, setSubjectNeeded] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [destFolderId, setDestFolderId] = useState("");
  const [isPublic, setIsPublic] = useState(true);
  const [spacePickerOpen, setSpacePickerOpen] = useState(false);
  const [showNewSpaceInput, setShowNewSpaceInput] = useState(false);
  const [newSpaceName, setNewSpaceName] = useState("");
  const [newSpaceCourseCode, setNewSpaceCourseCode] = useState("");
  const [creatingSpace, setCreatingSpace] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [titleEdited, setTitleEdited] = useState(false);
  const fileInputRef = useRef(null);
  const imgInputRef = useRef(null);
  const titleInputRef = useRef(null);

  // Device/browser back: close the space picker first, else close the sheet.
  useOverlayBackClose(() => {
    if (spacePickerOpen) { setSpacePickerOpen(false); return; }
    onClose?.();
  }, { open: show });

  // ── Open/reset — memory-driven smart defaults ─────────────────────────────
  useEffect(() => {
    if (!show) return;
    up.reset();
    setIsNote(false);
    setNoteContent("");
    setDragOver(false);
    setTitle("");
    setTags([]);
    setTagInput("");
    setTagInputOpen(false);
    setDetailsOpen(false);
    setSaveError("");
    setTitleEdited(false);
    setSpacePickerOpen(false);
    setShowNewSpaceInput(false);
    setNewSpaceName("");
    setNewSpaceCourseCode("");
    if (onClearUploadError) onClearUploadError();

    const mem = readMemory();
    const all = [...(folders?.own || []), ...(folders?.shared || [])];
    const memFolder = mem.folderId && all.find((f) => f.id === mem.folderId);
    const presetFolder = presetFolderId && all.find((f) => f.id === presetFolderId);
    const chosen = presetFolder || memFolder || all[0] || null;
    setDestFolderId(chosen?.id || "");
    setIsPublic(typeof mem.isPublic === "boolean" ? mem.isPublic : true);
    // Silent subject inference — lives in Details, never blocks
    const basis = chosen ? `${chosen.name || ""} ${chosen.courseCode || ""}` : "";
    setSubject(suggestSubject(basis));
    if (!chosen) setShowNewSpaceInput(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show, presetFolderId]);

  // ── File landed: prefill title (unless user typed one) + infer tags ───────
  useEffect(() => {
    if (!up.file) return;
    if (!titleEdited) setTitle(humanizeTitle(up.file.name));
    setTags((prev) => {
      const inferred = inferTags(up.file.name);
      const merged = [...prev];
      for (const t of inferred) if (!merged.includes(t)) merged.push(t);
      return merged;
    });
    if (!subject) setSubject(suggestSubject(up.file.name));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [up.fileVersion]);

  // Gate: the form unlocks only once the file has finished processing.
  // Before this fix, conversion completing mid-typing re-fired the prefill
  // effects and stole focus back to the title field — users filling in the
  // subject lost their input. The latch opens once and stays open through
  // photo re-merges; only a fresh Replace relocks it.
  const [formUnlocked, setFormUnlocked] = useState(false);
  useEffect(() => {
    if (up.converting && up.photoFiles.length === 0) setFormUnlocked(false);
  }, [up.converting, up.photoFiles.length]);
  useEffect(() => {
    if (up.file && !up.converting) setFormUnlocked(true);
  }, [up.file, up.converting]);
  const formReady = isNote ? noteContent.trim().length > 0 : (!!up.file && formUnlocked);

  // Focus + select the title once the form unlocks — fires exactly once per
  // file, before the user starts typing, so it can't steal focus mid-input.
  useEffect(() => {
    if (!formReady || isNote) return;
    const t = setTimeout(() => titleInputRef.current?.select(), 60);
    return () => clearTimeout(t);
  }, [formReady, isNote]);

  if (!show) return null;

  const ownFolders = folders?.own || [];
  const sharedFolders = folders?.shared || [];
  const allFolders = [...ownFolders, ...sharedFolders];
  const selectedFolder = allFolders.find((f) => f.id === destFolderId) || null;

  const handleFilePick = (e) => {
    up.handleFilesSelected(e.target.files);
    e.target.value = ""; // allow re-picking the same photos after deselecting one
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    if (e.dataTransfer.files?.length) up.handleFilesSelected(e.dataTransfer.files);
  };

  const addTag = (raw) => {
    const t = normalizeTag(raw);
    if (!t) return;
    setTags((prev) => (prev.includes(t) ? prev : [...prev, t]));
    setTagInput("");
  };

  const removeTag = (t) => setTags((prev) => prev.filter((x) => x !== t));

  const handleCreateSpace = async () => {
    if (!newSpaceName.trim()) return;
    setCreatingSpace(true);
    try {
      const newFolder = await onCreateFolder(newSpaceName.trim(), newSpaceCourseCode.trim());
      if (newFolder) {
        setDestFolderId(newFolder.id);
        setShowNewSpaceInput(false);
        setSpacePickerOpen(false);
        setNewSpaceName("");
        setNewSpaceCourseCode("");
      }
    } catch {
      // error handled by ResearchHub toast
    } finally {
      setCreatingSpace(false);
    }
  };

  const isPastQuestion = tags.includes("past-question") || tags.includes("exam");

  const canSave = () => {
    if (!title.trim()) return false;
    if (!destFolderId) return false;
    return Boolean(isNote ? noteContent.trim() : up.file) && !up.converting;
  };

  const handleSave = async () => {
    setSaveError("");
    if (!title.trim()) { setSaveError("Give your document a title"); titleInputRef.current?.focus(); return; }
    if (!destFolderId) { setSpacePickerOpen(true); setSaveError("Pick a space to save into"); return; }
    if (!isNote && !up.file) { setSaveError("No file selected"); return; }
    if (!subject.trim()) {
      // Server rejects subject-less uploads (400) — catch it here, open the
      // details section and point at the field instead of failing mysteriously.
      setDetailsOpen(true);
      setSubjectNeeded(true);
      setSaveError("Pick or type a subject — it's required");
      return;
    }

    // Remember folder + visibility for the next upload
    try { localStorage.setItem(MEMORY_KEY, JSON.stringify({ folderId: destFolderId, isPublic })); } catch {}

    const base = {
      title: title.trim(),
      subject: subject || "",
      folderId: destFolderId || null,
      isPublic,
      tags,
    };
    if (isNote) {
      onUploadFile({ ...base, contentType: "note", description: noteContent.trim() });
    } else {
      const detectedType = await detectFileType(up.file);
      const contentType = typeToContentType(detectedType) || "pdf";
      onUploadFile({ ...base, contentType, file: up.file });
    }
  };

  const duplicate = (() => {
    const t = title.trim().toLowerCase();
    if (!t || !resources?.length) return null;
    return resources.find(
      (r) =>
        (r.title || "").trim().toLowerCase() === t &&
        String(r.folderId || "") === String(destFolderId || "")
    ) || null;
  })();

  const staged = isNote ? noteContent.trim().length > 0 : !!up.file;

  return (
    <div className="ups-overlay" onClick={() => { if (!uploading) onClose?.(); }}>
      {/* stopPropagation on these is load-bearing: label activation dispatches a
          synthetic click on the input, which bubbles through the input's own
          ancestry — outside the sheet that lands on the overlay's close handler. */}
      <input id={FILE_INPUT_ID} ref={fileInputRef} type="file" accept={DOC_ACCEPT} onChange={handleFilePick} className="hidden" onClick={(e) => e.stopPropagation()} />
      <input id={IMG_INPUT_ID} ref={imgInputRef} type="file" accept="image/*" multiple onChange={handleFilePick} className="hidden" onClick={(e) => e.stopPropagation()} />

      <div className="ups-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Add to your space">
        <div className="ups-handle" aria-hidden="true" />

        <div className="mb-3 flex items-center justify-between px-1">
          <h2 className="m-0 text-lg font-bold text-gold">Add to your space</h2>
          <button onClick={onClose} disabled={uploading} className="rounded-lg px-2 py-1 text-base text-hub-text-muted transition-colors hover:text-hub-text disabled:opacity-40" aria-label="Close">✕</button>
        </div>

        <div className="ups-body">
          {/* ── File intake ─────────────────────────────────────────────── */}
          {!isNote && !up.file && (
            <>
              <label
                htmlFor={FILE_INPUT_ID}
                onDrop={handleDrop}
                onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); setDragOver(true); }}
                onDragLeave={(e) => { e.preventDefault(); e.stopPropagation(); setDragOver(false); }}
                className={`flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed px-4 py-7 text-center transition-all ${
                  dragOver ? "border-gold-border bg-gold-dim" : "border-hub-border"
                }`}
              >
                <div className="text-4xl">📎</div>
                <div className="text-sm font-semibold text-hub-text">
                  {dragOver ? "Drop it here" : "Drop a file — or pick below"}
                </div>
                <div className="text-[10px] text-hub-text-dim">PDF · DOCX · PPTX · TXT · max 50MB</div>
              </label>
              <div className="mt-3 grid grid-cols-2 gap-2">
                <label htmlFor={FILE_INPUT_ID} className="cursor-pointer rounded-xl border border-gold-border bg-gold-dim px-3 py-3 text-center text-[13px] font-bold text-gold transition-all active:scale-95">
                  📄 Document
                </label>
                <label htmlFor={IMG_INPUT_ID} className="cursor-pointer rounded-xl border border-hub-border bg-hub-bg px-3 py-3 text-center text-[13px] font-bold text-hub-text transition-all active:scale-95">
                  🖼 Photos → PDF
                </label>
              </div>
              <button
                onClick={() => setIsNote(true)}
                className="mt-3 w-full cursor-pointer border-none bg-transparent p-1 text-center text-[11px] text-hub-text-muted"
              >
                or ✏️ write a note instead
              </button>
            </>
          )}

          {/* Note mode */}
          {isNote && (
            <div>
              <textarea
                value={noteContent}
                onChange={(e) => setNoteContent(e.target.value)}
                placeholder="Write or paste your note here…"
                autoFocus
                className="min-h-[140px] w-full resize-y rounded-xl border border-hub-border bg-hub-bg p-3 text-sm text-hub-text outline-none transition-colors focus:border-gold"
              />
              <button
                onClick={() => { setIsNote(false); setNoteContent(""); }}
                className="mt-1 cursor-pointer border-none bg-transparent p-0 text-[11px] text-hub-text-muted"
              >
                ← upload a file instead
              </button>
            </div>
          )}

          {/* Photo merge strip — order matches final PDF pages */}
          {up.photoFiles.length > 0 && (
            <div className="mb-3">
              <div className="mb-1.5 text-[10px] font-semibold text-hub-text-muted">
                {up.photoFiles.length} photo{up.photoFiles.length !== 1 ? "s" : ""} → 1 PDF · arrows reorder pages
              </div>
              <div className="flex gap-2 overflow-x-auto pb-1" style={{ scrollbarWidth: "thin" }}>
                {up.photoFiles.map((f, i) => (
                  <PhotoThumb key={`${f.name}-${i}`} file={f} index={i} total={up.photoFiles.length} onMove={up.movePhoto} onRemove={up.removePhoto} />
                ))}
              </div>
            </div>
          )}

          {/* Staged file chip + the magic line */}
          {!isNote && up.file && (
            <>
              <div className={"flex items-center gap-3 rounded-xl border px-3 py-2.5 ups-staged ups-card-" + fileTintClass(up.file.name).slice(9)}>
                <span className={"ups-tile " + fileTintClass(up.file.name)}>{up.converting ? "⏳" : "📄"}</span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold text-hub-text">{up.file.name}</div>
                  <div className="text-[10px] text-hub-text-dim">
                    {(up.file.size / 1024).toFixed(0)} KB{up.converting ? ` · ${up.convertProgress || "converting…"}` : ""}
                  </div>
                </div>
                {!up.converting && <span className="text-lg text-[#22c55e]">✓</span>}
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="shrink-0 cursor-pointer rounded-md border border-hub-border px-2.5 py-1 text-[10px] font-semibold text-hub-text-muted transition-colors hover:text-hub-text"
                >
                  Replace
                </button>
              </div>
              {!up.converting && (
                <div className="mt-2 rounded-xl border border-gold-border/40 bg-gold-dim px-3 py-2 text-[11px] leading-snug text-gold">
                  {isPastQuestion
                    ? "✨ Looks like a past question — answers will be extracted so you can practice it properly."
                    : "✨ Questions, flashcards & a review plan will be generated from this."}
                </div>
              )}
            </>
          )}

          {up.convertError && !up.converting && (
            <div className="mt-2 rounded-md bg-[#ef4444]/10 px-2.5 py-1.5 text-[10px] text-[#ef4444]">{up.convertError}</div>
          )}
          {up.genError && (
            <div className="mt-2 rounded-md bg-[#ef4444]/10 px-2.5 py-1.5 text-[10px] text-[#ef4444]">{up.genError}</div>
          )}

          {/* ── Details — appear once processing has finished ───────────── */}
          {formReady && (
            <>
              {/* Title */}
              <div className="mt-3">
                <input
                  ref={titleInputRef}
                  value={title}
                  onChange={(e) => { setTitle(e.target.value); setTitleEdited(true); setSaveError(""); }}
                  placeholder="Title — e.g. Upper Limb: Brachial Plexus"
                  aria-label="Document title"
                  className="w-full rounded-xl border border-hub-border bg-hub-bg p-3 text-sm font-semibold text-hub-text outline-none transition-colors focus:border-gold"
                />
              </div>

              {/* Space row */}
              <button
                type="button"
                onClick={() => setSpacePickerOpen(true)}
                className="mt-2 flex w-full cursor-pointer items-center gap-3 rounded-xl border border-hub-border bg-hub-bg px-3 py-2.5 text-left transition-colors active:border-gold-border"
              >
                <span className="ups-space-chip">📁</span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold text-hub-text">
                    {selectedFolder ? `${selectedFolder.name}${selectedFolder.courseCode ? ` — ${selectedFolder.courseCode}` : ""}` : "Choose a space…"}
                  </div>
                  <div className="text-[10px] text-hub-text-dim">
                    {selectedFolder
                      ? (presetFolderId === selectedFolder.id ? "Current space" : "Saving here — tap to change")
                      : "Required"}
                  </div>
                </div>
                <span className="text-hub-text-dim">›</span>
              </button>

              {/* Tags row */}
              <div className="mt-2 flex flex-wrap items-center gap-1.5 rounded-xl border border-hub-border bg-hub-bg px-3 py-2.5">
                <span className="text-[11px] text-hub-text-dim">🏷</span>
                {tags.map((t) => (
                  <span key={t} className={`ups-tag${t === "past-question" || t === "exam" ? " ups-tag-hot" : ""}`}>
                    {t}
                    <button type="button" onClick={() => removeTag(t)} aria-label={`Remove tag ${t}`} className="ups-tag-x">✕</button>
                  </span>
                ))}
                {tagInputOpen ? (
                  <input
                    value={tagInput}
                    onChange={(e) => setTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === ",") { e.preventDefault(); addTag(tagInput); }
                      if (e.key === "Escape") { setTagInputOpen(false); setTagInput(""); }
                    }}
                    onBlur={() => { addTag(tagInput); setTagInputOpen(false); }}
                    placeholder="add tag…"
                    autoFocus
                    className="w-20 border-none bg-transparent p-0 text-[11px] text-hub-text outline-none"
                  />
                ) : (
                  <button type="button" onClick={() => setTagInputOpen(true)} className="cursor-pointer rounded-full border border-dashed border-hub-border px-2 py-0.5 text-[10px] font-semibold text-hub-text-dim">
                    + tag
                  </button>
                )}
                {!tagInputOpen && tags.length === 0 && (
                  <span className="flex flex-wrap gap-1">
                    {SUGGESTED_TAGS.slice(0, 4).map((t) => (
                      <button key={t} type="button" onClick={() => addTag(t)} className="cursor-pointer rounded-full border border-dashed border-gold-border/50 px-2 py-0.5 text-[10px] text-gold/80">
                        {t}
                      </button>
                    ))}
                  </span>
                )}
              </div>

              {/* Visibility — segmented, remembers last choice */}
              <div className="mt-2 grid grid-cols-2 gap-1 rounded-xl border border-hub-border bg-hub-bg p-1">
                <button
                  type="button"
                  onClick={() => setIsPublic(false)}
                  className={`cursor-pointer rounded-lg border-none py-2 text-[12px] font-semibold transition-all ${!isPublic ? "ups-vis-priv" : "bg-transparent text-hub-text-dim"}`}
                >
                  🔒 Only me
                </button>
                <button
                  type="button"
                  onClick={() => setIsPublic(true)}
                  className={`cursor-pointer rounded-lg border-none py-2 text-[12px] font-semibold transition-all ${isPublic ? "ups-vis-pub" : "bg-transparent text-hub-text-dim"}`}
                >
                  🌍 Community
                </button>
              </div>

              {/* Collapsed optional details */}
              <button
                type="button"
                onClick={() => setDetailsOpen((v) => !v)}
                className="mt-2 flex w-full cursor-pointer items-center justify-between border-none bg-transparent px-1 py-1.5 text-[11px] font-semibold text-hub-text-dim"
              >
                <span>{subject ? `Details — ${subject}` : "Details — subject required"}</span>
                <span style={{ transform: detailsOpen ? "rotate(90deg)" : "none", transition: "transform 0.15s" }}>›</span>
              </button>
              {detailsOpen && (
                <div className="rounded-xl border border-hub-border bg-hub-bg p-3">
                  <label className={"mb-1 block text-[10px] font-semibold " + (subjectNeeded && !subject.trim() ? "text-amber-400" : "text-hub-text-muted")}>Subject — required{PRESET_SUBJECTS.includes(subject) ? "" : subject ? " · custom" : ""}</label>
                  <input
                    value={subject}
                    onChange={(e) => { setSubject(e.target.value); setSubjectNeeded(false); setSaveError(""); }}
                    placeholder="e.g. Biochemistry, BIO211, Anatomy…"
                    list="ups-subject-presets"
                    className={"w-full rounded-lg border p-2.5 text-sm text-hub-text outline-none transition-colors bg-hub-bg " + (subjectNeeded && !subject.trim() ? "border-amber-400/70 focus:border-amber-400" : "border-hub-border focus:border-gold")}
                  />
                  <datalist id="ups-subject-presets">
                    {PRESET_SUBJECTS.map((sc) => (
                      <option key={sc} value={sc} />
                    ))}
                  </datalist>
                </div>
              )}

              {/* Warnings */}
              {duplicate && (
                <div className="mt-2 rounded-md border border-[#facc15]/30 bg-[#facc15]/10 px-3 py-2 text-[10px] text-[#facc15]">
                  ⚠️ "{duplicate.title}" already exists in this space — saving creates a copy.
                </div>
              )}
              {saveError && !uploading && (
                <div className="mt-2 rounded-md bg-[#ef4444]/10 px-3 py-2 text-[10px] text-[#ef4444]">⚠️ {saveError}</div>
              )}
              {uploadError && !uploading && (
                <div className="mt-2 rounded-md bg-[#ef4444]/10 px-3 py-2 text-[10px] text-[#ef4444]">⚠️ {uploadError}</div>
              )}
            </>
          )}
        </div>

        {/* ── Save bar — pinned at the sheet bottom ─────────────────────── */}
        {formReady && (
          <div className="ups-savebar">
            {uploading && (
              <div className="mb-2">
                <div className="h-1 overflow-hidden rounded-full bg-hub-bg">
                  <div className="h-full rounded-full bg-gradient-to-r from-[#b8860b] to-gold transition-all" style={{ width: `${uploadProgress}%` }} />
                </div>
                <div className="mt-1 text-center text-[10px] text-gold">{uploadProgress}% — hang on, don't close</div>
              </div>
            )}
            <button
              onClick={handleSave}
              disabled={uploading || !canSave()}
              className={`w-full rounded-xl py-3.5 text-sm font-bold transition-all active:scale-[0.98] ${
                uploading || !canSave()
                  ? "cursor-not-allowed border border-hub-border bg-hub-surface text-hub-text-dim opacity-60"
                  : "bg-gradient-to-br from-[#b8860b] to-gold text-[var(--app-bg)] ups-savebtn"
              }`}
            >
              {uploading ? "Saving…" : `Save to ${selectedFolder ? selectedFolder.name : "space"} ✓`}
            </button>
          </div>
        )}

        {/* ── Space picker sub-sheet ─────────────────────────────────────── */}
        {spacePickerOpen && (
          <div className="ups-picker-overlay" onClick={() => setSpacePickerOpen(false)}>
            <div className="ups-picker" onClick={(e) => e.stopPropagation()}>
              <div className="ups-handle" aria-hidden="true" />
              <div className="mb-2 px-1 text-sm font-bold text-hub-text">Save into…</div>
              <div className="ups-picker-list">
                {allFolders.map((f) => {
                  const m = masteryByFolder[f.id];
                  const sel = f.id === destFolderId;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => { setDestFolderId(f.id); setSpacePickerOpen(false); }}
                      className={`flex w-full cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-all ${
                        sel ? "border-gold-border bg-gold-dim" : "border-hub-border bg-hub-bg"
                      }`}
                    >
                      <span className="ups-space-chip">📁</span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-semibold text-hub-text">
                          {f.name}{f.courseCode ? ` — ${f.courseCode}` : ""}
                        </div>
                        <div className="text-[10px] text-hub-text-dim">
                          {m && m.total > 0
                            ? `${Math.round((m.mastered / m.total) * 100)}% mastered · ${f._count?.resources || 0} items`
                            : `${f._count?.resources || 0} items`}
                        </div>
                      </div>
                      {sel && <span className="text-gold">✓</span>}
                    </button>
                  );
                })}

                {!showNewSpaceInput ? (
                  <button
                    type="button"
                    onClick={() => setShowNewSpaceInput(true)}
                    className="w-full cursor-pointer rounded-xl border border-dashed border-gold-border bg-transparent px-3 py-3 text-center text-[12px] font-bold text-gold"
                  >
                    + New space
                  </button>
                ) : (
                  <div className="rounded-xl border border-hub-border bg-hub-bg p-3">
                    <input
                      value={newSpaceName}
                      onChange={(e) => setNewSpaceName(e.target.value)}
                      placeholder="Space name (e.g. Anatomy — Year 1)"
                      className="mb-2 w-full rounded-lg border border-hub-border bg-hub-bg p-2.5 text-sm text-hub-text outline-none focus:border-gold"
                      autoFocus
                    />
                    <input
                      value={newSpaceCourseCode}
                      onChange={(e) => setNewSpaceCourseCode(e.target.value)}
                      placeholder="Course code (optional, e.g. BIO 111)"
                      className="mb-2 w-full rounded-lg border border-hub-border bg-hub-bg p-2.5 text-sm text-hub-text outline-none focus:border-gold"
                    />
                    <div className="flex gap-2">
                      <button
                        onClick={handleCreateSpace}
                        disabled={!newSpaceName.trim() || creatingSpace}
                        className={`rounded-lg px-4 py-2 text-[11px] font-bold transition-all active:scale-95 ${
                          !newSpaceName.trim() || creatingSpace
                            ? "cursor-not-allowed border border-hub-border bg-hub-surface text-hub-text-dim opacity-50"
                            : "bg-gradient-to-br from-[#b8860b] to-gold text-[var(--app-bg)]"
                        }`}
                      >
                        {creatingSpace ? "Creating…" : "Create ✓"}
                      </button>
                      <button
                        onClick={() => { setShowNewSpaceInput(false); setNewSpaceName(""); setNewSpaceCourseCode(""); }}
                        className="cursor-pointer border-none bg-transparent p-1.5 text-[11px] text-hub-text-dim"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// Single photo in the merge strip — thumbnail + move/remove controls.
function PhotoThumb({ file, index, total, onMove, onRemove }) {
  const [url, setUrl] = useState(null);
  useEffect(() => {
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);

  const btn = {
    position: "absolute", width: 18, height: 18, borderRadius: 9,
    border: "none", background: "rgba(0,0,0,0.7)", color: "var(--app-text)",
    fontSize: 10, lineHeight: 1, cursor: "pointer",
    display: "flex", alignItems: "center", justifyContent: "center",
    padding: 0,
  };

  return (
    <div style={{ position: "relative", flexShrink: 0, width: 64 }}>
      <div style={{
        width: 64, height: 80, borderRadius: 8, overflow: "hidden",
        border: "1px solid var(--hub-border, var(--c-2a2f4a))", background: "var(--c-0a0c1e)",
      }}>
        {url && <img src={url} alt={`Photo ${index + 1}`} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />}
      </div>
      <div style={{
        position: "absolute", bottom: 2, left: 2, padding: "1px 5px",
        borderRadius: 6, background: "rgba(0,0,0,0.7)", color: "#FFD700",
        fontSize: 9, fontWeight: 700,
      }}>{index + 1}</div>
      <button type="button" title="Remove" onClick={() => onRemove(index)} style={{ ...btn, top: 2, right: 2 }}>✕</button>
      {index > 0 && <button type="button" title="Move earlier" onClick={() => onMove(index, -1)} style={{ ...btn, top: 30, left: 2 }}>◀</button>}
      {index < total - 1 && <button type="button" title="Move later" onClick={() => onMove(index, 1)} style={{ ...btn, top: 30, right: 2 }}>▶</button>}
    </div>
  );
}
