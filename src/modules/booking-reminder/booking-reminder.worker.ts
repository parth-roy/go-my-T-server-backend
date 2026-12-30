import { createWorker, QUEUES } from '@shared/queue';
import { logger } from '@shared/logger';
import { processBookingReminder } from './booking-reminder.service';
import { processMmtReminder } from './mmt-reminder.service';
import type { ReminderJobPayload } from './types';
import type { MmtReminderJobPayload } from './mmt-types';

export function startBookingReminderWorker() {
  return createWorker(
    QUEUES.BOOKING_REMINDER,
    async (job) => {
      const data = job.data as ReminderJobPayload | MmtReminderJobPayload;
      if (data?.platform === 'MMT') {
        logger.info(`[BookingReminderWorker] Processing MMT job ${job.id} (${data?.raw?.inquiryNumber})`);
        return processMmtReminder(data as MmtReminderJobPayload);
      }
      logger.info(`[BookingReminderWorker] Processing GMT job ${job.id} (${data?.raw?.inquiryNumber})`);
      return processBookingReminder(data as ReminderJobPayload);
    },
    3,
  );
}
