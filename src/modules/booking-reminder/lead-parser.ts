import { createHash } from 'crypto';
import {
  canonicalizeCity,
  canonicalizeGoodsType,
  canonicalizeState,
  canonicalizeVehicle,
  extractCityAndState,
  normalizeIndianPhone,
} from '@shared/utils/piiMask';
import { isFallbackCoordinate, resolveIndianCoordinates } from '@shared/geo/indianCities';
import type {
  BookingSourceType,
  BookingUrgency,
  NormalizedBookingLead,
  RawGmtInquiry,
  VehicleClass,
} from './types';

// Extended city typo aliases discovered in live WhatsApp_Enquiries PDF
const EXTRA_CITY_ALIASES: Record<string, string> = {
  banglore: 'Bengaluru',
  benglor: 'Bengaluru',
  bengluru: 'Bengaluru',
  calcuta: 'Kolkata',
  kolkatta: 'Kolkata',
  mysor: 'Mysuru',
  manglore: 'Mangaluru',
  gondiya: 'Gondia',
  tumkur: 'Tumakuru',
  nnamakkal: 'Namakkal',
  hubbali: 'Hubballi',
  puneet: 'Pune',
  gujrat: 'Gujarat',
  maharastra: 'Maharashtra',
  hydrabad: 'Hyderabad',
  hyd: 'Hyderabad',
  chenai: 'Chennai',
  ahmdabad: 'Ahmedabad',
  ahemdabad: 'Ahmedabad',
  baroda: 'Vadodara',
  luckhnow: 'Lucknow',
  varansi: 'Varanasi',
  coimbator: 'Coimbatore',
  vizag: 'Visakhapatnam',
  vijaywada: 'Vijayawada',
  gurgon: 'Gurugram',
  gurgoan: 'Gurugram',
  bombay: 'Mumbai',
  bhiwand: 'Bhiwandi',
  bijapur: 'Vijayapura',
  vijayapur: 'Vijayapura',
  gulbarga: 'Kalaburagi',
  bellary: 'Ballari',
  bilaspur: 'Bilaspur',
  raipur: 'Raipur',
  raichur: 'Raichur',
  jalgaon: 'Jalgaon',
  korba: 'Korba',
  bhilai: 'Bhilai',
  durg: 'Durg',
};

const KNOWN_CITIES = [
  'Bengaluru', 'Mumbai', 'Pune', 'Nagpur', 'Nashik', 'Thane', 'Navi Mumbai', 'Bhiwandi',
  'Kolkata', 'Howrah', 'Siliguri', 'Durgapur', 'Asansol', 'Haldia', 'Barrackpore', 'Kharagpur',
  'Delhi', 'Noida', 'Greater Noida', 'Gurugram', 'Ghaziabad', 'Faridabad',
  'Chennai', 'Coimbatore', 'Madurai', 'Salem', 'Namakkal', 'Tiruppur', 'Hosur',
  'Hyderabad', 'Warangal', 'Vijayawada', 'Visakhapatnam', 'Guntur', 'Tirupati', 'Nellore',
  'Ahmedabad', 'Surat', 'Vadodara', 'Rajkot', 'Vapi', 'Bharuch', 'Ankleshwar', 'Gandhidham',
  'Jaipur', 'Jodhpur', 'Udaipur', 'Kota', 'Indore', 'Bhopal', 'Jabalpur', 'Gwalior',
  'Lucknow', 'Kanpur', 'Varanasi', 'Agra', 'Meerut', 'Prayagraj', 'Gorakhpur',
  'Patna', 'Muzaffarpur', 'Gaya', 'Ranchi', 'Jamshedpur', 'Dhanbad', 'Bokaro',
  'Bhubaneswar', 'Cuttack', 'Rourkela', 'Raipur', 'Bilaspur', 'Guwahati', 'Kochi',
  'Thiruvananthapuram', 'Kozhikode', 'Chandigarh', 'Ludhiana', 'Jalandhar', 'Amritsar',
  'Dehradun', 'Haridwar', 'Mysuru', 'Mangaluru', 'Hubballi', 'Belagavi', 'Tumakuru',
  'Ballari', 'Gondia', 'Aurangabad', 'Solapur', 'Kolhapur', 'Goa', 'Panaji',
  'Vijayapura', 'Raichur', 'Kalaburagi', 'Bilaspur', 'Raipur', 'Bhilai', 'Durg', 'Korba', 'Jalgaon',
];

// RTO 2-letter state prefix → State Name (for verified drivers missing GPS/address)
export const RTO_PREFIX_TO_STATE: Record<string, string> = {
  AN: 'Andaman and Nicobar',
  AP: 'Andhra Pradesh',
  AR: 'Arunachal Pradesh',
  AS: 'Assam',
  BR: 'Bihar',
  CG: 'Chhattisgarh',
  CH: 'Chandigarh',
  DD: 'Daman and Diu',
  DL: 'Delhi',
  DN: 'Dadra and Nagar Haveli',
  GA: 'Goa',
  GJ: 'Gujarat',
  HP: 'Himachal Pradesh',
  HR: 'Haryana',
  JH: 'Jharkhand',
  JK: 'Jammu and Kashmir',
  KA: 'Karnataka',
  KL: 'Kerala',
  LA: 'Ladakh',
  LD: 'Lakshadweep',
  MH: 'Maharashtra',
  ML: 'Meghalaya',
  MN: 'Manipur',
  MP: 'Madhya Pradesh',
  MZ: 'Mizoram',
  NL: 'Nagaland',
  OD: 'Odisha',
  OR: 'Odisha',
  PB: 'Punjab',
  PY: 'Puducherry',
  RJ: 'Rajasthan',
  SK: 'Sikkim',
  TG: 'Telangana',
  TN: 'Tamil Nadu',
  TR: 'Tripura',
  TS: 'Telangana',
  UK: 'Uttarakhand',
  UP: 'Uttar Pradesh',
  WB: 'West Bengal',
};

// ReDoS-safe regex patterns
const WILDCARD_DROP_RE = /^(?:all(?:\s+india)?|pan[\s-]?india|anywhere|any\s+state|india)$/i;
const STATE_ONLY_DROP_RE =
  /^(?:all\s+)?(guj(?:a?rat)|maha(?:rashtra|stra)|odisha|orissa|rajasthan|karnataka|west\s*bengal|tamil\s*nadu|andhra\s*pradesh|telangana|uttar\s*pradesh|madhya\s*pradesh|bihar|jharkhand|haryana|punjab|kerala|assam|chhattisgarh|goa|uttarakhand)(?:,?\s*india)?$/i;
const GARBLED_UNICODE_RE =
  /[^\x00-\x7F\u0900-\u097F\u0980-\u09FF\u0A00-\u0A7F\u0A80-\u0AFF\u0B80-\u0BFF\u0C00-\u0C7F\u0C80-\u0CFF\u2000-\u206F]/;
const EMAIL_TYPO_RE =
  /@(?:gmail|yahoo|hotmail|outlook)\.(?:con|cm|om|co)$|@gamil\.com$|@\.|(\.\.)/i;
const PICKUP_TIMING_RE =
  /Pickup Timing:\s*(Immediate|Within 4 Hours|Today(?:\s+by\s+(\d{1,2}:\d{2}))?|Tomorrow(?:\s+by\s+(\d{1,2}:\d{2}))?|Scheduled:\s*(\d{4}-\d{2}-\d{2})(?:\s+at\s+(\d{1,2}:\d{2}))?|Flexible)/i;
const WEIGHT_TON_RE = /(\d+(?:\.\d{1,2})?)\s*(?:mt|ton(?:ne)?s?|t)\b/i;
const WEIGHT_KG_RE = /(\d{2,5})\s*(?:kg|kilo(?:gram)?s?)\b/i;

// Vehicle text override patterns (handles Hinglish spellings seen in live PDF)
const VEHICLE_FEET_RE = /\b(32|30|28|24|22|20|19|17|14|10|9|8|7)\s*(?:ft|feet|fut|fet|foot)\b/i;
const VEHICLE_WHEEL_RE = /\b(6|10|12|14|16|18|22)\s*(?:wheel(?:er|s)?|chakka|tyre)\b/i;
const VEHICLE_BRAND_RE =
  /\b(tata\s*ace|chh?ota\s*hathi|jeeto|intra(?:\s*v\d{2})?|bolero(?:\s*pik?up)?|dost|407|eicher|sxl|mxl|container|trailer|flatbed|3\s*wheel(?:er)?|auto|ape)\b/i;

/**
 * Pure TypeScript Jaro-Winkler similarity (0..1) for spelling-error resilience.
 * Zero dependencies, O(m*n) on short city strings (< 25 chars).
 */
export function jaroWinkler(aRaw: string, bRaw: string): number {
  const a = aRaw.toLowerCase().trim();
  const b = bRaw.toLowerCase().trim();
  if (!a || !b) return 0;
  if (a === b) return 1;

  const matchDistance = Math.floor(Math.max(a.length, b.length) / 2) - 1;
  const aMatches = new Array(a.length).fill(false);
  const bMatches = new Array(b.length).fill(false);
  let matches = 0;

  for (let i = 0; i < a.length; i++) {
    const start = Math.max(0, i - matchDistance);
    const end = Math.min(i + matchDistance + 1, b.length);
    for (let j = start; j < end; j++) {
      if (bMatches[j] || a[i] !== b[j]) continue;
      aMatches[i] = true;
      bMatches[j] = true;
      matches++;
      break;
    }
  }
  if (matches === 0) return 0;

  let k = 0;
  let transpositions = 0;
  for (let i = 0; i < a.length; i++) {
    if (!aMatches[i]) continue;
    while (!bMatches[k]) k++;
    if (a[i] !== b[k]) transpositions++;
    k++;
  }

  const jaro =
    (matches / a.length + matches / b.length + (matches - transpositions / 2) / matches) / 3;

  let prefix = 0;
  for (let i = 0; i < Math.min(4, a.length, b.length); i++) {
    if (a[i] === b[i]) prefix++;
    else break;
  }
  return jaro + prefix * 0.1 * (1 - jaro);
}

/**
 * Canonicalizes a city name using exact dictionary + alias table + strict fuzzy fallback.
 * Fuzzy threshold is raised to >= 0.94 with length diff <= 1 to prevent cross-city collisions
 * like "bijapur" <-> "bilaspur" (0.895) or "raipur" <-> "raichur" (0.894).
 */
export function normalizeCityName(raw?: string | null): string {
  const base = canonicalizeCity(raw);
  if (!base) return '';
  const low = base.toLowerCase();
  if (EXTRA_CITY_ALIASES[low]) return EXTRA_CITY_ALIASES[low];

  // Skip fuzzy matching on short tokens or words differing by >1 char
  if (low.length >= 6) {
    let best = '';
    let bestScore = 0;
    for (const c of KNOWN_CITIES) {
      if (Math.abs(low.length - c.length) > 1) continue;
      const s = jaroWinkler(low, c);
      if (s > bestScore) {
        bestScore = s;
        best = c;
      }
    }
    if (bestScore >= 0.94) return best;
  }
  return base;
}

/**
 * Resolves coordinates strictly for a known city name — NEVER returns the Nagpur centroid
 * fallback (21.1458, 79.0882) or Barrackpore/state-capital fallback for unrelated cities.
 */
export function resolveCityCoordsStrict(city?: string | null): { lat: number; lng: number } | null {
  const clean = normalizeCityName(city);
  if (!clean) return null;
  const low = clean.toLowerCase();
  const res = resolveIndianCoordinates(null, null, clean);
  // Reject Nagpur centroid fallback unless the city actually IS Nagpur
  if (
    Math.abs(res.lat - 21.1458) < 0.001 &&
    Math.abs(res.lng - 79.0882) < 0.001 &&
    !low.includes('nagpur')
  ) {
    return null;
  }
  // Reject legacy Barrackpore fallback unless the city actually IS Barrackpore/North 24 Parganas
  if (
    Math.abs(res.lat - 22.7667) < 0.001 &&
    Math.abs(res.lng - 88.3667) < 0.001 &&
    !/barrackpore|barasat|madhyamgram|titagarh|panihati|north 24|khardah/.test(low)
  ) {
    return null;
  }
  return res;
}

export function classifyVehicleCode(code: string): {
  vehicleClass: VehicleClass;
  bodyPreference: 'OPEN' | 'CLOSED' | 'ANY';
} {
  const c = String(code || '').toUpperCase();
  if (/TRAILER|40FT/.test(c)) return { vehicleClass: 'TRAILER', bodyPreference: 'OPEN' };
  if (/CONTAINER/.test(c)) return { vehicleClass: 'ICV_HCV', bodyPreference: 'CLOSED' };
  if (/TRUCK_(14|17|19|20|22|24|28|30|32)FT/.test(c)) {
    const bodyPreference = /CLOSED/.test(c) ? 'CLOSED' : /OPEN/.test(c) ? 'OPEN' : 'ANY';
    return { vehicleClass: 'ICV_HCV', bodyPreference };
  }
  if (/BOLERO|INTRA|DOST|MINI_OPEN_PICKUP|MINI_CLOSED_VAN|LCV_BOX/.test(c)) {
    const bodyPreference = /CLOSED|BOX/.test(c) ? 'CLOSED' : /OPEN|BOLERO|DOST/.test(c) ? 'OPEN' : 'ANY';
    return { vehicleClass: 'LCV', bodyPreference };
  }
  if (/BIKE|THREE_WHEELER|TATA_ACE|MINI_TRUCK|JEETO/.test(c)) {
    return { vehicleClass: 'MINI', bodyPreference: 'ANY' };
  }
  return { vehicleClass: 'ANY', bodyPreference: 'ANY' };
}

export function extractRtoState(vehicleNumber?: string | null): {
  state: string;
  rtoPrefix: string;
  rtoCode: string;
} | null {
  const clean = String(vehicleNumber || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const m = clean.match(/^([A-Z]{2})(\d{2})/);
  if (!m) return null;
  const state = RTO_PREFIX_TO_STATE[m[1]];
  if (!state) return null;
  return { state, rtoPrefix: m[1], rtoCode: `${m[1]}${m[2]}` };
}

function parseWeightKg(text: string): number | null {
  const tonMatch = text.match(WEIGHT_TON_RE);
  if (tonMatch) {
    const val = parseFloat(tonMatch[1]);
    if (Number.isFinite(val) && val > 0 && val <= 60) return Math.round(val * 1000);
  }
  const kgMatch = text.match(WEIGHT_KG_RE);
  if (kgMatch) {
    const val = parseInt(kgMatch[1], 10);
    if (Number.isFinite(val) && val >= 20 && val <= 60000) return val;
  }
  return null;
}

function parsePickupTiming(notes: string | null | undefined, query: string | null | undefined): {
  urgency: BookingUrgency;
  requiredAt: Date | null;
  label: string;
} {
  const text = [notes, query].filter(Boolean).join(' ');
  const m = text.match(PICKUP_TIMING_RE);
  if (!m) {
    if (/\b(urgent|immediate|abhi|turant|asap)\b/i.test(text)) {
      return { urgency: 'IMMEDIATE', requiredAt: null, label: 'Urgent / Immediate (from text)' };
    }
    return { urgency: 'FLEXIBLE', requiredAt: null, label: 'Flexible / Not Specified' };
  }

  const full = m[1];
  const low = full.toLowerCase();
  if (low.startsWith('immediate')) return { urgency: 'IMMEDIATE', requiredAt: null, label: 'Immediate (1–2 Hours)' };
  if (low.startsWith('within 4')) return { urgency: 'UNDER_4H', requiredAt: null, label: 'Within 4 Hours' };
  if (low.startsWith('today')) {
    return { urgency: 'TODAY', requiredAt: null, label: m[2] ? `Today by ${m[2]} IST` : 'Today' };
  }
  if (low.startsWith('tomorrow')) {
    const d = new Date(Date.now() + 24 * 3600 * 1000);
    return {
      urgency: 'TOMORROW',
      requiredAt: d,
      label: m[3] ? `Tomorrow by ${m[3]} IST` : 'Tomorrow',
    };
  }
  if (low.startsWith('scheduled') && m[4]) {
    const timePart = m[5] || '09:00';
    // Parse strictly as IST (+05:30)
    const parsed = new Date(`${m[4]}T${timePart}:00+05:30`);
    const valid = !Number.isNaN(parsed.getTime());
    return {
      urgency: 'SCHEDULED',
      requiredAt: valid ? parsed : null,
      label: `Scheduled: ${m[4]} at ${timePart} IST`,
    };
  }
  return { urgency: 'FLEXIBLE', requiredAt: null, label: 'Flexible / Standard' };
}

function inferVehicleFromFreeText(text: string): { code: string; label: string } | null {
  if (!text) return null;
  const brand = text.match(VEHICLE_BRAND_RE);
  if (brand) {
    const v = canonicalizeVehicle(brand[1]);
    return { code: v.code, label: v.label };
  }
  const ft = text.match(VEHICLE_FEET_RE);
  if (ft) {
    const size = parseInt(ft[1], 10);
    if (size <= 10) return { code: 'BOLERO_PICKUP', label: `Pickup / ${size}ft` };
    if (size <= 14) return { code: 'TRUCK_14FT', label: '14ft Eicher Truck' };
    if (size <= 17) return { code: 'TRUCK_17FT', label: '17ft Commercial Truck' };
    if (size <= 19) return { code: 'TRUCK_19FT', label: '19ft ICV Truck' };
    if (size <= 20) return { code: 'TRUCK_20FT', label: '20ft Commercial Truck' };
    if (size <= 24) return { code: 'TRUCK_22FT_OPEN', label: `${size}ft Truck` };
    return { code: 'TRUCK_32FT_OPEN', label: `${size}ft Heavy Truck` };
  }
  const wh = text.match(VEHICLE_WHEEL_RE);
  if (wh) {
    const w = parseInt(wh[1], 10);
    if (w === 6) return { code: 'TRUCK_17FT', label: '6-Wheeler (17–19ft)' };
    if (w === 10) return { code: 'TRUCK_22FT_OPEN', label: '10-Wheeler (22–24ft)' };
    if (w >= 12) return { code: 'TRUCK_32FT_OPEN', label: `${w}-Wheeler Heavy Truck` };
  }
  return null;
}

export function buildDedupFingerprint(lead: {
  customerPhone: string;
  pickupCity: string;
  dropCity: string;
  vehicleClass: VehicleClass;
}): string {
  const payload = [
    normalizeIndianPhone(lead.customerPhone),
    lead.pickupCity.toLowerCase().trim(),
    lead.dropCity.toLowerCase().trim(),
    lead.vehicleClass,
  ].join('|');
  return createHash('sha256').update(payload).digest('hex').slice(0, 32);
}

/**
 * Parses and normalizes a raw GMT WhatsApp / QR inquiry into a clean contract.
 */
export function parseGmtInquiry(raw: RawGmtInquiry, sourceType: BookingSourceType): NormalizedBookingLead {
  const flags: string[] = [];
  const customerPhone = normalizeIndianPhone(raw.phone);

  // Name cleanup (flag phone-number-as-name)
  let customerName = String(raw.name || '').trim();
  if (!customerName || /^[\d+\s()-]{6,}$/.test(customerName)) {
    customerName = 'Unknown Shipper';
    flags.push('MISSING_OR_PHONE_NAME');
  }

  // Email typo check
  const customerEmail = raw.email ? String(raw.email).trim() : null;
  if (customerEmail && EMAIL_TYPO_RE.test(customerEmail)) {
    flags.push('EMAIL_TYPO');
  }

  // Pickup extraction & coordinates
  const pickupRaw = String(raw.pickupCity || raw.city || '').trim();
  if (GARBLED_UNICODE_RE.test(pickupRaw)) flags.push('GARBLED_PICKUP_TEXT');
  const pickupParsed = extractCityAndState(pickupRaw);
  const pickupCity = normalizeCityName(pickupParsed.city || pickupRaw);
  const pickupState = canonicalizeState(pickupParsed.state, pickupCity) || '';

  let pickupCoords: NormalizedBookingLead['pickupCoords'] = { lat: null, lng: null, precision: 'UNKNOWN' };
  if (
    raw.pickupLat != null &&
    raw.pickupLng != null &&
    Number.isFinite(raw.pickupLat) &&
    Number.isFinite(raw.pickupLng) &&
    !isFallbackCoordinate(raw.pickupLat, raw.pickupLng)
  ) {
    pickupCoords = { lat: raw.pickupLat, lng: raw.pickupLng, precision: 'EXACT' };
  } else if (pickupCity) {
    const strict = resolveCityCoordsStrict(pickupCity);
    if (strict) {
      pickupCoords = { lat: strict.lat, lng: strict.lng, precision: 'CITY' };
    }
  }

  // Drop extraction with wildcard/state-only handling
  const dropRaw = String(raw.dropCity || '').trim();
  let dropCity = '';
  let dropState = '';
  let dropScope: NormalizedBookingLead['dropScope'] = 'UNKNOWN';
  if (!dropRaw) {
    flags.push('MISSING_DROP');
  } else if (WILDCARD_DROP_RE.test(dropRaw)) {
    dropScope = 'ALL_INDIA';
    flags.push('ALL_INDIA_DROP');
  } else {
    const stateOnlyMatch = dropRaw.match(STATE_ONLY_DROP_RE);
    if (stateOnlyMatch) {
      dropScope = 'STATE';
      dropState = canonicalizeState(stateOnlyMatch[1]);
      flags.push('STATE_ONLY_DROP');
    } else {
      if (GARBLED_UNICODE_RE.test(dropRaw)) flags.push('GARBLED_DROP_TEXT');
      const dp = extractCityAndState(dropRaw);
      dropCity = normalizeCityName(dp.city || dropRaw);
      dropState = canonicalizeState(dp.state, dropCity) || '';
      dropScope = dropCity ? 'CITY' : dropState ? 'STATE' : 'UNKNOWN';
    }
  }

  // Vehicle resolution + free-text override when modal default was left untouched
  const vehicleRequestedRaw = String(raw.vehicleType || '').trim();
  const freeText = [raw.goodsType, raw.query, raw.notes, raw.monthlyRequirement].filter(Boolean).join(' ');
  const isModalDefault = !vehicleRequestedRaw || /^tata ace\/mini truck$/i.test(vehicleRequestedRaw);
  const inferred = inferVehicleFromFreeText(freeText);

  let vehicleRequestedCode: string;
  let vehicleRequestedLabel: string;
  let vehicleConfidence: NormalizedBookingLead['vehicleConfidence'];

  if (isModalDefault && inferred) {
    vehicleRequestedCode = inferred.code;
    vehicleRequestedLabel = inferred.label;
    vehicleConfidence = 'INFERRED_FROM_TEXT';
    flags.push('VEHICLE_OVERRIDDEN_FROM_TEXT');
  } else if (vehicleRequestedRaw) {
    const v = canonicalizeVehicle(vehicleRequestedRaw);
    vehicleRequestedCode = v.code;
    vehicleRequestedLabel = v.label;
    vehicleConfidence = isModalDefault ? 'FORM_DEFAULT' : 'EXPLICIT';
  } else if (inferred) {
    vehicleRequestedCode = inferred.code;
    vehicleRequestedLabel = inferred.label;
    vehicleConfidence = 'INFERRED_FROM_TEXT';
  } else {
    vehicleRequestedCode = 'COMMERCIAL_TRUCK';
    vehicleRequestedLabel = 'Any Commercial Truck';
    vehicleConfidence = 'FORM_DEFAULT';
  }

  const { vehicleClass, bodyPreference } = classifyVehicleCode(vehicleRequestedCode);
  const weightKg = parseWeightKg(freeText);
  const timing = parsePickupTiming(raw.notes, raw.query);

  const lead: NormalizedBookingLead = {
    inquiryNumber: raw.inquiryNumber,
    platform: 'GMT',
    sourceType,
    intent: String(raw.intent || ''),
    customerName,
    customerPhone,
    customerEmail,
    companyName: raw.companyName ? String(raw.companyName).trim() : null,
    pickupRaw,
    pickupCity,
    pickupState,
    pickupCoords,
    dropRaw,
    dropCity,
    dropState,
    dropScope,
    vehicleRequestedRaw,
    vehicleRequestedCode,
    vehicleRequestedLabel,
    vehicleClass,
    vehicleBodyPreference: bodyPreference,
    vehicleConfidence,
    goodsType: (() => {
      const rawGoods = String(raw.goodsType || '').replace(/[\r\n]+/g, ' ').trim();
      if (rawGoods.length >= 2 && rawGoods.length <= 60 && !/[6-9]\d{9}/.test(rawGoods)) {
        return rawGoods;
      }
      return canonicalizeGoodsType(raw.goodsType || raw.query);
    })(),
    weightKg,
    urgency: timing.urgency,
    requiredAt: timing.requiredAt,
    pickupTimingLabel: timing.label,
    monthlyRequirement: raw.monthlyRequirement ? String(raw.monthlyRequirement).trim() : null,
    query: raw.query ? String(raw.query).trim() : null,
    sourceUrl: raw.sourceUrl ? String(raw.sourceUrl).trim() : null,
    notes: raw.notes ? String(raw.notes).trim() : null,
    preferredDriverId: raw.preferredDriverId || null,
    truckCode: raw.truckCode || null,
    dataQualityFlags: flags,
    fingerprint: '',
    isTestReminder: Boolean(raw.isTestReminder),
  };

  lead.fingerprint = buildDedupFingerprint(lead);
  return lead;
}
