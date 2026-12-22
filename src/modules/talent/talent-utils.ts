import crypto from 'crypto';

export type VerificationStatus =
  | 'KYC_VERIFIED'
  | 'PAYROLL_ACTIVE'
  | 'DOCS_SUBMITTED'
  | 'UNVERIFIED';

export interface CanonicalTalentPayload {
  talentId: string;
  phoneHash?: string | null;
  phonePrivate?: string | null;
  emailPrivate?: string | null;
  displayName: string;
  maskedName: string;
  primaryCategory: string;
  categories: string[];
  city: string;
  state: string;
  lat?: number | null;
  lng?: number | null;
  verificationStatus: VerificationStatus;
  onboardingStatus: 'ACTIVE' | 'PENDING' | 'INACTIVE';
  publicConsentStatus: 'PENDING' | 'GRANTED' | 'WITHDRAWN';
  availabilityStatus: 'AVAILABLE' | 'BUSY' | 'OFFLINE' | 'DEPLOYED';
  isPublicVisible: boolean;
  experienceBand?: string | null;
  languages: string[];
  originProvenance: Array<{
    sourceSystem: 'ACS' | 'MM';
    sourceTable: string;
    sourceId: string;
    importedAt: string;
  }>;
  version: number;
  deletedAt?: string | null;
  updatedAt?: string;
}

const HMAC_MAX_SKEW_MS = 5 * 60 * 1000;

export function normalizeIndianPhone(raw?: string | null): string | null {
  if (!raw) return null;
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length === 10 && /^[6-9]/.test(digits)) return digits;
  if (digits.length === 12 && digits.startsWith('91') && /^[6-9]/.test(digits.slice(2))) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0') && /^[6-9]/.test(digits.slice(1))) {
    return digits.slice(1);
  }
  return null;
}

export function hashPhone(normalizedPhone?: string | null): string | null {
  if (!normalizedPhone) return null;
  const salt = process.env.TALENT_PHONE_HASH_SALT || 'parther-unified-talent-v1';
  return crypto.createHash('sha256').update(`${salt}:${normalizedPhone}`).digest('hex');
}

export function deterministicTalentId(seed: string): string {
  const hex = crypto.createHash('sha256').update(`talent:${seed}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function maskDisplayName(rawName?: string | null): string {
  const cleaned = String(rawName || '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!cleaned) return 'Verified Candidate';
  const parts = cleaned.split(' ').filter(Boolean);
  if (parts.length === 1) {
    return parts[0].charAt(0).toUpperCase() + parts[0].slice(1).toLowerCase();
  }
  const first = parts[0].charAt(0).toUpperCase() + parts[0].slice(1).toLowerCase();
  const lastInitial = parts[parts.length - 1].charAt(0).toUpperCase();
  return `${first} ${lastInitial}.`;
}

export function toSlug(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function normalizeCategory(raw?: string | null): string {
  const val = String(raw || '').trim();
  if (!val) return 'General Worker';
  const low = val.toLowerCase();
  if (low.includes('security') || low.includes('guard') || low.includes('bouncer')) return 'Security Guard';
  if (low.includes('housekeep') || low.includes('clean') || low.includes('maid') || low.includes('sweeper')) return 'Housekeeping';
  if (low.includes('electric')) return 'Electrician';
  if (low.includes('plumb')) return 'Plumber';
  if (low.includes('welder') || low.includes('weld')) return 'Welder';
  if (low.includes('fitter') || low.includes('mechan') || low.includes('turner') || low.includes('machinist')) return 'Fitter & Mechanic';
  if (low.includes('ac ') || low.includes('hvac') || low.includes('refriger') || low.includes('appliance')) return 'AC & Appliance Technician';
  if (low.includes('carpent')) return 'Carpenter';
  if (low.includes('paint')) return 'Painter';
  if (low.includes('driver') || low.includes('delivery') || low.includes('rider')) return 'Driver & Delivery';
  if (low.includes('load') || low.includes('unload') || low.includes('warehouse') || low.includes('pack') || low.includes('helper') || low.includes('labour') || low.includes('labor')) return 'Helper & Warehouse Staff';
  if (low.includes('supervisor') || low.includes('officer') || low.includes('manager') || low.includes('field')) return 'Site Supervisor';
  if (low.includes('office') || low.includes('peon') || low.includes('pantry') || low.includes('support')) return 'Office Support Staff';
  if (low.includes('gardener') || low.includes('horticult')) return 'Horticulture & Gardening';
  if (low.includes('mason') || low.includes('construct') || low.includes('civil')) return 'Construction & Mason';
  if (low.includes('iti')) return 'ITI Technician';
  return val
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .slice(0, 48);
}

export function signSyncPayload(bodyStr: string, timestamp: string, secret: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${bodyStr}`)
    .digest('hex');
}

export function verifySyncSignature(
  bodyStr: string,
  timestamp: string | undefined,
  signature: string | undefined,
  secret: string | undefined,
): { ok: boolean; reason?: string } {
  if (!secret) {
    return { ok: false, reason: 'Sync secret not configured on server' };
  }
  if (!timestamp || !signature) {
    return { ok: false, reason: 'Missing sync timestamp or signature headers' };
  }
  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > HMAC_MAX_SKEW_MS) {
    return { ok: false, reason: 'Sync timestamp expired or invalid' };
  }
  const expected = signSyncPayload(bodyStr, timestamp, secret);
  try {
    const a = Buffer.from(signature, 'hex');
    const b = Buffer.from(expected, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, reason: 'Invalid HMAC signature' };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'Malformed signature header' };
  }
}

export function serializePublicTalentCard(doc: {
  talentId: string;
  displayName: string;
  maskedName: string;
  primaryCategory: string;
  categories: string[];
  city: string;
  state: string;
  verificationStatus: string;
  publicConsentStatus: string;
  availabilityStatus: string;
  experienceBand?: string | null;
  languages?: string[];
  updatedAt?: Date | string;
}) {
  // Strictly hide raw full name unless explicit public consent is granted.
  // Never include phonePrivate, emailPrivate, phoneHash, or originProvenance.
  const safeName = doc.publicConsentStatus === 'GRANTED' ? doc.displayName : doc.maskedName;
  const verificationLabelMap: Record<string, string> = {
    KYC_VERIFIED: 'KYC Verified',
    PAYROLL_ACTIVE: 'Verified & Active',
    DOCS_SUBMITTED: 'Docs Submitted',
    UNVERIFIED: 'Registered',
  };

  return {
    talentId: doc.talentId,
    displayName: safeName,
    primaryCategory: doc.primaryCategory,
    categories: doc.categories?.length ? doc.categories : [doc.primaryCategory],
    city: doc.city || 'Unspecified',
    state: doc.state || 'Unspecified',
    verificationStatus: doc.verificationStatus,
    verificationLabel: verificationLabelMap[doc.verificationStatus] || 'Registered',
    availabilityStatus: doc.availabilityStatus,
    experienceBand: doc.experienceBand || null,
    languages: doc.languages || [],
    updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : doc.updatedAt || null,
  };
}
