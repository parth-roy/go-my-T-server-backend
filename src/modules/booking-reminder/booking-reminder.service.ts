import { prisma } from '@shared/db/prisma';
import { getRedis } from '@config/redis';
import { env } from '@config/env';
import { logger } from '@shared/logger';
import { appendToGMTSheet } from '@shared/services/googleSheets.service';
import { sendBookingMatchAlertEmail } from '@shared/services/email.service';
import { classifyGmtInquiry } from './intent-classifier';
import { parseGmtInquiry } from './lead-parser';
import { findMatchedVerifiedDrivers } from './gmt-driver-matcher';
import type {
  BookingSourceType,
  CalendarAlertPayload,
  MatchResult,
  NormalizedBookingLead,
  RawGmtInquiry,
  ReminderJobPayload,
} from './types';

function formatTierShort(tier: string): string {
  if (tier === 'TIER_1_VERIFIED_READY') return 'T1 VERIFIED';
  if (tier === 'TIER_2_VERIFIED_PARTIAL') return 'T2 VERIFIED';
  return 'T3 PENDING KYC';
}

export function buildCalendarAlert(lead: NormalizedBookingLead, match: MatchResult): CalendarAlertPayload {
  const urgencyTag =
    lead.sourceType === 'TRUCK_QR_BOOKING'
      ? `📲 [QR ${lead.truckCode || 'TRUCK'}]`
      : lead.urgency === 'IMMEDIATE' || lead.urgency === 'UNDER_4H'
        ? '🚨 [URGENT]'
        : lead.sourceType === 'WA_ENTERPRISE'
          ? '🏢 [B2B]'
          : '🚚';

  const routeStr = lead.dropCity
    ? `${lead.pickupCity || lead.pickupRaw} → ${lead.dropCity}`
    : lead.dropState
      ? `${lead.pickupCity || lead.pickupRaw} → ${lead.dropState}`
      : `${lead.pickupCity || lead.pickupRaw || 'Pan India'}`;

  const matchBadge =
    match.candidates.length > 0
      ? `${match.candidates.length} Matched`
      : '⚠ 0 MATCHED';

  const title = `${urgencyTag} ${routeStr} | ${lead.vehicleRequestedLabel} | ${lead.customerName} (${lead.inquiryNumber}) • ${matchBadge}`;

  const lines: string[] = [
    `=== BOOKING INQUIRY (${lead.inquiryNumber}) ===`,
    `Intent: ${lead.intent}`,
    `Customer: ${lead.customerName}`,
    `Call: +91${lead.customerPhone} | WA: https://wa.me/91${lead.customerPhone}`,
  ];
  if (lead.companyName) lines.push(`Company: ${lead.companyName}`);
  lines.push(`Route: ${lead.pickupRaw || lead.pickupCity} → ${lead.dropRaw || lead.dropCity || lead.dropState || 'TBD'}`);
  lines.push(`Vehicle: ${lead.vehicleRequestedLabel} (${lead.vehicleConfidence})`);
  lines.push(`Goods: ${lead.goodsType}${lead.weightKg ? ` | Weight: ${(lead.weightKg / 1000).toFixed(2)} T` : ''}`);
  lines.push(`Pickup Timing: ${lead.pickupTimingLabel}`);
  if (lead.monthlyRequirement) lines.push(`Monthly Req: ${lead.monthlyRequirement}`);
  if (lead.query) lines.push(`Query: ${lead.query}`);
  if (lead.dataQualityFlags.length > 0) lines.push(`Flags: ${lead.dataQualityFlags.join(', ')}`);
  if (match.shortageNote) lines.push(`⚠ Note: ${match.shortageNote}`);

  lines.push('', `=== TOP ${Math.min(5, match.candidates.length)} VERIFIED MATCHED DRIVERS ===`);
  if (match.candidates.length === 0) {
    lines.push('No verified drivers matched automatically — please dispatch manually.');
  } else {
    match.candidates.slice(0, 5).forEach((c, idx) => {
      lines.push(
        `${idx + 1}. [${c.score}/100 • ${formatTierShort(c.tier)}] ${c.name} — ${c.vehicleLabel} (${c.vehicleNumber})`,
      );
      lines.push(`   ${c.locationLabel} | Call: +91${c.phone} | WA: https://wa.me/91${c.phone}`);
    });
  }
  if (match.candidates.length > 5) {
    lines.push('', `(+${match.candidates.length - 5} more verified matches sent to email & Admin DB.)`);
  }

  // Optional second event 2h before future Scheduled pickup
  let scheduledEventStartIso: string | null = null;
  let scheduledEventTitle: string | null = null;
  if (
    env.GMT_REMINDER_ADD_SCHEDULED_EVENT &&
    lead.urgency === 'SCHEDULED' &&
    lead.requiredAt &&
    lead.requiredAt.getTime() - Date.now() > 3 * 3600 * 1000
  ) {
    const reminderTime = new Date(lead.requiredAt.getTime() - 2 * 3600 * 1000);
    scheduledEventStartIso = reminderTime.toISOString();
    scheduledEventTitle = `⏰ [PICKUP IN 2H] ${routeStr} | ${lead.vehicleRequestedLabel} (${lead.inquiryNumber})`;
  }

  return {
    title,
    description: lines.join('\n'),
    urgency: lead.urgency,
    instantDelayMinutes: 1,
    scheduledEventStartIso,
    scheduledEventTitle,
  };
}

export function formatMatchedDriversSummary(match: MatchResult): string {
  if (match.candidates.length === 0) return '0 MATCHED (Manual Dispatch)';
  return match.candidates
    .slice(0, 5)
    .map((c, i) => `${i + 1}. ${c.name} (+91${c.phone}) [${c.score}pts, ${formatTierShort(c.tier)}]`)
    .join(' | ');
}

function getAlertEmailRecipients(): string[] {
  const configured = env.GMT_BOOKING_ALERT_EMAILS;
  if (configured && configured.trim().length > 0) {
    return configured
      .split(',')
      .map((s) => s.trim())
      .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s));
  }
  if (env.ZOHO_FROM_EMAIL) return [env.ZOHO_FROM_EMAIL];
  return [];
}

/**
 * Checks 6-hour dedup fingerprint atomically (Redis SET NX with DB fallback).
 * Returns existing inquiryNumber if duplicate, null if fresh.
 */
async function checkDuplicateFingerprint(
  fingerprint: string,
  currentInquiryNumber: string,
  isTestReminder: boolean,
): Promise<string | null> {
  if (isTestReminder) return null;
  const dedupHours = Math.max(1, Number(env.GMT_REMINDER_DEDUP_HOURS) || 6);
  const ttlSec = dedupHours * 3600;
  const redisKey = `gmt:rem:dedup:${fingerprint}`;

  try {
    const redis = getRedis();
    if (redis && redis.status === 'ready') {
      const res = await redis.set(redisKey, currentInquiryNumber, 'EX', ttlSec, 'NX');
      if (res !== 'OK') {
        const prev = await redis.get(redisKey);
        if (prev && prev !== currentInquiryNumber) return prev;
      }
      return null;
    }
  } catch {
    // Fall through to DB check
  }

  const cutoff = new Date(Date.now() - ttlSec * 1000);
  const existing = await prisma.bookingMatchLog.findFirst({
    where: {
      dedupFingerprint: fingerprint,
      isDuplicate: false,
      inquiryNumber: { not: currentInquiryNumber },
      createdAt: { gte: cutoff },
    },
    select: { inquiryNumber: true },
    orderBy: { createdAt: 'desc' },
  });
  return existing?.inquiryNumber || null;
}

/**
 * Core processor executed inside BullMQ worker (or graceful in-process fallback).
 * Independent per-channel statuses ensure a failure in SMTP never blocks Calendar/Tasks.
 */
export async function processBookingReminder(payload: ReminderJobPayload): Promise<{
  status: string;
  inquiryNumber: string;
  totalMatches?: number;
}> {
  const startedAt = Date.now();
  const raw = payload.raw;

  // Idempotency guard against duplicate retries
  const existingLog = await prisma.bookingMatchLog.findUnique({
    where: { inquiryNumber: raw.inquiryNumber },
  });
  if (
    existingLog &&
    (existingLog.isDuplicate ||
      (existingLog.emailStatus === 'SENT' && existingLog.sheetStatus === 'SENT'))
  ) {
    logger.info(`[BookingReminder] Already processed ${raw.inquiryNumber} — skipping replay`);
    return { status: 'ALREADY_PROCESSED', inquiryNumber: raw.inquiryNumber, totalMatches: existingLog.totalMatches };
  }

  const lead = parseGmtInquiry(raw, payload.sourceType);
  const duplicateOf = await checkDuplicateFingerprint(lead.fingerprint, lead.inquiryNumber, lead.isTestReminder);

  if (duplicateOf) {
    await prisma.bookingMatchLog.upsert({
      where: { inquiryNumber: lead.inquiryNumber },
      create: {
        platform: 'GMT',
        inquiryNumber: lead.inquiryNumber,
        sourceType: lead.sourceType,
        dedupFingerprint: lead.fingerprint,
        isDuplicate: true,
        duplicateOf,
        urgency: lead.urgency,
        pickupCity: lead.pickupCity || null,
        pickupState: lead.pickupState || null,
        dropCity: lead.dropCity || null,
        dropState: lead.dropState || null,
        vehicleCode: lead.vehicleRequestedCode,
        vehicleConfidence: lead.vehicleConfidence,
        goodsType: lead.goodsType,
        matchStatus: 'SKIPPED',
        emailStatus: 'SKIPPED',
        sheetStatus: 'SKIPPED',
        calendarStatus: 'SKIPPED',
        processingMs: Date.now() - startedAt,
      },
      update: {
        isDuplicate: true,
        duplicateOf,
        matchStatus: 'SKIPPED',
        emailStatus: 'SKIPPED',
        sheetStatus: 'SKIPPED',
        calendarStatus: 'SKIPPED',
      },
    });
    logger.info(`[BookingReminder] Duplicate skipped: ${lead.inquiryNumber} (dup of ${duplicateOf})`);
    return { status: 'DUPLICATE_SKIPPED', inquiryNumber: lead.inquiryNumber };
  }

  // Run verified driver matching strictly against real DB sources
  const match = await findMatchedVerifiedDrivers(lead);
  const calendarPayload = buildCalendarAlert(lead, match);
  const topScore = match.candidates[0]?.score ?? null;

  const logRow = await prisma.bookingMatchLog.upsert({
    where: { inquiryNumber: lead.inquiryNumber },
    create: {
      platform: 'GMT',
      inquiryNumber: lead.inquiryNumber,
      sourceType: lead.sourceType,
      dedupFingerprint: lead.fingerprint,
      isDuplicate: false,
      urgency: lead.urgency,
      requiredAt: lead.requiredAt,
      pickupCity: lead.pickupCity || null,
      pickupState: lead.pickupState || null,
      dropCity: lead.dropCity || null,
      dropState: lead.dropState || null,
      vehicleCode: lead.vehicleRequestedCode,
      vehicleConfidence: lead.vehicleConfidence,
      goodsType: lead.goodsType,
      weightKg: lead.weightKg,
      dataQualityFlags: lead.dataQualityFlags,
      tier1Count: match.tier1Count,
      tier2Count: match.tier2Count,
      tier3Count: match.tier3Count,
      totalMatches: match.candidates.length,
      topScore,
      matchedCandidates: match.candidates as any,
      matchStatus: match.status,
      emailStatus: 'PENDING',
      sheetStatus: 'PENDING',
      calendarStatus: 'PENDING',
      processingMs: Date.now() - startedAt,
    },
    update: {
      tier1Count: match.tier1Count,
      tier2Count: match.tier2Count,
      tier3Count: match.tier3Count,
      totalMatches: match.candidates.length,
      topScore,
      matchedCandidates: match.candidates as any,
      matchStatus: match.status,
      processingMs: Date.now() - startedAt,
    },
  });

  // Independent fan-out: Email + Apps Script (Sheet + Calendar + Tasks)
  const recipients = getAlertEmailRecipients();
  let emailStatus = logRow.emailStatus;
  let sheetStatus = logRow.sheetStatus;
  let calendarStatus = logRow.calendarStatus;
  const errors: string[] = [];

  if (emailStatus !== 'SENT') {
    if (!env.GMT_REMINDER_EMAIL_ENABLED || recipients.length === 0) {
      emailStatus = 'SKIPPED';
    } else {
      try {
        await sendBookingMatchAlertEmail(recipients, lead, match);
        emailStatus = 'SENT';
      } catch (err: any) {
        emailStatus = 'FAILED';
        errors.push(`email: ${err?.message || err}`);
      }
    }
  }

  if (sheetStatus !== 'SENT' || calendarStatus !== 'SENT') {
    try {
      const sheetPayload = {
        inquiryNumber: raw.inquiryNumber,
        intent: raw.intent || '',
        name: raw.name || '',
        phone: raw.phone || '',
        email: raw.email || '',
        pickupCity: raw.pickupCity || '',
        dropCity: raw.dropCity || '',
        vehicleType: lead.vehicleRequestedLabel,
        goodsType: raw.goodsType || lead.goodsType || '',
        city: raw.city || lead.pickupCity || '',
        vehicleNumber: raw.vehicleNumber || '',
        companyName: raw.companyName || '',
        monthlyRequirement: raw.monthlyRequirement || '',
        query: raw.query || '',
        sourceUrl: raw.sourceUrl || '',
        notes: raw.notes || '',
        matchedDrivers: formatMatchedDriversSummary(match),
        matchStatus: `${match.status} (${match.tier1Count} T1 / ${match.tier2Count} T2${match.tier3Count ? ` / ${match.tier3Count} T3` : ''})`,
        sourceType: lead.sourceType,
        pickupCityResolved: lead.pickupCity || raw.pickupCity || '',
        dropCityResolved: lead.dropCity || raw.dropCity || '',
        matchedCandidates: match.candidates.map((c, idx) => ({
          rank: idx + 1,
          score: c.score,
          tier: formatTierShort(c.tier),
          name: c.name,
          phone: c.phone,
          vehicle: c.vehicleLabel,
          vehicleNumber: c.vehicleNumber,
          availability: c.availabilityStatus,
          location: c.locationLabel,
          distanceKm: c.distanceKm != null ? c.distanceKm : '',
        })),
        isBookingReminder: true,
        triggerCalendarReminder: true,
        reminder: calendarPayload,
      };
      await appendToGMTSheet('WhatsApp_Enquiries', sheetPayload);
      sheetStatus = 'SENT';
      calendarStatus = 'SENT';
    } catch (err: any) {
      sheetStatus = 'FAILED';
      calendarStatus = 'FAILED';
      errors.push(`sheets_calendar: ${err?.message || err}`);
    }
  }

  await prisma.bookingMatchLog.update({
    where: { inquiryNumber: lead.inquiryNumber },
    data: {
      emailStatus,
      sheetStatus,
      calendarStatus,
      emailSentAt: emailStatus === 'SENT' ? new Date() : undefined,
      sheetSyncedAt: sheetStatus === 'SENT' ? new Date() : undefined,
      lastError: errors.length > 0 ? errors.join(' | ').slice(0, 500) : null,
      processingMs: Date.now() - startedAt,
    },
  });

  logger.info(
    `[BookingReminder] Done ${lead.inquiryNumber} (${lead.sourceType}) | T1=${match.tier1Count} T2=${match.tier2Count} T3=${match.tier3Count} | email=${emailStatus} sheet=${sheetStatus} | ${Date.now() - startedAt}ms`,
  );

  // If any channel failed and we want BullMQ retry, throw only on network/delivery errors
  if (errors.length > 0) {
    throw new Error(`Partial delivery failure for ${lead.inquiryNumber}: ${errors.join('; ')}`);
  }

  return { status: match.status, inquiryNumber: lead.inquiryNumber, totalMatches: match.candidates.length };
}

/**
 * Safe fire-and-forget enqueuer called from controllers/services.
 * Returns { queued, reason } immediately (<5 ms) without slowing down user WhatsApp redirects.
 * Non-booking intents return { queued: false } so callers can still append raw rows to Sheets.
 */
export async function enqueueBookingReminder(
  raw: RawGmtInquiry,
): Promise<{ queued: boolean; mode?: 'bullmq' | 'fallback'; sourceType?: BookingSourceType; reason: string }> {
  if (!env.GMT_REMINDER_ENABLED) {
    return { queued: false, reason: 'DISABLED_BY_ENV' };
  }

  const cls = classifyGmtInquiry(raw);
  if (!cls.process || !cls.sourceType) {
    return { queued: false, reason: cls.reason };
  }

  const jobPayload: ReminderJobPayload = {
    platform: 'GMT',
    raw,
    sourceType: cls.sourceType,
    operationId: `op_rem_${raw.inquiryNumber}`,
  };

  try {
    const redis = getRedis();
    if (redis && redis.status === 'ready') {
      const { bookingReminderQueue } = await import('@shared/queue');
      await Promise.race([
        bookingReminderQueue.add('process-booking-reminder', jobPayload, {
          jobId: `booking-reminder-${raw.inquiryNumber}`,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: { count: 200 },
          removeOnFail: { count: 200 },
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('BullMQ enqueue timeout')), 3000)),
      ]);
      return { queued: true, mode: 'bullmq', sourceType: cls.sourceType, reason: 'ENQUEUED' };
    }
  } catch (err: any) {
    logger.warn(`[BookingReminder] Redis queue unavailable for ${raw.inquiryNumber} (${err?.message}) — using setImmediate fallback`);
  }

  setImmediate(() => {
    processBookingReminder(jobPayload).catch((err) => {
      logger.error(`[BookingReminder] Fallback processing failed for ${raw.inquiryNumber}: ${err?.message}`);
    });
  });

  return { queued: true, mode: 'fallback', sourceType: cls.sourceType, reason: 'FALLBACK_IMMEDIATE' };
}
