import type { ClaimStatus, Company, PreClaim, Profile } from './database';
import type { QueuePriority, RiskSignal } from '@/lib/manager/review-queue';

export interface DashboardContext {
  profile: Profile;
  company: Company;
}

export interface ClaimWithEmployee extends PreClaim {
  employee_full_name: string | null;
}

export interface PayrollRow {
  employeeId: string;
  fullName: string;
  matchedCount: number;
  totalReward: number | null;
  isFormer?: boolean;
}

export interface ManagerQueueClaim {
  id: string;
  employeeId: string;
  employeeName: string | null;
  expectedClientName: string;
  ocrCapturedName: string | null;
  invoiceNumber: string;
  invoiceTimestamp: string | null;
  locationZone: string | null;
  quickTags: Record<string, unknown> | null;
  serviceNotes: string | null;
  status: ClaimStatus;
  createdAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  rewardAmountSnapshot: number | null;
}

export interface ManagerQueueReview {
  id: string;
  reviewerName: string | null;
  reviewText: string | null;
  rating: number | null;
  reviewDate: string | null;
  matchedClaimId: string | null;
  candidateClaimId: string | null;
  aiConfidence: number | null;
  aiReasoningAr: string | null;
  aiReasoningEn: string | null;
  isSuspicious: boolean;
  queueStatus: 'open' | 'resolved' | 'dismissed';
  createdAt: string;
}

export interface ManagerQueueAuditEntry {
  id: string;
  actorId: string | null;
  actorName: string | null;
  action: string;
  from: string | null;
  to: string | null;
  reason: string | null;
  createdAt: string;
}

export interface ManagerQueueItem {
  itemType: 'claim' | 'suspicious_review';
  id: string;
  priority: QueuePriority;
  waitingSince: string;
  priorityReason: { ar: string; en: string };
  claim: ManagerQueueClaim | null;
  review: ManagerQueueReview | null;
  employeeContext: {
    points: number;
    fraudWarnings: number;
    claims30d: number;
    matched30d: number;
    rejected30d: number;
    fraud30d: number;
    claimsToday: number;
  } | null;
  signals: {
    phoneRepeatCount: number;
    deviceRepeatCount: number;
    codeInReview: boolean;
    hasVerificationCode: boolean;
    hasLocationZone: boolean;
  };
  riskSignals: RiskSignal[];
  auditTrail: ManagerQueueAuditEntry[];
}

export interface ManagerQueueCounts {
  totalFiltered: number;
  actionable: number;
  pending: number;
  needsReview: number;
  fraudFlagged: number;
  matched: number;
  suspiciousUnlinked: number;
}

export interface ManagerQueueMetrics {
  actionable: number;
  oldestWaitingHours: number;
  medianWaitingHours: number;
  resolved24h: number;
  resolved72h: number;
  decisionMedianMs: number;
  decisionP90Ms: number;
  reversalRate30d: number;
}

export interface OwnerRoiSummary {
  confirmedReviews: number;
  matchedClaims: number;
  rewards: number | null;
  costPerMatched: number | null;
  rewardsPerConfirmedReview: number | null;
  linkRate: number | null;
  claimsCreated: number;
  cohortMatched: number;
  cohortResolved: number;
  resolvedConversion: number | null;
  completionRate: number | null;
  pending: number;
  needsReview: number;
  rejected: number;
  fraud: number;
  expired: number;
  actualReviews: number;
  unlinkedReviews: number;
  suspiciousReviews: number;
  negativeReviews: number;
  averageRating: number | null;
  averageConfirmedRating: number | null;
  ratingDistribution: Record<'1' | '2' | '3' | '4' | '5', number>;
}

export interface OwnerRoiTrendPoint {
  bucketStart: string;
  claimsCreated: number;
  matchedClaims: number;
  confirmedReviews: number;
  rewards: number | null;
}

export interface OwnerRoiEmployee {
  employeeId: string;
  fullName: string;
  isFormer: boolean;
  isActive: boolean;
  locationId: string | null;
  locationName: string | null;
  points: number;
  fraudWarnings: number;
  claimsCreated: number;
  cohortMatched: number;
  cohortResolved: number;
  resolvedConversion: number | null;
  fraud: number;
  matchedClaims: number;
  rewards: number | null;
  lastClaimAt: string | null;
  smallSample: boolean;
}

export interface OwnerRoiLocation {
  locationId: string | null;
  name: string;
  isUnassigned: boolean;
  isActive: boolean;
  googleLocationName: string | null;
  googleReviewUrl: string | null;
  googlePlaceId: string | null;
  employeeCount: number;
  claimsCreated: number;
  cohortMatched: number;
  cohortResolved: number;
  resolvedConversion: number | null;
  fraud: number;
  matchedClaims: number;
  confirmedReviews: number;
  rewards: number | null;
  lastClaimAt: string | null;
  smallSample: boolean;
}

export interface OwnerRoiAlert {
  code: 'old_actionable' | 'negative_reviews' | 'google_not_connected' |
    'google_sync_stale' | 'google_sync_error' | 'inactive_employees' |
    'inactive_locations' | 'fraud_spike';
  severity: 'high' | 'medium' | 'low';
  count: number;
  oldestAt?: string | null;
  lastSyncAt?: string | null;
  action: 'queue' | 'google' | 'employees' | 'locations';
}

export interface OwnerRoiDashboard {
  companyId: string;
  currencyCode: string | null;
  timezone: string;
  includeFinancials: boolean;
  period: { from: string; to: string; previousFrom: string; previousTo: string };
  summary: OwnerRoiSummary;
  previousSummary: OwnerRoiSummary;
  actionableNow: number;
  oldestActionableAt: string | null;
  trend: OwnerRoiTrendPoint[];
  employees: OwnerRoiEmployee[];
  bestEmployee: { employeeId: string; fullName: string; matchedClaims: number; cohortResolved: number; resolvedConversion: number } | null;
  locations: OwnerRoiLocation[];
  bestLocation: { locationId: string; name: string; matchedClaims: number; cohortResolved: number; resolvedConversion: number } | null;
  payroll: PayrollRow[];
  alerts: OwnerRoiAlert[];
  google: {
    connected: boolean;
    connectedEmail: string | null;
    lastSyncAt: string | null;
    lastSyncStatus: string | null;
  };
}

export interface OwnerRoiPlatform {
  period: { from: string; to: string };
  activeCompanies: number;
  suspendedCompanies: number;
  claimsCreated: number;
  matchedClaims: number;
  confirmedReviews: number;
  fraudClaims: number;
  suspiciousOpen: number;
  rewardsByCurrency: { currencyCode: string; matchedClaims: number; rewards: number }[];
  inactiveCompanies: { companyId: string; name: string; googleConnected: boolean; lastClaimAt: string | null }[];
}
