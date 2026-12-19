import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { PrismaClient } from '../node_modules/.prisma/identity-client/index.js';
import {
  EVENT_TYPES,
  QUEUES,
  SERVICE_EVENT_QUEUES,
  ObjectStorageClient,
  correlationMiddleware,
  createQueue,
  createRedisConnection,
  createWorkerWithDlq,
  getSystemNow,
  logStructured,
  recordTrace,
  requireAuth,
  signToken,
  startOutboxPoller,
  type AuthedRequest,
  type EventEnvelope,
  type UserRole
} from '@pariksha/shared';

const SERVICE_NAME = 'identity-payment';
const PORT = Number(process.env.PORT ?? 3001);
const SIMULATOR_URL = process.env.SIMULATOR_URL ?? 'http://localhost:3006';
const SELF_URL = process.env.SELF_URL ?? `http://identity-payment:${PORT}`;

const prisma = new PrismaClient();
const redis = createRedisConnection(SERVICE_NAME);
const storage = new ObjectStorageClient();
const targetEventQueues = SERVICE_EVENT_QUEUES.filter((q) => q !== QUEUES.EVENTS_IDENTITY).map((q) =>
  createQueue(q, redis)
);
const eventDlq = createQueue(QUEUES.EVENTS_DLQ, redis);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(correlationMiddleware(SERVICE_NAME, redis));

app.get('/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok', service: SERVICE_NAME });
  } catch (err) {
    res.status(500).json({ status: 'error', error: String(err) });
  }
});

// --- Auth: Account Signup, Password Login, OTP & Demo Role Login ---
function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, expectedHex] = stored.split(':');
  if (!salt || !expectedHex) return false;
  const actualBuf = crypto.scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  return actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf);
}

app.post('/api/identity/auth/signup', async (req, res) => {
  const { name, email, password, role = 'CANDIDATE', departmentId, hubId } = req.body as {
    name?: string;
    email?: string;
    password?: string;
    role?: UserRole;
    departmentId?: string;
    hubId?: string;
  };
  if (!name?.trim() || !email?.trim() || !password || password.length < 6) {
    res.status(400).json({ error: 'Name, valid email, and password (min 6 characters) are required' });
    return;
  }
  const normalizedEmail = email.trim().toLowerCase();
  const existing = await prisma.userAccount.findUnique({ where: { email: normalizedEmail } });
  if (existing) {
    res.status(409).json({ error: 'An account with this email already exists' });
    return;
  }

  const linkedCandidate = await prisma.candidate.findUnique({ where: { email: normalizedEmail } });
  const account = await prisma.userAccount.create({
    data: {
      name: name.trim(),
      email: normalizedEmail,
      passwordHash: hashPassword(password),
      role,
      candidateId: linkedCandidate?.id ?? null,
      departmentId: role === 'DEPARTMENT' ? departmentId ?? 'DEPT-01' : null,
      hubId: role === 'HUB_OPERATOR' ? hubId ?? 'HUB-01' : null
    }
  });

  const token = signToken({
    sub: account.id,
    role: account.role as UserRole,
    name: account.name,
    candidateId: account.candidateId ?? undefined,
    departmentId: account.departmentId ?? undefined,
    hubId: account.hubId ?? undefined
  });

  res.status(201).json({
    token,
    user: { id: account.id, name: account.name, email: account.email, role: account.role },
    candidate: linkedCandidate
  });
});

app.post('/api/identity/auth/login', async (req, res) => {
  const { email, password } = req.body as { email?: string; password?: string };
  if (!email?.trim() || !password) {
    res.status(400).json({ error: 'Email and password are required' });
    return;
  }
  const normalizedEmail = email.trim().toLowerCase();
  const account = await prisma.userAccount.findUnique({ where: { email: normalizedEmail } });
  if (!account || !verifyPassword(password, account.passwordHash)) {
    res.status(401).json({ error: 'Invalid email or password' });
    return;
  }

  const linkedCandidate = account.candidateId
    ? await prisma.candidate.findUnique({ where: { id: account.candidateId } })
    : await prisma.candidate.findUnique({ where: { email: normalizedEmail } });

  const token = signToken({
    sub: account.id,
    role: account.role as UserRole,
    name: account.name,
    candidateId: linkedCandidate?.id ?? account.candidateId ?? undefined,
    departmentId: account.departmentId ?? undefined,
    hubId: account.hubId ?? undefined
  });

  res.json({
    token,
    user: { id: account.id, name: account.name, email: account.email, role: account.role },
    candidate: linkedCandidate
  });
});

app.post('/api/identity/auth/otp/request', async (req, res) => {
  const { identifier, role = 'CANDIDATE' } = req.body as { identifier?: string; role?: UserRole };
  if (!identifier) {
    res.status(400).json({ error: 'identifier is required' });
    return;
  }
  const otpCode = '123456';
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  await prisma.otpSession.create({
    data: { identifier, otpCode, role, expiresAt }
  });
  res.json({ message: 'OTP generated (demo mode)', demoOtp: otpCode, identifier, role });
});

app.post('/api/identity/auth/otp/verify', async (req, res) => {
  const { identifier, otpCode } = req.body as { identifier?: string; otpCode?: string };
  if (!identifier || !otpCode) {
    res.status(400).json({ error: 'identifier and otpCode are required' });
    return;
  }
  const session = await prisma.otpSession.findFirst({
    where: { identifier, otpCode, consumed: false, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' }
  });
  if (!session) {
    res.status(401).json({ error: 'Invalid or expired OTP' });
    return;
  }
  await prisma.otpSession.update({ where: { id: session.id }, data: { consumed: true } });

  const candidate = await prisma.candidate.findFirst({
    where: { OR: [{ email: identifier }, { applicationNo: identifier }] }
  });

  const token = signToken({
    sub: candidate?.id ?? identifier,
    role: session.role as UserRole,
    name: candidate?.name ?? `${session.role} User`,
    candidateId: candidate?.id
  });
  res.json({ token, role: session.role, candidate });
});

app.post('/api/identity/auth/demo-login', async (req, res) => {
  const { role, applicationNo, departmentId, hubId } = req.body as {
    role: UserRole;
    applicationNo?: string;
    departmentId?: string;
    hubId?: string;
  };
  let candidate = null;
  if (role === 'CANDIDATE') {
    candidate = applicationNo
      ? await prisma.candidate.findUnique({ where: { applicationNo } })
      : await prisma.candidate.findFirst({ orderBy: { createdAt: 'asc' } });
  }
  const token = signToken({
    sub: candidate?.id ?? `${role.toLowerCase()}-demo`,
    role,
    name: candidate?.name ?? `Demo ${role}`,
    candidateId: candidate?.id,
    departmentId: departmentId ?? 'DEPT-01',
    hubId: hubId ?? 'HUB-01'
  });
  res.json({ token, role, candidate });
});

// --- Candidate Registration ---
app.post('/api/identity/candidates', async (req: AuthedRequest, res) => {
  const correlationId = req.correlationId ?? crypto.randomUUID();
  const {
    name,
    email,
    phone,
    dob,
    feeWaiverEligible = false,
    needsGroundFloor = false,
    needsScribe = false,
    districtPref1,
    districtPref2,
    districtPref3,
    applicationTime
  } = req.body as Record<string, unknown>;

  if (!name || !email || !phone || !dob || !districtPref1 || !districtPref2 || !districtPref3) {
    res.status(400).json({ error: 'Missing required candidate fields' });
    return;
  }

  const now = applicationTime ? new Date(String(applicationTime)) : await getSystemNow(redis, req);
  const applicationNo = `APP${Date.now().toString().slice(-6)}${crypto.randomInt(100, 999)}`;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const candidate = await tx.candidate.create({
        data: {
          applicationNo,
          name: String(name),
          email: String(email),
          phone: String(phone),
          dob: String(dob),
          feeWaiverEligible: Boolean(feeWaiverEligible),
          needsGroundFloor: Boolean(needsGroundFloor),
          needsScribe: Boolean(needsScribe),
          districtPref1: String(districtPref1),
          districtPref2: String(districtPref2),
          districtPref3: String(districtPref3),
          applicationTime: now,
          status: feeWaiverEligible ? 'FEE_PAID' : 'APPLIED'
        }
      });

      const photoKey = `photos/${candidate.id}/v1.svg`;
      const svgPlaceholder = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="140"><rect width="120" height="140" fill="#e2e8f0"/><text x="10" y="75" font-size="12" fill="#334155">${candidate.applicationNo}</text></svg>`;
      await storage.putObject(photoKey, Buffer.from(svgPlaceholder), 'image/svg+xml');

      const updated = await tx.candidate.update({
        where: { id: candidate.id },
        data: { photoKey }
      });

      await tx.outboxEvent.create({
        data: {
          eventType: EVENT_TYPES.CANDIDATE_APPLIED,
          schemaVersion: 1,
          aggregateType: 'Candidate',
          aggregateId: updated.id,
          correlationId,
          occurredAt: now,
          payload: {
            candidateId: updated.id,
            applicationNo: updated.applicationNo,
            name: updated.name,
            dob: updated.dob,
            phone: updated.phone,
            email: updated.email,
            needsGroundFloor: updated.needsGroundFloor,
            needsScribe: updated.needsScribe,
            districtPrefs: [updated.districtPref1, updated.districtPref2, updated.districtPref3],
            applicationTime: updated.applicationTime.toISOString(),
            photoKey: updated.photoKey,
            photoVersion: updated.photoVersion,
            feeWaiverEligible: updated.feeWaiverEligible
          }
        }
      });

      if (feeWaiverEligible) {
        const payment = await tx.payment.create({
          data: {
            candidateId: updated.id,
            purpose: 'EXAM_FEE',
            referenceId: 'EXAM',
            amountPaise: 0,
            status: 'SUCCEEDED',
            gatewayTxnId: `WAIVER-${updated.id}`,
            reconciledVia: 'WAIVER'
          }
        });
        await tx.outboxEvent.create({
          data: {
            eventType: EVENT_TYPES.EXAM_FEE_PAID,
            schemaVersion: 1,
            aggregateType: 'Payment',
            aggregateId: payment.id,
            correlationId,
            occurredAt: now,
            payload: {
              paymentId: payment.id,
              candidateId: updated.id,
              amountPaise: 0,
              waived: true
            }
          }
        });
      }

      return updated;
    });

    const token = signToken({
      sub: result.id,
      role: 'CANDIDATE',
      name: result.name,
      candidateId: result.id
    });

    res.status(201).json({ candidate: result, token });
  } catch (err: unknown) {
    res.status(409).json({ error: 'Candidate creation failed (duplicate email?)', details: String(err) });
  }
});

// Admin-only full visibility endpoints (accounts & payment/refund ledger)
app.get('/api/identity/accounts', requireAuth(['ADMIN']), async (_req, res) => {
  const accounts = await prisma.userAccount.findMany({
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      candidateId: true,
      departmentId: true,
      hubId: true,
      createdAt: true
    },
    orderBy: { createdAt: 'desc' },
    take: 500
  });
  res.json({ accounts });
});

app.get('/api/identity/payments', requireAuth(['ADMIN']), async (_req, res) => {
  const payments = await prisma.payment.findMany({
    include: {
      candidate: { select: { applicationNo: true, name: true } },
      refund: true
    },
    orderBy: { createdAt: 'desc' },
    take: 500
  });
  res.json({ payments });
});

// Strict privacy enforcement (Invariant 10): only own candidate or ADMIN
app.get('/api/identity/candidates/:id', requireAuth(['CANDIDATE', 'ADMIN']), async (req: AuthedRequest, res) => {
  const id = String(req.params.id);
  if (req.user?.role === 'CANDIDATE' && req.user.candidateId !== id) {
    res.status(403).json({ error: 'Access denied: cannot view another candidate personal details' });
    return;
  }
  const candidate = await prisma.candidate.findUnique({
    where: { id },
    include: { payments: { include: { refund: true } } }
  });
  if (!candidate) {
    res.status(404).json({ error: 'Candidate not found' });
    return;
  }
  res.json(candidate);
});

app.get('/api/identity/candidates', requireAuth(['ADMIN']), async (req, res) => {
  const limit = Math.min(Number(req.query.limit ?? 100), 500);
  const [candidates, totalCount, paidCount] = await Promise.all([
    prisma.candidate.findMany({
      take: limit,
      orderBy: { applicationTime: 'desc' }
    }),
    prisma.candidate.count(),
    prisma.candidate.count({ where: { status: 'FEE_PAID' } })
  ]);
  res.json({ candidates, count: candidates.length, totalCount, paidCount, pendingCount: totalCount - paidCount });
});

app.get('/api/identity/candidates/:id/photo', requireAuth(['CANDIDATE', 'ADMIN']), async (req: AuthedRequest, res) => {
  const id = String(req.params.id);
  if (req.user?.role === 'CANDIDATE' && req.user.candidateId !== id) {
    res.status(403).json({ error: 'Access denied: cannot view another candidate photo' });
    return;
  }
  const candidate = await prisma.candidate.findUnique({ where: { id } });
  if (!candidate || !candidate.photoKey) {
    res.status(404).json({ error: 'Photo not found' });
    return;
  }
  const buf = await storage.getObjectBuffer(candidate.photoKey);
  res.setHeader('Content-Type', candidate.photoKey.endsWith('.svg') ? 'image/svg+xml' : 'image/png');
  res.send(buf);
});

// Scenario 5: Photo update triggers urgent admit-card regeneration
app.post(
  '/api/identity/candidates/:id/photo',
  requireAuth(['CANDIDATE', 'ADMIN']),
  upload.single('photo'),
  async (req: AuthedRequest, res) => {
    const correlationId = req.correlationId ?? crypto.randomUUID();
    const id = String(req.params.id);
    if (req.user?.role === 'CANDIDATE' && req.user.candidateId !== id) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    const candidate = await prisma.candidate.findUnique({ where: { id } });
    if (!candidate) {
      res.status(404).json({ error: 'Candidate not found' });
      return;
    }

    const nextVersion = candidate.photoVersion + 1;
    const photoKey = `photos/${id}/v${nextVersion}.${req.file ? 'png' : 'svg'}`;
    const body =
      req.file?.buffer ??
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="140"><rect width="120" height="140" fill="#dbeafe"/><text x="10" y="75" font-size="12" fill="#1e3a8a">${candidate.applicationNo} v${nextVersion}</text></svg>`
      );

    await storage.putObject(photoKey, body, req.file ? req.file.mimetype : 'image/svg+xml');
    const now = await getSystemNow(redis, req);

    const updated = await prisma.$transaction(async (tx) => {
      const c = await tx.candidate.update({
        where: { id },
        data: { photoKey, photoVersion: nextVersion }
      });
      await tx.outboxEvent.create({
        data: {
          eventType: EVENT_TYPES.CANDIDATE_PHOTO_UPDATED,
          schemaVersion: 1,
          aggregateType: 'Candidate',
          aggregateId: c.id,
          correlationId,
          occurredAt: now,
          payload: {
            candidateId: c.id,
            applicationNo: c.applicationNo,
            photoKey: c.photoKey,
            photoVersion: c.photoVersion
          }
        }
      });
      return c;
    });

    res.json({ candidate: updated, message: 'Photo updated; urgent admit card regeneration queued' });
  }
);

// --- Payments (Invariant 1 + Scenario 1) ---
async function finalizePaymentSucceeded(params: {
  paymentId: string;
  gatewayTxnId: string;
  reconciledVia: string;
  correlationId: string;
  now: Date;
}) {
  return prisma.$transaction(async (tx) => {
    // Lock row with conditional update so concurrent callbacks never double-emit
    const existing = await tx.payment.findUnique({ where: { id: params.paymentId } });
    if (!existing) return null;
    if (existing.status === 'SUCCEEDED' || existing.status === 'REFUNDED') {
      return { payment: existing, newlyConfirmed: false };
    }

    const updated = await tx.payment.update({
      where: { id: params.paymentId, status: 'INITIATED' },
      data: {
        status: 'SUCCEEDED',
        gatewayTxnId: params.gatewayTxnId,
        reconciledVia: params.reconciledVia
      }
    });

    if (updated.purpose === 'EXAM_FEE') {
      await tx.candidate.update({
        where: { id: updated.candidateId },
        data: { status: 'FEE_PAID' }
      });
      await tx.outboxEvent.create({
        data: {
          eventType: EVENT_TYPES.EXAM_FEE_PAID,
          schemaVersion: 1,
          aggregateType: 'Payment',
          aggregateId: updated.id,
          correlationId: params.correlationId,
          occurredAt: params.now,
          payload: {
            paymentId: updated.id,
            candidateId: updated.candidateId,
            amountPaise: updated.amountPaise,
            gatewayTxnId: params.gatewayTxnId
          }
        }
      });
    } else if (updated.purpose === 'OBJECTION_FEE') {
      await tx.outboxEvent.create({
        data: {
          eventType: EVENT_TYPES.OBJECTION_FEE_PAID,
          schemaVersion: 1,
          aggregateType: 'Payment',
          aggregateId: updated.id,
          correlationId: params.correlationId,
          occurredAt: params.now,
          payload: {
            paymentId: updated.id,
            candidateId: updated.candidateId,
            objectionId: updated.referenceId,
            amountPaise: updated.amountPaise,
            gatewayTxnId: params.gatewayTxnId
          }
        }
      });
    }

    return { payment: updated, newlyConfirmed: true };
  });
}

app.post('/api/identity/payments/initiate', async (req: AuthedRequest, res) => {
  const correlationId = req.correlationId ?? crypto.randomUUID();
  const { candidateId, purpose = 'EXAM_FEE', referenceId = 'EXAM' } = req.body as {
    candidateId: string;
    purpose?: 'EXAM_FEE' | 'OBJECTION_FEE';
    referenceId?: string;
  };

  if (!candidateId) {
    res.status(400).json({ error: 'candidateId is required' });
    return;
  }

  const candidate = await prisma.candidate.findUnique({ where: { id: candidateId } });
  if (!candidate) {
    res.status(404).json({ error: 'Candidate not found' });
    return;
  }

  const amountPaise = purpose === 'EXAM_FEE' ? (candidate.feeWaiverEligible ? 0 : 50000) : 10000;

  // Idempotent upsert: only one payment record ever exists per (candidateId, purpose, referenceId)
  let payment = await prisma.payment.findUnique({
    where: { candidateId_purpose_referenceId: { candidateId, purpose, referenceId } }
  });

  if (payment && (payment.status === 'SUCCEEDED' || payment.status === 'REFUNDED')) {
    res.json({ payment, idempotentHit: true, message: 'Already paid; no duplicate charge' });
    return;
  }

  if (!payment) {
    try {
      payment = await prisma.payment.create({
        data: { candidateId, purpose, referenceId, amountPaise, status: 'INITIATED' }
      });
    } catch {
      payment = await prisma.payment.findUniqueOrThrow({
        where: { candidateId_purpose_referenceId: { candidateId, purpose, referenceId } }
      });
    }
  }

  if (payment.status === 'SUCCEEDED' || payment.status === 'REFUNDED') {
    res.json({ payment, idempotentHit: true });
    return;
  }

  const now = await getSystemNow(redis, req);

  // Call Payment Gateway Simulator; handle timeout via authoritative status query
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const gwRes = await fetch(`${SIMULATOR_URL}/sim/gateway/pay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-correlation-id': correlationId },
      body: JSON.stringify({
        paymentId: payment.id,
        candidateId,
        amountPaise,
        callbackUrl: `${SELF_URL}/api/identity/payments/callback`
      }),
      signal: controller.signal
    });
    clearTimeout(timeout);

    if (gwRes.ok) {
      const gwData = (await gwRes.json()) as { status: string; gatewayTxnId: string };
      if (gwData.status === 'SUCCEEDED') {
        const finalized = await finalizePaymentSucceeded({
          paymentId: payment.id,
          gatewayTxnId: gwData.gatewayTxnId,
          reconciledVia: 'DIRECT_RESPONSE',
          correlationId,
          now
        });
        res.json({ payment: finalized?.payment ?? payment, reconciled: false });
        return;
      }
    }
  } catch {
    // Gateway timed out: reconcile via authoritative status query
  }

  // Reconciliation query to payment gateway
  try {
    const statusRes = await fetch(`${SIMULATOR_URL}/sim/gateway/status/${payment.id}`, {
      headers: { 'x-correlation-id': correlationId }
    });
    if (statusRes.ok) {
      const statusData = (await statusRes.json()) as { status: string; gatewayTxnId?: string };
      if (statusData.status === 'SUCCEEDED' && statusData.gatewayTxnId) {
        const finalized = await finalizePaymentSucceeded({
          paymentId: payment.id,
          gatewayTxnId: statusData.gatewayTxnId,
          reconciledVia: 'STATUS_QUERY',
          correlationId,
          now
        });
        res.json({ payment: finalized?.payment ?? payment, reconciled: true });
        return;
      }
    }
  } catch {
    // Still pending callback
  }

  res.status(202).json({ payment, status: 'PENDING_RECONCILIATION' });
});

// Idempotent Gateway Callback (handles duplicate or 1-hour-late callbacks)
app.post('/api/identity/payments/callback', async (req: AuthedRequest, res) => {
  const correlationId = req.correlationId ?? crypto.randomUUID();
  const { paymentId, status, gatewayTxnId } = req.body as {
    paymentId: string;
    status: string;
    gatewayTxnId: string;
  };
  if (!paymentId || !gatewayTxnId) {
    res.status(400).json({ error: 'paymentId and gatewayTxnId required' });
    return;
  }

  const existing = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!existing) {
    res.status(404).json({ error: 'Payment not found' });
    return;
  }

  // Resolve callback vs status query disagreement conservatively: query gateway ledger when status !== SUCCEEDED
  let effectiveStatus = status;
  if (status !== 'SUCCEEDED') {
    try {
      const q = await fetch(`${SIMULATOR_URL}/sim/gateway/status/${paymentId}`);
      if (q.ok) {
        const qData = (await q.json()) as { status: string };
        if (qData.status === 'SUCCEEDED') effectiveStatus = 'SUCCEEDED';
      }
    } catch {
      // ignore
    }
  }

  if (effectiveStatus === 'SUCCEEDED') {
    const now = await getSystemNow(redis, req);
    const finalized = await finalizePaymentSucceeded({
      paymentId,
      gatewayTxnId,
      reconciledVia: 'CALLBACK',
      correlationId,
      now
    });
    res.json({
      payment: finalized?.payment,
      duplicateCallbackIgnored: !(finalized?.newlyConfirmed ?? false)
    });
    return;
  }

  res.json({ payment: existing, status: existing.status });
});

// --- Event Consumer: Listen for ObjectionUpheld -> Exactly-once refund ---
const eventsWorker = createWorkerWithDlq<EventEnvelope>({
  queueName: QUEUES.EVENTS_IDENTITY,
  dlqQueueName: QUEUES.EVENTS_DLQ,
  connection: redis,
  dlqQueue: eventDlq,
  processor: async (job) => {
    const evt = job.data;
    if (evt.eventType !== EVENT_TYPES.OBJECTION_UPHELD) return;

    const payload = evt.payload as { objectionId: string; candidateId: string };
    const payment = await prisma.payment.findUnique({
      where: {
        candidateId_purpose_referenceId: {
          candidateId: payload.candidateId,
          purpose: 'OBJECTION_FEE',
          referenceId: payload.objectionId
        }
      }
    });
    if (!payment || payment.status !== 'SUCCEEDED') return;

    const alreadyProcessed = await prisma.processedEvent.findUnique({ where: { eventId: evt.eventId } });
    if (alreadyProcessed) return;

    const gwRes = await fetch(`${SIMULATOR_URL}/sim/gateway/refund`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-correlation-id': evt.correlationId },
      body: JSON.stringify({
        paymentId: payment.id,
        objectionId: payload.objectionId,
        amountPaise: payment.amountPaise
      })
    });
    if (!gwRes.ok) {
      throw new Error(`Refund gateway failed with status ${gwRes.status}`);
    }
    const gwData = (await gwRes.json()) as { gatewayRefundId: string };

    await prisma.$transaction(async (tx) => {
      const existingRefund = await tx.refund.findUnique({ where: { objectionId: payload.objectionId } });
      if (existingRefund) return;

      await tx.processedEvent.create({
        data: { eventId: evt.eventId, eventType: evt.eventType }
      });

      const refund = await tx.refund.create({
        data: {
          paymentId: payment.id,
          objectionId: payload.objectionId,
          candidateId: payload.candidateId,
          amountPaise: payment.amountPaise,
          gatewayRefundId: gwData.gatewayRefundId
        }
      });

      await tx.payment.update({
        where: { id: payment.id },
        data: { status: 'REFUNDED' }
      });

      await tx.outboxEvent.create({
        data: {
          eventType: EVENT_TYPES.OBJECTION_REFUNDED,
          schemaVersion: 1,
          aggregateType: 'Refund',
          aggregateId: refund.id,
          correlationId: evt.correlationId,
          payload: {
            refundId: refund.id,
            objectionId: payload.objectionId,
            candidateId: payload.candidateId,
            amountPaise: refund.amountPaise,
            gatewayRefundId: refund.gatewayRefundId
          }
        }
      });
    });

    await recordTrace(redis, {
      correlationId: evt.correlationId,
      service: SERVICE_NAME,
      stage: 'objection-refunded',
      message: `Refunded objection ${payload.objectionId} once`,
      timestamp: new Date().toISOString()
    });
  }
});

async function start() {
  await storage.ensureBucket();
  const poller = startOutboxPoller({
    serviceName: SERVICE_NAME,
    redis,
    targetQueues: targetEventQueues,
    delegate: {
      findPending: (limit) =>
        prisma.outboxEvent.findMany({
          where: { publishedAt: null },
          orderBy: { occurredAt: 'asc' },
          take: limit
        }),
      markPublished: async (id) => {
        await prisma.outboxEvent.update({ where: { id }, data: { publishedAt: new Date() } });
      }
    }
  });

  const server = app.listen(PORT, () => {
    logStructured({
      level: 'info',
      service: SERVICE_NAME,
      correlationId: 'startup',
      stage: 'boot',
      message: `${SERVICE_NAME} listening on port ${PORT}`
    });
  });

  const shutdown = async () => {
    poller.stop();
    await eventsWorker.close();
    server.close();
    await prisma.$disconnect();
    redis.disconnect();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
