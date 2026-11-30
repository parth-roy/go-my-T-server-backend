import cron from 'node-cron';
import { DocumentStatus, NotificationType, UserRole } from '@prisma/client';
import { prisma } from '@shared/db/prisma';
import { getRedis } from '@config/redis';
import { logger } from '@shared/logger';
import { notificationService } from '@modules/notifications/notification.service';
import {
  getMissingMandatoryDocs,
  MANDATORY_DOC_LABELS,
  type MandatoryDocKey,
} from '@modules/fleet/fleet.service';

export type ReminderStage = 'STEP_1' | 'STEP_2' | 'STEP_3' | 'FINAL';

const DOC_REMINDER_PREFIX = 'DOC_REMINDER:';
const BATCH_SIZE = 50;
const SEND_CONCURRENCY = 10;
const CHUNK_PAUSE_MS = 100;
/**
 * Fixed 3-hour schedule (UTC 00:30, 03:30, 06:30, 09:30, 12:30, 15:30, 18:30, 21:30
 * == 06:00, 09:00, 12:00, 15:00, 18:00, 21:00, 00:00, 03:00 IST).
 */
const CRON_EXPRESSION = '30 0,3,6,9,12,15,18,21 * * *';
const MIN_INTERVAL_MS = 165 * 60 * 1000; // 2h 45m buffer for exact 3h cron ticks
const LOCK_TTL_SECONDS = 900; // 15m lock per scheduled slot

const NEXT_STAGE: Record<ReminderStage, ReminderStage> = {
  STEP_1: 'STEP_2',
  STEP_2: 'STEP_3',
  STEP_3: 'FINAL',
  FINAL: 'STEP_1',
};

const DOC_ROUTE_MAP: Record<MandatoryDocKey, string> = {
  DL: '/onboarding/documents/dl',
  RC: '/onboarding/documents/rc',
  AADHAAR: '/onboarding/documents/aadhaar-pan?type=AADHAAR',
};

const INVALID_FCM_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

let isJobRunning = false;

/**
 * Formats missing document keys into a natural list string (e.g. "Driving License, Vehicle RC, and Aadhaar Card").
 */
export function formatMissingDocsList(missingDocs: MandatoryDocKey[]): string {
  const labels = missingDocs.map((k) => MANDATORY_DOC_LABELS[k]);
  if (labels.length === 0) return '';
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1]}`;
}

/**
 * Picks the dedicated upload screen when exactly 1 doc is missing, or the checklist when multiple are missing.
 */
export function resolveTargetUploadRoute(missingDocs: MandatoryDocKey[]): string {
  if (missingDocs.length === 1) {
    return DOC_ROUTE_MAP[missingDocs[0]];
  }
  return '/onboarding/documents';
}

/**
 * Parses the reminder stage stored inside UserNotification.referenceId ("DOC_REMINDER:<STAGE>:<ROUTE>").
 */
export function parseReminderStage(referenceId: string | null | undefined): ReminderStage | null {
  if (!referenceId || !referenceId.startsWith(DOC_REMINDER_PREFIX)) return null;
  const stagePart = referenceId.slice(DOC_REMINDER_PREFIX.length).split(':')[0] as ReminderStage;
  if (stagePart === 'STEP_1' || stagePart === 'STEP_2' || stagePart === 'STEP_3' || stagePart === 'FINAL') {
    return stagePart;
  }
  return null;
}

/**
 * Determines the next stage in the repeating 12-hour cycle (4 x 3h slots: STEP_1 -> STEP_2 -> STEP_3 -> FINAL -> STEP_1).
 */
export function getNextReminderStage(lastStage: ReminderStage | null): ReminderStage {
  if (!lastStage) return 'STEP_1';
  return NEXT_STAGE[lastStage];
}

function buildReminderContent(
  userName: string | null | undefined,
  missingDocs: MandatoryDocKey[],
  stage: ReminderStage
): { title: string; body: string } {
  const firstName = userName?.trim().split(/\s+/)[0];
  const greetingName = firstName && firstName.length > 0 ? firstName : 'Driver';
  const missingList = formatMissingDocsList(missingDocs);
  const verb = missingDocs.length === 1 ? 'is' : 'are';

  switch (stage) {
    case 'STEP_1':
      return {
        title: 'Complete Your Driver Onboarding',
        body: `Hi ${greetingName}, please upload your ${missingList} to start taking trips on GoMyTruck.`,
      };
    case 'STEP_2':
      return {
        title: 'Pending Documents Reminder',
        body: `Hi ${greetingName}, your ${missingList} ${verb} still pending. Upload now to activate your account.`,
      };
    case 'STEP_3':
      return {
        title: 'Action Needed: Upload Missing Docs',
        body: `Hi ${greetingName}, upload your missing ${missingList} so our team can verify your GoMyTruck profile.`,
      };
    case 'FINAL':
      return {
        title: 'Final Reminder: Complete Your Upload',
        body: `Hi ${greetingName}, 12 hours have passed and your ${missingList} ${verb} still missing. Tap here to upload now.`,
      };
  }
}

async function acquireSlotLock(now: Date): Promise<boolean> {
  const redis = getRedis();
  if (redis.status !== 'ready') return true;
  try {
    const slotKey = `lock:driver_doc_reminder:${now.toISOString().slice(0, 13)}`;
    const acquired = await redis.set(slotKey, process.pid.toString(), 'EX', LOCK_TTL_SECONDS, 'NX');
    return acquired === 'OK';
  } catch (err) {
    logger.warn('[DocReminderJob] Redis lock check failed, proceeding with local guard:', err);
    return true;
  }
}

async function processDriverReminder(
  user: {
    id: string;
    name: string | null;
    fcmToken: string | null;
    createdAt: Date;
    driver: {
      id: string;
      createdAt: Date;
      documents: Array<{ type: string; status: DocumentStatus }>;
    } | null;
  },
  lastReminder: { referenceId: string | null; createdAt: Date } | undefined,
  now: Date
): Promise<'sent' | 'skipped' | 'failed'> {
  const token = user.fcmToken?.trim();
  if (!token) return 'skipped';

  const docs = user.driver?.documents ?? [];
  const missingDocs = getMissingMandatoryDocs(docs);
  if (missingDocs.length === 0) return 'skipped';

  const anchorTime = lastReminder?.createdAt ?? user.driver?.createdAt ?? user.createdAt;
  if (now.getTime() - anchorTime.getTime() < MIN_INTERVAL_MS) {
    return 'skipped';
  }

  const nextStage = getNextReminderStage(parseReminderStage(lastReminder?.referenceId));
  const targetRoute = resolveTargetUploadRoute(missingDocs);
  const { title, body } = buildReminderContent(user.name, missingDocs, nextStage);
  const referenceId = `${DOC_REMINDER_PREFIX}${nextStage}:${targetRoute}`;

  try {
    const notificationRecord = await prisma.userNotification.create({
      data: {
        userId: user.id,
        title,
        body,
        type: NotificationType.SYSTEM,
        referenceId,
      },
    });

    const pushResult = await notificationService.sendToDevice(token, {
      title,
      body,
      data: {
        type: 'DOC_UPLOAD_REMINDER',
        stage: nextStage,
        targetRoute,
        missingDocs: missingDocs.join(','),
        notificationId: notificationRecord.id,
      },
    });

    if (!pushResult.success) {
      if (pushResult.errorCode && INVALID_FCM_ERROR_CODES.has(pushResult.errorCode)) {
        await prisma.user.update({
          where: { id: user.id },
          data: { fcmToken: null },
        }).catch(() => {});
      }
      return 'failed';
    }

    return 'sent';
  } catch (err) {
    logger.error('[DocReminderJob] Failed processing driver reminder', {
      userId: user.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return 'failed';
  }
}

/**
 * Processes all unverified drivers with missing mandatory documents in staggered batches.
 * Exported so unit tests or admin maintenance scripts can invoke it directly.
 */
export async function runDriverDocReminderCycle(now = new Date()): Promise<{
  scanned: number;
  sent: number;
  skipped: number;
  failed: number;
}> {
  if (isJobRunning) {
    logger.warn('[DocReminderJob] Previous run still active, skipping overlap');
    return { scanned: 0, sent: 0, skipped: 0, failed: 0 };
  }

  const lockAcquired = await acquireSlotLock(now);
  if (!lockAcquired) {
    logger.info('[DocReminderJob] Another instance already claimed this 3h slot');
    return { scanned: 0, sent: 0, skipped: 0, failed: 0 };
  }

  isJobRunning = true;
  let scanned = 0;
  let sent = 0;
  let skipped = 0;
  let failed = 0;
  let cursorId: string | undefined;

  try {
    while (true) {
      const users = await prisma.user.findMany({
        where: {
          isActive: true,
          notificationsEnabled: true,
          fcmToken: { not: null },
          NOT: { fcmToken: '' },
          OR: [
            { role: UserRole.DRIVER, driver: { is: null } },
            { driver: { is: { isActive: true, isDocVerified: false } } },
          ],
        },
        select: {
          id: true,
          name: true,
          fcmToken: true,
          createdAt: true,
          driver: {
            select: {
              id: true,
              createdAt: true,
              documents: {
                where: { status: { not: DocumentStatus.REJECTED } },
                select: { type: true, status: true },
              },
            },
          },
        },
        orderBy: { id: 'asc' },
        take: BATCH_SIZE,
        ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
      });

      if (users.length === 0) break;
      cursorId = users[users.length - 1].id;
      scanned += users.length;

      const userIds = users.map((u) => u.id);
      const recentReminders = await prisma.userNotification.findMany({
        where: {
          userId: { in: userIds },
          referenceId: { startsWith: DOC_REMINDER_PREFIX },
        },
        select: {
          userId: true,
          referenceId: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
      });

      const latestByUser = new Map<string, { referenceId: string | null; createdAt: Date }>();
      for (const r of recentReminders) {
        if (!latestByUser.has(r.userId)) {
          latestByUser.set(r.userId, { referenceId: r.referenceId, createdAt: r.createdAt });
        }
      }

      for (let i = 0; i < users.length; i += SEND_CONCURRENCY) {
        const chunk = users.slice(i, i + SEND_CONCURRENCY);
        const results = await Promise.all(
          chunk.map((u) => processDriverReminder(u, latestByUser.get(u.id), now))
        );
        for (const res of results) {
          if (res === 'sent') sent++;
          else if (res === 'failed') failed++;
          else skipped++;
        }

        if (i + SEND_CONCURRENCY < users.length) {
          await new Promise((resolve) => setTimeout(resolve, CHUNK_PAUSE_MS));
        }
      }

      if (users.length < BATCH_SIZE) break;
    }

    logger.info('[DocReminderJob] Cycle completed', { scanned, sent, skipped, failed });
  } catch (err) {
    logger.error('[DocReminderJob] Cycle execution failed:', err);
  } finally {
    isJobRunning = false;
  }

  return { scanned, sent, skipped, failed };
}

/**
 * Starts the fixed 3-hour cron job for incomplete driver onboarding reminders.
 */
export function startDriverDocReminderJob(): void {
  cron.schedule(CRON_EXPRESSION, () => {
    runDriverDocReminderCycle().catch((err) =>
      logger.error('[DocReminderJob] Scheduled run error:', err)
    );
  });

  logger.info(
    '📅 Driver onboarding doc reminder job scheduled (every 3h at 00:00, 03:00, 06:00, 09:00, 12:00, 15:00, 18:00, 21:00 IST)'
  );
}
