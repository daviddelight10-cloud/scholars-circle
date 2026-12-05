import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from "react";
import { createPortal } from "react-dom";
import AiOrb from "../../components/AiOrb.jsx";
import MarkdownText from "../../components/MarkdownText.jsx";
import McqCard from "../../components/McqCard.jsx";
import { parseMcqSegments } from "../../lib/mcqBlocks.js";
import { callAIMultimodalStream } from "../../lib/aiClient.js";
import { scholarChat, getScholarMemory, setScholarStyle, forgetScholarMemory, sendScholarFeedback, getOfflinePack, listConversations, createConversation, loadConversation, saveConversation, deleteConversation } from "../../lib/scholarApi.js";
import OfflinePractice from "./OfflinePractice.jsx";
import GuidedStudy from "../GuidedStudy.jsx";
import { extractFileText } from "../../lib/extractFileText.js";
import { downscaleImage, readFileAsDataUrl } from "../../lib/imageUtils.js";
import { haptics } from "../../lib/haptics.js";
import { useAttentionBusy } from "../../lib/attentionBus.js";
import { authFetch } from "../../lib/authToken.js";
import { History, Plus, X, Maximize2, Minimize2, MoreVertical, Brain } from "lucide-react";
import { API_BASE, FREE_TIER_LIMITS } from "../../lib/constants.js";
import { QUIZ_NEXT_CHIPS } from "../pdf-reader/chatPrompts.js";
import { SCHOLAR_SYSTEM } from "./scholarPrompt.js";
import { useReviewPlan, examKeyOf, daysUntil, readiness } from "../../hooks/useReviewPlan.js";
import { freeTierPhase, canUse, consume } from "../../lib/freeTier.js";

const MAX_HISTORY = 10;
const SEEN_KEY = "sc_scholar_seen";
const FAB_KEY = "sc_scholar_fab_top";

// App-var-backed theme for McqCard (it only reads these fields).
const T = {
  border: "var(--app-line-strong)",
  hover: "var(--app-tint-med)",
  muted: "var(--app-dim)",
  text: "var(--app-text)",
  toolbar: "var(--app-card2)",
  accent: "var(--app-accent)",
};

const THINK_VERBS = ["Thinking", "Connecting ideas", "Drafting answer", "Checking details"];
const INTRO_KEY = "sc_scholar_intro";
const MOOD_KEY = "sc_mood_today";
// Daily check-in — id, chip label, the mascot's reply, orb reaction.
const MOODS = [
  ["good", "😊 Good", "Love it — let's make it count ✨", "excited"],
  ["okay", "😐 Okay", "Steady day — I'm here when you need me", "greeting"],
  ["struggling", "😩 Struggling", "Then we go light today — small wins only 💛", "greeting"],
  ["pumped", "⚡ Pumped", "Beast mode — let's go 🔥", "excited"],
];

// Questions phrased as "teach/study/learn me X" want the full Scholar, not a
// chat bubble — routed there with the topic prefilled. Conservative on
// purpose: plain "explain X" stays in chat.
const TUTOR_INTENT = /\b(teach me|tutor me|full lesson|lesson on|study\b|learn\b|roadmap|walk me through|i want to (learn|study)|help me (learn|study)|course on|tutorial on)\b/i;

const extractTopic = (q) =>
  q
    .replace(/^(please\s+)?(can you\s+|could you\s+|hey\s+)?/i, "")
    .replace(/^(teach me|tutor me|help me (to )?(learn|study|understand)|i want to (learn|study|understand)|study|learn( about)?|walk me through|give me a (full )?(lesson|tutorial|roadmap|course)( on)?|lesson on|roadmap for|course on|tutorial on)\s*/i, "")
    .replace(/[?.!\s]+$/g, "")
    .replace(/\b(in detail|in depth|deeply|step by step|from scratch|for beginners?|please)\b/gi, "")
    .trim()
    .slice(0, 120);

// Pull a studyable topic out of an answered question for the "learn deeply"
// route — "what is glycolysis" / "explain glycolysis" → "glycolysis".
const deepTopic = (q) =>
  q
    .replace(/^(please\s+)?(can you\s+|could you\s+|hey\s+|hi\s+|hello\s+|so\s+|okay\s+|ok\s+)?/i, "")
    .replace(/^(what (is|are|was|were|does|do|did|happens|happened)s?\s+|explain( to me| me)?|tell me( about)?|describe|define|discuss|how (does|do|did|can|to)\s+|why (is|are|does|do|was|did)\s+|break down|help me understand)\s*/i, "")
    .replace(/^(the|a|an)\s+/i, "")
    .replace(/[?.!\s]+$/g, "")
    .trim();

// Only offer the deep-learn route after genuine knowledge questions — not
// commands, quiz flow, or chit-chat.
const COMMAND_START = /^(next|continue|another|repeat|again|more|simpler|easier|harder|yes\b|no\b|ok\b|okay|thanks|thank|stop|skip|i got|got it|correct|wrong|try again|summarize my|explain my attached|quiz me on my attached)/i;
const looksLearnable = (q) => {
  const t = (q || "").trim();
  return t.length >= 4 && t.length <= 80 && !COMMAND_START.test(t);
};

// Photos per chat message — a 2-4 page scanned past question is the real
// use case. Vision cost scales linearly with count, and the proxy body is
// capped, so 4 is the deliberate ceiling.
const MAX_PHOTOS = 4;

// ── Agent material/action cards ───────────────────────────────────────────
// Rendered inside assistant bubbles when the agent's tools surface real
// materials or generate content. The whole point of the agentic orb: the
// answer is never just text when the app has the thing itself.
const MAT_TYPE_ICON = {
  mcq: "❓", exam: "📝", pdf: "📄", note: "📓", notes: "📓",
  flashcard_deck: "🃏", flashcards: "🃏", image: "🖼️", pptx: "📊",
  docx: "📄", txt: "📄", summary: "📋",
};

function MaterialCard({ mat, onOpen, onQuiz, onPractice, onShare, onSave }) {
  const [moreOpen, setMoreOpen] = useState(false);
  const meta = [
    mat.courseCode || mat.subject || null,
    mat.questionCount ? `${mat.questionCount} questions` : null,
    mat.folderName ? `📁 ${mat.folderName}` : null,
  ].filter(Boolean).join(" · ");
  const menuItem = (label, fn) => (
    <button
      key={label}
      onClick={() => { setMoreOpen(false); fn(mat); }}
      style={{
        display: "block", width: "100%", textAlign: "left",
        background: "none", border: "none", cursor: "pointer", fontFamily: "inherit",
        padding: "9px 12px", borderRadius: 8, fontSize: 12.5, fontWeight: 600, color: "var(--app-text)",
      }}
    >
      {label}
    </button>
  );
  return (
    <div className="gs-mat-card">
      <div className="gs-mat-head">
        <span className="gs-mat-icon">{MAT_TYPE_ICON[mat.contentType] || "📄"}</span>
        <div className="gs-mat-titlebox">
          <div className="gs-mat-title">{mat.title}</div>
          <div className="gs-mat-meta">
            {mat.mine ? <span className="gs-mat-mine">yours</span> : (mat.ownerName ? <span>{mat.ownerName}</span> : null)}
            {meta && <span>{mat.mine || mat.ownerName ? ` · ${meta}` : meta}</span>}
          </div>
        </div>
      </div>
      {mat.matchSnippet && (
        <div className="gs-mat-snippet">«…{mat.matchSnippet}…»</div>
      )}
      <div className="gs-mat-actions">
        {mat.shareToken && (
          <button className="gs-mat-btn primary" onClick={() => onOpen(mat)}>Open</button>
        )}
        <button className="gs-mat-btn" onClick={() => onQuiz(mat)}>Quiz me</button>
        <span style={{ position: "relative", display: "inline-block" }}>
          <button
            className="gs-mat-btn"
            onClick={() => setMoreOpen((v) => !v)}
            aria-label="More actions"
            aria-expanded={moreOpen}
            style={{ display: "inline-flex", alignItems: "center", gap: 2 }}
          >
            <MoreVertical size={13} />
          </button>
          {moreOpen && (
            <>
              <div
                style={{ position: "fixed", inset: 0, zIndex: 40 }}
                onClick={() => setMoreOpen(false)}
                aria-hidden="true"
              />
              <div style={{
                position: "absolute", bottom: "calc(100% + 6px)", right: 0, zIndex: 41, minWidth: 168,
                background: "var(--app-surface)", border: "1px solid var(--app-line-strong)",
                borderRadius: 12, boxShadow: "0 12px 34px rgba(0,0,0,0.5)", padding: 5,
              }}>
                {menuItem("Practice", onPractice)}
                {menuItem("Save to your space", onSave || (() => {}))}
                {mat.shareToken ? menuItem("Share", (m) => onShare?.(m)) : null}
              </div>
            </>
          )}
        </span>
      </div>
    </div>
  );
}

// WhatsApp is where Nigerian students actually study together — one tap shares
// an answer, a material, or a practice challenge as a ready-to-send message.
const appOrigin = () => (typeof window !== "undefined" ? window.location.origin : "");
const toWhatsApp = (text) => {
  try { window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank", "noopener"); } catch {}
};
const answerShareText = (content) => {
  const clean = String(content || "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\*\*(.+?)\*\*/g, "*$1*")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const body = clean.length > 650 ? `${clean.slice(0, 650).replace(/\s+\S*$/, "")}…` : clean;
  return `${body}\n\n— Scholar · Scholars' Circle ${appOrigin()}`;
};

function ActionResultCard({ action, onOpen, onShare }) {
  return (
    <div className="gs-mat-card gs-action-card">
      <div className="gs-mat-head">
        <span className="gs-mat-icon">✨</span>
        <div className="gs-mat-titlebox">
          <div className="gs-mat-title">{action.label}</div>
          <div className="gs-mat-meta">
            {action.kind === "open_course"
              ? `guided course${action.chapter ? ` · chapter ${action.chapter}` : ""}${action.resourceTitle ? ` · ${action.resourceTitle}` : ""}`
              : `saved to your account${action.resourceTitle ? ` · from "${action.resourceTitle}"` : ""}`}
          </div>
        </div>
      </div>
      <div className="gs-mat-actions">
        <button className="gs-mat-btn primary" onClick={() => onOpen(action)}>
          {action.kind === "practice_questions" ? "Start practicing" : action.kind === "open_course" ? "Open course" : "Open"}
        </button>
        {action.kind === "practice_questions" && action.shareToken && (
          <button className="gs-mat-btn" onClick={() => onShare?.(action)}>Challenge a friend</button>
        )}
      </div>
    </div>
  );
}

const ThinkingBubble = ({ status }) => {
  const [vi, setVi] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setVi((v) => (v + 1) % THINK_VERBS.length), 1700);
    return () => clearInterval(t);
  }, []);
  // Live tool status from the agent ("Searching your space…") beats the
  // rotating placeholder verbs — it's real, and the student learns what the
  // orb can actually do by watching it work.
  const label = status || `${THINK_VERBS[vi]}…`;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, color: status ? "var(--app-accent)" : "var(--app-dim)", fontSize: 12.5, padding: "8px 4px" }}>
      <span className="gs-typing"><i /><i /><i /></span>
      {label}
    </div>
  );
};

// Nearest upcoming exam across all folders (null when none within 60d).
function nextExam(folders, prefs) {
  let best = null;
  for (const f of folders || []) {
    const d = daysUntil(prefs?.[examKeyOf(f)]);
    if (d != null && d >= 0 && d <= 60 && (!best || d < best.days)) {
      best = { name: f.folderName || f.courseCode || "Your course", days: d };
    }
  }
  return best;
}

// Lowest-readiness folder with enough items to be meaningful.
function weakestFolder(folders) {
  let weak = null;
  for (const f of folders || []) {
    if ((f.total || 0) < 5) continue;
    const r = readiness(f);
    if (!weak || r < weak.r) weak = { name: f.folderName || f.courseCode || "a subject", r };
  }
  return weak;
}

// Emotional mirroring — cheap keyword scan of the student's message. The orb
// can't feel, but it should visibly react to the two emotions a study chat is
// full of: frustration spirals and breakthrough joy.
const FRUSTRATION_RE = /(don'?t understand|dont understand|confused|makes no sense|give up|giving up|too hard|too difficult|stuck|hate this|so difficult|can'?t get it|still don'?t get|no understand)/i;
const JOY_RE = /(passed|yesss|yess!|finally get it|i got it|got it!|makes sense now|thank you|thanks|love this|nailed it|aced it|i understand now)/i;
// One-shot mood durations (ms) — how long each reaction holds before clearing.
const MOOD_DUR = { nod: 520, satisfied: 850, ecstatic: 1400, celebrate: 1000, excited: 1400 };

function detectEmotion(text) {
  if (FRUSTRATION_RE.test(text)) return "concerned";
  if (JOY_RE.test(text)) return "joy";
  return null;
}

/**
 * The app's global Scholar — a floating orb on the Home screen that opens a
 * chat sheet. Proactive welcome cards come from live FSRS folders + exam
 * dates; "teach/study/learn me X" questions route to the full Scholar with
 * the topic prefilled.
 *
 * Other surfaces can open it via `window.dispatchEvent(new CustomEvent("sc-open-scholar"))`.
 */
export default function GlobalScholar({ hidden = false, theme = "dark", aiConfig = null }) {
  const [open, setOpen] = useState(false);
  // Attention orchestration — true while any sheet/overlay anywhere in the
  // app holds a claim (welcome sheet, daily review, any modal). The orb
  // retreats off-canvas and every attention-seeking timer waits its turn
  // instead of competing with whatever the user is looking at.
  const attentionClaimed = useAttentionBusy();
  // Fullscreen = the orb IS the Scholar surface (what used to be the separate
  // Scholar tab). orbMode chat|study swaps the thread for GuidedStudy.
  const [fullscreen, setFullscreen] = useState(false);
  const [orbMode, setOrbMode] = useState("chat");
  const [studyConfig, setStudyConfig] = useState({ topic: "", mode: "input", attachment: null, context: null, key: 0 });
  const [messages, setMessages] = useState([]);
  const messagesRef = useRef([]);
  useEffect(() => { messagesRef.current = messages; }, [messages]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [savePickerMat, setSavePickerMat] = useState(null);
  const [saveFolders, setSaveFolders] = useState(null);
  const [saveBusy, setSaveBusy] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [aiUsage, setAiUsage] = useState(null);
  const [quizResults, setQuizResults] = useState({});
  const [quizStats, setQuizStats] = useState({ answered: 0, correct: 0 });
  const [copiedIdx, setCopiedIdx] = useState(-1);
  const [confirmClear, setConfirmClear] = useState(false);
  // Teaching/data preferences — instant from localStorage, reconciled with the
  // server (which also holds tone) the first time the orb opens.
  const [tutorMode, setTutorMode] = useState(() => { try { return localStorage.getItem("sc_orb_mode") || "auto"; } catch { return "auto"; } });
  const [dataSaver, setDataSaver] = useState(() => { try { return localStorage.getItem("sc_orb_datasaver") === "1"; } catch { return false; } });
  const [tone, setTone] = useState("standard");
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [memoryText, setMemoryText] = useState("");
  const histLoadedRef = useRef(false);
  // Multi-conversation state — convId drives where debounced saves land;
  // convSwitchRef blocks saves while a different thread is being swapped in.
  const [convId, setConvId] = useState(null);
  const [convList, setConvList] = useState([]);
  const [histOpen, setHistOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const convSwitchRef = useRef(false);
  // One guidedStudy consumption per orb session for manual study-mode entries
  // (event-driven entries already consumed at the source).
  const studyConsumeRef = useRef(false);
  // Offline pack — flashcards + past questions stored on the phone.
  const [offlinePack, setOfflinePack] = useState(() => { try { return JSON.parse(localStorage.getItem("sc_orb_offline_pack") || "null"); } catch { return null; } });
  const [offlineOpen, setOfflineOpen] = useState(false);
  const [packBusy, setPackBusy] = useState(false);
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  const [seen, setSeen] = useState(() => {
    try { return !!localStorage.getItem(SEEN_KEY); } catch { return true; }
  });
  // Dragged FAB position (px from viewport top); null = default bottom slot.
  const [fabTop, setFabTop] = useState(() => {
    try {
      const v = JSON.parse(localStorage.getItem(FAB_KEY) || "null");
      return typeof v === "number" && v > 0 ? v : null;
    } catch { return null; }
  });
  // Pending attachment — { type:"img", name, dataUrl } or
  // { type:"doc", name, text, images }. Consumed by the next send.
  const [attach, setAttach] = useState(null);
  const [attachBusy, setAttachBusy] = useState(false);
  const [attachMenu, setAttachMenu] = useState(false);
  // One-shot mascot reaction shown on the live orbs (celebrate/oops).
  const [orbMood, setOrbMood] = useState(null);
  // Chat-loop presence: input focus reads as attentive listening; emotional
  // mirroring holds a continuous mood while the answer is prepared.
  const [typing, setTyping] = useState(false);
  const [mirroredEmotion, setMirroredEmotion] = useState(null); // "concerned" | null
  // Escalating reactions need consecutive-run tracking — totals alone can't
  // tell a hot streak from noise. State (not refs) so the chip row recomputes.
  const [correctStreak, setCorrectStreak] = useState(0);
  const [wrongStreak, setWrongStreak] = useState(0);
  // Companion teaser bubble — pops next to the orb with a contextual line.
  const [bubble, setBubble] = useState(null); // { text, prompt? }
  // Daily mood check-in — the orb asks once a day; the pick feeds STUDENT CONTEXT.
  const [moodAsk, setMoodAsk] = useState(false);
  const [moodToday, setMoodToday] = useState(() => {
    try {
      const m = JSON.parse(localStorage.getItem(MOOD_KEY) || "null");
      return m?.date === new Date().toDateString() ? m.mood : null;
    } catch { return null; }
  });
  // True on the first-ever sheet open — guides the first chat (attach hint,
  // "try me" card).
  const [firstOpen, setFirstOpen] = useState(false);
  // Dozing when untouched for a while — the sleepy mood dozes the FAB orb.
  const [sleepy, setSleepy] = useState(false);
  const lastActiveRef = useRef(Date.now());
  // Sheet drag-to-dismiss (mobile) and orb→sheet morph (tap only).
  const [panelDy, setPanelDy] = useState(0);
  const sheetDragRef = useRef({ down: false, startY: 0 });
  const [morph, setMorph] = useState(null); // { from:{x,y,size}, to:{x,y}, go }
  const [morphing, setMorphing] = useState(false);
  const morphFromRef = useRef(null);
  const headOrbRef = useRef(null);

  const sessionRef = useRef(0);
  const abortRef = useRef(null);
  const scrollRef = useRef(null);
  const inputRef = useRef(null);
  const dragRef = useRef({ down: false, moved: false, startY: 0, startTop: 0 });
  const camRef = useRef(null);
  const imgRef = useRef(null);
  const docRef = useRef(null);
  const moodRef = useRef(0);
  const bubbleCountRef = useRef(0);
  const prevLoadingRef = useRef(false);

  const { folders, prefs } = useReviewPlan();
  const isMobile = typeof window !== "undefined" && (window.innerWidth < 768 || window.matchMedia?.("(pointer: coarse)")?.matches);

  const dueCount = useMemo(() => (folders || []).reduce((n, f) => n + (f.due || 0), 0), [folders]);
  const exam = useMemo(() => nextExam(folders, prefs), [folders, prefs]);
  const weak = useMemo(() => weakestFolder(folders), [folders]);

  // Proactive welcome cards — built from live account data, generic fallbacks last.
  const cards = useMemo(() => {
    const list = [];
    if (firstOpen) list.push({
      icon: "✨", title: "Show me what you can do", sub: "Try a quick quiz on your subjects",
      prompt: `Quiz me on ${weak?.name || folders?.[0]?.name || "general knowledge"} — one mcq question at a time, keep it fun.`,
    });
    if (dueCount > 0) list.push({
      icon: "📚", title: `${dueCount} card${dueCount === 1 ? "" : "s"} due`, sub: "Quick review plan",
      prompt: `I have ${dueCount} flashcards due for review. Give me a focused 10-minute plan, then quiz me on the most likely weak points — one mcq question at a time.`,
    });
    if (exam && exam.days <= 30) list.push({
      icon: "⏳", title: `${exam.name} in ${exam.days}d`, sub: "Build a cram plan",
      prompt: `My ${exam.name} exam is in ${exam.days} days. Build me a realistic day-by-day revision plan with daily goals.`,
    });
    if (weak) list.push({
      icon: "🧠", title: `Drill ${weak.name}`, sub: `Weakest subject · ${weak.r}% ready`,
      prompt: `${weak.name} is my weakest subject right now. Quiz me on its fundamentals — one mcq question at a time, starting with the basics.`,
    });
    list.push({
      icon: "💬", title: "I'm stuck on a topic", sub: "Tell me what's hard",
      prompt: "I'm struggling with a topic but not sure where to start. Ask me what the topic is, then explain it simply and give me a mini study plan.",
    });
    return list.slice(0, 4);
  }, [dueCount, exam, weak, firstOpen, folders]);

  // Injected into the prompt so Scholar answers with the student's reality in mind.
  const studyCtx = useMemo(() => {
    const lines = [];
    if (dueCount > 0) lines.push(`- ${dueCount} flashcards due for review`);
    if (exam) lines.push(`- ${exam.name} exam in ${exam.days} day${exam.days === 1 ? "" : "s"}`);
    if (weak) lines.push(`- Weakest subject right now: ${weak.name}`);
    if (moodToday) lines.push(`- Mood check-in today: ${moodToday}`);
    return lines.length ? `\n\nSTUDENT CONTEXT:\n${lines.join("\n")}` : "";
  }, [dueCount, exam, weak, moodToday]);

  // Time-of-day greeting for the welcome hero.
  const greet = useMemo(() => {
    const h = new Date().getHours();
    return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
  }, []);

  // First name for the companion voice (best-effort from stored auth).
  const userName = useMemo(() => {
    try {
      const a = JSON.parse(localStorage.getItem("scholars-circle-auth") || "{}");
      return String(a.user?.fullName || a.user?.username || "").split(" ")[0];
    } catch { return ""; }
  }, []);

  // Companion teaser lines — same live data as the welcome cards, phrased as
  // the mascot talking. `prompt` rides along so tapping the bubble can act.
  const teasers = useMemo(() => {
    const t = [];
    if (dueCount > 0) t.push({
      text: `${dueCount} card${dueCount === 1 ? "" : "s"} due — 10-min review? 📚`,
      prompt: `I have ${dueCount} flashcards due for review. Give me a focused 10-minute plan, then quiz me on the most likely weak points — one mcq question at a time.`,
    });
    if (exam && exam.days <= 30) t.push({
      text: `${exam.name} in ${exam.days}d — cram plan? ⏳`,
      prompt: `My ${exam.name} exam is in ${exam.days} days. Build me a realistic day-by-day revision plan with daily goals.`,
    });
    if (weak) t.push({
      text: `${weak.name} is your weakest — drill it? 🧠`,
      prompt: `${weak.name} is my weakest subject right now. Quiz me on its fundamentals — one mcq question at a time, starting with the basics.`,
    });
    t.push({ text: `${userName ? `${userName}, stuck` : "Stuck"} on a topic? Just ask me 💬`, prompt: null });
    return t;
  }, [dueCount, exam, weak, userName]);

  // Proximity-aware autoscroll — the typewriter reveal ticks ~40×/s, so an
  // unconditional scroll-to-bottom makes it physically impossible to scroll
  // up and re-read mid-answer. Instead: autoscroll only while the user is
  // already near the bottom; scrolling up disengages and a ↓ pill offers the
  // jump back. Sending a message re-sticks (you always want your own send
  // pinned).
  const stuckRef = useRef(true);
  const [newBelow, setNewBelow] = useState(false);

  const scrollBottom = useCallback((force = false) => {
    const el = scrollRef.current;
    if (!el) return;
    if (!force && !stuckRef.current) { setNewBelow(true); return; }
    el.scrollTop = el.scrollHeight;
    stuckRef.current = true;
    setNewBelow(false);
  }, []);

  const onThreadScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const stuck = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
    stuckRef.current = stuck;
    if (stuck) setNewBelow(false);
  }, []);

  // Land at the latest message when the sheet opens with a loaded history —
  // reopening a conversation should pick up where it ended, not at the top.
  useEffect(() => {
    if (!open) return;
    stuckRef.current = true;
    const t = setTimeout(() => scrollBottom(true), 60);
    return () => clearTimeout(t);
  }, [open, scrollBottom]);

  // One-shot mascot reaction on the live orbs — auto-clears so one-shot
  // keyframes can replay on the next trigger. Declared before the send/stream
  // lifecycle, which reacts through it (nod on send, oops on failure).
  const MOOD_DUR = { nod: 520, satisfied: 850, ecstatic: 1400, celebrate: 1000, excited: 1400 };
  const setMood = useCallback((m) => {
    const id = ++moodRef.current;
    lastActiveRef.current = Date.now();
    setSleepy(false);
    setOrbMood(m);
    if (m) setTimeout(() => { if (moodRef.current === id) setOrbMood(null); }, MOOD_DUR[m] || 650);
  }, []);

  // Typewriter reveal identical to the reader's streamChatAnswer — tokens land
  // instantly but the bubble reveals gradually. `images` are base64 data URLs
  // for the vision call (photo attachments / scanned-doc pages).
  //
  // Two backends share this reveal shell:
  //   - images present → the vision proxy (glm-flash is text-only)
  //   - otherwise      → the agentic /scholar/chat endpoint, which can search
  //     the student's materials, read documents, and generate decks. Its cards
  //     (materials/actions) collect here and land on the finished message.
  const [toolStatus, setToolStatus] = useState(null);
  const streamAnswer = useCallback(async (prompt, history, images, agentPayload, prefix = "") => {
    const session = sessionRef.current;
    const ctl = new AbortController();
    abortRef.current = ctl;
    let target = prefix;
    let shown = prefix.length;
    let collected = { materials: [], actions: [] };
    setToolStatus(null);
    const reveal = setInterval(() => {
      if (session !== sessionRef.current || shown >= target.length) return;
      const lag = target.length - shown;
      shown += Math.max(1, Math.min(6, Math.ceil(lag / 14)));
      const partial = target.slice(0, shown);
      setMessages((prev) => {
        const last = prev[prev.length - 1];
        if (last?.role === "assistant" && last.streaming) return [...prev.slice(0, -1), { ...last, content: partial }];
        return [...prev, { role: "assistant", content: partial, streaming: true }];
      });
      scrollBottom();
    }, 24);
    const finalize = (content) => {
      setToolStatus(null);
      return session === sessionRef.current && setMessages((prev) => {
        const last = prev[prev.length - 1];
        const cards = (collected.materials.length || collected.actions.length)
          ? { materials: collected.materials.length ? collected.materials : undefined, actions: collected.actions.length ? collected.actions : undefined }
          : {};
        if (last?.role === "assistant" && last.streaming) {
          return [...prev.slice(0, -1), { role: "assistant", content: content || last.content, ...cards }];
        }
        return content ? [...prev, { role: "assistant", content, ...cards }] : prev;
      });
    };
    try {
      if (agentPayload) {
        // Agent path — server composes the system prompt and student context;
        // the client sends the bare user message plus rolling history.
        const result = await scholarChat(agentPayload, {
          signal: ctl.signal,
          onToken: (raw) => { if (session === sessionRef.current) { target = prefix + raw; setToolStatus(null); } },
          onStatus: (text) => { if (session === sessionRef.current) setToolStatus(text); },
          onCards: (evt) => {
            for (const m of evt.materials || []) {
              if (!collected.materials.some((x) => x.id === m.id)) collected.materials.push(m);
            }
            for (const a of evt.actions || []) collected.actions.push(a);
          },
        });
        clearInterval(reveal);
        finalize(result.text || "No response.");
      } else {
        const text = await callAIMultimodalStream(prompt, images?.length ? images : null, history, { provider: "openrouter" }, {
          signal: ctl.signal,
          onToken: (raw) => { if (session === sessionRef.current) target = raw; },
        });
        clearInterval(reveal);
        finalize(text || "No response.");
      }
    } catch (err) {
      clearInterval(reveal);
      setToolStatus(null);
      const kept = err.dropped ? prefix + err.partial : target;
      finalize(kept || undefined);
      if (err.dropped) {
        setMessages((prev) => {
          const last = prev[prev.length - 1];
          return last?.role === "assistant" ? [...prev.slice(0, -1), { ...last, content: kept, interrupted: true }] : prev;
        });
      }
      throw err;
    }
  }, [scrollBottom]);

  const send = useCallback(async (text) => {
    const att = attach;
    const trimmed = (text || "").trim();
    if ((!trimmed && !att) || loading) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setError(offlinePack ? "You're offline — open 🧠 → Offline practice to keep studying, or reconnect to chat." : "You're offline. Reconnect to chat — and download an offline pack next time (🧠 menu).");
      return;
    }
    const images = att?.type === "img" ? (att.photos || []).map((p) => p.dataUrl) : (att?.images || []).slice(0, 3);
    const docCtx = att?.type === "doc" && att.text
      ? `\n\nATTACHED DOCUMENT "${att.name}":\n${att.text.slice(0, 8000)}`
      : "";
    const imgHint = images.length
      ? `\n\n[The student attached ${images.length} image${images.length > 1 ? "s" : ""} — read each one carefully, treat them as one continuous question/document when they look like sequential pages, and ground your answer in what they show.]`
      : "";
    const content = trimmed || (att.type === "img" ? (images.length > 1 ? "What's in these photos?" : "What's in this photo?") : `Here's my document: ${att.name}`);
    lastActiveRef.current = Date.now();
    setSleepy(false);
    setHistOpen(false);
    setMessages((prev) => [...prev, {
      role: "user", content,
      images: images.length ? images : undefined,
      docName: att?.type === "doc" ? att.name : undefined,
    }]);
    // Your own send always pins to the bottom — and since stuckRef is set,
    // the streaming answer keeps autoscrolling until you scroll away.
    stuckRef.current = true;
    setNewBelow(false);
    setTimeout(() => scrollBottom(true), 30);
    setAttach(null);
    setAttachMenu(false);
    setInput("");
    if (inputRef.current) inputRef.current.style.height = "auto";
    setLoading(true);
    setError(null);
    haptics.light();
    // The acknowledgment beat — the orb nods "got it" the instant a message
    // lands, before thinking even starts. Joy skips the nod: a student
    // sharing a win gets celebrated with, not nodded at.
    const emo = detectEmotion(content);
    if (emo === "joy") setMood("celebrate");
    else setMood("nod");
    setMirroredEmotion(emo === "concerned" ? "concerned" : null);
    const history = messages.slice(-MAX_HISTORY).map((m) => ({ role: m.role, content: m.content }));
    // Vision stays on the old proxy path (glm-flash is text-only). Everything
    // else goes to the agent — including attached-document text, which rides
    // inside the message since the agent has no vision but reads text fine.
    const useAgent = !images.length;
    let prompt = null;
    let agentPayload = null;
    if (useAgent) {
      // The server builds the student context itself from the database —
      // the client only passes preferences and the mood it already showed.
      agentPayload = {
        message: content + docCtx,
        history,
        mood: moodToday || undefined,
        tutorMode,
        dataSaver,
      };
    } else {
      prompt = `${SCHOLAR_SYSTEM}${studyCtx}${docCtx}${imgHint}\n\n---\n\n${content}`;
    }
    try {
      await streamAnswer(prompt, history, images, agentPayload);
    } catch (err) {
      if (!err.stoppedByUser && !err.dropped) {
        setError(err.message || "Something went wrong. Try sending that again.");
        setMood("oops");
        haptics.error();
      }
    } finally {
      setLoading(false);
    }
  }, [loading, messages, studyCtx, attach, streamAnswer, scrollBottom, moodToday, tutorMode, dataSaver, offlinePack]);

  // Typed input only — a "teach me X" question wants the full Scholar with
  // the topic prefilled, not a chat bubble. Card/chip prompts skip this.
  const handleSubmit = useCallback((text) => {
    const trimmed = (text || "").trim();
    if ((!trimmed && !attach) || loading) return;
    // No intent hijacks — every message goes to the agent. The orb teaches,
    // quizzes and reads documents in-chat; routing out was the pre-agentic crutch.
    send(trimmed);
  }, [loading, attach, send]);


  // Card actions — material cards surfaced by the agent's tools.
  // Open deep-links into the resource viewer (the sheet stays mounted
  // beneath, so the chat is exactly where the student left it).
  const openMaterial = useCallback((mat) => {
    const token = mat.shareToken || mat.token;
    if (!token) return;
    haptics.light();
    window.dispatchEvent(new CustomEvent("sc-open-resource", { detail: { token } }));
  }, []);
  // Practice = open the document in the reader straight into its study
  // deck — the per-document practice surface. Intro flag is consumed once
  // by PdfReader on mount.
  const practiceMaterial = useCallback((mat) => {
    haptics.selection();
    const token = mat.shareToken || mat.token;
    if (!token) return;
    window.dispatchEvent(new CustomEvent("sc-open-practice", { detail: { token } }));
  }, []);
  // Quiz me — reuse what already exists: if this document's practice deck
  // has questions, open the deck instead of regenerating in chat. Only an
  // empty deck falls back to chat-side generation.
  const quizMaterial = useCallback(async (mat) => {
    haptics.selection();
    try {
      const res = await authFetch(`${API_BASE}/api/resources/deck/${mat.id}`);
      const d = await res.json().catch(() => ({}));
      const count = (Array.isArray(d?.mcqData) ? d.mcqData.length : 0) + (Array.isArray(d?.generated?.mcqData) ? d.generated.mcqData.length : 0);
      if (count > 0) { practiceMaterial(mat); return; }
    } catch {}
    send(`Quiz me on "${mat.title}" — one mcq question at a time. Read the actual document first with read_document so the questions come from its real content, not generic knowledge.`);
  }, [send, practiceMaterial]);
  // Save to your space — opens the folder picker first so the student
  // chooses WHERE it lands. The endpoint upserts: re-saving moves folders,
  // never duplicates. The uploader earns XP for the save.
  const saveMaterial = useCallback((mat) => {
    haptics.light();
    setSavePickerMat(mat);
    if (saveFolders != null) return;
    (async () => {
      try {
        const res = await authFetch(`${API_BASE}/api/folders`);
        const d = await res.json().catch(() => ({}));
        setSaveFolders(Array.isArray(d?.own) ? d.own : []);
      } catch {
        setSaveFolders([]);
      }
    })();
  }, [saveFolders]);

  const confirmSave = useCallback(async (folder) => {
    const mat = savePickerMat;
    if (!mat || saveBusy) return;
    setSaveBusy(true);
    try {
      const res = await authFetch(`${API_BASE}/api/resources/${mat.id}/bookmark`, {
        method: "POST",
        body: JSON.stringify(folder ? { folderId: folder.id } : {}),
      });
      if (!res.ok) throw new Error("save failed");
      setNotice(folder
        ? `Saved to ${folder.name}`
        : `Saved "${mat.title?.slice(0, 40) || "material"}" to your space`);
      setTimeout(() => setNotice(null), 3200);
      setSavePickerMat(null);
    } catch {
      setError("Couldn't save that — try again in a moment.");
    } finally {
      setSaveBusy(false);
    }
  }, [savePickerMat, saveBusy]);

  // Create a folder inline and save straight into it — loose materials are
  // unorganizable in the space, so saving always lands inside a folder.
  const createFolderAndSave = useCallback(async () => {
    const name = newFolderName.trim();
    if (!name || saveBusy) return;
    setSaveBusy(true);
    try {
      const res = await authFetch(`${API_BASE}/api/folders`, {
        method: "POST",
        body: JSON.stringify({ name }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "create failed");
      const folder = d.folder || d;
      if (!folder?.id) throw new Error("create failed");
      setSaveFolders((prev) => (Array.isArray(prev) ? [folder, ...prev] : [folder]));
      setNewFolderName("");
      // Save into the fresh folder — same bookmark call as confirmSave.
      const saveRes = await authFetch(`${API_BASE}/api/resources/${savePickerMat.id}/bookmark`, {
        method: "POST",
        body: JSON.stringify({ folderId: folder.id }),
      });
      if (!saveRes.ok) throw new Error("save failed");
      setNotice(`Saved to ${folder.name}`);
      setTimeout(() => setNotice(null), 3200);
      setSavePickerMat(null);
    } catch (err) {
      setError(err.message?.includes("exist") ? err.message : "Couldn't create that folder — try again.");
    } finally {
      setSaveBusy(false);
    }
  }, [newFolderName, saveBusy, savePickerMat]);

  const stopStream = () => abortRef.current?.abort();

  // Photo attachments ACCUMULATE up to MAX_PHOTOS — the real use case is a
  // multi-page scanned past question: snap page 1, snap page 2, send them
  // together. The strip UI shows each one removable before sending.
  const addPhotos = async (files) => {
    const list = [...(files || [])].filter(Boolean);
    if (!list.length) return;
    setAttachMenu(false);
    setAttachBusy(true);
    setError(null);
    try {
      const read = [];
      for (const f of list) {
        const dataUrl = await downscaleImage(f).catch(() => readFileAsDataUrl(f));
        read.push({ name: f.name || "photo", dataUrl });
      }
      const existingCount = attach?.type === "img" ? attach.photos.length : 0;
      setAttach((prev) => {
        const existing = prev?.type === "img" ? prev.photos : [];
        const room = Math.max(0, MAX_PHOTOS - existing.length);
        const merged = [...existing, ...read.slice(0, room)];
        return merged.length ? { type: "img", photos: merged } : prev;
      });
      if (existingCount + read.length > MAX_PHOTOS) {
        setError(`Max ${MAX_PHOTOS} photos per message — extra ones were left out.`);
      } else {
        haptics.success();
      }
      inputRef.current?.focus();
    } catch (err) {
      setError(err.message || "Couldn't read that photo.");
      haptics.error();
    } finally {
      setAttachBusy(false);
    }
  };

  const removePhoto = (idx) => {
    setAttach((prev) => {
      if (prev?.type !== "img") return prev;
      const photos = prev.photos.filter((_, x) => x !== idx);
      return photos.length ? { ...prev, photos } : null;
    });
  };

  // File pickers — camera/gallery photos go straight to vision; documents get
  // client-side text extraction (scanned PDFs fall back to page images).
  const pickFile = async (file, kind) => {
    if (!file) return;
    if (kind === "img") return addPhotos([file]);
    setAttachMenu(false);
    setAttachBusy(true);
    setError(null);
    try {
      const out = await extractFileText(file, 3);
      // Picked an image (or a fully scanned PDF) through the doc input —
      // treat its page images as photos, same accumulation rules.
      if (!out.text && out.images?.length) {
        const scanned = out.images.map((dataUrl) => ({ name: file.name, dataUrl }));
        const existingCount = attach?.type === "img" ? attach.photos.length : 0;
        setAttach((prev) => {
          const existing = prev?.type === "img" ? prev.photos : [];
          const room = Math.max(0, MAX_PHOTOS - existing.length);
          const merged = [...existing, ...scanned.slice(0, room)];
          return merged.length ? { type: "img", photos: merged } : prev;
        });
        if (existingCount + scanned.length > MAX_PHOTOS) {
          setError(`Max ${MAX_PHOTOS} photos per message — extra pages were left out.`);
        }
      } else {
        setAttach({ type: "doc", name: file.name, text: out.text || "", images: out.images || [] });
      }
      haptics.success();
      inputRef.current?.focus();
    } catch (err) {
      setError(err.message || "Couldn't read that file.");
      haptics.error();
    } finally {
      setAttachBusy(false);
    }
  };

  const retryLast = () => {
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    if (!lastUser) return;
    setMessages((prev) => (prev[prev.length - 1]?.role === "assistant" ? prev.slice(0, -1) : prev));
    setError(null);
    send(lastUser.content);
  };

  // Flush the outgoing thread before swapping — the debounced saver is
  // cancelled by the switch, so without this the last few seconds of the
  // conversation would silently never persist.
  const flushThread = useCallback(() => {
    if (!convId || !histLoadedRef.current) return;
    const rows = messagesRef.current
      .filter((m) => !m.streaming)
      .map(({ role, content, materials, actions }) => ({ role, content, materials, actions }));
    if (rows.length) saveConversation(convId, rows).catch(() => {});
  }, [convId]);

  // New chat — spawns a FRESH conversation rather than wiping. The old one is
  // already saved server-side and stays reachable in the history drawer.
  const clearChat = () => {
    if (!confirmClear) { setConfirmClear(true); return; }
    flushThread();
    sessionRef.current += 1;
    abortRef.current?.abort();
    convSwitchRef.current = true;
    setMessages([]);
    setQuizResults({});
    setQuizStats({ answered: 0, correct: 0 });
    setError(null);
    setConfirmClear(false);
    setHistOpen(false);
    createConversation().then((row) => {
      setConvId(row.id);
      setConvList((prev) => [{ id: row.id, title: "New chat", updatedAt: row.updatedAt, count: 0, preview: "" }, ...prev.filter((c) => c.count > 0 && c.id !== row.id)]);
      convSwitchRef.current = false;
    }).catch(() => { convSwitchRef.current = false; });
  };

  // Swap in a saved conversation — blocks the debounced save mid-swap so the
  // outgoing thread can't overwrite the incoming one.
  const openConversation = useCallback((id) => {
    if (!id || id === convId) { setHistOpen(false); return; }
    flushThread();
    sessionRef.current += 1;
    abortRef.current?.abort();
    convSwitchRef.current = true;
    setQuizResults({});
    setQuizStats({ answered: 0, correct: 0 });
    setError(null);
    setHistOpen(false);
    loadConversation(id).then((row) => {
      if (!row) { convSwitchRef.current = false; return; }
      setConvId(id);
      setMessages(row.messages || []);
      stuckRef.current = true;
      setTimeout(() => scrollBottom(true), 60);
      convSwitchRef.current = false;
    }).catch(() => { convSwitchRef.current = false; });
  }, [convId, scrollBottom, flushThread]);

  const removeConversation = useCallback((id) => {
    if (confirmDeleteId !== id) { setConfirmDeleteId(id); return; }
    setConfirmDeleteId(null);
    deleteConversation(id).catch(() => {});
    setConvList((prev) => prev.filter((c) => c.id !== id));
    // Deleting the thread you're in — start fresh rather than strand the view.
    if (id === convId) {
      sessionRef.current += 1;
      abortRef.current?.abort();
      convSwitchRef.current = true;
      setMessages([]);
      setQuizResults({});
      setQuizStats({ answered: 0, correct: 0 });
      createConversation().then((row) => {
        setConvId(row.id);
        convSwitchRef.current = false;
      }).catch(() => { convSwitchRef.current = false; });
    }
  }, [confirmDeleteId, convId]);

  const openHistory = useCallback(() => {
    setHistOpen((v) => {
      if (!v) {
        // Refresh the list on open — saves are debounced, so the server's
        // ordering can be a cycle behind; still the correct source of truth.
        listConversations().then(setConvList).catch(() => {});
      }
      return !v;
    });
  }, []);

  // Pick up an answer the network cut off — the server continues from the
  // text already on screen instead of regenerating (and re-billing) it.
  const resumeAnswer = useCallback(async () => {
    if (loading) return;
    const last = messages[messages.length - 1];
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    if (!last || last.role !== "assistant" || !lastUser) return;
    const prefix = last.content;
    const history = messages.slice(0, -2).slice(-MAX_HISTORY).map((m) => ({ role: m.role, content: m.content }));
    setMessages((prev) => [...prev.slice(0, -1), { ...last, interrupted: false, streaming: true }]);
    setLoading(true);
    setError(null);
    try {
      await streamAnswer(null, history, [], { message: lastUser.content, history, mood: moodToday || undefined, tutorMode, dataSaver, partial: prefix }, prefix);
    } catch (err) {
      if (!err.stoppedByUser && !err.dropped) setError(err.message || "Couldn't continue that answer.");
    } finally {
      setLoading(false);
    }
  }, [loading, messages, streamAnswer, moodToday, tutorMode, dataSaver]);

  // Thumbs on answers — the only quality signal the orb has.
  const giveFeedback = useCallback((idx, rating) => {
    const msg = messages[idx];
    if (!msg || msg.fb) return;
    haptics.selection();
    const question = [...messages.slice(0, idx)].reverse().find((m) => m.role === "user")?.content || "";
    setMessages((prev) => prev.map((m, i) => (i === idx ? { ...m, fb: rating } : m)));
    sendScholarFeedback({ rating, reason: rating < 0 ? "wrong" : undefined, question, answer: msg.content }).catch(() => {});
  }, [messages]);

  const updatePref = useCallback((patch) => {
    haptics.selection();
    if (patch.tutorMode) { setTutorMode(patch.tutorMode); try { localStorage.setItem("sc_orb_mode", patch.tutorMode); } catch {} }
    if (typeof patch.dataSaver === "boolean") { setDataSaver(patch.dataSaver); try { localStorage.setItem("sc_orb_datasaver", patch.dataSaver ? "1" : "0"); } catch {} }
    if (patch.tone) setTone(patch.tone);
    setScholarStyle(patch).catch(() => {});
  }, []);

  const forgetMemory = useCallback(async () => {
    try {
      await forgetScholarMemory();
      setMemoryText("");
      setMessages([]);
      setConvList([]);
      // The wipe deleted every conversation server-side — the old convId now
      // dangles, so spawn a fresh one or every future save would 404.
      convSwitchRef.current = true;
      createConversation().then((row) => {
        setConvId(row.id);
        convSwitchRef.current = false;
      }).catch(() => { convSwitchRef.current = false; });
      haptics.success();
    } catch {
      haptics.error();
    }
  }, []);

  const shareMaterial = useCallback((mat) => {
    if (!mat.shareToken) return;
    haptics.light();
    toWhatsApp(`📚 ${mat.title} — on Scholars' Circle: ${appOrigin()}/resources/${mat.shareToken}`);
  }, []);
  const shareAction = useCallback((a) => {
    if (!a.shareToken) return;
    haptics.light();
    toWhatsApp(`🧠 I'm practicing "${a.resourceTitle || "this set"}"${a.count ? ` (${a.count} questions)` : ""} on Scholars' Circle. Think you can beat me? ${appOrigin()}/resources/${a.shareToken}`);
  }, []);
  const shareAnswer = useCallback((msg) => {
    haptics.light();
    toWhatsApp(answerShareText(msg.content));
  }, []);

  const downloadPack = useCallback(async () => {
    if (packBusy) return;
    setPackBusy(true);
    try {
      const pack = await getOfflinePack();
      localStorage.setItem("sc_orb_offline_pack", JSON.stringify(pack));
      setOfflinePack(pack);
      haptics.success();
    } catch {
      setError("Couldn't download the offline pack — check your connection and try again.");
      haptics.error();
    } finally {
      setPackBusy(false);
    }
  }, [packBusy]);

  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", off); };
  }, []);

  // Keep an existing pack fresh without being asked — only while online and
  // only when it is over 12 hours old, so it costs a handful of KB a day.
  useEffect(() => {
    if (!open || !online || !offlinePack?.generatedAt || packBusy) return;
    if (Date.now() - new Date(offlinePack.generatedAt).getTime() < 12 * 3600 * 1000) return;
    getOfflinePack().then((pack) => {
      try { localStorage.setItem("sc_orb_offline_pack", JSON.stringify(pack)); } catch {}
      setOfflinePack(pack);
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, online]);

  const openCourse = useCallback((action) => {
    const token = action.shareToken || action.token;
    if (!token) return;
    haptics.light();
    try { sessionStorage.setItem("sc_reader_intro", "course"); } catch {}
    window.dispatchEvent(new CustomEvent("sc-open-resource", { detail: { token } }));
  }, []);

  // First open: restore the most recent conversation + preferences from the
  // server. The server lazily migrates the legacy single-thread ScholarChat
  // into a first conversation, so nobody loses their existing chat.
  useEffect(() => {
    if (!open || histLoadedRef.current) return;
    let token = null;
    try { token = JSON.parse(localStorage.getItem("scholars-circle-auth") || "{}").authToken; } catch {}
    if (!token) return;
    histLoadedRef.current = true;
    (async () => {
      try {
        const list = await listConversations();
        setConvList(list);
        if (list.length) {
          const row = await loadConversation(list[0].id);
          if (row?.messages?.length) setMessages((prev) => (prev.length ? prev : row.messages));
          setConvId(list[0].id);
        } else {
          const created = await createConversation();
          setConvId(created.id);
        }
      } catch { /* offline — chat still works, saves just fail quietly */ }
    })();
    getScholarMemory().then((m) => {
      setMemoryText(m.summary || "");
      if (m.style?.tone) setTone(m.style.tone);
    }).catch(() => {});
  }, [open]);

  // Debounced save into the current conversation — images stay out
  // (size/privacy), streaming rows wait, conversation swaps block the write.
  useEffect(() => {
    if (!histLoadedRef.current || loading || !convId || convSwitchRef.current) return;
    const t = setTimeout(() => {
      if (convSwitchRef.current) return;
      const rows = messages
        .filter((m) => !m.streaming)
        .map(({ role, content, materials, actions }) => ({ role, content, materials, actions }));
      saveConversation(convId, rows).catch(() => {});
    }, 1500);
    return () => clearTimeout(t);
  }, [messages, loading, convId]);

  // Closing the sheet resets fullscreen — otherwise fullscreen would defeat the
  // home-only hidden rule and the FAB would leak onto every tab. orbMode stays
  // sticky: reopening lands back in study mode if that's where you were.
  useEffect(() => { if (!open) setFullscreen(false); }, [open]);

  const openSheet = useCallback(() => {
    setOpen(true);
    setConfirmClear(false);
    lastActiveRef.current = Date.now();
    setSleepy(false);
    try {
      if (!localStorage.getItem(SEEN_KEY)) setFirstOpen(true);
      localStorage.setItem(SEEN_KEY, "1");
    } catch {}
    setSeen(true);
    const authData = JSON.parse(localStorage.getItem("scholars-circle-auth") || "{}");
    if (authData.authToken) {
      fetch(`${API_BASE}/ai-proxy/usage`, {
        headers: { Authorization: `Bearer ${authData.authToken}` },
        credentials: "include",
      }).then((r) => (r.ok ? r.json() : null)).then((d) => d && setAiUsage(d)).catch(() => {});
    }
  }, []);

  // Other surfaces summon Scholar globally. detail can carry:
  //   { fullscreen, mode: "chat"|"study", topic, studyMode, attachment, context }
  // — the nav Scholar tab opens { fullscreen: true }; study entry points open
  // { fullscreen: true, mode: "study", topic, … }.
  useEffect(() => {
    const onOpen = (e) => {
      const d = e.detail || {};
      openSheet();
      if (d.fullscreen) setFullscreen(true);
      if (d.mode === "study") {
        setOrbMode("study");
        setStudyConfig((prev) => ({
          topic: d.topic || "",
          mode: d.studyMode || (d.topic ? "auto-roadmap" : "input"),
          attachment: d.attachment || null,
          context: d.context || null,
          key: prev.key + 1,
        }));
      } else if (d.mode === "chat") {
        setOrbMode("chat");
      }
      if (d.topic && !d.mode) {
        // "Teach me X" style entries — straight into a study roadmap.
        setOrbMode("study");
        setStudyConfig((prev) => ({ topic: d.topic, mode: "auto-roadmap", attachment: null, context: null, key: prev.key + 1 }));
      }
      if (d.prefill) {
        setOrbMode("chat");
        setInput(d.prefill);
        setTimeout(() => inputRef.current?.focus(), 120);
      }
    };
    window.addEventListener("sc-open-scholar", onOpen);
    return () => window.removeEventListener("sc-open-scholar", onOpen);
  }, [openSheet]);

  // First-run intro — the mascot introduces itself once with three short
  // bubbles, then hands off to the normal rotating teasers. Waits for free
  // attention — introducing yourself over the welcome sheet is noise.
  useEffect(() => {
    if (hidden || open || attentionClaimed) return;
    let done = true;
    try { done = !!localStorage.getItem(INTRO_KEY); } catch {}
    if (done) return;
    const lines = [
      { text: `Hey${userName ? ` ${userName}` : ""} — I'm Scholar, your study buddy ✨`, prompt: null },
      { text: "Ask me anything — I can search your materials, quiz you, even build decks 🔍", prompt: null },
      { text: "Tap me anytime — I'm always here 💬", prompt: null },
    ];
    const timers = [];
    lines.forEach((m, i) => {
      timers.push(setTimeout(() => { bubbleCountRef.current += 1; setBubble(m); }, 2200 + i * 4900));
      timers.push(setTimeout(() => setBubble((b) => (b === m ? null : b)), 2200 + i * 4900 + 4400));
    });
    timers.push(setTimeout(() => { try { localStorage.setItem(INTRO_KEY, "1"); } catch {} }, 2200 + lines.length * 4900));
    return () => timers.forEach(clearTimeout);
  }, [hidden, open, userName, attentionClaimed]);

  // Companion teasers — the orb speaks first, mascot-style. Max 3 bubbles
  // per session, ~45s apart, only while the sheet is closed.
  useEffect(() => {
    if (hidden || open || attentionClaimed || !teasers.length || moodAsk) return;
    let cancelled = false;
    let hideT = null;
    const show = () => {
      if (cancelled || bubbleCountRef.current >= 3) return;
      const t = teasers[bubbleCountRef.current % teasers.length];
      bubbleCountRef.current += 1;
      setBubble(t);
      hideT = setTimeout(() => setBubble((b) => (b === t ? null : b)), 4600);
    };
    // First-ever visit: a quicker hello so the mascot introduces itself —
    // unless the intro sequence is still playing, in which case wait it out.
    let introPending = false;
    try { introPending = !localStorage.getItem(INTRO_KEY); } catch {}
    const first = setTimeout(show, introPending ? 19000 : seen ? 9000 : 2800);
    const iv = setInterval(show, 45000);
    return () => { cancelled = true; clearTimeout(first); clearTimeout(hideT); clearInterval(iv); };
  }, [hidden, open, teasers, seen, moodAsk, attentionClaimed]);

  // Daily mood check-in — the orb asks once a day, after the first-run intro
  // has had its moment. The pick rides STUDENT CONTEXT so replies match tone.
  // Reactive rather than blind: the timer only runs while attention is free,
  // so the question effectively arrives ~2.6s after the user dismisses the
  // welcome sheet — sequenced behind it instead of racing it.
  useEffect(() => {
    if (hidden || open || attentionClaimed) return;
    const today = new Date().toDateString();
    let asked = false;
    try { asked = JSON.parse(localStorage.getItem(MOOD_KEY) || "null")?.date === today; } catch {}
    if (asked) return;
    let introPending = false;
    try { introPending = !localStorage.getItem(INTRO_KEY); } catch {}
    const t = setTimeout(() => setMoodAsk(true), introPending ? 19500 : 2600);
    return () => clearTimeout(t);
  }, [hidden, open, attentionClaimed]);

  // Hush — the moment any surface claims attention, in-flight bubbles and the
  // mood picker retire immediately rather than floating over the claimant.
  // The mood check-in isn't marked asked, so it simply returns once the
  // surface is dismissed — deferred, never lost.
  useEffect(() => {
    if (!attentionClaimed) return;
    setBubble(null);
    setMoodAsk(false);
  }, [attentionClaimed]);

  const pickMood = (m) => {
    const opt = MOODS.find((x) => x[0] === m) || MOODS[0];
    haptics.selection();
    try { localStorage.setItem(MOOD_KEY, JSON.stringify({ date: new Date().toDateString(), mood: m })); } catch {}
    setMoodToday(m);
    setMoodAsk(false);
    setMood(opt[3]);
    bubbleCountRef.current = 99; // the check-in is today's bubble — no generic teasers after
    setBubble({ text: opt[2], prompt: null });
    setTimeout(() => setBubble(null), 4600);
  };
  const dismissMood = () => {
    try { localStorage.setItem(MOOD_KEY, JSON.stringify({ date: new Date().toDateString(), mood: null })); } catch {}
    setMoodAsk(false);
  };

  // Doze off after ~60s without interaction — wakes on open/send/mood/drag.
  useEffect(() => {
    const iv = setInterval(() => {
      if (Date.now() - lastActiveRef.current > 60000) setSleepy(true);
    }, 10000);
    return () => clearInterval(iv);
  }, []);

  // Orb → sheet morph: when opened by tapping the FAB, a ghost orb flies
  // from the FAB's spot into the header as the sheet slides up.
  useLayoutEffect(() => {
    if (!open || !morphFromRef.current) return;
    const from = morphFromRef.current;
    morphFromRef.current = null;
    setMorphing(true);
    setMorph({ from });
    let t2;
    const t1 = setTimeout(() => {
      const el = headOrbRef.current;
      if (!el) { setMorph(null); setMorphing(false); return; }
      const r = el.getBoundingClientRect();
      setMorph({ from, to: { x: r.left, y: r.top } });
      requestAnimationFrame(() => requestAnimationFrame(() => setMorph((c) => (c ? { ...c, go: true } : c))));
      t2 = setTimeout(() => { setMorph(null); setMorphing(false); }, 360);
    }, 290);
    return () => { clearTimeout(t1); clearTimeout(t2); };
  }, [open]);

  // Reply landed while the sheet was closed — the orb bounces to flag it.
  // Sheet open: the settle — a small satisfied exhale as the answer completes
  // (unless it failed; the error path already owns the oops).
  useEffect(() => {
    if (prevLoadingRef.current && !loading) {
      if (!open) setMood("excited");
      else if (!error) setMood("satisfied");
      setMirroredEmotion(null);
    }
    prevLoadingRef.current = loading;
  }, [loading, open, error]);

  // Escape closes the sheet; abort any in-flight stream on unmount.
  useEffect(() => {
    if (!open) return;
    const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  useEffect(() => () => abortRef.current?.abort(), []);

  // FAB drag — chat-head style vertical repositioning along the screen edge.
  const onFabPointerDown = (e) => {
    const el = e.currentTarget;
    lastActiveRef.current = Date.now();
    setSleepy(false);
    const rect = el.getBoundingClientRect();
    dragRef.current = { down: true, moved: false, startY: e.clientY, startTop: rect.top };
    el.setPointerCapture?.(e.pointerId);
  };
  const onFabPointerMove = (e) => {
    const d = dragRef.current;
    if (!d.down) return;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.abs(dy) > 8) d.moved = true;
    if (d.moved) {
      const top = Math.min(Math.max(d.startTop + dy, 12), window.innerHeight - 68);
      setFabTop(top);
    }
  };
  const onFabPointerUp = (e) => {
    const d = dragRef.current;
    if (!d.down) return;
    dragRef.current.down = false;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    if (!d.moved) {
      haptics.selection();
      const r = e.currentTarget.getBoundingClientRect();
      morphFromRef.current = { x: r.left + (r.width - 52) / 2, y: r.top + (r.height - 52) / 2, size: 52 };
      openSheet();
      return;
    }
    setFabTop((top) => {
      try { localStorage.setItem(FAB_KEY, JSON.stringify(top)); } catch {}
      return top;
    });
  };

  const segs = useMemo(() => messages.map((m) => (m.role === "assistant" ? parseMcqSegments(m.content || "") : [])), [messages]);
  const mcqPrefix = useMemo(() => {
    const out = [];
    let acc = 0;
    for (const s of segs) { out.push(acc); acc += s.filter((sg) => sg.type === "mcq").length; }
    return out;
  }, [segs]);
  const lastSegs = segs[segs.length - 1] || [];
  const lastIsQuiz = lastSegs.some((sg) => sg.type === "mcq");
  // Suggestion chips — contextual only (Gizmo-style). Quiz flow gets next-step
  // controls; a knowledge answer gets the "learn this deeply" Guided Study
  // route. No fixed chips.
  const chipsToShow = useMemo(() => {
    if (lastIsQuiz) {
      // Frustration intervention — two consecutive misses means the loop is
      // grinding, not teaching. The orb breaks it with an escape hatch that
      // leads the row: simpler explanation before more testing.
      if (wrongStreak >= 2) {
        return [
          { label: "💡 Struggling? Explain it simpler first", prompt: "I'm finding these questions hard — stop quizzing and explain the topic more simply, step by step. Then we can try again." },
          ...QUIZ_NEXT_CHIPS,
        ];
      }
      return QUIZ_NEXT_CHIPS;
    }
    // No "learn deeply" escape chip — the answer stands on its own, with the
    // model's in-chat next step as the only follow-up.
    return [];
  }, [lastIsQuiz, wrongStreak]);
  const showChips = messages.length > 0 && !loading && !messages[messages.length - 1]?.streaming;

  // The orb's conversational state machine. One-shot reactions (nod,
  // celebrate, satisfied…) win over everything; then the loop honest-to-
  // goodness states: speaking while the answer streams, thinking (or
  // concerned, mirroring a frustrated student) while preparing, attentive
  // listening while the student types. Personality states come last.
  const streamingActive = !!messages[messages.length - 1]?.streaming;
  const liveMood = orbMood
    || (streamingActive ? "speaking"
    : loading ? (mirroredEmotion === "concerned" ? "concerned" : "thinking")
    : typing ? "listening"
    : !seen ? "excited"
    : sleepy ? "sleepy"
    : undefined);

  const handleQuizPick = (key, mcq, orig) => {
    if (quizResults[key]) return;
    const correct = orig === mcq.answer;
    setQuizResults((prev) => ({ ...prev, [key]: { picked: orig, correct } }));
    setQuizStats((st) => ({ answered: st.answered + 1, correct: st.correct + (correct ? 1 : 0) }));
    // The mascot reacts — and the reaction ESCALATES with the streak, the
    // Duolingo insight: flat rewards become noise. 1-2 correct is the normal
    // spin, 3-4 a bouncing excited fit, 5+ the orb loses its mind entirely.
    if (correct) {
      const s = correctStreak + 1;
      setCorrectStreak(s);
      setWrongStreak(0);
      haptics.success();
      setMood(s >= 5 ? "ecstatic" : s >= 3 ? "excited" : "celebrate");
    } else {
      setWrongStreak((w) => w + 1);
      setCorrectStreak(0);
      haptics.error();
      setMood("oops");
    }
  };

  const copyMessage = (i, msg) => {
    navigator.clipboard?.writeText(msg.content || "").then(() => {
      setCopiedIdx(i);
      setTimeout(() => setCopiedIdx((c) => (c === i ? -1 : c)), 1400);
    }).catch(() => {});
  };

  const s = useMemo(() => ({
    fab: {
      position: "fixed",
      right: isMobile ? 14 : 22,
      ...(fabTop != null ? { top: fabTop } : { bottom: isMobile ? "calc(84px + env(safe-area-inset-bottom))" : 24 }),
      width: 62, height: 62, borderRadius: "50%",
      background: "transparent",
      border: "none",
      display: "flex", alignItems: "center", justifyContent: "center",
      cursor: "grab", zIndex: 9989, padding: 0,
      touchAction: "none", userSelect: "none", WebkitUserSelect: "none",
      animation: "gs-breathe 3.6s ease-in-out infinite",
      transition: "box-shadow 0.2s ease, opacity 0.22s ease, transform 0.22s ease",
      // Attention orchestration — while any sheet owns the screen the orb
      // steps aside instead of floating over its bottom-right corner. Not
      // display:none, so the fade stays smooth in both directions.
      ...(attentionClaimed && !open ? {
        opacity: 0, transform: "translateY(18px) scale(0.6)",
        pointerEvents: "none", visibility: "visible",
      } : {}),
    },
    fabBadge: {
      position: "absolute", top: 0, right: 0, width: 15, height: 15,
      borderRadius: "50%", background: "linear-gradient(145deg, #FF5470, #d62b4b)",
      boxShadow: "0 2px 8px rgba(0,0,0,0.4), 0 0 8px rgba(255,84,112,0.5)",
      border: "2px solid var(--app-bg)",
      animation: "gs-dot-pulse 2.4s ease-in-out infinite",
    },
    backdrop: {
      position: "fixed", inset: 0, background: "rgba(8,6,2,0.55)",
      backdropFilter: "blur(6px)", WebkitBackdropFilter: "blur(6px)",
      zIndex: 9990, animation: "gs-fade 0.2s ease",
    },
    panel: isMobile ? {
      position: "fixed", left: 0, right: 0, bottom: 0,
      height: "min(86dvh, 720px)", borderRadius: "22px 22px 0 0",
      background: "var(--app-card)", border: "1px solid var(--app-line)", borderBottom: "none",
      display: "flex", flexDirection: "column", overflow: "hidden",
      zIndex: 9991, animation: "gs-sheet-up 0.28s cubic-bezier(0.32,0.72,0.24,1)",
      paddingBottom: "env(safe-area-inset-bottom)",
      boxShadow: "0 -18px 60px rgba(0,0,0,0.45)",
    } : {
      position: "fixed", right: 24, bottom: 24,
      width: 412, height: "min(76vh, 720px)", borderRadius: 22,
      background: "var(--app-card)", border: "1px solid var(--app-line)",
      display: "flex", flexDirection: "column", overflow: "hidden",
      zIndex: 9991, animation: "gs-panel-in 0.28s cubic-bezier(0.32,0.72,0.24,1)",
      boxShadow: "0 28px 70px rgba(0,0,0,0.55)",
    },
    grabStrip: {
      flexShrink: 0, height: 15, display: "flex", alignItems: "center",
      justifyContent: "center", cursor: "grab", touchAction: "none",
      background: "linear-gradient(135deg, rgba(245,166,35,0.14), rgba(245,166,35,0.03) 55%, transparent)",
    },
    grabPill: { width: 38, height: 4.5, borderRadius: 99, background: "var(--app-line-strong)" },
    head: {
      position: "relative", flexShrink: 0,
      display: "flex", alignItems: "center", gap: 10, padding: "12px 14px",
      borderBottom: "1px solid var(--app-line)",
      background: "var(--app-card)",
      overflow: "hidden",
    },
    headGoldLine: {
      position: "absolute", left: 0, top: 0, bottom: 0, width: 3,
      background: "linear-gradient(180deg, #FFD98A, #F5A623, #B06F0A)",
    },
    thread: { flex: 1, overflowY: "auto", padding: "16px 16px 10px", overscrollBehavior: "contain" },
    msgUser: {
      maxWidth: "82%", marginLeft: "auto", marginBottom: 12,
      background: "linear-gradient(135deg, rgba(245,166,35,0.16), rgba(245,166,35,0.08))",
      border: "1px solid rgba(245,166,35,0.35)",
      color: "var(--app-text)", borderRadius: "16px 16px 5px 16px",
      padding: "10px 14px", fontSize: 13.5, lineHeight: 1.5,
      whiteSpace: "pre-wrap", wordBreak: "break-word",
      animation: "gs-msg-in 0.22s ease",
    },
    msgAssistant: { display: "flex", gap: 9, marginBottom: 12, animation: "gs-msg-in 0.22s ease" },
    msgCard: {
      flex: 1, minWidth: 0,
      borderRadius: "5px 16px 16px 16px", padding: "4px 10px",
      fontSize: 13.5, lineHeight: 1.55, color: "var(--app-text)", overflowWrap: "break-word",
    },
    streamCursor: {
      display: "inline-block", width: 7, height: 15, marginLeft: 2, verticalAlign: "-2px",
      background: "#F5A623", borderRadius: 1, animation: "gs-cursor-blink 0.8s step-end infinite",
    },
    msgActions: { display: "flex", gap: 6, marginTop: 6 },
    msgActionBtn: {
      background: "none", border: "1px solid var(--app-line-strong)", borderRadius: 8,
      color: "var(--app-dim)", fontSize: 11, padding: "3px 9px", cursor: "pointer", fontFamily: "inherit",
    },
    chipsRow: { display: "flex", gap: 7, padding: "6px 16px 10px", overflowX: "auto", flexShrink: 0 },
    chip: {
      flexShrink: 0, border: "1px solid rgba(245,166,35,0.3)", borderRadius: 999,
      background: "rgba(245,166,35,0.06)", color: "var(--app-dim)", fontSize: 12, fontWeight: 600,
      padding: "7px 13px", cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap",
      transition: "all 0.15s ease",
    },
    inputRow: {
      display: "flex", alignItems: "flex-end", gap: 9, padding: "11px 14px",
      borderTop: "1px solid var(--app-line)", flexShrink: 0,
      background: "var(--app-card)",
    },
    textarea: {
      flex: 1, resize: "none", border: "1.5px solid var(--app-line-strong)", borderRadius: 999,
      background: "var(--app-surface)", color: "var(--app-text)", fontSize: 13.5,
      padding: "10px 16px", fontFamily: "inherit", lineHeight: 1.4, maxHeight: 120, outline: "none",
      transition: "border-color 0.15s ease, box-shadow 0.15s ease",
    },
    sendBtn: {
      width: 40, height: 40, borderRadius: "50%", border: "none", flexShrink: 0,
      background: "linear-gradient(145deg, #FFD166, #F5A623 55%, #B06F0A)",
      color: "#1a1200", fontSize: 16, fontWeight: 800, cursor: "pointer",
      display: "flex", alignItems: "center", justifyContent: "center",
      boxShadow: "0 4px 14px rgba(245,166,35,0.4)",
      transition: "transform 0.12s ease",
    },
    attachBtn: {
      width: 40, height: 40, borderRadius: "50%", flexShrink: 0,
      border: "1.5px solid var(--app-line-strong)", background: "var(--app-surface)",
      color: "var(--app-dim)", fontSize: 15, cursor: "pointer", fontFamily: "inherit",
      display: "flex", alignItems: "center", justifyContent: "center",
      transition: "transform 0.12s ease, border-color 0.15s ease, color 0.15s ease",
    },
    attachMenu: {
      position: "absolute", left: 12, bottom: 66, zIndex: 6, width: 242,
      borderRadius: 16, background: "var(--app-card2)", border: "1px solid var(--app-line-strong)",
      boxShadow: "0 14px 40px rgba(0,0,0,0.5)", padding: 6,
      animation: "gs-fade-in-up 0.18s ease both",
    },
    attachOpt: {
      display: "flex", alignItems: "center", gap: 10, width: "100%",
      padding: "10px 10px", border: "none", background: "none", borderRadius: 10,
      color: "var(--app-text)", fontSize: 13, fontWeight: 600,
      cursor: "pointer", fontFamily: "inherit", textAlign: "left",
    },
    attachOptIcon: {
      width: 32, height: 32, borderRadius: 9, flexShrink: 0,
      display: "flex", alignItems: "center", justifyContent: "center", fontSize: 15,
      background: "linear-gradient(145deg, rgba(245,166,35,0.22), rgba(245,166,35,0.08))",
      border: "1px solid rgba(245,166,35,0.25)",
    },
    attachRow: {
      display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap",
      padding: "9px 14px 0", flexShrink: 0,
    },
    attachChip: {
      display: "inline-flex", alignItems: "center", gap: 7, maxWidth: "100%",
      padding: "5px 8px 5px 6px", borderRadius: 999,
      border: "1px solid rgba(245,166,35,0.35)", background: "rgba(245,166,35,0.08)",
      fontSize: 12, fontWeight: 600, color: "var(--app-text)",
      animation: "gs-fade-in-up 0.2s ease both",
    },
    bubble: {
      position: "fixed",
      right: isMobile ? 82 : 94,
      ...(fabTop != null
        ? { top: Math.max(8, fabTop + 6) }
        : { bottom: isMobile ? "calc(100px + env(safe-area-inset-bottom))" : 34 }),
      maxWidth: 210, padding: "9px 26px 9px 12px",
      borderRadius: 14, background: "var(--app-card2)",
      border: "1px solid rgba(245,166,35,0.4)",
      color: "var(--app-text)", fontSize: 12, fontWeight: 600, lineHeight: 1.4,
      boxShadow: "0 8px 26px rgba(0,0,0,0.4), 0 0 18px rgba(245,166,35,0.12)",
      cursor: "pointer", zIndex: 9989, fontFamily: "inherit", textAlign: "left",
      animation: "gs-bubble-in 0.32s cubic-bezier(0.34,1.56,0.64,1) both",
    },
    bubbleTail: {
      position: "absolute", right: -5, top: "50%", width: 10, height: 10,
      transform: "translateY(-50%) rotate(45deg)",
      background: "var(--app-card2)",
      borderTop: "1px solid rgba(245,166,35,0.4)",
      borderRight: "1px solid rgba(245,166,35,0.4)",
    },
    bubbleX: {
      position: "absolute", top: 4, right: 7, background: "none", border: "none",
      color: "var(--app-faint)", fontSize: 10, cursor: "pointer", padding: 2,
      fontFamily: "inherit",
    },
    card: {
      display: "flex", alignItems: "center", gap: 12, width: "100%",
      padding: "12px 13px", borderRadius: 14, textAlign: "left",
      border: "1px solid var(--app-line)", background: "var(--app-tint-soft)",
      cursor: "pointer", fontFamily: "inherit",
      animation: "gs-fade-in-up 0.35s cubic-bezier(0.4,0,0.2,1) both",
      transition: "border-color 0.15s ease, transform 0.15s ease",
    },
    cardIcon: {
      width: 34, height: 34, borderRadius: 10, flexShrink: 0,
      display: "flex", alignItems: "center", justifyContent: "center", fontSize: 16,
      background: "linear-gradient(145deg, rgba(245,166,35,0.22), rgba(245,166,35,0.08))",
      border: "1px solid rgba(245,166,35,0.25)",
    },
  }), [isMobile, fabTop, attentionClaimed, open]);

  // Fullscreen overrides the home-only hidden rule — the Scholar nav entry can
  // summon the orb over any tab, and it must cover whatever is beneath.
  if (hidden && !fullscreen) return null;

  return createPortal(
    <>
      <style>{`
        @keyframes gs-fade { from { opacity: 0; } to { opacity: 1; } }
        @keyframes gs-sheet-up { from { transform: translateY(30px); opacity: 0.4; } to { transform: translateY(0); opacity: 1; } }
        @keyframes gs-panel-in { from { transform: translateY(18px) scale(0.97); opacity: 0; } to { transform: translateY(0) scale(1); opacity: 1; } }
        @keyframes gs-msg-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes gs-fade-in-up { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes gs-cursor-blink { 0%, 50% { opacity: 1; } 51%, 100% { opacity: 0; } }
        @keyframes gs-dot-bounce { 0%, 60%, 100% { transform: translateY(0); opacity: 0.35; } 30% { transform: translateY(-4px); opacity: 1; } } 50% { transform: translateY(-3.5px); } }
        @keyframes gs-breathe { 0%, 100% { box-shadow: 0 8px 26px rgba(245,166,35,0.5), 0 0 0 0 rgba(245,166,35,0.35); } 50% { box-shadow: 0 10px 30px rgba(245,166,35,0.62), 0 0 0 7px rgba(245,166,35,0.10); } }
        @keyframes gs-shine { 0%, 72% { transform: translateX(-130%) rotate(18deg); } 100% { transform: translateX(230%) rotate(18deg); } } 75% { transform: translateY(0) scale(1.1,0.82); } 81% { transform: translateY(-13px) scale(0.96,1.06); } 87% { transform: translateY(0) scale(1.06,0.86); } 93% { transform: translateY(-2px) scale(0.98,1.02); } }
        @keyframes gs-bubble-in { from { opacity: 0; transform: translateX(14px) scale(0.7); } to { opacity: 1; transform: translateX(0) scale(1); } }
        @keyframes gs-dot-pulse { 0%,100% { transform: scale(1); opacity: 1; } 50% { transform: scale(0.75); opacity: 0.75; } }
        @keyframes gs-attachhint { 0%,100% { box-shadow: 0 0 0 0 rgba(245,166,35,0.55); } 50% { box-shadow: 0 0 0 6px rgba(245,166,35,0.12); } }
        @keyframes sc-orb-pulse { 0%, 100% { transform: scale(1); filter: brightness(1); } 50% { transform: scale(1.12); filter: brightness(1.15); } }
        .gs-shine { position: absolute; top: -20%; bottom: -20%; width: 34%; pointer-events: none; background: linear-gradient(90deg, transparent, rgba(255,255,255,0.5), transparent); animation: gs-shine 5.2s ease-in-out infinite; }
        .gs-typing i { display: inline-block; width: 5px; height: 5px; border-radius: 50%; background: currentColor; animation: gs-dot-bounce 1.1s ease-in-out infinite; }
        .gs-typing i:nth-child(2) { animation-delay: 0.15s; }
        .gs-typing i:nth-child(3) { animation-delay: 0.3s; }
        .gs-card:hover { border-color: rgba(245,166,35,0.55); transform: translateY(-1px); }
        .gs-card:active { transform: scale(0.98); }
        .gs-chip:hover { border-color: rgba(245,166,35,0.6); color: var(--app-accent); background: rgba(245,166,35,0.12); }
        .gs-input:focus { border-color: rgba(245,166,35,0.65) !important; box-shadow: 0 0 0 3.5px rgba(245,166,35,0.16); }
        .gs-fab:active { transform: scale(0.9); }
        .gs-send:active { transform: scale(0.9); }
        .gs-attach:active { transform: scale(0.9); }
        .gs-attachmenu-open { border-color: rgba(245,166,35,0.65) !important; color: var(--app-accent) !important; }
        .gs-attachopt:hover { background: var(--app-tint-med); }
        .gs-chips::-webkit-scrollbar { display: none; }
        .gs-icobtn:hover { color: var(--app-accent); }
        /* Agent material/action cards — tappable proof that the answer is
           grounded in real materials, plus one-tap next steps. */
        .gs-mat-list { display: flex; flex-direction: column; gap: 7px; margin-top: 9px; }
        .gs-mat-card { border: 1px solid var(--app-line-strong); border-radius: 12px; padding: 9px 11px; background: var(--app-tint-low, rgba(255,255,255,0.03)); animation: gs-msg-in 0.3s ease; }
        .gs-action-card { border-color: rgba(245,166,35,0.45); background: rgba(245,166,35,0.07); }
        .gs-mat-head { display: flex; align-items: flex-start; gap: 8px; }
        .gs-mat-icon { font-size: 16px; line-height: 1.3; flex-shrink: 0; }
        .gs-mat-titlebox { min-width: 0; flex: 1; }
        .gs-mat-title { font-size: 13px; font-weight: 700; color: var(--app-text); line-height: 1.3; overflow-wrap: anywhere; }
        .gs-mat-meta { font-size: 11px; color: var(--app-dim); margin-top: 1px; }
        .gs-mat-mine { color: var(--app-accent); font-weight: 700; }
        .gs-mat-snippet { font-size: 11.5px; font-style: italic; color: var(--app-dim); margin: 6px 0 0 24px; line-height: 1.45; border-left: 2px solid rgba(245,166,35,0.35); padding-left: 7px; }
        .gs-mat-actions { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
        .gs-mat-btn { border: 1px solid var(--app-line-strong); background: transparent; color: var(--app-text); border-radius: 999px; padding: 4.5px 12px; font-size: 11.5px; font-weight: 700; cursor: pointer; transition: all 0.15s ease; font-family: inherit; }
        .gs-mat-btn:hover { border-color: rgba(245,166,35,0.6); color: var(--app-accent); }
        .gs-mat-btn:active { transform: scale(0.95); }
        .gs-mat-btn.primary { background: var(--app-accent); border-color: var(--app-accent); color: #1a1207; }
        .gs-mat-btn.primary:hover { filter: brightness(1.1); color: #1a1207; }
        @media (prefers-reduced-motion: reduce) { .gs-mat-card { animation: none; } }
      `}</style>

      {!open && (
        <button
          className="gs-fab"
          style={s.fab}
          onPointerDown={onFabPointerDown}
          onPointerMove={onFabPointerMove}
          onPointerUp={onFabPointerUp}
          onPointerCancel={() => { dragRef.current.down = false; }}
          aria-label="Ask Scholar"
          title="Scholar — drag to move, tap to chat"
        >
          <AiOrb size={52} alive state={liveMood} />
          {dueCount > 0 && <span style={s.fabBadge} />}
        </button>
      )}

      {/* Ghost orb — flies from the FAB into the sheet header on tap-open */}
      {morph && (
        <div
          aria-hidden="true"
          style={{
            position: "fixed", zIndex: 9996, pointerEvents: "none", display: "flex",
            left: morph.go && morph.to ? morph.to.x : morph.from.x,
            top: morph.go && morph.to ? morph.to.y : morph.from.y,
            transform: morph.go ? "scale(0.5)" : "scale(1)",
            transformOrigin: "top left",
            opacity: morph.go ? 0 : 1,
            transition: "left .3s cubic-bezier(0.32,0.72,0.24,1), top .3s cubic-bezier(0.32,0.72,0.24,1), transform .3s cubic-bezier(0.32,0.72,0.24,1), opacity .1s ease .26s",
          }}
        >
          <AiOrb size={morph.from.size} />
        </div>
      )}

      {/* Companion teaser — the mascot speaks first, rate-limited */}
      {!open && bubble && (
        <button
          style={s.bubble}
          onClick={() => {
            haptics.selection();
            const p = bubble.prompt;
            setBubble(null);
            openSheet();
            if (p) send(p);
          }}
          aria-label="Scholar suggestion"
        >
          {bubble.text}
          <span style={s.bubbleTail} aria-hidden="true" />
          <span
            style={s.bubbleX}
            role="button"
            tabIndex={-1}
            onClick={(e) => { e.stopPropagation(); bubbleCountRef.current = 99; setBubble(null); }}
            aria-label="Dismiss suggestions"
          >✕</span>
        </button>
      )}

      {/* Daily mood check-in — the orb asks once a day */}
      {!open && moodAsk && (
        <div style={{ ...s.bubble, cursor: "default" }} role="dialog" aria-label="Mood check-in">
          <div style={{ marginBottom: 7 }}>How are you feeling today?</div>
          <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
            {MOODS.map(([m, label]) => (
              <button
                key={m}
                onClick={() => pickMood(m)}
                style={{
                  background: "rgba(245,166,35,0.12)",
                  border: "1px solid rgba(245,166,35,0.4)",
                  borderRadius: 999, padding: "4px 9px", fontSize: 11, fontWeight: 700,
                  color: "var(--app-text)", cursor: "pointer", fontFamily: "inherit",
                }}
              >{label}</button>
            ))}
          </div>
          <span style={s.bubbleTail} aria-hidden="true" />
          <span
            style={s.bubbleX}
            role="button"
            tabIndex={-1}
            onClick={(e) => { e.stopPropagation(); dismissMood(); }}
            aria-label="Dismiss"
          >✕</span>
        </div>
      )}

      {open && (
        <>
          {!fullscreen && <div style={s.backdrop} onClick={() => setOpen(false)} />}
          <div
            style={{
              ...s.panel,
              ...(fullscreen ? {
                top: 0, left: 0, right: 0, bottom: 0, width: "100%", height: "100dvh",
                maxWidth: "none", borderRadius: 0, border: "none", zIndex: 9995,
                animation: "none", paddingBottom: "env(safe-area-inset-bottom)",
              } : {}),
              ...(panelDy && !fullscreen
                ? { transform: `translateY(${panelDy}px)`, transition: "none" }
                : { transition: "transform .22s cubic-bezier(0.32,0.72,0.24,1)" }),
            }}
            role="dialog" aria-label="Scholar chat"
          >
            {offlineOpen && offlinePack && <OfflinePractice pack={offlinePack} onClose={() => setOfflineOpen(false)} />}
            {isMobile && !fullscreen && (
              <div
                style={s.grabStrip}
                onPointerDown={(e) => {
                  sheetDragRef.current = { down: true, startY: e.clientY };
                  e.currentTarget.setPointerCapture?.(e.pointerId);
                }}
                onPointerMove={(e) => {
                  const d = sheetDragRef.current;
                  if (d.down) setPanelDy(Math.max(0, e.clientY - d.startY));
                }}
                onPointerUp={(e) => {
                  const d = sheetDragRef.current;
                  if (!d.down) return;
                  d.down = false;
                  e.currentTarget.releasePointerCapture?.(e.pointerId);
                  const dismiss = e.clientY - d.startY > 110;
                  setPanelDy(0);
                  if (dismiss) setOpen(false);
                }}
                onPointerCancel={() => { sheetDragRef.current.down = false; setPanelDy(0); }}
                aria-hidden="true"
              >
                <span style={s.grabPill} />
              </div>
            )}
            <div style={s.head}>
              <div style={s.headGoldLine} />
              <span ref={headOrbRef} style={{ display: "flex", marginLeft: 4, flexShrink: 0 }}>
                <AiOrb size={26} alive state={liveMood} style={{ opacity: morphing ? 0 : 1, transition: "opacity .16s ease .06s" }} />
              </span>
              <span style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1 }}>
                <span style={{ fontSize: 15, fontWeight: 800, color: "var(--app-text)", letterSpacing: "-0.01em", lineHeight: 1.2 }}>Scholar</span>
                <span style={{
                  fontSize: 10.5, color: loading ? "var(--app-accent)" : "var(--app-dim)", fontWeight: 600,
                  whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", display: "block", maxWidth: "100%",
                }}>
                  {loading ? (messages[messages.length - 1]?.streaming ? "Writing…" : (toolStatus || "Thinking…")) : "Ask me anything — or ask what's in your space"}
                </span>
              </span>
              <span style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
                {aiUsage && !aiUsage.isActivated && (
                  <button
                    style={{
                      fontSize: 11, fontWeight: 700, padding: "4px 10px", borderRadius: 999,
                      border: "1px solid rgba(245,166,35,0.4)", background: "rgba(245,166,35,0.1)",
                      color: "var(--app-accent)", cursor: "pointer", fontFamily: "inherit", marginRight: 2,
                    }}
                    onClick={() => window.dispatchEvent(new CustomEvent("sc-open-premium"))}
                    aria-label={`${Math.max(0, aiUsage.limit - aiUsage.used)} AI requests left today — upgrade for unlimited`}
                    title="AI requests left today"
                  >
                    ⚡ {Math.max(0, aiUsage.limit - aiUsage.used)}
                  </button>
                )}
                {quizStats.answered > 0 && (
                  <span style={{
                    fontSize: 11, fontWeight: 700, padding: "4px 10px", marginRight: 2,
                    borderRadius: 999, background: "var(--app-tint-med)", color: "var(--app-dim)",
                  }}>
                    🧠 {quizStats.correct}/{quizStats.answered}
                  </span>
                )}
                {orbMode === "chat" && (
                <button
                  className="gs-icobtn"
                  style={{
                    background: "none", border: "none", color: histOpen ? "var(--app-accent)" : "var(--app-dim)",
                    cursor: "pointer", padding: "6px 7px", fontFamily: "inherit",
                    display: "inline-flex", alignItems: "center",
                  }}
                  onClick={openHistory}
                  aria-label="Chat history"
                  title="Chat history"
                >
                  <History size={17} />
                </button>
                )}
                <button
                  className="gs-icobtn"
                  style={{
                    background: "none", border: "none", color: menuOpen ? "var(--app-accent)" : "var(--app-dim)",
                    cursor: "pointer", padding: "6px 7px", fontFamily: "inherit",
                    display: "inline-flex", alignItems: "center",
                  }}
                  onClick={() => { haptics.selection(); setMenuOpen((v) => !v); setConfirmClear(false); }}
                  aria-label="More options"
                  title="More options"
                >
                  <MoreVertical size={17} />
                </button>
                <button
                  className="gs-icobtn"
                  style={{
                    background: "none", border: "none", color: "var(--app-dim)",
                    cursor: "pointer", padding: "6px 7px", fontFamily: "inherit",
                    display: "inline-flex", alignItems: "center",
                  }}
                  onClick={() => setOpen(false)}
                  aria-label="Close chat"
                >
                  <X size={18} />
                </button>
              </span>
            </div>

            {menuOpen && (
              <>
                <div
                  style={{ position: "absolute", inset: 0, zIndex: 30 }}
                  onClick={() => { setMenuOpen(false); setConfirmClear(false); }}
                  aria-hidden="true"
                />
                <div style={{
                  position: "absolute", top: 54, right: 10, zIndex: 31, minWidth: 200,
                  background: "var(--app-surface)", border: "1px solid var(--app-line-strong)",
                  borderRadius: 14, boxShadow: "0 14px 40px rgba(0,0,0,0.5)",
                  padding: 6, animation: "gs-fade 0.15s ease",
                }}>
                  {orbMode === "chat" && (
                    <button
                      style={{
                        display: "flex", alignItems: "center", gap: 10, width: "100%",
                        background: "none", border: "none", cursor: "pointer", fontFamily: "inherit",
                        padding: "10px 12px", borderRadius: 9, fontSize: 13, fontWeight: 600,
                        color: confirmClear ? "#ff7b72" : "var(--app-text)", textAlign: "left",
                      }}
                      onClick={() => { clearChat(); if (!confirmClear) return; setMenuOpen(false); }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = "var(--app-tint-low, rgba(255,255,255,0.05))"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = "none"; }}
                    >
                      <Plus size={15} style={{ flexShrink: 0 }} />
                      <span>{confirmClear ? "Tap again — old chat is saved in history" : "New chat"}</span>
                    </button>
                  )}
                  {orbMode === "chat" && (
                    <button
                      style={{
                        display: "flex", alignItems: "center", gap: 10, width: "100%",
                        background: "none", border: "none", cursor: "pointer", fontFamily: "inherit",
                        padding: "10px 12px", borderRadius: 9, fontSize: 13, fontWeight: 600,
                        color: "var(--app-text)", textAlign: "left",
                      }}
                      onClick={() => { setPrefsOpen((v) => !v); setMenuOpen(false); }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = "var(--app-tint-low, rgba(255,255,255,0.05))"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = "none"; }}
                    >
                      <Brain size={15} style={{ flexShrink: 0 }} />
                      <span>Preferences &amp; memory</span>
                    </button>
                  )}
                  <button
                    style={{
                      display: "flex", alignItems: "center", gap: 10, width: "100%",
                      background: "none", border: "none", cursor: "pointer", fontFamily: "inherit",
                      padding: "10px 12px", borderRadius: 9, fontSize: 13, fontWeight: 600,
                      color: "var(--app-text)", textAlign: "left",
                    }}
                    onClick={() => { haptics.selection(); setFullscreen((v) => !v); setMenuOpen(false); }}
                    onMouseEnter={(e) => { e.currentTarget.style.background = "var(--app-tint-low, rgba(255,255,255,0.05))"; }}
                    onMouseLeave={(e) => { e.currentTarget.style.background = "none"; }}
                  >
                    {fullscreen ? <Minimize2 size={15} style={{ flexShrink: 0 }} /> : <Maximize2 size={15} style={{ flexShrink: 0 }} />}
                    <span>{fullscreen ? "Exit fullscreen" : "Fullscreen"}</span>
                  </button>
                </div>
              </>
            )}

            {fullscreen && (
              <div style={{
                flexShrink: 0, display: "flex", justifyContent: "center",
                padding: "9px 16px", borderBottom: "1px solid var(--app-line)",
                background: "var(--app-card)",
              }}>
                <span style={{
                  display: "flex", borderRadius: 999, overflow: "hidden",
                  border: "1px solid var(--app-line-strong)",
                  background: "var(--app-surface)",
                }}>
                  {[["chat", "Chat"], ["study", "Study"]].map(([m, label]) => (
                    <button
                      key={m}
                      onClick={() => {
                        haptics.selection();
                        // Same free-tier gate the old study entries enforced —
                        // the in-orb toggle is not a bypass.
                        if (m === "study" && orbMode !== "study" && freeTierPhase() === "free" && !studyConsumeRef.current) {
                          if (!canUse("guidedStudy")) {
                            setError(`Guided Study is limited to ${FREE_TIER_LIMITS.guidedStudiesTotal} sessions on the free plan — upgrade for unlimited.`);
                            window.dispatchEvent(new CustomEvent("sc-open-premium"));
                            return;
                          }
                          consume("guidedStudy");
                          studyConsumeRef.current = true;
                        }
                        setOrbMode(m);
                      }}
                      style={{
                        border: "none", cursor: "pointer", fontFamily: "inherit",
                        padding: "7px 26px", fontSize: 12.5, fontWeight: 700,
                        background: orbMode === m ? "var(--app-accent)" : "transparent",
                        color: orbMode === m ? "#1a1207" : "var(--app-dim)",
                        transition: "background 0.15s ease",
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </span>
              </div>
            )}

            {!online && orbMode === "chat" && (
              <div style={{ padding: "8px 16px", fontSize: 12, background: "rgba(245,166,35,0.1)", borderBottom: "1px solid rgba(245,166,35,0.35)", display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                <span style={{ flex: 1 }}>You're offline.{offlinePack ? " Your saved pack still works." : ""}</span>
                {offlinePack && <button style={{ ...s.msgActionBtn, color: "var(--app-accent)", borderColor: "var(--app-accent)" }} onClick={() => setOfflineOpen(true)}>Practice offline</button>}
              </div>
            )}
            {orbMode === "study" ? (
              <div style={{ flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column" }}>
                <GuidedStudy
                  key={studyConfig.key}
                  aiConfig={aiConfig}
                  initialTopic={studyConfig.topic}
                  startMode={studyConfig.mode}
                  initialAttachment={studyConfig.attachment}
                  studyContext={studyConfig.context}
                  onExit={() => setOrbMode("chat")}
                  onAskTutor={(question) => { setOrbMode("chat"); setTimeout(() => send(question), 60); }}
                  onViewSource={(token, page) => {
                    try { sessionStorage.setItem("sc_reader_intro", "course"); } catch {}
                    window.dispatchEvent(new CustomEvent("sc-open-resource", { detail: { token, page } }));
                  }}
                />
              </div>
            ) : (
              <>
            {prefsOpen && (
              <>
              <div
                style={{ position: "absolute", inset: 0, zIndex: 31 }}
                onClick={() => setPrefsOpen(false)}
                aria-hidden="true"
              />
              <div style={{
                position: "absolute", top: fullscreen ? 104 : 58, left: 12, right: 12, zIndex: 32,
                background: "var(--app-surface)", border: "1px solid var(--app-line-strong)", borderRadius: 14,
                boxShadow: "0 14px 40px rgba(0,0,0,0.5)", padding: "13px 16px 14px", fontSize: 12,
                color: "var(--app-text)", maxHeight: "62%", overflowY: "auto", animation: "gs-fade 0.15s ease",
              }}>
                <div style={{ display: "flex", alignItems: "center", marginBottom: 6 }}>
                  <span style={{ fontWeight: 800, flex: 1 }}>How should I teach?</span>
                  <button
                    onClick={() => setPrefsOpen(false)}
                    aria-label="Close preferences"
                    style={{ background: "none", border: "none", color: "var(--app-dim)", cursor: "pointer", padding: 2, display: "inline-flex", fontFamily: "inherit" }}
                  >
                    <X size={15} />
                  </button>
                </div>
                <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
                  {[["auto", "Auto"], ["tutor", "Teach me"], ["quick", "Quick answers"]].map(([id, label]) => (
                    <button key={id} onClick={() => updatePref({ tutorMode: id })}
                      style={{ ...s.msgActionBtn, flex: 1, padding: "6px 4px", fontWeight: 700,
                        ...(tutorMode === id ? { borderColor: "var(--app-accent)", color: "var(--app-accent)", background: "rgba(245,166,35,0.08)" } : {}) }}>
                      {label}
                    </button>
                  ))}
                </div>
                <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8, cursor: "pointer" }}>
                  <span>Data saver <span style={{ color: "var(--app-dim)" }}>· shorter replies</span></span>
                  <input type="checkbox" checked={dataSaver} onChange={(e) => updatePref({ dataSaver: e.target.checked })} />
                </label>
                <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10, gap: 8 }}>
                  <span>Explain in <span style={{ color: "var(--app-dim)" }}>· terms stay English</span></span>
                  <select value={tone} onChange={(e) => updatePref({ tone: e.target.value })}
                    style={{ background: "var(--app-card)", color: "var(--app-text)", border: "1px solid var(--app-line-strong)", borderRadius: 8, padding: "5px 8px", fontSize: 12, fontFamily: "inherit" }}>
                    <option value="standard">English</option>
                    <option value="pidgin">Pidgin</option>
                    <option value="yoruba">Yorùbá (beta)</option>
                    <option value="hausa">Hausa (beta)</option>
                    <option value="igbo">Igbo (beta)</option>
                  </select>
                </label>
                <div style={{ fontWeight: 800, marginBottom: 4 }}>Offline pack</div>
                <div style={{ color: "var(--app-dim)", lineHeight: 1.5, marginBottom: 7 }}>
                  {offlinePack
                    ? `${offlinePack.flashcards?.length || 0} flashcards · ${offlinePack.questions?.length || 0} questions · saved ${new Date(offlinePack.generatedAt).toLocaleDateString()}`
                    : "Download flashcards and past questions to practice with no data or network."}
                </div>
                <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
                  <button onClick={downloadPack} disabled={packBusy || !online} style={{ ...s.msgActionBtn, flex: 1, padding: "6px 4px", fontWeight: 700 }}>
                    {packBusy ? "Downloading…" : offlinePack ? "Refresh pack" : "Download pack"}
                  </button>
                  {offlinePack && (
                    <button onClick={() => { setOfflineOpen(true); setPrefsOpen(false); }} style={{ ...s.msgActionBtn, flex: 1, padding: "6px 4px", fontWeight: 700, borderColor: "var(--app-accent)", color: "var(--app-accent)" }}>
                      Practice offline
                    </button>
                  )}
                </div>
                <div style={{ fontWeight: 800, marginBottom: 4 }}>What I remember about you</div>
                <div style={{ color: memoryText ? "var(--app-text)" : "var(--app-dim)", lineHeight: 1.5, marginBottom: 7 }}>
                  {memoryText || "Nothing yet — I learn what you study and what's hard as we chat."}
                </div>
                {memoryText && (
                  <button onClick={forgetMemory} style={{ ...s.msgActionBtn, color: "#ff6b7a", borderColor: "rgba(255,107,122,0.4)" }}>
                    Forget everything &amp; clear chat
                  </button>
                )}
              </div>
              </>
            )}
            <div style={{
              position: "relative", flex: 1, display: "flex", flexDirection: "column", minHeight: 0,
              ...(fullscreen ? { width: "100%", maxWidth: 740, marginLeft: "auto", marginRight: "auto" } : {}),
            }}>
            {histOpen && (
              <div style={{
                position: "absolute", inset: 0, zIndex: 20, display: "flex", flexDirection: "column",
                background: "var(--app-card, rgba(18,24,38,0.98))", borderRadius: 12,
              }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 14px 8px", borderBottom: "1px solid var(--app-border, rgba(255,255,255,0.08))" }}>
                  <span style={{ fontSize: 13, fontWeight: 700, color: "var(--app-text)" }}>Your conversations</span>
                  <button
                    onClick={() => setHistOpen(false)}
                    style={{ background: "none", border: "none", color: "var(--app-dim)", fontSize: 15, cursor: "pointer", padding: "2px 6px", fontFamily: "inherit" }}
                    aria-label="Close history"
                  >✕</button>
                </div>
                <div style={{ flex: 1, overflowY: "auto", padding: "6px 8px 10px" }}>
                  {convList.length === 0 && (
                    <div style={{ padding: "18px 10px", fontSize: 12.5, color: "var(--app-dim)", textAlign: "center" }}>
                      No past conversations yet — they save automatically as you chat.
                    </div>
                  )}
                  {convList.map((c) => {
                    const active = c.id === convId;
                    const when = (() => {
                      const t = new Date(c.updatedAt).getTime();
                      if (!t) return "";
                      const mins = Math.max(1, Math.round((Date.now() - t) / 60000));
                      if (mins < 60) return `${mins}m ago`;
                      const hrs = Math.round(mins / 60);
                      if (hrs < 24) return `${hrs}h ago`;
                      const days = Math.round(hrs / 24);
                      return days < 7 ? `${days}d ago` : new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
                    })();
                    return (
                      <div
                        key={c.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => openConversation(c.id)}
                        onKeyDown={(e) => { if (e.key === "Enter") openConversation(c.id); }}
                        style={{
                          display: "flex", alignItems: "center", gap: 8, width: "100%",
                          padding: "10px 10px", marginBottom: 4, borderRadius: 10, cursor: "pointer",
                          background: active ? "rgba(88,166,255,0.10)" : "transparent",
                          border: active ? "1px solid rgba(88,166,255,0.35)" : "1px solid transparent",
                          textAlign: "left", fontFamily: "inherit",
                        }}
                      >
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 13, fontWeight: 600, color: "var(--app-text)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                            {c.title || "New chat"}
                          </div>
                          <div style={{ fontSize: 11, color: "var(--app-dim)", marginTop: 2, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                            {when}{c.preview ? ` · ${c.preview}` : ""}
                          </div>
                        </div>
                        <button
                          onClick={(e) => { e.stopPropagation(); removeConversation(c.id); }}
                          aria-label={confirmDeleteId === c.id ? "Tap again to confirm delete" : "Delete conversation"}
                          title={confirmDeleteId === c.id ? "Tap again to confirm" : "Delete"}
                          style={{
                            background: "none", border: "none", cursor: "pointer", fontFamily: "inherit",
                            color: confirmDeleteId === c.id ? "#ff6b7a" : "var(--app-dim)",
                            fontSize: confirmDeleteId === c.id ? 10.5 : 13,
                            fontWeight: confirmDeleteId === c.id ? 700 : 400,
                            padding: "4px 6px", flexShrink: 0,
                          }}
                        >
                          {confirmDeleteId === c.id ? "Sure?" : "✕"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            <div ref={scrollRef} style={s.thread} onScroll={onThreadScroll}>
              {messages.length === 0 && !loading && (
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", padding: "26px 10px 10px" }}>
                  <div style={{ marginBottom: 12 }}>
                    <AiOrb size={54} alive state="greeting" />
                  </div>
                  <div style={{ fontSize: 17, fontWeight: 800, color: "var(--app-text)", letterSpacing: "-0.01em", marginBottom: 5 }}>
                    {userName ? `${greet}, ${userName}` : "Hey, I'm Scholar"}
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--app-dim)", lineHeight: 1.55, maxWidth: 300, marginBottom: 18 }}>
                    What's giving you trouble today? I explain, quiz, and plan — or say "teach me…" and I'll take you straight into a full lesson.
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, width: "100%", maxWidth: 320 }}>
                    {cards.map((c, i) => (
                      <button
                        key={c.title}
                        className="gs-card"
                        style={{ ...s.card, animationDelay: `${0.08 + i * 0.07}s` }}
                        onClick={() => send(c.prompt)}
                      >
                        <span style={s.cardIcon}>{c.icon}</span>
                        <span style={{ flex: 1, textAlign: "left" }}>
                          <span style={{ display: "block", fontSize: 13, fontWeight: 700, color: "var(--app-text)" }}>{c.title}</span>
                          <span style={{ display: "block", fontSize: 11, color: "var(--app-dim)" }}>{c.sub}</span>
                        </span>
                        <span style={{ color: "var(--app-faint)", fontSize: 14 }}>›</span>
                      </button>
                    ))}
                  </div>
                  <div style={{ fontSize: 10, color: "var(--app-faint)", marginTop: 14, letterSpacing: "0.02em" }}>
                    Powered by your live study data
                  </div>
                </div>
              )}

              {messages.map((msg, i) => (
                <div key={i} style={msg.role === "user" ? s.msgUser : s.msgAssistant}>
                  {msg.role === "assistant" && <AiOrb size={19} state={msg.streaming ? "speaking" : undefined} style={{ marginTop: 3 }} />}
                  {msg.role === "user" ? (
                    <>
                      {msg.images?.length > 0 && (
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
                          {msg.images.map((src, xi) => (
                            <img
                              key={xi}
                              src={src}
                              alt={msg.docName || `attachment ${xi + 1}`}
                              style={{
                                display: "block", borderRadius: 10, objectFit: "cover",
                                maxWidth: msg.images.length > 1 ? "calc(50% - 3px)" : "100%",
                                maxHeight: msg.images.length > 1 ? 110 : 150,
                              }}
                            />
                          ))}
                        </div>
                      )}
                      {msg.docName && (
                        <div style={{ fontSize: 11, fontWeight: 700, opacity: 0.75, marginBottom: 4 }}>
                          📄 {msg.docName}
                        </div>
                      )}
                      {msg.content}
                    </>
                  ) : (
                    <div style={s.msgCard}>
                      {(segs[i] || []).map((seg, j) => {
                        if (seg.type === "mcq") {
                          const qNum = mcqPrefix[i] + segs[i].slice(0, j + 1).filter((sg) => sg.type === "mcq").length;
                          const key = `${i}:${j}`;
                          const res = quizResults[key];
                          return (
                            <McqCard
                              key={j}
                              mcq={seg.mcq}
                              T={T}
                              qNum={qNum}
                              stats={quizStats}
                              picked={res?.picked ?? null}
                              onPick={(orig) => handleQuizPick(key, seg.mcq, orig)}
                              onNext={() => send(`${res ? `I got that one ${res.correct ? "right" : "wrong"}. ` : ""}Next question — same mcq format.`)}
                            />
                          );
                        }
                        if (seg.type === "mcq_error") {
                          return (
                            <McqCard
                              key={j}
                              T={T}
                              error
                              onRetry={() => send("That quiz question didn't render — please send it again in the exact mcq format.")}
                            />
                          );
                        }
                        return <MarkdownText key={j} theme={theme}>{seg.text}</MarkdownText>;
                      })}
                      {msg.materials?.length > 0 && (
                        <div className="gs-mat-list">
                          {msg.materials.map((mat) => (
                            <MaterialCard key={mat.id} mat={mat} onOpen={openMaterial} onQuiz={quizMaterial} onPractice={practiceMaterial} onShare={shareMaterial} onSave={saveMaterial} />
                          ))}
                        </div>
                      )}
                      {msg.actions?.length > 0 && (
                        <div className="gs-mat-list">
                          {msg.actions.map((action, k) => (
                            <ActionResultCard key={k} action={action} onOpen={action.kind === "open_course" ? openCourse : openMaterial} onShare={shareAction} />
                          ))}
                        </div>
                      )}
                      {msg.streaming && <span style={s.streamCursor} />}
                      {msg.interrupted && i === messages.length - 1 && !loading && (
                        <div style={{ marginTop: 8, padding: "9px 11px", borderRadius: 11, border: "1px solid rgba(245,166,35,0.45)", background: "rgba(245,166,35,0.07)", fontSize: 12 }}>
                          <div style={{ marginBottom: 6, color: "var(--app-text)" }}>Connection dropped mid-answer.</div>
                          <button style={{ ...s.msgActionBtn, color: "var(--app-accent)", borderColor: "var(--app-accent)", fontWeight: 700 }} onClick={resumeAnswer}>
                            ▶ Continue where it stopped
                          </button>
                        </div>
                      )}
                      {!msg.streaming && (
                        <div style={s.msgActions}>
                          <button style={s.msgActionBtn} onClick={() => copyMessage(i, msg)} aria-label="Copy answer">
                            {copiedIdx === i ? "✓ Copied" : "📋 Copy"}
                          </button>
                          <button style={s.msgActionBtn} onClick={() => shareAnswer(msg)} aria-label="Share this answer on WhatsApp">
                            ↗ WhatsApp
                          </button>
                          <button
                            style={{ ...s.msgActionBtn, ...(msg.fb === 1 ? { color: "#3DD68C", borderColor: "#3DD68C" } : {}) }}
                            onClick={() => giveFeedback(i, 1)} disabled={!!msg.fb} aria-label="Helpful answer">
                            👍
                          </button>
                          <button
                            style={{ ...s.msgActionBtn, ...(msg.fb === -1 ? { color: "#ff6b7a", borderColor: "#ff6b7a" } : {}) }}
                            onClick={() => giveFeedback(i, -1)} disabled={!!msg.fb} aria-label="Report a wrong or unhelpful answer">
                            {msg.fb === -1 ? "Flagged — thanks" : "👎 Not right"}
                          </button>
                          {i === messages.length - 1 && (
                            <button style={s.msgActionBtn} onClick={retryLast} aria-label="Regenerate answer">
                              ↻ Retry
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}

              {loading && !messages[messages.length - 1]?.streaming && <ThinkingBubble status={toolStatus} />}
              {error && (
                <div style={{
                  margin: "4px 0 8px", padding: "11px 13px", borderRadius: 13,
                  border: "1px solid rgba(255,93,108,0.4)", background: "rgba(255,93,108,0.08)",
                  fontSize: 12.5, color: "var(--app-text)",
                }}>
                  <div style={{ fontWeight: 700 }}>⚠️ Scholar hit a snag</div>
                  <div style={{ fontSize: 11.5, opacity: 0.85, margin: "2px 0 7px" }}>{error}</div>
                  <button
                    style={{ ...s.msgActionBtn, color: "var(--app-accent)" }}
                    onClick={retryLast}
                  >
                    ↻ Try again
                  </button>
                </div>
              )}
            </div>
            {newBelow && (
              <button
                onClick={() => scrollBottom(true)}
                aria-label="Jump to the latest message"
                style={{
                  position: "absolute", bottom: 10, left: "50%", transform: "translateX(-50%)",
                  width: 34, height: 34, borderRadius: "50%", zIndex: 4,
                  background: "var(--app-card2)", border: "1px solid rgba(245,166,35,0.5)",
                  color: "var(--app-accent)", fontSize: 15, fontWeight: 800, cursor: "pointer",
                  boxShadow: "0 6px 18px rgba(0,0,0,0.45)", fontFamily: "inherit",
                  display: "flex", alignItems: "center", justifyContent: "center",
                  animation: "gs-fade-in-up 0.18s ease both",
                }}
              >↓</button>
            )}
            </div>

            {showChips && (
              <div style={{ ...s.chipsRow, ...(fullscreen ? { width: "100%", maxWidth: 740, marginLeft: "auto", marginRight: "auto", boxSizing: "border-box" } : {}) }} className="gs-chips">
                {chipsToShow.map((chip) => (
                  <button key={chip.label} style={s.chip} className="gs-chip" onClick={() => send(chip.prompt)}>
                    {chip.label}
                  </button>
                ))}
              </div>
            )}

            {(attach || attachBusy) && (
              <div style={{ ...s.attachRow, ...(fullscreen ? { width: "100%", maxWidth: 740, marginLeft: "auto", marginRight: "auto", boxSizing: "border-box" } : {}) }}>
                {attachBusy ? (
                  <span style={s.attachChip}>
                    <span className="gs-typing" style={{ color: "var(--app-dim)" }}><i /><i /><i /></span>
                    Reading your file…
                  </span>
                ) : attach?.type === "img" ? (
                  <>
                    {attach.photos.map((p, pi) => (
                      <span key={pi} style={{ position: "relative", display: "inline-block", animation: "gs-fade-in-up 0.2s ease both" }}>
                        <img
                          src={p.dataUrl}
                          alt={p.name || `photo ${pi + 1}`}
                          style={{ display: "block", width: 46, height: 46, borderRadius: 10, objectFit: "cover", border: "1px solid rgba(245,166,35,0.35)" }}
                        />
                        <button
                          onClick={() => removePhoto(pi)}
                          aria-label={`Remove photo ${pi + 1}`}
                          style={{
                            position: "absolute", top: -6, right: -6, width: 18, height: 18, borderRadius: "50%",
                            border: "1px solid var(--app-line-strong)", background: "var(--app-card2)", color: "var(--app-dim)",
                            fontSize: 9, lineHeight: 1, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center",
                            padding: 0, fontFamily: "inherit",
                          }}
                        >✕</button>
                      </span>
                    ))}
                    {attach.photos.length < MAX_PHOTOS ? (
                      <button
                        className="gs-attachopt"
                        onClick={() => imgRef.current?.click()}
                        aria-label="Add another photo"
                        title="Add another photo"
                        style={{
                          width: 46, height: 46, borderRadius: 10, cursor: "pointer", fontFamily: "inherit",
                          border: "1.5px dashed rgba(245,166,35,0.45)", background: "rgba(245,166,35,0.06)",
                          color: "var(--app-accent)", fontSize: 18, fontWeight: 700,
                          display: "flex", alignItems: "center", justifyContent: "center",
                        }}
                      >+</button>
                    ) : (
                      <span style={{ fontSize: 10, color: "var(--app-faint)", alignSelf: "center" }}>max {MAX_PHOTOS}</span>
                    )}
                  </>
                ) : attach ? (
                  <span style={s.attachChip}>
                    <span style={{ fontSize: 15 }}>📄</span>
                    <span style={{ maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{attach.name}</span>
                    <button
                      onClick={() => setAttach(null)}
                      aria-label="Remove attachment"
                      style={{ background: "none", border: "none", color: "var(--app-dim)", fontSize: 12, cursor: "pointer", padding: "2px 3px", fontFamily: "inherit" }}
                    >✕</button>
                  </span>
                ) : null}
                {!attachBusy && attach?.type === "doc" && (attach.text || attach.images?.length > 0) && (
                  <span style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {[
                      { l: "Summarize", p: "Summarize my attached document — key points, keep it short." },
                      { l: "Explain", p: "Explain my attached document simply, like I'm new to the topic." },
                      { l: "Quiz me", p: "Quiz me on my attached document — one mcq question at a time." },
                    ].map((a) => (
                      <button key={a.l} className="gs-chip" style={s.chip} onClick={() => send(a.p)}>{a.l}</button>
                    ))}
                  </span>
                )}
              </div>
            )}

            {savePickerMat && (
              <>
                <div
                  style={{ position: "absolute", inset: 0, zIndex: 36 }}
                  onClick={() => setSavePickerMat(null)}
                  aria-hidden="true"
                />
                <div style={{
                  position: "absolute", left: 12, right: 12, bottom: 76, zIndex: 37,
                  ...(fullscreen ? { maxWidth: 716, marginLeft: "auto", marginRight: "auto" } : {}),
                  background: "var(--app-surface)", border: "1px solid var(--app-line-strong)",
                  borderRadius: 16, boxShadow: "0 16px 44px rgba(0,0,0,0.55)", padding: "13px 14px",
                  animation: "gs-fade-in-up 0.2s ease", maxHeight: "46%", display: "flex", flexDirection: "column",
                }}>
                  <div style={{ display: "flex", alignItems: "center", marginBottom: 9 }}>
                    <span style={{ fontSize: 13, fontWeight: 800, color: "var(--app-text)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      Save to your space
                    </span>
                    <button
                      onClick={() => setSavePickerMat(null)}
                      aria-label="Cancel"
                      style={{ background: "none", border: "none", color: "var(--app-dim)", cursor: "pointer", padding: 2, display: "inline-flex", fontFamily: "inherit" }}
                    >
                      <X size={15} />
                    </button>
                  </div>
                  <div style={{ fontSize: 11, color: "var(--app-dim)", marginBottom: 8, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {savePickerMat.title}
                  </div>
                  <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
                    <input
                      value={newFolderName}
                      onChange={(e) => setNewFolderName(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); createFolderAndSave(); } }}
                      placeholder="New folder name…"
                      aria-label="New folder name"
                      style={{
                        flex: 1, minWidth: 0, border: "1px solid var(--app-line-strong)", borderRadius: 10,
                        background: "var(--app-card)", color: "var(--app-text)", fontSize: 12.5,
                        padding: "9px 11px", fontFamily: "inherit", outline: "none",
                      }}
                    />
                    <button
                      disabled={saveBusy || !newFolderName.trim()}
                      onClick={createFolderAndSave}
                      style={{
                        border: "none", borderRadius: 10, cursor: "pointer", fontFamily: "inherit",
                        padding: "9px 13px", fontSize: 12, fontWeight: 800, flexShrink: 0,
                        background: "var(--app-accent)", color: "#1a1207",
                        opacity: saveBusy || !newFolderName.trim() ? 0.45 : 1,
                      }}
                    >
                      Create &amp; save
                    </button>
                  </div>
                  <div style={{ overflowY: "auto", display: "flex", flexDirection: "column", gap: 5 }}>
                    {saveFolders == null ? (
                      <div style={{ fontSize: 11.5, color: "var(--app-dim)", padding: "6px 2px" }}>Loading your folders…</div>
                    ) : saveFolders.length === 0 ? (
                      <div style={{ fontSize: 11.5, color: "var(--app-dim)", padding: "6px 2px" }}>No folders yet — create one above and the material lands inside it.</div>
                    ) : saveFolders.map((f) => (
                      <button
                        key={f.id}
                        disabled={saveBusy}
                        onClick={() => confirmSave(f)}
                        style={{
                          display: "flex", alignItems: "center", gap: 9, width: "100%", textAlign: "left",
                          background: "none", border: "1px solid var(--app-line)",
                          cursor: "pointer", fontFamily: "inherit", padding: "10px 12px", borderRadius: 11,
                          fontSize: 12.5, fontWeight: 600, color: "var(--app-text)",
                        }}
                      >
                        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          📁 {f.name}{f.courseCode ? ` · ${f.courseCode}` : ""}
                        </span>
                        <span style={{ fontSize: 10.5, color: "var(--app-faint)", flexShrink: 0 }}>
                          {f._count?.resources ?? 0}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}
            {notice && (
              <div style={{
                position: "absolute", bottom: 76, left: "50%", transform: "translateX(-50%)",
                zIndex: 35, padding: "9px 16px", borderRadius: 999, whiteSpace: "nowrap",
                background: "var(--app-surface)", border: "1px solid rgba(61,214,140,0.5)",
                boxShadow: "0 10px 30px rgba(0,0,0,0.45)", fontSize: 12.5, fontWeight: 600,
                color: "var(--app-text)", animation: "gs-fade-in-up 0.2s ease", maxWidth: "92%",
                overflow: "hidden", textOverflow: "ellipsis",
              }}>
                ✓ {notice}
              </div>
            )}
            <div style={{ ...s.inputRow, ...(fullscreen ? { width: "100%", maxWidth: 740, marginLeft: "auto", marginRight: "auto", boxSizing: "border-box", borderTop: "none", paddingTop: 4 } : {}) }}>
              <button
                className={`gs-attach${attachMenu ? " gs-attachmenu-open" : ""}`}
                style={{
                  ...s.attachBtn,
                  ...(firstOpen && messages.length === 0 && !attach
                    ? { animation: "gs-attachhint 1.7s ease-in-out infinite" }
                    : {}),
                }}
                onClick={() => { haptics.selection(); setAttachMenu((v) => !v); }}
                aria-label="Attach a photo or document"
                title="Attach a photo or document"
              >📎</button>
              <textarea
                ref={inputRef}
                style={s.textarea}
                className="gs-input"
                rows={1}
                placeholder={attach ? `Ask about ${attach.type === "img" ? (attach.photos.length > 1 ? `these ${attach.photos.length} photos` : "this photo") : attach.name}…` : messages.length === 0 ? "Ask Scholar anything — or “teach me …”" : "Ask a follow-up…"}
                value={input}
                onChange={(e) => {
                  setInput(e.target.value);
                  e.target.style.height = "auto";
                  e.target.style.height = `${Math.min(e.target.scrollHeight, 120)}px`;
                }}
                onPaste={(e) => {
                  // Screenshots paste straight in — students capture past
                  // questions constantly. Only intercept when an image is
                  // actually on the clipboard; text paste is untouched.
                  const items = [...(e.clipboardData?.items || [])].filter((it) => it.type.startsWith("image/"));
                  if (!items.length) return;
                  e.preventDefault();
                  const files = items.map((it) => it.getAsFile()).filter(Boolean);
                  if (files.length) addPhotos(files);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    handleSubmit(input);
                  }
                }}
                onFocus={() => { setTyping(true); lastActiveRef.current = Date.now(); setSleepy(false); }}
                onBlur={() => setTyping(false)}
                aria-label="Chat message"
              />
              <button
                className="gs-send"
                style={{ ...s.sendBtn, opacity: loading || input.trim() || attach ? 1 : 0.4 }}
                onClick={() => (loading ? stopStream() : handleSubmit(input))}
                disabled={!loading && !input.trim() && !attach}
                aria-label={loading ? "Stop generating" : "Send message"}
              >
                {loading ? "■" : "↑"}
              </button>
            </div>

            {attachMenu && (
              <>
                <div
                  style={{ position: "absolute", inset: 0, zIndex: 5 }}
                  onClick={() => setAttachMenu(false)}
                  aria-hidden="true"
                />
                <div style={s.attachMenu} role="menu" aria-label="Attach to chat">
                  {[
                    { icon: "📷", label: "Take a photo", sub: "Notes, textbook, problem", ref: camRef },
                    { icon: "🖼️", label: "Photo library", sub: "Pick several — up to 4", ref: imgRef },
                    { icon: "📄", label: "Document", sub: "PDF, Word, slides, notes", ref: docRef },
                  ].map((o) => (
                    <button key={o.label} className="gs-attachopt" style={s.attachOpt} onClick={() => o.ref.current?.click()}>
                      <span style={s.attachOptIcon}>{o.icon}</span>
                      <span style={{ flex: 1 }}>
                        <span style={{ display: "block", fontSize: 13, fontWeight: 700 }}>{o.label}</span>
                        <span style={{ display: "block", fontSize: 10.5, color: "var(--app-dim)" }}>{o.sub}</span>
                      </span>
                      <span style={{ color: "var(--app-faint)", fontSize: 14 }}>›</span>
                    </button>
                  ))}
                  <div style={{ fontSize: 10, color: "var(--app-faint)", padding: "4px 12px 8px", lineHeight: 1.4 }}>
                    Snap your notes or a past question — add up to {MAX_PHOTOS} photos (or paste a screenshot) and Scholar reads them together.
                  </div>
                </div>
              </>
            )}
              </>
            )}

            <input ref={camRef} type="file" accept="image/*" capture="environment" style={{ display: "none" }}
              onChange={(e) => { pickFile(e.target.files?.[0], "img"); e.target.value = ""; }} />
            <input ref={imgRef} type="file" accept="image/*" multiple style={{ display: "none" }}
              onChange={(e) => { addPhotos(e.target.files); e.target.value = ""; }} />
            <input ref={docRef} type="file" accept=".pdf,.docx,.txt,.md,.pptx,image/*" style={{ display: "none" }}
              onChange={(e) => { pickFile(e.target.files?.[0], "doc"); e.target.value = ""; }} />
          </div>
        </>
      )}
    </>,
    document.body
  );
}
