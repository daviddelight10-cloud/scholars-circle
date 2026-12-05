import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Zap, Dices, Timer, Trophy, Gift, Share2, Copy, Check, MessageCircle, ArrowRight, RefreshCw, Users, Layers } from "lucide-react";
import { getDailyPool, createDailyChallenge } from "./examApi";
import { challengeUrl, dailyShareText, whatsappShareUrl, fmtDeadline } from "./challengeUtils";
import { groupsApi } from "../groups/groupsApi";
import { feedApi } from "../feed/feedApi";
import { mcqVariant, mcqQuestionCount } from "../live-quiz/liveQuizApi.js";
import { useOverlayBackClose } from "../../hooks/useOverlayBackClose.js";
import "./exam.css";
import "./dailyChallenge.css";

const COUNTS = [5, 10, 15];

/**
 * Daily Challenge builder. The server picks up to 15 random questions from the
 * user's OWN question sets, freezes them into one paper, and opens a 24h
 * first-attempt board. Everyone who takes it ranks together and earns XP.
 * Reopening the sheet while a daily is live jumps straight to the share view.
 */
export default function DailyChallengeSheet({ onClose, onCreated }) {
  useOverlayBackClose(onClose, { open: true });
  const navigate = useNavigate();

  const [pool, setPool] = useState(null);
  const [poolErr, setPoolErr] = useState("");
  const [count, setCount] = useState("surprise");
  const [subject, setSubject] = useState(null);
  const [groupId, setGroupId] = useState(null);
  const [groups, setGroups] = useState([]);
  const [materials, setMaterials] = useState(null); // MCQ-capable materials for the picker
  const [picked, setPicked] = useState([]); // selected mcq-variant resource ids
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState(null); // { challenge, code, questionCount, existing }
  const [copied, setCopied] = useState(false);
  const [feedShared, setFeedShared] = useState(false);

  useEffect(() => {
    let alive = true;
    getDailyPool()
      .then((p) => {
        if (!alive) return;
        setPool(p);
        if (p.live) setDone({ challenge: p.live, code: p.live.code, questionCount: p.live.questionCount, taken: p.live.taken, existing: true });
      })
      .catch((e) => alive && setPoolErr(e.message || "Couldn't check your questions"));
    groupsApi.myGroups({})
      .then((d) => alive && setGroups(d?.groups || d?.classrooms || []))
      .catch(() => {});
    // Materials for the picker — same sources as the live-quiz picker.
    Promise.all([
      feedApi.getMyResources({}).catch(() => []),
      feedApi.getMyBookmarks({}).catch(() => []),
    ]).then(([uploads, bookmarks]) => {
      if (!alive) return;
      const seen = new Set();
      const merged = [];
      for (const r of [...(uploads || []), ...(bookmarks || [])]) {
        // Skip derived variants (sourceResourceId set) — they're the question
        // sets OF a document, not materials themselves. The document row
        // already represents them; picking it draws from all its variants.
        if (r?.id && !seen.has(r.id) && !r.sourceResourceId && mcqVariant(r)) {
          seen.add(r.id);
          merged.push(r);
        }
      }
      setMaterials(merged);
    }).catch(() => alive && setMaterials([]));
    return () => { alive = false; };
  }, []);

  const mixing = picked.length === 0;

  const available = useMemo(() => {
    if (!mixing && materials) {
      // Hand-picked sets — rough client count; the server applies the real
      // usability filter (4 options / true-false) at creation time.
      return picked.reduce((sum, id) => {
        const m = materials.find((r) => r.id === id);
        return sum + (m ? mcqQuestionCount(m) : 0);
      }, 0);
    }
    if (!pool) return 0;
    if (!subject) return pool.total;
    return pool.subjects.find((s) => s.subject === subject)?.count || 0;
  }, [pool, subject, mixing, picked, materials]);

  const [matQuery, setMatQuery] = useState("");

  const toggleMaterial = (r) => {
    // Pick the DOCUMENT id, not the variant id — the server resolves every
    // question variant derived from it (generated set + quiz deck), so a pick
    // means "questions from this material", however they're stored.
    const id = r.id;
    if (!id) return;
    setPicked((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  };

  const visibleMaterials = useMemo(() => {
    if (!materials) return [];
    const q = matQuery.trim().toLowerCase();
    const list = q
      ? materials.filter((r) =>
          r.title?.toLowerCase().includes(q) ||
          r.subject?.toLowerCase().includes(q) ||
          r.folder?.name?.toLowerCase().includes(q))
      : materials;
    return list.slice(0, 60);
  }, [materials, matQuery]);

  const min = pool?.min ?? 5;
  const tooFew = !!pool && available < min;
  const effective = count === "surprise" ? Math.min(15, available) : Math.min(count, available);

  const submit = async () => {
    if (busy || tooFew) return;
    setBusy(true);
    setErr("");
    try {
      const data = await createDailyChallenge({
        count,
        subject: mixing ? subject : null,
        groupId,
        replace,
        resourceIds: mixing ? null : picked,
      });
      setDone({ challenge: data.challenge, code: data.code, questionCount: data.questionCount, existing: !!data.existing });
      setReplace(false);
      onCreated?.(data);
    } catch (e) {
      setErr(e.message || "Couldn't create the challenge");
    } finally {
      setBusy(false);
    }
  };

  const url = done ? challengeUrl(done.challenge.token, { daily: true }) : "";
  const text = done ? dailyShareText({ questions: done.questionCount, url: "" }).trim() : "";
  const copyLink = () => {
    navigator.clipboard?.writeText(url).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }).catch(() => {});
  };
  const shareNative = () => {
    if (navigator.share) navigator.share({ title: "Daily Challenge", text, url }).catch(() => {});
    else copyLink();
  };
  const shareToFeed = async () => {
    if (feedShared) return;
    try {
      await feedApi.createPost({
        text: `⚡ Today's Daily Challenge is live — ${done.questionCount} questions, one leaderboard. Can you top the board?`,
        challengeToken: done.challenge.token,
      });
      setFeedShared(true);
    } catch { /* feed post is best-effort */ }
  };

  return (
    <div className="exr-sheet-bg" onClick={onClose}>
      <div className="exr-sheet exc-sheet dc-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="exr-sheet-grab" />

        {!done ? (
          <>
            <div className="dc-head">
              <div className="dc-bolt"><Zap size={22} strokeWidth={2.4} /></div>
              <div>
                <div className="dc-head-title">Daily Challenge</div>
                <div className="dc-head-sub">Random questions from your own notes. One link. One leaderboard.</div>
              </div>
            </div>

            {!pool && !poolErr && <div className="dc-loading"><span className="exr-spinner" /> Checking your questions…</div>}
            {poolErr && <div className="exr-warn" style={{ marginTop: 12 }}>⚠️ {poolErr}</div>}

            {pool && (
              <>
                <div className={`dc-pool${tooFew ? " low" : ""}`}>
                  <b>{pool.total}</b>
                  <span>
                    {pool.total === 0
                      ? "questions yet — generate a practice set from any PDF first"
                      : `question${pool.total === 1 ? "" : "s"} ready across ${Math.max(1, pool.subjects.length)} ${pool.subjects.length === 1 ? "subject" : "subjects"}`}
                  </span>
                </div>

                {materials && materials.length > 0 && (
                  <>
                    <div className="exh-section">Which material?</div>
                    <div className="exc-pills">
                      <button className={`exr-fchip${mixing ? " on" : ""}`} onClick={() => setPicked([])}>
                        Mix everything
                      </button>
                    </div>
                    {materials.length > 5 && (
                      <input
                        className="dc-mat-search"
                        placeholder="Search your materials…"
                        value={matQuery}
                        onChange={(e) => setMatQuery(e.target.value)}
                      />
                    )}
                    <div className="dc-materials">
                      {visibleMaterials.map((r) => {
                        const on = picked.includes(r.id);
                        return (
                          <button key={r.id} type="button" className={`dc-mat${on ? " on" : ""}`} onClick={() => toggleMaterial(r)}>
                            <span className="dc-mat-check">{on ? <Check size={13} strokeWidth={3} /> : null}</span>
                            <span className="dc-mat-t">
                              <b>{r.title}</b>
                              <small>{[r.folder?.name, r.subject, `${mcqQuestionCount(r)} questions`].filter(Boolean).join(" · ")}</small>
                            </span>
                          </button>
                        );
                      })}
                      {visibleMaterials.length === 0 && (
                        <div className="dc-hint">Nothing matches "{matQuery}".</div>
                      )}
                    </div>
                    {!mixing && (
                      <div className="dc-hint">
                        <Layers size={12} /> {picked.length} set{picked.length === 1 ? "" : "s"} picked — questions drawn only from these.
                      </div>
                    )}
                  </>
                )}

                <div className="exh-section">How many questions?</div>
                <div className="dc-counts">
                  {COUNTS.map((n) => (
                    <button
                      key={n}
                      className={`dc-count${count === n ? " on" : ""}`}
                      disabled={available < min || n > available}
                      onClick={() => setCount(n)}
                    >
                      <b>{n}</b><span>questions</span>
                    </button>
                  ))}
                  <button className={`dc-count surprise${count === "surprise" ? " on" : ""}`} disabled={available < min} onClick={() => setCount("surprise")}>
                    <Dices size={20} strokeWidth={2.2} /><span>Surprise me</span>
                  </button>
                </div>
                <div className="dc-hint">
                  {tooFew
                    ? `Need at least ${min} questions${subject ? ` in ${subject}` : ""} — you have ${available}.`
                    : count === "surprise"
                      ? `We'll shuffle your sets and pick up to 15 — this time ${effective}.`
                      : effective < count
                        ? `Only ${effective} available${subject ? ` in ${subject}` : ""} — we'll use them all.`
                        : `${effective} random questions, freshly shuffled.`}
                </div>

                {mixing && pool.subjects.length > 1 && (
                  <>
                    <div className="exh-section">From <i>(optional)</i></div>
                    <div className="exc-pills">
                      <button className={`exr-fchip${!subject ? " on" : ""}`} onClick={() => setSubject(null)}>All subjects</button>
                      {pool.subjects.map((s) => (
                        <button key={s.subject} className={`exr-fchip${subject === s.subject ? " on" : ""}`} onClick={() => setSubject(s.subject)}>
                          {s.subject} · {s.count}
                        </button>
                      ))}
                    </div>
                  </>
                )}

                {groups.length > 0 && (
                  <>
                    <div className="exh-section">Post to a group <i>(optional)</i></div>
                    <div className="exc-pills">
                      <button className={`exr-fchip${!groupId ? " on" : ""}`} onClick={() => setGroupId(null)}>Just a link</button>
                      {groups.map((g) => (
                        <button key={g.id} className={`exr-fchip${groupId === g.id ? " on" : ""}`} onClick={() => setGroupId(g.id)}>{g.name}</button>
                      ))}
                    </div>
                  </>
                )}

                <ul className="dc-perks">
                  <li><Timer size={15} /> Live for 24 hours</li>
                  <li><Trophy size={15} /> Everyone ranks on one live board</li>
                  <li><Gift size={15} /> +{pool.bonusXp} bonus XP for every finisher</li>
                </ul>

                {replace && <div className="dc-note">Starting a new one closes your current challenge — its board stays viewable.</div>}
                {err && <div className="exr-warn" style={{ marginTop: 10 }}>⚠️ {err}</div>}
                <button className="exr-btn primary big dc-cta" onClick={submit} disabled={busy || tooFew}>
                  {busy ? "Picking your questions…" : <>Create today's challenge <ArrowRight size={16} strokeWidth={2.6} /></>}
                </button>
              </>
            )}
          </>
        ) : (
          <>
            <div className="dc-live">
              <div className="dc-live-orb"><Zap size={26} strokeWidth={2.4} /></div>
              <div className="dc-live-title">{done.existing ? "Your challenge is live" : "It's live! Spread the word"}</div>
              <div className="dc-live-sub">
                {done.questionCount} questions · {fmtDeadline(done.challenge.deadline) || "open"}
                {done.taken != null ? ` · ${done.taken} taken` : ""}
              </div>
            </div>

            <div className="exc-sharebox">
              <div className="exc-sharelink">{url}</div>
              <div className="exc-code">Code <b>{done.code}</b></div>
            </div>

            <div className="dc-sharegrid">
              <a className="dc-wa" href={whatsappShareUrl(dailyShareText({ questions: done.questionCount, url }))} target="_blank" rel="noreferrer">
                <MessageCircle size={17} /> WhatsApp
              </a>
              <button className="dc-sb" onClick={shareNative}><Share2 size={16} /> Share</button>
              <button className="dc-sb" onClick={copyLink}>{copied ? <><Check size={16} /> Copied</> : <><Copy size={16} /> Copy link</>}</button>
            </div>

            <button className="exc-feedshare dc-feed" onClick={shareToFeed} disabled={feedShared}>
              {feedShared ? "✓ Posted to your feed" : <><Users size={14} /> Post to the community feed</>}
            </button>

            <button className="exr-btn primary big dc-cta" onClick={() => { onClose?.(); navigate(`/daily/${done.challenge.token}`); }}>
              Open the leaderboard <ArrowRight size={16} strokeWidth={2.6} />
            </button>
            {done.existing && (
              <button className="dc-again" onClick={() => { setDone(null); setReplace(true); }}>
                <RefreshCw size={13} /> Start a fresh one instead
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
