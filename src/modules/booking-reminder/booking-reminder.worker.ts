import { createWorker, QUEUES } from '@shared/queue';
import { logger } from '@shared/logger';
import { processBookingReminder } from './booking-reminder.service';
import type { ReminderJobPayload } from './types';

export function startBookingReminderWorker() {
  return createWorker(
    QUEUES.BOOKING_REMINDER,
    async (job) => {
      const data = job.data as ReminderJobPayload;
      logger.info(`[BookingReminderWorker] Processing job ${job.id} (${data?.raw?.inquiryNumber})`);
      return processBookingReminder(data);
    },
    3,
  );
}
