import { useState, useEffect, useRef } from "react";
import { normalizeTag, SUGGESTED_TAGS } from "../../lib/uploadTags.js";

// Chip editor for one or many files. vocabulary = tags already used in this
// folder (autocomplete nudges convergence instead of tag sprawl).
export default function TagEditor({ files, initialTags = [], vocabulary = [], busy, onSave, onClose }) {
  const [tags, setTags] = useState(initialTags);
  const [input, setInput] = useState("");
  const inputRef = useRef(null);

  useEffect(() => {
    const t = setTimeout(() => inputRef.current?.focus(), 60);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose?.(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  if (!files?.length) return null;

  const add = (raw) => {
    const t = normalizeTag(raw);
    if (!t) return;
    setTags((prev) => (prev.includes(t) ? prev : prev.length >= 12 ? prev : [...prev, t]));
    setInput("");
  };

  const remove = (t) => setTags((prev) => prev.filter((x) => x !== t));

  // Autocomplete: vocabulary + seeds, minus already-added, filtered by input
  const pool = [...new Set([...vocabulary, ...SUGGESTED_TAGS])].filter((t) => !tags.includes(t));
  const matches = input.trim()
    ? pool.filter((t) => t.includes(normalizeTag(input))).slice(0, 5)
    : pool.slice(0, 5);

  const count = files.length;
  const label = count === 1 ? files[0].title || "Untitled" : `${count} files`;

  return (
    <div className="tge-overlay" onClick={onClose}>
      <div className="tge-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Edit tags">
        <div className="tge-head">
          <span className="tge-title">🏷 Tags — <span className="tge-file">{label}</span></span>
          <button onClick={onClose} className="tge-close" aria-label="Close">✕</button>
        </div>

        <div className="tge-chips">
          {tags.map((t) => (
            <span key={t} className={`ups-tag${t === "past-question" || t === "exam" ? " ups-tag-hot" : ""}`}>
              {t}
              <button type="button" onClick={() => remove(t)} aria-label={`Remove ${t}`} className="ups-tag-x">✕</button>
            </span>
          ))}
          {tags.length === 0 && <span className="tge-hint">No tags yet — add one below</span>}
        </div>

        <input
          ref={inputRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if ((e.key === "Enter" || e.key === ",") && input.trim()) { e.preventDefault(); add(input); }
          }}
          placeholder="Type a tag and press Enter…"
          className="tge-input"
        />

        {matches.length > 0 && (
          <div className="tge-suggestions">
            {matches.map((t) => (
              <button key={t} type="button" onClick={() => add(t)} className="tge-sug">{t}</button>
            ))}
          </div>
        )}

        <button
          className="tge-save"
          disabled={busy}
          onClick={() => onSave?.(tags)}
        >
          {busy ? "Saving…" : "Save tags ✓"}
        </button>
      </div>
    </div>
  );
}
