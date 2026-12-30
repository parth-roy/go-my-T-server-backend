import { isTestLoad, isValidIndianMobile, normalizeIndianPhone } from '@shared/utils/piiMask';
import type { ClassificationResult, RawGmtInquiry } from './types';

// Supply-seeking keywords (skip when Enterprise/legacy inquiry is actually a driver/fleet owner)
const SUPPLY_SEEKING_RE =
  /\b(attach\s+my\s+truck|want\s+loads?|driver\s+partner|need\s+(?:a\s+)?job|looking\s+for\s+trips?|gaadi\s+lagan[ia]|gadi\s+lagwana|driver\s+bharti|truck\s+attach)\b/i;

// Booking-intent keywords for legacy/ambiguous inquiries
const BOOKING_KEYWORD_RE =
  /\b(book|booking|load|shift|shifting|transport|tempo|truck|pickup|drop|fare|rate|bhada|chahiye|bhejna|dispatch|monthly\s+trips?|logistics|goods)\b/i;

/**
 * 3-stage deterministic classifier for GMT WhatsApp / QR inquiries.
 * Guarantees non-booking intents (Driver Partner, Fleet Owner, Support, test/bot rows)
 * NEVER generate booking reminders or ops alerts.
 */
export function classifyGmtInquiry(raw: RawGmtInquiry): ClassificationResult {
  const intent = String(raw.intent || '').trim();
  const intentLow = intent.toLowerCase();
  const combinedText = [raw.query, raw.notes, raw.goodsType, raw.monthlyRequirement, raw.companyName]
    .filter(Boolean)
    .join(' ');
  const hasPickup = Boolean(raw.pickupCity && raw.pickupCity.trim().length >= 2);

  // Stage A: Explicit non-booking intents — always skip
  if (
    intentLow.includes('become a driver') ||
    intentLow.includes('driver partner') ||
    intentLow.includes('fleet owner attachment') ||
    intentLow.includes('support')
  ) {
    return { process: false, sourceType: null, reason: `NON_BOOKING_INTENT:${intent}` };
  }

  // Determine candidate sourceType
  let sourceType: ClassificationResult['sourceType'] = null;
  if (intentLow === 'truck_qr_booking' || intentLow.includes('qr_booking')) {
    sourceType = 'TRUCK_QR_BOOKING';
  } else if (intentLow.includes('book a truck') || intentLow === 'book') {
    sourceType = 'WA_BOOK';
  } else if (intentLow.includes('enterprise')) {
    sourceType = 'WA_ENTERPRISE';
  } else {
    // Stage B fallback for legacy "WhatsApp Inquiry" or unexpected intent label
    if (SUPPLY_SEEKING_RE.test(combinedText) && !hasPickup) {
      return { process: false, sourceType: null, reason: 'SUPPLY_SEEKING_TEXT' };
    }
    if (hasPickup || BOOKING_KEYWORD_RE.test(combinedText)) {
      sourceType = 'WA_BOOK';
    } else {
      return { process: false, sourceType: null, reason: `UNRECOGNIZED_INTENT:${intent || 'EMPTY'}` };
    }
  }

  // Stage B edge-case check for Enterprise Logistics (skip truck owners mistakenly picking B2B)
  if (sourceType === 'WA_ENTERPRISE' && !hasPickup && SUPPLY_SEEKING_RE.test(combinedText)) {
    return { process: false, sourceType: null, reason: 'ENTERPRISE_SUPPLY_SEEKING' };
  }

  // Stage C: Test / junk / bot gate (bypassed only if explicitly flagged x-test-reminder in staging)
  if (!raw.isTestReminder) {
    if (isTestLoad(raw.name, raw.phone, raw.email)) {
      return { process: false, sourceType: null, reason: 'TEST_OR_INTERNAL_RECORD' };
    }
    if (!isValidIndianMobile(raw.phone)) {
      return { process: false, sourceType: null, reason: 'INVALID_MOBILE_NUMBER' };
    }
    // Check identical pickup & drop after basic normalization
    if (raw.pickupCity && raw.dropCity) {
      const pNorm = raw.pickupCity.trim().toLowerCase().replace(/\s+hub$/i, '').replace(/[\s,.-]+/g, ' ');
      const dNorm = raw.dropCity.trim().toLowerCase().replace(/\s+hub$/i, '').replace(/[\s,.-]+/g, ' ');
      if (pNorm.length > 0 && pNorm === dNorm) {
        return { process: false, sourceType: null, reason: 'IDENTICAL_PICKUP_DROP' };
      }
    }
  } else {
    // Even for test reminders, ensure a phone exists for formatting
    if (!normalizeIndianPhone(raw.phone)) {
      return { process: false, sourceType: null, reason: 'MISSING_PHONE_FOR_TEST' };
    }
  }

  return { process: true, sourceType, reason: 'BOOKING_ELIGIBLE' };
}
