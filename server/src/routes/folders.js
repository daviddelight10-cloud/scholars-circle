import express from "express";
import crypto from "crypto";
import { prisma } from "../db.js";
import { requireAuth, requireRole, optionalAuth } from "../middleware/auth.js";
import { cloneSkeletonForUser } from "../lib/topicExtractionService.js";
import { isMastered } from "../lib/fsrs.js";
import { deleteFile } from "../lib/supabaseStorage.js";

const router = express.Router();

// Helper: generate unique folder share token — crypto-random, URL-safe.
async function generateFolderShareToken() {
  while (true) {
    const token = crypto.randomBytes(9).toString("base64url");
    const existing = await prisma.folder.findUnique({ where: { shareToken: token }, select: { id: true } }).catch(() => null);
    if (!existing) return token;
  }
}

// Permanently delete a folder AND its contents: resources inside are removed
// (storage objects + derived study tools), and saves-into-this-folder go with
// it — nothing is orphaned as a loose material. Other users' bookmarks *of*
// those resources cascade with the resource rows.
async function purgeFolderCascade(folderId) {
  const resources = await prisma.resource.findMany({
    where: { folderId },
    select: { id: true, storagePath: true, derivedResources: { select: { id: true, storagePath: true } } },
  });
  const paths = [];
  for (const r of resources) {
    if (r.storagePath) paths.push(r.storagePath);
    for (const d of r.derivedResources || []) if (d.storagePath) paths.push(d.storagePath);
  }
  await Promise.all(paths.map((p) => deleteFile(p).catch((e) => console.warn("storage delete failed:", e.message))));

  const ids = resources.map((r) => r.id);
  if (ids.length) {
    await prisma.resource.deleteMany({
      where: { OR: [{ id: { in: ids } }, { sourceResourceId: { in: ids } }] },
    });
  }

  await prisma.resourceBookmark.deleteMany({ where: { folderId } });
  await prisma.folderDepartment.deleteMany({ where: { folderId } });
  await prisma.folder.delete({ where: { id: folderId } });
}

// Helper: check if user can access a folder
async function canAccessFolder(userId, folder) {
  if (!folder) return false;
  if (folder.ownerId === userId) return true;
  if (folder.visibility === "link" && folder.shareToken) return true;
  if (folder.visibility === "shared") {
    const userDept = await prisma.userDepartment.findUnique({
      where: { userId },
      select: { departmentId: true },
    }).catch(() => null);
    if (!userDept) return false;
    const folderDept = await prisma.folderDepartment.findUnique({
      where: { folderId_departmentId: { folderId: folder.id, departmentId: userDept.departmentId } },
    }).catch(() => null);
    return !!folderDept;
  }
  return false;
}

// POST /api/folders — Create a folder
router.post("/", requireAuth, async (req, res) => {
  try {
    const { name, courseCode, visibility, departmentIds, level, semester } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: "Folder name is required" });
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user.sub },
      select: { role: true },
    });

    const isStaff = user?.role === "TEACHER" || user?.role === "LECTURER";

    // Students can only create private folders; staff can create shared ones
    let finalVisibility = "private";
    if (isStaff && (visibility === "shared" || visibility === "link")) {
      finalVisibility = visibility;
    } else if (visibility === "link") {
      finalVisibility = "link";
    }

    let shareToken = null;
    if (finalVisibility === "link") {
      shareToken = await generateFolderShareToken();
    }

    // Parse departmentIds for shared folders
    let parsedDeptIds = [];
    if (finalVisibility === "shared" && departmentIds) {
      parsedDeptIds = Array.isArray(departmentIds) ? departmentIds : [departmentIds];
    }

    // Derive universityId from the user's profile or department
    let universityId = null;
    const profile = await prisma.userProfile.findUnique({
      where: { userId: req.user.sub },
      select: { universityId: true },
    }).catch(() => null);
    if (profile?.universityId) {
      universityId = profile.universityId;
    } else if (parsedDeptIds.length > 0) {
      const dept = await prisma.department.findUnique({
        where: { id: parsedDeptIds[0] },
        select: { universityId: true },
      }).catch(() => null);
      if (dept?.universityId) universityId = dept.universityId;
    } else {
      const userDept = await prisma.userDepartment.findUnique({
        where: { userId: req.user.sub },
        select: { universityId: true },
      }).catch(() => null);
      if (userDept?.universityId) universityId = userDept.universityId;
    }

    const folder = await prisma.folder.create({
      data: {
        name: name.trim(),
        courseCode: courseCode?.trim() || null,
        ownerId: req.user.sub,
        visibility: finalVisibility,
        level: level || null,
        semester: semester || null,
        universityId,
        shareToken,
        folderDepts: parsedDeptIds.length > 0 ? {
          create: parsedDeptIds.map((deptId) => ({ departmentId: deptId })),
        } : undefined,
      },
      include: {
        folderDepts: { include: { department: { select: { id: true, name: true, icon: true } } } },
        owner: { select: { id: true, username: true, role: true } },
        university: { select: { id: true, name: true } },
      },
    });

    res.status(201).json(folder);
  } catch (error) {
    console.error("Error creating folder:", error);
    res.status(500).json({ error: error.message || "Failed to create folder" });
  }
});

// GET /api/folders/community — List all shared+link folders community-wide (excluding own)
router.get("/community", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const { search } = req.query;

    const where = {
      ownerId: { not: userId },
      visibility: { in: ["shared", "link"] },
      deletedAt: null,
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: "insensitive" } },
              { courseCode: { contains: search, mode: "insensitive" } },
            ],
          }
        : {}),
    };

    const folders = await prisma.folder.findMany({
      where,
      include: {
        folderDepts: { include: { department: { select: { id: true, name: true, icon: true } } } },
        owner: {
          select: {
            id: true,
            username: true,
            role: true,
            lecturerProfile: { select: { fullName: true, title: true, department: true, institution: true, bio: true, isVerified: true } },
            userProfile: { select: { fullName: true, level: true, programme: true, department: true, bio: true } },
          },
        },
        university: { select: { id: true, name: true } },
        _count: { select: { resources: true, folderBookmarks: true, bookmarks: true } },
      },
      orderBy: { updatedAt: "desc" },
    });

    // Check which ones the user has bookmarked
    const bookmarks = await prisma.folderBookmark.findMany({
      where: { userId },
      select: { folderId: true },
    });
    const bookmarkedIds = new Set(bookmarks.map((b) => b.folderId));

    res.json(folders.map((f) => ({ ...f, isBookmarked: bookmarkedIds.has(f.id) })));
  } catch (error) {
    console.error("Error listing community folders:", error);
    res.status(500).json({ error: "Failed to list community folders" });
  }
});

// GET /api/folders — List folders visible to the caller
router.get("/", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;

    // Get user's department for shared folder filtering
    const userDept = await prisma.userDepartment.findUnique({
      where: { userId },
      select: { departmentId: true },
    }).catch(() => null);

    // Own folders (exclude soft-deleted)
    const ownFolders = await prisma.folder.findMany({
      where: { ownerId: userId, deletedAt: null },
      include: {
        folderDepts: { include: { department: { select: { id: true, name: true, icon: true } } } },
        owner: { select: { id: true, username: true, role: true } },
        university: { select: { id: true, name: true } },
        _count: { select: { resources: true, bookmarks: true } },
      },
      orderBy: { updatedAt: "desc" },
    });

    // Shared folders in user's department
    let sharedFolders = [];
    if (userDept) {
      const folderDeptLinks = await prisma.folderDepartment.findMany({
        where: { departmentId: userDept.departmentId },
        select: { folderId: true },
      });
      const sharedFolderIds = folderDeptLinks.map((fd) => fd.folderId);

      if (sharedFolderIds.length > 0) {
        sharedFolders = await prisma.folder.findMany({
          where: {
            id: { in: sharedFolderIds },
            ownerId: { not: userId },
            visibility: "shared",
            deletedAt: null,
          },
          include: {
            folderDepts: { include: { department: { select: { id: true, name: true, icon: true } } } },
            owner: { select: { id: true, username: true, role: true } },
            university: { select: { id: true, name: true } },
            _count: { select: { resources: true, bookmarks: true } },
          },
          orderBy: { updatedAt: "desc" },
        });
      }
    }

    // Bookmarked folders (folders the user has saved to their space)
    const folderBookmarks = await prisma.folderBookmark.findMany({
      where: { userId },
      include: {
        folder: {
          include: {
            folderDepts: { include: { department: { select: { id: true, name: true, icon: true } } } },
            owner: { select: { id: true, username: true, role: true } },
            university: { select: { id: true, name: true } },
            _count: { select: { resources: true, bookmarks: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    const bookmarkedFolders = folderBookmarks
      .map((b) => b.folder)
      .filter((f) => f && f.ownerId !== userId && !f.deletedAt); // exclude own + soft-deleted folders

    const archived = await prisma.userArchivedFolder.findMany({
      where: { userId },
      select: { folderId: true },
    }).catch(() => []);

    res.json({
      own: ownFolders,
      shared: sharedFolders,
      bookmarked: bookmarkedFolders,
      archivedIds: archived.map((a) => a.folderId),
    });
  } catch (error) {
    console.error("Error listing folders:", error);
    res.status(500).json({ error: "Failed to list folders" });
  }
});

// GET /api/folders/shared/:shareToken — Open a link-shared folder (public, optional auth)
router.get("/shared/:shareToken", optionalAuth, async (req, res) => {
  try {
    const { shareToken } = req.params;
    const folder = await prisma.folder.findUnique({
      where: { shareToken },
      include: {
        folderDepts: { include: { department: { select: { id: true, name: true, icon: true } } } },
        owner: { select: { id: true, username: true, role: true } },
        university: { select: { id: true, name: true } },
      },
    });

    if (!folder || folder.visibility !== "link") {
      return res.status(404).json({ error: "Folder not found" });
    }
    if (folder.deletedAt) {
      return res.status(410).json({ error: "This space has been deleted by its owner", deleted: true });
    }

    const userId = req.user?.sub || null;

    // For anonymous users: only approved resources
    // For authenticated users: approved + their own resources + their bookmarked resources in this folder
    const resourceWhere = {
      folderId: folder.id,
      // Materials with link sharing off aren't openable by link for anyone
      // except their uploader, so hide them from shared-folder recipients.
      ...(userId
        ? {
            OR: [
              { status: "approved", linkShared: true },
              { uploadedBy: userId },
            ],
          }
        : { status: "approved", linkShared: true }),
    };

    const resources = await prisma.resource.findMany({
      where: resourceWhere,
      include: {
        uploader: { select: { id: true, username: true, role: true } },
        _count: { select: { bookmarks: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    // Check if the authenticated user has bookmarked this folder
    let folderBookmarked = false;
    if (userId) {
      const existing = await prisma.folderBookmark.findUnique({
        where: { userId_folderId: { userId, folderId: folder.id } },
      }).catch(() => null);
      folderBookmarked = !!existing;
    }

    res.json({ ...folder, resources, folderBookmarked });
  } catch (error) {
    console.error("Error fetching shared folder:", error);
    res.status(500).json({ error: "Failed to fetch folder" });
  }
});

// GET /api/folders/recycle-bin — List own soft-deleted folders (auto-purges items older than 30 days)
router.get("/recycle-bin", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    // Hard-delete expired folders (30-day retention) — with their contents,
    // so nothing resurfaces as a loose material.
    const expired = await prisma.folder.findMany({
      where: { ownerId: userId, deletedAt: { not: null, lt: cutoff } },
      select: { id: true },
    }).catch(() => []);
    for (const f of expired) {
      await purgeFolderCascade(f.id).catch((e) => console.warn("auto-purge failed for folder", f.id, e.message));
    }

    const folders = await prisma.folder.findMany({
      where: { ownerId: userId, deletedAt: { not: null } },
      include: {
        folderDepts: { include: { department: { select: { id: true, name: true, icon: true } } } },
        owner: { select: { id: true, username: true, role: true } },
        university: { select: { id: true, name: true } },
        _count: { select: { resources: true, bookmarks: true } },
      },
      orderBy: { deletedAt: "desc" },
    });

    const RETENTION_DAYS = 30;
    res.json(folders.map((f) => {
      const daysElapsed = Math.floor((Date.now() - new Date(f.deletedAt).getTime()) / 86400000);
      return { ...f, daysElapsed, daysLeft: Math.max(0, RETENTION_DAYS - daysElapsed) };
    }));
  } catch (error) {
    console.error("Error listing recycle bin:", error);
    res.status(500).json({ error: "Failed to list recycle bin" });
  }
});

// GET /api/folders/archive-suggestions — Own/saved folders idle for 30+ days
// (no reviews and no edits), offered for archiving.
router.get("/archive-suggestions", requireAuth, async (req, res) => {
  try {
    const userId = req.user.sub;
    const cutoff = new Date(Date.now() - 30 * 86400000);
    const [folders, recent] = await Promise.all([
      prisma.folder.findMany({
        where: {
          OR: [{ ownerId: userId }, { folderBookmarks: { some: { userId } } }],
          deletedAt: null,
          updatedAt: { lt: cutoff },
          archivedBy: { none: { userId } },
        },
        select: {
          id: true, name: true, updatedAt: true, ownerId: true,
          resources: { select: { id: true } },
          _count: { select: { resources: true } },
        },
      }).catch(() => []),
      prisma.pdfReviewItem.findMany({
        where: { userId, lastReviewAt: { gte: cutoff } },
        select: { resourceId: true },
        distinct: ["resourceId"],
      }).catch(() => []),
    ]);
    const recentIds = new Set(recent.map((r) => r.resourceId));
    const idleDays = (f) => Math.floor((Date.now() - new Date(f.updatedAt).getTime()) / 86400000);
    const out = folders
      .filter((f) => f._count.resources > 0 && !f.resources.some((r) => recentIds.has(r.id)))
      .map((f) => ({ id: f.id, name: f.name, itemCount: f._count.resources, daysIdle: idleDays(f), own: f.ownerId === userId }))
      .sort((a, b) => b.daysIdle - a.daysIdle)
      .slice(0, 5);
    res.json({ suggestions: out });
  } catch (error) {
    console.error("Error fetching archive suggestions:", error);
    res.status(500).json({ error: "Failed to fetch archive suggestions" });
  }
});

// POST /api/folders/:id/archive — Archive a folder (own or saved). Hides its
// review items from Home, Daily Review and stats until unarchived.
router.post("/:id/archive", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.sub;
    const folder = await prisma.folder.findUnique({ where: { id }, select: { ownerId: true, deletedAt: true } });
    if (!folder || folder.deletedAt) {
      return res.status(404).json({ error: "Folder not found" });
    }
    if (folder.ownerId !== userId) {
      const saved = await prisma.folderBookmark.findUnique({ where: { userId_folderId: { userId, folderId: id } } });
      if (!saved) return res.status(403).json({ error: "You can only archive your own or saved folders" });
    }
    await prisma.userArchivedFolder.upsert({
      where: { userId_folderId: { userId, folderId: id } },
      create: { userId, folderId: id },
      update: {},
    });
    res.json({ success: true, archived: true });
  } catch (error) {
    console.error("Error archiving folder:", error);
    res.status(500).json({ error: "Failed to archive folder" });
  }
});

// DELETE /api/folders/:id/archive — Unarchive.
router.delete("/:id/archive", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    await prisma.userArchivedFolder.deleteMany({ where: { userId: req.user.sub, folderId: id } });
    res.json({ success: true, archived: false });
  } catch (error) {
    console.error("Error unarchiving folder:", error);
    res.status(500).json({ error: "Failed to unarchive folder" });
  }
});

// GET /api/folders/:id — Get folder detail with resources split into shared + mine
router.get("/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.sub;

    const folder = await prisma.folder.findUnique({
      where: { id },
      include: {
        folderDepts: { include: { department: { select: { id: true, name: true, icon: true } } } },
        owner: { select: { id: true, username: true, role: true } },
        university: { select: { id: true, name: true } },
      },
    });

    if (!folder) {
      return res.status(404).json({ error: "Folder not found" });
    }
    if (folder.deletedAt) {
      return res.status(410).json({ error: "This space has been deleted", deleted: true });
    }

    const hasAccess = await canAccessFolder(userId, folder);
    if (!hasAccess) {
      return res.status(403).json({ error: "You don't have access to this folder" });
    }

    // Shared/approved resources (visible to everyone with access).
    // Exams are creator-scoped — other users' exams stay out of the folder.
    const sharedResources = await prisma.resource.findMany({
      where: {
        folderId: folder.id,
        status: "approved",
        NOT: { contentType: "exam", uploadedBy: { not: userId } },
      },
      include: {
        uploader: { select: { id: true, username: true, role: true } },
        _count: { select: { bookmarks: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    // Caller's own resources in this folder (private + pending)
    const myResources = await prisma.resource.findMany({
      where: {
        folderId: folder.id,
        uploadedBy: userId,
        status: { in: ["private", "pending", "rejected"] },
      },
      include: {
        uploader: { select: { id: true, username: true, role: true } },
        _count: { select: { bookmarks: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    // Resources the caller has bookmarked into this folder (only approved or own)
    const bookmarkedResources = await prisma.resourceBookmark.findMany({
      where: {
        userId,
        folderId: folder.id,
        resource: {
          OR: [
            { status: "approved" },
            { uploadedBy: userId },
          ],
          NOT: { contentType: "exam", uploadedBy: { not: userId } },
        },
      },
      include: {
        resource: {
          include: {
            uploader: { select: { id: true, username: true, role: true } },
            _count: { select: { bookmarks: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    // Caller's personal course code override (set on their folder bookmark)
    const myBookmark = await prisma.folderBookmark.findUnique({
      where: { userId_folderId: { userId, folderId: folder.id } },
      select: { courseCode: true },
    }).catch(() => null);

    // Hero-card stats — the client renders Topics + Mastered from these.
    const allFolderResources = [
      ...sharedResources,
      ...myResources,
      ...bookmarkedResources.map((b) => b.resource),
    ];
    const folderResourceIds = [...new Set(allFolderResources.map((r) => r.id))];
    const effectiveCourseCode = folder.courseCode || myBookmark?.courseCode || null;

    const [topicCount, reviewItems] = await Promise.all([
      effectiveCourseCode
        ? prisma.curriculumTopic.count({
            where: { courseCode: effectiveCourseCode, createdBy: userId },
          }).catch(() => 0)
        : Promise.resolve(0),
      folderResourceIds.length
        ? prisma.pdfReviewItem.findMany({
            where: {
              userId,
              resourceId: { in: folderResourceIds },
              itemType: { in: ["mcq", "legacy_mcq"] },
            },
            select: { state: true, stability: true },
          })
        : Promise.resolve([]),
    ]);

    // Total questions across the folder's question sets — resource rows
    // already carry mcqData from the fetches above.
    let totalQuestions = 0;
    for (const r of allFolderResources) {
      if (r.contentType !== "mcq") continue;
      try {
        const arr = typeof r.mcqData === "string" ? JSON.parse(r.mcqData) : r.mcqData;
        if (Array.isArray(arr)) totalQuestions += arr.length;
      } catch { /* unparseable mcqData — skip */ }
    }

    const masteredCount = reviewItems.filter(isMastered).length;
    const masteryPct = totalQuestions > 0 ? Math.round((masteredCount / totalQuestions) * 100) : 0;

    res.json({
      ...folder,
      sharedResources,
      myResources,
      bookmarkedResources: bookmarkedResources.map((b) => b.resource),
      myCourseCode: myBookmark?.courseCode || null,
      topicCount,
      masteryPct,
    });
  } catch (error) {
    console.error("Error fetching folder:", error);
    res.status(500).json({ error: "Failed to fetch folder" });
  }
});

// GET /api/folders/:id/pending — Get pending student contributions (staff only)
router.get("/:id/pending", requireAuth, requireRole("TEACHER", "LECTURER"), async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.sub;

    const folder = await prisma.folder.findUnique({ where: { id } });
    if (!folder || folder.deletedAt) {
      return res.status(404).json({ error: "Folder not found" });
    }

    // Only the folder owner or staff with dept access can see pending
    const hasAccess = await canAccessFolder(userId, folder);
    if (!hasAccess) {
      return res.status(403).json({ error: "You don't have access to this folder" });
    }

    const pending = await prisma.resource.findMany({
      where: {
        folderId: folder.id,
        status: "pending",
      },
      include: {
        uploader: { select: { id: true, username: true, role: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    res.json(pending);
  } catch (error) {
    console.error("Error fetching pending:", error);
    res.status(500).json({ error: "Failed to fetch pending contributions" });
  }
});

// PATCH /api/folders/:id — Update folder (owner only)
router.patch("/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, courseCode, visibility, departmentIds, generateShareToken, level, semester, sectionOrder } = req.body;

    const folder = await prisma.folder.findUnique({ where: { id } });
    if (!folder || folder.deletedAt) {
      return res.status(404).json({ error: "Folder not found" });
    }
    if (folder.ownerId !== req.user.sub) {
      return res.status(403).json({ error: "Only the owner can update this folder" });
    }

    const data = {};
    if (name !== undefined) data.name = name.trim();
    if (courseCode !== undefined) data.courseCode = courseCode?.trim() || null;
    if (level !== undefined) data.level = level || null;
    if (semester !== undefined) data.semester = semester || null;
    if (sectionOrder !== undefined) {
      data.sectionOrder = Array.isArray(sectionOrder)
        ? sectionOrder.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim()).slice(0, 40)
        : [];
    }

    if (visibility !== undefined) {
      const user = await prisma.user.findUnique({
        where: { id: req.user.sub },
        select: { role: true },
      });
      const isStaff = user?.role === "TEACHER" || user?.role === "LECTURER";

      if (visibility === "shared" && !isStaff) {
        return res.status(403).json({ error: "Only teachers/lecturers can create shared folders" });
      }
      data.visibility = visibility;

      // Generate share token if switching to link visibility
      if (visibility === "link" && !folder.shareToken) {
        data.shareToken = await generateFolderShareToken();
      }
    }

    // Handle explicit share token generation request
    if (generateShareToken && !folder.shareToken) {
      data.shareToken = await generateFolderShareToken();
      if (folder.visibility !== "link") data.visibility = "link";
    }

    // Update department assignments if provided
    if (departmentIds !== undefined && data.visibility === "shared") {
      // Replace all department associations
      await prisma.folderDepartment.deleteMany({ where: { folderId: id } });
      if (Array.isArray(departmentIds) && departmentIds.length > 0) {
        await prisma.folderDepartment.createMany({
          data: departmentIds.map((deptId) => ({ folderId: id, departmentId: deptId })),
        });
      }
    }

    const updated = await prisma.folder.update({
      where: { id },
      data,
      include: {
        folderDepts: { include: { department: { select: { id: true, name: true, icon: true } } } },
        owner: { select: { id: true, username: true, role: true } },
        university: { select: { id: true, name: true } },
      },
    });

    res.json(updated);
  } catch (error) {
    console.error("Error updating folder:", error);
    res.status(500).json({ error: error.message || "Failed to update folder" });
  }
});

// POST /api/folders/:id/sections — rename or delete a section in one request.
// Rename moves every owned resource with that section to the new name and
// rewrites sectionOrder; delete drops files back to Unsorted (never destructive)
// and removes the name from sectionOrder.
router.post("/:id/sections", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { action, from } = req.body || {};
    const to = typeof req.body?.to === "string" ? req.body.to.trim().slice(0, 60) : null;
    const section = typeof from === "string" ? from.trim() : "";

    if (!["rename", "delete"].includes(action)) {
      return res.status(400).json({ error: "action must be rename or delete" });
    }
    if (!section) return res.status(400).json({ error: "from is required" });
    if (action === "rename" && !to) return res.status(400).json({ error: "to is required for rename" });

    const folder = await prisma.folder.findUnique({ where: { id } });
    if (!folder || folder.deletedAt) return res.status(404).json({ error: "Folder not found" });
    if (folder.ownerId !== req.user.sub) {
      return res.status(403).json({ error: "Only the owner can manage sections" });
    }

    const newSection = action === "rename" ? to : null;
    const updated = await prisma.resource.updateMany({
      where: { folderId: id, uploadedBy: req.user.sub, section },
      data: { section: newSection },
    });

    // Rewrite sectionOrder: rename swaps the name in place, delete drops it.
    const order = Array.isArray(folder.sectionOrder) ? folder.sectionOrder : [];
    let nextOrder;
    if (action === "rename") {
      nextOrder = order.map((s) => (s === section ? newSection : s));
      if (!nextOrder.includes(newSection)) nextOrder.push(newSection);
    } else {
      nextOrder = order.filter((s) => s !== section);
    }
    nextOrder = [...new Set(nextOrder.filter(Boolean))];
    await prisma.folder.update({ where: { id }, data: { sectionOrder: nextOrder } });

    res.json({ success: true, updated: updated.count, sectionOrder: nextOrder });
  } catch (error) {
    console.error("Error managing folder section:", error);
    res.status(500).json({ error: "Failed to update section" });
  }
});

// DELETE /api/folders/:id — Soft delete folder (owner only, moves to recycle bin for 30 days)
router.delete("/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;

    const folder = await prisma.folder.findUnique({ where: { id } });
    if (!folder) {
      return res.status(404).json({ error: "Folder not found" });
    }
    if (folder.ownerId !== req.user.sub) {
      return res.status(403).json({ error: "Only the owner can delete this folder" });
    }
    if (folder.deletedAt) {
      return res.status(400).json({ error: "Folder is already in the recycle bin" });
    }

    const deletedAt = new Date();
    await prisma.folder.update({ where: { id }, data: { deletedAt } });

    res.json({ success: true, deletedAt, retentionDays: 30 });
  } catch (error) {
    console.error("Error deleting folder:", error);
    res.status(500).json({ error: "Failed to delete folder" });
  }
});

// POST /api/folders/:id/restore — Restore a soft-deleted folder from the recycle bin (owner only)
router.post("/:id/restore", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;

    const folder = await prisma.folder.findUnique({ where: { id } });
    if (!folder) {
      return res.status(404).json({ error: "Folder not found" });
    }
    if (folder.ownerId !== req.user.sub) {
      return res.status(403).json({ error: "Only the owner can restore this folder" });
    }
    if (!folder.deletedAt) {
      return res.status(400).json({ error: "Folder is not in the recycle bin" });
    }

    const restored = await prisma.folder.update({
      where: { id },
      data: { deletedAt: null },
      include: {
        folderDepts: { include: { department: { select: { id: true, name: true, icon: true } } } },
        owner: { select: { id: true, username: true, role: true } },
        university: { select: { id: true, name: true } },
        _count: { select: { resources: true, bookmarks: true } },
      },
    });

    res.json(restored);
  } catch (error) {
    console.error("Error restoring folder:", error);
    res.status(500).json({ error: "Failed to restore folder" });
  }
});

// DELETE /api/folders/:id/purge — Hard delete folder forever (owner only)
router.delete("/:id/purge", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;

    const folder = await prisma.folder.findUnique({ where: { id } });
    if (!folder) {
      return res.status(404).json({ error: "Folder not found" });
    }
    if (folder.ownerId !== req.user.sub) {
      return res.status(403).json({ error: "Only the owner can delete this folder" });
    }

    // Delete the folder's contents with it — no orphaned loose materials.
    await purgeFolderCascade(id);

    res.json({ success: true });
  } catch (error) {
    console.error("Error purging folder:", error);
    res.status(500).json({ error: "Failed to delete folder forever" });
  }
});

// POST /api/folders/:id/bookmark — Bookmark (save) a folder + all its resources to my space
router.post("/:id/bookmark", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.sub;

    const folder = await prisma.folder.findUnique({ where: { id } });
    if (!folder || folder.deletedAt) {
      return res.status(404).json({ error: "Folder not found" });
    }

    // Can only bookmark link-shared or department-shared folders that aren't yours
    if (folder.ownerId === userId) {
      return res.status(400).json({ error: "You own this folder already" });
    }
    if (folder.visibility === "private") {
      return res.status(403).json({ error: "Cannot bookmark a private folder" });
    }

    const bookmark = await prisma.folderBookmark.upsert({
      where: { userId_folderId: { userId, folderId: id } },
      create: { userId, folderId: id },
      update: {},
    });

    // Cascade: bookmark all approved resources inside the folder — except
    // exams owned by someone else (exams are creator-scoped, not copied).
    const resources = await prisma.resource.findMany({
      where: {
        folderId: id,
        status: "approved",
        NOT: { contentType: "exam", uploadedBy: { not: userId } },
      },
      select: { id: true },
    });
    if (resources.length > 0) {
      await prisma.$transaction(
        resources.map((r) =>
          prisma.resourceBookmark.upsert({
            where: { resourceId_userId: { resourceId: r.id, userId } },
            create: { userId, resourceId: r.id, folderId: id },
            update: { folderId: id },
          })
        )
      );
    }

    // Clone the owner's topic skeleton so the bookmarker sees it in the
    // roadmap. Skipped when the bookmarker already has their own skeleton
    // for this courseCode — theirs wins.
    let skeletonCloned = 0;
    if (folder.courseCode) {
      skeletonCloned = await cloneSkeletonForUser(folder.courseCode, folder.ownerId, userId, id)
        .catch((err) => {
          console.error("Skeleton clone on bookmark failed:", err.message);
          return 0;
        });
    }

    res.status(201).json({ ...bookmark, resourcesBookmarked: resources.length, skeletonCloned });
  } catch (error) {
    console.error("Error bookmarking folder:", error);
    res.status(500).json({ error: "Failed to bookmark folder" });
  }
});

// PATCH /api/folders/:id/bookmark — Set the caller's personal course code for a bookmarked folder
// Used when the folder has no courseCode: the bookmarker names it for their own roadmap
router.patch("/:id/bookmark", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.sub;
    const { courseCode } = req.body;

    const bookmark = await prisma.folderBookmark.findUnique({
      where: { userId_folderId: { userId, folderId: id } },
    });
    if (!bookmark) {
      return res.status(404).json({ error: "Folder is not in your space" });
    }

    const updated = await prisma.folderBookmark.update({
      where: { id: bookmark.id },
      data: { courseCode: courseCode?.trim() || null },
    });
    res.json(updated);
  } catch (error) {
    console.error("Error updating folder bookmark:", error);
    res.status(500).json({ error: "Failed to update folder bookmark" });
  }
});

// DELETE /api/folders/:id/bookmark — Remove folder bookmark + unbookmark its resources
router.delete("/:id/bookmark", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.sub;

    // Cascade: unbookmark all approved resources inside the folder (same
    // owner filter as the bookmark cascade — others' exams were never copied)
    const resources = await prisma.resource.findMany({
      where: {
        folderId: id,
        status: "approved",
        NOT: { contentType: "exam", uploadedBy: { not: userId } },
      },
      select: { id: true },
    });
    if (resources.length > 0) {
      await prisma.resourceBookmark.deleteMany({
        where: {
          userId,
          resourceId: { in: resources.map((r) => r.id) },
          folderId: id,
        },
      });
    }

    await prisma.folderBookmark.deleteMany({
      where: { folderId: id, userId },
    });
    res.json({ success: true, resourcesUnbookmarked: resources.length });
  } catch (error) {
    console.error("Error removing folder bookmark:", error);
    res.status(500).json({ error: "Failed to remove bookmark" });
  }
});

export default router;
