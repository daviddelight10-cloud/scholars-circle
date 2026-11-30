ALTER TABLE "Resource" ADD COLUMN "tagsAutoApplied" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "TagClassification" (
  "contentHash" TEXT NOT NULL,
  "tags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "confidence" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "isPastQuestion" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TagClassification_pkey" PRIMARY KEY ("contentHash")
);
