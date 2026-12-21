// File: app/super-admin/actions.ts
'use server';

import { revalidatePath } from 'next/cache';
import {
  PROFILE_COLUMNS,
  SAFE_COMPANY_COLUMNS,
  requireProfile,
  safeError,
} from '@/lib/server/auth';
import { generateSecret, hashSecret } from '@/lib/security/crypto';
import {
  cleanGoogleUrl,
  cleanStr,
  intInRange,
  isEmail,
  isUuid,
  isValidPassword,
  numInRange,
  optStr,
  parseFeatures,
  parsePermissions,
} from '@/lib/security/validation';
import { isCurrencyCode, resolveRoiPeriod } from '@/lib/owner/roi';
import type { OwnerRoiPlatform } from '@/lib/types/dashboard';
import type {
  AdminPermissions,
  Company,
  CompanyStatus,
  EnabledFeatures,
  LangCode,
  Profile,
} from '@/lib/types/database';

const PLACE_ID_PATTERN = /^[A-Za-z0-9_-]{10,255}$/;
const PAGE_SIZE = 1000;

async function assertSuperAdmin() {
  return requireProfile(['super_admin'], { requireActiveCompany: false });
}

/** Best-effort audit trail; silently no-ops until the audit_logs migration lands. */
async function auditLog(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adminClient: any,
  actorId: string,
  action: string,
  entityType: string,
  entityId: string | null,
  metadata: Record<string, unknown> = {}
) {
  try {
    await adminClient.from('audit_logs').insert({
      actor_id: actorId,
      action,
      entity_type: entityType,
      entity_id: entityId,
      metadata,
    });
  } catch {
    // audit_logs may not exist yet — never block the operation on logging.
  }
}

function cleanPlaceId(value: unknown): string | null | undefined {
  const cleaned = optStr(value, 255);
  if (cleaned === null || cleaned === undefined) return cleaned;
  return PLACE_ID_PATTERN.test(cleaned) ? cleaned : undefined;
}

function isMissingColumnError(error: { code?: string; message?: string } | null, column: string) {
  if (!error) return false;
  return (
    error.code === '42703' ||
    error.code === 'PGRST204' ||
    (typeof error.message === 'string' && error.message.includes(column))
  );
}

/** Actual employee headcount for a company (quota source of truth). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function countEmployees(adminClient: any, companyId: string): Promise<number> {
  const { count, error } = await adminClient
    .from('profiles')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('role', 'employee');
  if (error) throw error;
  return count ?? 0;
}

export async function createCompanyWithAdmin(input: {
  companyName: string;
  googleReviewUrl?: string | null;
  googlePlaceId?: string | null;
  defaultLang: LangCode;
  maxEmployees: number;
  maxDailyClaims: number;
  adminFullName: string;
  adminEmail: string;
  adminPassword: string;
  currencyCode?: string | null;
}): Promise<{ success: boolean; company?: Company; webhookSecretOnce?: string; error?: string }> {
  try {
    const { adminClient, profile } = await assertSuperAdmin();
    if (!input || typeof input !== 'object') {
      return { success: false, error: 'Invalid company data.' };
    }

    const companyName = cleanStr(input.companyName, 160);
    const googleReviewUrl = cleanGoogleUrl(input.googleReviewUrl);
    const googlePlaceId = cleanPlaceId(input.googlePlaceId);
    const maxEmployees = intInRange(input.maxEmployees, 1, 10_000);
    const maxDailyClaims = intInRange(input.maxDailyClaims, 1, 500);
    const adminFullName = cleanStr(input.adminFullName, 120);
    const adminEmail =
      typeof input.adminEmail === 'string' ? input.adminEmail.trim().toLowerCase() : '';

    if (!companyName) return { success: false, error: 'Company name is required.' };
    if (googleReviewUrl === undefined) return { success: false, error: 'Invalid Google review URL.' };
    if (googlePlaceId === undefined) return { success: false, error: 'Invalid Google place ID.' };
    const currencyCode = input.currencyCode ? String(input.currencyCode).trim().toUpperCase() : null;
    if (currencyCode !== null && !isCurrencyCode(currencyCode)) {
      return { success: false, error: 'Invalid currency code.' };
    }
    if (input.defaultLang !== 'ar' && input.defaultLang !== 'en') {
      return { success: false, error: 'Invalid default language.' };
    }
    if (maxEmployees === null) return { success: false, error: 'Max employees must be between 1 and 10,000.' };
    if (maxDailyClaims === null) return { success: false, error: 'Max daily claims must be between 1 and 500.' };
    if (!adminFullName || !isEmail(adminEmail)) {
      return { success: false, error: 'Please provide a valid admin name and email address.' };
    }
    if (!isValidPassword(input.adminPassword)) {
      return { success: false, error: 'Admin password must be between 10 and 128 characters.' };
    }

    // Only the hash is stored; the plaintext secret is returned exactly once
    // (webhookSecretOnce) and never appears inside the company object.
    const webhookSecret = generateSecret();
    const baseCompany = {
      name: companyName,
      google_review_url: googleReviewUrl,
      google_place_id: googlePlaceId,
      default_lang: input.defaultLang,
      max_employees: maxEmployees,
      max_daily_claims_per_employee: maxDailyClaims,
      currency_code: currencyCode,
    };

    let insertResult = await adminClient
      .from('companies')
      .insert({ ...baseCompany, webhook_secret_hash: hashSecret(webhookSecret) })
      .select(SAFE_COMPANY_COLUMNS)
      .single();
    if (insertResult.error && isMissingColumnError(insertResult.error, 'webhook_secret_hash')) {
      // Pre-migration fallback: legacy plaintext column until the hash column lands.
      insertResult = await adminClient
        .from('companies')
        .insert({ ...baseCompany, webhook_secret: webhookSecret })
        .select(SAFE_COMPANY_COLUMNS)
        .single();
    }
    const { data: company, error: companyError } = insertResult;
    if (companyError || !company) {
      return { success: false, error: safeError(companyError, 'Failed to create company.') };
    }

    const { data: createdUser, error: authError } = await adminClient.auth.admin.createUser({
      email: adminEmail,
      password: input.adminPassword,
      email_confirm: true,
      user_metadata: { full_name: adminFullName, role: 'company_admin', must_change_password: true },
    });
    if (authError || !createdUser?.user) {
      await adminClient.from('companies').delete().eq('id', company.id);
      const duplicate = authError?.message?.toLowerCase().includes('already');
      return {
        success: false,
        error: duplicate
          ? 'An account with this email already exists.'
          : safeError(authError, 'Failed to create company admin account.'),
      };
    }

    const { error: profileError } = await adminClient.from('profiles').insert({
      id: createdUser.user.id,
      company_id: company.id,
      role: 'company_admin',
      full_name: adminFullName,
      email: adminEmail,
      preferred_lang: input.defaultLang,
    });
    if (profileError) {
      await adminClient.auth.admin.deleteUser(createdUser.user.id);
      await adminClient.from('companies').delete().eq('id', company.id);
      return { success: false, error: safeError(profileError, 'Failed to create company.') };
    }

    await auditLog(adminClient, profile.id, 'company.create', 'company', company.id, {
      name: companyName,
    });
    revalidatePath('/super-admin');
    return { success: true, company: company as Company, webhookSecretOnce: webhookSecret };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to create company.') };
  }
}

export async function updateCompanyReviewConfig(
  companyId: string,
  config: {
    googleReviewUrl: string | null;
    googlePlaceId: string | null;
    regenerateWebhookSecret?: boolean;
  }
): Promise<{ success: boolean; company?: Company; webhookSecretOnce?: string; error?: string }> {
  try {
    const { adminClient, profile } = await assertSuperAdmin();
    if (!isUuid(companyId) || !config || typeof config !== 'object') {
      return { success: false, error: 'Invalid review config.' };
    }
    const googleReviewUrl = cleanGoogleUrl(config.googleReviewUrl);
    const googlePlaceId = cleanPlaceId(config.googlePlaceId);
    if (googleReviewUrl === undefined) return { success: false, error: 'Invalid Google review URL.' };
    if (googlePlaceId === undefined) return { success: false, error: 'Invalid Google place ID.' };
    if (
      config.regenerateWebhookSecret !== undefined &&
      typeof config.regenerateWebhookSecret !== 'boolean'
    ) {
      return { success: false, error: 'Invalid review config.' };
    }

    const updatePayload: Record<string, unknown> = {
      google_review_url: googleReviewUrl,
      google_place_id: googlePlaceId,
    };
    let webhookSecretOnce: string | undefined;
    if (config.regenerateWebhookSecret) {
      webhookSecretOnce = generateSecret();
      updatePayload.webhook_secret_hash = hashSecret(webhookSecretOnce);
    }

    let updateResult = await adminClient
      .from('companies')
      .update(updatePayload)
      .eq('id', companyId)
      .select(SAFE_COMPANY_COLUMNS)
      .single();
    if (
      updateResult.error &&
      webhookSecretOnce &&
      isMissingColumnError(updateResult.error, 'webhook_secret_hash')
    ) {
      const rest = { ...updatePayload };
      delete rest.webhook_secret_hash;
      updateResult = await adminClient
        .from('companies')
        .update({ ...rest, webhook_secret: webhookSecretOnce })
        .eq('id', companyId)
        .select(SAFE_COMPANY_COLUMNS)
        .single();
    }

    const { data, error } = updateResult;
    if (error || !data) {
      return { success: false, error: safeError(error, 'Failed to update review config.') };
    }
    await auditLog(adminClient, profile.id, 'company.review_config.update', 'company', companyId, {
      regenerated_webhook_secret: !!webhookSecretOnce,
    });
    revalidatePath('/super-admin');
    return { success: true, company: data as Company, webhookSecretOnce };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to update review config.') };
  }
}

export async function updateEnabledFeatures(companyId: string, features: EnabledFeatures) {
  try {
    const { adminClient, profile } = await assertSuperAdmin();
    const parsed = parseFeatures(features);
    if (!isUuid(companyId) || !parsed) {
      return { success: false, error: 'Invalid features.' };
    }
    const { data, error } = await adminClient
      .from('companies')
      .update({ enabled_features: parsed })
      .eq('id', companyId)
      .select('id');
    if (error || !data?.length) {
      return { success: false, error: safeError(error, 'Failed to update features.') };
    }
    await auditLog(adminClient, profile.id, 'company.features.update', 'company', companyId, {
      features: parsed,
    });
    revalidatePath('/super-admin');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to update features.') };
  }
}

export async function updateAdminPermissions(companyId: string, permissions: AdminPermissions) {
  try {
    const { adminClient, profile } = await assertSuperAdmin();
    const parsed = parsePermissions(permissions);
    if (!isUuid(companyId) || !parsed) {
      return { success: false, error: 'Invalid permissions.' };
    }
    const { data, error } = await adminClient
      .from('companies')
      .update({ admin_permissions: parsed })
      .eq('id', companyId)
      .select('id');
    if (error || !data?.length) {
      return { success: false, error: safeError(error, 'Failed to update permissions.') };
    }
    await auditLog(adminClient, profile.id, 'company.permissions.update', 'company', companyId, {
      permissions: parsed,
    });
    revalidatePath('/super-admin');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to update permissions.') };
  }
}

export async function updateCompanyQuotas(
  companyId: string,
  quotas: { maxEmployees: number; maxDailyClaims: number }
) {
  try {
    const { adminClient, profile } = await assertSuperAdmin();
    const maxEmployees = intInRange(quotas?.maxEmployees, 1, 10_000);
    const maxDailyClaims = intInRange(quotas?.maxDailyClaims, 1, 500);
    if (!isUuid(companyId) || maxEmployees === null || maxDailyClaims === null) {
      return {
        success: false,
        error: 'Quotas must be: max employees 1–10,000, max daily claims 1–500.',
      };
    }
    if ((await countEmployees(adminClient, companyId)) > maxEmployees) {
      return {
        success: false,
        error: 'Max employees cannot be lower than the current employee count.',
      };
    }
    const { data, error } = await adminClient
      .from('companies')
      .update({
        max_employees: maxEmployees,
        max_daily_claims_per_employee: maxDailyClaims,
      })
      .eq('id', companyId)
      .select('id');
    if (error || !data?.length) {
      return { success: false, error: safeError(error, 'Failed to update quotas.') };
    }
    await auditLog(adminClient, profile.id, 'company.quotas.update', 'company', companyId, {
      maxEmployees,
      maxDailyClaims,
    });
    revalidatePath('/super-admin');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to update quotas.') };
  }
}

export async function setCompanyStatus(companyId: string, status: CompanyStatus) {
  try {
    const { adminClient, profile } = await assertSuperAdmin();
    if (!isUuid(companyId) || (status !== 'active' && status !== 'suspended')) {
      return { success: false, error: 'Invalid company status.' };
    }
    const { data, error } = await adminClient
      .from('companies')
      .update({ status })
      .eq('id', companyId)
      .select('id');
    if (error || !data?.length) {
      return { success: false, error: safeError(error, 'Failed to update company status.') };
    }
    await auditLog(adminClient, profile.id, 'company.status.update', 'company', companyId, {
      status,
    });
    revalidatePath('/super-admin');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to update company status.') };
  }
}

export async function getCompanyEmployees(
  companyId: string
): Promise<{ success: boolean; employees?: Profile[]; error?: string }> {
  try {
    const { adminClient } = await assertSuperAdmin();
    if (!isUuid(companyId)) return { success: false, error: 'Invalid company.' };

    const employees: Profile[] = [];
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await adminClient
        .from('profiles')
        .select(PROFILE_COLUMNS)
        .eq('company_id', companyId)
        .eq('role', 'employee')
        .order('created_at', { ascending: false })
        .range(from, from + PAGE_SIZE - 1);
      if (error) return { success: false, error: safeError(error, 'Failed to load employees.') };
      employees.push(...((data ?? []) as Profile[]));
      if (!data || data.length < PAGE_SIZE) break;
    }
    return { success: true, employees };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load employees.') };
  }
}

export async function addEmployeeToCompany(input: {
  companyId: string;
  fullName: string;
  email: string;
  password: string;
}): Promise<{ success: boolean; employee?: Profile; error?: string }> {
  try {
    const { adminClient, profile } = await assertSuperAdmin();
    if (!input || typeof input !== 'object' || !isUuid(input.companyId)) {
      return { success: false, error: 'Invalid employee data.' };
    }
    const fullName = cleanStr(input.fullName, 120);
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
    if (!fullName || !isEmail(email)) {
      return { success: false, error: 'Please provide a valid name and email address.' };
    }
    if (!isValidPassword(input.password)) {
      return { success: false, error: 'Password must be between 10 and 128 characters.' };
    }

    const { data: company, error: companyError } = await adminClient
      .from('companies')
      .select('id, status, default_lang, max_employees')
      .eq('id', input.companyId)
      .single();
    if (companyError || !company) return { success: false, error: 'Company not found.' };
    if (company.status !== 'active') {
      return { success: false, error: 'Company is suspended; reactivate it before adding employees.' };
    }
    if ((await countEmployees(adminClient, input.companyId)) >= company.max_employees) {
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
        company_id: input.companyId,
        role: 'employee',
        full_name: fullName,
        email,
        preferred_lang: company.default_lang ?? 'ar',
      })
      .select(PROFILE_COLUMNS)
      .single();
    if (profileError || !newProfile) {
      await adminClient.auth.admin.deleteUser(createdUser.user.id);
      return { success: false, error: safeError(profileError, 'Failed to add employee.') };
    }

    // Race guard, mirroring the dashboard add-employee flow.
    const actualCount = await countEmployees(adminClient, input.companyId);
    if (actualCount > company.max_employees) {
      await adminClient.from('profiles').delete().eq('id', createdUser.user.id);
      await adminClient.auth.admin.deleteUser(createdUser.user.id);
      return { success: false, error: 'QUOTA_REACHED' };
    }
    await adminClient
      .from('companies')
      .update({ current_employees_count: actualCount })
      .eq('id', input.companyId);

    await auditLog(adminClient, profile.id, 'company.employee.add', 'profile', createdUser.user.id, {
      companyId: input.companyId,
    });
    revalidatePath('/super-admin');
    return { success: true, employee: newProfile as Profile };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to add employee.') };
  }
}

export async function setEmployeeActiveStatus(profileId: string, isActive: boolean) {
  try {
    const { adminClient, profile } = await assertSuperAdmin();
    if (!isUuid(profileId) || typeof isActive !== 'boolean') {
      return { success: false, error: 'Invalid employee status update.' };
    }

    const { data: target, error: targetError } = await adminClient
      .from('profiles')
      .select('id, role, company_id, is_active')
      .eq('id', profileId)
      .single();
    if (targetError || !target) return { success: false, error: 'Profile not found.' };

    if (!isActive) {
      if (target.role === 'super_admin') {
        return { success: false, error: 'Super admin accounts cannot be deactivated here.' };
      }
      if (target.role === 'company_admin' && target.company_id) {
        const { count } = await adminClient
          .from('profiles')
          .select('id', { count: 'exact', head: true })
          .eq('role', 'company_admin')
          .eq('company_id', target.company_id)
          .eq('is_active', true);
        if ((count ?? 0) <= 1) {
          return { success: false, error: 'Cannot deactivate the last active company admin.' };
        }
      }
    }

    const { data, error } = await adminClient
      .from('profiles')
      .update({ is_active: isActive })
      .eq('id', profileId)
      .select('id');
    if (error || !data?.length) {
      return { success: false, error: safeError(error, 'Failed to update employee status.') };
    }
    await auditLog(adminClient, profile.id, 'profile.active_status.update', 'profile', profileId, {
      isActive,
    });
    revalidatePath('/super-admin');
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to update employee status.') };
  }
}

export async function updateCompanyDetails(
  companyId: string,
  input: {
    name: string;
    defaultLang: LangCode;
    rewardPerReview: number;
    maxEmployees: number;
    maxDailyClaims: number;
    googleReviewUrl?: string | null;
    googlePlaceId?: string | null;
    currencyCode?: string | null;
  }
): Promise<{ success: boolean; company?: Company; error?: string }> {
  try {
    const { adminClient, profile } = await assertSuperAdmin();
    if (!isUuid(companyId) || !input || typeof input !== 'object') {
      return { success: false, error: 'Invalid company details.' };
    }
    const name = cleanStr(input.name, 160);
    const rewardPerReview = numInRange(input.rewardPerReview, 0, 100_000);
    const maxEmployees = intInRange(input.maxEmployees, 1, 10_000);
    const maxDailyClaims = intInRange(input.maxDailyClaims, 1, 500);
    const googleReviewUrl = cleanGoogleUrl(input.googleReviewUrl);
    const googlePlaceId = cleanPlaceId(input.googlePlaceId);

    if (!name) return { success: false, error: 'Company name is required.' };
    if (input.defaultLang !== 'ar' && input.defaultLang !== 'en') {
      return { success: false, error: 'Invalid default language.' };
    }
    if (rewardPerReview === null) {
      return { success: false, error: 'Reward per review must be between 0 and 100,000.' };
    }
    if (maxEmployees === null || maxDailyClaims === null) {
      return {
        success: false,
        error: 'Quotas must be: max employees 1–10,000, max daily claims 1–500.',
      };
    }
    if (googleReviewUrl === undefined) return { success: false, error: 'Invalid Google review URL.' };
    if (googlePlaceId === undefined) return { success: false, error: 'Invalid Google place ID.' };
    const currencyCode = input.currencyCode ? String(input.currencyCode).trim().toUpperCase() : null;
    if (currencyCode !== null && !isCurrencyCode(currencyCode)) {
      return { success: false, error: 'Invalid currency code.' };
    }
    if ((await countEmployees(adminClient, companyId)) > maxEmployees) {
      return {
        success: false,
        error: 'Max employees cannot be lower than the current employee count.',
      };
    }

    const { data, error } = await adminClient
      .from('companies')
      .update({
        name,
        default_lang: input.defaultLang,
        reward_per_review: rewardPerReview,
        max_employees: maxEmployees,
        max_daily_claims_per_employee: maxDailyClaims,
        google_review_url: googleReviewUrl,
        google_place_id: googlePlaceId,
        currency_code: currencyCode,
      })
      .eq('id', companyId)
      .select(SAFE_COMPANY_COLUMNS)
      .single();
    if (error || !data) {
      return { success: false, error: safeError(error, 'Failed to update company details.') };
    }
    await auditLog(adminClient, profile.id, 'company.details.update', 'company', companyId, {});
    revalidatePath('/super-admin');
    return { success: true, company: data as Company };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to update company details.') };
  }
}


/** Platform totals for a period; rewards stay grouped by currency. */
export async function getOwnerRoiPlatform(input: {
  preset?: string; from?: string | null; to?: string | null;
} = {}): Promise<{ success: boolean; platform?: OwnerRoiPlatform; error?: string }> {
  try {
    const { adminClient } = await assertSuperAdmin();
    const period = resolveRoiPeriod({
      preset: input?.preset ?? '30d', from: input?.from, to: input?.to,
      timeZone: 'Africa/Cairo',
    });
    const { data, error } = await adminClient.rpc('owner_roi_platform', {
      p_from: period.from.toISOString(),
      p_to: period.to.toISOString(),
    });
    if (error || !data) {
      return { success: false, error: safeError(error, 'Failed to load platform totals.') };
    }
    const platform = data as OwnerRoiPlatform;
    const inactiveIds = (platform.inactiveCompanies ?? []).map((c) => c.companyId);
    if (inactiveIds.length) {
      const { data: tokenRows } = await adminClient
        .from('companies').select('id, google_refresh_token').in('id', inactiveIds);
      const connectedIds = new Set(
        (tokenRows ?? []).filter((r: { google_refresh_token?: string | null }) => r.google_refresh_token).map((r: { id: string }) => r.id),
      );
      platform.inactiveCompanies = platform.inactiveCompanies.map((c) => ({
        ...c, googleConnected: connectedIds.has(c.companyId),
      }));
    }
    return { success: true, platform };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load platform totals.') };
  }
}
