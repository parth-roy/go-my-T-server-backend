import { Request, Response, NextFunction } from 'express';
import { prisma } from '@shared/db/prisma';
import { AppError } from '@shared/errors/AppError';
import { appendToSheet, appendToGMTSheet } from '@shared/services/googleSheets.service';
import { s3Service, UploadFolder } from '../upload/upload.service';
import { maskPhone, maskShipperName, maskVehicleNumber, scrubFreeText } from '@shared/utils/piiMask';
import { enqueueBookingReminder } from '@modules/booking-reminder/booking-reminder.service';
import { enqueueMmtBookingReminder } from '@modules/booking-reminder/mmt-reminder.service';
import { resolveMmtCityCoordsStrict } from '@modules/booking-reminder/mmt-lead-parser';

export const createLead = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { 
      name, companyName, email, phone, altPhone, city, state, transportHub, 
      role, vehicleType, vehicleNumber, aadharNumber, dlNumber 
    } = req.body;

    // Handle File Uploads via DO Spaces (S3)
    const files = req.files as Express.Multer.File[] || [];
    const documentUrls: Record<string, string> = {};

    for (const file of files) {
      const uploadResult = await s3Service.uploadFile(
        file.buffer, 
        file.originalname, 
        file.mimetype, 
        UploadFolder.DOCUMENTS
      );
      if (uploadResult.success && uploadResult.url) {
        documentUrls[file.fieldname] = uploadResult.url;
      }
    }

    const lead = await prisma.lead.create({
      data: {
        name: name || '',
        companyName,
        email,
        phone: phone || '',
        altPhone,
        city: city || '',
        state,
        transportHub,
        role: role || '',
        vehicleType,
        vehicleNumber,
        aadharNumber,
        dlNumber,
        profilePhoto: documentUrls['profilePhoto'],
        aadharFront: documentUrls['aadharFront'],
        aadharBack: documentUrls['aadharBack'],
        dlFront: documentUrls['dlFront'],
        dlBack: documentUrls['dlBack'],
        rcBook: documentUrls['rcBook'],
        insurance: documentUrls['insurance'],
      }
    });

    // Map exact columns to match CSV:
    // 1: Lead ID, 2: Reg Date, 3: Name, 4: Email, 5: Phone, 6: Alt Phone, 7: City, 8: State, 9: Hub, 
    // 10: Vehicle Type, 11: Vehicle Num, 12: DL, 13: Aadhaar, 14: Status, 15: Last Contact, 16: Notes, 
    // 17: Doc 1, 18: Doc 2, 19: Doc 3, 20: Doc 4, 21: Doc 5, 22: Doc 6, 23: Doc 7
    appendToSheet('Get_Job_Applicants', {
      id: lead.id,
      date: new Date().toISOString().split('T')[0],
      name: lead.name,
      email: lead.email || '',
      phone: lead.phone,
      altPhone: lead.altPhone || '',
      city: lead.city,
      state: lead.state || '',
      transportHub: lead.transportHub || '',
      vehicleType: lead.vehicleType || '',
      vehicleNumber: lead.vehicleNumber || '',
      dlNumber: lead.dlNumber || '',
      aadharNumber: lead.aadharNumber || '',
      status: 'PENDING',
      lastContact: '',
      notes: '',
      profilePhoto: lead.profilePhoto || '',
      aadharFront: lead.aadharFront || '',
      aadharBack: lead.aadharBack || '',
      dlFront: lead.dlFront || '',
      dlBack: lead.dlBack || '',
      rcBook: lead.rcBook || '',
      insurance: lead.insurance || ''
    }).catch((err: any) => console.error('Sheet append error:', err));

    // ── GoMyTruck sheet routing by role ──────────────────────────────────────
    const roleStr = (lead.role || '').toLowerCase();
    if (roleStr.includes('estimate')) {
      appendToGMTSheet('Estimate_Requests', {
        id:          lead.id,
        name:        lead.name,
        phone:       lead.phone,
        city:        lead.city,                      // pickup city
        dropCity:    req.body.dropCity    || '',
        serviceType: req.body.serviceType || '',
        vehicleType: req.body.vehicleType || lead.vehicleType || '',
        weight:      req.body.weight      || '',
        notes:       req.body.notes       || '',
      }).catch(() => {});
    } else if (roleStr.includes('enterprise')) {
      appendToGMTSheet('Enterprise_Enquiries', {
        id:          lead.id,
        name:        lead.name,
        phone:       lead.phone,
        email:       lead.email || '',
        companyName: lead.companyName || '',
        city:        lead.city,
        notes:       req.body.notes || '',
      }).catch(() => {});
    } else {
      // Fleet Owner / Driver Partner / any other GoMyTruck lead
      appendToGMTSheet('Fleet_Partner_Leads', {
        id:          lead.id,
        name:        lead.name,
        phone:       lead.phone,
        city:        lead.city,
        role:        lead.role || '',
        vehicleType: lead.vehicleType || '',
        state:       lead.state || '',
      }).catch(() => {});
    }

    res.status(201).json({
      success: true,
      message: 'Lead application submitted successfully',
      data: lead
    });
  } catch (error) {
    next(error);
  }
};

export const getLeads = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const status = req.query.status as any;
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 50;
    
    const where: any = status ? { status } : {};
    
    const [leads, total] = await Promise.all([
      prisma.lead.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.lead.count({ where })
    ]);

    res.json({
      success: true,
      data: leads,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    next(error);
  }
};

export const getWorkforceLeads = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const status = req.query.status as any;
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 50;
    
    const where: any = {
      role: { in: ['WORKFORCE', 'EMPLOYER'] },
      ...(status ? { status } : {})
    };
    
    const [leads, total] = await Promise.all([
      prisma.lead.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.lead.count({ where })
    ]);

    res.json({
      success: true,
      data: leads,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    next(error);
  }
};

export const updateLeadStatus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { status, notes } = req.body;

    const lead = await prisma.lead.update({
      where: { id: id as string },
      data: { 
        status,
        ...(notes !== undefined && { notes })
      }
    });

    if (status === 'SUITABLE') {
      const roleStr = lead.role.toLowerCase();
      const isDriver = roleStr.includes('driver') || roleStr.includes('fleet') || roleStr.includes('truck');
      const assignedRole = isDriver ? 'DRIVER' : 'WORKER';

      // Create User if not exists
      let user = await prisma.user.findUnique({ where: { phone: lead.phone } });
      if (!user) {
        user = await prisma.user.create({
          data: {
            phone: lead.phone,
            name: lead.name,
            role: assignedRole,
            whatsappOptIn: false,
          }
        });
      }

      if (isDriver) {
        // Create Driver Profile
        const existingDriver = await prisma.driver.findUnique({ where: { userId: user.id } });
        if (!existingDriver) {
          await prisma.driver.create({
            data: {
              userId: user.id,
              licenseNumber: `PENDING_${user.id}`,
            }
          });
        }
      } else {
        // Create Worker Profile
        const existingWorker = await prisma.worker.findUnique({ where: { userId: user.id } });
        if (!existingWorker) {
          await prisma.worker.create({
            data: {
              userId: user.id,
              isActive: true,
              isDocVerified: false
            }
          });
        }
      }
    }

    res.json({
      success: true,
      message: 'Lead status updated successfully',
      data: lead
    });
  } catch (error) {
    if ((error as any).code === 'P2025') {
      return next(AppError.notFound('Lead not found'));
    }
    next(error);
  }
};

// ── Helper: City Coordinate Geocoding for Workforce Leads ─────────────────
function getCoordinatesForCity(city: string): { lat: number; lng: number } {
  const c = (city || '').toLowerCase().trim();
  if (
    c.includes('bangalore') ||
    c.includes('bengaluru') ||
    c.includes('karnataka') ||
    c.includes('bellandur') ||
    c.includes('koramangala') ||
    c.includes('indiranagar') ||
    c.includes('whitefield') ||
    c.includes('electronic city') ||
    c.includes('hsr layout') ||
    c.includes('marathahalli') ||
    c.includes('benglor')
  ) {
    return { lat: 12.9716, lng: 77.5946 };
  }
  if (c.includes('kolkata') || c.includes('howrah') || c.includes('calcutta') || c.includes('west bengal') || c.includes('salt lake') || c.includes('new town')) return { lat: 22.5726, lng: 88.3639 };
  if (c.includes('mumbai') || c.includes('thane') || c.includes('navi mumbai')) return { lat: 19.0760, lng: 72.8777 };
  if (c.includes('hyderabad') || c.includes('secunderabad')) return { lat: 17.3850, lng: 78.4867 };
  if (c.includes('chennai') || c.includes('madras')) return { lat: 13.0827, lng: 80.2707 };
  if (c.includes('pune')) return { lat: 18.5204, lng: 73.8567 };
  if (c.includes('ahmedabad')) return { lat: 23.0225, lng: 72.5714 };
  if (c.includes('jaipur')) return { lat: 26.9124, lng: 75.7873 };
  if (c.includes('patna')) return { lat: 25.5941, lng: 85.1376 };
  if (c.includes('lucknow')) return { lat: 26.8467, lng: 80.9462 };
  if (c.includes('chandigarh')) return { lat: 30.7333, lng: 76.7794 };
  if (c.includes('gurgaon') || c.includes('gurugram')) return { lat: 28.4595, lng: 77.0266 };
  if (c.includes('noida')) return { lat: 28.5355, lng: 77.3910 };
  if (c.includes('ghaziabad')) return { lat: 28.6692, lng: 77.4538 };
  if (c.includes('faridabad')) return { lat: 28.4089, lng: 77.3178 };
  if (c.includes('delhi')) return { lat: 28.6139, lng: 77.2090 };
  // Default fallback: Delhi NCR center
  return { lat: 28.6139, lng: 77.2090 };
}

// ── Log Workforce WhatsApp Modal submission to DB & Google Sheets ──────────────
export const logWhatsAppMessage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const {
      name,
      phone,
      city,
      intent,
      service,
      location,
      timing,
      count,
      message,
      sourceUrl,
      payoutAmount,
    } = req.body;

    const inquiryNumber = `WF-${Math.floor(100000 + Math.random() * 900000)}`;
    const strictCoords = resolveMmtCityCoordsStrict(city, location);
    const coords = {
      lat: strictCoords.lat,
      lng: strictCoords.lng,
    };

    // Estimate realistic payout amount based on requested service
    let estimatedPayout = 500.0;
    const servLower = (service || '').toLowerCase();
    if (servLower.includes('electric') || servLower.includes('plumb') || servLower.includes('ac')) {
      estimatedPayout = 550.0;
    } else if (servLower.includes('carpent') || servLower.includes('paint')) {
      estimatedPayout = 600.0;
    } else if (servLower.includes('clean') || servLower.includes('helper')) {
      estimatedPayout = 450.0;
    } else if (servLower.includes('load')) {
      estimatedPayout = 500.0;
    }

    // Parse worker count if given in bulk
    let parsedWorkersNeeded = 1;
    if (count && typeof count === 'string') {
      const match = count.match(/\d+/);
      if (match) parsedWorkersNeeded = parseInt(match[0], 10);
    }

    // 1. Save Workforce WhatsApp Inquiry to Database
    const inquiry = await prisma.workforceWhatsAppInquiry.create({
      data: {
        inquiryNumber,
        intent: String(intent || 'HIRE'),
        name: String(name || 'Anonymous'),
        phone: String(phone || ''),
        city: String(city || 'Delhi NCR'),
        service: service ? String(service) : null,
        location: location ? String(location) : null,
        timing: timing ? String(timing) : null,
        count: count ? String(count) : null,
        message: message ? String(message) : null,
        sourceUrl: sourceUrl ? String(sourceUrl) : null,
        status: 'AVAILABLE',
        latitude: coords.lat,
        longitude: coords.lng,
        payoutAmount: Number(payoutAmount) || estimatedPayout,
        workersNeeded: parsedWorkersNeeded,
      },
    });

    // 2. Dual-save to Lead table for CRM & Admin panel visibility
    try {
      await prisma.lead.create({
        data: {
          name: String(name || 'Anonymous'),
          phone: String(phone || ''),
          city: String(city || 'Delhi NCR'),
          role: 'WORKFORCE_WHATSAPP_INQUIRY',
          notes: `[${inquiryNumber}] Intent: ${intent || 'HIRE'} | Service: ${service || 'General'} | Loc: ${location || 'N/A'} | Timing: ${timing || 'N/A'}`,
          status: 'PENDING',
        },
      });
    } catch (dualErr) {
      console.error('[leads.controller] Workforce lead dual-save warning:', dualErr);
    }

    // 3. Route booking intents (HIRE / BULK / ITI_HIRE) through verified-worker matcher + Calendar/Tasks reminder.
    // Non-booking intents (JOIN / ITI_JOB_APPLY / SUPPORT / ITI_BENCHMARK) append raw row only.
    const isTestReminder = String(req.headers['x-test-reminder'] || '').toLowerCase() === 'true';
    const reminderResult = await enqueueMmtBookingReminder({
      inquiryNumber,
      intent: String(intent || 'HIRE'),
      name: String(name || 'Anonymous'),
      phone: String(phone || ''),
      city: city ? String(city) : '',
      service: service ? String(service) : null,
      location: location ? String(location) : null,
      timing: timing ? String(timing) : null,
      count: count ? String(count) : null,
      message: message ? String(message) : null,
      sourceUrl: sourceUrl ? String(sourceUrl) : null,
      payoutAmount: Number(payoutAmount) || estimatedPayout,
      workersNeeded: parsedWorkersNeeded,
      createdAt: inquiry.createdAt,
      isTestReminder,
    });

    if (!reminderResult.queued) {
      appendToSheet('WhatsApp_Messages', {
        inquiryNumber,
        name:      name      || '',
        phone:     phone     || '',
        city:      city      || '',
        intent:    intent    || '',
        service:   service   || '',
        location:  location  || '',
        timing:    timing    || '',
        count:     count     || '',
        message:   message   || '',
        sourceUrl: sourceUrl || '',
        matchStatus: 'SKIPPED (NON_BOOKING)',
      }).catch((err: any) => console.error('[leads.controller] Sheet append error:', err));
    }

    // Respond with structured data
    res.status(200).json({
      success: true,
      message: 'Workforce inquiry logged and saved to Database',
      data: {
        id: inquiry.id,
        inquiryNumber: inquiry.inquiryNumber,
        status: inquiry.status,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const logGMTWhatsAppMessage = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const {
      intent,
      name,
      phone,
      email,
      pickupCity,
      dropCity,
      vehicleType,
      goodsType,
      city,
      partnerCity,
      enterpriseCity,
      vehicleNumber,
      companyName,
      monthlyRequirement,
      bookingNumber,
      query,
      sourceUrl,
      notes,
      pickupTime,
      pickupDateTime,
      ...rest
    } = req.body;

    // Generate unique human-readable WhatsApp inquiry number (e.g. WA-102938)
    const inquiryNumber = (bookingNumber && typeof bookingNumber === 'string' && bookingNumber.startsWith('WA-'))
      ? bookingNumber
      : `WA-${Math.floor(100000 + Math.random() * 900000)}`;

    const resolvedCity = city || partnerCity || enterpriseCity || pickupCity || null;
    const effectiveTiming = pickupTime || (pickupDateTime ? String(pickupDateTime) : null);
    const effectiveNotes = effectiveTiming
      ? `Pickup Timing: ${effectiveTiming}${notes ? ` | ${notes}` : ''}`
      : notes ? String(notes) : null;

    // Reject duplicate/identical pickup and drop location
    if (pickupCity && dropCity) {
      const normPickup = String(pickupCity).trim().toLowerCase().replace(/\s+hub$/i, '').replace(/[\s,.-]+/g, ' ');
      const normDrop = String(dropCity).trim().toLowerCase().replace(/\s+hub$/i, '').replace(/[\s,.-]+/g, ' ');
      if (normPickup === normDrop && normPickup.length > 0) {
        return res.status(400).json({
          success: false,
          message: 'Pickup and drop location cannot be the same. Please choose a different destination.',
        });
      }
    }

    // 1. Save WhatsApp inquiry into PostgreSQL via Prisma
    const inquiry = await prisma.whatsAppInquiry.create({
      data: {
        inquiryNumber,
        intent: String(intent || 'WhatsApp Inquiry'),
        name: String(name || 'Anonymous'),
        phone: String(phone || ''),
        email: email ? String(email) : null,
        pickupCity: pickupCity ? String(pickupCity) : null,
        dropCity: dropCity ? String(dropCity) : null,
        vehicleType: vehicleType ? String(vehicleType) : null,
        goodsType: goodsType ? String(goodsType) : null,
        city: resolvedCity ? String(resolvedCity) : null,
        vehicleNumber: vehicleNumber ? String(vehicleNumber) : null,
        companyName: companyName ? String(companyName) : null,
        monthlyRequirement: monthlyRequirement ? String(monthlyRequirement) : null,
        bookingNumber: bookingNumber ? String(bookingNumber) : inquiryNumber,
        query: query ? String(query) : null,
        sourceUrl: sourceUrl ? String(sourceUrl) : null,
        notes: effectiveNotes,
        status: 'AVAILABLE',
      },
    });

    // 2. Dual-save to Lead table for instant Admin visibility across legacy panels
    try {
      await prisma.lead.create({
        data: {
          name: String(name || 'Anonymous'),
          phone: String(phone || ''),
          email: email ? String(email) : null,
          city: String(pickupCity || resolvedCity || 'All Cities'),
          role: 'WHATSAPP_INQUIRY',
          companyName: companyName ? String(companyName) : null,
          vehicleType: vehicleType ? String(vehicleType) : null,
          vehicleNumber: vehicleNumber ? String(vehicleNumber) : null,
          notes: `[${inquiryNumber}] Intent: ${intent || 'N/A'}${effectiveTiming ? ` | Timing: ${effectiveTiming}` : ''}${pickupCity ? ` | Route: ${pickupCity} -> ${dropCity || ''}` : ''}${goodsType ? ` | Goods: ${goodsType}` : ''}${query ? ` | Query: ${query}` : ''}`,
          status: 'PENDING',
        },
      });
    } catch (dualErr) {
      console.error('[leads.controller] Lead dual-save non-fatal warning:', dualErr);
    }

    // 3. Booking Reminder + Verified Driver Matching pipeline (or raw Sheet append for non-booking intents)
    const sheetRowPayload = {
      inquiryNumber,
      intent: intent || '',
      name: name || '',
      phone: phone || '',
      email: email || '',
      pickupCity: pickupCity || '',
      dropCity: dropCity || '',
      vehicleType: vehicleType || '',
      goodsType: goodsType || '',
      city: resolvedCity || '',
      vehicleNumber: vehicleNumber || '',
      companyName: companyName || '',
      monthlyRequirement: monthlyRequirement || '',
      bookingNumber: inquiryNumber,
      query: query || '',
      sourceUrl: sourceUrl || '',
      notes: effectiveNotes || '',
      ...rest,
    };

    enqueueBookingReminder(sheetRowPayload)
      .then((res) => {
        // Non-booking intents (Driver Partner, Fleet Owner, Support), test/dup skips, or disabled kill-switch
        // still append directly to Google Sheets as before — preventing double appends on queued bookings.
        if (!res.queued) {
          return appendToGMTSheet('WhatsApp_Enquiries', sheetRowPayload);
        }
      })
      .catch((sheetErr) => {
        console.error('[leads.controller] GMT booking reminder/sheet error:', sheetErr);
        appendToGMTSheet('WhatsApp_Enquiries', sheetRowPayload).catch(() => {});
      });

    // Return structured response
    res.status(200).json({
      success: true,
      message: 'Inquiry saved successfully to Database & Sheets',
      data: {
        id: inquiry.id,
        inquiryNumber: inquiry.inquiryNumber,
        status: inquiry.status,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Driver-end API: Fetches available WhatsApp booking inquiries formatted for LoadItem in Driver App
 */
export const getDriverWhatsAppLeads = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { status = 'AVAILABLE', city, vehicleType, limit = '50', page = '1' } = req.query;
    const take = Math.min(Number(limit) || 50, 100);
    const skip = ((Number(page) || 1) - 1) * take;

    const where: any = {};
    if (status && status !== 'ALL') {
      where.status = String(status);
    }

    // Only show active/non-expired WhatsApp leads to drivers (leads older than 96 hours / 4 days expire automatically)
    if (!status || status === 'AVAILABLE') {
      where.createdAt = {
        gte: new Date(Date.now() - 96 * 60 * 60 * 1000), // 96h (4 days) SLA expiry window
      };
    }

    if (city && typeof city === 'string' && city.trim() !== '' && city.toLowerCase() !== 'all') {
      where.OR = [
        { pickupCity: { contains: city.trim(), mode: 'insensitive' } },
        { dropCity: { contains: city.trim(), mode: 'insensitive' } },
        { city: { contains: city.trim(), mode: 'insensitive' } },
      ];
    }

    if (vehicleType && typeof vehicleType === 'string' && vehicleType.trim() !== '' && vehicleType.toLowerCase() !== 'all') {
      where.vehicleType = { contains: vehicleType.trim(), mode: 'insensitive' };
    }

    const [items, total] = await Promise.all([
      prisma.whatsAppInquiry.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take,
        skip,
      }),
      prisma.whatsAppInquiry.count({ where }),
    ]);

    const isAuthenticatedPartner = Boolean(
      req.user && ['DRIVER', 'FLEET_OWNER', 'ADMIN', 'MIDDLEMAN'].includes(String(req.user.role))
    );

    const formatted = items.map((item) => {
      const rawPickup = (item.pickupCity || item.city || '').trim();
      const rawDrop = (item.dropCity || '').trim();

      const normP = rawPickup.toLowerCase().replace(/\s+hub$/i, '').replace(/[\s,.-]+/g, ' ');
      const normD = rawDrop.toLowerCase().replace(/\s+hub$/i, '').replace(/[\s,.-]+/g, ' ');

      const isSameLocation = Boolean(normP && normD && normP === normD);

      let pickup: string;
      let drop: string;

      if (!rawPickup && !rawDrop) {
        pickup = 'Hub Location';
        drop = 'Delivery Point';
      } else if (isSameLocation) {
        // Historical leads with identical pickup and drop
        const baseName = rawPickup.replace(/\s+Hub$/i, '').trim();
        pickup = `${baseName} (Pickup Point)`;
        drop = `${baseName} (Local Delivery)`;
      } else {
        if (!rawPickup) {
          pickup = 'Hub Location';
        } else if (rawPickup.toLowerCase().endsWith('hub') || rawPickup.includes(',')) {
          pickup = rawPickup;
        } else {
          pickup = `${rawPickup} Hub`;
        }

        if (!rawDrop) {
          drop = 'Delivery Point';
        } else if (rawDrop.toLowerCase().endsWith('hub') || rawDrop.includes(',')) {
          drop = rawDrop;
        } else {
          drop = `${rawDrop} Hub`;
        }
      }

      // Extract pickup timing from notes or query
      let parsedPickupTime = 'Flexible / Standard';
      const textToSearch = `${item.notes || ''} ${item.query || ''}`;
      if (textToSearch.includes('Pickup Timing:')) {
        const match = textToSearch.match(/Pickup Timing:\s*([^|\n]+)/i);
        if (match && match[1]) {
          const val = match[1].trim();
          if (val && !val.includes('[Not Specified') && !val.includes('[Not Selected')) {
            parsedPickupTime = val;
          }
        }
      } else if (textToSearch.includes('Pickup:')) {
        const match = textToSearch.match(/Pickup:\s*([^|\n]+)/i);
        if (match && match[1]) {
          const val = match[1].trim();
          if (val && !val.includes('[Not Specified') && !val.includes('[Not Selected')) {
            parsedPickupTime = val;
          }
        }
      }

      const isQrBooking =
        item.intent === 'TRUCK_QR_BOOKING' ||
        (item.inquiryNumber && item.inquiryNumber.startsWith('WB-'));

      return {
        id: item.id,
        bookingNumber: item.inquiryNumber, // WA- => WhatsApp Lead badge; WB- => Web Booking badge
        sourceBookingId: item.id,
        bookingId: item.id,
        source: isQrBooking ? 'GMT_WEB' : 'WHATSAPP',
        bookingMode: isQrBooking ? 'GMT_QR_BOOKING' : 'WHATSAPP_LEAD',
        pickupAddress: pickup,
        pickup: pickup,
        pickupCity: item.pickupCity || item.city || 'All Cities',
        pickupArea: item.pickupCity || item.city || 'Local Area',
        pickupDistrict: item.pickupCity || item.city || 'Local Area',
        pickupState: 'N/A',
        state: 'N/A',
        dropAddress: drop,
        dropoffAddress: drop,
        drop: drop,
        dropCity: item.dropCity || (isSameLocation ? `${item.pickupCity || ''} (Local)` : 'All Cities'),
        dropoffCity: item.dropCity || (isSameLocation ? `${item.pickupCity || ''} (Local)` : 'All Cities'),
        dropArea: item.dropCity || 'Local Area',
        dropoffDistrict: item.dropCity || 'Local Area',
        dropState: 'N/A',
        dropoffState: 'N/A',
        estimatedDistance: null,
        distanceKm: null,
        estimatedDistanceKm: null,
        vehicleType: item.vehicleType || 'Commercial Truck',
        truckType: item.vehicleType || 'Commercial Truck',
        goodsType: item.goodsType || 'General Cargo',
        goodsWeightKg: null,
        weightKg: null,
        totalFare: null,
        price: null,
        customerBudget: null,
        quotedAmount: null,
        grandTotal: null,
        status: item.status,
        brokerStatus: item.status,
        customerName: isAuthenticatedPartner ? item.name : maskShipperName(item.name, item.companyName),
        customerPhone: isAuthenticatedPartner ? item.phone : maskPhone(item.phone),
        receiverPhone: isAuthenticatedPartner ? item.phone : maskPhone(item.phone),
        notes: isAuthenticatedPartner
          ? (item.query || item.notes || `WhatsApp Direct Lead: ${item.intent}`)
          : scrubFreeText(item.query || item.notes || `Verified freight inquiry: ${item.intent}`),
        handlingInstructions: item.goodsType ? `Cargo: ${item.goodsType}` : undefined,
        specialInstructions: isAuthenticatedPartner
          ? (item.query || item.notes || undefined)
          : (item.query || item.notes ? scrubFreeText(item.query || item.notes) : undefined),
        pickupTime: parsedPickupTime,
        isUrgent: parsedPickupTime.toLowerCase().includes('immediate') || parsedPickupTime.toLowerCase().includes('urgent'),
        hasLoadingService: false,
        laborRequired: false,
        createdAt: item.createdAt.toISOString(),
        intent: item.intent,
        inquiryNumber: item.inquiryNumber,
        assignedDriverId: isAuthenticatedPartner ? item.assignedDriverId : null,
        companyName: isAuthenticatedPartner ? item.companyName : null,
        monthlyRequirement: item.monthlyRequirement,
        vehicleNumber: isAuthenticatedPartner ? item.vehicleNumber : maskVehicleNumber(item.vehicleNumber),
        sourceUrl: isAuthenticatedPartner ? item.sourceUrl : null,
        isMasked: !isAuthenticatedPartner,
      };
    });

    res.status(200).json({
      success: true,
      count: formatted.length,
      total,
      page: Number(page) || 1,
      limit: take,
      data: formatted,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Driver-end API: Get single WhatsApp lead details
 */
export const getWhatsAppInquiryById = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    const inquiry = await prisma.whatsAppInquiry.findUnique({
      where: { id },
    });

    if (!inquiry) {
      return next(AppError.notFound('WhatsApp lead not found'));
    }

    const isAuthenticatedPartner = Boolean(
      req.user && ['DRIVER', 'FLEET_OWNER', 'ADMIN', 'MIDDLEMAN'].includes(String(req.user.role))
    );

    const safeData = isAuthenticatedPartner
      ? inquiry
      : {
          id: inquiry.id,
          inquiryNumber: inquiry.inquiryNumber,
          intent: inquiry.intent,
          name: maskShipperName(inquiry.name, inquiry.companyName),
          phone: maskPhone(inquiry.phone),
          email: null,
          pickupCity: inquiry.pickupCity || inquiry.city,
          dropCity: inquiry.dropCity,
          vehicleType: inquiry.vehicleType,
          goodsType: inquiry.goodsType,
          city: inquiry.city,
          vehicleNumber: maskVehicleNumber(inquiry.vehicleNumber),
          companyName: null,
          monthlyRequirement: inquiry.monthlyRequirement,
          bookingNumber: inquiry.bookingNumber,
          query: scrubFreeText(inquiry.query),
          status: inquiry.status,
          notes: scrubFreeText(inquiry.notes),
          createdAt: inquiry.createdAt,
          isMasked: true,
        };

    res.status(200).json({
      success: true,
      data: safeData,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Driver-end API: Accept / claim a WhatsApp lead
 */
export const acceptDriverWhatsAppLead = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    const driverId = req.user?.id;

    if (!driverId) {
      return next(AppError.unauthorized('Driver authentication required'));
    }

    const existing = await prisma.whatsAppInquiry.findUnique({
      where: { id },
    });

    if (!existing) {
      return next(AppError.notFound('WhatsApp lead not found'));
    }

    if (existing.status !== 'AVAILABLE') {
      return next(AppError.badRequest(`This lead is already ${existing.status.toLowerCase()}`));
    }

    const updated = await prisma.whatsAppInquiry.update({
      where: { id },
      data: {
        status: 'ASSIGNED',
        assignedDriverId: driverId,
      },
    });

    res.status(200).json({
      success: true,
      message: 'Lead successfully accepted by driver',
      data: {
        id: updated.id,
        inquiryNumber: updated.inquiryNumber,
        status: updated.status,
        assignedDriverId: updated.assignedDriverId,
        customerName: updated.name,
        customerPhone: updated.phone,
        pickupCity: updated.pickupCity,
        dropCity: updated.dropCity,
        goodsType: updated.goodsType,
        vehicleType: updated.vehicleType,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Admin API: List WhatsApp inquiries with filtering and pagination
 */
export const getAdminWhatsAppInquiries = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { status, limit = '50', page = '1' } = req.query;
    const take = Math.min(Number(limit) || 50, 100);
    const skip = ((Number(page) || 1) - 1) * take;

    const where: any = {};
    if (status && status !== 'ALL') {
      where.status = String(status);
    }

    const [items, total] = await Promise.all([
      prisma.whatsAppInquiry.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take,
        skip,
      }),
      prisma.whatsAppInquiry.count({ where }),
    ]);

    res.status(200).json({
      success: true,
      total,
      page: Number(page) || 1,
      limit: take,
      data: items,
    });
  } catch (error) {
    next(error);
  }
};
