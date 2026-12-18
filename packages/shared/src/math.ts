export interface AnswerKeyQuestion {
  questionNo: number;
  correctOptions: string[];
  isDropped: boolean;
}

export interface SheetScoreResult {
  rawMarks: number;
  correctCount: number;
  wrongCount: number;
  blankCount: number;
  droppedCount: number;
}

export function scoreAnswerSheet(
  answers: Record<string, string | null | undefined>,
  keyQuestions: AnswerKeyQuestion[]
): SheetScoreResult {
  let rawMarks = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;
  let droppedCount = 0;

  for (const q of keyQuestions) {
    if (q.isDropped) {
      rawMarks += 1;
      droppedCount += 1;
      continue;
    }
    const given = answers[String(q.questionNo)];
    if (!given || given.trim() === '') {
      blankCount += 1;
      continue;
    }
    if (q.correctOptions.includes(given.trim().toUpperCase())) {
      rawMarks += 1;
      correctCount += 1;
    } else {
      rawMarks -= 0.25;
      wrongCount += 1;
    }
  }

  return {
    rawMarks: Math.round(rawMarks * 100) / 100,
    correctCount,
    wrongCount,
    blankCount,
    droppedCount
  };
}

export function normaliseMarks(
  raw: number,
  shiftMean: number,
  shiftStdDev: number,
  overallStdDev: number,
  overallMean: number
): number {
  if (shiftStdDev === 0) {
    return Math.round(overallMean * 100) / 100;
  }
  const normalised = ((raw - shiftMean) / shiftStdDev) * overallStdDev + overallMean;
  return Math.round(normalised * 100) / 100;
}

export function computeMeanAndStdDev(values: number[]): { mean: number; stdDev: number } {
  if (values.length === 0) {
    return { mean: 0, stdDev: 0 };
  }
  const mean = values.reduce((acc, v) => acc + v, 0) / values.length;
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
  return { mean, stdDev: Math.sqrt(variance) };
}

export interface MeritSortable {
  normalisedMarks: number;
  wrongCount: number;
  dob: string;
  applicationNo: string;
}

export function compareMerit(a: MeritSortable, b: MeritSortable): number {
  if (b.normalisedMarks !== a.normalisedMarks) {
    return b.normalisedMarks - a.normalisedMarks;
  }
  if (a.wrongCount !== b.wrongCount) {
    return a.wrongCount - b.wrongCount;
  }
  const dobCmp = a.dob.localeCompare(b.dob);
  if (dobCmp !== 0) {
    return dobCmp;
  }
  return a.applicationNo.localeCompare(b.applicationNo);
}

export interface AllocationCandidateInput {
  candidateId: string;
  applicationNo: string;
  applicationTime: string;
  districtPrefs: [string, string, string];
  needsGroundFloor: boolean;
  needsScribe: boolean;
}

export interface AllocationCentreInput {
  centreId: string;
  centreCode: string;
  districtId: string;
  totalSeats: number;
  groundFloorSeats: number;
  scribeSeats: number;
  isCancelled: boolean;
}

export interface AllocationShiftInput {
  shiftId: string;
  shiftOrder: number;
}

export interface SeatAssignment {
  candidateId: string;
  centreId: string;
  shiftId: string;
  seatNumber: number;
  isGroundFloor: boolean;
  hasScribe: boolean;
  preferenceMatched: number; // 1, 2, 3, or 0 for overflow
}

interface SlotBucket {
  centreId: string;
  centreCode: string;
  districtId: string;
  shiftId: string;
  shiftOrder: number;
  totalCapacity: number;
  groundFloorCapacity: number;
  scribeCapacity: number;
  assignedTotal: number;
  assignedGroundFloor: number;
  assignedScribe: number;
}

function createSlotBuckets(
  centres: AllocationCentreInput[],
  shifts: AllocationShiftInput[],
  existing: SeatAssignment[] = []
): SlotBucket[] {
  const buckets: SlotBucket[] = [];
  const map = new Map<string, SlotBucket>();

  for (const c of centres) {
    if (c.isCancelled) continue;
    for (const s of shifts) {
      const b: SlotBucket = {
        centreId: c.centreId,
        centreCode: c.centreCode,
        districtId: c.districtId,
        shiftId: s.shiftId,
        shiftOrder: s.shiftOrder,
        totalCapacity: c.totalSeats,
        groundFloorCapacity: c.groundFloorSeats,
        scribeCapacity: c.scribeSeats,
        assignedTotal: 0,
        assignedGroundFloor: 0,
        assignedScribe: 0
      };
      buckets.push(b);
      map.set(`${c.centreId}:${s.shiftId}`, b);
    }
  }

  for (const ex of existing) {
    const b = map.get(`${ex.centreId}:${ex.shiftId}`);
    if (!b) continue;
    b.assignedTotal += 1;
    if (ex.isGroundFloor) b.assignedGroundFloor += 1;
    if (ex.hasScribe) b.assignedScribe += 1;
  }

  return buckets;
}

function pickBestBucket(
  buckets: SlotBucket[],
  districtId: string | null,
  candidate: AllocationCandidateInput
): SlotBucket | undefined {
  const eligible = buckets.filter((b) => {
    if (districtId !== null && b.districtId !== districtId) return false;
    if (b.assignedTotal >= b.totalCapacity) return false;
    if (candidate.needsGroundFloor && b.assignedGroundFloor >= b.groundFloorCapacity) return false;
    if (candidate.needsScribe && b.assignedScribe >= b.scribeCapacity) return false;
    return true;
  });

  if (eligible.length === 0) return undefined;

  eligible.sort((a, b) => {
    if (a.assignedTotal !== b.assignedTotal) return a.assignedTotal - b.assignedTotal;
    if (a.shiftOrder !== b.shiftOrder) return a.shiftOrder - b.shiftOrder;
    return a.centreCode.localeCompare(b.centreCode);
  });

  return eligible[0];
}

function assignIntoBucket(
  bucket: SlotBucket,
  candidate: AllocationCandidateInput,
  preferenceMatched: number
): SeatAssignment {
  bucket.assignedTotal += 1;
  if (candidate.needsGroundFloor) bucket.assignedGroundFloor += 1;
  if (candidate.needsScribe) bucket.assignedScribe += 1;

  return {
    candidateId: candidate.candidateId,
    centreId: bucket.centreId,
    shiftId: bucket.shiftId,
    seatNumber: bucket.assignedTotal,
    isGroundFloor: candidate.needsGroundFloor,
    hasScribe: candidate.needsScribe,
    preferenceMatched
  };
}

export function allocateSeatsDeterministic(
  candidates: AllocationCandidateInput[],
  centres: AllocationCentreInput[],
  shifts: AllocationShiftInput[]
): { assignments: SeatAssignment[]; unallocated: string[] } {
  const sortedCandidates = [...candidates].sort((a, b) => {
    const tCmp = a.applicationTime.localeCompare(b.applicationTime);
    if (tCmp !== 0) return tCmp;
    return a.candidateId.localeCompare(b.candidateId);
  });

  const buckets = createSlotBuckets(centres, shifts);
  const assignments: SeatAssignment[] = [];
  const unallocated: string[] = [];

  for (const cand of sortedCandidates) {
    let chosen: SlotBucket | undefined;
    let prefIdx = 0;

    for (let i = 0; i < cand.districtPrefs.length; i++) {
      chosen = pickBestBucket(buckets, cand.districtPrefs[i], cand);
      if (chosen) {
        prefIdx = i + 1;
        break;
      }
    }

    if (!chosen) {
      chosen = pickBestBucket(buckets, null, cand);
      prefIdx = 0;
    }

    if (!chosen) {
      unallocated.push(cand.candidateId);
      continue;
    }

    assignments.push(assignIntoBucket(chosen, cand, prefIdx));
  }

  return { assignments, unallocated };
}

export function reallocateCancelledCentre(
  cancelledCentreId: string,
  existingAssignments: SeatAssignment[],
  candidatesById: Map<string, AllocationCandidateInput>,
  centres: AllocationCentreInput[],
  shifts: AllocationShiftInput[]
): {
  untouched: SeatAssignment[];
  reassigned: SeatAssignment[];
  unallocated: string[];
} {
  const untouched = existingAssignments.filter((a) => a.centreId !== cancelledCentreId);
  const displaced = existingAssignments.filter((a) => a.centreId === cancelledCentreId);

  const activeCentres = centres.map((c) =>
    c.centreId === cancelledCentreId ? { ...c, isCancelled: true } : c
  );

  const buckets = createSlotBuckets(activeCentres, shifts, untouched);

  const displacedCandidates = displaced
    .map((d) => candidatesById.get(d.candidateId))
    .filter((c): c is AllocationCandidateInput => Boolean(c))
    .sort((a, b) => {
      const tCmp = a.applicationTime.localeCompare(b.applicationTime);
      if (tCmp !== 0) return tCmp;
      return a.candidateId.localeCompare(b.candidateId);
    });

  const reassigned: SeatAssignment[] = [];
  const unallocated: string[] = [];

  for (const cand of displacedCandidates) {
    let chosen: SlotBucket | undefined;
    let prefIdx = 0;

    for (let i = 0; i < cand.districtPrefs.length; i++) {
      chosen = pickBestBucket(buckets, cand.districtPrefs[i], cand);
      if (chosen) {
        prefIdx = i + 1;
        break;
      }
    }

    if (!chosen) {
      chosen = pickBestBucket(buckets, null, cand);
      prefIdx = 0;
    }

    if (!chosen) {
      unallocated.push(cand.candidateId);
      continue;
    }

    reassigned.push(assignIntoBucket(chosen, cand, prefIdx));
  }

  return { untouched, reassigned, unallocated };
}
