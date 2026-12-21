// Pure validation for the public "اطلب عرضًا" demo-request form and for
// aggregate growth events. No I/O here so the rules are unit-testable and
// shared verbatim between the form, the Server Action and the tests.

export const BUSINESS_TYPES = [
  'مطعم أو كافيه',
  'عيادة أو مركز طبي',
  'صالون أو مركز تجميل',
  'متجر أو تجزئة',
  'خدمات منزلية أو صيانة',
  'نشاط آخر',
] as const;

export const BRANCHES_MIN = 1;
export const BRANCHES_MAX = 500;
export const EMPLOYEES_MIN = 1;
export const EMPLOYEES_MAX = 10_000;

export const DEMO_REQUEST_STATUSES = [
  'new',
  'contacted',
  'trial_created',
  'closed',
] as const;
export type DemoRequestStatus = (typeof DEMO_REQUEST_STATUSES)[number];

export const GROWTH_EVENT_TYPES = [
  'landing_view',
  'cta_click',
  'demo_request_start',
  'demo_request_submit',
  'demo_view',
] as const;
export type GrowthEventType = (typeof GROWTH_EVENT_TYPES)[number];

export function isGrowthEventType(v: unknown): v is GrowthEventType {
  return typeof v === 'string' && (GROWTH_EVENT_TYPES as readonly string[]).includes(v);
}

export interface UtmTags {
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
}

/**
 * Campaign tags are optional, stored only with a submitted demo request (or
 * as an aggregate bucket for counts). Anything outside a conservative
 * charset is dropped rather than stored, so a crafted link cannot inject
 * markup, PII or unbounded distinct values into the aggregates.
 */
export function sanitizeUtmValue(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const cleaned = v.trim().toLowerCase();
  if (!cleaned || cleaned.length > 64) return null;
  return /^[a-z0-9][a-z0-9._-]*$/.test(cleaned) ? cleaned : null;
}

export function sanitizeUtm(input: {
  utm_source?: unknown;
  utm_medium?: unknown;
  utm_campaign?: unknown;
}): UtmTags {
  return {
    utmSource: sanitizeUtmValue(input?.utm_source),
    utmMedium: sanitizeUtmValue(input?.utm_medium),
    utmCampaign: sanitizeUtmValue(input?.utm_campaign),
  };
}

export interface DemoRequestInput {
  businessType: string;
  branchesCount: number;
  employeesCount: number;
  contact: string;
  contactType: 'email' | 'phone';
  consent: true;
  utm: UtmTags;
}

export type DemoRequestParse =
  | { ok: true; value: DemoRequestInput }
  | { ok: false; field: string; message: string }
  | { ok: false; field: 'honeypot'; message: string };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseCount(v: unknown, min: number, max: number): number | null {
  const n =
    typeof v === 'number'
      ? v
      : typeof v === 'string' && /^\d{1,6}$/.test(v.trim())
        ? Number(v.trim())
        : NaN;
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/** Normalise a phone to digits (with country code when recognisable). */
export function normalizeContact(v: unknown): { contact: string; contactType: 'email' | 'phone' } | null {
  if (typeof v !== 'string') return null;
  const raw = v.trim();
  if (!raw || raw.length > 254) return null;
  if (EMAIL_RE.test(raw)) return { contact: raw.toLowerCase(), contactType: 'email' };
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('01')) digits = '20' + digits.slice(1);
  else if (digits.length === 10 && digits.startsWith('05')) digits = '966' + digits.slice(1);
  if (digits.length >= 10 && digits.length <= 15) {
    return { contact: digits, contactType: 'phone' };
  }
  return null;
}

/**
 * Strict server-side parse of the raw form fields. `website` is the
 * honeypot: a human never sees or fills it, so any value means a bot —
 * the caller answers with a generic success and stores nothing.
 */
export function parseDemoRequest(raw: Record<string, unknown>): DemoRequestParse {
  if (typeof raw?.website === 'string' && raw.website.trim() !== '') {
    return { ok: false, field: 'honeypot', message: 'تعذر إرسال الطلب.' };
  }

  const businessType = typeof raw?.businessType === 'string' ? raw.businessType.trim() : '';
  if (!(BUSINESS_TYPES as readonly string[]).includes(businessType)) {
    return { ok: false, field: 'businessType', message: 'اختر نوع النشاط.' };
  }

  const branchesCount = parseCount(raw?.branchesCount, BRANCHES_MIN, BRANCHES_MAX);
  if (branchesCount === null) {
    return {
      ok: false,
      field: 'branchesCount',
      message: `عدد الفروع لازم يكون بين ${BRANCHES_MIN} و${BRANCHES_MAX}.`,
    };
  }

  const employeesCount = parseCount(raw?.employeesCount, EMPLOYEES_MIN, EMPLOYEES_MAX);
  if (employeesCount === null) {
    return {
      ok: false,
      field: 'employeesCount',
      message: `عدد الموظفين لازم يكون بين ${EMPLOYEES_MIN} و${EMPLOYEES_MAX}.`,
    };
  }

  const contact = normalizeContact(raw?.contact);
  if (!contact) {
    return {
      ok: false,
      field: 'contact',
      message: 'اكتب بريدًا إلكترونيًا صحيحًا أو رقم هاتف صحيحًا للتواصل.',
    };
  }

  const consent = raw?.consent === true || raw?.consent === 'on' || raw?.consent === 'true';
  if (!consent) {
    return {
      ok: false,
      field: 'consent',
      message: 'لازم توافق على التواصل معاك بخصوص طلب العرض عشان نقدر نرد عليك.',
    };
  }

  return {
    ok: true,
    value: {
      businessType,
      branchesCount,
      employeesCount,
      contact: contact.contact,
      contactType: contact.contactType,
      consent: true,
      utm: sanitizeUtm({
        utm_source: raw?.utm_source,
        utm_medium: raw?.utm_medium,
        utm_campaign: raw?.utm_campaign,
      }),
    },
  };
}
