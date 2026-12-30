import axios from 'axios';
import { logger } from '@shared/logger';

// NOTE: Do NOT read env vars at module level.
// TypeScript modules are evaluated at import time — before dotenv/config runs in server.ts.
// Always read process.env inside the function body so it picks up the loaded value.

// ── MetroMitra sheets (GOOGLE_SHEETS_WEBHOOK_URL) ────────────────────────────
type MetroMitraSheetName =
  | 'Post_Jobs'
  | 'Get_Job_Applicants'
  | 'Onboarding_Submissions'
  | 'WhatsApp_Messages';

export async function appendToSheet(
  sheet: MetroMitraSheetName,
  rowData: Record<string, any>,
  options?: { throwOnError?: boolean },
): Promise<void> {
  const SHEETS_WEBHOOK_URL = process.env.GOOGLE_SHEETS_WEBHOOK_URL;
  const WEBHOOK_SECRET = process.env.MMT_REMINDER_WEBHOOK_SECRET;

  if (!SHEETS_WEBHOOK_URL) {
    logger.warn('[GoogleSheets/MetroMitra] GOOGLE_SHEETS_WEBHOOK_URL not set, skipping sheet append');
    if (options?.throwOnError) {
      throw new Error('GOOGLE_SHEETS_WEBHOOK_URL is not configured');
    }
    return;
  }

  const payload = {
    sheet,
    timestamp: new Date().toISOString(),
    ...(WEBHOOK_SECRET ? { secret: WEBHOOK_SECRET } : {}),
    ...rowData,
  };
  logger.info(`[GoogleSheets/MetroMitra] Sending to sheet "${sheet}" (inquiry: ${rowData.inquiryNumber || rowData.id || 'n/a'})`);

  try {
    const res = await axios.post(SHEETS_WEBHOOK_URL, payload, {
      timeout: 12000,
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    });
    if (res.data && typeof res.data === 'object' && res.data.success === false) {
      throw new Error(res.data.error || 'Apps Script returned success: false');
    }
    logger.info(`[GoogleSheets/MetroMitra] ✅ Successfully appended to sheet: ${sheet}`);
  } catch (err: any) {
    logger.error(`[GoogleSheets/MetroMitra] ❌ Failed to append to ${sheet}: ${err.message}`);
    if (options?.throwOnError) {
      throw err;
    }
  }
}

// ── GoMyTruck / Vahan sheets (GMT_SHEETS_WEBHOOK_URL) ────────────────────────
type GmtSheetName =
  | 'Estimate_Requests'
  | 'Fleet_Partner_Leads'
  | 'Enterprise_Enquiries'
  | 'Contact_Messages'
  | 'Truck_Bookings'
  | 'Driver_Onboarding'
  | 'Agent_KYC_Submissions'
  | 'Agent_Load_Quotes'
  | 'WhatsApp_Enquiries';

export async function appendToGMTSheet(
  sheet: GmtSheetName,
  rowData: Record<string, any>,
  options?: { throwOnError?: boolean },
): Promise<void> {
  const GMT_WEBHOOK_URL = process.env.GMT_SHEETS_WEBHOOK_URL;
  const WEBHOOK_SECRET = process.env.GMT_REMINDER_WEBHOOK_SECRET;

  if (!GMT_WEBHOOK_URL) {
    logger.warn('[GoogleSheets/GMT] GMT_SHEETS_WEBHOOK_URL not set, skipping sheet append');
    return;
  }

  const payload = {
    sheet,
    timestamp: new Date().toISOString(),
    ...(WEBHOOK_SECRET ? { secret: WEBHOOK_SECRET } : {}),
    ...rowData,
  };
  logger.info(`[GoogleSheets/GMT] Sending to sheet "${sheet}" (inquiry: ${rowData.inquiryNumber || rowData.id || 'n/a'})`);

  try {
    const res = await axios.post(GMT_WEBHOOK_URL, payload, {
      timeout: 12000,
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    });
    if (res.data && typeof res.data === 'object' && res.data.success === false) {
      throw new Error(res.data.error || 'Apps Script returned success: false');
    }
    logger.info(`[GoogleSheets/GMT] ✅ Successfully appended to sheet: ${sheet}`);
  } catch (err: any) {
    logger.error(`[GoogleSheets/GMT] ❌ Failed to append to ${sheet}: ${err.message}`);
    if (options?.throwOnError) {
      throw err;
    }
  }
}
