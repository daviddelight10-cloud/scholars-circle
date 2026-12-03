// Offline practice — flashcards and past questions from the downloaded pack.
// Works with zero data (everything is already on the phone). Progress here is
// local to the session; it does not touch the spaced-repetition schedule, and
// the screen says so rather than pretending to sync.
import { useMemo, useState } from "react";

const btn = {
  background: "none", border: "1px solid var(--app-line-strong)", borderRadius: 9,
  color: "var(--app-text)", fontSize: 12, padding: "8px 12px", cursor: "pointer", fontFamily: "inherit", fontWeight: 700,
};
const accent = { borderColor: "var(--app-accent)", color: "var(--app-accent)", background: "rgba(245,166,35,0.08)" };

function Cards({ cards }) {
  const deck = useMemo(() => [...cards].sort(() => Math.random() - 0.5), [cards]);
  const [i, setI] = useState(0);
  const [flip, setFlip] = useState(false);
  const [known, setKnown] = useState(0);
  if (!deck.length) return <Empty what="flashcards" />;
  if (i >= deck.length) {
    return (
      <div style={{ textAlign: "center", padding: "28px 8px" }}>
        <div style={{ fontSize: 28 }}>✅</div>
        <div style={{ fontWeight: 800, margin: "8px 0 4px" }}>Deck done — {known}/{deck.length} knew it</div>
        <button style={{ ...btn, ...accent }} onClick={() => { setI(0); setKnown(0); setFlip(false); }}>Go again</button>
      </div>
    );
  }
  const c = deck[i];
  const next = (gotIt) => { if (gotIt) setKnown((k) => k + 1); setFlip(false); setI((n) => n + 1); };
  return (
    <div>
      <div style={{ fontSize: 11, color: "var(--app-dim)", marginBottom: 6 }}>{i + 1} / {deck.length}{c.topic ? ` · ${c.topic}` : ""}</div>
      <div onClick={() => setFlip((f) => !f)} role="button" tabIndex={0}
        style={{ minHeight: 150, display: "flex", alignItems: "center", justifyContent: "center", textAlign: "center", padding: 16, borderRadius: 14, border: "1px solid var(--app-line-strong)", background: flip ? "rgba(61,214,140,0.07)" : "var(--app-tint-low, rgba(255,255,255,0.03))", cursor: "pointer", fontSize: 14, lineHeight: 1.55 }}>
        {flip ? c.back : c.front}
      </div>
      <div style={{ fontSize: 11, color: "var(--app-dim)", textAlign: "center", margin: "6px 0 10px" }}>{flip ? "" : "Tap the card to reveal the answer"}</div>
      {flip && (
        <div style={{ display: "flex", gap: 8 }}>
          <button style={{ ...btn, flex: 1 }} onClick={() => next(false)}>Again</button>
          <button style={{ ...btn, flex: 1, ...accent }} onClick={() => next(true)}>Knew it</button>
        </div>
      )}
    </div>
  );
}

function Quiz({ questions }) {
  const qs = useMemo(() => [...questions].sort(() => Math.random() - 0.5), [questions]);
  const [i, setI] = useState(0);
  const [picked, setPicked] = useState(null);
  const [score, setScore] = useState(0);
  if (!qs.length) return <Empty what="questions" />;
  if (i >= qs.length) {
    return (
      <div style={{ textAlign: "center", padding: "28px 8px" }}>
        <div style={{ fontSize: 28 }}>🏁</div>
        <div style={{ fontWeight: 800, margin: "8px 0 4px" }}>{score}/{qs.length} correct</div>
        <button style={{ ...btn, ...accent }} onClick={() => { setI(0); setScore(0); setPicked(null); }}>Try again</button>
      </div>
    );
  }
  const q = qs[i];
  const choose = (k) => { if (picked != null) return; setPicked(k); if (k === q.answer) setScore((s) => s + 1); };
  return (
    <div>
      <div style={{ fontSize: 11, color: "var(--app-dim)", marginBottom: 6 }}>
        {i + 1} / {qs.length}{q.year ? ` · ${q.year}` : ""}{q.topic ? ` · ${q.topic}` : ""}
      </div>
      <div style={{ fontSize: 13.5, fontWeight: 700, lineHeight: 1.5, marginBottom: 10 }}>{q.question}</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
        {q.options.map((o, k) => {
          const right = picked != null && k === q.answer;
          const wrong = picked === k && k !== q.answer;
          return (
            <button key={k} onClick={() => choose(k)} disabled={picked != null}
              style={{ ...btn, textAlign: "left", fontWeight: 500, lineHeight: 1.45,
                ...(right ? { borderColor: "#3DD68C", background: "rgba(61,214,140,0.1)" } : {}),
                ...(wrong ? { borderColor: "#ff6b7a", background: "rgba(255,107,122,0.08)" } : {}) }}>
              <b style={{ opacity: 0.7, marginRight: 6 }}>{"ABCD"[k]}</b>{o}
            </button>
          );
        })}
      </div>
      {picked != null && (
        <div style={{ marginTop: 10 }}>
          {q.explanation && <div style={{ fontSize: 12, color: "var(--app-dim)", lineHeight: 1.5, marginBottom: 8 }}>{q.explanation}</div>}
          <button style={{ ...btn, ...accent }} onClick={() => { setPicked(null); setI((n) => n + 1); }}>Next</button>
        </div>
      )}
    </div>
  );
}

function Empty({ what }) {
  return <div style={{ textAlign: "center", color: "var(--app-dim)", fontSize: 12.5, padding: "26px 8px" }}>No {what} in this pack yet — download a fresh pack when you're online.</div>;
}

export default function OfflinePractice({ pack, onClose }) {
  const [tab, setTab] = useState(pack.flashcards?.length ? "cards" : "quiz");
  const when = pack.generatedAt ? new Date(pack.generatedAt).toLocaleDateString() : "";
  return (
    <div style={{ position: "absolute", inset: 0, zIndex: 5, background: "var(--app-bg)", display: "flex", flexDirection: "column" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "12px 16px", borderBottom: "1px solid var(--app-line-strong)" }}>
        <button style={{ ...btn, padding: "5px 10px" }} onClick={onClose}>← Back</button>
        <div style={{ flex: 1, fontWeight: 800, fontSize: 14 }}>Offline practice</div>
        <div style={{ fontSize: 10.5, color: "var(--app-dim)" }}>pack · {when}</div>
      </div>
      <div style={{ display: "flex", gap: 6, padding: "10px 16px 0" }}>
        {[["cards", `Flashcards (${pack.flashcards?.length || 0})`], ["quiz", `Questions (${pack.questions?.length || 0})`]].map(([id, label]) => (
          <button key={id} style={{ ...btn, flex: 1, ...(tab === id ? accent : {}) }} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>
      <div style={{ flex: 1, overflowY: "auto", padding: "14px 16px" }}>
        {tab === "cards" ? <Cards cards={pack.flashcards || []} /> : <Quiz questions={pack.questions || []} />}
      </div>
      <div style={{ padding: "8px 16px 12px", fontSize: 10.5, color: "var(--app-dim)", textAlign: "center" }}>
        Practiced offline — this doesn't change your review schedule.
      </div>
    </div>
  );
}
