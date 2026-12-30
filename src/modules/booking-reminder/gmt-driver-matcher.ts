import { prisma } from '@shared/db/prisma';
import { getRedis } from '@config/redis';
import { env } from '@config/env';
import { logger } from '@shared/logger';
import { canonicalizeState, canonicalizeVehicle, isValidIndianMobile, normalizeIndianPhone } from '@shared/utils/piiMask';
import { isFallbackCoordinate } from '@shared/geo/indianCities';
import { classifyVehicleCode, extractRtoState, normalizeCityName, resolveCityCoordsStrict } from './lead-parser';
import type {
  MatchedDriverCandidate,
  MatchResult,
  MatchTier,
  NormalizedBookingLead,
  VehicleClass,
} from './types';

/**
 * STRICT DATA INTEGRITY GUARANTEE:
 * This module NEVER imports, queries, or references FormDriverLead (`form_driver_leads`)
 * or FormGigLead (`form_gig_leads`). Only verified real drivers, verified fleet owners,
 * and (ONLY when GMT_REMINDER_INCLUDE_TIER3=true) real WhatsApp Driver Partner applicants
 * are ever considered.
 */

const CACHE_KEY = 'gmt:verified_drivers_pool:v1';
const CACHE_TTL_SEC = 60;
const TOP_MATCHES_LIMIT = 10;

interface PoolDriverRecord {
  id: string;
  source: 'DRIVER_DB' | 'FLEET_DB';
  tier: MatchTier;
  name: string;
  phone: string;
  vehicleCode: string;
  vehicleLabel: string;
  vehicleNumber: string;
  vehicleClass: VehicleClass;
  bodyPreference: 'OPEN' | 'CLOSED' | 'ANY';
  capacityKg: number | null;
  availabilityStatus: string;
  lat: number | null;
  lng: number | null;
  city: string;
  state: string;
  locationSource: MatchedDriverCandidate['locationSource'];
  lastLocationAt: string | null;
  rating: number | null;
  totalTrips: number;
}

const VEHICLE_RANK_ORDER: Record<VehicleClass, number> = {
  MINI: 1,
  LCV: 2,
  ICV_HCV: 3,
  TRAILER: 4,
  ANY: 0,
};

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

/** Vehicle compatibility matrix returning 0 (exclude) .. 1 (exact match) */
function computeVehicleScore(
  lead: NormalizedBookingLead,
  cand: { vehicleCode: string; vehicleClass: VehicleClass; bodyPreference: string; capacityKg: number | null },
): { score: number; tag?: string } {
  if (lead.vehicleClass === 'ANY' || !lead.vehicleRequestedCode || lead.vehicleRequestedCode === 'COMMERCIAL_TRUCK') {
    return { score: cand.vehicleCode ? 0.75 : 0.4 };
  }
  if (!cand.vehicleCode || cand.vehicleClass === 'ANY') {
    return { score: 0.25, tag: 'NO_VEHICLE_ON_PROFILE' };
  }
  if (cand.vehicleCode === lead.vehicleRequestedCode) {
    return { score: 1.0, tag: 'EXACT_VEHICLE' };
  }

  const reqRank = VEHICLE_RANK_ORDER[lead.vehicleClass];
  const candRank = VEHICLE_RANK_ORDER[cand.vehicleClass];

  // Weight guard
  if (lead.weightKg && cand.capacityKg && cand.capacityKg < lead.weightKg * 0.85) {
    return { score: 0.0 };
  }

  if (candRank === reqRank) {
    const bodyMatch =
      lead.vehicleBodyPreference === 'ANY' ||
      cand.bodyPreference === 'ANY' ||
      lead.vehicleBodyPreference === cand.bodyPreference;
    return bodyMatch
      ? { score: 0.9, tag: 'SAME_CLASS' }
      : { score: 0.55, tag: 'DIFF_BODY_TYPE' };
  }
  if (candRank === reqRank + 1) {
    return { score: 0.75, tag: 'LARGER_UPGRADE' };
  }
  if (reqRank === 2 && candRank === 1) {
    // Allow MINI for LCV only if load is light or weight unspecified
    if (!lead.weightKg || lead.weightKg <= 900) return { score: 0.4, tag: 'LIGHTER_ALT' };
    return { score: 0.0 };
  }
  if (reqRank === 3 && candRank === 2) {
    // Sparse heavy-truck escalation: labeled clearly so ops confirms payload
    return { score: 0.35, tag: 'LIGHTER_ALT_NO_HEAVY' };
  }
  return { score: 0.0 };
}

function formatLocationAge(iso: string | null): string {
  if (!iso) return 'GPS time unknown';
  const hrs = Math.round((Date.now() - new Date(iso).getTime()) / 3600000);
  if (hrs < 1) return 'GPS <1h ago';
  if (hrs < 24) return `GPS ${hrs}h ago`;
  const days = Math.round(hrs / 24);
  return `GPS ${days}d ago`;
}

/** Bust Redis pool cache immediately when an admin approves/revokes a driver */
export async function invalidateVerifiedDriversCache(): Promise<void> {
  try {
    const redis = getRedis();
    if (redis && redis.status === 'ready') {
      await redis.del(CACHE_KEY);
    }
  } catch (err: any) {
    logger.debug(`[BookingReminder] Cache invalidation skipped: ${err?.message}`);
  }
}

/**
 * Loads the live verified driver + verified fleet supply pool with 5-level location enrichment.
 * Cached in Redis for 60s to handle 200+ daily inquiries with negligible DB load.
 */
async function loadVerifiedDriverPool(): Promise<PoolDriverRecord[]> {
  try {
    const redis = getRedis();
    if (redis && redis.status === 'ready') {
      const cached = await redis.get(CACHE_KEY);
      if (cached) {
        return JSON.parse(cached) as PoolDriverRecord[];
      }
    }
  } catch {
    // Fall through to live DB query
  }

  // Strictly real, active, verified drivers — zero FormDriverLead / FormGigLead access!
  const [drivers, fleetDrivers, waDriverCities, posters] = await Promise.all([
    prisma.driver.findMany({
      where: {
        isActive: true,
        isDocVerified: true,
        status: { in: ['AVAILABLE', 'OFFLINE'] },
      },
      select: {
        id: true,
        status: true,
        rating: true,
        totalTrips: true,
        dlVerifStatus: true,
        currentLat: true,
        currentLng: true,
        lastLocationAt: true,
        user: {
          select: {
            name: true,
            phone: true,
            addresses: {
              select: { city: true, state: true, latitude: true, longitude: true },
              take: 1,
            },
          },
        },
        vehicle: {
          select: {
            type: true,
            registrationNo: true,
            capacityKg: true,
            rcVerifStatus: true,
          },
        },
        documents: {
          select: { status: true },
        },
      },
    }),
    prisma.fleetDriver.findMany({
      where: {
        isActive: true,
        fleetOwner: { isActive: true, isVerified: true },
      },
      select: {
        driverId: true,
        currentTrucks: {
          where: { isActive: true },
          select: {
            type: true,
            registrationNo: true,
            capacityKg: true,
            currentLat: true,
            currentLng: true,
            lastLocationAt: true,
          },
          take: 1,
        },
      },
    }),
    // Enrichment ONLY for verified drivers missing GPS/address
    prisma.whatsAppInquiry.findMany({
      where: { intent: { contains: 'Driver', mode: 'insensitive' } },
      select: { phone: true, city: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    }),
    // Enrichment ONLY for verified drivers missing GPS/address
    prisma.truckPoster.findMany({
      select: { driverId: true, phone: true, city: true, state: true },
    }),
  ]);

  // Lookup maps for location enrichment
  const waCityByPhone = new Map<string, string>();
  for (const w of waDriverCities) {
    const p = normalizeIndianPhone(w.phone);
    if (isValidIndianMobile(p) && w.city?.trim() && !waCityByPhone.has(p)) {
      waCityByPhone.set(p, w.city.trim());
    }
  }
  const posterByDriverId = new Map<string, { city: string; state: string | null }>();
  const posterByPhone = new Map<string, { city: string; state: string | null }>();
  for (const ps of posters) {
    if (ps.driverId && ps.city?.trim()) posterByDriverId.set(ps.driverId, { city: ps.city.trim(), state: ps.state });
    const p = normalizeIndianPhone(ps.phone);
    if (isValidIndianMobile(p) && ps.city?.trim() && !posterByPhone.has(p)) {
      posterByPhone.set(p, { city: ps.city.trim(), state: ps.state });
    }
  }
  const fleetTruckByDriverId = new Map<string, (typeof fleetDrivers)[number]['currentTrucks'][number]>();
  for (const fd of fleetDrivers) {
    if (fd.currentTrucks[0]) fleetTruckByDriverId.set(fd.driverId, fd.currentTrucks[0]);
  }

  const seenPhones = new Set<string>();
  const pool: PoolDriverRecord[] = [];

  for (const d of drivers) {
    // Hard skip drivers with any REJECTED document
    if (d.documents.some((doc) => doc.status === 'REJECTED')) continue;

    const phone = normalizeIndianPhone(d.user?.phone);
    if (!isValidIndianMobile(phone) || seenPhones.has(phone)) continue;
    seenPhones.add(phone);

    const fleetTruck = fleetTruckByDriverId.get(d.id);
    const vehicle = d.vehicle || fleetTruck || null;
    const isTier1 =
      Boolean(d.vehicle) &&
      d.dlVerifStatus === 'VERIFIED' &&
      d.vehicle?.rcVerifStatus === 'VERIFIED';

    const rawVehType = vehicle?.type || '';
    const vMeta = rawVehType ? canonicalizeVehicle(rawVehType) : null;
    const vCls = rawVehType ? classifyVehicleCode(rawVehType) : { vehicleClass: 'ANY' as VehicleClass, bodyPreference: 'ANY' as const };

    // 5-level location cascade
    let lat: number | null = null;
    let lng: number | null = null;
    let city = '';
    let state = '';
    let locationSource: MatchedDriverCandidate['locationSource'] = 'UNKNOWN';
    let lastLocationAt: string | null = d.lastLocationAt ? d.lastLocationAt.toISOString() : null;

    const candLat = d.currentLat ?? fleetTruck?.currentLat ?? null;
    const candLng = d.currentLng ?? fleetTruck?.currentLng ?? null;
    const hasRealGps =
      candLat != null &&
      candLng != null &&
      Number.isFinite(candLat) &&
      Number.isFinite(candLng) &&
      !isFallbackCoordinate(candLat, candLng);

    if (hasRealGps) {
      lat = candLat!;
      lng = candLng!;
      locationSource = 'GPS';
    } else if (d.user?.addresses?.[0]?.city?.trim()) {
      city = normalizeCityName(d.user.addresses[0].city);
      state = canonicalizeState(d.user.addresses[0].state, city);
      const addrLat = d.user.addresses[0].latitude;
      const addrLng = d.user.addresses[0].longitude;
      if (addrLat && addrLng && !isFallbackCoordinate(addrLat, addrLng)) {
        lat = addrLat;
        lng = addrLng;
      } else {
        const res = resolveCityCoordsStrict(city);
        if (res) {
          lat = res.lat;
          lng = res.lng;
        }
      }
      locationSource = 'SAVED_ADDRESS';
    } else if (waCityByPhone.has(phone)) {
      city = normalizeCityName(waCityByPhone.get(phone)!);
      state = canonicalizeState('', city) || (vehicle?.registrationNo ? extractRtoState(vehicle.registrationNo)?.state || '' : '');
      const res = resolveCityCoordsStrict(city);
      if (res) {
        lat = res.lat;
        lng = res.lng;
      }
      locationSource = 'WA_CITY';
    } else if (posterByDriverId.has(d.id) || posterByPhone.has(phone)) {
      const ps = posterByDriverId.get(d.id) || posterByPhone.get(phone)!;
      city = normalizeCityName(ps.city);
      state = canonicalizeState(ps.state, city) || (vehicle?.registrationNo ? extractRtoState(vehicle.registrationNo)?.state || '' : '');
      const res = resolveCityCoordsStrict(city);
      if (res) {
        lat = res.lat;
        lng = res.lng;
      }
      locationSource = 'POSTER_CITY';
    } else if (vehicle?.registrationNo) {
      const rto = extractRtoState(vehicle.registrationNo);
      if (rto) {
        state = rto.state;
        locationSource = 'RTO_STATE';
      }
    }

    pool.push({
      id: d.id,
      source: fleetTruck && !d.vehicle ? 'FLEET_DB' : 'DRIVER_DB',
      tier: isTier1 ? 'TIER_1_VERIFIED_READY' : 'TIER_2_VERIFIED_PARTIAL',
      name: String(d.user?.name || 'Verified Driver').trim(),
      phone,
      vehicleCode: vMeta?.code || '',
      vehicleLabel: vMeta?.label || 'Vehicle Not Linked',
      vehicleNumber: vehicle?.registrationNo ? String(vehicle.registrationNo).toUpperCase() : '—',
      vehicleClass: vCls.vehicleClass,
      bodyPreference: vCls.bodyPreference,
      capacityKg: vehicle?.capacityKg ?? null,
      availabilityStatus: d.status,
      lat,
      lng,
      city,
      state,
      locationSource,
      lastLocationAt,
      rating: d.rating ?? null,
      totalTrips: d.totalTrips ?? 0,
    });
  }

  try {
    const redis = getRedis();
    if (redis && redis.status === 'ready') {
      await redis.set(CACHE_KEY, JSON.stringify(pool), 'EX', CACHE_TTL_SEC);
    }
  } catch {
    // Non-fatal
  }

  return pool;
}

/** Optional Tier 3 backup: ONLY called when GMT_REMINDER_INCLUDE_TIER3=true AND < 3 Tier 1+2 matched */
async function loadTier3WaBackup(
  lead: NormalizedBookingLead,
  excludePhones: Set<string>,
): Promise<MatchedDriverCandidate[]> {
  const rows = await prisma.whatsAppInquiry.findMany({
    where: {
      intent: { contains: 'Driver', mode: 'insensitive' },
    },
    select: { id: true, name: true, phone: true, city: true, vehicleType: true, vehicleNumber: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
    take: 300,
  });

  const out: MatchedDriverCandidate[] = [];
  const seen = new Set<string>(excludePhones);
  const targetCityLow = lead.pickupCity.toLowerCase();
  const targetStateLow = lead.pickupState.toLowerCase();

  for (const r of rows) {
    const p = normalizeIndianPhone(r.phone);
    if (!isValidIndianMobile(p) || seen.has(p)) continue;
    const city = normalizeCityName(r.city);
    const state = canonicalizeState('', city);
    const sameCity = Boolean(targetCityLow && city.toLowerCase() === targetCityLow);
    const sameState = Boolean(targetStateLow && state.toLowerCase() === targetStateLow);
    if (!sameCity && !sameState) continue;

    const vMeta = r.vehicleType ? canonicalizeVehicle(r.vehicleType) : null;
    const vCls = vMeta ? classifyVehicleCode(vMeta.code) : { vehicleClass: 'ANY' as VehicleClass, bodyPreference: 'ANY' as const };
    const vehMatch = computeVehicleScore(lead, {
      vehicleCode: vMeta?.code || '',
      vehicleClass: vCls.vehicleClass,
      bodyPreference: vCls.bodyPreference,
      capacityKg: vMeta?.capacityTons ? vMeta.capacityTons * 1000 : null,
    });
    if (vehMatch.score === 0 && lead.vehicleClass !== 'ANY') continue;

    seen.add(p);
    out.push({
      id: `wa:${r.id}`,
      source: 'WA_PARTNER_BACKUP',
      tier: 'TIER_3_PENDING_KYC_BACKUP',
      tierLabel: '⚠ Pending KYC (WA Applicant)',
      name: String(r.name || 'WA Applicant').trim(),
      phone: p,
      vehicleCode: vMeta?.code || '',
      vehicleLabel: vMeta?.label || r.vehicleType || 'Unspecified',
      vehicleNumber: r.vehicleNumber ? String(r.vehicleNumber).toUpperCase() : '—',
      capacityKg: null,
      availabilityStatus: 'UNVERIFIED_LEAD',
      locationLabel: `${city || state} (WA city — verify KYC)`,
      locationSource: 'WA_CITY',
      distanceKm: null,
      lastLocationAt: r.createdAt.toISOString(),
      rating: null,
      totalTrips: 0,
      score: Math.round((sameCity ? 90 : 45) * 0.35 + vehMatch.score * 100 * 0.25 + 20 * 0.2),
      matchTags: ['PENDING_KYC_BACKUP', ...(sameCity ? ['SAME_CITY'] : ['SAME_STATE'])],
      scoreBreakdown: {
        geo: sameCity ? 90 : 45,
        vehicle: Math.round(vehMatch.score * 100),
        trust: 20,
        freshness: 0,
        history: 0,
      },
    });
    if (out.length >= 5) break;
  }

  return out;
}

/**
 * Multi-stage verified driver matching engine:
 * Hard Filter → Compatibility Matrix → Progressive Radius Rings → Composite Weighted Score (0-100).
 */
export async function findMatchedVerifiedDrivers(lead: NormalizedBookingLead): Promise<MatchResult> {
  const pool = await loadVerifiedDriverPool();
  const hasPickupCoords = lead.pickupCoords.lat != null && lead.pickupCoords.lng != null;
  const pickupStateLow = lead.pickupState.toLowerCase();
  const pickupCityLow = lead.pickupCity.toLowerCase();
  const dropStateLow = lead.dropState.toLowerCase();

  type ScoredItem = MatchedDriverCandidate & { ring: number };
  const scored: ScoredItem[] = [];

  for (const d of pool) {
    // 1. Direct QR Booking boost bypasses vehicle exclusion if verified
    const isDirectQr = Boolean(lead.preferredDriverId && d.id === lead.preferredDriverId);
    const veh = computeVehicleScore(lead, d);
    if (!isDirectQr && veh.score === 0) continue;

    // 2. Geo distance & ring assignment
    let distKm: number | null = null;
    let sGeo = 10;
    let ring = 5;
    let locationLabel = 'Location unavailable';
    const tags: string[] = [];

    if (isDirectQr) tags.push('DIRECT_QR_REQUEST');
    if (veh.tag) tags.push(veh.tag);

    if (hasPickupCoords && d.lat != null && d.lng != null) {
      distKm = Math.round(haversineKm(lead.pickupCoords.lat!, lead.pickupCoords.lng!, d.lat, d.lng));
      if (distKm <= 25) {
        sGeo = 100;
        ring = 1;
      } else if (distKm <= 50) {
        sGeo = 90;
        ring = 1;
      } else if (distKm <= 75) {
        sGeo = 82;
        ring = 2;
      } else if (distKm <= 150) {
        sGeo = 65;
        ring = 2;
      } else if (distKm <= 350) {
        sGeo = 40;
        ring = 3;
      } else if (distKm <= 600) {
        sGeo = 22;
        ring = 4;
      } else {
        sGeo = 10;
        ring = 5;
      }
      locationLabel =
        d.locationSource === 'GPS'
          ? `${distKm} km away (${formatLocationAge(d.lastLocationAt)})`
          : `~${distKm} km (${d.city || d.state} • ${d.locationSource.replace('_', ' ')})`;
    } else if (pickupCityLow && d.city.toLowerCase() === pickupCityLow) {
      sGeo = 90;
      ring = 1;
      locationLabel = `${d.city} (${d.locationSource.replace('_', ' ')})`;
    } else if (pickupStateLow && d.state.toLowerCase() === pickupStateLow) {
      sGeo = d.locationSource === 'RTO_STATE' ? 60 : 50;
      ring = 3;
      locationLabel =
        d.locationSource === 'RTO_STATE'
          ? `${d.state} (RTO home state — verify live location)`
          : `${d.city || d.state}`;
      tags.push('SAME_STATE');
    } else if (dropStateLow && d.state.toLowerCase() === dropStateLow) {
      sGeo = 32;
      ring = 4;
      locationLabel = `${d.city || d.state} (Return-load state match)`;
      tags.push('DROP_STATE_RETURN_MATCH');
    }

    if (!isDirectQr && ring === 5 && d.locationSource === 'UNKNOWN') {
      continue; // Never falsely present location-less drivers as matched
    }
    if (!isDirectQr && ring === 5 && distKm != null && distKm > 600) {
      continue;
    }

    // 3. Weighted composite score (0–100)
    const sVeh = isDirectQr ? Math.max(veh.score * 100, 95) : veh.score * 100;
    const baseTrust = d.tier === 'TIER_1_VERIFIED_READY' ? 95 : 68;
    const sTrust = Math.min(100, baseTrust + (d.totalTrips >= 1 ? 5 : 0));

    let recencyScore = 0;
    if (d.lastLocationAt) {
      const ageHrs = (Date.now() - new Date(d.lastLocationAt).getTime()) / 3600000;
      if (ageHrs <= 24) recencyScore = 60;
      else if (ageHrs <= 168) recencyScore = 45;
      else if (ageHrs <= 720) recencyScore = 25;
      else if (ageHrs <= 2160) recencyScore = 10;
    }
    const sFresh = (d.availabilityStatus === 'AVAILABLE' ? 40 : 10) + recencyScore;
    const sHist = Math.min(100, ((d.rating ?? 4.5) / 5) * 50 + Math.min(d.totalTrips * 10, 50));

    let total = 0.35 * sGeo + 0.25 * sVeh + 0.2 * sTrust + 0.12 * sFresh + 0.08 * sHist;
    if (isDirectQr) total = 100;

    scored.push({
      id: d.id,
      source: d.source,
      tier: d.tier,
      tierLabel: d.tier === 'TIER_1_VERIFIED_READY' ? 'Tier 1 Verified (DL+RC)' : 'Tier 2 Verified (Partial)',
      name: d.name,
      phone: d.phone,
      vehicleCode: d.vehicleCode,
      vehicleLabel: d.vehicleLabel,
      vehicleNumber: d.vehicleNumber,
      capacityKg: d.capacityKg,
      availabilityStatus: d.availabilityStatus,
      locationLabel,
      locationSource: d.locationSource,
      distanceKm: distKm,
      lastLocationAt: d.lastLocationAt,
      rating: d.rating,
      totalTrips: d.totalTrips,
      score: Math.round(total),
      matchTags: tags,
      scoreBreakdown: {
        geo: Math.round(sGeo),
        vehicle: Math.round(sVeh),
        trust: Math.round(sTrust),
        freshness: Math.round(sFresh),
        history: Math.round(sHist),
      },
      ring,
    });
  }

  // Sort by Direct QR first, then highest score, then closest distance
  scored.sort((a, b) => {
    const aQr = a.matchTags.includes('DIRECT_QR_REQUEST') ? 1 : 0;
    const bQr = b.matchTags.includes('DIRECT_QR_REQUEST') ? 1 : 0;
    if (aQr !== bQr) return bQr - aQr;
    if (b.score !== a.score) return b.score - a.score;
    return (a.distanceKm ?? 9999) - (b.distanceKm ?? 9999);
  });

  // Progressive ring selection (stop expanding once >= 5 strong matches found)
  let selected: ScoredItem[] = [];
  let ringUsed = 1;
  for (let r = 1; r <= 4; r++) {
    const inRing = scored.filter((c) => c.ring <= r);
    ringUsed = r;
    selected = inRing;
    if (inRing.length >= 5) break;
  }

  // Strip internal ring property & cap at TOP_MATCHES_LIMIT
  const finalCandidates: MatchedDriverCandidate[] = selected
    .slice(0, TOP_MATCHES_LIMIT)
    .map(({ ring: _ring, ...rest }) => rest);

  // Optional Tier 3 backup ONLY when explicitly enabled in env & < 3 verified matches
  if (env.GMT_REMINDER_INCLUDE_TIER3 && finalCandidates.length < 3) {
    const excludePhones = new Set(finalCandidates.map((c) => c.phone));
    const backups = await loadTier3WaBackup(lead, excludePhones);
    finalCandidates.push(...backups.slice(0, Math.max(0, TOP_MATCHES_LIMIT - finalCandidates.length)));
  }

  const tier1Count = finalCandidates.filter((c) => c.tier === 'TIER_1_VERIFIED_READY').length;
  const tier2Count = finalCandidates.filter((c) => c.tier === 'TIER_2_VERIFIED_PARTIAL').length;
  const tier3Count = finalCandidates.filter((c) => c.tier === 'TIER_3_PENDING_KYC_BACKUP').length;

  let shortageNote: string | null = null;
  if (finalCandidates.length === 0) {
    shortageNote = `0 verified drivers matched for ${lead.vehicleRequestedLabel} near ${lead.pickupCity || lead.pickupState || 'location'} — manual dispatch required.`;
  } else if (
    lead.vehicleClass === 'ICV_HCV' &&
    !finalCandidates.slice(0, 5).some((c) => c.matchTags.includes('EXACT_VEHICLE') || c.matchTags.includes('SAME_CLASS') || c.matchTags.includes('LARGER_UPGRADE'))
  ) {
    shortageNote = `No exact heavy truck (${lead.vehicleRequestedLabel}) available nearby — showing lighter/unlinked verified alternatives; confirm payload capacity before dispatch.`;
  }

  return {
    candidates: finalCandidates,
    tier1Count,
    tier2Count,
    tier3Count,
    ringUsed,
    poolSizeScanned: pool.length,
    status: finalCandidates.length > 0 ? 'MATCHED' : 'ZERO_MATCH',
    shortageNote,
  };
}
