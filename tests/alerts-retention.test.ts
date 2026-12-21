import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  clampGoal, clampInactivityDays, goalProgress, isQuietHour,
  notificationCopy, safeActionPath, sanitizeDisabledTypes, sanitizeHour,
  sortNotifications, type AppNotification,
} from '../lib/alerts/alerts.ts';

test('quiet hours wrap midnight and equal bounds disable the window', () => {
  assert.equal(isQuietHour(23, 22, 8), true);
  assert.equal(isQuietHour(3, 22, 8), true);
  assert.equal(isQuietHour(12, 22, 8), false);
  assert.equal(isQuietHour(8, 22, 8), false);
  assert.equal(isQuietHour(13, 12, 14), true);
  assert.equal(isQuietHour(12, 12, 12), false);
});

test('preferences sanitize unknown types and hours', () => {
  assert.deepEqual(
    sanitizeDisabledTypes(['negative_review', 'bogus', 'negative_review', 3]),
    ['negative_review'],
  );
  assert.deepEqual(sanitizeDisabledTypes('nope'), []);
  assert.equal(sanitizeHour(22), 22);
  assert.equal(sanitizeHour(24), null);
  assert.equal(sanitizeHour(''), null);
  assert.equal(clampGoal(0), 1);
  assert.equal(clampGoal(500), 100);
  assert.equal(clampInactivityDays(0), 1);
  assert.equal(clampInactivityDays(999), 90);
});

test('goal progress is bounded and explicit', () => {
  assert.deepEqual(goalProgress(3, 5),
    { matched: 3, goal: 5, remaining: 2, percent: 60, reached: false });
  assert.equal(goalProgress(9, 5).percent, 100);
  assert.equal(goalProgress(9, 5).reached, true);
});

test('notifications sort critical first, newest within priority', () => {
  const mk = (id: string, priority: AppNotification['priority'], createdAt: string): AppNotification => ({
    id, type: 'weekly_summary', priority, params: {},
    actionPath: '/dashboard', readAt: null, actedAt: null, createdAt,
  });
  const sorted = sortNotifications([
    mk('low', 'low', '2026-12-21T10:00:00Z'),
    mk('crit-old', 'critical', '2026-12-20T10:00:00Z'),
    mk('high', 'high', '2026-12-21T11:00:00Z'),
    mk('crit-new', 'critical', '2026-12-21T09:00:00Z'),
  ]);
  assert.deepEqual(sorted.map((n) => n.id), ['crit-new', 'crit-old', 'high', 'low']);
});

test('action paths are allowlisted in-app destinations', () => {
  assert.equal(safeActionPath('/dashboard'), '/dashboard');
  assert.equal(safeActionPath('/employee/history'), '/employee/history');
  assert.equal(safeActionPath('https://evil.example'), '/dashboard');
  assert.equal(safeActionPath('//evil.example'), '/dashboard');
});

test('copy carries reason and one action, without sensitive fields', () => {
  const negative = notificationCopy('negative_review', { stars: 1, branchName: 'الفرع الرئيسي' }, 'ar');
  assert.match(negative.title, /1 نجوم/);
  assert.match(negative.reason, /الفرع الرئيسي/);
  assert.ok(negative.action.length > 0);
  const summary = notificationCopy('weekly_summary', {
    reviews: 4, matched: 3, pending: 1, rewards: 75, bestEmployee: 'سارة', bestBranch: 'مدينة نصر',
  }, 'ar');
  assert.match(summary.reason, /سارة/);
  assert.match(summary.reason, /75/);
  const rejected = notificationCopy('claim_rejected', {}, 'en');
  assert.ok(rejected.reason.length > 0 && rejected.action.length > 0);
});

test('migration dedupes, mutes, resolves and stays service-role scoped', () => {
  const migration = readFileSync(
    new URL('../supabase/migrations/20261221040000_alerts_retention.sql', import.meta.url),
    'utf8',
  );
  assert.match(migration, /unique \(recipient_profile_id, dedupe_key\)/);
  assert.match(migration, /on conflict \(recipient_profile_id, dedupe_key\) do nothing/);
  assert.match(migration, /disabled_types/);
  assert.match(migration, /muted_until/);
  assert.match(migration, /critical_alerts_bypass_quiet/);
  assert.match(migration, /resolved_at = p_now/);
  assert.match(migration, /negative_review/);
  assert.match(migration, /weekly_summary/);
  assert.match(migration, /inactive_employees/);
  assert.match(migration, /employee_achievements/);
  assert.match(migration, /alerts_retention_metrics/);
  assert.match(migration, /revoke all on public\.notifications from anon, authenticated/);
  assert.doesNotMatch(migration, /whatsapp|send.*email/i);
  // No sensitive payload columns in notifications.
  assert.doesNotMatch(migration, /review_text|client_phone|invoice_number/);
});
