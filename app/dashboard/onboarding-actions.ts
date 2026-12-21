// File: app/dashboard/onboarding-actions.ts
'use server';

import { revalidatePath } from 'next/cache';
import { permissionsOf, requireProfile, safeError } from '@/lib/server/auth';
import { checkRateLimit } from '@/lib/security/rate-limit';
import { isUuid } from '@/lib/security/validation';
import {
  computeOnboardingSteps,
  googleErrorMessage,
  type DiscoveredGoogleLocation,
  type GoogleErrorCode,
  type OnboardingState,
} from '@/lib/onboarding/types';
import {
  buildInviteUrl,
  generateInviteToken,
  hasEmployeeQuota,
  hashInviteToken,
  inviteExpiry,
  validateInvitationInput,
  validateOnboardingBasics,
  type OnboardingBasicsInput,
} from '@/lib/onboarding/invitations';
import {
  discoverGoogleLocations,
  disconnectGoogle,
  saveGoogleLocationSelection,
  syncGoogleCompany,
} from '@/lib/server/google-sync';

type InviteResult = {
  success: boolean;
  inviteUrl?: string;
  invitationId?: string;
  expiresAt?: string;
  error?: string;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Admin = any;

const GOOGLE_ERROR_CODES = new Set<string>([
  'access_denied', 'invalid_state', 'unauthorized', 'missing_refresh_token',
  'token_failed', 'token_expired', 'no_locations', 'location_forbidden',
  'rate_limited', 'sync_failed', 'not_connected', 'no_selected_locations',
  'server_error', 'db_error',
]);

/** Best-effort audit trail; never blocks the operation it describes. */
async function audit(
  admin: Admin, companyId: string, actorId: string,
  action: string, entityType: string, entityId: string | null,
  details: Record<string, unknown> = {},
) {
  try {
    await admin.from('audit_logs').insert({
      company_id: companyId, actor_id: actorId, action,
      entity_type: entityType, entity_id: entityId, details,
    });
  } catch { /* audit is best-effort */ }
}

async function employeeCount(admin: Admin, companyId: string): Promise<number> {
  const { count, error } = await admin
    .from('profiles')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('role', 'employee');
  if (error) throw error;
  return count ?? 0;
}

/** Pending = unaccepted, unrevoked, unexpired. These reserve quota seats. */
async function pendingInvitationCount(
  admin: Admin, companyId: string, excludeId?: string,
): Promise<number> {
  let query = admin
    .from('employee_invitations')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .is('accepted_at', null)
    .is('revoked_at', null)
    .gt('expires_at', new Date().toISOString());
  if (excludeId) query = query.neq('id', excludeId);
  const { count, error } = await query;
  if (error) throw error;
  return count ?? 0;
}

async function assertBranchOwned(admin: Admin, companyId: string, locationId: string) {
  const { data, error } = await admin
    .from('company_locations').select('id')
    .eq('id', locationId).eq('company_id', companyId).maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

/** Normalise whatever shape the Google sync layer returns/throws. */
function googleFailure(
  result: unknown, fallback: GoogleErrorCode, isAr: boolean,
): { error: string; errorCode: string } | null {
  const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  if (r.ok === true) return null;
  if (r.success === false || r.ok === false || r.error || r.errorCode || r.code) {
    const raw = typeof r.errorCode === 'string' ? r.errorCode
      : typeof r.code === 'string' ? r.code
      : typeof r.error === 'string' && GOOGLE_ERROR_CODES.has(r.error) ? r.error
      : fallback;
    const errorCode = GOOGLE_ERROR_CODES.has(raw) ? raw : fallback;
    return { error: googleErrorMessage(errorCode, isAr), errorCode };
  }
  return null;
}

function googleThrown(err: unknown, fallback: GoogleErrorCode, isAr: boolean) {
  const e = err as { code?: unknown; errorCode?: unknown; message?: unknown } | null;
  const raw = typeof e?.errorCode === 'string' ? e.errorCode
    : typeof e?.code === 'string' ? e.code
    : typeof e?.message === 'string' && GOOGLE_ERROR_CODES.has(e.message) ? e.message
    : fallback;
  const errorCode = GOOGLE_ERROR_CODES.has(raw) ? raw : fallback;
  // Never echo the raw thrown message: it can carry provider detail.
  return { error: googleErrorMessage(errorCode, isAr), errorCode };
}

export async function getOnboardingState(): Promise<{
  success: boolean; state?: OnboardingState; error?: string;
}> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.' };

    const [companyResult, locationsResult, invitationsResult, testClaimResult, employees] =
      await Promise.all([
        adminClient
          .from('companies')
          .select(
            'currency_code, reward_per_review, max_daily_claims_per_employee, timezone, ' +
            'google_refresh_token, google_connected_email, google_connected_at, ' +
            'google_last_sync_at, google_last_sync_status, google_last_sync_error, ' +
            'google_last_sync_count, onboarding_completed_at',
          )
          .eq('id', companyId)
          .single(),
        adminClient
          .from('company_locations')
          .select('id, name, google_location_name, google_selected, google_title, google_address, created_at')
          .eq('company_id', companyId)
          .order('created_at', { ascending: true }),
        adminClient
          .from('employee_invitations')
          .select('id, email, full_name, location_id, expires_at, accepted_at, revoked_at, created_at')
          .eq('company_id', companyId)
          .order('created_at', { ascending: false })
          .limit(100),
        adminClient
          .from('onboarding_test_claims')
          .select('id, invoice_number, status, completed_at, created_at')
          .eq('company_id', companyId)
          .is('hidden_at', null)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
        employeeCount(adminClient, companyId),
      ]);

    if (companyResult.error || !companyResult.data) {
      return { success: false, error: safeError(companyResult.error, 'Failed to load onboarding.') };
    }
    if (locationsResult.error || invitationsResult.error || testClaimResult.error) {
      return {
        success: false,
        error: safeError(
          locationsResult.error ?? invitationsResult.error ?? testClaimResult.error,
          'Failed to load onboarding.',
        ),
      };
    }

    const row = companyResult.data as unknown as {
      google_refresh_token: string | null; reward_per_review: number;
      currency_code: string | null; timezone: string | null;
      google_last_sync_status: 'ok' | 'error' | 'partial' | null;
      onboarding_completed_at: string | null; max_daily_claims_per_employee: number;
      google_connected_email: string | null; google_connected_at: string | null;
      google_last_sync_at: string | null; google_last_sync_count: number | null;
      google_last_sync_error: string | null;
    };
    const locations = locationsResult.data ?? [];
    const selectedLocations = locations.filter((l: { google_selected?: boolean }) => l.google_selected).length;
    // Token presence only — the encrypted refresh token never leaves the server.
    const googleConnected = Boolean(row.google_refresh_token);
    const reward = Number(row.reward_per_review ?? 0);
    const testClaim = testClaimResult.data
      ? {
          id: testClaimResult.data.id as string,
          invoiceNumber: testClaimResult.data.invoice_number as string,
          status: testClaimResult.data.status as string,
          completedAt: (testClaimResult.data.completed_at as string | null) ?? null,
          createdAt: testClaimResult.data.created_at as string,
        }
      : null;

    const steps = computeOnboardingSteps({
      currencyCode: row.currency_code ?? null,
      rewardPerReview: reward,
      timezone: row.timezone ?? null,
      branchCount: locations.length,
      googleConnected,
      selectedLocations,
      lastSyncStatus: row.google_last_sync_status ?? null,
      employeeCount: employees,
      hasTestClaim: Boolean(testClaim),
    });
    const completed = steps.filter((s) => s.done).length;
    const complete = completed === steps.length;

    if (complete && !row.onboarding_completed_at) {
      // Best effort stamp; a failed write must not break the read.
      try {
        await adminClient
          .from('companies')
          .update({ onboarding_completed_at: new Date().toISOString() })
          .eq('id', companyId)
          .is('onboarding_completed_at', null);
      } catch { /* ignore */ }
    }

    const canViewFinancials = permissionsOf(company).can_view_financials;
    const state: OnboardingState = {
      steps,
      completed,
      total: steps.length,
      percent: Math.round((completed / steps.length) * 100),
      nextStep: steps.find((s) => !s.done)?.key ?? null,
      complete,
      basics: {
        currencyCode: row.currency_code ?? null,
        // Money masking mirrors getDashboardBundle.
        rewardPerReview: canViewFinancials ? reward : 0,
        maxDailyClaims: row.max_daily_claims_per_employee,
        timezone: row.timezone ?? 'Africa/Cairo',
        firstBranchName: locations[0]?.name ?? null,
        firstBranchId: locations[0]?.id ?? null,
      },
      google: {
        connected: googleConnected,
        email: row.google_connected_email ?? null,
        connectedAt: row.google_connected_at ?? null,
        lastSyncAt: row.google_last_sync_at ?? null,
        lastSyncStatus: row.google_last_sync_status ?? null,
        lastSyncCount: row.google_last_sync_count ?? null,
        lastSyncError: row.google_last_sync_error ?? null,
        selectedLocations,
      },
      locations: locations.map((l: Record<string, unknown>) => ({
        id: l.id as string,
        name: l.name as string,
        googleLocationName: (l.google_location_name as string | null) ?? null,
        googleSelected: Boolean(l.google_selected),
        googleTitle: (l.google_title as string | null) ?? null,
        googleAddress: (l.google_address as string | null) ?? null,
      })),
      invitations: (invitationsResult.data ?? []).map((inv: Record<string, unknown>) => ({
        id: inv.id as string,
        email: inv.email as string,
        fullName: inv.full_name as string,
        locationId: (inv.location_id as string | null) ?? null,
        expiresAt: inv.expires_at as string,
        acceptedAt: (inv.accepted_at as string | null) ?? null,
        revokedAt: (inv.revoked_at as string | null) ?? null,
        createdAt: inv.created_at as string,
      })),
      employeeCount: employees,
      testClaim,
    };
    return { success: true, state };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load onboarding.') };
  }
}

export async function updateOnboardingBasics(
  input: OnboardingBasicsInput,
): Promise<{ success: boolean; error?: string }> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.' };

    const validation = validateOnboardingBasics(input);
    if (!validation.ok) return { success: false, error: validation.error };
    const value = validation.value;

    // Financial permission semantics mirror updateRewardAmount /
    // updateCurrencyCode, but only when the money fields actually change —
    // re-saving basics (branch/timezone/limit) must not lock the owner out.
    const permissions = permissionsOf(company);
    const currencyChanged = (company.currency_code ?? null) !== value.currencyCode;
    const rewardChanged = Number(company.reward_per_review ?? 0) !== value.rewardPerReview;
    if (currencyChanged && !permissions.can_view_financials) {
      return { success: false, error: 'You do not have permission to change the currency.' };
    }
    if (rewardChanged && (!permissions.can_view_financials || !permissions.can_edit_reward_amount)) {
      return { success: false, error: 'You do not have permission to change the reward amount.' };
    }

    const { data: branches, error: branchError } = await adminClient
      .from('company_locations')
      .select('id, name')
      .eq('company_id', companyId)
      .order('created_at', { ascending: true })
      .limit(1);
    if (branchError) return { success: false, error: safeError(branchError, 'Failed to save basics.') };

    let firstBranchId: string;
    if (branches?.length) {
      firstBranchId = branches[0].id;
      if (branches[0].name !== value.firstBranchName) {
        const { error } = await adminClient
          .from('company_locations')
          .update({ name: value.firstBranchName })
          .eq('id', firstBranchId)
          .eq('company_id', companyId);
        if (error) return { success: false, error: safeError(error, 'Failed to save basics.') };
      }
    } else {
      const { data, error } = await adminClient
        .from('company_locations')
        .insert({ company_id: companyId, name: value.firstBranchName, is_active: true })
        .select('id')
        .single();
      if (error || !data) return { success: false, error: safeError(error, 'Failed to save basics.') };
      firstBranchId = data.id;
    }

    const { data: updated, error: updateError } = await adminClient
      .from('companies')
      .update({
        currency_code: value.currencyCode,
        reward_per_review: value.rewardPerReview,
        max_daily_claims_per_employee: value.maxDailyClaims,
        timezone: value.timezone,
      })
      .eq('id', companyId)
      .select('id');
    if (updateError || !updated?.length) {
      return { success: false, error: safeError(updateError, 'Failed to save basics.') };
    }

    await audit(adminClient, companyId, profile.id, 'onboarding.basics.update', 'company', companyId, {
      currencyCode: value.currencyCode,
      maxDailyClaims: value.maxDailyClaims,
      timezone: value.timezone,
      firstBranchId,
    });
    revalidatePath('/dashboard');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to save basics.') };
  }
}

export async function discoverOnboardingGoogleLocations(): Promise<{
  success: boolean; locations?: DiscoveredGoogleLocation[]; error?: string; errorCode?: string;
}> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.', errorCode: 'unauthorized' };
    const isAr = company.default_lang !== 'en';
    try {
      const result: unknown = await discoverGoogleLocations(adminClient, companyId);
      const failure = googleFailure(result, 'sync_failed', isAr);
      if (failure) return { success: false, ...failure };
      const locations = Array.isArray(result)
        ? (result as DiscoveredGoogleLocation[])
        : ((result as { locations?: DiscoveredGoogleLocation[] })?.locations ?? []);
      return { success: true, locations };
    } catch (err) {
      return { success: false, ...googleThrown(err, 'sync_failed', isAr) };
    }
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to discover Google locations.') };
  }
}

export async function saveOnboardingGoogleLocations(input: {
  selections: Array<{
    path: string;
    title: string | null;
    address: string | null;
    locationId: string | null;
    branchName: string;
  }>;
}): Promise<{ success: boolean; error?: string; errorCode?: string }> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.', errorCode: 'unauthorized' };
    const isAr = company.default_lang !== 'en';

    if (!input || !Array.isArray(input.selections) || input.selections.length > 100) {
      return { success: false, error: 'Invalid location selection.', errorCode: 'no_selected_locations' };
    }
    const seenPaths = new Set<string>();
    const seenLocationIds = new Set<string>();
    const selections = [];
    for (const raw of input.selections) {
      const path = typeof raw?.path === 'string' ? raw.path.trim() : '';
      if (!/^accounts\/[A-Za-z0-9_-]+\/locations\/[A-Za-z0-9_-]+$/.test(path) || seenPaths.has(path)) {
        return { success: false, error: 'Invalid Google location.', errorCode: 'location_forbidden' };
      }
      seenPaths.add(path);
      const trunc = (v: unknown, max: number) =>
        typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
      const branchName = trunc(raw?.branchName, 160);
      if (!branchName) return { success: false, error: 'Branch name is required.' };
      if ((raw?.title != null && typeof raw.title !== 'string') ||
          (raw?.address != null && typeof raw.address !== 'string')) {
        return { success: false, error: 'Invalid location selection.' };
      }
      const title = trunc(raw?.title, 255);
      const address = trunc(raw?.address, 500);
      const locationId = raw?.locationId ?? null;
      if (locationId !== null) {
        if (!isUuid(locationId) || seenLocationIds.has(locationId)) {
          return { success: false, error: 'Invalid branch.' };
        }
        seenLocationIds.add(locationId);
        if (!(await assertBranchOwned(adminClient, companyId, locationId))) {
          return { success: false, error: 'Branch not found.' };
        }
      }
      selections.push({ path, title, address, locationId, branchName });
    }

    try {
      const result: unknown = await saveGoogleLocationSelection(adminClient, companyId, profile.id, selections);
      const failure = googleFailure(result, 'no_selected_locations', isAr);
      if (failure) return { success: false, ...failure };
    } catch (err) {
      return { success: false, ...googleThrown(err, 'no_selected_locations', isAr) };
    }
    await audit(adminClient, companyId, profile.id, 'onboarding.google.locations.save',
      'company', companyId, { selected: selections.length });
    revalidatePath('/dashboard');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to save Google locations.') };
  }
}

export async function syncOnboardingGoogleNow(): Promise<{
  success: boolean; synced?: number; status?: string; error?: string; errorCode?: string;
}> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.', errorCode: 'unauthorized' };
    const isAr = company.default_lang !== 'en';

    if (!(await checkRateLimit(adminClient, `onboarding-google-sync:${companyId}`, 1, 60))) {
      return { success: false, error: googleErrorMessage('rate_limited', isAr), errorCode: 'rate_limited' };
    }
    try {
      const result: unknown = await syncGoogleCompany(adminClient, companyId);
      const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
      if (r.status !== 'partial') {
        const failure = googleFailure(result, 'sync_failed', isAr);
        if (failure) return { success: false, ...failure, status: typeof r.status === 'string' ? r.status : undefined };
      }
      const synced = typeof r.synced === 'number' ? r.synced
        : typeof r.count === 'number' ? r.count
        : typeof r.syncedCount === 'number' ? r.syncedCount
        : 0;
      const status = typeof r.status === 'string' ? r.status : 'ok';
      await audit(adminClient, companyId, profile.id, 'onboarding.google.sync',
        'company', companyId, { synced, status });
      revalidatePath('/dashboard');
      return {
        success: true, synced, status,
        ...(typeof r.errorCode === 'string' ? { errorCode: r.errorCode } : {}),
      };
    } catch (err) {
      return { success: false, ...googleThrown(err, 'sync_failed', isAr) };
    }
  } catch (err) {
    return { success: false, error: safeError(err, 'Google sync failed.') };
  }
}

export async function disconnectOnboardingGoogle(): Promise<{ success: boolean; error?: string }> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.' };
    const isAr = company.default_lang !== 'en';
    try {
      const result: unknown = await disconnectGoogle(adminClient, companyId, profile.id);
      const failure = googleFailure(result, 'db_error', isAr);
      if (failure) return { success: false, error: failure.error };
    } catch (err) {
      return { success: false, error: googleThrown(err, 'db_error', isAr).error };
    }
    await audit(adminClient, companyId, profile.id, 'onboarding.google.disconnect',
      'company', companyId, {});
    revalidatePath('/dashboard');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to disconnect Google.') };
  }
}

async function requireInvitePermission() {
  const ctx = await requireProfile(['company_admin']);
  const companyId = ctx.profile.company_id as string;
  if (!ctx.company) return { ...ctx, companyId, error: 'Company not found.' };
  if (!permissionsOf(ctx.company).can_add_employees) {
    return { ...ctx, companyId, error: 'You do not have permission to add employees.' };
  }
  return { ...ctx, companyId, error: null as string | null };
}

export async function createEmployeeInvitation(input: {
  fullName: string; email: string; locationId?: string | null;
}): Promise<InviteResult> {
  try {
    const { adminClient, profile, company, companyId, error: gateError } =
      await requireInvitePermission();
    if (gateError || !company) return { success: false, error: gateError ?? 'Company not found.' };

    const validation = validateInvitationInput(input);
    if (!validation.ok) return { success: false, error: validation.error };
    const { fullName, email, locationId } = validation.value;

    // Fail before creating anything if the one-time URL cannot be built.
    const token = generateInviteToken();
    const inviteUrl = buildInviteUrl(process.env.NEXT_PUBLIC_APP_URL, token);
    if (!inviteUrl) {
      return { success: false, error: 'App URL is not configured; cannot create an invite link.' };
    }

    if (locationId && !(await assertBranchOwned(adminClient, companyId, locationId))) {
      return { success: false, error: 'Branch not found.' };
    }

    const { data: existingProfile, error: profileError } = await adminClient
      .from('profiles').select('id').eq('email', email).maybeSingle();
    if (profileError) return { success: false, error: 'Failed to create invitation.' };
    if (existingProfile) {
      return { success: false, error: 'An account with this email already exists.' };
    }

    const { data: pendingSameEmail, error: pendingError } = await adminClient
      .from('employee_invitations')
      .select('id')
      .eq('company_id', companyId)
      .eq('email', email)
      .is('accepted_at', null)
      .is('revoked_at', null)
      .gt('expires_at', new Date().toISOString())
      .limit(1)
      .maybeSingle();
    if (pendingError) return { success: false, error: 'Failed to create invitation.' };
    if (pendingSameEmail) {
      return {
        success: false,
        invitationId: pendingSameEmail.id,
        error: 'A pending invitation already exists for this email. Resend it to get a new link.',
      };
    }

    const [employees, pending] = await Promise.all([
      employeeCount(adminClient, companyId),
      pendingInvitationCount(adminClient, companyId),
    ]);
    if (!hasEmployeeQuota({ employeeCount: employees, pendingInvitations: pending, maxEmployees: company.max_employees })) {
      return { success: false, error: 'Employee quota reached (including pending invitations).' };
    }

    const expiresAt = inviteExpiry();
    const { data, error } = await adminClient
      .from('employee_invitations')
      .insert({
        company_id: companyId,
        location_id: locationId,
        email,
        full_name: fullName,
        role: 'employee',
        token_hash: hashInviteToken(token),
        expires_at: expiresAt.toISOString(),
        created_by: profile.id,
      })
      .select('id, expires_at')
      .single();
    // Deliberately no safeError/logging here: DB error detail can echo the
    // token hash, and the raw token must never reach a log line.
    if (error || !data) return { success: false, error: 'Failed to create invitation.' };

    await audit(adminClient, companyId, profile.id, 'employee.invitation.create',
      'employee_invitation', data.id, { locationId });
    revalidatePath('/dashboard');
    return { success: true, inviteUrl, invitationId: data.id, expiresAt: data.expires_at };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to create invitation.') };
  }
}

export async function resendEmployeeInvitation(invitationId: string): Promise<InviteResult> {
  try {
    const { adminClient, profile, company, companyId, error: gateError } =
      await requireInvitePermission();
    if (gateError || !company) return { success: false, error: gateError ?? 'Company not found.' };
    if (!isUuid(invitationId)) return { success: false, error: 'Invalid invitation.' };

    const { data: invitation, error: fetchError } = await adminClient
      .from('employee_invitations')
      .select('id, email, expires_at, accepted_at, revoked_at')
      .eq('id', invitationId)
      .eq('company_id', companyId)
      .maybeSingle();
    if (fetchError) return { success: false, error: 'Failed to resend invitation.' };
    if (!invitation) return { success: false, error: 'Invitation not found.' };
    if (invitation.accepted_at || invitation.revoked_at) {
      return { success: false, error: 'Only a pending invitation can be resent.' };
    }

    // An expired invitation was not reserving a seat; reviving it must fit.
    if (Date.parse(invitation.expires_at) <= Date.now()) {
      const [employees, pending] = await Promise.all([
        employeeCount(adminClient, companyId),
        pendingInvitationCount(adminClient, companyId, invitationId),
      ]);
      if (!hasEmployeeQuota({ employeeCount: employees, pendingInvitations: pending, maxEmployees: company.max_employees })) {
        return { success: false, error: 'Employee quota reached (including pending invitations).' };
      }
    }

    // Build the URL before rotating, so a config failure keeps the old link.
    const token = generateInviteToken();
    const inviteUrl = buildInviteUrl(process.env.NEXT_PUBLIC_APP_URL, token);
    if (!inviteUrl) {
      return { success: false, error: 'App URL is not configured; cannot create an invite link.' };
    }

    const expiresAt = inviteExpiry();
    const { data, error } = await adminClient
      .from('employee_invitations')
      .update({
        token_hash: hashInviteToken(token),
        expires_at: expiresAt.toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', invitationId)
      .eq('company_id', companyId)
      .is('accepted_at', null)
      .is('revoked_at', null)
      .select('id, expires_at')
      .maybeSingle();
    if (error) return { success: false, error: 'Failed to resend invitation.' };
    if (!data) return { success: false, error: 'Only a pending invitation can be resent.' };

    await audit(adminClient, companyId, profile.id, 'employee.invitation.resend',
      'employee_invitation', invitationId, {});
    revalidatePath('/dashboard');
    return { success: true, inviteUrl, invitationId, expiresAt: data.expires_at };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to resend invitation.') };
  }
}

export async function revokeEmployeeInvitation(
  invitationId: string,
): Promise<{ success: boolean; error?: string }> {
  try {
    const { adminClient, profile, companyId, error: gateError } = await requireInvitePermission();
    if (gateError) return { success: false, error: gateError };
    if (!isUuid(invitationId)) return { success: false, error: 'Invalid invitation.' };

    const { data: invitation, error: fetchError } = await adminClient
      .from('employee_invitations')
      .select('id, accepted_at, revoked_at')
      .eq('id', invitationId)
      .eq('company_id', companyId)
      .maybeSingle();
    if (fetchError) return { success: false, error: safeError(fetchError, 'Failed to revoke invitation.') };
    if (!invitation) return { success: false, error: 'Invitation not found.' };
    if (invitation.accepted_at) return { success: false, error: 'An accepted invitation cannot be revoked.' };
    if (invitation.revoked_at) return { success: true }; // idempotent

    const { data, error } = await adminClient
      .from('employee_invitations')
      .update({ revoked_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', invitationId)
      .eq('company_id', companyId)
      .is('accepted_at', null)
      .is('revoked_at', null)
      .select('id')
      .maybeSingle();
    if (error) return { success: false, error: safeError(error, 'Failed to revoke invitation.') };
    if (!data) return { success: false, error: 'Invitation is no longer pending.' };

    await audit(adminClient, companyId, profile.id, 'employee.invitation.revoke',
      'employee_invitation', invitationId, {});
    revalidatePath('/dashboard');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to revoke invitation.') };
  }
}

function mapTestClaim(row: Record<string, unknown>): OnboardingState['testClaim'] {
  return {
    id: row.id as string,
    invoiceNumber: row.invoice_number as string,
    status: row.status as string,
    completedAt: (row.completed_at as string | null) ?? null,
    createdAt: row.created_at as string,
  };
}

export async function runOnboardingTestClaim(): Promise<{
  success: boolean; testClaim?: OnboardingState['testClaim']; error?: string;
}> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.' };

    // Reuse the one visible test claim instead of piling up rows.
    const { data: existing, error: existingError } = await adminClient
      .from('onboarding_test_claims')
      .select('id, invoice_number, status, completed_at, created_at')
      .eq('company_id', companyId)
      .is('hidden_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (existingError) return { success: false, error: safeError(existingError, 'Failed to run test claim.') };
    if (existing) {
      if (existing.status === 'matched' && existing.completed_at) {
        return { success: true, testClaim: mapTestClaim(existing) };
      }
      const { data, error } = await adminClient
        .from('onboarding_test_claims')
        .update({ status: 'matched', completed_at: new Date().toISOString() })
        .eq('id', existing.id)
        .eq('company_id', companyId)
        .select('id, invoice_number, status, completed_at, created_at')
        .single();
      if (error || !data) return { success: false, error: safeError(error, 'Failed to run test claim.') };
      await audit(adminClient, companyId, profile.id, 'onboarding.test_claim.run',
        'onboarding_test_claim', data.id, { reused: true });
      revalidatePath('/dashboard');
      return { success: true, testClaim: mapTestClaim(data) };
    }

    const [{ data: employee }, { data: branch }] = await Promise.all([
      adminClient.from('profiles').select('id')
        .eq('company_id', companyId).eq('role', 'employee')
        .order('created_at', { ascending: true }).limit(1).maybeSingle(),
      adminClient.from('company_locations').select('id')
        .eq('company_id', companyId)
        .order('google_selected', { ascending: false })
        .order('created_at', { ascending: true }).limit(1).maybeSingle(),
    ]);

    // Isolated table only: never pre_claims, points, or payroll.
    const invoiceNumber = `TEST-${Date.now().toString(36).toUpperCase()}-${generateInviteToken().slice(0, 6).toUpperCase()}`;
    const { data, error } = await adminClient
      .from('onboarding_test_claims')
      .insert({
        company_id: companyId,
        created_by: profile.id,
        employee_id: employee?.id ?? null,
        location_id: branch?.id ?? null,
        expected_client_name: 'عميل تجريبي',
        invoice_number: invoiceNumber,
        simulated_review_name: 'عميل تجريبي',
        simulated_rating: 5,
        status: 'matched',
        completed_at: new Date().toISOString(),
      })
      .select('id, invoice_number, status, completed_at, created_at')
      .single();
    if (error || !data) return { success: false, error: safeError(error, 'Failed to run test claim.') };

    await audit(adminClient, companyId, profile.id, 'onboarding.test_claim.run',
      'onboarding_test_claim', data.id, { reused: false });
    revalidatePath('/dashboard');
    return { success: true, testClaim: mapTestClaim(data) };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to run test claim.') };
  }
}

export async function hideOnboardingTestClaim(): Promise<{ success: boolean; error?: string }> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.' };

    const { data, error } = await adminClient
      .from('onboarding_test_claims')
      .update({ hidden_at: new Date().toISOString() })
      .eq('company_id', companyId)
      .is('hidden_at', null)
      .select('id');
    if (error) return { success: false, error: safeError(error, 'Failed to hide test claim.') };
    if (data?.length) {
      await audit(adminClient, companyId, profile.id, 'onboarding.test_claim.hide',
        'onboarding_test_claim', data[0].id, { hidden: data.length });
    }
    revalidatePath('/dashboard');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to hide test claim.') };
  }
}
