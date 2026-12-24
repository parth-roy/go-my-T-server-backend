/**
 * Centralized PII masking, free-text scrubbing, and logistics entity
 * canonicalization for GoMyTruck's public-facing Load Board and unauthenticated APIs.
 *
 * All masking MUST run server-side so raw phone numbers, emails, OTPs, GSTINs,
 * and street addresses never reach unauthenticated HTTP responses or HTML DOMs.
 */

export function normalizeIndianPhone(raw?: string | null): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  if (digits.length >= 10) return digits.slice(-10);
  return '';
}

export function isValidIndianMobile(raw?: string | null): boolean {
  const p = normalizeIndianPhone(raw);
  return /^[6-9]\d{9}$/.test(p);
}

/** Server-side masked phone: "+91 98••••••42" */
export function maskPhone(raw?: string | null): string {
  const p = normalizeIndianPhone(raw);
  if (p.length !== 10) return '+91 ••••••••••';
  return `+91 ${p.slice(0, 2)}••••••${p.slice(8)}`;
}

/** Safe anonymized shipper display name (never reveals full personal name or phone). */
export function maskShipperName(raw?: string | null, companyName?: string | null): string {
  if (companyName && companyName.trim().length > 2) {
    const clean = companyName.trim();
    if (!/\d{6,}/.test(clean)) {
      return clean.length > 28 ? `${clean.slice(0, 25)}...` : clean;
    }
  }
  const s = String(raw || '').trim();
  if (!s || /^[\d+\s()-]+$/.test(s)) return 'Verified Shipper';
  const parts = s.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return `${parts[0].slice(0, 1).toUpperCase()}${parts[0].slice(1, 3)}••• (Verified)`;
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

export function maskVehicleNumber(raw?: string | null): string {
  const s = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length < 6) return 'XX-00-XXXX';
  return `${s.slice(0, 2)}-${s.slice(2, 4)}-XXXX`;
}

/** Scrubs phone numbers, emails, URLs, and GSTIN-like identifiers from free text. */
export function scrubFreeText(raw?: string | null, maxLen = 220): string {
  if (!raw) return '';
  let text = String(raw);
  // Strip URLs
  text = text.replace(/https?:\/\/\S+|www\.\S+/gi, '[link removed]');
  // Strip emails
  text = text.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[contact hidden]');
  // Strip Indian phone numbers (with optional +91, spaces, hyphens)
  text = text.replace(/(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}\b/g, '[phone hidden]');
  text = text.replace(/(?:\+?91[\s-]?)?[6-9]\d{2}[\s-]?\d{3}[\s-]?\d{4}\b/g, '[phone hidden]');
  text = text.replace(/\b\d{10,12}\b/g, '[number hidden]');
  // Strip GSTIN pattern (15 chars alphanumeric)
  text = text.replace(/\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/gi, '[id hidden]');
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > maxLen ? `${text.slice(0, maxLen - 3)}...` : text;
}

export function slugify(raw?: string | null): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

// ── Test / internal record filter ────────────────────────────────────────────
export const TEST_PHONES = new Set([
  '9000000000', '9000000001', '9000000002', '9000000003',
  '9100000001', '9100000002', '9100000003',
  '9999999999', '8888888888', '9876543210', '1234567890', '0000000000',
  '9331455888', '9331477999', '9331488999', '8528526545', '7656789898',
]);

export function isTestLoad(name?: string | null, phone?: string | null, email?: string | null): boolean {
  const p = normalizeIndianPhone(phone);
  if (p && TEST_PHONES.has(p)) return true;
  const e = String(email || '').toLowerCase();
  if (/customer\d*@test\.com|example\.com|parthroy480|@parther\.in|apple\.com/.test(e)) return true;
  const n = String(name || '').toLowerCase();
  if (/verification bot|apple reviewer|^test\s*\d*$|^dummy$|^qa\b/.test(n.trim())) return true;
  return false;
}

// ── City & State Canonicalization ────────────────────────────────────────────
const CITY_ALIAS_MAP: Record<string, string> = {
  bangalore: 'Bengaluru',
  'bangalore urban': 'Bengaluru',
  'bangalore rural': 'Bengaluru',
  bengaluru: 'Bengaluru',
  'new delhi': 'Delhi',
  'delhi ncr': 'Delhi',
  delhi: 'Delhi',
  bombay: 'Mumbai',
  calcutta: 'Kolkata',
  madras: 'Chennai',
  mysore: 'Mysuru',
  hubli: 'Hubballi',
  'hubli-dharwad': 'Hubballi',
  belgaum: 'Belagavi',
  mangalore: 'Mangaluru',
  bellary: 'Ballari',
  gurgaon: 'Gurugram',
  poona: 'Pune',
  baroda: 'Vadodara',
  cochin: 'Kochi',
  trivandrum: 'Thiruvananthapuram',
  benaras: 'Varanasi',
  banaras: 'Varanasi',
  cawnpore: 'Kanpur',
  secunderabad: 'Hyderabad',
  gauhati: 'Guwahati',
  vizag: 'Visakhapatnam',
  'navi mumbai': 'Navi Mumbai',
  'greater noida': 'Greater Noida',
  noida: 'Noida',
  ghaziabad: 'Ghaziabad',
  faridabad: 'Faridabad',
};

const STATE_ALIAS_MAP: Record<string, string> = {
  keralam: 'Kerala',
  kerala: 'Kerala',
  orissa: 'Odisha',
  odisha: 'Odisha',
  uttaranchal: 'Uttarakhand',
  uttarakhand: 'Uttarakhand',
  pondicherry: 'Puducherry',
  'nct of delhi': 'Delhi',
  'new delhi': 'Delhi',
  delhi: 'Delhi',
  maharastra: 'Maharashtra',
  maharashtra: 'Maharashtra',
  'west bengal': 'West Bengal',
  bengal: 'West Bengal',
  wb: 'West Bengal',
  ka: 'Karnataka',
  karnataka: 'Karnataka',
  mh: 'Maharashtra',
  up: 'Uttar Pradesh',
  'uttar pradesh': 'Uttar Pradesh',
  br: 'Bihar',
  bihar: 'Bihar',
  gj: 'Gujarat',
  gujarat: 'Gujarat',
  tn: 'Tamil Nadu',
  'tamil nadu': 'Tamil Nadu',
  ts: 'Telangana',
  telangana: 'Telangana',
  ap: 'Andhra Pradesh',
  'andhra pradesh': 'Andhra Pradesh',
  rj: 'Rajasthan',
  rajasthan: 'Rajasthan',
  mp: 'Madhya Pradesh',
  'madhya pradesh': 'Madhya Pradesh',
  cg: 'Chhattisgarh',
  chhattisgarh: 'Chhattisgarh',
  hr: 'Haryana',
  haryana: 'Haryana',
  pb: 'Punjab',
  punjab: 'Punjab',
  jh: 'Jharkhand',
  jharkhand: 'Jharkhand',
  as: 'Assam',
  assam: 'Assam',
  ga: 'Goa',
  goa: 'Goa',
  jk: 'Jammu and Kashmir',
  'jammu & kashmir': 'Jammu and Kashmir',
  'jammu and kashmir': 'Jammu and Kashmir',
  hp: 'Himachal Pradesh',
  'himachal pradesh': 'Himachal Pradesh',
  tr: 'Tripura',
  tripura: 'Tripura',
};

const CITY_TO_STATE: Record<string, string> = {
  kolkata: 'West Bengal', howrah: 'West Bengal', dankuni: 'West Bengal', barrackpore: 'West Bengal',
  siliguri: 'West Bengal', durgapur: 'West Bengal', asansol: 'West Bengal', haldia: 'West Bengal',
  kharagpur: 'West Bengal', uluberia: 'West Bengal', sankrail: 'West Bengal', bardhaman: 'West Bengal',
  bengaluru: 'Karnataka', mysuru: 'Karnataka', hubballi: 'Karnataka', belagavi: 'Karnataka',
  mangaluru: 'Karnataka', hassan: 'Karnataka', hosapete: 'Karnataka', tumakuru: 'Karnataka',
  ballari: 'Karnataka', shivamogga: 'Karnataka', davanagere: 'Karnataka', kalaburagi: 'Karnataka',
  mumbai: 'Maharashtra', 'navi mumbai': 'Maharashtra', bhiwandi: 'Maharashtra', pune: 'Maharashtra',
  chakan: 'Maharashtra', nagpur: 'Maharashtra', nashik: 'Maharashtra', thane: 'Maharashtra',
  aurangabad: 'Maharashtra', solapur: 'Maharashtra', kolhapur: 'Maharashtra', kalamboli: 'Maharashtra',
  delhi: 'Delhi', 'new delhi': 'Delhi',
  noida: 'Uttar Pradesh', 'greater noida': 'Uttar Pradesh', ghaziabad: 'Uttar Pradesh',
  kanpur: 'Uttar Pradesh', lucknow: 'Uttar Pradesh', varanasi: 'Uttar Pradesh', agra: 'Uttar Pradesh',
  hapur: 'Uttar Pradesh', meerut: 'Uttar Pradesh', prayagraj: 'Uttar Pradesh', gorakhpur: 'Uttar Pradesh',
  gurugram: 'Haryana', faridabad: 'Haryana', panipat: 'Haryana', sonipat: 'Haryana', kundli: 'Haryana',
  ludhiana: 'Punjab', amritsar: 'Punjab', jalandhar: 'Punjab', chandigarh: 'Chandigarh',
  jaipur: 'Rajasthan', jodhpur: 'Rajasthan', udaipur: 'Rajasthan', kota: 'Rajasthan', bhiwadi: 'Rajasthan',
  ahmedabad: 'Gujarat', surat: 'Gujarat', vadodara: 'Gujarat', rajkot: 'Gujarat', gandhidham: 'Gujarat',
  vapi: 'Gujarat', bharuch: 'Gujarat', ankleshwar: 'Gujarat',
  patna: 'Bihar', biharsharif: 'Bihar', darbhanga: 'Bihar', muzaffarpur: 'Bihar', gaya: 'Bihar',
  ranchi: 'Jharkhand', jamshedpur: 'Jharkhand', dhanbad: 'Jharkhand', bokaro: 'Jharkhand',
  bhubaneswar: 'Odisha', cuttack: 'Odisha', rourkela: 'Odisha', paradeep: 'Odisha',
  guwahati: 'Assam', silchar: 'Assam', dibrugarh: 'Assam', sribhumi: 'Assam',
  raipur: 'Chhattisgarh', bilaspur: 'Chhattisgarh', bhilai: 'Chhattisgarh',
  bhopal: 'Madhya Pradesh', indore: 'Madhya Pradesh', jabalpur: 'Madhya Pradesh', gwalior: 'Madhya Pradesh', ujjain: 'Madhya Pradesh',
  hyderabad: 'Telangana', warangal: 'Telangana',
  chennai: 'Tamil Nadu', coimbatore: 'Tamil Nadu', madurai: 'Tamil Nadu', namakkal: 'Tamil Nadu', tiruppur: 'Tamil Nadu', salem: 'Tamil Nadu',
  vijayawada: 'Andhra Pradesh', visakhapatnam: 'Andhra Pradesh', tirupati: 'Andhra Pradesh', guntur: 'Andhra Pradesh',
  kochi: 'Kerala', thiruvananthapuram: 'Kerala', kozhikode: 'Kerala', thrissur: 'Kerala',
  rishikesh: 'Uttarakhand', dehradun: 'Uttarakhand', haridwar: 'Uttarakhand', roorkee: 'Uttarakhand',
  jammu: 'Jammu and Kashmir', srinagar: 'Jammu and Kashmir',
  panaji: 'Goa', margao: 'Goa',
};

export function canonicalizeCity(raw?: string | null): string {
  const cleaned = String(raw || '')
    .replace(/\b\d{6}\b/g, '')
    .replace(/\s+hub$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const low = cleaned.toLowerCase();
  if (CITY_ALIAS_MAP[low]) return CITY_ALIAS_MAP[low];
  return cleaned
    .split(' ')
    .map((w) => (w.length > 0 ? w[0].toUpperCase() + w.slice(1).toLowerCase() : ''))
    .join(' ');
}

export function canonicalizeState(rawState?: string | null, city?: string | null): string {
  const cleaned = String(rawState || '').replace(/\b\d{6}\b/g, '').replace(/\s+/g, ' ').trim();
  const low = cleaned.toLowerCase();
  if (STATE_ALIAS_MAP[low]) return STATE_ALIAS_MAP[low];
  if (cleaned && low !== 'unknown' && low !== 'n/a' && low !== 'india') return cleaned;
  const cKey = canonicalizeCity(city).toLowerCase();
  if (cKey && CITY_TO_STATE[cKey]) return CITY_TO_STATE[cKey];
  return '';
}

export function extractCityAndState(address?: string | null, fallbackCity?: string | null, fallbackState?: string | null) {
  const parts = String(address || '').split(',').map((p) => p.trim()).filter(Boolean);
  const noIndia = parts.length && parts[parts.length - 1].toLowerCase() === 'india' ? parts.slice(0, -1) : parts;
  let parsedCity = '';
  let parsedState = '';
  if (noIndia.length >= 2) {
    parsedState = noIndia[noIndia.length - 1];
    parsedCity = noIndia[noIndia.length - 2];
  } else if (noIndia.length === 1) {
    parsedCity = noIndia[0];
  }
  const city = canonicalizeCity(fallbackCity || parsedCity);
  const state = canonicalizeState(fallbackState || parsedState, city) || 'India';
  // Provide only approximate area label (never house/flat/gate numbers!)
  const hubArea = noIndia.length >= 3 && !/^\d/.test(noIndia[0]) ? noIndia[0].slice(0, 32) : '';
  return { city: city || 'Pan India', state, hubArea };
}

// ── Goods Type Allowlist ─────────────────────────────────────────────────────
export function canonicalizeGoodsType(raw?: string | null): string {
  const s = String(raw || '').toLowerCase().trim();
  if (!s) return 'General Goods';
  if (/shift|household|home|bhk|relocat/.test(s)) return 'House Shifting';
  if (/furnit|sofa|bed|chair|table|almirah|mattress/.test(s)) return 'Furniture';
  if (/build|cement|sand|brick|tile|marble|granite|steel|iron|tmt|pipe|construct/.test(s)) return 'Building Materials';
  if (/machin|equip|spare|motor|pump|industrial|generator|tool/.test(s)) return 'Industrial Machinery';
  if (/electr|appliance|tv|fridge|ac\b|laptop|solar|battery/.test(s)) return 'Electronics';
  if (/textil|garment|cloth|fabric|saree|apparel|yarn|cotton/.test(s)) return 'Textiles / Garments';
  if (/paper|plywood|timber|wood|carton|box|packaging/.test(s)) return 'Paper / Plywood / Timber';
  if (/fmcg|food|grocery|rice|wheat|grain|agri|fruit|vegetab|onion|potato|spice|oil|sugar/.test(s)) return 'FMCG / Agri Produce';
  if (/pharma|medic|clinic|chemical|paint/.test(s)) return 'Pharma / Chemicals';
  if (/auto|bike|car|tyre|tire|vehicle/.test(s)) return 'Auto Parts / Vehicles';
  if (/coal|mineral|scrap|plastic/.test(s)) return 'Raw Materials / Bulk';
  if (/commercial|parcel|courier|e-?com/.test(s)) return 'General Commercial Goods';
  return 'General Goods';
}

// ── Vehicle Type Canonicalization ────────────────────────────────────────────
export interface PublicVehicleMeta {
  code: string;
  slug: string;
  label: string;
  shortLabel: string;
  capacityTons: number | null;
}

const VEHICLE_MAP: Record<string, PublicVehicleMeta> = {
  THREE_WHEELER: { code: 'THREE_WHEELER', slug: '3-wheeler-tempo', label: '3-Wheeler Cargo Tempo', shortLabel: '3-Wheeler', capacityTons: 0.5 },
  MINI_TRUCK: { code: 'MINI_TRUCK', slug: 'tata-ace', label: 'Mini Truck / Tata Ace', shortLabel: 'Mini Truck', capacityTons: 0.85 },
  TATA_ACE: { code: 'TATA_ACE', slug: 'tata-ace', label: 'Tata Ace / Chota Hathi', shortLabel: 'Tata Ace', capacityTons: 0.85 },
  MINI_OPEN_PICKUP: { code: 'MINI_OPEN_PICKUP', slug: 'bolero-pickup', label: 'Mini Open Pickup', shortLabel: 'Open Pickup', capacityTons: 1.5 },
  MINI_CLOSED_VAN: { code: 'MINI_CLOSED_VAN', slug: 'tata-intra', label: 'Mini Closed Van', shortLabel: 'Closed Van', capacityTons: 1.3 },
  TATA_INTRA: { code: 'TATA_INTRA', slug: 'tata-intra', label: 'Tata Intra V10 / V30', shortLabel: 'Tata Intra', capacityTons: 1.3 },
  BOLERO_PICKUP: { code: 'BOLERO_PICKUP', slug: 'bolero-pickup', label: 'Mahindra Bolero Pickup', shortLabel: 'Bolero Pickup', capacityTons: 1.5 },
  ASHOK_LEYLAND_DOST: { code: 'ASHOK_LEYLAND_DOST', slug: 'ashok-leyland-dost', label: 'Ashok Leyland Dost', shortLabel: 'AL Dost', capacityTons: 1.5 },
  LCV_BOX_TRUCK: { code: 'LCV_BOX_TRUCK', slug: 'lcv-box-truck', label: 'LCV Box Truck', shortLabel: 'LCV Box', capacityTons: 2.5 },
  TRUCK_14FT: { code: 'TRUCK_14FT', slug: '14ft-truck', label: '14ft Eicher Truck', shortLabel: '14ft Truck', capacityTons: 4.0 },
  TRUCK_14FT_OPEN: { code: 'TRUCK_14FT_OPEN', slug: '14ft-truck', label: '14ft Open Body Truck', shortLabel: '14ft Open', capacityTons: 4.0 },
  TRUCK_14FT_CLOSED: { code: 'TRUCK_14FT_CLOSED', slug: '14ft-container', label: '14ft Closed Container', shortLabel: '14ft Closed', capacityTons: 4.0 },
  TRUCK_17FT: { code: 'TRUCK_17FT', slug: '17ft-truck', label: '17ft Commercial Truck', shortLabel: '17ft Truck', capacityTons: 6.5 },
  TRUCK_17FT_CLOSED: { code: 'TRUCK_17FT_CLOSED', slug: '17ft-container', label: '17ft Closed Container', shortLabel: '17ft Closed', capacityTons: 6.5 },
  TRUCK_19FT: { code: 'TRUCK_19FT', slug: '19ft-truck', label: '19ft ICV Truck', shortLabel: '19ft Truck', capacityTons: 7.5 },
  TRUCK_20FT: { code: 'TRUCK_20FT', slug: '20ft-truck', label: '20ft Commercial Truck', shortLabel: '20ft Truck', capacityTons: 9.0 },
  TRUCK_22FT_OPEN: { code: 'TRUCK_22FT_OPEN', slug: '22ft-truck', label: '22ft Open Truck', shortLabel: '22ft Open', capacityTons: 12.0 },
  TRUCK_22FT_CLOSED: { code: 'TRUCK_22FT_CLOSED', slug: '22ft-container', label: '22ft Closed Container', shortLabel: '22ft Closed', capacityTons: 12.0 },
  TRUCK_24FT_OPEN: { code: 'TRUCK_24FT_OPEN', slug: '24ft-truck', label: '24ft Open Truck', shortLabel: '24ft Open', capacityTons: 14.0 },
  TRUCK_28FT_OPEN: { code: 'TRUCK_28FT_OPEN', slug: '28ft-truck', label: '28ft Open Truck', shortLabel: '28ft Open', capacityTons: 16.0 },
  TRUCK_30FT_OPEN: { code: 'TRUCK_30FT_OPEN', slug: '30ft-truck', label: '30ft Open Truck', shortLabel: '30ft Open', capacityTons: 18.0 },
  TRUCK_32FT_OPEN: { code: 'TRUCK_32FT_OPEN', slug: '32ft-open-truck', label: '32ft Open Truck', shortLabel: '32ft Open', capacityTons: 18.0 },
  CONTAINER_32FT: { code: 'CONTAINER_32FT', slug: '32ft-container', label: '32ft Container (SXL / MXL)', shortLabel: '32ft Container', capacityTons: 15.0 },
  TRAILER_40FT_SEMI: { code: 'TRAILER_40FT_SEMI', slug: '40ft-trailer', label: '40ft Semi Trailer', shortLabel: '40ft Trailer', capacityTons: 28.0 },
  TRAILER_40FT_FLATBED: { code: 'TRAILER_40FT_FLATBED', slug: '40ft-trailer', label: '40ft Flatbed Trailer', shortLabel: '40ft Flatbed', capacityTons: 32.0 },
};

export function canonicalizeVehicle(raw?: string | null): PublicVehicleMeta {
  const key = String(raw || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  if (VEHICLE_MAP[key]) return VEHICLE_MAP[key];
  const low = String(raw || '').toLowerCase();
  if (/32.*cont|mxl|sxl/.test(low)) return VEHICLE_MAP.CONTAINER_32FT;
  if (/32/.test(low)) return VEHICLE_MAP.TRUCK_32FT_OPEN;
  if (/40|trailer|flatbed/.test(low)) return VEHICLE_MAP.TRAILER_40FT_SEMI;
  if (/24/.test(low)) return VEHICLE_MAP.TRUCK_24FT_OPEN;
  if (/22/.test(low)) return VEHICLE_MAP.TRUCK_22FT_OPEN;
  if (/20/.test(low)) return VEHICLE_MAP.TRUCK_20FT;
  if (/19/.test(low)) return VEHICLE_MAP.TRUCK_19FT;
  if (/17/.test(low)) return VEHICLE_MAP.TRUCK_17FT;
  if (/14|eicher|407/.test(low)) return VEHICLE_MAP.TRUCK_14FT_OPEN;
  if (/bolero|pickup/.test(low)) return VEHICLE_MAP.BOLERO_PICKUP;
  if (/dost/.test(low)) return VEHICLE_MAP.ASHOK_LEYLAND_DOST;
  if (/intra/.test(low)) return VEHICLE_MAP.TATA_INTRA;
  if (/ace|chota|chhota|hathi|mini/.test(low)) return VEHICLE_MAP.TATA_ACE;
  return {
    code: key || 'COMMERCIAL_TRUCK',
    slug: slugify(raw || 'commercial-truck') || 'commercial-truck',
    label: raw && raw.trim() ? raw.trim().slice(0, 32) : 'Commercial Truck',
    shortLabel: raw && raw.trim() ? raw.trim().slice(0, 20) : 'Truck',
    capacityTons: null,
  };
}
