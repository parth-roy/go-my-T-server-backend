import { classifyMmtTrade, TRADE_LABELS } from '@modules/booking-reminder/mmt-lead-parser';
import type { MmtTradeCategory } from '@modules/booking-reminder/mmt-types';

const SIBLING_TRADES: Partial<Record<MmtTradeCategory, MmtTradeCategory[]>> = {
  ELECTRICIAN: ['AC_HVAC', 'ITI_ELECTRICAL_PANEL', 'ITI_SOLAR_EV'],
  PLUMBER: ['AC_HVAC'],
  AC_HVAC: ['ELECTRICIAN', 'ITI_BOILER_PLANT'],
  LOADING_SHIFTING: ['GENERAL_HELPER'],
  GENERAL_HELPER: ['LOADING_SHIFTING', 'CLEANING_HOUSEKEEPING', 'ALL_TYPES'],
  AUTOMOTIVE: ['ITI_FITTER', 'ITI_SOLAR_EV'],
};

const QUICK_TIPS: Partial<Record<MmtTradeCategory, string>> = {
  CLEANING_HOUSEKEEPING: 'Carry basic cleaning gear/gloves, inspect bathroom/area first, confirm scope before starting.',
  ELECTRICIAN: 'Check MCB/power safety first, confirm exact fault & parts cost with customer before work.',
  PLUMBER: 'Inspect leak/valve first, shut off main supply if needed, confirm material cost before repair.',
  AC_HVAC: 'Confirm unit type (Split/Window) & fault before servicing; verify cooling after completion.',
  CARPENTER: 'Check measurements & fittings with customer before drilling or cutting.',
  PAINTER: 'Confirm wall area, putty/paint shade & cover furniture before starting.',
  SECURITY_GUARD: 'Confirm shift timing, gate duties & reporting supervisor on arrival.',
  LOADING_SHIFTING: 'Confirm item count, stairs/lift access & handling safety before lifting.',
};

export interface ExtractedWorkerSkills {
  trades: MmtTradeCategory[];
  labels: string[];
  hasExplicitSkills: boolean;
}

export function extractWorkerSkills(
  preferredWork?: string | null,
  preferredTypes?: string[] | null,
): ExtractedWorkerSkills {
  const trades = new Set<MmtTradeCategory>();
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
          if (mapped) trades.add(mapped);
        }
      }
    } catch {
      // ignore malformed JSON
    }
  } else if (pw) {
    labels.push(pw);
    const mapped = classifyMmtTrade(pw);
    if (mapped) trades.add(mapped);
  }

  for (const lt of preferredTypes || []) {
    if (lt === 'LOADING' || lt === 'UNLOADING' || lt === 'BOTH') {
      trades.add('LOADING_SHIFTING');
    }
  }

  // Only treat `preferredWork` JSON/text (not fallback `BOTH` checkbox alone) as an explicit skilled-trade lock
  const hasExplicitSkills = labels.length > 0;
  return {
    trades: [...trades],
    labels,
    hasExplicitSkills,
  };
}

export function classifyGigTrade(
  gigCategory?: string | null,
  gigType?: string | null,
  description?: string | null,
): MmtTradeCategory {
  const primary = classifyMmtTrade(gigCategory) || classifyMmtTrade(gigType);
  if (primary && primary !== 'GENERAL_HELPER') return primary;
  const fromDesc = classifyMmtTrade(description);
  if (fromDesc) return fromDesc;
  return primary || 'GENERAL_HELPER';
}

/**
 * Checks whether a worker can receive/accept a gig job of `reqTrade`.
 * - For `strict=true` (push notification blasts): requires explicit matching skill (never blast random profiles).
 * - For `strict=false` (accept/feed guard): hard-blocks explicit mismatches (e.g. Security Guard on Cleaner job),
 *   while allowing legacy accounts with no `preferredWork` declared yet.
 */
export function isWorkerSkillCompatibleWithGig(
  reqTrade: MmtTradeCategory,
  skills: ExtractedWorkerSkills,
  strict: boolean,
): boolean {
  if (reqTrade === 'ALL_TYPES') return true;
  if (skills.trades.includes('ALL_TYPES')) return true;

  if (skills.trades.includes(reqTrade)) return true;

  const siblings = SIBLING_TRADES[reqTrade] || [];
  if (skills.trades.some((t) => siblings.includes(t))) return true;

  if (reqTrade === 'GENERAL_HELPER' || reqTrade === 'LOADING_SHIFTING') {
    return true;
  }

  if (!strict && !skills.hasExplicitSkills) {
    return true;
  }

  return false;
}

export function getGigTradeLabel(trade: MmtTradeCategory): string {
  return TRADE_LABELS[trade] || 'Service';
}

export function getGigQuickChecklist(trade: MmtTradeCategory): string {
  return (
    QUICK_TIPS[trade] ||
    'Confirm task scope & timing with the customer before starting, and take completion OTP when done.'
  );
}

/**
 * Safe Haversine distance in km.
 */
export function gigHaversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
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

/**
 * Returns true if coordinates are missing or match known legacy fallback centroids
 * when the worker has no matching city text.
 */
export function hasReliableWorkerCoords(
  lat: number | null | undefined,
  lng: number | null | undefined,
  cityText?: string | null,
): boolean {
  if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01) return false;
  const c = String(cityText || '').toLowerCase();
  const near = (tLat: number, tLng: number) => Math.abs(lat - tLat) < 0.005 && Math.abs(lng - tLng) < 0.005;

  if (near(28.6139, 77.209) && !/delhi|noida|gurgaon|gurugram|ghaziabad|faridabad|ncr/.test(c)) return false;
  if (near(21.1458, 79.0882) && !c.includes('nagpur')) return false;
  if (near(12.9716, 77.5946) && !/bengaluru|bangalore|benglor/.test(c)) return false;
  if (near(22.7667, 88.3667) && !/barrackpore|barasat|north\s*24|titagarh|panihati|khardah/.test(c)) return false;
  if (near(22.5726, 88.3639) && !/kolkata|howrah|calcutta|salt\s*lake|new\s*town|dumdum|rajarhat/.test(c)) return false;
  if (near(13.0827, 80.2707) && !/chennai|madras|tambaram|ambattur/.test(c)) return false;

  return true;
}

/**
 * Parses scheduled slot strings like:
 *   "Day After (2026-12-24), 09:00 AM - 11:00 AM"
 *   "Tomorrow (2026-12-25), 02:00 PM - 04:00 PM"
 * Returns start Date in IST (+05:30) or null if unparseable / immediate.
 */
export function parseGigScheduledStart(scheduledSlot?: string | null): Date | null {
  const s = String(scheduledSlot || '').trim();
  if (!s) return null;

  const dateMatch = s.match(/(\d{4}-\d{2}-\d{2})/);
  if (!dateMatch) return null;
  const datePart = dateMatch[1];

  const timeMatch = s.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  let hours = 9;
  let mins = 0;
  if (timeMatch) {
    hours = parseInt(timeMatch[1], 10);
    mins = parseInt(timeMatch[2], 10);
    const mer = timeMatch[3].toUpperCase();
    if (mer === 'PM' && hours !== 12) hours += 12;
    if (mer === 'AM' && hours === 12) hours = 0;
  }

  const hh = String(hours).padStart(2, '0');
  const mm = String(mins).padStart(2, '0');
  const iso = `${datePart}T${hh}:${mm}:00+05:30`;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}
