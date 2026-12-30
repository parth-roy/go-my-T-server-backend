import { prisma } from '@shared/db/prisma';
import { AppError } from '@shared/errors/AppError';
import { logger } from '@shared/logger';
import { appendToGMTSheet } from '@shared/services/googleSheets.service';
import { s3Service } from '@modules/upload/upload.service';
import { formDriverLeadService } from '@modules/form-driver-leads/form-driver-leads.service';
import {
  buildBaseTruckSlug,
  detectRegionalLanguageCode,
  getBilingualPosterGuidance,
  resolveVehicleMeta,
} from './truck-poster.helpers';
import { renderPosterPng, renderStickerPdf, PosterRenderPayload } from './truck-poster.generator';
import { VehicleType, NotificationType } from '@prisma/client';
import { createNotification } from '@modules/notifications/inapp.notification.service';
import { notificationService } from '@modules/notifications/notification.service';
import { enqueueBookingReminder } from '@modules/booking-reminder/booking-reminder.service';

const API_FALLBACK_BASE = 'https://api.gomytruck.com/api/v1';

export interface CreateTruckPosterInput {
  driverName: string;
  phone: string;
  email?: string | null;
  city: string;
  state?: string | null;
  transportHub?: string | null;
  vehicleType?: string | null;
  vehicleNumber?: string | null;
  permitLabel?: string | null;
  sourceChannel: 'WEBSITE_ONBOARDING' | 'WHATSAPP_PARTNER' | 'DRIVER_APP';
  formDriverLeadId?: string | null;
  driverId?: string | null;
  isKycVerified?: boolean;
  preferredLang?: string | null;
}

function vehicleTypeToPreviewCategory(vt: VehicleType): string {
  switch (vt) {
    case VehicleType.TATA_ACE:
    case VehicleType.MINI_TRUCK:
      return 'tata-ace';
    case VehicleType.BOLERO_PICKUP:
      return 'bolero-pickup';
    case VehicleType.ASHOK_LEYLAND_DOST:
      return 'ashok-leyland-dost';
    case VehicleType.TATA_INTRA:
      return 'tata-intra';
    case VehicleType.MAHINDRA_JEETO:
      return 'mahindra-jeeto';
    case VehicleType.THREE_WHEELER:
      return 'three-wheeler';
    case VehicleType.MINI_CLOSED_VAN:
    case VehicleType.LCV_BOX_TRUCK:
      return 'mini-van';
    case VehicleType.TRUCK_14FT:
    case VehicleType.TRUCK_14FT_OPEN:
    case VehicleType.TRUCK_14FT_CLOSED:
      return '14ft';
    case VehicleType.TRUCK_17FT:
    case VehicleType.TRUCK_17FT_CLOSED:
      return '17ft';
    case VehicleType.TRUCK_19FT:
      return '19ft';
    case VehicleType.TRUCK_20FT:
      return '20ft';
    case VehicleType.TRUCK_32FT_OPEN:
    case VehicleType.CONTAINER_32FT:
      return '32ft';
    case VehicleType.TRAILER_40FT_SEMI:
    case VehicleType.TRAILER_40FT_FLATBED:
      return '40ft-trailer';
    default:
      return '14ft';
  }
}

async function resolveUniqueTruckSlug(
  baseSlug: string,
  cleanPhone: string,
  driverId?: string | null,
  formDriverLeadId?: string | null,
): Promise<{ truckSlug: string; existingId: string | null }> {
  // 1. Check by driverId / formDriverLeadId first
  if (driverId || formDriverLeadId) {
    const existingByLink = await prisma.truckPoster.findFirst({
      where: {
        OR: [
          ...(driverId ? [{ driverId }] : []),
          ...(formDriverLeadId ? [{ formDriverLeadId }] : []),
        ],
      },
      select: { id: true, truckSlug: true },
    });
    if (existingByLink) {
      return { truckSlug: existingByLink.truckSlug, existingId: existingByLink.id };
    }
  }

  // 2. Check by same phone + matching baseSlug
  const existingByPhone = await prisma.truckPoster.findFirst({
    where: {
      phone: cleanPhone,
      OR: [{ truckSlug: baseSlug }, { truckSlug: { startsWith: `${baseSlug}-` } }],
    },
    select: { id: true, truckSlug: true },
  });
  if (existingByPhone) {
    return { truckSlug: existingByPhone.truckSlug, existingId: existingByPhone.id };
  }

  // 3. Ensure global uniqueness
  let candidate = baseSlug;
  for (let suffix = 1; suffix <= 20; suffix++) {
    const clash = await prisma.truckPoster.findUnique({
      where: { truckSlug: candidate },
      select: { id: true, phone: true },
    });
    if (!clash) return { truckSlug: candidate, existingId: null };
    if (clash.phone === cleanPhone) return { truckSlug: candidate, existingId: clash.id };
    candidate = `${baseSlug}-${suffix + 1}`;
  }
  return { truckSlug: `${baseSlug}-${Date.now().toString(36).slice(-4).toUpperCase()}`, existingId: null };
}

export async function createOrUpdateTruckPoster(input: CreateTruckPosterInput) {
  const cleanPhone = String(input.phone || '').replace(/\D/g, '').slice(-10);
  if (cleanPhone.length < 10) {
    throw AppError.badRequest('A valid 10-digit mobile number is required to generate truck QR.');
  }

  const driverName = String(input.driverName || '').trim() || 'GoMyTruck Partner';
  const city = String(input.city || '').trim() || 'India';
  const state = input.state ? String(input.state).trim() : null;
  const vehicleNumber = String(input.vehicleNumber || '')
    .toUpperCase()
    .replace(/\s+/g, '')
    .trim();

  const vehicleMeta = resolveVehicleMeta(input.vehicleType);
  const baseSlug = buildBaseTruckSlug(vehicleNumber, cleanPhone);
  const { truckSlug, existingId } = await resolveUniqueTruckSlug(
    baseSlug,
    cleanPhone,
    input.driverId,
    input.formDriverLeadId,
  );
  const truckCode = `GMT-${truckSlug}`;
  const qrTargetUrl = `https://gomytruck.com/t/${truckSlug}`;
  const permitLabel = String(input.permitLabel || '').trim() || 'All India Permit';
  const preferredLang = input.preferredLang || detectRegionalLanguageCode(city, state);

  const renderPayload: PosterRenderPayload = {
    truckSlug,
    truckCode,
    driverName,
    vehicleLabel: vehicleMeta.label,
    capacityLabel: vehicleMeta.capacityLabel,
    city,
    permitLabel,
    stickerSize: vehicleMeta.stickerSize,
    qrTargetUrl,
  };

  // Generate PNG card + Vector PDF in parallel (sub-500ms, zero Chrome/Puppeteer)
  const [pngBuffer, pdfBuffer] = await Promise.all([
    renderPosterPng(renderPayload),
    renderStickerPdf(renderPayload),
  ]);

  const [pngUpload, pdfUpload] = await Promise.all([
    s3Service.uploadDeterministicPublic(`cards/${truckSlug}.png`, pngBuffer, 'image/png'),
    s3Service.uploadDeterministicPublic(`stickers/${truckSlug}.pdf`, pdfBuffer, 'application/pdf'),
  ]);

  const posterPngUrl = pngUpload.success && pngUpload.url
    ? pngUpload.url
    : `${API_FALLBACK_BASE}/trucks/${truckSlug}/poster.png`;
  const stickerPdfUrl = pdfUpload.success && pdfUpload.url
    ? pdfUpload.url
    : `${API_FALLBACK_BASE}/trucks/${truckSlug}/sticker.pdf`;

  const writeData = {
    truckSlug,
    truckCode,
    driverName,
    phone: cleanPhone,
    email: input.email ? String(input.email).trim() : null,
    city,
    state,
    transportHub: input.transportHub ? String(input.transportHub).trim() : null,
    vehicleType: vehicleMeta.vehicleType,
    vehicleLabel: vehicleMeta.label,
    capacityLabel: vehicleMeta.capacityLabel,
    vehicleNumber: vehicleNumber || truckSlug,
    permitLabel,
    stickerSize: vehicleMeta.stickerSize,
    sourceChannel: input.sourceChannel,
    preferredLang,
    posterPngUrl,
    stickerPdfUrl,
    qrTargetUrl,
    isKycVerified: Boolean(input.isKycVerified),
    ...(input.formDriverLeadId ? { formDriverLeadId: input.formDriverLeadId } : {}),
    ...(input.driverId ? { driverId: input.driverId } : {}),
  };

  const poster = existingId
    ? await prisma.truckPoster.update({ where: { id: existingId }, data: writeData })
    : await prisma.truckPoster.create({ data: writeData });

  const guidance = getBilingualPosterGuidance(city, state, preferredLang);

  return {
    poster: {
      id: poster.id,
      truckSlug: poster.truckSlug,
      truckCode: poster.truckCode,
      driverName: poster.driverName,
      city: poster.city,
      state: poster.state,
      vehicleType: poster.vehicleType,
      vehicleLabel: poster.vehicleLabel,
      capacityLabel: poster.capacityLabel,
      vehicleNumber: poster.vehicleNumber,
      permitLabel: poster.permitLabel,
      stickerSize: poster.stickerSize,
      posterPngUrl: poster.posterPngUrl,
      stickerPdfUrl: poster.stickerPdfUrl,
      qrTargetUrl: poster.qrTargetUrl,
      downloadPngUrl: `${API_FALLBACK_BASE}/trucks/${poster.truckSlug}/poster.png`,
      downloadPdfUrl: `${API_FALLBACK_BASE}/trucks/${poster.truckSlug}/sticker.pdf`,
      isKycVerified: poster.isKycVerified,
      preferredLang: poster.preferredLang,
    },
    guidance,
  };
}

/**
 * Resolve or generate the dynamic Truck Poster for an authenticated Driver App user.
 */
export async function getOrCreatePosterForDriverUser(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      driver: {
        include: { vehicle: true },
      },
      addresses: {
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
        take: 1,
      },
    },
  });

  if (!user) throw AppError.notFound('User not found');

  const driver = user.driver;
  const cleanPhone = String(user.phone || '').replace(/\D/g, '').slice(-10);

  // Check if a FormDriverLead exists for this phone for richer city/hub fallback
  const lead = cleanPhone
    ? await prisma.formDriverLead.findFirst({
        where: { phone: { contains: cleanPhone } },
        orderBy: { createdAt: 'desc' },
      })
    : null;

  const existing = driver
    ? await prisma.truckPoster.findFirst({
        where: { OR: [{ driverId: driver.id }, ...(cleanPhone ? [{ phone: cleanPhone }] : [])] },
      })
    : cleanPhone
    ? await prisma.truckPoster.findFirst({ where: { phone: cleanPhone } })
    : null;

  const addr = user.addresses?.[0];
  const resolvedName = user.name || lead?.name || 'GoMyTruck Partner';
  const resolvedCity = addr?.city || lead?.city || existing?.city || 'India';
  const resolvedState = addr?.state || lead?.state || existing?.state || null;
  const resolvedVehicleType = driver?.vehicle?.type || lead?.vehicleType || existing?.vehicleType || 'TATA_ACE';
  const resolvedVehicleNum =
    driver?.vehicle?.registrationNo || lead?.vehicleNumber || existing?.vehicleNumber || '';
  const isKycVerified = Boolean(
    driver?.isDocVerified ||
      driver?.vehicle?.rcVerifStatus === 'VERIFIED' ||
      lead?.status === 'APPROVED',
  );

  // If existing poster already reflects current vehicle & verification, return cleanly without re-uploading
  if (
    existing &&
    existing.driverName === resolvedName &&
    existing.vehicleType === resolveVehicleMeta(String(resolvedVehicleType)).vehicleType &&
    existing.isKycVerified === isKycVerified &&
    existing.posterPngUrl &&
    existing.stickerPdfUrl
  ) {
    if (driver && !existing.driverId) {
      await prisma.truckPoster.update({
        where: { id: existing.id },
        data: { driverId: driver.id },
      }).catch(() => {});
    }
    return {
      poster: {
        ...existing,
        downloadPngUrl: `${API_FALLBACK_BASE}/trucks/${existing.truckSlug}/poster.png`,
        downloadPdfUrl: `${API_FALLBACK_BASE}/trucks/${existing.truckSlug}/sticker.pdf`,
      },
      guidance: getBilingualPosterGuidance(existing.city, existing.state, existing.preferredLang),
    };
  }

  return createOrUpdateTruckPoster({
    driverName: resolvedName,
    phone: cleanPhone,
    email: user.email,
    city: resolvedCity,
    state: resolvedState,
    transportHub: lead?.transportHub || addr?.addressLine1 || null,
    vehicleType: String(resolvedVehicleType),
    vehicleNumber: resolvedVehicleNum,
    permitLabel: driver?.permitTypes ? `Permit: ${driver.permitTypes}` : 'All India Permit',
    sourceChannel: 'DRIVER_APP',
    driverId: driver?.id || null,
    formDriverLeadId: lead?.id || null,
    isKycVerified,
  });
}

/**
 * Public scan endpoint for /t/:truckSlug
 * Logs scan before returning dynamic driver showcase + 3 similar nearby trucks.
 */
export async function getPublicTruckShowcase(rawSlug: string, src?: string, userAgent?: string) {
  const cleanSlug = String(rawSlug || '').trim().toUpperCase();
  if (!cleanSlug) throw AppError.notFound('Truck profile not found');

  const alnum = cleanSlug.replace(/[^A-Z0-9]/g, '');
  const poster = await prisma.truckPoster.findFirst({
    where: {
      OR: [
        { truckSlug: { equals: cleanSlug, mode: 'insensitive' } },
        { vehicleNumber: { equals: alnum, mode: 'insensitive' } },
      ],
    },
  });

  if (!poster) {
    throw AppError.notFound('This truck QR profile was not found.');
  }

  const normalizedSource =
    src === 'qr_print' || src === 'wa_card' ? src : 'direct';

  // Log scan immediately
  await prisma.qrScan.create({
    data: {
      truckPosterId: poster.id,
      truckSlug: poster.truckSlug,
      source: normalizedSource,
      city: poster.city,
      userAgent: userAgent ? userAgent.slice(0, 300) : null,
    },
  }).catch((err) => logger.warn(`[TruckPoster] QrScan write failed: ${err?.message}`));

  // Live KYC + Availability sync from Driver & FormDriverLead tables
  let liveKycVerified = poster.isKycVerified;
  let availability: 'AVAILABLE' | 'BUSY' = 'AVAILABLE';
  let totalTrips = 0;
  let rating = 5.0;

  if (poster.driverId) {
    const driver = await prisma.driver.findUnique({
      where: { id: poster.driverId },
      select: { isDocVerified: true, status: true, totalTrips: true, rating: true, vehicle: { select: { rcVerifStatus: true } } },
    });
    if (driver) {
      liveKycVerified = Boolean(driver.isDocVerified || driver.vehicle?.rcVerifStatus === 'VERIFIED');
      if (driver.status === 'ON_TRIP') availability = 'BUSY';
      totalTrips = driver.totalTrips;
      rating = driver.rating;
    }
  } else if (poster.formDriverLeadId) {
    const lead = await prisma.formDriverLead.findUnique({
      where: { id: poster.formDriverLeadId },
      select: { status: true },
    });
    if (lead?.status === 'APPROVED') {
      liveKycVerified = true;
    }
  }

  // Mask raw phone & full plate suffix cleanly to protect paywall/scraping while showing authentic truck profile
  const cleanVeh = poster.vehicleNumber.replace(/[^A-Z0-9]/g, '');
  const rtoPrefix = cleanVeh.length >= 4 ? `${cleanVeh.slice(0, 2)}-${cleanVeh.slice(2, 4)}-XXXX` : poster.truckSlug;
  const totalScans = await prisma.qrScan.count({ where: { truckPosterId: poster.id } });

  // Fetch 3 similar trucks nearby using existing strict preview query
  const previewCategory = vehicleTypeToPreviewCategory(poster.vehicleType);
  const similarRaw = await formDriverLeadService
    .getDirectDriversPreview(previewCategory, poster.city)
    .catch(() => []);
  const similarTrucks = similarRaw
    .filter((d: any) => d.id !== poster.formDriverLeadId)
    .slice(0, 3);

  return {
    truck: {
      truckSlug: poster.truckSlug,
      truckCode: poster.truckCode,
      driverName: poster.driverName,
      city: poster.city,
      state: poster.state,
      transportHub: poster.transportHub || `${poster.city} Transport Hub`,
      vehicleType: poster.vehicleType,
      vehicleLabel: poster.vehicleLabel,
      capacityLabel: poster.capacityLabel,
      maskedRegNumber: rtoPrefix,
      permitLabel: poster.permitLabel,
      isKycVerified: liveKycVerified,
      availability,
      totalTrips: totalTrips > 0 ? totalTrips : null,
      rating: totalTrips > 0 ? rating : null,
      totalScans,
      posterPngUrl: poster.posterPngUrl,
      stickerPdfUrl: poster.stickerPdfUrl,
      guidance: getBilingualPosterGuidance(poster.city, poster.state, poster.preferredLang),
    },
    similarTrucks,
  };
}

/**
 * Shipper submits a direct booking / enquiry from /t/:truckSlug
 */
export async function bookViaTruckQr(
  rawSlug: string,
  body: {
    customerName: string;
    customerPhone: string;
    pickupLocation?: string;
    dropLocation?: string;
    goodsType?: string;
    notes?: string;
  },
) {
  const cleanSlug = String(rawSlug || '').trim().toUpperCase();
  const cleanCustomerPhone = String(body.customerPhone || '').replace(/\D/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(cleanCustomerPhone)) {
    throw AppError.badRequest('A valid 10-digit Indian mobile number is required.');
  }

  const poster = await prisma.truckPoster.findFirst({
    where: { truckSlug: { equals: cleanSlug, mode: 'insensitive' } },
  });
  if (!poster) throw AppError.notFound('Truck QR profile not found');

  // Mark most recent scan as convertedToLead
  const latestScan = await prisma.qrScan.findFirst({
    where: { truckPosterId: poster.id },
    orderBy: { scannedAt: 'desc' },
  });
  if (latestScan) {
    await prisma.qrScan.update({
      where: { id: latestScan.id },
      data: { convertedToLead: true },
    }).catch(() => {});
  }

  // Persist to central Lead table + existing Google Sheet
  const lead = await prisma.lead.create({
    data: {
      name: String(body.customerName || 'Shipper').trim(),
      phone: cleanCustomerPhone,
      city: poster.city,
      state: poster.state || undefined,
      vehicleType: poster.vehicleLabel,
      role: 'TRUCK_QR_BOOKING',
      sourceUrl: poster.qrTargetUrl,
      notes: [
        `QR Booking for ${poster.truckCode} (${poster.driverName})`,
        body.pickupLocation ? `Pickup: ${body.pickupLocation}` : '',
        body.dropLocation ? `Drop: ${body.dropLocation}` : '',
        body.goodsType ? `Goods: ${body.goodsType}` : '',
        body.notes || '',
      ].filter(Boolean).join(' | '),
    },
  });

  appendToGMTSheet('Truck_Bookings', {
    id: lead.id,
    date: new Date().toISOString().split('T')[0],
    name: lead.name,
    phone: lead.phone,
    city: poster.city,
    vehicleType: poster.vehicleLabel,
    truckCode: poster.truckCode,
    driverName: poster.driverName,
    sourceUrl: poster.qrTargetUrl,
    notes: lead.notes || '',
  }).catch(() => {});

  // Dual-save to WhatsAppInquiry so Driver App Home / Live Booking Loads feed shows it immediately
  const qrBookingNumber = `WB-QR-${Math.floor(100000 + Math.random() * 900000)}`;
  const resolvedPickup = String(body.pickupLocation || poster.city || '').trim() || poster.city;
  const resolvedDrop = String(body.dropLocation || '').trim() || null;

  const qrNotes = [
    `Direct Truck QR Booking (${poster.truckCode} - ${poster.driverName})`,
    body.notes || '',
  ].filter(Boolean).join(' | ');

  await prisma.whatsAppInquiry.create({
    data: {
      inquiryNumber: qrBookingNumber,
      intent: 'TRUCK_QR_BOOKING',
      name: String(body.customerName || 'Shipper').trim(),
      phone: cleanCustomerPhone,
      pickupCity: resolvedPickup,
      dropCity: resolvedDrop,
      vehicleType: poster.vehicleLabel,
      goodsType: body.goodsType ? String(body.goodsType).trim() : 'General Cargo',
      city: poster.city,
      vehicleNumber: poster.vehicleNumber,
      bookingNumber: qrBookingNumber,
      sourceUrl: poster.qrTargetUrl,
      status: 'AVAILABLE',
      notes: qrNotes,
    },
  }).catch((err) => {
    logger.warn(`[TruckPoster] WhatsAppInquiry dual-save failed: ${err?.message}`);
  });

  // Trigger Booking Reminder + Verified Driver Matching (pinning QR truck owner as Slot #1 if verified)
  enqueueBookingReminder({
    inquiryNumber: qrBookingNumber,
    intent: 'TRUCK_QR_BOOKING',
    name: String(body.customerName || 'Shipper').trim(),
    phone: cleanCustomerPhone,
    pickupCity: resolvedPickup,
    dropCity: resolvedDrop,
    vehicleType: poster.vehicleLabel,
    goodsType: body.goodsType ? String(body.goodsType).trim() : 'General Cargo',
    city: poster.city,
    vehicleNumber: poster.vehicleNumber,
    bookingNumber: qrBookingNumber,
    sourceUrl: poster.qrTargetUrl,
    notes: qrNotes,
    preferredDriverId: poster.driverId || null,
    truckCode: poster.truckCode,
  }).catch((err) => {
    logger.warn(`[TruckPoster] Booking reminder enqueue warning: ${err?.message}`);
  });

  // Notify the truck owner / driver directly in Driver App (In-App + FCM Push) if registered
  try {
    let targetUser: { id: string; fcmToken: string | null } | null = null;
    if (poster.driverId) {
      const drv = await prisma.driver.findUnique({
        where: { id: poster.driverId },
        select: { user: { select: { id: true, fcmToken: true } } },
      });
      targetUser = drv?.user || null;
    }
    if (!targetUser && poster.phone) {
      targetUser = await prisma.user.findUnique({
        where: { phone: poster.phone },
        select: { id: true, fcmToken: true },
      });
    }

    if (targetUser) {
      const notifTitle = `🚛 Direct QR Booking (${poster.truckCode})`;
      const notifBody = `${String(body.customerName || 'A customer').trim()} wants to book your ${poster.vehicleLabel} from ${resolvedPickup}${resolvedDrop ? ` to ${resolvedDrop}` : ''}. Open Loads to view & call!`;

      await createNotification(
        targetUser.id,
        notifTitle,
        notifBody,
        NotificationType.BOOKING_STATUS,
        lead.id,
      );

      if (targetUser.fcmToken?.trim()) {
        await notificationService.sendToDevice(targetUser.fcmToken.trim(), {
          title: notifTitle,
          body: notifBody,
          data: {
            type: 'NEW_BOOKING',
            leadId: lead.id,
            bookingNumber: qrBookingNumber,
            truckCode: poster.truckCode,
          },
        });
      }
    }
  } catch (notifErr: any) {
    logger.warn(`[TruckPoster] Driver notification warning: ${notifErr?.message}`);
  }

  return {
    booked: true,
    leadId: lead.id,
    bookingNumber: qrBookingNumber,
    truckCode: poster.truckCode,
    driverName: poster.driverName,
    vehicleLabel: poster.vehicleLabel,
  };
}

/**
 * Render binary PNG or PDF dynamically on-demand for direct downloads.
 */
export async function renderTruckAssetBuffer(rawSlug: string, format: 'png' | 'pdf') {
  const cleanSlug = String(rawSlug || '').trim().toUpperCase();
  const poster = await prisma.truckPoster.findFirst({
    where: { truckSlug: { equals: cleanSlug, mode: 'insensitive' } },
  });
  if (!poster) throw AppError.notFound('Truck poster not found');

  const payload: PosterRenderPayload = {
    truckSlug: poster.truckSlug,
    truckCode: poster.truckCode,
    driverName: poster.driverName,
    vehicleLabel: poster.vehicleLabel,
    capacityLabel: poster.capacityLabel,
    city: poster.city,
    permitLabel: poster.permitLabel,
    stickerSize: poster.stickerSize === '6x6' ? '6x6' : '12x12',
    qrTargetUrl: poster.qrTargetUrl,
  };

  if (format === 'png') {
    const buffer = await renderPosterPng(payload);
    return { buffer, mimeType: 'image/png', filename: `GoMyTruck-Poster-${poster.truckSlug}.png` };
  }
  const buffer = await renderStickerPdf(payload);
  return { buffer, mimeType: 'application/pdf', filename: `GoMyTruck-Sticker-${poster.truckSlug}.pdf` };
}
