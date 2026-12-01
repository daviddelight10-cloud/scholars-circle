import express from "express";
import rateLimit from "express-rate-limit";
import { prisma } from "../db.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import multer from "multer";
import path from "path";
import fs from "fs";
import { getRoomByCode } from "../lib/liveQuizRooms.js";
import { saveDocument, openDocument, removeDocument } from "../lib/storage.js";

const router = express.Router();

// Configure multer for file uploads
const uploadDir = path.join(process.cwd(), "uploads");
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB limit
  fileFilter: (req, file, cb) => {
    const allowedExtensions = [".pdf", ".docx", ".doc", ".txt", ".ppt", ".pptx", ".xlsx", ".jpg", ".jpeg", ".png", ".webp"];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowedExtensions.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error("Only PDF, DOCX, and TXT files are allowed"));
    }
  },
});

// ============ CLASSROOM MANAGEMENT ============

// Create a new classroom (teacher only) — gets a short invite code for joining
router.post("/", requireAuth, requireRole("TEACHER", "LECTURER"), async (req, res) => {
  try {
    const { name, subjectId } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: "Class name required" });
    let classroom = null;
    for (let attempt = 0; attempt < 5 && !classroom; attempt++) {
      try {
        classroom = await prisma.classroom.create({
          data: {
            name: name.trim().slice(0, 80),
            subjectId,
            joinCode: genJoinCode(),
            createdById: req.user.sub,
          },
          include: {
            createdBy: { select: { id: true, username: true } },
          },
        });
      } catch (e) {
        if (e.code !== "P2002") throw e; // joinCode collision — retry
      }
    }
    if (!classroom) return res.status(500).json({ error: "Failed to create classroom" });
    res.json(classroom);
  } catch (error) {
    console.error("Error creating classroom:", error);
    res.status(500).json({ error: "Failed to create classroom" });
  }
});

// Get all classrooms for current user
router.get("/my", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const isTeacher = req.user.role === "TEACHER" || req.user.role === "LECTURER";

    let classrooms;
    if (isTeacher) {
      classrooms = await prisma.classroom.findMany({
        where: { createdById: userId, kind: "classroom" },
        include: {
          _count: { select: { members: true } },
        },
        orderBy: { createdAt: "desc" },
      });
    } else {
      const memberships = await prisma.classroomMember.findMany({
        where: { userId, classroom: { kind: "classroom" } },
        include: {
          classroom: {
            include: {
              createdBy: { select: { id: true, username: true } },
              _count: { select: { members: true, announcements: true, documents: true } },
            },
          },
        },
        orderBy: { joinedAt: "desc" },
      });
      classrooms = memberships.map((m) => m.classroom);
    }

    // Lazily backfill invite codes for classes created before them (owner only)
    if (isTeacher) {
      const missing = classrooms.filter((c) => !c.joinCode);
      for (const c of missing) {
        for (let attempt = 0; attempt < 5 && !c.joinCode; attempt++) {
          try {
            await prisma.classroom.update({ where: { id: c.id }, data: { joinCode: genJoinCode() } }).then((u) => { c.joinCode = u.joinCode; });
          } catch (e) { if (e.code !== "P2002") break; }
        }
      }
    }

    res.json(classrooms);
  } catch (error) {
    console.error("Error fetching classrooms:", error);
    res.status(500).json({ error: "Failed to fetch classrooms" });
  }
});

// ============ STUDY GROUPS ============
// Groups are Classroom rows with kind="group". Any user can create one — the
// creator also gets a ClassroomMember row so verifyMembership() and all
// /study-group/:classroomId/* endpoints (chat, members, leaderboard, goals,
// study rooms, duels, streak) work uniformly.

function genJoinCode() {
  return Math.random().toString(36).substring(2, 8).toUpperCase();
}

const GROUP_INCLUDE = {
  createdBy: { select: { id: true, username: true, fullName: true } },
  _count: { select: { members: true, messages: true } },
};

function groupShape(g, uid) {
  return {
    id: g.id,
    name: g.name,
    subject: g.subject,
    description: g.description,
    joinCode: g.joinCode,
    isPublic: g.isPublic,
    kind: g.kind,
    createdAt: g.createdAt,
    memberCount: g._count?.members ?? 0,
    messageCount: g._count?.messages ?? 0,
    creator: g.createdBy
      ? { id: g.createdBy.id, name: g.createdBy.fullName || g.createdBy.username || "Scholar" }
      : null,
    isCreator: g.createdById === uid,
  };
}

// POST /classroom/groups — create a study group (any user)
router.post("/groups", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const { name, subject, description, isPublic } = req.body || {};
    if (!name?.trim()) return res.status(400).json({ error: "Group name required" });

    let group = null;
    for (let attempt = 0; attempt < 5 && !group; attempt++) {
      try {
        group = await prisma.classroom.create({
          data: {
            kind: "group",
            name: name.trim().slice(0, 80),
            subject: subject?.trim() || null,
            description: description?.trim() || null,
            isPublic: !!isPublic,
            joinCode: genJoinCode(),
            createdById: userId,
            members: { create: { userId } },
          },
          include: GROUP_INCLUDE,
        });
      } catch (e) {
        if (e.code !== "P2002") throw e; // joinCode collision — retry
      }
    }
    if (!group) return res.status(500).json({ error: "Failed to create group" });

    res.status(201).json(groupShape(group, userId));
  } catch (error) {
    console.error("Error creating group:", error);
    res.status(500).json({ error: "Failed to create group" });
  }
});

// GET /classroom/groups/my — groups I created or joined
router.get("/groups/my", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const [memberships, created] = await Promise.all([
      prisma.classroomMember.findMany({
        where: { userId, classroom: { kind: "group" } },
        include: { classroom: { include: GROUP_INCLUDE } },
      }),
      prisma.classroom.findMany({
        where: { createdById: userId, kind: "group" },
        include: GROUP_INCLUDE,
      }),
    ]);

    const byId = new Map();
    const lastReadById = new Map(); // classroomId -> lastReadAt (member's read cursor)
    const mutedById = new Map();    // classroomId -> muted (push suppressed, pill stays)
    for (const m of memberships) {
      byId.set(m.classroomId, m.classroom);
      lastReadById.set(m.classroomId, m.lastReadAt);
      mutedById.set(m.classroomId, m.muted);
    }
    for (const g of created) {
      byId.set(g.id, g);
      // Creators get a membership row at creation, so a real lastReadAt/mute
      // may already be mapped — only fall back to null when no row exists.
      if (!lastReadById.has(g.id)) lastReadById.set(g.id, null);
      if (!mutedById.has(g.id)) mutedById.set(g.id, false);
    }

    const ids = [...byId.keys()];

    // Last message + member avatar stack for the list rows — batched per
    // group (the list is small: user's own groups only).
    const [lastMsgs, memberPreviews, unreadCounts] = await Promise.all([
      Promise.all(
        ids.map((cid) =>
          prisma.classroomMessage.findFirst({
            where: { classroomId: cid },
            include: { user: { select: { fullName: true, username: true } } },
            orderBy: { createdAt: "desc" },
          })
        )
      ),
      Promise.all(
        ids.map((cid) =>
          prisma.classroomMember.findMany({
            where: { classroomId: cid },
            include: { user: { select: { userProfile: { select: { avatar: true } } } } },
            take: 4,
          })
        )
      ),
      Promise.all(
        ids.map((cid) =>
          prisma.classroomMessage.count({
            where: {
              classroomId: cid,
              userId: { not: userId },
              ...(lastReadById.get(cid) ? { createdAt: { gt: lastReadById.get(cid) } } : {}),
            },
          })
        )
      ),
    ]);

    const lastMsgById = new Map(ids.map((cid, i) => [cid, lastMsgs[i]]));
    const avatarsById = new Map(
      ids.map((cid, i) => [
        cid,
        (memberPreviews[i] || []).map((m) => m.user?.userProfile?.avatar).filter(Boolean),
      ])
    );
    const unreadById = new Map(ids.map((cid, i) => [cid, unreadCounts[i] || 0]));

    // Live sessions currently running per group (invite cards in recent chat
    // whose room is still open) — drives the Live chip on the group list.
    const liveById = new Map();
    try {
      const recent = await prisma.classroomMessage.findMany({
        where: { classroomId: { in: ids }, liveCode: { not: null }, createdAt: { gt: new Date(Date.now() - 6 * 60 * 60 * 1000) } },
        select: { classroomId: true, liveCode: true },
        take: 200,
      });
      const seen = new Set();
      for (const m of recent) {
        const key = m.classroomId + ":" + m.liveCode;
        if (seen.has(key)) continue;
        seen.add(key);
        const room = getRoomByCode(m.liveCode);
        if (room && room.phase !== "complete" && room.phase !== "ended") {
          liveById.set(m.classroomId, (liveById.get(m.classroomId) || 0) + 1);
        }
      }
    } catch (e) {
      console.warn("[groups] live lookup failed:", e?.message);
    }

    const groups = [...byId.values()]
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map((g) => {
        const last = lastMsgById.get(g.id);
        return {
          ...groupShape(g, userId),
          lastMessage: last
            ? {
                text: last.text,
                sender: last.user?.fullName || last.user?.username || "Someone",
                createdAt: last.createdAt,
              }
            : null,
          memberAvatars: avatarsById.get(g.id) || [],
          unread: unreadById.get(g.id) || 0,
          liveNow: liveById.get(g.id) || 0,
          muted: mutedById.get(g.id) || false,
        };
      });
    res.json(groups);
  } catch (error) {
    console.error("Error fetching groups:", error);
    res.status(500).json({ error: "Failed to fetch groups" });
  }
});

// GET /classroom/groups/discover?q=&subject= — public groups to join
router.get("/groups/discover", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const { q, subject } = req.query;

    const memberships = await prisma.classroomMember.findMany({
      where: { userId },
      select: { classroomId: true },
    });
    const joinedIds = memberships.map((m) => m.classroomId);

    const groups = await prisma.classroom.findMany({
      where: {
        kind: "group",
        isPublic: true,
        id: { notIn: joinedIds },
        ...(q ? { OR: [
          { name: { contains: q, mode: "insensitive" } },
          { description: { contains: q, mode: "insensitive" } },
        ] } : {}),
        ...(subject ? { subject } : {}),
      },
      include: GROUP_INCLUDE,
      orderBy: { createdAt: "desc" },
      take: 40,
    });

    res.json(groups.map((g) => ({ ...groupShape(g, userId), joinCode: undefined })));
  } catch (error) {
    console.error("Error discovering groups:", error);
    res.status(500).json({ error: "Failed to discover groups" });
  }
});

// GET /classroom/groups/preview/:code — peek a group before joining
router.get("/groups/preview/:code", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const group = await prisma.classroom.findUnique({
      where: { joinCode: req.params.code.toUpperCase() },
      include: GROUP_INCLUDE,
    });
    if (!group || group.kind !== "group") {
      return res.status(404).json({ error: "No group found with that code" });
    }
    const membership = await prisma.classroomMember.findUnique({
      where: { classroomId_userId: { classroomId: group.id, userId } },
    }).catch(() => null);
    res.json({ ...groupShape(group, userId), isMember: !!membership });
  } catch (error) {
    console.error("Error previewing group:", error);
    res.status(500).json({ error: "Failed to preview group" });
  }
});

// POST /classroom/groups/join — { code } for invite-code groups, { groupId } for public
router.post("/groups/join", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const { code, groupId } = req.body || {};

    let group = null;
    if (code) {
      group = await prisma.classroom.findUnique({ where: { joinCode: String(code).toUpperCase() } });
    } else if (groupId) {
      group = await prisma.classroom.findUnique({ where: { id: groupId } });
      if (group && !group.isPublic) return res.status(403).json({ error: "This group is private — ask for an invite code" });
    }
    if (!group || group.kind !== "group") {
      return res.status(404).json({ error: "Group not found" });
    }

    const membership = await prisma.classroomMember.upsert({
      where: { classroomId_userId: { classroomId: group.id, userId } },
      create: { classroomId: group.id, userId },
      update: {},
    });

    // System-style join message in group chat
    try {
      const me = await prisma.user.findUnique({
        where: { id: userId },
        select: { fullName: true, username: true },
      });
      await prisma.classroomMessage.create({
        data: {
          classroomId: group.id,
          userId,
          text: `👋 ${me?.fullName || me?.username || "Someone"} joined the group`,
        },
      });
      // Notify existing members about the new joiner (respects `groups` pref).
      const { notifyGroupMembers } = await import("../lib/pushSender.js");
      notifyGroupMembers(group.id, userId, {
        title: `👋 New member in ${group.name}`,
        body: `${me?.fullName || me?.username || "Someone"} joined the group`,
        tag: `grp-join-${group.id}`,
      }).catch(() => {});
    } catch (e) {
      console.warn("Join message failed:", e.message);
    }

    const full = await prisma.classroom.findUnique({ where: { id: group.id }, include: GROUP_INCLUDE });
    res.json({ membership, group: groupShape(full, userId) });
  } catch (error) {
    console.error("Error joining group:", error);
    res.status(500).json({ error: "Failed to join group" });
  }
});

// POST /classroom/groups/:id/leave — members leave (creator must delete instead)
router.post("/groups/:id/leave", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const group = await prisma.classroom.findUnique({ where: { id: req.params.id } });
    if (!group || group.kind !== "group") return res.status(404).json({ error: "Group not found" });
    if (group.createdById === userId) {
      return res.status(400).json({ error: "Creators can't leave — delete the group or transfer ownership" });
    }
    await prisma.classroomMember.deleteMany({
      where: { classroomId: group.id, userId },
    });
    res.json({ success: true });
  } catch (error) {
    console.error("Error leaving group:", error);
    res.status(500).json({ error: "Failed to leave group" });
  }
});

// PATCH /classroom/groups/:id — creator edits name/subject/description/isPublic/code
router.patch("/groups/:id", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const group = await prisma.classroom.findUnique({ where: { id: req.params.id } });
    if (!group || group.kind !== "group") return res.status(404).json({ error: "Group not found" });
    if (group.createdById !== userId) return res.status(403).json({ error: "Only the creator can edit" });

    const { name, subject, description, isPublic, regenerateCode } = req.body || {};
    const data = {};
    if (name?.trim()) data.name = name.trim().slice(0, 80);
    if (subject !== undefined) data.subject = subject?.trim() || null;
    if (description !== undefined) data.description = description?.trim() || null;
    if (typeof isPublic === "boolean") data.isPublic = isPublic;
    if (regenerateCode) data.joinCode = genJoinCode();

    const updated = await prisma.classroom.update({
      where: { id: group.id },
      data,
      include: GROUP_INCLUDE,
    });
    res.json(groupShape(updated, userId));
  } catch (error) {
    if (error.code === "P2002") return res.status(500).json({ error: "Code collision — try again" });
    console.error("Error updating group:", error);
    res.status(500).json({ error: "Failed to update group" });
  }
});

// DELETE /classroom/groups/:id — creator deletes the group
router.delete("/groups/:id", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const group = await prisma.classroom.findUnique({ where: { id: req.params.id } });
    if (!group || group.kind !== "group") return res.status(404).json({ error: "Group not found" });
    if (group.createdById !== userId) return res.status(403).json({ error: "Only the creator can delete" });
    await prisma.classroom.delete({ where: { id: group.id } });
    res.json({ success: true });
  } catch (error) {
    console.error("Error deleting group:", error);
    res.status(500).json({ error: "Failed to delete group" });
  }
});

const joinCodeLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.sub || req.ip,
  message: { error: "Too many attempts — wait a moment and try again" },
});

// POST /classroom/join-by-code { code } — join a class via its short invite code.
// Only kind="classroom" rows match; group codes stay on /groups/join.
router.post("/join-by-code", requireAuth, joinCodeLimiter, async (req, res) => {
  try {
    const code = String(req.body?.code || "").trim().toUpperCase().replace(/\s+/g, "");
    if (!/^[A-Z0-9]{4,10}$/.test(code)) return res.status(400).json({ error: "Enter a valid class code" });
    const classroom = await prisma.classroom.findUnique({
      where: { joinCode: code },
      include: { createdBy: { select: { id: true, username: true, fullName: true } }, _count: { select: { members: true } } },
    });
    if (!classroom || classroom.kind !== "classroom") {
      return res.status(404).json({ error: "No class found with that code — check it and try again" });
    }
    const userId = req.user.sub;
    await prisma.classroomMember.upsert({
      where: { classroomId_userId: { classroomId: classroom.id, userId } },
      create: { classroomId: classroom.id, userId },
      update: {},
    });
    res.json({ classroom });
  } catch (error) {
    console.error("Error joining by code:", error);
    res.status(500).json({ error: "Failed to join class" });
  }
});

// GET /classroom/attention — per-class counts of things that need the user now,
// powering class-list badges and the Today stack in one call.
router.get("/attention", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const now = new Date();
    const in7d = new Date(now.getTime() + 7 * 24 * 3600 * 1000);
    const isTeacher = req.user.role === "TEACHER" || req.user.role === "LECTURER";

    const memberships = await prisma.classroomMember.findMany({
      where: { userId, classroom: { kind: "classroom" } },
      select: { classroomId: true },
    });
    let classIds = memberships.map((m) => m.classroomId);
    if (isTeacher) {
      const owned = await prisma.classroom.findMany({ where: { createdById: userId, kind: "classroom" }, select: { id: true } });
      classIds = [...new Set([...classIds, ...owned.map((o) => o.id)])];
    }
    const byClass = {};
    const items = [];
    for (const id of classIds) byClass[id] = { attendanceOpen: 0, testsOpen: 0, assignmentsDue: 0, unreadImportant: 0 };
    if (!classIds.length) return res.json({ byClass, items });

    const [attendance, tests, assignments, important] = await Promise.all([
      prisma.attendanceSession.findMany({
        where: { classroomId: { in: classIds }, status: "open", closesAt: { gt: now } },
        select: { id: true, classroomId: true, title: true, closesAt: true, marks: { where: { userId }, select: { id: true } } },
      }),
      prisma.classTest.findMany({
        where: { classroomId: { in: classIds }, published: true, opensAt: { lte: now }, closesAt: { gte: now } },
        select: { id: true, classroomId: true, title: true, durationMin: true, closesAt: true, attempts: { where: { userId }, select: { status: true } } },
      }),
      prisma.classroomAssignment.findMany({
        where: { classroomId: { in: classIds }, dueAt: { gte: now, lte: in7d } },
        select: { id: true, classroomId: true, title: true, dueAt: true, submissions: { where: { studentId: userId }, select: { id: true } } },
      }),
      prisma.classroomAnnouncement.findMany({
        where: { classroomId: { in: classIds }, isImportant: true, reads: { none: { userId } } },
        select: { id: true, classroomId: true, title: true, createdAt: true },
      }),
    ]);

    for (const s of attendance) {
      const mine = s.marks.length > 0;
      if (!mine) byClass[s.classroomId].attendanceOpen++;
      items.push({ type: "attendance", classroomId: s.classroomId, id: s.id, title: s.title, closesAt: s.closesAt, marked: mine });
    }
    for (const t of tests) {
      const attempt = t.attempts[0];
      const needsAction = !attempt || attempt.status !== "submitted";
      if (needsAction) byClass[t.classroomId].testsOpen++;
      items.push({ type: "test", classroomId: t.classroomId, id: t.id, title: t.title, durationMin: t.durationMin, closesAt: t.closesAt, done: !needsAction });
    }
    if (!isTeacher) {
      for (const a of assignments) {
        if (a.submissions.length === 0) {
          byClass[a.classroomId].assignmentsDue++;
          items.push({ type: "assignment", classroomId: a.classroomId, id: a.id, title: a.title, dueAt: a.dueAt });
        }
      }
      for (const a of important) {
        byClass[a.classroomId].unreadImportant++;
        items.push({ type: "announcement", classroomId: a.classroomId, id: a.id, title: a.title, createdAt: a.createdAt });
      }
    }
    res.json({ byClass, items });
  } catch (error) {
    console.error("Error loading attention:", error);
    res.status(500).json({ error: "Failed to load attention" });
  }
});

// Get classroom by ID
router.get("/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const classroom = await prisma.classroom.findUnique({
      where: { id },
      include: {
        createdBy: { select: { id: true, username: true } },
        links: { orderBy: { createdAt: "desc" } },
        announcements: {
          orderBy: { createdAt: "desc" },
          take: 20,
          include: {
            reads: { where: { userId: req.user.sub } },
            _count: { select: { reads: true } },
          },
        },
        documents: {
          orderBy: { uploadedAt: "desc" },
          include: {
            _count: { select: { downloads: true } },
          },
        },
        exams: { orderBy: { examDate: "asc" } },
        members: {
          include: { user: { select: { id: true, username: true } } },
        },
      },
    });

    if (!classroom) {
      return res.status(404).json({ error: "Classroom not found" });
    }

    // Verify access: creator or member only
    const isCreator = classroom.createdById === req.user.sub;
    if (!isCreator) {
      const membership = await prisma.classroomMember.findUnique({
        where: { classroomId_userId: { classroomId: id, userId: req.user.sub } },
      }).catch(() => null);
      if (!membership) {
        return res.status(403).json({ error: "Not a member of this classroom" });
      }
      classroom.joinCode = undefined; // invite code is owner-only
    } else if (!classroom.joinCode) {
      // Backfill for classes created before invite codes existed
      for (let attempt = 0; attempt < 5 && !classroom.joinCode; attempt++) {
        try {
          const u = await prisma.classroom.update({ where: { id: classroom.id }, data: { joinCode: genJoinCode() } });
          classroom.joinCode = u.joinCode;
        } catch (e) { if (e.code !== "P2002") break; }
      }
    }

    res.json(classroom);
  } catch (error) {
    console.error("Error fetching classroom:", error);
    res.status(500).json({ error: "Failed to fetch classroom" });
  }
});

// Join a classroom (student)
router.post("/:id/join", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.sub;

    const membership = await prisma.classroomMember.create({
      data: {
        classroomId: id,
        userId,
      },
    });

    res.json(membership);
  } catch (error) {
    if (error.code === "P2002") {
      return res.status(400).json({ error: "Already a member of this classroom" });
    }
    console.error("Error joining classroom:", error);
    res.status(500).json({ error: "Failed to join classroom" });
  }
});

// ============ LINKS ============

// Add a link to classroom (teacher only)
router.post("/:id/links", requireAuth, requireRole("TEACHER", "LECTURER"), async (req, res) => {
  try {
    const { id } = req.params;
    const { title, url } = req.body;

    const link = await prisma.classroomLink.create({
      data: {
        classroomId: id,
        title,
        url,
      },
    });

    res.json(link);
  } catch (error) {
    console.error("Error adding link:", error);
    res.status(500).json({ error: "Failed to add link" });
  }
});

// Delete a link (teacher only — must be classroom creator)
router.delete("/:classroomId/links/:linkId", requireAuth, requireRole("TEACHER", "LECTURER"), async (req, res) => {
  try {
    const { classroomId, linkId } = req.params;

    const classroom = await prisma.classroom.findUnique({ where: { id: classroomId }, select: { createdById: true } });
    if (!classroom) return res.status(404).json({ error: "Classroom not found" });
    if (classroom.createdById !== req.user.sub) return res.status(403).json({ error: "Only the classroom creator can delete links" });

    await prisma.classroomLink.delete({ where: { id: linkId } });
    res.json({ success: true });
  } catch (error) {
    console.error("Error deleting link:", error);
    res.status(500).json({ error: "Failed to delete link" });
  }
});

// ============ ANNOUNCEMENTS ============

// Create announcement (teacher only)
router.post("/:id/announcements", requireAuth, requireRole("TEACHER", "LECTURER"), async (req, res) => {
  try {
    const { id } = req.params;
    const { title, content, isImportant } = req.body;

    const announcement = await prisma.classroomAnnouncement.create({
      data: {
        classroomId: id,
        title,
        content,
        isImportant: isImportant || false,
      },
    });

    res.json(announcement);

    // Fire-and-forget push notifications to all classroom members
    (async () => {
      try {
        const { sendPushToUsers } = await import("../lib/pushSender.js");
        const [classroom, members] = await Promise.all([
          prisma.classroom.findUnique({ where: { id }, select: { name: true } }),
          prisma.classroomMember.findMany({ where: { classroomId: id }, select: { userId: true } })
        ]);
        const ids = members.map((m) => m.userId).filter((u) => u !== req.user.sub);
        if (ids.length === 0) return;
        await sendPushToUsers(
          ids,
          {
            title: `📢 ${isImportant ? "[Important] " : ""}${classroom?.name || "Classroom"}: ${title}`,
            body: (content || "").slice(0, 200),
            tag: `announcement-${announcement.id}`,
            requireInteraction: !!isImportant,
            data: { tab: "classroom", classroomId: id, announcementId: announcement.id }
          },
          { category: "announcements" }
        );
      } catch (err) {
        console.warn("Failed to send announcement push:", err.message);
      }
    })();
  } catch (error) {
    console.error("Error creating announcement:", error);
    res.status(500).json({ error: "Failed to create announcement" });
  }
});

// Mark announcement as read (student)
router.post("/announcements/:announcementId/read", requireAuth, async (req, res) => {
  try {
    const { announcementId } = req.params;
    const userId = req.user.sub;

    const read = await prisma.announcementRead.create({
      data: {
        announcementId,
        userId,
      },
    });

    res.json(read);
  } catch (error) {
    if (error.code === "P2002") {
      return res.json({ success: true, alreadyRead: true });
    }
    console.error("Error marking announcement read:", error);
    res.status(500).json({ error: "Failed to mark as read" });
  }
});

// ============ DOCUMENTS ============

// Upload document (teacher only)
router.post("/:id/documents", requireAuth, requireRole("TEACHER", "LECTURER"), upload.single("file"), async (req, res) => {
  try {
    const { id } = req.params;
    const { title } = req.body;
    const file = req.file;

    if (!file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    // Supabase Storage when configured (survives redeploys); disk otherwise.
    const fileUrl = await saveDocument(file);

    const document = await prisma.classroomDocument.create({
      data: {
        classroomId: id,
        title: title || file.originalname,
        filename: file.originalname,
        fileUrl,
        fileType: path.extname(file.originalname).toLowerCase().replace(".", ""),
        fileSize: file.size,
      },
    });

    res.json(document);
  } catch (error) {
    console.error("Error uploading document:", error);
    res.status(500).json({ error: "Failed to upload document" });
  }
});

// Download document
router.get("/documents/:documentId/download", requireAuth, async (req, res) => {
  try {
    const { documentId } = req.params;
    const userId = req.user.sub;

    const document = await prisma.classroomDocument.findUnique({
      where: { id: documentId },
    });

    if (!document) {
      return res.status(404).json({ error: "Document not found" });
    }

    // Record download
    await prisma.documentDownload.create({
      data: {
        documentId,
        userId,
      },
    }).catch(() => {}); // Ignore if already downloaded

    // Storage-backed files redirect to a short-lived signed URL; legacy
    // disk files still stream from uploads/.
    const signed = await openDocument(document.fileUrl).catch(() => null);
    if (signed) return res.redirect(signed);
    if (document.fileUrl?.startsWith("storage://")) {
      return res.status(502).json({ error: "File storage is temporarily unavailable" });
    }
    const filePath = path.join(uploadDir, path.basename(document.fileUrl));
    res.download(filePath, document.filename);
  } catch (error) {
    console.error("Error downloading document:", error);
    res.status(500).json({ error: "Failed to download document" });
  }
});

// Delete document (teacher only — must be classroom creator)
router.delete("/:classroomId/documents/:documentId", requireAuth, requireRole("TEACHER", "LECTURER"), async (req, res) => {
  try {
    const { classroomId, documentId } = req.params;

    const classroom = await prisma.classroom.findUnique({ where: { id: classroomId }, select: { createdById: true } });
    if (!classroom) return res.status(404).json({ error: "Classroom not found" });
    if (classroom.createdById !== req.user.sub) return res.status(403).json({ error: "Only the classroom creator can delete documents" });

    const document = await prisma.classroomDocument.findUnique({
      where: { id: documentId },
    });

    if (document) {
      // Delete file from storage or disk
      await removeDocument(document.fileUrl);
      const filePath = path.join(uploadDir, path.basename(document.fileUrl || ""));
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
      // Delete from database
      await prisma.classroomDocument.delete({ where: { id: documentId } });
    }

    res.json({ success: true });
  } catch (error) {
    console.error("Error deleting document:", error);
    res.status(500).json({ error: "Failed to delete document" });
  }
});

// ============ EXAMS ============

// Create exam (teacher only)
router.post("/:id/exams", requireAuth, requireRole("TEACHER", "LECTURER"), async (req, res) => {
  try {
    const { id } = req.params;
    const { title, examDate, duration, subjectId } = req.body;

    const exam = await prisma.exam.create({
      data: {
        classroomId: id,
        title,
        examDate: new Date(examDate),
        duration: parseInt(duration),
        subjectId,
      },
    });

    res.json(exam);
  } catch (error) {
    console.error("Error creating exam:", error);
    res.status(500).json({ error: "Failed to create exam" });
  }
});

// Get all public exams (for countdown)
router.get("/exams/upcoming", requireAuth, async (req, res) => {
  try {
    const now = new Date();
    const exams = await prisma.exam.findMany({
      where: {
        examDate: { gte: now },
        isPublic: true,
      },
      orderBy: { examDate: "asc" },
      take: 10,
    });

    res.json(exams);
  } catch (error) {
    console.error("Error fetching upcoming exams:", error);
    res.status(500).json({ error: "Failed to fetch exams" });
  }
});

export default router;
