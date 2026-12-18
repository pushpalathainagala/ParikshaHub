import crypto from 'node:crypto';

export interface SignedWebhookHeaders {
  'x-pariksha-key-id': string;
  'x-pariksha-timestamp': string;
  'x-pariksha-event-id': string;
  'x-pariksha-signature': string;
}

export function signWebhookPayload(params: {
  secret: string;
  keyId: string;
  timestamp: string;
  eventId: string;
  rawBody: string;
}): SignedWebhookHeaders {
  const signingInput = `${params.timestamp}.${params.eventId}.${params.rawBody}`;
  const digest = crypto.createHmac('sha256', params.secret).update(signingInput).digest('hex');
  return {
    'x-pariksha-key-id': params.keyId,
    'x-pariksha-timestamp': params.timestamp,
    'x-pariksha-event-id': params.eventId,
    'x-pariksha-signature': `v1=${digest}`
  };
}

export function verifyWebhookSignature(params: {
  secret: string;
  timestamp: string;
  eventId: string;
  rawBody: string;
  signatureHeader: string;
  maxSkewSeconds?: number;
  nowMs?: number;
}): { valid: boolean; reason?: string } {
  const tsMs = Date.parse(params.timestamp);
  if (Number.isNaN(tsMs)) {
    return { valid: false, reason: 'Invalid timestamp' };
  }
  const maxSkew = (params.maxSkewSeconds ?? 300) * 1000;
  const now = params.nowMs ?? Date.now();
  if (Math.abs(now - tsMs) > maxSkew) {
    return { valid: false, reason: 'Timestamp outside allowed skew window' };
  }

  const expectedHex = crypto
    .createHmac('sha256', params.secret)
    .update(`${params.timestamp}.${params.eventId}.${params.rawBody}`)
    .digest('hex');
  const providedHex = params.signatureHeader.replace(/^v1=/, '');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(providedHex, 'hex');
  if (expectedBuf.length !== providedBuf.length) {
    return { valid: false, reason: 'Signature length mismatch' };
  }
  if (!crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return { valid: false, reason: 'Signature mismatch' };
  }
  return { valid: true };
}
