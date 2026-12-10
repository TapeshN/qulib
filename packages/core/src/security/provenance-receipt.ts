import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ConfidenceSubject, EvidenceItem } from '../schemas/confidence.schema.js';

const PROCESS_RECEIPT_SECRET = randomBytes(32);
const RECEIPT_PREFIX = 'qulib-rcpt-v1:';

function getReceiptSecretKey(): Buffer {
  const configured = process.env.QULIB_RECEIPT_SECRET?.trim();
  if (configured && configured.length >= 16) {
    return Buffer.from(configured, 'utf8');
  }
  return PROCESS_RECEIPT_SECRET;
}

function computeCanonicalPayload(
  item: Pick<
    EvidenceItem,
    'source' | 'score' | 'weight' | 'applicability' | 'blocking' | 'evidence' | 'collectedAt' | 'collector'
  >,
  subject: Pick<ConfidenceSubject, 'kind' | 'ref'> & { tenantId?: string }
): string {
  const evidenceDigest = createHash('sha256')
    .update(JSON.stringify(item.evidence ?? []))
    .digest('hex');

  return JSON.stringify([
    1,
    subject.tenantId ?? 'default',
    subject.kind,
    subject.ref,
    item.source,
    item.score,
    item.weight,
    item.applicability ?? 'applicable',
    Boolean(item.blocking),
    item.collectedAt,
    item.collector.tool,
    item.collector.inputRef ?? '',
    evidenceDigest,
  ]);
}

/**
 * Issues a tamper-evident HMAC-SHA256 execution receipt binding an `EvidenceItem`
 * to its collector execution, subject, tenant, timestamp, score, weight, and evidence lines.
 */
export function issueEvidenceReceipt(
  item: Pick<
    EvidenceItem,
    'source' | 'score' | 'weight' | 'applicability' | 'blocking' | 'evidence' | 'collectedAt' | 'collector'
  >,
  subject: Pick<ConfidenceSubject, 'kind' | 'ref'> & { tenantId?: string }
): string {
  const payload = computeCanonicalPayload(item, subject);
  const mac = createHmac('sha256', getReceiptSecretKey()).update(payload).digest('hex');
  return `${RECEIPT_PREFIX}${mac}`;
}

/**
 * Stamps a fresh server-issued execution receipt onto an `EvidenceItem`.
 */
export function attachEvidenceReceipt(
  item: EvidenceItem,
  subject: Pick<ConfidenceSubject, 'kind' | 'ref'> & { tenantId?: string }
): EvidenceItem {
  const receipt = issueEvidenceReceipt(item, subject);
  return {
    ...item,
    collector: {
      ...item.collector,
      receipt,
    },
  };
}

/**
 * Verifies in constant time that `item.collector.receipt` was issued by this
 * Qulib host for the exact `(subject, tenant, collector, score, weight, collectedAt, evidence)` tuple.
 */
export function verifyEvidenceReceipt(
  item: EvidenceItem,
  subject: Pick<ConfidenceSubject, 'kind' | 'ref'> & { tenantId?: string }
): boolean {
  const receipt = item.collector?.receipt;
  if (!receipt || typeof receipt !== 'string' || !receipt.startsWith(RECEIPT_PREFIX)) {
    return false;
  }
  const providedHex = receipt.slice(RECEIPT_PREFIX.length);
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) {
    return false;
  }
  const expectedMac = createHmac('sha256', getReceiptSecretKey())
    .update(computeCanonicalPayload(item, subject))
    .digest();
  const providedBuf = Buffer.from(providedHex, 'hex');
  if (providedBuf.length !== expectedMac.length) {
    return false;
  }
  return timingSafeEqual(providedBuf, expectedMac);
}
