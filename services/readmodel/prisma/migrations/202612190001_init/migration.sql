-- CreateTable
CREATE TABLE "DomainEventLog" (
    "seq" SERIAL NOT NULL,
    "eventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "schemaVersion" INTEGER NOT NULL,
    "aggregateId" TEXT NOT NULL,
    "correlationId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DomainEventLog_pkey" PRIMARY KEY ("seq")
);

-- CreateTable
CREATE TABLE "AdmitCardRead" (
    "id" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "applicationNo" TEXT NOT NULL,
    "centreCode" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "seatNumber" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "qrToken" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'VALID',
    "invalidatedReason" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmitCardRead_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ResultPublicationRead" (
    "revision" INTEGER NOT NULL,
    "examCycleId" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "checksum" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ResultPublicationRead_pkey" PRIMARY KEY ("revision")
);

-- CreateTable
CREATE TABLE "MeritListEntry" (
    "id" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "applicationNo" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "rawMarks" DOUBLE PRECISION NOT NULL,
    "previousRawMarks" DOUBLE PRECISION,
    "normalisedMarks" DOUBLE PRECISION NOT NULL,
    "previousNormalised" DOUBLE PRECISION,
    "wrongCount" INTEGER NOT NULL,
    "dob" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    "selectedPost" TEXT,
    "departmentId" TEXT,
    "keyVersion" INTEGER NOT NULL,
    "normalisationVersion" INTEGER NOT NULL,
    "sheetImageKey" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "markDiffJson" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MeritListEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DomainEventLog_eventId_key" ON "DomainEventLog"("eventId");

-- CreateIndex
CREATE UNIQUE INDEX "AdmitCardRead_qrToken_key" ON "AdmitCardRead"("qrToken");

-- CreateIndex
CREATE INDEX "AdmitCardRead_applicationNo_idx" ON "AdmitCardRead"("applicationNo");

-- CreateIndex
CREATE UNIQUE INDEX "AdmitCardRead_candidateId_version_key" ON "AdmitCardRead"("candidateId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "MeritListEntry_candidateId_key" ON "MeritListEntry"("candidateId");

-- CreateIndex
CREATE UNIQUE INDEX "MeritListEntry_applicationNo_key" ON "MeritListEntry"("applicationNo");

-- CreateIndex
CREATE INDEX "MeritListEntry_rank_idx" ON "MeritListEntry"("rank");
