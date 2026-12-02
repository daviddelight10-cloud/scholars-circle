import express from "express";
import { prisma } from "../db.js";
import { requireAuth } from "../middleware/auth.js";

const router = express.Router();

// GET /api/badges — one heartbeat for every nav/tab pill (DMs, group chats,
// Arena notices). Replaces separate /unread-count polls so a badge refresh
// costs one request instead of three, and the group count runs as a single
// message scan instead of one count query per group.
router.get("/", requireAuth, async (req, res) => {
  try {
    const uid = req.user.sub;

    const [dm, arena, memberships, createdGroups] = await Promise.all([
      prisma.directMessage.count({ where: { toId: uid, read: false } }),
      prisma.arenaNotice.count({ where: { userId: uid, readAt: null } }),
      prisma.classroomMember.findMany({
        where: { userId: uid, classroom: { kind: "group" } },
        select: { classroomId: true, lastReadAt: true },
      }),
      prisma.classroom.findMany({
        where: { createdById: uid, kind: "group" },
        select: { id: true },
      }),
    ]);

    // Per-group read cursors — creators get a member row at creation, so only
    // fall back to null (count everything) when no row exists.
    const cursors = new Map();
    for (const m of memberships) cursors.set(m.classroomId, m.lastReadAt);
    for (const g of createdGroups) { if (!cursors.has(g.id)) cursors.set(g.id, null); }

    let groups = 0;
    if (cursors.size) {
      // Fetch only what can possibly be unread: when every group has a cursor
      // we can bound by the oldest one; any null cursor means full history
      // must be scanned for that group. 500 is far above the 9+ display cap.
      const values = [...cursors.values()];
      const earliest = values.every(Boolean)
        ? values.sort((a, b) => a - b)[0]
        : null;
      const msgs = await prisma.classroomMessage.findMany({
        where: {
          classroomId: { in: [...cursors.keys()] },
          userId: { not: uid },
          ...(earliest ? { createdAt: { gt: earliest } } : {}),
        },
        select: { classroomId: true, createdAt: true },
        take: 500,
      });
      for (const m of msgs) {
        const cur = cursors.get(m.classroomId);
        if (!cur || m.createdAt > cur) groups++;
      }
    }

    res.json({ dm, groups, arena, total: dm + groups + arena });
  } catch (err) {
    console.error("Badges error:", err);
    res.status(500).json({ error: "Failed to load badges" });
  }
});

export default router;
