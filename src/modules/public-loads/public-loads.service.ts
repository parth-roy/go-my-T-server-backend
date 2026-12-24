import { prisma } from '@shared/db/prisma';
import { getRedis } from '@config/redis';
import {
  canonicalizeGoodsType,
  canonicalizeVehicle,
  extractCityAndState,
  isTestLoad,
  maskPhone,
  maskShipperName,
  scrubFreeText,
  slugify,
} from '@shared/utils/piiMask';

export interface PublicLoadItem {
  id: string;
  slug: string;
  loadCode: string;
  source: 'APP_BOOKING' | 'BROKER_MARKET' | 'WHATSAPP_VERIFIED';
  originCity: string;
  originHub: string;
  originState: string;
  originSlug: string;
  destCity: string;
  destHub: string;
  destState: string;
  destSlug: string;
  corridorSlug: string;
  vehicleCode: string;
  vehicleSlug: string;
  vehicleLabel: string;
  vehicleShortLabel: string;
  goodsType: string;
  weightKg: number | null;
  weightTons: number | null;
  distanceKm: number | null;
  estimatedFareMin: number | null;
  estimatedFareMax: number | null;
  fareDisplay: string;
  truckCount: number;
  hasLoadingService: boolean;
  urgencyWindow: string;
  pickupTiming: string;
  isUrgent: boolean;
  shipperBadge: string;
  shipperDisplayName: string;
  maskedPhone: string;
  description: string;
  postedAt: string;
  expiresAt: string;
  status: 'ACTIVE';
}

export interface PublicLoadsQuery {
  state?: string;
  city?: string;
  origin?: string;
  destination?: string;
  vehicle?: string;
  goods?: string;
  urgency?: string;
  returnForCity?: string;
  search?: string;
  sort?: string;
  page?: number;
  limit?: number;
}

const ACTIVE_WINDOW_MS = 96 * 60 * 60 * 1000; // 96 hours (matches Driver app)
const HISTORY_WINDOW_MS = 60 * 24 * 60 * 60 * 1000; // 60 days for benchmarks/facets
const LIST_CACHE_TTL_SEC = 60;
const FACETS_CACHE_TTL_SEC = 180;

// In-memory fallback cache so endpoints stay ultra-fast even if Redis is briefly unavailable
const memCache = new Map<string, { value: unknown; expiresAt: number }>();

async function cacheGet<T>(key: string): Promise<T | null> {
  try {
    const r = getRedis();
    const raw = await r.get(key);
    if (raw) return JSON.parse(raw) as T;
  } catch {
    // Fallback to in-memory cache
  }
  const hit = memCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value as T;
  return null;
}

async function cacheSet(key: string, value: unknown, ttlSec: number): Promise<void> {
  memCache.set(key, { value, expiresAt: Date.now() + ttlSec * 1000 });
  if (memCache.size > 200) {
    const oldestKey = memCache.keys().next().value;
    if (oldestKey) memCache.delete(oldestKey);
  }
  try {
    const r = getRedis();
    await r.set(key, JSON.stringify(value), 'EX', ttlSec);
  } catch {
    // Silent fallback
  }
}

function buildFareBand(fare?: number | null): { min: number | null; max: number | null; display: string } {
  const n = Number(fare || 0);
  if (!Number.isFinite(n) || n <= 100) {
    return { min: null, max: null, display: 'Negotiable / On Call' };
  }
  const rounded = Math.round(n / 100) * 100;
  const min = Math.max(300, Math.round((rounded * 0.92) / 100) * 100);
  const max = Math.round((rounded * 1.08) / 100) * 100;
  return {
    min,
    max,
    display: `₹${min.toLocaleString('en-IN')} – ₹${max.toLocaleString('en-IN')}`,
  };
}

function formatUrgency(window?: string | null): { label: string; isUrgent: boolean } {
  const w = String(window || '').toUpperCase();
  if (w === 'UNDER_2_HOURS' || w.includes('IMMEDIATE') || w.includes('URGENT')) {
    return { label: 'Immediate (1–2 hrs)', isUrgent: true };
  }
  if (w === 'UNDER_4_HOURS' || w.includes('4 HOUR')) {
    return { label: 'Within 4 Hours', isUrgent: true };
  }
  if (w === 'UNDER_24_HOURS' || w.includes('TODAY') || w.includes('24 HOUR')) {
    return { label: 'Today (24 hrs)', isUrgent: false };
  }
  if (w === 'TWO_DAYS' || w.includes('2 DAY')) {
    return { label: 'Within 2 Days', isUrgent: false };
  }
  return { label: 'Flexible / Scheduled', isUrgent: false };
}

function makeSlug(originSlug: string, destSlug: string, vehicleSlug: string, code: string): string {
  const short = slugify(code).slice(-10) || 'load';
  return `${originSlug || 'india'}-to-${destSlug || 'pan-india'}-${vehicleSlug || 'truck'}-${short}`.replace(/-{2,}/g, '-');
}

function parseLoadCode(id: string, prefix: string, existing?: string | null): string {
  if (existing && /^[A-Z0-9-]+$/i.test(existing)) return existing.toUpperCase();
  return `${prefix}-${id.replace(/-/g, '').slice(-6).toUpperCase()}`;
}

/** Fetches active, deduplicated, strictly sanitized public loads (server-side allowlist only). */
async function loadActivePublicPool(): Promise<PublicLoadItem[]> {
  const cached = await cacheGet<PublicLoadItem[]>('public_loads:active_pool:v1');
  if (cached) return cached;

  const since = new Date(Date.now() - ACTIVE_WINDOW_MS);

  const [bookings, brokerLoads, waInquiries] = await Promise.all([
    prisma.booking.findMany({
      where: {
        status: { in: ['CONFIRMED'] },
        driverId: null,
        createdAt: { gte: since },
      },
      orderBy: { createdAt: 'desc' },
      take: 250,
      select: {
        id: true,
        bookingNumber: true,
        pickupAddress: true,
        vehicleType: true,
        goodsType: true,
        goodsWeightKg: true,
        goodsDescription: true,
        handlingInstructions: true,
        estimatedDistance: true,
        grandTotal: true,
        totalFare: true,
        truckCount: true,
        hasLoadingService: true,
        urgencyWindow: true,
        createdAt: true,
        stops: {
          orderBy: { sequence: 'asc' },
          select: { address: true },
        },
        customer: {
          select: { name: true, phone: true, email: true },
        },
      },
    }),
    prisma.brokerLoad.findMany({
      where: {
        brokerStatus: { in: ['SOURCING', 'RE_SOURCING'] },
        createdAt: { gte: since },
      },
      orderBy: { createdAt: 'desc' },
      take: 250,
      select: {
        id: true,
        sourceBookingId: true,
        pickupCity: true,
        pickupAddress: true,
        dropCity: true,
        dropAddress: true,
        vehicleType: true,
        goodsType: true,
        goodsWeightKg: true,
        estimatedDistanceKm: true,
        customerBudget: true,
        truckCount: true,
        urgencyWindow: true,
        isUrgent: true,
        createdAt: true,
      },
    }),
    prisma.whatsAppInquiry.findMany({
      where: {
        status: 'AVAILABLE',
        intent: { in: ['Book a Truck / Tempo', 'Enterprise Logistics', 'TRUCK_QR_BOOKING'] },
        createdAt: { gte: since },
      },
      orderBy: { createdAt: 'desc' },
      take: 150,
      select: {
        id: true,
        inquiryNumber: true,
        intent: true,
        name: true,
        phone: true,
        email: true,
        companyName: true,
        pickupCity: true,
        dropCity: true,
        city: true,
        vehicleType: true,
        goodsType: true,
        query: true,
        notes: true,
        createdAt: true,
      },
    }),
  ]);

  const seenSourceIds = new Set<string>();
  const seenComposite = new Set<string>();
  const items: PublicLoadItem[] = [];

  for (const b of bookings) {
    if (isTestLoad(b.customer?.name, b.customer?.phone, b.customer?.email)) continue;
    const dropAddr = b.stops?.length ? b.stops[b.stops.length - 1].address : '';
    const origin = extractCityAndState(b.pickupAddress);
    const dest = extractCityAndState(dropAddr);
    const veh = canonicalizeVehicle(b.vehicleType);
    const fare = buildFareBand(b.grandTotal || b.totalFare);
    const urg = formatUrgency(b.urgencyWindow);
    const code = parseLoadCode(b.id, 'GMT', b.bookingNumber);
    const originSlug = slugify(origin.city) || 'india';
    const destSlug = slugify(dest.city) || 'local';
    const weightKg = b.goodsWeightKg && b.goodsWeightKg > 0 ? Math.round(b.goodsWeightKg) : null;
    const distKm = b.estimatedDistance && b.estimatedDistance > 0 ? Math.round(b.estimatedDistance) : null;

    const compKey = `${originSlug}|${destSlug}|${veh.slug}|${canonicalizeGoodsType(b.goodsType)}|${fare.min || 0}`;
    if (seenComposite.has(compKey)) continue;
    seenComposite.add(compKey);
    seenSourceIds.add(b.id);

    items.push({
      id: b.id,
      slug: makeSlug(originSlug, destSlug, veh.slug, code),
      loadCode: code,
      source: 'APP_BOOKING',
      originCity: origin.city,
      originHub: origin.hubArea || `${origin.city} Hub`,
      originState: origin.state,
      originSlug,
      destCity: dest.city,
      destHub: dest.hubArea || `${dest.city} Hub`,
      destState: dest.state,
      destSlug,
      corridorSlug: `${originSlug}-to-${destSlug}`,
      vehicleCode: veh.code,
      vehicleSlug: veh.slug,
      vehicleLabel: veh.label,
      vehicleShortLabel: veh.shortLabel,
      goodsType: canonicalizeGoodsType(b.goodsType),
      weightKg,
      weightTons: weightKg ? Math.round((weightKg / 1000) * 100) / 100 : veh.capacityTons,
      distanceKm: distKm,
      estimatedFareMin: fare.min,
      estimatedFareMax: fare.max,
      fareDisplay: fare.display,
      truckCount: b.truckCount || 1,
      hasLoadingService: Boolean(b.hasLoadingService),
      urgencyWindow: String(b.urgencyWindow || 'FLEXIBLE'),
      pickupTiming: urg.label,
      isUrgent: urg.isUrgent,
      shipperBadge: 'Verified App Shipper',
      shipperDisplayName: maskShipperName(b.customer?.name),
      maskedPhone: maskPhone(b.customer?.phone),
      description: scrubFreeText(b.goodsDescription || b.handlingInstructions || `${canonicalizeGoodsType(b.goodsType)} load from ${origin.city} to ${dest.city}`),
      postedAt: b.createdAt.toISOString(),
      expiresAt: new Date(b.createdAt.getTime() + ACTIVE_WINDOW_MS).toISOString(),
      status: 'ACTIVE',
    });
  }

  for (const bl of brokerLoads) {
    if (bl.sourceBookingId && seenSourceIds.has(bl.sourceBookingId)) continue;
    const origin = extractCityAndState(bl.pickupAddress, bl.pickupCity);
    const dest = extractCityAndState(bl.dropAddress, bl.dropCity);
    const veh = canonicalizeVehicle(bl.vehicleType);
    const fare = buildFareBand(bl.customerBudget);
    const urg = bl.isUrgent ? { label: 'Urgent Dispatch', isUrgent: true } : formatUrgency(bl.urgencyWindow);
    const code = parseLoadCode(bl.id, 'BRK');
    const originSlug = slugify(origin.city) || 'india';
    const destSlug = slugify(dest.city) || 'local';
    const weightKg = bl.goodsWeightKg && bl.goodsWeightKg > 0 ? Math.round(bl.goodsWeightKg) : null;
    const distKm = bl.estimatedDistanceKm && bl.estimatedDistanceKm > 0 ? Math.round(bl.estimatedDistanceKm) : null;

    const compKey = `${originSlug}|${destSlug}|${veh.slug}|${canonicalizeGoodsType(bl.goodsType)}|${fare.min || 0}`;
    if (seenComposite.has(compKey)) continue;
    seenComposite.add(compKey);

    items.push({
      id: bl.id,
      slug: makeSlug(originSlug, destSlug, veh.slug, code),
      loadCode: code,
      source: 'BROKER_MARKET',
      originCity: origin.city,
      originHub: origin.hubArea || `${origin.city} Hub`,
      originState: origin.state,
      originSlug,
      destCity: dest.city,
      destHub: dest.hubArea || `${dest.city} Hub`,
      destState: dest.state,
      destSlug,
      corridorSlug: `${originSlug}-to-${destSlug}`,
      vehicleCode: veh.code,
      vehicleSlug: veh.slug,
      vehicleLabel: veh.label,
      vehicleShortLabel: veh.shortLabel,
      goodsType: canonicalizeGoodsType(bl.goodsType),
      weightKg,
      weightTons: weightKg ? Math.round((weightKg / 1000) * 100) / 100 : veh.capacityTons,
      distanceKm: distKm,
      estimatedFareMin: fare.min,
      estimatedFareMax: fare.max,
      fareDisplay: fare.display,
      truckCount: bl.truckCount || 1,
      hasLoadingService: false,
      urgencyWindow: String(bl.urgencyWindow || 'FLEXIBLE'),
      pickupTiming: urg.label,
      isUrgent: urg.isUrgent,
      shipperBadge: 'Verified Business Shipper',
      shipperDisplayName: 'Verified Shipper',
      maskedPhone: '+91 ••••••••••',
      description: scrubFreeText(`${canonicalizeGoodsType(bl.goodsType)} freight load from ${origin.city} to ${dest.city}`),
      postedAt: bl.createdAt.toISOString(),
      expiresAt: new Date(bl.createdAt.getTime() + ACTIVE_WINDOW_MS).toISOString(),
      status: 'ACTIVE',
    });
  }

  for (const wa of waInquiries) {
    if (isTestLoad(wa.name, wa.phone, wa.email)) continue;
    const origin = extractCityAndState('', wa.pickupCity || wa.city);
    const dest = extractCityAndState('', wa.dropCity || wa.pickupCity || wa.city);
    const veh = canonicalizeVehicle(wa.vehicleType);
    const code = parseLoadCode(wa.id, 'WA', wa.inquiryNumber);
    const originSlug = slugify(origin.city) || 'india';
    const destSlug = slugify(dest.city) || 'local';
    const urg = formatUrgency(`${wa.notes || ''} ${wa.query || ''}`);

    const compKey = `${originSlug}|${destSlug}|${veh.slug}|wa|${wa.inquiryNumber || wa.id}`;
    if (seenComposite.has(compKey)) continue;
    seenComposite.add(compKey);

    items.push({
      id: wa.id,
      slug: makeSlug(originSlug, destSlug, veh.slug, code),
      loadCode: code,
      source: 'WHATSAPP_VERIFIED',
      originCity: origin.city,
      originHub: `${origin.city} Hub`,
      originState: origin.state,
      originSlug,
      destCity: dest.city,
      destHub: `${dest.city} Hub`,
      destState: dest.state,
      destSlug,
      corridorSlug: `${originSlug}-to-${destSlug}`,
      vehicleCode: veh.code,
      vehicleSlug: veh.slug,
      vehicleLabel: veh.label,
      vehicleShortLabel: veh.shortLabel,
      goodsType: canonicalizeGoodsType(wa.goodsType),
      weightKg: null,
      weightTons: veh.capacityTons,
      distanceKm: null,
      estimatedFareMin: null,
      estimatedFareMax: null,
      fareDisplay: 'Negotiable / On Call',
      truckCount: 1,
      hasLoadingService: false,
      urgencyWindow: urg.isUrgent ? 'URGENT' : 'FLEXIBLE',
      pickupTiming: urg.label,
      isUrgent: urg.isUrgent,
      shipperBadge: wa.intent === 'Enterprise Logistics' ? 'Enterprise Inquiry' : 'Verified Direct Inquiry',
      shipperDisplayName: maskShipperName(wa.name, wa.companyName),
      maskedPhone: maskPhone(wa.phone),
      description: scrubFreeText(wa.query || wa.notes || `Direct freight requirement from ${origin.city} to ${dest.city}`),
      postedAt: wa.createdAt.toISOString(),
      expiresAt: new Date(wa.createdAt.getTime() + ACTIVE_WINDOW_MS).toISOString(),
      status: 'ACTIVE',
    });
  }

  items.sort((a, b) => (b.postedAt > a.postedAt ? 1 : -1));
  await cacheSet('public_loads:active_pool:v1', items, LIST_CACHE_TTL_SEC);
  return items;
}

export async function listPublicLoads(query: PublicLoadsQuery) {
  const pool = await loadActivePublicPool();
  let filtered = pool;

  const qState = slugify(query.state);
  const qCity = slugify(query.city);
  const qOrigin = slugify(query.origin);
  const qDest = slugify(query.destination);
  const qVehicle = slugify(query.vehicle);
  const qGoods = (query.goods || '').toLowerCase().trim();
  const qUrgency = (query.urgency || '').toLowerCase().trim();
  const qReturn = slugify(query.returnForCity);
  const qSearch = (query.search || '').toLowerCase().trim();

  if (qState) {
    filtered = filtered.filter((l) => slugify(l.originState) === qState || slugify(l.destState) === qState);
  }
  if (qCity) {
    filtered = filtered.filter((l) => l.originSlug === qCity || l.destSlug === qCity);
  }
  if (qOrigin) {
    filtered = filtered.filter((l) => l.originSlug === qOrigin);
  }
  if (qDest) {
    filtered = filtered.filter((l) => l.destSlug === qDest);
  }
  if (qReturn) {
    // Return loads departing FROM the driver's drop city
    filtered = filtered.filter((l) => l.originSlug === qReturn);
  }
  if (qVehicle) {
    filtered = filtered.filter((l) => l.vehicleSlug === qVehicle || slugify(l.vehicleCode) === qVehicle);
  }
  if (qGoods) {
    filtered = filtered.filter((l) => l.goodsType.toLowerCase().includes(qGoods));
  }
  if (qUrgency === 'urgent') {
    filtered = filtered.filter((l) => l.isUrgent);
  }
  if (qSearch) {
    filtered = filtered.filter((l) =>
      `${l.originCity} ${l.originState} ${l.destCity} ${l.destState} ${l.vehicleLabel} ${l.goodsType} ${l.loadCode}`
        .toLowerCase()
        .includes(qSearch)
    );
  }

  if (query.sort === 'fare_desc') {
    filtered = [...filtered].sort((a, b) => (b.estimatedFareMax || 0) - (a.estimatedFareMax || 0));
  } else if (query.sort === 'urgent') {
    filtered = [...filtered].sort((a, b) => Number(b.isUrgent) - Number(a.isUrgent) || (b.postedAt > a.postedAt ? 1 : -1));
  }

  const limit = Math.min(Math.max(Number(query.limit) || 24, 1), 60);
  const page = Math.max(Number(query.page) || 1, 1);
  const start = (page - 1) * limit;
  const data = filtered.slice(start, start + limit);

  return {
    data,
    meta: {
      total: filtered.length,
      totalActiveNational: pool.length,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(filtered.length / limit)),
      updatedAt: new Date().toISOString(),
    },
  };
}

export async function getPublicLoadDetail(slugOrId: string) {
  const pool = await loadActivePublicPool();
  const key = String(slugOrId || '').trim().toLowerCase();
  const match = pool.find(
    (l) => l.slug.toLowerCase() === key || l.id.toLowerCase() === key || l.loadCode.toLowerCase() === key
  );

  if (match) {
    const similarLoads = pool
      .filter((l) => l.id !== match.id && (l.originSlug === match.originSlug || l.vehicleSlug === match.vehicleSlug))
      .slice(0, 6);
    const returnLoads = pool
      .filter((l) => l.id !== match.id && l.originSlug === match.destSlug)
      .slice(0, 4);
    return {
      expired: false,
      load: match,
      similarLoads,
      returnLoads,
    };
  }

  // Soft-recovery: return similar loads for expired/filled slugs so frontend shows recovery banner cleanly
  return {
    expired: true,
    load: null,
    similarLoads: pool.slice(0, 6),
    returnLoads: [],
  };
}

export async function getPublicLoadFacets() {
  const cached = await cacheGet<Record<string, unknown>>('public_loads:facets:v1');
  if (cached) return cached;

  const [pool, histAgg] = await Promise.all([
    loadActivePublicPool(),
    prisma.booking.aggregate({
      where: {
        status: { in: ['CONFIRMED', 'DRIVER_ASSIGNED'] },
        createdAt: { gte: new Date(Date.now() - HISTORY_WINDOW_MS) },
      },
      _count: true,
      _avg: { grandTotal: true, estimatedDistance: true },
    }),
  ]);

  const byState: Record<string, number> = {};
  const byCity: Record<string, { city: string; slug: string; state: string; count: number }> = {};
  const byVehicle: Record<string, { slug: string; label: string; count: number }> = {};
  const byCorridor: Record<string, { slug: string; origin: string; dest: string; count: number; avgDistKm: number | null }> = {};
  const byGoods: Record<string, number> = {};

  for (const l of pool) {
    if (l.originState && l.originState !== 'India') {
      byState[l.originState] = (byState[l.originState] || 0) + 1;
    }
    if (l.originCity && l.originCity !== 'Pan India') {
      if (!byCity[l.originSlug]) byCity[l.originSlug] = { city: l.originCity, slug: l.originSlug, state: l.originState, count: 0 };
      byCity[l.originSlug].count++;
    }
    if (!byVehicle[l.vehicleSlug]) byVehicle[l.vehicleSlug] = { slug: l.vehicleSlug, label: l.vehicleLabel, count: 0 };
    byVehicle[l.vehicleSlug].count++;
    if (l.originSlug !== l.destSlug && l.destCity !== 'Local') {
      if (!byCorridor[l.corridorSlug]) {
        byCorridor[l.corridorSlug] = { slug: l.corridorSlug, origin: l.originCity, dest: l.destCity, count: 0, avgDistKm: l.distanceKm };
      }
      byCorridor[l.corridorSlug].count++;
    }
    byGoods[l.goodsType] = (byGoods[l.goodsType] || 0) + 1;
  }

  const result = {
    updatedAt: new Date().toISOString(),
    activeLoadsCount: pool.length,
    last60DaysConfirmedBookings: histAgg._count,
    avgFareINR: Math.round(histAgg._avg.grandTotal || 14530),
    avgDistanceKm: Math.round(histAgg._avg.estimatedDistance || 282),
    topStates: Object.entries(byState)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([name, count]) => ({ name, slug: slugify(name), count })),
    topCities: Object.values(byCity).sort((a, b) => b.count - a.count).slice(0, 30),
    topVehicles: Object.values(byVehicle).sort((a, b) => b.count - a.count).slice(0, 20),
    topCorridors: Object.values(byCorridor).sort((a, b) => b.count - a.count).slice(0, 25),
    topGoods: Object.entries(byGoods).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([name, count]) => ({ name, count })),
  };

  await cacheSet('public_loads:facets:v1', result, FACETS_CACHE_TTL_SEC);
  return result;
}

export async function getPublicSummaryMarkdown(): Promise<string> {
  const facets = await getPublicLoadFacets() as any;
  const lines = [
    '# GoMyTruck — Live Public Freight Load Board Summary',
    '',
    `> Updated: ${facets.updatedAt} | Canonical Hub: https://gomytruck.com/loads`,
    '',
    `- **Active Live Loads (96h SLA):** ${facets.activeLoadsCount}`,
    `- **60-Day Confirmed Bookings:** ${facets.last60DaysConfirmedBookings}`,
    `- **Indicative Average Fare:** ₹${Number(facets.avgFareINR).toLocaleString('en-IN')}`,
    `- **Indicative Average Distance:** ${facets.avgDistanceKm} km`,
    '- **Note:** "Free load" means free-to-browse with 0% commission on direct connects — no PII exposed in public feeds.',
    '',
    '## Top Active States',
    ...(facets.topStates || []).slice(0, 12).map((s: any) => `- [${s.name}](https://gomytruck.com/loads/state/${s.slug}): ${s.count} active loads`),
    '',
    '## Top Active Cities',
    ...(facets.topCities || []).slice(0, 15).map((c: any) => `- [${c.city}, ${c.state}](https://gomytruck.com/loads/${c.slug}): ${c.count} active loads`),
    '',
    '## Top Active Corridors',
    '| Corridor | Active Loads | Avg Distance | URL |',
    '|---|---:|---:|---|',
    ...(facets.topCorridors || []).slice(0, 15).map((r: any) => `| ${r.origin} → ${r.dest} | ${r.count} | ${r.avgDistKm ? `${r.avgDistKm} km` : '—'} | https://gomytruck.com/loads/${r.slug} |`),
    '',
    '## Vehicle Demand Mix',
    ...(facets.topVehicles || []).slice(0, 12).map((v: any) => `- [${v.label}](https://gomytruck.com/loads-for/${v.slug}): ${v.count} active loads`),
  ];
  return lines.join('\n');
}
