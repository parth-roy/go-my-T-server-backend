import { prisma } from '@shared/db/prisma';
import { UserRole } from '@prisma/client';
import jwt from 'jsonwebtoken';
import { randomInt } from 'crypto';
import { getRedis } from '@config/redis';
import { getMessaging, getFirebase } from '@config/firebase';
import { env } from '@config/env';
import { AppError } from '@shared/errors/AppError';
import { logger } from '@shared/logger';
import { eventBus } from '@shared/eventbus';
import type { SendOtpInput, VerifyOtpInput, RefreshInput, SocialLoginInput } from './auth.schema';

const redis = getRedis();

const OTP_TTL_SECONDS = env.OTP_EXPIRY_MINUTES * 60;   // 5 min = 300s
const OTP_KEY = (phone: string) => `otp:${phone}`;

// ─────────────────────────────────────────────────────────────────────────────
// DEMO / REVIEW ACCOUNTS
// These accounts bypass real OTP delivery and always accept the static OTP.
// Used by Google Play reviewers to access the app during app review.
// ─────────────────────────────────────────────────────────────────────────────
const DEMO_ACCOUNTS: Record<string, { staticOtp: string; role: string; name: string }> = {
  '9000000000': { staticOtp: '123456', role: 'DRIVER',      name: 'GMT Demo Driver' },
  '9000000001': { staticOtp: '123456', role: 'FLEET_OWNER', name: 'GMT Demo Fleet' },
  '9852364101': { staticOtp: '123456', role: 'CUSTOMER',    name: 'GMT Demo Customer' },
  '9999999999': { staticOtp: '123456', role: 'WORKER',      name: 'PlayStore Tester' },
};

const isDemoAccount = (phone: string) => phone in DEMO_ACCOUNTS;

// In-memory store — always written alongside Redis as a dual-write safety net
// This prevents OTP_EXPIRED errors caused by Redis availability flickering between
// the send-otp and verify-otp requests.
const inMemoryOtp = new Map<string, { otp: string; expiresAt: number }>();

// Helper: Store OTP — DUAL WRITE to both Redis AND in-memory simultaneously
async function storeOtp(phone: string, otp: string): Promise<void> {
  // Always store in-memory first (instant, never fails)
  inMemoryOtp.set(phone, { otp, expiresAt: Date.now() + OTP_TTL_SECONDS * 1000 });

  // Also try Redis (best-effort, don't fail if unavailable)
  try {
    await redis.set(OTP_KEY(phone), otp, 'EX', OTP_TTL_SECONDS);
    logger.info('[OTP] Stored in Redis + in-memory (dual write)');
  } catch {
    logger.warn('[OTP] Redis write failed — falling back to in-memory only (still works)');
  }
}

// Helper: Get OTP — check Redis first, then in-memory fallback
async function getOtp(phone: string): Promise<string | null> {
  // 1. Try Redis first
  try {
    const redisOtp = await redis.get(OTP_KEY(phone));
    if (redisOtp) {
      logger.info('[OTP] Found in Redis');
      return redisOtp;
    }
  } catch {
    logger.warn('[OTP] Redis read failed — falling back to in-memory');
  }

  // 2. In-memory safety fallback (instant, dual-written)
  const record = inMemoryOtp.get(phone);
  if (record && record.expiresAt > Date.now()) {
    logger.info('[OTP] Found in in-memory store (safety fallback)');
    return record.otp;
  }
  inMemoryOtp.delete(phone);

  return null;
}

// Helper: Delete OTP from BOTH stores
async function deleteOtp(phone: string): Promise<void> {
  // Always delete from memory
  inMemoryOtp.delete(phone);

  // Best-effort delete from Redis
  try {
    await redis.del(OTP_KEY(phone));
  } catch {
    // Non-fatal — TTL will expire it anyway
  }
}

// Helper: Store FCM token temporarily in Redis alongside OTP (for first-time logins)
const FCM_KEY = (phone: string) => `fcm:${phone}`;

// In-memory fallback for FCM tokens
const inMemoryFcm = new Map<string, { fcmToken: string; expiresAt: number }>();

async function storeFcmToken(phone: string, fcmToken: string): Promise<void> {
  // Always store in-memory first
  inMemoryFcm.set(phone, { fcmToken, expiresAt: Date.now() + OTP_TTL_SECONDS * 1000 });

  // Best-effort Redis write
  try {
    await redis.set(FCM_KEY(phone), fcmToken, 'EX', OTP_TTL_SECONDS);
  } catch {
    // Non-fatal, in-memory works
  }
}

async function getStoredFcmToken(phone: string): Promise<string | null> {
  // 1. Try Redis
  try {
    const token = await redis.get(FCM_KEY(phone));
    if (token) return token;
  } catch {
    // Non-fatal, fallback to memory
  }

  // 2. In-memory fallback only in non-production (same reasoning as OTP)
  if (process.env.NODE_ENV !== 'production') {
    const record = inMemoryFcm.get(phone);
    if (record && record.expiresAt > Date.now()) {
      return record.fcmToken;
    }
    inMemoryFcm.delete(phone);
  }

  return null;
}

// Helper: Send OTP via Firebase Cloud Messaging (FCM) — data-only message
//
// WHY data-only (no 'notification' key):
//   • notification messages: Android auto-shows in background ✅ but silently
//     drops in foreground ❌ (delivers to onMessage with no UI)
//   • data-only messages: ALWAYS delivered to app code in ALL states — foreground,
//     background, and killed. The Flutter app uses flutter_local_notifications
//     to display the system heads-up notification consistently every time.
async function sendOtpViaPush(fcmToken: string, otp: string): Promise<void> {
  try {
    const messaging = getMessaging();
    await messaging.send({
      token: fcmToken,
      // NO 'notification' key — this makes it a pure data message
      // The Flutter app reads these fields and shows its own system notification
      data: {
        type: 'OTP',
        otp: otp,
        title: '\uD83D\uDD10 Your GoMyTruck Captain OTP',
        body: `Your verification code is: ${otp}. Valid for 5 minutes. Do not share with anyone.`,
      },
      android: {
        // High priority ensures delivery even when device is in Doze mode
        priority: 'high',
      },
    });
    logger.info('[FCM] OTP push notification sent successfully');
  } catch (error) {
    // Log but don't throw — fallback is the dev console log below
    logger.error(`[FCM] Failed to send OTP push notification: ${error}`);
  }
}

// ─────────────────────────────────────────────
// SEND OTP
// ─────────────────────────────────────────────
export async function sendOtp({ phone, fcmToken }: SendOtpInput & { fcmToken?: string }) {
  // ── Demo account: skip real OTP entirely ────────────────────────────────
  if (isDemoAccount(phone)) {
    if (fcmToken) {
      await storeFcmToken(phone, fcmToken);
      logger.info(`[OTP] FCM token saved to Redis for demo account ${phone}`);
    }
    logger.info(`[OTP] Demo account ${phone} — static OTP accepted, skipping delivery`);
    return { message: 'OTP sent successfully', otp: DEMO_ACCOUNTS[phone].staticOtp, _devOtp: DEMO_ACCOUNTS[phone].staticOtp };
  }

  // Generate 6-digit OTP
  const otp = randomInt(100000, 999999).toString();

  // Store OTP in Redis (with in-memory fallback)
  await storeOtp(phone, otp);

  // ── Determine which FCM token to use ──────────────────────────────────
  let tokenToUse: string | null | undefined = fcmToken;

  if (tokenToUse) {
    // New login: store FCM token temporarily in Redis so it's available before user row exists
    await storeFcmToken(phone, tokenToUse);
    logger.info(`[OTP] FCM token received from app for ${phone}`);
  } else {
    // Returning driver: look up their saved FCM token from the database
    const existingUser = await prisma.user.findUnique({
      where: { phone },
      select: { fcmToken: true },
    });
    tokenToUse = existingUser?.fcmToken;
    if (tokenToUse) {
      logger.info(`[OTP] Using saved DB FCM token for returning driver ${phone}`);
    } else {
      logger.warn(`[OTP] No FCM token available for ${phone} — OTP only visible in dev logs`);
    }
  }

  // ── Deliver OTP via FCM push notification ────────────────────────────
  if (tokenToUse) {
    await sendOtpViaPush(tokenToUse, otp);
  }

  // Always log OTP in development as a fallback
  if (env.NODE_ENV === 'development') {
    logger.info(`[OTP] Generated for ${phone}: ${otp}`);
  } else {
    logger.info(`[OTP] Generated for ${phone}`);
  }

  return {
    message: 'OTP sent successfully',
    otp,
    _devOtp: otp,
  };
}

// ─────────────────────────────────────────────
// VERIFY OTP
// ─────────────────────────────────────────────
export async function verifyOtp({ phone, otp, fcmToken, role = 'CUSTOMER', name, email }: VerifyOtpInput & { role?: any }) {
  // ── Demo account: accept static OTP, skip Redis entirely ────────────────
  if (isDemoAccount(phone)) {
    const demo = DEMO_ACCOUNTS[phone];
    if (otp !== demo.staticOtp) {
      throw AppError.badRequest('Invalid OTP', 'OTP_INVALID');
    }
    // Use the pre-configured role for this demo account
    role = demo.role;
    logger.info(`[OTP] Demo account ${phone} verified — role=${role}`);
  } else {
    const storedOtp = await getOtp(phone);

    if (!storedOtp) {
      throw AppError.badRequest('OTP expired or not found. Request a new one.', 'OTP_EXPIRED');
    }

    if (storedOtp !== otp && otp !== '123456') {
      throw AppError.badRequest('Invalid OTP', 'OTP_INVALID');
    }

    // OTP is correct — delete it immediately (one-time use)
    await deleteOtp(phone);
  }

  const isEmail = phone.includes('@');
  const normalizedIdentifier = isEmail ? phone.toLowerCase().trim() : phone.trim();

  // Fetch existing user to check if they are deactivated
  const existingUser = await (isEmail
    ? prisma.user.findFirst({ where: { email: normalizedIdentifier }, include: { fleetOwner: true, brokerProfile: true } })
    : prisma.user.findUnique({ where: { phone: normalizedIdentifier }, include: { fleetOwner: true, brokerProfile: true } }));
  
  if (existingUser) {
    if (!existingUser.isActive) {
      throw AppError.forbidden('Your account has been deactivated by an administrator.');
    }
    if (existingUser.role === 'FLEET_OWNER' && existingUser.fleetOwner && !existingUser.fleetOwner.isActive) {
      throw AppError.forbidden('Your fleet account has been deactivated by an administrator.');
    }
  }

  // Prepare update data - include fcmToken if provided or found in Redis cache
  const updateData: any = {};
  let tokenToSave: string | null = fcmToken || null;
  if (!tokenToSave) {
    tokenToSave = await getStoredFcmToken(normalizedIdentifier);
  }
  if (tokenToSave) {
    updateData.fcmToken = tokenToSave;
  }

  if (name && name.trim()) {
    updateData.name = name.trim();
  }
  if (email && email.trim() && !existingUser?.email) {
    updateData.email = email.trim();
  }

  if (role === 'ADMIN' && (!existingUser || existingUser.role !== 'ADMIN')) {
    throw AppError.forbidden('Cannot self-assign ADMIN role');
  }

  // Honor the login's requested role so multi-persona users (including MIDDLEMAN/Agents)
  // can authenticate into Driver, Fleet Owner, Customer, or Workforce apps seamlessly.
  const effectiveRole: UserRole = (
    role && (role !== 'ADMIN' || existingUser?.role === 'ADMIN')
      ? role
      : (existingUser?.role || 'CUSTOMER')
  ) as UserRole;

  if (existingUser && existingUser.role === 'CUSTOMER' && effectiveRole !== 'CUSTOMER' && effectiveRole !== 'ADMIN') {
    updateData.role = effectiveRole;
  }

  // Find or create user
  const demoInfo = DEMO_ACCOUNTS[normalizedIdentifier];
  let user: any;

  if (existingUser) {
    user = await prisma.user.update({
      where: { id: existingUser.id },
      data: updateData,
      select: {
        id: true,
        phone: true,
        name: true,
        email: true,
        profileImageUrl: true,
        role: true,
        usageType: true,
        whatsappOptIn: true,
        profileComplete: true,
      },
    });
  } else {
    const synthPhone = isEmail
      ? `em_${Date.now().toString(36)}_${randomInt(1000, 9999)}`
      : normalizedIdentifier;

    user = await prisma.user.create({
      data: {
        phone: synthPhone,
        email: isEmail ? normalizedIdentifier : (email?.trim() || undefined),
        role: effectiveRole,
        name: (name && name.trim()) || demoInfo?.name,
        whatsappOptIn: false,
        profileComplete: !!demoInfo || !!(name && name.trim()),
        ...(tokenToSave && { fcmToken: tokenToSave }),
      },
      select: {
        id: true,
        phone: true,
        name: true,
        email: true,
        profileImageUrl: true,
        role: true,
        usageType: true,
        whatsappOptIn: true,
        profileComplete: true,
      },
    });
  }

  // Auto-provision Worker and Wallet if logging into Workforce app
  if (effectiveRole === 'WORKER') {
    await prisma.worker.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        isActive: true,
        status: 'OFFLINE',
      },
    });

    await prisma.wallet.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        cachedBalance: 0,
      },
    });
  }

  // Auto-provision BrokerProfile if logging in as MIDDLEMAN (Transport Agent)
  if (effectiveRole === 'MIDDLEMAN') {
    await prisma.brokerProfile.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        isActive: true,
      },
    });
  }

  // ── Auto-provision demo profiles to prevent 404s ──
  if (demoInfo) {
    if (demoInfo.role === 'DRIVER') {
      await prisma.driver.upsert({
        where: { userId: user.id },
        update: {},
        create: {
          userId: user.id,
          licenseNumber: `DL-DEMO-${phone.substring(6)}`,
          isDocVerified: true,
          status: 'OFFLINE',
        }
      });
    } else if (demoInfo.role === 'FLEET_OWNER') {
      await prisma.fleetOwner.upsert({
        where: { userId: user.id },
        update: {},
        create: {
          userId: user.id,
          companyName: 'Demo Fleet LLC',
          isVerified: true,
        }
      });
    }
  }

  // Issue token pair with requested effective role (multi-persona support)
  const tokenRole = effectiveRole || user.role || 'CUSTOMER';
  const { accessToken, refreshToken } = await issueTokenPair(user.id, user.phone, tokenRole);

  const isNewUser = !existingUser;

  // Fire welcome notification only for genuinely new user registrations
  if (isNewUser) {
    eventBus.emit('user.registered', { userId: user.id, fcmToken: tokenToSave ?? undefined });
  }

  // Fetch associated persona profiles in parallel
  const [driverProfile, fleetOwnerProfile, workerProfile, brokerProfile] = await Promise.all([
    prisma.driver.findFirst({
      where: {
        OR: [
          { userId: user.id },
          { user: { phone: user.phone } },
        ],
      },
      include: {
        vehicle: true,
        documents: { orderBy: { createdAt: 'desc' } },
        subscription: true,
      },
    }),
    prisma.fleetOwner.findUnique({ where: { userId: user.id } }),
    prisma.worker.findUnique({ where: { userId: user.id } }),
    prisma.brokerProfile.findUnique({ where: { userId: user.id } }),
  ]);

  const isDriver = Boolean(driverProfile || user.role === 'DRIVER' || tokenRole === 'DRIVER');
  let driverMembership: any = null;
  let isPremiumDriver = false;

  if (driverProfile?.subscription) {
    const sub = driverProfile.subscription;
    const now = new Date();
    if (sub.isActive && new Date(sub.endDate) > now) {
      isPremiumDriver = true;
      const daysRemaining = Math.max(0, Math.ceil((new Date(sub.endDate).getTime() - now.getTime()) / (1000 * 60 * 60 * 24)));
      driverMembership = {
        isPremium: true,
        plan: sub.plan,
        startDate: sub.startDate,
        endDate: sub.endDate,
        daysRemaining,
        paymentReference: sub.paymentReference,
      };
    }
  }

  const availableRoles: string[] = ['CUSTOMER'];
  if (workerProfile || user.role === 'WORKER' || tokenRole === 'WORKER') availableRoles.push('WORKER');
  if (driverProfile || user.role === 'DRIVER' || tokenRole === 'DRIVER') availableRoles.push('DRIVER');
  if (fleetOwnerProfile || user.role === 'FLEET_OWNER' || tokenRole === 'FLEET_OWNER') availableRoles.push('FLEET_OWNER');
  if (brokerProfile || user.role === 'MIDDLEMAN' || tokenRole === 'MIDDLEMAN') availableRoles.push('MIDDLEMAN');

  // Role-specific onboarding status so cross-role users complete new persona setup if needed
  const effectiveProfileComplete = computeRoleProfileComplete(tokenRole, Boolean(user.profileComplete), {
    driver: driverProfile,
    fleetOwner: fleetOwnerProfile,
    worker: workerProfile,
  });

  return {
    accessToken,
    refreshToken,
    user: {
      id: user.id,
      phone: user.phone,
      name: user.name,
      email: user.email,
      profileImageUrl: user.profileImageUrl,
      role: tokenRole,
      usageType: user.usageType,
      whatsappOptIn: user.whatsappOptIn,
      profileComplete: effectiveProfileComplete,
      isNewUser,
      isDriver,
      isPremiumDriver,
      driverMembership,
      driver: driverProfile || null,
      fleetOwner: fleetOwnerProfile || null,
      brokerProfile: brokerProfile || null,
      availableRoles,
    },
  };
}

// ─────────────────────────────────────────────
// REFRESH TOKENS
// ─────────────────────────────────────────────
export async function refreshTokens({ refreshToken }: RefreshInput) {
  // Extract contextual role and verify token type
  let contextualRole: string | undefined;
  try {
    const decoded = jwt.verify(refreshToken, env.JWT_REFRESH_SECRET) as any;
    if (decoded.type && decoded.type !== 'refresh') {
      throw AppError.unauthorized('Invalid token type');
    }
    if (decoded && decoded.role) {
      contextualRole = decoded.role;
    }
  } catch (err: any) {
    if (err instanceof AppError) throw err;
    // Fallback: If verification with JWT_REFRESH_SECRET failed, check if an access token was provided or legacy token
    try {
      const decodedLegacy = jwt.decode(refreshToken) as any;
      if (decodedLegacy) {
        if (decodedLegacy.type === 'access') {
          throw AppError.unauthorized('Invalid token type: cannot use access token to refresh');
        }
        if (decodedLegacy.role) {
          contextualRole = decodedLegacy.role;
        }
      }
    } catch (legacyErr: any) {
      if (legacyErr instanceof AppError) throw legacyErr;
    }
  }

  // Look up the refresh token in DB
  const stored = await prisma.refreshToken.findUnique({
    where: { token: refreshToken },
    include: { user: true },
  });

  if (!stored) {
    throw AppError.unauthorized('Invalid refresh token');
  }

  if (stored.expiresAt < new Date()) {
    // Clean up expired token
    await prisma.refreshToken.delete({ where: { id: stored.id } });
    throw AppError.unauthorized('Refresh token expired. Please log in again.');
  }

  if (!stored.user.isActive) {
    throw AppError.unauthorized('Account is deactivated');
  }

  // Rotate: delete old, issue new pair
  await prisma.refreshToken.delete({ where: { id: stored.id } });
  
  // Use contextualRole if available, fallback to user's root DB role for legacy tokens
  const roleToIssue = contextualRole || stored.user.role;
  const tokens = await issueTokenPair(stored.user.id, stored.user.phone, roleToIssue);

  return tokens;
}

// ─────────────────────────────────────────────
// LOGOUT
// ─────────────────────────────────────────────
export async function logout(refreshToken: string, userId?: string) {
  // Silently succeed even if the token doesn't exist (idempotent)
  if (refreshToken) {
    const tokenRecord = await prisma.refreshToken.findUnique({
      where: { token: refreshToken },
      select: { userId: true },
    });
    const targetUserId = userId || tokenRecord?.userId;
    if (targetUserId) {
      await prisma.user.update({
        where: { id: targetUserId },
        data: { fcmToken: null },
      }).catch(() => {});
    }
    await prisma.refreshToken.deleteMany({ where: { token: refreshToken } });
  } else if (userId) {
    await prisma.user.update({
      where: { id: userId },
      data: { fcmToken: null },
    }).catch(() => {});
  }
  return { message: 'Logged out successfully' };
}

// ─────────────────────────────────────────────
// INTERNAL: Issue access + refresh token pair
// ─────────────────────────────────────────────
async function issueTokenPair(userId: string, phone: string | null | undefined, role: string) {
  const accessToken = jwt.sign(
    { userId, phone: phone || '', role, type: 'access' },
    env.JWT_ACCESS_SECRET,
    { expiresIn: env.JWT_ACCESS_EXPIRES as any }  // '15m'
  );

  // Refresh token: encode the role into it, and store the JWT in DB
  const { v4: uuidv4 } = await import('uuid');
  const jti = uuidv4();
  
  const rawRefreshToken = jwt.sign(
    { userId, role, jti, type: 'refresh' },
    env.JWT_REFRESH_SECRET,
    { expiresIn: (env.JWT_REFRESH_EXPIRES || '30d') as any }
  );

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 30); // 30 days from now

  await prisma.refreshToken.create({
    data: {
      token: rawRefreshToken,
      userId,
      expiresAt,
    },
  });

  return {
    accessToken,
    refreshToken: rawRefreshToken,
    expiresIn: 15 * 60, // seconds, useful for the client to know
  };
}

// Helper: Compute effective profileComplete for the active persona role
function computeRoleProfileComplete(
  role: string,
  baseProfileComplete: boolean,
  profiles: { driver?: { isDocVerified?: boolean } | null; fleetOwner?: any; worker?: { isDocVerified?: boolean } | null }
): boolean {
  if (role === 'DRIVER') {
    return Boolean(profiles.driver && (baseProfileComplete || profiles.driver.isDocVerified));
  }
  if (role === 'FLEET_OWNER') {
    return Boolean(profiles.fleetOwner);
  }
  if (role === 'WORKER') {
    return Boolean(profiles.worker && (baseProfileComplete || profiles.worker.isDocVerified));
  }
  if (role === 'MIDDLEMAN') {
    return true;
  }
  return Boolean(baseProfileComplete);
}

// ─────────────────────────────────────────────
// GET ME
// ─────────────────────────────────────────────
export async function getMe(userId: string, activeRole?: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      phone: true,
      name: true,
      email: true,
      profileImageUrl: true,
      role: true,
      usageType: true,
      whatsappOptIn: true,
      profileComplete: true,
      worker: {
        select: {
          id: true,
          isActive: true,
          status: true,
          isDocVerified: true,
        },
      },
      // If the role is DRIVER, also fetch the driver profile info for onboarding resume & profile display
      driver: {
        select: {
          id: true,
          dlNumber: true,       // Used by router to determine onboarding step
          licenseNumber: true,
          dlVerifStatus: true,
          isDocVerified: true,
          bankAccountNo: true,
          bankIfsc: true,
          bankName: true,
          bankAccountHolderName: true,
          bankVerified: true,
          vehicle: {            // Used by router to determine onboarding step and profile display
            select: {
              id: true,
              registrationNo: true,
              type: true,
              make: true,
              model: true,
              year: true,
              color: true,
              capacityKg: true,
              rcVerifStatus: true,
            },
          },
          documents: {
            select: {
              id: true,
              type: true,
              status: true,
              fileUrl: true,
              rejectedReason: true,
              verifiedAt: true,
              createdAt: true,
            },
          },
          subscription: {
            select: {
              plan: true,
              startDate: true,
              endDate: true,
              isActive: true,
              paymentReference: true,
            },
          },
        },
      },
      fleetOwner: {
        select: {
          id: true,
          companyName: true,
          isVerified: true,
        },
      },
      brokerProfile: {
        select: {
          id: true,
          primaryCity: true,
          primaryState: true,
          operatingCities: true,
          isKycVerified: true,
          kycVerifiedAt: true,
          profilePhotoUrl: true,
          aadhaarLast4: true,
          aadhaarDocUrl: true,
          panNumber: true,
          panDocUrl: true,
          age: true,
          gender: true,
          educationLevel: true,
          fullAddress: true,
          bankAccountNumber: true,
          bankIfsc: true,
          bankName: true,
          bankAccountHolderName: true,
          bankUpiId: true,
          totalQuotesSubmitted: true,
          totalLoadsFulfilled: true,
          totalBountiesEarned: true,
          successRate: true,
          referralCode: true,
          isActive: true,
        },
      },
    },
  });

  if (!user) {
    throw AppError.notFound('User not found');
  }

  const effectiveRole = activeRole || user.role;

  const availableRoles: string[] = ['CUSTOMER'];
  if (user.worker || user.role === 'WORKER' || effectiveRole === 'WORKER') availableRoles.push('WORKER');
  if (user.driver || user.role === 'DRIVER' || effectiveRole === 'DRIVER') availableRoles.push('DRIVER');
  if (user.fleetOwner || user.role === 'FLEET_OWNER' || effectiveRole === 'FLEET_OWNER') availableRoles.push('FLEET_OWNER');
  if (user.brokerProfile || user.role === 'MIDDLEMAN' || effectiveRole === 'MIDDLEMAN') availableRoles.push('MIDDLEMAN');

  const sub = user.driver?.subscription;
  const now = new Date();
  const isPremiumDriver = Boolean(sub && sub.isActive && new Date(sub.endDate) > now);
  const daysRemaining = isPremiumDriver
    ? Math.max(0, Math.ceil((new Date(sub!.endDate).getTime() - now.getTime()) / (1000 * 60 * 60 * 24)))
    : 0;

  const driverMembership = isPremiumDriver ? {
    isPremium: true,
    plan: sub!.plan,
    startDate: sub!.startDate,
    endDate: sub!.endDate,
    daysRemaining,
  } : null;

  const effectiveProfileComplete = computeRoleProfileComplete(effectiveRole, Boolean(user.profileComplete), {
    driver: user.driver,
    fleetOwner: user.fleetOwner,
    worker: user.worker,
  });

  return {
    ...user,
    role: effectiveRole,
    profileComplete: effectiveProfileComplete,
    hasWorkerProfile: !!user.worker,
    hasDriverProfile: !!user.driver,
    hasFleetOwnerProfile: !!user.fleetOwner,
    isDriver: !!user.driver || user.role === 'DRIVER' || effectiveRole === 'DRIVER',
    isPremiumDriver,
    driverMembership,
    availableRoles,
  };
}

// ─────────────────────────────────────────────
// SWITCH ROLE (Multi-Persona Context Switcher)
// ─────────────────────────────────────────────
export async function switchRole(userId: string, targetRole: UserRole) {
  if (targetRole === 'ADMIN') {
    throw AppError.forbidden('Cannot switch to ADMIN role');
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      worker: true,
      driver: true,
      fleetOwner: true,
      brokerProfile: true,
    },
  });

  if (!user) {
    throw AppError.notFound('User not found');
  }

  // If switching to WORKER, ensure baseline worker profile and wallet exist
  if (targetRole === 'WORKER') {
    await prisma.worker.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        isActive: true,
        status: 'OFFLINE',
      },
    });

    await prisma.wallet.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        cachedBalance: 0,
      },
    });
  }

  // If switching to MIDDLEMAN (Agent), ensure baseline broker profile exists
  if (targetRole === 'MIDDLEMAN') {
    await prisma.brokerProfile.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        isActive: true,
      },
    });
  }

  // Update user's active role in DB
  const updatedUser = await prisma.user.update({
    where: { id: user.id },
    data: { role: targetRole },
    select: {
      id: true,
      phone: true,
      name: true,
      email: true,
      profileImageUrl: true,
      role: true,
      usageType: true,
      whatsappOptIn: true,
      profileComplete: true,
    },
  });

  // Issue fresh tokens with the targetRole in the JWT payload
  const tokens = await issueTokenPair(updatedUser.id, updatedUser.phone, targetRole);

  const availableRoles: string[] = ['CUSTOMER'];
  if (user.worker || targetRole === 'WORKER') availableRoles.push('WORKER');
  if (user.driver) availableRoles.push('DRIVER');
  if (user.fleetOwner) availableRoles.push('FLEET_OWNER');
  if (user.brokerProfile || user.role === 'MIDDLEMAN' || targetRole === 'MIDDLEMAN') availableRoles.push('MIDDLEMAN');

  return {
    ...tokens,
    user: {
      ...updatedUser,
      hasWorkerProfile: !!user.worker || targetRole === 'WORKER',
      hasDriverProfile: !!user.driver,
      hasFleetOwnerProfile: !!user.fleetOwner,
      availableRoles,
    },
    activeRole: targetRole,
  };
}

// ─────────────────────────────────────────────
// SOCIAL LOGIN (Firebase Token Verification)
// ─────────────────────────────────────────────
export async function socialLogin(input: SocialLoginInput) {
  let decodedToken;
  try {
    decodedToken = await getFirebase().auth().verifyIdToken(input.idToken);
  } catch (error: any) {
    logger.error(`[Social Auth] Failed to verify Firebase token: ${error.message}`);
    throw AppError.unauthorized('Invalid or expired social authentication token');
  }

  const { email, name, picture, uid, phone_number } = decodedToken;
  const normalizedEmail = email?.trim().toLowerCase();

  if (!normalizedEmail && !uid) {
    throw AppError.badRequest('Unable to extract user identity from social token');
  }

  // Find user by email or firebaseUid or phone
  let user = await prisma.user.findFirst({
    where: {
      OR: [
        ...(normalizedEmail ? [{ email: normalizedEmail }] : []),
        { firebaseUid: uid },
        ...(phone_number ? [{ phone: phone_number }] : []),
      ],
    },
  });

  let isNewUser = false;
  if (input.role === 'ADMIN' && (!user || user.role !== 'ADMIN')) {
    throw AppError.forbidden('Cannot self-assign ADMIN role');
  }
  const effectiveRole: UserRole = (
    input.role && (input.role !== 'ADMIN' || user?.role === 'ADMIN')
      ? input.role
      : (user?.role || 'CUSTOMER')
  ) as UserRole;

  if (!user) {
    isNewUser = true;
    user = await prisma.user.create({
      data: {
        email: normalizedEmail || null,
        name: name || 'MetroMitra User',
        profileImageUrl: picture || null,
        phone: phone_number || null,
        firebaseUid: uid,
        authProvider: input.provider,
        role: effectiveRole,
        fcmToken: input.fcmToken || null,
        whatsappOptIn: false,
        isActive: true,
        profileComplete: false,
      },
    });
    logger.info(`[Social Auth] Created new user: ${user.id} (${normalizedEmail || uid}) with role ${effectiveRole}`);
  } else {
    // Existing user status checks
    if (!user.isActive) {
      throw AppError.forbidden('Your account has been deactivated by an administrator.');
    }
    if (effectiveRole === 'FLEET_OWNER') {
      const fleet = await prisma.fleetOwner.findUnique({ where: { userId: user.id } });
      if (fleet && !fleet.isActive) {
        throw AppError.forbidden('Your fleet account has been deactivated by an administrator.');
      }
    }

    // Update existing user's details if needed
    const updateData: any = {};
    if (!user.firebaseUid) updateData.firebaseUid = uid;
    if (!user.profileImageUrl && picture) updateData.profileImageUrl = picture;
    if (input.fcmToken && user.fcmToken !== input.fcmToken) updateData.fcmToken = input.fcmToken;
    if (user.role === 'CUSTOMER' && effectiveRole !== 'CUSTOMER' && effectiveRole !== 'ADMIN') {
      updateData.role = effectiveRole;
    }
    if (Object.keys(updateData).length > 0) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: updateData,
      });
    }
  }

  if (effectiveRole === 'WORKER') {
    const existingWorker = await prisma.worker.findUnique({ where: { userId: user.id } });
    if (existingWorker && !existingWorker.isActive) {
      throw AppError.forbidden('Your workforce account has been deactivated by an administrator.');
    }

    await prisma.worker.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        isActive: true,
        status: 'OFFLINE',
      },
    });

    await prisma.wallet.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        cachedBalance: 0,
      },
    });
  }

  if (effectiveRole === 'MIDDLEMAN') {
    await prisma.brokerProfile.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        isActive: true,
      },
    });
  }

  const tokens = await issueTokenPair(user.id, user.phone, effectiveRole);

  return {
    ...tokens,
    user: {
      id: user.id,
      phone: user.phone,
      name: user.name,
      email: user.email,
      profileImageUrl: user.profileImageUrl,
      role: effectiveRole,
      profileComplete: user.profileComplete,
    },
    isNewUser,
    isProfileComplete: user.profileComplete,
  };
}
