// Arena — one aggregation point for everything competitive: live quiz lobbies,
// open group challenges, your live daily challenge, and (in a later phase)
// 1v1 duels. Powers both the home-screen Arena card and the Arena tab.
import { Router } from "express";
import { prisma } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { listRooms, MAX_PARTICIPANTS } from "../lib/liveQuizRooms.js";
import { isDailyPayload } from "../lib/challengeRank.js";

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

    const live = liveNow(uid);

    res.json({
      liveNow: live.slice(0, 5),
      liveCount: live.length,
      openChallenges: openChallenges.slice(0, 8),
      challengeCount: openChallenges.length,
      myDaily,
      duels: { pending: [], active: [] }, // filled in by the duel phase
    });
  } catch (err) {
    console.error("arena summary error:", err);
    res.status(500).json({ error: "Couldn't load the arena" });
  }
});

export default router;
