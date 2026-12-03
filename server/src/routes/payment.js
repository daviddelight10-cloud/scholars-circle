import { Router } from "express";
import { createHmac } from "crypto";
import { prisma } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { invalidatePremium } from "../lib/premium.js";

const router = Router();

const PLAN_DURATIONS = {
  days3: 3 * 24 * 60 * 60 * 1000,
  week1: 7 * 24 * 60 * 60 * 1000,
  week2: 14 * 24 * 60 * 60 * 1000, // legacy — kept for existing subscribers
  month1: 30 * 24 * 60 * 60 * 1000,
  semester: 180 * 24 * 60 * 60 * 1000,
};

const PLAN_PRICES = { days3: 700, week1: 1200, month1: 4400, semester: 23000 };
const VALID_PLANS = ["days3", "week1", "month1", "semester"];

// Apply a user's banked referral days on top of a freshly purchased plan,
// then zero the bank. Returns the adjusted expiry date.
async function applyBankedReferralDays(userId, expiryDate) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { referralBankedDays: true },
  });
  const banked = user?.referralBankedDays || 0;
  if (banked <= 0) return expiryDate;
  const adjusted = new Date(expiryDate.getTime() + banked * 24 * 60 * 60 * 1000);
  await prisma.user.update({
    where: { id: userId },
    data: { referralBankedDays: 0 },
  });
  console.log(`[payment] Applied ${banked} banked referral day(s) for user ${userId}`);
  return adjusted;
}

function calcExpiry(plan, fromDate = new Date()) {
  return new Date(fromDate.getTime() + (PLAN_DURATIONS[plan] || PLAN_DURATIONS.month1));
}

// POST /payment/verify — verify Paystack payment and activate user
router.post("/verify", requireAuth, async (req, res) => {
  try {
    const { reference, plan, activationKey } = req.body;

    if (!reference || !plan) {
      return res.status(400).json({ error: "Missing payment reference or plan" });
    }

    if (!VALID_PLANS.includes(plan)) {
      return res.status(400).json({ error: "Invalid plan" });
    }

    // Verify with Paystack (retry up to 3 times — Paystack API can have a delay after popup success)
    const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY;
    if (!PAYSTACK_SECRET) {
      return res.status(500).json({ error: "Payment provider not configured" });
    }

    let verifyData = null;
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const verifyRes = await fetch(`https://api.paystack.co/transaction/verify/${reference}`, {
          headers: { Authorization: `Bearer ${PAYSTACK_SECRET}` },
        });
        verifyData = await verifyRes.json();
        if (verifyData.status && verifyData.data?.status === "success") break;
        lastError = `Paystack returned status=${verifyData.data?.status || "unknown"}`;
      } catch (fetchErr) {
        lastError = fetchErr.message;
      }
      if (attempt < 3) await new Promise((r) => setTimeout(r, 2000));
    }

    if (!verifyData || !verifyData.status || verifyData.data?.status !== "success") {
      console.error("Paystack verification failed after retries:", { reference, lastError, verifyData });
      return res.status(400).json({ error: `Payment not verified. ${lastError || "Please try again."}` });
    }

    const amountPaid = verifyData.data.amount / 100; // Paystack returns kobo

    if (amountPaid < PLAN_PRICES[plan]) {
      return res.status(400).json({ error: `Insufficient payment. Expected ₦${PLAN_PRICES[plan]}, got ₦${amountPaid}` });
    }

    const now = new Date();

    // Atomically claim this transaction reference — prevents double activation
    // when both /verify (frontend onSuccess) and /webhook (Paystack server) fire.
    // Only the first writer wins; the second sees transactionId already matches and skips.
    // OR null needed because SQL NULL != value is NULL (not true), so first-time payers would be skipped.
    const claim = await prisma.user.updateMany({
      where: { id: req.user.sub, OR: [{ transactionId: null }, { transactionId: { not: reference } }] },
      data: { transactionId: reference },
    });

    if (claim.count === 0) {
      // This reference was already processed — return existing state without stacking
      const existing = await prisma.user.findUnique({
        where: { id: req.user.sub },
        select: { id: true, isActivated: true, planType: true, activationExpiry: true, username: true, role: true },
      });
      // No new token — Supabase handles tokens. Frontend refreshes via /auth/refresh.
      return res.json({ activated: true, user: existing });
    }

    // We won the claim — safe to stack expiry onto existing plan if still active
    const currentUser = await prisma.user.findUnique({
      where: { id: req.user.sub },
      select: { activationExpiry: true, isActivated: true },
    });

    const baseDate = (currentUser?.isActivated && currentUser?.activationExpiry && new Date(currentUser.activationExpiry) > now)
      ? new Date(currentUser.activationExpiry)
      : now;
    let expiryDate = calcExpiry(plan, baseDate);
    expiryDate = await applyBankedReferralDays(req.user.sub, expiryDate);

    // Activate user
    const updated = await prisma.user.update({
      where: { id: req.user.sub },
      data: {
        isActivated: true,
        activatedAt: now,
        activationExpiry: expiryDate,
        planType: plan,
        paymentStatus: "verified",
      },
      select: { id: true, isActivated: true, planType: true, activationExpiry: true, username: true, role: true },
    });
    invalidatePremium(req.user.sub);

    // Ledger row — upsert on reference so a concurrent webhook delivery of the
    // same charge can never double-count revenue.
    prisma.payment.upsert({
      where: { reference },
      update: {},
      create: { userId: req.user.sub, reference, plan, amountNaira: amountPaid, source: "verify" },
    }).catch((e) => console.warn("[payment] ledger write failed:", e?.message));

    // No new token — Supabase handles tokens. Frontend refreshes via /auth/refresh.
    res.json({ activated: true, user: updated });
  } catch (err) {
    console.error("Payment verification error:", err);
    res.status(500).json({ error: "Verification failed. Please contact support." });
  }
});

// POST /payment/webhook — Paystack webhook for charge.success events
// NOTE: This route must receive the RAW body for signature verification.
// In index.js, express.json({ verify: ... }) captures req.rawBody for us.
router.post("/webhook", async (req, res) => {
  try {
    const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY;
    if (!PAYSTACK_SECRET) {
      return res.status(500).json({ error: "Payment provider not configured" });
    }

    // Verify webhook signature using raw body
    const rawBody = req.rawBody || JSON.stringify(req.body);
    const hash = createHmac("sha512", PAYSTACK_SECRET)
      .update(rawBody)
      .digest("hex");

    if (hash !== req.headers["x-paystack-signature"]) {
      console.warn("Webhook: Invalid signature");
      return res.status(401).json({ error: "Invalid signature" });
    }

    const event = req.body.event;
    if (event === "charge.success") {
      const { reference, metadata } = req.body.data;
      const plan = metadata?.plan;
      const activationKey = metadata?.activationKey;
      const userId = metadata?.userId;

      if (!plan || !VALID_PLANS.includes(plan)) {
        console.log("Webhook: Invalid plan in metadata", metadata);
        return res.status(200).json({ status: "ok" });
      }

      // Verify amount paid matches plan price
      const amountPaid = (req.body.data.amount || 0) / 100;
      if (amountPaid < PLAN_PRICES[plan]) {
        console.log("Webhook: Insufficient payment", { reference, plan, amountPaid, expected: PLAN_PRICES[plan] });
        return res.status(200).json({ status: "ok" });
      }

      // Find user by activationKey or userId
      let user;
      if (activationKey) {
        user = await prisma.user.findUnique({ where: { activationKey } });
      } else if (userId) {
        user = await prisma.user.findUnique({ where: { id: userId } });
      }

      if (!user) {
        console.log("Webhook: User not found", { activationKey, userId });
        return res.status(200).json({ status: "ok" });
      }

      // Atomically claim this transaction reference — prevents double activation
      // when both /verify (frontend) and /webhook (Paystack) fire concurrently.
      // OR null needed because SQL NULL != value is NULL (not true), so first-time payers would be skipped.
      const claim = await prisma.user.updateMany({
        where: { id: user.id, OR: [{ transactionId: null }, { transactionId: { not: reference } }] },
        data: { transactionId: reference },
      });

      if (claim.count === 0) {
        // Already processed by /verify or a previous webhook delivery — skip
        console.log("Webhook: Transaction already processed, skipping", { reference });
        return res.status(200).json({ status: "ok" });
      }

      const now = new Date();

      // Re-fetch user after claim to get current activation state
      const freshUser = await prisma.user.findUnique({
        where: { id: user.id },
        select: { isActivated: true, activationExpiry: true },
      });

      // If user is still active and expiry is in the future, add days to existing expiry
      const baseDate = (freshUser?.isActivated && freshUser?.activationExpiry && new Date(freshUser.activationExpiry) > now)
        ? new Date(freshUser.activationExpiry)
        : now;
      let expiryDate = calcExpiry(plan, baseDate);
      expiryDate = await applyBankedReferralDays(user.id, expiryDate);

      // Activate user
      await prisma.user.update({
        where: { id: user.id },
        data: {
          isActivated: true,
          activatedAt: now,
          activationExpiry: expiryDate,
          planType: plan,
          paymentStatus: "verified",
        },
      });
      invalidatePremium(user.id);

      // Ledger row — see /verify; upsert dedupes the verify+webhook double-fire.
      prisma.payment.upsert({
        where: { reference },
        update: {},
        create: { userId: user.id, reference, plan, amountNaira: amountPaid, source: "webhook" },
      }).catch((e) => console.warn("[payment] ledger write failed:", e?.message));

      console.log("Webhook: User activated", { userId: user.id, plan, reference });
    }

    res.status(200).json({ status: "ok" });
  } catch (err) {
    console.error("Webhook error:", err);
    res.status(500).json({ error: "Webhook processing failed" });
  }
});

// GET /payment/status — check current activation status
router.get("/status", requireAuth, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.sub },
      select: {
        isActivated: true,
        activatedAt: true,
        activationExpiry: true,
        planType: true,
        paymentStatus: true,
      },
    });

    if (!user) return res.status(404).json({ error: "User not found" });

    // Check if activation has expired
    if (user.isActivated && user.activationExpiry && new Date() > user.activationExpiry) {
      await prisma.user.update({
        where: { id: req.user.sub },
        data: { isActivated: false, planType: null },
      });
      invalidatePremium(req.user.sub);
      return res.json({ isActivated: false, expired: true });
    }

    res.json(user);
  } catch (err) {
    console.error("Payment status error:", err);
    res.status(500).json({ error: "Failed to fetch status" });
  }
});

export default router;
