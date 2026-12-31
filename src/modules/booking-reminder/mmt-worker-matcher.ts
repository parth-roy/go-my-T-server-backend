import { prisma } from '@shared/db/prisma';
import { getRedis } from '@config/redis';
import { env } from '@config/env';
import { logger } from '@shared/logger';
import { isValidIndianMobile, normalizeIndianPhone } from '@shared/utils/piiMask';
import {
  classifyMmtTrade,
  isDelhiNcrText,
  resolveMmtCityCoordsStrict,
  TRADE_LABELS,
} from './mmt-lead-parser';
import type {
  MatchedWorkerCandidate,
  MmtMatchResult,
  MmtMatchTier,
  MmtTradeCategory,
  NormalizedMmtLead,
} from './mmt-types';

/**
 * STRICT DATA INTEGRITY GUARANTEE:
 * This module NEVER imports, queries, or references FormGigLead (`form_gig_leads`)
 * or FormDriverLead (`form_driver_leads`).
 *
 * Pool order:
 *  - Tier 1A: Real KYC-verified active `workers` (`isDocVerified = true`)
 *  - Tier 1B: Real ACS `PAYROLL_ACTIVE` workers inside `talent_profiles`
 *  - Tier 2:  Real `workers` with submitted docs / partial Aadhaar/PAN KYC awaiting approval
 *  - Tier 3:  (OFF for HIRE/BULK by default; opt-in backup for ITI_HIRE when T1+T2 < 5)
 *             Real `workforce_whatsapp_inquiries` (`ITI_JOB_APPLY` / `JOIN`) applicants
 */

const CACHE_KEY = 'mmt:verified_workers_pool:v1';
const CACHE_TTL_SEC = 300; // 5 min; invalidated instantly on admin KYC updates

interface PoolWorkerRecord {
  id: string;
  source: 'WORKER_DB' | 'ACS_PAYROLL_TP';
  tier: MmtMatchTier;
  name: string;
  phone: string;
  // Track raw declared labels so the matched skill can ALWAYS be displayed FIRST on the reminder card
  allSkillLabels: string[];
  trades: MmtTradeCategory[];
  availabilityStatus: string;
  lat: number | null;
  lng: number | null;
  city: string;
  state: string;
  locationSource: MatchedWorkerCandidate['locationSource'];
  lastLocationAt: string | null;
  rating: number | null;
  totalJobs: number;
  acceptanceRate: number | null;
}

// Trade compatibility graph (sibling pairs score 24/35 instead of hard-exclude)
const COMPATIBLE_TRADES: Partial<Record<MmtTradeCategory, MmtTradeCategory[]>> = {
  ELECTRICIAN: ['ITI_ELECTRICAL_PANEL', 'AC_HVAC', 'ITI_SOLAR_EV'],
  PLUMBER: ['AC_HVAC'],
  AC_HVAC: ['ELECTRICIAN', 'ITI_BOILER_PLANT'],
  LOADING_SHIFTING: ['GENERAL_HELPER'],
  GENERAL_HELPER: ['LOADING_SHIFTING', 'CLEANING_HOUSEKEEPING', 'ALL_TYPES'],
  ITI_ELECTRICAL_PANEL: ['ELECTRICIAN', 'ITI_SOLAR_EV'],
  ITI_CNC_MACHINIST: ['ITI_FITTER', 'ITI_WELDER'],
  ITI_FITTER: ['ITI_CNC_MACHINIST', 'ITI_WELDER', 'ITI_BOILER_PLANT', 'AUTOMOTIVE'],
  ITI_WELDER: ['ITI_FITTER', 'ITI_CNC_MACHINIST'],
  ITI_BOILER_PLANT: ['ITI_FITTER', 'AC_HVAC'],
  ITI_SOLAR_EV: ['ELECTRICIAN', 'AUTOMOTIVE', 'ITI_ELECTRICAL_PANEL'],
  AUTOMOTIVE: ['ITI_FITTER', 'ITI_SOLAR_EV'],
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

function isPoisonedFallbackCoord(
  lat: number | null | undefined,
  lng: number | null | undefined,
  cityText: string,
): boolean {
  if (lat == null || lng == null) return false;
  const c = cityText.toLowerCase();
  const near = (tLat: number, tLng: number) => Math.abs(lat - tLat) < 0.005 && Math.abs(lng - tLng) < 0.005;

  // Reject legacy Delhi centroid unless city is Delhi/NCR
  if (near(28.6139, 77.209) && !isDelhiNcrText(c)) return true;
  // Reject legacy Nagpur India-centroid unless city is Nagpur
  if (near(21.1458, 79.0882) && !c.includes('nagpur')) return true;
  // Reject legacy Bengaluru centroid unless city is Bengaluru/Bangalore
  if (near(12.9716, 77.5946) && !/bengaluru|bangalore|benglor|bangat/.test(c)) return true;
  // Reject legacy Barrackpore centroid unless city is Barrackpore / North 24 Parganas
  if (near(22.7667, 88.3667) && !/barrackpore|barasat|north\s*24|titagarh|panihati|khardah/.test(c)) return true;
  // Reject legacy Kolkata centroid unless city is Kolkata/Howrah
  if (near(22.5726, 88.3639) && !/kolkata|howrah|calcutta|salt\s*lake|new\s*town|dumdum|rajarhat/.test(c)) return true;
  // Reject legacy Chennai centroid unless city is Chennai
  if (near(13.0827, 80.2707) && !/chennai|madras|tambaram|ambattur/.test(c)) return true;

  return false;
}

/**
 * Extracts all canonical trade skills from Worker.preferredWork (JSON or plain text),
 * Worker.preferredTypes (`LOADING`/`UNLOADING`/`BOTH`), and optional TalentProfile categories.
 */
function extractTrades(
  preferredWork?: string | null,
  preferredTypes?: string[] | null,
  tpCategories?: string[] | null,
): { trades: MmtTradeCategory[]; primaryLabel: string; allSkillLabels: string[] } {
  const found = new Set<MmtTradeCategory>();
  const labels: string[] = [];

  const pw = String(preferredWork || '').trim();
  if (pw.startsWith('{')) {
    try {
      const obj = JSON.parse(pw);
      if (Array.isArray(obj.services)) {
        for (const s of obj.services) {
          const txt = String(s || '').trim();
          if (!txt) continue;
          labels.push(txt);
          const mapped = classifyMmtTrade(txt);
          if (mapped) found.add(mapped);
        }
      }
    } catch {
      // Fall through to plain-text parsing
    }
  } else if (pw) {
    labels.push(pw);
    const mapped = classifyMmtTrade(pw);
    if (mapped) found.add(mapped);
  }

  for (const lt of preferredTypes || []) {
    if (lt === 'LOADING' || lt === 'UNLOADING' || lt === 'BOTH') {
      found.add('LOADING_SHIFTING');
      if (labels.length === 0) labels.push('Loading / Unloading');
    }
  }

  for (const cat of tpCategories || []) {
    const txt = String(cat || '').trim();
    if (!txt || txt.toLowerCase() === 'general worker') continue;
    const mapped = classifyMmtTrade(txt);
    if (mapped) {
      found.add(mapped);
      if (labels.length === 0) labels.push(txt);
    }
  }

  if (found.size === 0) {
    found.add('GENERAL_HELPER');
  }
  const trades = [...found];
  const primaryLabel = labels.length > 0 ? labels.slice(0, 2).join(', ') : TRADE_LABELS[trades[0]];
  return { trades, primaryLabel, allSkillLabels: labels };
}

/**
 * Formats a worker's skills for a specific booking so the MATCHED skill always appears FIRST
 * (e.g. "Electrical (matched) +7 skills" instead of hiding "Electrical" behind "Driving, Security").
 */
function formatMatchedTradeLabel(
  reqTrade: MmtTradeCategory,
  allSkillLabels: string[],
  fallbackTrades: MmtTradeCategory[],
): string {
  const uniqueLabels = [...new Set(allSkillLabels.map((s) => s.trim()).filter(Boolean))];
  if (uniqueLabels.length === 0) {
    return TRADE_LABELS[fallbackTrades[0]] || 'Worker';
  }
  const compatible = COMPATIBLE_TRADES[reqTrade] || [];
  const exact = uniqueLabels.filter((lbl) => classifyMmtTrade(lbl) === reqTrade);
  const sibling = uniqueLabels.filter((lbl) => {
    const t = classifyMmtTrade(lbl);
    return t != null && t !== reqTrade && compatible.includes(t);
  });
  const chosen = exact.length > 0 ? exact[0] : sibling.length > 0 ? sibling[0] : uniqueLabels[0];
  const extras = uniqueLabels.length - 1;
  if (extras <= 0) return chosen;
  return `${chosen} (+${extras} more)`;
}

function computeTradeScore(
  reqTrade: MmtTradeCategory,
  workerTrades: MmtTradeCategory[],
): { score: number; tag?: string } {
  if (workerTrades.includes(reqTrade)) {
    return { score: 35, tag: 'EXACT_TRADE' };
  }
  if (reqTrade === 'ALL_TYPES' || reqTrade === 'GENERAL_HELPER') {
    if (workerTrades.includes('LOADING_SHIFTING') || workerTrades.includes('ALL_TYPES')) {
      return { score: 30, tag: 'COMPATIBLE_HELPER' };
    }
    return { score: 22, tag: 'GENERAL_FIT' };
  }
  const compatible = COMPATIBLE_TRADES[reqTrade] || [];
  if (workerTrades.some((t) => compatible.includes(t))) {
    return { score: 24, tag: 'SIBLING_TRADE' };
  }
  if (workerTrades.includes('ALL_TYPES')) {
    return { score: 18, tag: 'ALL_TYPES_GENERALIST' };
  }
  // Hard exclude unrelated trades so e.g. a Security Guard isn't suggested for Plumbing
  return { score: 0 };
}

function formatLocationAge(iso: string | null): string {
  if (!iso) return 'time unknown';
  const hrs = Math.round((Date.now() - new Date(iso).getTime()) / 3600000);
  if (hrs < 1) return '<1h ago';
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  return `${days}d ago`;
}

function formatTierLabel(tier: MmtMatchTier): string {
  if (tier === 'TIER_1_KYC_VERIFIED') return 'T1 KYC';
  if (tier === 'TIER_1_PAYROLL_ACTIVE') return 'T1 PAYROLL';
  if (tier === 'TIER_2_DOCS_SUBMITTED') return 'T2 DOCS';
  return 'T3 UNVERIFIED APPLICANT';
}

export async function invalidateVerifiedWorkersCache(): Promise<void> {
  try {
    const redis = getRedis();
    if (redis && redis.status === 'ready') {
      await redis.del(CACHE_KEY);
    }
  } catch {
    // Non-fatal
  }
}

async function loadVerifiedWorkersPool(): Promise<PoolWorkerRecord[]> {
  try {
    const redis = getRedis();
    if (redis && redis.status === 'ready') {
      const cached = await redis.get(CACHE_KEY);
      if (cached) {
        return JSON.parse(cached) as PoolWorkerRecord[];
      }
    }
  } catch {
    // Fall through to DB load
  }

  const byPhone = new Map<string, PoolWorkerRecord>();

  // 1. Real Workers (Tier 1A KYC-verified + Tier 2 Docs-submitted pending admin approval)
  const workers = await prisma.worker.findMany({
    where: {
      isActive: true,
      OR: [
        { isDocVerified: true },
        { aadhaarVerifStatus: 'VERIFIED' },
        { panVerifStatus: 'VERIFIED' },
        { documents: { some: {} } },
      ],
    },
    select: {
      id: true,
      isDocVerified: true,
      status: true,
      preferredWork: true,
      preferredTypes: true,
      currentLat: true,
      currentLng: true,
      lastLocationAt: true,
      rating: true,
      totalJobs: true,
      acceptanceRate: true,
      user: {
        select: {
          name: true,
          phone: true,
          addresses: {
            select: { city: true, state: true, latitude: true, longitude: true },
            orderBy: { isDefault: 'desc' },
            take: 1,
          },
        },
      },
    },
  });

  // Lookup any TalentProfile categories to enrich workers whose preferredWork is empty
  const workerPhones = workers
    .map((w) => normalizeIndianPhone(w.user?.phone))
    .filter((p) => isValidIndianMobile(p));

  const tpEnrich = await prisma.talentProfile.findMany({
    where: {
      deletedAt: null,
      phonePrivate: { in: workerPhones.flatMap((p) => [p, `+91${p}`, `91${p}`]) },
    },
    select: {
      phonePrivate: true,
      primaryCategory: true,
      categories: true,
      city: true,
      state: true,
      lat: true,
      lng: true,
      verificationStatus: true,
    },
  });
  const tpByPhone = new Map<string, (typeof tpEnrich)[number]>();
  for (const t of tpEnrich) {
    const p = normalizeIndianPhone(t.phonePrivate);
    if (isValidIndianMobile(p)) tpByPhone.set(p, t);
  }

  for (const w of workers) {
    const phone = normalizeIndianPhone(w.user?.phone);
    if (!isValidIndianMobile(phone)) continue;

    const tp = tpByPhone.get(phone);
    const addr = w.user?.addresses?.[0];
    const cityText = (addr?.city && addr.city.trim()) || (tp?.city && tp.city !== 'Unspecified' ? tp.city.trim() : '');
    const stateText = (addr?.state && addr.state.trim()) || (tp?.state && tp.state !== 'Unspecified' ? tp.state.trim() : '');

    let lat: number | null = null;
    let lng: number | null = null;
    let locationSource: MatchedWorkerCandidate['locationSource'] = 'UNKNOWN';

    const rawGpsValid =
      w.currentLat != null &&
      w.currentLng != null &&
      !(Math.abs(w.currentLat) < 0.01 && Math.abs(w.currentLng) < 0.01) &&
      !isPoisonedFallbackCoord(w.currentLat, w.currentLng, cityText);

    if (rawGpsValid) {
      lat = w.currentLat!;
      lng = w.currentLng!;
      locationSource = 'GPS';
    } else if (
      addr?.latitude != null &&
      addr?.longitude != null &&
      !(Math.abs(addr.latitude) < 0.01 && Math.abs(addr.longitude) < 0.01) &&
      !isPoisonedFallbackCoord(addr.latitude, addr.longitude, cityText)
    ) {
      lat = addr.latitude;
      lng = addr.longitude;
      locationSource = 'SAVED_ADDRESS';
    } else if (cityText) {
      const strict = resolveMmtCityCoordsStrict(cityText, stateText);
      if (strict.lat != null && strict.lng != null) {
        lat = strict.lat;
        lng = strict.lng;
        locationSource = 'SAVED_ADDRESS';
      }
    }

    const tpCats = tp ? [tp.primaryCategory, ...(tp.categories || [])] : [];
    const { trades, allSkillLabels } = extractTrades(w.preferredWork, w.preferredTypes, tpCats);

    byPhone.set(phone, {
      id: w.id,
      source: 'WORKER_DB',
      tier: w.isDocVerified ? 'TIER_1_KYC_VERIFIED' : 'TIER_2_DOCS_SUBMITTED',
      name: (w.user?.name || 'Verified Worker').trim(),
      phone,
      allSkillLabels,
      trades,
      availabilityStatus: w.status,
      lat,
      lng,
      city: cityText,
      state: stateText,
      locationSource,
      lastLocationAt: w.lastLocationAt ? w.lastLocationAt.toISOString() : null,
      rating: w.rating ?? null,
      totalJobs: w.totalJobs ?? 0,
      acceptanceRate: w.acceptanceRate ?? null,
    });
  }

  // 2. Real ACS Payroll Active profiles from `talent_profiles` (Tier 1B)
  const payrollProfiles = await prisma.talentProfile.findMany({
    where: {
      deletedAt: null,
      verificationStatus: 'PAYROLL_ACTIVE',
    },
    select: {
      id: true,
      displayName: true,
      phonePrivate: true,
      primaryCategory: true,
      categories: true,
      city: true,
      state: true,
      lat: true,
      lng: true,
      availabilityStatus: true,
    },
  });

  for (const t of payrollProfiles) {
    const phone = normalizeIndianPhone(t.phonePrivate);
    if (!isValidIndianMobile(phone) || byPhone.has(phone)) continue;

    const cityText = t.city && t.city !== 'Unspecified' ? t.city.trim() : '';
    const stateText = t.state && t.state !== 'Unspecified' ? t.state.trim() : '';
    let lat: number | null = null;
    let lng: number | null = null;
    let locationSource: MatchedWorkerCandidate['locationSource'] = 'UNKNOWN';

    if (
      t.lat != null &&
      t.lng != null &&
      !isPoisonedFallbackCoord(t.lat, t.lng, cityText)
    ) {
      lat = t.lat;
      lng = t.lng;
      locationSource = 'SAVED_ADDRESS';
    } else if (cityText) {
      const strict = resolveMmtCityCoordsStrict(cityText, stateText);
      if (strict.lat != null && strict.lng != null) {
        lat = strict.lat;
        lng = strict.lng;
        locationSource = 'SAVED_ADDRESS';
      }
    }

    const { trades, allSkillLabels } = extractTrades(null, null, [t.primaryCategory, ...(t.categories || [])]);

    byPhone.set(phone, {
      id: t.id,
      source: 'ACS_PAYROLL_TP',
      tier: 'TIER_1_PAYROLL_ACTIVE',
      name: (t.displayName || 'Payroll Worker').trim(),
      phone,
      allSkillLabels,
      trades,
      availabilityStatus: t.availabilityStatus || 'AVAILABLE',
      lat,
      lng,
      city: cityText,
      state: stateText,
      locationSource,
      lastLocationAt: null,
      rating: null,
      totalJobs: 0,
      acceptanceRate: null,
    });
  }

  const pool = [...byPhone.values()];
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

/**
 * Loads real non-mock ITI_JOB_APPLY / JOIN WhatsApp applicants (strictly ONLY
 * when `MMT_REMINDER_INCLUDE_TIER3=true` OR for `ITI_HIRE` shortfall when
 * `MMT_REMINDER_ITI_APPLICANT_BACKUP=true` and T1+T2 < 5).
 */
async function loadWaApplicantBackupPool(
  intentFilter: Array<'ITI_JOB_APPLY' | 'JOIN'>,
  excludePhones: Set<string>,
): Promise<PoolWorkerRecord[]> {
  const rows = await prisma.workforceWhatsAppInquiry.findMany({
    where: { intent: { in: intentFilter } },
    orderBy: { createdAt: 'desc' },
    take: 1500,
    select: {
      id: true,
      name: true,
      phone: true,
      city: true,
      location: true,
      service: true,
      createdAt: true,
    },
  });

  const out: PoolWorkerRecord[] = [];
  const seen = new Set<string>(excludePhones);

  for (const r of rows) {
    const phone = normalizeIndianPhone(r.phone);
    if (!isValidIndianMobile(phone) || seen.has(phone)) continue;
    seen.add(phone);

    const cityText = String(r.city || '').trim();
    const strict = resolveMmtCityCoordsStrict(cityText, r.location);
    const { trades, allSkillLabels } = extractTrades(r.service, null, null);

    out.push({
      id: r.id,
      source: 'WA_APPLICANT_BACKUP' as any,
      tier: 'TIER_3_UNVERIFIED_APPLICANT',
      name: String(r.name || 'Applicant').trim(),
      phone,
      allSkillLabels,
      trades,
      availabilityStatus: 'APPLICANT',
      lat: strict.lat,
      lng: strict.lng,
      city: cityText,
      state: strict.state || '',
      locationSource: strict.lat != null ? 'WA_CITY' : 'UNKNOWN',
      lastLocationAt: r.createdAt ? r.createdAt.toISOString() : null,
      rating: null,
      totalJobs: 0,
      acceptanceRate: null,
    });
  }

  return out;
}

function scoreCandidate(
  lead: NormalizedMmtLead,
  cand: PoolWorkerRecord,
  maxRingKm: number,
  minScore: number,
): MatchedWorkerCandidate | null {
  // 1. Trade compatibility (hard exclude unrelated trades)
  const tradeRes = computeTradeScore(lead.tradeCode, cand.trades);
  if (tradeRes.score <= 0) return null;

  // 2. Geo proximity (Haversine or same-state fallback; ignores poisoned Delhi coords)
  let geoScore = 0;
  let distanceKm: number | null = null;
  let locationLabel = cand.city ? `${cand.city} (${cand.locationSource})` : 'Location unknown';

  if (lead.coords.lat != null && lead.coords.lng != null && cand.lat != null && cand.lng != null) {
    distanceKm = Math.round(haversineKm(lead.coords.lat, lead.coords.lng, cand.lat, cand.lng) * 10) / 10;
    if (distanceKm > maxRingKm) return null;
    if (distanceKm <= 10) geoScore = 30;
    else if (distanceKm <= 25) geoScore = 25;
    else if (distanceKm <= 50) geoScore = 20;
    else if (distanceKm <= 100) geoScore = 14;
    else if (distanceKm <= 150) geoScore = 9;
    else geoScore = 5;

    const ageStr = cand.locationSource === 'GPS' ? `GPS ${formatLocationAge(cand.lastLocationAt)}` : cand.locationSource;
    locationLabel = distanceKm <= 1 ? `Same area (${cand.city || 'Nearby'} • ${ageStr})` : `${distanceKm} km (${cand.city || 'Nearby'} • ${ageStr})`;
  } else if (
    lead.city &&
    lead.city !== 'Unspecified' &&
    cand.city &&
    cand.city.toLowerCase() === lead.city.toLowerCase()
  ) {
    geoScore = 26;
    locationLabel = `${cand.city} (${cand.locationSource})`;
  } else if (
    lead.state &&
    cand.state &&
    lead.state.toLowerCase() === cand.state.toLowerCase()
  ) {
    geoScore = 7;
    locationLabel = `${cand.city || cand.state} (Same state — verify live location)`;
  } else {
    // Unknown location on candidate or lead — never match blindly unless lead itself has no location
    if (lead.coords.lat != null || (lead.city && lead.city !== 'Unspecified')) {
      return null;
    }
    geoScore = 5;
  }

  // 3. Verification & trust tier
  let trustScore = 4;
  if (cand.tier === 'TIER_1_KYC_VERIFIED' || cand.tier === 'TIER_1_PAYROLL_ACTIVE') trustScore = 20;
  else if (cand.tier === 'TIER_2_DOCS_SUBMITTED') trustScore = 12;

  // 4. Availability & GPS freshness
  let freshnessScore = 3;
  if (cand.availabilityStatus === 'AVAILABLE') {
    freshnessScore = 7;
    if (cand.locationSource === 'GPS' && cand.lastLocationAt) {
      const days = (Date.now() - new Date(cand.lastLocationAt).getTime()) / 86400000;
      if (days <= 7) freshnessScore += 3;
      else if (days <= 30) freshnessScore += 1;
    }
  } else if (cand.availabilityStatus === 'ON_JOB' || cand.availabilityStatus === 'DEPLOYED') {
    freshnessScore = 1;
  } else if (cand.availabilityStatus === 'APPLICANT') {
    freshnessScore = 4;
  }

  // 5. Track record reliability
  let reliabilityScore = 0;
  if (cand.rating != null && cand.totalJobs > 0) {
    const rNorm = Math.min(Math.max(cand.rating, 0), 5) / 5;
    const jNorm = Math.min(cand.totalJobs, 20) / 20;
    const aNorm = cand.acceptanceRate != null ? Math.min(Math.max(cand.acceptanceRate, 0), 100) / 100 : 0.7;
    reliabilityScore = Math.round((rNorm * 0.4 + jNorm * 0.3 + aNorm * 0.3) * 5);
  } else if (cand.tier === 'TIER_1_KYC_VERIFIED' || cand.tier === 'TIER_1_PAYROLL_ACTIVE') {
    reliabilityScore = 2;
  }

  // Small bonus for focused specialists (1-2 skills) over workers who ticked 5+ unrelated skills
  const specialistBonus =
    tradeRes.score === 35 && cand.allSkillLabels && cand.allSkillLabels.length >= 1 && cand.allSkillLabels.length <= 2
      ? 2
      : 0;
  const totalScore = Math.min(100, tradeRes.score + geoScore + trustScore + freshnessScore + reliabilityScore + specialistBonus);
  if (totalScore < minScore) return null;

  const matchTags: string[] = [];
  if (tradeRes.tag) matchTags.push(tradeRes.tag);
  if (specialistBonus > 0) matchTags.push('SPECIALIST');
  if (cand.availabilityStatus === 'ON_JOB') matchTags.push('ON_JOB');
  if (cand.tier === 'TIER_3_UNVERIFIED_APPLICANT') matchTags.push('T3_APPLICANT');

  return {
    id: cand.id,
    source: (cand.source === ('WA_APPLICANT_BACKUP' as any) ? 'WA_APPLICANT_BACKUP' : cand.source),
    tier: cand.tier,
    tierLabel: formatTierLabel(cand.tier),
    name: cand.name,
    phone: cand.phone,
    primaryTradeLabel: formatMatchedTradeLabel(lead.tradeCode, cand.allSkillLabels || [], cand.trades),
    trades: cand.trades,
    availabilityStatus: cand.availabilityStatus,
    locationLabel,
    locationSource: cand.locationSource,
    distanceKm,
    lastLocationAt: cand.lastLocationAt,
    rating: cand.rating,
    totalJobs: cand.totalJobs,
    acceptanceRate: cand.acceptanceRate,
    score: totalScore,
    matchTags,
    scoreBreakdown: {
      trade: tradeRes.score,
      geo: geoScore,
      trust: trustScore,
      freshness: freshnessScore,
      reliability: reliabilityScore,
    },
  };
}

/**
 * Matches up to 10 REAL verified workers (`T1` -> `T2` -> optional `T3` ITI_HIRE backup).
 * Never pads with fake/mock workers. If only 3 qualify, returns those exact 3.
 */
export async function findMatchedVerifiedWorkers(lead: NormalizedMmtLead): Promise<MmtMatchResult> {
  const limit = Math.min(10, Math.max(1, Number(env.MMT_REMINDER_MATCH_LIMIT) || 10));
  const isIndustrialOrBulk = lead.sourceType === 'MMT_ITI_HIRE' || lead.sourceType === 'MMT_WA_BULK';
  const maxRingKm = isIndustrialOrBulk ? 250 : 150;
  const minScore = isIndustrialOrBulk ? 28 : 35;

  const pool = await loadVerifiedWorkersPool();
  const scoredT1: MatchedWorkerCandidate[] = [];
  const scoredT2: MatchedWorkerCandidate[] = [];
  const usedPhones = new Set<string>();

  for (const w of pool) {
    usedPhones.add(w.phone);
    const m = scoreCandidate(lead, w, maxRingKm, minScore);
    if (!m) continue;
    if (m.tier === 'TIER_1_KYC_VERIFIED' || m.tier === 'TIER_1_PAYROLL_ACTIVE') {
      scoredT1.push(m);
    } else {
      scoredT2.push(m);
    }
  }

  scoredT1.sort((a, b) => b.score - a.score || (a.distanceKm ?? 9999) - (b.distanceKm ?? 9999));
  scoredT2.sort((a, b) => b.score - a.score || (a.distanceKm ?? 9999) - (b.distanceKm ?? 9999));

  const final: MatchedWorkerCandidate[] = [...scoredT1.slice(0, limit)];
  if (final.length < limit) {
    final.push(...scoredT2.slice(0, limit - final.length));
  }

  // Optional Tier 3: real non-mock WA applicants (strictly NEVER form_gig_leads!)
  let poolScanned = pool.length;
  const allowItiBackup =
    lead.sourceType === 'MMT_ITI_HIRE' && env.MMT_REMINDER_ITI_APPLICANT_BACKUP && final.length < 5;
  const allowGeneralBackup = env.MMT_REMINDER_INCLUDE_TIER3 && final.length < 5;

  if (allowItiBackup || allowGeneralBackup) {
    const intentFilter: Array<'ITI_JOB_APPLY' | 'JOIN'> =
      lead.sourceType === 'MMT_ITI_HIRE' ? ['ITI_JOB_APPLY'] : ['JOIN', 'ITI_JOB_APPLY'];
    const backupPool = await loadWaApplicantBackupPool(intentFilter, usedPhones);
    poolScanned += backupPool.length;

    const scoredT3: MatchedWorkerCandidate[] = [];
    for (const b of backupPool) {
      const m = scoreCandidate(lead, b, maxRingKm, minScore);
      if (m) scoredT3.push(m);
    }
    scoredT3.sort((a, b) => b.score - a.score || (a.distanceKm ?? 9999) - (b.distanceKm ?? 9999));
    const needed = Math.min(limit - final.length, 10 - final.length);
    final.push(...scoredT3.slice(0, needed));
  }

  const tier1Count = final.filter(
    (c) => c.tier === 'TIER_1_KYC_VERIFIED' || c.tier === 'TIER_1_PAYROLL_ACTIVE',
  ).length;
  const tier2Count = final.filter((c) => c.tier === 'TIER_2_DOCS_SUBMITTED').length;
  const tier3Count = final.filter((c) => c.tier === 'TIER_3_UNVERIFIED_APPLICANT').length;

  let ringUsedKm = maxRingKm;
  if (final.length > 0) {
    const maxDist = Math.max(...final.map((c) => c.distanceKm ?? 0));
    ringUsedKm = maxDist <= 25 ? 25 : maxDist <= 75 ? 75 : maxDist <= 150 ? 150 : 250;
  }

  let shortageNote: string | null = null;
  if (final.length === 0) {
    shortageNote = `No verified ${lead.tradeLabel} found within ${maxRingKm} km of ${lead.city} — manual sourcing recommended.`;
  } else if (final.length < 5) {
    shortageNote = `Only ${final.length} real match(es) found for ${lead.tradeLabel} in ${lead.city} (target 5–10; never padded).`;
  } else if (tier3Count > 0) {
    shortageNote = `Includes ${tier3Count} real unverified applicant(s) — verify ID & trade before deployment.`;
  }

  logger.info(
    `[MmtWorkerMatcher] ${lead.inquiryNumber} (${lead.tradeCode} @ ${lead.city}) -> ${final.length} matches (T1=${tier1Count} T2=${tier2Count} T3=${tier3Count}) from ${poolScanned} real records`,
  );

  return {
    candidates: final,
    tier1Count,
    tier2Count,
    tier3Count,
    ringUsedKm,
    poolSizeScanned: poolScanned,
    status: final.length > 0 ? 'MATCHED' : 'ZERO_MATCH',
    shortageNote,
  };
}
