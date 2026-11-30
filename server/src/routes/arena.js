// Arena — one aggregation point for everything competitive: live quiz lobbies,
// open group challenges, your live daily challenge, and live 1v1 duels.
// Powers both the home-screen Arena card and the Arena tab.
import { Router } from "express";
import { prisma } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { listRooms, MAX_PARTICIPANTS, createRoom, registerParticipant, getRoomByCode, endRoom } from "../lib/liveQuizRooms.js";
import { isDailyPayload } from "../lib/challengeRank.js";
import { normalizeMcqData, shuffle, identityFor } from "./liveQuiz.js";
import { generateTicket } from "./voiceSession.js";
import { isPremium } from "../lib/premium.js";

const router = Router();

function userId(req) {
  return req.user.sub || req.user.id;
}

const isClosed = (c) => !!c.deadline && new Date(c.deadline) < new Date();

function parseJson(v) {
  if (typeof v !== "string") return v;
  try { return JSON.parse(v); } catch { return null; }
}

// Joinable live lobbies for this user — same inclusion rules as /live-quiz/active.
function liveNow(uid) {
  const out = [];
  for (const room of listRooms()) {
    if (room.phase !== "lobby" && room.phase !== "transition") continue;
    const total = room.participants.size;
    if (total >= (room.maxPlayers || MAX_PARTICIPANTS) && !room.participants.has(uid)) continue;
    const host = room.participants.get(room.hostId);
    out.push({
      code: room.code,
      title: room.title,
      host: host?.username || "Host",
      isHost: room.hostId === uid,
      isMember: room.participants.has(uid),
      players: total,
      maxPlayers: room.maxPlayers || MAX_PARTICIPANTS,
      duel: !!room.duel,
      createdAt: room.createdAt,
    });
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  return out;
}

// GET /api/arena/summary — the one cheap read behind the home card + Arena tab.
router.get("/summary", requireAuth, async (req, res) => {
  try {
    const uid = userId(req);

    // Open challenges across every group I belong to (not just one group).
    const memberships = await prisma.classroomMember.findMany({
      where: { userId: uid },
      select: { classroomId: true, classroom: { select: { name: true } } },
    });
    const groupIds = memberships.map((m) => m.classroomId);
    const groupName = Object.fromEntries(memberships.map((m) => [m.classroomId, m.classroom?.name || "Group"]));

    let openChallenges = [];
    if (groupIds.length) {
      const rows = await prisma.examChallenge.findMany({
        where: { groupId: { in: groupIds }, deadline: { gt: new Date() } },
        orderBy: { deadline: "asc" },
        take: 20,
        include: {
          examResource: { select: { title: true, mcqData: true } },
          creator: { select: { fullName: true, username: true } },
          _count: { select: { attempts: true } },
          attempts: { where: { userId: uid }, select: { id: true }, take: 1 },
        },
      });
      openChallenges = rows.filter((c) => !isClosed(c)).map((c) => {
        const payload = parseJson(c.examResource?.mcqData);
        return {
          token: c.token,
          code: c.code,
          name: payload?.config?.name || c.examResource?.title || "Challenge",
          daily: isDailyPayload(payload),
          groupId: c.groupId,
          groupName: groupName[c.groupId] || "Group",
          creatorName: c.creator?.fullName || c.creator?.username || "A member",
          deadline: c.deadline,
          taken: c._count.attempts,
          myAttempt: c.attempts.length > 0,
          questions: Array.isArray(payload?.questions) ? payload.questions.length : 0,
        };
      });
    }

    // My own still-open daily challenge (if I started one).
    const mine = await prisma.examChallenge.findMany({
      where: { creatorId: uid, deadline: { gt: new Date() } },
      include: { examResource: { select: { mcqData: true } }, _count: { select: { attempts: true } } },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
    const dailyHit = mine.find((c) => isDailyPayload(c.examResource?.mcqData));
    const myDaily = dailyHit ? {
      token: dailyHit.token,
      code: dailyHit.code,
      deadline: dailyHit.deadline,
      taken: dailyHit._count.attempts,
      questions: (() => {
        const p = parseJson(dailyHit.examResource?.mcqData);
        return Array.isArray(p?.questions) ? p.questions.length : 0;
      })(),
    } : null;

    // Duel invites waiting on me + duels I'm in right now.
    const duelRows = await prisma.arenaDuel.findMany({
      where: {
        OR: [{ hostId: uid }, { opponentId: uid }],
        status: { in: ["pending", "live"] },
      },
      orderBy: { createdAt: "desc" },
      take: 10,
    });
    const duelUserIds = [...new Set(duelRows.flatMap((d) => [d.hostId, d.opponentId]))];
    const duelUsers = await prisma.user.findMany({
      where: { id: { in: duelUserIds } },
      select: { id: true, fullName: true, username: true },
    });
    const duelName = Object.fromEntries(duelUsers.map((u) => [u.id, u.fullName || u.username || "Scholar"]));
    const withRival = (d) => ({
      ...duelJson(d, duelName),
      imHost: d.hostId === uid,
      rivalName: d.hostId === uid ? duelName[d.opponentId] : duelName[d.hostId],
    });
    const duels = {
      pending: duelRows.filter((d) => d.opponentId === uid && d.status === "pending").map(withRival),
      active: duelRows.filter((d) => !(d.opponentId === uid && d.status === "pending")).map(withRival),
    };

    const live = liveNow(uid);

    const [inboxUnread, pactInvites] = await Promise.all([
      prisma.arenaNotice.count({ where: { userId: uid, readAt: null } }).catch(() => 0),
      prisma.streakPair.count({
        where: { status: "pending", inviterId: { not: uid }, OR: [{ userAId: uid }, { userBId: uid }] },
      }).catch(() => 0),
    ]);

    res.json({
      inboxUnread,
      pactInvites,
      liveNow: live.slice(0, 5),
      liveCount: live.length,
      openChallenges: openChallenges.slice(0, 8),
      challengeCount: openChallenges.length,
      myDaily,
      duels,
    });
  } catch (err) {
    console.error("arena summary error:", err);
    res.status(500).json({ error: "Couldn't load the arena" });
  }
});

// ── In-app inbox: mirror of arena pushes ──
router.get("/inbox", requireAuth, async (req, res) => {
  try {
    const items = await prisma.arenaNotice.findMany({
      where: { userId: req.user.sub },
      orderBy: { createdAt: "desc" },
      take: 30,
    });
    res.json({ items, unread: items.filter((i) => !i.readAt).length });
  } catch (err) {
    res.status(500).json({ error: "Couldn't load notifications" });
  }
});

router.post("/inbox/read", requireAuth, async (req, res) => {
  try {
    await prisma.arenaNotice.updateMany({ where: { userId: req.user.sub, readAt: null }, data: { readAt: new Date() } });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Couldn't mark read" });
  }
});

// ── Live 1v1 duels ─────────────────────────────────────────────────────
// A duel is a two-seat live-quiz room plus a durable ArenaDuel row. Invites
// expire after 10 minutes; scores and the winner are written by finalizeDuel
// when the room completes.

const DUEL_QUESTIONS = 10;
const DUEL_TIME_PER_Q = 20; // seconds — faster pace than a casual room

function duelJson(d, names = {}) {
  return {
    id: d.id, status: d.status, liveCode: d.liveCode,
    hostId: d.hostId, opponentId: d.opponentId,
    hostName: names[d.hostId] || null, opponentName: names[d.opponentId] || null,
    hostScore: d.hostScore, oppScore: d.oppScore, winnerId: d.winnerId,
    numQuestions: d.numQuestions, createdAt: d.createdAt, completedAt: d.completedAt,
  };
}

async function duelNames(duels) {
  const ids = [...new Set(duels.flatMap((d) => [d.hostId, d.opponentId]))];
  const users = await prisma.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, fullName: true, username: true },
  });
  const out = {};
  for (const u of users) out[u.id] = u.fullName || u.username || "Scholar";
  return out;
}

// POST /api/arena/duel — challenge someone to a live 1v1 on an MCQ set.
router.post("/duel", requireAuth, async (req, res) => {
  try {
    const uid = userId(req);
    const { opponentId, mcqResourceId } = req.body || {};
    if (!opponentId || !mcqResourceId) return res.status(400).json({ error: "opponentId and mcqResourceId are required" });
    if (opponentId === uid) return res.status(400).json({ error: "You can't duel yourself" });

    // One open invite per pair at a time — spamming rematches doesn't stack.
    const open = await prisma.arenaDuel.findFirst({
      where: {
        status: { in: ["pending", "live"] },
        OR: [
          { hostId: uid, opponentId },
          { hostId: opponentId, opponentId: uid },
        ],
      },
    });
    if (open) return res.json({ duel: open, existing: true, code: open.liveCode });

    const [opponent, mcq, hostPremium] = await Promise.all([
      prisma.user.findUnique({ where: { id: opponentId }, select: { id: true, fullName: true, username: true } }),
      prisma.resource.findUnique({
        where: { id: mcqResourceId },
        select: { id: true, title: true, contentType: true, mcqData: true, sourceResourceId: true, status: true, uploadedBy: true, sourceResource: { select: { status: true } } },
      }),
      isPremium(uid),
    ]);
    if (!opponent) return res.status(404).json({ error: "That user doesn't exist" });
    if (!mcq || mcq.contentType !== "mcq" || !mcq.mcqData) {
      return res.status(400).json({ error: "Pick a practice-question set" });
    }
    const allowed = mcq.uploadedBy === uid || mcq.status === "approved" || mcq.sourceResource?.status === "approved";
    if (mcq.status === "rejected" || !allowed) {
      return res.status(403).json({ error: "You can't duel with this material" });
    }
    const questions = normalizeMcqData(mcq.mcqData);
    if (questions.length < 5) {
      return res.status(400).json({ error: "That set has too few questions for a duel" });
    }

    const host = await identityFor(uid, req.user.username);
    const room = createRoom({
      hostId: uid,
      hostName: host.name,
      resourceId: mcq.sourceResourceId || null,
      mcqResourceId: mcq.id,
      title: mcq.title,
      questions: shuffle(questions),
      settings: { numQuestions: Math.min(DUEL_QUESTIONS, questions.length), timePerQuestion: DUEL_TIME_PER_Q },
      duel: { id: null, hostId: uid, opponentId, hostName: host.name, opponentName: opponent.fullName || opponent.username || null },
      maxPlayers: 2,
      hostPremium,
    });
    registerParticipant(room, uid, host.name, host.avatar, { premium: hostPremium });

    const duel = await prisma.arenaDuel.create({
      data: {
        hostId: uid, opponentId,
        mcqResourceId: mcq.id, liveCode: room.code,
        numQuestions: room.settings.numQuestions,
      },
    });
    room.duel.id = duel.id;

    // The invite push — tapping it drops the opponent straight into the lobby.
    (async () => {
      try {
        const { sendPushToUser } = await import("../lib/pushSender.js");
        await sendPushToUser(opponentId, {
          title: `${host.name} challenges you`,
          body: `${mcq.title} — ${room.settings.numQuestions} questions, head to head. You have 10 minutes.`,
          tag: `duel-invite-${duel.id}`,
          data: { tab: "arena", liveCode: room.code, duelId: duel.id },
        }, { category: "social", inbox: true });
      } catch (e) {
        console.warn("[duel] invite push failed:", e?.message);
      }
    })();

    const ticket = generateTicket(room.id, uid);
    res.json({ duel, existing: false, code: room.code, roomId: room.id, ticket });
  } catch (err) {
    console.error("arena duel create error:", err);
    res.status(500).json({ error: "Couldn't start the duel" });
  }
});

// POST /api/arena/duel/:id/decline — the invited player passes.
router.post("/duel/:id/decline", requireAuth, async (req, res) => {
  try {
    const duel = await prisma.arenaDuel.findUnique({ where: { id: req.params.id } });
    if (!duel) return res.status(404).json({ error: "Duel not found" });
    if (duel.opponentId !== userId(req)) return res.status(403).json({ error: "Not your invite" });
    if (!["pending", "live"].includes(duel.status)) return res.status(400).json({ error: "Duel already " + duel.status });
    await prisma.arenaDuel.update({ where: { id: duel.id }, data: { status: "declined" } });
    // Close the lobby so it doesn't linger in the live list.
    const room = getRoomByCode(duel.liveCode);
    if (room && room.phase === "lobby") endRoom(room, "duel_declined");
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Couldn't decline the duel" });
  }
});

// GET /api/arena/duel/mine — recent duels, either side.
router.get("/duel/mine", requireAuth, async (req, res) => {
  try {
    const uid = userId(req);
    const duels = await prisma.arenaDuel.findMany({
      where: { OR: [{ hostId: uid }, { opponentId: uid }] },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
    const names = await duelNames(duels);
    res.json({ duels: duels.map((d) => duelJson(d, names)) });
  } catch (err) {
    res.status(500).json({ error: "Couldn't load duels" });
  }
});

export default router;
