import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import rateLimit from "express-rate-limit";
import authRoutes from "./routes/auth.js";
import subjectRoutes from "./routes/subjects.js";
import questionRoutes from "./routes/questions.js";
import sessionRoutes from "./routes/sessions.js";
import assignmentRoutes from "./routes/assignments.js";
import challengeRoutes from "./routes/challenges.js";
import analyticsRoutes from "./routes/analytics.js";
import userRoutes from "./routes/users.js";
import aiRoutes from "./routes/ai.js";
import userDataRoutes from "./routes/userData.js";
import keyRoutes from "./routes/keys.js";
import classroomRoutes from "./routes/classroom.js";
import lecturerRoutes from "./routes/lecturers.js";
import teacherInviteRoutes from "./routes/teacherInvites.js";
import classroomAssignmentRoutes from "./routes/classroomAssignments.js";
import attendanceRoutes from "./routes/attendance.js";
import classTestRoutes from "./routes/classTests.js";
import pushRoutes from "./routes/push.js";
import gamificationRoutes from "./routes/gamification.js";
import wallRoutes from "./routes/wall.js";
import youtubeRoutes from "./routes/youtube.js";
import announcementRoutes from "./routes/announcements.js";
import aiProxyRoutes from "./routes/aiProxy.js";
import resourcesRoutes from "./routes/resources.js";
import examChallengeRoutes from "./routes/examChallenges.js";
import arenaRoutes from "./routes/arena.js";
import streakPairRoutes from "./routes/streakPairs.js";
import peopleRoutes from "./routes/people.js";
import { sweepExpiredDuels } from "./lib/arenaDuels.js";
import foldersRoutes from "./routes/folders.js";
import reportsRoutes from "./routes/reports.js";
import departmentsRoutes from "./routes/departments.js";
import universitiesRoutes from "./routes/universities.js";
import profileRoutes from "./routes/profile.js";
import topicsRoutes from "./routes/topics.js";
import masteryRoutes from "./routes/mastery.js";
import paymentRoutes from "./routes/payment.js";
import referralRoutes from "./routes/referrals.js";
import voiceSessionRoutes, { getActiveSession, deleteActiveSession, getActiveSessions, consumeTicket, sendSessionKickoff } from "./routes/voiceSession.js";
import curriculumRoutes from "./routes/curriculum.js";
import studyCacheRoutes from "./routes/studyCache.js";
import studyGroupRoutes from "./routes/studyGroup.js";
import feedRoutes from "./routes/feed.js";
import ogRoutes from "./routes/og.js";
import messageRoutes from "./routes/messages.js";
import liveQuizRoutes, { attachLiveQuizSocket } from "./routes/liveQuiz.js";
import battleRoutes from "./routes/battles.js";
import { startBattleJobs } from "./lib/battles.js";
import osceRoomRoutes, { attachOsceSocket } from "./routes/osceRooms.js";
import adminRoutes from "./routes/admin.js";
import badgeRoutes from "./routes/badges.js";
import compression from "compression";
import { buildPageContextMessage } from "./lib/voiceGrounding.js";
import { configurePush } from "./lib/pushSender.js";
import { startStudyReminderJob } from "./lib/studyReminderJob.js";
import { startExamChallengeJob } from "./lib/examChallengeJob.js";
import { startPageTutorSweeper } from "./lib/pageTutor/audioJob.js";
import pageTutorRoutes from "./routes/pageTutor.js";
import { startClassTestJob } from "./lib/classTestJob.js";
import { seedBadges } from "./lib/badges.js";
import { startLeagueJob } from "./lib/leagueJob.js";
import scholarRoutes from "./routes/scholar.js";
import docTutorRoutes, { sweepDocTutor } from "./routes/docTutor.js";
import { ensureTextIndex } from "./lib/documentTextIndex.js";
import { prisma } from "./db.js";
import { WebSocketServer, WebSocket } from "ws";
import { verifySupabaseToken } from "./lib/verifySupabaseToken.js";

// Initialize Firebase Admin for FCM push notifications. Safe to call even if credentials are missing.
configurePush();
// Start daily motivation + reminder cron (no-op if no subscribers yet).
startStudyReminderJob();
// Start weekly league promotion/demotion cron.
startLeagueJob();
// Battle housekeeping: expire stale challenges, cancel orphaned rooms,
// scheduled-war reminders.
startBattleJobs();
// Exam-challenge sweep: 24h deadline reminders + closed-winner notices.
startExamChallengeJob();
// Duel invites lapse after 10 minutes if the opponent never takes the seat.
sweepExpiredDuels();
setInterval(sweepExpiredDuels, 60 * 1000);
// Page Tutor: resume audio generation for lessons orphaned by a deploy.
startPageTutorSweeper();
// Class-test sweep: ~30min open reminders + ~15min closing nudges.
startClassTestJob();

const app = express();

// Railway sits behind exactly one reverse proxy hop — trust it so req.ip is
// the real client IP. Without this every rate limiter keys on the proxy's IP
// (one shared bucket for all users) and express-rate-limit throws
// ERR_ERL_UNEXPECTED_X_FORWARDED_FOR. `1`, not `true`, so clients can't
// spoof X-Forwarded-For through extra hops.
app.set("trust proxy", 1);

// Security Headers
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "https:"],
      fontSrc: ["'self'", "data:"],
      connectSrc: ["'self'", process.env.FRONTEND_URL || "http://localhost:5173"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));

// Cookie parser
app.use(cookieParser());

// gzip/deflate on responses — feed/mcqData payloads compress ~80%, cutting
// billed egress and socket hold time. text/event-stream isn't compressible,
// so the AI-proxy SSE streams pass through untouched.
app.use(compression());

// Body parsing with size limits
// Capture raw body for Paystack webhook signature verification
app.use(express.json({ limit: '25mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

// Health endpoint - MUST be before CORS for Railway health checks
app.get("/health", async (_req, res) => {
  try {
    // Try to ping the database
    await prisma.$queryRaw`SELECT 1`;
    res.json({ ok: true, database: "connected" });
  } catch (err) {
    // Still return ok for healthcheck, but note DB status
    res.json({ ok: true, database: "connecting" });
  }
});

// CORS configuration - whitelist specific origins
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'http://localhost:5173,http://localhost:5174')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);

// Vercel preview deployments for this project (branch previews + unique deployment URLs)
const previewOriginPattern = /^https:\/\/scholars-circle-(git-[\w-]+|\w+)-daviddelight10-clouds-projects\.vercel\.app$/;

app.use(cors({
  origin: function (origin, callback) {
    // Allow requests with no origin (mobile apps, Postman, etc.)
    if (!origin) return callback(null, true);

    // Check if origin is in whitelist or matches a Vercel preview deployment
    if (allowedOrigins.includes(origin) || previewOriginPattern.test(origin)) {
      callback(null, true);
    } else {
      console.warn(`Blocked CORS request from origin: ${origin}`);
      callback(null, false);
    }
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "PATCH"],
  allowedHeaders: ["Content-Type", "Authorization", "Accept", "Origin", "X-Requested-With", "Range"],
  // pdf.js ranged reads need to see Content-Range/Accept-Ranges off the proxy
  exposedHeaders: ["Content-Range", "Accept-Ranges", "Content-Length"],
  preflightContinue: false,
  optionsSuccessStatus: 204
}));

// Baseline abuse throttle — generous headroom over real usage (leaderboard
// ~2/min, battles ~6/min, typing heartbeats) but stops scripted hammering.
app.use(rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skip: (req) => req.path === "/health",
}));

app.use("/auth", authRoutes);
app.use("/subjects", subjectRoutes);
app.use("/questions", questionRoutes);
app.use("/sessions", sessionRoutes);
app.use("/assignments", assignmentRoutes);
app.use("/challenges", challengeRoutes);
app.use("/analytics", analyticsRoutes);
app.use("/users", userRoutes);
app.use("/ai", aiRoutes);
app.use("/user-data", userDataRoutes);
app.use("/keys", keyRoutes);
app.use("/classroom", classroomRoutes);
app.use("/lecturers", lecturerRoutes);
app.use("/teacher-invites", teacherInviteRoutes);
app.use("/classroom-assignments", classroomAssignmentRoutes);
app.use("/study-group", studyGroupRoutes);
app.use("/attendance", attendanceRoutes);
app.use("/class-tests", classTestRoutes);
app.use("/push", pushRoutes);
app.use("/gamification", gamificationRoutes);
app.use("/wall", wallRoutes);
app.use("/youtube", youtubeRoutes);
app.use("/announcements", announcementRoutes);
app.use("/ai-proxy", aiProxyRoutes);
app.use("/api/resources", resourcesRoutes);
app.use("/api/exam-challenges", examChallengeRoutes);
app.use("/api/folders", foldersRoutes);
app.use("/api/reports", reportsRoutes);
app.use("/api/departments", departmentsRoutes);
app.use("/api/universities", universitiesRoutes);
app.use("/api/profile", profileRoutes);
app.use("/api/topics", topicsRoutes);
app.use("/api/mastery", masteryRoutes);
app.use("/payment", paymentRoutes);
app.use("/referrals", referralRoutes);
app.use("/api/voice-session", voiceSessionRoutes);
app.use("/api/curriculum", curriculumRoutes);
app.use("/api/study-cache", studyCacheRoutes);
app.use("/api/live-quiz", liveQuizRoutes);
app.use("/scholar", scholarRoutes);
app.use("/doc-tutor", docTutorRoutes);
app.use("/api/arena", arenaRoutes);
app.use("/api/arena", streakPairRoutes);
app.use("/api/people", peopleRoutes);
app.use("/api/battles", battleRoutes);
app.use("/api/osce-rooms", osceRoomRoutes);
app.use("/api/feed", feedRoutes);
app.use("/api/badges", badgeRoutes);
app.use("/og", ogRoutes);
app.use("/api/messages", messageRoutes);
app.use("/api/page-tutor", pageTutorRoutes);
app.use("/admin", adminRoutes);

// Serve uploaded files statically
app.use("/uploads", express.static("uploads"));

// ── WebSocket server for voice tutor audio relay ──────────────────────────────
const wss = new WebSocketServer({ noServer: true });

// NOTE: the "upgrade" event is emitted by the underlying http.Server instance
// (the one returned by app.listen()), NOT by the Express `app` function itself.
// The actual listener is attached to `server` further below, after app.listen().
async function handleVoiceWsUpgrade(request, socket, head) {
  const { pathname } = new URL(request.url, `http://${request.headers.host}`);

  const liveQuizMatch = pathname.match(/^\/api\/live-quiz\/([^/]+)\/ws$/);
  if (liveQuizMatch) {
    wss.handleUpgrade(request, socket, head, (ws) => {
      const ok = attachLiveQuizSocket(request, ws);
      if (!ok) {
        try { ws.close(1008, "Unauthorized"); } catch {}
      }
    });
    return;
  }

  const osceMatch = pathname.match(/^\/api\/osce-rooms\/([^/]+)\/ws$/);
  if (osceMatch) {
    wss.handleUpgrade(request, socket, head, (ws) => {
      const ok = attachOsceSocket(request, ws);
      if (!ok) {
        try { ws.close(1008, "Unauthorized"); } catch {}
      }
    });
    return;
  }

  const voiceWsMatch = pathname.match(/^\/api\/voice-session\/([^/]+)\/ws$/);
  if (!voiceWsMatch) {
    socket.destroy();
    return;
  }

  const url = new URL(request.url, `http://${request.headers.host}`);
  const ticket = url.searchParams.get("ticket");

  if (!ticket) {
    socket.destroy();
    return;
  }

  const ticketInfo = consumeTicket(ticket);
  if (!ticketInfo) {
    socket.destroy();
    return;
  }

  const sessionId = ticketInfo.sessionId;
  const userId = ticketInfo.userId;

  const session = getActiveSession(ticketInfo.sessionId);
  if (!session || session.userId !== userId) {
    socket.destroy();
    return;
  }

  wss.handleUpgrade(request, socket, head, (ws) => {
    // Clear any existing grace timer (this is a reconnection)
    if (session.graceTimerId) {
      clearTimeout(session.graceTimerId);
      session.graceTimerId = null;
    }
    session.clientWs = ws;
    console.log(`Client WebSocket connected for voice session ${sessionId}`);

    // If Gemini setup already completed before client connected (race condition),
    // send setup_complete immediately so the client transitions to READY
    if (session.setupComplete) {
      console.log(`Setup already complete for session ${sessionId}, notifying client`);
      ws.send(JSON.stringify({ type: "setup_complete" }));
    }

    // First attach → kick off the tutor's greeting (once per session)
    sendSessionKickoff(session);

    ws.on("message", (data, isBinary) => {
      if (!session.setupComplete) return;
      session.lastActivityAt = Date.now();

      // Binary frames = raw PCM audio from client mic
      if (isBinary) {
        if (session.geminiWs && session.geminiWs.readyState === WebSocket.OPEN) {
          // Drop frames when the upstream socket is congested — real-time audio
          // must prefer loss over compounding latency (~64KB ≈ 2s of mic audio).
          if (session.geminiWs.bufferedAmount > 64 * 1024) return;
          const audioMsg = {
            realtimeInput: {
              audio: {
                data: data.toString("base64"),
                mimeType: "audio/pcm;rate=16000",
              },
            },
          };
          session.geminiWs.send(JSON.stringify(audioMsg));
        }
        return;
      }

      // Text frames = JSON control messages
      let parsed;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        return;
      }

      // Handle ping/pong keepalive
      if (parsed.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", t: parsed.t }));
        return;
      }

      // Client-side tool results (e.g. go_to_page) — forward to Gemini
      if (parsed.type === "tool_response" && parsed.id) {
        if (session.geminiWs && session.geminiWs.readyState === WebSocket.OPEN) {
          session.geminiWs.send(JSON.stringify({
            toolResponse: {
              functionResponses: [{
                id: parsed.id,
                name: parsed.name || "go_to_page",
                response: parsed.response || { result: "ok" },
              }],
            },
          }));
        }
        return;
      }

      if (session.geminiWs && session.geminiWs.readyState === WebSocket.OPEN) {
        if (parsed.type === "text" && parsed.text) {
          const textMsg = {
            clientContent: {
              turns: [{ parts: [{ text: parsed.text }] }],
            },
          };
          session.geminiWs.send(JSON.stringify(textMsg));
        } else if (parsed.type === "interrupt") {
          const interruptMsg = {
            clientContent: { turns: [] },
          };
          session.geminiWs.send(JSON.stringify(interruptMsg));
        } else if (parsed.type === "page_change" && parsed.page) {
          const pageMsg = buildPageContextMessage(parsed.page, parsed.text || "");
          session.geminiWs.send(JSON.stringify(pageMsg));
          session.currentPage = parsed.page;
        }
      }
    });

    ws.on("close", () => {
      console.log(`Client WebSocket disconnected for voice session ${sessionId}`);
      // Start grace period instead of immediately closing Gemini WS
      // This allows the client to reconnect without losing the Gemini session
      session.graceTimerId = setTimeout(() => {
        console.log(`Voice session ${sessionId} grace period expired, cleaning up`);
        if (session.geminiWs && session.geminiWs.readyState === WebSocket.OPEN) {
          try { session.geminiWs.close(); } catch {}
        }
        deleteActiveSession(sessionId);
      }, 30000);
    });

    ws.on("error", (err) => {
      console.error(`Client WebSocket error for session ${sessionId}:`, err.message);
    });
  });
}

// ── Zombie session sweep ──────────────────────────────────────────────────────
// Closes upstream Gemini Live connections that are idle or have no active client,
// preventing wasted API spend on leaked sessions.
const ZOMBIE_SWEEP_INTERVAL_MS = 30 * 1000;
const ZOMBIE_IDLE_THRESHOLD_MS = 120 * 1000;

let zombieSessionsSwept = 0;

setInterval(() => {
  const sessions = getActiveSessions();
  const now = Date.now();
  for (const [sessionId, session] of sessions) {
    const clientConnected = session.clientWs && session.clientWs.readyState === WebSocket.OPEN;
    const idleMs = now - (session.lastActivityAt || session.startTime);

    // Case 1: Client disconnected, no grace timer running (grace expired but not cleaned up)
    const graceActive = session.graceTimerId !== null && session.graceTimerId !== undefined;
    if (!clientConnected && !graceActive) {
      console.warn(`Zombie session ${sessionId} swept: client disconnected, no grace timer. idle ${Math.round(idleMs / 1000)}s`);
      if (session.geminiWs && session.geminiWs.readyState === WebSocket.OPEN) {
        try { session.geminiWs.close(); } catch {}
      }
      zombieSessionsSwept++;
      deleteActiveSession(sessionId);
      continue;
    }

    // Case 2: Client connected but no activity for 120s
    if (clientConnected && idleMs > ZOMBIE_IDLE_THRESHOLD_MS) {
      console.warn(`Zombie session ${sessionId} swept: idle ${Math.round(idleMs / 1000)}s with client connected`);
      if (session.clientWs && session.clientWs.readyState === WebSocket.OPEN) {
        try {
          session.clientWs.send(JSON.stringify({ type: "session_timeout", message: "Session ended due to inactivity" }));
          session.clientWs.close();
        } catch {}
      }
      if (session.geminiWs && session.geminiWs.readyState === WebSocket.OPEN) {
        try { session.geminiWs.close(); } catch {}
      }
      zombieSessionsSwept++;
      deleteActiveSession(sessionId);
    }
  }
  if (zombieSessionsSwept > 0 && sessions.size === 0) {
    console.log(`Zombie sweep: ${zombieSessionsSwept} total sessions swept so far`);
  }
}, ZOMBIE_SWEEP_INTERVAL_MS);

app.use((err, req, res, next) => {
  console.error("Unhandled error:", err);

  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Upload too large — try fewer pages or a smaller image.' });
  }

  // Don't leak error details in production
  if (process.env.NODE_ENV === 'production') {
    res.status(err.status || 500).json({ 
      error: 'Internal server error' 
    });
  } else {
    res.status(err.status || 500).json({ 
      error: err.message,
      stack: err.stack 
    });
  }
});

const port = Number(process.env.PORT || 4000);

// Handle uncaught errors
process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err);
  process.exit(1);
});

process.on("unhandledRejection", (err) => {
  console.error("Unhandled Rejection:", err);
  process.exit(1);
});

// Graceful shutdown - close Prisma connections
const gracefulShutdown = async (signal) => {
  console.log(`\n${signal} received. Closing database connections...`);
  try {
    await prisma.$disconnect();
    console.log("Database connections closed successfully");
    process.exit(0);
  } catch (err) {
    console.error("Error closing database connections:", err);
    process.exit(1);
  }
};

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

// Start server first, then sync database
const server = app.listen(port, "0.0.0.0", async () => {
  console.log(`API running on port ${port}`);
  console.log("Environment:", process.env.NODE_ENV || "development");
  console.log("Database URL exists:", !!process.env.DATABASE_URL);

  // Don't connect to database on startup - use lazy connection
  // This prevents connection pool exhaustion during container restarts
  console.log("Server started. Database will connect on first request.");

  // FTS expression index for Scholar content search — cannot be expressed in
  // Prisma schema and db push never runs migration.sql, so it is ensured here.
  setTimeout(() => ensureTextIndex(), 5000);
  setTimeout(() => sweepDocTutor(), 8000);
});

// Attach the WebSocket upgrade handler to the actual http.Server instance.
// (Express `app` does not emit "upgrade" — only the underlying http.Server does.)
server.on("upgrade", handleVoiceWsUpgrade);
