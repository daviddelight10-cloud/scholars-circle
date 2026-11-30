// Arena outcomes as feed activity — duel results and daily podiums are the
// most shareable moments in the app; they shouldn't depend on a manual share.
import { prisma } from "../db.js";

export async function postArenaActivity(userId, text) {
  try {
    const profile = await prisma.userProfile.findUnique({ where: { userId }, select: { universityId: true } });
    await prisma.feedPost.create({
      data: { authorId: userId, kind: "activity", text, universityId: profile?.universityId || null },
    });
  } catch (e) {
    console.warn("[arenaFeed] post failed:", e?.message);
  }
}
