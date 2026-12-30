/**
 * Platform-agnostic contracts for the Booking Reminder & Verified Supply Matching System.
 * GMT implements this today via GmtDriverMatchAdapter; future MMT (MetroMitra) plugs in
 * its own MmtWorkerMatchAdapter without changing the queue, dedup, Calendar, or email engine.
 */

export type PlatformCode = 'GMT' | 'MMT';

export type BookingSourceType =
  | 'WA_BOOK'
  | 'WA_ENTERPRISE'
  | 'TRUCK_QR_BOOKING';

export type BookingUrgency =
  | 'IMMEDIATE'
  | 'UNDER_4H'
  | 'TODAY'
  | 'TOMORROW'
  | 'SCHEDULED'
  | 'FLEXIBLE';

export type VehicleClass =
  | 'MINI'
  | 'LCV'
  | 'ICV_HCV'
  | 'TRAILER'
  | 'ANY';

export type MatchTier =
  | 'TIER_1_VERIFIED_READY'
  | 'TIER_2_VERIFIED_PARTIAL'
  | 'TIER_3_PENDING_KYC_BACKUP';

export interface RawGmtInquiry {
  inquiryNumber: string;
  intent: string;
  name: string;
  phone: string;
  email?: string | null;
  pickupCity?: string | null;
  dropCity?: string | null;
  vehicleType?: string | null;
  goodsType?: string | null;
  city?: string | null;
  vehicleNumber?: string | null;
  companyName?: string | null;
  monthlyRequirement?: string | null;
  bookingNumber?: string | null;
  query?: string | null;
  sourceUrl?: string | null;
  notes?: string | null;
  createdAt?: Date | string;
  // Optional enrichment supplied by controllers
  pickupLat?: number | null;
  pickupLng?: number | null;
  preferredDriverId?: string | null;
  truckCode?: string | null;
  isTestReminder?: boolean;
}

export interface ClassificationResult {
  process: boolean;
  sourceType: BookingSourceType | null;
  reason: string;
}

export interface NormalizedBookingLead {
  inquiryNumber: string;
  platform: PlatformCode;
  sourceType: BookingSourceType;
  intent: string;
  customerName: string;
  customerPhone: string;
  customerEmail: string | null;
  companyName: string | null;
  pickupRaw: string;
  pickupCity: string;
  pickupState: string;
  pickupCoords: {
    lat: number | null;
    lng: number | null;
    precision: 'EXACT' | 'CITY' | 'STATE' | 'UNKNOWN';
  };
  dropRaw: string;
  dropCity: string;
  dropState: string;
  dropScope: 'CITY' | 'STATE' | 'ALL_INDIA' | 'UNKNOWN';
  vehicleRequestedRaw: string;
  vehicleRequestedCode: string;
  vehicleRequestedLabel: string;
  vehicleClass: VehicleClass;
  vehicleBodyPreference: 'OPEN' | 'CLOSED' | 'ANY';
  vehicleConfidence: 'EXPLICIT' | 'INFERRED_FROM_TEXT' | 'FORM_DEFAULT';
  goodsType: string;
  weightKg: number | null;
  urgency: BookingUrgency;
  requiredAt: Date | null;
  pickupTimingLabel: string;
  monthlyRequirement: string | null;
  query: string | null;
  sourceUrl: string | null;
  notes: string | null;
  preferredDriverId: string | null;
  truckCode: string | null;
  dataQualityFlags: string[];
  fingerprint: string;
  isTestReminder: boolean;
}

export interface MatchedDriverCandidate {
  id: string;
  source: 'DRIVER_DB' | 'FLEET_DB' | 'WA_PARTNER_BACKUP';
  tier: MatchTier;
  tierLabel: string;
  name: string;
  phone: string;
  vehicleCode: string;
  vehicleLabel: string;
  vehicleNumber: string;
  capacityKg: number | null;
  availabilityStatus: string;
  locationLabel: string;
  locationSource: 'GPS' | 'SAVED_ADDRESS' | 'WA_CITY' | 'POSTER_CITY' | 'RTO_STATE' | 'UNKNOWN';
  distanceKm: number | null;
  lastLocationAt: string | null;
  rating: number | null;
  totalTrips: number;
  score: number;
  matchTags: string[];
  scoreBreakdown: {
    geo: number;
    vehicle: number;
    trust: number;
    freshness: number;
    history: number;
  };
}

export interface MatchResult {
  candidates: MatchedDriverCandidate[];
  tier1Count: number;
  tier2Count: number;
  tier3Count: number;
  ringUsed: number;
  poolSizeScanned: number;
  status: 'MATCHED' | 'ZERO_MATCH';
  shortageNote: string | null;
}

export interface CalendarAlertPayload {
  title: string;
  description: string;
  urgency: BookingUrgency;
  instantDelayMinutes: number;
  scheduledEventStartIso?: string | null;
  scheduledEventTitle?: string | null;
}

export interface ReminderJobPayload {
  platform: PlatformCode;
  raw: RawGmtInquiry;
  sourceType: BookingSourceType;
  operationId: string;
}

/**
 * Plug-in interface allowing future MetroMitra (MMT) integration without
 * modifying queue, dedup, Calendar/Tasks bridge, or email delivery infrastructure.
 */
export interface SupplyMatchAdapter<TRaw, TLead, TCandidate> {
  platform: PlatformCode;
  classify(raw: TRaw): ClassificationResult;
  parse(raw: TRaw, sourceType: BookingSourceType): TLead;
  buildDedupKey(lead: TLead): string;
  findMatches(lead: TLead): Promise<{
    candidates: TCandidate[];
    tier1Count: number;
    tier2Count: number;
    tier3Count: number;
    ringUsed: number;
    poolSizeScanned: number;
    status: 'MATCHED' | 'ZERO_MATCH';
    shortageNote: string | null;
  }>;
  formatCalendarPayload(lead: TLead, result: MatchResult): CalendarAlertPayload;
}
