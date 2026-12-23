import assert from 'node:assert/strict';
import test from 'node:test';
import {
  branchMonthlySnapshot,
  buildInvoiceDraft,
  canTransition,
  deriveInvoiceStatus,
  formatMoney,
  periodEnd,
  prorateBranchChange,
  publicPricing,
  quoteBranches,
  totalsByCurrency,
  validatePlanConfig,
  type BillingPlanConfig,
  type PlanRow,
} from '../lib/billing/billing.ts';

// Test values only — never published, never a real price.
const plan: BillingPlanConfig = {
  currencyCode: 'EGP',
  branchPriceMinor: 100_00,
  additionalBranchDiscountPct: 20,
  annualDiscountPct: 10,
  additionalBranchPriceMinor: null,
  volumeBranchPriceMinor: null,
  annualMonthsPaid: null,
  pilotDays: 30,
  graceDays: 7,
};

// Explicit tiers (test values only): first 100, 2-9 at 60, 10+ at 40,
// annual = pay 10 months for a year. Percentages must not approximate.
const tiered: BillingPlanConfig = {
  ...plan,
  additionalBranchDiscountPct: 0,
  annualDiscountPct: 0,
  additionalBranchPriceMinor: 60_00,
  volumeBranchPriceMinor: 40_00,
  annualMonthsPaid: 10,
};

test('plan validation rejects missing/invalid price and currency', () => {
  assert.equal(validatePlanConfig({ ...plan, branchPriceMinor: 0 }).ok, false);
  assert.equal(validatePlanConfig({ ...plan, currencyCode: 'egp' }).ok, false);
  assert.equal(validatePlanConfig({ ...plan, additionalBranchDiscountPct: 95 }).ok, false);
  assert.equal(validatePlanConfig(plan).ok, true);
});

test('quote: one branch, three branches with additional discount', () => {
  assert.equal(quoteBranches(plan, 1, 'monthly').totalMinor, 100_00);
  const three = quoteBranches(plan, 3, 'monthly');
  assert.deepEqual(three.lines.map((l) => l.monthlyMinor), [100_00, 80_00, 80_00]);
  assert.equal(three.totalMinor, 260_00);
  assert.equal(quoteBranches(plan, 0, 'monthly').totalMinor, 0);
});

test('quote: annual applies annual discount on 12 months', () => {
  const annual = quoteBranches(plan, 3, 'annual');
  assert.equal(annual.totalMinor, Math.round(260_00 * 12 * 0.9));
  assert.equal(annual.discountMinor, 260_00 * 12 - annual.totalMinor);
});

test('proration: mid-period add/remove is day-proportional', () => {
  const add = prorateBranchChange({
    monthlyMinor: 100_00,
    periodStart: '2026-12-01T00:00:00Z',
    periodEnd: '2027-01-01T00:00:00Z',
    changeAt: '2026-12-16T12:00:00Z',
    direction: 'add',
  });
  assert.equal(add, 50_00);
  const remove = prorateBranchChange({
    monthlyMinor: 100_00,
    periodStart: '2026-12-01T00:00:00Z',
    periodEnd: '2027-01-01T00:00:00Z',
    changeAt: '2026-12-16T12:00:00Z',
    direction: 'remove',
  });
  assert.equal(remove, -50_00);
  assert.equal(branchMonthlySnapshot(plan, 1), 100_00);
  assert.equal(branchMonthlySnapshot(plan, 2), 80_00);
});

test('public pricing: draft/archived/unpublished never expose numbers', () => {
  const draft: PlanRow = { ...plan, id: 'x', status: 'draft', publishedAt: null };
  assert.equal(publicPricing(draft), null);
  assert.equal(publicPricing({ ...draft, status: 'archived', publishedAt: '2026-12-22' }), null);
  assert.equal(publicPricing(null), null);
  const published = publicPricing({
    ...draft, status: 'published', publishedAt: '2026-12-22T00:00:00Z',
  });
  assert.equal(published?.branchPriceMinor, 100_00);
});

test('lifecycle: legacy converts only explicitly, resume always possible', () => {
  assert.equal(canTransition('legacy_free', 'active'), true);
  assert.equal(canTransition('legacy_free', 'past_due'), false);
  assert.equal(canTransition('active', 'past_due'), true);
  assert.equal(canTransition('past_due', 'active'), true);
  assert.equal(canTransition('paused', 'active'), true);
  assert.equal(canTransition('cancelled', 'active'), true);
  assert.equal(canTransition('pilot', 'active'), true);
});

test('invoice snapshot freezes lines; free statuses invoice at zero', () => {
  const paid = buildInvoiceDraft({
    plan, branchNames: ['أ', 'ب'], cycle: 'monthly', status: 'active',
  });
  assert.equal(paid.totalMinor, 180_00);
  const pilot = buildInvoiceDraft({
    plan, branchNames: ['أ'], cycle: 'monthly', status: 'pilot',
  });
  assert.equal(pilot.totalMinor, 0);
  assert.equal(pilot.discountMinor, 100_00);
  const legacy = buildInvoiceDraft({
    plan, branchNames: ['أ', 'ب', 'ج'], cycle: 'annual', status: 'legacy_free',
  });
  assert.equal(legacy.totalMinor, 0);
});

test('invoice status derives paid/overdue; void and draft are terminal', () => {
  const base = { totalMinor: 100_00, dueAt: '2026-12-10T00:00:00Z', nowIso: '2026-12-22T00:00:00Z' };
  assert.equal(deriveInvoiceStatus({ ...base, status: 'issued', paidMinor: 100_00 }), 'paid');
  assert.equal(deriveInvoiceStatus({ ...base, status: 'issued', paidMinor: 40_00 }), 'overdue');
  assert.equal(deriveInvoiceStatus({ ...base, status: 'void', paidMinor: 0 }), 'void');
  assert.equal(deriveInvoiceStatus({
    status: 'issued', totalMinor: 100_00, paidMinor: 0,
    dueAt: '2027-01-10T00:00:00Z', nowIso: base.nowIso,
  }), 'issued');
});

test('currencies never mix; unset currency shows no number', () => {
  assert.deepEqual(totalsByCurrency([
    { currencyCode: 'EGP', amountMinor: 100 },
    { currencyCode: 'USD', amountMinor: 50 },
    { currencyCode: 'EGP', amountMinor: 25 },
    { currencyCode: 'bad', amountMinor: 999 },
  ]), [
    { currencyCode: 'EGP', amountMinor: 125 },
    { currencyCode: 'USD', amountMinor: 50 },
  ]);
  assert.match(formatMoney(100_00, null), /غير مضبوطة/);
  assert.match(formatMoney(100_00, 'EGP'), /EGP/);
});

test('period end monthly and annual', () => {
  assert.equal(periodEnd('2026-12-22T00:00:00Z', 'monthly'), '2027-01-22T00:00:00.000Z');
  assert.equal(periodEnd('2026-12-22T00:00:00Z', 'annual'), '2027-12-22T00:00:00.000Z');
});

test('tiers: explicit 1 / 2-9 / 10+ prices are exact, never approximated', () => {
  assert.equal(quoteBranches(tiered, 1, 'monthly').totalMinor, 100_00);
  assert.equal(quoteBranches(tiered, 5, 'monthly').totalMinor, 100_00 + 4 * 60_00);
  assert.equal(quoteBranches(tiered, 9, 'monthly').totalMinor, 100_00 + 8 * 60_00);
  assert.equal(quoteBranches(tiered, 10, 'monthly').totalMinor, 100_00 + 8 * 60_00 + 40_00);
  assert.equal(quoteBranches(tiered, 20, 'monthly').totalMinor, 100_00 + 8 * 60_00 + 11 * 40_00);
  assert.deepEqual(
    quoteBranches(tiered, 11, 'monthly').lines.map((l) => l.monthlyMinor),
    [100_00, 60_00, 60_00, 60_00, 60_00, 60_00, 60_00, 60_00, 60_00, 40_00, 40_00],
  );
  assert.equal(branchMonthlySnapshot(tiered, 1), 100_00);
  assert.equal(branchMonthlySnapshot(tiered, 9), 60_00);
  assert.equal(branchMonthlySnapshot(tiered, 10), 40_00);
});

test('tiers: annual is exactly months-paid times monthly, invoice matches', () => {
  const annual = quoteBranches(tiered, 10, 'annual');
  assert.equal(annual.monthlySubtotalMinor, 620_00);
  assert.equal(annual.totalMinor, 620_00 * 10);
  assert.equal(annual.discountMinor, 620_00 * 2);
  const invoice = buildInvoiceDraft({
    plan: tiered,
    branchNames: Array.from({ length: 10 }, (_, i) => `فرع ${i + 1}`),
    cycle: 'annual',
    status: 'active',
  });
  assert.equal(invoice.totalMinor, annual.totalMinor);
  assert.equal(invoice.lines[0].amountMinor, 100_00 * 10);
  assert.equal(invoice.lines[9].amountMinor, 40_00 * 10);
});

test('tiers: validation rejects inverted tiers and bad months-paid', () => {
  assert.equal(validatePlanConfig(tiered).ok, true);
  assert.equal(validatePlanConfig({ ...tiered, additionalBranchPriceMinor: 101_00 }).ok, false);
  assert.equal(validatePlanConfig({ ...tiered, volumeBranchPriceMinor: 61_00 }).ok, false);
  assert.equal(validatePlanConfig({ ...tiered, annualMonthsPaid: 13 }).ok, false);
  assert.equal(validatePlanConfig({ ...tiered, annualMonthsPaid: 0 }).ok, false);
  // Proration uses the tier snapshot of the branch being added.
  assert.equal(prorateBranchChange({
    monthlyMinor: branchMonthlySnapshot(tiered, 10),
    periodStart: '2026-12-01T00:00:00Z',
    periodEnd: '2027-01-01T00:00:00Z',
    changeAt: '2026-12-16T12:00:00Z',
    direction: 'add',
  }), 20_00);
});
