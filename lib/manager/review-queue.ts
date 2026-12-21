import type { ClaimStatus } from '@/lib/types/database';

export type QueuePriority = 0 | 1 | 2 | 3;
export type ManagerDecision = Extract<ClaimStatus, 'matched' | 'rejected' | 'fraud_flagged'>;

export const DECISION_REASONS = [
  'name_mismatch',
  'invoice_unconvincing',
  'time_unreasonable',
  'location_mismatch',
  'duplicate_or_fabricated_review',
  'missing_information',
  'verified_match',
  'other',
] as const;
export type DecisionReason = (typeof DECISION_REASONS)[number];

export interface QueueClaimLike {
  status: ClaimStatus;
  createdAt: string;
  expectedClientName?: string | null;
  ocrCapturedName?: string | null;
  invoiceTimestamp?: string | null;
  locationZone?: string | null;
  quickTags?: Record<string, unknown> | null;
}

export interface QueueReviewLike {
  reviewerName?: string | null;
  reviewText?: string | null;
  rating?: number | null;
  reviewDate?: string | null;
  aiConfidence?: number | null;
  isSuspicious?: boolean;
}

export interface QueueSignalsLike {
  phoneRepeatCount?: number;
  deviceRepeatCount?: number;
  codeInReview?: boolean;
  hasVerificationCode?: boolean;
  hasLocationZone?: boolean;
}

export interface EmployeeContextLike {
  fraudWarnings?: number;
  claims30d?: number;
  rejected30d?: number;
  fraud30d?: number;
  claimsToday?: number;
}

export function queuePriority(
  claim: QueueClaimLike | null,
  review: QueueReviewLike | null,
  now = new Date(),
): QueuePriority {
  if (!claim) return 2;
  if (claim.status === 'fraud_flagged' || review?.isSuspicious) return 0;
  if (claim.status === 'needs_review') return 1;
  const ageMs = now.getTime() - Date.parse(claim.createdAt);
  if (
    claim.status === 'pending' &&
    ((review && (review.aiConfidence ?? 0) < 70) || ageMs > 72 * 60 * 60 * 1000)
  ) {
    return 2;
  }
  return 3;
}

export function compareQueueItems(
  a: { priority: number; waitingSince: string; review?: QueueReviewLike | null; id: string },
  b: { priority: number; waitingSince: string; review?: QueueReviewLike | null; id: string },
): number {
  return (
    a.priority - b.priority ||
    Date.parse(a.waitingSince) - Date.parse(b.waitingSince) ||
    (a.review?.aiConfidence ?? Number.POSITIVE_INFINITY) -
      (b.review?.aiConfidence ?? Number.POSITIVE_INFINITY) ||
    a.id.localeCompare(b.id)
  );
}

function normalizeTokens(value: string | null | undefined): Set<string> {
  if (!value) return new Set();
  return new Set(
    value
      .toLowerCase()
      .replace(/[ً-ٰٟـ]/g, '')
      .replace(/[إأآ]/g, 'ا')
      .replace(/ة/g, 'ه')
      .replace(/ى/g, 'ي')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter((token) => token.length >= 2),
  );
}

export function namesMatch(claim: QueueClaimLike, review: QueueReviewLike): boolean {
  const reviewer = normalizeTokens(review.reviewerName);
  return [...normalizeTokens(claim.expectedClientName), ...normalizeTokens(claim.ocrCapturedName)].some(
    (token) => reviewer.has(token),
  );
}

export interface RiskSignal {
  code: string;
  severity: 'info' | 'warning' | 'danger';
  ar: string;
  en: string;
}

export function riskSignals(input: {
  claim: QueueClaimLike | null;
  review: QueueReviewLike | null;
  signals?: QueueSignalsLike | null;
  employee?: EmployeeContextLike | null;
  dailyLimit?: number;
  now?: Date;
}): RiskSignal[] {
  const { claim, review, signals, employee } = input;
  const out: RiskSignal[] = [];
  if (review?.isSuspicious) {
    out.push({ code: 'ai_suspicious', severity: 'danger', ar: 'التقييم معلّم كمشتبه فيه', en: 'Review is flagged suspicious' });
  }
  if (claim && review) {
    if (!namesMatch(claim, review)) {
      out.push({ code: 'name_mismatch', severity: 'warning', ar: 'اسم المراجع لا يطابق اسم العميل أو OCR', en: 'Reviewer name does not match client or OCR name' });
    } else {
      out.push({ code: 'name_match', severity: 'info', ar: 'الاسم متطابق', en: 'Name matches' });
    }
    if (signals?.codeInReview) {
      out.push({ code: 'code_match', severity: 'info', ar: 'كود التحقق أو الموظف ظاهر في التقييم', en: 'Verification or employee code appears in the review' });
    } else if (signals?.hasVerificationCode) {
      out.push({ code: 'code_missing', severity: 'warning', ar: 'كود التحقق غير ظاهر في نص التقييم', en: 'Verification code is absent from the review text' });
    }
    const claimTime = Date.parse(claim.createdAt);
    const reviewTime = review.reviewDate ? Date.parse(review.reviewDate) : NaN;
    const invoiceTime = claim.invoiceTimestamp ? Date.parse(claim.invoiceTimestamp) : NaN;
    if (Number.isFinite(reviewTime) && Number.isFinite(claimTime) && reviewTime < claimTime - 60 * 60 * 1000) {
      out.push({ code: 'review_before_claim', severity: 'danger', ar: 'التقييم قبل تسجيل المطالبة', en: 'Review predates the claim' });
    } else if (Number.isFinite(reviewTime) && Number.isFinite(invoiceTime) && Math.abs(reviewTime - invoiceTime) > 7 * 24 * 60 * 60 * 1000) {
      out.push({ code: 'time_gap', severity: 'warning', ar: 'فارق كبير بين وقت الفاتورة والتقييم', en: 'Large gap between invoice and review time' });
    }
    if (!claim.locationZone) {
      out.push({ code: 'zone_missing', severity: 'warning', ar: 'منطقة GPS غير محددة', en: 'GPS zone is missing' });
    }
    const tags = claim.quickTags ? JSON.stringify(claim.quickTags).toLowerCase() : '';
    if (review.rating !== null && review.rating !== undefined && review.rating <= 2 && tags.includes('positive')) {
      out.push({ code: 'sentiment_conflict', severity: 'warning', ar: 'وسوم إيجابية مع تقييم منخفض', en: 'Positive tags conflict with a low rating' });
    }
  }
  if ((signals?.phoneRepeatCount ?? 0) > 1) {
    out.push({
      code: 'phone_repeat', severity: 'warning',
      ar: `هاتف العميل تكرر في ${signals!.phoneRepeatCount} مطالبات`,
      en: `Client phone appears in ${signals!.phoneRepeatCount} claims`,
    });
  }
  if ((signals?.deviceRepeatCount ?? 0) > 1) {
    out.push({
      code: 'device_repeat', severity: 'warning',
      ar: `بصمة الجهاز تكررت في ${signals!.deviceRepeatCount} مطالبات`,
      en: `Device fingerprint appears in ${signals!.deviceRepeatCount} claims`,
    });
  }
  if (employee) {
    if ((employee.fraudWarnings ?? 0) > 0) {
      out.push({
        code: 'employee_warnings', severity: 'warning',
        ar: `للموظف ${employee.fraudWarnings} تحذير احتيال سابق`,
        en: `Employee has ${employee.fraudWarnings} prior fraud warning(s)`,
      });
    }
    const sample = employee.claims30d ?? 0;
    const adverse = (employee.rejected30d ?? 0) + (employee.fraud30d ?? 0);
    if (sample >= 10 && adverse / sample >= 0.3) {
      out.push({
        code: 'employee_adverse_rate', severity: 'warning',
        ar: `نسبة رفض/احتيال الموظف ${Math.round((adverse / sample) * 100)}% آخر 30 يومًا (${adverse}/${sample})`,
        en: `Employee rejection/fraud rate is ${Math.round((adverse / sample) * 100)}% over 30 days (${adverse}/${sample})`,
      });
    }
    if (input.dailyLimit && (employee.claimsToday ?? 0) >= input.dailyLimit) {
      out.push({ code: 'daily_limit_reached', severity: 'info', ar: 'الموظف وصل لحد المطالبات اليومي', en: 'Employee reached the daily claim limit' });
    }
  }
  return out;
}

export function priorityReason(input: {
  claim: QueueClaimLike | null;
  review: QueueReviewLike | null;
  priority: QueuePriority;
  waitingSince: string;
  now?: Date;
}): { ar: string; en: string } {
  const now = input.now ?? new Date();
  const hours = Math.max(0, Math.floor((now.getTime() - Date.parse(input.waitingSince)) / 3_600_000));
  const ageAr = hours >= 48 ? `منتظرة منذ ${Math.floor(hours / 24)} يوم` : `منتظرة منذ ${hours} ساعة`;
  const ageEn = hours >= 48 ? `waiting ${Math.floor(hours / 24)} days` : `waiting ${hours} hours`;
  if (!input.claim) return { ar: `تقييم مشبوه بلا مطالبة، ${ageAr}`, en: `Suspicious review without a claim, ${ageEn}` };
  if (input.priority === 0) return { ar: `حالة مشبوهة، ${ageAr}`, en: `Suspicious case, ${ageEn}` };
  if (input.priority === 1) {
    const confidence = input.review?.aiConfidence;
    return {
      ar: confidence === null || confidence === undefined ? `تحتاج مراجعة، ${ageAr}` : `تحتاج مراجعة وثقة AI ${confidence}%، ${ageAr}`,
      en: confidence === null || confidence === undefined ? `Needs review, ${ageEn}` : `Needs review at ${confidence}% AI confidence, ${ageEn}`,
    };
  }
  if (input.priority === 2 && input.review && (input.review.aiConfidence ?? 0) < 70) {
    return { ar: `مرشح AI ضعيف بثقة ${input.review.aiConfidence ?? 0}%، ${ageAr}`, en: `Weak AI candidate at ${input.review.aiConfidence ?? 0}% confidence, ${ageEn}` };
  }
  if (input.priority === 2) return { ar: `انتظار طويل، ${ageAr}`, en: `Long wait, ${ageEn}` };
  return { ar: `متابعة عادية، ${ageAr}`, en: `Routine follow-up, ${ageEn}` };
}

export function allowedDecisions(status: ClaimStatus): ManagerDecision[] {
  switch (status) {
    case 'pending':
    case 'needs_review':
      return ['matched', 'rejected', 'fraud_flagged'];
    case 'fraud_flagged':
      return ['matched', 'rejected'];
    case 'matched':
      return ['rejected'];
    default:
      return [];
  }
}

export function decisionRequiresReason(from: ClaimStatus, to: ManagerDecision): boolean {
  return to === 'fraud_flagged' || (from === 'matched' && to === 'rejected');
}

export function validateDecision(input: {
  from: ClaimStatus;
  to: ManagerDecision;
  reason?: string | null;
  note?: string | null;
}): { ok: boolean; error?: string; storedReason?: string | null } {
  if (!allowedDecisions(input.from).includes(input.to)) return { ok: false, error: 'INVALID_TRANSITION' };
  const reason = input.reason?.trim() || null;
  const note = input.note?.trim().slice(0, 300) || null;
  if (reason && !DECISION_REASONS.includes(reason as DecisionReason)) {
    return { ok: false, error: 'INVALID_REASON' };
  }
  if (decisionRequiresReason(input.from, input.to) && !reason) {
    return { ok: false, error: 'REASON_REQUIRED' };
  }
  if (reason === 'other' && !note) return { ok: false, error: 'REASON_NOTE_REQUIRED' };
  return { ok: true, storedReason: reason ? (note ? `${reason}: ${note}` : reason) : note };
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

export function stripSensitiveQueuePayload<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => stripSensitiveQueuePayload(item)) as T;
  if (!value || typeof value !== 'object') return value;
  const blocked = new Set([
    'client_phone', 'clientPhone', 'verification_code', 'verificationCode',
    'client_device_hash', 'clientDeviceHash', 'latitude', 'longitude',
  ]);
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !blocked.has(key))
      .map(([key, item]) => [key, stripSensitiveQueuePayload(item)]),
  ) as T;
}
