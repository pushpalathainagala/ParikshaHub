-- CreateTable
CREATE TABLE "District" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "District_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Centre" (
    "id" TEXT NOT NULL,
    "centreCode" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "districtId" TEXT NOT NULL,
    "totalSeats" INTEGER NOT NULL,
    "groundFloorSeats" INTEGER NOT NULL,
    "scribeSeats" INTEGER NOT NULL,
    "isCancelled" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "Centre_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExamShift" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "examDate" TEXT NOT NULL,
    "shiftOrder" INTEGER NOT NULL,

    CONSTRAINT "ExamShift_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CandidateReplica" (
    "candidateId" TEXT NOT NULL,
    "applicationNo" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "dob" TEXT NOT NULL,
    "needsGroundFloor" BOOLEAN NOT NULL DEFAULT false,
    "needsScribe" BOOLEAN NOT NULL DEFAULT false,
    "districtPref1" TEXT NOT NULL,
    "districtPref2" TEXT NOT NULL,
    "districtPref3" TEXT NOT NULL,
    "applicationTime" TIMESTAMP(3) NOT NULL,
    "photoKey" TEXT,
    "photoVersion" INTEGER NOT NULL DEFAULT 1,
    "feePaid" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "CandidateReplica_pkey" PRIMARY KEY ("candidateId")
);

-- CreateTable
CREATE TABLE "SeatAllocation" (
    "id" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "centreId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "seatNumber" INTEGER NOT NULL,
    "isGroundFloor" BOOLEAN NOT NULL DEFAULT false,
    "hasScribe" BOOLEAN NOT NULL DEFAULT false,
    "preferenceMatched" INTEGER NOT NULL,
    "allocationVersion" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SeatAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdmitCard" (
    "id" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "centreId" TEXT NOT NULL,
    "centreCode" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "seatNumber" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "qrToken" TEXT NOT NULL,
    "pdfKey" TEXT NOT NULL,
    "photoKey" TEXT,
    "photoVersion" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'VALID',
    "invalidatedReason" TEXT,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmitCard_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdmitGenerationRun" (
    "id" TEXT NOT NULL,
    "totalRequested" INTEGER NOT NULL,
    "completedCount" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdmitGenerationRun_pkey" PRIMARY KEY ("id")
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
CREATE UNIQUE INDEX "District_code_key" ON "District"("code");

-- CreateIndex
CREATE UNIQUE INDEX "Centre_centreCode_key" ON "Centre"("centreCode");

-- CreateIndex
CREATE UNIQUE INDEX "ExamShift_shiftOrder_key" ON "ExamShift"("shiftOrder");

-- CreateIndex
CREATE UNIQUE INDEX "CandidateReplica_applicationNo_key" ON "CandidateReplica"("applicationNo");

-- CreateIndex
CREATE UNIQUE INDEX "SeatAllocation_candidateId_key" ON "SeatAllocation"("candidateId");

-- CreateIndex
CREATE INDEX "SeatAllocation_centreId_shiftId_idx" ON "SeatAllocation"("centreId", "shiftId");

-- CreateIndex
CREATE UNIQUE INDEX "SeatAllocation_centreId_shiftId_seatNumber_key" ON "SeatAllocation"("centreId", "shiftId", "seatNumber");

-- CreateIndex
CREATE UNIQUE INDEX "AdmitCard_qrToken_key" ON "AdmitCard"("qrToken");

-- CreateIndex
CREATE UNIQUE INDEX "AdmitCard_candidateId_version_key" ON "AdmitCard"("candidateId", "version");

-- CreateIndex
CREATE INDEX "OutboxEvent_publishedAt_occurredAt_idx" ON "OutboxEvent"("publishedAt", "occurredAt");

-- AddForeignKey
ALTER TABLE "Centre" ADD CONSTRAINT "Centre_districtId_fkey" FOREIGN KEY ("districtId") REFERENCES "District"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SeatAllocation" ADD CONSTRAINT "SeatAllocation_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "CandidateReplica"("candidateId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SeatAllocation" ADD CONSTRAINT "SeatAllocation_centreId_fkey" FOREIGN KEY ("centreId") REFERENCES "Centre"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SeatAllocation" ADD CONSTRAINT "SeatAllocation_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "ExamShift"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdmitCard" ADD CONSTRAINT "AdmitCard_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "CandidateReplica"("candidateId") ON DELETE RESTRICT ON UPDATE CASCADE;
