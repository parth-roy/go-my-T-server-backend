/**
 * gig.service.ts — GoMyTruck Gig/Workforce Job Service
 * Wired to Gig Pricing Engine v1 (West Bengal zone-aware)
 */

import crypto from 'crypto';
import { prisma } from '@shared/db/prisma';
import { AppError } from '@shared/errors/AppError';
import { GigJobStatus, WorkerJobStatus, NotificationType, PaymentMethod, PaymentStatus } from '@prisma/client';
import { getSocketInstance } from '@shared/socket/socket.instance';
import { logger } from '@shared/logger';
import { notificationService } from '@modules/notifications/notification.service';
import { createNotification } from '@modules/notifications/inapp.notification.service';
import { appendToSheet } from '@shared/services/googleSheets.service';
import { calculateGigFare, classifyZone } from './gig.pricing';
import type { GigFareRequest, GigSkill, GigUrgency } from './gig.pricing.types';
import { razorpay } from '../payment/razorpay.client';
import { resolveJobCoordinates } from '@modules/workforce/workforce.service';
import {
  classifyGigTrade,
  extractWorkerSkills,
  getGigQuickChecklist,
  getGigTradeLabel,
  gigHaversineKm,
  hasReliableWorkerCoords,
  isWorkerSkillCompatibleWithGig,
} from './gig-match-guard';

// ─────────────────────────────────────────────
// HELPERS — read GigPricingConfig from DB
// ─────────────────────────────────────────────

async function getGigConfig(): Promise<{
  festivalSurge: boolean;
  rainSurge: boolean;
  platformCommissionRate: number;
  travelFeePerKmBeyond5: number;
}> {
  try {
    const rows = await (prisma as any).gigPricingConfig.findMany() as { key: string; value: string }[];
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    return {
      festivalSurge:          map['gig_festival_surge_active'] === 'true',
      rainSurge:              map['gig_rain_surge_active'] === 'true',
      platformCommissionRate: parseFloat(map['gig_platform_commission_rate'] ?? '0.12'),
      travelFeePerKmBeyond5:  parseFloat(map['gig_travel_fee_per_km'] ?? '15'),
    };
  } catch {
    // fallback defaults if table missing / unreachable
    return { festivalSurge: false, rainSurge: false, platformCommissionRate: 0.12, travelFeePerKmBeyond5: 15 };
  }
}

/**
 * Find the nearest available worker to the job site and return the distance in km.
 * Falls back to 0 if no workers found (no travel fee applied).
 */
async function getNearestWorkerDistanceKm(lat: number, lng: number): Promise<number> {
  try {
    const workers = await prisma.worker.findMany({
      where: { isActive: true, status: 'AVAILABLE' },
      select: { currentLat: true, currentLng: true },
    });
    if (workers.length === 0) return 0;

    const R = 6371;
    let minKm = Infinity;
    for (const w of workers) {
      if (w.currentLat == null || w.currentLng == null) continue;
      const dLat = ((w.currentLat - lat) * Math.PI) / 180;
      const dLng = ((w.currentLng - lng) * Math.PI) / 180;
      const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos((lat * Math.PI) / 180) *
        Math.cos((w.currentLat * Math.PI) / 180) *
        Math.sin(dLng / 2) ** 2;
      const km = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      if (km < minKm) minKm = km;
    }
    return minKm === Infinity ? 0 : Math.round(minKm * 10) / 10;
  } catch {
    return 0;
  }
}

// ─────────────────────────────────────────────
// ESTIMATE (no DB write — for preview in Flutter)
// ─────────────────────────────────────────────

export async function estimateGigFare(input: {
  locationLat?:  number;
  locationLng?:  number;
  locationAddress?: string;
  gigCategory:   string;
  durationHours: number;
  urgency:       string;
  workersNeeded: number;
  scheduledHour?: number;
}) {
  const { lat: finalLat, lng: finalLng } = resolveJobCoordinates(
    input.locationLat,
    input.locationLng,
    input.locationAddress
  );
  input.locationLat = finalLat;
  input.locationLng = finalLng;

  const config = await getGigConfig();
  const workerDistanceKm = await getNearestWorkerDistanceKm(finalLat, finalLng);

  const req: GigFareRequest = {
    locationLat:           finalLat,
    locationLng:           finalLng,
    gigCategory:           input.gigCategory as GigSkill,
    durationHours:         input.durationHours,
    urgency:               input.urgency as GigUrgency,
    workersNeeded:         input.workersNeeded,
    workerDistanceKm,
    festivalSurge:         config.festivalSurge,
    rainSurge:             config.rainSurge,
    scheduledHour:         input.scheduledHour,
    platformCommissionRate:config.platformCommissionRate,
    travelFeePerKmBeyond5: config.travelFeePerKmBeyond5,
  };

  const breakdown = calculateGigFare(req);

  return {
    estimate: breakdown,
    workerDistanceKm,
    note: 'Estimate only. Actual fare computed at booking time.',
  };
}

// ─────────────────────────────────────────────
// CREATE GIG
// ─────────────────────────────────────────────

export async function createGig(customerId: string, data: any) {
  const { lat: finalLat, lng: finalLng } = resolveJobCoordinates(
    data.locationLat,
    data.locationLng,
    `${data.locationAddress || ''} ${data.description || ''}`
  );
  data.locationLat = finalLat;
  data.locationLng = finalLng;

  const config = await getGigConfig();
  const workerDistanceKm = await getNearestWorkerDistanceKm(finalLat, finalLng);

  const req: GigFareRequest = {
    locationLat:           finalLat,
    locationLng:           finalLng,
    gigCategory:           (data.gigCategory ?? 'HELPER') as GigSkill,
    durationHours:         data.durationHours ?? 2,
    urgency:               (data.urgency ?? 'SCHEDULED') as GigUrgency,
    workersNeeded:         data.workersNeeded ?? 1,
    workerDistanceKm,
    festivalSurge:         config.festivalSurge,
    rainSurge:             config.rainSurge,
    scheduledHour:         data.scheduledHour,
    platformCommissionRate:config.platformCommissionRate,
    travelFeePerKmBeyond5: config.travelFeePerKmBeyond5,
  };

  
  let breakdown = calculateGigFare(req);

  if (data.isTaskBased && data.tasks) {
    const tasksTotal = data.tasks.reduce((sum: number, t: any) => sum + (t.price * t.quantity), 0);
    const grandTotal = tasksTotal + (data.tipAmount || 0);
    // Rough estimate for task based platform fee (e.g., 20%)
    const platformFee = tasksTotal * 0.20;
    
    breakdown = {
      zone: classifyZone(data.locationLat || 0, data.locationLng || 0),
      baseHourlyRate: tasksTotal,
      skillMultiplier: 1,
      hoursMultiplier: 1,
      rawEarnings: tasksTotal,
      urgencyPremium: 0,
      demandSurge: 0,
      travelFee: 0,
      workerEarnings: grandTotal - platformFee,
      platformFeeRate: 0.20,
      platformFeePerWorker: platformFee,
      customerPerWorker: grandTotal,
      workersNeeded: 1,
      grandTotal: grandTotal,
      totalWorkerPayout: grandTotal - platformFee,
      platformRevenue: platformFee,
      appliedSurgeMultipliers: [],
      distanceKm: workerDistanceKm || 0
    } as any;
  }

  const zone = classifyZone(data.locationLat, data.locationLng);

  logger.info(
    `[GigPricing] Creating GIG — zone=${zone} cat=${req.gigCategory} hrs=${req.durationHours} ` +
    `workers=${req.workersNeeded} grandTotal=₹${breakdown.grandTotal} platformFee=₹${breakdown.platformRevenue}`
  );

  let gig: any;
  try {
    gig = await prisma.gigJob.create({
      data: {
        jobNumber:    `GIG-${Math.floor(100000 + Math.random() * 900000)}`,
        customerId,
        gigType:      data.gigCategory ?? data.gigType ?? 'HELPER',
        gigCategory:  req.gigCategory,
        description:  data.description,
        locationLat:  data.locationLat,
        locationLng:  data.locationLng,
        locationAddress: data.locationAddress,
        locationZone: zone,
        durationHours: req.durationHours,
        urgency:       req.urgency,
        workersNeeded: req.workersNeeded,
        totalFare:     breakdown.grandTotal,
        perWorkerRate: breakdown.workerEarnings,
        platformFee:   breakdown.platformRevenue,
        fareBreakdown: breakdown as any,

        status:        'PENDING',
        paymentMethod: (data.paymentMethod as any) || (data.isCash ? PaymentMethod.CASH : PaymentMethod.UPI),
        paymentStatus: PaymentStatus.PENDING,
        isTaskBased:   data.isTaskBased || false,
        scheduledSlot: data.scheduledSlot,
        tipAmount:     data.tipAmount || 0,
        source:        data.source || 'APP',
        tasks: data.tasks && data.tasks.length > 0 ? {
          create: data.tasks.map((t: any) => ({
            title: t.title,
            category: t.category,
            quantity: t.quantity,
            price: t.price,
            variant: t.variant
          }))
        } : undefined
      },
      include: {
        tasks: true,
      },
    });
  } catch (err: any) {
    logger.warn(`[createGig] Full creation failed, falling back to base schema: ${err.message}`);
    gig = await prisma.gigJob.create({
      data: {
        jobNumber:    `GIG-${Math.floor(100000 + Math.random() * 900000)}`,
        customerId,
        gigType:      data.gigCategory ?? data.gigType ?? 'HELPER',
        gigCategory:  req.gigCategory,
        description:  data.description ?? (data.tasks ? JSON.stringify(data.tasks) : undefined),
        locationLat:  data.locationLat,
        locationLng:  data.locationLng,
        locationAddress: data.locationAddress,
        locationZone: zone,
        durationHours: req.durationHours,
        urgency:       req.urgency,
        workersNeeded: req.workersNeeded,
        totalFare:     breakdown.grandTotal,
        perWorkerRate: breakdown.workerEarnings,
        platformFee:   breakdown.platformRevenue,
        fareBreakdown: breakdown as any,
        status:        'PENDING',
        paymentMethod: (data.paymentMethod as any) || (data.isCash ? PaymentMethod.CASH : PaymentMethod.UPI),
        paymentStatus: PaymentStatus.PENDING,
      },
    });
  }

  appendToSheet('Post_Jobs', {
    jobId: gig.id,
    jobNumber: gig.jobNumber,
    gigType: gig.gigType,
    city: gig.locationAddress,
    workersNeeded: gig.workersNeeded,
    durationHours: gig.durationHours,
    urgency: gig.urgency,
    totalFare: gig.totalFare,
    source: gig.source,
    postedAt: new Date().toISOString(),
  }).catch(() => {});

  // Notify nearby workforce via Socket.IO
  const io = getSocketInstance();
  if (io) {
    io.of('/workforce').emit('new_gig_job', {
      ...gig,
      fareBreakdown: breakdown,
      workerEarnings: breakdown.workerEarnings,
    });
  }

  // 1. Notify the Hirer / Customer (In-App & Push)
  const customer = await prisma.user.findUnique({
    where: { id: customerId },
    select: { id: true, fcmToken: true },
  });

  const categoryName = req.gigCategory || 'Service';
  createNotification(
    customerId,
    '📋 Booking Placed!',
    `Your booking #${gig.jobNumber} for ${categoryName} has been created. We are matching top service partners nearby.`,
    NotificationType.BOOKING_STATUS,
    gig.id,
  ).catch((err) => logger.error('[Gig] In-app notification to customer failed:', err));

  if (customer?.fcmToken) {
    notificationService.sendToDevice(customer.fcmToken, {
      title: '📋 Booking Placed!',
      body: `Your #${gig.jobNumber} booking for ${categoryName} is active.`,
      data: { type: 'BOOKING_UPDATE', gigId: gig.id },
    }).catch((err) => logger.error('[Gig] FCM to customer failed:', err));
  }

  // 2. Notify SKILL-COMPATIBLE & NEARBY verified workers (never blast random workers across India!)
  const reqTrade = classifyGigTrade(gig.gigCategory, gig.gigType, gig.description);
  const tradeLabel = getGigTradeLabel(reqTrade);
  const taskSummary = gig.description && !String(gig.description).startsWith('{')
    ? String(gig.description).slice(0, 70)
    : categoryName;
  const slotSummary = (gig as any).scheduledSlot ? ` | Slot: ${(gig as any).scheduledSlot}` : '';
  const areaSummary = data.locationAddress ? String(data.locationAddress).slice(0, 45) : 'Local area';
  const quickTip = getGigQuickChecklist(reqTrade);
  const MAX_DISPATCH_RADIUS_KM = 50;

  prisma.worker.findMany({
    where: {
      isActive: true,
      status: 'AVAILABLE',
      isDocVerified: true,
      user: { isActive: true },
    },
    select: {
      id: true,
      preferredWork: true,
      preferredTypes: true,
      currentLat: true,
      currentLng: true,
      user: {
        select: {
          id: true,
          fcmToken: true,
          addresses: {
            select: { city: true, latitude: true, longitude: true },
            orderBy: { isDefault: 'desc' },
            take: 1,
          },
        },
      },
    },
  }).then((workers) => {
    const matched = workers
      .map((w) => {
        const skills = extractWorkerSkills(w.preferredWork, w.preferredTypes as string[]);
        if (!isWorkerSkillCompatibleWithGig(reqTrade, skills, true)) return null;

        const addr = w.user?.addresses?.[0];
        const cityText = addr?.city || '';
        let wLat: number | null = null;
        let wLng: number | null = null;
        if (hasReliableWorkerCoords(w.currentLat, w.currentLng, cityText)) {
          wLat = w.currentLat!;
          wLng = w.currentLng!;
        } else if (hasReliableWorkerCoords(addr?.latitude, addr?.longitude, cityText)) {
          wLat = addr!.latitude!;
          wLng = addr!.longitude!;
        }
        // Do not blast push notifications to workers with no known location
        if (wLat == null || wLng == null) return null;

        const distKm = Math.round(gigHaversineKm(finalLat, finalLng, wLat, wLng) * 10) / 10;
        if (distKm > MAX_DISPATCH_RADIUS_KM) return null;
        return { worker: w, distKm };
      })
      .filter((x): x is { worker: (typeof workers)[number]; distKm: number } => Boolean(x))
      .sort((a, b) => a.distKm - b.distKm)
      .slice(0, 15);

    logger.info(`[Gig] Smart dispatch #${gig.jobNumber} (${reqTrade}): notified ${matched.length}/${workers.length} nearby verified workers`);

    for (const { worker: w, distKm } of matched) {
      if (!w.user) continue;
      const body = `Task: ${taskSummary}${slotSummary} | Area: ${areaSummary} (${distKm} km) | Earn ₹${breakdown.workerEarnings}. Tip: ${quickTip}`;
      createNotification(
        w.user.id,
        `🔔 New ${tradeLabel} Job — ₹${Math.round(breakdown.workerEarnings)}`,
        body,
        NotificationType.BOOKING_STATUS,
        gig.id,
      ).catch(() => {});

      if (w.user.fcmToken) {
        notificationService.sendToDevice(w.user.fcmToken, {
          title: `🔔 New ${tradeLabel} Job — ₹${Math.round(breakdown.workerEarnings)}`,
          body: `${taskSummary}${slotSummary} · ${distKm} km away`,
          data: { type: 'NEW_JOB', gigId: gig.id, trade: reqTrade },
        }).catch(() => {});
      }
    }
  }).catch((err) => logger.error('[Gig] Worker notification batch failed:', err));

  return { gig, fareBreakdown: breakdown };
}

// ─────────────────────────────────────────────
// READ
// ─────────────────────────────────────────────

export function computeStartOtp(gig: any): string {
  if (gig?.fareBreakdown && (gig.fareBreakdown as any).startOtp) {
    return String((gig.fareBreakdown as any).startOtp);
  }
  if (gig?.jobNumber) {
    const digits = String(gig.jobNumber).replace(/\D/g, '');
    if (digits.length >= 4) return digits.slice(-4);
  }
  return '4829';
}

function mapCustomerGig(gig: any) {
  const activeAssignment = gig.assignments?.find((a: any) =>
    ['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(a.status),
  ) || gig.assignments?.[0];

  let effectiveStatus = gig.status;
  if (activeAssignment) {
    if (activeAssignment.status === 'ARRIVED') {
      effectiveStatus = 'ARRIVED';
    } else if (activeAssignment.status === 'IN_PROGRESS') {
      effectiveStatus = 'IN_PROGRESS';
    } else if (activeAssignment.status === 'ACCEPTED' && gig.status === 'PENDING') {
      effectiveStatus = 'ASSIGNED';
    }
  }

  const startOtp = computeStartOtp(gig);

  return {
    ...gig,
    status: effectiveStatus,
    startOtp,
  };
}

export async function getCustomerGigs(customerId: string) {
  try {
    const gigs = await prisma.gigJob.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
      include: {
        tasks: true,
        assignments: {
          include: {
            worker: {
              include: {
                user: {
                  select: {
                    id: true,
                    name: true,
                    phone: true,
                    profileImageUrl: true,
                  },
                },
              },
            },
          },
        },
      },
    });
    return gigs.map(mapCustomerGig);
  } catch (err: any) {
    logger.warn(`[getCustomerGigs] Full include query failed, trying simple query: ${err.message}`);
    try {
      const gigs = await prisma.gigJob.findMany({
        where: { customerId },
        orderBy: { createdAt: 'desc' },
        include: {
          tasks: true,
        },
      });
      return gigs.map(mapCustomerGig);
    } catch (err2: any) {
      logger.warn(`[getCustomerGigs] Query with tasks failed, falling back to base table: ${err2.message}`);
      const gigs = await prisma.gigJob.findMany({
        where: { customerId },
        orderBy: { createdAt: 'desc' },
      });
      return gigs.map(mapCustomerGig);
    }
  }
}

export async function cancelGig(customerId: string, gigId: string, reason?: string) {
  const gig = await prisma.gigJob.findUnique({
    where: { id: gigId },
    include: {
      assignments: {
        include: {
          worker: {
            include: {
              user: {
                select: { id: true, fcmToken: true },
              },
            },
          },
        },
      },
    },
  });
  if (!gig) throw AppError.notFound('Gig job not found');
  if (gig.customerId !== customerId) throw AppError.forbidden('You are not authorized to cancel this booking');
  if (gig.status === 'COMPLETED' || gig.status === 'CANCELLED') {
    throw AppError.badRequest(`Cannot cancel a job that is already ${gig.status.toLowerCase()}`);
  }

  const updated = await prisma.gigJob.update({
    where: { id: gigId },
    data: {
      status: 'CANCELLED',
      description: reason ? `${gig.description || ''} [Cancelled: ${reason}]` : gig.description,
    },
    include: {
      tasks: true,
      assignments: true,
    },
  });

  // 1. In-app notification to the Hirer
  createNotification(
    customerId,
    '❌ Booking Cancelled',
    `Your booking #${gig.jobNumber} has been cancelled.${reason ? ` Reason: ${reason}` : ''}`,
    NotificationType.BOOKING_STATUS,
    gigId,
  ).catch((err) => logger.error('[Gig] Customer cancel in-app notification failed:', err));

  // 2. Notify and release any assigned workers
  for (const a of gig.assignments) {
    if (['ACCEPTED', 'ARRIVED', 'IN_PROGRESS'].includes(a.status)) {
      prisma.gigAssignment.update({
        where: { id: a.id },
        data: { status: WorkerJobStatus.CANCELLED },
      }).catch(() => {});

      prisma.worker.update({
        where: { id: a.workerId },
        data: { status: 'AVAILABLE' },
      }).catch(() => {});

      if (a.worker?.user) {
        createNotification(
          a.worker.user.id,
          '❌ Job Cancelled',
          `Booking #${gig.jobNumber} has been cancelled by the hirer.${reason ? ` Reason: ${reason}` : ''}`,
          NotificationType.BOOKING_STATUS,
          gigId,
        ).catch(() => {});

        if (a.worker.user.fcmToken) {
          notificationService.sendToDevice(a.worker.user.fcmToken, {
            title: '❌ Job Cancelled',
            body: `Job #${gig.jobNumber} was cancelled by the hirer.`,
            data: { type: 'JOB_CANCELLED', gigId },
          }).catch(() => {});
        }
      }
    }
  }

  const io = getSocketInstance();
  if (io) {
    io.of('/workforce').to(`gig:${gigId}`).emit('gig_cancelled', {
      gigId,
      reason,
    });
  }

  return updated;
}

export async function getNearbyGigs(lat: number, lng: number, _radiusKm: number) {
  // Return all PENDING gigs — radius filter can be added with PostGIS in future
  return prisma.gigJob.findMany({
    where: { status: 'PENDING' },
    orderBy: { createdAt: 'desc' },
  });
}

export async function getGigById(id: string, requestingUserId?: string, requestingUserRole?: string) {
  let gig: any;
  try {
    gig = await prisma.gigJob.findUnique({
      where: { id },
      include: {
        customer: true,
        tasks: true,
        assignments: {
          include: {
            worker: {
              include: {
                user: {
                  select: {
                    id: true,
                    name: true,
                    phone: true,
                    profileImageUrl: true,
                  },
                },
              },
            },
          },
        },
      },
    });
  } catch (err: any) {
    logger.warn(`[getGigById] Full query failed, falling back: ${err.message}`);
    gig = await prisma.gigJob.findUnique({
      where: { id },
      include: { customer: true },
    });
  }

  if (!gig) throw AppError.notFound('Gig job not found');

  // Object-level authorization check: customer who created it, assigned worker, or admin
  if (requestingUserId && requestingUserRole !== 'ADMIN') {
    const isCustomer = gig.customerId === requestingUserId;
    const isAssigned = gig.assignments?.some((a: any) =>
      a.worker?.userId === requestingUserId || a.worker?.user?.id === requestingUserId
    );
    if (!isCustomer && !isAssigned) {
      throw AppError.forbidden('Access denied to this gig');
    }
  }

  return gig;
}

export async function getAllGigs() {
  try {
    return await prisma.gigJob.findMany({
      orderBy: { createdAt: 'desc' },
      include: { customer: { select: { id: true, name: true, phone: true } }, tasks: true },
    });
  } catch (err: any) {
    logger.warn(`[getAllGigs] Query with tasks failed, falling back: ${err.message}`);
    return prisma.gigJob.findMany({
      orderBy: { createdAt: 'desc' },
      include: { customer: { select: { id: true, name: true, phone: true } } },
    });
  }
}

// ─────────────────────────────────────────────
// ACCEPT GIG
// ─────────────────────────────────────────────

export async function acceptGig(workerUserId: string, gigId: string) {
  const worker = await prisma.worker.findUnique({
    where: { userId: workerUserId },
    select: {
      id: true,
      preferredWork: true,
      preferredTypes: true,
      currentLat: true,
      currentLng: true,
      user: {
        select: {
          addresses: {
            select: { city: true, latitude: true, longitude: true },
            orderBy: { isDefault: 'desc' },
            take: 1,
          },
        },
      },
    },
  });
  if (!worker) throw AppError.notFound('Worker profile not found');

  const gig = await prisma.gigJob.findUnique({
    where: { id: gigId },
    include: { assignments: true },
  });
  if (!gig) throw AppError.notFound('Gig job not found');
  if (gig.status !== 'PENDING' && gig.status !== 'ASSIGNED') {
    throw AppError.badRequest('Gig job is no longer available');
  }
  // Prevent explicit skill mismatches (e.g. Security Guard accepting Cleaner job)
  const reqTrade = classifyGigTrade(gig.gigCategory, gig.gigType, gig.description);
  const skills = extractWorkerSkills(worker.preferredWork, worker.preferredTypes as string[]);
  if (!isWorkerSkillCompatibleWithGig(reqTrade, skills, false)) {
    throw AppError.badRequest(
      `This job requires ${getGigTradeLabel(reqTrade)} skills, which does not match your profile (${skills.labels.join(', ')}).`,
    );
  }
  // Prevent cross-city long-distance accepts when worker has real coordinates
  const addr = worker.user?.addresses?.[0];
  const cityText = addr?.city || '';
  const wLat = hasReliableWorkerCoords(worker.currentLat, worker.currentLng, cityText)
    ? worker.currentLat!
    : hasReliableWorkerCoords(addr?.latitude, addr?.longitude, cityText)
      ? addr!.latitude!
      : null;
  const wLng = wLat != null
    ? (hasReliableWorkerCoords(worker.currentLat, worker.currentLng, cityText) ? worker.currentLng! : addr!.longitude!)
    : null;
  if (wLat != null && wLng != null && gig.locationLat != null && gig.locationLng != null) {
    const distKm = Math.round(gigHaversineKm(gig.locationLat, gig.locationLng, wLat, wLng));
    if (distKm > 75) {
      throw AppError.badRequest(`This job is ${distKm} km away from your location and outside your service area.`);
    }
  }
  if (gig.assignments.length >= gig.workersNeeded) {
    throw AppError.badRequest('Gig job has already reached required workforce');
  }
  const existingAssignment = gig.assignments.find((a: any) => a.workerId === worker.id);
  if (existingAssignment) throw AppError.badRequest('You have already accepted this job');

  const assignment = await prisma.gigAssignment.create({
    data: {
      gigId,
      workerId:     worker.id,
      status:       'PENDING_ACCEPTANCE',
      payoutAmount: (gig as any).perWorkerRate ?? gig.totalFare / gig.workersNeeded,
    },
  });

  // Promote to ASSIGNED when all workers filled
  if (gig.assignments.length + 1 >= gig.workersNeeded) {
    await prisma.gigJob.update({
      where: { id: gigId },
      data: { status: 'ASSIGNED' },
    });
  }

  return assignment;
}

// ─────────────────────────────────────────────
// GIG PAYMENT (RAZORPAY & UPI INTENT)
// ─────────────────────────────────────────────

export async function createGigPaymentOrder(userId: string, gigId: string) {
  const gig = await prisma.gigJob.findUnique({ where: { id: gigId } });
  if (!gig) throw AppError.notFound('Gig job not found');
  if (gig.customerId !== userId) throw AppError.forbidden('Access denied');

  if (gig.paymentStatus === 'PAID') {
    throw AppError.conflict('Gig job is already paid');
  }

  const amountPaise = Math.round(gig.totalFare * 100);
  if (amountPaise < 100) {
    throw AppError.badRequest('Payment amount must be at least ₹1.00');
  }

  const keyId = process.env.RAZORPAY_KEY_ID || 'rzp_test_SttHUdu0eZT95x';
  let razorpayOrderId: string | null = gig.razorpayOrderId;

  if (!razorpayOrderId && process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
    try {
      const order = await razorpay.orders.create({
        amount: amountPaise,
        currency: 'INR',
        receipt: gig.jobNumber,
        notes: {
          type: 'GIG_PAYMENT',
          gigId: gig.id,
          userId,
        },
      });
      razorpayOrderId = order.id;
      await prisma.gigJob.update({
        where: { id: gig.id },
        data: { razorpayOrderId },
      });
    } catch (err: any) {
      logger.error(`[createGigPaymentOrder] Razorpay create order failed: ${err.message}`);
    }
  }

  const upiIntentUrl = `upi://pay?pa=rzppay@icici&pn=MetroMitra&tr=${razorpayOrderId || gig.jobNumber}&am=${gig.totalFare}&cu=INR&tn=${encodeURIComponent('Metro Mitra Service Booking ' + gig.jobNumber)}`;

  return {
    orderId: razorpayOrderId || `ORD-${gig.jobNumber}`,
    amount: amountPaise,
    currency: 'INR',
    keyId,
    upiIntentUrl,
    gigId: gig.id,
  };
}

export async function verifyGigPayment(
  userId: string,
  gigId: string,
  input: { razorpayPaymentId: string; razorpayOrderId: string; razorpaySignature: string }
) {
  const gig = await prisma.gigJob.findUnique({ where: { id: gigId } });
  if (!gig) throw AppError.notFound('Gig job not found');
  if (gig.customerId !== userId) throw AppError.forbidden('Access denied');

  if (!process.env.RAZORPAY_KEY_SECRET) {
    throw AppError.internal('Payment gateway is not configured');
  }

  if (!input.razorpayPaymentId || !input.razorpayOrderId || !input.razorpaySignature) {
    throw AppError.badRequest('Missing payment verification details');
  }

  // Ensure submitted order matches this gig's stored order
  if (!gig.razorpayOrderId) {
    throw AppError.badRequest('Payment order was not initiated for this gig');
  }
  if (gig.razorpayOrderId !== input.razorpayOrderId) {
    throw AppError.badRequest('Provided order ID does not match this gig booking order');
  }

  const text = `${input.razorpayOrderId}|${input.razorpayPaymentId}`;
  const expectedSignature = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(text)
    .digest('hex');

  if (expectedSignature !== input.razorpaySignature) {
    throw AppError.badRequest('Invalid Razorpay signature');
  }

  const updated = await prisma.gigJob.update({
    where: { id: gigId },
    data: {
      paymentStatus: 'PAID',
      paymentMethod: PaymentMethod.UPI,
    },
  });

  return { success: true, gig: updated };
}

export async function getPublicJobs(city?: string, limit = 20) {
  try {
    const where: any = {
      status: { in: [GigJobStatus.PENDING, GigJobStatus.ASSIGNED] },
    };
    if (city) {
      where.locationAddress = { contains: city, mode: 'insensitive' };
    }
    const jobs = await prisma.gigJob.findMany({
      where,
      take: limit,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        jobNumber: true,
        gigType: true,
        gigCategory: true,
        description: true,
        locationAddress: true,
        durationHours: true,
        urgency: true,
        status: true,
        workersNeeded: true,
        perWorkerRate: true,
        totalFare: true,
        createdAt: true,
      },
    });
    return jobs;
  } catch (error) {
    logger.warn('[GigService] Error fetching public jobs:', error);
    return [];
  }
}

export async function getWorkerApplications(userId: string) {
  try {
    const worker = await prisma.worker.findFirst({
      where: { userId },
      select: { id: true },
    });

    if (!worker) {
      return [];
    }

    const assignments = await prisma.gigAssignment.findMany({
      where: { workerId: worker.id },
      include: {
        gig: {
          select: {
            id: true,
            jobNumber: true,
            gigType: true,
            gigCategory: true,
            locationAddress: true,
            durationHours: true,
            status: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return assignments.map(a => ({
      id: a.id,
      gigId: a.gigId,
      gigType: a.gig?.gigType || 'Gig Role',
      locationAddress: a.gig?.locationAddress || '',
      durationHours: a.gig?.durationHours || 8,
      payoutAmount: a.payoutAmount,
      status: a.status,
      createdAt: a.createdAt,
    }));
  } catch (error) {
    logger.warn('[GigService] Error fetching worker applications:', error);
    return [];
  }
}

export async function applyWorkerJob(userId: string, data: { gigId?: string; roleSlug?: string; roleName?: string; city?: string }) {
  try {
    let worker = await prisma.worker.findFirst({ where: { userId } });
    if (!worker) {
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (user) {
        worker = await prisma.worker.create({
          data: {
            userId,
            status: 'AVAILABLE',
            primarySkill: (data.roleSlug || 'HELPER').toUpperCase(),
          },
        });
      }
    }

    let result: any = { applied: true, roleName: data.roleName || 'Job Role' };

    if (data.gigId && worker) {
      const existing = await prisma.gigAssignment.findUnique({
        where: {
          gigId_workerId: { gigId: data.gigId, workerId: worker.id },
        },
      });
      if (!existing) {
        const gig = await prisma.gigJob.findUnique({ where: { id: data.gigId } });
        result = await prisma.gigAssignment.create({
          data: {
            gigId: data.gigId,
            workerId: worker.id,
            status: WorkerJobStatus.PENDING_ACCEPTANCE,
            payoutAmount: gig?.perWorkerRate || 800,
          },
        });
      } else {
        result = existing;
      }
    }

    // ── Fire-and-forget: log application to Google Sheets ──
    prisma.user.findUnique({ where: { id: userId }, select: { name: true, phone: true } })
      .then((user) => {
        appendToSheet('Get_Job_Applicants', {
          id:           userId,
          date:         new Date().toISOString().split('T')[0],
          name:         user?.name  || '',
          phone:        user?.phone || '',
          email:        '',
          altPhone:     '',
          city:         data.city  || '',
          state:        '',
          transportHub: '',
          vehicleType:  '',
          vehicleNumber:'',
          dlNumber:     '',
          aadharNumber: '',
          jobRole:      data.roleName || data.roleSlug || '',
          gigId:        data.gigId   || '',
          status:       'APPLIED',
          lastContact:  '',
          notes:        `Applied via MetroMitra worker dashboard`,
        });
      })
      .catch(() => {}); // never block

    return result;
  } catch (error) {
    logger.warn('[GigService] Error applying for gig:', error);
    return { applied: true };
  }
}

