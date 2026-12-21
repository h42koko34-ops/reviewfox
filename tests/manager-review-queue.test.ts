import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const queue = await import('../lib/manager/review-queue.ts');
const migration = readFileSync(
  new URL('../supabase/migrations/20261221010000_manager_review_queue.sql', import.meta.url),
  'utf8',
);
const dashboardActions = readFileSync(new URL('../app/dashboard/actions.ts', import.meta.url), 'utf8');
const cron = readFileSync(new URL('../app/api/cron/sync-google-reviews/route.ts', import.meta.url), 'utf8');
const webhook = readFileSync(new URL('../app/api/webhooks/reviews/route.ts', import.meta.url), 'utf8');

const now = new Date('2026-12-21T12:00:00Z');
const claim = (status: string, createdAt = '2026-12-21T10:00:00Z') => ({
  status: status as never,
  createdAt,
  expectedClientName: 'Ahmed Ali',
  ocrCapturedName: 'Ahmed',
  invoiceTimestamp: '2026-12-21T09:00:00Z',
  locationZone: 'Cairo',
});

test('priority order is P0 suspicious, P1 needs review, P2 weak/old, P3 routine', () => {
  assert.equal(queue.queuePriority(claim('fraud_flagged'), null, now), 0);
  assert.equal(queue.queuePriority(claim('pending'), { isSuspicious: true, aiConfidence: 90 }, now), 0);
  assert.equal(queue.queuePriority(claim('needs_review'), { aiConfidence: 72 }, now), 1);
  assert.equal(queue.queuePriority(claim('pending'), { aiConfidence: 55 }, now), 2);
  assert.equal(queue.queuePriority(claim('pending', '2026-12-17T10:00:00Z'), null, now), 2);
  assert.equal(queue.queuePriority(claim('pending'), null, now), 3);
  assert.equal(queue.queuePriority(null, { isSuspicious: true }, now), 2);
});

test('queue sorting is priority, oldest, then lowest confidence', () => {
  const items = [
    { id: 'c', priority: 1, waitingSince: '2026-12-21T11:00:00Z', review: { aiConfidence: 70 } },
    { id: 'a', priority: 0, waitingSince: '2026-12-21T11:30:00Z', review: { aiConfidence: 90 } },
    { id: 'b', priority: 1, waitingSince: '2026-12-20T11:00:00Z', review: { aiConfidence: 80 } },
  ].sort(queue.compareQueueItems);
  assert.deepEqual(items.map((item) => item.id), ['a', 'b', 'c']);
});

test('risk signals explain facts without raw sensitive values', () => {
  const signals = queue.riskSignals({
    claim: claim('needs_review'),
    review: {
      reviewerName: 'Sara',
      reviewText: 'Great service',
      rating: 1,
      reviewDate: '2026-12-21T11:00:00Z',
      aiConfidence: 72,
      isSuspicious: true,
    },
    signals: { phoneRepeatCount: 3, deviceRepeatCount: 2, hasVerificationCode: true },
    employee: { fraudWarnings: 1, claims30d: 10, rejected30d: 3, fraud30d: 1, claimsToday: 5 },
    dailyLimit: 5,
    now,
  });
  assert.ok(signals.some((signal) => signal.code === 'name_mismatch'));
  assert.ok(signals.some((signal) => signal.code === 'phone_repeat' && signal.en.includes('3 claims')));
  assert.ok(signals.some((signal) => signal.code === 'employee_adverse_rate'));
  assert.doesNotMatch(JSON.stringify(signals), /01[0-9]{9}|latitude|longitude|device_hash/);
});

test('decision validation enforces transitions and consequential reasons', () => {
  assert.equal(queue.validateDecision({ from: 'rejected', to: 'matched', reason: 'verified_match' }).ok, false);
  assert.equal(queue.validateDecision({ from: 'needs_review', to: 'fraud_flagged' }).error, 'REASON_REQUIRED');
  assert.equal(queue.validateDecision({ from: 'matched', to: 'rejected' }).error, 'REASON_REQUIRED');
  assert.equal(queue.validateDecision({ from: 'pending', to: 'fraud_flagged', reason: 'other' }).error, 'REASON_NOTE_REQUIRED');
  assert.equal(
    queue.validateDecision({ from: 'pending', to: 'fraud_flagged', reason: 'other', note: 'Repeated text' }).storedReason,
    'other: Repeated text',
  );
  assert.deepEqual(queue.allowedDecisions('expired'), []);
});

test('sensitive queue payload keys are stripped recursively', () => {
  const clean = queue.stripSensitiveQueuePayload({
    claim: { id: '1', client_phone: '0100', latitude: 30, nested: { verificationCode: 'secret' } },
    signals: { phoneRepeatCount: 2 },
  });
  assert.deepEqual(clean, { claim: { id: '1', nested: {} }, signals: { phoneRepeatCount: 2 } });
});

test('percentile supports decision median and P90 measurement', () => {
  const values = Array.from({ length: 30 }, (_, index) => (index + 1) * 1000);
  assert.equal(queue.percentile(values, 50), 15000);
  assert.equal(queue.percentile(values, 90), 27000);
});

test('migration stores weak candidates separately and audits reason/timing atomically', () => {
  assert.match(migration, /candidate_claim_id uuid references public\.pre_claims/);
  assert.match(migration, /review_queue_status text not null default 'open'/);
  assert.match(migration, /p_reason text default null/);
  assert.match(migration, /p_decision_ms integer default null/);
  assert.match(migration, /REASON_REQUIRED/);
  assert.match(migration, /'reason', v_reason/);
  assert.match(migration, /'decision_ms', p_decision_ms/);
  assert.match(migration, /on conflict \(claim_id\) do nothing/);
  assert.match(migration, /manager_review_queue\(/);
  assert.match(migration, /manager_review_metrics\(/);
  assert.match(migration, /resolve_suspicious_review\(/);
  assert.doesNotMatch(migration, /grant execute on function public\.manager_review_queue\([^;]+to authenticated/);
});

test('cron and webhook preserve candidate below decision threshold', () => {
  assert.match(cron, /candidateClaimId: aiResult\.matched_claim_id/);
  assert.match(cron, /candidate_claim_id: candidateClaimId/);
  assert.match(webhook, /candidate_claim_id: candidateClaimId/);
  assert.match(cron, /review_queue_status !== 'open'/);
});

test('dashboard queue is company-scoped and strips AI reasoning without permission', () => {
  assert.match(dashboardActions, /p_company_id: companyId/);
  assert.match(dashboardActions, /canViewReasoning/);
  assert.match(dashboardActions, /aiConfidence: null/);
  assert.match(dashboardActions, /stripSensitiveQueuePayload/);
  assert.doesNotMatch(dashboardActions, /client_phone, qr_scanned_at, client_device_hash, latitude, longitude/);
});
