// One-off migration: frozen Daily Challenge papers created before the Arena
// rework were auto-bookmarked into My Space and show up as exams named
// "⚡ Daily Challenge · …". New papers are tagged "arena-daily" at creation and
// hidden from library lists. This script backfills the tag (and drops the
// stray auto-bookmarks) for the old ones.
//
//   node scripts/tag-daily-papers.js         dry run — reports what would change
//   node scripts/tag-daily-papers.js --fix   applies the changes
import { prisma } from "../src/db.js";

const fix = process.argv.includes("--fix");

function isDaily(mcqData) {
  let p = mcqData;
  if (typeof p === "string") { try { p = JSON.parse(p); } catch { return false; } }
  return p?.config?.daily === true;
}

const candidates = await prisma.resource.findMany({
  where: { contentType: "exam", title: { startsWith: "⚡ Daily Challenge" } },
  select: { id: true, title: true, tags: true, mcqData: true, _count: { select: { bookmarks: true } } },
});

const dailies = candidates.filter((r) => isDaily(r.mcqData) && !r.tags.includes("arena-daily"));
console.log(`found ${candidates.length} titled papers, ${dailies.length} untagged dailies`);

for (const r of dailies) {
  console.log(`  ${r.id}  "${r.title}"  bookmarks: ${r._count.bookmarks}`);
  if (fix) {
    await prisma.resource.update({
      where: { id: r.id },
      data: { tags: { push: "arena-daily" } },
    });
    const del = await prisma.resourceBookmark.deleteMany({ where: { resourceId: r.id } });
    console.log(`    tagged + removed ${del.count} bookmark(s)`);
  }
}

console.log(fix ? "done." : "dry run — pass --fix to apply.");
await prisma.$disconnect();
