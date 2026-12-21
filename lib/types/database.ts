// File: lib/types/database.ts
export type UserRole = 'super_admin' | 'company_admin' | 'employee';
export type CompanyStatus = 'active' | 'suspended';
export type LangCode = 'ar' | 'en';
export type ClaimStatus =
  | 'pending'
  | 'matched'
  | 'needs_review'
  | 'rejected'
  | 'fraud_flagged'
  | 'expired';

export interface EnabledFeatures {
  quick_tags: boolean;
  voice_notes: boolean;
  promo_codes: boolean;
  ocr_scanner: boolean;
  qr_gateway: boolean;
  whatsapp_link: boolean;
  keyword_hooks: boolean;
}

export interface AdminPermissions {
  can_add_employees: boolean;
  can_export_excel: boolean;
  can_approve_needs_review: boolean;
  can_edit_reward_amount: boolean;
  can_view_ai_reasoning: boolean;
  can_view_financials: boolean;
  can_manage_replies: boolean;
}

export interface Company {
  id: string;
  name: string;
  status: CompanyStatus;
  default_lang: LangCode;
  max_employees: number;
  current_employees_count: number;
  max_daily_claims_per_employee: number;
  reward_per_review: number;
  google_connected_email?: string | null;
  google_connected?: boolean;
  google_connected_at?: string | null;
  google_last_sync_at?: string | null;
  google_last_sync_status?: 'ok' | 'error' | 'partial' | null;
  google_last_sync_count?: number | null;
  google_sync_started_at?: string | null;
  onboarding_completed_at?: string | null;
  employee_weekly_goal?: number;
  inactivity_alert_days?: number;
  alert_quiet_start?: number;
  alert_quiet_end?: number;
  critical_alerts_bypass_quiet?: boolean;
  currency_code?: string | null;
  ai_replies_enabled?: boolean;
  reply_kill_switch?: boolean;
  reply_language?: string;
  reply_tone?: string;
  reply_signature?: string | null;
  reply_contact_channel?: string | null;
  reply_daily_limit?: number;
  reply_monthly_limit?: number;
  reply_monthly_budget_usd?: number;
  timezone?: string | null;
  google_review_url: string | null;
  google_place_id: string | null;
  enabled_features: EnabledFeatures;
  admin_permissions: AdminPermissions;
  created_at: string;
}

export interface Profile {
  id: string;
  company_id: string | null;
  role: UserRole;
  full_name: string;
  email: string;
  phone?: string | null;
  avatar_url?: string | null;
  preferred_lang: LangCode;
  employee_promo_code: string | null;
  desk_number: string | null;
  location_id?: string | null;
  capabilities?: unknown;
  branch_scope?: string[] | null;
  points: number;
  fraud_warnings: number;
  is_active: boolean;
  created_at: string;
}

export interface PreClaim {
  id: string;
  company_id: string;
  employee_id: string;
  expected_client_name: string;
  invoice_number: string;
  invoice_timestamp: string | null;
  verification_code: string | null;
  service_notes: string | null;
  voice_transcript: string | null;
  quick_tags: Record<string, unknown> | null;
  ocr_captured_name: string | null;
  client_phone: string | null;
  client_consent?: boolean;
  qr_scanned_at: string | null;
  client_device_hash: string | null;
  latitude?: number | null;
  longitude?: number | null;
  location_zone?: string | null;
  location_id?: string | null;
  status: ClaimStatus;
  matched_at?: string | null;
  decided_by?: string | null;
  decided_at?: string | null;
  reward_amount_snapshot?: number | null;
  client_submission_id?: string | null;
  created_at: string;
}

export interface ActualReview {
  id: string;
  company_id: string;
  google_review_id?: string | null;
  reviewer_name: string | null;
  review_text: string | null;
  rating: number | null;
  review_date: string | null;
  matched_claim_id: string | null;
  candidate_claim_id?: string | null;
  location_id?: string | null;
  review_queue_status?: 'open' | 'resolved' | 'dismissed';
  reviewed_by?: string | null;
  reviewed_at?: string | null;
  review_reason?: string | null;
  /** Integer percentage, 0..100 (production schema; never 0..1). */
  ai_confidence: number | null;
  content_hash?: string | null;
  ai_reasoning_ar: string | null;
  ai_reasoning_en: string | null;
  is_suspicious: boolean;
  owner_reply_comment?: string | null;
  owner_reply_state?: 'PENDING' | 'APPROVED' | 'REJECTED' | null;
  owner_reply_update_time?: string | null;
  owner_reply_policy_violation?: string | null;
  review_update_time?: string | null;
  created_at: string;
}

export interface Database {
  public: {
    Tables: {
      companies: {
        Row: Company;
        Insert: Partial<Company>;
        Update: Partial<Company>;
      };
      profiles: {
        Row: Profile;
        Insert: Partial<Profile>;
        Update: Partial<Profile>;
      };
      pre_claims: {
        Row: PreClaim;
        Insert: Partial<PreClaim>;
        Update: Partial<PreClaim>;
      };
      actual_reviews: {
        Row: ActualReview;
        Insert: Partial<ActualReview>;
        Update: Partial<ActualReview>;
      };
    };
  };
}