import { isTestLoad, isValidIndianMobile, normalizeIndianPhone } from '@shared/utils/piiMask';
import type { MmtClassificationResult, RawMmtInquiry } from './mmt-types';

const BOOKING_FALLBACK_RE =
  /\b(book\s+a\s+service|hire\s+a\s+worker|workers?\s+needed|bulk\s*\/\s*commercial|direct\s+hiring\s+request|need\s+(?:a\s+)?(?:plumber|electrician|carpenter|cleaner|painter|helper|technician|worker|guard))\b/i;

const SEEKER_SKIP_RE =
  /\b(join\s+as\s+a?\s*worker|apply\s+for|1-tap\s+iti\s+application|looking\s+for\s+(?:a\s+)?job|need\s+(?:a\s+)?job|want\s+(?:daily\s+)?work)\b/i;

/**
 * 3-stage deterministic intent classifier for MetroMitra (MMT) WhatsApp inquiries.
 * Strictly processes HIRE, BULK, and ITI_HIRE booking requests while skipping
 * JOIN, ITI_JOB_APPLY, SUPPORT, and ITI_BENCHMARK (~73% of traffic).
 */
export function classifyMmtInquiry(raw: RawMmtInquiry): MmtClassificationResult {
  const intent = String(raw.intent || '').trim().toUpperCase();
  const text = [raw.message, raw.location, raw.service].filter(Boolean).join(' ');

  // Stage A: Explicit non-booking intents — ALWAYS skip Calendar/Tasks reminders
  if (
    intent === 'JOIN' ||
    intent === 'ITI_JOB_APPLY' ||
    intent === 'SUPPORT' ||
    intent === 'ITI_BENCHMARK' ||
    intent === 'ITI_UNLOCK'
  ) {
    return { process: false, sourceType: null, reason: `NON_BOOKING_INTENT:${intent}` };
  }

  // Stage A: Explicit booking intents
  let sourceType: MmtClassificationResult['sourceType'] = null;
  if (intent === 'HIRE') {
    sourceType = 'MMT_WA_HIRE';
  } else if (intent === 'BULK') {
    sourceType = 'MMT_WA_BULK';
  } else if (intent === 'ITI_HIRE') {
    sourceType = 'MMT_ITI_HIRE';
  } else {
    // Stage B: Unknown/legacy intent fallback
    if (SEEKER_SKIP_RE.test(text) && !BOOKING_FALLBACK_RE.test(text)) {
      return { process: false, sourceType: null, reason: `SEEKER_TEXT:${intent || 'EMPTY'}` };
    }
    if (BOOKING_FALLBACK_RE.test(text)) {
      sourceType = /bulk|workers?\s+needed|contractor/i.test(text) ? 'MMT_WA_BULK' : 'MMT_WA_HIRE';
    } else {
      return { process: false, sourceType: null, reason: `UNRECOGNIZED_INTENT:${intent || 'EMPTY'}` };
    }
  }

  // Stage C: Junk / test / invalid phone gate
  if (!raw.isTestReminder) {
    if (isTestLoad(raw.name, raw.phone, null)) {
      return { process: false, sourceType: null, reason: 'TEST_OR_INTERNAL_RECORD' };
    }
    const phone = normalizeIndianPhone(raw.phone);
    if (!isValidIndianMobile(phone)) {
      return { process: false, sourceType: null, reason: 'INVALID_MOBILE_NUMBER' };
    }
    if (/^(900000|999999|123456)/.test(phone)) {
      return { process: false, sourceType: null, reason: 'TEST_PHONE_PATTERN' };
    }
  } else {
    if (!normalizeIndianPhone(raw.phone)) {
      return { process: false, sourceType: null, reason: 'MISSING_PHONE_FOR_TEST' };
    }
  }

  return { process: true, sourceType, reason: 'MMT_BOOKING_ELIGIBLE' };
}
