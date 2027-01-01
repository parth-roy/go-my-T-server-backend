import { prisma } from '@shared/db/prisma';
import { getRedis } from '@config/redis';
import { env } from '@config/env';
import { logger } from '@shared/logger';
import { appendToSheet } from '@shared/services/googleSheets.service';
import { normalizeIndianPhone } from '@shared/utils/piiMask';
import { classifyMmtInquiry } from './mmt-intent-classifier';
import { parseMmtInquiry } from './mmt-lead-parser';
import { findMatchedVerifiedWorkers } from './mmt-worker-matcher';
import type { CalendarAlertPayload } from './types';
import type {
  MmtBookingSourceType,
  MmtMatchResult,
  MmtReminderJobPayload,
  NormalizedMmtLead,
  RawMmtInquiry,
} from './mmt-types';

export function buildMmtCalendarAlert(
  lead: NormalizedMmtLead,
  match: MmtMatchResult,
): CalendarAlertPayload {
  const isMisclick = lead.dataQualityFlags.includes('POSSIBLE_APPLICANT_MISCLICK');
  const misclickTag = isMisclick ? ' ⚠️[Misclick?]' : '';

  const prefix =
    lead.sourceType === 'MMT_ITI_HIRE'
      ? '🏭 [MMT ITI]'
      : lead.sourceType === 'MMT_WA_BULK'
        ? `🏢 [MMT BULK ${lead.workerCountLabel}]`
        : lead.urgency === 'IMMEDIATE'
          ? '🚨 [MMT URGENT]'
          : '🛠️ [MMT]';

  const matchBadge = match.candidates.length > 0 ? `${match.candidates.length} Matched` : '⚠ 0 MATCHED';
  const title = `${prefix}${misclickTag} ${lead.city} | ${lead.tradeLabel} | ${lead.customerName} (${lead.inquiryNumber}) • ${matchBadge}`;

  const lines: string[] = [
    `=== MMT BOOKING INQUIRY (${lead.inquiryNumber}) ===`,
    `Intent: ${lead.intent} | Timing: ${lead.timingLabel}`,
    `Customer: ${lead.customerName}`,
    `Call: +91${lead.customerPhone} | WA: https://wa.me/91${lead.customerPhone}`,
    `Service: ${lead.tradeLabel} (${lead.tradeConfidence})`,
    `Location: ${lead.city}${lead.areaRaw && lead.areaRaw.toLowerCase() !== lead.city.toLowerCase() ? ` — ${lead.areaRaw}` : ''}${lead.cityRaw && lead.cityRaw.toLowerCase() !== lead.city.toLowerCase() ? ` (entered city: ${lead.cityRaw})` : ''}`,
  ];
  if (lead.sourceType !== 'MMT_WA_HIRE' || lead.workerCountMax > 1) {
    lines.push(`Workers Needed: ${lead.workerCountLabel}`);
  }
  if (isMisclick) {
    lines.push(`⚠️ WARNING: Same phone sent JOIN / ITI_JOB_APPLY within the last 10 min (possible applicant misclick).`);
  }
  if (lead.dataQualityFlags.length > 0) {
    lines.push(`Flags: ${lead.dataQualityFlags.join(', ')}`);
  }
  if (match.shortageNote) {
    lines.push(`⚠ Note: ${match.shortageNote}`);
  }

  lines.push('', `=== TOP ${match.candidates.length} REAL MATCHED WORKERS (OF UP TO 10) ===`);
  if (match.candidates.length === 0) {
    lines.push('No real verified workers matched automatically — please source manually.');
  } else {
    match.candidates.forEach((c, idx) => {
      const availTag = c.availabilityStatus === 'ON_JOB' ? ' • [ON JOB]' : c.availabilityStatus === 'AVAILABLE' ? ' • AVAIL' : '';
      lines.push(
        `${idx + 1}. [${c.score}/100 • ${c.tierLabel}] ${c.name} — ${c.primaryTradeLabel}${availTag}`,
      );
      lines.push(`   ${c.locationLabel} | Call: +91${c.phone} | WA: https://wa.me/91${c.phone}`);
    });
  }

  return {
    title,
    description: lines.join('\n').slice(0, 7800),
    urgency: lead.urgency,
    instantDelayMinutes: 1,
    scheduledEventStartIso: null,
    scheduledEventTitle: null,
  };
}

export function formatMatchedWorkersSummary(match: MmtMatchResult): string {
  if (match.candidates.length === 0) return '0 MATCHED (Manual Sourcing)';
  return match.candidates
    .map((c, i) => `${i + 1}. ${c.name} (+91${c.phone}) [${c.score}pts, ${c.tierLabel}]`)
    .join(' | ');
}

/**
 * Checks whether the same normalized phone submitted JOIN / ITI_JOB_APPLY within the last 10 minutes.
 * Non-blocking signal: flags POSSIBLE_APPLICANT_MISCLICK so ops doesn't waste calls (~9.4% of HIRE rows).
 */
async function checkRecentApplicantMisclick(phone: string, currentInquiryNumber: string): Promise<boolean> {
  if (!phone || phone.length !== 10) return false;
  try {
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000);
    const hit = await prisma.workforceWhatsAppInquiry.findFirst({
      where: {
        intent: { in: ['JOIN', 'ITI_JOB_APPLY'] },
        inquiryNumber: { not: currentInquiryNumber },
        createdAt: { gte: tenMinAgo },
        phone: { contains: phone },
      },
      select: { id: true },
    });
    return Boolean(hit);
  } catch {
    return false;
  }
}

async function checkMmtDuplicateFingerprint(
  fingerprint: string,
  currentInquiryNumber: string,
  isTestReminder: boolean,
): Promise<string | null> {
  if (isTestReminder) return null;
  const dedupHours = Math.max(1, Number(env.MMT_REMINDER_DEDUP_HOURS) || 6);
  const ttlSec = dedupHours * 3600;
  const redisKey = `mmt:rem:dedup:${fingerprint}`;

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
      platform: 'MMT',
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
 * Core processor for MetroMitra (MMT) booking reminders executed inside the shared
 * BullMQ `booking-reminder` worker (or graceful setImmediate fallback).
 * Reuses `booking_match_logs` with `platform = 'MMT'` (zero DB schema migrations!).
 */
export async function processMmtReminder(payload: MmtReminderJobPayload): Promise<{
  status: string;
  inquiryNumber: string;
  totalMatches?: number;
}> {
  const startedAt = Date.now();
  const raw = payload.raw;

  // Idempotency guard against BullMQ replay
  const existingLog = await prisma.bookingMatchLog.findUnique({
    where: { inquiryNumber: raw.inquiryNumber },
  });
  if (
    existingLog &&
    (existingLog.isDuplicate ||
      (existingLog.sheetStatus === 'SENT' && existingLog.calendarStatus === 'SENT'))
  ) {
    logger.info(`[MmtReminder] Already processed ${raw.inquiryNumber} — skipping replay`);
    return { status: 'ALREADY_PROCESSED', inquiryNumber: raw.inquiryNumber, totalMatches: existingLog.totalMatches };
  }

  const lead = parseMmtInquiry(raw, payload.sourceType);

  // Dual-intent applicant misclick check (non-blocking warning flag)
  if (!lead.isTestReminder && (await checkRecentApplicantMisclick(lead.customerPhone, lead.inquiryNumber))) {
    lead.dataQualityFlags.push('POSSIBLE_APPLICANT_MISCLICK');
  }

  const duplicateOf = await checkMmtDuplicateFingerprint(
    lead.fingerprint,
    lead.inquiryNumber,
    lead.isTestReminder,
  );

  if (duplicateOf) {
    await prisma.bookingMatchLog.upsert({
      where: { inquiryNumber: lead.inquiryNumber },
      create: {
        platform: 'MMT',
        inquiryNumber: lead.inquiryNumber,
        sourceType: lead.sourceType,
        dedupFingerprint: lead.fingerprint,
        isDuplicate: true,
        duplicateOf,
        urgency: lead.urgency,
        pickupCity: lead.city || null,
        pickupState: lead.state || null,
        vehicleCode: lead.tradeCode,
        vehicleConfidence: lead.tradeConfidence,
        goodsType: lead.workerCountLabel,
        dataQualityFlags: lead.dataQualityFlags,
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
    logger.info(`[MmtReminder] Duplicate skipped: ${lead.inquiryNumber} (dup of ${duplicateOf})`);
    return { status: 'DUPLICATE_SKIPPED', inquiryNumber: lead.inquiryNumber };
  }

  // Match up to 10 REAL verified workers (strictly zero form_gig_leads)
  const match = await findMatchedVerifiedWorkers(lead);
  const calendarPayload = buildMmtCalendarAlert(lead, match);
  const topScore = match.candidates[0]?.score ?? null;

  const logRow = await prisma.bookingMatchLog.upsert({
    where: { inquiryNumber: lead.inquiryNumber },
    create: {
      platform: 'MMT',
      inquiryNumber: lead.inquiryNumber,
      sourceType: lead.sourceType,
      dedupFingerprint: lead.fingerprint,
      isDuplicate: false,
      urgency: lead.urgency,
      requiredAt: lead.requiredAt,
      pickupCity: lead.city || null,
      pickupState: lead.state || null,
      vehicleCode: lead.tradeCode,
      vehicleConfidence: lead.tradeConfidence,
      goodsType: lead.workerCountLabel,
      dataQualityFlags: lead.dataQualityFlags,
      tier1Count: match.tier1Count,
      tier2Count: match.tier2Count,
      tier3Count: match.tier3Count,
      totalMatches: match.candidates.length,
      topScore,
      matchedCandidates: match.candidates as any,
      matchStatus: match.status,
      emailStatus: 'SKIPPED', // No SMTP dependency by default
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
      dataQualityFlags: lead.dataQualityFlags,
      processingMs: Date.now() - startedAt,
    },
  });

  // Skip email cleanly in 0 ms (no email service configured)
  const emailStatus = 'SKIPPED';
  let sheetStatus = logRow.sheetStatus;
  let calendarStatus = logRow.calendarStatus;
  const errors: string[] = [];

  if (sheetStatus !== 'SENT' || calendarStatus !== 'SENT') {
    try {
      const sheetPayload = {
        inquiryNumber: raw.inquiryNumber,
        name: raw.name || '',
        phone: normalizeIndianPhone(raw.phone) || raw.phone || '',
        city: raw.city || lead.city || '',
        intent: raw.intent || '',
        service: lead.tradeLabel,
        location: raw.location || '',
        timing: raw.timing || lead.timingLabel,
        count: raw.count || lead.workerCountLabel,
        message: raw.message || '',
        sourceUrl: raw.sourceUrl || '',
        matchStatus: `${match.status} (${match.tier1Count} T1 / ${match.tier2Count} T2${match.tier3Count ? ` / ${match.tier3Count} T3` : ''})`,
        matchedWorkers: formatMatchedWorkersSummary(match),
        resolvedCity: lead.city,
        dataQualityFlags: lead.dataQualityFlags.join(', '),
        matchedCandidates: match.candidates.map((c, idx) => ({
          rank: idx + 1,
          score: c.score,
          tier: c.tierLabel,
          name: c.name,
          phone: c.phone,
          trade: c.primaryTradeLabel,
          availability: c.availabilityStatus,
          location: c.locationLabel,
          distanceKm: c.distanceKm != null ? c.distanceKm : '',
        })),
        reminderStatus: 'PENDING',
        isBookingReminder: true,
        triggerCalendarReminder: true,
        reminder: calendarPayload,
      };
      await appendToSheet('WhatsApp_Messages', sheetPayload, { throwOnError: true });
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
      sheetSyncedAt: sheetStatus === 'SENT' ? new Date() : undefined,
      lastError: errors.length > 0 ? errors.join(' | ').slice(0, 500) : null,
      processingMs: Date.now() - startedAt,
    },
  });

  logger.info(
    `[MmtReminder] Done ${lead.inquiryNumber} (${lead.sourceType}) | T1=${match.tier1Count} T2=${match.tier2Count} T3=${match.tier3Count} | sheet=${sheetStatus} | ${Date.now() - startedAt}ms`,
  );

  if (errors.length > 0) {
    throw new Error(`MMT reminder delivery failure for ${lead.inquiryNumber}: ${errors.join('; ')}`);
  }

  return { status: match.status, inquiryNumber: lead.inquiryNumber, totalMatches: match.candidates.length };
}

/**
 * Safe fire-and-forget enqueuer called from `leads.controller.ts` (`logWhatsAppMessage`).
 * Returns immediately (<5 ms) without delaying user WhatsApp redirects.
 * Non-booking intents return `{ queued: false }` so callers still append raw rows normally.
 */
export async function enqueueMmtBookingReminder(
  raw: RawMmtInquiry,
): Promise<{ queued: boolean; mode?: 'bullmq' | 'fallback'; sourceType?: MmtBookingSourceType; reason: string }> {
  if (!env.MMT_REMINDER_ENABLED) {
    return { queued: false, reason: 'DISABLED_BY_ENV' };
  }

  const cls = classifyMmtInquiry(raw);
  if (!cls.process || !cls.sourceType) {
    return { queued: false, reason: cls.reason };
  }

  const jobPayload: MmtReminderJobPayload = {
    platform: 'MMT',
    raw,
    sourceType: cls.sourceType,
    operationId: `op_mmt_rem_${raw.inquiryNumber}`,
  };

  try {
    const redis = getRedis();
    if (redis && redis.status === 'ready') {
      const { bookingReminderQueue } = await import('@shared/queue');
      await Promise.race([
        bookingReminderQueue.add('process-booking-reminder', jobPayload, {
          jobId: `mmt-reminder-${raw.inquiryNumber}`,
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
    logger.warn(`[MmtReminder] Redis queue unavailable for ${raw.inquiryNumber} (${err?.message}) — using setImmediate fallback`);
  }

  setImmediate(() => {
    processMmtReminder(jobPayload).catch((err) => {
      logger.error(`[MmtReminder] Fallback processing failed for ${raw.inquiryNumber}: ${err?.message}`);
    });
  });

  return { queued: true, mode: 'fallback', sourceType: cls.sourceType, reason: 'FALLBACK_IMMEDIATE' };
}
