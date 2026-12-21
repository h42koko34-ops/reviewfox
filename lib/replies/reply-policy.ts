// Pure reply-content policy shared by server actions, the drafter and tests.
// Deterministic checks run on AI drafts AND manager edits before approval;
// prompt instructions alone are never trusted.

export type ReplyLanguage = 'ar' | 'en';
export type EscalationKind = 'safety' | 'legal' | 'medical' | 'discrimination' | 'threat' | null;

export interface ReplyValidation {
  ok: boolean;
  issues: string[];
  bytes: number;
  chars: number;
}

export const MAX_REPLY_CHARS = 600;
export const MAX_REPLY_BYTES = 4096; // Google owner-reply limit is bytes.
export const MIN_REPLY_CHARS = 10;

const BANNED: { code: string; pattern: RegExp }[] = [
  { code: 'promise', pattern: /(نعدك|أعدك|اعدك|نضمن|أضمن|اضمن|وعد\s|we promise|i promise|guarantee|guaranteed)/i },
  { code: 'compensation', pattern: /(تعويض|نعوض|استرداد|استرجاع المبلغ|خصم|مجاني|مجانًا|هدية|كوبون|refund|compensat|discount|free of charge|coupon|voucher)/i },
  { code: 'review_manipulation', pattern: /(غيّر تقييم|غير تقييم|احذف التقييم|عدّل تقييم|عدل تقييم|خمس نجوم|5 نجوم|change your review|delete your review|edit your review|five stars|5 stars)/i },
  { code: 'blame', pattern: /(خطأك|غلطك|أنت السبب|انت السبب|مشكلتك أنت|your fault|you are wrong|you're wrong)/i },
  { code: 'profanity', pattern: /(غبي|حقير|تافه|stupid|idiot|shut up|damn you)/i },
  { code: 'legal_admission', pattern: /(نعترف بأننا أخطأنا قانون|مسؤوليتنا القانونية|we admit liability|legally responsible)/i },
];

const PHONE = /(?:\+?\d[\d\s-]{7,}\d)/;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const URL = /(https?:\/\/|www\.)[^\s]+/i;

/**
 * Validate a candidate owner reply. `approvedContact` is the single public
 * contact string the company configured; only that exact string may appear
 * as phone/email/URL. Everything else personal is blocked.
 */
export function validateReplyText(
  text: unknown,
  opts: { approvedContact?: string | null } = {},
): ReplyValidation {
  const issues: string[] = [];
  const value = typeof text === 'string' ? text.trim() : '';
  const bytes = new TextEncoder().encode(value).length;
  if (value.length < MIN_REPLY_CHARS) issues.push('too_short');
  if (value.length > MAX_REPLY_CHARS) issues.push('too_long');
  if (bytes > MAX_REPLY_BYTES) issues.push('too_many_bytes');
  for (const { code, pattern } of BANNED) {
    if (pattern.test(value)) issues.push(code);
  }
  const approved = (opts.approvedContact ?? '').trim();
  const withoutApproved = approved ? value.split(approved).join(' ') : value;
  if (PHONE.test(withoutApproved)) issues.push('phone_number');
  if (EMAIL.test(withoutApproved)) issues.push('email_address');
  if (URL.test(withoutApproved)) issues.push('unapproved_link');
  return { ok: issues.length === 0, issues: [...new Set(issues)], bytes, chars: value.length };
}

const ESCALATIONS: { kind: Exclude<EscalationKind, null>; pattern: RegExp }[] = [
  { kind: 'medical', pattern: /(تسمم|مستشفى|مرض|حساسية شديدة|إصابة|اصابة|food poisoning|hospital|sick|allergic reaction|injur)/i },
  { kind: 'safety', pattern: /(خطر|سلامة|حريق|كهرباء|سقوط|danger|unsafe|safety|fire hazard)/i },
  { kind: 'legal', pattern: /(محامي|قضية|محكمة|شكوى رسمية|lawyer|court|lawsuit|legal action)/i },
  { kind: 'discrimination', pattern: /(تمييز|عنصري|عنصرية|discriminat|racist)/i },
  { kind: 'threat', pattern: /(تهديد|ابتزاز|سأفضح|هفضح|threat|blackmail|extort)/i },
];

/** Conservative escalation classification; flagged reviews need explicit ack. */
export function detectEscalation(reviewText: string | null | undefined): EscalationKind {
  const text = reviewText ?? '';
  for (const { kind, pattern } of ESCALATIONS) {
    if (pattern.test(text)) return kind;
  }
  return null;
}

/** Reply in the review's language: Arabic script majority wins. */
export function detectReplyLanguage(
  reviewText: string | null | undefined,
  setting: string | null | undefined,
): ReplyLanguage {
  if (setting === 'ar' || setting === 'en') return setting;
  const text = reviewText ?? '';
  const arabic = (text.match(/[؀-ۿ]/g) ?? []).length;
  const latin = (text.match(/[a-zA-Z]/g) ?? []).length;
  return arabic >= latin ? 'ar' : 'en';
}

/** 0 = untouched AI text, 1 = fully rewritten. Simple token-set distance. */
export function editRatio(aiText: string, finalText: string): number {
  const tokens = (s: string) => new Set(s.toLowerCase().split(/\s+/).filter(Boolean));
  const a = tokens(aiText);
  const b = tokens(finalText);
  if (a.size === 0 && b.size === 0) return 0;
  if (a.size === 0 || b.size === 0) return 1;
  let shared = 0;
  for (const t of b) if (a.has(t)) shared += 1;
  return Math.round((1 - shared / Math.max(a.size, b.size)) * 1000) / 1000;
}

export function editBucket(ratio: number): 'none' | 'minor' | 'major' {
  if (ratio <= 0.02) return 'none';
  if (ratio <= 0.35) return 'minor';
  return 'major';
}

/** Published-list estimate only; never a billing source of truth. */
export function estimateCostUsd(inputTokens: number, outputTokens: number): number {
  const cost = (inputTokens / 1_000_000) * 0.3 + (outputTokens / 1_000_000) * 2.5;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

export interface ReplyLimits {
  dailyLimit: number;
  monthlyLimit: number;
  monthlyBudgetUsd: number;
}

export function checkReplyLimits(
  usage: { today: number; month: number; monthCostUsd: number },
  limits: ReplyLimits,
): { ok: boolean; code: string | null } {
  if (usage.today >= limits.dailyLimit) return { ok: false, code: 'daily_limit' };
  if (usage.month >= limits.monthlyLimit) return { ok: false, code: 'monthly_limit' };
  if (usage.monthCostUsd >= limits.monthlyBudgetUsd) return { ok: false, code: 'budget_exceeded' };
  return { ok: true, code: null };
}

/**
 * Deterministic safe draft used when Gemini is disabled (staging simulation).
 * Never promises, compensates, or includes personal data.
 */
export function templateDraft(input: {
  rating: number | null;
  language: ReplyLanguage;
  branchName?: string | null;
  signature?: string | null;
  approvedContact?: string | null;
}): string {
  const rating = input.rating ?? 5;
  const branch = input.branchName?.trim();
  const contact = input.approvedContact?.trim();
  let text: string;
  if (input.language === 'en') {
    text = rating >= 4
      ? `Thank you for your kind review${branch ? ` of our ${branch} branch` : ''}. We are glad your experience went well and we look forward to welcoming you again.`
      : rating === 3
        ? `Thank you for sharing your feedback${branch ? ` about our ${branch} branch` : ''}. We take every comment seriously and will review your experience with our team.`
        : `We are sorry your experience${branch ? ` at our ${branch} branch` : ''} did not meet expectations. Thank you for telling us; we will review what happened with our team${contact ? ` and you can reach us at ${contact}` : ''}.`;
  } else {
    text = rating >= 4
      ? `شكرًا لك على تقييمك الجميل${branch ? ` لفرع ${branch}` : ''}. سعداء أن تجربتك كانت طيبة، ونتطلع لاستقبالك مرة أخرى.`
      : rating === 3
        ? `شكرًا لمشاركتك ملاحظتك${branch ? ` عن فرع ${branch}` : ''}. نهتم بكل تعليق وسنراجع تجربتك مع فريقنا.`
        : `نأسف أن تجربتك${branch ? ` في فرع ${branch}` : ''} لم تكن على المستوى المتوقع. شكرًا لإخبارنا، وسنراجع ما حدث مع فريقنا${contact ? ` ويمكنك التواصل معنا عبر ${contact}` : ''}.`;
  }
  const signature = input.signature?.trim();
  if (signature) text = `${text} — ${signature}`;
  return text.slice(0, MAX_REPLY_CHARS);
}
