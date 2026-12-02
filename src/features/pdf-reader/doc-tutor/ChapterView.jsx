// Doc Tutor — chapter reading view. Typography is the interface: three tint
// colors carry all meaning (gold memory hooks, red-amber exam traps, green
// clinical). One primary action per moment.
import { useEffect, useMemo, useState } from "react";
import { stripStageDirections } from "../page-tutor/lessonUtils.js";
import { mdInline } from "./fmt.jsx";
import { ConfettiBurst } from "../page-tutor/Celebration.jsx";

const fmt = (sec) => {
  if (!sec || !Number.isFinite(sec)) return "0:00";
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
};

// ── Callout cards — the three tints ───────────────────────────────────────
function MemoryHook({ text }) {
  return (
    <div style={{
      margin: "14px 0", padding: "11px 13px", borderRadius: 12,
      background: "rgba(245,166,35,0.09)", border: "1px solid rgba(245,166,35,0.35)",
    }}>
      <div style={{ fontSize: 10.5, fontWeight: 800, color: "#F5A623", letterSpacing: 0.4, marginBottom: 4 }}>💡 MEMORY HOOK</div>
      <div style={{ fontSize: 13, color: "inherit", lineHeight: 1.6 }}>{mdInline(text)}</div>
    </div>
  );
}
function ExamTrap({ text }) {
  return (
    <div style={{
      margin: "14px 0", padding: "11px 13px", borderRadius: 12,
      background: "rgba(255,122,90,0.07)", border: "1px solid rgba(255,122,90,0.3)",
    }}>
      <div style={{ fontSize: 10.5, fontWeight: 800, color: "#FF8A6A", letterSpacing: 0.4, marginBottom: 4 }}>⚠ EXAM TRAP</div>
      <div style={{ fontSize: 13, color: "inherit", lineHeight: 1.6 }}>{mdInline(text)}</div>
    </div>
  );
}

// ── Clinical anchor — reveal interaction, retrieval before exposure ───────
function ClinicalAnchor({ T, anchor }) {
  const [revealed, setRevealed] = useState(false);
  if (!anchor?.scenario) return null;
  return (
    <div style={{
      margin: "18px 0", padding: "14px", borderRadius: 14,
      background: "rgba(61,214,140,0.07)", border: "1px solid rgba(61,214,140,0.35)",
    }}>
      <div style={{ fontSize: 10.5, fontWeight: 800, color: "#3DD68C", letterSpacing: 0.4, marginBottom: 6 }}>🧑‍⚕️ NOW MEET A PATIENT</div>
      <div style={{ fontSize: 13, color: T.text, lineHeight: 1.65 }}>{mdInline(anchor.scenario)}</div>
      {anchor.question ? (
        <div style={{
          marginTop: 10, padding: "10px 12px", borderRadius: 10, fontSize: 12.5, fontWeight: 650,
          background: "rgba(61,214,140,0.09)", color: T.text, lineHeight: 1.55,
        }}>{mdInline(anchor.question)}</div>
      ) : null}
      {!revealed ? (
        <button
          onClick={() => setRevealed(true)}
          style={{
            marginTop: 10, padding: "8px 16px", borderRadius: 9, border: "1px solid rgba(61,214,140,0.45)",
            background: "transparent", color: "#3DD68C", fontSize: 12, fontWeight: 750, cursor: "pointer", fontFamily: "inherit",
          }}
        >Think first — then tap to reveal</button>
      ) : anchor.answer ? (
        <div style={{ marginTop: 10, fontSize: 12.5, color: T.text, lineHeight: 1.65, borderTop: "1px solid rgba(61,214,140,0.25)", paddingTop: 10 }}>
          {mdInline(anchor.answer)}
        </div>
      ) : null}
    </div>
  );
}

// ── Recall check — the MCQ set that IS chapter completion ─────────────────
function RecallCheck({ T, recall, onDone }) {
  const [answers, setAnswers] = useState({}); // idx -> chosen letter
  const total = recall.length;
  const answered = Object.keys(answers).length;
  const allCorrect = total > 0 && recall.every((r, i) => answers[i] && answers[i] === String(r.correct || "").trim().toUpperCase().charAt(0));
  const finished = answered >= total;

  const choose = (qi, letter) => {
    if (answers[qi]) return; // one attempt per question — it counts
    setAnswers((a) => ({ ...a, [qi]: letter }));
  };

  useEffect(() => {
    if (finished) onDone?.(allCorrect);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finished]);

  return (
    <div style={{ marginTop: 22, borderTop: `1px dashed ${T.border}`, paddingTop: 16 }}>
      <div style={{ fontSize: 10.5, fontWeight: 800, color: T.muted, letterSpacing: 0.5 }}>— BEFORE YOU MOVE ON —</div>
      <div style={{ fontSize: 13, color: T.text, marginTop: 6, fontWeight: 650 }}>
        {total === 1 ? "One question. That's all." : `${["", "One", "Two", "Three", "Four"][total] || total} question${total === 1 ? "" : "s"}. That's all.`}
      </div>
      {recall.map((r, qi) => {
        const chosen = answers[qi];
        const correctLetter = String(r.correct || "").trim().toUpperCase().charAt(0);
        const options = Array.isArray(r.options) ? r.options : [];
        return (
          <div key={qi} style={{
            marginTop: 12, padding: "12px 13px", borderRadius: 13,
            border: `1px solid ${T.border}`, background: T.inputBg,
          }}>
            <div style={{ fontSize: 12.5, fontWeight: 700, color: T.text, lineHeight: 1.55 }}>{mdInline(r.question)}</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 9 }}>
              {options.map((opt, oi) => {
                const letter = String.fromCharCode(65 + oi);
                const isCorrect = letter === correctLetter;
                const isChosen = chosen === letter;
                let bg = "transparent", border = `1px solid ${T.border}`, color = T.text;
                if (chosen) {
                  if (isCorrect) { bg = "rgba(61,214,140,0.13)"; border = "1px solid rgba(61,214,140,0.55)"; }
                  else if (isChosen) { bg = "rgba(255,122,122,0.1)"; border = "1px solid rgba(255,122,122,0.5)"; color = T.muted; }
                  else { color = T.muted; }
                }
                return (
                  <button
                    key={oi}
                    onClick={() => choose(qi, letter)}
                    disabled={!!chosen}
                    style={{
                      display: "flex", alignItems: "flex-start", gap: 8, padding: "8px 10px", borderRadius: 9,
                      background: bg, border, color, cursor: chosen ? "default" : "pointer",
                      fontFamily: "inherit", textAlign: "left", fontSize: 12, lineHeight: 1.5,
                    }}
                  >
                    <span style={{ fontWeight: 800, flexShrink: 0, opacity: 0.75 }}>{letter}</span>
                    <span style={{ flex: 1 }}>{mdInline(String(opt).replace(/^[A-D][.)]\s*/, ""))}</span>
                    {chosen && isCorrect && <span style={{ color: "#3DD68C", fontWeight: 800 }}>✓</span>}
                    {chosen && isChosen && !isCorrect && <span style={{ color: "#ff7a7a", fontWeight: 800 }}>✕</span>}
                  </button>
                );
              })}
            </div>
            {chosen && (
              <div style={{ marginTop: 8, fontSize: 11.5, lineHeight: 1.55, color: chosen === correctLetter ? "#3DD68C" : T.muted }}>
                {chosen === correctLetter ? "Correct — " : ""}{mdInline(r.answer || "")}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ── Audio bar — quiet control row inside the chapter ──────────────────────
function AudioBar({ T, chapter, player, canGenerate, speechOk, onListen, onToggle, onSeek, onSpeed }) {
  const hasAudio = chapter.audioStatus === "ready" || chapter.audioStatus === "partial";
  const pending = chapter.audioStatus === "pending";
  const playing = player.playing;
  const progress = player.mode === "speech"
    ? (player.chunks > 1 ? player.chunk / (player.chunks - 1) : 0)
    : (player.dur > 0 ? player.time / player.dur : 0);

  if (!hasAudio && !pending) {
    return (
      <button
        onClick={onListen}
        title={canGenerate ? "Generate chapter audio" : "Chapter audio is a Premium feature"}
        style={{
          display: "flex", alignItems: "center", gap: 7, padding: "7px 13px", borderRadius: 99,
          border: `1px solid ${T.border}`, background: "transparent", color: T.muted,
          fontSize: 11.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit",
        }}
      >🎧 listen · {!canGenerate ? "✨" : "prepare audio"}</button>
    );
  }
  return (
    <div style={{
      display: "flex", alignItems: "center", gap: 8, padding: "7px 11px", borderRadius: 12,
      border: `1px solid ${T.border}`, background: T.inputBg, flex: 1, minWidth: 0,
    }}>
      {pending && player.idx < 0 ? (
        <span style={{ fontSize: 11, color: "#4F8EF7", fontWeight: 700, display: "flex", alignItems: "center", gap: 6 }}>
          <span className="dt-spin" style={{ display: "inline-block", width: 11, height: 11, borderRadius: "50%", border: "2px solid rgba(79,142,247,0.25)", borderTopColor: "#4F8EF7" }} />
          preparing audio — keep reading
        </span>
      ) : (
        <>
          <button onClick={onToggle} style={{
            width: 30, height: 30, borderRadius: "50%", border: "none", flexShrink: 0,
            background: "rgba(245,166,35,0.15)", color: "#F5A623", fontSize: 12, cursor: "pointer", fontFamily: "inherit",
          }}>{playing ? "⏸" : "▶"}</button>
          <div style={{ flex: 1, height: 3, borderRadius: 99, background: T.chipBg, overflow: "hidden" }}>
            <div style={{ height: "100%", width: `${Math.round(progress * 100)}%`, background: "#F5A623", transition: "width .4s linear" }} />
          </div>
          <span style={{ fontSize: 10, color: T.muted, fontVariantNumeric: "tabular-nums", flexShrink: 0 }}>
            {player.mode === "speech" ? `${player.chunk + 1}/${player.chunks}` : `${fmt(player.time)}`}
          </span>
          <button onClick={() => onSeek(-15)} style={{ background: "none", border: "none", color: T.muted, fontSize: 11, cursor: "pointer", fontFamily: "inherit", padding: 2 }}>↺15</button>
          <button onClick={() => onSeek(15)} style={{ background: "none", border: "none", color: T.muted, fontSize: 11, cursor: "pointer", fontFamily: "inherit", padding: 2 }}>15↻</button>
          <button onClick={onSpeed} style={{ background: "none", border: "none", color: T.muted, fontSize: 10.5, fontWeight: 800, cursor: "pointer", fontFamily: "inherit", padding: 2 }}>{player.speed}×</button>
        </>
      )}
    </div>
  );
}

// ── The chapter reading view ──────────────────────────────────────────────
export default function ChapterView({
  T, course, chapter, player, isPremiumUser, speechOk, completed,
  onBack, onListen, onToggle, onSeek, onSpeed, onPlaySection,
  onComplete, onOpenPage,
}) {
  const content = chapter.content || {};
  const sections = Array.isArray(content.sections) ? content.sections : [];
  const done = completed.has(chapter.idx);
  const [celebrate, setCelebrate] = useState(false);
  const [xpPop, setXpPop] = useState(0);

  const handleRecallDone = async (allCorrect) => {
    if (done) return;
    const xp = await onComplete(chapter.idx);
    if (xp > 0) {
      setXpPop(xp);
      setCelebrate(true);
      setTimeout(() => setCelebrate(false), 1800);
    }
  };

  // Chapter position dots — quiet progress, never explained.
  const dots = useMemo(() => (course.chapters || []).map((c) => c.idx), [course.chapters]);

  const nextChapter = (course.chapters || [])[chapter.idx + 1];
  const nextReady = nextChapter && nextChapter.status === "ready" && !nextChapter.locked;

  return (
    <div style={{ overflowY: "auto", WebkitOverflowScrolling: "touch", flex: 1, padding: "12px 18px 26px", position: "relative" }}>
      {celebrate && <ConfettiBurst />}
      {xpPop > 0 && (
        <div style={{
          position: "absolute", top: 60, left: "50%", transform: "translateX(-50%)",
          padding: "8px 18px", borderRadius: 99, background: "rgba(245,166,35,0.15)",
          border: "1px solid rgba(245,166,35,0.5)", color: "#F5A623", fontSize: 13, fontWeight: 800,
          zIndex: 5, animation: "dt-xp-float 1.8s ease forwards", pointerEvents: "none",
        }}>✦ +{xpPop} XP</div>
      )}
      <style>{`@keyframes dt-xp-float { 0% { opacity: 0; transform: translate(-50%, 10px) } 15% { opacity: 1; transform: translate(-50%, 0) } 80% { opacity: 1 } 100% { opacity: 0; transform: translate(-50%, -14px) } }`}</style>

      {/* Header — back, position dots, audio control */}
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
        <button onClick={onBack} style={{
          background: "none", border: "none", color: T.muted, fontSize: 16, cursor: "pointer",
          fontFamily: "inherit", padding: "2px 4px", flexShrink: 0,
        }}>←</button>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 10.5, color: T.muted, fontWeight: 700, display: "flex", alignItems: "center", gap: 7 }}>
            <span>Chapter {chapter.idx + 1} of {(course.chapters || []).length}</span>
            <span style={{ letterSpacing: 2, fontSize: 8 }}>
              {dots.map((d) => (
                <span key={d} style={{ color: d === chapter.idx ? "#F5A623" : completed.has(d) ? "#3DD68C" : T.border }}>
                  {d === chapter.idx ? "●" : completed.has(d) ? "●" : "○"}
                </span>
              ))}
            </span>
          </div>
        </div>
        <AudioBar
          T={T} chapter={chapter} player={player} speechOk={speechOk}
          canGenerate={isPremiumUser}
          onListen={() => onListen(chapter)}
          onToggle={onToggle} onSeek={onSeek} onSpeed={onSpeed}
        />
      </div>

      {/* Title — teaching title, not slide title */}
      <div style={{ fontSize: 17, fontWeight: 800, color: T.text, lineHeight: 1.3, marginTop: 6 }}>{chapter.title}</div>
      {chapter.subtitle ? <div style={{ fontSize: 12, color: T.muted, marginTop: 4, lineHeight: 1.5 }}>{chapter.subtitle}</div> : null}

      {/* Sections — typography carries the reading experience */}
      <div style={{ marginTop: 14 }}>
        {sections.map((s, si) => {
          const isPlayingSection = player.idx === si && player.playing;
          return (
            <div key={s.id || si} style={{ marginBottom: 20 }}>
              {s.heading && (
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 800, color: T.text, flex: 1 }}>{s.heading}</div>
                  {(chapter.audioStatus === "ready" || chapter.audioStatus === "partial") && (
                    <button
                      onClick={() => onPlaySection(si)}
                      style={{
                        background: "none", border: "none", cursor: "pointer", fontSize: 12, fontFamily: "inherit",
                        color: isPlayingSection ? "#F5A623" : T.muted, padding: 2,
                      }}
                    >{isPlayingSection ? "⏸" : "▶"}</button>
                  )}
                </div>
              )}
              <div style={{
                fontSize: 13.5, color: T.text, lineHeight: 1.75, marginTop: 5, opacity: 0.95,
                ...(isPlayingSection ? { background: "rgba(245,166,35,0.05)", borderRadius: 8, padding: "6px 8px", margin: "5px -8px 0" } : {}),
              }}>
                {mdInline(stripStageDirections(s.explanation || ""))}
              </div>

              {/* Term chips — inline, never a glossary */}
              {Array.isArray(s.terms) && s.terms.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 8 }}>
                  {s.terms.map((t, ti) => (
                    <div key={ti} style={{
                      fontSize: 11.5, color: T.muted, lineHeight: 1.5, paddingLeft: 10,
                      borderLeft: `2px solid ${T.border}`,
                    }}>
                      <span style={{ color: "#4F8EF7", fontWeight: 750 }}>{t.term}</span>
                      {t.meaning ? ` · ${t.meaning}` : ""}
                    </div>
                  ))}
                </div>
              )}

              {s.memory_hook ? <MemoryHook text={s.memory_hook} /> : null}
              {s.exam_trap ? <ExamTrap text={s.exam_trap} /> : null}

              {/* Diagram honesty — deep links to real pages, quiet text links */}
              {Array.isArray(s.anchor_pages) && s.anchor_pages.length > 0 && (
                <div style={{ marginTop: 6, display: "flex", gap: 10, flexWrap: "wrap" }}>
                  {s.anchor_pages.map((p) => (
                    <button
                      key={p}
                      onClick={() => onOpenPage?.(p)}
                      style={{
                        background: "none", border: "none", cursor: "pointer", fontFamily: "inherit",
                        fontSize: 11, color: "#4F8EF7", padding: 0, textDecoration: "underline",
                        textDecorationColor: "rgba(79,142,247,0.4)", textUnderlineOffset: 3,
                      }}
                    >see page {p} ↗</button>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <ClinicalAnchor T={T} anchor={content.clinical_anchor} />

      {/* Key points — the chapter in one breath */}
      {Array.isArray(content.key_points) && content.key_points.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <div style={{ fontSize: 10.5, fontWeight: 800, color: T.muted, letterSpacing: 0.5 }}>THE CHAPTER IN ONE BREATH</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
            {content.key_points.map((k, i) => (
              <div key={i} style={{ display: "flex", gap: 8, fontSize: 12.5, color: T.text, lineHeight: 1.55 }}>
                <span style={{ color: "#F5A623", flexShrink: 0 }}>✦</span>
                <span>{mdInline(k)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Recall — completion mechanic */}
      {Array.isArray(content.recall) && content.recall.length > 0 && !done && (
        <RecallCheck T={T} recall={content.recall} onDone={handleRecallDone} />
      )}

      {/* Completion state */}
      {done && (
        <div style={{ marginTop: 22, textAlign: "center" }}>
          <div style={{ fontSize: 13, fontWeight: 750, color: "#3DD68C" }}>✦ Chapter {chapter.idx + 1} complete</div>
          {nextReady ? (
            <div style={{ fontSize: 11.5, color: T.muted, marginTop: 6 }}>
              ← back to chapters — <span style={{ color: T.text, fontWeight: 650 }}>{nextChapter.title}</span> is ready
            </div>
          ) : nextChapter && nextChapter.locked ? (
            <div style={{ fontSize: 11.5, color: "#F5A623", marginTop: 6 }}>✨ Premium unlocks chapter {chapter.idx + 2}</div>
          ) : nextChapter ? (
            <div style={{ fontSize: 11.5, color: T.muted, marginTop: 6 }}>Chapter {chapter.idx + 2} is still being written — check back shortly</div>
          ) : (
            <div style={{ fontSize: 11.5, color: T.muted, marginTop: 6 }}>That was the final chapter — well done</div>
          )}
        </div>
      )}
    </div>
  );
}
