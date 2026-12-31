import { createHash } from 'crypto';
import { canonicalizeState, normalizeIndianPhone } from '@shared/utils/piiMask';
import { normalizeCityName, resolveCityCoordsStrict } from './lead-parser';
import type {
  MmtBookingSourceType,
  MmtTradeCategory,
  MmtUrgency,
  NormalizedMmtLead,
  RawMmtInquiry,
} from './mmt-types';

// Extended city typo aliases observed in live MMT WhatsApp_Messages PDF & PostgreSQL
const MMT_CITY_ALIASES: Record<string, string> = {
  banglore: 'Bengaluru',
  benglor: 'Bengaluru',
  bangat: 'Bengaluru',
  bengaluru: 'Bengaluru',
  bangalore: 'Bengaluru',
  mumdai: 'Mumbai',
  thana: 'Thane',
  'grater noida': 'Greater Noida',
  dilhi: 'Delhi',
  dehli: 'Delhi',
  indour: 'Indore',
  ahemdand: 'Ahmedabad',
  ahmdabad: 'Ahmedabad',
  hyderbad: 'Hyderabad',
  hyd: 'Hyderabad',
  vishakapatnam: 'Visakhapatnam',
  vushakapatanam: 'Visakhapatnam',
  gaziyabad: 'Ghaziabad',
  ghazibad: 'Ghaziabad',
  dombvali: 'Dombivli',
  dombivali: 'Dombivli',
  chuchurah: 'Chinsurah',
  'seora puli': 'Serampore',
  seoraphuly: 'Serampore',
  gorkhapur: 'Gorakhpur',
  ghajipur: 'Ghazipur',
  'brelly up': 'Bareilly',
  lukhnow: 'Lucknow',
  trivendram: 'Thiruvananthapuram',
  batrackpore: 'Barrackpore',
  bhubaneshwara: 'Bhubaneswar',
  vanarash: 'Varanasi',
  'buland share': 'Bulandshahr',
  ballary: 'Ballari',
  balleri: 'Ballari',
  vijapura: 'Vijayapura',
  bijapur: 'Vijayapura',
  csn: 'Chhatrapati Sambhajinagar',
  'chhatrapati sambhajinagar': 'Chhatrapati Sambhajinagar',
  atp: 'Anantapur',
  dessa: 'Deesa',
  modinager: 'Modinagar',
  khargapur: 'Kharagpur',
  khargpur: 'Kharagpur',
  kharagpur: 'Kharagpur',
  midnapure: 'Paschim Medinipur',
  'west mednipur': 'Paschim Medinipur',
  madinipur: 'Paschim Medinipur',
  'paschim medinipur': 'Paschim Medinipur',
  'purba medinipur': 'Purba Medinipur',
  'east mednipur': 'Purba Medinipur',
  'west midnapore': 'Paschim Medinipur',
  'east midnapore': 'Purba Medinipur',
  'gurgaon': 'Gurugram',
  'gurugram': 'Gurugram',
  'mysore': 'Mysuru',
  'mangalore': 'Mangaluru',
  'aurangabad': 'Chhatrapati Sambhajinagar',
};

// Extra MMT-specific city coordinates not in GMT's core table
const MMT_EXTRA_COORDS: Record<string, { lat: number; lng: number; state: string }> = {
  'bilaspur hp': { lat: 31.3266, lng: 76.7623, state: 'Himachal Pradesh' },
  'bilaspur himachal': { lat: 31.3266, lng: 76.7623, state: 'Himachal Pradesh' },
  'paschim medinipur': { lat: 22.4257, lng: 87.3199, state: 'West Bengal' },
  'purba medinipur': { lat: 22.0667, lng: 88.0698, state: 'West Bengal' },
  'paschim bardhaman': { lat: 23.6889, lng: 86.9661, state: 'West Bengal' },
  'bardhaman': { lat: 23.2324, lng: 87.8615, state: 'West Bengal' },
  'hooghly': { lat: 22.9012, lng: 88.3967, state: 'West Bengal' },
  'chinsurah': { lat: 22.8936, lng: 88.3924, state: 'West Bengal' },
  'serampore': { lat: 22.7523, lng: 88.3422, state: 'West Bengal' },
  'north 24 parganas': { lat: 22.7667, lng: 88.3667, state: 'West Bengal' },
  'dakshina kannada': { lat: 12.9141, lng: 74.8560, state: 'Karnataka' },
  'dombivli': { lat: 19.2183, lng: 73.0867, state: 'Maharashtra' },
  'kalyan': { lat: 19.2403, lng: 73.1305, state: 'Maharashtra' },
  'amravati': { lat: 20.9374, lng: 77.7796, state: 'Maharashtra' },
  'anantapur': { lat: 14.6819, lng: 77.6006, state: 'Andhra Pradesh' },
  'deesa': { lat: 24.2585, lng: 72.1907, state: 'Gujarat' },
  'vidhyanagar': { lat: 22.5525, lng: 72.9238, state: 'Gujarat' },
  'anand': { lat: 22.5645, lng: 72.9289, state: 'Gujarat' },
  'rohtak': { lat: 28.8955, lng: 76.6066, state: 'Haryana' },
  'modinagar': { lat: 28.8318, lng: 77.5811, state: 'Uttar Pradesh' },
  'bulandshahr': { lat: 28.4070, lng: 77.8498, state: 'Uttar Pradesh' },
  'bareilly': { lat: 28.3670, lng: 79.4304, state: 'Uttar Pradesh' },
  'gorakhpur': { lat: 26.7606, lng: 83.3732, state: 'Uttar Pradesh' },
  'ghazipur': { lat: 25.5878, lng: 83.5783, state: 'Uttar Pradesh' },
  'greater noida': { lat: 28.4744, lng: 77.5040, state: 'Uttar Pradesh' },
  'noida': { lat: 28.5355, lng: 77.3910, state: 'Uttar Pradesh' },
  'ghaziabad': { lat: 28.6692, lng: 77.4538, state: 'Uttar Pradesh' },
  'faridabad': { lat: 28.4089, lng: 77.3178, state: 'Haryana' },
  'gurugram': { lat: 28.4595, lng: 77.0266, state: 'Haryana' },
  'chhatrapati sambhajinagar': { lat: 19.8762, lng: 75.3433, state: 'Maharashtra' },
  'ballari': { lat: 15.1394, lng: 76.9214, state: 'Karnataka' },
  'rourkela': { lat: 22.2604, lng: 84.8536, state: 'Odisha' },
  'raigarh': { lat: 21.8974, lng: 83.3950, state: 'Chhattisgarh' },
  'gopalganj': { lat: 26.4667, lng: 84.4333, state: 'Bihar' },
  'parbhani': { lat: 19.2608, lng: 76.7748, state: 'Maharashtra' },
  'sambalpur': { lat: 21.4669, lng: 83.9812, state: 'Odisha' },
  'nabadwip': { lat: 23.4037, lng: 88.3657, state: 'West Bengal' },
  'dankuni': { lat: 22.6716, lng: 88.2934, state: 'West Bengal' },
  'shyamnagar': { lat: 22.8333, lng: 88.3750, state: 'West Bengal' },
  'sri city': { lat: 13.5500, lng: 80.0250, state: 'Andhra Pradesh' },
  'haldia': { lat: 22.0667, lng: 88.0698, state: 'West Bengal' },
  'malda': { lat: 25.0108, lng: 88.1411, state: 'West Bengal' },
  'kanchipuram': { lat: 12.8342, lng: 79.7036, state: 'Tamil Nadu' },
  'nuh': { lat: 28.1021, lng: 77.0014, state: 'Haryana' },
  'tumakuru': { lat: 13.3379, lng: 77.1173, state: 'Karnataka' },
  'tumkur': { lat: 13.3379, lng: 77.1173, state: 'Karnataka' },
  'gulbarga': { lat: 17.3297, lng: 76.8343, state: 'Karnataka' },
  'kalaburagi': { lat: 17.3297, lng: 76.8343, state: 'Karnataka' },
};

const VALID_INDIAN_STATES = new Set([
  'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh', 'Delhi',
  'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir', 'Jharkhand',
  'Karnataka', 'Kerala', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya',
  'Mizoram', 'Nagaland', 'Odisha', 'Punjab', 'Puducherry', 'Rajasthan', 'Sikkim',
  'Tamil Nadu', 'Telangana', 'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
  'Chandigarh',
]);

const BROAD_NON_CITY_TOKENS = new Set([
  'india', 'indian', 'all', 'all india', 'pan india', 'unspecified', 'other',
  'west bengal', 'wb', 'maharashtra', 'mh', 'karnataka', 'ka', 'bihar', 'br',
  'up', 'uttar pradesh', 'rajasthan', 'rajshtan', 'rj', 'gujarat', 'gj',
  'haryana', 'hr', 'punjab', 'pb', 'odisha', 'orissa', 'od', 'assam', 'as',
  'tamil nadu', 'tn', 'andhra pradesh', 'ap', 'telangana', 'ts', 'kerala', 'kl',
  'jharkhand', 'jh', 'chhattisgarh', 'cg', 'mp', 'madhya pradesh', 'uttarakhand',
]);

export const TRADE_LABELS: Record<MmtTradeCategory, string> = {
  ELECTRICIAN: 'Electrician',
  PLUMBER: 'Plumber',
  AC_HVAC: 'AC / HVAC Technician',
  CLEANING_HOUSEKEEPING: 'Cleaning / Housekeeping',
  CARPENTER: 'Carpenter',
  PAINTER: 'Painter',
  LOADING_SHIFTING: 'Loading / Shifting Helper',
  SECURITY_GUARD: 'Security Guard',
  DRIVER: 'Driver / Delivery',
  AUTOMOTIVE: 'Automotive / EV Mechanic',
  ITI_FITTER: 'ITI Fitter / Mechanic',
  ITI_WELDER: 'ITI Welder (TIG/MIG/Arc)',
  ITI_CNC_MACHINIST: 'CNC / VMC / Machinist',
  ITI_BOILER_PLANT: 'Boiler / Chiller / Plant Op',
  ITI_ELECTRICAL_PANEL: 'HT/LT Panel / Substation Op',
  ITI_SOLAR_EV: 'Solar PV / EV Technician',
  GENERAL_HELPER: 'General Helper / Labour',
  ALL_TYPES: 'All Types / Generalist',
};

/**
 * Classifies free-text trade/skill/service strings into canonical MmtTradeCategory values.
 * Used for BOTH booking requests and worker profiles (`preferredWork` JSON + `TalentProfile`).
 */
export function classifyMmtTrade(raw?: string | null): MmtTradeCategory | null {
  const s = String(raw || '').toLowerCase().trim();
  if (!s) return null;

  // High-specificity industrial/ITI trades first
  if (/\b(cnc|vmc|lathe|turner|machinist|grinding|tool\s*&?\s*die|sheet\s*metal)\b/i.test(s)) return 'ITI_CNC_MACHINIST';
  if (/\b(weld(?:er|ing)?|tig|mig|arc\s*weld|fabricator)\b/i.test(s)) return 'ITI_WELDER';
  if (/\b(boiler|chiller|wtp|stp|bms\s*op|cold\s*storage|data\s*center\s*cooling)\b/i.test(s)) return 'ITI_BOILER_PLANT';
  if (/\b(ht\s*\/?\s*lt|substation|transformer\s*maint|panel\s*op|switchgear)\b/i.test(s)) return 'ITI_ELECTRICAL_PANEL';
  if (/\b(solar\s*pv|ev\s*(?:\([^)]+\)\s*)?mechanic|electric\s*vehicle)\b/i.test(s)) return 'ITI_SOLAR_EV';
  if (/\b(fitter|millwright|mechanical\s*maint|plant\s*maint)\b/i.test(s)) return 'ITI_FITTER';

  // Core home/facility/blue-collar trades
  if (/\b(security\s*g(?:ua|a)?rd|watchman|bouncer|gunman|guard|सिक्योरिटी)\b/i.test(s)) return 'SECURITY_GUARD';
  if (/\b(plumb(?:er|ing)|pipe\s*leak|tap\s*repair|sanitary|bathroom\s*fitting)\b/i.test(s)) return 'PLUMBER';
  if (/\b(deep\s*clean|clean(?:er|ing)|housekeep(?:er|ing)|janitor|maid|jhadu|pocha|sweeper)\b/i.test(s)) return 'CLEANING_HOUSEKEEPING';
  if (/\b(carpent(?:er|ry)|drill\s*nails?|furniture|door\s*lock|hinge|wardrobe|woodwork)\b/i.test(s)) return 'CARPENTER';
  if (/\b(paint(?:er|ing)|putty|whitewash|distemper|wall\s*colou?r)\b/i.test(s)) return 'PAINTER';
  if (/\b(ac\b|a\/c|air\s*cond|split\s*ac|window\s*ac|hvac|refrigerat|fridge|rac\s*tech|cooling)\b/i.test(s)) return 'AC_HVAC';
  if (/\b(auto(?:motive)?\s*repair|mechanic|two\s*wheeler|bike\s*repair|car\s*repair)\b/i.test(s)) return 'AUTOMOTIVE';
  if (/\b(driver|chauffeur|driving|delivery)\b/i.test(s)) return 'DRIVER';
  if (/\b(load(?:er|ing)|unload|shift(?:ing)?|pack(?:er|ing)|mover|hamali|coolie|construction\s*labo?ur)\b/i.test(s)) return 'LOADING_SHIFTING';
  if (/\b(electric(?:ian|al)?|wiring|wireman|mcb|inverter|fan\s*repair|switchboard)\b/i.test(s)) return 'ELECTRICIAN';
  if (/\b(all\s*types?|multi\s*skill|any\s*work)\b/i.test(s)) return 'ALL_TYPES';
  if (/\b(general\s*helper|general\s*worker|warehouse|helper|labo?ur|both|skilled\s*technician|residential|industrial)\b/i.test(s)) return 'GENERAL_HELPER';

  return null;
}

export function normalizeMmtCity(raw?: string | null): { city: string; isInvalidRaw: boolean; isBroadState: boolean } {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { city: '', isInvalidRaw: false, isBroadState: false };
  // Detect phone numbers or emails accidentally entered into City field
  if (/@/.test(trimmed) || /^\+?\d[\d\s-]{6,}$/.test(trimmed)) {
    return { city: '', isInvalidRaw: true, isBroadState: false };
  }
  const low = trimmed.toLowerCase().replace(/[.,]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (low === 'bilaspur hp' || low.includes('bilaspur himachal') || low.includes('bilaspur (hp)')) {
    return { city: 'Bilaspur HP', isInvalidRaw: false, isBroadState: false };
  }
  if (BROAD_NON_CITY_TOKENS.has(low)) {
    return { city: trimmed, isInvalidRaw: false, isBroadState: true };
  }
  if (MMT_CITY_ALIASES[low]) {
    return { city: MMT_CITY_ALIASES[low], isInvalidRaw: false, isBroadState: false };
  }
  const norm = normalizeCityName(trimmed);
  const normLow = norm.toLowerCase();
  return {
    city: MMT_CITY_ALIASES[normLow] || norm,
    isInvalidRaw: false,
    isBroadState: BROAD_NON_CITY_TOKENS.has(normLow),
  };
}

/**
 * Resolves strict coordinates for an MMT city/area WITHOUT falling back to Delhi (28.6139, 77.2090)
 * or Nagpur centroid (21.1458, 79.0882).
 */
export function resolveMmtCityCoordsStrict(
  city?: string | null,
  area?: string | null,
): { lat: number | null; lng: number | null; state: string; precision: 'CITY' | 'STATE' | 'UNKNOWN' } {
  const candidates = [city, area].filter((v): v is string => Boolean(v && v.trim().length >= 2));

  for (const raw of candidates) {
    const low = raw.toLowerCase().replace(/[.,()]+/g, ' ').replace(/\s+/g, ' ').trim();
    // Explicit Bilaspur HP vs CG disambiguation
    if (low.includes('bilaspur') && (/\bhp\b/.test(low) || low.includes('himachal'))) {
      return { lat: 31.3266, lng: 76.7623, state: 'Himachal Pradesh', precision: 'CITY' };
    }
    // Check extra MMT coords by exact key or substring
    for (const [key, val] of Object.entries(MMT_EXTRA_COORDS)) {
      if (low === key || (key.length >= 5 && low.includes(key))) {
        return { lat: val.lat, lng: val.lng, state: val.state, precision: 'CITY' };
      }
    }
    // Check GMT's hardened strict lookup
    const norm = normalizeMmtCity(raw);
    if (norm.city && !norm.isInvalidRaw && !norm.isBroadState) {
      const strict = resolveCityCoordsStrict(norm.city);
      if (strict) {
        const realState = inferStateFromCity(norm.city);
        return { lat: strict.lat, lng: strict.lng, state: realState, precision: 'CITY' };
      }
    }
  }

  const fallbackState = inferStateFromCity(String(city || '').trim());
  return { lat: null, lng: null, state: fallbackState, precision: 'UNKNOWN' };
}

/**
 * Extracts a real city mentioned inside `location/area` text when `city` is missing,
 * invalid (phone/email), or only a broad state name (e.g., "West Bengal" + "Sector 45 gurgaon").
 */
function findCityInAreaText(areaText?: string | null): string | null {
  const low = String(areaText || '').toLowerCase();
  if (!low || low.length < 3) return null;

  for (const [alias, canon] of Object.entries(MMT_CITY_ALIASES)) {
    if (alias.length >= 4 && new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(low)) {
      return canon;
    }
  }
  for (const key of Object.keys(MMT_EXTRA_COORDS)) {
    if (key.length >= 5 && new RegExp(`\\b${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(low)) {
      return key.replace(/\b\w/g, (c) => c.toUpperCase());
    }
  }
  return null;
}

function parseTimingAndUrgency(rawTiming?: string | null): {
  urgency: MmtUrgency;
  requiredAt: Date | null;
  label: string;
} {
  const t = String(rawTiming || '').trim();
  const low = t.toLowerCase();
  if (!t || /today|urgent|immediate|asap|आज|तुरंत/.test(low)) {
    return { urgency: 'IMMEDIATE', requiredAt: null, label: t || 'Today (Urgent)' };
  }
  if (/tomorrow|कल/.test(low)) {
    const dt = new Date(Date.now() + 24 * 3600 * 1000);
    return { urgency: 'TOMORROW', requiredAt: dt, label: t };
  }
  if (/weekend|वीकेंड/.test(low)) {
    const now = new Date();
    const day = now.getDay();
    const daysUntilSat = ((6 - day + 7) % 7) || 7;
    const dt = new Date(now.getTime() + daysUntilSat * 24 * 3600 * 1000);
    return { urgency: 'SCHEDULED', requiredAt: dt, label: t };
  }
  if (/flexible|explor|लचीला|खोज|फ्लेक्सिबल|एक्सप्लोरिंग/.test(low)) {
    return { urgency: 'FLEXIBLE', requiredAt: null, label: 'Flexible / Exploring' };
  }
  return { urgency: 'IMMEDIATE', requiredAt: null, label: t };
}

function parseWorkerCount(rawCount?: string | null, fallbackCount?: number | null): {
  min: number;
  max: number;
  label: string;
} {
  const s = String(rawCount || '').trim();
  if (!s) {
    const n = fallbackCount && fallbackCount > 0 ? Math.min(fallbackCount, 100) : 1;
    return { min: n, max: n, label: n === 1 ? '1 Worker' : `${n} Workers` };
  }
  const range = s.match(/(\d+)\s*[-–to]+\s*(\d+)/i);
  if (range) {
    return { min: parseInt(range[1], 10), max: parseInt(range[2], 10), label: s };
  }
  const plus = s.match(/(\d+)\s*\+/);
  if (plus) {
    const n = parseInt(plus[1], 10);
    return { min: n, max: n, label: s };
  }
  const single = s.match(/(\d+)/);
  if (single) {
    const n = parseInt(single[1], 10);
    return { min: n, max: n, label: s };
  }
  return { min: 1, max: 1, label: s };
}

function inferStateFromCity(city: string): string {
  const low = city.toLowerCase();
  if (MMT_EXTRA_COORDS[low]?.state) return MMT_EXTRA_COORDS[low].state;
  const knownMap: Record<string, string> = {
    kolkata: 'West Bengal', howrah: 'West Bengal', barrackpore: 'West Bengal', durgapur: 'West Bengal',
    siliguri: 'West Bengal', asansol: 'West Bengal', kharagpur: 'West Bengal', haldia: 'West Bengal',
    mumbai: 'Maharashtra', pune: 'Maharashtra', thane: 'Maharashtra', nagpur: 'Maharashtra', nashik: 'Maharashtra',
    'navi mumbai': 'Maharashtra', bhiwandi: 'Maharashtra',
    bengaluru: 'Karnataka', mysuru: 'Karnataka', mangaluru: 'Karnataka', hubballi: 'Karnataka', belagavi: 'Karnataka',
    hyderabad: 'Telangana', warangal: 'Telangana',
    chennai: 'Tamil Nadu', coimbatore: 'Tamil Nadu', hosur: 'Tamil Nadu', madurai: 'Tamil Nadu', salem: 'Tamil Nadu',
    delhi: 'Delhi', 'new delhi': 'Delhi',
    ahmedabad: 'Gujarat', surat: 'Gujarat', vadodara: 'Gujarat', rajkot: 'Gujarat',
    jaipur: 'Rajasthan', jodhpur: 'Rajasthan', udaipur: 'Rajasthan',
    indore: 'Madhya Pradesh', bhopal: 'Madhya Pradesh',
    lucknow: 'Uttar Pradesh', kanpur: 'Uttar Pradesh', varanasi: 'Uttar Pradesh', agra: 'Uttar Pradesh',
    patna: 'Bihar', ranchi: 'Jharkhand', jamshedpur: 'Jharkhand',
    bhubaneswar: 'Odisha', cuttack: 'Odisha', guwahati: 'Assam',
    raipur: 'Chhattisgarh', bilaspur: 'Chhattisgarh', bhilai: 'Chhattisgarh',
    ludhiana: 'Punjab', jalandhar: 'Punjab', amritsar: 'Punjab', chandigarh: 'Chandigarh',
    kochi: 'Kerala', thiruvananthapuram: 'Kerala',
    visakhapatnam: 'Andhra Pradesh', vijayawada: 'Andhra Pradesh', guntur: 'Andhra Pradesh', tirupati: 'Andhra Pradesh',
    kanchipuram: 'Tamil Nadu', nuh: 'Haryana', malda: 'West Bengal', tumakuru: 'Karnataka', tumkur: 'Karnataka',
    gulbarga: 'Karnataka', kalaburagi: 'Karnataka', vijayapura: 'Karnataka', bijapur: 'Karnataka',
    ballari: 'Karnataka',
  };
  if (knownMap[low]) return knownMap[low];
  const canon = canonicalizeState(city);
  return canon && VALID_INDIAN_STATES.has(canon) ? canon : '';
}

export function isDelhiNcrText(text?: string | null): boolean {
  return /\b(delhi|new\s*delhi|ncr|noida|greater\s*noida|gurgaon|gurugram|ghaziabad|faridabad|dwarka|rohini|saket)\b/i.test(
    String(text || ''),
  );
}

/**
 * Full MMT inquiry parser fixing the 3 biggest live data-quality bugs:
 *  1. 65% default "Electrician" bias overridden from location/message when another trade is named
 *  2. 61% poisoned Delhi fallback (28.6139, 77.2090) completely bypassed
 *  3. Cross-field city override when city is a phone/email/state and area names a real city
 */
export function parseMmtInquiry(raw: RawMmtInquiry, sourceType: MmtBookingSourceType): NormalizedMmtLead {
  const flags: string[] = [];
  const customerPhone = normalizeIndianPhone(raw.phone);
  const customerName = String(raw.name || 'Customer').trim();
  const cityRaw = String(raw.city || '').trim();
  const areaRaw = String(raw.location || '').trim();

  // 1. City & strict coordinates resolution
  const parsedCity = normalizeMmtCity(cityRaw);
  let city = parsedCity.city;
  if (parsedCity.isInvalidRaw) flags.push('INVALID_CITY_INPUT');

  if (!city || parsedCity.isInvalidRaw || parsedCity.isBroadState) {
    const areaCity = findCityInAreaText(areaRaw) || findCityInAreaText(raw.sourceUrl);
    if (areaCity) {
      city = areaCity;
      flags.push('CROSS_FIELD_CITY_OVERRIDE');
    } else if (parsedCity.isBroadState) {
      flags.push('STATE_ONLY_LOCATION');
    }
  }

  const coordsInfo = resolveMmtCityCoordsStrict(city, areaRaw);
  // If city text failed to geocode directly (e.g. "U.P.Pratapgarh") but areaRaw resolved a real city (e.g. "Bhiwandi"),
  // update the displayed hub city so the title matches the matched workers' city!
  if (areaRaw) {
    const cityOnlyCoords = resolveMmtCityCoordsStrict(city, null);
    if (cityOnlyCoords.lat == null && coordsInfo.lat != null) {
      const areaCity = findCityInAreaText(areaRaw) || areaRaw.trim();
      if (areaCity && areaCity.toLowerCase() !== city.toLowerCase()) {
        city = areaCity;
        flags.push('CITY_RESOLVED_FROM_AREA');
      }
    }
  }
  const state = coordsInfo.state || (city ? inferStateFromCity(city) : '');

  // 2. Trade parsing + Electrician default override
  const tradeRaw = String(raw.service || '').trim();
  let tradeCode: MmtTradeCategory = classifyMmtTrade(tradeRaw) || 'GENERAL_HELPER';
  let tradeConfidence: NormalizedMmtLead['tradeConfidence'] =
    raw.intent.toUpperCase() === 'HIRE' && tradeRaw.toLowerCase() === 'electrician'
      ? 'FORM_DEFAULT'
      : 'EXPLICIT';

  if (tradeConfidence === 'FORM_DEFAULT') {
    const scanText = `${areaRaw} ${raw.sourceUrl || ''}`.trim();
    // Only override if non-electrical trade explicitly appears and electrical does NOT
    if (scanText && !/\belectr/i.test(scanText)) {
      const inferred = classifyMmtTrade(scanText);
      if (inferred && inferred !== 'ELECTRICIAN' && inferred !== 'GENERAL_HELPER') {
        tradeCode = inferred;
        tradeConfidence = 'INFERRED_FROM_TEXT';
        flags.push('TRADE_OVERRIDDEN_FROM_TEXT');
      }
    }
  } else if (!classifyMmtTrade(tradeRaw) && areaRaw) {
    const inferred = classifyMmtTrade(areaRaw);
    if (inferred) {
      tradeCode = inferred;
      tradeConfidence = 'INFERRED_FROM_TEXT';
    }
  }

  // 3. Timing & worker count
  const timing = parseTimingAndUrgency(raw.timing);
  const counts = parseWorkerCount(raw.count, raw.workersNeeded);

  // 4. 6-hour dedup fingerprint (phone + intent + city + trade + IST day bucket)
  const istDate = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  const fpSource = `${customerPhone}|${raw.intent.toUpperCase()}|${(city || 'unknown').toLowerCase()}|${tradeCode}|${istDate}`;
  const fingerprint = createHash('sha256').update(fpSource).digest('hex').slice(0, 32);

  return {
    inquiryNumber: raw.inquiryNumber,
    platform: 'MMT',
    sourceType,
    intent: String(raw.intent || '').trim().toUpperCase(),
    customerName,
    customerPhone,
    cityRaw,
    city: city || 'Unspecified',
    state,
    areaRaw,
    coords: {
      lat: coordsInfo.lat,
      lng: coordsInfo.lng,
      precision: coordsInfo.precision,
    },
    tradeRaw,
    tradeCode,
    tradeLabel: tradeRaw && tradeConfidence === 'EXPLICIT' ? tradeRaw : TRADE_LABELS[tradeCode],
    tradeConfidence,
    urgency: timing.urgency,
    requiredAt: timing.requiredAt,
    timingLabel: timing.label,
    workerCountMin: counts.min,
    workerCountMax: counts.max,
    workerCountLabel: counts.label,
    message: raw.message || null,
    sourceUrl: raw.sourceUrl || null,
    dataQualityFlags: flags,
    fingerprint,
    isTestReminder: Boolean(raw.isTestReminder),
  };
}
