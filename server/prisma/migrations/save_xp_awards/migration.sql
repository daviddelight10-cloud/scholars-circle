-- Idempotency ledger for contributor XP: one award per (resource, saver)
-- pair ever, so un-save/re-save cycles can't farm uploader league XP.
CREATE TABLE "SaveXpAward" (
    "id" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "saverId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SaveXpAward_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SaveXpAward_resourceId_saverId_key" ON "SaveXpAward"("resourceId", "saverId");
