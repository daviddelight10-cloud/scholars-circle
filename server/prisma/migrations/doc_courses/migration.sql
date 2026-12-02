-- Doc Tutor: whole-document courses (documentation-only for Railway — db push applies schema.prisma)
CREATE TABLE IF NOT EXISTS "DocCourse" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "contentHash" TEXT NOT NULL,
  "resourceId" TEXT,
  "triggeredBy" TEXT,
  "promptVersion" INTEGER NOT NULL DEFAULT 1,
  "status" TEXT NOT NULL DEFAULT 'analyzing',
  "hidden" BOOLEAN NOT NULL DEFAULT false,
  "generationSource" TEXT NOT NULL DEFAULT 'gemini',
  "reportCount" INTEGER NOT NULL DEFAULT 0,
  "title" TEXT NOT NULL DEFAULT '',
  "pitch" TEXT NOT NULL DEFAULT '',
  "docType" TEXT NOT NULL DEFAULT '',
  "totalPages" INTEGER NOT NULL DEFAULT 0,
  "outline" JSONB NOT NULL,
  "model" TEXT,
  "tokensIn" INTEGER NOT NULL DEFAULT 0,
  "tokensOut" INTEGER NOT NULL DEFAULT 0,
  "ttsChars" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "DocCourse_contentHash_promptVersion_key" ON "DocCourse"("contentHash", "promptVersion");
CREATE INDEX IF NOT EXISTS "DocCourse_contentHash_idx" ON "DocCourse"("contentHash");
CREATE INDEX IF NOT EXISTS "DocCourse_status_idx" ON "DocCourse"("status");

CREATE TABLE IF NOT EXISTS "DocChapter" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "courseId" TEXT NOT NULL REFERENCES "DocCourse"("id") ON DELETE CASCADE,
  "idx" INTEGER NOT NULL,
  "title" TEXT NOT NULL DEFAULT '',
  "subtitle" TEXT NOT NULL DEFAULT '',
  "pageStart" INTEGER NOT NULL DEFAULT 1,
  "pageEnd" INTEGER NOT NULL DEFAULT 1,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "generationSource" TEXT NOT NULL DEFAULT 'gemini',
  "content" JSONB,
  "audioStatus" TEXT NOT NULL DEFAULT 'idle',
  "voice" TEXT NOT NULL DEFAULT 'Sulafat',
  "tokensIn" INTEGER NOT NULL DEFAULT 0,
  "tokensOut" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "DocChapter_courseId_idx_key" ON "DocChapter"("courseId", "idx");
CREATE INDEX IF NOT EXISTS "DocChapter_courseId_status_idx" ON "DocChapter"("courseId", "status");

CREATE TABLE IF NOT EXISTS "DocChapterAudio" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "chapterId" TEXT NOT NULL REFERENCES "DocChapter"("id") ON DELETE CASCADE,
  "sectionId" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "durationMs" INTEGER NOT NULL DEFAULT 0,
  "bytes" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "DocChapterAudio_chapterId_sectionId_key" ON "DocChapterAudio"("chapterId", "sectionId");

CREATE TABLE IF NOT EXISTS "DocCourseEvent" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "courseId" TEXT NOT NULL REFERENCES "DocCourse"("id") ON DELETE CASCADE,
  "kind" TEXT NOT NULL,
  "chapterIdx" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "DocCourseEvent_courseId_kind_idx" ON "DocCourseEvent"("courseId", "kind");
CREATE INDEX IF NOT EXISTS "DocCourseEvent_userId_idx" ON "DocCourseEvent"("userId");
