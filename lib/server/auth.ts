import 'server-only';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import type { AdminPermissions, EnabledFeatures, Profile, UserRole } from '@/lib/types/database';

export const PROFILE_COLUMNS =
  'id, company_id, role, full_name, email, phone, avatar_url, preferred_lang, employee_promo_code, desk_number, location_id, capabilities, branch_scope, points, fraud_warnings, is_active, created_at';
/** Company columns safe to return to any client. Never add secret/token columns here. */
export const SAFE_COMPANY_COLUMNS =
  'id, name, status, default_lang, max_employees, current_employees_count, max_daily_claims_per_employee, reward_per_review, google_review_url, google_place_id, google_connected_email, google_connected_at, google_last_sync_at, google_last_sync_status, google_last_sync_count, google_sync_started_at, onboarding_completed_at, currency_code, ai_replies_enabled, reply_kill_switch, reply_language, reply_tone, reply_signature, reply_contact_channel, reply_daily_limit, reply_monthly_limit, reply_monthly_budget_usd, enabled_features, admin_permissions, timezone, created_at';
export const CLAIM_COLUMNS =
  'id, company_id, employee_id, expected_client_name, invoice_number, invoice_timestamp, service_notes, voice_transcript, quick_tags, ocr_captured_name, location_zone, location_id, status, matched_at, decided_by, decided_at, reward_amount_snapshot, client_submission_id, created_at';
export const REVIEW_COLUMNS =
  'id, company_id, google_review_id, reviewer_name, review_text, rating, review_date, matched_claim_id, candidate_claim_id, location_id, review_queue_status, reviewed_by, reviewed_at, review_reason, ai_confidence, ai_reasoning_ar, ai_reasoning_en, is_suspicious, owner_reply_comment, owner_reply_state, owner_reply_update_time, owner_reply_policy_violation, review_update_time, created_at';

export interface CompanyContext {
  id: string; status: string; enabled_features: EnabledFeatures | null;
  admin_permissions: AdminPermissions | null; max_employees: number;
  current_employees_count: number; max_daily_claims_per_employee: number;
  reward_per_review: number; default_lang: string; name: string; timezone?: string | null;
  google_review_url?: string | null; google_place_id?: string | null;
  currency_code?: string | null; google_connected_email?: string | null;
  google_last_sync_at?: string | null; google_last_sync_status?: string | null;
}

const RESTRICTIVE_FEATURES: EnabledFeatures = {
  quick_tags: false, voice_notes: false, promo_codes: false, ocr_scanner: false,
  qr_gateway: false, whatsapp_link: false, keyword_hooks: false,
};
export const featuresOf = (c: { enabled_features?: unknown }): EnabledFeatures =>
  c.enabled_features && typeof c.enabled_features === 'object'
    ? { ...RESTRICTIVE_FEATURES, ...(c.enabled_features as Partial<EnabledFeatures>) }
    : { ...RESTRICTIVE_FEATURES };
export const permissionsOf = (c: { admin_permissions?: unknown }): AdminPermissions => ({
  can_add_employees: false, can_export_excel: false, can_approve_needs_review: false,
  can_edit_reward_amount: false, can_view_ai_reasoning: false,
  // Preserve pre-permission owner access; explicit false still hides money.
  can_view_financials: true,
  // Preserve owner access; explicit false removes reply management.
  can_manage_replies: true,
  ...(c.admin_permissions && typeof c.admin_permissions === 'object'
    ? (c.admin_permissions as Partial<AdminPermissions>) : {}),
});

/**
 * Server-verified identity (getUser) + profile + company, with role, active
 * user and active company enforced server-side. Throws UNAUTHENTICATED /
 * FORBIDDEN / COMPANY_SUSPENDED / USER_INACTIVE.
 */
export async function requireProfile(roles: UserRole[], opts: { requireActiveCompany?: boolean } = {}) {
  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) throw new Error('UNAUTHENTICATED');
  const adminClient = createAdminClient();
  const { data: profile } = await adminClient
    .from('profiles').select(PROFILE_COLUMNS).eq('id', user.id).single();
  if (!profile || !roles.includes(profile.role)) throw new Error('FORBIDDEN');
  if (profile.is_active === false) throw new Error('USER_INACTIVE');
  let company: CompanyContext | null = null;
  if (profile.company_id) {
    const { data } = await adminClient
      .from('companies')
      .select('id, name, status, enabled_features, admin_permissions, max_employees, current_employees_count, max_daily_claims_per_employee, reward_per_review, default_lang, timezone, google_review_url, google_place_id, currency_code, google_connected_email, google_last_sync_at, google_last_sync_status, retention_days')
      .eq('id', profile.company_id).single();
    company = (data as CompanyContext | null) ?? null;
    if (!company) throw new Error('FORBIDDEN');
    if (opts.requireActiveCompany !== false && profile.role !== 'super_admin' && company.status !== 'active') {
      throw new Error('COMPANY_SUSPENDED');
    }
  } else if (profile.role !== 'super_admin') {
    throw new Error('FORBIDDEN');
  }
  return { supabase, adminClient, user, profile: profile as Profile, company };
}

export function safeError(err: unknown, fallback: string): string {
  if (err instanceof Error) {
    if (['UNAUTHENTICATED', 'FORBIDDEN', 'USER_INACTIVE'].includes(err.message)) return 'Unauthorized access.';
    if (err.message === 'COMPANY_SUSPENDED') return 'Your company account has been suspended.';
    if (err.message === 'LOCKED_FEATURE') return 'LOCKED_FEATURE';
  }
  console.error('[ReviewFox]', err);
  return fallback;
}
