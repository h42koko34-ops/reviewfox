-- ReviewFox security migration (2026-12-20)
-- ============================================================================
-- WARNING: the live Supabase schema was not available when this file was
-- written. This migration is ADDITIVE and idempotent where practical
-- (create-if-not-exists / add-column-if-not-exists / drop-policy-if-exists),
-- but it MUST be reviewed against the real schema (table/column types,
-- existing policies, storage buckets) and first applied to a staging copy
-- before it touches production. See supabase/README.md.
--
-- Secret columns: google_refresh_token / whatsapp_access_token keep their
-- names and hold `enc:v1:` ciphertext produced by lib/security/crypto.ts.
-- webhook_secret (plaintext, legacy) is superseded by webhook_secret_hash
-- (SHA-256 hex); the plaintext column is NOT dropped here so the rollout can
-- be staged — drop it only after every row has a hash and the app no longer
-- reads it (see supabase/README.md).
-- ============================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Core tables (created only if absent; columns added if missing)
-- ---------------------------------------------------------------------------
create table if not exists public.companies (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  status text not null default 'active',
  default_lang text not null default 'ar',
  max_employees integer not null default 10,
  current_employees_count integer not null default 0,
  max_daily_claims_per_employee integer not null default 20,
  reward_per_review numeric not null default 0,
  google_review_url text,
  google_place_id text,
  google_location_name text,
  google_refresh_token text,          -- enc:v1 ciphertext only
  google_connected_email text,
  google_connected_at timestamptz,
  whatsapp_phone_number_id text,
  whatsapp_access_token text,         -- enc:v1 ciphertext only
  webhook_secret text,                -- legacy plaintext; migrate to hash, then drop
  webhook_secret_hash text,
  timezone text not null default 'Africa/Cairo',
  enabled_features jsonb not null default '{}'::jsonb,
  admin_permissions jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
alter table public.companies add column if not exists google_location_name text;
alter table public.companies add column if not exists google_refresh_token text;
alter table public.companies add column if not exists google_connected_email text;
alter table public.companies add column if not exists google_connected_at timestamptz;
alter table public.companies add column if not exists whatsapp_phone_number_id text;
alter table public.companies add column if not exists whatsapp_access_token text;
alter table public.companies add column if not exists webhook_secret text;
alter table public.companies add column if not exists webhook_secret_hash text;
alter table public.companies add column if not exists timezone text not null default 'Africa/Cairo';

create table if not exists public.profiles (
  id uuid primary key,
  company_id uuid references public.companies (id) on delete set null,
  role text not null default 'employee',
  full_name text,
  email text,
  phone text,
  avatar_url text,
  preferred_lang text not null default 'ar',
  employee_promo_code text,
  desk_number text,
  points integer not null default 0,
  fraud_warnings integer not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);
alter table public.profiles add column if not exists phone text;
alter table public.profiles add column if not exists avatar_url text;
alter table public.profiles add column if not exists points integer not null default 0;
alter table public.profiles add column if not exists fraud_warnings integer not null default 0;
alter table public.profiles add column if not exists is_active boolean not null default true;

create table if not exists public.pre_claims (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  employee_id uuid not null references public.profiles (id) on delete cascade,
  expected_client_name text,
  invoice_number text,
  invoice_timestamp timestamptz,
  verification_code text,             -- generated server-side only
  service_notes text,
  voice_transcript text,
  quick_tags jsonb,
  ocr_captured_name text,
  client_phone text,
  client_consent boolean not null default false,
  qr_scanned_at timestamptz,
  client_device_hash text,
  latitude double precision,
  longitude double precision,
  location_zone text,
  status text not null default 'pending',
  matched_at timestamptz,
  decided_by uuid references public.profiles (id) on delete set null,
  decided_at timestamptz,
  reward_amount_snapshot numeric,
  created_at timestamptz not null default now()
);
alter table public.pre_claims add column if not exists client_consent boolean not null default false;
alter table public.pre_claims add column if not exists latitude double precision;
alter table public.pre_claims add column if not exists longitude double precision;
alter table public.pre_claims add column if not exists location_zone text;
alter table public.pre_claims add column if not exists matched_at timestamptz;
alter table public.pre_claims add column if not exists decided_by uuid;
alter table public.pre_claims add column if not exists decided_at timestamptz;
alter table public.pre_claims add column if not exists reward_amount_snapshot numeric;

create table if not exists public.actual_reviews (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  google_review_id text,
  reviewer_name text,
  review_text text,
  rating numeric,
  review_date timestamptz,
  matched_claim_id uuid references public.pre_claims (id) on delete set null,
  ai_confidence numeric,
  ai_reasoning_ar text,
  ai_reasoning_en text,
  is_suspicious boolean not null default false,
  created_at timestamptz not null default now()
);
alter table public.actual_reviews add column if not exists google_review_id text;
alter table public.actual_reviews add column if not exists is_suspicious boolean not null default false;

-- Explicit branch/location rows (replaces branches packed into
-- google_review_url / google_place_id strings; backfill is a manual step).
create table if not exists public.company_locations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  name text not null,
  google_review_url text,
  google_place_id text,
  google_location_name text,
  created_at timestamptz not null default now()
);

-- One point grant per claim, ever. Rejecting a matched claim deletes the
-- grant (and decrements points) inside transition_claim_status.
create table if not exists public.point_grants (
  id uuid primary key default gen_random_uuid(),
  claim_id uuid not null unique references public.pre_claims (id) on delete cascade,
  company_id uuid not null references public.companies (id) on delete cascade,
  employee_id uuid not null references public.profiles (id) on delete cascade,
  reward_amount_snapshot numeric,
  granted_at timestamptz not null default now()
);

create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  company_id uuid references public.companies (id) on delete set null,
  actor_id uuid,
  action text not null,
  entity_type text,
  entity_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- Distributed rate limiting (also used for daily OCR quotas via distinct
-- keys, e.g. 'ocr:<profile_id>:<yyyy-mm-dd>'), so no separate ocr_usage
-- table is needed.
create table if not exists public.rate_limits (
  key text primary key,
  count integer not null default 0,
  window_start timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Value constraints (added only if missing; validate existing rows first —
-- if production data violates a bound, fix the data, do not drop the check)
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'companies_status_check') then
    alter table public.companies add constraint companies_status_check
      check (status in ('active', 'suspended'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'companies_quotas_check') then
    alter table public.companies add constraint companies_quotas_check
      check (max_employees between 0 and 10000
         and current_employees_count >= 0
         and max_daily_claims_per_employee between 0 and 1000
         and reward_per_review between 0 and 100000);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'profiles_role_check') then
    alter table public.profiles add constraint profiles_role_check
      check (role in ('super_admin', 'company_admin', 'employee'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'profiles_points_check') then
    alter table public.profiles add constraint profiles_points_check
      check (points >= 0 and fraud_warnings >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'pre_claims_status_check') then
    alter table public.pre_claims add constraint pre_claims_status_check
      check (status in ('pending', 'matched', 'needs_review', 'rejected', 'fraud_flagged', 'expired'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'pre_claims_geo_check') then
    alter table public.pre_claims add constraint pre_claims_geo_check
      check ((latitude is null or latitude between -90 and 90)
         and (longitude is null or longitude between -180 and 180)
         and (reward_amount_snapshot is null or reward_amount_snapshot >= 0));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'actual_reviews_rating_check') then
    alter table public.actual_reviews add constraint actual_reviews_rating_check
      check ((rating is null or rating between 1 and 5)
         and (ai_confidence is null or ai_confidence between 0 and 1));
  end if;
end $$;

-- Uniqueness that protects matching integrity.
create unique index if not exists profiles_company_promo_uidx
  on public.profiles (company_id, lower(employee_promo_code))
  where employee_promo_code is not null and company_id is not null;
create unique index if not exists profiles_company_desk_uidx
  on public.profiles (company_id, lower(desk_number))
  where desk_number is not null and company_id is not null;
create unique index if not exists actual_reviews_company_google_uidx
  on public.actual_reviews (company_id, google_review_id)
  where google_review_id is not null;
create unique index if not exists pre_claims_company_invoice_uidx
  on public.pre_claims (company_id, invoice_number)
  where invoice_number is not null;
create index if not exists profiles_company_idx on public.profiles (company_id);
create index if not exists pre_claims_company_status_idx on public.pre_claims (company_id, status, created_at desc);
create index if not exists pre_claims_employee_idx on public.pre_claims (employee_id, created_at desc);
create index if not exists actual_reviews_company_date_idx on public.actual_reviews (company_id, review_date desc);
create index if not exists company_locations_company_idx on public.company_locations (company_id);
create index if not exists audit_logs_company_created_idx on public.audit_logs (company_id, created_at desc);

-- ---------------------------------------------------------------------------
-- RLS helpers (security definer so policies do not recurse into profiles RLS)
-- ---------------------------------------------------------------------------
create or replace function public.current_profile_role()
returns text language sql stable security definer set search_path = public as $$
  select role from public.profiles where id = auth.uid()
$$;
create or replace function public.current_company_id()
returns uuid language sql stable security definer set search_path = public as $$
  select company_id from public.profiles where id = auth.uid()
$$;
revoke all on function public.current_profile_role() from public, anon;
revoke all on function public.current_company_id() from public, anon;
grant execute on function public.current_profile_role() to authenticated, service_role;
grant execute on function public.current_company_id() to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Row Level Security: no anon access; a user sees only their own company;
-- super_admin sees all. Writes from the app go through the service role
-- (server actions) after server-side authorization, so authenticated write
-- policies are intentionally minimal.
-- ---------------------------------------------------------------------------
alter table public.companies enable row level security;
alter table public.profiles enable row level security;
alter table public.pre_claims enable row level security;
alter table public.actual_reviews enable row level security;
alter table public.company_locations enable row level security;
alter table public.point_grants enable row level security;
alter table public.audit_logs enable row level security;
alter table public.rate_limits enable row level security;

revoke all on public.companies, public.profiles, public.pre_claims,
  public.actual_reviews, public.company_locations, public.point_grants,
  public.audit_logs, public.rate_limits from anon;

-- Secret columns are never readable by authenticated clients, even for their
-- own company row: revoke table-level select and grant only safe columns.
revoke select on public.companies from authenticated;
grant select (id, name, status, default_lang, max_employees,
  current_employees_count, max_daily_claims_per_employee, reward_per_review,
  google_review_url, google_place_id, google_connected_email,
  google_connected_at, timezone, enabled_features, admin_permissions,
  created_at) on public.companies to authenticated;
-- Explicitly keep secret columns ungranted (defence in depth if a previous
-- grant exists): google_refresh_token, whatsapp_access_token,
-- whatsapp_phone_number_id, webhook_secret, webhook_secret_hash,
-- google_location_name.

drop policy if exists companies_select_own on public.companies;
create policy companies_select_own on public.companies for select to authenticated
  using (public.current_profile_role() = 'super_admin' or id = public.current_company_id());

drop policy if exists profiles_select_company on public.profiles;
create policy profiles_select_company on public.profiles for select to authenticated
  using (public.current_profile_role() = 'super_admin'
      or id = auth.uid()
      or company_id = public.current_company_id());

drop policy if exists pre_claims_select_company on public.pre_claims;
create policy pre_claims_select_company on public.pre_claims for select to authenticated
  using (public.current_profile_role() = 'super_admin'
      or company_id = public.current_company_id());

drop policy if exists actual_reviews_select_company on public.actual_reviews;
create policy actual_reviews_select_company on public.actual_reviews for select to authenticated
  using (public.current_profile_role() = 'super_admin'
      or company_id = public.current_company_id());

drop policy if exists company_locations_select_company on public.company_locations;
create policy company_locations_select_company on public.company_locations for select to authenticated
  using (public.current_profile_role() = 'super_admin'
      or company_id = public.current_company_id());

drop policy if exists point_grants_select_company on public.point_grants;
create policy point_grants_select_company on public.point_grants for select to authenticated
  using (public.current_profile_role() = 'super_admin'
      or company_id = public.current_company_id());

drop policy if exists audit_logs_select_admin on public.audit_logs;
create policy audit_logs_select_admin on public.audit_logs for select to authenticated
  using (public.current_profile_role() = 'super_admin'
      or (public.current_profile_role() = 'company_admin'
          and company_id = public.current_company_id()));

-- rate_limits: no authenticated/anon policies at all (service role only).

-- Storage (avatars bucket): policies cannot be created idempotently without
-- knowing the live bucket config; review and apply manually, e.g. public
-- read, authenticated insert/update only under '<auth.uid()>/...' prefix,
-- with file_size_limit and allowed_mime_types (image/png, image/jpeg,
-- image/webp) set on the bucket. See supabase/README.md.

-- ---------------------------------------------------------------------------
-- RPC: atomic claim transition + points (single source of truth for item 6)
-- ---------------------------------------------------------------------------
create or replace function public.transition_claim_status(
  p_claim_id uuid, p_company_id uuid, p_to text, p_actor uuid default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_claim public.pre_claims%rowtype;
  v_reward numeric;
  v_granted boolean;
begin
  select * into v_claim from public.pre_claims
   where id = p_claim_id and company_id = p_company_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'NOT_FOUND');
  end if;
  if v_claim.status = p_to then
    return jsonb_build_object('ok', true, 'from', v_claim.status);
  end if;
  if not (
    (v_claim.status = 'pending'       and p_to in ('matched','needs_review','rejected','fraud_flagged','expired')) or
    (v_claim.status = 'needs_review'  and p_to in ('matched','rejected','fraud_flagged','expired')) or
    (v_claim.status = 'fraud_flagged' and p_to in ('matched','rejected')) or
    (v_claim.status = 'matched'       and p_to = 'rejected')
  ) then
    return jsonb_build_object('ok', false, 'error', 'INVALID_TRANSITION', 'from', v_claim.status);
  end if;

  if p_to = 'matched' then
    select reward_per_review into v_reward from public.companies where id = p_company_id;
    insert into public.point_grants (claim_id, company_id, employee_id, reward_amount_snapshot)
    values (v_claim.id, p_company_id, v_claim.employee_id, v_reward)
    on conflict (claim_id) do nothing
    returning true into v_granted;
    if coalesce(v_granted, false) then
      update public.profiles set points = points + 1 where id = v_claim.employee_id;
    end if;
    update public.pre_claims set
      status = 'matched',
      matched_at = coalesce(matched_at, now()),
      reward_amount_snapshot = coalesce(reward_amount_snapshot, v_reward),
      decided_by = p_actor, decided_at = now()
     where id = v_claim.id;
  elsif p_to = 'rejected' and v_claim.status = 'matched' then
    delete from public.point_grants where claim_id = v_claim.id
    returning true into v_granted;
    if coalesce(v_granted, false) then
      update public.profiles set points = greatest(0, points - 1) where id = v_claim.employee_id;
    end if;
    update public.pre_claims set status = 'rejected', decided_by = p_actor, decided_at = now()
     where id = v_claim.id;
  else
    if p_to = 'fraud_flagged' then
      update public.profiles set fraud_warnings = fraud_warnings + 1 where id = v_claim.employee_id;
    end if;
    update public.pre_claims set status = p_to, decided_by = p_actor, decided_at = now()
     where id = v_claim.id;
  end if;

  insert into public.audit_logs (company_id, actor_id, action, entity_type, entity_id, details)
  values (p_company_id, p_actor, 'claim_transition', 'pre_claim', v_claim.id,
          jsonb_build_object('from', v_claim.status, 'to', p_to));
  return jsonb_build_object('ok', true, 'from', v_claim.status);
end $$;
revoke all on function public.transition_claim_status(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.transition_claim_status(uuid, uuid, text, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- RPC: atomic fixed-window rate limit. Returns true when allowed.
-- ---------------------------------------------------------------------------
create or replace function public.check_rate_limit(
  p_key text, p_limit integer, p_window_seconds integer
) returns boolean
language plpgsql security definer set search_path = public as $$
declare v_count integer;
begin
  if p_key is null or length(p_key) > 200 or p_limit < 1 or p_window_seconds < 1 then
    return false;
  end if;
  insert into public.rate_limits as rl (key, count, window_start, updated_at)
  values (p_key, 1, now(), now())
  on conflict (key) do update set
    count = case when rl.window_start <= now() - make_interval(secs => p_window_seconds)
                 then 1 else rl.count + 1 end,
    window_start = case when rl.window_start <= now() - make_interval(secs => p_window_seconds)
                        then now() else rl.window_start end,
    updated_at = now()
  returning rl.count into v_count;
  return v_count <= p_limit;
end $$;
revoke all on function public.check_rate_limit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.check_rate_limit(text, integer, integer) to service_role;

-- ---------------------------------------------------------------------------
-- RPC: leaderboard for the caller's own company only (no cross-company data,
-- no emails/phones). Callable by authenticated users.
-- ---------------------------------------------------------------------------
create or replace function public.get_company_leaderboard()
returns table (profile_id uuid, full_name text, points integer, fraud_warnings integer)
language sql stable security definer set search_path = public as $$
  select p.id, p.full_name, p.points, p.fraud_warnings
    from public.profiles p
   where p.company_id = public.current_company_id()
     and p.role = 'employee'
     and p.is_active
   order by p.points desc, p.full_name asc nulls last
   limit 100
$$;
revoke all on function public.get_company_leaderboard() from public, anon;
grant execute on function public.get_company_leaderboard() to authenticated, service_role;
