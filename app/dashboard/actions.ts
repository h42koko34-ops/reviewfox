// File: app/dashboard/actions.ts
'use server';

import { revalidatePath } from 'next/cache';
import {
  CLAIM_COLUMNS,
  PROFILE_COLUMNS,
  REVIEW_COLUMNS,
  SAFE_COMPANY_COLUMNS,
  permissionsOf,
  requireProfile,
  safeError,
} from '@/lib/server/auth';
import { transitionClaim } from '@/lib/server/claims';
import {
  cleanStr,
  excelSafe,
  isEmail,
  isUuid,
  isValidPassword,
  isValidTimezone,
  numInRange,
} from '@/lib/security/validation';
import type { ActualReview, ClaimStatus, Company, PreClaim, Profile } from '@/lib/types/database';
import type {
  ClaimWithEmployee,
  OwnerRoiDashboard,
  ManagerQueueCounts,
  ManagerQueueItem,
  ManagerQueueMetrics,
} from '@/lib/types/dashboard';
import {
  priorityReason,
  queuePriority,
  riskSignals,
  stripSensitiveQueuePayload,
  validateDecision,
  type ManagerDecision,
} from '@/lib/manager/review-queue';
import { isCurrencyCode, resolveRoiPeriod, stripFinancials, type RoiPreset } from '@/lib/owner/roi';

const PAGE_SIZE = 1000;

function clampPage(limit: unknown, offset: unknown, defaultLimit: number, maxLimit: number) {
  const safeLimit =
    typeof limit === 'number' && Number.isInteger(limit) && limit > 0
      ? Math.min(limit, maxLimit)
      : defaultLimit;
  const safeOffset =
    typeof offset === 'number' && Number.isInteger(offset) && offset >= 0 ? offset : 0;
  return { limit: safeLimit, offset: safeOffset };
}

export async function getDashboardBundle(opts?: { claimsLimit?: number; claimsOffset?: number }): Promise<{
  success: boolean;
  company?: Company;
  employees?: Profile[];
  claims?: ClaimWithEmployee[];
  claimsTotal?: number;
  claimCounts?: Record<ClaimStatus, number>;
  error?: string;
}> {
  try {
    const { adminClient, profile } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    const { limit: claimsLimit, offset: claimsOffset } = clampPage(
      opts?.claimsLimit,
      opts?.claimsOffset,
      300,
      500
    );

    const statuses: ClaimStatus[] = ['pending', 'matched', 'needs_review', 'rejected', 'fraud_flagged', 'expired'];
    const [{ data: company, error: companyError }, claimsResult, ...countResults] = await Promise.all([
      adminClient.from('companies').select(SAFE_COMPANY_COLUMNS).eq('id', companyId).single(),
      adminClient
        .from('pre_claims')
        .select(CLAIM_COLUMNS, { count: 'exact' })
        .eq('company_id', companyId)
        .order('created_at', { ascending: false })
        .range(claimsOffset, claimsOffset + claimsLimit - 1),
      ...statuses.map((status) =>
        adminClient
          .from('pre_claims')
          .select('id', { count: 'exact', head: true })
          .eq('company_id', companyId)
          .eq('status', status)
      ),
    ]);

    if (companyError || !company) {
      return { success: false, error: 'Company not found.' };
    }
    if (claimsResult.error) {
      return { success: false, error: safeError(claimsResult.error, 'Failed to load dashboard.') };
    }

    // Employees are needed in full (list + claim enrichment); page through all
    // of them instead of silently truncating at the PostgREST row cap.
    const employees: Profile[] = [];
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await adminClient
        .from('profiles')
        .select(PROFILE_COLUMNS)
        .eq('company_id', companyId)
        .eq('role', 'employee')
        .order('created_at', { ascending: false })
        .range(from, from + PAGE_SIZE - 1);
      if (error) return { success: false, error: safeError(error, 'Failed to load dashboard.') };
      employees.push(...((data ?? []) as Profile[]));
      if (!data || data.length < PAGE_SIZE) break;
    }

    const employeeMap = new Map(employees.map((e) => [e.id, e.full_name]));
    const enrichedClaims: ClaimWithEmployee[] = ((claimsResult.data ?? []) as PreClaim[]).map(
      (c) => ({ ...c, employee_full_name: employeeMap.get(c.employee_id) ?? null })
    );

    const safeCompany = company as Company;
    safeCompany.admin_permissions = permissionsOf(safeCompany);
    if (!safeCompany.admin_permissions.can_view_financials) {
      // Money never reaches a manager without the financial permission.
      safeCompany.reward_per_review = 0;
    }
    return {
      success: true,
      company: safeCompany,
      employees,
      claims: enrichedClaims,
      claimsTotal: claimsResult.count ?? enrichedClaims.length,
      claimCounts: Object.fromEntries(
        statuses.map((status, index) => [status, countResults[index]?.count ?? 0])
      ) as Record<ClaimStatus, number>,
    };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load dashboard.') };
  }
}


export interface ManagerQueueFilters {
  status?: string;
  priority?: number | null;
  employeeId?: string | null;
  search?: string;
  from?: string | null;
  to?: string | null;
  limit?: number;
  offset?: number;
}

const QUEUE_STATUSES = new Set([
  'actionable', 'all', 'pending', 'matched', 'needs_review', 'rejected',
  'fraud_flagged', 'expired', 'suspicious_review',
]);

export async function getManagerReviewQueue(filters: ManagerQueueFilters = {}): Promise<{
  success: boolean;
  items?: ManagerQueueItem[];
  total?: number;
  counts?: ManagerQueueCounts;
  metrics?: ManagerQueueMetrics;
  error?: string;
}> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.' };
    const status = QUEUE_STATUSES.has(filters.status ?? '') ? filters.status! : 'actionable';
    const priority =
      typeof filters.priority === 'number' && Number.isInteger(filters.priority) &&
      filters.priority >= 0 && filters.priority <= 3
        ? filters.priority
        : null;
    const employeeId = filters.employeeId && isUuid(filters.employeeId) ? filters.employeeId : null;
    const search = cleanStr(filters.search, 120) || null;
    const from = filters.from && Number.isFinite(Date.parse(filters.from)) ? new Date(filters.from).toISOString() : null;
    const to = filters.to && Number.isFinite(Date.parse(filters.to)) ? new Date(filters.to).toISOString() : null;
    const { limit, offset } = clampPage(filters.limit, filters.offset, 20, 100);

    const [{ data, error }, metricsResult] = await Promise.all([
      adminClient.rpc('manager_review_queue', {
        p_company_id: companyId,
        p_status: status,
        p_priority: priority,
        p_employee_id: employeeId,
        p_search: search,
        p_from: from,
        p_to: to,
        p_limit: limit,
        p_offset: offset,
      }),
      adminClient.rpc('manager_review_metrics', { p_company_id: companyId }),
    ]);
    if (error || !data || typeof data !== 'object') {
      return { success: false, error: safeError(error, 'Failed to load review queue.') };
    }

    const canViewReasoning = permissionsOf(company).can_view_ai_reasoning;
    const now = new Date();
    const rawItems = Array.isArray(data.items) ? data.items : [];
    const items = rawItems.map((raw: ManagerQueueItem) => {
      const item = stripSensitiveQueuePayload(raw);
      if (item.review && !canViewReasoning) {
        item.review = {
          ...item.review,
          aiConfidence: null,
          aiReasoningAr: null,
          aiReasoningEn: null,
        };
      }
      const computedPriority = queuePriority(item.claim, item.review, now);
      return {
        ...item,
        priority: computedPriority,
        priorityReason: priorityReason({
          claim: item.claim,
          review: item.review,
          priority: computedPriority,
          waitingSince: item.waitingSince,
          now,
        }),
        riskSignals: riskSignals({
          claim: item.claim,
          review: item.review,
          signals: item.signals,
          employee: item.employeeContext,
          dailyLimit: company.max_daily_claims_per_employee,
          now,
        }),
      } satisfies ManagerQueueItem;
    });

    return {
      success: true,
      items,
      total: typeof data.total === 'number' ? data.total : items.length,
      counts: data.counts as ManagerQueueCounts,
      metrics: (metricsResult.data ?? undefined) as ManagerQueueMetrics | undefined,
    };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load review queue.') };
  }
}

export async function getSuspiciousReviews(
  companyId: string,
  opts?: { limit?: number; offset?: number }
) {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const targetCompanyId = profile.company_id as string;
    // The company is always taken from the caller's profile; a mismatched id
    // is rejected instead of being silently honoured or ignored.
    if (companyId && companyId !== targetCompanyId) {
      return { success: false, error: 'Unauthorized access.' };
    }
    const { limit, offset } = clampPage(opts?.limit, opts?.offset, 100, 200);

    const { data, error, count } = await adminClient
      .from('actual_reviews')
      .select(REVIEW_COLUMNS, { count: 'exact' })
      .eq('company_id', targetCompanyId)
      .eq('is_suspicious', true)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) return { success: false, error: safeError(error, 'Failed to load reviews.') };

    const canViewReasoning = company ? permissionsOf(company).can_view_ai_reasoning : false;
    const reviews: ActualReview[] = ((data ?? []) as ActualReview[]).map((review) =>
      canViewReasoning
        ? review
        : { ...review, ai_reasoning_ar: null, ai_reasoning_en: null, ai_confidence: null }
    );
    return { success: true, reviews, total: count ?? reviews.length };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load reviews.') };
  }
}

export async function addEmployeeAsCompanyAdmin(input: {
  fullName: string;
  email: string;
  password: string;
  locationId?: string | null;
}): Promise<{ success: boolean; employee?: Profile; error?: string }> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.' };

    const fullName = cleanStr(input?.fullName, 120);
    const email = typeof input?.email === 'string' ? input.email.trim().toLowerCase() : '';
    if (!fullName || !isEmail(email)) {
      return { success: false, error: 'Please provide a valid name and email address.' };
    }
    if (!isValidPassword(input?.password)) {
      return { success: false, error: 'Password must be between 10 and 128 characters.' };
    }
    if (!permissionsOf(company).can_add_employees) {
      return { success: false, error: 'LOCKED_FEATURE' };
    }
    const locationId = input.locationId && isUuid(input.locationId) ? input.locationId : null;
    if (input.locationId && !locationId) return { success: false, error: 'Invalid branch.' };
    if (locationId) {
      const { data: location } = await adminClient
        .from('company_locations').select('id')
        .eq('id', locationId).eq('company_id', companyId).maybeSingle();
      if (!location) return { success: false, error: 'Branch not found.' };
    }

    // Quota is checked against the actual employee count, not the cached
    // counter alone (the counter can drift).
    const countEmployees = async () => {
      const { count, error } = await adminClient
        .from('profiles')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', companyId)
        .eq('role', 'employee');
      if (error) throw error;
      return count ?? 0;
    };
    if ((await countEmployees()) >= company.max_employees) {
      return { success: false, error: 'QUOTA_REACHED' };
    }

    const { data: createdUser, error: authError } = await adminClient.auth.admin.createUser({
      email,
      password: input.password,
      email_confirm: true,
      user_metadata: { full_name: fullName, role: 'employee', must_change_password: true },
    });
    if (authError || !createdUser?.user) {
      const duplicate = authError?.message?.toLowerCase().includes('already');
      return {
        success: false,
        error: duplicate
          ? 'An account with this email already exists.'
          : safeError(authError, 'Failed to create employee account.'),
      };
    }

    const { data: newProfile, error: profileError } = await adminClient
      .from('profiles')
      .insert({
        id: createdUser.user.id,
        company_id: companyId,
        role: 'employee',
        full_name: fullName,
        email,
        preferred_lang: company.default_lang,
        location_id: locationId,
      })
      .select(PROFILE_COLUMNS)
      .single();

    if (profileError || !newProfile) {
      await adminClient.auth.admin.deleteUser(createdUser.user.id);
      return { success: false, error: safeError(profileError, 'Failed to add employee.') };
    }

    // Race guard: if a concurrent add pushed the company over quota, roll this
    // one back. (A DB constraint/trigger is still the definitive fix.)
    const actualCount = await countEmployees();
    if (actualCount > company.max_employees) {
      await adminClient.from('profiles').delete().eq('id', createdUser.user.id);
      await adminClient.auth.admin.deleteUser(createdUser.user.id);
      return { success: false, error: 'QUOTA_REACHED' };
    }
    // Keep the cached counter in sync with reality (best effort).
    await adminClient
      .from('companies')
      .update({ current_employees_count: actualCount })
      .eq('id', companyId);

    revalidatePath('/dashboard');
    return { success: true, employee: newProfile as Profile };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to add employee.') };
  }
}

export async function decideClaim(input: {
  claimId: string;
  to: ManagerDecision;
  reason?: string | null;
  note?: string | null;
  decisionMs?: number | null;
}): Promise<{ success: boolean; error?: string; from?: ClaimStatus }> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.' };
    if (!isUuid(input?.claimId) || !['matched', 'rejected', 'fraud_flagged'].includes(input?.to)) {
      return { success: false, error: 'Invalid claim update.' };
    }
    const decisionMs =
      typeof input.decisionMs === 'number' && Number.isFinite(input.decisionMs)
        ? Math.min(3_600_000, Math.max(0, Math.round(input.decisionMs)))
        : null;

    const { data: existingClaim, error: fetchError } = await adminClient
      .from('pre_claims')
      .select('id, status')
      .eq('id', input.claimId)
      .eq('company_id', companyId)
      .single();
    if (fetchError || !existingClaim) {
      return { success: false, error: 'Claim not found.' };
    }
    const from = existingClaim.status as ClaimStatus;
    if (from === input.to) return { success: true, from };

    const validation = validateDecision({
      from,
      to: input.to,
      reason: input.reason,
      note: input.note,
    });
    if (!validation.ok) return { success: false, error: validation.error, from };

    if (
      input.to === 'matched' &&
      (from === 'needs_review' || from === 'fraud_flagged') &&
      !permissionsOf(company).can_approve_needs_review
    ) {
      return { success: false, error: 'LOCKED_FEATURE', from };
    }

    const result = await transitionClaim(adminClient, {
      claimId: input.claimId,
      companyId,
      to: input.to,
      actorId: profile.id,
      rewardPerReview: company.reward_per_review,
      reason: validation.storedReason,
      decisionMs,
    });
    if (!result.ok) {
      return {
        success: false,
        error:
          result.error === 'INVALID_TRANSITION'
            ? 'This claim cannot be changed from its current status.'
            : result.error ?? 'Failed to update claim.',
        from: result.from,
      };
    }

    revalidatePath('/dashboard');
    return { success: true, from: result.from };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to update claim.') };
  }
}

export async function updateClaimStatus(
  claimId: string,
  newStatus: Extract<ClaimStatus, 'matched' | 'rejected'>
): Promise<{ success: boolean; error?: string }> {
  return decideClaim({
    claimId,
    to: newStatus,
    reason: newStatus === 'matched' ? 'verified_match' : 'missing_information',
  });
}

export async function resolveSuspiciousReview(input: {
  reviewId: string;
  status: 'resolved' | 'dismissed';
  reason: string;
  note?: string | null;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const { adminClient, profile } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!isUuid(input?.reviewId) || !['resolved', 'dismissed'].includes(input?.status)) {
      return { success: false, error: 'Invalid review resolution.' };
    }
    const validation = validateDecision({
      from: 'fraud_flagged',
      to: 'rejected',
      reason: input.reason,
      note: input.note,
    });
    // validateDecision is used only for the shared reason vocabulary here;
    // a reason is mandatory for closing suspicious-review work.
    if (!input.reason?.trim() || !validation.ok) {
      return { success: false, error: validation.error ?? 'REASON_REQUIRED' };
    }
    const { data, error } = await adminClient.rpc('resolve_suspicious_review', {
      p_review_id: input.reviewId,
      p_company_id: companyId,
      p_actor: profile.id,
      p_status: input.status,
      p_reason: validation.storedReason,
    });
    if (error || !data?.ok) {
      return { success: false, error: data?.error ?? safeError(error, 'Failed to handle review.') };
    }
    revalidatePath('/dashboard');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to handle review.') };
  }
}

export async function updateRewardAmount(
  amount: number
): Promise<{ success: boolean; error?: string }> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.' };

    const value = numInRange(amount, 0, 100_000);
    if (value === null) {
      return { success: false, error: 'Reward amount must be between 0 and 100,000.' };
    }
    if (!permissionsOf(company).can_view_financials || !permissionsOf(company).can_edit_reward_amount) {
      return { success: false, error: 'LOCKED_FEATURE' };
    }

    // Admin client with an explicit company scope: requireProfile already
    // verified the caller, their role, and that the company is active.
    const { data, error } = await adminClient
      .from('companies')
      .update({ reward_per_review: value })
      .eq('id', companyId)
      .select('id');
    if (error || !data?.length) {
      return { success: false, error: safeError(error, 'Failed to update reward amount.') };
    }

    revalidatePath('/dashboard');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to update reward amount.') };
  }
}

export interface RoiPeriodInput {
  preset?: RoiPreset | string;
  from?: string | null;
  to?: string | null;
}

async function fetchOwnerRoi(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adminClient: any,
  company: { id: string; timezone?: string | null; admin_permissions?: unknown },
  input: RoiPeriodInput,
): Promise<{ dashboard: OwnerRoiDashboard; label: string; preset: RoiPreset }> {
  const timeZone = isValidTimezone(company.timezone) ? company.timezone : 'Africa/Cairo';
  const period = resolveRoiPeriod({
    preset: input?.preset, from: input?.from, to: input?.to, timeZone,
  });
  const includeFinancials = permissionsOf(company).can_view_financials;
  const { data, error } = await adminClient.rpc('owner_roi_dashboard', {
    p_company_id: company.id,
    p_from: period.from.toISOString(),
    p_to: period.to.toISOString(),
    p_prev_from: period.previousFrom.toISOString(),
    p_prev_to: period.previousTo.toISOString(),
    p_include_financials: includeFinancials,
  });
  if (error || !data || typeof data !== 'object') {
    throw error ?? new Error('ROI aggregation failed.');
  }
  const dashboard = (includeFinancials ? data : stripFinancials(data)) as OwnerRoiDashboard;
  // Connected means a stored sync token exists, never email alone.
  const { data: tokenRow } = await adminClient
    .from('companies').select('google_refresh_token').eq('id', company.id).maybeSingle();
  const googleConnected = Boolean(tokenRow?.google_refresh_token);
  if (dashboard.google) dashboard.google.connected = googleConnected;
  if (Array.isArray(dashboard.alerts)) {
    dashboard.alerts = dashboard.alerts.filter(
      (alert) => googleConnected || alert.code !== 'google_sync_stale',
    );
    if (!googleConnected && !dashboard.alerts.some((a) => a.code === 'google_not_connected')) {
      dashboard.alerts.unshift({
        code: 'google_not_connected', severity: 'high', count: 1, action: 'google',
      } as OwnerRoiDashboard['alerts'][number]);
    }
    if (googleConnected) {
      dashboard.alerts = dashboard.alerts.filter((a) => a.code !== 'google_not_connected');
    }
  }
  return { dashboard, label: period.label, preset: period.preset };
}

export async function getOwnerRoiDashboard(input: RoiPeriodInput = {}): Promise<{
  success: boolean;
  dashboard?: OwnerRoiDashboard;
  preset?: RoiPreset;
  error?: string;
}> {
  try {
    const { adminClient, company } = await requireProfile(['company_admin']);
    if (!company) return { success: false, error: 'Company not found.' };
    const { dashboard, preset } = await fetchOwnerRoi(adminClient, company, input ?? {});
    return { success: true, dashboard, preset };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load ROI dashboard.') };
  }
}

async function auditDashboard(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adminClient: any, companyId: string, actorId: string,
  action: string, entityType: string, entityId: string | null,
  details: Record<string, unknown> = {},
) {
  try {
    await adminClient.from('audit_logs').insert({
      company_id: companyId, actor_id: actorId, action,
      entity_type: entityType, entity_id: entityId, details,
    });
  } catch { /* audit is best-effort; never block the operation */ }
}

export async function upsertCompanyLocation(input: {
  id?: string | null;
  name: string;
  googleLocationName?: string | null;
  googleReviewUrl?: string | null;
  googlePlaceId?: string | null;
  isActive?: boolean;
}): Promise<{ success: boolean; locationId?: string; error?: string }> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.' };
    const name = cleanStr(input?.name, 160);
    if (!name) return { success: false, error: 'Branch name is required.' };
    const googleLocationName = cleanStr(input.googleLocationName, 255);
    if (input.googleLocationName && (!googleLocationName || /\s/.test(googleLocationName))) {
      return { success: false, error: 'Invalid Google location name.' };
    }
    const row = {
      company_id: companyId,
      name,
      google_location_name: googleLocationName,
      google_review_url: cleanStr(input.googleReviewUrl, 500),
      google_place_id: cleanStr(input.googlePlaceId, 255),
      is_active: input.isActive !== false,
    };
    let locationId: string;
    if (input.id) {
      if (!isUuid(input.id)) return { success: false, error: 'Invalid branch.' };
      const { data, error } = await adminClient
        .from('company_locations').update(row)
        .eq('id', input.id).eq('company_id', companyId)
        .select('id').maybeSingle();
      if (error || !data) return { success: false, error: safeError(error, 'Branch not found.') };
      locationId = data.id;
    } else {
      const { data, error } = await adminClient
        .from('company_locations').insert(row).select('id').single();
      if (error || !data) {
        return {
          success: false,
          error: error?.code === '23505'
            ? 'This Google location is already linked to a branch.'
            : safeError(error, 'Failed to save branch.'),
        };
      }
      locationId = data.id;
    }
    await auditDashboard(adminClient, companyId, profile.id,
      input.id ? 'location.update' : 'location.create', 'company_location', locationId, { name });
    revalidatePath('/dashboard');
    return { success: true, locationId };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to save branch.') };
  }
}

export async function assignEmployeeLocation(input: {
  employeeId: string;
  locationId: string | null;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.' };
    if (!isUuid(input?.employeeId)) return { success: false, error: 'Invalid employee.' };
    const locationId = input.locationId && isUuid(input.locationId) ? input.locationId : null;
    if (input.locationId && !locationId) return { success: false, error: 'Invalid branch.' };
    if (locationId) {
      const { data: location } = await adminClient
        .from('company_locations').select('id')
        .eq('id', locationId).eq('company_id', companyId).maybeSingle();
      if (!location) return { success: false, error: 'Branch not found.' };
    }
    const { data, error } = await adminClient
      .from('profiles').update({ location_id: locationId })
      .eq('id', input.employeeId).eq('company_id', companyId).eq('role', 'employee')
      .select('id').maybeSingle();
    if (error || !data) return { success: false, error: safeError(error, 'Employee not found.') };
    await auditDashboard(adminClient, companyId, profile.id,
      'employee.location.assign', 'profile', input.employeeId, { locationId });
    revalidatePath('/dashboard');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to assign branch.') };
  }
}

export async function updateCurrencyCode(
  currencyCode: string,
): Promise<{ success: boolean; error?: string }> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.' };
    if (!permissionsOf(company).can_view_financials) {
      return { success: false, error: 'LOCKED_FEATURE' };
    }
    const code = typeof currencyCode === 'string' ? currencyCode.trim().toUpperCase() : '';
    if (!isCurrencyCode(code)) return { success: false, error: 'Invalid currency code.' };
    const { data, error } = await adminClient
      .from('companies').update({ currency_code: code })
      .eq('id', companyId).select('id');
    if (error || !data?.length) {
      return { success: false, error: safeError(error, 'Failed to update currency.') };
    }
    await auditDashboard(adminClient, companyId, profile.id,
      'company.currency.update', 'company', companyId, { currencyCode: code });
    revalidatePath('/dashboard');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to update currency.') };
  }
}

/**
 * Payroll Excel for the exact ROI period, from the same RPC rows the
 * dashboard shows — one source of truth, snapshot rewards, former
 * employees included. Requires both export and financial permission.
 */
export async function generatePayrollReport(input: RoiPeriodInput = {}): Promise<{
  success: boolean;
  base64?: string;
  filename?: string;
  error?: string;
}> {
  try {
    const { adminClient, company } = await requireProfile(['company_admin']);
    if (!company) return { success: false, error: 'Company not found.' };
    const permissions = permissionsOf(company);
    if (!permissions.can_export_excel || !permissions.can_view_financials) {
      return { success: false, error: 'LOCKED_FEATURE' };
    }
    const { dashboard, label } = await fetchOwnerRoi(adminClient, company, input ?? {});
    const rows = dashboard.payroll;
    const currency = dashboard.currencyCode ?? 'UNSET';

    const ExcelJS = (await import('exceljs')).default;
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Payroll');
    sheet.columns = [
      { header: 'Employee', key: 'fullName', width: 28 },
      { header: 'Matched Reviews', key: 'matchedCount', width: 18 },
      { header: 'Reward Per Review', key: 'rewardPerReview', width: 20 },
      { header: 'Total Reward', key: 'totalReward', width: 18 },
      { header: 'Currency', key: 'currency', width: 12 },
    ];
    sheet.getRow(1).font = { bold: true };
    rows.forEach((row) => {
      const total = Number(row.totalReward ?? 0);
      sheet.addRow({
        fullName: excelSafe(row.fullName),
        matchedCount: row.matchedCount,
        rewardPerReview: row.matchedCount > 0
          ? Math.round((total / row.matchedCount) * 100) / 100 : 0,
        totalReward: Math.round(total * 100) / 100,
        currency,
      });
    });
    const grandTotal = Math.round(
      rows.reduce((sum, r) => sum + Number(r.totalReward ?? 0), 0) * 100) / 100;
    sheet.addRow({});
    const totalRow = sheet.addRow({
      fullName: 'Grand Total',
      matchedCount: rows.reduce((sum, r) => sum + r.matchedCount, 0),
      totalReward: grandTotal,
      currency,
    });
    totalRow.font = { bold: true };

    const buffer = await workbook.xlsx.writeBuffer();
    const base64 = Buffer.from(buffer).toString('base64');
    const safeCompanyName = company.name.replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');
    return {
      success: true,
      base64,
      filename: `ReviewFox_Payroll_${safeCompanyName || 'Company'}_${label}.xlsx`,
    };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to export payroll.') };
  }
}
