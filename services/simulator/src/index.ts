import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import { correlationMiddleware, logStructured, verifyWebhookSignature } from '@pariksha/shared';

const SERVICE_NAME = 'simulator';
const PORT = Number(process.env.PORT ?? 3006);
const WEBHOOK_SECRET = process.env.WEBHOOK_HMAC_SECRET ?? 'parikshahub-local-dept-hmac-secret-change-in-prod';

export interface SimFaultConfig {
  payment: {
    simulateTimeout: boolean;
    duplicateCallback: boolean;
    lateCallbackDelayMs: number;
    callbackStatusMismatch: boolean;
  };
  sms: {
    dropRate: number; // 0..1 (e.g. 0.02 = 2% silent drop)
    forceOutage: boolean;
  };
  whatsapp: {
    receiptDelayMs: number;
    forceOutage: boolean;
  };
  departments: {
    downDepartmentIds: string[];
  };
}

const config: SimFaultConfig = {
  payment: {
    simulateTimeout: false,
    duplicateCallback: false,
    lateCallbackDelayMs: 50,
    callbackStatusMismatch: false
  },
  sms: {
    dropRate: 0.02,
    forceOutage: false
  },
  whatsapp: {
    receiptDelayMs: 50,
    forceOutage: false
  },
  departments: {
    downDepartmentIds: []
  }
};

// In-memory ledger for verifying exact-once charges/refunds/notifications in tests & scenarios
const paymentLedger = new Map<string, { paymentId: string; gatewayTxnId: string; status: string; amountPaise: number }>();
const refundLedger: Array<{ paymentId: string; objectionId: string; amountPaise: number; gatewayRefundId: string }> = [];
const smsSent: Array<{ vendorMsgId: string; to: string; notificationId: string; silentlyDropped: boolean }> = [];
const whatsappSent: Array<{ vendorMsgId: string; to: string; notificationId: string }> = [];
const departmentWebhooksReceived: Array<{
  departmentId: string;
  eventId: string;
  verified: boolean;
  payload: unknown;
  receivedAt: string;
}> = [];

const app = express();
app.use(cors());
app.use(
  express.json({
    limit: '10mb',
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: string }).rawBody = buf.toString('utf8');
    }
  })
);
app.use(correlationMiddleware(SERVICE_NAME));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: SERVICE_NAME });
});

app.get('/sim/config', (_req, res) => {
  res.json(config);
});

app.post('/sim/config', (req, res) => {
  const patch = req.body as Partial<SimFaultConfig>;
  if (patch.payment) Object.assign(config.payment, patch.payment);
  if (patch.sms) Object.assign(config.sms, patch.sms);
  if (patch.whatsapp) Object.assign(config.whatsapp, patch.whatsapp);
  if (patch.departments) Object.assign(config.departments, patch.departments);
  res.json(config);
});

app.post('/sim/reset', (_req, res) => {
  paymentLedger.clear();
  refundLedger.length = 0;
  smsSent.length = 0;
  whatsappSent.length = 0;
  departmentWebhooksReceived.length = 0;
  config.payment = { simulateTimeout: false, duplicateCallback: false, lateCallbackDelayMs: 50, callbackStatusMismatch: false };
  config.sms = { dropRate: 0.02, forceOutage: false };
  config.whatsapp = { receiptDelayMs: 50, forceOutage: false };
  config.departments = { downDepartmentIds: [] };
  res.json({ reset: true });
});

app.get('/sim/ledger', (_req, res) => {
  res.json({
    payments: Array.from(paymentLedger.values()),
    refunds: refundLedger,
    smsCount: smsSent.length,
    smsDroppedCount: smsSent.filter((s) => s.silentlyDropped).length,
    whatsappCount: whatsappSent.length,
    departmentWebhooksCount: departmentWebhooksReceived.length,
    departmentWebhooksReceived
  });
});

// --- Payment Gateway Simulator ---
app.post('/sim/gateway/pay', async (req, res) => {
  const { paymentId, amountPaise, callbackUrl } = req.body as {
    paymentId: string;
    amountPaise: number;
    callbackUrl?: string;
  };

  let existing = paymentLedger.get(paymentId);
  if (!existing) {
    existing = {
      paymentId,
      gatewayTxnId: `GW-${crypto.randomBytes(6).toString('hex')}`,
      status: 'SUCCEEDED',
      amountPaise
    };
    paymentLedger.set(paymentId, existing);
  }

  if (callbackUrl) {
    const sendCb = async (statusOverride?: string) => {
      try {
        await fetch(callbackUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            paymentId,
            gatewayTxnId: existing!.gatewayTxnId,
            status: statusOverride ?? existing!.status
          })
        });
      } catch {
        // ignore network errors in simulator callback
      }
    };

    const delay = config.payment.lateCallbackDelayMs;
    setTimeout(() => {
      void sendCb(config.payment.callbackStatusMismatch ? 'FAILED' : 'SUCCEEDED');
    }, delay);

    if (config.payment.duplicateCallback) {
      setTimeout(() => {
        void sendCb('SUCCEEDED');
      }, delay + 120);
    }
  }

  if (config.payment.simulateTimeout) {
    // Hold response longer than caller's 3s timeout so caller reconciles via status query
    setTimeout(() => {
      if (!res.headersSent) {
        res.status(504).json({ error: 'Gateway timeout simulated' });
      }
    }, 3500);
    return;
  }

  res.json(existing);
});

app.get('/sim/gateway/status/:paymentId', (req, res) => {
  const entry = paymentLedger.get(req.params.paymentId);
  if (!entry) {
    res.status(404).json({ status: 'NOT_FOUND' });
    return;
  }
  res.json(entry);
});

app.post('/sim/gateway/refund', (req, res) => {
  const { paymentId, objectionId, amountPaise } = req.body as {
    paymentId: string;
    objectionId: string;
    amountPaise: number;
  };
  const gatewayRefundId = `RFND-${crypto.randomBytes(6).toString('hex')}`;
  refundLedger.push({ paymentId, objectionId, amountPaise, gatewayRefundId });
  res.json({ status: 'REFUNDED', gatewayRefundId });
});

// --- SMS Vendor Simulator (accepts 100/s, silently drops dropRate%) ---
app.post('/sim/sms/send', (req, res) => {
  if (config.sms.forceOutage) {
    res.status(503).json({ error: 'SMS Vendor Outage' });
    return;
  }
  const { to, notificationId } = req.body as { to: string; notificationId: string };
  const vendorMsgId = `SMS-${crypto.randomBytes(6).toString('hex')}`;
  const silentlyDropped = Math.random() < config.sms.dropRate;
  smsSent.push({ vendorMsgId, to, notificationId, silentlyDropped });
  res.json({ accepted: true, vendorMsgId });
});

app.post('/sim/sms/receipts', (req, res) => {
  const { vendorMsgIds } = req.body as { vendorMsgIds: string[] };
  const deliveredIds = smsSent
    .filter((m) => vendorMsgIds.includes(m.vendorMsgId) && !m.silentlyDropped)
    .map((m) => m.vendorMsgId);
  res.json({ deliveredIds });
});

// --- WhatsApp Vendor Simulator (reliable, delayed delivery receipts) ---
app.post('/sim/whatsapp/send', (req, res) => {
  if (config.whatsapp.forceOutage) {
    res.status(503).json({ error: 'WhatsApp Vendor Outage' });
    return;
  }
  const { to, notificationId, receiptCallbackUrl } = req.body as {
    to: string;
    notificationId: string;
    receiptCallbackUrl?: string;
  };
  const vendorMsgId = `WA-${crypto.randomBytes(6).toString('hex')}`;
  whatsappSent.push({ vendorMsgId, to, notificationId });

  if (receiptCallbackUrl) {
    setTimeout(async () => {
      try {
        await fetch(receiptCallbackUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ vendorMsgId, status: 'DELIVERED' })
        });
      } catch {
        // ignore
      }
    }, config.whatsapp.receiptDelayMs);
  }

  res.json({ accepted: true, vendorMsgId, deliveredImmediately: !receiptCallbackUrl });
});

// --- Department Webhook Receiver Simulator (verifies HMAC-SHA256 + outage switch) ---
app.post('/sim/departments/:departmentId/webhook', (req, res) => {
  const { departmentId } = req.params;
  if (config.departments.downDepartmentIds.includes(departmentId)) {
    res.status(503).json({ error: `Department ${departmentId} endpoint temporarily unavailable` });
    return;
  }

  const rawBody = (req as express.Request & { rawBody?: string }).rawBody ?? JSON.stringify(req.body);
  const timestamp = req.header('x-pariksha-timestamp') ?? '';
  const eventId = req.header('x-pariksha-event-id') ?? '';
  const signature = req.header('x-pariksha-signature') ?? '';

  const verification = verifyWebhookSignature({
    secret: WEBHOOK_SECRET,
    timestamp,
    eventId,
    rawBody,
    signatureHeader: signature
  });

  if (!verification.valid) {
    res.status(401).json({ error: 'Invalid webhook signature', reason: verification.reason });
    return;
  }

  departmentWebhooksReceived.push({
    departmentId,
    eventId,
    verified: true,
    payload: req.body,
    receivedAt: new Date().toISOString()
  });

  res.json({ accepted: true, verified: true, departmentId, eventId });
});

app.listen(PORT, () => {
  logStructured({
    level: 'info',
    service: SERVICE_NAME,
    correlationId: 'startup',
    stage: 'boot',
    message: `${SERVICE_NAME} listening on port ${PORT}`
  });
});
