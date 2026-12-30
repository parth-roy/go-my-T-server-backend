/**
 * Platform-specific contracts for MetroMitra (MMT) Booking Reminder
 * & Verified Worker Matching System.
 *
 * STRICT DATA INTEGRITY:
 * Never queries `form_gig_leads` or `form_driver_leads`. Only verified/submitted
 * real `workers`, ACS `talent_profiles`, and (strictly opt-in for ITI_HIRE shortfall)
 * real `workforce_whatsapp_inquiries` (`ITI_JOB_APPLY` / `JOIN`) applicants.
 */

export type MmtBookingSourceType =
  | 'MMT_WA_HIRE'
  | 'MMT_WA_BULK'
  | 'MMT_ITI_HIRE';

export type MmtUrgency =
  | 'IMMEDIATE'
  | 'TOMORROW'
  | 'SCHEDULED'
  | 'FLEXIBLE';

export type MmtTradeCategory =
  | 'ELECTRICIAN'
  | 'PLUMBER'
  | 'AC_HVAC'
  | 'CLEANING_HOUSEKEEPING'
  | 'CARPENTER'
  | 'PAINTER'
  | 'LOADING_SHIFTING'
  | 'SECURITY_GUARD'
  | 'DRIVER'
  | 'AUTOMOTIVE'
  | 'ITI_FITTER'
  | 'ITI_WELDER'
  | 'ITI_CNC_MACHINIST'
  | 'ITI_BOILER_PLANT'
  | 'ITI_ELECTRICAL_PANEL'
  | 'ITI_SOLAR_EV'
  | 'GENERAL_HELPER'
  | 'ALL_TYPES';

export type MmtMatchTier =
  | 'TIER_1_KYC_VERIFIED'
  | 'TIER_1_PAYROLL_ACTIVE'
  | 'TIER_2_DOCS_SUBMITTED'
  | 'TIER_3_UNVERIFIED_APPLICANT';

export interface RawMmtInquiry {
  inquiryNumber: string;
  intent: string;
  name: string;
  phone: string;
  city?: string | null;
  service?: string | null;
  location?: string | null;
  timing?: string | null;
  count?: string | null;
  message?: string | null;
  sourceUrl?: string | null;
  payoutAmount?: number | null;
  workersNeeded?: number | null;
  createdAt?: Date | string;
  isTestReminder?: boolean;
}

export interface MmtClassificationResult {
  process: boolean;
  sourceType: MmtBookingSourceType | null;
  reason: string;
}

export interface NormalizedMmtLead {
  inquiryNumber: string;
  platform: 'MMT';
  sourceType: MmtBookingSourceType;
  intent: string;
  customerName: string;
  customerPhone: string;
  cityRaw: string;
  city: string;
  state: string;
  areaRaw: string;
  coords: {
    lat: number | null;
    lng: number | null;
    precision: 'CITY' | 'STATE' | 'UNKNOWN';
  };
  tradeRaw: string;
  tradeCode: MmtTradeCategory;
  tradeLabel: string;
  tradeConfidence: 'EXPLICIT' | 'INFERRED_FROM_TEXT' | 'FORM_DEFAULT';
  urgency: MmtUrgency;
  requiredAt: Date | null;
  timingLabel: string;
  workerCountMin: number;
  workerCountMax: number;
  workerCountLabel: string;
  message: string | null;
  sourceUrl: string | null;
  dataQualityFlags: string[];
  fingerprint: string;
  isTestReminder: boolean;
}

export interface MatchedWorkerCandidate {
  id: string;
  source: 'WORKER_DB' | 'ACS_PAYROLL_TP' | 'WA_APPLICANT_BACKUP';
  tier: MmtMatchTier;
  tierLabel: string;
  name: string;
  phone: string;
  primaryTradeLabel: string;
  trades: MmtTradeCategory[];
  availabilityStatus: string;
  locationLabel: string;
  locationSource: 'GPS' | 'SAVED_ADDRESS' | 'WA_CITY' | 'UNKNOWN';
  distanceKm: number | null;
  lastLocationAt: string | null;
  rating: number | null;
  totalJobs: number;
  acceptanceRate: number | null;
  score: number;
  matchTags: string[];
  scoreBreakdown: {
    trade: number;
    geo: number;
    trust: number;
    freshness: number;
    reliability: number;
  };
}

export interface MmtMatchResult {
  candidates: MatchedWorkerCandidate[];
  tier1Count: number;
  tier2Count: number;
  tier3Count: number;
  ringUsedKm: number;
  poolSizeScanned: number;
  status: 'MATCHED' | 'ZERO_MATCH';
  shortageNote: string | null;
}

export interface MmtReminderJobPayload {
  platform: 'MMT';
  raw: RawMmtInquiry;
  sourceType: MmtBookingSourceType;
  operationId: string;
}
