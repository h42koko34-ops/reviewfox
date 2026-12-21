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
  totalReward: number;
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
