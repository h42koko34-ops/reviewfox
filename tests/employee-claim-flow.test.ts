import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  applyOcrToDraft, claimStatusMessage, dateTimeLocalInTimeZone, dateTimeLocalToIso,
  isUuid, parseDraft, serializeDraft, timingStats, type ClaimDraft,
} from '../lib/employee/claim-flow.ts';

const base: ClaimDraft = {
  version: 1, clientSubmissionId: '123e4567-e89b-42d3-a456-426614174000',
  expectedClientName: '', invoiceNumber: '', invoiceTimestamp: '2026-12-21T12:00',
  selectedTags: [], voiceTranscript: '', ocrCapturedName: '', ocrConfidence: null,
  uncertainFields: [], savedAt: '2026-12-21T10:00:00.000Z', startedAt: '2026-12-21T10:00:00.000Z',
};

test('OCR fills expected client name and marks uncertain fields', () => {
  const next = applyOcrToDraft(base, {
    ocr_captured_name: 'أحمد محمد', invoice_number: 'INV-9',
    invoice_timestamp: '2026-12-21T10:30:00.000Z', confidence: 72,
  }, 'Africa/Cairo');
  assert.equal(next.expectedClientName, 'أحمد محمد');
  assert.equal(next.ocrCapturedName, 'أحمد محمد');
  assert.equal(next.invoiceNumber, 'INV-9');
  assert.deepEqual(next.uncertainFields.sort(), ['expectedClientName', 'invoiceNumber']);
});

test('company timezone round-trips datetime-local values', () => {
  const local = dateTimeLocalInTimeZone(new Date('2026-12-21T10:30:00.000Z'), 'Africa/Cairo');
  assert.equal(local, '2026-12-21T12:30');
  assert.equal(dateTimeLocalToIso(local, 'Africa/Cairo'), '2026-12-21T10:30:00.000Z');
});

test('draft round-trips without a phone field and rejects bad ids', () => {
  const parsed = parseDraft(serializeDraft({ ...base, expectedClientName: 'سارة', invoiceNumber: '42' }));
  assert.equal(parsed?.expectedClientName, 'سارة');
  assert.equal('clientPhone' in (parsed ?? {}), false);
  assert.equal(parseDraft(JSON.stringify({ ...base, clientSubmissionId: 'nope' })), null);
  assert.equal(isUuid(base.clientSubmissionId), true);
});

test('status messages are human and timing stats use median/P90', () => {
  assert.match(claimStatusMessage('pending', true), /قيد المطابقة/);
  assert.match(claimStatusMessage('fraud_flagged', true), /مراجعة إضافية/);
  const stats = timingStats([
    { totalMs: 10000, outcome: 'success', at: '' },
    { totalMs: 20000, outcome: 'success', at: '' },
    { totalMs: 40000, outcome: 'success', at: '' },
    { totalMs: 90000, outcome: 'failure', at: '' },
  ]);
  assert.deepEqual(stats, { count: 3, medianMs: 20000, p90Ms: 40000 });
});

test('idempotency migration and server replay guard exist', () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261221000000_employee_claim_idempotency.sql', import.meta.url), 'utf8');
  assert.match(migration, /client_submission_id uuid/);
  assert.match(migration, /unique index[\s\S]*company_id, employee_id, client_submission_id/);
  const actions = readFileSync(new URL('../app/employee/actions.ts', import.meta.url), 'utf8');
  assert.match(actions, /idempotentReplay: true/);
  assert.match(actions, /sendClaimWhatsAppInvite/);
  const submitSection = actions.slice(actions.indexOf('export async function submitPreClaim'), actions.indexOf('export async function getMyClaims'));
  assert.doesNotMatch(submitSection, /sendAutomatedCompanyWhatsApp/);
});
