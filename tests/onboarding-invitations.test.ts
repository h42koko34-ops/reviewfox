import { test } from 'node:test';
import assert from 'node:assert/strict';

const invitations = await import('../lib/onboarding/invitations.ts');
const types = await import('../lib/onboarding/types.ts');

const NOW = new Date('2026-12-21T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

test('hashInviteToken is stable sha256 hex and never equals the token', () => {
  // Well-known SHA-256 of "abc".
  assert.equal(
    invitations.hashInviteToken('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  assert.equal(invitations.hashInviteToken('token-a'), invitations.hashInviteToken('token-a'));
  assert.notEqual(invitations.hashInviteToken('token-a'), invitations.hashInviteToken('token-b'));
  assert.match(invitations.hashInviteToken('token-a'), /^[0-9a-f]{64}$/);
});

test('generateInviteToken is 32 random bytes, base64url, unique', () => {
  const a = invitations.generateInviteToken();
  const b = invitations.generateInviteToken();
  assert.notEqual(a, b);
  assert.equal(Buffer.from(a, 'base64url').length, 32);
  assert.ok(invitations.isPlausibleInviteToken(a));
  assert.ok(!invitations.isPlausibleInviteToken('short'));
  assert.ok(!invitations.isPlausibleInviteToken('has spaces and/slashes........'));
  assert.ok(!invitations.isPlausibleInviteToken(null));
  assert.ok(!invitations.isPlausibleInviteToken(42));
});

test('inviteExpiry is exactly 7 days out', () => {
  assert.equal(invitations.inviteExpiry(NOW).getTime() - NOW.getTime(), 7 * DAY);
});

test('inviteStatus: pending, expired at boundary, accepted/revoked win', () => {
  const future = new Date(NOW.getTime() + DAY).toISOString();
  const past = new Date(NOW.getTime() - DAY).toISOString();
  assert.equal(invitations.inviteStatus({ expiresAt: future }, NOW), 'pending');
  assert.equal(invitations.inviteStatus({ expiresAt: past }, NOW), 'expired');
  assert.equal(invitations.inviteStatus({ expiresAt: NOW.toISOString() }, NOW), 'expired');
  assert.equal(
    invitations.inviteStatus({ expiresAt: past, acceptedAt: past }, NOW),
    'accepted',
  );
  assert.equal(
    invitations.inviteStatus({ expiresAt: future, revokedAt: NOW.toISOString() }, NOW),
    'revoked',
  );
  // Unparseable expiry fails closed.
  assert.equal(invitations.inviteStatus({ expiresAt: 'not-a-date' }, NOW), 'expired');
});

test('buildInviteUrl requires a safe configured origin', () => {
  const token = invitations.generateInviteToken();
  assert.equal(
    invitations.buildInviteUrl('https://app.example.com/some/path', token),
    `https://app.example.com/invite/${token}`,
  );
  assert.equal(
    invitations.buildInviteUrl('http://localhost:3000', token),
    `http://localhost:3000/invite/${token}`,
  );
  assert.equal(invitations.buildInviteUrl('http://app.example.com', token), null);
  assert.equal(invitations.buildInviteUrl('javascript:alert(1)', token), null);
  assert.equal(invitations.buildInviteUrl('', token), null);
  assert.equal(invitations.buildInviteUrl(undefined, token), null);
  assert.equal(invitations.buildInviteUrl('https://app.example.com', 'bad token!'), null);
});

test('hasEmployeeQuota counts pending invitations as reserved seats', () => {
  assert.ok(invitations.hasEmployeeQuota({ employeeCount: 1, pendingInvitations: 1, maxEmployees: 3 }));
  assert.ok(!invitations.hasEmployeeQuota({ employeeCount: 2, pendingInvitations: 1, maxEmployees: 3 }));
  assert.ok(!invitations.hasEmployeeQuota({ employeeCount: 3, pendingInvitations: 0, maxEmployees: 3 }));
  assert.ok(!invitations.hasEmployeeQuota({ employeeCount: 0, pendingInvitations: 0, maxEmployees: 0 }));
});

test('validateOnboardingBasics normalises and accepts a valid payload', () => {
  const result = invitations.validateOnboardingBasics({
    currencyCode: ' egp ',
    rewardPerReview: 25.5,
    maxDailyClaims: 20,
    timezone: 'Africa/Cairo',
    firstBranchName: '  الفرع الرئيسي  ',
  });
  assert.ok(result.ok);
  if (result.ok) {
    assert.equal(result.value.currencyCode, 'EGP');
    assert.equal(result.value.rewardPerReview, 25.5);
    assert.equal(result.value.firstBranchName, 'الفرع الرئيسي');
  }
  // Floating-point money with two decimals must not be rejected.
  assert.ok(invitations.validateOnboardingBasics({
    currencyCode: 'SAR', rewardPerReview: 0.29, maxDailyClaims: 1,
    timezone: 'Asia/Riyadh', firstBranchName: 'Main',
  }).ok);
});

test('validateOnboardingBasics rejects each invalid field', () => {
  const base = {
    currencyCode: 'EGP', rewardPerReview: 25, maxDailyClaims: 20,
    timezone: 'Africa/Cairo', firstBranchName: 'Main',
  };
  const bad: Array<Partial<typeof base>> = [
    { currencyCode: 'EG' },
    { currencyCode: 'EGP1' },
    { currencyCode: '' },
    { rewardPerReview: 0 },
    { rewardPerReview: -5 },
    { rewardPerReview: 100_001 },
    { rewardPerReview: 10.999 },
    { rewardPerReview: Number.NaN },
    { maxDailyClaims: 0 },
    { maxDailyClaims: 501 },
    { maxDailyClaims: 2.5 },
    { timezone: 'Not/AZone' },
    { timezone: '' },
    { firstBranchName: '   ' },
    { firstBranchName: 'x'.repeat(161) },
  ];
  for (const patch of bad) {
    assert.equal(invitations.validateOnboardingBasics({ ...base, ...patch }).ok, false, JSON.stringify(patch));
  }
  assert.equal(invitations.validateOnboardingBasics(null).ok, false);
  assert.equal(invitations.validateOnboardingBasics(undefined).ok, false);
});

test('validateInvitationInput normalises email and checks branch shape', () => {
  const ok = invitations.validateInvitationInput({
    fullName: '  Sara Ahmed ',
    email: ' Sara@Example.COM ',
    locationId: '123e4567-e89b-42d3-a456-426614174000',
  });
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.equal(ok.value.fullName, 'Sara Ahmed');
    assert.equal(ok.value.email, 'sara@example.com');
  }
  assert.ok(invitations.validateInvitationInput({ fullName: 'A', email: 'a@b.co' }).ok);
  assert.equal(invitations.validateInvitationInput({ fullName: '', email: 'a@b.co' }).ok, false);
  assert.equal(invitations.validateInvitationInput({ fullName: 'A', email: 'a@b' }).ok, false);
  assert.equal(
    invitations.validateInvitationInput({ fullName: 'A', email: 'a@b.co', locationId: 'nope' }).ok,
    false,
  );
});

test('computeOnboardingSteps reflects each gate independently', () => {
  const none = types.computeOnboardingSteps({
    currencyCode: null, rewardPerReview: 0, timezone: 'Africa/Cairo', branchCount: 0,
    googleConnected: false, selectedLocations: 0, lastSyncStatus: null,
    employeeCount: 0, hasTestClaim: false,
  });
  assert.deepEqual(none.map((s) => s.done), [false, false, false, false, false, false]);

  const all = types.computeOnboardingSteps({
    currencyCode: 'EGP', rewardPerReview: 25, timezone: 'Africa/Cairo', branchCount: 1,
    googleConnected: true, selectedLocations: 2, lastSyncStatus: 'partial',
    employeeCount: 1, hasTestClaim: true,
  });
  assert.deepEqual(all.map((s) => s.done), [true, true, true, true, true, true]);

  // A failed sync does not complete the sync step.
  const failedSync = types.computeOnboardingSteps({
    currencyCode: 'EGP', rewardPerReview: 25, timezone: 'Africa/Cairo', branchCount: 1,
    googleConnected: true, selectedLocations: 1, lastSyncStatus: 'error',
    employeeCount: 0, hasTestClaim: false,
  });
  assert.equal(failedSync.find((s) => s.key === 'sync')?.done, false);
  assert.equal(failedSync.find((s) => s.key === 'employee')?.done, false);
});
