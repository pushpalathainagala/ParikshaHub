-- CreateTable
CREATE TABLE "CandidateReplica" (
    "candidateId" TEXT NOT NULL,
    "applicationNo" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "dob" TEXT NOT NULL,
    "centreId" TEXT,
    "shiftId" TEXT,

    CONSTRAINT "CandidateReplica_pkey" PRIMARY KEY ("candidateId")
);

-- CreateTable
CREATE TABLE "AttendanceRecord" (
    "candidateId" TEXT NOT NULL,
    "centreId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttendanceRecord_pkey" PRIMARY KEY ("candidateId")
);

-- CreateTable
CREATE TABLE "UploadBatch" (
    "id" TEXT NOT NULL,
    "batchKey" TEXT NOT NULL,
    "hubId" TEXT NOT NULL,
    "totalChunks" INTEGER NOT NULL,
    "receivedChunks" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'UPLOADING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UploadBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AnswerSheet" (
    "id" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "applicationNo" TEXT NOT NULL,
    "batchKey" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "imageKey" TEXT NOT NULL,
    "imageHash" TEXT NOT NULL,
    "answersJson" JSONB,
    "status" TEXT NOT NULL DEFAULT 'INGESTED',
    "flagReason" TEXT,
    "reviewedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AnswerSheet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AnswerKeyVersion" (
    "id" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "isFinal" BOOLEAN NOT NULL DEFAULT false,
    "questionsJson" JSONB NOT NULL,
    "changeNotes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnswerKeyVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Objection" (
    "id" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "questionNo" INTEGER NOT NULL,
    "claimedOption" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "feePaid" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'PENDING_PAYMENT',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Objection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CandidateScore" (
    "id" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "applicationNo" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "dob" TEXT NOT NULL,
    "sheetId" TEXT NOT NULL,
    "sheetImageKey" TEXT NOT NULL,
    "keyVersion" INTEGER NOT NULL,
    "normalisationVersion" INTEGER NOT NULL,
    "resultRevision" INTEGER NOT NULL DEFAULT 0,
    "rawMarks" DOUBLE PRECISION NOT NULL,
    "previousRawMarks" DOUBLE PRECISION,
    "normalisedMarks" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "previousNormalised" DOUBLE PRECISION,
    "correctCount" INTEGER NOT NULL,
    "wrongCount" INTEGER NOT NULL,
    "blankCount" INTEGER NOT NULL,
    "droppedCount" INTEGER NOT NULL,
    "rank" INTEGER,
    "selectedPost" TEXT,
    "departmentId" TEXT,
    "markDiffJson" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CandidateScore_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScoringRun" (
    "id" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "totalSheets" INTEGER NOT NULL,
    "processedCount" INTEGER NOT NULL DEFAULT 0,
    "keyVersions" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ScoringRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ResultPublication" (
    "revision" INTEGER NOT NULL,
    "examCycleId" TEXT NOT NULL,
    "normalisationVersion" INTEGER NOT NULL,
    "keyVersionsJson" JSONB NOT NULL,
    "shiftStatsJson" JSONB NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PUBLISHED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ResultPublication_pkey" PRIMARY KEY ("revision")
);

-- CreateTable
CREATE TABLE "OutboxEvent" (
    "id" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "schemaVersion" INTEGER NOT NULL DEFAULT 1,
    "aggregateType" TEXT NOT NULL,
    "aggregateId" TEXT NOT NULL,
    "correlationId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),

    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProcessedEvent" (
    "eventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProcessedEvent_pkey" PRIMARY KEY ("eventId")
);

-- CreateIndex
CREATE UNIQUE INDEX "CandidateReplica_applicationNo_key" ON "CandidateReplica"("applicationNo");

-- CreateIndex
CREATE UNIQUE INDEX "UploadBatch_batchKey_key" ON "UploadBatch"("batchKey");

-- CreateIndex
CREATE UNIQUE INDEX "AnswerSheet_candidateId_key" ON "AnswerSheet"("candidateId");

-- CreateIndex
CREATE UNIQUE INDEX "AnswerSheet_imageHash_key" ON "AnswerSheet"("imageHash");

-- CreateIndex
CREATE UNIQUE INDEX "AnswerKeyVersion_shiftId_version_key" ON "AnswerKeyVersion"("shiftId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "CandidateScore_candidateId_key" ON "CandidateScore"("candidateId");

-- CreateIndex
CREATE UNIQUE INDEX "CandidateScore_applicationNo_key" ON "CandidateScore"("applicationNo");

-- CreateIndex
CREATE INDEX "OutboxEvent_publishedAt_occurredAt_idx" ON "OutboxEvent"("publishedAt", "occurredAt");
