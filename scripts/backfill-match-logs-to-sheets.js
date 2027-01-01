/**
 * scripts/backfill-match-logs-to-sheets.js
 *
 * One-time safe backfill of historical `booking_match_logs` rows into the dedicated
 * Google Sheet tabs (`MMT_Matched_Workers_Log` and `GMT_Matched_Drivers_Log`).
 * Uses `logOnlyMatchTab: true` so NO Calendar popups buzz and NO duplicate rows are
 * added to `WhatsApp_Messages` or `WhatsApp_Enquiries`.
 *
 * Usage (dry-run by default):
 *   node scripts/backfill-match-logs-to-sheets.js
 *   node scripts/backfill-match-logs-to-sheets.js --apply
 */

require('dotenv').config();
const axios = require('axios');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');

async function main() {
  const mmtUrl = process.env.GOOGLE_SHEETS_WEBHOOK_URL;
  const gmtUrl = process.env.GMT_SHEETS_WEBHOOK_URL;
  const mmtSecret = process.env.MMT_REMINDER_WEBHOOK_SECRET;
  const gmtSecret = process.env.GMT_REMINDER_WEBHOOK_SECRET;

  const logs = await prisma.bookingMatchLog.findMany({
    where: { isDuplicate: false },
    orderBy: { createdAt: 'asc' },
  });

  console.log(`Found ${logs.length} non-duplicate booking_match_logs (apply=${APPLY})`);

  for (const log of logs) {
    const cands = Array.isArray(log.matchedCandidates) ? log.matchedCandidates : [];

    if (log.platform === 'MMT') {
      const inq = await prisma.workforceWhatsAppInquiry.findUnique({
        where: { inquiryNumber: log.inquiryNumber },
      });
      const payload = {
        sheet: 'MMT_Matched_Workers_Log',
        logOnlyMatchTab: true,
        ...(mmtSecret ? { secret: mmtSecret } : {}),
        timestamp: log.createdAt.toISOString(),
        inquiryNumber: log.inquiryNumber,
        intent: inq?.intent || log.sourceType,
        name: inq?.name || '',
        phone: inq?.phone || '',
        resolvedCity: log.pickupCity || inq?.city || '',
        service: log.vehicleCode || inq?.service || '',
        timing: inq?.timing || log.urgency || '',
        dataQualityFlags: (log.dataQualityFlags || []).join(', '),
        reminderStatus: `BACKFILLED (${log.calendarStatus})`,
        matchedCandidates: cands.map((c, idx) => ({
          rank: idx + 1,
          score: c.score,
          tier: c.tierLabel || c.tier,
          name: c.name,
          phone: c.phone,
          trade: c.primaryTradeLabel || c.trade,
          availability: c.availabilityStatus || c.availability,
          location: c.locationLabel || c.location,
          distanceKm: c.distanceKm != null ? c.distanceKm : '',
        })),
      };

      if (!APPLY) {
        console.log(`[DRY-RUN MMT] ${log.inquiryNumber} -> ${Math.max(1, cands.length)} row(s)`);
        continue;
      }
      if (!mmtUrl) throw new Error('GOOGLE_SHEETS_WEBHOOK_URL missing');
      const res = await axios.post(mmtUrl, payload, {
        timeout: 15000,
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      });
      console.log(`[MMT] ${log.inquiryNumber} ->`, JSON.stringify(res.data));
    } else if (log.platform === 'GMT') {
      const inq = await prisma.whatsAppInquiry.findUnique({
        where: { inquiryNumber: log.inquiryNumber },
      });
      const payload = {
        sheet: 'GMT_Matched_Drivers_Log',
        logOnlyMatchTab: true,
        ...(gmtSecret ? { secret: gmtSecret } : {}),
        timestamp: log.createdAt.toISOString(),
        inquiryNumber: log.inquiryNumber,
        sourceType: log.sourceType,
        name: inq?.name || '',
        phone: inq?.phone || '',
        pickupCityResolved: log.pickupCity || inq?.pickupCity || '',
        dropCityResolved: log.dropCity || inq?.dropCity || '',
        vehicleType: log.vehicleCode || inq?.vehicleType || '',
        goodsType: log.goodsType || inq?.goodsType || '',
        reminderStatus: `BACKFILLED (${log.calendarStatus})`,
        matchedCandidates: cands.map((c, idx) => ({
          rank: idx + 1,
          score: c.score,
          tier: c.tier === 'TIER_1_VERIFIED_READY' ? 'T1 VERIFIED' : c.tier === 'TIER_2_VERIFIED_PARTIAL' ? 'T2 VERIFIED' : c.tier === 'TIER_3_PENDING_KYC_BACKUP' ? 'T3 PENDING KYC' : (c.tier || ''),
          name: c.name,
          phone: c.phone,
          vehicle: c.vehicleLabel || c.vehicle,
          vehicleNumber: c.vehicleNumber || '',
          location: c.locationLabel || c.location,
          distanceKm: c.distanceKm != null ? c.distanceKm : '',
        })),
      };

      if (!APPLY) {
        console.log(`[DRY-RUN GMT] ${log.inquiryNumber} -> ${Math.max(1, cands.length)} row(s)`);
        continue;
      }
      if (!gmtUrl) throw new Error('GMT_SHEETS_WEBHOOK_URL missing');
      const res = await axios.post(gmtUrl, payload, {
        timeout: 15000,
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      });
      console.log(`[GMT] ${log.inquiryNumber} ->`, JSON.stringify(res.data));
    }
  }

  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
