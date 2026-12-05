import { useCallback, useEffect, useRef, useState } from "react";
import { getWsUrl, refreshTicket } from "./liveQuizApi";
import { sounds } from "./sounds";
import { toast } from "../../components/Toast.jsx";
import { openPremium, PREMIUM_HEADLINES } from "../../lib/premium.js";

const PING_MS = 20000;
const RECONNECT_DELAY_MS = 1500;
const MAX_RECONNECTS = 8;

// Post-session question review: the socket already broadcasts every question
// + reveal live, so the client keeps a per-index deck CompleteView can replay
// — the server wipes per-round answers, it never sees this again.
const deckFromQuestion = (deck, msg) => {
  const next = deck.slice();
  next[msg.index] = { ...(next[msg.index] || {}), question: msg.question, options: msg.options };
  return next;
};
const deckFromReveal = (deck, msg, myId) => {
  const next = deck.slice();
  const mine = msg.picks?.[myId] || null;
  const dist = { A: 0, B: 0, C: 0, D: 0 };
  let answeredCount = 0;
  for (const p of Object.values(msg.picks || {})) {
    if (dist[p.option] != null) { dist[p.option]++; answeredCount++; }
  }
  next[msg.index] = {
    ...(next[msg.index] || {}),
    correct: msg.correct,
    explanation: msg.explanation || "",
    myPick: mine?.option || null,
    myCorrect: mine?.correct ?? null,
    myConfidence: mine?.confidence || null,
    answered: !!mine,
    dist,
    answeredCount,
  };
  return next;
};

const initialState = {
  phase: "connecting", // connecting | lobby | transition | question | reveal | teachback | complete | ended | error
  roomId: null,
  code: null,
  title: "",
  isHost: false,
  mySpectator: false,
  myWaitlisted: false,
  hostPremium: false,
  presenterMode: false,
  settings: { timePerQuestion: 30, numQuestions: 5, revealSeconds: 10 },
  maxQuestions: 20,
  maxParticipants: 50,
  poolSize: 0,
  participants: [],
  question: null,
  reveal: null,
  ready: { ready: [], needed: [] },
  readyDeadline: null, // server-time ms when the reveal auto-advances
  teachBack: null,
  poll: null,
  chat: [],
  unread: 0,
  groupStreak: 0,
  talkedThrough: 0,
  complete: null,
  reviewDeck: [], // [index] → {question, options, correct, explanation, myPick, myCorrect, myConfidence, answered, dist, answeredCount}
  battle: null, // group-vs-group mode: {id, mode, myTeam, a:{id,name,lineup}, b:{...}, scores:{a,b}}
  nextIndex: 0,
  endReason: null,
  micOpen: false,
  hostTally: null, // presenting host only: {tally:{A..D}, locked, total}
  paused: false,
  pausedRemainingMs: null,
  error: null,
  serverOffset: 0, // serverNow - clientNow, for deadline countdowns
};

export function useLiveQuiz(roomId, initialTicket, { onReaction, onChat, myId } = {}) {
  const [state, setState] = useState({ ...initialState, roomId });
  const stateRef = useRef(state);
  const wsRef = useRef(null);
  const ticketRef = useRef(initialTicket);
  const reconnectsRef = useRef(0);
  const pingRef = useRef(null);
  const closedRef = useRef(false);
  const connectRef = useRef(null);
  const myIdRef = useRef(myId);
  const callbacksRef = useRef({ onReaction, onChat });

  useEffect(() => {
    stateRef.current = state;
  }, [state]);
  useEffect(() => {
    callbacksRef.current = { onReaction, onChat };
  }, [onReaction, onChat]);

  const patch = useCallback((p) => setState((s) => ({ ...s, ...p })), []);

  const send = useCallback((msg) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }, []);

  const handleEvent = useCallback((msg) => {
    switch (msg.type) {
      case "room_state": {
        const offset = msg.serverNow ? msg.serverNow - Date.now() : 0;
        setState((s) => {
          // Seed the review deck from a mid-game snapshot — a reconnect or
          // late join only sees the current round; earlier ones are gone.
          let deck = s.reviewDeck;
          if (msg.question?.index != null) deck = deckFromQuestion(deck, msg.question);
          if (msg.reveal?.index != null) deck = deckFromReveal(deck, msg.reveal, myIdRef.current);
          return {
          ...s,
          reviewDeck: deck,
          phase: msg.phase,
          roomId: msg.roomId,
          code: msg.code,
          title: msg.title,
          isHost: msg.isHost,
          mySpectator: !!msg.mySpectator,
          myWaitlisted: !!msg.myWaitlisted,
          hostPremium: !!msg.hostPremium,
          presenterMode: !!msg.presenterMode,
          settings: msg.settings,
          maxQuestions: msg.maxQuestions,
          poolSize: msg.poolSize,
          maxParticipants: msg.maxParticipants || s.maxParticipants,
          participants: msg.participants,
          talkedThrough: msg.talkedThrough,
          groupStreak: msg.groupStreak,
          chat: msg.chatLog || [],
          question: msg.question || null,
          reveal: msg.reveal || null,
          ready: msg.ready || s.ready,
          readyDeadline: msg.readyDeadline || null,
          teachBack: msg.teachBack || null,
          complete: msg.complete || null,
          battle: msg.battle || null,
          micOpen: !!msg.micOpen,
          poll: null,
          hostTally: null,
          paused: false,
          serverOffset: offset,
          };
        });
        break;
      }
      case "lobby_state":
        patch({ participants: msg.participants, ...(msg.settings ? { settings: msg.settings } : {}) });
        break;
      case "player_joined":
      case "player_left":
        patch({ participants: msg.participants });
        break;
      case "host_changed":
        setState((s) => ({
          ...s,
          participants: s.participants.map((p) => ({ ...p, isHost: p.userId === msg.hostId })),
          isHost: msg.hostId === myIdRef.current,
        }));
        break;
      case "mic_mode":
        patch({ micOpen: !!msg.open });
        break;
      case "presenter_mode":
        patch({ presenterMode: !!msg.on });
        break;
      case "host_tally":
        patch({ hostTally: { tally: msg.tally, locked: msg.locked, total: msg.total } });
        break;
      case "question_paused":
        patch({ paused: true, pausedRemainingMs: msg.remainingMs });
        break;
      case "question_resumed":
        setState((s) => s.question
          ? { ...s, paused: false, pausedRemainingMs: null, question: { ...s.question, deadline: msg.deadline } }
          : { ...s, paused: false, pausedRemainingMs: null });
        break;
      case "spectator_denied":
        patch({ error: msg.reason });
        break;
      case "premium_required":
        toast.warning(PREMIUM_HEADLINES[msg.feature] || "That's a Premium host feature");
        openPremium(msg.feature);
        break;
      case "notice":
        // Lightweight server nudge (e.g. duel host trying to start solo).
        if (msg.text) toast.info(msg.text);
        break;
      case "phase":
        if (msg.phase === "transition") {
          patch({
            phase: "transition", nextIndex: msg.nextIndex, reveal: null,
            ready: { ready: [], needed: [] }, readyDeadline: null, teachBack: null, poll: null,
            ...(msg.nextIndex === 0 ? { reviewDeck: [] } : {}), // rematch starts a fresh deck
          });
        }
        break;
      case "question":
        setState((s) => ({
          ...s,
          phase: "question", question: msg, reveal: null, poll: null, teachBack: null,
          ready: { ready: [], needed: [] }, readyDeadline: null,
          reviewDeck: deckFromQuestion(s.reviewDeck, msg),
        }));
        break;
      case "lock_update":
        setState((s) => s.question
          ? { ...s, question: { ...s.question, lockedCount: msg.locked, totalCount: msg.total, lockedIds: msg.ids || s.question.lockedIds } }
          : s);
        break;
      case "reveal":
        sounds.reveal();
        // Carry points onto participants so avatar score badges persist
        // through the next question phase (reveal is nulled between rounds).
        setState((s) => ({
          ...s,
          phase: "reveal",
          reveal: msg,
          talkedThrough: (msg.index ?? 0) + 1,
          groupStreak: msg.groupStreak,
          reviewDeck: deckFromReveal(s.reviewDeck, msg, myIdRef.current),
          participants: msg.points
            ? s.participants.map((p) => msg.points[p.userId] != null ? { ...p, points: msg.points[p.userId] } : p)
            : s.participants,
          battle: s.battle && msg.teams ? { ...s.battle, scores: msg.teams } : s.battle,
        }));
        break;
      case "teachback_prompt":
        patch({ phase: "teachback", teachBack: { teacherId: msg.teacherId, teacherName: msg.teacherName, text: null } });
        break;
      case "teachback":
        sounds.teach();
        setState((s) => ({ ...s, phase: "reveal", teachBack: { ...(s.teachBack || {}), teacherId: msg.userId, teacherName: msg.name, text: msg.text, xpBonus: msg.xpBonus } }));
        break;
      case "teachback_skipped":
        setState((s) => ({ ...s, phase: "reveal", teachBack: { ...(s.teachBack || {}), teacherId: msg.userId, skipped: true } }));
        break;
      case "ready_update":
        patch({ ready: { ready: msg.ready, needed: msg.needed }, ...(msg.deadline ? { readyDeadline: msg.deadline } : {}) });
        break;
      case "poll":
        setState((s) => ({
          ...s,
          poll: { votes: msg.votes, basedOn: msg.basedOn },
          question: s.question ? { ...s.question, lifelineUsed: true } : s.question,
        }));
        break;
      case "lifeline_denied":
        patch({ poll: { denied: msg.reason } });
        break;
      case "wager_ack":
        setState((s) => s.question ? { ...s, question: { ...s.question, wagerActive: msg.accepted } } : s);
        break;
      case "chat":
        setState((s) => ({ ...s, chat: [...s.chat, msg] }));
        callbacksRef.current.onChat?.(msg);
        break;
      case "reaction":
        callbacksRef.current.onReaction?.(msg);
        break;
      case "complete":
        sounds.victory();
        patch({ phase: "complete", complete: msg });
        break;
      case "session_ended":
        patch({ phase: "ended", endReason: msg.reason });
        break;
      case "pong":
        break;
      default:
        break;
    }
  }, [patch]);

  const connect = useCallback(async () => {
    if (closedRef.current) return;
    let ticket = ticketRef.current;
    if (reconnectsRef.current > 0) {
      try {
        const t = await refreshTicket(roomId);
        ticket = t.ticket;
      } catch {
        // keep trying with whatever we have
      }
    }
    const ws = new WebSocket(getWsUrl(roomId, ticket));
    wsRef.current = ws;

    ws.onopen = () => {
      reconnectsRef.current = 0;
      pingRef.current = setInterval(() => {
        send({ type: "ping", t: Date.now() });
      }, PING_MS);
    };
    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      handleEvent(msg);
    };
    ws.onclose = () => {
      clearInterval(pingRef.current);
      if (closedRef.current) return;
      if (["ended", "error", "complete"].includes(stateRef.current.phase)) return;
      if (reconnectsRef.current < MAX_RECONNECTS) {
        reconnectsRef.current++;
        setTimeout(() => connectRef.current?.(), RECONNECT_DELAY_MS * reconnectsRef.current);
      } else {
        patch({ phase: "error", error: "Lost connection to the session" });
      }
    };
    ws.onerror = () => {};
  }, [roomId, send, handleEvent, patch]);

  useEffect(() => {
    connectRef.current = connect;
  }, [connect]);

  useEffect(() => {
    closedRef.current = false;
    connect();
    return () => {
      closedRef.current = true;
      clearInterval(pingRef.current);
      try { wsRef.current?.close(); } catch {}
    };
  }, [connect]);

  // Timer tick for countdown UIs — derived from question deadline
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (state.phase !== "question" && state.phase !== "teachback" && state.phase !== "reveal") return;
    const iv = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(iv);
  }, [state.phase]);

  const timeLeft = state.paused
    ? Math.max(0, Math.ceil((state.pausedRemainingMs ?? 0) / 1000))
    : state.question?.deadline
      ? Math.max(0, Math.ceil((state.question.deadline - (now + state.serverOffset)) / 1000))
      : null;

  const revealLeftMs = state.phase === "reveal" && state.readyDeadline
    ? Math.max(0, state.readyDeadline - (now + state.serverOffset))
    : null;

  const setUnread = useCallback((n) => setState((s) => ({ ...s, unread: typeof n === "function" ? n(s.unread) : n })), []);

  // Manual reconnect from the error screen — resets the attempt budget and
  // tries again immediately (bad networks shouldn't dead-end a session).
  const retry = useCallback(() => {
    reconnectsRef.current = 0;
    setState((s) => ({ ...s, phase: "connecting", error: null }));
    connectRef.current?.();
  }, []);

  return {
    ...state,
    timeLeft,
    revealLeftMs,
    setUnread,
    retry,
    actions: {
      lobbyReady: (ready) => send({ type: "lobby_ready", ready }),
      updateSettings: (timePerQuestion, numQuestions, revealSeconds) => {
        // Optimistic — the lobby_state broadcast confirms/corrects (server clamps).
        const rv = revealSeconds ?? stateRef.current.settings.revealSeconds ?? 10;
        setState((s) => ({ ...s, settings: { ...s.settings, timePerQuestion, numQuestions, revealSeconds: rv } }));
        send({ type: "settings", timePerQuestion, numQuestions, revealSeconds: rv });
      },
      setPresenter: (on) => {
        patch({ presenterMode: !!on });
        send({ type: "presenter", on: !!on });
      },
      spectatorJoin: () => send({ type: "spectator_join" }),
      forceAdvance: () => send({ type: "force_advance" }),
      pause: () => send({ type: "pause" }),
      resume: () => send({ type: "resume" }),
      start: () => send({ type: "start" }),
      answer: (option, confidence) => {
        send({ type: "answer", option, confidence });
        setState((s) => s.question ? { ...s, question: { ...s.question, answered: { option, confidence } } } : s);
      },
      wager: (accept) => send({ type: "wager", accept }),
      useLifeline: () => send({ type: "use_lifeline" }),
      submitTeachBack: (text) => send({ type: "teachback", text }),
      readyNext: () => send({ type: "ready_next" }),
      sendChat: (text) => send({ type: "chat", text }),
      react: (emoji) => send({ type: "reaction", emoji }),
      clearPoll: () => patch({ poll: null }),
      forceReveal: () => send({ type: "force_reveal" }),
      kick: (userId) => send({ type: "kick", userId }),
      transferHost: (userId) => send({ type: "transfer_host", userId }),
      setMicMode: (open) => send({ type: "mic_mode", open }),
      backToLobby: () => send({ type: "back_to_lobby" }),
      nudgeRematch: () => send({ type: "rematch_nudge" }),
      leave: () => send({ type: "leave" }),
      end: () => send({ type: "end" }),
    },
  };
}
