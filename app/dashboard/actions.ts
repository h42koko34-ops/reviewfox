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
  ManagerQueueCounts,
  ManagerQueueItem,
  ManagerQueueMetrics,
  PayrollRow,
} from '@/lib/types/dashboard';
import {
  priorityReason,
  queuePriority,
  riskSignals,
  stripSensitiveQueuePayload,
  validateDecision,
  type ManagerDecision,
} from '@/lib/manager/review-queue';

const PAGE_SIZE = 1000;
const MAX_PAYROLL_CLAIMS = 200_000;

function clampPage(limit: unknown, offset: unknown, defaultLimit: number, maxLimit: number) {
  const safeLimit =
    typeof limit === 'number' && Number.isInteger(limit) && limit > 0
      ? Math.min(limit, maxLimit)
      : defaultLimit;
  const safeOffset =
    typeof offset === 'number' && Number.isInteger(offset) && offset >= 0 ? offset : 0;
  return { limit: safeLimit, offset: safeOffset };
}

/** Offset of `timeZone` from UTC (ms) at the given instant. */
function timeZoneOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** UTC instant of local midnight on (year, monthIndex, 1) in `timeZone`. */
function zonedMonthStartUtc(year: number, monthIndex: number, timeZone: string): Date {
  const guess = Date.UTC(year, monthIndex, 1);
  let start = guess - timeZoneOffsetMs(new Date(guess), timeZone);
  // Re-check once so DST transitions near midnight settle on the right offset.
  start = guess - timeZoneOffsetMs(new Date(start), timeZone);
  return new Date(start);
}

function currentMonthBounds(timeZone: string): { start: Date; end: Date; label: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date());
  const year = Number(parts.find((p) => p.type === 'year')?.value);
  const month = Number(parts.find((p) => p.type === 'month')?.value); // 1-12
  return {
    start: zonedMonthStartUtc(year, month - 1, timeZone),
    end: zonedMonthStartUtc(year, month, timeZone),
    label: `${year}-${String(month).padStart(2, '0')}`,
  };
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

    return {
      success: true,
      company: company as Company,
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
    if (!permissionsOf(company).can_edit_reward_amount) {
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

export async function generatePayrollReport(): Promise<{
  success: boolean;
  base64?: string;
  filename?: string;
  error?: string;
}> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.' };
    if (!permissionsOf(company).can_export_excel) {
      return { success: false, error: 'LOCKED_FEATURE' };
    }

    const timeZone = isValidTimezone(company.timezone) ? company.timezone : 'Africa/Cairo';
    const { start, end, label } = currentMonthBounds(timeZone);
    const currentReward = Number(company.reward_per_review) || 0;

    // All employees, fully paginated.
    const employees: { id: string; full_name: string | null }[] = [];
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await adminClient
        .from('profiles')
        .select('id, full_name')
        .eq('company_id', companyId)
        .eq('role', 'employee')
        .order('full_name', { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error) return { success: false, error: safeError(error, 'Failed to export payroll.') };
      employees.push(...(data ?? []));
      if (!data || data.length < PAGE_SIZE) break;
    }

    // Matched claims for the company-local month, keyed on when the reward
    // was granted (matched_at), falling back to created_at for legacy rows
    // matched before matched_at existed. Fully paginated; exceeding the cap
    // is an explicit error, never a silent truncation.
    type PayrollClaim = {
      employee_id: string;
      reward_amount_snapshot: number | null;
    };
    const claims: PayrollClaim[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fetchClaimPages = async (applyDateFilter: (q: any) => any) => {
      for (let from = 0; ; from += PAGE_SIZE) {
        const query = applyDateFilter(
          adminClient
            .from('pre_claims')
            .select('employee_id, reward_amount_snapshot')
            .eq('company_id', companyId)
            .eq('status', 'matched')
        );
        const { data, error } = await query
          .order('created_at', { ascending: true })
          .range(from, from + PAGE_SIZE - 1);
        if (error) throw error;
        claims.push(...(data ?? []));
        if (claims.length > MAX_PAYROLL_CLAIMS) {
          throw new Error('PAYROLL_TOO_LARGE');
        }
        if (!data || data.length < PAGE_SIZE) break;
      }
    };
    await fetchClaimPages((q) =>
      q.gte('matched_at', start.toISOString()).lt('matched_at', end.toISOString())
    );
    await fetchClaimPages((q) =>
      q
        .is('matched_at', null)
        .gte('created_at', start.toISOString())
        .lt('created_at', end.toISOString())
    );

    const totals = new Map<string, { count: number; total: number }>();
    for (const claim of claims) {
      const entry = totals.get(claim.employee_id) ?? { count: 0, total: 0 };
      entry.count += 1;
      // Snapshot taken when the reward was granted; current rate only as a
      // fallback for legacy rows without a snapshot.
      entry.total +=
        typeof claim.reward_amount_snapshot === 'number'
          ? claim.reward_amount_snapshot
          : currentReward;
      totals.set(claim.employee_id, entry);
    }

    const rows: PayrollRow[] = employees.map((e) => {
      const entry = totals.get(e.id) ?? { count: 0, total: 0 };
      return {
        employeeId: e.id,
        fullName: excelSafe(e.full_name ?? '—'),
        matchedCount: entry.count,
        totalReward: Math.round(entry.total * 100) / 100,
      };
    });
    // Claims belonging to employees whose profile no longer exists still
    // count toward what the company owes; surface them instead of dropping.
    const knownIds = new Set(employees.map((e) => e.id));
    for (const [employeeId, entry] of totals) {
      if (!knownIds.has(employeeId)) {
        rows.push({
          employeeId,
          fullName: 'Former employee',
          matchedCount: entry.count,
          totalReward: Math.round(entry.total * 100) / 100,
        });
      }
    }

    const ExcelJS = (await import('exceljs')).default;
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Payroll');

    sheet.columns = [
      { header: 'Employee', key: 'fullName', width: 28 },
      { header: 'Matched Reviews', key: 'matchedCount', width: 18 },
      { header: 'Reward Per Review', key: 'rewardPerReview', width: 20 },
      { header: 'Total Reward', key: 'totalReward', width: 18 },
    ];
    sheet.getRow(1).font = { bold: true };

    rows.forEach((row) => {
      sheet.addRow({
        fullName: row.fullName,
        matchedCount: row.matchedCount,
        // Effective per-review rate actually paid this month (snapshots may
        // differ if the rate changed mid-month).
        rewardPerReview:
          row.matchedCount > 0
            ? Math.round((row.totalReward / row.matchedCount) * 100) / 100
            : currentReward,
        totalReward: row.totalReward,
      });
    });

    const grandTotal = Math.round(rows.reduce((sum, r) => sum + r.totalReward, 0) * 100) / 100;
    sheet.addRow({});
    const totalRow = sheet.addRow({ fullName: 'Grand Total', totalReward: grandTotal });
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
    if (err instanceof Error && err.message === 'PAYROLL_TOO_LARGE') {
      return {
        success: false,
        error: 'Payroll for this month is too large to export at once. Contact ReviewFox support.',
      };
    }
    return { success: false, error: safeError(err, 'Failed to export payroll.') };
  }
}
