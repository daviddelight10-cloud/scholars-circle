/**
 * Merges duplicate University rows that differ only by casing
 * ("Leadcity" / "leadcity"). Postgres unique constraints are case-sensitive,
 * so duplicates accumulated before the case-insensitive create check existed.
 *
 * The duplicates fragment the community: the "from your university" grouping
 * compares universityId, so students at two casing-variants of the same
 * school see each other's materials as foreign.
 *
 * Dry-run by default (prints the merge plan, changes nothing):
 *   node scripts/merge-duplicate-universities.js
 * Apply the merges:
 *   node scripts/merge-duplicate-universities.js --fix
 *
 * Canonical row pick: most user profiles first, then earliest created —
 * the row the community already treats as the real school wins.
 */
import { PrismaClient } from "@prisma/client";
import dotenv from "dotenv";

dotenv.config();

const prisma = new PrismaClient({
  datasources: {
    db: {
      url: process.env.DATABASE_URL
        ? `${process.env.DATABASE_URL}${process.env.DATABASE_URL.includes("connection_limit") ? "" : "?connection_limit=3&pool_timeout=20"}`
        : undefined,
    },
  },
});

async function main() {
  const fix = process.argv.includes("--fix");
  console.log(fix ? "MODE: --fix (will modify data)\n" : "MODE: dry-run (pass --fix to apply)\n");

  const universities = await prisma.university.findMany({
    select: {
      id: true, name: true, createdAt: true,
      _count: { select: { userProfiles: true, resources: true, folders: true } },
    },
    orderBy: { createdAt: "asc" },
  });

  // Group by case-folded name
  const groups = new Map();
  for (const u of universities) {
    const key = u.name.trim().toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(u);
  }

  const dupGroups = [...groups.entries()].filter(([, members]) => members.length > 1);
  if (dupGroups.length === 0) {
    console.log(`Scanned ${universities.length} universities — no case-duplicate groups found. Nothing to do.`);
    return;
  }

  console.log(`Scanned ${universities.length} universities — ${dupGroups.length} duplicate group(s):\n`);

  for (const [key, members] of dupGroups) {
    // Canonical: most userProfiles, tie-break earliest createdAt (array is
    // already createdAt-asc, so stable sort keeps the earliest on ties)
    const sorted = [...members].sort(
      (a, b) => (b._count.userProfiles - a._count.userProfiles)
        || ((b._count.resources + b._count.folders) - (a._count.resources + a._count.folders))
    );
    const canonical = sorted[0];
    const dupes = sorted.slice(1);

    console.log(`"${key}":`);
    console.log(`  KEEP   ${canonical.id}  "${canonical.name}"  (profiles:${canonical._count.userProfiles} resources:${canonical._count.resources} folders:${canonical._count.folders})`);
    for (const d of dupes) {
      console.log(`  MERGE  ${d.id}  "${d.name}"  (profiles:${d._count.userProfiles} resources:${d._count.resources} folders:${d._count.folders})`);
    }

    if (!fix) continue;

    for (const d of dupes) {
      await prisma.$transaction([
        prisma.userProfile.updateMany({ where: { universityId: d.id }, data: { universityId: canonical.id } }),
        prisma.resource.updateMany({ where: { universityId: d.id }, data: { universityId: canonical.id } }),
        prisma.folder.updateMany({ where: { universityId: d.id }, data: { universityId: canonical.id } }),
        prisma.userDepartment.updateMany({ where: { universityId: d.id }, data: { universityId: canonical.id } }),
        prisma.department.updateMany({ where: { universityId: d.id }, data: { universityId: canonical.id } }),
        prisma.university.delete({ where: { id: d.id } }),
      ]);
      console.log(`  ✓ merged ${d.id} into ${canonical.id}`);
    }
  }

  if (!fix) console.log("\nDry-run only — re-run with --fix to apply these merges.");
  else console.log("\nAll merges applied.");
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
