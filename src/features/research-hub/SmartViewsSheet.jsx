// Cross-space smart views — organization as cross-section, not location.
// Each row shows its space name as context; tapping a file opens it,
// tapping a review row opens the space.
export default function SmartViewsSheet({ view, files, spaces, folderNames, onOpenFile, onOpenSpace, onClose }) {
  if (!view) return null;
  const titles = {
    pastq: ["📋", "Past questions"],
    week: ["🕐", "Added this week"],
    review: ["⏰", "Needs review"],
  };
  const [icon, title] = titles[view] || ["", ""];
  const isReview = view === "review";
  const rows = isReview ? spaces : files;

  return (
    <div className="tge-overlay" onClick={onClose}>
      <div className="tge-sheet smv-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={title}>
        <div className="tge-head">
          <div className="tge-title">{icon} {title}</div>
          <button type="button" className="tge-close" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="smv-list">
          {isReview ? (
            rows.map((s) => (
              <button type="button" key={s.id} className="smv-row" onClick={() => onOpenSpace(s.id)}>
                <span className="smv-ic">📁</span>
                <span className="smv-main">
                  <span className="smv-title">{s.name}</span>
                  <span className="smv-sub">{s.courseCode || "space"}</span>
                </span>
                <span className="smv-due">{s.due} due</span>
              </button>
            ))
          ) : (
            rows.map((f) => (
              <button type="button" key={f.id} className="smv-row" onClick={() => onOpenFile(f)}>
                <span className="smv-ic">{f.contentType === "exam" ? "📝" : "📄"}</span>
                <span className="smv-main">
                  <span className="smv-title">{f.title}</span>
                  <span className="smv-sub">
                    {folderNames[f.folderId] || "No space"}
                    {(f.tags || []).includes("past-question") ? " · 📋 past-question" : ""}
                  </span>
                </span>
              </button>
            ))
          )}
          {!rows.length && <div className="smv-empty">Nothing here yet.</div>}
        </div>
      </div>
    </div>
  );
}
