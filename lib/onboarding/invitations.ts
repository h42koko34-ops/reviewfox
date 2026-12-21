// Pure onboarding/invitation helpers. No database, session, or env access
// here, so every rule below is unit-testable and shared by the dashboard
// actions and the public invite-accept flow.
import { createHash, randomBytes } from 'node:crypto';

export const INVITE_TOKEN_BYTES = 32;
export const INVITE_TTL_DAYS = 7;

export type InviteStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

export interface InviteStatusInput {
  expiresAt: string | Date;
  acceptedAt?: string | Date | null;
  revokedAt?: string | Date | null;
}

/** SHA-256 hex of the raw invite token. Only this hash is ever stored. */
export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** 256-bit random token, base64url. Returned to the admin exactly once. */
export function generateInviteToken(): string {
  return randomBytes(INVITE_TOKEN_BYTES).toString('base64url');
}

/** Shape check before hashing/lookup; rejects junk without touching the DB. */
export function isPlausibleInviteToken(token: unknown): token is string {
  return (
    typeof token === 'string' &&
    token.length >= 32 &&
    token.length <= 128 &&
    /^[A-Za-z0-9_-]+$/.test(token)
  );
}

function toTime(value: string | Date | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

/**
 * Invitation lifecycle. Accepted/revoked win over expiry; an unparseable
 * expiry fails closed as expired rather than pending.
 */
export function inviteStatus(input: InviteStatusInput, now: Date = new Date()): InviteStatus {
  if (toTime(input.acceptedAt) !== null) return 'accepted';
  if (toTime(input.revokedAt) !== null) return 'revoked';
  const expires = toTime(input.expiresAt);
  if (expires === null || expires <= now.getTime()) return 'expired';
  return 'pending';
}

/** Expiry instant for a fresh or resent invitation (7 days from `now`). */
export function inviteExpiry(now: Date = new Date()): Date {
  return new Date(now.getTime() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);
}

/**
 * Build the one-time invite URL from the configured app origin. Returns null
 * for a missing/unsafe origin so callers can fail before creating or rotating
 * a token they could not deliver. Plain http is allowed only for localhost.
 */
export function buildInviteUrl(appUrl: string | null | undefined, token: string): string | null {
  if (!appUrl || !isPlausibleInviteToken(token)) return null;
  try {
    const url = new URL(appUrl);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return null;
    return `${url.origin}/invite/${token}`;
  } catch {
    return null;
  }
}

/** Quota counts real employees plus still-pending invitations. */
export function hasEmployeeQuota(input: {
  employeeCount: number;
  pendingInvitations: number;
  maxEmployees: number;
}): boolean {
  return input.employeeCount + input.pendingInvitations < input.maxEmployees;
}

export interface OnboardingBasicsInput {
  currencyCode: string;
  rewardPerReview: number;
  maxDailyClaims: number;
  timezone: string;
  firstBranchName: string;
}

export type BasicsValidation =
  | { ok: true; value: OnboardingBasicsInput }
  | { ok: false; error: string };

function isValidTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 60) return false;
  try {
    Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate/normalise the onboarding basics step. Ranges mirror the existing
 * dashboard/super-admin semantics: reward 0–100,000 there, but onboarding
 * requires a positive reward (the step only completes above zero) with at
 * most two decimals; daily claims 1–500 like the company quota editor.
 */
export function validateOnboardingBasics(
  input: Partial<OnboardingBasicsInput> | null | undefined,
): BasicsValidation {
  if (!input || typeof input !== 'object') return { ok: false, error: 'Invalid onboarding data.' };

  const currencyCode =
    typeof input.currencyCode === 'string' ? input.currencyCode.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(currencyCode)) return { ok: false, error: 'Invalid currency code.' };

  const reward = input.rewardPerReview;
  if (
    typeof reward !== 'number' ||
    !Number.isFinite(reward) ||
    reward <= 0 ||
    reward > 100_000 ||
    Math.abs(reward * 100 - Math.round(reward * 100)) > 1e-9
  ) {
    return { ok: false, error: 'Reward per review must be between 0.01 and 100,000.' };
  }

  const maxDailyClaims = input.maxDailyClaims;
  if (
    typeof maxDailyClaims !== 'number' ||
    !Number.isInteger(maxDailyClaims) ||
    maxDailyClaims < 1 ||
    maxDailyClaims > 500
  ) {
    return { ok: false, error: 'Max daily claims must be between 1 and 500.' };
  }

  if (!isValidTimezone(input.timezone)) return { ok: false, error: 'Invalid timezone.' };

  const firstBranchName =
    typeof input.firstBranchName === 'string' ? input.firstBranchName.trim() : '';
  if (firstBranchName.length === 0 || firstBranchName.length > 160) {
    return { ok: false, error: 'Branch name is required.' };
  }

  return {
    ok: true,
    value: {
      currencyCode,
      rewardPerReview: reward,
      maxDailyClaims,
      timezone: input.timezone,
      firstBranchName,
    },
  };
}

export interface InvitationInput {
  fullName: string;
  email: string;
  locationId?: string | null;
}

export type InvitationValidation =
  | { ok: true; value: { fullName: string; email: string; locationId: string | null } }
  | { ok: false; error: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Validate/normalise an employee invitation (branch ownership is a DB check). */
export function validateInvitationInput(
  input: Partial<InvitationInput> | null | undefined,
): InvitationValidation {
  if (!input || typeof input !== 'object') return { ok: false, error: 'Invalid invitation data.' };
  const fullName = typeof input.fullName === 'string' ? input.fullName.trim() : '';
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
  if (fullName.length === 0 || fullName.length > 120) {
    return { ok: false, error: 'Please provide a valid name and email address.' };
  }
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, error: 'Please provide a valid name and email address.' };
  }
  const locationId = input.locationId ?? null;
  if (locationId !== null && (typeof locationId !== 'string' || !UUID_RE.test(locationId))) {
    return { ok: false, error: 'Invalid branch.' };
  }
  return { ok: true, value: { fullName, email, locationId } };
}
