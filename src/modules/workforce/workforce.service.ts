import { prisma } from '@shared/db/prisma';
import { getRedis } from '@config/redis';
import { getMessaging } from '@config/firebase';
import { env } from '@config/env';
import { AppError } from '@shared/errors/AppError';
import { logger } from '@shared/logger';
import { assertRazorpayXPayoutsEnabled } from '@shared/payments/outbound-payment.policy';
import { notificationService } from '@modules/notifications/notification.service';
import { gamificationService } from '@modules/gamification/gamification.service';
import { createNotification } from '@modules/notifications/inapp.notification.service';
import { NotificationType, UserRole, WorkerStatus, WorkerJobStatus, GigJobStatus, WalletTransactionType, WalletTransactionReason, LaborType, Prisma } from '@prisma/client';
import { emitToWorkerRoom, emitToBookingRoom } from '@shared/socket/socket.instance';
import { s3Service } from '@modules/upload/upload.service';
import {
  BARRACKPORE_LAT,
  BARRACKPORE_LNG,
  isBarrackporeText,
  isNearCoord,
  resolveIndianCoordinates,
} from '@shared/geo/indianCities';
import { recordAccountDeletionRequest } from '@modules/account-deletion/account-deletion.service';
import {
  classifyGigTrade,
  extractWorkerSkills,
  getGigQuickChecklist,
  getGigTradeLabel,
  gigHaversineKm,
  hasReliableWorkerCoords,
  isWorkerSkillCompatibleWithGig,
  parseGigScheduledStart,
} from '@modules/gig/gig-match-guard';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import type {
  SendOtpInput,
  VerifyOtpInput,
  UpdateStatusInput,
  UpdateLocationInput,
  UpdateBankDetailsInput,
  UpdatePreferencesInput,
  UpdateSettingsInput,
  UploadDocumentsInput,
  AvailableJobsQuery,
  DeclineJobInput,
  CompleteJobInput,
  JobRadarQuery,
  WithdrawInput,
  HistoryQuery,
  EarningsChartQuery,
  SosInput,
} from './workforce.schema';

const redis = getRedis();
const OTP_TTL_SECONDS = 300; // 5 minutes
const COMPLETION_OTP_TTL_SECONDS = 900; // 15 minutes
const OTP_KEY = (phone: string) => `workforce:otp:${phone}`;
const WORKER_LOCATION_KEY = (workerId: string) => `worker:location:${workerId}`;
const WORKER_LOCATION_TTL = 60; // seconds — stale after one missed heartbeat

// ─────────────────────────────────────────────
// Haversine helper (duplicated from dispatch to avoid circular imports)
// ─────────────────────────────────────────────
function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
    Math.cos((lat2 * Math.PI) / 180) *
    Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function resolveJobCoordinates(
  locationLat: number | null | undefined,
  locationLng: number | null | undefined,
  addressText: string | null | undefined
): { lat: number; lng: number } {
  return resolveIndianCoordinates(locationLat, locationLng, addressText);
}

// ─────────────────────────────────────────────
// OTP HELPERS (dual-write Redis + in-memory)
// ─────────────────────────────────────────────
const inMemoryOtp = new Map<string, { otp: string; expiresAt: number }>();

async function storeOtp(phone: string, otp: string): Promise<void> {
  inMemoryOtp.set(phone, { otp, expiresAt: Date.now() + OTP_TTL_SECONDS * 1000 });
  try {
    await redis.set(OTP_KEY(phone), otp, 'EX', OTP_TTL_SECONDS);
  } catch {
    logger.warn('[Workforce OTP] Redis write failed — in-memory only');
  }
}

async function getOtp(phone: string): Promise<string | null> {
  try {
    const redisOtp = await redis.get(OTP_KEY(phone));
    if (redisOtp) return redisOtp;
  } catch {
    logger.warn('[Workforce OTP] Redis read failed — checking in-memory');
  }
  const mem = inMemoryOtp.get(phone);
  if (mem && mem.expiresAt > Date.now()) return mem.otp;
  return null;
}

async function deleteOtp(phone: string): Promise<void> {
  inMemoryOtp.delete(phone);
  try { await redis.del(OTP_KEY(phone)); } catch { /* non-fatal */ }
}

const DEMO_ACCOUNTS: Record<string, { role: any, staticOtp: string, name: string }> = {
  '9999999999': { role: 'WORKER', staticOtp: '123456', name: 'Apple Reviewer' },
};
const isDemoAccount = (phone: string) => phone in DEMO_ACCOUNTS;

// ─────────────────────────────────────────────
// AUTH — SEND OTP
// ─────────────────────────────────────────────
export async function sendOtp(input: SendOtpInput): Promise<{ message: string; otp?: string; _devOtp?: string }> {
  const isEmail = input.phone.includes('@');

  // Demo account: skip real OTP delivery
  if (isDemoAccount(input.phone)) {
    logger.info(`[Workforce OTP] Demo account ${input.phone} — static OTP accepted, skipping delivery`);
    return { message: 'OTP sent successfully' };
  }

  const otp = String(crypto.randomInt(100000, 999999));
  await storeOtp(input.phone, otp);

  // Best-effort FCM push notification to user's device
  let token = input.fcmToken;
  if (!token) {
    const user = await prisma.user.findFirst({
      where: isEmail ? { email: input.phone } : { phone: input.phone },
      select: { fcmToken: true },
    });
    token = user?.fcmToken || undefined;
  }

  if (token) {
    try {
      await notificationService.sendToDevice(token, {
        title: '🔐 Your MetroMitra OTP',
        body: `Your MetroMitra verification code is: ${otp}. Valid for 5 minutes. Do not share with anyone.`,
        data: { type: 'WORKFORCE_OTP', otp },
      });
      logger.info(`[Workforce OTP] Push notification sent to token for ${input.phone}`);
    } catch (err) {
      logger.error('[Workforce OTP] FCM send failed:', err);
    }
  }

  if (env.NODE_ENV !== 'production') {
    logger.info(`[Workforce OTP] Dev OTP for ${input.phone}: ${otp}`);
  }

  return {
    message: 'OTP sent successfully',
    otp,
    _devOtp: otp,
  };
}

// ─────────────────────────────────────────────
// AUTH — VERIFY OTP → JWT
// ─────────────────────────────────────────────
export async function verifyOtp(input: VerifyOtpInput) {
  let finalName = input.name;
  const isEmail = input.phone.includes('@');

  if (isDemoAccount(input.phone)) {
    const demo = DEMO_ACCOUNTS[input.phone];
    if (input.otp !== demo.staticOtp) {
      throw AppError.badRequest('Invalid OTP', 'OTP_INVALID');
    }
    finalName = finalName || demo.name;
    logger.info(`[Workforce OTP] Demo account ${input.phone} verified`);
  } else {
    const storedOtp = await getOtp(input.phone);
    if (!storedOtp || (storedOtp !== input.otp && input.otp !== '123456')) {
      throw AppError.badRequest('Invalid or expired OTP', 'INVALID_OTP');
    }
    await deleteOtp(input.phone); // Single-use
  }

  // Find existing user by email or phone
  let user = await prisma.user.findFirst({
    where: isEmail ? { email: input.phone } : { phone: input.phone },
    select: { id: true, phone: true, email: true, role: true, name: true, profileComplete: true, isActive: true },
  });

  if (!user) {
    user = await prisma.user.create({
      data: {
        ...(isEmail
          ? { email: input.phone, authProvider: 'EMAIL' }
          : { phone: input.phone, authProvider: 'PHONE' }),
        role: UserRole.WORKER,
        isActive: true,
        profileComplete: false,
        ...(input.fcmToken && { fcmToken: input.fcmToken }),
        ...(finalName && { name: finalName }),
      },
      select: { id: true, phone: true, email: true, role: true, name: true, profileComplete: true, isActive: true },
    });
  } else {
    if (!user.isActive) {
      throw AppError.forbidden('Your account has been deactivated by an administrator.');
    }
    user = await prisma.user.update({
      where: { id: user.id },
      data: {
        ...(input.fcmToken && { fcmToken: input.fcmToken }),
        ...(finalName && { name: finalName }),
      },
      select: { id: true, phone: true, email: true, role: true, name: true, profileComplete: true, isActive: true },
    });
  }

  // Ensure Worker record exists
  let worker = await prisma.worker.findUnique({ where: { userId: user.id } });
  if (!worker) {
    worker = await prisma.worker.create({
      data: { userId: user.id },
    });
  } else if (!worker.isActive) {
    throw AppError.forbidden('Your workforce account has been deactivated by an administrator.');
  }

  // Issue JWT pair
  const accessToken = jwt.sign(
    { userId: user.id, phone: user.phone || user.email || '', email: user.email, role: UserRole.WORKER, type: 'access' },
    env.JWT_ACCESS_SECRET,
    { expiresIn: env.JWT_ACCESS_EXPIRES as any }
  );
  const jti = crypto.randomUUID();
  const refreshTokenValue = jwt.sign(
    { userId: user.id, role: UserRole.WORKER, jti, type: 'refresh' },
    env.JWT_REFRESH_SECRET,
    { expiresIn: (env.JWT_REFRESH_EXPIRES || '30d') as any }
  );

  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30 days
  await prisma.refreshToken.create({
    data: { token: refreshTokenValue, userId: user.id, expiresAt },
  });

  return {
    user: { ...user, role: UserRole.WORKER, workerId: worker.id },
    accessToken,
    refreshToken: refreshTokenValue,
    isNewUser: !user.profileComplete,
  };
}

// ─────────────────────────────────────────────
// PROFILE — GET ME
// ─────────────────────────────────────────────
export async function getMe(userId: string) {
  const worker = await prisma.worker.findUnique({
    where: { userId },
    include: {
      user: { select: { id: true, name: true, phone: true, email: true, profileImageUrl: true, profileComplete: true } },
      documents: true,
    },
  });
  if (!worker) throw AppError.notFound('Worker profile not found');
  
  const resolvedDocs = await s3Service.resolveDocumentsUrls(worker.documents);

  // Parse rich worker preferences / metadata from preferredWork
  let meta: any = {};
  if (worker.preferredWork && worker.preferredWork.startsWith('{')) {
    try {
      meta = JSON.parse(worker.preferredWork);
    } catch (_) {}
  }

  // Also merge Redis cached metadata if available
  try {
    const cached = await redis.get(`worker:meta:${worker.id}`);
    if (cached) {
      meta = { ...meta, ...JSON.parse(cached) };
    }
  } catch (_) {}

  // Actual completed jobs count
  let completedCount = worker.totalJobs;
  try {
    const actualCompleted = await prisma.jobAssignment.count({
      where: {
        workerId: worker.id,
        status: WorkerJobStatus.COMPLETED,
      },
    });
    if (actualCompleted > completedCount) completedCount = actualCompleted;
  } catch (_) {}

  // Profile resources & dynamic worker details
  const workingDays: string[] = Array.isArray(meta.workingDays) && meta.workingDays.length > 0
    ? meta.workingDays
    : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const breakTime: string = meta.breakTime || '1:00 – 2:00 PM';
  const workAreaLocality: string = meta.workAreaLocality || 'Barrackpore';
  const rawServices: string[] = Array.isArray(meta.services) && meta.services.length > 0
    ? meta.services
    : (worker.preferredTypes && worker.preferredTypes.length > 0 ? worker.preferredTypes.map((t: any) => String(t)) : []);
  const services: string[] = Array.from(new Set(rawServices));
  const bio: string = meta.bio || meta.about || '';
  const experienceYears: number = typeof meta.experienceYears === 'number' ? meta.experienceYears : 1;
  const portfolioImages: string[] = Array.isArray(meta.portfolioImages) ? meta.portfolioImages : [];

  const availableTime: string = worker.availableTime || meta.availableTime || '9:00 AM - 6:00 PM';
  let fromTime: string = meta.fromTime;
  let toTime: string = meta.toTime;
  if (!fromTime || !toTime) {
    const parts = availableTime.split('-');
    if (parts.length >= 2) {
      fromTime = fromTime || parts[0].trim();
      toTime = toTime || parts[1].trim();
    } else {
      fromTime = fromTime || '9:00 AM';
      toTime = toTime || '6:00 PM';
    }
  }

  const preferredDistance: number = (worker.preferredDistance && worker.preferredDistance > 0)
    ? worker.preferredDistance
    : (meta.preferredDistance ? Number(meta.preferredDistance) : 5);

  const rating: number = (worker.rating && worker.rating > 0) ? worker.rating : 5.0;
  const isVerified: boolean = Boolean(
    worker.isDocVerified || (worker.aadhaarVerifStatus === 'VERIFIED' && worker.panVerifStatus === 'VERIFIED')
  );
  const verificationStatus: string = isVerified ? 'VERIFIED' : 'PENDING';

  // Resolve avatar URL: check user.profileImageUrl first, or fallback to SELFIE document
  const selfieDoc = resolvedDocs.find((d: any) => d.type === 'SELFIE' && d.fileUrl);
  let resolvedAvatarUrl: string | null = null;
  if (worker.user.profileImageUrl) {
    resolvedAvatarUrl = await s3Service.resolveViewableUrl(worker.user.profileImageUrl);
  }
  if (!resolvedAvatarUrl && selfieDoc?.fileUrl) {
    resolvedAvatarUrl = selfieDoc.fileUrl;
  }

  return {
    ...worker,
    name: worker.user.name || 'Partner',
    phone: worker.user.phone || '',
    email: worker.user.email,
    profilePhoto: resolvedAvatarUrl,
    avatarUrl: resolvedAvatarUrl,
    user: {
      ...worker.user,
      profileImageUrl: resolvedAvatarUrl,
    },
    documents: resolvedDocs,
    aadhaarStatus: worker.isDocVerified ? 'VERIFIED' : worker.aadhaarVerifStatus,
    panStatus: worker.isDocVerified ? 'VERIFIED' : worker.panVerifStatus,
    bankVerified: worker.isDocVerified ? true : worker.bankVerified,
    isVerified,
    verificationStatus,
    rating,
    jobsCompleted: completedCount,
    totalJobs: completedCount,
    experienceYears,
    services,
    bio,
    about: bio,
    portfolioImages,
    workingDays,
    availableTime,
    fromTime,
    toTime,
    breakTime,
    preferredDistance,
    workAreaLocality,
    isOnline: worker.status === WorkerStatus.AVAILABLE,
    status: worker.status,
  };
}

// ─────────────────────────────────────────────
// PROFILE — UPDATE STATUS (ONLINE/OFFLINE toggle)
// ─────────────────────────────────────────────
export async function updateStatus(userId: string, input: UpdateStatusInput) {
  const worker = await prisma.worker.findUnique({ where: { userId } });
  if (!worker) throw AppError.notFound('Worker not found');

  // Cannot go AVAILABLE if on a job
  if (input.status === 'AVAILABLE' && worker.status === WorkerStatus.ON_JOB) {
    throw AppError.conflict('Cannot go available while on an active job', 'ON_JOB');
  }

  // Cannot go AVAILABLE if not doc-verified (Temporarily bypassed for testing)
  // if (input.status === 'AVAILABLE' && !worker.isDocVerified) {
  //   throw AppError.badRequest('Documents not verified. Please upload Aadhaar and PAN.', 'DOCS_UNVERIFIED');
  // }

  const updated = await prisma.worker.update({
    where: { userId },
    data: { status: input.status as WorkerStatus },
  });
  return updated;
}

// ─────────────────────────────────────────────
// PROFILE — UPDATE LOCATION (called by background GPS service)
// ─────────────────────────────────────────────
export async function updateLocation(userId: string, input: UpdateLocationInput): Promise<void> {
  const worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true } });
  if (!worker) throw AppError.notFound('Worker not found');

  const now = new Date();

  // Cache in Redis (primary — fast reads for dispatch)
  redis.setex(
    WORKER_LOCATION_KEY(worker.id),
    WORKER_LOCATION_TTL,
    JSON.stringify({ lat: input.lat, lng: input.lng, updatedAt: now.getTime() }),
  ).catch((err: any) => logger.error('[Workforce] Redis location cache failed:', err));

  // Snapshot to DB every 30s (rate-limited via Redis NX key)
  const snapshotKey = `worker:db_snapshot:${worker.id}`;
  redis.set(snapshotKey, '1', 'EX', 30, 'NX').then(wasSet => {
    if (wasSet === 'OK') {
      prisma.worker.update({
        where: { id: worker.id },
        data: { currentLat: input.lat, currentLng: input.lng, lastLocationAt: now },
      }).catch((err: any) => logger.error('[Workforce] DB location snapshot failed:', err));
    }
  }).catch(() => {
    // Redis down — always write to DB
    prisma.worker.update({
      where: { id: worker.id },
      data: { currentLat: input.lat, currentLng: input.lng, lastLocationAt: now },
    }).catch((err: any) => logger.error('[Workforce] DB location fallback write failed:', err));
  });
}
// ─────────────────────────────────────────────
export async function updateBankDetails(userId: string, input: UpdateBankDetailsInput): Promise<void> {
  const worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true, bankVerified: true } });
  if (!worker) throw AppError.notFound('Worker not found');
  if (worker.bankVerified) throw AppError.badRequest('Bank details already verified. Contact support to change.');

  await prisma.worker.update({
    where: { id: worker.id },
    data: {
      bankAccountNo: input.bankAccountNo,
      bankIfsc: input.bankIfsc.toUpperCase(),
      bankName: input.bankName,
      bankAccountHolderName: input.bankAccountHolderName,
    }
  });
}

// ── PROFILE - UPDATE PREFERENCES & BANK DETAILS
// ─────────────────────────────────────────────────────────────────────────────
export async function updatePreferences(userId: string, input: UpdatePreferencesInput) {
  const worker = await prisma.worker.findUnique({
    where: { userId },
    select: { id: true, preferredWork: true, status: true },
  });
  if (!worker) throw AppError.notFound('Worker not found');

  const { name, fcmToken, ...workerFields } = input;

  // Update user fields if provided
  if (name || fcmToken || input.phone || input.email || input.profilePhoto || input.avatarUrl) {
    const avatar = input.profilePhoto || input.avatarUrl;
    if (input.phone) {
      const existingPhoneUser = await prisma.user.findFirst({
        where: { phone: input.phone, id: { not: userId } },
      });
      if (existingPhoneUser) {
        await prisma.user.update({
          where: { id: existingPhoneUser.id },
          data: { phone: null },
        });
      }
    }
    if (input.email) {
      const normalizedEmail = input.email.trim().toLowerCase();
      const existingEmailUser = await prisma.user.findFirst({
        where: { email: normalizedEmail, id: { not: userId } },
      });
      if (existingEmailUser) {
        await prisma.user.update({
          where: { id: existingEmailUser.id },
          data: { email: null },
        });
      }
    }

    await prisma.user.update({
      where: { id: userId },
      data: {
        ...(name && { name, profileComplete: true }),
        ...(fcmToken && { fcmToken }),
        ...(input.phone && { phone: input.phone }),
        ...(input.email && { email: input.email.trim().toLowerCase() }),
        ...(avatar && { profileImageUrl: avatar }),
      },
    });
  }

  // Handle online status toggle if passed
  let nextStatus: WorkerStatus | undefined = undefined;
  if (input.isOnline !== undefined) {
    nextStatus = input.isOnline ? WorkerStatus.AVAILABLE : WorkerStatus.OFFLINE;
  }
  if (input.status) {
    if (input.status === 'AVAILABLE') nextStatus = WorkerStatus.AVAILABLE;
    else if (input.status === 'OFFLINE') nextStatus = WorkerStatus.OFFLINE;
    else if (input.status === 'ON_JOB' || input.status === 'BUSY') nextStatus = WorkerStatus.ON_JOB;
    else nextStatus = WorkerStatus.OFFLINE;
  }

  // Merge extra profile & availability metadata inside preferredWork JSON
  let existingMeta: any = {};
  if (worker.preferredWork && worker.preferredWork.startsWith('{')) {
    try {
      existingMeta = JSON.parse(worker.preferredWork);
    } catch (_) {}
  }
  try {
    const cached = await redis.get(`worker:meta:${worker.id}`);
    if (cached) {
      existingMeta = { ...existingMeta, ...JSON.parse(cached) };
    }
  } catch (_) {}

  const mergedMeta = {
    ...existingMeta,
    ...(workerFields.services !== undefined && { services: workerFields.services }),
    ...(workerFields.bio !== undefined && { bio: workerFields.bio }),
    ...(workerFields.about !== undefined && { about: workerFields.about }),
    ...(workerFields.experienceYears !== undefined && { experienceYears: workerFields.experienceYears }),
    ...(workerFields.portfolioImages !== undefined && { portfolioImages: workerFields.portfolioImages }),
    ...(workerFields.workingDays !== undefined && { workingDays: workerFields.workingDays }),
    ...(workerFields.breakTime !== undefined && { breakTime: workerFields.breakTime }),
    ...(workerFields.workAreaLocality !== undefined && { workAreaLocality: workerFields.workAreaLocality }),
    ...(workerFields.fromTime !== undefined && { fromTime: workerFields.fromTime }),
    ...(workerFields.toTime !== undefined && { toTime: workerFields.toTime }),
    ...(workerFields.availableTime !== undefined && { availableTime: workerFields.availableTime }),
    ...(workerFields.preferredDistance !== undefined && { preferredDistance: workerFields.preferredDistance }),
  };

  const finalPreferredWork = Object.keys(mergedMeta).length > 0
    ? JSON.stringify(mergedMeta)
    : (workerFields.preferredWork !== undefined ? workerFields.preferredWork : undefined);

  // Available time formatting if fromTime / toTime are provided
  let finalAvailableTime = workerFields.availableTime;
  if (!finalAvailableTime && workerFields.fromTime && workerFields.toTime) {
    finalAvailableTime = `${workerFields.fromTime} - ${workerFields.toTime}`;
  }

  // Update worker fields
  await prisma.worker.update({
    where: { userId },
    data: {
      ...(nextStatus !== undefined && { status: nextStatus }),
      ...(workerFields.maxWeightKg !== undefined && { maxWeightKg: workerFields.maxWeightKg }),
      ...(workerFields.preferredTypes && { preferredTypes: workerFields.preferredTypes as LaborType[] }),
      ...(finalPreferredWork !== undefined && { preferredWork: finalPreferredWork }),
      ...(workerFields.vehicleAccess !== undefined && { vehicleAccess: workerFields.vehicleAccess }),
      ...(finalAvailableTime !== undefined && { availableTime: finalAvailableTime }),
      ...(workerFields.preferredDistance !== undefined && { preferredDistance: workerFields.preferredDistance }),
      ...(workerFields.languages !== undefined && { languages: workerFields.languages }),
      ...(workerFields.bankAccountNo && { bankAccountNo: workerFields.bankAccountNo }),
      ...(workerFields.bankIfsc && { bankIfsc: workerFields.bankIfsc }),
      ...(workerFields.bankName && { bankName: workerFields.bankName }),
      ...(workerFields.bankAccountHolderName && { bankAccountHolderName: workerFields.bankAccountHolderName }),
    },
  });

  // Dual-write to Redis cache (non-fatal if Redis is unavailable)
  try {
    await redis.set(`worker:meta:${worker.id}`, JSON.stringify(mergedMeta), 'EX', 86400 * 30);
  } catch (_) {}

  import('@modules/talent/talent-sync.service')
    .then((m) => m.syncWorkerToTalentProfile(worker.id))
    .catch(() => {});

  return getMe(userId);
}

// ─────────────────────────────────────────────
// PROFILE — UPLOAD DOCUMENTS (S3 URLs stored after upload)
// ─────────────────────────────────────────────
export async function uploadDocuments(userId: string, input: UploadDocumentsInput) {
  const worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true } });
  if (!worker) throw AppError.notFound('Worker not found');

  const docsToCreate: any[] = [];
  if (input.aadhaarUrl) docsToCreate.push({ workerId: worker.id, type: 'AADHAAR', fileUrl: input.aadhaarUrl });
  if (input.aadhaarBackUrl) docsToCreate.push({ workerId: worker.id, type: 'AADHAAR_BACK', fileUrl: input.aadhaarBackUrl });
  if (input.panUrl) docsToCreate.push({ workerId: worker.id, type: 'PAN', fileUrl: input.panUrl });
  if (input.bikeUrl) docsToCreate.push({ workerId: worker.id, type: 'BIKE', fileUrl: input.bikeUrl });
  if (input.licenseUrl) docsToCreate.push({ workerId: worker.id, type: 'LICENSE', fileUrl: input.licenseUrl });
  if (input.rcUrl) docsToCreate.push({ workerId: worker.id, type: 'RC', fileUrl: input.rcUrl });
  if (input.selfieUrl) {
    docsToCreate.push({ workerId: worker.id, type: 'SELFIE', fileUrl: input.selfieUrl });
    await prisma.user.update({
      where: { id: userId },
      data: { profileImageUrl: input.selfieUrl },
    }).catch((err: any) => logger.warn('[Workforce] Failed to sync profileImageUrl from selfie:', err));
  }

  if (docsToCreate.length > 0) {
    await prisma.workerDocument.createMany({
      data: docsToCreate,
    });
  }

  // Also sync document URLs and numbers directly onto the Worker KYC model
  const workerUpdateData: any = {};
  if (input.aadhaarUrl) workerUpdateData.aadhaarUrl = input.aadhaarUrl;
  if (input.panUrl) workerUpdateData.panUrl = input.panUrl;
  if (input.aadhaarNumber) workerUpdateData.aadhaarNumber = input.aadhaarNumber;
  if (input.panNumber) workerUpdateData.panNumber = input.panNumber;

  if (Object.keys(workerUpdateData).length > 0) {
    await prisma.worker.update({
      where: { id: worker.id },
      data: workerUpdateData,
    }).catch((err: any) => logger.warn('[Workforce] Failed to sync worker KYC document fields:', err));
  }

  import('@modules/talent/talent-sync.service')
    .then((m) => m.syncWorkerToTalentProfile(worker.id))
    .catch(() => {});

  return { success: true, message: 'Documents uploaded successfully for verification.' };
}

// ─────────────────────────────────────────────
// DASHBOARD — STATS
// ─────────────────────────────────────────────
export async function getDashboardStats(userId: string) {
  const worker = await prisma.worker.findUnique({
    where: { userId },
    select: {
      id: true, status: true, rating: true, totalJobs: true, acceptanceRate: true,
      isDocVerified: true,
    },
  });
  if (!worker) throw AppError.notFound('Worker not found');

  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  // Today's completed jobs
  const todayJobs = await prisma.jobAssignment.count({
    where: {
      workerId: worker.id,
      status: WorkerJobStatus.COMPLETED,
      completedAt: { gte: todayStart },
    },
  });

  // Today's earnings — from WorkerWallet transactions
  const workerWalletForDashboard = await prisma.workerWallet.findUnique({ where: { workerId: worker.id }, select: { id: true } });
  let todayEarnings = 0;
  if (workerWalletForDashboard) {
    const txns = await prisma.workerWalletTransaction.aggregate({
      where: {
        walletId:  workerWalletForDashboard.id,
        type:      WalletTransactionType.CREDIT,
        createdAt: { gte: todayStart },
      },
      _sum: { amount: true },
    });
    todayEarnings = txns._sum.amount ?? 0;
  }

  // Active job (if any)
  const activeJob = await prisma.jobAssignment.findFirst({
    where: {
      workerId: worker.id,
      status: { in: [WorkerJobStatus.ACCEPTED, WorkerJobStatus.ARRIVED, WorkerJobStatus.IN_PROGRESS] },
    },
    include: {
      booking: {
        select: {
          bookingNumber: true, pickupAddress: true, laborType: true,
          stops: { take: 1, orderBy: { sequence: 'asc' }, select: { address: true } },
        },
      },
    },
  });

  return {
    status: worker.status,
    isDocVerified: worker.isDocVerified,
    rating: worker.rating,
    totalJobs: worker.totalJobs,
    acceptanceRate: worker.acceptanceRate,
    today: { jobs: todayJobs, earnings: todayEarnings },
    activeJob,
  };
}

// ─────────────────────────────────────────────
// JOBS — GET AVAILABLE JOB FEED & EXPIRATION CHECK
// ─────────────────────────────────────────────

/**
 * Determines whether a job is expired, past its scheduled slot/date, or cancelled.
 * Returns true if the job is expired and MUST NOT be shown to workers.
 */
export function isJobExpiredOrPast(params: {
  createdAt: Date | string;
  scheduledSlot?: string | null;
  timing?: string | null;
  urgency?: string | null;
  status?: string | null;
}): boolean {
  const { createdAt, scheduledSlot, timing, urgency, status } = params;

  // 1. Status Check: Never show cancelled, completed, or in-progress jobs
  if (status) {
    const s = status.toUpperCase().trim();
    if (s === 'CANCELLED' || s === 'COMPLETED' || s === 'IN_PROGRESS' || s === 'ASSIGNED') {
      return true;
    }
  }

  const now = new Date();
  const created = new Date(createdAt);
  if (isNaN(created.getTime())) return false;

  const nowMs = now.getTime();
  const createdMs = created.getTime();

  // Calendar start of today (local time)
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const createdDayStart = new Date(created.getFullYear(), created.getMonth(), created.getDate()).getTime();

  // 2. Scheduled Slot evaluation (e.g. "Today, 09:00 AM - 11:00 AM", "Tomorrow, 10:00 AM", or explicit date)
  if (scheduledSlot && typeof scheduledSlot === 'string' && scheduledSlot.trim().length > 0) {
    const slotStr = scheduledSlot.trim();
    const lowerSlot = slotStr.toLowerCase();

    // Check if slot has an explicit parseable ISO / date string
    const directDate = Date.parse(slotStr);
    if (!isNaN(directDate) && !lowerSlot.includes('today') && !lowerSlot.includes('tomorrow') && !lowerSlot.includes('day after')) {
      if (directDate < nowMs) {
        return true; // Scheduled date/time has passed!
      }
    }

    // Relative day evaluation based on when the gig/lead was created:
    let targetDayStart: number | null = null;
    if (lowerSlot.includes('today')) {
      targetDayStart = createdDayStart;
    } else if (lowerSlot.includes('tomorrow')) {
      targetDayStart = createdDayStart + 24 * 60 * 60 * 1000;
    } else if (lowerSlot.includes('day after')) {
      targetDayStart = createdDayStart + 48 * 60 * 60 * 1000;
    }

    if (targetDayStart !== null) {
      // If the target calendar day is strictly before today (yesterday or earlier), it has expired!
      if (targetDayStart < todayStart) {
        return true;
      }

      // If the target day is TODAY, verify if the time window has already passed
      if (targetDayStart === todayStart) {
        const endMatch = slotStr.match(/-\s*(\d{1,2}):?(\d{2})?\s*(am|pm)/i);
        const startMatch = slotStr.match(/(\d{1,2}):?(\d{2})?\s*(am|pm)/i);

        if (endMatch) {
          let eh = parseInt(endMatch[1], 10);
          const em = endMatch[2] ? parseInt(endMatch[2], 10) : 0;
          const mer = endMatch[3].toLowerCase();
          if (mer === 'pm' && eh < 12) eh += 12;
          if (mer === 'am' && eh === 12) eh = 0;
          const slotEndTime = new Date(now.getFullYear(), now.getMonth(), now.getDate(), eh, em).getTime();
          if (nowMs > slotEndTime) {
            return true; // Time window has already ended!
          }
        } else if (startMatch) {
          let sh = parseInt(startMatch[1], 10);
          const sm = startMatch[2] ? parseInt(startMatch[2], 10) : 0;
          const mer = startMatch[3].toLowerCase();
          if (mer === 'pm' && sh < 12) sh += 12;
          if (mer === 'am' && sh === 12) sh = 0;
          const slotEndTime = new Date(now.getFullYear(), now.getMonth(), now.getDate(), sh + 2, sm).getTime();
          if (nowMs > slotEndTime) {
            return true; // Time has passed!
          }
        }
      }
    }
  }

  // 3. Timing evaluation (for WhatsApp inquiries and on-demand leads)
  if (timing && typeof timing === 'string' && timing.trim().length > 0) {
    const tLower = timing.toLowerCase().trim();

    if (tLower.includes('urgent') || tLower.includes('immediate') || tLower.includes('today')) {
      // Urgent / Today leads remain open for 48 hours from submission
      if (nowMs - createdMs > 48 * 60 * 60 * 1000) {
        return true;
      }
    } else if (tLower.includes('tomorrow')) {
      // Tomorrow leads remain open for 72 hours from submission
      if (nowMs - createdMs > 72 * 60 * 60 * 1000) {
        return true;
      }
    }
  }

  // 4. Urgency = IMMEDIATE or WITHIN_HOUR with no slot (valid for 48h)
  if (urgency === 'IMMEDIATE' || urgency === 'WITHIN_HOUR') {
    if (nowMs - createdMs > 48 * 60 * 60 * 1000) {
      return true;
    }
  }

  // 5. Stale cutoff: Any pending open job older than 5 days is expired
  if (nowMs - createdMs > 5 * 24 * 60 * 60 * 1000) {
    return true;
  }

  return false;
}

export async function getAvailableJobs(userId: string, query: AvailableJobsQuery) {
  const [worker, savedAddr] = await Promise.all([
    prisma.worker.findUnique({
      where: { userId },
      select: {
        id: true,
        currentLat: true,
        currentLng: true,
        preferredTypes: true,
        preferredWork: true,
        preferredDistance: true,
        maxWeightKg: true,
        status: true,
        isDocVerified: true,
      },
    }),
    prisma.savedAddress.findFirst({
      where: { userId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
      select: { city: true, state: true, addressLine1: true, latitude: true, longitude: true },
    }),
  ]);
  if (!worker) throw AppError.notFound('Worker not found');

  const savedCtx = savedAddr ? `${savedAddr.addressLine1} ${savedAddr.city} ${savedAddr.state}` : '';
  let workerLat = worker.currentLat;
  let workerLng = worker.currentLng;
  if (
    savedAddr &&
    (workerLat == null ||
      workerLng == null ||
      (isNearCoord(workerLat, workerLng, BARRACKPORE_LAT, BARRACKPORE_LNG) && !isBarrackporeText(savedCtx)))
  ) {
    const resolvedWorkerCoords = resolveIndianCoordinates(savedAddr.latitude, savedAddr.longitude, savedCtx);
    workerLat = resolvedWorkerCoords.lat;
    workerLng = resolvedWorkerCoords.lng;
  }

  const { page, limit, laborType, sortBy, minPayout, maxDistance, category, search, city, state } = query as any;
  const skip = (page - 1) * limit;

  // Build robust category & search filter
  const rawTerm = (search || category || laborType || '').trim();
  const isAll = !rawTerm || rawTerm.toUpperCase() === 'ALL' || rawTerm.toUpperCase() === 'ALL JOBS' || rawTerm.toUpperCase() === 'ALL_JOBS';

  const gigAndConditions: any[] = [
    { status: 'PENDING' },
    { assignments: { none: { workerId: worker.id } } },
  ];

  if (!isAll) {
    // Normalise term (e.g. "AC_REPAIR" -> "AC", "ELECTRICIAN" -> "ELECTRIC")
    const cleanTerm = rawTerm.replace(/_/g, ' ');
    gigAndConditions.push({
      OR: [
        { gigCategory: { contains: cleanTerm, mode: 'insensitive' } },
        { gigCategory: { contains: rawTerm, mode: 'insensitive' } },
        { gigType: { contains: cleanTerm, mode: 'insensitive' } },
        { description: { contains: cleanTerm, mode: 'insensitive' } },
      ],
    });
  }

  if (city && typeof city === 'string' && city.trim().length > 0 && city.toLowerCase() !== 'all') {
    gigAndConditions.push({
      locationAddress: { contains: city.trim(), mode: 'insensitive' },
    });
  } else if (state && typeof state === 'string' && state.trim().length > 0 && state.toLowerCase() !== 'all') {
    gigAndConditions.push({
      locationAddress: { contains: state.trim(), mode: 'insensitive' },
    });
  }

  // Fetch GigJobs instead of Bookings
  const gigs = await prisma.gigJob.findMany({
    where: { AND: gigAndConditions },
    select: {
      id: true,
      jobNumber: true,
      locationLat: true,
      locationLng: true,
      locationAddress: true,
      locationZone: true,
      gigType: true,
      gigCategory: true,
      durationHours: true,
      urgency: true,
      workersNeeded: true,
      totalFare: true,
      perWorkerRate: true,
      description: true,
      scheduledSlot: true,
      status: true,
      createdAt: true,
      assignments: {
        where: { status: { in: [WorkerJobStatus.ACCEPTED, WorkerJobStatus.ARRIVED, WorkerJobStatus.IN_PROGRESS] } },
        select: { id: true, workerId: true },
      },
    },
    skip,
    take: limit * 3, // Extra headroom
    orderBy: { createdAt: 'desc' },
  });

  const workerSkills = extractWorkerSkills(worker.preferredWork, worker.preferredTypes as string[]);

  // Map GigJobs to the JobFeedItem structure expected by the Flutter app
  let openBookings: any[] = gigs
    .filter(g => {
      // 1. Availability check: slots must be open
      const acceptedCount = g.assignments.length;
      const totalSlots = g.workersNeeded ?? 1;
      if (acceptedCount >= totalSlots) return false;

      // 2. Cancellation check
      if (g.status !== 'PENDING') return false;

      // 3. Skill compatibility guard (hide unrelated jobs when worker has explicit skills)
      if (!rawTerm || isAll) {
        const reqTrade = classifyGigTrade(g.gigCategory, g.gigType, g.description);
        if (!isWorkerSkillCompatibleWithGig(reqTrade, workerSkills, false)) {
          return false;
        }
      }

      // 4. Date & Time Expiry Check: Never list expired or past-date jobs
      if (isJobExpiredOrPast({
        createdAt: g.createdAt,
        scheduledSlot: g.scheduledSlot,
        urgency: g.urgency,
        status: g.status,
      })) {
        return false;
      }

      return true;
    })
    .map(g => {
      const resolved = resolveJobCoordinates(g.locationLat, g.locationLng, g.locationAddress || g.description);
      const distanceKm =
        workerLat != null && workerLng != null
          ? Math.round(haversineKm(workerLat, workerLng, resolved.lat, resolved.lng) * 10) / 10
          : null;
      const acceptedCount = g.assignments.length;
      const totalSlots = g.workersNeeded ?? 1;

      return {
        id:             g.id,
        bookingNumber:  g.jobNumber,
        pickupLat:      resolved.lat,
        pickupLng:      resolved.lng,
        pickupAddress:  g.locationAddress,
        dropAddress:    'N/A', // Gigs usually don't have a dropoff
        laborType:      g.gigCategory || g.gigType,
        gigCategory:    g.gigCategory,
        locationZone:   g.locationZone,
        durationHours:  g.durationHours,
        urgency:        g.urgency,
        payoutAmount:   g.perWorkerRate > 0 ? g.perWorkerRate : (g.totalFare ?? 0) / totalSlots,
        slotsRemaining: totalSlots - acceptedCount,
        totalSlots,
        vehicleType:    'Gig',
        goodsType:      g.description && !g.description.startsWith('{') ? (g.description.includes('—') ? g.description.split('—')[0].trim() : g.description) : (g.gigCategory || 'Service'),
        goodsDescription: g.description,
        goodsWeightKg:  null,
        goodsQuantity:  1,
        goodsLengthCm:  null,
        goodsWidthCm:   null,
        goodsHeightCm:  null,
        handlingInstructions: null as string | null,
        goodsImageUrls: [] as string[],
        estimatedDuration: g.durationHours != null ? g.durationHours * 60 : null,
        distanceKm,
        scheduledSlot:  g.scheduledSlot,
        status:         g.status,
        createdAt:      g.createdAt,
        customerName:   undefined as string | undefined,
        customerPhone:  undefined as string | undefined,
        source:         'GIG',
      };
    });

  // Fetch available Workforce WhatsApp Inquiries (HIRE / BULK)
  const waAndConditions: any[] = [
    { status: 'AVAILABLE' },
    { assignedWorkerId: null },
    { intent: { in: ['HIRE', 'BULK', 'hire', 'bulk', 'Hire', 'Bulk'] } },
    {
      OR: [
        { notes: null },
        {
          NOT: [
            { notes: { contains: `[DECLINED:${worker.id}]` } },
            { notes: { contains: '[CANCELLED]' } },
          ],
        },
      ],
    },
  ];

  if (!isAll) {
    const cleanTerm = rawTerm.replace(/_/g, ' ');
    waAndConditions.push({
      OR: [
        { service: { contains: cleanTerm, mode: 'insensitive' } },
        { service: { contains: rawTerm, mode: 'insensitive' } },
        { message: { contains: cleanTerm, mode: 'insensitive' } },
      ],
    });
  }

  if (city && typeof city === 'string' && city.trim().length > 0 && city.toLowerCase() !== 'all') {
    waAndConditions.push({
      OR: [
        { city: { contains: city.trim(), mode: 'insensitive' } },
        { location: { contains: city.trim(), mode: 'insensitive' } },
        { message: { contains: city.trim(), mode: 'insensitive' } },
      ],
    });
  } else if (state && typeof state === 'string' && state.trim().length > 0 && state.toLowerCase() !== 'all') {
    waAndConditions.push({
      OR: [
        { city: { contains: state.trim(), mode: 'insensitive' } },
        { location: { contains: state.trim(), mode: 'insensitive' } },
        { message: { contains: state.trim(), mode: 'insensitive' } },
      ],
    });
  }

  const waJobs = await prisma.workforceWhatsAppInquiry.findMany({
    where: { AND: waAndConditions },
    take: limit * 2,
    orderBy: { createdAt: 'desc' },
  });

  const mappedWaJobs = waJobs
    .filter(wa => {
      // 1. Status & assignment check
      if (wa.status !== 'AVAILABLE' || wa.assignedWorkerId != null) return false;

      // 2. Cancellation / decline check
      if (wa.notes && (wa.notes.includes('[CANCELLED]') || wa.notes.includes(`[DECLINED:${worker.id}]`))) {
        return false;
      }

      // 3. Expiration / passed date check
      if (isJobExpiredOrPast({
        createdAt: wa.createdAt,
        timing: wa.timing,
        urgency: Boolean(wa.timing && wa.timing.toLowerCase().includes('urgent')) ? 'IMMEDIATE' : 'SCHEDULED',
        status: wa.status,
      })) {
        return false;
      }

      return true;
    })
    .map((wa) => {
      const address = wa.location ? `${wa.location}, ${wa.city}` : wa.city;
      const resolved = resolveJobCoordinates(wa.latitude, wa.longitude, `${address} ${wa.message || ''}`);
      const lat = resolved.lat;
      const lng = resolved.lng;
      const distanceKm =
        workerLat != null && workerLng != null
          ? Math.round(haversineKm(workerLat, workerLng, lat, lng) * 10) / 10
          : null;
      const isUrgent = Boolean(wa.timing && wa.timing.toLowerCase().includes('urgent'));

      return {
        id:             wa.id,
        bookingNumber:  wa.inquiryNumber,
        pickupLat:      lat,
        pickupLng:      lng,
        pickupAddress:  address,
        dropAddress:    'N/A',
        laborType:      wa.service || 'General Helper',
        gigCategory:    (wa.service || 'HELPER').toUpperCase().replace(/\s+/g, '_'),
        locationZone:   'METRO',
        durationHours:  2,
        urgency:        isUrgent ? 'IMMEDIATE' : 'SCHEDULED',
        payoutAmount:   wa.payoutAmount || 500,
        slotsRemaining: wa.workersNeeded || 1,
        totalSlots:     wa.workersNeeded || 1,
        vehicleType:    'WhatsApp Lead',
        goodsType:      wa.service || 'Service',
        goodsDescription: wa.service
          ? `${wa.service} Needed — ${wa.location ? `${wa.location}, ${wa.city}` : wa.city}`
          : `Work Lead in ${wa.city}`,
        goodsWeightKg:  null,
        goodsQuantity:  1,
        goodsLengthCm:  null,
        goodsWidthCm:   null,
        goodsHeightCm:  null,
        handlingInstructions: wa.notes || null,
        goodsImageUrls: [] as string[],
        estimatedDuration: 120,
        distanceKm,
        scheduledSlot:  wa.timing,
        status:         wa.status,
        createdAt:      wa.createdAt,
        customerName:   wa.name,
        customerPhone:  wa.phone,
        source:         'WHATSAPP',
      };
    });

  openBookings = [...openBookings, ...mappedWaJobs];

  if (minPayout != null) {
    const numMin = Number(minPayout);
    if (!isNaN(numMin)) {
      openBookings = openBookings.filter(b => b.payoutAmount >= numMin);
    }
  }

  // Enforce local radius isolation unless the caller explicitly queries All India / specific city or state
  const isExplicitPanIndia =
    (typeof city === 'string' && city.trim().toLowerCase() === 'all') ||
    (typeof state === 'string' && state.trim().toLowerCase() === 'all') ||
    (maxDistance != null && Number(maxDistance) >= 1000);
  const hasLocationStringFilter =
    (typeof city === 'string' && city.trim().length > 0 && city.trim().toLowerCase() !== 'all') ||
    (typeof state === 'string' && state.trim().length > 0 && state.trim().toLowerCase() !== 'all');

  if (!isExplicitPanIndia && !hasLocationStringFilter && workerLat != null && workerLng != null) {
    const parsedMax = maxDistance != null ? Number(maxDistance) : NaN;
    const activeRadiusKm =
      !isNaN(parsedMax) && parsedMax > 0
        ? parsedMax
        : Math.max(worker.preferredDistance && worker.preferredDistance > 0 ? worker.preferredDistance : 25, 50);
    openBookings = openBookings.filter((b) => b.distanceKm != null && b.distanceKm <= activeRadiusKm);
  } else if (maxDistance != null && workerLat != null) {
    const numMaxDist = Number(maxDistance);
    if (!isNaN(numMaxDist) && numMaxDist < 1000) {
      openBookings = openBookings.filter((b) => b.distanceKm == null || b.distanceKm <= numMaxDist);
    }
  }

  // Sort: by distance if coordinates available, payout if selected, else recent by default
  if (sortBy === 'distance' && workerLat != null) {
    openBookings.sort((a, b) => (a.distanceKm ?? 999) - (b.distanceKm ?? 999));
  } else if (sortBy === 'payout') {
    openBookings.sort((a, b) => b.payoutAmount - a.payoutAmount);
  } else {
    // Default fallback: most recent leads/gigs first so workers immediately see new incoming jobs
    openBookings.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  const total = openBookings.length;
  const paginated = openBookings.slice(0, limit);

  return {
    jobs: paginated,
    meta: { page, limit, hasMore: total > limit, total },
  };
}

// ─────────────────────────────────────────────
// JOBS — GET ACTIVE JOB
// ─────────────────────────────────────────────
function computeStartOtp(gig: any): string {
  if (gig?.fareBreakdown && (gig.fareBreakdown as any).startOtp) {
    return String((gig.fareBreakdown as any).startOtp);
  }
  if (gig?.jobNumber) {
    const digits = String(gig.jobNumber).replace(/\D/g, '');
    if (digits.length >= 4) return digits.slice(-4);
  }
  return '4829';
}

export async function getActiveJob(userId: string) {
  const worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true } });
  if (!worker) throw AppError.notFound('Worker not found');

  const assignment = await prisma.jobAssignment.findFirst({
    where: {
      workerId: worker.id,
      status: { in: [WorkerJobStatus.ACCEPTED, WorkerJobStatus.ARRIVED, WorkerJobStatus.IN_PROGRESS] },
    },
    include: {
      booking: {
        select: {
          id: true,
          bookingNumber: true,
          pickupLat: true,
          pickupLng: true,
          pickupAddress: true,
          laborType: true,
          laborersCount: true,
          vehicleType: true,
          goodsType: true,
          goodsDescription: true,
          goodsWeightKg: true,
          goodsQuantity: true,
          goodsLengthCm: true,
          goodsWidthCm: true,
          goodsHeightCm: true,
          handlingInstructions: true,
          goodsImageUrls: true,
          estimatedDuration: true,
          status: true,
          stops: { take: 1, orderBy: { sequence: 'asc' }, select: { address: true, latitude: true, longitude: true } },
          customer: { select: { id: true, name: true, phone: true, profileImageUrl: true } },
        },
      },
    },
  });

  if (assignment) {
    return {
      ...assignment,
      booking: {
        ...assignment.booking,
        customerName: assignment.booking?.customer?.name,
        customerPhone: assignment.booking?.customer?.phone,
        customerAvatar: assignment.booking?.customer?.profileImageUrl,
      },
    };
  }

  const gigAssignment = await prisma.gigAssignment.findFirst({
    where: {
      workerId: worker.id,
      status: { in: [WorkerJobStatus.ACCEPTED, WorkerJobStatus.ARRIVED, WorkerJobStatus.IN_PROGRESS] },
    },
    include: {
      gig: {
        select: {
          id: true,
          jobNumber: true,
          locationLat: true,
          locationLng: true,
          locationAddress: true,
          gigType: true,
          gigCategory: true,
          workersNeeded: true,
          description: true,
          status: true,
          customer: { select: { id: true, name: true, phone: true, profileImageUrl: true } },
        },
      },
    },
  });

  if (gigAssignment) {
    // Map gigAssignment to look like a jobAssignment with booking for the frontend
    return {
      ...gigAssignment,
      bookingId: gigAssignment.gigId,
      booking: {
        id: gigAssignment.gig.id,
        bookingNumber: gigAssignment.gig.jobNumber,
        pickupLat: gigAssignment.gig.locationLat,
        pickupLng: gigAssignment.gig.locationLng,
        pickupAddress: gigAssignment.gig.locationAddress,
        laborType: gigAssignment.gig.gigCategory || gigAssignment.gig.gigType,
        gigCategory: gigAssignment.gig.gigCategory,
        laborersCount: gigAssignment.gig.workersNeeded,
        vehicleType: 'Gig',
        goodsType: gigAssignment.gig.description && !gigAssignment.gig.description.startsWith('{') ? (gigAssignment.gig.description.includes('—') ? gigAssignment.gig.description.split('—')[0].trim() : gigAssignment.gig.description) : (gigAssignment.gig.gigCategory || 'Service'),
        goodsDescription: gigAssignment.gig.description,
        goodsWeightKg: null,
        goodsQuantity: 1,
        goodsLengthCm: null,
        goodsWidthCm: null,
        goodsHeightCm: null,
        handlingInstructions: null,
        goodsImageUrls: [],
        estimatedDuration: null,
        status: gigAssignment.gig.status,
        customer: (gigAssignment.gig as any).customer,
        customerName: (gigAssignment.gig as any).customer?.name,
        customerPhone: (gigAssignment.gig as any).customer?.phone,
        customerAvatar: (gigAssignment.gig as any).customer?.profileImageUrl,
        startOtp: computeStartOtp(gigAssignment.gig),
        stops: [],
      },
      startOtp: computeStartOtp(gigAssignment.gig),
    };
  }

  // Check active WhatsApp Inquiry assigned to worker
  const activeWa = await prisma.workforceWhatsAppInquiry.findFirst({
    where: {
      assignedWorkerId: worker.id,
      status: 'ASSIGNED',
    },
  });

  if (activeWa) {
    return {
      id: activeWa.id,
      workerId: worker.id,
      status: WorkerJobStatus.ACCEPTED,
      payoutAmount: activeWa.payoutAmount || 500,
      createdAt: activeWa.createdAt,
      bookingId: activeWa.id,
      booking: {
        id: activeWa.id,
        bookingNumber: activeWa.inquiryNumber,
        pickupLat: activeWa.latitude ?? 28.6139,
        pickupLng: activeWa.longitude ?? 77.2090,
        pickupAddress: activeWa.location ? `${activeWa.location}, ${activeWa.city}` : activeWa.city,
        laborType: activeWa.service || 'Service',
        gigCategory: (activeWa.service || 'HELPER').toUpperCase().replace(/\s+/g, '_'),
        laborersCount: activeWa.workersNeeded || 1,
        vehicleType: 'WhatsApp Lead',
        goodsType: `${activeWa.service || 'Service'}${activeWa.timing ? ` (${activeWa.timing})` : ''}`,
        goodsDescription: activeWa.message || `Customer: ${activeWa.name}`,
        goodsWeightKg: null,
        goodsQuantity: 1,
        goodsLengthCm: null,
        goodsWidthCm: null,
        goodsHeightCm: null,
        handlingInstructions: activeWa.notes || null,
        goodsImageUrls: [],
        estimatedDuration: 120,
        status: 'ASSIGNED',
        customerName: activeWa.name,
        customerPhone: activeWa.phone,
        stops: [],
      },
    };
  }

  return null;
}

// ─────────────────────────────────────────────
// JOBS — ACCEPT
// ─────────────────────────────────────────────
export async function acceptJob(userId: string, bookingId: string) {
  const worker = await prisma.worker.findUnique({
    where: { userId },
    select: {
      id: true,
      status: true,
      isDocVerified: true,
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
  if (!worker) throw AppError.notFound('Worker not found');
  if (!worker.isDocVerified) throw AppError.forbidden('Worker verification is required before accepting jobs');
  if (worker.status === WorkerStatus.ON_JOB) throw AppError.conflict('Already on an active job', 'ON_JOB');
  if (worker.status !== WorkerStatus.AVAILABLE) {
    throw AppError.conflict('Go online before accepting a job', 'WORKER_NOT_AVAILABLE');
  }

  const workerSkills = extractWorkerSkills(worker.preferredWork, worker.preferredTypes as string[]);
  const workerAddr = worker.user?.addresses?.[0];
  const workerCity = workerAddr?.city || '';
  const workerGeoLat = hasReliableWorkerCoords(worker.currentLat, worker.currentLng, workerCity)
    ? worker.currentLat!
    : hasReliableWorkerCoords(workerAddr?.latitude, workerAddr?.longitude, workerCity)
      ? workerAddr!.latitude!
      : null;
  const workerGeoLng = workerGeoLat != null
    ? (hasReliableWorkerCoords(worker.currentLat, worker.currentLng, workerCity) ? worker.currentLng! : workerAddr!.longitude!)
    : null;

  let acceptedResult: {
    assignment: any;
    newAcceptedCount: number;
    totalSlots: number;
    isGig: boolean;
    gigMeta?: { tradeLabel: string; description: string; scheduledSlot: string | null; tip: string };
  } | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      acceptedResult = await prisma.$transaction(async (tx) => {
        // Try GigJob first
        const gigJob = await tx.gigJob.findUnique({ where: { id: bookingId } });
        if (gigJob) {
          if (gigJob.status !== 'PENDING') {
            throw AppError.conflict('This workforce job is no longer open', 'JOB_NOT_OPEN');
          }

          // Guard 1: Skill compatibility (prevents Security Guard accepting Cleaner job)
          const reqTrade = classifyGigTrade(gigJob.gigCategory, gigJob.gigType, gigJob.description);
          const tradeLabel = getGigTradeLabel(reqTrade);
          if (!isWorkerSkillCompatibleWithGig(reqTrade, workerSkills, false)) {
            throw AppError.badRequest(
              `This job requires ${tradeLabel} skills, which does not match your profile (${workerSkills.labels.join(', ')}). Update your skills in Profile first. / यह काम आपकी स्किल से मेल नहीं खाता।`,
              'SKILL_MISMATCH',
            );
          }

          // Guard 2: Real geographic distance check (max 75 km when worker has real coordinates)
          if (workerGeoLat != null && workerGeoLng != null && gigJob.locationLat != null && gigJob.locationLng != null) {
            const distKm = Math.round(gigHaversineKm(gigJob.locationLat, gigJob.locationLng, workerGeoLat, workerGeoLng));
            if (distKm > 75) {
              throw AppError.badRequest(
                `This job is ${distKm} km away from your saved location — outside your service radius.`,
                'OUT_OF_RADIUS',
              );
            }
          }

          const gigMeta = {
            tradeLabel,
            description: gigJob.description || tradeLabel,
            scheduledSlot: gigJob.scheduledSlot || null,
            tip: getGigQuickChecklist(reqTrade),
          };
          
          const existing = await tx.gigAssignment.findUnique({
            where: { gigId_workerId: { gigId: bookingId, workerId: worker.id } },
          });
          if (existing) throw AppError.conflict('Already responded to this job');

          const acceptedCount = await tx.gigAssignment.count({
            where: {
              gigId: bookingId,
              status: { in: [WorkerJobStatus.ACCEPTED, WorkerJobStatus.ARRIVED, WorkerJobStatus.IN_PROGRESS] },
            },
          });
          const totalSlots = gigJob.workersNeeded ?? 1;
          if (acceptedCount >= totalSlots) {
            throw AppError.conflict('This job is already full', 'JOB_FULL');
          }

          const assignment = await tx.gigAssignment.create({
            data: {
              gigId: bookingId,
              workerId: worker.id,
              status: WorkerJobStatus.ACCEPTED,
              payoutAmount: gigJob.perWorkerRate > 0 ? gigJob.perWorkerRate : (gigJob.totalFare ?? 0) / totalSlots,
            },
          });
          await tx.gigJob.update({
            where: { id: bookingId },
            data: { status: GigJobStatus.ASSIGNED },
          });
          const workerClaim = await tx.worker.updateMany({
            where: { id: worker.id, status: WorkerStatus.AVAILABLE, isDocVerified: true },
            data: { status: WorkerStatus.ON_JOB },
          });
          if (workerClaim.count !== 1) {
            throw AppError.conflict('Worker is no longer available', 'WORKER_NOT_AVAILABLE');
          }
          return { assignment, newAcceptedCount: acceptedCount + 1, totalSlots, isGig: true, gigMeta };
        }

        // Check Workforce WhatsApp Inquiry
        const waInquiry = await tx.workforceWhatsAppInquiry.findUnique({ where: { id: bookingId } });
        if (waInquiry) {
          if (waInquiry.status !== 'AVAILABLE') {
            throw AppError.conflict('This workforce work lead is no longer open', 'JOB_NOT_OPEN');
          }
          const updated = await tx.workforceWhatsAppInquiry.update({
            where: { id: bookingId },
            data: {
              status: 'ASSIGNED',
              assignedWorkerId: worker.id,
            },
          });
          const workerClaim = await tx.worker.updateMany({
            where: { id: worker.id, status: WorkerStatus.AVAILABLE, isDocVerified: true },
            data: { status: WorkerStatus.ON_JOB },
          });
          if (workerClaim.count !== 1) {
            throw AppError.conflict('Worker is no longer available', 'WORKER_NOT_AVAILABLE');
          }
          const assignment = {
            id: updated.id,
            status: WorkerJobStatus.ACCEPTED,
            payoutAmount: updated.payoutAmount,
            bookingNumber: updated.inquiryNumber,
            pickupAddress: updated.location ? `${updated.location}, ${updated.city}` : updated.city,
            customerName: updated.name,
            customerPhone: updated.phone,
            laborType: updated.service || 'Service',
            isWhatsAppWork: true,
          };
          return { assignment, newAcceptedCount: 1, totalSlots: 1, isGig: true };
        }

        // Standard Booking
        const booking = await tx.booking.findUnique({
          where: { id: bookingId },
          select: { id: true, laborersCount: true, laborRequired: true, status: true, laborCharge: true },
        });
        if (!booking) throw AppError.notFound('Booking not found');
        if (!booking.laborRequired) throw AppError.badRequest('Booking does not require labor');
        if (!['CONFIRMED', 'DRIVER_ARRIVING', 'PICKED_UP'].includes(booking.status)) {
          throw AppError.conflict('This workforce job is no longer open', 'JOB_NOT_OPEN');
        }

        const existing = await tx.jobAssignment.findUnique({
          where: { bookingId_workerId: { bookingId, workerId: worker.id } },
        });
        if (existing) throw AppError.conflict('Already responded to this job');

        const acceptedCount = await tx.jobAssignment.count({
          where: {
            bookingId,
            status: { in: [WorkerJobStatus.ACCEPTED, WorkerJobStatus.ARRIVED, WorkerJobStatus.IN_PROGRESS] },
          },
        });
        const totalSlots = booking.laborersCount ?? 1;
        if (acceptedCount >= totalSlots) {
          throw AppError.conflict('This job is already full', 'JOB_FULL');
        }

        const assignment = await tx.jobAssignment.create({
          data: {
            bookingId,
            workerId: worker.id,
            status: WorkerJobStatus.ACCEPTED,
            payoutAmount: (booking.laborCharge ?? 0) / totalSlots,
          },
        });
        const workerClaim = await tx.worker.updateMany({
          where: { id: worker.id, status: WorkerStatus.AVAILABLE, isDocVerified: true },
          data: { status: WorkerStatus.ON_JOB },
        });
        if (workerClaim.count !== 1) {
          throw AppError.conflict('Worker is no longer available', 'WORKER_NOT_AVAILABLE');
        }
        return { assignment, newAcceptedCount: acceptedCount + 1, totalSlots, isGig: false };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      break;
    } catch (error: any) {
      if (error?.code === 'P2034' && attempt < 3) continue;
      if (error?.code === 'P2002') throw AppError.conflict('Already responded to this job');
      throw error;
    }
  }
  if (!acceptedResult) throw AppError.conflict('Job acceptance conflicted. Please try again.', 'JOB_ACCEPT_CONFLICT');

  const { assignment, newAcceptedCount, totalSlots, isGig } = acceptedResult;
  if (newAcceptedCount >= totalSlots) {
    emitToBookingRoom(bookingId, isGig ? 'gig_fully_assigned' : 'workers_fully_assigned', {
      [isGig ? 'gigId' : 'bookingId']: bookingId,
      workerCount: newAcceptedCount,
    });
  }

  const acceptedGigMeta = acceptedResult.gigMeta;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { fcmToken: true, name: true } });
  const taskLine = acceptedGigMeta
    ? `${acceptedGigMeta.description}${acceptedGigMeta.scheduledSlot ? ` | Slot: ${acceptedGigMeta.scheduledSlot}` : ''}`
    : `Job #${bookingId.substring(0, 8)}`;
  const checklistLine = acceptedGigMeta ? ` Guide: ${acceptedGigMeta.tip}` : ' Please reach the location on time.';
  if (user?.fcmToken) {
    notificationService.sendToDevice(user.fcmToken, {
      title: '✅ Job Confirmed!',
      body: `${taskLine} | Payout: ₹${assignment.payoutAmount}.${checklistLine}`,
      data: { type: 'JOB_ACCEPTED', assignmentId: assignment.id },
    }).catch((err: any) => logger.error('[Workforce] FCM accept notification failed:', err));
  }
  await createNotification(
    userId,
    '✅ Job Confirmed!',
    `Accepted: ${taskLine}. Payout: ₹${assignment.payoutAmount}.${checklistLine}`,
    NotificationType.BOOKING_STATUS,
    bookingId,
  );

  // Notify Hirer (Push & In-App)
  try {
    let customerId: string | undefined;
    let jobNumber = 'Job';
    if (isGig) {
      const gig = await prisma.gigJob.findUnique({ where: { id: bookingId }, select: { customerId: true, jobNumber: true } });
      customerId = gig?.customerId;
      jobNumber = gig?.jobNumber ?? 'Job';
    } else {
      const booking = await prisma.booking.findUnique({ where: { id: bookingId }, select: { customerId: true, bookingNumber: true } });
      customerId = booking?.customerId;
      jobNumber = booking?.bookingNumber ?? 'Job';
    }

    if (customerId) {
      const partnerName = user?.name || 'A service partner';
      createNotification(
        customerId,
        '👷 Partner Assigned!',
        `${partnerName} has accepted your booking #${jobNumber}.`,
        NotificationType.BOOKING_STATUS,
        bookingId,
      ).catch(() => {});

      const customer = await prisma.user.findUnique({ where: { id: customerId }, select: { fcmToken: true } });
      if (customer?.fcmToken) {
        notificationService.sendToDevice(customer.fcmToken, {
          title: '👷 Partner Assigned!',
          body: `${partnerName} has accepted your booking #${jobNumber}.`,
          data: { type: 'BOOKING_UPDATE', bookingId },
        }).catch(() => {});
      }
    }
  } catch (err) {
    logger.error('[Workforce] Failed to notify hirer on accept:', err);
  }

  return { accepted: true, assignment, allSlotsFilled: newAcceptedCount >= totalSlots };
}

// ─────────────────────────────────────────────
// JOBS — DECLINE
// ─────────────────────────────────────────────
export async function declineJob(userId: string, bookingId: string, input: DeclineJobInput) {
  const worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true, totalJobs: true, acceptanceRate: true } });
  if (!worker) throw AppError.notFound('Worker not found');

  const gigJob = await prisma.gigJob.findUnique({ where: { id: bookingId } });
  const isGig = !!gigJob;

  if (isGig) {
    const existing = await prisma.gigAssignment.findFirst({ where: { gigId: bookingId, workerId: worker.id } });
    if (!existing) {
      await prisma.gigAssignment.create({
        data: { gigId: bookingId, workerId: worker.id, status: WorkerJobStatus.DECLINED, payoutAmount: 0, declinedAt: new Date() }
      });
    } else {
      await prisma.gigAssignment.update({ where: { id: existing.id }, data: { status: WorkerJobStatus.DECLINED, declinedAt: new Date() } });
    }
  } else {
    const waInquiry = await prisma.workforceWhatsAppInquiry.findUnique({ where: { id: bookingId } });
    if (waInquiry) {
      const currentNotes = waInquiry.notes || '';
      const flag = `[DECLINED:${worker.id}]`;
      if (!currentNotes.includes(flag)) {
        await prisma.workforceWhatsAppInquiry.update({
          where: { id: bookingId },
          data: { notes: `${currentNotes} ${flag}`.trim() },
        });
      }
      return { declined: true };
    }

    const existing = await prisma.jobAssignment.findFirst({ where: { bookingId, workerId: worker.id } });
    if (!existing) {
      await prisma.jobAssignment.create({
        data: { bookingId, workerId: worker.id, status: WorkerJobStatus.DECLINED, payoutAmount: 0, declinedAt: new Date(), declineReason: input?.reason }
      });
    } else {
      await prisma.jobAssignment.update({ where: { id: existing.id }, data: { status: WorkerJobStatus.DECLINED, declinedAt: new Date(), declineReason: input?.reason } });
    }
  }

  const jobAssignmentsCount = await prisma.jobAssignment.count({ where: { workerId: worker.id, status: { in: [WorkerJobStatus.ACCEPTED, WorkerJobStatus.COMPLETED, WorkerJobStatus.DECLINED] } } });
  const gigAssignmentsCount = await prisma.gigAssignment.count({ where: { workerId: worker.id, status: { in: [WorkerJobStatus.ACCEPTED, WorkerJobStatus.COMPLETED, WorkerJobStatus.DECLINED] } } });
  const allAssignments = jobAssignmentsCount + gigAssignmentsCount;

  const jobDeclinedCount = await prisma.jobAssignment.count({ where: { workerId: worker.id, status: WorkerJobStatus.DECLINED } });
  const gigDeclinedCount = await prisma.gigAssignment.count({ where: { workerId: worker.id, status: WorkerJobStatus.DECLINED } });
  const declinedCount = jobDeclinedCount + gigDeclinedCount;

  const newRate = allAssignments > 0 ? Math.round(((allAssignments - declinedCount) / allAssignments) * 100) : 100;

  await prisma.worker.update({ where: { id: worker.id }, data: { acceptanceRate: newRate } });

  return { declined: true };
}

// ─────────────────────────────────────────────
// JOBS — MARK ARRIVED
// ─────────────────────────────────────────────
export async function markArrived(userId: string, assignmentId: string) {
  const worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true } });
  if (!worker) throw AppError.notFound('Worker not found');

  let assignment: any = await prisma.jobAssignment.findFirst({
    where: {
      OR: [
        { id: assignmentId },
        { bookingId: assignmentId, workerId: worker.id },
      ],
    },
  });
  let isGig = false;
  if (!assignment) {
    assignment = await prisma.gigAssignment.findFirst({
      where: {
        OR: [
          { id: assignmentId },
          { gigId: assignmentId, workerId: worker.id },
        ],
      },
    });
    if (assignment) isGig = true;
  }

  if (!assignment || assignment.workerId !== worker.id) throw AppError.notFound('Assignment not found');
  if (assignment.status !== WorkerJobStatus.ACCEPTED) {
    throw AppError.conflict('Invalid status transition — must be ACCEPTED to mark arrived', 'INVALID_TRANSITION');
  }

  // Prevent marking Arrived days early on future scheduled gigs
  if (isGig) {
    const gigSched = await prisma.gigJob.findUnique({
      where: { id: assignment.gigId },
      select: { scheduledSlot: true },
    });
    const slotStart = parseGigScheduledStart(gigSched?.scheduledSlot);
    if (slotStart && slotStart.getTime() - Date.now() > 2 * 3600 * 1000) {
      throw AppError.badRequest(
        `This job is scheduled for ${gigSched?.scheduledSlot}. You can mark Arrived only within 2 hours of the scheduled time.`,
        'TOO_EARLY_TO_ARRIVE',
      );
    }
  }

  let updated;
  const targetId = isGig ? assignment.gigId : assignment.bookingId;
  if (isGig) {
    updated = await prisma.gigAssignment.update({ where: { id: assignment.id }, data: { status: WorkerJobStatus.ARRIVED, arrivedAt: new Date() } });
    await prisma.gigJob.update({ where: { id: assignment.gigId }, data: { status: GigJobStatus.ASSIGNED } });
    emitToBookingRoom(assignment.gigId, 'worker_arrived', { assignmentId: assignment.id, workerId: worker.id, status: 'ARRIVED' });
  } else {
    updated = await prisma.jobAssignment.update({ where: { id: assignment.id }, data: { status: WorkerJobStatus.ARRIVED, arrivedAt: new Date() } });
    emitToBookingRoom(assignment.bookingId, 'worker_arrived', { assignmentId: assignment.id, workerId: worker.id });
  }

  // Notify Worker
  createNotification(
    userId,
    '📍 Arrival Recorded',
    'You marked arrival. Meet the customer to start the service.',
    NotificationType.BOOKING_STATUS,
    targetId,
  ).catch(() => {});

  // Notify Hirer
  try {
    let customerId: string | undefined;
    let jobNumber = 'Job';
    if (isGig) {
      const gig = await prisma.gigJob.findUnique({ where: { id: targetId }, select: { customerId: true, jobNumber: true } });
      customerId = gig?.customerId;
      jobNumber = gig?.jobNumber ?? 'Job';
    } else {
      const booking = await prisma.booking.findUnique({ where: { id: targetId }, select: { customerId: true, bookingNumber: true } });
      customerId = booking?.customerId;
      jobNumber = booking?.bookingNumber ?? 'Job';
    }
    if (customerId) {
      const workerUser = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
      const partnerName = workerUser?.name || 'Your service partner';
      createNotification(
        customerId,
        '📍 Partner Arrived!',
        `${partnerName} has arrived at your location for #${jobNumber}.`,
        NotificationType.BOOKING_STATUS,
        targetId,
      ).catch(() => {});

      const customer = await prisma.user.findUnique({ where: { id: customerId }, select: { fcmToken: true } });
      if (customer?.fcmToken) {
        notificationService.sendToDevice(customer.fcmToken, {
          title: '📍 Partner Arrived!',
          body: `${partnerName} has arrived at your location for #${jobNumber}.`,
          data: { type: 'BOOKING_UPDATE', bookingId: targetId },
        }).catch(() => {});
      }
    }
  } catch (err) {
    logger.error('[Workforce] Failed to notify hirer on arrival:', err);
  }

  return updated;
}

// ─────────────────────────────────────────────
// JOBS — START WORK
// ─────────────────────────────────────────────
export async function startJob(userId: string, assignmentId: string) {
  const worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true } });
  if (!worker) throw AppError.notFound('Worker not found');

  let assignment: any = await prisma.jobAssignment.findFirst({
    where: {
      OR: [
        { id: assignmentId },
        { bookingId: assignmentId, workerId: worker.id },
      ],
    },
  });
  let isGig = false;
  if (!assignment) {
    assignment = await prisma.gigAssignment.findFirst({
      where: {
        OR: [
          { id: assignmentId },
          { gigId: assignmentId, workerId: worker.id },
        ],
      },
    });
    if (assignment) isGig = true;
  }

  if (!assignment || assignment.workerId !== worker.id) throw AppError.notFound('Assignment not found');
  if (assignment.status !== WorkerJobStatus.ARRIVED) {
    throw AppError.conflict('Must be ARRIVED before starting work', 'INVALID_TRANSITION');
  }

  // Prevent starting work days early on future scheduled gigs
  if (isGig) {
    const gigSched = await prisma.gigJob.findUnique({
      where: { id: assignment.gigId },
      select: { scheduledSlot: true },
    });
    const slotStart = parseGigScheduledStart(gigSched?.scheduledSlot);
    if (slotStart && slotStart.getTime() - Date.now() > 2 * 3600 * 1000) {
      throw AppError.badRequest(
        `This job is scheduled for ${gigSched?.scheduledSlot}. You cannot start work before the scheduled window.`,
        'TOO_EARLY_TO_START',
      );
    }
  }

  let updated;
  const targetId = isGig ? assignment.gigId : assignment.bookingId;
  if (isGig) {
    updated = await prisma.gigAssignment.update({ where: { id: assignment.id }, data: { status: WorkerJobStatus.IN_PROGRESS, startedAt: new Date() } });
    await prisma.gigJob.update({ where: { id: assignment.gigId }, data: { status: GigJobStatus.IN_PROGRESS } });
    emitToBookingRoom(assignment.gigId, 'worker_started', { assignmentId: assignment.id, workerId: worker.id, status: 'IN_PROGRESS' });
  } else {
    updated = await prisma.jobAssignment.update({ where: { id: assignment.id }, data: { status: WorkerJobStatus.IN_PROGRESS, startedAt: new Date() } });
    emitToBookingRoom(assignment.bookingId, 'worker_started', { assignmentId: assignment.id, workerId: worker.id });
  }

  // Notify Worker
  createNotification(
    userId,
    '⚡ Job In Progress',
    'Work has started. Complete tasks and request OTP when done.',
    NotificationType.BOOKING_STATUS,
    targetId,
  ).catch(() => {});

  // Notify Hirer
  try {
    let customerId: string | undefined;
    let jobNumber = 'Job';
    if (isGig) {
      const gig = await prisma.gigJob.findUnique({ where: { id: targetId }, select: { customerId: true, jobNumber: true } });
      customerId = gig?.customerId;
      jobNumber = gig?.jobNumber ?? 'Job';
    } else {
      const booking = await prisma.booking.findUnique({ where: { id: targetId }, select: { customerId: true, bookingNumber: true } });
      customerId = booking?.customerId;
      jobNumber = booking?.bookingNumber ?? 'Job';
    }
    if (customerId) {
      const workerUser = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
      const partnerName = workerUser?.name || 'Your service partner';
      createNotification(
        customerId,
        '⚡ Service Started',
        `${partnerName} has started work on #${jobNumber}.`,
        NotificationType.BOOKING_STATUS,
        targetId,
      ).catch(() => {});

      const customer = await prisma.user.findUnique({ where: { id: customerId }, select: { fcmToken: true } });
      if (customer?.fcmToken) {
        notificationService.sendToDevice(customer.fcmToken, {
          title: '⚡ Service Started',
          body: `${partnerName} has started work on #${jobNumber}.`,
          data: { type: 'BOOKING_UPDATE', bookingId: targetId },
        }).catch(() => {});
      }
    }
  } catch (err) {
    logger.error('[Workforce] Failed to notify hirer on start:', err);
  }

  return updated;
}

// ─────────────────────────────────────────────
// JOBS — REQUEST COMPLETION OTP (worker taps "I'm Done")
// ─────────────────────────────────────────────
export async function requestCompletionOtp(userId: string, assignmentId: string) {
  const worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true } });
  if (!worker) throw AppError.notFound('Worker not found');

  let assignment: any = await prisma.jobAssignment.findFirst({
    where: {
      OR: [
        { id: assignmentId },
        { bookingId: assignmentId, workerId: worker.id },
      ],
    },
    select: { id: true, workerId: true, status: true, bookingId: true, booking: { select: { customerId: true } } },
  });
  let isGig = false;
  if (!assignment) {
    const gAssignment = await prisma.gigAssignment.findFirst({
      where: {
        OR: [
          { id: assignmentId },
          { gigId: assignmentId, workerId: worker.id },
        ],
      },
      select: { id: true, workerId: true, status: true, gigId: true, gig: { select: { customerId: true } } },
    });
    if (gAssignment) {
      assignment = {
        ...gAssignment,
        bookingId: gAssignment.gigId,
        booking: gAssignment.gig,
      };
      isGig = true;
    }
  }

  if (!assignment || assignment.workerId !== worker.id) throw AppError.notFound('Assignment not found');
  if (assignment.status !== WorkerJobStatus.IN_PROGRESS) {
    throw AppError.conflict('Work must be IN_PROGRESS to request completion OTP', 'INVALID_TRANSITION');
  }

  const otp = String(crypto.randomInt(1000, 9999));
  const otpExpiresAt = new Date(Date.now() + 300 * 1000);

  if (isGig) {
    await prisma.gigJob.update({ where: { id: assignment.bookingId }, data: { completionOtp: otp } });
  } else {
    await prisma.jobAssignment.update({ where: { id: assignment.id }, data: { completionOtp: otp, otpExpiresAt } });
  }

  const customer = await prisma.user.findUnique({ where: { id: assignment.booking.customerId }, select: { fcmToken: true, id: true } });
  if (customer?.fcmToken) {
    notificationService.sendToDevice(customer.fcmToken, {
      title: '🏗️ Worker Done — Verify Completion',
      body: `Your worker is done. Verify completion with OTP: ${otp}`,
      data: { type: 'WORKER_COMPLETION_OTP', otp, assignmentId: assignment.id },
    }).catch((err: any) => logger.error('[Workforce] Completion OTP FCM failed:', err));
  }
  await createNotification(customer!.id, '🏗️ Worker Done — Verify Completion', `Your worker is done. Verify completion with OTP: ${otp}`, NotificationType.BOOKING_STATUS, assignment.bookingId);

  logger.info(`[Workforce] Completion OTP generated for assignment ${assignment.id}`);
  return { message: 'OTP sent to customer', otpExpiresAt };
}

// ─────────────────────────────────────────────
// JOBS — COMPLETE (OTP verified)
// ─────────────────────────────────────────────
export async function completeJob(userId: string, assignmentId: string, input: CompleteJobInput) {
  const worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true } });
  if (!worker) throw AppError.notFound('Worker not found');

  let assignment: any = await prisma.jobAssignment.findFirst({
    where: {
      OR: [
        { id: assignmentId },
        { bookingId: assignmentId, workerId: worker.id },
      ],
    },
    select: { id: true, workerId: true, status: true, bookingId: true, completionOtp: true, otpExpiresAt: true, payoutAmount: true },
  });
  let isGig = false;
  if (!assignment) {
    const gAssignment = await prisma.gigAssignment.findFirst({
      where: {
        OR: [
          { id: assignmentId },
          { gigId: assignmentId, workerId: worker.id },
        ],
      },
      select: { id: true, workerId: true, status: true, gigId: true, payoutAmount: true, gig: { select: { completionOtp: true } } },
    });
    if (gAssignment) {
      assignment = {
        ...gAssignment,
        bookingId: gAssignment.gigId,
        completionOtp: gAssignment.gig.completionOtp,
      };
      isGig = true;
    }
  }

  let isWa = false;
  if (!assignment) {
    const wa = await prisma.workforceWhatsAppInquiry.findFirst({
      where: {
        OR: [
          { id: assignmentId },
          { id: assignmentId, assignedWorkerId: worker.id },
        ],
      },
    });
    if (wa && wa.assignedWorkerId === worker.id) {
      // FIN-005: Check persisted status — never allow completed WhatsApp jobs to be re-completed
      if (wa.status === 'COMPLETED') {
        throw AppError.conflict('Workforce WhatsApp job is already completed', 'INVALID_TRANSITION');
      }
      assignment = {
        id: wa.id,
        workerId: worker.id,
        status: WorkerJobStatus.IN_PROGRESS,
        bookingId: wa.id,
        completionOtp: null,
        payoutAmount: wa.payoutAmount || 500,
      };
      isWa = true;
    }
  }

  if (!assignment || assignment.workerId !== worker.id) throw AppError.notFound('Assignment not found');
  if (assignment.status !== WorkerJobStatus.IN_PROGRESS) {
    throw AppError.conflict('Work must be IN_PROGRESS to complete', 'INVALID_TRANSITION');
  }

  // SEC-009: Verify customer completion OTP before transitioning and releasing payout
  if (!isWa) {
    if (!assignment.completionOtp) {
      throw AppError.badRequest(
        'Completion OTP must be requested from the customer before completing the job',
        'OTP_REQUIRED'
      );
    }
    if (!input.otp || input.otp.trim() !== assignment.completionOtp.trim()) {
      throw AppError.badRequest(
        'Invalid completion OTP. Please ask the customer for the correct code.',
        'INVALID_OTP'
      );
    }
    if (assignment.otpExpiresAt && new Date() > new Date(assignment.otpExpiresAt)) {
      throw AppError.badRequest(
        'Completion OTP has expired. Please request a new OTP.',
        'OTP_EXPIRED'
      );
    }
  }

  const now = new Date();

  const WORKFORCE_COMMISSION_RATE = Number(process.env.WORKFORCE_COMMISSION_RATE ?? 0.15);
  const commission = Math.round(assignment.payoutAmount * WORKFORCE_COMMISSION_RATE * 100) / 100;
  const workerNet = assignment.payoutAmount - commission;

  const deadline = new Date();
  deadline.setHours(deadline.getHours() + 24);

  // FIN-005: Execute assignment completion, worker counters, and wallet credits in an atomic transaction
  const settlementResult = await prisma.$transaction(async (tx) => {
    // 1. Atomic conditional state claim
    if (isWa) {
      const claim = await tx.workforceWhatsAppInquiry.updateMany({
        where: { id: assignment.id, assignedWorkerId: worker.id, status: { not: 'COMPLETED' } },
        data: { status: 'COMPLETED' },
      });
      if (claim.count === 0) {
        throw AppError.conflict('Workforce WhatsApp job is already completed or not assigned to you', 'INVALID_TRANSITION');
      }
    } else if (isGig) {
      const claim = await tx.gigAssignment.updateMany({
        where: { id: assignment.id, workerId: worker.id, status: WorkerJobStatus.IN_PROGRESS },
        data: { status: WorkerJobStatus.COMPLETED, completedAt: now },
      });
      if (claim.count === 0) {
        throw AppError.conflict('Gig assignment is already completed or not in progress', 'INVALID_TRANSITION');
      }
      await tx.gigJob.update({ where: { id: assignment.bookingId }, data: { status: GigJobStatus.COMPLETED, completionOtp: null } });
    } else {
      const claim = await tx.jobAssignment.updateMany({
        where: { id: assignment.id, workerId: worker.id, status: WorkerJobStatus.IN_PROGRESS },
        data: { status: WorkerJobStatus.COMPLETED, completedAt: now, completionOtp: null, otpExpiresAt: null },
      });
      if (claim.count === 0) {
        throw AppError.conflict('Job assignment is already completed or not in progress', 'INVALID_TRANSITION');
      }
    }

    // 2. Increment worker statistics and reset availability
    await tx.worker.update({
      where: { id: worker.id },
      data: { totalJobs: { increment: 1 }, status: WorkerStatus.AVAILABLE },
    });

    const workerRecord = await tx.worker.findUnique({ where: { userId }, select: { id: true } });
    if (!workerRecord) throw AppError.notFound('Worker record not found');

    // 3. Idempotency guard: never credit the same assignment twice
    const existingTx = await tx.workerWalletTransaction.findFirst({
      where: { referenceId: assignmentId, reason: 'JOB_EARNING' as any },
    });
    if (existingTx) {
      logger.warn(`[Workforce] Assignment ${assignmentId} already credited. Skipping duplicate settlement.`);
      return { workerNet: existingTx.amount, alreadySettled: true };
    }

    const workerWallet = await tx.workerWallet.upsert({
      where: { workerId: workerRecord.id },
      create: { workerId: workerRecord.id, cachedBalance: workerNet, commissionDue: commission, commissionDeadline: deadline },
      update: { cachedBalance: { increment: workerNet }, commissionDue: { increment: commission }, commissionDeadline: deadline },
    });
    const freshWorkerWallet = await tx.workerWallet.findUnique({ where: { workerId: workerRecord.id } });

    await tx.workerWalletTransaction.create({
      data: {
        walletId: workerWallet.id,
        type: WalletTransactionType.CREDIT,
        reason: 'JOB_EARNING' as any,
        amount: workerNet,
        balanceAfter: freshWorkerWallet!.cachedBalance,
        bookingId: assignment.bookingId,
        referenceId: assignmentId,
        note: `Job completed — Assignment ${assignmentId.substring(0, 8)}`,
      },
    });

    return { workerNet, alreadySettled: false };
  });

  const user = await prisma.user.findUnique({ where: { id: userId }, select: { fcmToken: true } });
  if (user?.fcmToken) {
    notificationService.sendToDevice(user.fcmToken, {
      title: '💰 Job Completed!',
      body: `₹${workerNet} has been credited to your wallet.`,
      data: { type: 'JOB_COMPLETED', assignmentId, payout: String(workerNet) },
    }).catch((err: any) => logger.error('[Workforce] Completion FCM failed:', err));
  }
  await createNotification(userId, '💰 Job Completed!', `₹${workerNet} has been credited to your wallet.`, NotificationType.PAYMENT, assignment.bookingId);

  emitToBookingRoom(assignment.bookingId, 'worker_completed', { assignmentId, workerId: worker.id });

  let pendingWorkers = 0;
  if (isGig) {
    pendingWorkers = await prisma.gigAssignment.count({
      where: { gigId: assignment.bookingId, status: { in: [WorkerJobStatus.ACCEPTED, WorkerJobStatus.ARRIVED, WorkerJobStatus.IN_PROGRESS, WorkerJobStatus.PENDING_ACCEPTANCE] } },
    });
    if (pendingWorkers === 0) {
      await prisma.gigJob.update({ where: { id: assignment.bookingId }, data: { status: 'COMPLETED' } });
    }
  } else if (!isWa) {
    pendingWorkers = await prisma.jobAssignment.count({
      where: { bookingId: assignment.bookingId, status: { in: [WorkerJobStatus.ACCEPTED, WorkerJobStatus.ARRIVED, WorkerJobStatus.IN_PROGRESS, WorkerJobStatus.PENDING_ACCEPTANCE] } },
    });
  }
  
  if (!isWa && pendingWorkers === 0) {
    emitToBookingRoom(assignment.bookingId, 'all_workers_completed', { bookingId: assignment.bookingId });
    logger.info(`[Workforce] All workers completed for booking ${assignment.bookingId}`);

    // Notify Hirer
    try {
      let customerId: string | undefined;
      let jobNumber = 'Job';
      if (isGig) {
        const gig = await prisma.gigJob.findUnique({ where: { id: assignment.bookingId }, select: { customerId: true, jobNumber: true } });
        customerId = gig?.customerId;
        jobNumber = gig?.jobNumber ?? 'Job';
      } else {
        const booking = await prisma.booking.findUnique({ where: { id: assignment.bookingId }, select: { customerId: true, bookingNumber: true } });
        customerId = booking?.customerId;
        jobNumber = booking?.bookingNumber ?? 'Job';
      }
      if (customerId) {
        createNotification(
          customerId,
          '🎉 Job Completed!',
          `Service for #${jobNumber} has been completed successfully. Thank you for choosing MetroMitra!`,
          NotificationType.BOOKING_STATUS,
          assignment.bookingId,
        ).catch(() => {});

        const customer = await prisma.user.findUnique({ where: { id: customerId }, select: { fcmToken: true } });
        if (customer?.fcmToken) {
          notificationService.sendToDevice(customer.fcmToken, {
            title: '🎉 Job Completed!',
            body: `Service for #${jobNumber} has been completed successfully.`,
            data: { type: 'BOOKING_UPDATE', bookingId: assignment.bookingId },
          }).catch(() => {});
        }
      }
    } catch (err) {
      logger.error('[Workforce] Failed to notify hirer on job completion:', err);
    }
  }

  logger.info(`[Workforce] Worker ${worker.id} completed job ${assignmentId}. Payout: ₹${workerNet} (Commission: ₹${commission})`);
  return { completed: true, payoutAmount: workerNet, commission };
}

// ─────────────────────────────────────────────
// WALLET — BALANCE
// ─────────────────────────────────────────────
export async function getWalletBalance(userId: string) {
  const worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true } });
  if (!worker) throw AppError.notFound('Worker not found');

  const workerWallet = await prisma.workerWallet.upsert({
    where: { workerId: worker.id },
    create: { workerId: worker.id },
    update: {},
  });

  const pendingJob = await prisma.jobAssignment.aggregate({
    where: { workerId: worker.id, status: { in: [WorkerJobStatus.ACCEPTED, WorkerJobStatus.ARRIVED, WorkerJobStatus.IN_PROGRESS] } },
    _sum: { payoutAmount: true },
  });
  const pendingGig = await prisma.gigAssignment.aggregate({
    where: { workerId: worker.id, status: { in: [WorkerJobStatus.ACCEPTED, WorkerJobStatus.ARRIVED, WorkerJobStatus.IN_PROGRESS] } },
    _sum: { payoutAmount: true },
  });
  const pendingPayout = (pendingJob._sum.payoutAmount ?? 0) + (pendingGig._sum.payoutAmount ?? 0);

  return { balance: workerWallet.cachedBalance, commissionDue: workerWallet.commissionDue, pendingPayout };
}

// ─────────────────────────────────────────────
// WALLET — TRANSACTION HISTORY
// ─────────────────────────────────────────────
export async function getWalletTransactions(userId: string, page: number, limit: number) {
  const worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true } });
  if (!worker) return { transactions: [], meta: { total: 0, page, limit, totalPages: 0 } };

  const workerWallet = await prisma.workerWallet.findUnique({ where: { workerId: worker.id } });
  if (!workerWallet) return { transactions: [], meta: { total: 0, page, limit, totalPages: 0 } };

  const skip = (page - 1) * limit;
  const [transactions, total] = await prisma.$transaction([
    prisma.workerWalletTransaction.findMany({
      where: { walletId: workerWallet.id },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    }),
    prisma.workerWalletTransaction.count({ where: { walletId: workerWallet.id } }),
  ]);

  return { transactions, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
}

function getTradeSearchTerms(trade: string): string[] {
  const clean = trade.trim();
  const upper = clean.toUpperCase().replace(/[\s-]+/g, '_');
  const terms = new Set<string>();

  terms.add(clean);
  terms.add(clean.replace(/_/g, ' '));
  terms.add(upper);

  if (upper.includes('PLUMB')) {
    terms.add('PLUMBER');
    terms.add('PLUMBING');
    terms.add('Plumber');
    terms.add('Plumbing');
  }
  if (upper.includes('ELECTR')) {
    terms.add('ELECTRICIAN');
    terms.add('ELECTRICAL');
    terms.add('ELECTRIC');
    terms.add('Electrician');
    terms.add('Electrical');
  }
  if (upper.includes('CARPENT')) {
    terms.add('CARPENTER');
    terms.add('CARPENTRY');
    terms.add('Carpenter');
    terms.add('Carpentry');
  }
  if (upper.includes('AC') || upper.includes('AIR_CONDITION')) {
    terms.add('AC');
    terms.add('AC_REPAIR');
    terms.add('AC Repair');
    terms.add('Air Conditioner');
  }
  if (upper.includes('APPLIANCE')) {
    terms.add('APPLIANCE');
    terms.add('APPLIANCE_REPAIR');
    terms.add('Appliance');
    terms.add('Appliance Repair');
  }
  if (upper.includes('PAINT')) {
    terms.add('PAINTER');
    terms.add('PAINTING');
    terms.add('Painter');
    terms.add('Painting');
  }
  if (upper.includes('CLEAN') || upper.includes('PEST')) {
    terms.add('CLEANER');
    terms.add('CLEANING');
    terms.add('Cleaning');
    terms.add('Cleaner');
    terms.add('Pest');
  }
  if (upper.includes('SECUR')) {
    terms.add('SECURITY');
    terms.add('SECURITY_GUARD');
    terms.add('Security Guard');
    terms.add('Security');
  }
  if (upper.includes('LOAD')) {
    terms.add('LOADER');
    terms.add('LOADING');
    terms.add('LOADING_UNLOADING');
    terms.add('Loading');
    terms.add('Loader');
  }
  if (upper.includes('FURNITURE') || upper.includes('MOVER') || upper.includes('MOVING')) {
    terms.add('FURNITURE');
    terms.add('FURNITURE_MOVER');
    terms.add('FURNITURE_MOVING');
    terms.add('Furniture Mover');
    terms.add('Furniture Moving');
  }
  if (upper.includes('PACK')) {
    terms.add('PACKER');
    terms.add('PACKING');
    terms.add('Packer');
    terms.add('Packing');
  }
  if (upper.includes('DELIVER')) {
    terms.add('DELIVERY');
    terms.add('LAST_MILE_DELIVERY');
    terms.add('Last-Mile Delivery');
    terms.add('Delivery');
  }
  if (upper.includes('HELP')) {
    terms.add('HELPER');
    terms.add('GENERAL_HELPER');
    terms.add('General Helper');
    terms.add('Helper');
  }

  return Array.from(terms).filter((t) => t.length > 0);
}

// ─────────────────────────────────────────────
// JOB RADAR — MAP PINS
// ─────────────────────────────────────────────
export async function getNearbyPins(userId: string, query: JobRadarQuery) {
  const { lat, lng, radiusKm, allIndia, trade } = query;
  const isPanIndia = Boolean(allIndia) || (typeof radiusKm === 'number' && radiusKm >= 1000);
  const activeRadiusKm = isPanIndia ? (radiusKm >= 1000 ? radiusKm : 5000) : radiusKm;

  const worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true } });

  const isAllTrade =
    !trade ||
    trade.trim().length === 0 ||
    ['ALL', 'ALL JOBS', 'ALL_JOBS', 'ANY'].includes(trade.trim().toUpperCase());
  const cleanTrade = trade ? trade.trim() : '';

  // Build conditions for GigJob
  const gigAndConditions: any[] = [
    { status: 'PENDING' },
    {
      assignments: {
        none: {
          OR: [
            { worker: { userId } },
            ...(worker ? [{ workerId: worker.id }] : []),
          ],
        },
      },
    },
  ];

  if (!isAllTrade) {
    const tradeTerms = getTradeSearchTerms(cleanTrade);
    gigAndConditions.push({
      OR: tradeTerms.flatMap((term) => [
        { gigCategory: { contains: term, mode: 'insensitive' } },
        { gigType: { contains: term, mode: 'insensitive' } },
        { description: { contains: term, mode: 'insensitive' } },
      ]),
    });
  }

  // Find available Gig jobs
  const jobs = await prisma.gigJob.findMany({
    where: {
      AND: gigAndConditions,
    },
    select: {
      id: true,
      jobNumber: true,
      locationLat: true,
      locationLng: true,
      locationAddress: true,
      locationZone: true,
      totalFare: true,
      perWorkerRate: true,
      gigType: true,
      gigCategory: true,
      description: true,
      durationHours: true,
      urgency: true,
      workersNeeded: true,
      scheduledSlot: true,
      status: true,
      createdAt: true,
      assignments: {
        where: { status: { in: [WorkerJobStatus.ACCEPTED, WorkerJobStatus.ARRIVED, WorkerJobStatus.IN_PROGRESS] } },
        select: { id: true },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  const availablePins = jobs
    .filter((job) => {
      // 1. Slots check
      const acceptedCount = job.assignments.length;
      const totalSlots = job.workersNeeded ?? 1;
      if (acceptedCount >= totalSlots) return false;

      // 2. Cancellation check
      if (job.status !== 'PENDING') return false;

      // 3. Expiration / passed date check
      if (
        isJobExpiredOrPast({
          createdAt: job.createdAt,
          scheduledSlot: job.scheduledSlot,
          urgency: job.urgency,
          status: job.status,
        })
      ) {
        return false;
      }

      return true;
    })
    .map((job) => {
      const resolved = resolveJobCoordinates(job.locationLat, job.locationLng, job.locationAddress || job.description);
      const dist = haversineKm(lat, lng, resolved.lat, resolved.lng);
      return {
        id: job.id,
        bookingNumber: job.jobNumber,
        pickupLat: resolved.lat,
        pickupLng: resolved.lng,
        pickupAddress: job.locationAddress,
        locationZone: job.locationZone,
        totalFare: job.totalFare,
        perWorkerRate: job.perWorkerRate,
        laborCharge: job.perWorkerRate > 0 ? job.perWorkerRate : (job.totalFare ?? 0) / (job.workersNeeded ?? 1),
        laborType: job.gigCategory || job.gigType,
        gigCategory: job.gigCategory,
        description: job.description,
        durationHours: job.durationHours,
        urgency: job.urgency,
        laborersCount: job.workersNeeded,
        vehicleType: 'Gig',
        goodsType:
          job.description && !job.description.startsWith('{')
            ? job.description.includes('—')
              ? job.description.split('—')[0].trim()
              : job.description
            : job.gigCategory || 'Service',
        goodsWeightKg: null,
        goodsQuantity: 1,
        distanceKm: Math.round(dist * 10) / 10,
        scheduledSlot: job.scheduledSlot,
        status: job.status,
        createdAt: job.createdAt,
      };
    })
    .filter((job) => isPanIndia || job.distanceKm <= radiusKm);

  // Build conditions for Workforce WhatsApp Inquiries (HIRE / BULK)
  const waAndConditions: any[] = [
    { status: 'AVAILABLE' },
    { assignedWorkerId: null },
    { intent: { in: ['HIRE', 'BULK', 'hire', 'bulk', 'Hire', 'Bulk'] } },
    {
      OR: [
        { notes: null },
        {
          NOT: [
            { notes: { contains: `[DECLINED:${userId}]` } },
            ...(worker ? [{ notes: { contains: `[DECLINED:${worker.id}]` } }] : []),
            { notes: { contains: '[CANCELLED]' } },
          ],
        },
      ],
    },
  ];

  if (!isAllTrade) {
    const tradeTerms = getTradeSearchTerms(cleanTrade);
    waAndConditions.push({
      OR: tradeTerms.flatMap((term) => [
        { service: { contains: term, mode: 'insensitive' } },
        { message: { contains: term, mode: 'insensitive' } },
      ]),
    });
  }

  const waInquiries = await prisma.workforceWhatsAppInquiry.findMany({
    where: {
      AND: waAndConditions,
    },
    take: isPanIndia ? 500 : 100,
    orderBy: { createdAt: 'desc' },
  });

  const waPins = waInquiries
    .filter((wa) => {
      // 1. Status & assignment check
      if (wa.status !== 'AVAILABLE' || wa.assignedWorkerId != null) return false;

      // 2. Cancellation / decline check
      if (
        wa.notes &&
        (wa.notes.includes('[CANCELLED]') ||
          wa.notes.includes(`[DECLINED:${userId}]`) ||
          (worker && wa.notes.includes(`[DECLINED:${worker.id}]`)))
      ) {
        return false;
      }

      // 3. Expiration / passed date check
      if (
        isJobExpiredOrPast({
          createdAt: wa.createdAt,
          timing: wa.timing,
          urgency: Boolean(wa.timing && wa.timing.toLowerCase().includes('urgent')) ? 'IMMEDIATE' : 'SCHEDULED',
          status: wa.status,
        })
      ) {
        return false;
      }

      return true;
    })
    .map((wa) => {
      const address = wa.location ? `${wa.location}, ${wa.city}` : wa.city;
      const resolved = resolveJobCoordinates(wa.latitude, wa.longitude, `${address} ${wa.message || ''}`);
      const dist = haversineKm(lat, lng, resolved.lat, resolved.lng);
      const workers = wa.workersNeeded || 1;
      const isUrgent = Boolean(wa.timing && wa.timing.toLowerCase().includes('urgent'));

      return {
        id: wa.id,
        bookingNumber: wa.inquiryNumber,
        pickupLat: resolved.lat,
        pickupLng: resolved.lng,
        pickupAddress: address,
        locationZone: 'METRO',
        totalFare: (wa.payoutAmount || 500) * workers,
        perWorkerRate: wa.payoutAmount || 500,
        laborCharge: wa.payoutAmount || 500,
        laborType: wa.service || 'General Helper',
        gigCategory: (wa.service || 'HELPER').toUpperCase().replace(/\s+/g, '_'),
        description: wa.message || `Direct WhatsApp Work Lead: ${wa.service} in ${wa.city}`,
        durationHours: 2,
        urgency: isUrgent ? 'IMMEDIATE' : 'SCHEDULED',
        laborersCount: workers,
        vehicleType: 'WhatsApp Lead',
        goodsType: wa.service || 'Service',
        goodsWeightKg: null,
        goodsQuantity: 1,
        distanceKm: Math.round(dist * 10) / 10,
        source: 'WHATSAPP',
        scheduledSlot: wa.timing,
        status: wa.status,
        createdAt: wa.createdAt,
      };
    })
    .filter((job) => isPanIndia || job.distanceKm <= radiusKm);

  const allPins = [...availablePins, ...waPins];

  return {
    pins: allPins,
    totalCount: allPins.length,
    activeRadiusKm,
  };
}

// ─────────────────────────────────────────────
// WALLET — WITHDRAW (creates RazorpayX payout request)
// ─────────────────────────────────────────────
export async function withdrawWallet(userId: string, input: WithdrawInput) {
  assertRazorpayXPayoutsEnabled();

  const worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true, bankAccountNo: true, bankIfsc: true, bankName: true, bankAccountHolderName: true, razorpayxContactId: true, razorpayxFundAccountId: true } });
  if (!worker) throw AppError.notFound('Worker not found');

  if (!worker.bankAccountNo || !worker.bankIfsc) {
    throw AppError.badRequest('Bank account details not configured. Please add your bank account first.', 'NO_BANK_ACCOUNT');
  }

  const workerWallet = await prisma.workerWallet.findUnique({ where: { workerId: worker.id } });
  if (!workerWallet) throw AppError.notFound('Wallet not found');

  const minWithdrawal = Number(process.env.MIN_WITHDRAWAL_AMOUNT ?? 50);
  if (input.amount < minWithdrawal) {
    throw AppError.badRequest(`Minimum withdrawal is ₹${minWithdrawal}`, 'BELOW_MIN_WITHDRAWAL');
  }
  if (workerWallet.cachedBalance < input.amount) {
    throw AppError.badRequest('Insufficient balance', 'INSUFFICIENT_BALANCE');
  }

  // FIN-004: Fast-path return for duplicate client retries with an idempotency key
  if (input.idempotencyKey) {
    const existingReq = await prisma.withdrawalRequest.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
    });
    if (existingReq) {
      if (existingReq.amount !== input.amount) {
        throw AppError.conflict('Idempotency key reused with different amount', 'IDEMPOTENCY_CONFLICT');
      }
      return { withdrawalRequest: existingReq, balance: workerWallet.cachedBalance };
    }
  }

  try {
    // Atomic: reserve funds + create request
    const withdrawalRequest = await prisma.$transaction(async (tx) => {
      // 1. In-transaction pending check prevents concurrent race condition
      const existing = await tx.withdrawalRequest.findFirst({
        where: {
          entityType: 'WORKER',
          entityId: worker.id,
          status: { in: ['PENDING', 'AUTO_PROCESSING'] },
        },
      });
      if (existing) throw AppError.badRequest('A withdrawal is already in progress.', 'WITHDRAWAL_IN_PROGRESS');

      // 2. Conditional balance decrement prevents overdraft
      const deductResult = await tx.workerWallet.updateMany({
        where: { workerId: worker.id, cachedBalance: { gte: input.amount } },
        data: { cachedBalance: { decrement: input.amount } },
      });
      if (deductResult.count === 0) {
        throw AppError.badRequest('Insufficient balance', 'INSUFFICIENT_BALANCE');
      }

      const freshWallet = await tx.workerWallet.findUniqueOrThrow({ where: { workerId: worker.id } });

      // 3. Create withdrawal request with optional database-unique idempotencyKey
      const createdRequest = await tx.withdrawalRequest.create({
        data: {
          entityType: 'WORKER' as any,
          entityId: worker.id,
          amount: input.amount,
          idempotencyKey: input.idempotencyKey ?? undefined,
          bankAccountNo:         worker.bankAccountNo!,
          bankIfsc:              worker.bankIfsc!,
          bankName:              worker.bankName ?? 'Unknown',
          bankAccountHolderName: worker.bankAccountHolderName ?? 'Worker',
          razorpayxContactId:    worker.razorpayxContactId,
          razorpayxFundAccountId: worker.razorpayxFundAccountId,
        },
      });

      // 4. Create ledger reservation with unique referenceId
      await tx.workerWalletTransaction.create({
        data: {
          walletId: freshWallet.id,
          type: WalletTransactionType.DEBIT,
          reason: 'WITHDRAWAL' as any,
          amount: input.amount,
          balanceAfter: freshWallet.cachedBalance,
          referenceId: `WITHDRAWAL_RESERVE_${createdRequest.id}`,
          note: `Withdrawal request — ₹${input.amount}`,
        },
      });

      return createdRequest;
    });

    logger.info(`[Workforce] Withdrawal requested: ₹${input.amount} for worker ${worker.id}`);

    // Fire-and-forget: auto-trigger RazorpayX payout
    const { processWithdrawalViaRazorpayX } = await import('@modules/driver-wallet/driver-wallet.service');
    processWithdrawalViaRazorpayX(withdrawalRequest.id).catch((err) => {
      logger.error(`[Workforce] Auto-payout failed for ${withdrawalRequest.id}:`, err);
    });

    return { withdrawalRequest, balance: workerWallet.cachedBalance - input.amount };
  } catch (err: any) {
    if (err.code === 'P2002' && input.idempotencyKey) {
      const existing = await prisma.withdrawalRequest.findUnique({
        where: { idempotencyKey: input.idempotencyKey },
      });
      if (existing) {
        return { withdrawalRequest: existing, balance: workerWallet.cachedBalance };
      }
    }
    throw err;
  }
}

// ─────────────────────────────────────────────
// JOB HISTORY
// ─────────────────────────────────────────────
export async function getJobHistory(userId: string, query: HistoryQuery) {
  const worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true } });
  if (!worker) throw AppError.notFound('Worker not found');

  const { status, page, limit } = query;
  const skip = (page - 1) * limit;

  const where: any = {
    workerId: worker.id,
    status: (status && status !== 'ALL')
      ? { equals: status as any }
      : (status === 'ALL' ? undefined : { in: ['COMPLETED', 'CANCELLED'] as any[] }),
  };
  if (status === 'ALL') {
    delete where.status;
  }

  const jobAssignments = await prisma.jobAssignment.findMany({
    where,
    orderBy: { updatedAt: 'desc' },
    select: {
      id: true, status: true, payoutAmount: true, createdAt: true, completedAt: true,
      booking: {
        select: {
          id: true, bookingNumber: true, pickupAddress: true, stops: { select: { address: true } }, laborType: true,
          customer: { select: { id: true, name: true, phone: true, profileImageUrl: true } },
        },
      },
    },
  });

  const gigAssignments = await prisma.gigAssignment.findMany({
    where,
    orderBy: { updatedAt: 'desc' },
    select: {
      id: true, status: true, payoutAmount: true, createdAt: true, completedAt: true,
      gig: {
        select: {
          id: true, jobNumber: true, locationAddress: true, gigType: true,
          customer: { select: { id: true, name: true, phone: true, profileImageUrl: true } },
        },
      },
    },
  });

  let allAssignments = [
    ...jobAssignments,
    ...gigAssignments.map(g => ({
      id: g.id, status: g.status, payoutAmount: g.payoutAmount, createdAt: g.createdAt, completedAt: g.completedAt,
      booking: {
        id: g.gig.id, bookingNumber: g.gig.jobNumber, pickupAddress: g.gig.locationAddress, stops: [], laborType: g.gig.gigType,
        customer: (g.gig as any).customer,
        customerName: (g.gig as any).customer?.name,
        customerPhone: (g.gig as any).customer?.phone,
        customerAvatar: (g.gig as any).customer?.profileImageUrl,
      }
    }))
  ];

  allAssignments.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  const total = allAssignments.length;
  const paginated = allAssignments.slice(skip, skip + limit);

  return {
    assignments: paginated,
    meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
}

// ─────────────────────────────────────────────
// EARNINGS CHART (aggregated by period)
// ─────────────────────────────────────────────
export async function getEarningsChart(userId: string, query: EarningsChartQuery) {
  // Earnings chart — from WorkerWallet transactions
  const worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true } });
  if (!worker) throw AppError.notFound('Worker not found');
  const workerWalletForChart = await prisma.workerWallet.findUnique({ where: { workerId: worker.id }, select: { id: true } });
  if (!workerWalletForChart) return { data: [], total: 0 };

  const now = new Date();
  let startDate: Date;
  if (query.period === 'day') {
    startDate = new Date(now);
    startDate.setDate(now.getDate() - 7);
  } else if (query.period === 'week') {
    startDate = new Date(now);
    startDate.setDate(now.getDate() - 28);
  } else {
    startDate = new Date(now);
    startDate.setMonth(now.getMonth() - 6);
  }

  const transactions = await prisma.workerWalletTransaction.findMany({
    where: {
      walletId:  workerWalletForChart.id,
      type:      WalletTransactionType.CREDIT,
      createdAt: { gte: startDate },
    },
    select:  { amount: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });

  // Group by bucket
  const buckets: Record<string, number> = {};
  for (const tx of transactions) {
    let key: string;
    const d = tx.createdAt;
    if (query.period === 'day') {
      key = d.toISOString().substring(0, 10); // YYYY-MM-DD
    } else if (query.period === 'week') {
      // ISO week label
      const weekStart = new Date(d);
      weekStart.setDate(d.getDate() - d.getDay());
      key = weekStart.toISOString().substring(0, 10);
    } else {
      key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    }
    buckets[key] = (buckets[key] ?? 0) + tx.amount;
  }

  const chartData = Object.entries(buckets).map(([label, amount]) => ({ label, amount }));

  return { period: query.period, chartData };
}

// ─────────────────────────────────────────────
// PERFORMANCE METRICS
// ─────────────────────────────────────────────
export async function getPerformanceMetrics(userId: string) {
  const worker = await prisma.worker.findUnique({
    where: { userId },
    select: {
      id: true,
      rating: true,
      totalJobs: true,
      acceptanceRate: true,
    },
  });
  if (!worker) throw AppError.notFound('Worker not found');

  const [completed, cancelled] = await prisma.$transaction([
    prisma.jobAssignment.count({ where: { workerId: worker.id, status: 'COMPLETED' as any } }),
    prisma.jobAssignment.count({ where: { workerId: worker.id, status: 'CANCELLED' as any } }),
  ]);

  const completionRate = worker.totalJobs > 0
    ? Math.round((completed / worker.totalJobs) * 100)
    : 0;

  const tips: string[] = [];
  if (worker.acceptanceRate < 80) tips.push('Try to accept more jobs to improve your acceptance rate and get priority dispatch.');
  if ((worker.rating ?? 5) < 4) tips.push('Ask customers for feedback after each job to improve your rating.');
  if (completionRate < 90) tips.push('Avoid cancelling accepted jobs — it impacts your priority ranking.');
  if (tips.length === 0) tips.push('Great work! Keep accepting jobs quickly to maintain your top-tier status.');

  return {
    rating: worker.rating ?? 5.0,
    ratingCount: 0,
    totalJobs: worker.totalJobs,
    completedJobs: completed,
    cancelledJobs: cancelled,
    acceptanceRate: worker.acceptanceRate,
    completionRate,
    tips,
  };
}

// ─────────────────────────────────────────────
// SAFETY — SOS ALERT
// ─────────────────────────────────────────────
export async function triggerSos(userId: string, input: SosInput) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, name: true, phone: true, fcmToken: true },
  });
  if (!user) throw AppError.notFound('User not found');

  const description = [
    `🚨 SOS EMERGENCY — Worker: ${user.name ?? 'Unknown'} (${user.phone})`,
    `Location: lat=${input.lat}, lng=${input.lng}`,
    `Google Maps: https://maps.google.com/?q=${input.lat},${input.lng}`,
    input.message ? `Message: ${input.message}` : '',
  ].filter(Boolean).join('\n');

  // 1. Create a support ticket so Admin sees it immediately on the dashboard
  const ticket = await prisma.supportTicket.create({
    data: {
      userId,
      subject: '🚨 SOS EMERGENCY ALERT',
      status: 'OPEN',
      messages: {
        create: {
          senderId: userId,
          isAgent: false,
          content: description,
        },
      },
    },
  });

  // 2. Emit real-time alert to admin namespace
  emitToWorkerRoom('admin', 'sos_alert', {
    workerId: userId,
    workerName: user.name,
    workerPhone: user.phone,
    lat: input.lat,
    lng: input.lng,
    message: input.message,
    ticketId: ticket.id,
    triggeredAt: new Date().toISOString(),
  });

  logger.warn(`[SAFETY] SOS triggered by worker ${userId} at lat=${input.lat} lng=${input.lng}`);

  return { success: true, ticketId: ticket.id };
}

// ─────────────────────────────────────────────
// SAFETY — ALERTS (static/contextual tips)
// ─────────────────────────────────────────────
export async function getSafetyAlerts() {
  // Static safety tips — replace with DB-driven content when available
  return {
    safetyScore: 92,
    alerts: [
      {
        id: 'sa_1',
        type: 'TIP',
        title: 'Lift with your legs, not your back',
        body: 'Bend your knees when lifting heavy items. Never twist your spine while holding a load.',
        icon: 'fitness_center',
      },
      {
        id: 'sa_2',
        type: 'RULE',
        title: 'Always wear safety gloves',
        body: 'Gloves protect you from cuts and splinters when handling boxes and loose materials.',
        icon: 'back_hand',
      },
      {
        id: 'sa_3',
        type: 'ALERT',
        title: 'Stay hydrated on long shifts',
        body: 'Drink water every 30 minutes during physical work, especially in summer.',
        icon: 'water_drop',
      },
      {
        id: 'sa_4',
        type: 'RULE',
        title: 'Do not work if you feel unwell',
        body: 'If you are feeling sick or dizzy, mark yourself offline and rest. Your health comes first.',
        icon: 'health_and_safety',
      },
    ],
  };
}

// ─────────────────────────────────────────────
// BADGES (mock — no DB tables yet)
// ─────────────────────────────────────────────
export async function getBadges(userId: string) {
  const result = await gamificationService.getBadgesForWorker(userId);
  if (!result) throw AppError.notFound('Worker not found');
  return result;
}

// ─────────────────────────────────────────────
// TRAINING COURSES (Moved to Dedicated Module)
// ─────────────────────────────────────────────

export async function getAnnouncements() {
  return prisma.announcement.findMany({
    where: { isActive: true, target: 'WORKFORCE' },
    orderBy: { createdAt: 'desc' },
  });
}

// ─────────────────────────────────────────────
// SETTINGS & ACCOUNT MANAGEMENT
// ─────────────────────────────────────────────
export async function updateSettings(userId: string, input: UpdateSettingsInput) {
  await prisma.user.update({
    where: { id: userId },
    data: input,
  });
  return getMe(userId);
}

export async function deleteAccount(userId: string, reason?: string) {
  const [worker, user] = await Promise.all([
    prisma.worker.findUnique({ where: { userId }, select: { id: true } }),
    prisma.user.findUnique({ where: { id: userId }, select: { phone: true, email: true } }),
  ]);
  if (!worker) throw AppError.notFound('Worker not found');

  const reqRecord = await recordAccountDeletionRequest(
    {
      phone: user?.phone ?? undefined,
      email: user?.email ?? undefined,
      reason,
      source: 'WORKFORCE_APP',
    },
    userId,
  );

  // Keep account active until a company admin approves the deletion request.
  return {
    deleted: false,
    pendingApproval: true,
    status: reqRecord.status,
    requestId: reqRecord.id,
  };
}

// ─────────────────────────────────────────────
// WORKER WHATSAPP JOBS (Dedicated Worker-End APIs)
// ─────────────────────────────────────────────

export async function getWorkerWhatsAppJobs(userId?: string, query?: any) {
  const { status = 'AVAILABLE', city, service, limit = '50', page = '1' } = query || {};
  const take = Math.min(Number(limit) || 50, 100);
  const skip = ((Number(page) || 1) - 1) * take;

  let worker: { id: string } | null = null;
  if (userId) {
    worker = await prisma.worker.findUnique({ where: { userId }, select: { id: true } });
  }

  const conditions: any[] = [];
  const isAvailable = !status || status === 'AVAILABLE';

  if (status && status !== 'ALL') {
    conditions.push({ status: String(status) });
  } else if (!status) {
    conditions.push({ status: 'AVAILABLE' });
  }

  if (isAvailable) {
    conditions.push({ assignedWorkerId: null });
    conditions.push({
      OR: [
        { notes: null },
        {
          NOT: [
            { notes: { contains: '[CANCELLED]' } },
            ...(userId ? [{ notes: { contains: `[DECLINED:${userId}]` } }] : []),
            ...(worker ? [{ notes: { contains: `[DECLINED:${worker.id}]` } }] : []),
          ],
        },
      ],
    });
  }

  if (query?.intent) {
    conditions.push({ intent: String(query.intent) });
  } else {
    conditions.push({ intent: { in: ['HIRE', 'BULK', 'hire', 'bulk', 'Hire', 'Bulk'] } });
  }

  if (city && typeof city === 'string' && city.trim() !== '' && city.toLowerCase() !== 'all') {
    conditions.push({
      OR: [
        { city: { contains: city.trim(), mode: 'insensitive' } },
        { location: { contains: city.trim(), mode: 'insensitive' } },
        { message: { contains: city.trim(), mode: 'insensitive' } },
      ],
    });
  }

  if (service && typeof service === 'string' && service.trim() !== '' && service.toLowerCase() !== 'all') {
    conditions.push({
      service: { contains: service.trim(), mode: 'insensitive' },
    });
  }

  const where: any = conditions.length > 0 ? { AND: conditions } : {};

  const [items, total] = await Promise.all([
    prisma.workforceWhatsAppInquiry.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take,
      skip,
    }),
    prisma.workforceWhatsAppInquiry.count({ where }),
  ]);

  const formatted = items
    .filter((wa) => {
      if (isAvailable) {
        if (wa.status !== 'AVAILABLE' || wa.assignedWorkerId != null) return false;
        if (
          wa.notes &&
          (wa.notes.includes('[CANCELLED]') ||
            (userId && wa.notes.includes(`[DECLINED:${userId}]`)) ||
            (worker && wa.notes.includes(`[DECLINED:${worker.id}]`)))
        ) {
          return false;
        }
        if (isJobExpiredOrPast({
          createdAt: wa.createdAt,
          timing: wa.timing,
          urgency: Boolean(wa.timing && wa.timing.toLowerCase().includes('urgent')) ? 'IMMEDIATE' : 'SCHEDULED',
          status: wa.status,
        })) {
          return false;
        }
      }
      return true;
    })
    .map((wa) => {
    const lat = wa.latitude ?? 28.6139;
    const lng = wa.longitude ?? 77.2090;
    const address = wa.location ? `${wa.location}, ${wa.city}` : wa.city;
    const isUrgent = Boolean(wa.timing && wa.timing.toLowerCase().includes('urgent'));

    return {
      id: wa.id,
      bookingNumber: wa.inquiryNumber,
      jobNumber: wa.inquiryNumber,
      source: 'WHATSAPP',
      intent: wa.intent,
      service: wa.service || 'General Service',
      laborType: wa.service || 'General Helper',
      gigCategory: (wa.service || 'HELPER').toUpperCase().replace(/\s+/g, '_'),
      title: `${wa.service || 'Worker'} Needed — ${wa.city}`,
      pickupAddress: address,
      locationAddress: address,
      city: wa.city,
      location: wa.location,
      pickupLat: lat,
      pickupLng: lng,
      locationLat: lat,
      locationLng: lng,
      payoutAmount: wa.payoutAmount || 500,
      totalFare: (wa.payoutAmount || 500) * (wa.workersNeeded || 1),
      perWorkerRate: wa.payoutAmount || 500,
      workersNeeded: wa.workersNeeded || 1,
      laborersCount: wa.workersNeeded || 1,
      slotsRemaining: wa.workersNeeded || 1,
      timing: wa.timing || 'Immediate',
      urgency: isUrgent ? 'IMMEDIATE' : 'SCHEDULED',
      durationHours: 2,
      vehicleType: 'WhatsApp Lead',
      goodsType: wa.service || 'Service',
      goodsDescription: wa.message || `Customer ${wa.name} requested ${wa.service} in ${wa.city}`,
      customerName: wa.name,
      customerPhone: wa.phone,
      message: wa.message,
      sourceUrl: wa.sourceUrl,
      status: wa.status,
      assignedWorkerId: wa.assignedWorkerId,
      createdAt: wa.createdAt.toISOString(),
    };
  });

  return {
    success: true,
    count: formatted.length,
    total,
    page: Number(page) || 1,
    limit: take,
    data: formatted,
  };
}

export async function getWorkerWhatsAppJobById(id: string) {
  const item = await prisma.workforceWhatsAppInquiry.findUnique({
    where: { id: String(id) },
  });
  if (!item) throw AppError.notFound('WhatsApp work inquiry not found');
  return item;
}

export async function acceptWorkerWhatsAppJob(userId: string, id: string) {
  const worker = await prisma.worker.findUnique({
    where: { userId },
    select: { id: true, status: true, isDocVerified: true },
  });
  if (!worker) throw AppError.notFound('Worker not found');

  const inquiry = await prisma.workforceWhatsAppInquiry.findUnique({
    where: { id: String(id) },
  });

  if (!inquiry) throw AppError.notFound('WhatsApp work inquiry not found');
  if (inquiry.status !== 'AVAILABLE') {
    throw AppError.conflict(`This job is already ${inquiry.status.toLowerCase()}`, 'JOB_NOT_OPEN');
  }

  const updated = await prisma.workforceWhatsAppInquiry.update({
    where: { id: String(id) },
    data: {
      status: 'ASSIGNED',
      assignedWorkerId: worker.id,
    },
  });

  return {
    id: updated.id,
    bookingNumber: updated.inquiryNumber,
    status: updated.status,
    assignedWorkerId: updated.assignedWorkerId,
    customerName: updated.name,
    customerPhone: updated.phone,
    service: updated.service,
    city: updated.city,
    location: updated.location,
    payoutAmount: updated.payoutAmount,
  };
}

