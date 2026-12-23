// Per-branch pricing & manual billing — pure logic shared by server
// actions, the public pricing section and tests.
//
// Safety contract:
// * No price exists in code. Prices live in billing_plans rows a super
//   admin drafts and explicitly publishes; until then nothing numeric
//   is shown publicly (publicPricing() returns null).
// * Employees are never counted: the billable unit is a branch only.
// * Money is integer minor units; every amount carries its currency and
//   currencies are never mixed in one total.
// * Entitlement is separate from collection: this module computes what
//   is due; payment is recorded manually. No payment gateway here.

export const SUBSCRIPTION_STATUSES = [
  'legacy_free', 'pilot', 'trial', 'active', 'past_due', 'paused', 'cancelled',
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];
export type BillingCycle = 'monthly' | 'annual';
export type PlanStatus = 'draft' | 'published' | 'archived';
export type InvoiceStatus = 'draft' | 'issued' | 'paid' | 'overdue' | 'void';

export interface BillingPlanConfig {
  currencyCode: string;
  /** Price of the first billable branch, minor units, per month. */
  branchPriceMinor: number;
  /** Discount % applied to every branch after the first (0..90). */
  additionalBranchDiscountPct: number;
  /** Discount % for annual billing vs 12 monthly payments (0..90). */
  annualDiscountPct: number;
  /**
   * Explicit monthly price for branches 2-9, minor units. When set it
   * wins over additionalBranchDiscountPct so approved tier prices are
   * exact, never approximated by a percentage.
   */
  additionalBranchPriceMinor: number | null;
  /** Explicit monthly price from the 10th branch on, minor units. */
  volumeBranchPriceMinor: number | null;
  /**
   * Annual billing as months paid for a 12-month year (e.g. 10 = pay
   * 10 months, get a year). When set it wins over annualDiscountPct.
   */
  annualMonthsPaid: number | null;
  pilotDays: number;
  graceDays: number;
}

export interface PlanRow extends BillingPlanConfig {
  id: string;
  status: PlanStatus;
  publishedAt: string | null;
}

const CURRENCY_RE = /^[A-Z]{3}$/;
export const isCurrencyCode = (v: unknown): v is string =>
  typeof v === 'string' && CURRENCY_RE.test(v);

const intIn = (v: unknown, min: number, max: number): number | null => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

/** Validate a plan draft. Price must be a positive explicit value. */
export function validatePlanConfig(input: unknown):
  | { ok: true; value: BillingPlanConfig }
  | { ok: false; error: string } {
  if (!input || typeof input !== 'object') return { ok: false, error: 'INVALID_PLAN' };
  const o = input as Record<string, unknown>;
  if (!isCurrencyCode(o.currencyCode)) return { ok: false, error: 'INVALID_CURRENCY' };
  const branchPriceMinor = intIn(o.branchPriceMinor, 1, 100_000_000);
  const additionalBranchDiscountPct = intIn(o.additionalBranchDiscountPct, 0, 90);
  const annualDiscountPct = intIn(o.annualDiscountPct, 0, 90);
  const additionalBranchPriceMinor = o.additionalBranchPriceMinor == null
    ? null : intIn(o.additionalBranchPriceMinor, 1, 100_000_000);
  const volumeBranchPriceMinor = o.volumeBranchPriceMinor == null
    ? null : intIn(o.volumeBranchPriceMinor, 1, 100_000_000);
  const annualMonthsPaid = o.annualMonthsPaid == null
    ? null : intIn(o.annualMonthsPaid, 1, 12);
  const pilotDays = intIn(o.pilotDays, 1, 180);
  const graceDays = intIn(o.graceDays, 0, 60);
  if (branchPriceMinor === null) return { ok: false, error: 'INVALID_BRANCH_PRICE' };
  if (additionalBranchDiscountPct === null) return { ok: false, error: 'INVALID_ADDITIONAL_DISCOUNT' };
  if (annualDiscountPct === null) return { ok: false, error: 'INVALID_ANNUAL_DISCOUNT' };
  if (o.additionalBranchPriceMinor != null && additionalBranchPriceMinor === null) {
    return { ok: false, error: 'INVALID_ADDITIONAL_BRANCH_PRICE' };
  }
  if (o.volumeBranchPriceMinor != null && volumeBranchPriceMinor === null) {
    return { ok: false, error: 'INVALID_VOLUME_BRANCH_PRICE' };
  }
  if (additionalBranchPriceMinor !== null && branchPriceMinor !== null
    && additionalBranchPriceMinor > branchPriceMinor) {
    return { ok: false, error: 'INVALID_ADDITIONAL_BRANCH_PRICE' };
  }
  if (volumeBranchPriceMinor !== null
    && volumeBranchPriceMinor > (additionalBranchPriceMinor ?? branchPriceMinor ?? 0)) {
    return { ok: false, error: 'INVALID_VOLUME_BRANCH_PRICE' };
  }
  if (o.annualMonthsPaid != null && annualMonthsPaid === null) {
    return { ok: false, error: 'INVALID_ANNUAL_MONTHS_PAID' };
  }
  if (pilotDays === null) return { ok: false, error: 'INVALID_PILOT_DAYS' };
  if (graceDays === null) return { ok: false, error: 'INVALID_GRACE_DAYS' };
  return {
    ok: true,
    value: {
      currencyCode: o.currencyCode,
      branchPriceMinor,
      additionalBranchDiscountPct,
      annualDiscountPct,
      additionalBranchPriceMinor,
      volumeBranchPriceMinor,
      annualMonthsPaid,
      pilotDays,
      graceDays,
    },
  };
}

export interface BranchLine {
  /** 1-based position; branch 1 pays full price, the rest discounted. */
  position: number;
  monthlyMinor: number;
}

export interface Quote {
  branches: number;
  cycle: BillingCycle;
  currencyCode: string;
  lines: BranchLine[];
  /** Monthly-equivalent subtotal before cycle discount. */
  monthlySubtotalMinor: number;
  /** Amount due for one cycle period. */
  totalMinor: number;
  discountMinor: number;
}

const roundMinor = (n: number) => Math.round(n);

/** Deterministic per-branch quote. Branches < 1 quote zero. */
export function quoteBranches(
  plan: BillingPlanConfig,
  branches: number,
  cycle: BillingCycle,
): Quote {
  const count = Math.max(0, Math.min(500, Math.trunc(branches) || 0));
  const lines: BranchLine[] = [];
  for (let i = 1; i <= count; i += 1) {
    lines.push({ position: i, monthlyMinor: branchMonthlySnapshot(plan, i) });
  }
  const monthlySubtotalMinor = lines.reduce((s, l) => s + l.monthlyMinor, 0);
  const gross = cycle === 'annual' ? monthlySubtotalMinor * 12 : monthlySubtotalMinor;
  const totalMinor = cycle === 'annual'
    ? (plan.annualMonthsPaid != null
      ? monthlySubtotalMinor * plan.annualMonthsPaid
      : roundMinor(gross * (1 - plan.annualDiscountPct / 100)))
    : gross;
  return {
    branches: count,
    cycle,
    currencyCode: plan.currencyCode,
    lines,
    monthlySubtotalMinor,
    totalMinor,
    discountMinor: gross - totalMinor,
  };
}

/**
 * Prorated amount for a branch added/removed mid-period.
 * Positive when adding, negative credit when removing. Day-granular,
 * based on the branch's own monthly price snapshot.
 */
export function prorateBranchChange(input: {
  monthlyMinor: number;
  periodStart: string;
  periodEnd: string;
  changeAt: string;
  direction: 'add' | 'remove';
}): number {
  const start = Date.parse(input.periodStart);
  const end = Date.parse(input.periodEnd);
  const at = Date.parse(input.changeAt);
  if (![start, end, at].every(Number.isFinite) || end <= start) return 0;
  const clamped = Math.min(Math.max(at, start), end);
  const fraction = (end - clamped) / (end - start);
  const amount = roundMinor(Math.max(0, input.monthlyMinor) * fraction);
  return input.direction === 'add' ? amount : -amount;
}

/** Monthly price snapshot for the branch at a 1-based position. */
export function branchMonthlySnapshot(plan: BillingPlanConfig, position: number): number {
  if (position <= 1) return plan.branchPriceMinor;
  if (position >= 10 && plan.volumeBranchPriceMinor != null) {
    return plan.volumeBranchPriceMinor;
  }
  if (plan.additionalBranchPriceMinor != null) return plan.additionalBranchPriceMinor;
  return roundMinor(plan.branchPriceMinor * (1 - plan.additionalBranchDiscountPct / 100));
}

/** Amount due for one branch line in the chosen cycle. */
export function branchCycleAmount(
  plan: BillingPlanConfig, monthlyMinor: number, cycle: BillingCycle,
): number {
  if (cycle !== 'annual') return monthlyMinor;
  return plan.annualMonthsPaid != null
    ? monthlyMinor * plan.annualMonthsPaid
    : roundMinor(monthlyMinor * 12 * (1 - plan.annualDiscountPct / 100));
}

/**
 * What the public page may show: only a published plan, never a draft.
 * Returns null until Omar approves and publishes a price.
 */
export function publicPricing(plan: PlanRow | null | undefined): BillingPlanConfig | null {
  if (!plan || plan.status !== 'published' || !plan.publishedAt) return null;
  const v = validatePlanConfig(plan);
  return v.ok ? v.value : null;
}

/** Statuses that never block access and never produce a payable invoice. */
export const FREE_STATUSES: readonly SubscriptionStatus[] = ['legacy_free', 'pilot', 'trial'];
export const isFreeStatus = (s: string): boolean =>
  (FREE_STATUSES as readonly string[]).includes(s);

/**
 * Allowed lifecycle transitions. Cancellation/pausing never deletes data;
 * resume always returns to active. Legacy companies only move when a
 * super admin explicitly converts them.
 */
const TRANSITIONS: Record<SubscriptionStatus, SubscriptionStatus[]> = {
  legacy_free: ['pilot', 'trial', 'active', 'cancelled'],
  pilot: ['trial', 'active', 'paused', 'cancelled'],
  trial: ['active', 'paused', 'cancelled'],
  active: ['past_due', 'paused', 'cancelled'],
  past_due: ['active', 'paused', 'cancelled'],
  paused: ['active', 'cancelled'],
  cancelled: ['active', 'pilot', 'trial'],
};

export function canTransition(from: string, to: string): boolean {
  if (from === to) return true;
  const allowed = TRANSITIONS[from as SubscriptionStatus];
  return !!allowed && allowed.includes(to as SubscriptionStatus);
}

/** Next period end for a cycle starting at `startIso` (UTC calendar). */
export function periodEnd(startIso: string, cycle: BillingCycle): string {
  const d = new Date(startIso);
  if (cycle === 'annual') d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString();
}

export interface InvoiceDraft {
  currencyCode: string;
  subtotalMinor: number;
  discountMinor: number;
  totalMinor: number;
  lines: { label: string; amountMinor: number }[];
}

/**
 * Build an invoice snapshot from a quote. The snapshot is frozen at
 * issue time: later price/branch changes never rewrite it. Free
 * statuses invoice at zero with an explicit line.
 */
export function buildInvoiceDraft(input: {
  plan: BillingPlanConfig;
  branchNames: string[];
  cycle: BillingCycle;
  status: SubscriptionStatus;
  prorations?: { label: string; amountMinor: number }[];
}): InvoiceDraft {
  const quote = quoteBranches(input.plan, input.branchNames.length, input.cycle);
  const lines = input.branchNames.map((name, i) => ({
    label: name,
    amountMinor: branchCycleAmount(input.plan, quote.lines[i].monthlyMinor, input.cycle),
  }));
  for (const p of input.prorations ?? []) lines.push({ ...p });
  const subtotalMinor = lines.reduce((s, l) => s + l.amountMinor, 0);
  if (isFreeStatus(input.status)) {
    return {
      currencyCode: input.plan.currencyCode,
      subtotalMinor,
      discountMinor: subtotalMinor,
      totalMinor: 0,
      lines: [...lines, { label: `خصم حالة ${input.status}`, amountMinor: -subtotalMinor }],
    };
  }
  return {
    currencyCode: input.plan.currencyCode,
    subtotalMinor,
    discountMinor: 0,
    totalMinor: Math.max(0, subtotalMinor),
    lines,
  };
}

/** Invoice status from payments + due date. Void/paid are terminal. */
export function deriveInvoiceStatus(input: {
  status: InvoiceStatus;
  totalMinor: number;
  paidMinor: number;
  dueAt: string | null;
  nowIso: string;
}): InvoiceStatus {
  if (input.status === 'void' || input.status === 'draft') return input.status;
  if (input.paidMinor >= input.totalMinor) return 'paid';
  if (input.dueAt && Date.parse(input.nowIso) > Date.parse(input.dueAt)) return 'overdue';
  return 'issued';
}

/** Sum amounts grouped by currency — never one mixed-currency total. */
export function totalsByCurrency(
  rows: { currencyCode: string; amountMinor: number }[],
): { currencyCode: string; amountMinor: number }[] {
  const map = new Map<string, number>();
  for (const r of rows) {
    if (!isCurrencyCode(r.currencyCode)) continue;
    map.set(r.currencyCode, (map.get(r.currencyCode) ?? 0) + r.amountMinor);
  }
  return [...map.entries()]
    .map(([currencyCode, amountMinor]) => ({ currencyCode, amountMinor }))
    .sort((a, b) => a.currencyCode.localeCompare(b.currencyCode));
}

/** Format minor units with its currency; unset currency shows no number. */
export function formatMoney(minor: number, currencyCode: string | null, lang: 'ar' | 'en' = 'ar'): string {
  if (!isCurrencyCode(currencyCode)) return lang === 'ar' ? 'العملة غير مضبوطة' : 'Currency not set';
  const major = minor / 100;
  return `${major.toLocaleString(lang === 'ar' ? 'ar-EG' : 'en-US', {
    minimumFractionDigits: minor % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })} ${currencyCode}`;
}
