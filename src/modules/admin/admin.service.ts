import { prisma } from '@shared/db/prisma';
import { eventBus } from '@shared/eventbus';
import argon2 from 'argon2';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { env } from '@config/env';
import { AppError } from '@shared/errors/AppError';
import { logger } from '@shared/logger';
import { sendPasswordResetEmail } from '@shared/services/email.service';
import { notificationService } from '@modules/notifications/notification.service';
import { createNotification } from '@modules/notifications/inapp.notification.service';
import { Prisma, UserRole, BookingStatus, WalletTransactionReason, WalletTransactionType, DocumentStatus, SupportTicketStatus, BrokerQuoteStatus, BrokerBookingStatus, DriverStatus, WorkerStatus, NotificationType, LeadStatus, UlipVerifStatus, VehicleType, SubscriptionPlan } from '@prisma/client';
import type {
  LoginInput, ForgotPasswordInput, ResetPasswordInput, RefreshInput,
  BookingsQuery, UsersQuery, DriversQuery, FleetQuery, FinanceQuery,
  TicketsQuery, AssignDriverInput, CancelBookingInput, RefundInput,
  WalletCreditInput, DocStatusInput, DocVerifiedInput, PricingUpdateInput,
  AnnouncementInput, BroadcastInput, SubscriptionUpdate, UlipLogsQuery, DriverBidsQuery,
} from './admin.schema';
import { cancelBookingBySystem, assertTransition, assignDriverToBooking } from '../booking/booking.service';
import { s3Service } from '@modules/upload/upload.service';
import { invalidateVerifiedDriversCache } from '@modules/booking-reminder/gmt-driver-matcher';

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function issueTokenPair(userId: string, phone: string, role: UserRole) {
  const accessToken = jwt.sign(
    { userId, phone, role, type: 'access' },
    env.JWT_ACCESS_SECRET,
    { expiresIn: env.JWT_ACCESS_EXPIRES as any }
  );
  const refreshToken = randomUUID();
  return { accessToken, refreshToken };
}

async function storeRefreshToken(userId: string, token: string) {
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 30); // 30-day refresh token
  await prisma.refreshToken.create({ data: { token, userId, expiresAt } });
}

// ─────────────────────────────────────────────────────────────────────────────
// AUTH
// ─────────────────────────────────────────────────────────────────────────────

export async function loginAdmin(input: LoginInput) {
  const admin = await prisma.user.findFirst({
    where: { email: input.email.toLowerCase(), role: UserRole.ADMIN, isActive: true },
  });

  if (!admin || !admin.passwordHash) {
    throw AppError.unauthorized('Invalid email or password');
  }

  const passwordValid = await argon2.verify(admin.passwordHash, input.password);
  if (!passwordValid) {
    throw AppError.unauthorized('Invalid email or password');
  }

  const { accessToken, refreshToken } = issueTokenPair(admin.id, admin.phone ?? admin.email!, UserRole.ADMIN);
  await storeRefreshToken(admin.id, refreshToken);

  logger.info(`[Admin] Login: ${admin.email}`);

  return {
    accessToken,
    refreshToken,
    admin: {
      id: admin.id,
      name: admin.name,
      email: admin.email,
      role: admin.role,
    },
  };
}

export async function refreshAdminToken(input: RefreshInput) {
  const stored = await prisma.refreshToken.findUnique({
    where: { token: input.refreshToken },
    include: { user: true },
  });

  if (!stored || stored.expiresAt < new Date() || stored.user.role !== UserRole.ADMIN || !stored.user.isActive) {
    throw AppError.unauthorized('Invalid or expired refresh token');
  }

  // Delete old token (rotating refresh)
  await prisma.refreshToken.delete({ where: { id: stored.id } });

  const { accessToken, refreshToken } = issueTokenPair(
    stored.user.id, stored.user.phone ?? stored.user.email!, UserRole.ADMIN
  );
  await storeRefreshToken(stored.user.id, refreshToken);

  return { accessToken, refreshToken };
}

export async function logoutAdmin(refreshToken: string) {
  await prisma.refreshToken.deleteMany({ where: { token: refreshToken } });
}

export async function getAdminProfile(userId: string) {
  const admin = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, name: true, email: true, phone: true, role: true, profileImageUrl: true, createdAt: true },
  });
  if (!admin) throw AppError.notFound('Admin not found');
  return admin;
}

export async function forgotPassword(input: ForgotPasswordInput) {
  const admin = await prisma.user.findFirst({
    where: { email: input.email.toLowerCase(), role: UserRole.ADMIN, isActive: true },
  });

  // Always respond with success to prevent email enumeration
  if (!admin) {
    logger.warn(`[Admin] Forgot password: no ADMIN with email ${input.email}`);
    return;
  }

  const resetToken = randomUUID();
  const resetExpiry = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

  await prisma.user.update({
    where: { id: admin.id },
    data: { passwordResetToken: resetToken, passwordResetExpiry: resetExpiry },
  });

  await sendPasswordResetEmail(admin.email!, admin.name ?? 'Admin', resetToken);
  logger.info(`[Admin] Password reset email sent to ${admin.email}`);
}

export async function resetPassword(input: ResetPasswordInput) {
  const admin = await prisma.user.findFirst({
    where: {
      passwordResetToken: input.token,
      passwordResetExpiry: { gt: new Date() },
      role: UserRole.ADMIN,
    },
  });

  if (!admin) {
    throw AppError.badRequest('Invalid or expired reset token. Please request a new password reset.', 'INVALID_RESET_TOKEN');
  }

  const passwordHash = await argon2.hash(input.newPassword);

  await prisma.user.update({
    where: { id: admin.id },
    data: { passwordHash, passwordResetToken: null, passwordResetExpiry: null },
  });

  // Revoke all active sessions after password change
  await prisma.refreshToken.deleteMany({ where: { userId: admin.id } });

  logger.info(`[Admin] Password reset successful for ${admin.email}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// DASHBOARD
// ─────────────────────────────────────────────────────────────────────────────

export async function getDashboardStats() {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const [
    activeBookings,
    driversOnline,
    pendingAssignment,
    openTickets,
    todayRevenue,
    todayBookings,
    newUsers,
    driverApplications,
    totalBookings,
    totalRevenueAgg,
    totalDrivers,
    totalCustomers,
    totalWorkforce,
    bookingStatusGroups,
    activeWorkforceJobs,
    formDriverLeadsCount,
    formGigLeadsCount,
  ] = await Promise.all([
    prisma.booking.count({ where: { status: { in: ['CONFIRMED', 'DRIVER_ASSIGNED', 'DRIVER_ARRIVING', 'PICKED_UP', 'IN_TRANSIT'] } } }),
    prisma.driver.count({ where: { status: { in: ['AVAILABLE', 'ON_TRIP'] } } }),
    prisma.booking.count({ where: { status: 'CONFIRMED', driverId: null } }),
    prisma.supportTicket.count({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
    prisma.booking.aggregate({ where: { status: 'COMPLETED', updatedAt: { gte: today } }, _sum: { grandTotal: true, totalFare: true } }),
    prisma.booking.count({ where: { createdAt: { gte: today } } }),
    prisma.user.count({ where: { createdAt: { gte: today }, role: 'CUSTOMER' } }),
    prisma.driver.count({ where: { createdAt: { gte: today }, isDocVerified: false } }),
    prisma.booking.count(),
    prisma.booking.aggregate({ where: { status: 'COMPLETED' }, _sum: { grandTotal: true, totalFare: true } }),
    prisma.driver.count(),
    prisma.user.count({ where: { role: 'CUSTOMER' } }),
    prisma.worker.count().catch(() => 0),
    prisma.booking.groupBy({ by: ['status'], _count: { id: true } }),
    prisma.gigJob.count({ where: { status: { in: ['PENDING', 'ASSIGNED', 'IN_PROGRESS'] } } }).catch(() => 0),
    prisma.formDriverLead.count().catch(() => 0),
    prisma.formGigLead.count().catch(() => 0),
  ]);

  const statusDistribution: Record<string, number> = {};
  for (const item of bookingStatusGroups) {
    statusDistribution[item.status] = item._count.id;
  }

  return {
    activeBookings,
    driversOnline,
    pendingAssignment,
    openTickets,
    todayRevenue: todayRevenue._sum.grandTotal ?? todayRevenue._sum.totalFare ?? 0,
    todayBookings,
    newUsers,
    driverApplications,
    totalBookings,
    totalRevenue: totalRevenueAgg._sum.grandTotal ?? totalRevenueAgg._sum.totalFare ?? 0,
    totalDrivers,
    totalCustomers,
    totalWorkforce,
    statusDistribution,
    activeWorkforceJobs,
    formDriverLeadsCount,
    formGigLeadsCount,
  };
}

export async function getRevenueTrend(days = 30) {
  const from = new Date();
  from.setDate(from.getDate() - days);
  from.setHours(0, 0, 0, 0);

  const bookings = await prisma.booking.findMany({
    where: { status: 'COMPLETED', updatedAt: { gte: from } },
    select: { grandTotal: true, totalFare: true, updatedAt: true },
  });

  // Group by day
  const map = new Map<string, { revenue: number; count: number }>();
  bookings.forEach(b => {
    const day = b.updatedAt.toISOString().slice(0, 10);
    const cur = map.get(day) ?? { revenue: 0, count: 0 };
    const amt = b.grandTotal ?? b.totalFare ?? 0;
    map.set(day, { revenue: cur.revenue + amt, count: cur.count + 1 });
  });

  const result = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const day = d.toISOString().slice(0, 10);
    const data = map.get(day) ?? { revenue: 0, count: 0 };
    result.push({ day, revenue: data.revenue, bookings: data.count });
  }
  return result;
}

export async function getDashboardAlerts() {
  const thirtyDaysFromNow = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

  const [ulipManualReview, docsPending, fleetDocsExpiring, paymentFailures, subscriptionsExpiring] = await Promise.all([
    prisma.driver.count({ where: { OR: [{ dlVerifStatus: 'MANUAL_REVIEW' }, { vehicle: { rcVerifStatus: 'MANUAL_REVIEW' } }] } }),
    prisma.driverDocument.count({ where: { status: 'PENDING' } }),
    prisma.fleetTruck.count({ where: { OR: [
      { insuranceExpiry: { lte: thirtyDaysFromNow, gte: new Date() } },
      { fitnessExpiry:   { lte: thirtyDaysFromNow, gte: new Date() } },
      { pucExpiry:       { lte: thirtyDaysFromNow, gte: new Date() } },
      { permitExpiry:    { lte: thirtyDaysFromNow, gte: new Date() } },
    ]}}),
    prisma.booking.count({ where: { paymentStatus: 'FAILED' } }),
    prisma.driverSubscription.count({ where: { isActive: true, endDate: { lte: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) } } }),
  ]);

  return { ulipManualReview, docsPending, fleetDocsExpiring, paymentFailures, subscriptionsExpiring };
}

// ─────────────────────────────────────────────────────────────────────────────
// BOOKINGS
// ─────────────────────────────────────────────────────────────────────────────

export async function getBookings(q: BookingsQuery) {
  const where: any = {};
  if (q.hasAgentDriver || q.status === 'AGENT_SOURCED') {
    const activeLoads = await prisma.brokerLoad.findMany({
      where: {
        sourceBookingId: { not: null },
        quotes: { some: {} },
      },
      select: { sourceBookingId: true },
    });
    const sourcedBookingIds = activeLoads.map(l => l.sourceBookingId!).filter(Boolean);
    where.id = { in: sourcedBookingIds };
  } else if (q.status) {
    where.status = q.status;
  }
  if (q.vehicleType) where.vehicleType = q.vehicleType;
  if (q.paymentStatus) where.paymentStatus = q.paymentStatus;
  if (q.unassigned) where.driverId = null;
  if (q.search) {
    where.OR = [
      { bookingNumber: { contains: q.search, mode: 'insensitive' } },
      { customer: { phone: { contains: q.search } } },
      { customer: { name: { contains: q.search, mode: 'insensitive' } } },
    ];
  }
  if (q.from || q.to) {
    where.createdAt = {};
    if (q.from) where.createdAt.gte = new Date(q.from);
    if (q.to) where.createdAt.lte = new Date(q.to);
  }

  const [total, bookings] = await Promise.all([
    prisma.booking.count({ where }),
    prisma.booking.findMany({
      where,
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      orderBy: { createdAt: 'desc' },
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        driver: { include: { user: { select: { name: true, phone: true } } } },
      },
    }),
  ]);

  // Batch query broker loads & quotes submitted by agents for these bookings
  const bookingIds = bookings.map(b => b.id);
  const brokerLoads = await prisma.brokerLoad.findMany({
    where: { sourceBookingId: { in: bookingIds } },
    include: {
      quotes: {
        include: {
          broker: {
            include: {
              user: { select: { name: true, phone: true, email: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      },
      auditLog: {
        where: { action: { in: ['QUOTE_SUBMITTED', 'DRIVER_ASSIGNED_BY_AGENT'] } },
        orderBy: { timestamp: 'desc' },
      },
    },
  });

  const loadMap = new Map(brokerLoads.map(bl => [bl.sourceBookingId, bl]));
  const enrichedBookings = bookings.map(b => {
    const bl = loadMap.get(b.id);
    const quotes = bl?.quotes || [];
    const latestQuote = quotes[0] || null;
    const dossier = (bl?.auditLog?.[0]?.metadata as any) || null;

    return {
      ...b,
      hasAgentDriver: quotes.length > 0,
      agentDriverCount: quotes.length,
      agentDriverDetails: latestQuote ? {
        quoteId: latestQuote.id,
        status: latestQuote.status,
        negotiatedAmount: latestQuote.negotiatedAmount,
        flatFeeBounty: latestQuote.flatFeeBounty,
        isDriverVerified: latestQuote.isDriverVerified,
        createdAt: latestQuote.createdAt,
        agent: {
          id: latestQuote.broker.id,
          name: latestQuote.broker.user?.name || 'Agent Partner',
          phone: latestQuote.broker.user?.phone || '',
          primaryCity: latestQuote.broker.primaryCity || '',
          isKycVerified: latestQuote.broker.isKycVerified,
        },
        driver: {
          name: dossier?.driverName || latestQuote.driverName || 'Driver Partner',
          phone: dossier?.driverPhone || latestQuote.driverPhone,
          altPhone: dossier?.driverAltPhone || null,
          licenseNo: dossier?.driverLicenseNo || null,
          licensePhotoUrl: dossier?.driverLicensePhotoUrl || null,
          aadhaarNo: dossier?.driverAadhaarNo || null,
          aadhaarPhotoUrl: dossier?.driverAadhaarPhotoUrl || null,
          city: dossier?.driverCity || null,
          isOwnerDriver: dossier?.isOwnerDriver ?? true,
          ownerName: dossier?.ownerName || null,
          ownerPhone: dossier?.ownerPhone || null,
        },
        truck: {
          vehicleRegNo: dossier?.vehicleRegNo || latestQuote.vehicleRegNo,
          vehicleType: dossier?.vehicleType || bl?.vehicleType || b.vehicleType,
          vehicleBodyType: dossier?.vehicleBodyType || 'Standard Commercial Body',
          vehicleRcPhotoUrl: dossier?.vehicleRcPhotoUrl || latestQuote.vehicleRcPhotoUrl,
          vehiclePhotoUrl: dossier?.vehiclePhotoUrl || latestQuote.vehiclePhotoUrl || null,
          permitType: dossier?.vehiclePermitType || 'State / National Commercial Permit',
          fitnessValidTill: dossier?.vehicleFitnessValidTill || null,
          insuranceValidTill: dossier?.vehicleInsuranceValidTill || null,
        },
        terms: {
          negotiatedAmount: latestQuote.negotiatedAmount,
          advanceRequired: dossier?.advanceRequired || 0,
          readyToLoadAt: dossier?.readyToLoadAt || 'Immediate',
          agentNotes: dossier?.agentNotes || '',
        },
        load: {
          loadId: bl?.id,
          pickupCity: bl?.pickupCity,
          dropCity: bl?.dropCity,
          pickupAddress: bl?.pickupAddress,
          dropAddress: bl?.dropAddress,
          customerBudget: bl?.customerBudget,
        }
      } : null,
    };
  });

  return { total, page: q.page, limit: q.limit, data: enrichedBookings };
}

export async function getBookingById(id: string) {
  let booking: any = null;
  try {
    booking = await prisma.booking.findUnique({
      where: { id },
      include: {
        customer: { select: { id: true, name: true, phone: true, email: true } },
        driver: {
          include: {
            user: { select: { id: true, name: true, phone: true, email: true, profileImageUrl: true } },
            vehicle: { select: { id: true, registrationNo: true, type: true, model: true } },
          },
        },
        stops: { orderBy: { sequence: 'asc' } },
        locationHistory: { orderBy: { recordedAt: 'asc' }, take: 300 },
        earning: true,
        fleetEarning: true,
        truckAssignment: {
          include: {
            fleetOwner: { select: { id: true, companyName: true, user: { select: { name: true, phone: true } } } },
            fleetDriver: {
              include: {
                driver: {
                  select: {
                    id: true,
                    licenseNumber: true,
                    user: { select: { name: true, phone: true } },
                  },
                },
              },
            },
          },
        },
      },
    });
  } catch (err: any) {
    logger.warn(`[getBookingById] Rich include query failed, falling back to safe include: ${err?.message}`);
    booking = await prisma.booking.findUnique({
      where: { id },
      include: {
        customer: { select: { id: true, name: true, phone: true, email: true } },
        driver: {
          include: {
            user: { select: { id: true, name: true, phone: true, email: true } },
          },
        },
        stops: { orderBy: { sequence: 'asc' } },
        earning: true,
      },
    });
  }

  if (!booking) throw AppError.notFound('Booking not found');

  let pricingLog: any = null;
  try {
    pricingLog = await prisma.pricingAuditLog.findFirst({
      where: { bookingId: booking.id },
      orderBy: { calculatedAt: 'desc' }
    });
  } catch (err) {
    logger.warn(`[getBookingById] pricingAuditLog query failed: ${err}`);
  }

  // Query agent driver details if exists
  let bl: any = null;
  try {
    bl = await prisma.brokerLoad.findFirst({
      where: { sourceBookingId: booking.id },
      include: {
        quotes: {
          include: {
            broker: { include: { user: { select: { name: true, phone: true, email: true } } } },
          },
          orderBy: { createdAt: 'desc' },
        },
        auditLog: {
          where: { action: { in: ['QUOTE_SUBMITTED', 'DRIVER_ASSIGNED_BY_AGENT'] } },
          orderBy: { timestamp: 'desc' },
        },
      },
    });
  } catch (err) {
    logger.warn(`[getBookingById] brokerLoad query failed: ${err}`);
  }

  const quotes = bl?.quotes || [];
  const latestQuote = quotes[0] || null;
  const dossier = (bl?.auditLog?.[0]?.metadata as any) || null;

  const agentDriverDetails = latestQuote ? {
    quoteId: latestQuote.id,
    status: latestQuote.status,
    negotiatedAmount: latestQuote.negotiatedAmount,
    flatFeeBounty: latestQuote.flatFeeBounty,
    isDriverVerified: latestQuote.isDriverVerified,
    createdAt: latestQuote.createdAt,
    agent: {
      id: latestQuote.broker?.id || '',
      name: latestQuote.broker?.user?.name || 'Agent Partner',
      phone: latestQuote.broker?.user?.phone || '',
      primaryCity: latestQuote.broker?.primaryCity || '',
      isKycVerified: latestQuote.broker?.isKycVerified || false,
    },
    driver: {
      name: dossier?.driverName || latestQuote.driverName || 'Driver Partner',
      phone: dossier?.driverPhone || latestQuote.driverPhone,
      altPhone: dossier?.driverAltPhone || null,
      licenseNo: dossier?.driverLicenseNo || null,
      licensePhotoUrl: dossier?.driverLicensePhotoUrl || null,
      aadhaarNo: dossier?.driverAadhaarNo || null,
      aadhaarPhotoUrl: dossier?.driverAadhaarPhotoUrl || null,
      city: dossier?.driverCity || null,
      isOwnerDriver: dossier?.isOwnerDriver ?? true,
      ownerName: dossier?.ownerName || null,
      ownerPhone: dossier?.ownerPhone || null,
    },
    truck: {
      vehicleRegNo: dossier?.vehicleRegNo || latestQuote.vehicleRegNo,
      vehicleType: dossier?.vehicleType || bl?.vehicleType || booking.vehicleType,
      vehicleBodyType: dossier?.vehicleBodyType || 'Standard Commercial Body',
      vehicleRcPhotoUrl: dossier?.vehicleRcPhotoUrl || latestQuote.vehicleRcPhotoUrl,
      vehiclePhotoUrl: dossier?.vehiclePhotoUrl || latestQuote.vehiclePhotoUrl || null,
      permitType: dossier?.vehiclePermitType || 'State / National Commercial Permit',
      fitnessValidTill: dossier?.vehicleFitnessValidTill || null,
      insuranceValidTill: dossier?.vehicleInsuranceValidTill || null,
    },
    terms: {
      negotiatedAmount: latestQuote.negotiatedAmount,
      advanceRequired: dossier?.advanceRequired || 0,
      readyToLoadAt: dossier?.readyToLoadAt || 'Immediate',
      agentNotes: dossier?.agentNotes || '',
    },
  } : null;

  return {
    ...booking,
    pricingAuditLog: pricingLog ? [pricingLog] : [],
    hasAgentDriver: quotes.length > 0,
    agentDriverDetails,
  };
}

export async function adminAssignDriver(bookingId: string, input: AssignDriverInput) {
  return assignDriverToBooking({
    bookingId,
    driverId: input.driverId,
    assignedBy: 'ADMIN',
    requireMatchingVehicle: false,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// MATCHED ONBOARDED DRIVERS FOR BOOKING INSPECTION
// ─────────────────────────────────────────────────────────────────────────────

const RTO_LOCATION_MAP: Record<string, { lat: number; lng: number; locationName: string; state: string }> = {
  // Kerala
  'KL14': { lat: 12.5064, lng: 74.9943, locationName: 'Kasaragod, Kerala', state: 'Kerala' },
  'KL13': { lat: 11.8745, lng: 75.3704, locationName: 'Kannur, Kerala', state: 'Kerala' },
  'KL58': { lat: 12.0461, lng: 75.3622, locationName: 'Thalassery / Kannur, Kerala', state: 'Kerala' },
  'KL59': { lat: 11.9686, lng: 75.4922, locationName: 'Taliparamba, Kerala', state: 'Kerala' },
  'KL12': { lat: 11.6103, lng: 76.0827, locationName: 'Wayanad (Kalpetta), Kerala', state: 'Kerala' },
  'KL72': { lat: 11.7580, lng: 76.0838, locationName: 'Mananthavady, Wayanad', state: 'Kerala' },
  'KL73': { lat: 11.6667, lng: 76.2667, locationName: 'Sulthan Bathery, Wayanad', state: 'Kerala' },
  'KL11': { lat: 11.2588, lng: 75.7804, locationName: 'Kozhikode (Calicut), Kerala', state: 'Kerala' },
  'KL57': { lat: 11.3556, lng: 75.9122, locationName: 'Koduvally (Calicut Ghats), Kerala', state: 'Kerala' },
  'KL10': { lat: 11.0510, lng: 76.0711, locationName: 'Malappuram, Kerala', state: 'Kerala' },
  'KL55': { lat: 10.9167, lng: 75.9167, locationName: 'Tirur, Malappuram', state: 'Kerala' },
  'KL71': { lat: 11.2764, lng: 76.2267, locationName: 'Nilambur, Kerala', state: 'Kerala' },
  'KL09': { lat: 10.7867, lng: 76.6548, locationName: 'Palakkad, Kerala', state: 'Kerala' },
  'KL24': { lat: 10.7500, lng: 76.7500, locationName: 'Kozhinjampara, Palakkad', state: 'Kerala' },
  'KL08': { lat: 10.5276, lng: 76.2144, locationName: 'Thrissur, Kerala', state: 'Kerala' },
  'KL64': { lat: 10.3000, lng: 76.3333, locationName: 'Chalakkudy, Thrissur', state: 'Kerala' },
  'KL07': { lat: 9.9816, lng: 76.2999, locationName: 'Ernakulam / Kochi, Kerala', state: 'Kerala' },
  'KL42': { lat: 10.0889, lng: 76.3533, locationName: 'North Paravur, Ernakulam', state: 'Kerala' },
  'KL01': { lat: 8.5241, lng: 76.9366, locationName: 'Thiruvananthapuram, Kerala', state: 'Kerala' },
  'KL02': { lat: 8.8932, lng: 76.6141, locationName: 'Kollam, Kerala', state: 'Kerala' },
  'KL03': { lat: 9.2648, lng: 76.7870, locationName: 'Pathanamthitta, Kerala', state: 'Kerala' },
  'KL04': { lat: 9.4981, lng: 76.3388, locationName: 'Alappuzha, Kerala', state: 'Kerala' },
  'KL05': { lat: 9.5916, lng: 76.5222, locationName: 'Kottayam, Kerala', state: 'Kerala' },
  'KL06': { lat: 9.8500, lng: 76.9667, locationName: 'Idukki, Kerala', state: 'Kerala' },

  // Karnataka
  'KA19': { lat: 12.9141, lng: 74.8560, locationName: 'Mangalore (Dakshina Kannada), KA', state: 'Karnataka' },
  'KA20': { lat: 13.3409, lng: 74.7421, locationName: 'Udupi, Karnataka', state: 'Karnataka' },
  'KA21': { lat: 12.7663, lng: 75.2057, locationName: 'Puttur (Kasaragod Border), KA', state: 'Karnataka' },
  'KA47': { lat: 14.2833, lng: 74.4333, locationName: 'Honnavar (Uttara Kannada), KA', state: 'Karnataka' },
  'KA09': { lat: 12.2958, lng: 76.6394, locationName: 'Mysore, Karnataka', state: 'Karnataka' },
  'KA12': { lat: 12.4244, lng: 75.7382, locationName: 'Madikeri (Kodagu), Karnataka', state: 'Karnataka' },
  'KA18': { lat: 13.3167, lng: 75.7667, locationName: 'Chikkamagaluru, Karnataka', state: 'Karnataka' },
  'KA14': { lat: 13.9299, lng: 75.5681, locationName: 'Shimoga, Karnataka', state: 'Karnataka' },
  'KA01': { lat: 12.9716, lng: 77.5946, locationName: 'Bangalore Central, Karnataka', state: 'Karnataka' },
  'KA02': { lat: 12.9800, lng: 77.5700, locationName: 'Bangalore West, Karnataka', state: 'Karnataka' },
  'KA03': { lat: 12.9850, lng: 77.6100, locationName: 'Bangalore East (Indiranagar), KA', state: 'Karnataka' },
  'KA04': { lat: 13.0100, lng: 77.5500, locationName: 'Bangalore North (Yeshwantpur), KA', state: 'Karnataka' },
  'KA05': { lat: 12.9300, lng: 77.5800, locationName: 'Bangalore South (Jayanagar), KA', state: 'Karnataka' },
  'KA41': { lat: 13.0000, lng: 77.5000, locationName: 'Bangalore West (Kengeri/Peenya), KA', state: 'Karnataka' },
  'KA51': { lat: 12.8500, lng: 77.6500, locationName: 'Bangalore (Electronic City), KA', state: 'Karnataka' },
  'KA53': { lat: 13.0000, lng: 77.7000, locationName: 'Bangalore (Whitefield/KR Puram), KA', state: 'Karnataka' },
  'KA07': { lat: 13.1367, lng: 78.1342, locationName: 'Kolar, Karnataka', state: 'Karnataka' },
  'KA08': { lat: 12.9556, lng: 78.2711, locationName: 'KGF, Karnataka', state: 'Karnataka' },
  'KA13': { lat: 13.0072, lng: 76.1030, locationName: 'Hassan, Karnataka', state: 'Karnataka' },

  // Tamil Nadu
  'TN37': { lat: 11.0058, lng: 76.9667, locationName: 'Coimbatore South, Tamil Nadu', state: 'Tamil Nadu' },
  'TN38': { lat: 11.0200, lng: 76.9700, locationName: 'Coimbatore North, Tamil Nadu', state: 'Tamil Nadu' },
  'TN66': { lat: 11.0300, lng: 76.9900, locationName: 'Coimbatore Central, Tamil Nadu', state: 'Tamil Nadu' },
  'TN39': { lat: 11.1085, lng: 77.3411, locationName: 'Tirupur, Tamil Nadu', state: 'Tamil Nadu' },
  'TN43': { lat: 11.4102, lng: 76.6950, locationName: 'Ooty (Nilgiris), Tamil Nadu', state: 'Tamil Nadu' },
  'TN33': { lat: 11.3410, lng: 77.7172, locationName: 'Erode, Tamil Nadu', state: 'Tamil Nadu' },
  'TN30': { lat: 11.6643, lng: 78.1460, locationName: 'Salem, Tamil Nadu', state: 'Tamil Nadu' },
  'TN01': { lat: 13.0827, lng: 80.2707, locationName: 'Chennai Central, Tamil Nadu', state: 'Tamil Nadu' },

  // Delhi NCR & North
  'DL': { lat: 28.6139, lng: 77.2090, locationName: 'Delhi NCR', state: 'Delhi' },
  'HR': { lat: 28.4595, lng: 77.0266, locationName: 'Gurugram / Haryana', state: 'Haryana' },
  'UP': { lat: 26.8467, lng: 80.9462, locationName: 'Uttar Pradesh', state: 'Uttar Pradesh' },
  'WB': { lat: 22.5726, lng: 88.3639, locationName: 'Kolkata, West Bengal', state: 'West Bengal' },
  'MH': { lat: 19.0760, lng: 72.8777, locationName: 'Mumbai, Maharashtra', state: 'Maharashtra' },
  'TS': { lat: 17.3850, lng: 78.4867, locationName: 'Hyderabad, Telangana', state: 'Telangana' },
  'AP': { lat: 16.5062, lng: 80.6480, locationName: 'Vijayawada / Andhra Pradesh', state: 'Andhra Pradesh' },
};

function calculateHaversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371; // km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 10) / 10;
}

export async function getMatchedOnboardedDriversForBooking(bookingId: string, options: any = {}) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      bookingNumber: true,
      pickupAddress: true,
      pickupLat: true,
      pickupLng: true,
      vehicleType: true,
      goodsType: true,
      goodsWeightKg: true,
      estimatedDistance: true,
      status: true,
      driverId: true,
    },
  });

  if (!booking) {
    throw AppError.notFound('Booking not found');
  }

  const pickupLat = Number(booking.pickupLat || 0);
  const pickupLng = Number(booking.pickupLng || 0);
  const pickupAddressUpper = (booking.pickupAddress || '').toUpperCase();

  // Determine pickup state/district hints
  const isPickupKerala = pickupAddressUpper.includes('KERALA') || pickupAddressUpper.includes('KASARAGOD') || pickupAddressUpper.includes('WAYANAD') || pickupAddressUpper.includes('KANNUR') || pickupAddressUpper.includes('KOZHIKODE');
  const isPickupKarnataka = pickupAddressUpper.includes('KARNATAKA') || pickupAddressUpper.includes('BANGALORE') || pickupAddressUpper.includes('MANGALORE') || pickupAddressUpper.includes('PUTTUR');

  // Query strictly ONBOARDED drivers (from Driver table)
  const drivers = await prisma.driver.findMany({
    include: {
      user: {
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          profileImageUrl: true,
          isActive: true,
        },
      },
      vehicle: {
        select: {
          id: true,
          registrationNo: true,
          type: true,
          model: true,
          capacityKg: true,
          year: true,
          color: true,
          isActive: true,
          rcVerifStatus: true,
        },
      },
      documents: {
        select: {
          id: true,
          type: true,
          status: true,
          fileUrl: true,
        },
      },
    },
  });

  const searchFilter = (options.search || '').toLowerCase().trim();
  const statusFilter = (options.status || 'ALL').toUpperCase();
  const maxRadiusKm = options.radiusKm && options.radiusKm !== 'ALL' ? Number(options.radiusKm) : null;
  const filterVehicle = options.vehicleType && options.vehicleType !== 'ALL' ? options.vehicleType : null;

  const results: any[] = [];

  for (const d of drivers) {
    const user = d.user || { name: 'Driver Partner', phone: '' };
    const vehicle = d.vehicle || null;

    // Filter by status if specified
    if (statusFilter !== 'ALL' && d.status !== statusFilter) {
      continue;
    }

    // Filter by vehicle type if specified
    if (filterVehicle && vehicle?.type !== filterVehicle) {
      continue;
    }

    // Determine Driver Coordinates & Location Name
    let dLat: number | null = null;
    let dLng: number | null = null;
    let locationSource: 'LIVE_GPS' | 'RTO_REGISTRATION' | 'STATE_CAPITAL' = 'RTO_REGISTRATION';
    let locationName = 'Registered Location';
    let detectedState = '';
    let rtoCode = '';

    if (d.currentLat && d.currentLng && d.currentLat !== 0 && d.currentLng !== 0) {
      dLat = d.currentLat;
      dLng = d.currentLng;
      locationSource = 'LIVE_GPS';
      locationName = `Live GPS Location (${d.currentLat.toFixed(3)}, ${d.currentLng.toFixed(3)})`;
    }

    // Extract RTO prefix from license or vehicle
    const cleanLic = (d.licenseNumber || d.dlNumber || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const cleanReg = (vehicle?.registrationNo || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

    // Check 4-char RTO code first (e.g. KL14, KA19, KA21, KL57)
    const licRto4 = cleanLic.slice(0, 4);
    const regRto4 = cleanReg.slice(0, 4);

    const rtoInfo = RTO_LOCATION_MAP[licRto4] || RTO_LOCATION_MAP[regRto4];
    if (rtoInfo) {
      rtoCode = licRto4 || regRto4;
      detectedState = rtoInfo.state;
      if (!dLat || !dLng) {
        dLat = rtoInfo.lat;
        dLng = rtoInfo.lng;
        locationSource = 'RTO_REGISTRATION';
        locationName = rtoInfo.locationName;
      } else {
        locationName += ` · Registered in ${rtoInfo.locationName}`;
      }
    } else {
      // Check 2-letter state code
      const state2 = cleanLic.slice(0, 2) || cleanReg.slice(0, 2);
      const stateInfo = RTO_LOCATION_MAP[state2];
      if (stateInfo) {
        rtoCode = state2;
        detectedState = stateInfo.state;
        if (!dLat || !dLng) {
          dLat = stateInfo.lat;
          dLng = stateInfo.lng;
          locationSource = 'STATE_CAPITAL';
          locationName = stateInfo.locationName;
        }
      }
    }

    // Calculate distance to pickup
    let distanceKm: number | null = null;
    if (dLat !== null && dLng !== null && pickupLat && pickupLng) {
      distanceKm = calculateHaversineKm(pickupLat, pickupLng, dLat, dLng);
    }

    // Filter by radius if requested
    if (maxRadiusKm !== null && distanceKm !== null && distanceKm > maxRadiusKm) {
      continue;
    }

    // Keyword Search filter
    if (searchFilter) {
      const matchText = `${user.name || ''} ${user.phone || ''} ${vehicle?.registrationNo || ''} ${vehicle?.model || ''} ${vehicle?.type || ''} ${d.licenseNumber || ''} ${locationName}`.toLowerCase();
      if (!matchText.includes(searchFilter)) {
        continue;
      }
    }

    // Match Scoring
    let matchScore = 0;
    const matchBadges: string[] = [];

    // Exact vehicle match
    const isVehicleMatch = vehicle?.type === booking.vehicleType;
    if (isVehicleMatch) {
      matchScore += 40;
      matchBadges.push(`Vehicle Type Match (${vehicle?.type?.replace(/_/g, ' ')})`);
    }

    // Status Score
    if (d.status === 'AVAILABLE') {
      matchScore += 25;
      matchBadges.push('Available Now');
    } else if (d.status === 'BREAK') {
      matchScore += 10;
      matchBadges.push('On Break');
    } else if (d.status === 'ON_TRIP') {
      matchScore += 5;
      matchBadges.push('On Active Trip');
    }

    // KYC Verification
    if (d.isDocVerified) {
      matchScore += 15;
      matchBadges.push('KYC Verified');
    }

    // Proximity Scoring
    let tier: 'LOCAL' | 'NEARBY' | 'REGIONAL' | 'EXTENDED' = 'EXTENDED';
    if (distanceKm !== null) {
      if (distanceKm <= 35) {
        tier = 'LOCAL';
        matchScore += 45;
        matchBadges.push(`Immediate Local (< ${Math.round(distanceKm)} km)`);
      } else if (distanceKm <= 100) {
        tier = 'NEARBY';
        matchScore += 30;
        matchBadges.push(`Nearby Hub (${Math.round(distanceKm)} km)`);
      } else if (distanceKm <= 250) {
        tier = 'REGIONAL';
        matchScore += 15;
        matchBadges.push(`Regional Corridor (${Math.round(distanceKm)} km)`);
      }
    }

    // Exact RTO / Local Corridor Boost
    if (isPickupKerala && rtoCode.startsWith('KL14')) {
      matchScore += 40;
      matchBadges.push('🎯 Exact Kasaragod RTO Match');
    } else if (isPickupKerala && (rtoCode === 'KA19' || rtoCode === 'KA21')) {
      matchScore += 25;
      matchBadges.push('Adjacent Kasaragod Border (DK / Puttur)');
    } else if (isPickupKerala && rtoCode.startsWith('KL')) {
      matchScore += 15;
      matchBadges.push('Kerala State Transport Fleet');
    }

    results.push({
      driverId: d.id,
      userId: user.id,
      name: user.name || 'Driver Partner',
      phone: user.phone,
      email: user.email,
      profileImageUrl: user.profileImageUrl,
      rating: d.rating,
      totalTrips: d.totalTrips,
      status: d.status,
      isDocVerified: d.isDocVerified,
      dlNumber: d.licenseNumber || d.dlNumber,
      rtoCode,
      locationName,
      locationSource,
      lat: dLat,
      lng: dLng,
      distanceKm,
      tier,
      isVehicleMatch,
      matchScore,
      matchBadges,
      isCurrentlyAssigned: booking.driverId === d.id,
      vehicle: vehicle ? {
        id: vehicle.id,
        registrationNo: vehicle.registrationNo,
        type: vehicle.type,
        model: vehicle.model,
        capacityKg: vehicle.capacityKg,
        year: vehicle.year,
        color: vehicle.color,
        rcVerifStatus: vehicle.rcVerifStatus,
      } : null,
    });
  }

  // Sort: Highest match score first, then closest distance
  results.sort((a, b) => {
    if (b.matchScore !== a.matchScore) {
      return b.matchScore - a.matchScore;
    }
    return (a.distanceKm ?? 9999) - (b.distanceKm ?? 9999);
  });

  return {
    booking: {
      id: booking.id,
      bookingNumber: booking.bookingNumber,
      pickupAddress: booking.pickupAddress,
      vehicleType: booking.vehicleType,
      goodsType: booking.goodsType,
      status: booking.status,
      assignedDriverId: booking.driverId,
    },
    totalMatched: results.length,
    drivers: results,
  };
}

export async function adminAssignAgentDriver(bookingId: string, quoteId?: string) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) throw AppError.notFound('Booking not found');

  // Find the BrokerLoad for this booking
  const load = await prisma.brokerLoad.findFirst({
    where: { sourceBookingId: bookingId },
    include: {
      quotes: {
        where: quoteId ? { id: quoteId } : { status: { in: [BrokerQuoteStatus.PENDING, BrokerQuoteStatus.OPS_REVIEW] } },
        include: { broker: { include: { user: true } } },
        orderBy: { createdAt: 'desc' },
      },
      auditLog: {
        where: { action: { in: ['QUOTE_SUBMITTED', 'DRIVER_ASSIGNED_BY_AGENT'] } },
        orderBy: { timestamp: 'desc' },
      }
    }
  });

  if (!load || !load.quotes.length) {
    throw AppError.notFound('No agent driver submission found for this booking');
  }

  const quote = load.quotes[0];
  const dossier = (load.auditLog[0]?.metadata as any) || {};

  // Find or create driver in the system
  let user = await prisma.user.findUnique({ where: { phone: quote.driverPhone } });
  if (!user) {
    user = await prisma.user.create({
      data: {
        phone: quote.driverPhone,
        name: quote.driverName || dossier.driverName || 'Driver Partner',
        role: UserRole.DRIVER,
        profileComplete: true,
      }
    });
  }

  let driver = await prisma.driver.findUnique({ where: { userId: user.id } });
  if (!driver) {
    let vehicle = await prisma.vehicle.findUnique({ where: { registrationNo: quote.vehicleRegNo } });
    if (!vehicle) {
      vehicle = await prisma.vehicle.create({
        data: {
          registrationNo: quote.vehicleRegNo,
          type: booking.vehicleType,
          make: 'Commercial',
          model: dossier.vehicleBodyType || 'Commercial Truck',
          year: new Date().getFullYear(),
          capacityKg: 1000,
          imageUrl: quote.vehiclePhotoUrl || null,
        }
      });
    }

    driver = await prisma.driver.create({
      data: {
        userId: user.id,
        licenseNumber: dossier.driverLicenseNo || `DL-${quote.driverPhone}`,
        vehicleId: vehicle.id,
        status: DriverStatus.AVAILABLE,
        isDocVerified: true,
      }
    });
  } else {
    driver = await prisma.driver.update({
      where: { id: driver.id },
      data: {
        status: DriverStatus.AVAILABLE,
        isDocVerified: true,
      }
    });
  }

  // Update booking via canonical assignment service
  const updatedBooking = await assignDriverToBooking({
    bookingId,
    driverId: driver.id,
    assignedBy: 'ADMIN_AGENT',
    requireMatchingVehicle: false,
  });

  // Update quote & load
  await prisma.brokerQuote.update({
    where: { id: quote.id },
    data: {
      status: BrokerQuoteStatus.ACCEPTED,
      isDriverVerified: true,
    }
  });

  await prisma.brokerLoad.update({
    where: { id: load.id },
    data: {
      selectedQuoteId: quote.id,
      brokerStatus: BrokerBookingStatus.BOOKING_LOCKED,
    }
  });

  return {
    booking: updatedBooking,
    driver,
    quote,
    message: 'Agent driver successfully assigned to booking',
  };
}

export async function adminCancelBooking(bookingId: string, input: CancelBookingInput) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) throw AppError.notFound('Booking not found');
  if (['COMPLETED', 'CANCELLED'].includes(booking.status)) {
    throw AppError.badRequest('Cannot cancel a completed or already cancelled booking');
  }

  // Delegate to the booking service to ensure state machine rules and event bus notifications fire
  const updated = await cancelBookingBySystem(bookingId, input.reason, 'ADMIN');
  if (!updated) throw AppError.internal('Failed to cancel booking');
  return updated;
}

export async function adminRefundBooking(bookingId: string, input: RefundInput) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { customer: true },
  });
  if (!booking) throw AppError.notFound('Booking not found');
  if (booking.paymentStatus !== 'PAID') throw AppError.badRequest('Booking has not been paid');

  const wallet = await prisma.wallet.findUnique({ where: { userId: booking.customerId } });
  if (!wallet) throw AppError.badRequest('Customer wallet not found');

  const newBalance = wallet.cachedBalance + input.amount;

  await prisma.$transaction([
    prisma.walletTransaction.create({
      data: {
        walletId: wallet.id,
        type: WalletTransactionType.CREDIT,
        reason: WalletTransactionReason.REFUND,
        amount: input.amount,
        balanceAfter: newBalance,
        referenceId: bookingId,
        note: input.note,
      },
    }),
    prisma.wallet.update({ where: { id: wallet.id }, data: { cachedBalance: newBalance } }),
    prisma.booking.update({ where: { id: bookingId }, data: { paymentStatus: 'REFUNDED' } }),
  ]);

  if (booking.status !== BookingStatus.COMPLETED && booking.status !== BookingStatus.CANCELLED) {
    await cancelBookingBySystem(bookingId, input.note || 'Admin refunded booking', 'ADMIN').catch(err => {
      logger.warn(`[Admin] Post-refund cancellation failed for ${bookingId}:`, err);
    });
  }

  return { success: true, refunded: input.amount, newBalance };
}

// ─────────────────────────────────────────────────────────────────────────────
// USERS
// ─────────────────────────────────────────────────────────────────────────────

export async function getUsers(q: UsersQuery) {
  const where: any = {};
  if (q.role) where.role = q.role;
  if (q.isActive !== undefined) where.isActive = q.isActive;
  if (q.search) {
    where.OR = [
      { name: { contains: q.search, mode: 'insensitive' } },
      { phone: { contains: q.search } },
      { email: { contains: q.search, mode: 'insensitive' } },
    ];
  }

  const [total, users] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where,
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      orderBy: { createdAt: 'desc' },
      include: {
        wallet: { select: { cachedBalance: true } },
        coinBalance: { select: { cachedBalance: true } },
        _count: { select: { bookings: true } },
      },
    }),
  ]);

  return { total, page: q.page, limit: q.limit, data: users };
}

export async function getUserById(id: string) {
  const user = await prisma.user.findUnique({
    where: { id },
    include: {
      wallet: true,
      coinBalance: true,
      addresses: true,
      gstDetails: true,
      driver: {
        include: {
          vehicle: true,
          documents: true,
          subscription: true,
        },
      },
      fleetOwner: {
        include: {
          trucks: { take: 10 },
          wallet: true,
        },
      },
      supportTickets: { take: 5, orderBy: { createdAt: 'desc' } },
      bookings: { take: 5, orderBy: { createdAt: 'desc' } },
      teamMembers: true,
    },
  });
  if (!user) throw AppError.notFound('User not found');
  return user;
}

export async function toggleUserStatus(userId: string, isActive: boolean) {
  const user = await prisma.user.update({ where: { id: userId }, data: { isActive } });
  if (!isActive) {
    await forceLogoutAllSessions(userId);
  }
  return user;
}

export async function forceLogoutAllSessions(userId: string) {
  const result = await prisma.refreshToken.deleteMany({ where: { userId } });
  return { revokedSessions: result.count };
}

export async function adminWalletCredit(userId: string, input: WalletCreditInput) {
  let wallet = await prisma.wallet.findUnique({ where: { userId } });
  if (!wallet) {
    wallet = await prisma.wallet.create({ data: { userId, cachedBalance: 0 } });
  }

  const newBalance = wallet.cachedBalance + input.amount;

  await prisma.$transaction([
    prisma.walletTransaction.create({
      data: {
        walletId: wallet.id,
        type: WalletTransactionType.CREDIT,
        reason: WalletTransactionReason.ADMIN_CREDIT,
        amount: input.amount,
        balanceAfter: newBalance,
        note: input.note,
      },
    }),
    prisma.wallet.update({ where: { id: wallet.id }, data: { cachedBalance: newBalance } }),
  ]);

  return { success: true, credited: input.amount, newBalance };
}

export async function adminWorkerWalletCredit(workerId: string, input: WalletCreditInput) {
  let workerWallet = await prisma.workerWallet.findUnique({ where: { workerId } });
  if (!workerWallet) {
    workerWallet = await prisma.workerWallet.create({ data: { workerId, cachedBalance: 0, commissionDue: 0 } });
  }

  const newBalance = workerWallet.cachedBalance + input.amount;

  await prisma.$transaction([
    prisma.workerWalletTransaction.create({
      data: {
        walletId: workerWallet.id,
        type: WalletTransactionType.CREDIT,
        reason: 'ADMIN_CREDIT',
        amount: input.amount,
        balanceAfter: newBalance,
        note: input.note,
      },
    }),
    prisma.workerWallet.update({ where: { id: workerWallet.id }, data: { cachedBalance: newBalance } }),
  ]);

  return { success: true, credited: input.amount, newBalance };
}

// ─────────────────────────────────────────────────────────────────────────────
// DRIVERS & VERIFICATION
// ─────────────────────────────────────────────────────────────────────────────

function getVehicleDefaultCapacity(vehicleType: VehicleType | string | null | undefined): number {
  switch (vehicleType) {
    case 'TWO_WHEELER':
      return 30;
    case 'THREE_WHEELER':
    case 'AUTO':
      return 500;
    case 'TATA_ACE':
    case 'PICKUP':
      return 750;
    case 'MINI_TRUCK':
      return 1500;
    case 'TRUCK_10FT':
      return 2500;
    case 'TRUCK_14FT':
    case 'TRUCK_17FT':
      return 3500;
    case 'TRUCK_20FT':
    case 'CONTAINER_20FT':
      return 6500;
    case 'CONTAINER_32FT':
    case 'TRAILER':
    case 'TANKER':
    case 'TIPPER':
      return 15000;
    default:
      return 1000;
  }
}

function mapLeadToDriverItem(lead: any, existingPhoneSet?: Set<string>) {
  // If lead is already converted or rejected, do not show in verification
  if (lead.status === LeadStatus.CONVERTED || lead.status === LeadStatus.REJECTED) {
    return null;
  }

  // If driver account is already created for this phone number, exclude it
  if (existingPhoneSet) {
    const cleanPhone = String(lead.phone || '').replace(/\D/g, '').slice(-10);
    if (cleanPhone && existingPhoneSet.has(cleanPhone)) {
      return null;
    }
  }

  const docs: any[] = [];
  if (lead.profilePhotoUrl && String(lead.profilePhotoUrl).trim()) {
    docs.push({
      id: `lead_doc_${lead.id}_selfie`,
      type: 'SELFIE',
      status: 'PENDING',
      fileUrl: String(lead.profilePhotoUrl).trim(),
      rejectedReason: null,
      createdAt: lead.createdAt,
      verifiedAt: null,
    });
  }
  if (lead.dlFrontUrl && String(lead.dlFrontUrl).trim()) {
    docs.push({
      id: `lead_doc_${lead.id}_dl_front`,
      type: 'DL_FRONT',
      status: 'PENDING',
      fileUrl: String(lead.dlFrontUrl).trim(),
      rejectedReason: null,
      createdAt: lead.createdAt,
      verifiedAt: null,
    });
  }
  if (lead.dlBackUrl && String(lead.dlBackUrl).trim()) {
    docs.push({
      id: `lead_doc_${lead.id}_dl_back`,
      type: 'DL_BACK',
      status: 'PENDING',
      fileUrl: String(lead.dlBackUrl).trim(),
      rejectedReason: null,
      createdAt: lead.createdAt,
      verifiedAt: null,
    });
  }
  if (lead.rcBookUrl && String(lead.rcBookUrl).trim()) {
    docs.push({
      id: `lead_doc_${lead.id}_rc_front`,
      type: 'RC_FRONT',
      status: 'PENDING',
      fileUrl: String(lead.rcBookUrl).trim(),
      rejectedReason: null,
      createdAt: lead.createdAt,
      verifiedAt: null,
    });
  }
  if (lead.aadharFrontUrl && String(lead.aadharFrontUrl).trim()) {
    docs.push({
      id: `lead_doc_${lead.id}_aadhaar_front`,
      type: 'AADHAAR_FRONT',
      status: 'PENDING',
      fileUrl: String(lead.aadharFrontUrl).trim(),
      rejectedReason: null,
      createdAt: lead.createdAt,
      verifiedAt: null,
    });
  }
  if (lead.aadharBackUrl && String(lead.aadharBackUrl).trim()) {
    docs.push({
      id: `lead_doc_${lead.id}_aadhaar_back`,
      type: 'AADHAAR_BACK',
      status: 'PENDING',
      fileUrl: String(lead.aadharBackUrl).trim(),
      rejectedReason: null,
      createdAt: lead.createdAt,
      verifiedAt: null,
    });
  }
  if (lead.insuranceUrl && String(lead.insuranceUrl).trim()) {
    docs.push({
      id: `lead_doc_${lead.id}_insurance`,
      type: 'PERMIT',
      status: 'PENDING',
      fileUrl: String(lead.insuranceUrl).trim(),
      rejectedReason: null,
      createdAt: lead.createdAt,
      verifiedAt: null,
    });
  }

  // Strictly exclude any driver lead that does not have uploaded documents
  if (docs.length === 0) {
    return null;
  }

  let complianceScore = 0;
  if (lead.dlFrontUrl) complianceScore += 25;
  if (lead.rcBookUrl) complianceScore += 25;
  if (lead.aadharFrontUrl) complianceScore += 25;
  if (lead.profilePhotoUrl) complianceScore += 25;

  return {
    id: `lead_${lead.id}`,
    leadId: lead.id,
    userId: `lead_user_${lead.id}`,
    source: 'WEBSITE' as const,
    licenseNumber: lead.dlNumber || 'Pending Submission',
    status: 'OFFLINE' as DriverStatus,
    dlVerifStatus: 'PENDING' as UlipVerifStatus,
    isDocVerified: false,
    rating: 5.0,
    totalTrips: 0,
    createdAt: lead.createdAt,
    complianceScore,
    user: {
      id: `lead_user_${lead.id}`,
      name: lead.name,
      phone: lead.phone,
      email: lead.email || null,
      isActive: true,
    },
    vehicle: {
      id: `lead_veh_${lead.id}`,
      registrationNo: lead.vehicleNumber || 'Pending Submission',
      type: lead.vehicleType,
      rcVerifStatus: 'PENDING' as UlipVerifStatus,
    },
    subscription: null,
    documents: docs,
    websiteLeadDetails: {
      city: lead.city,
      state: lead.state,
      alternatePhone: lead.alternatePhone,
      transportHub: lead.transportHub,
      aadharNumber: lead.aadharNumber,
      givenAddress: lead.givenAddress,
      autoAddress: lead.autoAddress,
      isLocationVerified: lead.isLocationVerified,
      locationDistance: lead.locationDistance,
      status: lead.status,
    },
  };
}

// Cutoff timestamp: Only website onboarding leads created from Nov 5, 2026 onwards are considered new upcoming data.
const ONBOARDING_LEADS_CUTOFF = new Date('2026-11-05T00:00:00.000Z');

async function getExistingDriverPhoneContext() {
  const existingDrivers = await prisma.driver.findMany({
    select: { user: { select: { phone: true } } },
  });
  const existingDriverPhoneSet = new Set(
    existingDrivers
      .map((d) => (d.user?.phone ? d.user.phone.replace(/\D/g, '').slice(-10) : ''))
      .filter((p) => p.length === 10)
  );
  const excludedPhoneVariants = Array.from(existingDriverPhoneSet).flatMap((p) => [
    p,
    `+91${p}`,
    `91${p}`,
    `0${p}`,
  ]);
  return { existingDriverPhoneSet, excludedPhoneVariants };
}

async function getPendingWebsiteLeads(
  existingDriverPhoneSet: Set<string>,
  excludedPhoneVariants: string[],
  search?: string,
  sortBy?: string
) {
  const leadWhere: any = {
    status: { in: [LeadStatus.PENDING, LeadStatus.SUITABLE, LeadStatus.CONTACTED] },
    createdAt: { gte: ONBOARDING_LEADS_CUTOFF },
    ...(excludedPhoneVariants.length > 0 ? { phone: { notIn: excludedPhoneVariants } } : {}),
    AND: [
      {
        OR: [
          { AND: [{ profilePhotoUrl: { not: null } }, { profilePhotoUrl: { not: '' } }] },
          { AND: [{ aadharFrontUrl: { not: null } }, { aadharFrontUrl: { not: '' } }] },
          { AND: [{ aadharBackUrl: { not: null } }, { aadharBackUrl: { not: '' } }] },
          { AND: [{ dlFrontUrl: { not: null } }, { dlFrontUrl: { not: '' } }] },
          { AND: [{ dlBackUrl: { not: null } }, { dlBackUrl: { not: '' } }] },
          { AND: [{ rcBookUrl: { not: null } }, { rcBookUrl: { not: '' } }] },
          { AND: [{ insuranceUrl: { not: null } }, { insuranceUrl: { not: '' } }] },
        ],
      },
    ],
  };

  if (search && search.trim()) {
    const term = search.trim();
    const cleanDigits = term.replace(/\D/g, '');
    const searchOr: any[] = [
      { name: { contains: term, mode: 'insensitive' } },
      { phone: { contains: term } },
      { dlNumber: { contains: term, mode: 'insensitive' } },
      { vehicleNumber: { contains: term, mode: 'insensitive' } },
    ];
    if (cleanDigits.length >= 4) {
      searchOr.push({ phone: { contains: cleanDigits } });
    }
    leadWhere.AND.push({ OR: searchOr });
  }

  const leads = await prisma.formDriverLead.findMany({
    where: leadWhere,
    orderBy: { createdAt: sortBy === 'createdAt_asc' ? 'asc' : 'desc' },
  });

  return leads
    .map((lead) => mapLeadToDriverItem(lead, existingDriverPhoneSet))
    .filter((item): item is NonNullable<typeof item> => item !== null);
}

const DRIVER_LIST_INCLUDE = {
  user: { select: { id: true, name: true, phone: true, email: true, isActive: true } },
  vehicle: { select: { id: true, registrationNo: true, type: true, rcVerifStatus: true, make: true, model: true } },
  subscription: { select: { plan: true, endDate: true, isActive: true } },
  documents: { select: { id: true, type: true, status: true, fileUrl: true, rejectedReason: true, createdAt: true, verifiedAt: true } },
  fleetMemberships: {
    where: { isActive: true },
    include: {
      fleetOwner: {
        select: { id: true, companyName: true, user: { select: { name: true, phone: true } } },
      },
    },
    take: 1,
  },
};

async function formatDriverListItem(d: any) {
  let complianceScore = 0;
  if (d.dlVerifStatus === 'VERIFIED') complianceScore += 30;
  if (d.isDocVerified) complianceScore += 40;
  if (d.user?.isActive) complianceScore += 10;
  if (d.vehicle?.rcVerifStatus === 'VERIFIED') complianceScore += 20;
  const resolvedDocs = await s3Service.resolveDocumentsUrls(d.documents);
  return {
    ...d,
    source: 'APP' as const,
    complianceScore,
    documents: resolvedDocs,
    fleetOwner: d.fleetMemberships?.[0]?.fleetOwner || null,
  };
}

export async function getDrivers(q: DriversQuery) {
  const where: any = {};
  if (q.status && q.status !== 'all') where.status = q.status;
  if (q.dlVerifStatus && q.dlVerifStatus !== 'all') where.dlVerifStatus = q.dlVerifStatus;
  if (q.rcVerifStatus && q.rcVerifStatus !== 'all') {
    where.vehicle = { ...(where.vehicle || {}), rcVerifStatus: q.rcVerifStatus };
  }
  if (q.vehicleType && q.vehicleType !== 'all') {
    where.vehicle = { ...(where.vehicle || {}), type: q.vehicleType };
  }
  if (q.accountStatus === 'ACTIVE') {
    where.user = { ...(where.user || {}), isActive: true };
  } else if (q.accountStatus === 'BLOCKED') {
    where.user = { ...(where.user || {}), isActive: false };
  }
  if (q.state && q.state !== 'all') {
    where.vehicle = { ...(where.vehicle || {}), registrationNo: { startsWith: q.state, mode: 'insensitive' } };
  }
  if (q.tripsFilter === 'HAS_TRIPS') {
    where.totalTrips = { gt: 0 };
  } else if (q.tripsFilter === 'ZERO_TRIPS') {
    where.totalTrips = 0;
  }
  if (q.plan && q.plan !== 'all') where.subscription = { plan: q.plan };
  if (q.isDocVerified !== undefined) where.isDocVerified = q.isDocVerified;

  if (q.search && q.search.trim()) {
    const term = q.search.trim();
    const cleanDigits = term.replace(/\D/g, '');
    const searchOr: any[] = [
      { user: { name: { contains: term, mode: 'insensitive' } } },
      { user: { phone: { contains: term } } },
      { licenseNumber: { contains: term, mode: 'insensitive' } },
      { vehicle: { registrationNo: { contains: term, mode: 'insensitive' } } },
      { vehicle: { model: { contains: term, mode: 'insensitive' } } },
      { vehicle: { make: { contains: term, mode: 'insensitive' } } },
    ];
    if (cleanDigits.length >= 4) {
      searchOr.push({ user: { phone: { contains: cleanDigits } } });
    }
    where.OR = searchOr;
  }

  // Dynamic ordering
  let orderBy: any = { createdAt: 'desc' };
  if (q.sortBy === 'createdAt_asc') orderBy = { createdAt: 'asc' };
  else if (q.sortBy === 'rating_desc') orderBy = { rating: 'desc' };
  else if (q.sortBy === 'trips_desc') orderBy = { totalTrips: 'desc' };
  else if (q.sortBy === 'name_asc') orderBy = { user: { name: 'asc' } };

  const skip = (q.page - 1) * q.limit;
  const limit = q.limit;

  // Verification Queue path: includes both App Signups (prisma.driver) and Website Onboarding leads with documents
  if (q.includeLeads) {
    const src = (q.source || 'ALL').toUpperCase();
    const wantApp = src === 'ALL' || src === 'APP' || src === 'ONBOARDED';
    const wantLeads = (src === 'ALL' || src === 'WEBSITE' || src === 'LEADS') && q.isDocVerified !== true;

    if (wantApp && !wantLeads) {
      const [total, driversData] = await Promise.all([
        prisma.driver.count({ where }),
        prisma.driver.findMany({ where, skip, take: limit, orderBy, include: DRIVER_LIST_INCLUDE }),
      ]);
      const data = await Promise.all(driversData.map(formatDriverListItem));
      return { total, page: q.page, limit: q.limit, data };
    }

    const { existingDriverPhoneSet, excludedPhoneVariants } = await getExistingDriverPhoneContext();
    const leadItems = wantLeads
      ? await getPendingWebsiteLeads(existingDriverPhoneSet, excludedPhoneVariants, q.search, q.sortBy)
      : [];

    if (wantLeads && !wantApp) {
      const pageLeads = leadItems.slice(skip, skip + limit);
      const data = await Promise.all(
        pageLeads.map(async (item) => ({
          ...item,
          documents: await s3Service.resolveDocumentsUrls(item.documents),
        }))
      );
      return { total: leadItems.length, page: q.page, limit: q.limit, data };
    }

    // Combined queue (All Pending): merge lightweight driver index + leads, sort by createdAt, paginate, then hydrate page
    const driverRefs = wantApp
      ? await prisma.driver.findMany({ where, select: { id: true, createdAt: true }, orderBy })
      : [];

    type QueueEntry =
      | { kind: 'driver'; id: string; createdAt: Date }
      | { kind: 'lead'; item: NonNullable<ReturnType<typeof mapLeadToDriverItem>>; createdAt: Date };

    const merged: QueueEntry[] = [
      ...driverRefs.map((d) => ({ kind: 'driver' as const, id: d.id, createdAt: d.createdAt })),
      ...leadItems.map((item) => ({ kind: 'lead' as const, item, createdAt: new Date(item.createdAt) })),
    ];

    merged.sort((a, b) =>
      q.sortBy === 'createdAt_asc'
        ? a.createdAt.getTime() - b.createdAt.getTime()
        : b.createdAt.getTime() - a.createdAt.getTime()
    );

    const pageEntries = merged.slice(skip, skip + limit);
    const driverIdsOnPage = pageEntries
      .filter((e): e is Extract<QueueEntry, { kind: 'driver' }> => e.kind === 'driver')
      .map((e) => e.id);

    const hydratedDrivers =
      driverIdsOnPage.length > 0
        ? await prisma.driver.findMany({
            where: { id: { in: driverIdsOnPage } },
            include: DRIVER_LIST_INCLUDE,
          })
        : [];
    const driverMap = new Map(hydratedDrivers.map((d) => [d.id, d]));

    const data = await Promise.all(
      pageEntries.map(async (entry) => {
        if (entry.kind === 'lead') {
          return {
            ...entry.item,
            documents: await s3Service.resolveDocumentsUrls(entry.item.documents),
          };
        }
        return formatDriverListItem(driverMap.get(entry.id));
      })
    );

    return { total: merged.length, page: q.page, limit: q.limit, data };
  }

  // STRICT REQUIREMENT:
  // /drivers directory is strictly and exclusively for onboarded drivers in the system (prisma.driver).
  // Raw unconverted website onboarding leads belong in their dedicated queue (/verification and /platform/form-driver-leads), NEVER mixed here.
  const total = await prisma.driver.count({ where });

  const driversData = await prisma.driver.findMany({
    where,
    skip,
    take: limit,
    orderBy,
    include: DRIVER_LIST_INCLUDE,
  });

  const processedDrivers = await Promise.all(driversData.map(formatDriverListItem));

  return { total, page: q.page, limit: q.limit, data: processedDrivers };
}

export async function getDriverById(id: string) {
  if (id.startsWith('lead_')) {
    const leadId = id.replace(/^lead_/, '');
    const lead = await prisma.formDriverLead.findUnique({ where: { id: leadId } });
    if (!lead) throw AppError.notFound('Driver lead not found');
    const item = mapLeadToDriverItem(lead);
    if (!item) throw AppError.notFound('Driver lead has no uploaded documents');
    item.documents = await s3Service.resolveDocumentsUrls(item.documents);
    return {
      ...item,
      verificationLogs: [],
    };
  }

  const driver = await prisma.driver.findUnique({
    where: { id },
    include: {
      user: { include: { wallet: true, coinBalance: true } },
      vehicle: true,
      documents: { orderBy: { createdAt: 'desc' } },
      subscription: true,
      earnings: { take: 20, orderBy: { createdAt: 'desc' }, include: { booking: { select: { bookingNumber: true } } } },
      fleetMemberships: {
        where: { isActive: true },
        include: {
          fleetOwner: {
            select: { id: true, companyName: true, user: { select: { name: true, phone: true } } },
          },
        },
        take: 1,
      },
      bookings: {
        take: 10,
        orderBy: { createdAt: 'desc' },
        select: { id: true, bookingNumber: true, status: true, totalFare: true, pickupAddress: true, createdAt: true },
      },
    },
  });
  if (!driver) throw AppError.notFound('Driver not found');

  const verificationLogs = await prisma.verificationLog.findMany({
    where: {
      OR: [
        { entityType: 'driver', entityId: driver.id },
        ...(driver.vehicleId ? [{ entityType: 'vehicle', entityId: driver.vehicleId }] : []),
      ],
    },
    orderBy: { calledAt: 'desc' },
    take: 10,
  });

  const resolvedDocs = await s3Service.resolveDocumentsUrls(driver.documents);
  return {
    ...driver,
    verificationLogs: verificationLogs || [],
    source: 'APP' as const,
    documents: resolvedDocs,
    fleetOwner: driver.fleetMemberships?.[0]?.fleetOwner || null,
  };
}

export async function convertLeadToDriver(leadId: string) {
  const cleanLeadId = leadId.replace(/^lead_/, '');
  const lead = await prisma.formDriverLead.findUnique({ where: { id: cleanLeadId } });
  if (!lead) throw AppError.notFound('Driver lead not found');

  const rawPhone = lead.phone || '';
  const cleanPhone = rawPhone.replace(/\D/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
    throw AppError.badRequest('Invalid mobile phone number on lead');
  }

  const name = (lead.name || 'Driver').trim();
  const email = lead.email ? lead.email.trim() : null;

  // Ensure email uniqueness to prevent P2002 unique constraint violations
  let safeEmail: string | undefined = undefined;
  if (email) {
    const existingEmailUser = await prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' }, NOT: { phone: cleanPhone } },
    });
    if (!existingEmailUser) {
      safeEmail = email;
    } else {
      logger.warn(`[convertLeadToDriver] Email ${email} already in use by user ${existingEmailUser.id}, skipping email assignment for lead ${cleanLeadId}`);
    }
  }

  // 1. Upsert User as DRIVER
  const user = await prisma.user.upsert({
    where: { phone: cleanPhone },
    create: {
      phone: cleanPhone,
      name,
      ...(safeEmail ? { email: safeEmail } : {}),
      role: UserRole.DRIVER,
      profileComplete: true,
      isActive: true,
      profileImageUrl: lead.profilePhotoUrl || null,
    },
    update: {
      name,
      ...(safeEmail ? { email: safeEmail } : {}),
      role: UserRole.DRIVER,
      profileComplete: true,
      isActive: true,
      profileImageUrl: lead.profilePhotoUrl || undefined,
    },
  });

  // 2. Upsert Vehicle
  const regNo = (lead.vehicleNumber || `VH_${cleanPhone}`).trim().toUpperCase().replace(/\s+/g, ' ');
  let vehicle = await prisma.vehicle.findUnique({ where: { registrationNo: regNo } });
  if (!vehicle) {
    vehicle = await prisma.vehicle.create({
      data: {
        registrationNo: regNo,
        type: lead.vehicleType as VehicleType,
        make: 'Commercial',
        model: lead.vehicleType ? String(lead.vehicleType).replace(/_/g, ' ') : 'Truck',
        year: new Date().getFullYear(),
        capacityKg: getVehicleDefaultCapacity(lead.vehicleType),
        rcVerifStatus: UlipVerifStatus.VERIFIED,
        rcVerifiedAt: new Date(),
        isActive: true,
        ownerName: name,
      },
    });
  } else {
    vehicle = await prisma.vehicle.update({
      where: { id: vehicle.id },
      data: {
        type: lead.vehicleType as VehicleType,
        rcVerifStatus: UlipVerifStatus.VERIFIED,
        rcVerifiedAt: new Date(),
        isActive: true,
      },
    });
  }

  // Driver.vehicleId has a unique constraint. If this vehicle is currently assigned to another driver,
  // detach it from the other driver first so it can be assigned to this driver without P2002 collision.
  const conflictingVehicleDriver = await prisma.driver.findFirst({
    where: { vehicleId: vehicle.id, NOT: { userId: user.id } },
  });
  if (conflictingVehicleDriver) {
    logger.warn(`[convertLeadToDriver] Vehicle ${vehicle.registrationNo} was linked to driver ${conflictingVehicleDriver.id}. Detaching to assign to lead ${cleanLeadId}.`);
    await prisma.driver.update({
      where: { id: conflictingVehicleDriver.id },
      data: { vehicleId: null },
    });
  }

  // 3. Upsert Driver
  const rawDl = (lead.dlNumber || `DL_${cleanPhone}`).trim().toUpperCase();
  let safeLicenseNumber = rawDl;
  const conflictingDriver = await prisma.driver.findFirst({
    where: { licenseNumber: safeLicenseNumber, NOT: { userId: user.id } },
  });
  if (conflictingDriver) {
    safeLicenseNumber = `${rawDl}_${cleanPhone}`;
    const stillConflicting = await prisma.driver.findFirst({
      where: { licenseNumber: safeLicenseNumber, NOT: { userId: user.id } },
    });
    if (stillConflicting) {
      safeLicenseNumber = `${rawDl}_${Date.now()}`;
    }
  }

  const driver = await prisma.driver.upsert({
    where: { userId: user.id },
    create: {
      userId: user.id,
      licenseNumber: safeLicenseNumber,
      dlNumber: safeLicenseNumber,
      vehicleId: vehicle.id,
      status: DriverStatus.OFFLINE,
      isDocVerified: true,
      isActive: true,
      dlVerifStatus: UlipVerifStatus.VERIFIED,
      dlVerifiedAt: new Date(),
    },
    update: {
      licenseNumber: safeLicenseNumber,
      dlNumber: safeLicenseNumber,
      vehicleId: vehicle.id,
      isDocVerified: true,
      isActive: true,
      dlVerifStatus: UlipVerifStatus.VERIFIED,
      dlVerifiedAt: new Date(),
    },
  });

  // 4. Create / Update Driver Documents
  const docMappings = [
    { type: 'SELFIE', url: lead.profilePhotoUrl },
    { type: 'DL_FRONT', url: lead.dlFrontUrl },
    { type: 'DL_BACK', url: lead.dlBackUrl },
    { type: 'RC_FRONT', url: lead.rcBookUrl },
    { type: 'AADHAAR_FRONT', url: lead.aadharFrontUrl },
    { type: 'AADHAAR_BACK', url: lead.aadharBackUrl },
    { type: 'PERMIT', url: lead.insuranceUrl },
  ];

  for (const item of docMappings) {
    if (item.url) {
      const existing = await prisma.driverDocument.findFirst({
        where: { driverId: driver.id, type: item.type },
      });
      if (existing) {
        await prisma.driverDocument.update({
          where: { id: existing.id },
          data: {
            fileUrl: item.url,
            status: DocumentStatus.VERIFIED,
            verifiedAt: new Date(),
            rejectedReason: null,
          },
        });
      } else {
        await prisma.driverDocument.create({
          data: {
            driverId: driver.id,
            type: item.type,
            fileUrl: item.url,
            status: DocumentStatus.VERIFIED,
            verifiedAt: new Date(),
          },
        });
      }
    }
  }

  // 5. Provision 90-Day Driver Subscription
  const now = new Date();
  const endDate = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);
  await prisma.driverSubscription.upsert({
    where: { driverId: driver.id },
    create: {
      driverId: driver.id,
      plan: SubscriptionPlan.PREMIUM,
      pricePerMonth: 9900,
      startDate: now,
      endDate: endDate,
      isActive: true,
      paymentReference: `admin_website_convert_${Date.now()}`,
      paymentMethod: 'website_onboard_admin_approved',
    },
    update: {
      plan: SubscriptionPlan.PREMIUM,
      pricePerMonth: 9900,
      startDate: now,
      endDate: endDate,
      isActive: true,
      paymentReference: `admin_website_convert_${Date.now()}`,
      paymentMethod: 'website_onboard_admin_approved',
    },
  });

  // 6. Ensure Driver Wallet exists
  await prisma.driverWallet.upsert({
    where: { driverId: driver.id },
    create: { driverId: driver.id, cachedBalance: 0 },
    update: {},
  });

  // 7. Update FormDriverLead status to CONVERTED
  await prisma.formDriverLead.update({
    where: { id: cleanLeadId },
    data: {
      status: LeadStatus.CONVERTED,
      notes: `Approved & Converted to Driver account (Driver ID: ${driver.id}, User ID: ${user.id}) on ${new Date().toISOString()}`,
    },
  });

  // 8. Notifications
  try {
    if (user.fcmToken) {
      await notificationService.sendToDevice(user.fcmToken, {
        title: '🎉 Account Verified!',
        body: 'Your driver account has been approved by admin! Log in to get loads.',
        data: { type: 'ACCOUNT_VERIFIED' },
      });
    }
    await createNotification(
      user.id,
      '🎉 Account Verified!',
      'Your driver account has been approved by admin! You can now start taking trips.',
      NotificationType.SYSTEM,
    );
  } catch (err) {
    logger.warn('[convertLeadToDriver] Failed to send notification', err);
  }

  logger.info(`[convertLeadToDriver] Successfully converted lead ${cleanLeadId} into verified Driver ${driver.id}`);

  return {
    success: true,
    driverId: driver.id,
    userId: user.id,
    name: user.name,
    phone: user.phone,
    isDocVerified: true,
  };
}

export async function rejectLeadFromVerification(leadId: string, reason?: string) {
  const cleanLeadId = leadId.replace(/^lead_/, '');
  const lead = await prisma.formDriverLead.findUnique({ where: { id: cleanLeadId } });
  if (!lead) throw AppError.notFound('Driver lead not found');

  await prisma.formDriverLead.update({
    where: { id: cleanLeadId },
    data: {
      status: LeadStatus.REJECTED,
      notes: reason ? `Rejected by Admin: ${reason}` : 'Rejected in driver verification by Admin',
    },
  });

  logger.info(`[rejectLeadFromVerification] Lead ${cleanLeadId} rejected by admin`);
  return { success: true, leadId: cleanLeadId, status: LeadStatus.REJECTED };
}

export async function updateDocumentStatus(driverId: string, docId: string, input: DocStatusInput) {
  const doc = await prisma.driverDocument.findFirst({ where: { id: docId, driverId } });
  if (!doc) throw AppError.notFound('Document not found');

  return prisma.driverDocument.update({
    where: { id: docId },
    data: {
      status: input.status as DocumentStatus,
      rejectedReason: input.rejectedReason ?? null,
      verifiedAt: input.status === 'VERIFIED' ? new Date() : null,
    },
  });
}

export async function setDriverDocVerified(driverId: string, input: DocVerifiedInput) {
  const driver = await prisma.driver.findUnique({ where: { id: driverId }, include: { user: true } });
  if (!driver) throw AppError.notFound('Driver not found');

  const now = new Date();
  await prisma.$transaction([
    prisma.driver.update({
      where: { id: driverId },
      data: {
        isDocVerified: input.isDocVerified,
        status: input.isDocVerified ? undefined : 'OFFLINE',
        ...(input.isDocVerified ? { dlVerifStatus: 'VERIFIED', dlVerifiedAt: now } : {}),
      },
    }),
    ...(input.isDocVerified
      ? [
          prisma.driverDocument.updateMany({
            where: { driverId, status: { not: DocumentStatus.VERIFIED } },
            data: { status: DocumentStatus.VERIFIED, verifiedAt: now, rejectedReason: null },
          }),
          prisma.vehicle.updateMany({
            where: { driver: { id: driverId } },
            data: { rcVerifStatus: 'VERIFIED', rcVerifiedAt: now },
          }),
          prisma.user.update({
            where: { id: driver.userId },
            data: { profileComplete: true },
          }),
        ]
      : []),
  ]);

  if (input.isDocVerified) {
    if (driver.user.fcmToken) {
      await notificationService.sendToDevice(driver.user.fcmToken, {
        title: '🎉 Account Verified!',
        body: 'Your documents have been verified. You can now go online and accept bookings.',
        data: { type: 'ACCOUNT_VERIFIED' },
      });
    }
    await createNotification(
      driver.user.id,
      '🎉 Account Verified!',
      'Your documents have been verified. You can now go online and accept bookings.',
      NotificationType.SYSTEM,
    );
  }

  // Immediately reflect newly approved/revoked driver in Booking Reminder matching pool
  invalidateVerifiedDriversCache().catch(() => {});

  return { success: true, driverId, isDocVerified: input.isDocVerified };
}

export async function getDriverVerificationLogs(driverId: string) {
  const driver = await prisma.driver.findUnique({ where: { id: driverId } });
  if (!driver) throw AppError.notFound('Driver not found');

  return prisma.verificationLog.findMany({
    where: { entityType: 'driver', entityId: driverId },
    orderBy: { calledAt: 'desc' },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// FLEET OWNERS & TRUCKS
// ─────────────────────────────────────────────────────────────────────────────

export async function getFleetOwners(q: FleetQuery) {
  const where: any = {};
  if (q.isVerified !== undefined) where.isVerified = q.isVerified;
  if (q.isActive !== undefined) where.isActive = q.isActive;
  if (q.search) {
    where.OR = [
      { companyName: { contains: q.search, mode: 'insensitive' } },
      { user: { name: { contains: q.search, mode: 'insensitive' } } },
      { user: { phone: { contains: q.search } } },
    ];
  }

  const [total, rawOwners] = await Promise.all([
    prisma.fleetOwner.count({ where }),
    prisma.fleetOwner.findMany({
      where,
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { id: true, name: true, phone: true, email: true, isActive: true } },
        wallet: { select: { cachedBalance: true } },
        _count: { select: { trucks: true, fleetDrivers: true } },
        trucks: {
          select: { rcDocUrl: true, insuranceExpiry: true, pucExpiry: true, fitnessExpiry: true, permitExpiry: true }
        }
      },
    }),
  ]);

  const owners = rawOwners.map((o: any) => {
    let complianceScore = 0;
    if (o.isVerified) complianceScore += 20;
    if (o.user?.isActive) complianceScore += 10;
    
    let fleetScore = 30; // base score if no trucks
    if (o.trucks && o.trucks.length > 0) {
      const totalTruckScore = o.trucks.reduce((acc: number, t: any) => {
        let ts = 0;
        if (t.rcDocUrl) ts += 20;
        const now = Date.now();
        if (t.insuranceExpiry && new Date(t.insuranceExpiry).getTime() > now) ts += 12.5;
        if (t.pucExpiry && new Date(t.pucExpiry).getTime() > now) ts += 12.5;
        if (t.fitnessExpiry && new Date(t.fitnessExpiry).getTime() > now) ts += 12.5;
        if (t.permitExpiry && new Date(t.permitExpiry).getTime() > now) ts += 12.5;
        return acc + ts;
      }, 0);
      fleetScore = totalTruckScore / o.trucks.length;
    }
    complianceScore += fleetScore;
    
    // Remove trucks from output to keep payload light and normalize _count for frontend
    const { trucks, ...ownerWithoutTrucks } = o;
    return {
      ...ownerWithoutTrucks,
      _count: {
        trucks: o._count?.trucks ?? 0,
        drivers: o._count?.fleetDrivers ?? 0,
      },
      complianceScore: Math.round(complianceScore),
    };
  });

  return { total, page: q.page, limit: q.limit, data: owners };
}


export async function getFleetOwnerById(id: string) {
  const owner = await prisma.fleetOwner.findUnique({
    where: { id },
    include: {
      user: true,
      trucks: { include: { documents: true } },
      fleetDrivers: { include: { driver: { include: { user: { select: { name: true, phone: true } } } } } },
      wallet: { include: { transactions: { take: 10, orderBy: { createdAt: 'desc' } } } },
      earnings: { take: 20, orderBy: { createdAt: 'desc' } },
    },
  });
  if (!owner) throw AppError.notFound('Fleet owner not found');

  if (owner.trucks && Array.isArray(owner.trucks)) {
    owner.trucks = await Promise.all(
      owner.trucks.map(async (truck) => ({
        ...truck,
        documents: truck.documents ? await s3Service.resolveDocumentsUrls(truck.documents) : [],
      }))
    );
  }

  return owner;
}

export async function toggleFleetOwnerStatus(id: string, data: { isVerified?: boolean; isActive?: boolean }) {
  const fleetOwner = await prisma.fleetOwner.update({ where: { id }, data });
  
  if (data.isActive === false) {
    // If the fleet owner is deactivated, forcefully revoke all active sessions immediately
    await forceLogoutAllSessions(fleetOwner.userId);
  }
  
  return fleetOwner;
}

export async function getFleetTrucks(q: FleetQuery) {
  const where: any = {};
  if (q.search) {
    where.OR = [
      { registrationNo: { contains: q.search, mode: 'insensitive' } },
      { fleetOwner: { companyName: { contains: q.search, mode: 'insensitive' } } },
    ];
  }

  const [total, trucks] = await Promise.all([
    prisma.fleetTruck.count({ where }),
    prisma.fleetTruck.findMany({
      where,
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      orderBy: { createdAt: 'desc' },
      include: {
        fleetOwner: { select: { companyName: true, user: { select: { name: true } } } },
        currentDriver: { include: { driver: { include: { user: { select: { name: true } } } } } },
      },
    }),
  ]);

  return { total, page: q.page, limit: q.limit, data: trucks };
}

export async function getExpiringFleetTrucks(days = 30) {
  const threshold = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

  return prisma.fleetTruck.findMany({
    where: {
      OR: [
        { insuranceExpiry: { lte: threshold } },
        { fitnessExpiry:   { lte: threshold } },
        { pucExpiry:       { lte: threshold } },
        { permitExpiry:    { lte: threshold } },
      ],
    },
    include: {
      fleetOwner: { select: { companyName: true, user: { select: { name: true, phone: true } } } },
    },
    orderBy: { insuranceExpiry: 'asc' },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// FINANCE
// ─────────────────────────────────────────────────────────────────────────────

export async function getRevenueOverview(q: FinanceQuery) {
  const from = q.from ? new Date(q.from) : new Date(new Date().setDate(1)); // Start of month
  const to   = q.to   ? new Date(q.to)   : new Date();

  const [revenueAgg, commissionAgg, subscriptions, refunds] = await Promise.all([
    prisma.booking.aggregate({
      where: { status: 'COMPLETED', updatedAt: { gte: from, lte: to } },
      _sum: { totalFare: true },
      _count: true,
    }),
    prisma.driverEarning.aggregate({
      where: { createdAt: { gte: from, lte: to } },
      _sum: { commission: true },
    }),
    prisma.driverSubscription.count({ where: { isActive: true } }),
    prisma.walletTransaction.aggregate({
      where: { reason: 'REFUND', createdAt: { gte: from, lte: to } },
      _sum: { amount: true },
    }),
  ]);

  return {
    totalRevenue: revenueAgg._sum.totalFare ?? 0,
    totalBookings: revenueAgg._count,
    platformCommission: commissionAgg._sum.commission ?? 0,
    activeSubscriptions: subscriptions,
    totalRefunds: refunds._sum.amount ?? 0,
  };
}

export async function getDriverEarnings(q: FinanceQuery) {
  const where: any = {};
  if (q.driverId) where.driverId = q.driverId;
  if (q.from || q.to) {
    where.createdAt = {};
    if (q.from) where.createdAt.gte = new Date(q.from);
    if (q.to)   where.createdAt.lte = new Date(q.to);
  }

  const [total, earnings] = await Promise.all([
    prisma.driverEarning.count({ where }),
    prisma.driverEarning.findMany({
      where,
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      orderBy: { createdAt: 'desc' },
      include: {
        driver: { include: { user: { select: { name: true, phone: true } } } },
        booking: { select: { bookingNumber: true } },
      },
    }),
  ]);

  return { total, page: q.page, limit: q.limit, data: earnings };
}

export async function markDriverEarningPaid(earningId: string) {
  const earning = await prisma.driverEarning.findUnique({ where: { id: earningId } });
  if (!earning) throw AppError.notFound('Earning record not found');
  if (earning.paidAt) throw AppError.badRequest('Earning already marked as paid');

  return prisma.driverEarning.update({ where: { id: earningId }, data: { paidAt: new Date() } });
}

export async function getFleetEarnings(q: FinanceQuery) {
  const where: any = {};
  if (q.fleetId) where.fleetOwnerId = q.fleetId;

  const [total, earnings] = await Promise.all([
    prisma.fleetEarning.count({ where }),
    prisma.fleetEarning.findMany({
      where,
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      orderBy: { createdAt: 'desc' },
      include: {
        fleetOwner: { select: { companyName: true } },
        booking: { select: { bookingNumber: true } },
      },
    }),
  ]);

  return { total, page: q.page, limit: q.limit, data: earnings };
}

export async function getSubscriptions(q: FinanceQuery) {
  const where: any = {};
  if (q.plan) where.plan = q.plan;
  if (q.isActive !== undefined) where.isActive = q.isActive;

  const [total, subs] = await Promise.all([
    prisma.driverSubscription.count({ where }),
    prisma.driverSubscription.findMany({
      where,
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      orderBy: { createdAt: 'desc' },
      include: { driver: { include: { user: { select: { name: true, phone: true } } } } },
    }),
  ]);

  return { total, page: q.page, limit: q.limit, data: subs };
}

export async function updateSubscription(id: string, data: SubscriptionUpdate) {
  return prisma.driverSubscription.update({
    where: { id },
    data: {
      ...(data.plan && { plan: data.plan }),
      ...(data.endDate && { endDate: new Date(data.endDate) }),
      ...(data.isActive !== undefined && { isActive: data.isActive }),
    },
  });
}

export async function getWalletTransactions(q: FinanceQuery) {
  const where: any = {};
  if (q.reason) where.reason = q.reason;
  if (q.userId) {
    const wallet = await prisma.wallet.findUnique({ where: { userId: q.userId } });
    if (wallet) where.walletId = wallet.id;
  }

  const [total, transactions] = await Promise.all([
    prisma.walletTransaction.count({ where }),
    prisma.walletTransaction.findMany({
      where,
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      orderBy: { createdAt: 'desc' },
      include: { wallet: { include: { user: { select: { name: true, phone: true } } } } },
    }),
  ]);

  return { total, page: q.page, limit: q.limit, data: transactions };
}

// ─────────────────────────────────────────────────────────────────────────────
// SUPPORT TICKETS
// ─────────────────────────────────────────────────────────────────────────────

export async function getTickets(q: TicketsQuery) {
  const where: any = {};
  if (q.status) where.status = q.status;
  if (q.search) {
    where.OR = [
      { subject: { contains: q.search, mode: 'insensitive' } },
      { user: { phone: { contains: q.search } } },
    ];
  }

  const [total, tickets] = await Promise.all([
    prisma.supportTicket.count({ where }),
    prisma.supportTicket.findMany({
      where,
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { id: true, name: true, phone: true, role: true } },
        messages: { take: 1, orderBy: { createdAt: 'desc' } },
      },
    }),
  ]);

  return { total, page: q.page, limit: q.limit, data: tickets };
}

export async function getTicketById(id: string) {
  const ticket = await prisma.supportTicket.findUnique({
    where: { id },
    include: {
      user: { include: { wallet: { select: { cachedBalance: true } } } },
      messages: { orderBy: { createdAt: 'asc' } },
    },
  });
  if (!ticket) throw AppError.notFound('Ticket not found');
  return ticket;
}

export async function replyToTicket(ticketId: string, adminId: string, content: string) {
  const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
  if (!ticket) throw AppError.notFound('Ticket not found');

  const [message] = await prisma.$transaction([
    prisma.supportMessage.create({
      data: { ticketId, senderId: adminId, isAgent: true, content },
    }),
    prisma.supportTicket.update({
      where: { id: ticketId },
      data: { status: ticket.status === 'OPEN' ? 'IN_PROGRESS' : ticket.status },
    }),
  ]);

  return message;
}

export async function updateTicketStatus(ticketId: string, status: SupportTicketStatus) {
  return prisma.supportTicket.update({ where: { id: ticketId }, data: { status } });
}

// ─────────────────────────────────────────────────────────────────────────────
// PLATFORM CONFIG
// ─────────────────────────────────────────────────────────────────────────────

export async function getPricing() {
  return prisma.vehicleTypePricing.findMany({ orderBy: { vehicleType: 'asc' } });
}

export async function updatePricing(vehicleType: string, data: PricingUpdateInput) {
  return prisma.vehicleTypePricing.update({
    where: { vehicleType: vehicleType as any },
    data,
  });
}

export async function getAnnouncements() {
  return prisma.announcement.findMany({ orderBy: { createdAt: 'desc' } });
}

export async function createAnnouncement(data: AnnouncementInput) {
  const announcement = await prisma.announcement.create({
    data: {
      ...data,
      startsAt: data.startsAt ? new Date(data.startsAt) : null,
      endsAt:   data.endsAt   ? new Date(data.endsAt)   : null,
    },
  });

  // Emit event to trigger push notifications and background worker
  eventBus.emit('announcement.created', {
    target: announcement.target,
    title: announcement.title,
    body: announcement.body,
  });

  return announcement;
}

export async function updateAnnouncement(id: string, data: Partial<AnnouncementInput>) {
  return prisma.announcement.update({
    where: { id },
    data: {
      ...data,
      startsAt: data.startsAt ? new Date(data.startsAt) : undefined,
      endsAt:   data.endsAt   ? new Date(data.endsAt)   : undefined,
    },
  });
}

export async function deleteAnnouncement(id: string) {
  return prisma.announcement.delete({ where: { id } });
}

export async function broadcastNotification(adminId: string, input: BroadcastInput) {
  // Get target user FCM tokens
  let users: { id: string; fcmToken: string | null }[] = [];

  if (input.target === 'ALL') {
    users = await prisma.user.findMany({ where: { isActive: true, fcmToken: { not: null } }, select: { id: true, fcmToken: true } });
  } else if (input.target === 'CUSTOMERS') {
    users = await prisma.user.findMany({ where: { role: 'CUSTOMER', isActive: true, fcmToken: { not: null } }, select: { id: true, fcmToken: true } });
  } else if (input.target === 'DRIVERS') {
    users = await prisma.user.findMany({ where: { role: 'DRIVER', isActive: true, fcmToken: { not: null } }, select: { id: true, fcmToken: true } });
  } else if (input.target === 'FLEET_OWNERS') {
    users = await prisma.user.findMany({ where: { role: 'FLEET_OWNER', isActive: true, fcmToken: { not: null } }, select: { id: true, fcmToken: true } });
  } else if (input.target === 'SPECIFIC' && input.targetUserId) {
    const u = await prisma.user.findUnique({ where: { id: input.targetUserId }, select: { id: true, fcmToken: true } });
    if (u) users = [u];
  }

  let sent = 0;
  const notifType = input.type === 'PROMO' ? NotificationType.PROMO : NotificationType.SYSTEM;
  for (const user of users) {
    if (user.fcmToken) {
      try {
        await notificationService.sendToDevice(user.fcmToken, {
          title: input.title,
          body: input.body,
          data: { type: input.type, referenceId: input.referenceId ?? '' },
        });
        sent++;
      } catch { /* skip failed tokens */ }
    }
    // Also record in-app notification for user
    await createNotification(
      user.id,
      input.title,
      input.body,
      notifType,
      input.referenceId ?? undefined,
    );
  }

  return { success: true, targeted: users.length, sent };
}

// ─────────────────────────────────────────────────────────────────────────────
// ULIP AUDIT LOGS
// ─────────────────────────────────────────────────────────────────────────────

export async function getUlipLogs(q: UlipLogsQuery) {
  const where: any = {};
  if (q.entityType) where.entityType = q.entityType;
  if (q.status) where.status = q.status;
  if (q.from || q.to) {
    where.calledAt = {};
    if (q.from) where.calledAt.gte = new Date(q.from);
    if (q.to)   where.calledAt.lte = new Date(q.to);
  }

  const [total, logs] = await Promise.all([
    prisma.verificationLog.count({ where }),
    prisma.verificationLog.findMany({
      where,
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      orderBy: { calledAt: 'desc' },
    }),
  ]);

  return { total, page: q.page, limit: q.limit, data: logs };
}

export async function getUlipLogById(id: string) {
  const log = await prisma.verificationLog.findUnique({ where: { id } });
  if (!log) throw AppError.notFound('Verification log not found');
  return log;
}

// ─────────────────────────────────────────────────────────────────────────────
// SYSTEM HEALTH
// ─────────────────────────────────────────────────────────────────────────────

export async function getSystemHealth() {
  const start = Date.now();
  let dbStatus = 'ok';
  let dbLatency = 0;

  try {
    await prisma.$queryRaw`SELECT 1`;
    dbLatency = Date.now() - start;
  } catch {
    dbStatus = 'error';
  }

  return {
    status: dbStatus === 'ok' ? 'healthy' : 'degraded',
    timestamp: new Date().toISOString(),
    database: { status: dbStatus, latencyMs: dbLatency },
    mockUlip: env.MOCK_ULIP === 'true',
    ulipEnv: env.ULIP_ENV,
    nodeEnv: env.NODE_ENV,
  };
}

// ─────────────────────────────────────────────
// WORKFORCE VERIFICATION
// ─────────────────────────────────────────────

function mapGigLeadToWorkerItem(lead: any, existingWorkerPhoneSet?: Set<string>) {
  if (lead.status === LeadStatus.CONVERTED || lead.status === LeadStatus.REJECTED) {
    return null;
  }

  if (existingWorkerPhoneSet) {
    const cleanPhone = String(lead.phone || '').replace(/\D/g, '').slice(-10);
    if (cleanPhone && existingWorkerPhoneSet.has(cleanPhone)) {
      return null;
    }
  }

  const docs: any[] = [];
  if (lead.profilePhotoUrl && String(lead.profilePhotoUrl).trim()) {
    docs.push({
      id: `lead_doc_${lead.id}_selfie`,
      type: 'SELFIE',
      status: 'PENDING',
      fileUrl: String(lead.profilePhotoUrl).trim(),
      rejectedReason: null,
      createdAt: lead.createdAt,
      verifiedAt: null,
    });
  }
  if (lead.aadharFrontUrl && String(lead.aadharFrontUrl).trim()) {
    docs.push({
      id: `lead_doc_${lead.id}_aadhaar_front`,
      type: 'AADHAAR',
      status: 'PENDING',
      fileUrl: String(lead.aadharFrontUrl).trim(),
      rejectedReason: null,
      createdAt: lead.createdAt,
      verifiedAt: null,
    });
  }
  if (lead.aadharBackUrl && String(lead.aadharBackUrl).trim()) {
    docs.push({
      id: `lead_doc_${lead.id}_aadhaar_back`,
      type: 'AADHAAR_BACK',
      status: 'PENDING',
      fileUrl: String(lead.aadharBackUrl).trim(),
      rejectedReason: null,
      createdAt: lead.createdAt,
      verifiedAt: null,
    });
  }
  if (lead.panFrontUrl && String(lead.panFrontUrl).trim()) {
    docs.push({
      id: `lead_doc_${lead.id}_pan_front`,
      type: 'PAN',
      status: 'PENDING',
      fileUrl: String(lead.panFrontUrl).trim(),
      rejectedReason: null,
      createdAt: lead.createdAt,
      verifiedAt: null,
    });
  }
  if (lead.dlFrontUrl && String(lead.dlFrontUrl).trim()) {
    docs.push({
      id: `lead_doc_${lead.id}_dl_front`,
      type: 'LICENSE',
      status: 'PENDING',
      fileUrl: String(lead.dlFrontUrl).trim(),
      rejectedReason: null,
      createdAt: lead.createdAt,
      verifiedAt: null,
    });
  }
  if (lead.dlBackUrl && String(lead.dlBackUrl).trim()) {
    docs.push({
      id: `lead_doc_${lead.id}_dl_back`,
      type: 'DL_BACK',
      status: 'PENDING',
      fileUrl: String(lead.dlBackUrl).trim(),
      rejectedReason: null,
      createdAt: lead.createdAt,
      verifiedAt: null,
    });
  }
  if (lead.rcBookUrl && String(lead.rcBookUrl).trim()) {
    docs.push({
      id: `lead_doc_${lead.id}_rc_front`,
      type: 'RC',
      status: 'PENDING',
      fileUrl: String(lead.rcBookUrl).trim(),
      rejectedReason: null,
      createdAt: lead.createdAt,
      verifiedAt: null,
    });
  }
  if (lead.insuranceUrl && String(lead.insuranceUrl).trim()) {
    docs.push({
      id: `lead_doc_${lead.id}_insurance`,
      type: 'PERMIT',
      status: 'PENDING',
      fileUrl: String(lead.insuranceUrl).trim(),
      rejectedReason: null,
      createdAt: lead.createdAt,
      verifiedAt: null,
    });
  }

  // Strictly require at least one uploaded document
  if (docs.length === 0) {
    return null;
  }

  const name = `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || 'Gig Worker';

  return {
    id: `lead_${lead.id}`,
    leadId: lead.id,
    source: 'WEBSITE' as const,
    userId: `lead_user_${lead.id}`,
    status: 'AVAILABLE' as WorkerStatus,
    isDocVerified: false,
    rating: 5.0,
    totalJobs: 0,
    createdAt: lead.createdAt,
    trade: lead.jobType || 'General Helper',
    city: lead.city || 'Kolkata',
    area: lead.area || null,
    locationAddress: lead.givenAddress || lead.autoAddress || `${lead.city || ''}`,
    isLocationVerified: !!(lead.givenLat && lead.givenLng),
    user: {
      id: `lead_user_${lead.id}`,
      name,
      phone: lead.phone,
      email: lead.email || null,
      isActive: true,
    },
    documents: docs,
  };
}

export async function getPendingDriverDocumentsCount() {
  const { existingDriverPhoneSet, excludedPhoneVariants } = await getExistingDriverPhoneContext();

  const [driverCount, pendingLeads] = await Promise.all([
    prisma.driver.count({
      where: {
        isDocVerified: false,
      },
    }),
    getPendingWebsiteLeads(existingDriverPhoneSet, excludedPhoneVariants),
  ]);

  const leadCount = pendingLeads.length;
  return { count: driverCount + leadCount, driverCount, leadCount };
}

export async function getDriverStats() {
  const [totalDrivers, available, onTrip, offline, docsPending, docsVerified, blocked] = await Promise.all([
    prisma.driver.count(),
    prisma.driver.count({ where: { status: 'AVAILABLE', user: { isActive: true } } }),
    prisma.driver.count({ where: { status: 'ON_TRIP' } }),
    prisma.driver.count({ where: { status: 'OFFLINE' } }),
    prisma.driver.count({ where: { isDocVerified: false } }),
    prisma.driver.count({ where: { isDocVerified: true } }),
    prisma.driver.count({ where: { user: { isActive: false } } }),
  ]);
  return {
    total: totalDrivers,
    totalDrivers,
    available,
    onTrip,
    offline,
    docsPending,
    docsVerified,
    blocked,
  };
}

export async function getPendingWorkerDocumentsCount() {
  const existingWorkers = await prisma.worker.findMany({
    select: { user: { select: { phone: true } } },
  });
  const existingWorkerPhoneSet = new Set(
    existingWorkers
      .map((w) => (w.user?.phone ? w.user.phone.replace(/\D/g, '').slice(-10) : ''))
      .filter((p) => p.length === 10)
  );

  const excludedPhoneVariants = Array.from(existingWorkerPhoneSet).flatMap((p) => [
    p,
    `+91${p}`,
    `91${p}`,
    `0${p}`,
  ]);

  const [workerCount, leadCount] = await Promise.all([
    prisma.worker.count({
      where: {
        isDocVerified: false,
        documents: {
          some: { status: 'PENDING' },
        },
      },
    }),
    prisma.formGigLead.count({
      where: {
        status: { in: [LeadStatus.PENDING, LeadStatus.SUITABLE, LeadStatus.CONTACTED] },
        createdAt: { gte: ONBOARDING_LEADS_CUTOFF },
        ...(excludedPhoneVariants.length > 0 ? { phone: { notIn: excludedPhoneVariants } } : {}),
        AND: [
          {
            OR: [
              { AND: [{ profilePhotoUrl: { not: null } }, { profilePhotoUrl: { not: '' } }] },
              { AND: [{ aadharFrontUrl: { not: null } }, { aadharFrontUrl: { not: '' } }] },
              { AND: [{ aadharBackUrl: { not: null } }, { aadharBackUrl: { not: '' } }] },
              { AND: [{ panFrontUrl: { not: null } }, { panFrontUrl: { not: '' } }] },
              { AND: [{ dlFrontUrl: { not: null } }, { dlFrontUrl: { not: '' } }] },
              { AND: [{ dlBackUrl: { not: null } }, { dlBackUrl: { not: '' } }] },
              { AND: [{ rcBookUrl: { not: null } }, { rcBookUrl: { not: '' } }] },
              { AND: [{ insuranceUrl: { not: null } }, { insuranceUrl: { not: '' } }] },
            ],
          },
        ],
      },
    }),
  ]);

  return { count: workerCount + leadCount };
}

export async function getPendingWorkerDocuments() {
  const existingWorkers = await prisma.worker.findMany({
    select: { user: { select: { phone: true } } },
  });
  const existingWorkerPhoneSet = new Set(
    existingWorkers
      .map((w) => (w.user?.phone ? w.user.phone.replace(/\D/g, '').slice(-10) : ''))
      .filter((p) => p.length === 10)
  );

  const excludedPhoneVariants = Array.from(existingWorkerPhoneSet).flatMap((p) => [
    p,
    `+91${p}`,
    `91${p}`,
    `0${p}`,
  ]);

  const [pendingWorkers, rawGigLeads] = await Promise.all([
    prisma.worker.findMany({
      where: {
        isDocVerified: false,
        documents: {
          some: { status: 'PENDING' },
        },
      },
      include: {
        user: { select: { id: true, name: true, phone: true, email: true } },
        documents: true,
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.formGigLead.findMany({
      where: {
        status: { in: [LeadStatus.PENDING, LeadStatus.SUITABLE, LeadStatus.CONTACTED] },
        createdAt: { gte: ONBOARDING_LEADS_CUTOFF },
        ...(excludedPhoneVariants.length > 0 ? { phone: { notIn: excludedPhoneVariants } } : {}),
        AND: [
          {
            OR: [
              { AND: [{ profilePhotoUrl: { not: null } }, { profilePhotoUrl: { not: '' } }] },
              { AND: [{ aadharFrontUrl: { not: null } }, { aadharFrontUrl: { not: '' } }] },
              { AND: [{ aadharBackUrl: { not: null } }, { aadharBackUrl: { not: '' } }] },
              { AND: [{ panFrontUrl: { not: null } }, { panFrontUrl: { not: '' } }] },
              { AND: [{ dlFrontUrl: { not: null } }, { dlFrontUrl: { not: '' } }] },
              { AND: [{ dlBackUrl: { not: null } }, { dlBackUrl: { not: '' } }] },
              { AND: [{ rcBookUrl: { not: null } }, { rcBookUrl: { not: '' } }] },
              { AND: [{ insuranceUrl: { not: null } }, { insuranceUrl: { not: '' } }] },
            ],
          },
        ],
      },
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  const workersWithSignedDocs = await Promise.all(
    pendingWorkers.map(async (worker) => ({
      ...worker,
      source: 'APP' as const,
      documents: await s3Service.resolveDocumentsUrls(worker.documents),
    }))
  );

  const gigLeadsWithSignedDocs = await Promise.all(
    rawGigLeads.map(async (lead) => {
      const item = mapGigLeadToWorkerItem(lead, existingWorkerPhoneSet);
      if (!item) return null;
      item.documents = await s3Service.resolveDocumentsUrls(item.documents);
      return item;
    })
  );

  const validGigLeads = gigLeadsWithSignedDocs.filter((item): item is NonNullable<typeof item> => item !== null);

  return [...validGigLeads, ...workersWithSignedDocs];
}

export async function convertGigLeadToWorker(leadId: string) {
  const cleanLeadId = leadId.replace(/^lead_/, '');
  const lead = await prisma.formGigLead.findUnique({ where: { id: cleanLeadId } });
  if (!lead) throw AppError.notFound('Gig lead not found');

  const rawPhone = lead.phone || '';
  const cleanPhone = rawPhone.replace(/\D/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
    throw AppError.badRequest('Invalid mobile phone number on gig lead');
  }

  const name = `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || 'Gig Worker';
  const email = lead.email ? lead.email.trim() : null;

  // Ensure email uniqueness to prevent P2002 unique constraint violations
  let safeEmail: string | undefined = undefined;
  if (email) {
    const existingEmailUser = await prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' }, NOT: { phone: cleanPhone } },
    });
    if (!existingEmailUser) {
      safeEmail = email;
    } else {
      logger.warn(`[convertGigLeadToWorker] Email ${email} already in use by user ${existingEmailUser.id}, skipping email assignment for gig lead ${cleanLeadId}`);
    }
  }

  // 1. Upsert User as WORKER
  const user = await prisma.user.upsert({
    where: { phone: cleanPhone },
    create: {
      phone: cleanPhone,
      name,
      ...(safeEmail ? { email: safeEmail } : {}),
      role: 'WORKER',
      profileComplete: true,
      isActive: true,
      authProvider: 'PHONE',
    },
    update: {
      role: 'WORKER',
      name,
      isActive: true,
      profileComplete: true,
      ...(safeEmail ? { email: safeEmail } : {}),
    },
  });

  // 2. Upsert Worker Profile
  const now = new Date();
  const worker = await prisma.worker.upsert({
    where: { userId: user.id },
    create: {
      userId: user.id,
      isActive: true,
      isDocVerified: true,
      status: WorkerStatus.AVAILABLE,
      rating: 5.0,
      totalJobs: 0,
      acceptanceRate: 100.0,
      maxWeightKg: 100.0,
      preferredWork: JSON.stringify({
        services: [lead.jobType || 'General Labor'],
        city: lead.city || 'Kolkata',
        area: lead.area || '',
      }),
      aadhaarNumber: lead.aadharNumber || null,
      panNumber: lead.panNumber || null,
      aadhaarVerifStatus: 'VERIFIED',
      aadhaarVerifiedAt: now,
      panVerifStatus: 'VERIFIED',
      panVerifiedAt: now,
    },
    update: {
      isActive: true,
      isDocVerified: true,
      status: WorkerStatus.AVAILABLE,
      preferredWork: JSON.stringify({
        services: [lead.jobType || 'General Labor'],
        city: lead.city || 'Kolkata',
        area: lead.area || '',
      }),
      ...(lead.aadharNumber ? { aadhaarNumber: lead.aadharNumber, aadhaarVerifStatus: 'VERIFIED', aadhaarVerifiedAt: now } : {}),
      ...(lead.panNumber ? { panNumber: lead.panNumber, panVerifStatus: 'VERIFIED', panVerifiedAt: now } : {}),
    },
  });

  // 3. Create/update Worker Documents
  const docMappings = [
    { type: 'SELFIE', url: lead.profilePhotoUrl },
    { type: 'AADHAAR', url: lead.aadharFrontUrl },
    { type: 'AADHAAR_BACK', url: lead.aadharBackUrl },
    { type: 'PAN', url: lead.panFrontUrl },
    { type: 'LICENSE', url: lead.dlFrontUrl },
    { type: 'DL_BACK', url: lead.dlBackUrl },
    { type: 'RC', url: lead.rcBookUrl },
    { type: 'PERMIT', url: lead.insuranceUrl },
  ];

  for (const item of docMappings) {
    if (item.url && item.url.trim()) {
      const existing = await prisma.workerDocument.findFirst({
        where: { workerId: worker.id, type: item.type },
      });
      if (existing) {
        await prisma.workerDocument.update({
          where: { id: existing.id },
          data: {
            fileUrl: item.url.trim(),
            status: DocumentStatus.VERIFIED,
            verifiedAt: now,
            rejectedReason: null,
          },
        });
      } else {
        await prisma.workerDocument.create({
          data: {
            workerId: worker.id,
            type: item.type,
            fileUrl: item.url.trim(),
            status: DocumentStatus.VERIFIED,
            verifiedAt: now,
          },
        });
      }
    }
  }

  // 4. Ensure Worker Wallet exists
  await prisma.workerWallet.upsert({
    where: { workerId: worker.id },
    create: { workerId: worker.id, cachedBalance: 0 },
    update: {},
  });

  // 5. Update FormGigLead status to CONVERTED
  await prisma.formGigLead.update({
    where: { id: cleanLeadId },
    data: {
      status: LeadStatus.CONVERTED,
      notes: `Approved & Converted to Worker profile (Worker ID: ${worker.id}, User ID: ${user.id}) on ${new Date().toISOString()}`,
    },
  });

  logger.info(`[convertGigLeadToWorker] Lead ${cleanLeadId} converted to Worker ${worker.id} (User: ${user.id}, Phone: ${user.phone})`);
  return {
    success: true,
    workerId: worker.id,
    userId: user.id,
    name: user.name,
    phone: user.phone,
    isDocVerified: true,
  };
}

export async function rejectGigLead(leadId: string, reason?: string) {
  const cleanLeadId = leadId.replace(/^lead_/, '');
  const lead = await prisma.formGigLead.findUnique({ where: { id: cleanLeadId } });
  if (!lead) throw AppError.notFound('Gig lead not found');

  await prisma.formGigLead.update({
    where: { id: cleanLeadId },
    data: {
      status: LeadStatus.REJECTED,
      notes: reason ? `Rejected by Admin: ${reason}` : 'Rejected in workforce verification by Admin',
    },
  });

  logger.info(`[rejectGigLead] Lead ${cleanLeadId} rejected by admin`);
  return { success: true, leadId: cleanLeadId, status: LeadStatus.REJECTED };
}

export async function verifyWorkerDocuments(
  workerId: string,
  input: {
    approve: boolean;
    aadhaarNumber?: string;
    panNumber?: string;
    rejectReason?: string;
    reason?: string;
  },
) {
  const worker = await prisma.worker.findUnique({ where: { id: workerId } });
  if (!worker) throw AppError.notFound('Worker not found');

  if (input.approve) {
    const aadhaarNumber = input.aadhaarNumber?.trim() || undefined;
    const panNumber = input.panNumber?.trim().toUpperCase() || undefined;
    if (!aadhaarNumber && !panNumber) {
      throw AppError.badRequest('Either Aadhaar number or PAN number is required to verify a worker');
    }

    const now = new Date();
    // Mark worker documents verified and only persist the credentials provided by admin
    await prisma.worker.update({
      where: { id: workerId },
      data: {
        isDocVerified: true,
        ...(aadhaarNumber
          ? {
              aadhaarNumber,
              aadhaarVerifStatus: 'VERIFIED',
              aadhaarVerifiedAt: now,
            }
          : {}),
        ...(panNumber
          ? {
              panNumber,
              panVerifStatus: 'VERIFIED',
              panVerifiedAt: now,
            }
          : {}),
      },
    });

    // Mark documents as verified and clear any previous rejection reason
    await prisma.workerDocument.updateMany({
      where: { workerId },
      data: { status: 'VERIFIED', verifiedAt: now, rejectedReason: null },
    });
  } else {
    // Reject documents
    await prisma.workerDocument.updateMany({
      where: { workerId, status: 'PENDING' },
      data: { status: 'REJECTED', rejectedReason: input.rejectReason ?? input.reason },
    });
  }

  import('@modules/talent/talent-sync.service')
    .then((m) => m.syncWorkerToTalentProfile(workerId))
    .catch(() => {});

  import('@modules/booking-reminder/mmt-worker-matcher')
    .then((m) => m.invalidateVerifiedWorkersCache())
    .catch(() => {});

  return { success: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// ENTERPRISE MANAGEMENT — USERS
// ─────────────────────────────────────────────────────────────────────────────

const ACTIVE_BOOKING_STATUSES: BookingStatus[] = [
  'CONFIRMED', 'DRIVER_ASSIGNED', 'DRIVER_ARRIVING', 'PICKED_UP', 'IN_TRANSIT',
];

async function purgeUserRelatedRecords(tx: Prisma.TransactionClient, userId: string) {
  // 1. Find all customer bookings
  const userBookings = await tx.booking.findMany({
    where: { customerId: userId },
    select: { id: true },
  });
  const bookingIds = userBookings.map(b => b.id);

  if (bookingIds.length > 0) {
    // Delete booking child relations
    await tx.jobAssignment.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await tx.driverEarning.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await tx.fleetEarning.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await tx.truckAssignment.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await tx.bookingLocationHistory.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await tx.bookingStop.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await tx.scratchCard.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await tx.bidAward.deleteMany({ where: { bookingId: { in: bookingIds } } });

    // Marketplace bids & revisions & messages
    const bBids = await tx.marketplaceBid.findMany({
      where: { bookingId: { in: bookingIds } },
      select: { id: true },
    });
    const bBidIds = bBids.map(b => b.id);
    if (bBidIds.length > 0) {
      await tx.bidMessage.deleteMany({ where: { bidId: { in: bBidIds } } });
      await tx.bidRevision.deleteMany({ where: { bidId: { in: bBidIds } } });
      await tx.bidAward.deleteMany({ where: { bidId: { in: bBidIds } } });
      await tx.marketplaceBid.deleteMany({ where: { id: { in: bBidIds } } });
    }

    await tx.bid.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await tx.bidWindow.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await tx.pricingAuditLog.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await tx.booking.deleteMany({ where: { id: { in: bookingIds } } });
  }

  // 2. Direct Marketplace / Bid references by user
  await tx.bidMessage.deleteMany({ where: { senderUserId: userId } });
  await tx.bidRevision.deleteMany({ where: { authorUserId: userId } });
  await tx.bidAward.deleteMany({ where: { customerId: userId } });
  await tx.marketplaceBid.deleteMany({ where: { createdByUserId: userId } });

  // 3. Wallets - Financial Integrity Guard (AUD-034)
  const wallet = await tx.wallet.findUnique({ where: { userId } });
  if (wallet) {
    const txCount = await tx.walletTransaction.count({ where: { walletId: wallet.id } });
    if (txCount > 0) {
      throw AppError.badRequest(
        'Cannot hard-delete account with existing financial ledger transactions. Financial audit trails must be preserved. Use soft delete to deactivate this account.'
      );
    }
    await tx.wallet.delete({ where: { id: wallet.id } });
  }

  // 4. Coin Balance
  const coinBal = await tx.coinBalance.findUnique({ where: { userId } });
  if (coinBal) {
    await tx.coinTransaction.deleteMany({ where: { coinBalanceId: coinBal.id } });
    await tx.coinBalance.delete({ where: { id: coinBal.id } });
  }

  // 5. Support Tickets
  const tickets = await tx.supportTicket.findMany({ where: { userId }, select: { id: true } });
  const ticketIds = tickets.map(t => t.id);
  if (ticketIds.length > 0) {
    await tx.supportMessage.deleteMany({ where: { ticketId: { in: ticketIds } } });
    await tx.supportTicket.deleteMany({ where: { id: { in: ticketIds } } });
  }

  // 6. User Notifications
  await tx.userNotification.deleteMany({ where: { userId } });

  // 7. Saved Addresses, GST Details, Refresh Tokens, ScratchCards, Recent Searches, Team Members
  await tx.savedAddress.deleteMany({ where: { userId } });
  await tx.recentSearch.deleteMany({ where: { userId } });
  await tx.gstDetail.deleteMany({ where: { userId } });
  await tx.refreshToken.deleteMany({ where: { userId } });
  await tx.scratchCard.deleteMany({ where: { userId } });
  await tx.teamMember.deleteMany({ where: { ownerId: userId } });

  // 8. Gig Jobs created by user
  const gigJobs = await tx.gigJob.findMany({ where: { customerId: userId }, select: { id: true } });
  const gigJobIds = gigJobs.map(g => g.id);
  if (gigJobIds.length > 0) {
    await tx.gigTask.deleteMany({ where: { gigId: { in: gigJobIds } } });
    await tx.gigAssignment.deleteMany({ where: { gigId: { in: gigJobIds } } });
    await tx.gigJob.deleteMany({ where: { id: { in: gigJobIds } } });
  }

  // 9. Driver profile (if any)
  const driver = await tx.driver.findUnique({ where: { userId } });
  if (driver) {
    await tx.driverEarning.deleteMany({ where: { driverId: driver.id } });
    await tx.driverDocument.deleteMany({ where: { driverId: driver.id } });
    await tx.driverSubscription.deleteMany({ where: { driverId: driver.id } });
    const dWallet = await tx.driverWallet.findUnique({ where: { driverId: driver.id } });
    if (dWallet) {
      const dTxCount = await tx.driverWalletTransaction.count({ where: { walletId: dWallet.id } });
      if (dTxCount > 0) {
        throw AppError.badRequest(
          'Cannot hard-delete driver with existing financial ledger transactions. Financial audit trails must be preserved. Use soft delete to deactivate this account.'
        );
      }
      await tx.driverWallet.delete({ where: { id: dWallet.id } });
    }
    await tx.fleetDriver.deleteMany({ where: { driverId: driver.id } });
    await tx.verificationLog.deleteMany({ where: { OR: [{ entityId: driver.id }, { calledBy: userId }] } });
    await tx.driver.delete({ where: { id: driver.id } });
  }

  // 10. Worker profile (if any)
  const worker = await tx.worker.findUnique({ where: { userId } });
  if (worker) {
    await tx.workerDocument.deleteMany({ where: { workerId: worker.id } });
    await tx.workerBadge.deleteMany({ where: { workerId: worker.userId } });
    await tx.workerTrainingProgress.deleteMany({ where: { workerId: worker.id } });
    await tx.jobAssignment.deleteMany({ where: { workerId: worker.id } });
    await tx.gigAssignment.deleteMany({ where: { workerId: worker.id } });
    const wWallet = await tx.workerWallet.findUnique({ where: { workerId: worker.id } });
    if (wWallet) {
      const wTxCount = await tx.workerWalletTransaction.count({ where: { walletId: wWallet.id } });
      if (wTxCount > 0) {
        throw AppError.badRequest(
          'Cannot hard-delete worker with existing financial ledger transactions. Financial audit trails must be preserved. Use soft delete to deactivate this account.'
        );
      }
      await tx.workerWallet.delete({ where: { id: wWallet.id } });
    }
    await tx.worker.delete({ where: { id: worker.id } });
  }

  // 11. Fleet Owner profile (if any)
  const fleetOwner = await tx.fleetOwner.findUnique({ where: { userId } });
  if (fleetOwner) {
    const trucks = await tx.fleetTruck.findMany({ where: { fleetOwnerId: fleetOwner.id }, select: { id: true } });
    const truckIds = trucks.map(t => t.id);
    if (truckIds.length > 0) {
      await tx.fleetTruckDocument.deleteMany({ where: { truckId: { in: truckIds } } });
      await tx.fleetTruckUsage.deleteMany({ where: { truckId: { in: truckIds } } });
      await tx.truckAssignment.deleteMany({ where: { truckId: { in: truckIds } } });
      await tx.fleetMaintenance.deleteMany({ where: { truckId: { in: truckIds } } });
      await tx.fleetFuelLog.deleteMany({ where: { truckId: { in: truckIds } } });
      await tx.fleetTruck.deleteMany({ where: { id: { in: truckIds } } });
    }
    await tx.fleetDriver.deleteMany({ where: { fleetOwnerId: fleetOwner.id } });
    await tx.fleetEarning.deleteMany({ where: { fleetOwnerId: fleetOwner.id } });
    const fWallet = await tx.fleetWallet.findUnique({ where: { fleetOwnerId: fleetOwner.id } });
    if (fWallet) {
      const fTxCount = await tx.fleetWalletTransaction.count({ where: { walletId: fWallet.id } });
      if (fTxCount > 0) {
        throw AppError.badRequest(
          'Cannot hard-delete fleet owner with existing financial ledger transactions. Financial audit trails must be preserved. Use soft delete to deactivate this account.'
        );
      }
      await tx.fleetWallet.delete({ where: { id: fWallet.id } });
    }
    await tx.fleetOwner.delete({ where: { id: fleetOwner.id } });
  }

  // 12. Finally delete the User
  await tx.user.delete({ where: { id: userId } });
}

export async function softDeleteUser(userId: string, reason: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw AppError.notFound('User not found');

  await prisma.user.update({ where: { id: userId }, data: { isActive: false } });
  await prisma.refreshToken.deleteMany({ where: { userId } });

  logger.info(`[Admin] Soft-deleted user ${userId} — reason: ${reason}`);
  return { deleted: true, userId, reason };
}

export async function hardDeleteUser(userId: string, reason: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw AppError.notFound('User not found');

  const activeBookingCount = await prisma.booking.count({
    where: {
      customerId: userId,
      status: { in: ACTIVE_BOOKING_STATUSES },
    },
  });
  if (activeBookingCount > 0) {
    throw AppError.badRequest('Cannot delete user with active bookings');
  }

  await prisma.$transaction(async (tx) => {
    await purgeUserRelatedRecords(tx, userId);
  });

  logger.info(`[Admin] Hard-deleted user ${userId} — reason: ${reason}`);
  return { deleted: true, permanent: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// ENTERPRISE MANAGEMENT — DRIVERS
// ─────────────────────────────────────────────────────────────────────────────

export async function softDeleteDriver(driverId: string, reason: string) {
  const driver = await prisma.driver.findUnique({ where: { id: driverId } });
  if (!driver) throw AppError.notFound('Driver not found');

  await prisma.user.update({ where: { id: driver.userId }, data: { isActive: false } });
  await prisma.refreshToken.deleteMany({ where: { userId: driver.userId } });

  logger.info(`[Admin] Soft-deleted driver ${driverId} — reason: ${reason}`);
  return { deleted: true, driverId, reason };
}

export async function hardDeleteDriver(driverId: string, reason: string) {
  const driver = await prisma.driver.findUnique({ where: { id: driverId } });
  if (!driver) throw AppError.notFound('Driver not found');

  const activeCount = await prisma.booking.count({
    where: { driverId, status: { in: ACTIVE_BOOKING_STATUSES } },
  });
  if (activeCount > 0) {
    throw AppError.badRequest('Cannot delete driver with active bookings');
  }

  await prisma.$transaction(async (tx) => {
    await tx.booking.updateMany({
      where: { driverId },
      data: { driverId: null },
    });
    await purgeUserRelatedRecords(tx, driver.userId);
  });

  logger.info(`[Admin] Hard-deleted driver ${driverId} — reason: ${reason}`);
  return { deleted: true, permanent: true };
}

export async function overrideDriverStatus(driverId: string, status: 'OFFLINE' | 'AVAILABLE' | 'BREAK') {
  const driver = await prisma.driver.findUnique({ where: { id: driverId } });
  if (!driver) throw AppError.notFound('Driver not found');

  const updated = await prisma.driver.update({ where: { id: driverId }, data: { status } });
  logger.info(`[Admin] Overrode driver ${driverId} status → ${status}`);
  return updated;
}

export async function blockDriver(driverId: string, isActive: boolean) {
  const driver = await prisma.driver.findUnique({ where: { id: driverId } });
  if (!driver) throw AppError.notFound('Driver not found');

  await prisma.user.update({ where: { id: driver.userId }, data: { isActive } });

  if (!isActive) {
    await forceLogoutAllSessions(driver.userId);
  }

  logger.info(`[Admin] Driver ${driverId} ${isActive ? 'unblocked' : 'blocked'}`);
  return { blocked: !isActive, driverId };
}

// ─────────────────────────────────────────────────────────────────────────────
// ENTERPRISE MANAGEMENT — FLEET OWNERS
// ─────────────────────────────────────────────────────────────────────────────

export async function creditFleetOwnerWallet(fleetOwnerId: string, input: { amount: number; note: string }) {
  if (!Number.isFinite(input.amount) || input.amount <= 0) {
    throw AppError.badRequest('Credit amount must be a positive number', 'INVALID_AMOUNT');
  }

  const fleetOwner = await prisma.fleetOwner.findUnique({ where: { id: fleetOwnerId } });
  if (!fleetOwner) throw AppError.notFound('Fleet owner not found');

  let wallet = await prisma.fleetWallet.findUnique({ where: { fleetOwnerId } });
  if (!wallet) {
    wallet = await prisma.fleetWallet.create({ data: { fleetOwnerId, cachedBalance: 0 } });
  }

  const newBalance = wallet.cachedBalance + input.amount;

  await prisma.$transaction([
    prisma.fleetWalletTransaction.create({
      data: {
        walletId:     wallet.id,
        type:         WalletTransactionType.CREDIT,
        amount:       input.amount,
        balanceAfter: newBalance,
        note:         input.note,
      },
    }),
    prisma.fleetWallet.update({ where: { id: wallet.id }, data: { cachedBalance: newBalance } }),
  ]);

  logger.info(`[Admin] Credited fleet owner ${fleetOwnerId} wallet ₹${input.amount}`);
  return { success: true, credited: input.amount, newBalance };
}

export async function softDeleteFleetOwner(id: string, reason: string) {
  const fleetOwner = await prisma.fleetOwner.findUnique({ where: { id } });
  if (!fleetOwner) throw AppError.notFound('Fleet owner not found');

  await prisma.$transaction([
    prisma.fleetOwner.update({ where: { id }, data: { isActive: false } }),
    prisma.user.update({ where: { id: fleetOwner.userId }, data: { isActive: false } }),
  ]);
  await prisma.refreshToken.deleteMany({ where: { userId: fleetOwner.userId } });

  logger.info(`[Admin] Soft-deleted fleet owner ${id} — reason: ${reason}`);
  return { deleted: true };
}

export async function hardDeleteFleetOwner(id: string, reason: string) {
  const fleetOwner = await prisma.fleetOwner.findUnique({ where: { id } });
  if (!fleetOwner) throw AppError.notFound('Fleet owner not found');

  const activeCount = await prisma.booking.count({
    where: { awardedFleetOwnerId: id, status: { in: ACTIVE_BOOKING_STATUSES } },
  });
  if (activeCount > 0) {
    throw AppError.badRequest('Cannot delete fleet owner with active bookings');
  }

  await prisma.$transaction(async (tx) => {
    await tx.booking.updateMany({
      where: { awardedFleetOwnerId: id },
      data: { awardedFleetOwnerId: null },
    });
    await purgeUserRelatedRecords(tx, fleetOwner.userId);
  });

  logger.info(`[Admin] Hard-deleted fleet owner ${id} — reason: ${reason}`);
  return { deleted: true, permanent: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// ENTERPRISE MANAGEMENT — WORKFORCE (WORKERS)
// ─────────────────────────────────────────────────────────────────────────────

export async function softDeleteWorker(workerId: string, reason: string) {
  const worker = await prisma.worker.findUnique({ where: { id: workerId } });
  if (!worker) throw AppError.notFound('Worker not found');

  await prisma.$transaction([
    prisma.worker.update({ where: { id: workerId }, data: { isActive: false } }),
    prisma.user.update({ where: { id: worker.userId }, data: { isActive: false } }),
  ]);
  await prisma.refreshToken.deleteMany({ where: { userId: worker.userId } });

  logger.info(`[Admin] Soft-deleted worker ${workerId} — reason: ${reason}`);
  return { deleted: true };
}

export async function hardDeleteWorker(workerId: string, reason: string) {
  const worker = await prisma.worker.findUnique({ where: { id: workerId } });
  if (!worker) throw AppError.notFound('Worker not found');

  const activeGigCount = await prisma.gigJob.count({
    where: {
      assignments: { some: { workerId, status: { notIn: ['COMPLETED', 'DECLINED', 'CANCELLED'] } } },
    },
  });
  if (activeGigCount > 0) {
    throw AppError.badRequest('Cannot delete worker with active gig jobs');
  }

  await prisma.$transaction(async (tx) => {
    await purgeUserRelatedRecords(tx, worker.userId);
  });

  logger.info(`[Admin] Hard-deleted worker ${workerId} — reason: ${reason}`);
  return { deleted: true, permanent: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// BULK HARD DELETE OPERATIONS
// ─────────────────────────────────────────────────────────────────────────────

export async function bulkHardDeleteDrivers(ids: string[], reason = 'Admin bulk permanent delete') {
  const skipped: Array<{ id: string; name?: string; phone?: string; reason: string }> = [];
  const deleted: string[] = [];

  for (const driverId of ids) {
    try {
      const driver = await prisma.driver.findUnique({
        where: { id: driverId },
        include: { user: { select: { id: true, name: true, phone: true } } },
      });
      if (!driver) continue;

      const activeCount = await prisma.booking.count({
        where: { driverId, status: { in: ACTIVE_BOOKING_STATUSES } },
      });
      if (activeCount > 0) {
        skipped.push({
          id: driverId,
          name: driver.user?.name || undefined,
          phone: driver.user?.phone || undefined,
          reason: 'Has active bookings in progress',
        });
        continue;
      }

      await prisma.$transaction(async (tx) => {
        await tx.booking.updateMany({
          where: { driverId },
          data: { driverId: null },
        });
        await purgeUserRelatedRecords(tx, driver.userId);
      });
      deleted.push(driverId);
    } catch (err: any) {
      logger.error(`[Admin] Failed to bulk hard delete driver ${driverId}:`, err);
      skipped.push({ id: driverId, reason: err.message || 'Database error' });
    }
  }

  logger.info(`[Admin] Bulk hard deleted ${deleted.length} drivers, skipped ${skipped.length} — reason: ${reason}`);
  return { deletedCount: deleted.length, skippedCount: skipped.length, skipped };
}

export async function bulkHardDeleteUsers(ids: string[], reason = 'Admin bulk permanent delete') {
  const skipped: Array<{ id: string; name?: string; phone?: string; reason: string }> = [];
  const deleted: string[] = [];

  for (const userId of ids) {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, phone: true },
      });
      if (!user) continue;

      const activeBookingCount = await prisma.booking.count({
        where: {
          customerId: userId,
          status: { in: ACTIVE_BOOKING_STATUSES },
        },
      });
      if (activeBookingCount > 0) {
        skipped.push({
          id: userId,
          name: user.name || undefined,
          phone: user.phone || undefined,
          reason: 'Has active bookings in progress',
        });
        continue;
      }

      await prisma.$transaction(async (tx) => {
        await purgeUserRelatedRecords(tx, userId);
      });
      deleted.push(userId);
    } catch (err: any) {
      logger.error(`[Admin] Failed to bulk hard delete user ${userId}:`, err);
      skipped.push({ id: userId, reason: err.message || 'Database error' });
    }
  }

  logger.info(`[Admin] Bulk hard deleted ${deleted.length} users, skipped ${skipped.length} — reason: ${reason}`);
  return { deletedCount: deleted.length, skippedCount: skipped.length, skipped };
}

export async function bulkHardDeleteWorkers(ids: string[], reason = 'Admin bulk permanent delete') {
  const skipped: Array<{ id: string; name?: string; phone?: string; reason: string }> = [];
  const deleted: string[] = [];

  for (const workerId of ids) {
    try {
      const worker = await prisma.worker.findUnique({
        where: { id: workerId },
        include: { user: { select: { id: true, name: true, phone: true } } },
      });
      if (!worker) continue;

      const activeGigCount = await prisma.gigJob.count({
        where: {
          assignments: { some: { workerId, status: { notIn: ['COMPLETED', 'DECLINED', 'CANCELLED'] } } },
        },
      });
      if (activeGigCount > 0) {
        skipped.push({
          id: workerId,
          name: worker.user?.name || undefined,
          phone: worker.user?.phone || undefined,
          reason: 'Has active gig assignments in progress',
        });
        continue;
      }

      await prisma.$transaction(async (tx) => {
        await purgeUserRelatedRecords(tx, worker.userId);
      });
      deleted.push(workerId);
    } catch (err: any) {
      logger.error(`[Admin] Failed to bulk hard delete worker ${workerId}:`, err);
      skipped.push({ id: workerId, reason: err.message || 'Database error' });
    }
  }

  logger.info(`[Admin] Bulk hard deleted ${deleted.length} workers, skipped ${skipped.length} — reason: ${reason}`);
  return { deletedCount: deleted.length, skippedCount: skipped.length, skipped };
}

export async function bulkHardDeleteFleetOwners(ids: string[], reason = 'Admin bulk permanent delete') {
  const skipped: Array<{ id: string; name?: string; companyName?: string; reason: string }> = [];
  const deleted: string[] = [];

  for (const id of ids) {
    try {
      const fleetOwner = await prisma.fleetOwner.findUnique({
        where: { id },
        include: { user: { select: { id: true, name: true } } },
      });
      if (!fleetOwner) continue;

      const activeCount = await prisma.booking.count({
        where: { awardedFleetOwnerId: id, status: { in: ACTIVE_BOOKING_STATUSES } },
      });
      if (activeCount > 0) {
        skipped.push({
          id,
          name: fleetOwner.user?.name || undefined,
          companyName: fleetOwner.companyName || undefined,
          reason: 'Has active bookings in progress',
        });
        continue;
      }

      await prisma.$transaction(async (tx) => {
        await tx.booking.updateMany({
          where: { awardedFleetOwnerId: id },
          data: { awardedFleetOwnerId: null },
        });
        await purgeUserRelatedRecords(tx, fleetOwner.userId);
      });
      deleted.push(id);
    } catch (err: any) {
      logger.error(`[Admin] Failed to bulk hard delete fleet owner ${id}:`, err);
      skipped.push({ id, reason: err.message || 'Database error' });
    }
  }

  logger.info(`[Admin] Bulk hard deleted ${deleted.length} fleet owners, skipped ${skipped.length} — reason: ${reason}`);
  return { deletedCount: deleted.length, skippedCount: skipped.length, skipped };
}

export async function hardDeleteFleetTruck(id: string, reason: string) {
  const truck = await prisma.fleetTruck.findUnique({ where: { id } });
  if (!truck) throw AppError.notFound('Fleet truck not found');

  const activeAssignment = await prisma.truckAssignment.findFirst({
    where: {
      truckId: id,
      booking: { status: { in: ACTIVE_BOOKING_STATUSES } },
    },
  });
  if (activeAssignment) {
    throw AppError.badRequest('Cannot delete truck currently assigned to an active booking');
  }

  await prisma.$transaction(async (tx) => {
    await tx.fleetTruckDocument.deleteMany({ where: { truckId: id } });
    await tx.fleetTruckUsage.deleteMany({ where: { truckId: id } });
    await tx.fleetMaintenance.deleteMany({ where: { truckId: id } });
    await tx.fleetFuelLog.deleteMany({ where: { truckId: id } });
    await tx.truckAssignment.deleteMany({ where: { truckId: id } });
    await tx.fleetTruck.delete({ where: { id } });
  });

  logger.info(`[Admin] Hard-deleted fleet truck ${id} (${truck.registrationNo}) — reason: ${reason}`);
  return { deleted: true, permanent: true };
}

export async function bulkHardDeleteFleetTrucks(ids: string[], reason = 'Admin bulk permanent delete') {
  const skipped: Array<{ id: string; registrationNo?: string; reason: string }> = [];
  const deleted: string[] = [];

  for (const id of ids) {
    try {
      const truck = await prisma.fleetTruck.findUnique({ where: { id } });
      if (!truck) continue;

      const activeAssignment = await prisma.truckAssignment.findFirst({
        where: {
          truckId: id,
          booking: { status: { in: ACTIVE_BOOKING_STATUSES } },
        },
      });
      if (activeAssignment) {
        skipped.push({ id, registrationNo: truck.registrationNo, reason: 'Assigned to an active booking' });
        continue;
      }

      await prisma.$transaction(async (tx) => {
        await tx.fleetTruckDocument.deleteMany({ where: { truckId: id } });
        await tx.fleetTruckUsage.deleteMany({ where: { truckId: id } });
        await tx.fleetMaintenance.deleteMany({ where: { truckId: id } });
        await tx.fleetFuelLog.deleteMany({ where: { truckId: id } });
        await tx.truckAssignment.deleteMany({ where: { truckId: id } });
        await tx.fleetTruck.delete({ where: { id } });
      });
      deleted.push(id);
    } catch (err: any) {
      logger.error(`[Admin] Failed to delete fleet truck ${id}:`, err);
      skipped.push({ id, reason: err.message || 'Database error' });
    }
  }

  logger.info(`[Admin] Bulk hard deleted ${deleted.length} fleet trucks, skipped ${skipped.length} — reason: ${reason}`);
  return { deletedCount: deleted.length, skippedCount: skipped.length, skipped };
}

// ─────────────────────────────────────────────────────────────────────────────
// DRIVER BIDS / MARKETPLACE MANAGEMENT
// ─────────────────────────────────────────────────────────────────────────────

export async function getDriverBids(q: DriverBidsQuery) {
  const where: Prisma.MarketplaceBidWhereInput = {};

  if (q.status && q.status !== 'all') {
    where.status = q.status as any;
  }

  if (q.driverId) {
    where.driverId = q.driverId;
  }

  if (q.bookingId) {
    where.bookingId = q.bookingId;
  }

  if (q.vehicleType && q.vehicleType !== 'all-vt') {
    where.revisions = {
      some: {
        vehicleType: q.vehicleType as any,
      },
    };
  }

  if (q.from || q.to) {
    where.submittedAt = {};
    if (q.from) where.submittedAt.gte = new Date(q.from);
    if (q.to) where.submittedAt.lte = new Date(q.to);
  }

  if (q.search) {
    const s = q.search.trim();
    where.OR = [
      { booking: { bookingNumber: { contains: s, mode: 'insensitive' } } },
      { booking: { pickupAddress: { contains: s, mode: 'insensitive' } } },
      { booking: { stops: { some: { address: { contains: s, mode: 'insensitive' } } } } },
      { driver: { user: { name: { contains: s, mode: 'insensitive' } } } },
      { driver: { user: { phone: { contains: s } } } },
      { fleetOwner: { companyName: { contains: s, mode: 'insensitive' } } },
      { fleetOwner: { user: { name: { contains: s, mode: 'insensitive' } } } },
      { fleetOwner: { user: { phone: { contains: s } } } },
      { booking: { customer: { name: { contains: s, mode: 'insensitive' } } } },
      { booking: { customer: { phone: { contains: s } } } },
    ];
  }

  const orderBy: Prisma.MarketplaceBidOrderByWithRelationInput = {};
  if (q.sortBy === 'submittedAt') {
    orderBy.submittedAt = q.sortOrder === 'asc' ? 'asc' : 'desc';
  } else {
    orderBy.submittedAt = 'desc';
  }

  const [total, bids, statusCounts] = await Promise.all([
    prisma.marketplaceBid.count({ where }),
    prisma.marketplaceBid.findMany({
      where,
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      orderBy,
      include: {
        booking: {
          select: {
            id: true,
            bookingNumber: true,
            pickupAddress: true,
            stops: { select: { address: true, sequence: true }, orderBy: { sequence: 'asc' as const } },
            totalFare: true,
            grandTotal: true,
            status: true,
            createdAt: true,
            vehicleType: true,
            customer: { select: { id: true, name: true, phone: true } },
          },
        },
        driver: {
          select: {
            id: true,
            rating: true,
            totalTrips: true,
            isDocVerified: true,
            user: { select: { id: true, name: true, phone: true } },
            vehicle: true,
          },
        },
        fleetOwner: {
          select: {
            id: true,
            companyName: true,
            user: { select: { id: true, name: true, phone: true } },
          },
        },
        revisions: {
          orderBy: { revisionNumber: 'desc' as const },
          take: 3,
          include: {
            author: { select: { id: true, name: true } },
          },
        },
        awards: {
          orderBy: { createdAt: 'desc' as const },
          take: 1,
        },
      },
    }),
    prisma.marketplaceBid.groupBy({
      by: ['status'],
      _count: { id: true },
    }).catch(() => []),
  ]);

  const stats = {
    total: 0,
    open: 0,
    awarded: 0,
    rejected: 0,
    withdrawn: 0,
    expired: 0,
    closed: 0,
  };

  if (Array.isArray(statusCounts)) {
    statusCounts.forEach((sc: any) => {
      const count = sc?._count?.id ?? 0;
      stats.total += count;
      const st = String(sc?.status ?? '').toLowerCase() as keyof typeof stats;
      if (st && st in stats) {
        stats[st] = count;
      }
    });
  }

  return {
    total,
    page: q.page,
    limit: q.limit,
    totalPages: Math.ceil(total / q.limit) || 1,
    stats,
    data: bids.map((b) => {
      const latestRevision = b.revisions?.[0] ?? null;
      const dropoff = b.booking?.stops?.length
        ? b.booking.stops[b.booking.stops.length - 1]?.address ?? '—'
        : '—';
      return {
        id: b.id,
        bookingId: b.bookingId,
        bookingNumber: b.booking?.bookingNumber ?? '—',
        pickupAddress: b.booking?.pickupAddress ?? '—',
        dropoffAddress: dropoff,
        bookingStatus: b.booking?.status ?? 'UNKNOWN',
        bookingEstimatedPrice: Number(b.booking?.grandTotal ?? b.booking?.totalFare ?? 0),
        pickupDate: b.booking?.createdAt ? b.booking.createdAt.toISOString() : undefined,
        customerName: b.booking?.customer?.name ?? 'Customer',
        customerPhone: b.booking?.customer?.phone ?? '',

        driverId: b.driverId ?? null,
        driverName: b.driver?.user?.name ?? b.fleetOwner?.companyName ?? 'Driver / Partner',
        driverPhone: b.driver?.user?.phone ?? b.fleetOwner?.user?.phone ?? '',
        driverRating: b.driver?.rating ?? 0,
        driverTotalTrips: b.driver?.totalTrips ?? 0,
        isDocVerified: b.driver?.isDocVerified ?? false,
        vehicleReg: b.driver?.vehicle?.registrationNo ?? '—',
        vehicleType: latestRevision?.vehicleType ?? b.driver?.vehicle?.type ?? b.booking?.vehicleType,

        fleetOwnerCompany: b.fleetOwner?.companyName ?? null,

        status: b.status,
        revisionCount: b.latestRevisionNumber,
        latestRevision: latestRevision
          ? {
              id: latestRevision.id,
              revisionNumber: latestRevision.revisionNumber,
              quotedAmount: Number(latestRevision.quotedAmount),
              gstAmount: Number(latestRevision.gstAmount),
              customerTotal: Number(latestRevision.customerTotal),
              pickupCommitmentAt: latestRevision.pickupCommitmentAt,
              transitMinutes: latestRevision.transitMinutes,
              vehicleType: latestRevision.vehicleType,
              inclusions: latestRevision.inclusions,
              exclusions: latestRevision.exclusions,
              note: latestRevision.note,
              createdAt: latestRevision.createdAt,
            }
          : null,
        awardDetails: b.awards?.[0] ?? null,
        submittedAt: b.submittedAt,
        withdrawnAt: b.withdrawnAt,
        rejectedAt: b.rejectedAt,
        closedAt: b.closedAt,
      };
    }),
  };
}

export async function getDriverBidById(id: string) {
  const bid = await prisma.marketplaceBid.findUnique({
    where: { id },
    include: {
      booking: {
        include: {
          customer: { select: { id: true, name: true, phone: true } },
          stops: { orderBy: { sequence: 'asc' as const } },
        },
      },
      driver: {
        include: {
          user: { select: { id: true, name: true, phone: true } },
          vehicle: true,
        },
      },
      fleetOwner: {
        include: {
          user: { select: { id: true, name: true, phone: true } },
        },
      },
      revisions: {
        orderBy: { revisionNumber: 'desc' as const },
        include: { author: { select: { id: true, name: true } } },
      },
      messages: {
        orderBy: { createdAt: 'asc' as const },
        include: { sender: { select: { id: true, name: true } } },
      },
      awards: true,
    },
  });

  if (!bid) {
    throw AppError.notFound('Marketplace bid not found');
  }

  return bid;
}

export async function exportDriverBidsCsv() {
  const bids = await prisma.marketplaceBid.findMany({
    orderBy: { submittedAt: 'desc' },
    take: 1000,
    include: {
      booking: {
        select: {
          bookingNumber: true,
          pickupAddress: true,
          stops: { select: { address: true }, orderBy: { sequence: 'desc' as const }, take: 1 },
          customer: { select: { name: true, phone: true } },
        },
      },
      driver: {
        include: {
          user: { select: { name: true, phone: true } },
          vehicle: { select: { registrationNo: true, type: true } },
        },
      },
      fleetOwner: {
        include: {
          user: { select: { name: true, phone: true } },
        },
      },
      revisions: {
        orderBy: { revisionNumber: 'desc' as const },
        take: 1,
      },
    },
  });

  const header = 'Bid ID,Booking Number,Driver Name,Driver Phone,Vehicle Reg,Vehicle Type,Customer Name,Customer Phone,Quoted Amount (INR),Customer Total (INR),Status,Pickup Commitment,Submitted At\n';
  const rows = bids.map((b) => {
    const rev = b.revisions?.[0];
    const dropoff = b.booking?.stops?.[0]?.address || '—';
    return [
      `"${b.id}"`,
      `"${b.booking?.bookingNumber || '—'}"`,
      `"${b.driver?.user?.name || b.fleetOwner?.companyName || '—'}"`,
      `"${b.driver?.user?.phone || b.fleetOwner?.user?.phone || '—'}"`,
      `"${b.driver?.vehicle?.registrationNo || '—'}"`,
      `"${rev?.vehicleType || b.driver?.vehicle?.type || '—'}"`,
      `"${b.booking?.customer?.name || '—'}"`,
      `"${b.booking?.customer?.phone || '—'}"`,
      rev?.quotedAmount ? Number(rev.quotedAmount).toFixed(2) : '0.00',
      rev?.customerTotal ? Number(rev.customerTotal).toFixed(2) : '0.00',
      `"${b.status}"`,
      rev?.pickupCommitmentAt ? new Date(rev.pickupCommitmentAt).toISOString() : '—',
      new Date(b.submittedAt).toISOString(),
    ].join(',');
  });

  return header + rows.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// ACCOUNT DELETION & RETENTION REQUESTS
// ─────────────────────────────────────────────────────────────────────────────

export async function getAccountDeletionRequests(q: {
  page?: number;
  limit?: number;
  status?: string;
  source?: string;
  search?: string;
}) {
  const page = Math.max(1, q.page ?? 1);
  const limit = Math.min(100, Math.max(1, q.limit ?? 30));
  const where: any = {};

  if (q.status && q.status !== 'all') where.status = q.status;
  if (q.source && q.source !== 'all') where.source = q.source;
  if (q.search && q.search.trim().length > 0) {
    const s = q.search.trim();
    where.OR = [
      { phone: { contains: s, mode: 'insensitive' } },
      { email: { contains: s, mode: 'insensitive' } },
      { userName: { contains: s, mode: 'insensitive' } },
      { city: { contains: s, mode: 'insensitive' } },
      { reason: { contains: s, mode: 'insensitive' } },
    ];
  }

  const [data, total, pendingCount, webCount, appCount] = await Promise.all([
    prisma.accountDeletionRequest.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.accountDeletionRequest.count({ where }),
    prisma.accountDeletionRequest.count({ where: { status: 'PENDING' } }),
    prisma.accountDeletionRequest.count({ where: { source: 'WEB_DELETE_PAGE' } }),
    prisma.accountDeletionRequest.count({ where: { source: { in: ['WORKFORCE_APP', 'CUSTOMER_APP', 'DRIVER_APP'] } } }),
  ]);

  return {
    data,
    total,
    page,
    limit,
    summary: { pendingCount, webCount, appCount },
  };
}

export async function updateAccountDeletionRequest(
  id: string,
  input: { status?: string; adminNotes?: string; reactivateUser?: boolean },
) {
  const existing = await prisma.accountDeletionRequest.findUnique({ where: { id } });
  if (!existing) throw AppError.notFound('Deletion request not found');

  const resolvedAt =
    input.status && ['RETAINED', 'PROCESSED', 'DISMISSED'].includes(input.status)
      ? new Date()
      : existing.resolvedAt;

  const updated = await prisma.accountDeletionRequest.update({
    where: { id },
    data: {
      ...(input.status ? { status: input.status } : {}),
      ...(input.adminNotes !== undefined ? { adminNotes: input.adminNotes } : {}),
      resolvedAt,
    },
  });

  if (existing.userId) {
    if (input.status === 'PROCESSED') {
      // Only deactivate account after explicit admin approval
      await prisma.$transaction([
        prisma.user.update({
          where: { id: existing.userId },
          data: { isActive: false, fcmToken: null },
        }),
        prisma.worker.updateMany({
          where: { userId: existing.userId },
          data: { isActive: false, status: 'OFFLINE' },
        }),
        prisma.driver.updateMany({
          where: { userId: existing.userId },
          data: { status: 'OFFLINE' },
        }),
      ]);
    } else if (input.reactivateUser || input.status === 'RETAINED') {
      await prisma.$transaction([
        prisma.user.update({ where: { id: existing.userId }, data: { isActive: true } }),
        prisma.worker.updateMany({ where: { userId: existing.userId }, data: { isActive: true } }),
      ]);
    }
    import('@modules/talent/talent-sync.service')
      .then((m) => m.syncWorkerDeactivationByUserId(existing.userId!))
      .catch(() => {});
  }

  return updated;
}



