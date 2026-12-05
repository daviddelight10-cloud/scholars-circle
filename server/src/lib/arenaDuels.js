// Arena duel finalization — the durable side of a live 1v1. The quiz runs in
// an in-memory two-seat room; when the room completes, this module writes the
// scores, decides the winner, pays the XP stakes, awards badges and pushes
// both players. Pure decision logic is exported separately for tests.
import { prisma } from "../db.js";
import { addLeagueXP, awardBadge } from "./badges.js";

export const DUEL_WIN_XP = 20;  // winner's stake on top of in-room XP
export const DUEL_PLAY_XP = 5;  // both players, for showing up

/**
 * Winner from a room leaderboard: most points, tie broken by score then total
 * time (same ordering the board uses). null on a dead heat or if a player
 * never showed.
 */
export function duelOutcome(leaderboard, hostId, opponentId) {
  const host = leaderboard.find((e) => e.userId === hostId);
  const opp = leaderboard.find((e) => e.userId === opponentId);
  const hostPts = host?.points || 0;
  const oppPts = opp?.points || 0;
  let winnerId = null;
  if (hostPts !== oppPts) winnerId = hostPts > oppPts ? hostId : opponentId;
  return { hostPts, oppPts, winnerId, hostPlayed: !!host, oppPlayed: !!opp };
}

/** Idempotent — only the first completion lands. */
export async function finalizeDuel(room) {
  const ref = room.duel;
  if (!ref?.id) return;
  const duel = await prisma.arenaDuel.findUnique({ where: { id: ref.id } });
  if (!duel || duel.status === "completed") return;

  const outcome = duelOutcome(room.results?.leaderboard || [], duel.hostId, duel.opponentId);
  await prisma.arenaDuel.update({
    where: { id: duel.id },
    data: {
      status: "completed",
      hostScore: outcome.hostPts,
      oppScore: outcome.oppPts,
      winnerId: outcome.winnerId,
      completedAt: new Date(),
    },
  });

  const players = [
    { id: duel.hostId, won: outcome.winnerId === duel.hostId, played: outcome.hostPlayed },
    { id: duel.opponentId, won: outcome.winnerId === duel.opponentId, played: outcome.oppPlayed },
  ];
  const names = await prisma.user.findMany({
    where: { id: { in: [duel.hostId, duel.opponentId] } },
    select: { id: true, fullName: true, username: true },
  });
  const nameOf = (id) => names.find((n) => n.id === id)?.fullName || names.find((n) => n.id === id)?.username || "Your rival";
  const { sendPushToUser } = await import("./pushSender.js");

  for (const p of players) {
    (async () => {
      try {
        if (!p.played) return; // inside the async closure — return, not continue
        const stake = DUEL_PLAY_XP + (p.won ? DUEL_WIN_XP : 0);
        await prisma.userProgress.upsert({
          where: { userId: p.id },
          update: { xp: { increment: stake } },
          create: { userId: p.id, xp: stake },
        });
        // Both ledgers — totalXp feeds the profile/auth payload, progress.xp
        // the leaderboard and levels. Missing this write is how the two
        // diverged for arena-heavy users.
        await prisma.user.update({
          where: { id: p.id },
          data: { totalXp: { increment: stake } },
        }).catch(() => {});
        await addLeagueXP(p.id, stake, { source: "duel", dedupeKey: `duel:${duel.id}:${p.id}` });
        if (p.won) {
          await awardBadge(p.id, "first_duel_win").catch(() => {});
          const wins = await prisma.arenaDuel.count({ where: { winnerId: p.id, status: "completed" } });
          if (wins >= 5) await awardBadge(p.id, "duel_5_wins").catch(() => {});
          // Flawless: every answer correct — the leaderboard score is the
          // correct-count, results carry the round length.
          const mine = (room.results?.leaderboard || []).find((e) => e.userId === p.id);
          const totalQ = room.results?.totalQuestions || 0;
          if (mine && totalQ > 0 && mine.score >= totalQ) {
            await awardBadge(p.id, "duel_flawless").catch(() => {});
          }
        }
        const rival = nameOf(p.id === duel.hostId ? duel.opponentId : duel.hostId);
        await sendPushToUser(p.id, {
          title: outcome.winnerId
            ? p.won ? `You beat ${rival}! ⚔️` : `${rival} took the duel`
            : "Dead heat — nobody blinked",
          body: `${outcome.hostPts}–${outcome.oppPts} pts · +${stake} XP${p.won ? " — winner's stake" : ""}. Rematch?`,
          tag: `duel-${duel.id}`,
          data: { tab: "arena", duelId: duel.id },
        }, { category: "social", inbox: true });
        if (p.won) {
          const myPts = p.id === duel.hostId ? outcome.hostPts : outcome.oppPts;
          const theirPts = p.id === duel.hostId ? outcome.oppPts : outcome.hostPts;
          const { postArenaActivity } = await import("./arenaFeed.js");
          await postArenaActivity(p.id, `won a live duel against ${rival}, ${myPts}–${theirPts} ⚔️`);
        }
      } catch (e) {
        console.warn("[duel] finalize side-effects failed:", e?.message);
      }
    })();
  }
}

/** Pending invites expire if the opponent never joins the room. */
export const DUEL_INVITE_TTL_MS = 10 * 60 * 1000;

export async function sweepExpiredDuels() {
  try {
    const stale = await prisma.arenaDuel.updateMany({
      where: { status: "pending", createdAt: { lt: new Date(Date.now() - DUEL_INVITE_TTL_MS) } },
      data: { status: "expired" },
    });
    if (stale.count) console.log(`[duel] expired ${stale.count} stale invite(s)`);
  } catch (e) {
    console.warn("[duel] sweep failed:", e?.message);
  }
}
