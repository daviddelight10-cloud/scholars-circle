// Doc Tutor — entry CTA + course home (chapter list).
// Design rule: one primary action per screen, gold; everything else quiet.
import { openPremium } from "../../../lib/premium.js";

const TYPE_LABEL = {
  lecture_slides: "Lecture slides",
  textbook: "Textbook",
  notes: "Notes",
  past_questions: "Past questions",
};

// ── Entry — the single inviting action ────────────────────────────────────
export function CourseEntry({ T, status, error, onStart }) {
  if (status === "scanned") {
    return (
      <div style={{ padding: "34px 20px", textAlign: "center" }}>
        <div style={{ fontSize: 30, marginBottom: 10 }}>📷</div>
        <div style={{ fontSize: 14, fontWeight: 800, color: T.text, lineHeight: 1.4 }}>This PDF is a scan</div>
        <div style={{ fontSize: 12.5, color: T.muted, marginTop: 6, lineHeight: 1.6, maxWidth: 300, margin: "6px auto 0" }}>
          Its pages are images with no readable text — the tutor needs a text-based PDF to teach from.
        </div>
      </div>
    );
  }
  if (status === "error" || status === "premium") {
    return (
      <div style={{ padding: "34px 20px", textAlign: "center" }}>
        <div style={{ fontSize: 13, color: status === "premium" ? "#F5A623" : T.accent, lineHeight: 1.6, maxWidth: 300, margin: "0 auto" }}>
          {error || "Something went wrong."}
        </div>
        {status === "premium" ? (
          <button
            onClick={() => openPremium?.("Doc Tutor")}
            style={{ marginTop: 16, padding: "11px 22px", borderRadius: 10, border: "none", background: "#F5A623", color: "#1B212D", fontSize: 13, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" }}
          >✨ Go Premium</button>
        ) : (
          <button
            onClick={onStart}
            style={{ marginTop: 16, padding: "9px 20px", borderRadius: 9, border: `1px solid ${T.border}`, background: "transparent", color: T.text, fontSize: 12.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}
          >Try again</button>
        )}
      </div>
    );
  }
  return (
    <div style={{ padding: "40px 22px", textAlign: "center" }}>
      <div style={{
        width: 54, height: 54, margin: "0 auto 14px", borderRadius: "50%",
        background: "radial-gradient(circle, rgba(245,166,35,0.25), rgba(245,166,35,0.05) 70%)",
        display: "flex", alignItems: "center", justifyContent: "center", fontSize: 24,
      }}>✨</div>
      <div style={{ fontSize: 16.5, fontWeight: 800, color: T.text, lineHeight: 1.3 }}>Teach me this document</div>
      <div style={{ fontSize: 12.5, color: T.muted, marginTop: 8, lineHeight: 1.65, maxWidth: 290, margin: "8px auto 0" }}>
        A guided course built from these pages — simple explanations, clinical pearls, memory hooks, and checks as you go.
      </div>
      <button
        onClick={onStart}
        disabled={status === "starting"}
        style={{
          marginTop: 20, padding: "12px 30px", borderRadius: 11, border: "none",
          background: "linear-gradient(135deg,#F5B942,#E8963C)", color: "#1B212D",
          fontSize: 13.5, fontWeight: 800, cursor: status === "starting" ? "wait" : "pointer",
          fontFamily: "inherit", opacity: status === "starting" ? 0.75 : 1,
          boxShadow: "0 4px 18px rgba(245,166,35,0.3)",
        }}
      >{status === "starting" ? "Reading your document…" : "Start learning"}</button>
      {status === "starting" && (
        <div style={{ fontSize: 11.5, color: T.muted, marginTop: 12 }}>Planning your course — a few seconds</div>
      )}
    </div>
  );
}

// ── Chapter row ───────────────────────────────────────────────────────────
function ChapterRow({ T, ch, hook, done, active, onOpen }) {
  const ready = ch.status === "ready";
  const generating = ch.status === "generating" || ch.status === "pending";
  const failed = ch.status === "failed";
  const locked = ch.locked;
  return (
    <button
      onClick={() => ready && !locked && onOpen(ch.idx)}
      disabled={!ready || locked}
      style={{
        width: "100%", display: "flex", alignItems: "flex-start", gap: 11, padding: "12px 13px",
        borderRadius: 13, border: `1px solid ${active ? "rgba(245,166,35,0.45)" : T.border}`,
        background: active ? "rgba(245,166,35,0.07)" : T.inputBg,
        cursor: ready && !locked ? "pointer" : "default", fontFamily: "inherit", textAlign: "left",
        opacity: generating ? 0.85 : 1, transition: "border-color .2s ease",
      }}
    >
      <span style={{
        width: 26, height: 26, borderRadius: "50%", flexShrink: 0, marginTop: 1,
        display: "flex", alignItems: "center", justifyContent: "center",
        fontSize: 11, fontWeight: 800,
        background: done ? "rgba(61,214,140,0.16)" : ready ? "rgba(245,166,35,0.13)" : T.chipBg,
        color: done ? "#3DD68C" : ready ? "#F5A623" : T.muted,
        border: `1.5px solid ${done ? "rgba(61,214,140,0.5)" : ready ? "rgba(245,166,35,0.45)" : T.border}`,
      }}>
        {done ? "✓" : locked ? "🔒" : ch.idx + 1}
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: "block", fontSize: 13, fontWeight: 750, color: ready ? T.text : T.muted, lineHeight: 1.35 }}>
          {ch.title}
        </span>
        {ch.subtitle ? (
          <span style={{ display: "block", fontSize: 11, color: T.muted, marginTop: 2, lineHeight: 1.45 }}>{ch.subtitle}</span>
        ) : null}
        <span style={{ display: "block", fontSize: 10.5, marginTop: 4, fontWeight: 700 }}>
          {generating && <span style={{ color: "#4F8EF7" }}>preparing…</span>}
          {failed && <span style={{ color: "#ff7a7a" }}>couldn't write this chapter</span>}
          {ready && locked && <span style={{ color: "#F5A623" }}>✨ premium</span>}
          {ready && !locked && hook ? <span style={{ color: T.muted, fontWeight: 500 }}>{hook}</span> : null}
        </span>
      </span>
      {generating && (
        <span style={{ flexShrink: 0, marginTop: 4 }}>
          <span className="dt-spin" style={{
            display: "inline-block", width: 13, height: 13, borderRadius: "50%",
            border: "2px solid rgba(79,142,247,0.25)", borderTopColor: "#4F8EF7",
          }} />
        </span>
      )}
      {ready && !locked && <span style={{ fontSize: 12, color: T.muted, flexShrink: 0, marginTop: 5 }}>→</span>}
    </button>
  );
}

// ── Course home — chapter list with live assembly ─────────────────────────
export default function CourseHome({ T, course, completed, activeChapter, onOpenChapter }) {
  const chapters = course.chapters || [];
  const hooks = course.outlineHooks || [];
  const unsettled = chapters.some((c) => c.status === "pending" || c.status === "generating");
  const readyCount = chapters.filter((c) => c.status === "ready").length;
  const doneCount = chapters.filter((c) => completed.has(c.idx)).length;
  const pct = chapters.length ? Math.round((doneCount / chapters.filter((c) => !c.locked).length) * 100) : 0;

  return (
    <div style={{ overflowY: "auto", WebkitOverflowScrolling: "touch", flex: 1, padding: "10px 14px 18px", display: "flex", flexDirection: "column", gap: 8 }}>
      <style>{`@keyframes dt-spin { to { transform: rotate(360deg) } } .dt-spin { animation: dt-spin 0.9s linear infinite }`}</style>

      {/* Course identity — the document becomes a real course */}
      <div style={{ paddingBottom: 4 }}>
        <div style={{ fontSize: 16, fontWeight: 800, color: T.text, lineHeight: 1.3 }}>{course.title || "Your course"}</div>
        <div style={{ fontSize: 11.5, color: T.muted, marginTop: 3 }}>
          {TYPE_LABEL[course.docType] || "Document"} · {chapters.length} chapter{chapters.length === 1 ? "" : "s"}
        </div>
        {course.pitch ? (
          <div style={{ fontSize: 12.5, color: T.text, marginTop: 9, lineHeight: 1.6, fontStyle: "italic", opacity: 0.92 }}>
            "{course.pitch}"
          </div>
        ) : null}
      </div>

      {/* Progress — assembly bar while generating, mastery bar after */}
      <div style={{ marginBottom: 4 }}>
        <div style={{ height: 4, borderRadius: 99, background: T.chipBg, overflow: "hidden" }}>
          <div style={{
            height: "100%", borderRadius: 99, transition: "width .6s ease",
            width: `${unsettled ? Math.round((readyCount / Math.max(1, chapters.length)) * 100) : pct}%`,
            background: unsettled ? "#4F8EF7" : "linear-gradient(90deg,#F5B942,#E8963C)",
          }} />
        </div>
        <div style={{ fontSize: 10.5, color: T.muted, marginTop: 4, fontWeight: 600 }}>
          {unsettled
            ? `Building your course — ${readyCount} of ${chapters.length} chapters ready`
            : doneCount > 0 ? `${doneCount} chapter${doneCount === 1 ? "" : "s"} complete` : "Ready — start with chapter 1"}
        </div>
      </div>

      {chapters.map((ch) => (
        <ChapterRow
          key={ch.id}
          T={T}
          ch={ch}
          hook={hooks[ch.idx]?.hook || ""}
          done={completed.has(ch.idx)}
          active={activeChapter === ch.idx}
          onOpen={onOpenChapter}
        />
      ))}

      {chapters.some((c) => c.locked) && (
        <div style={{
          marginTop: 4, padding: "11px 13px", borderRadius: 12, fontSize: 11.5, lineHeight: 1.55,
          border: "1px solid rgba(245,166,35,0.3)", background: "rgba(245,166,35,0.06)", color: T.muted,
        }}>
          ✨ The first {course.freeReadChapters || 2} chapters are free. <span style={{ color: "#F5A623", fontWeight: 700 }}>Premium</span> unlocks the full course.
        </div>
      )}
    </div>
  );
}
