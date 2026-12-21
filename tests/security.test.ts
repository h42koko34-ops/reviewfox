import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.SECRET_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.OAUTH_STATE_SECRET = 'test-oauth-state-secret';

const crypto = await import('../lib/security/crypto.ts');
const validation = await import('../lib/security/validation.ts');
const claims = await import('../lib/server/claims.ts');

test('encrypt/decrypt round-trip with enc:v1 prefix', () => {
  const enc = crypto.encryptSecret('refresh-token-value');
  assert.ok(enc.startsWith('enc:v1:'));
  assert.notEqual(enc, 'refresh-token-value');
  assert.equal(crypto.decryptSecret(enc), 'refresh-token-value');
  // Already-encrypted and empty values pass through; legacy plaintext reads.
  assert.equal(crypto.encryptSecret(enc), enc);
  assert.equal(crypto.decryptSecret('legacy-plain'), 'legacy-plain');
  assert.equal(crypto.decryptSecret(null), null);
});

test('hashSecret is stable sha256 hex, generateSecret is unique', () => {
  assert.match(crypto.hashSecret('abc'), /^[0-9a-f]{64}$/);
  assert.equal(crypto.hashSecret('abc'), crypto.hashSecret('abc'));
  assert.notEqual(crypto.generateSecret(), crypto.generateSecret());
  assert.ok(crypto.timingSafeEqualStr('same', 'same'));
  assert.ok(!crypto.timingSafeEqualStr('same', 'diff'));
  assert.ok(!crypto.timingSafeEqualStr('short', 'longer-value'));
});

test('OAuth state signs, verifies, and rejects tampering/expiry shape', () => {
  const state = crypto.signOAuthState({
    companyId: 'c1',
    userId: 'u1',
    returnTo: '/dashboard',
  });
  const parsed = crypto.verifyOAuthState(state);
  assert.equal(parsed?.companyId, 'c1');
  assert.equal(parsed?.returnTo, '/dashboard');
  assert.equal(crypto.verifyOAuthState(state + 'x'), null);
  assert.equal(crypto.verifyOAuthState('garbage'), null);
  assert.equal(crypto.verifyOAuthState(null), null);
  const evil = crypto.signOAuthState({
    companyId: 'c1',
    userId: 'u1',
    returnTo: 'https://evil.example/phish',
  });
  assert.equal(crypto.verifyOAuthState(evil)?.returnTo, '/dashboard');
});

test('sanitizeReturnTo only allows internal prefixes', () => {
  assert.equal(crypto.sanitizeReturnTo('/employee/history'), '/employee/history');
  assert.equal(crypto.sanitizeReturnTo('//evil.example'), '/dashboard');
  assert.equal(crypto.sanitizeReturnTo('https://evil.example'), '/dashboard');
  assert.equal(crypto.sanitizeReturnTo('/admin'), '/dashboard');
  assert.equal(crypto.sanitizeReturnTo(null), '/dashboard');
});

test('webhookSignature is deterministic HMAC hex', () => {
  const sig = crypto.webhookSignature('secret', '123', '{"a":1}');
  assert.match(sig, /^[0-9a-f]{64}$/);
  assert.equal(sig, crypto.webhookSignature('secret', '123', '{"a":1}'));
  assert.notEqual(sig, crypto.webhookSignature('secret', '124', '{"a":1}'));
});

test('validation primitives reject out-of-range input', () => {
  assert.ok(validation.isUuid('123e4567-e89b-42d3-a456-426614174000'));
  assert.ok(!validation.isUuid('not-a-uuid'));
  assert.ok(validation.isEmail('a@b.co'));
  assert.ok(!validation.isEmail('a@b'));
  assert.equal(validation.cleanStr('  hi  ', 10), 'hi');
  assert.equal(validation.cleanStr('x'.repeat(11), 10), null);
  assert.ok(validation.isValidPassword('0123456789'));
  assert.ok(!validation.isValidPassword('short'));
  assert.equal(validation.intInRange(5, 0, 10), 5);
  assert.equal(validation.intInRange(-1, 0, 10), null);
  assert.equal(validation.intInRange(2.5, 0, 10), null);
  assert.equal(validation.numInRange(Number.NaN, 0, 10), null);
  assert.equal(validation.cleanPhone('01012345678'), '201012345678');
  assert.equal(validation.cleanPhone('123'), null);
  assert.equal(validation.cleanGoogleUrl('https://evil.example'), undefined);
  assert.ok(validation.cleanGoogleUrl('https://g.page/r/abc'));
  assert.ok(validation.isValidTimezone('Africa/Cairo'));
  assert.ok(!validation.isValidTimezone('Not/AZone'));
});

test('parseFeatures/parsePermissions are strict and restrictive by default', () => {
  const features = validation.parseFeatures({ quick_tags: true });
  assert.equal(features?.quick_tags, true);
  assert.equal(features?.ocr_scanner, false);
  assert.equal(validation.parseFeatures({ unknown_key: true }), null);
  assert.equal(validation.parseFeatures({ quick_tags: 'yes' }), null);
  const perms = validation.parsePermissions({});
  assert.equal(perms?.can_approve_needs_review, false);
  assert.equal(validation.parsePermissions({ can_export_excel: 1 }), null);
});

test('excelSafe neutralises formula injection', () => {
  assert.equal(validation.excelSafe('=2+2'), "'=2+2");
  assert.equal(validation.excelSafe('+cmd'), "'+cmd");
  assert.equal(validation.excelSafe('-cmd'), "'-cmd");
  assert.equal(validation.excelSafe('@cmd'), "'@cmd");
  assert.equal(validation.excelSafe('normal name'), 'normal name');
});

test('claim transitions only allow the documented state machine', () => {
  assert.ok(claims.canTransition('pending', 'matched'));
  assert.ok(claims.canTransition('needs_review', 'matched'));
  assert.ok(claims.canTransition('matched', 'rejected'));
  assert.ok(!claims.canTransition('matched', 'pending'));
  assert.ok(!claims.canTransition('rejected', 'matched'));
  assert.ok(!claims.canTransition('expired', 'matched'));
  assert.ok(!claims.canTransition('pending', 'pending'));
});
