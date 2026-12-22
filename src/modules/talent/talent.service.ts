import { prisma } from '@shared/db/prisma';
import { AppError } from '@shared/errors/AppError';
import { serializePublicTalentCard, toSlug } from './talent-utils';

export interface PublicTalentQuery {
  state?: string;
  city?: string;
  category?: string;
  verificationStatus?: string;
  availability?: string;
  search?: string;
  page?: number;
  limit?: number;
}

const PUBLIC_SELECT = {
  talentId: true,
  displayName: true,
  maskedName: true,
  primaryCategory: true,
  categories: true,
  city: true,
  state: true,
  verificationStatus: true,
  publicConsentStatus: true,
  availabilityStatus: true,
  experienceBand: true,
  languages: true,
  updatedAt: true,
} as const;

const INDEXABLE_THRESHOLD = 10;

export async function listPublicTalent(query: PublicTalentQuery) {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(24, Math.max(1, Number(query.limit) || 18));
  const skip = (page - 1) * limit;

  const where: any = {
    isPublicVisible: true,
    deletedAt: null,
  };

  if (query.state && query.state.toLowerCase() !== 'all') {
    const stateVal = query.state.replace(/-/g, ' ').trim();
    where.state = { contains: stateVal, mode: 'insensitive' };
  }

  if (query.city && query.city.toLowerCase() !== 'all') {
    const cityVal = query.city.replace(/-/g, ' ').trim();
    where.city = { contains: cityVal, mode: 'insensitive' };
  }

  if (query.category && query.category.toLowerCase() !== 'all') {
    const catVal = query.category.replace(/-/g, ' ').trim();
    where.OR = [
      { primaryCategory: { contains: catVal, mode: 'insensitive' } },
      { categories: { hasSome: [catVal] } },
    ];
  }

  if (query.verificationStatus && query.verificationStatus.toUpperCase() !== 'ALL') {
    where.verificationStatus = query.verificationStatus.toUpperCase();
  }

  if (query.availability && query.availability.toUpperCase() !== 'ALL') {
    where.availabilityStatus = query.availability.toUpperCase();
  }

  if (query.search && query.search.trim().length > 0) {
    const term = query.search.trim();
    const searchOr = [
      { maskedName: { contains: term, mode: 'insensitive' } },
      { primaryCategory: { contains: term, mode: 'insensitive' } },
      { city: { contains: term, mode: 'insensitive' } },
      { state: { contains: term, mode: 'insensitive' } },
    ];
    if (where.OR) {
      where.AND = [{ OR: where.OR }, { OR: searchOr }];
      delete where.OR;
    } else {
      where.OR = searchOr;
    }
  }

  const [rows, total, verifiedCount] = await Promise.all([
    prisma.talentProfile.findMany({
      where,
      select: PUBLIC_SELECT,
      orderBy: [
        { verificationStatus: 'asc' }, // KYC_VERIFIED & PAYROLL_ACTIVE sort ahead of UNVERIFIED
        { updatedAt: 'desc' },
      ],
      skip,
      take: limit,
    }),
    prisma.talentProfile.count({ where }),
    prisma.talentProfile.count({
      where: {
        ...where,
        verificationStatus: { in: ['KYC_VERIFIED', 'PAYROLL_ACTIVE'] },
      },
    }),
  ]);

  return {
    items: rows.map(serializePublicTalentCard),
    total,
    verifiedCount,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    indexable: total >= INDEXABLE_THRESHOLD,
    indexableThreshold: INDEXABLE_THRESHOLD,
  };
}

export async function getPublicTalentFacets() {
  const rows = await prisma.talentProfile.findMany({
    where: { isPublicVisible: true, deletedAt: null },
    select: {
      state: true,
      city: true,
      primaryCategory: true,
      verificationStatus: true,
    },
  });

  const stateCounts = new Map<string, number>();
  const cityCounts = new Map<string, { city: string; state: string; count: number }>();
  const categoryCounts = new Map<string, number>();
  const verificationCounts = new Map<string, number>();

  for (const r of rows) {
    const st = r.state?.trim() || 'Unspecified';
    const ct = r.city?.trim() || 'Unspecified';
    const cat = r.primaryCategory?.trim() || 'General Worker';

    stateCounts.set(st, (stateCounts.get(st) || 0) + 1);
    categoryCounts.set(cat, (categoryCounts.get(cat) || 0) + 1);
    verificationCounts.set(r.verificationStatus, (verificationCounts.get(r.verificationStatus) || 0) + 1);

    const cityKey = `${toSlug(st)}::${toSlug(ct)}`;
    const prev = cityCounts.get(cityKey);
    if (prev) prev.count += 1;
    else cityCounts.set(cityKey, { city: ct, state: st, count: 1 });
  }

  return {
    total: rows.length,
    verifiedTotal:
      (verificationCounts.get('KYC_VERIFIED') || 0) +
      (verificationCounts.get('PAYROLL_ACTIVE') || 0),
    states: Array.from(stateCounts.entries())
      .filter(([name]) => name !== 'Unspecified')
      .map(([name, count]) => ({ name, slug: toSlug(name), count }))
      .sort((a, b) => b.count - a.count),
    cities: Array.from(cityCounts.values())
      .filter((c) => c.state !== 'Unspecified' && c.city !== 'Unspecified')
      .map((c) => ({
        city: c.city,
        state: c.state,
        citySlug: toSlug(c.city),
        stateSlug: toSlug(c.state),
        count: c.count,
        indexable: c.count >= INDEXABLE_THRESHOLD,
      }))
      .sort((a, b) => b.count - a.count),
    categories: Array.from(categoryCounts.entries())
      .map(([name, count]) => ({ name, slug: toSlug(name), count }))
      .sort((a, b) => b.count - a.count),
    verificationBreakdown: Object.fromEntries(verificationCounts.entries()),
  };
}

export async function getTalentSitemapData() {
  const rows = await prisma.talentProfile.findMany({
    where: { isPublicVisible: true, deletedAt: null },
    select: { state: true, city: true, primaryCategory: true },
  });

  const cityMap = new Map<string, { stateSlug: string; citySlug: string; state: string; city: string; count: number }>();
  const comboMap = new Map<string, { stateSlug: string; citySlug: string; categorySlug: string; count: number }>();

  for (const r of rows) {
    if (!r.state || !r.city || r.state === 'Unspecified' || r.city === 'Unspecified') continue;
    const stateSlug = toSlug(r.state);
    const citySlug = toSlug(r.city);
    const categorySlug = toSlug(r.primaryCategory || 'general-worker');

    const cKey = `${stateSlug}/${citySlug}`;
    const prevC = cityMap.get(cKey);
    if (prevC) prevC.count += 1;
    else cityMap.set(cKey, { stateSlug, citySlug, state: r.state, city: r.city, count: 1 });

    const comboKey = `${stateSlug}/${citySlug}/${categorySlug}`;
    const prevK = comboMap.get(comboKey);
    if (prevK) prevK.count += 1;
    else comboMap.set(comboKey, { stateSlug, citySlug, categorySlug, count: 1 });
  }

  return {
    threshold: INDEXABLE_THRESHOLD,
    totalProfiles: rows.length,
    cities: Array.from(cityMap.values())
      .filter((x) => x.count >= INDEXABLE_THRESHOLD)
      .sort((a, b) => b.count - a.count),
    combos: Array.from(comboMap.values())
      .filter((x) => x.count >= INDEXABLE_THRESHOLD)
      .sort((a, b) => b.count - a.count),
  };
}

export async function submitTalentCallbackInquiry(input: {
  requesterName: string;
  requesterPhone: string;
  companyName?: string;
  city?: string;
  state?: string;
  category?: string;
  talentId?: string;
  workersNeeded?: number;
  notes?: string;
}) {
  const name = String(input.requesterName || '').trim();
  const phone = String(input.requesterPhone || '').replace(/\D/g, '').slice(-10);

  if (name.length < 2) {
    throw AppError.badRequest('Please enter your name.');
  }
  if (!/^[6-9]\d{9}$/.test(phone)) {
    throw AppError.badRequest('Please enter a valid 10-digit Indian mobile number.');
  }

  const lines = [
    '[TALENT_DIRECTORY_CALLBACK]',
    input.companyName ? `Company: ${String(input.companyName).trim().slice(0, 120)}` : null,
    input.category ? `Category: ${String(input.category).trim().slice(0, 80)}` : null,
    input.city || input.state ? `Location: ${[input.city, input.state].filter(Boolean).join(', ').slice(0, 120)}` : null,
    input.talentId ? `Profile Ref: ${String(input.talentId).trim().slice(0, 64)}` : null,
    input.workersNeeded ? `Headcount: ${Math.max(1, Number(input.workersNeeded) || 1)}` : null,
    input.notes ? `Notes: ${String(input.notes).trim().slice(0, 500)}` : null,
  ].filter(Boolean);

  const saved = await prisma.webContactMessage.create({
    data: {
      name: name.slice(0, 120),
      phone,
      message: lines.join(' | '),
    },
  });

  return {
    id: saved.id,
    status: 'RECEIVED',
    message: 'Callback request received. Our hiring desk will connect with you shortly.',
  };
}
