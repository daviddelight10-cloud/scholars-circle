import express from "express";
import { createClient } from "@supabase/supabase-js";
import { prisma } from "../db.js";
import { requireAuth, requireAdmin, invalidateUserCache } from "../middleware/auth.js";
import { sendPushToUsers, isPushConfigured } from "../lib/pushSender.js";
import { logSecurityEvent } from "../lib/logger.js";
import { invalidatePremium } from "../lib/premium.js";
import { deleteFile } from "../lib/supabaseStorage.js";
import { classifyResourceTags } from "../lib/classifyDocument.js";

const router = express.Router();

// Supabase admin client for user deletion / role metadata updates
const supabaseAdmin = createClient(
  process.env.SUPABASE_URL || "",
  process.env.SUPABASE_SERVICE_ROLE_KEY || "",
  { auth: { autoRefreshToken: false, persistSession: false } }
);

const PLAN_PRICES = { days3: 700, week1: 1200, month1: 4400, semester: 23000 };
const PLAN_DURATIONS = {
  days3: 3 * 864e5,
  week1: 7 * 864e5,
  week2: 14 * 864e5, // legacy — existing subscribers only
  month1: 30 * 864e5,
  semester: 180 * 864e5,
};
const PLAN_LABELS = { days3: "3 Days", week1: "1 Week", week2: "2 Weeks", month1: "1 Month", semester: "6 Months" };
// Monthly-equivalent for MRR estimate
const PLAN_MONTHLY = { days3: 7000, week1: 5143, month1: 4400, semester: 3833 };

const admin = [requireAuth, requireAdmin];

// POST /api/admin/backfill-tags — classify existing untagged documents in
// small batches (default 20 per call). Caller repeats until remaining = 0.
// Each file costs one small AI call unless its content was classified before.
router.post("/backfill-tags", ...admin, async (req, res) => {
  try {
    const limit = Math.min(50, Math.max(1, parseInt(req.body?.limit, 10) || 20));
    const candidates = await prisma.resource.findMany({
      where: {
        tags: { isEmpty: true },
        fileUrl: { not: null },
        contentType: { in: ["pdf", "docx", "pptx", "doc", "txt"] },
      },
      select: { id: true },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
    const remaining = await prisma.resource.count({
      where: {
        tags: { isEmpty: true },
        fileUrl: { not: null },
        contentType: { in: ["pdf", "docx", "pptx", "doc", "txt"] },
      },
    });
    const counts = { tagged: 0, cached: 0, skipped: 0, failed: 0 };
    // Sequential: keeps memory flat and rate limits gentle — this is a
    // background maintenance job, not a hot path.
    for (const c of candidates) {
      const outcome = await classifyResourceTags(c.id);
      counts[outcome] = (counts[outcome] || 0) + 1;
    }
    res.json({ processed: candidates.length, remaining: Math.max(0, remaining - candidates.length), ...counts });
  } catch (error) {
    console.error("Backfill tags error:", error);
    res.status(500).json({ error: "Backfill failed" });
  }
});

function dayKey(d) {
  return new Date(d).toDateString();
}

function lastNDays(n) {
  return Array.from({ length: n }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - (n - 1 - i));
    return d.toDateString();
  });
}

// ─── GET /admin/stats — headline overview aggregates ──────────────────────────
router.get("/stats", ...admin, async (_req, res) => {
  try {
    const now = new Date();
    const d1 = new Date(now); d1.setDate(d1.getDate() - 1);
    const d7 = new Date(now); d7.setDate(d7.getDate() - 7);
    const d14 = new Date(now); d14.setDate(d14.getDate() - 14);
    const d30 = new Date(now); d30.setDate(d30.getDate() - 30);

    const [users, logins30d, openReports, aiCalls30d, resourceCount, questionCount, activeSubs, pendingPayments, revAll, rev30, payCount30, aiCallsToday] =
      await Promise.all([
        prisma.user.findMany({ select: { role: true, createdAt: true, isActivated: true, activationExpiry: true } }),
        prisma.loginEvent.findMany({ where: { createdAt: { gte: d30 } }, select: { userId: true, createdAt: true } }),
        prisma.report.count({ where: { status: "open" } }),
        prisma.aiUsageLog.count({ where: { createdAt: { gte: d30 } } }),
        prisma.resource.count(),
        prisma.question.count(),
        prisma.user.count({ where: { isActivated: true, activationExpiry: { gt: now } } }),
        prisma.user.count({ where: { paymentStatus: "pending", transactionId: { not: null } } }),
        prisma.payment.aggregate({ _sum: { amountNaira: true } }),
        prisma.payment.aggregate({ where: { createdAt: { gte: d30 } }, _sum: { amountNaira: true } }),
        prisma.payment.count({ where: { createdAt: { gte: d30 } } }),
        prisma.aiUsageLog.count({ where: { createdAt: { gte: d1 } } }),
      ]);

    const byRole = { STUDENT: 0, TEACHER: 0, LECTURER: 0 };
    users.forEach((u) => { byRole[u.role] = (byRole[u.role] || 0) + 1; });

    const activeSet = (since) => new Set(logins30d.filter((l) => new Date(l.createdAt) >= since).map((l) => l.userId)).size;

    const days = lastNDays(14);
    const signups14d = days.map((day) => users.filter((u) => dayKey(u.createdAt) === day).length);
    const logins14d = days.map((day) => logins30d.filter((l) => dayKey(l.createdAt) === day).length);

    res.json({
      totalUsers: users.length,
      byRole,
      dau: activeSet(d1),
      wau: activeSet(d7),
      mau: activeSet(d30),
      activeSubs,
      pendingPayments,
      openReports,
      aiCalls30d,
      aiCallsToday,
      totalRevenue: revAll._sum.amountNaira || 0,
      revenue30d: rev30._sum.amountNaira || 0,
      payments30d: payCount30,
      resourceCount,
      questionCount,
      days,
      signups14d,
      logins14d,
    });
  } catch (e) {
    console.error("admin/stats:", e);
    res.status(500).json({ error: "Failed to load stats" });
  }
});

// ─── GET /admin/ai-usage?days=30 — AI cost visibility ─────────────────────────
router.get("/ai-usage", ...admin, async (req, res) => {
  try {
    const days = Math.min(90, Math.max(7, parseInt(req.query.days, 10) || 30));
    const since = new Date();
    since.setDate(since.getDate() - days);

    const logs = await prisma.aiUsageLog.findMany({
      where: { createdAt: { gte: since } },
      select: { userId: true, endpoint: true, provider: true, createdAt: true },
    });

    const dayLabels = lastNDays(Math.min(days, 30));
    const perDay = dayLabels.map((day) => logs.filter((l) => dayKey(l.createdAt) === day).length);

    const byEndpoint = {};
    const byProvider = {};
    const byModel = {};
    const byUser = {};
    logs.forEach((l) => {
      const ep = l.endpoint || "unknown";
      byEndpoint[ep] = (byEndpoint[ep] || 0) + 1;
      const pv = l.provider || "openrouter";
      byProvider[pv] = (byProvider[pv] || 0) + 1;
      if (l.model) byModel[l.model] = (byModel[l.model] || 0) + 1;
      byUser[l.userId] = (byUser[l.userId] || 0) + 1;
    });

    // Plan-tier split: is AI spend coming from paying users or free-tier users?
    // One batched fetch over every distinct caller — bounded by actual usage.
    const callerIds = Object.keys(byUser);
    const now = new Date();
    const callers = callerIds.length
      ? await prisma.user.findMany({
          where: { id: { in: callerIds } },
          select: { id: true, username: true, email: true, isActivated: true, activationExpiry: true, role: true },
        })
      : [];
    const callerMap = Object.fromEntries(callers.map((u) => [u.id, u]));
    const isPremium = (u) => u?.isActivated && u?.activationExpiry && new Date(u.activationExpiry) > now;
    let premiumCalls = 0, freeCalls = 0;
    callerIds.forEach((id) => {
      if (isPremium(callerMap[id])) premiumCalls += byUser[id];
      else freeCalls += byUser[id];
    });

    const topIds = Object.entries(byUser).sort((a, b) => b[1] - a[1]).slice(0, 10);
    const userMap = Object.fromEntries(callers.map((u) => [u.id, u]));

    res.json({
      total: logs.length,
      days: dayLabels,
      perDay,
      avgPerDay: Math.round((logs.length / days) * 10) / 10,
      uniqueUsers: callerIds.length,
      premiumCalls,
      freeCalls,
      byEndpoint: Object.entries(byEndpoint).sort((a, b) => b[1] - a[1]).map(([endpoint, count]) => ({ endpoint, count })),
      byProvider,
      byModel: Object.entries(byModel).sort((a, b) => b[1] - a[1]).map(([model, count]) => ({ model, count })),
      topUsers: topIds.map(([id, count]) => ({
        ...(userMap[id] || { id, username: "?" }),
        count,
        premium: !!isPremium(callerMap[id]),
      })),
    });
  } catch (e) {
    console.error("admin/ai-usage:", e);
    res.status(500).json({ error: "Failed to load AI usage" });
  }
});

// ─── GET /admin/revenue — subscriber + payment picture ────────────────────────
// Two lenses, honestly separated:
//  - Subscriber state: who's active/expired/expiring, from user rows (complete history)
//  - Money: the Payment ledger, which only exists since its deploy — revenue
//    figures are exact from that point forward, absent before. ledgerSince tells
//    the UI when recording started so it can say so.
router.get("/revenue", ...admin, async (_req, res) => {
  try {
    const now = new Date();
    const in7 = new Date(now); in7.setDate(in7.getDate() + 7);
    const d1 = new Date(now); d1.setHours(0, 0, 0, 0);
    const d7 = new Date(now); d7.setDate(d7.getDate() - 7);
    const d30 = new Date(now); d30.setDate(d30.getDate() - 30);

    const [subs, payments, pending, totalUsers, everActivated] = await Promise.all([
      prisma.user.findMany({
        where: { isActivated: true, planType: { not: null } },
        select: {
          id: true, username: true, email: true, planType: true,
          paymentStatus: true, activationExpiry: true, activatedAt: true, transactionId: true,
        },
        orderBy: { activationExpiry: "asc" },
      }),
      prisma.payment.findMany({
        select: { userId: true, reference: true, plan: true, amountNaira: true, source: true, createdAt: true },
        orderBy: { createdAt: "desc" },
      }),
      prisma.user.findMany({
        where: { paymentStatus: "pending", transactionId: { not: null } },
        select: { id: true, username: true, email: true, planType: true, transactionId: true, updatedAt: true },
        orderBy: { updatedAt: "desc" },
        take: 50,
      }),
      prisma.user.count({ where: { role: "STUDENT" } }),
      prisma.user.count({ where: { activatedAt: { not: null } } }),
    ]);

    const active = subs.filter((s) => s.activationExpiry && new Date(s.activationExpiry) > now);
    const expired = subs.filter((s) => !s.activationExpiry || new Date(s.activationExpiry) <= now);
    const expiringSoon = active.filter((s) => new Date(s.activationExpiry) <= in7);

    const byPlan = {};
    let mrr = 0;
    active.forEach((s) => {
      byPlan[s.planType] = (byPlan[s.planType] || 0) + 1;
      mrr += PLAN_MONTHLY[s.planType] || 0;
    });

    // ── Ledger aggregations ──
    const sum = (rows) => rows.reduce((acc, p) => acc + p.amountNaira, 0);
    const totalRevenue = sum(payments);
    const revenue30d = sum(payments.filter((p) => new Date(p.createdAt) >= d30));
    const revenue7d = sum(payments.filter((p) => new Date(p.createdAt) >= d7));
    const revenueToday = sum(payments.filter((p) => new Date(p.createdAt) >= d1));

    const revenueByPlan = {};
    const countByPlan = {};
    payments.forEach((p) => {
      revenueByPlan[p.plan] = (revenueByPlan[p.plan] || 0) + p.amountNaira;
      countByPlan[p.plan] = (countByPlan[p.plan] || 0) + 1;
    });

    const days = lastNDays(30);
    const revenueSeries = days.map((day) =>
      payments.filter((p) => dayKey(p.createdAt) === day).reduce((acc, p) => acc + p.amountNaira, 0)
    );

    // Repeat-purchase rate among ledger payers
    const payerCounts = {};
    payments.forEach((p) => { payerCounts[p.userId] = (payerCounts[p.userId] || 0) + 1; });
    const payers = Object.keys(payerCounts).length;
    const repeatPayers = Object.values(payerCounts).filter((c) => c > 1).length;

    // Per-user totals for the recent-payments table + subscriber lifetime value
    const userIds = [...new Set(payments.slice(0, 20).map((p) => p.userId))];
    const paymentUsers = userIds.length
      ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, username: true, email: true } })
      : [];
    const userMap = Object.fromEntries(paymentUsers.map((u) => [u.id, u]));

    res.json({
      activeCount: active.length,
      expiredCount: expired.length,
      expiringSoon,
      byPlan,
      mrr,
      pendingVerification: pending,
      planLabels: PLAN_LABELS,
      planPrices: PLAN_PRICES,
      // Ledger-backed money stats (exact from ledgerSince forward)
      ledgerSince: payments.length ? payments[payments.length - 1].createdAt : null,
      totalRevenue,
      revenue30d,
      revenue7d,
      revenueToday,
      revenueByPlan,
      countByPlan,
      paymentCount: payments.length,
      days,
      revenueSeries,
      uniquePayers: payers,
      repeatPayers,
      conversionRate: totalUsers ? Math.round((everActivated / totalUsers) * 1000) / 10 : 0,
      recentPayments: payments.slice(0, 20).map((p) => ({
        ...p,
        user: userMap[p.userId] || null,
      })),
    });
  } catch (e) {
    console.error("admin/revenue:", e);
    res.status(500).json({ error: "Failed to load revenue" });
  }
});

// ─── GET /admin/referrals — referral oversight ────────────────────────────────
router.get("/referrals", ...admin, async (_req, res) => {
  try {
    const top = await prisma.user.findMany({
      where: { referralsGiven: { some: {} } },
      select: {
        id: true, username: true, email: true, referralCode: true, referralBankedDays: true,
        _count: { select: { referralsGiven: true } },
      },
      orderBy: { referralsGiven: { _count: "desc" } },
      take: 15,
    });
    const recent = await prisma.referral.findMany({
      orderBy: { createdAt: "desc" },
      take: 20,
      include: {
        referrer: { select: { username: true, email: true } },
        referee: { select: { username: true, email: true, createdAt: true } },
      },
    });
    res.json({ top, recent });
  } catch (e) {
    console.error("admin/referrals:", e);
    res.status(500).json({ error: "Failed to load referrals" });
  }
});

// ─── GET /admin/reports — moderation queue ────────────────────────────────────
router.get("/reports", ...admin, async (req, res) => {
  try {
    const status = ["open", "reviewed", "dismissed"].includes(req.query.status) ? req.query.status : undefined;
    const reports = await prisma.report.findMany({
      where: status ? { status } : {},
      orderBy: { createdAt: "desc" },
      take: 200,
      include: { reporter: { select: { id: true, username: true, email: true } } },
    });

    // Resolve target titles for display
    const resIds = reports.filter((r) => r.targetType === "resource").map((r) => r.targetId);
    const folderIds = reports.filter((r) => r.targetType === "folder").map((r) => r.targetId);
    const [resources, folders] = await Promise.all([
      resIds.length ? prisma.resource.findMany({ where: { id: { in: resIds } }, select: { id: true, title: true, shareToken: true, subject: true, uploader: { select: { username: true } } } }) : [],
      folderIds.length ? prisma.folder.findMany({ where: { id: { in: folderIds } }, select: { id: true, name: true, shareToken: true, subject: true } }) : [],
    ]);
    const resMap = Object.fromEntries(resources.map((r) => [r.id, r]));
    const folderMap = Object.fromEntries(folders.map((f) => [f.id, f]));

    res.json(reports.map((r) => ({
      ...r,
      target: r.targetType === "resource" ? resMap[r.targetId] || null : folderMap[r.targetId] || null,
    })));
  } catch (e) {
    console.error("admin/reports:", e);
    res.status(500).json({ error: "Failed to load reports" });
  }
});

// ─── PATCH /admin/reports/:id — mark reviewed / dismissed / reopen ────────────
router.patch("/reports/:id", ...admin, async (req, res) => {
  try {
    const status = req.body.status;
    if (!["open", "reviewed", "dismissed"].includes(status)) {
      return res.status(400).json({ error: "Invalid status" });
    }
    const report = await prisma.report.update({ where: { id: req.params.id }, data: { status } });
    res.json(report);
  } catch (e) {
    console.error("admin/reports patch:", e);
    res.status(500).json({ error: "Failed to update report" });
  }
});

// ─── DELETE /admin/folders/:id — staff folder moderation (soft delete) ─────────
router.delete("/folders/:id", ...admin, async (req, res) => {
  try {
    const folder = await prisma.folder.update({
      where: { id: req.params.id },
      data: { deletedAt: new Date() },
    });
    logSecurityEvent(req.user.sub, "admin_folder_deleted", { folder: folder.id }, req);
    res.json({ ok: true });
  } catch (e) {
    console.error("admin/folder delete:", e);
    res.status(500).json({ error: "Failed to delete folder" });
  }
});

// ─── GET /admin/content — recent uploads for oversight ────────────────────────
router.get("/content", ...admin, async (_req, res) => {
  try {
    const resources = await prisma.resource.findMany({
      orderBy: { createdAt: "desc" },
      take: 40,
      select: {
        id: true, title: true, subject: true, contentType: true, status: true,
        viewCount: true, flagCount: true, createdAt: true, shareToken: true,
        uploader: { select: { id: true, username: true, email: true } },
      },
    });
    res.json(resources);
  } catch (e) {
    console.error("admin/content:", e);
    res.status(500).json({ error: "Failed to load content" });
  }
});

// ─── GET /admin/resources — searchable material moderation list ───────────────
// ?q= matches title / subject / course code / uploader username or email.
// ?status=all|approved|private|rejected|pending — default all. ?page=0-based.
router.get("/resources", ...admin, async (req, res) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 80) : "";
    const status = ["approved", "private", "rejected", "pending"].includes(req.query.status) ? req.query.status : undefined;
    const page = Math.max(0, parseInt(req.query.page, 10) || 0);
    const take = 50;

    const where = {
      ...(status && { status }),
      ...(q && {
        OR: [
          { title: { contains: q, mode: "insensitive" } },
          { subject: { contains: q, mode: "insensitive" } },
          { courseCode: { contains: q, mode: "insensitive" } },
          { uploader: { username: { contains: q, mode: "insensitive" } } },
          { uploader: { email: { contains: q, mode: "insensitive" } } },
        ],
      }),
    };

    const [items, total] = await Promise.all([
      prisma.resource.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: page * take,
        take,
        select: {
          id: true, title: true, subject: true, courseCode: true, contentType: true,
          status: true, linkShared: true, shareToken: true, flagCount: true,
          viewCount: true, createdAt: true,
          uploader: { select: { id: true, username: true, email: true } },
          _count: { select: { derivedResources: true } },
        },
      }),
      prisma.resource.count({ where }),
    ]);

    res.json({ items, total, page, take });
  } catch (e) {
    console.error("admin/resources:", e);
    res.status(500).json({ error: "Failed to load materials" });
  }
});

// ─── PATCH /admin/resources/:id/status — approve / private / reject ───────────
// private hides from community but the uploader's link keeps working;
// rejected also kills the link for non-owners (token route 404s).
const MOD_STATUSES = ["approved", "private", "rejected", "pending"];
router.patch("/resources/:id/status", ...admin, async (req, res) => {
  try {
    const { status } = req.body || {};
    if (!MOD_STATUSES.includes(status)) {
      return res.status(400).json({ error: "status must be approved | private | rejected | pending" });
    }
    const updated = await prisma.resource.update({
      where: { id: req.params.id },
      data: { status },
      select: { id: true, title: true, status: true },
    });
    logSecurityEvent(req.user.sub, "admin_resource_status", { resource: updated.id, status }, req);
    res.json(updated);
  } catch (e) {
    console.error("admin/resource status:", e);
    if (e.code === "P2025") return res.status(404).json({ error: "Resource not found" });
    res.status(500).json({ error: "Failed to update status" });
  }
});

// ─── DELETE /admin/resources/:id — hard delete + derived tools ────────────────
// A takedown removes the source AND its AI-derived variants (summaries, MCQ
// sets, flashcards) — otherwise infringing content survives in saved spaces.
router.delete("/resources/:id", ...admin, async (req, res) => {
  try {
    const source = await prisma.resource.findUnique({
      where: { id: req.params.id },
      select: { id: true, title: true, storagePath: true, derivedResources: { select: { id: true, storagePath: true } } },
    });
    if (!source) return res.status(404).json({ error: "Resource not found" });

    // Storage cleanup first — rows go after (paths captured while they exist).
    const paths = [source.storagePath, ...source.derivedResources.map((d) => d.storagePath)].filter(Boolean);
    await Promise.all(paths.map((p) => deleteFile(p).catch((e) => console.warn("storage delete failed:", e.message))));

    await prisma.resource.deleteMany({
      where: { OR: [{ id: source.id }, { sourceResourceId: source.id }] },
    });

    logSecurityEvent(req.user.sub, "admin_resource_deleted", { resource: source.id, title: source.title, derivedRemoved: source.derivedResources.length }, req);
    res.json({ ok: true, derivedRemoved: source.derivedResources.length });
  } catch (e) {
    console.error("admin/resource delete:", e);
    res.status(500).json({ error: "Failed to delete resource" });
  }
});

// ─── GET /admin/users/:id — full user detail for the drawer ───────────────────
router.get("/users/:id", ...admin, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.params.id },
      select: {
        id: true, email: true, username: true, fullName: true, role: true,
        createdAt: true, updatedAt: true, isActivated: true, activatedAt: true,
        activatedBy: true, activationExpiry: true, planType: true,
        paymentStatus: true, transactionId: true, referralCode: true,
        referralBankedDays: true, referredById: true,
        progress: true,
        referredBy: { select: { username: true } },
        _count: {
          select: {
            loginEvents: true, referralsGiven: true, chatHistory: true,
            flashcards: true, classroomMembers: true,
          },
        },
      },
    });
    if (!user) return res.status(404).json({ error: "User not found" });

    const since = new Date();
    since.setDate(since.getDate() - 30);
    const [lastLogin, aiCalls30d, uploads, recentLogins] = await Promise.all([
      prisma.loginEvent.findFirst({ where: { userId: user.id }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
      prisma.aiUsageLog.count({ where: { userId: user.id, createdAt: { gte: since } } }),
      prisma.resource.count({ where: { uploadedBy: user.id } }),
      prisma.loginEvent.findMany({
        where: { userId: user.id },
        orderBy: { createdAt: "desc" },
        take: 8,
        select: { createdAt: true, ip: true, userAgent: true },
      }),
    ]);

    let activatedByUsername = null;
    if (user.activatedBy) {
      const t = await prisma.user.findUnique({ where: { id: user.activatedBy }, select: { username: true } });
      activatedByUsername = t?.username || null;
    }

    res.json({ ...user, lastLoginAt: lastLogin?.createdAt || null, aiCalls30d, uploads, activatedByUsername, recentLogins });
  } catch (e) {
    console.error("admin/user detail:", e);
    res.status(500).json({ error: "Failed to load user" });
  }
});

// ─── PATCH /admin/users/:id/role — change a user's role ───────────────────────
router.patch("/users/:id/role", ...admin, async (req, res) => {
  try {
    const { role } = req.body;
    if (!["STUDENT", "LECTURER", "TEACHER"].includes(role)) {
      return res.status(400).json({ error: "Invalid role" });
    }
    if (req.params.id === req.user.sub) {
      return res.status(400).json({ error: "You cannot change your own role" });
    }
    const user = await prisma.user.update({ where: { id: req.params.id }, data: { role } });
    if (user.supabaseId) {
      invalidateUserCache(user.supabaseId);
      supabaseAdmin.auth.admin.updateUserById(user.supabaseId, {
        app_metadata: { prismaId: user.id, role },
      }).catch((e) => console.warn("Supabase role sync failed:", e.message));
    }
    logSecurityEvent(req.user.sub, "admin_role_change", { targetUser: user.id, role }, req);
    res.json({ id: user.id, role: user.role });
  } catch (e) {
    console.error("admin/role:", e);
    res.status(500).json({ error: "Failed to change role" });
  }
});

// ─── DELETE /admin/users/:id — delete a user account ──────────────────────────
router.delete("/users/:id", ...admin, async (req, res) => {
  try {
    const target = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!target) return res.status(404).json({ error: "User not found" });
    if (target.id === req.user.sub) return res.status(400).json({ error: "You cannot delete your own account" });
    if (target.role === "TEACHER") return res.status(400).json({ error: "Teacher accounts cannot be deleted here" });

    if (target.supabaseId) {
      const { error } = await supabaseAdmin.auth.admin.deleteUserById(target.supabaseId);
      if (error) console.warn("Supabase delete failed:", error.message);
    }
    await prisma.user.delete({ where: { id: target.id } });
    if (target.supabaseId) invalidateUserCache(target.supabaseId);
    logSecurityEvent(req.user.sub, "admin_user_deleted", { targetUser: target.id, email: target.email }, req);
    res.json({ ok: true });
  } catch (e) {
    console.error("admin/delete user:", e);
    res.status(500).json({ error: "Failed to delete user" });
  }
});

// ─── POST /admin/broadcast — push notification to a role / everyone ────────────
router.post("/broadcast", ...admin, async (req, res) => {
  try {
    const { title, body, targetRole } = req.body;
    if (!title?.trim()) return res.status(400).json({ error: "Title is required" });
    if (!isPushConfigured()) return res.status(503).json({ error: "Push notifications are not configured on this server" });

    const where = targetRole && ["STUDENT", "LECTURER", "TEACHER"].includes(targetRole) ? { role: targetRole } : {};
    const users = await prisma.user.findMany({ where, select: { id: true } });
    const result = await sendPushToUsers(users.map((u) => u.id), {
      title: title.trim(),
      body: (body || "").trim(),
      tag: "admin-broadcast",
      data: { tab: "home" },
    });
    logSecurityEvent(req.user.sub, "admin_broadcast", { title, targetRole: targetRole || "all", ...result }, req);
    res.json(result);
  } catch (e) {
    console.error("admin/broadcast:", e);
    res.status(500).json({ error: "Broadcast failed" });
  }
});

// ─── GET /admin/activity — security/admin audit trail ─────────────────────────
router.get("/activity", ...admin, async (_req, res) => {
  try {
    const events = await prisma.securityEvent.findMany({
      orderBy: { createdAt: "desc" },
      take: 200,
    });
    const actorIds = [...new Set(events.map((e) => e.userId).filter(Boolean))];
    const targetIds = [...new Set(events.map((e) => e.details?.targetUser).filter(Boolean))];
    const users = await prisma.user.findMany({
      where: { id: { in: [...new Set([...actorIds, ...targetIds])] } },
      select: { id: true, username: true, email: true },
    });
    const userMap = Object.fromEntries(users.map((u) => [u.id, u.username || u.email]));
    res.json(events.map((e) => ({
      ...e,
      actor: e.userId ? userMap[e.userId] || "system" : "system",
      target: e.details?.targetUser ? userMap[e.details.targetUser] || e.details.targetUser : null,
    })));
  } catch (e) {
    console.error("admin/activity:", e);
    res.status(500).json({ error: "Failed to load activity" });
  }
});

// ─── GET /admin/shared-ips — detect accounts sharing an IP (30d) ──────────────
router.get("/shared-ips", ...admin, async (_req, res) => {
  try {
    const since = new Date();
    since.setDate(since.getDate() - 30);
    const events = await prisma.loginEvent.findMany({
      where: { createdAt: { gte: since }, ip: { not: null } },
      select: { ip: true, userId: true },
    });
    const byIp = {};
    events.forEach((e) => {
      (byIp[e.ip] = byIp[e.ip] || new Set()).add(e.userId);
    });
    const shared = Object.entries(byIp)
      .filter(([, set]) => set.size >= 3)
      .map(([ip, set]) => ({ ip, userIds: [...set] }))
      .sort((a, b) => b.userIds.length - a.userIds.length)
      .slice(0, 20);
    const allIds = [...new Set(shared.flatMap((s) => s.userIds))];
    const users = allIds.length
      ? await prisma.user.findMany({ where: { id: { in: allIds } }, select: { id: true, username: true, email: true, role: true } })
      : [];
    const userMap = Object.fromEntries(users.map((u) => [u.id, u]));
    res.json(shared.map((s) => ({
      ip: s.ip,
      count: s.userIds.length,
      users: s.userIds.map((id) => userMap[id] || { id, username: "?" }),
    })));
  } catch (e) {
    console.error("admin/shared-ips:", e);
    res.status(500).json({ error: "Failed to load shared IPs" });
  }
});

// ─── POST /admin/users/:id/approve-payment — manual activation ────────────────
// Mirrors the /payment/verify success path: stacks onto a live subscription,
// applies banked referral days, marks payment verified.
router.post("/users/:id/approve-payment", ...admin, async (req, res) => {
  try {
    const target = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!target) return res.status(404).json({ error: "User not found" });

    const plan = PLAN_DURATIONS[req.body.plan] ? req.body.plan : (target.planType && PLAN_DURATIONS[target.planType] ? target.planType : "month1");
    const now = new Date();
    const baseDate = (target.isActivated && target.activationExpiry && new Date(target.activationExpiry) > now)
      ? new Date(target.activationExpiry)
      : now;
    let expiryDate = new Date(baseDate.getTime() + PLAN_DURATIONS[plan]);

    // Apply banked referral days like the real payment flow does
    const banked = target.referralBankedDays || 0;
    if (banked > 0) {
      expiryDate = new Date(expiryDate.getTime() + banked * 864e5);
    }

    const updated = await prisma.user.update({
      where: { id: target.id },
      data: {
        isActivated: true,
        activatedAt: target.activatedAt || now,
        activationExpiry: expiryDate,
        planType: plan,
        paymentStatus: "verified",
        referralBankedDays: 0,
      },
      select: { id: true, username: true, isActivated: true, planType: true, activationExpiry: true },
    });
    invalidatePremium(target.id);

    // Ledger row for manual approvals — keyed off the user's transactionId when
    // one exists (a real Paystack reference admin is confirming), otherwise a
    // synthetic `admin-` reference. Priced at the standard plan price since no
    // gateway amount exists for manual approvals.
    const reference = target.transactionId || `admin-${target.id}-${now.getTime()}`;
    prisma.payment.upsert({
      where: { reference },
      update: {},
      create: { userId: target.id, reference, plan, amountNaira: PLAN_PRICES[plan] || 0, source: "admin" },
    }).catch((e) => console.warn("[admin] payment ledger write failed:", e?.message));

    logSecurityEvent(req.user.sub, "admin_payment_approved", { targetUser: target.id, plan, bankedDaysApplied: banked }, req);
    res.json(updated);
  } catch (e) {
    console.error("admin/approve-payment:", e);
    res.status(500).json({ error: "Failed to approve payment" });
  }
});

// ─── POST /admin/users/:id/reject-payment — mark payment rejected ─────────────
router.post("/users/:id/reject-payment", ...admin, async (req, res) => {
  try {
    const target = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!target) return res.status(404).json({ error: "User not found" });
    const updated = await prisma.user.update({
      where: { id: target.id },
      data: { paymentStatus: "rejected" },
      select: { id: true, username: true, paymentStatus: true },
    });
    logSecurityEvent(req.user.sub, "admin_payment_rejected", { targetUser: target.id }, req);
    res.json(updated);
  } catch (e) {
    console.error("admin/reject-payment:", e);
    res.status(500).json({ error: "Failed to reject payment" });
  }
});

export default router;
