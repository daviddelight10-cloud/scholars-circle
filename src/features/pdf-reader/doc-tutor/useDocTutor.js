// Doc Tutor state — course lifecycle (start/poll as chapters land), audio
// playback per chapter (hosted mp3 + device-voice fallback), completion XP.
import { useRef, useState, useCallback, useEffect } from "react";
import { startCourse, getCourse, listenChapter, getChapterAudio, logCourseEvent } from "./docTutorApi.js";
import { SpeechEngine, chunkNarration, speechSupported } from "../page-tutor/speech.js";
import { stripStageDirections } from "../page-tutor/lessonUtils.js";
import { openPremium } from "../../../lib/premium.js";

const POLL_MS = 3000;
const SPEECH_FLAG = speechSupported() ? "always" : false;
const SPEEDS = [1, 1.25, 1.5, 1.75, 2];

export function useDocTutor({ resourceId, onXp } = {}) {
  const [course, setCourse] = useState(null);   // full course payload { courseId, status, chapters[] }
  const [status, setStatus] = useState("idle"); // idle | starting | ready | error | premium | scanned
  const [error, setError] = useState("");
  const [activeChapter, setActiveChapter] = useState(null); // idx of open chapter
  const [audioSections, setAudioSections] = useState([]);
  const [player, setPlayer] = useState({ idx: -1, playing: false, time: 0, dur: 0, speed: 1, mode: null, chunk: 0, chunks: 0 });
  const [completed, setCompleted] = useState(new Set());    // chapter idxs completed this session/server-confirmed
  const pollRef = useRef(null);
  const audioPollRef = useRef(null);
  const elRef = useRef(null);
  const speechRef = useRef(null);
  const courseRef = useRef(course);
  const audioSectionsRef = useRef(audioSections);
  const playerRef = useRef(player);
  useEffect(() => { courseRef.current = course; }, [course]);
  useEffect(() => { audioSectionsRef.current = audioSections; }, [audioSections]);
  useEffect(() => { playerRef.current = player; }, [player]);

  const stopPolling = useCallback(() => {
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
  }, []);
  const stopAudioPolling = useCallback(() => {
    if (audioPollRef.current) { clearInterval(audioPollRef.current); audioPollRef.current = null; }
  }, []);

  // Adopt a course payload; keep polling while any chapter is mid-generation.
  const adopt = useCallback((data) => {
    setCourse(data);
    setStatus("ready");
    const unsettled = (data.chapters || []).some((c) => c.status === "pending" || c.status === "generating");
    stopPolling();
    if (unsettled && data.courseId) {
      pollRef.current = setInterval(async () => {
        try {
          const fresh = await getCourse(data.courseId);
          adopt(fresh);
        } catch {}
      }, POLL_MS);
    }
  }, [stopPolling]);

  // Start or resume the course for this document.
  const start = useCallback(async () => {
    if (!resourceId) return;
    setStatus("starting");
    setError("");
    try {
      const data = await startCourse(resourceId);
      adopt(data);
    } catch (err) {
      if (err.code === "premium_required") {
        setStatus("premium");
        openPremium?.("Doc Tutor");
      } else if (err.code === "scanned_document") {
        setStatus("scanned");
      } else {
        setStatus("error");
      }
      setError(err.message || "Could not start the course");
    }
  }, [resourceId, adopt]);

  // ── Audio ──────────────────────────────────────────────────────────────
  const refreshAudio = useCallback(async (chapterId) => {
    try {
      const data = await getChapterAudio(chapterId);
      setAudioSections(data.sections || []);
      setCourse((c) => c ? {
        ...c,
        chapters: c.chapters.map((ch) => ch.id === chapterId ? { ...ch, audioStatus: data.audioStatus } : ch),
      } : c);
      return data.audioStatus;
    } catch { return null; }
  }, []);

  const startAudioPolling = useCallback((chapterId) => {
    stopAudioPolling();
    audioPollRef.current = setInterval(async () => {
      const st = await refreshAudio(chapterId);
      if (st && st !== "pending" && st !== "partial") stopAudioPolling();
    }, POLL_MS);
  }, [refreshAudio, stopAudioPolling]);

  // Tap "listen" — premium generation trigger, then poll as sections land.
  const listen = useCallback(async (chapter) => {
    try {
      await listenChapter(chapter.id);
      setCourse((c) => c ? {
        ...c,
        chapters: c.chapters.map((x) => x.id === chapter.id ? { ...x, audioStatus: "pending" } : x),
      } : c);
      startAudioPolling(chapter.id);
    } catch (err) {
      if (err.code === "premium_required") openPremium?.("Doc Tutor audio");
      setError(err.message || "Could not start audio");
    }
  }, [startAudioPolling]);

  // Split into two effects with primitive deps — depending on the whole
  // `course` object would re-run on every poll and kill playback mid-chapter.
  const activeChId = activeChapter != null && course ? course.chapters[activeChapter]?.id : null;
  const activeChAudio = activeChapter != null && course ? course.chapters[activeChapter]?.audioStatus : null;

  // Stop playback only when the chapter itself actually changes.
  useEffect(() => {
    if (elRef.current) { elRef.current.pause(); elRef.current.src = ""; }
    speechRef.current?.cancel();
    setPlayer((p) => ({ ...p, idx: -1, playing: false, mode: null }));
  }, [activeChId]);

  // Load whatever audio exists when a chapter opens (another student may
  // have generated it — playback is free once cached).
  useEffect(() => {
    if (activeChapter == null || !activeChId) return;
    const ch = courseRef.current?.chapters?.[activeChapter];
    if (!ch) return;
    if (ch.audioStatus === "ready" || ch.audioStatus === "partial") {
      refreshAudio(ch.id);
    } else if (ch.audioStatus === "pending") {
      refreshAudio(ch.id);
      startAudioPolling(ch.id);
    } else {
      setAudioSections([]);
    }
  }, [activeChapter, activeChId, activeChAudio, refreshAudio, startAudioPolling]);

  const playableList = useCallback(() => {
    if (activeChapter == null || !courseRef.current) return [];
    const ch = courseRef.current.chapters[activeChapter];
    const sections = ch?.content?.sections || [];
    const audioMap = new Map(audioSectionsRef.current.map((a) => [a.sectionId, a]));
    return sections.map((s, i) => {
      const audio = audioMap.get(s.id);
      const hasFile = audio?.status === "ready" && audio.url;
      const narration = stripStageDirections(String(s?.narration || "").trim() || String(s?.explanation || "").trim());
      const playable = !!hasFile || (SPEECH_FLAG && !!narration);
      return { index: i, sectionId: s.id, heading: s.heading, playable, mode: hasFile ? "file" : "speech", audio: hasFile ? audio : null, section: s };
    });
  }, [activeChapter]);

  const ensureSpeech = useCallback(() => {
    if (!speechRef.current) speechRef.current = new SpeechEngine();
    return speechRef.current;
  }, []);

  const advance = useCallback((fromIdx) => {
    const list = playableList();
    const next = list.findIndex((s, i) => i > fromIdx && s.playable);
    if (next >= 0) {
      playIdxRef.current?.(next);
      return;
    }
    setPlayer((p) => ({ ...p, playing: false }));
    const c = courseRef.current;
    if (c?.courseId && activeChapter != null) logCourseEvent(c.courseId, "audio_finish", activeChapter);
  }, [playableList, activeChapter]);

  const ensureEl = useCallback(() => {
    if (!elRef.current) {
      elRef.current = new Audio();
      elRef.current.preload = "auto";
      elRef.current.addEventListener("timeupdate", () => {
        setPlayer((p) => (p.mode === "file" ? { ...p, time: elRef.current.currentTime, dur: elRef.current.duration || 0 } : p));
      });
      elRef.current.addEventListener("ended", () => advance(lastIdxRef.current));
      elRef.current.addEventListener("pause", () => setPlayer((p) => (p.mode === "file" ? { ...p, playing: false } : p)));
      elRef.current.addEventListener("play", () => setPlayer((p) => ({ ...p, playing: true })));
    }
    return elRef.current;
  }, [advance]);

  const lastIdxRef = useRef(-1);

  const playIdx = useCallback((idx) => {
    const list = playableList();
    const item = list[idx];
    if (!item?.playable) return;
    lastIdxRef.current = idx;
    if (item.mode === "speech") {
      elRef.current?.pause();
      const text = stripStageDirections(String(item.section?.narration || "").trim() || String(item.section?.explanation || "").trim());
      const chunks = chunkNarration(text);
      if (!chunks.length) return;
      const engine = ensureSpeech();
      engine.start(chunks, {
        rate: playerRef.current.speed,
        onChunk: (i, count) => setPlayer((p) => ({ ...p, chunk: i, chunks: count, time: i, dur: count })),
        onEnd: () => advance(idx),
      });
      setPlayer((p) => ({ ...p, idx, playing: true, mode: "speech", chunk: 0, chunks: chunks.length, time: 0, dur: chunks.length }));
      return;
    }
    speechRef.current?.cancel();
    const el = ensureEl();
    el.src = item.audio.url;
    el.playbackRate = playerRef.current.speed;
    el.play().catch(() => {});
    setPlayer((p) => ({ ...p, idx, playing: true, mode: "file" }));
  }, [playableList, ensureEl, ensureSpeech, advance]);

  const playIdxRef = useRef(playIdx);
  useEffect(() => { playIdxRef.current = playIdx; }, [playIdx]);

  const playSection = useCallback((idx) => {
    if (player.idx === idx && player.playing) {
      if (player.mode === "speech") speechRef.current?.pause();
      else elRef.current?.pause();
      setPlayer((p) => ({ ...p, playing: false }));
      return;
    }
    playIdx(idx);
  }, [player.idx, player.playing, player.mode, playIdx]);

  const playAll = useCallback(() => {
    const list = playableList();
    const first = list.findIndex((s) => s.playable);
    if (first < 0) return false;
    playIdx(first);
    return true;
  }, [playableList, playIdx]);

  const toggle = useCallback(() => {
    if (player.idx < 0) { playAll(); return; }
    if (player.mode === "speech") {
      const engine = speechRef.current;
      if (!engine) return;
      if (player.playing) { engine.pause(); setPlayer((p) => ({ ...p, playing: false })); }
      else { engine.resume(); setPlayer((p) => ({ ...p, playing: true })); }
      return;
    }
    const el = elRef.current;
    if (!el) { playAll(); return; }
    if (player.playing) el.pause(); else el.play().catch(() => {});
  }, [player.idx, player.playing, player.mode, playAll]);

  const cycleSpeed = useCallback(() => {
    setPlayer((p) => {
      const next = SPEEDS[(SPEEDS.indexOf(p.speed) + 1) % SPEEDS.length];
      if (elRef.current) elRef.current.playbackRate = next;
      speechRef.current?.setRate(next);
      return { ...p, speed: next };
    });
  }, []);

  const seekBy = useCallback((delta) => {
    if (player.mode === "speech") { speechRef.current?.skipBy(delta > 0 ? 2 : -2); return; }
    const el = elRef.current;
    if (!el) return;
    el.currentTime = Math.max(0, Math.min((el.duration || 0), el.currentTime + delta));
  }, [player.mode]);

  // ── Completion ─────────────────────────────────────────────────────────
  const completeChapter = useCallback(async (chapterIdx) => {
    const c = courseRef.current;
    if (!c?.courseId) return 0;
    const d = await logCourseEvent(c.courseId, "chapter_complete", chapterIdx);
    const xp = d?.xpAwarded || 0;
    if (xp > 0) onXp?.(xp);
    setCompleted((s) => new Set([...s, chapterIdx]));
    // Course complete when every unlocked ready chapter is done.
    const doneCount = c.chapters.filter((ch) => completed.has(ch.idx) || ch.idx === chapterIdx).length;
    const totalUnlockable = c.chapters.length;
    if (doneCount >= totalUnlockable && totalUnlockable > 0) {
      const cd = await logCourseEvent(c.courseId, "course_complete");
      if (cd?.xpAwarded) onXp?.(cd.xpAwarded);
      return xp + (cd?.xpAwarded || 0);
    }
    return xp;
  }, [completed, onXp]);

  useEffect(() => () => {
    stopPolling();
    stopAudioPolling();
    if (elRef.current) { elRef.current.pause(); elRef.current.src = ""; }
    speechRef.current?.cancel();
  }, [stopPolling, stopAudioPolling]);

  // Reset when the document changes.
  useEffect(() => {
    stopPolling();
    setCourse(null);
    setStatus("idle");
    setError("");
    setActiveChapter(null);
    setCompleted(new Set());
    setAudioSections([]);
  }, [resourceId, stopPolling]);

  return {
    course, status, error, setError,
    activeChapter, setActiveChapter,
    audioSections, player, completed,
    start, listen, playSection, playAll, toggle, seekBy, cycleSpeed,
    completeChapter, speechSupported: SPEECH_FLAG !== false,
  };
}
