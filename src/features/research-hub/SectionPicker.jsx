import { useState } from "react";

// Bottom sheet for moving files into a section inside a space. Lists the
// folder's existing sections, offers Unsorted, and creates new sections
// inline — no separate management screen anywhere.
export default function SectionPicker({ count, sections, onPick, onClose }) {
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");

  const create = () => {
    const name = newName.trim();
    if (!name) return;
    onPick(name);
  };

  return (
    <div className="tge-overlay" onClick={onClose}>
      <div className="tge-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Move to section">
        <div className="tge-head">
          <div className="tge-title">
            Move to section <span className="tge-file">· {count} file{count === 1 ? "" : "s"}</span>
          </div>
          <button type="button" className="tge-close" onClick={onClose} aria-label="Close">✕</button>
        </div>

        <div className="secp-list">
          <button type="button" className="secp-row" onClick={() => onPick(null)}>
            <span className="secp-name">Unsorted</span>
            <span className="secp-hint">no section</span>
          </button>
          {sections.map((s) => (
            <button type="button" key={s} className="secp-row" onClick={() => onPick(s)}>
              <span className="secp-name">{s}</span>
            </button>
          ))}
          {creating ? (
            <div className="secp-newrow">
              <input
                autoFocus
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") create(); if (e.key === "Escape") setCreating(false); }}
                placeholder="e.g. Past questions, Week 3, Lab"
                maxLength={60}
                className="secp-input"
              />
              <button type="button" className="secp-create" disabled={!newName.trim()} onClick={create}>Add</button>
            </div>
          ) : (
            <button type="button" className="secp-row secp-plus" onClick={() => setCreating(true)}>
              + New section
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
