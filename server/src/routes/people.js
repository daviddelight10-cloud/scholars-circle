// People — find scholars, follow them, browse follower/following lists.
// Follow/unfollow themselves live in routes/users.js (POST/DELETE /:id/follow).
import { Router } from "express";
import { prisma } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { AUTHOR_SELECT, publicUser } from "../lib/social.js";

const router = Router();

const SELECT = {
  ...AUTHOR_SELECT,
  progress: { select: { xp: true, streak: true } },
  _count: { select: { followers: true, following: true } },
};

async function viewerContext(uid) {
  const [me, following, followers] = await Promise.all([
    prisma.userProfile.findUnique({ where: { userId: uid }, select: { universityId: true } }),
    prisma.userFollow.findMany({ where: { followerId: uid }, select: { followingId: true } }),
    prisma.userFollow.findMany({ where: { followingId: uid }, select: { followerId: true } }),
  ]);
  return {
    myUni: me?.universityId || null,
    followingIds: new Set(following.map((f) => f.followingId)),
    followerIds: new Set(followers.map((f) => f.followerId)),
  };
}

const shaper = (uid, ctx) => (u) => ({
  ...publicUser(u),
  xp: u.progress?.xp || 0,
  streak: u.progress?.streak || 0,
  followers: u._count?.followers || 0,
  following: u._count?.following || 0,
  isMe: u.id === uid,
  isFollowing: ctx.followingIds.has(u.id),
  followsMe: ctx.followerIds.has(u.id),
  sameUni: !!(ctx.myUni && u.userProfile?.universityId === ctx.myUni),
});

// GET /api/people/counts — my follower / following totals.
router.get("/counts", requireAuth, async (req, res) => {
  try {
    const uid = req.user.sub;
    const [followers, following] = await Promise.all([
      prisma.userFollow.count({ where: { followingId: uid } }),
      prisma.userFollow.count({ where: { followerId: uid } }),
    ]);
    res.json({ followers, following });
  } catch (e) {
    res.status(500).json({ error: "Couldn't load counts" });
  }
});

// GET /api/people?q= — search by name/username. Without q: people you don't
// follow yet, same university first, ranked by XP.
router.get("/", requireAuth, async (req, res) => {
  try {
    const uid = req.user.sub;
    const q = String(req.query.q || "").trim().slice(0, 60);
    const ctx = await viewerContext(uid);
    const shape = shaper(uid, ctx);

    if (q) {
      const users = await prisma.user.findMany({
        where: {
          id: { not: uid },
          OR: [
            { username: { contains: q, mode: "insensitive" } },
            { fullName: { contains: q, mode: "insensitive" } },
          ],
        },
        select: SELECT,
        take: 40,
      });
      users.sort((a, b) => {
        const score = (u) =>
          (ctx.myUni && u.userProfile?.universityId === ctx.myUni ? 2 : 0) + (ctx.followingIds.has(u.id) ? 1 : 0);
        return score(b) - score(a) || (b.progress?.xp || 0) - (a.progress?.xp || 0);
      });
      return res.json({ people: users.slice(0, 20).map(shape) });
    }

    const exclude = [uid, ...ctx.followingIds];
    let users = [];
    if (ctx.myUni) {
      users = await prisma.user.findMany({
        where: { id: { notIn: exclude }, userProfile: { universityId: ctx.myUni } },
        select: SELECT,
        orderBy: { progress: { xp: "desc" } },
        take: 20,
      });
    }
    if (users.length < 12) {
      const more = await prisma.user.findMany({
        where: { id: { notIn: [...exclude, ...users.map((u) => u.id)] } },
        select: SELECT,
        orderBy: { progress: { xp: "desc" } },
        take: 20 - users.length,
      });
      users = [...users, ...more];
    }
    res.json({ people: users.map(shape) });
  } catch (e) {
    console.error("people search error:", e);
    res.status(500).json({ error: "Couldn't load people" });
  }
});

// GET /api/people/list?type=followers|following&userId=<id|me>
router.get("/list", requireAuth, async (req, res) => {
  try {
    const uid = req.user.sub;
    const target = !req.query.userId || req.query.userId === "me" ? uid : String(req.query.userId);
    const type = req.query.type === "following" ? "following" : "followers";
    const ctx = await viewerContext(uid);
    const shape = shaper(uid, ctx);

    const rows = await prisma.userFollow.findMany({
      where: type === "followers" ? { followingId: target } : { followerId: target },
      orderBy: { createdAt: "desc" },
      take: 100,
      select: { follower: { select: SELECT }, following: { select: SELECT } },
    });
    const users = rows.map((r) => (type === "followers" ? r.follower : r.following)).filter(Boolean);
    res.json({ people: users.map(shape) });
  } catch (e) {
    console.error("people list error:", e);
    res.status(500).json({ error: "Couldn't load list" });
  }
});

export default router;
