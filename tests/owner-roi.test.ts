import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  deltaPercent, formatMoney, isCurrencyCode, resolveRoiPeriod, stripFinancials,
} from '../lib/owner/roi.ts';

const now = new Date('2026-12-21T12:00:00Z'); // 14:00 Africa/Cairo

test('30d period is company-timezone aligned with equal previous span', () => {
  const period = resolveRoiPeriod({ preset: '30d', timeZone: 'Africa/Cairo', now });
  assert.equal(period.from.toISOString(), '2026-11-21T22:00:00.000Z');
  assert.equal(period.to.toISOString(), '2026-12-21T22:00:00.000Z');
  assert.equal(period.previousTo.toISOString(), period.from.toISOString());
  assert.equal(
    period.to.getTime() - period.from.getTime(),
    period.previousTo.getTime() - period.previousFrom.getTime(),
  );
});

test('today, this month and last month boundaries', () => {
  const today = resolveRoiPeriod({ preset: 'today', timeZone: 'Africa/Cairo', now });
  assert.equal(today.from.toISOString(), '2026-12-20T22:00:00.000Z');
  assert.equal(today.to.toISOString(), '2026-12-21T22:00:00.000Z');
  const month = resolveRoiPeriod({ preset: 'this_month', timeZone: 'Africa/Cairo', now });
  assert.equal(month.from.toISOString(), '2026-11-30T22:00:00.000Z');
  const last = resolveRoiPeriod({ preset: 'last_month', timeZone: 'Africa/Cairo', now });
  assert.equal(last.from.toISOString(), '2026-10-31T22:00:00.000Z');
  assert.equal(last.to.toISOString(), '2026-11-30T22:00:00.000Z');
});

test('custom end date is inclusive and invalid ranges fall back safely', () => {
  const custom = resolveRoiPeriod({
    preset: 'custom', from: '2026-12-01', to: '2026-12-07',
    timeZone: 'Africa/Cairo', now,
  });
  assert.equal(custom.from.toISOString(), '2026-11-30T22:00:00.000Z');
  assert.equal(custom.to.toISOString(), '2026-12-07T22:00:00.000Z');
  const invalid = resolveRoiPeriod({
    preset: 'custom', from: '2026-12-07', to: '2026-12-01',
    timeZone: 'Africa/Cairo', now,
  });
  assert.equal(invalid.from.toISOString(), '2026-11-21T22:00:00.000Z');
});

test('delta, currency and money formatting never invent a currency', () => {
  assert.equal(deltaPercent(150, 100), 50);
  assert.equal(deltaPercent(0, 0), 0);
  assert.equal(deltaPercent(5, 0), null);
  assert.equal(isCurrencyCode('EGP'), true);
  assert.equal(isCurrencyCode('egp'), false);
  assert.match(formatMoney(1250, 'EGP', 'en-US'), /1,250/);
  assert.equal(formatMoney(1250, null, 'en-US'), '1,250');
  assert.equal(formatMoney(null, 'EGP', 'en-US'), '—');
});

test('stripFinancials removes money at every depth', () => {
  const stripped = stripFinancials({
    summary: { rewards: 500, costPerMatched: 25, matchedClaims: 20 },
    payroll: [{ totalReward: 500, matchedCount: 20 }],
    trend: [{ rewards: 100, claimsCreated: 3 }],
  });
  assert.deepEqual(stripped, {
    summary: { rewards: null, costPerMatched: null, matchedClaims: 20 },
    payroll: [{ totalReward: null, matchedCount: 20 }],
    trend: [{ rewards: null, claimsCreated: 3 }],
  });
});

test('ROI migration is explicit, additive and service-role scoped', () => {
  const migration = readFileSync(
    new URL('../supabase/migrations/20261221020000_owner_roi_dashboard.sql', import.meta.url),
    'utf8',
  );
  assert.match(migration, /add column if not exists location_id/);
  assert.match(migration, /can_view_financials/);
  assert.match(migration, /currency_code/);
  assert.match(migration, /google_last_sync_at/);
  assert.match(migration, /create or replace function public\.owner_roi_dashboard/);
  assert.match(migration, /create or replace function public\.owner_roi_platform/);
  assert.match(migration, /snapshot_claim_location/);
  assert.match(migration, /validate_company_location/);
  assert.match(migration, /grant execute on function public\.owner_roi_dashboard[\s\S]*to service_role/);
  assert.doesNotMatch(migration, /update public\.pre_claims[\s\S]*set location_id/);
});
