import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  CAPABILITIES, canAccessBranch, canActOnBranch, filterByBranchScope,
  hasCapability, resolveCapabilities, validateCapabilityAssignment,
  type PermissionProfile,
} from '../lib/expansions/permissions.ts';
import {
  buildCompanyExport, canExecuteDeletion, createDeletionRequest,
  retentionDisplay, transitionDeletion, validateRetentionDays,
} from '../lib/expansions/data-lifecycle.ts';
import { evaluateOpsHealth, type OpsHealthInput } from '../lib/expansions/ops-health.ts';
import {
  HELP_ARTICLES, sanitizeSupportText, searchHelp, validateSupportRequest,
} from '../lib/expansions/help.ts';

const admin = (extra: Partial<PermissionProfile> = {}): PermissionProfile =>
  ({ role: 'company_admin', company_id: 'c1', is_active: true, ...extra });

// --- Item 2: permissions matrix -------------------------------------------

test('legacy company_admin (null capabilities/scope) keeps full access', () => {
  const legacy = admin({ capabilities: null, branch_scope: null });
  assert.equal(resolveCapabilities(legacy).size, CAPABILITIES.length);
  assert.equal(canAccessBranch(legacy, 'any-branch'), true);
  assert.equal(canAccessBranch(legacy, null), true);
  // undefined (column not yet selected) behaves identically
  assert.equal(resolveCapabilities(admin()).size, CAPABILITIES.length);
});

test('presets narrow correctly; reviewer/payroll cannot cross over', () => {
  const reviewer = admin({ capabilities: { preset: 'reviewer' } });
  assert.equal(hasCapability(reviewer, 'review_claims'), true);
  assert.equal(hasCapability(reviewer, 'view_payroll'), false);
  assert.equal(hasCapability(reviewer, 'export_data'), false);
  const payroll = admin({ capabilities: { preset: 'payroll_accountant' } });
  assert.equal(hasCapability(payroll, 'export_payroll'), true);
  assert.equal(hasCapability(payroll, 'review_claims'), false);
  const manager = admin({
    capabilities: { preset: 'branch_manager', revokes: ['manage_employees'] },
  });
  assert.equal(hasCapability(manager, 'manage_employees'), false);
  assert.equal(hasCapability(manager, 'manage_replies'), true);
  const owner = admin({ capabilities: { preset: 'company_owner' } });
  assert.equal(resolveCapabilities(owner).size, CAPABILITIES.length);
});

test('employee and inactive profiles are denied even if capabilities set', () => {
  const employee = { role: 'employee', capabilities: { preset: 'company_owner' }, branch_scope: null };
  assert.equal(resolveCapabilities(employee).size, 0);
  assert.equal(canAccessBranch(employee, 'b1'), false);
  assert.equal(hasCapability(admin({ is_active: false }), 'view_dashboard'), false);
  assert.equal(canAccessBranch(admin({ is_active: false }), 'b1'), false);
});

test('branch scope: zero out-of-scope rows, company-wide rows hidden', () => {
  const scoped = admin({ branch_scope: ['b1', 'b2'] });
  const rows = [
    { id: 1, location_id: 'b1' }, { id: 2, location_id: 'b3' },
    { id: 3, location_id: null }, { id: 4, location_id: 'b2' },
  ];
  assert.deepEqual(
    filterByBranchScope(rows, scoped, (r) => r.location_id).map((r) => r.id),
    [1, 4],
  );
  assert.equal(canAccessBranch(admin({ branch_scope: [] }), 'b1'), false);
  assert.equal(canActOnBranch(scoped, 'review_claims', 'b3'), false);
  assert.equal(canActOnBranch(
    admin({ capabilities: { preset: 'reviewer' }, branch_scope: ['b1'] }),
    'review_claims', 'b1',
  ), true);
});

test('malformed capabilities fail closed, never widen', () => {
  assert.equal(resolveCapabilities(admin({ capabilities: 'owner' })).size, 0);
  assert.equal(resolveCapabilities(admin({ capabilities: ['bogus'] })).size, 0);
  assert.deepEqual(
    [...resolveCapabilities(admin({ capabilities: ['view_dashboard', 'bogus'] }))],
    ['view_dashboard'],
  );
});

test('capability assignment validation', () => {
  assert.equal(validateCapabilityAssignment({ preset: 'nope' }).ok, false);
  assert.equal(validateCapabilityAssignment({ grants: ['bogus'] }).ok, false);
  assert.equal(validateCapabilityAssignment({ branchScope: [42] }).ok, false);
  const ok = validateCapabilityAssignment({
    preset: 'reviewer', branchScope: ['b1', 'b1'],
  });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(ok.branchScope, ['b1']);
});

// --- Item 4: export + deletion + retention ---------------------------------

test('export: single company only, zero secrets, phones masked', () => {
  const out = buildCompanyExport({
    companyId: 'c1',
    company: {
      id: 'c1', name: 'A', google_refresh_token: 'secret-value',
      webhook_secret_hash: 'abc', nested: { api_key: 'k', keep: 1 },
    },
    collections: {
      profiles: [
        { id: 'p1', company_id: 'c1', phone: '01001234567', password_hash: 'h' },
        { id: 'p2', company_id: 'c2', phone: '01009998888' },
      ],
      claims: [{ id: 'cl1', company_id: 'c1', client_phone: '+201001234567', note: 'enc:v1:xyz' }],
    },
  });
  const json = JSON.stringify(out);
  assert.equal(out.manifest.counts.profiles, 1);
  assert.equal(out.manifest.droppedForeignRows, 1);
  for (const leak of ['secret-value', 'password_hash', 'api_key', '01001234567',
    '01009998888', 'enc:v1', 'webhook_secret_hash']) {
    assert.equal(json.includes(leak), false, leak);
  }
  assert.ok(json.includes('010***67'));
  assert.throws(() => buildCompanyExport({
    companyId: 'c1', company: { id: 'c2' }, collections: {},
  }), /COMPANY_MISMATCH/);
});

test('deletion: never before different-actor approval + 7d cooling-off', () => {
  const t0 = new Date('2026-12-21T00:00:00Z');
  const req = createDeletionRequest({
    id: 'd1', companyId: 'c1', requestedBy: 'owner1', now: t0,
  });
  assert.equal(canExecuteDeletion(req, t0), false);
  // same actor cannot approve; complete refused while pending
  assert.equal(transitionDeletion(req, 'approve', 'owner1', t0).ok, false);
  assert.equal(transitionDeletion(req, 'complete', 'admin', t0).ok, false);
  const approved = transitionDeletion(req, 'approve', 'super1', t0);
  assert.equal(approved.ok, true);
  if (!approved.ok) return;
  const day6 = new Date(t0.getTime() + 6 * 86_400_000);
  const day7 = new Date(t0.getTime() + 7 * 86_400_000);
  assert.equal(canExecuteDeletion(approved.request, day6), false);
  assert.equal(transitionDeletion(approved.request, 'complete', 'super1', day6).ok, false);
  assert.equal(canExecuteDeletion(approved.request, day7), true);
  // cancel during cooling-off blocks execution forever
  const cancelled = transitionDeletion(approved.request, 'cancel', 'owner1', day6);
  assert.equal(cancelled.ok, true);
  if (cancelled.ok) assert.equal(canExecuteDeletion(cancelled.request, day7), false);
  // reject path + terminal states refuse further transitions
  const rejected = transitionDeletion(req, 'reject', 'super1', t0);
  assert.equal(rejected.ok, true);
  if (rejected.ok) {
    assert.equal(transitionDeletion(rejected.request, 'approve', 'super1', t0).ok, false);
  }
});

test('retention is display-only, never auto-delete', () => {
  assert.equal(retentionDisplay({}).autoDelete, false);
  assert.equal(retentionDisplay({ retention_days: 365 }).retentionDays, 365);
  assert.equal(validateRetentionDays(null), null);
  assert.equal(validateRetentionDays(10), 'INVALID');
  assert.equal(validateRetentionDays(365), 365);
});

// --- Item 5: ops health -----------------------------------------------------

const healthy: OpsHealthInput = {
  googleSync: { companiesTotal: 10, ok: 10, error: 0, partial: 0, neverSynced: 0, stale: 0 },
  cron: { lastRunAt: '2026-12-21T12:00:00Z', lastStatus: 'ok', expectedIntervalMinutes: 60 },
  pendingClaims: { total: 3, under1d: 3, d1to3: 0, d3to7: 0, over7d: 0 },
  errors: { ocrErrors24h: 1, ocrTotal24h: 100, aiErrors24h: 0, aiTotal24h: 50 },
  cost: { estimatedMonthUsd: 2, budgetMonthUsd: 10 },
  support: { open: 1, oldestOpenHours: 2 },
};
const NOW = new Date('2026-12-21T12:30:00Z');

test('ops health: healthy input is ok; sync+cron failures are visible', () => {
  assert.equal(evaluateOpsHealth(healthy, NOW).status, 'ok');

  const broken = evaluateOpsHealth({
    ...healthy,
    googleSync: { companiesTotal: 10, ok: 6, error: 4, partial: 0, neverSynced: 0, stale: 2 },
    cron: { lastRunAt: '2026-12-21T06:00:00Z', lastStatus: 'error', expectedIntervalMinutes: 60 },
    pendingClaims: { total: 9, under1d: 1, d1to3: 2, d3to7: 3, over7d: 3 },
    errors: { ocrErrors24h: 30, ocrTotal24h: 100, aiErrors24h: 0, aiTotal24h: 0 },
    cost: { estimatedMonthUsd: 12, budgetMonthUsd: 10 },
  }, NOW);
  assert.equal(broken.status, 'critical');
  for (const key of ['google_sync', 'cron', 'pending_claims', 'ocr_ai_errors', 'cost']) {
    const check = broken.checks.find((c) => c.key === key);
    assert.ok(check && check.status !== 'ok', key);
    assert.ok(check.reasonAr.length > 0 && check.actionAr.length > 0, key);
  }
  // No cron record at all = critical, not silently ok
  const noCron = evaluateOpsHealth({
    ...healthy,
    cron: { lastRunAt: null, lastStatus: 'unknown', expectedIntervalMinutes: 60 },
  }, NOW);
  assert.equal(noCron.checks.find((c) => c.key === 'cron')?.status, 'critical');
  // Report carries aggregates only
  assert.equal(JSON.stringify(broken).includes('token'), false);
});

// --- Item 10: help + support ------------------------------------------------

test('help search finds articles across Arabic spelling variants', () => {
  assert.ok(HELP_ARTICLES.length >= 6);
  assert.equal(searchHelp('').length, HELP_ARTICLES.length);
  assert.ok(searchHelp('ربط جوجل').some((a) => a.id === 'google-connect-steps'));
  assert.ok(searchHelp('إكسل').some((a) => a.id === 'payroll-export'));
  assert.ok(searchHelp('مطالبه').some((a) => a.id === 'claim-how'));
  assert.equal(searchHelp('كلمةغيرموجودةابدا').length, 0);
});

test('support sanitization strips secrets, phones, emails', () => {
  const dirty = 'المزامنة واقفة، token=abc123 و Bearer xyz.789 ورقم العميل 01001234567 وبريد a@b.com والمفتاح sk-live123456';
  const clean = sanitizeSupportText(dirty);
  for (const leak of ['abc123', 'xyz.789', '01001234567', 'a@b.com', 'sk-live']) {
    assert.equal(clean.includes(leak), false, leak);
  }
  const ok = validateSupportRequest({
    category: 'google_connect', context: 'dashboard:settings',
    message: 'مزامنة التقييمات توقفت منذ أمس رغم إعادة الربط بنفس الحساب',
  });
  assert.equal(ok.ok, true);
  assert.equal(validateSupportRequest({ category: 'bogus', message: 'x'.repeat(20) }).ok, false);
  assert.equal(validateSupportRequest({ category: 'other', message: 'قصير' }).ok, false);
  assert.equal(validateSupportRequest({
    category: 'other', message: 'أ'.repeat(2001),
  }).ok, false);
});

// --- Migration shape ---------------------------------------------------------

test('migration is idempotent, service-role only, no auto-delete', () => {
  const sql = readFileSync(
    new URL('../supabase/migrations/20261221070000_later_expansions.sql', import.meta.url),
    'utf8',
  );
  for (const table of ['data_export_requests', 'data_deletion_requests',
    'support_requests', 'ops_health_snapshots']) {
    assert.ok(sql.includes(`create table if not exists public.${table}`), table);
    assert.ok(sql.includes(`alter table public.${table} enable row level security`), table);
    assert.ok(sql.includes(`revoke all on public.${table} from anon, authenticated`), table);
    assert.ok(sql.includes(`on public.${table} to service_role`), table);
  }
  assert.ok(sql.includes('add column if not exists capabilities jsonb'));
  assert.ok(sql.includes('add column if not exists branch_scope uuid[]'));
  assert.ok(sql.includes('add column if not exists retention_days integer'));
  assert.ok(sql.includes('cooling_off_until'));
  assert.ok(sql.includes('decided_by <> requested_by'));
  assert.equal(/delete\s+from/i.test(sql), false);
  assert.equal(/drop\s+(table|column)/i.test(sql), false);
});
