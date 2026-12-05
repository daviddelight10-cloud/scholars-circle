import { useEffect, useRef, useState } from "react";
import { IconCheck, IconClock, IconCopy, IconCrown, IconList, IconShare, IconSpinner, IconUserMinus, IconUsers, IconWhatsApp } from "../icons.jsx";
import { messagesApi } from "../../messages/messagesApi.js";
import AvatarMark from "../../../components/AvatarMark.jsx";
import PremiumLock from "../../../components/PremiumLock.jsx";
import { openPremium } from "../../../lib/premium.js";
import { ConfirmSheet } from "../Sheets.jsx";

const TIMES = [15, 20, 30, 45, 60];
const REVEALS = [5, 10, 20, 30];
const FREE_QUESTIONS = 10;  // free hosts run up to 10 questions
const HOLD_DELAY_MS = 350;   // pause before press-and-hold starts repeating
const HOLD_REPEAT_MS = 120;  // repeat cadence while held
const SEND_THROTTLE_MS = 250; // coalesce WS sends — stays under the server rate limit

function buzz(ms) {
  try { navigator.vibrate?.(ms); } catch {}
}

export default function LobbyView({ room, myId, actions }) {
  const { code, title, isHost, settings, participants, battle } = room;
  const [copied, setCopied] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [peerQ, setPeerQ] = useState("");
  const [peers, setPeers] = useState(null);
  const [sentTo, setSentTo] = useState(null);

  // Question-count stepper — optimistic local value + press-and-hold repeat.
  // Sends are throttled to one absolute value per 250ms (the server rate limit
  // drops bursts); the lobby_state broadcast confirms and clears the override.
  const [localNumQ, setLocalNumQ] = useState(null);
  const numQRef = useRef(settings.numQuestions);
  const lastTapRef = useRef(0);
  const holdTimerRef = useRef(null);
  const sendTimerRef = useRef(null);
  const pendingNRef = useRef(null);
  const settingsRef = useRef(settings);
  // A free host runs the default format — only the question count is theirs
  // to trim (≤10). Everything else is locked behind Premium host controls.
  const hostIsFree = isHost && !room.hostPremium && !battle;
  const maxQ = hostIsFree ? Math.min(room.maxQuestions || FREE_QUESTIONS, FREE_QUESTIONS) : (room.maxQuestions || 20);
  const displayNumQ = localNumQ ?? settings.numQuestions;

  // Keep refs synced post-render (event handlers read these, never render).
  useEffect(() => {
    settingsRef.current = settings;
    numQRef.current = displayNumQ;
  });

  // When the server catches up (or settings change elsewhere), drop the override.
  useEffect(() => {
    if (!holdTimerRef.current && !sendTimerRef.current) setLocalNumQ(null);
  }, [settings.numQuestions]);

  useEffect(() => () => {
    clearTimeout(holdTimerRef.current);
    clearInterval(holdTimerRef.current);
    clearTimeout(sendTimerRef.current);
  }, []);

  const flushSettings = () => {
    sendTimerRef.current = null;
    const n = pendingNRef.current;
    pendingNRef.current = null;
    if (n != null) actions.updateSettings(settingsRef.current.timePerQuestion, n);
  };

  const stepQuestions = (delta) => {
    const next = Math.min(Math.max(numQRef.current + delta, 1), maxQ);
    if (next === numQRef.current) return;
    numQRef.current = next;
    lastTapRef.current = Date.now();
    setLocalNumQ(next);
    buzz(8);
    pendingNRef.current = next;
    if (!sendTimerRef.current) sendTimerRef.current = setTimeout(flushSettings, SEND_THROTTLE_MS);
  };

  const startHold = (e, delta) => {
    e.preventDefault();
    stepQuestions(delta);
    holdTimerRef.current = setTimeout(() => {
      holdTimerRef.current = setInterval(() => stepQuestions(delta), HOLD_REPEAT_MS);
    }, HOLD_DELAY_MS);
  };

  const stopHold = () => {
    if (!holdTimerRef.current) return;
    clearTimeout(holdTimerRef.current);
    clearInterval(holdTimerRef.current);
    holdTimerRef.current = null;
    if (sendTimerRef.current) { clearTimeout(sendTimerRef.current); flushSettings(); }
  };

  // Keyboard fallback — Enter/Space fires click without pointerdown.
  const clickStep = (delta) => {
    if (Date.now() - lastTapRef.current > 400) stepQuestions(delta);
  };

  const me = participants.find((p) => p.userId === myId);
  const hostOffline = participants.find((p) => p.isHost)?.connected === false;
  const seatedCount = participants.filter((p) => !p.spectator).length;
  const spectatorCount = participants.filter((p) => p.spectator).length;
  const waitingCount = participants.filter((p) => p.waitlisted).length;
  const roomCap = room.maxParticipants || 50;
  const hasSpectators = spectatorCount > 0;
  const inviteUrl = `${window.location.origin}/live/${code}`;
  const inviteText = `Join my live quiz on Scholar's Circle — "${title}" ⚡\n${inviteUrl}`;
  const allReady = participants.every((p) => p.lobbyReady);

  const copyInvite = async () => {
    try {
      await navigator.clipboard.writeText(inviteUrl);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = inviteUrl;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const shareNative = async () => {
    try {
      if (navigator.share) {
        await navigator.share({ title: "Live Quiz invite", text: inviteText });
      } else {
        copyInvite();
      }
    } catch { /* cancelled */ }
  };

  const shareWhatsApp = () => {
    window.open(`https://wa.me/?text=${encodeURIComponent(inviteText)}`, "_blank");
  };

  // Peer search for in-app friend invites
  useEffect(() => {
    if (!inviteOpen) return;
    const t = setTimeout(() => {
      messagesApi.searchPeers({ q: peerQ }).then(setPeers).catch(() => setPeers([]));
    }, 250);
    return () => clearTimeout(t);
  }, [peerQ, inviteOpen]);

  const inviteFriend = async (p) => {
    try {
      await messagesApi.send({ toUserId: p.id, content: inviteText });
      setSentTo(p.id);
      setTimeout(() => setSentTo(null), 2000);
    } catch { /* best-effort */ }
  };

  const [kickTarget, setKickTarget] = useState(null);
  const kick = (p) => setKickTarget(p);

  return (
    <div className="lq-view">
      <p className="lq-label">{isHost ? "Set up your live session" : "Live session"}</p>
      <h2 className="lq-title">{title}</h2>
      <p className="lq-subtitle">
        {isHost
          ? "Share the invite link — everyone answers the same questions, at the same time."
          : "Everyone answers the same questions at the same time. Tap Ready Up and wait for the host to start."}
      </p>

      <div className="lq-section">
        <div className="lq-code-card">
          <div>
            <p className="lq-label" style={{ marginBottom: 4 }}>Room code</p>
            <div className="lq-code">{code}</div>
          </div>
          <button className="lq-icon-btn" onClick={copyInvite} aria-label="Copy invite link" style={{ width: 44, height: 44 }}>
            {copied ? <IconCheck size={18} style={{ color: "#3DD68C" }} /> : <IconCopy size={18} />}
          </button>
        </div>
        <div className="lq-invite-btns">
          <button className="lq-invite-btn share" onClick={shareNative}>
            <IconShare size={15} /> Share link
          </button>
          <button className="lq-invite-btn wa" onClick={shareWhatsApp}>
            <IconWhatsApp size={15} /> WhatsApp
          </button>
          <button className={`lq-invite-btn friends${inviteOpen ? " on" : ""}`} onClick={() => setInviteOpen(true)}>
            <IconUsers size={15} /> Invite friends
          </button>
        </div>
        {inviteOpen && (
          <div className="lq-sheet-backdrop" onClick={() => setInviteOpen(false)} role="dialog" aria-modal="true" aria-label="Invite friends">
          <div className="lq-sheet lq-board-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="lq-sheet-grab" />
            <p className="lq-sheet-title">Invite friends</p>
            <input
              className="lq-invite-search"
              placeholder="Search people…"
              value={peerQ}
              onChange={(e) => setPeerQ(e.target.value)}
              autoFocus
            />
            <div className="lq-invite-peers">
              {peers === null && <p className="lq-invite-empty">Loading…</p>}
              {peers?.length === 0 && <p className="lq-invite-empty">No one found{peerQ ? ` for "${peerQ}"` : ""}.</p>}
              {(peers || []).map((p) => (
                <button key={p.id} className="lq-peer-row" onClick={() => inviteFriend(p)} disabled={sentTo === p.id}>
                  <AvatarMark avatar={p.avatar} name={p.name} size={30} className="lq-peer-ava"
                    style={p.avatar ? { background: "unset" } : { background: "#3B82F6" }} />
                  <span className="lq-peer-name">{p.name}</span>
                  <span className="lq-peer-send">{sentTo === p.id ? "Sent ✓" : "Invite"}</span>
                </button>
              ))}
            </div>
            <button className="lq-btn-secondary" onClick={() => setInviteOpen(false)}>Done</button>
          </div>
          </div>
        )}
      </div>

      {isHost && !battle ? (
        <div className="lq-setup-grid">
          <div className="lq-section">
            <div className="lq-lock-row">
              <p className="lq-label">Time per question</p>
              {hostIsFree && <PremiumLock feature="host_controls" />}
            </div>
            <div className="lq-time-chips">
              {TIMES.map((t) => (
                <button
                  key={t}
                  className={`lq-time-chip${settings.timePerQuestion === t ? " selected" : ""}`}
                  disabled={hostIsFree}
                  onClick={() => actions.updateSettings(t, settings.numQuestions)}
                >
                  {t}s
                </button>
              ))}
            </div>
          </div>
          <div className="lq-section">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <p className="lq-label" style={{ marginBottom: 0 }}>Number of questions</p>
              <p style={{ fontSize: 11, color: "var(--app-dim)", margin: 0 }}>
                {hostIsFree ? `Max: ${maxQ} free` : `Max: ${room.maxQuestions || 20}`}
              </p>
            </div>
            <div className="lq-stepper">
              <button
                className="lq-step-btn"
                disabled={displayNumQ <= 1}
                onPointerDown={(e) => startHold(e, -1)}
                onPointerUp={stopHold}
                onPointerLeave={stopHold}
                onPointerCancel={stopHold}
                onContextMenu={(e) => e.preventDefault()}
                onClick={() => clickStep(-1)}
                aria-label="Fewer questions"
              >−</button>
              <span className="lq-step-value">{displayNumQ}</span>
              <button
                className="lq-step-btn"
                disabled={displayNumQ >= maxQ}
                onPointerDown={(e) => startHold(e, 1)}
                onPointerUp={stopHold}
                onPointerLeave={stopHold}
                onPointerCancel={stopHold}
                onContextMenu={(e) => e.preventDefault()}
                onClick={() => clickStep(1)}
                aria-label="More questions"
              >+</button>
            </div>
          </div>
          <div className="lq-section">
            <div className="lq-lock-row">
              <p className="lq-label">Time to review each answer</p>
              {hostIsFree && <PremiumLock feature="host_controls" />}
            </div>
            <div className="lq-time-chips">
              {REVEALS.map((t) => (
                <button
                  key={t}
                  className={`lq-time-chip${(settings.revealSeconds || 10) === t ? " selected" : ""}`}
                  disabled={hostIsFree}
                  onClick={() => actions.updateSettings(settings.timePerQuestion, settings.numQuestions, t)}
                >
                  {t}s
                </button>
              ))}
            </div>
            {hostIsFree && (
              <p className="lq-free-hint">Free rooms run 30s a question, up to {FREE_QUESTIONS} questions.</p>
            )}
          </div>
        </div>
      ) : (
        <div className="lq-section">
          <p className="lq-label">{battle ? "Agreed terms" : "Host settings"}</p>
          <div className="lq-settings-summary">
            <div className="lq-summary-item"><IconClock size={16} /> {settings.timePerQuestion} seconds per question</div>
            <div className="lq-summary-item"><IconList size={16} /> {settings.numQuestions} questions in total</div>
            <div className="lq-summary-item"><IconClock size={16} /> {settings.revealSeconds || 10}s to review each answer</div>
            {battle && <div className="lq-summary-item">⚔️ {battle.a?.name} vs {battle.b?.name}{battle.mode === "ranked" ? " · ranked" : ""}</div>}
          </div>
        </div>
      )}

      <div className="lq-section">
        <p className="lq-label"><IconUsers size={12} style={{ verticalAlign: "-2px" }} /> Participants ({seatedCount}/{roomCap}){hasSpectators ? ` · ${spectatorCount} watching` : ""}</p>
        {hostIsFree && (
          <p className="lq-free-hint">
            Room fills at {roomCap} · <button type="button" className="lq-link" onClick={() => openPremium("live_seats")}>Premium hosts seat 50</button>
          </p>
        )}
        {waitingCount > 0 && (
          <p className="lq-wait-banner" role="status">
            ⏳ {waitingCount} {waitingCount === 1 ? "person is" : "people are"} waiting for a seat
            {isHost && !room.hostPremium && <> — <button type="button" className="lq-link" onClick={() => openPremium("live_seats")}>go Premium to seat them</button></>}
          </p>
        )}
        {me?.waitlisted && (
          <p className="lq-wait-banner" role="status">
            ⏳ You're on the waitlist — you'll keep watching and get a seat when one frees up.
          </p>
        )}
        {hostOffline && (
          <p className="lq-host-offline" role="status">
            👑 Host is offline — waiting for them to reconnect. The session can't start without the host.
          </p>
        )}
        <div className={participants.length > 12 ? "lq-invite-scroll" : undefined}>
          <div className="lq-invite-grid">
          {participants.map((p) => {
            const ready = p.lobbyReady;
            return (
              <div className="lq-invite-card" key={p.userId}>
                <AvatarMark avatar={p.avatar} name={p.username} size={40} className="lq-invite-avatar"
                  style={{ background: p.avatar ? "unset" : p.color, opacity: p.connected ? 1 : 0.4 }} />
                <p className="lq-invite-name">
                  {p.premium && <span className="lq-prem" title="Premium">⭐</span>}
                  {p.username}{p.userId === myId ? " (You)" : ""}
                  {p.isHost ? <span className={p.premium ? "lq-host-tag prem" : "lq-host-tag"}> · Host</span> : ""}
                </p>
                {isHost && p.userId !== myId ? (
                  <span className="lq-host-tools">
                    <button
                      className="lq-mini-btn"
                      title={`Make ${p.username} the host`}
                      aria-label={`Make ${p.username} the host`}
                      onClick={() => actions.transferHost(p.userId)}
                    ><IconCrown size={13} /></button>
                    <button
                      className="lq-mini-btn danger"
                      title={`Remove ${p.username}`}
                      aria-label={`Remove ${p.username}`}
                      onClick={() => kick(p)}
                    ><IconUserMinus size={13} /></button>
                  </span>
                ) : (
                  <span className={`lq-invite-status ${ready ? "lq-status-ready" : "lq-status-waiting"}`}>
                    {p.waitlisted ? "⏳ waitlist" : p.spectator ? "👁 watching" : ready ? <><IconCheck size={12} /> Ready</> : <><IconSpinner size={12} /> Waiting…</>}
                  </span>
                )}
              </div>
            );
          })}
          </div>
        </div>
      </div>

      <div className="lq-action-group lq-sticky-cta">
        {isHost || (battle && me?.lobbyReady) ? (
          <>
            <button className="lq-btn-primary" onClick={actions.start}>
              {battle ? (allReady ? "Start Battle" : "Start Battle Anyway") : allReady ? "Start Session" : "Start Session Anyway"}
            </button>
            <p style={{ fontSize: 11, color: "var(--app-dim)", textAlign: "center", margin: 0 }}>
              {battle ? "Lineup members can join until the first question starts." : "Anyone can still join after you start — latecomers watch first, then play from a later question."}
            </p>
          </>
        ) : me?.waitlisted ? (
          <button
            className="lq-btn-primary"
            disabled={seatedCount >= roomCap}
            onClick={actions.spectatorJoin}
          >
            {seatedCount < roomCap ? "Claim a seat — one just freed!" : "On the waitlist — watching for a seat…"}
          </button>
        ) : me?.lobbyReady ? (
          <button className="lq-btn-primary loading" disabled>Waiting for host to start…</button>
        ) : me?.spectator ? (
          <button className="lq-btn-primary" onClick={actions.spectatorJoin}>Join as a player</button>
        ) : (
          <button className="lq-btn-primary" onClick={() => actions.lobbyReady(true)}>Ready Up!</button>
        )}
      </div>
      {kickTarget && (
        <ConfirmSheet
          title={`Remove ${kickTarget.username}?`}
          body="They'll be taken out of this session and can't rejoin."
          confirmLabel="Remove"
          danger
          onConfirm={() => { actions.kick(kickTarget.userId); setKickTarget(null); }}
          onCancel={() => setKickTarget(null)}
        />
      )}
    </div>
  );
}
