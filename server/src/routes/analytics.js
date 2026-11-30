import express from "express";
import { prisma } from "../db.js";
import { requireAuth } from "../middleware/auth.js";

const router = express.Router();

// Lightweight funnel beacon — onboarding step events land in structured logs
// (searchable in Railway) rather than a table: at current volume the question
// is "where do users drop", not per-user analytics. requireAuth keeps junk out.
router.post("/event", requireAuth, express.json(), (req, res) => {
  const { type, step, meta } = req.body || {};
  if (typeof type !== "string" || type.length > 60) return res.status(400).json({ error: "bad event" });
  console.log(JSON.stringify({ kind: "funnel_event", type, step, meta, user: req.user.sub, ts: Date.now() }));
  res.json({ ok: true });
});

router.get("/overview", requireAuth, async (req, res) => {
  const sessions = await prisma.sessionAttempt.findMany({
    where: { userId: req.user.sub },
    orderBy: { createdAt: "desc" },
  });
  const total = sessions.length;
  const avg = total ? sessions.reduce((a, s) => a + s.percentage, 0) / total : 0;
  res.json({
    totalSessions: total,
    averagePercentage: Number(avg.toFixed(2)),
    latest: sessions[0] || null,
  });
});

export default router;
