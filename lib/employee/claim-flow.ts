import type { ClaimStatus } from '@/lib/types/database';

export interface OcrData {
  ocr_captured_name: string | null;
  invoice_number: string | null;
  invoice_timestamp: string | null;
  confidence: number;
}

export interface ClaimDraft {
  version: 1;
  clientSubmissionId: string;
  expectedClientName: string;
  invoiceNumber: string;
  invoiceTimestamp: string;
  selectedTags: string[];
  voiceTranscript: string;
  ocrCapturedName: string;
  ocrConfidence: number | null;
  uncertainFields: string[];
  // Phone is intentionally never persisted in a local draft.
  savedAt: string;
  startedAt: string;
}

export const CLAIM_DRAFT_KEY = 'rf_employee_claim_draft_v1';
export const CLAIM_TIMING_KEY = 'rf_employee_claim_timing_v1';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function newClientSubmissionId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  (crypto as Crypto).getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function validTimeZone(timeZone?: string | null): string {
  if (!timeZone) return 'Africa/Cairo';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
    return timeZone;
  } catch {
    return 'Africa/Cairo';
  }
}

function partsInTimeZone(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Value for <input type=datetime-local> representing `date` in company time. */
export function dateTimeLocalInTimeZone(date: Date, timeZone?: string | null): string {
  const p = partsInTimeZone(date, validTimeZone(timeZone));
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

function offsetMs(date: Date, timeZone: string): number {
  const p = partsInTimeZone(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Interpret a datetime-local value as wall time in the company timezone. */
export function dateTimeLocalToIso(value: string, timeZone?: string | null): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) return null;
  const tz = validTimeZone(timeZone);
  const guess = Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5], +(match[6] ?? 0));
  let instant = guess - offsetMs(new Date(guess), tz);
  instant = guess - offsetMs(new Date(instant), tz);
  const date = new Date(instant);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function applyOcrToDraft<T extends Pick<ClaimDraft, 'expectedClientName' | 'invoiceNumber' | 'invoiceTimestamp' | 'ocrCapturedName'>>(
  current: T,
  data: OcrData,
  timeZone?: string | null,
): T & { ocrConfidence: number; uncertainFields: string[] } {
  const confidence = Math.max(0, Math.min(100, Math.round(data.confidence || 0)));
  const uncertain: string[] = [];
  const next = { ...current };
  if (data.ocr_captured_name) {
    next.expectedClientName = data.ocr_captured_name;
    next.ocrCapturedName = data.ocr_captured_name;
    if (confidence < 85) uncertain.push('expectedClientName');
  } else uncertain.push('expectedClientName');
  if (data.invoice_number) {
    next.invoiceNumber = data.invoice_number;
    if (confidence < 85) uncertain.push('invoiceNumber');
  } else uncertain.push('invoiceNumber');
  if (data.invoice_timestamp) {
    const parsed = new Date(data.invoice_timestamp);
    if (!Number.isNaN(parsed.getTime())) {
      next.invoiceTimestamp = dateTimeLocalInTimeZone(parsed, timeZone);
      if (confidence < 70) uncertain.push('invoiceTimestamp');
    } else uncertain.push('invoiceTimestamp');
  }
  return { ...next, ocrConfidence: confidence, uncertainFields: [...new Set(uncertain)] };
}

export function serializeDraft(draft: ClaimDraft): string {
  return JSON.stringify(draft);
}

export function parseDraft(raw: string | null): ClaimDraft | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<ClaimDraft>;
    if (value.version !== 1 || !isUuid(value.clientSubmissionId)) return null;
    const str = (v: unknown, max: number) => typeof v === 'string' ? v.slice(0, max) : '';
    return {
      version: 1,
      clientSubmissionId: value.clientSubmissionId,
      expectedClientName: str(value.expectedClientName, 120),
      invoiceNumber: str(value.invoiceNumber, 64),
      invoiceTimestamp: str(value.invoiceTimestamp, 32),
      selectedTags: Array.isArray(value.selectedTags) ? value.selectedTags.filter((x): x is string => typeof x === 'string').slice(0, 20) : [],
      voiceTranscript: str(value.voiceTranscript, 2000),
      ocrCapturedName: str(value.ocrCapturedName, 120),
      ocrConfidence: typeof value.ocrConfidence === 'number' ? Math.max(0, Math.min(100, value.ocrConfidence)) : null,
      uncertainFields: Array.isArray(value.uncertainFields) ? value.uncertainFields.filter((x): x is string => typeof x === 'string') : [],
      savedAt: str(value.savedAt, 40) || new Date().toISOString(),
      startedAt: str(value.startedAt, 40) || new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function claimStatusMessage(status: ClaimStatus, isAr: boolean): string {
  const ar: Record<ClaimStatus, string> = {
    pending: 'قيد المطابقة — هنحدث الحالة بعد وصول تقييم Google ومزامنته.',
    needs_review: 'محتاجة مراجعة المدير — مش مطلوب منك حاجة دلوقتي.',
    matched: 'تمت المطابقة — النقطة اتسجلت.',
    rejected: 'اترفضت بعد المراجعة — راجع المدير لو محتاج توضيح.',
    fraud_flagged: 'محتاجة مراجعة إضافية من المدير.',
    expired: 'انتهت مدة المطابقة — سجل مطالبة جديدة لو لسه مناسبة.',
  };
  const en: Record<ClaimStatus, string> = {
    pending: 'Matching in progress — we will update this after the Google review syncs.',
    needs_review: 'Needs manager review — nothing is required from you now.',
    matched: 'Matched — your point has been recorded.',
    rejected: 'Rejected after review — ask your manager if you need clarification.',
    fraud_flagged: 'Needs additional manager review.',
    expired: 'The matching window expired — submit a new claim if still relevant.',
  };
  return isAr ? ar[status] : en[status];
}

export interface ClaimTiming { totalMs: number; ocrMs?: number; submitMs?: number; outcome: 'success' | 'failure'; at: string }

export function timingStats(samples: ClaimTiming[]) {
  const totals = samples.filter((s) => s.outcome === 'success').map((s) => s.totalMs).sort((a, b) => a - b);
  if (!totals.length) return { count: 0, medianMs: null, p90Ms: null };
  const median = totals[Math.floor((totals.length - 1) / 2)];
  const p90 = totals[Math.min(totals.length - 1, Math.ceil(totals.length * 0.9) - 1)];
  return { count: totals.length, medianMs: median, p90Ms: p90 };
}
