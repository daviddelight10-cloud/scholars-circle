import { prisma } from "../db.js";
import { verifySupabaseToken } from "../lib/verifySupabaseToken.js";

// In-memory cache: supabaseId -> { id, role, username, ts }
// Avoids a DB lookup on every single API request.
const userCache = new Map();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

async function resolvePrismaUser(supabaseId) {
  const cached = userCache.get(supabaseId);
  if (cached && Date.now() - cached.ts < CACHE_TTL) {
    return cached;
  }

  const user = await prisma.user.findUnique({
    where: { supabaseId },
    select: { id: true, role: true, username: true },
  });

  if (user) {
    const entry = { ...user, ts: Date.now() };
    userCache.set(supabaseId, entry);
    return entry;
  }

  return null;
}

// Invalidate cache entry when a user profile is created or updated
export function invalidateUserCache(supabaseId) {
  if (supabaseId) userCache.delete(supabaseId);
}

// Throttled activity tracking — one LoginEvent per user per 30 min, never per request.
// Powers DAU/WAU/MAU, login forensics, and shared-IP detection in the admin panel.
const activitySeen = new Map(); // prismaUserId -> last write ts
const ACTIVITY_INTERVAL = 30 * 60 * 1000;

function trackActivity(req) {
  const userId = req.user?.sub;
  if (!userId) return;
  const last = activitySeen.get(userId);
  const now = Date.now();
  if (last && now - last < ACTIVITY_INTERVAL) return;
  activitySeen.set(userId, now);
  // Fire-and-forget: never let tracking delay or break a request.
  prisma.loginEvent.create({
    data: {
      userId,
      ip: req.ip || null,
      userAgent: req.get?.("user-agent") || null,
    },
  }).catch(() => {});
}

function extractToken(req) {
  const auth = req.headers.authorization || "";
  let token = auth.startsWith("Bearer ") ? auth.slice(7) : null;

  if (!token && req.cookies && req.cookies.auth_token) {
    token = req.cookies.auth_token;
  }

  if (!token && req.query && req.query.token) {
    token = req.query.token;
  }

  return token;
}

export async function requireAuth(req, res, next) {
  const token = extractToken(req);

  if (!token) return res.status(401).json({ error: "Missing token" });

  let decoded;
  try {
    decoded = await verifySupabaseToken(token);
  } catch (err) {
    console.error("[requireAuth] Token verification failed:", err.message);
    return res.status(401).json({ error: "Invalid or expired token" });
  }

  const supabaseId = decoded.sub;
  if (!supabaseId) {
    return res.status(401).json({ error: "Invalid token: missing subject" });
  }

  // Fast path: prismaId stored in app_metadata (set during profile creation)
  const prismaIdFromToken = decoded.app_metadata?.prismaId;
  const roleFromToken = decoded.app_metadata?.role;

  if (prismaIdFromToken && roleFromToken) {
    req.user = {
      sub: prismaIdFromToken,
      supabaseId,
      email: decoded.email || null,
      role: roleFromToken,
      username: decoded.user_metadata?.username || null,
    };
    trackActivity(req);
    return next();
  }

  // Slow path: DB lookup by supabaseId
  try {
    const prismaUser = await resolvePrismaUser(supabaseId);

    if (!prismaUser) {
      return res.status(403).json({
        error: "User profile not found. Please complete your profile setup.",
        code: "PROFILE_NOT_FOUND",
      });
    }

    req.user = {
      sub: prismaUser.id,
      supabaseId,
      email: decoded.email || null,
      role: prismaUser.role,
      username: prismaUser.username || decoded.user_metadata?.username || null,
      metaMissing: true, // no app_metadata claims — /auth/refresh backfills them
    };

    trackActivity(req);
    return next();
  } catch (err) {
    console.error("[requireAuth] DB lookup error:", err.message);
    return res.status(500).json({ error: "Authentication lookup failed" });
  }
}

export async function optionalAuth(req, _res, next) {
  const token = extractToken(req);

  if (!token) return next();

  let decoded;
  try {
    decoded = await verifySupabaseToken(token);
  } catch {
    return next();
  }

  const supabaseId = decoded.sub;
  if (!supabaseId) return next();

  const prismaIdFromToken = decoded.app_metadata?.prismaId;
  const roleFromToken = decoded.app_metadata?.role;

  if (prismaIdFromToken && roleFromToken) {
    req.user = {
      sub: prismaIdFromToken,
      supabaseId,
      email: decoded.email || null,
      role: roleFromToken,
      username: decoded.user_metadata?.username || null,
    };
    return next();
  }

  try {
    const prismaUser = await resolvePrismaUser(supabaseId);
    if (prismaUser) {
      req.user = {
        sub: prismaUser.id,
        supabaseId,
        email: decoded.email || null,
        role: prismaUser.role,
        username: prismaUser.username || decoded.user_metadata?.username || null,
      };
    }
  } catch {
    // Silently continue without user for optional auth
  }

  return next();
}

export async function requireSupabaseAuth(req, res, next) {
  const token = extractToken(req);

  if (!token) return res.status(401).json({ error: "Missing token" });

  let decoded;
  try {
    decoded = await verifySupabaseToken(token);
  } catch (err) {
    console.error("[requireSupabaseAuth] Token verification failed:", err.message);
    return res.status(401).json({ error: "Invalid or expired token" });
  }

  const supabaseId = decoded.sub;
  if (!supabaseId) {
    return res.status(401).json({ error: "Invalid token: missing subject" });
  }

  req.user = {
    supabaseId,
    email: decoded.email || null,
    role: decoded.app_metadata?.role || null,
    user_metadata: decoded.user_metadata || {},
  };

  return next();
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: "Unauthorized" });
    if (!roles.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
    return next();
  };
}

// Admin access is identity-based, not role-based: TEACHER is a user-facing
// role anyone with the shared invite code can claim, and /admin can delete
// users, approve payments, and read revenue. The allowlist lives in the
// ADMIN_EMAILS env var (comma-separated, case-insensitive) so access is
// per-person, revocable, and never in the codebase. Unset = nobody is admin.
export function isAdminEmail(email) {
  if (!email) return false;
  const list = (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return list.includes(String(email).toLowerCase());
}

export function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: "Unauthorized" });
  if (!isAdminEmail(req.user.email)) {
    return res.status(403).json({ error: "Forbidden", code: "not_admin" });
  }
  return next();
}
