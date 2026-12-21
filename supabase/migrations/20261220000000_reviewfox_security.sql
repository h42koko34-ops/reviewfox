-- ReviewFox schema compatibility + security migration (2026-12-20)
-- ============================================================================
-- Target states:
--   1. Empty Supabase staging: creates the production-compatible baseline
--      (enums, four core tables, defaults, FKs, checks and indexes), then the
--      approved security tables/functions/RLS/storage policies.
--   2. Existing production: additive/idempotent where practical. It does not
--      delete business data. It intentionally replaces ALL existing RLS
--      policies and user triggers on the four core tables with the reviewed
--      set below, because production policies allowed employees to read
--      company secrets and the legacy reward trigger would double-award
--      points/warnings alongside transition_claim_status().
--
-- Production facts encoded here (read-only inspection, 2026-12-20):
--   * claim_status/company_status/lang_code/user_role enums.
--   * profiles.employee_promo_code (not employee_code), full_name/email NN.
--   * actual_reviews.rating and ai_confidence are INTEGER 1..5 / 0..100.
--   * actual_reviews.content_hash has a partial unique index per company.
--   * get_company_leaderboard() returned jsonb in production; this migration
--     drops and recreates it as a table-returning RPC matching the app code.
--
-- Secret columns keep their names. google_refresh_token and
-- whatsapp_access_token must contain enc:v1 ciphertext after rollout;
-- webhook_secret is legacy plaintext superseded by webhook_secret_hash and
-- is not dropped here. See supabase/README.md for rotation/manual steps.
-- ============================================================================

begin;

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Enums (production-compatible)
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_type where typname = 'claim_status' and typnamespace = 'public'::regnamespace) then
    create type public.claim_status as enum
      ('pending', 'matched', 'needs_review', 'rejected', 'fraud_flagged', 'expired');
  end if;
  if not exists (select 1 from pg_type where typname = 'company_status' and typnamespace = 'public'::regnamespace) then
    create type public.company_status as enum ('active', 'suspended');
  end if;
  if not exists (select 1 from pg_type where typname = 'lang_code' and typnamespace = 'public'::regnamespace) then
    create type public.lang_code as enum ('ar', 'en');
  end if;
  if not exists (select 1 from pg_type where typname = 'user_role' and typnamespace = 'public'::regnamespace) then
    create type public.user_role as enum ('super_admin', 'company_admin', 'employee');
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Core tables: baseline for empty staging; no-op where production has them.
-- Defaults below match production where known. New columns are the approved
-- security/sync additions.
-- ---------------------------------------------------------------------------
create table if not exists public.companies (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  status public.company_status not null default 'active',
  default_lang public.lang_code not null default 'en',
  max_employees integer not null default 10,
  current_employees_count integer not null default 0,
  max_daily_claims_per_employee integer not null default 20,
  reward_per_review numeric not null default 0,
  google_review_url text,
  google_place_id text,
  google_location_name text,
  google_refresh_token text,
  google_connected_email text,
  google_connected_at timestamptz,
  whatsapp_phone_number_id text,
  whatsapp_access_token text,
  webhook_secret text,
  webhook_secret_hash text,
  timezone text not null default 'Africa/Cairo',
  enabled_features jsonb not null default
    '{"quick_tags":false,"voice_notes":false,"promo_codes":false,"ocr_scanner":false,"qr_gateway":false,"whatsapp_link":false,"keyword_hooks":false}'::jsonb,
  admin_permissions jsonb not null default
    '{"can_add_employees":true,"can_export_excel":false,"can_approve_needs_review":false,"can_edit_reward_amount":true,"can_view_ai_reasoning":true}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  company_id uuid references public.companies (id) on delete cascade,
  role public.user_role not null default 'employee',
  full_name text not null,
  email text not null unique,
  phone text,
  avatar_url text,
  preferred_lang public.lang_code not null default 'en',
  employee_promo_code text,
  desk_number text,
  points integer not null default 0,
  fraud_warnings integer not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  constraint chk_profile_role_company check (
    (role = 'super_admin' and company_id is null)
    or (role in ('company_admin', 'employee') and company_id is not null)
  )
);

create table if not exists public.pre_claims (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  employee_id uuid not null references public.profiles (id) on delete cascade,
  expected_client_name text not null,
  invoice_number text not null,
  invoice_timestamp timestamptz,
  verification_code text,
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
  status public.claim_status not null default 'pending',
  matched_at timestamptz,
  decided_by uuid references public.profiles (id) on delete set null,
  decided_at timestamptz,
  reward_amount_snapshot numeric,
  created_at timestamptz not null default now(),
  unique (company_id, invoice_number)
);

create table if not exists public.actual_reviews (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  google_review_id text,
  reviewer_name text,
  review_text text,
  rating integer check (rating is null or rating between 1 and 5),
  review_date timestamptz,
  matched_claim_id uuid references public.pre_claims (id) on delete set null,
  ai_confidence integer check (ai_confidence is null or ai_confidence between 0 and 100),
  ai_reasoning_ar text,
  ai_reasoning_en text,
  is_suspicious boolean not null default false,
  content_hash text,
  created_at timestamptz not null default now()
);

-- Add every column the app/migration expects when production predates it.
alter table public.companies
  add column if not exists google_location_name text,
  add column if not exists google_refresh_token text,
  add column if not exists google_connected_email text,
  add column if not exists google_connected_at timestamptz,
  add column if not exists whatsapp_phone_number_id text,
  add column if not exists whatsapp_access_token text,
  add column if not exists webhook_secret text,
  add column if not exists webhook_secret_hash text,
  add column if not exists timezone text not null default 'Africa/Cairo';

alter table public.profiles
  add column if not exists phone text,
  add column if not exists avatar_url text,
  add column if not exists employee_promo_code text,
  add column if not exists desk_number text,
  add column if not exists points integer not null default 0,
  add column if not exists fraud_warnings integer not null default 0,
  add column if not exists is_active boolean not null default true;

alter table public.pre_claims
  add column if not exists verification_code text,
  add column if not exists service_notes text,
  add column if not exists voice_transcript text,
  add column if not exists quick_tags jsonb,
  add column if not exists ocr_captured_name text,
  add column if not exists client_phone text,
  add column if not exists client_consent boolean not null default false,
  add column if not exists qr_scanned_at timestamptz,
  add column if not exists client_device_hash text,
  add column if not exists latitude double precision,
  add column if not exists longitude double precision,
  add column if not exists location_zone text,
  add column if not exists matched_at timestamptz,
  add column if not exists decided_by uuid references public.profiles (id) on delete set null,
  add column if not exists decided_at timestamptz,
  add column if not exists reward_amount_snapshot numeric;

alter table public.actual_reviews
  add column if not exists google_review_id text,
  add column if not exists ai_reasoning_ar text,
  add column if not exists ai_reasoning_en text,
  add column if not exists is_suspicious boolean not null default false,
  add column if not exists content_hash text;

-- Production defaults for future inserts (does not rewrite existing rows).
alter table public.companies
  alter column status set default 'active',
  alter column default_lang set default 'en',
  alter column enabled_features set default
    '{"quick_tags":false,"voice_notes":false,"promo_codes":false,"ocr_scanner":false,"qr_gateway":false,"whatsapp_link":false,"keyword_hooks":false}'::jsonb,
  alter column admin_permissions set default
    '{"can_add_employees":true,"can_export_excel":false,"can_approve_needs_review":false,"can_edit_reward_amount":true,"can_view_ai_reasoning":true}'::jsonb;
alter table public.profiles
  alter column role set default 'employee',
  alter column preferred_lang set default 'en';
alter table public.pre_claims alter column status set default 'pending';

-- Fail loudly rather than silently converting a differently-scaled schema.
-- Staging baseline and inspected production both satisfy these types.
do $$
declare
  v_type text;
begin
  select udt_name into v_type from information_schema.columns
   where table_schema = 'public' and table_name = 'actual_reviews'
     and column_name = 'ai_confidence';
  if v_type is distinct from 'int4' then
    raise exception 'actual_reviews.ai_confidence must be integer 0..100, found %; convert manually before applying', v_type;
  end if;
  select udt_name into v_type from information_schema.columns
   where table_schema = 'public' and table_name = 'actual_reviews'
     and column_name = 'rating';
  if v_type is distinct from 'int4' then
    raise exception 'actual_reviews.rating must be integer 1..5, found %; convert manually before applying', v_type;
  end if;
  select udt_name into v_type from information_schema.columns
   where table_schema = 'public' and table_name = 'pre_claims'
     and column_name = 'status';
  if v_type is distinct from 'claim_status' then
    raise exception 'pre_claims.status must be claim_status enum, found %', v_type;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Approved new tables. point_grants/fraud_warning_grants are the idempotent
-- ledgers; profiles.points/fraud_warnings are maintained counters.
-- ---------------------------------------------------------------------------
create table if not exists public.company_locations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  name text not null,
  google_review_url text,
  google_place_id text,
  google_location_name text,
  created_at timestamptz not null default now()
);

create table if not exists public.point_grants (
  id uuid primary key default gen_random_uuid(),
  claim_id uuid not null unique references public.pre_claims (id) on delete cascade,
  company_id uuid not null references public.companies (id) on delete cascade,
  employee_id uuid not null references public.profiles (id) on delete cascade,
  reward_amount_snapshot numeric,
  granted_at timestamptz not null default now()
);

create table if not exists public.fraud_warning_grants (
  id uuid primary key default gen_random_uuid(),
  claim_id uuid not null unique references public.pre_claims (id) on delete cascade,
  company_id uuid not null references public.companies (id) on delete cascade,
  employee_id uuid not null references public.profiles (id) on delete cascade,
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

create table if not exists public.rate_limits (
  key text primary key,
  count integer not null default 0,
  window_start timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Constraints: NOT VALID avoids failing production on legacy rows while still
-- enforcing all new/updated rows. Validate manually after data cleanup.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'companies_quotas_check' and conrelid = 'public.companies'::regclass) then
    alter table public.companies add constraint companies_quotas_check
      check (max_employees between 0 and 10000
         and current_employees_count >= 0
         and max_daily_claims_per_employee between 0 and 1000
         and reward_per_review between 0 and 100000) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'chk_profile_role_company' and conrelid = 'public.profiles'::regclass) then
    alter table public.profiles add constraint chk_profile_role_company
      check ((role = 'super_admin' and company_id is null)
          or (role in ('company_admin', 'employee') and company_id is not null)) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'profiles_points_check' and conrelid = 'public.profiles'::regclass) then
    alter table public.profiles add constraint profiles_points_check
      check (points >= 0 and fraud_warnings >= 0) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'pre_claims_geo_check' and conrelid = 'public.pre_claims'::regclass) then
    alter table public.pre_claims add constraint pre_claims_geo_check
      check ((latitude is null or latitude between -90 and 90)
         and (longitude is null or longitude between -180 and 180)
         and (reward_amount_snapshot is null or reward_amount_snapshot >= 0)) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'actual_reviews_rating_check' and conrelid = 'public.actual_reviews'::regclass) then
    alter table public.actual_reviews add constraint actual_reviews_rating_check
      check (rating is null or rating between 1 and 5) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'actual_reviews_ai_confidence_check' and conrelid = 'public.actual_reviews'::regclass) then
    alter table public.actual_reviews add constraint actual_reviews_ai_confidence_check
      check (ai_confidence is null or ai_confidence between 0 and 100) not valid;
  end if;
end $$;

-- Unique indexes. Preflight production for duplicate promo/desk/google ids:
-- index creation intentionally fails if duplicates exist; fix data, do not
-- weaken matching integrity. Empty staging always passes.
create unique index if not exists profiles_company_promo_uidx
  on public.profiles (company_id, lower(btrim(employee_promo_code)))
  where employee_promo_code is not null and btrim(employee_promo_code) <> '' and company_id is not null;
create unique index if not exists profiles_company_desk_uidx
  on public.profiles (company_id, lower(btrim(desk_number)))
  where desk_number is not null and btrim(desk_number) <> '' and company_id is not null;
create unique index if not exists actual_reviews_company_google_uidx
  on public.actual_reviews (company_id, google_review_id)
  where google_review_id is not null;
create unique index if not exists actual_reviews_company_content_hash_uidx
  on public.actual_reviews (company_id, content_hash)
  where content_hash is not null;
create unique index if not exists pre_claims_company_invoice_uidx
  on public.pre_claims (company_id, invoice_number);
create index if not exists profiles_company_idx on public.profiles (company_id);
create index if not exists pre_claims_company_status_idx
  on public.pre_claims (company_id, status, created_at desc);
create index if not exists pre_claims_employee_created_idx
  on public.pre_claims (employee_id, created_at desc);
create index if not exists actual_reviews_company_date_idx
  on public.actual_reviews (company_id, review_date desc);
create index if not exists company_locations_company_idx
  on public.company_locations (company_id);
create index if not exists audit_logs_company_created_idx
  on public.audit_logs (company_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Replace legacy policies/triggers on core tables. This is deliberate:
-- production companies policies exposed secrets to employees, and legacy
-- triggers (especially reward_employee_on_match) would duplicate the new
-- atomic RPC. Reviewed replacements are created below in this transaction.
-- ---------------------------------------------------------------------------
do $$
declare r record;
begin
  for r in
    select schemaname, tablename, policyname
      from pg_policies
     where schemaname = 'public'
       and tablename in ('companies','profiles','pre_claims','actual_reviews',
                         'company_locations','point_grants','fraud_warning_grants',
                         'audit_logs','rate_limits')
  loop
    execute format('drop policy if exists %I on %I.%I', r.policyname, r.schemaname, r.tablename);
  end loop;

  for r in
    select n.nspname as schemaname, c.relname as tablename, t.tgname
      from pg_trigger t
      join pg_class c on c.oid = t.tgrelid
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relname in ('companies','profiles','pre_claims','actual_reviews')
       and not t.tgisinternal
  loop
    execute format('drop trigger if exists %I on %I.%I', r.tgname, r.schemaname, r.tablename);
  end loop;
end $$;

-- Backfill ledgers for claims already rewarded/warned by the legacy trigger,
-- WITHOUT changing counters. This makes a later matched->rejected transition
-- decrement exactly once. Historical fraud warnings on claims that later left
-- fraud_flagged cannot be reconstructed (no audit log) and are not guessed.
insert into public.point_grants
  (claim_id, company_id, employee_id, reward_amount_snapshot, granted_at)
select pc.id, pc.company_id, pc.employee_id,
       coalesce(pc.reward_amount_snapshot, c.reward_per_review),
       coalesce(pc.matched_at, pc.created_at)
  from public.pre_claims pc
  join public.companies c on c.id = pc.company_id
 where pc.status = 'matched'
on conflict (claim_id) do nothing;

insert into public.fraud_warning_grants
  (claim_id, company_id, employee_id, granted_at)
select pc.id, pc.company_id, pc.employee_id, coalesce(pc.decided_at, pc.created_at)
  from public.pre_claims pc
 where pc.status = 'fraud_flagged'
on conflict (claim_id) do nothing;

update public.companies c
   set current_employees_count = (
     select count(*)::integer from public.profiles p
      where p.company_id = c.id and p.role = 'employee'
   );

-- ---------------------------------------------------------------------------
-- Helpers. Keep production current_role()/is_super_admin() if they already
-- exist (their exact return types were not changed); create compatible ones
-- on empty staging. current_profile_role() is the app's text helper.
-- ---------------------------------------------------------------------------
create or replace function public.current_company_id()
returns uuid language sql stable security definer set search_path = public as $$
  select company_id from public.profiles where id = auth.uid()
$$;

create or replace function public.current_profile_role()
returns text language sql stable security definer set search_path = public as $$
  select role::text from public.profiles where id = auth.uid()
$$;

do $$
begin
  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname = 'current_role' and p.pronargs = 0
  ) then
    execute $fn$
      create function public.current_role()
      returns public.user_role language sql stable security definer set search_path = public as $body$
        select role from public.profiles where id = auth.uid()
      $body$
    $fn$;
  end if;
  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname = 'is_super_admin' and p.pronargs = 0
  ) then
    execute $fn$
      create function public.is_super_admin()
      returns boolean language sql stable security definer set search_path = public as $body$
        select coalesce((select role = 'super_admin' from public.profiles where id = auth.uid()), false)
      $body$
    $fn$;
  end if;
end $$;

create or replace function public.company_timezone(p_company_id uuid)
returns text language sql stable security definer set search_path = public as $$
  select coalesce(nullif(btrim(timezone), ''), 'Africa/Cairo')
    from public.companies where id = p_company_id
$$;

-- ---------------------------------------------------------------------------
-- Trigger functions: counters/limits/field protection/content hash/status
-- guard. Status changes are allowed only inside transition_claim_status(),
-- which sets a transaction-local flag. This blocks direct status updates by
-- authenticated users and by service-role app code that bypasses the RPC.
-- ---------------------------------------------------------------------------
create or replace function public.guard_pre_claim_status()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'pending'
       and coalesce(current_setting('reviewfox.claim_transition', true), '') <> 'on' then
      raise exception 'New claims must start pending; use transition_claim_status()'
        using errcode = '42501';
    end if;
    return new;
  end if;
  if new.status is distinct from old.status
     and coalesce(current_setting('reviewfox.claim_transition', true), '') <> 'on' then
    raise exception 'Claim status may only change via transition_claim_status()'
      using errcode = '42501';
  end if;
  return new;
end $$;

create or replace function public.adjust_points_on_claim_delete()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_granted boolean;
begin
  delete from public.point_grants where claim_id = old.id returning true into v_granted;
  if coalesce(v_granted, false) then
    update public.profiles
       set points = greatest(0, points - 1)
     where id = old.employee_id;
  end if;
  return old;
end $$;

create or replace function public.enforce_employee_limit()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_max integer;
  v_count integer;
begin
  if new.role <> 'employee' or new.company_id is null then
    return new;
  end if;
  if tg_op = 'UPDATE'
     and old.role = 'employee'
     and old.company_id = new.company_id then
    return new;
  end if;
  select max_employees into v_max
    from public.companies where id = new.company_id for update;
  if not found then
    raise exception 'Company not found' using errcode = '23503';
  end if;
  select count(*) into v_count
    from public.profiles
   where company_id = new.company_id and role = 'employee' and id <> new.id;
  if v_count >= v_max then
    raise exception 'Employee limit reached' using errcode = '23514';
  end if;
  return new;
end $$;

create or replace function public.sync_company_employee_count()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_company uuid;
begin
  for v_company in
    select distinct company_id from (
      select case when tg_op <> 'INSERT' then old.company_id end as company_id
      union all
      select case when tg_op <> 'DELETE' then new.company_id end
    ) s where company_id is not null
  loop
    update public.companies c
       set current_employees_count = (
         select count(*)::integer from public.profiles p
          where p.company_id = v_company and p.role = 'employee'
       )
     where c.id = v_company;
  end loop;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end $$;

create or replace function public.enforce_daily_claim_limit()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_max integer;
  v_tz text;
  v_count integer;
begin
  -- Serialize submissions for one employee so concurrent inserts cannot race.
  perform 1 from public.profiles where id = new.employee_id for update;
  select max_daily_claims_per_employee,
         coalesce(nullif(btrim(timezone), ''), 'Africa/Cairo')
    into v_max, v_tz
    from public.companies where id = new.company_id;
  if not found then
    raise exception 'Company not found' using errcode = '23503';
  end if;
  begin
    perform now() at time zone v_tz;
  exception when others then
    v_tz := 'Africa/Cairo';
  end;
  select count(*) into v_count
    from public.pre_claims
   where company_id = new.company_id
     and employee_id = new.employee_id
     and (created_at at time zone v_tz)::date = (now() at time zone v_tz)::date;
  if v_count >= v_max then
    raise exception 'Daily claim limit reached' using errcode = '23514';
  end if;
  return new;
end $$;

create or replace function public.set_actual_review_content_hash()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.content_hash is null then
    new.content_hash := encode(sha256(convert_to(
      lower(btrim(coalesce(new.reviewer_name, ''))) || '|' ||
      lower(btrim(coalesce(new.review_text, ''))) || '|' ||
      coalesce(new.review_date::text, '') || '|' ||
      coalesce(new.rating::text, ''),
      'UTF8')), 'hex');
  end if;
  return new;
end $$;

create or replace function public.protect_company_fields()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and not public.is_super_admin() then
    if new.id is distinct from old.id
       or new.status is distinct from old.status
       or new.max_employees is distinct from old.max_employees
       or new.current_employees_count is distinct from old.current_employees_count
       or new.max_daily_claims_per_employee is distinct from old.max_daily_claims_per_employee
       or new.enabled_features is distinct from old.enabled_features
       or new.admin_permissions is distinct from old.admin_permissions
       or new.google_refresh_token is distinct from old.google_refresh_token
       or new.whatsapp_access_token is distinct from old.whatsapp_access_token
       or new.webhook_secret is distinct from old.webhook_secret
       or new.webhook_secret_hash is distinct from old.webhook_secret_hash then
      raise exception 'Protected company fields may only change via server actions'
        using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

create or replace function public.protect_profile_fields()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and not public.is_super_admin() then
    if new.id is distinct from old.id
       or new.company_id is distinct from old.company_id
       or new.role is distinct from old.role
       or new.email is distinct from old.email
       or new.employee_promo_code is distinct from old.employee_promo_code
       or new.desk_number is distinct from old.desk_number
       or new.points is distinct from old.points
       or new.fraud_warnings is distinct from old.fraud_warnings
       or new.is_active is distinct from old.is_active then
      raise exception 'Protected profile fields may only change via server actions'
        using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

create trigger trg_guard_pre_claim_status_insert
  before insert on public.pre_claims
  for each row execute function public.guard_pre_claim_status();
create trigger trg_guard_pre_claim_status_update
  before update of status on public.pre_claims
  for each row execute function public.guard_pre_claim_status();
create trigger trg_adjust_points_on_claim_delete
  before delete on public.pre_claims
  for each row execute function public.adjust_points_on_claim_delete();
create trigger trg_enforce_daily_claim_limit
  before insert on public.pre_claims
  for each row execute function public.enforce_daily_claim_limit();
create trigger trg_enforce_employee_limit
  before insert or update of role, company_id on public.profiles
  for each row execute function public.enforce_employee_limit();
create trigger trg_sync_company_employee_count
  after insert or delete or update of role, company_id on public.profiles
  for each row execute function public.sync_company_employee_count();
create trigger trg_protect_company_fields
  before update on public.companies
  for each row execute function public.protect_company_fields();
create trigger trg_protect_profile_fields
  before update on public.profiles
  for each row execute function public.protect_profile_fields();
create trigger trg_set_actual_review_content_hash
  before insert on public.actual_reviews
  for each row execute function public.set_actual_review_content_hash();

-- ---------------------------------------------------------------------------
-- RPC: single atomic source of truth for claim transitions, points and
-- fraud warnings. Legacy reward trigger was dropped above; direct status
-- updates are blocked by trg_guard_pre_claim_status_*.
-- ---------------------------------------------------------------------------
create or replace function public.transition_claim_status(
  p_claim_id uuid, p_company_id uuid, p_to text, p_actor uuid default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_claim public.pre_claims%rowtype;
  v_from text;
  v_reward numeric;
  v_granted boolean;
  v_actor_role public.user_role;
  v_actor_company uuid;
  v_can_approve boolean;
begin
  if p_to not in ('pending','matched','needs_review','rejected','fraud_flagged','expired') then
    return jsonb_build_object('ok', false, 'error', 'INVALID_TRANSITION');
  end if;

  select * into v_claim from public.pre_claims
   where id = p_claim_id and company_id = p_company_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'NOT_FOUND');
  end if;
  v_from := v_claim.status::text;
  if v_from = p_to then
    return jsonb_build_object('ok', true, 'from', v_from);
  end if;
  if not (
    (v_from = 'pending'       and p_to in ('matched','needs_review','rejected','fraud_flagged','expired')) or
    (v_from = 'needs_review'  and p_to in ('matched','rejected','fraud_flagged','expired')) or
    (v_from = 'fraud_flagged' and p_to in ('matched','rejected')) or
    (v_from = 'matched'       and p_to = 'rejected')
  ) then
    return jsonb_build_object('ok', false, 'error', 'INVALID_TRANSITION', 'from', v_from);
  end if;

  -- A named actor must be super_admin or this company's admin. Null actor is
  -- reserved for trusted server automation (cron/webhook via service role).
  if p_actor is not null then
    select role, company_id into v_actor_role, v_actor_company
      from public.profiles where id = p_actor;
    if not found
       or not (v_actor_role = 'super_admin'
               or (v_actor_role = 'company_admin' and v_actor_company = p_company_id)) then
      return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'from', v_from);
    end if;
    if p_to = 'matched' and v_from in ('needs_review', 'fraud_flagged')
       and v_actor_role = 'company_admin' then
      select coalesce((admin_permissions->>'can_approve_needs_review')::boolean, false)
        into v_can_approve
        from public.companies where id = p_company_id;
      if not coalesce(v_can_approve, false) then
        return jsonb_build_object('ok', false, 'error', 'LOCKED_FEATURE', 'from', v_from);
      end if;
    end if;
  end if;

  perform set_config('reviewfox.claim_transition', 'on', true);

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
      status = 'matched'::public.claim_status,
      matched_at = coalesce(matched_at, now()),
      reward_amount_snapshot = coalesce(reward_amount_snapshot, v_reward),
      decided_by = p_actor, decided_at = now()
     where id = v_claim.id;
  elsif p_to = 'rejected' and v_from = 'matched' then
    delete from public.point_grants where claim_id = v_claim.id
    returning true into v_granted;
    if coalesce(v_granted, false) then
      update public.profiles set points = greatest(0, points - 1) where id = v_claim.employee_id;
    end if;
    update public.pre_claims set
      status = 'rejected'::public.claim_status,
      decided_by = p_actor, decided_at = now()
     where id = v_claim.id;
  else
    if p_to = 'fraud_flagged' then
      insert into public.fraud_warning_grants (claim_id, company_id, employee_id)
      values (v_claim.id, p_company_id, v_claim.employee_id)
      on conflict (claim_id) do nothing
      returning true into v_granted;
      if coalesce(v_granted, false) then
        update public.profiles set fraud_warnings = fraud_warnings + 1
         where id = v_claim.employee_id;
      end if;
    end if;
    update public.pre_claims set
      status = p_to::public.claim_status,
      decided_by = p_actor, decided_at = now()
     where id = v_claim.id;
  end if;

  -- Close the guard bypass immediately after the status update. Without
  -- this, the transaction-local flag would remain on for later statements
  -- in the same transaction and could allow a direct status update.
  perform set_config('reviewfox.claim_transition', 'off', true);

  insert into public.audit_logs (company_id, actor_id, action, entity_type, entity_id, details)
  values (p_company_id, p_actor, 'claim_transition', 'pre_claim', v_claim.id,
          jsonb_build_object('from', v_from, 'to', p_to));
  return jsonb_build_object('ok', true, 'from', v_from);
end $$;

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

-- Production returned jsonb; app code consumes table rows. Drop first because
-- PostgreSQL cannot change a function's return type with CREATE OR REPLACE.
drop function if exists public.get_company_leaderboard();
create function public.get_company_leaderboard()
returns table (profile_id uuid, full_name text, points integer, fraud_warnings integer)
language sql stable security definer set search_path = public as $$
  select p.id, p.full_name, p.points, p.fraud_warnings
    from public.profiles p
   where p.company_id = public.current_company_id()
     and p.role = 'employee'
     and p.is_active
   order by p.points desc, p.full_name asc
   limit 100
$$;

-- Company-timezone daily count (production version used DB timezone).
drop function if exists public.get_my_today_claims_count();
create function public.get_my_today_claims_count()
returns integer
language plpgsql stable security definer set search_path = public as $$
declare
  v_company uuid;
  v_tz text;
  v_count integer;
begin
  select company_id into v_company from public.profiles where id = auth.uid();
  if v_company is null then
    return 0;
  end if;
  v_tz := coalesce(public.company_timezone(v_company), 'Africa/Cairo');
  begin
    perform now() at time zone v_tz;
  exception when others then
    v_tz := 'Africa/Cairo';
  end;
  select count(*)::integer into v_count
    from public.pre_claims
   where company_id = v_company
     and employee_id = auth.uid()
     and (created_at at time zone v_tz)::date = (now() at time zone v_tz)::date;
  return coalesce(v_count, 0);
end $$;

-- ---------------------------------------------------------------------------
-- RLS + grants. Authenticated clients get SELECT only, on safe columns, with
-- row policies scoped to authenticated. All writes go through server actions
-- / service role after application authorization. Anon gets nothing.
-- service_role gets explicit least-privilege table grants because tables
-- created by postgres on an empty staging project do not reliably inherit
-- usable grants for it. RLS does not substitute for table privileges.
-- ---------------------------------------------------------------------------
alter table public.companies enable row level security;
alter table public.profiles enable row level security;
alter table public.pre_claims enable row level security;
alter table public.actual_reviews enable row level security;
alter table public.company_locations enable row level security;
alter table public.point_grants enable row level security;
alter table public.fraud_warning_grants enable row level security;
alter table public.audit_logs enable row level security;
alter table public.rate_limits enable row level security;

revoke all on public.companies, public.profiles, public.pre_claims,
  public.actual_reviews, public.company_locations, public.point_grants,
  public.fraud_warning_grants, public.audit_logs, public.rate_limits
  from public, anon, authenticated;

-- Reset any broad/default service_role privileges, then grant only what the
-- server-side admin client and documented maintenance flows use. The
-- SECURITY DEFINER RPCs/triggers perform grant-ledger and rate-limit writes
-- as their owner, so service_role does not need direct writes there.
revoke all on public.companies, public.profiles, public.pre_claims,
  public.actual_reviews, public.company_locations, public.point_grants,
  public.fraud_warning_grants, public.audit_logs, public.rate_limits
  from service_role;
grant usage on schema public to service_role;

-- Full CRUD used by authorized server actions / account lifecycle.
grant select, insert, update, delete
  on public.companies, public.profiles, public.pre_claims
  to service_role;
-- Google sync/webhook/matching insert and update reviews; app never deletes.
grant select, insert, update on public.actual_reviews to service_role;
-- Branch lookup only in current app code.
grant select on public.company_locations to service_role;
-- Ledgers are written/deleted only by transition RPC/delete trigger.
grant select on public.point_grants, public.fraud_warning_grants
  to service_role;
-- Audit trail is append-only for the app.
grant select, insert on public.audit_logs to service_role;
-- Rate-limit writes happen only inside check_rate_limit().
grant select on public.rate_limits to service_role;

-- No sequences exist in the current schema (UUID/text keys), but grant any
-- sequence owned by a column of the nine tables so a future serial/identity
-- column does not break service-role inserts. This is idempotent and does
-- not grant sequences belonging to unrelated tables.
do $$
declare r record;
begin
  for r in
    select distinct seq_ns.nspname as sequence_schema,
           seq.relname as sequence_name
      from pg_class seq
      join pg_namespace seq_ns on seq_ns.oid = seq.relnamespace
      join pg_depend dep
        on dep.classid = 'pg_class'::regclass
       and dep.objid = seq.oid
       and dep.deptype in ('a', 'i')
      join pg_class tbl on tbl.oid = dep.refobjid
      join pg_namespace tbl_ns on tbl_ns.oid = tbl.relnamespace
     where seq.relkind = 'S'
       and tbl_ns.nspname = 'public'
       and tbl.relname in (
         'companies', 'profiles', 'pre_claims', 'actual_reviews',
         'company_locations', 'point_grants', 'fraud_warning_grants',
         'audit_logs', 'rate_limits'
       )
  loop
    execute format(
      'revoke all on sequence %I.%I from public, anon, authenticated',
      r.sequence_schema, r.sequence_name
    );
    execute format(
      'grant usage, select, update on sequence %I.%I to service_role',
      r.sequence_schema, r.sequence_name
    );
  end loop;
end $$;

grant select (id, name, status, default_lang, max_employees,
  current_employees_count, max_daily_claims_per_employee, reward_per_review,
  google_review_url, google_place_id, google_connected_email,
  google_connected_at, timezone, enabled_features, admin_permissions,
  created_at) on public.companies to authenticated;
-- Never grant: google_refresh_token, whatsapp_access_token,
-- whatsapp_phone_number_id, webhook_secret, webhook_secret_hash,
-- google_location_name.

grant select (id, company_id, role, full_name, email, phone, avatar_url,
  preferred_lang, employee_promo_code, desk_number, points, fraud_warnings,
  is_active, created_at) on public.profiles to authenticated;

grant select (id, company_id, employee_id, expected_client_name,
  invoice_number, invoice_timestamp, service_notes, voice_transcript,
  quick_tags, ocr_captured_name, location_zone, status, matched_at,
  decided_by, decided_at, reward_amount_snapshot, created_at)
  on public.pre_claims to authenticated;
-- Never grant client_phone, client_consent, qr_scanned_at,
-- client_device_hash, latitude, longitude, verification_code.

grant select (id, company_id, google_review_id, reviewer_name, review_text,
  rating, review_date, matched_claim_id, ai_confidence, is_suspicious,
  created_at) on public.actual_reviews to authenticated;
-- ai_reasoning_* and content_hash stay server/admin-action only.

grant select on public.company_locations to authenticated;
grant select on public.point_grants to authenticated;
grant select on public.fraud_warning_grants to authenticated;
grant select on public.audit_logs to authenticated;
-- rate_limits: service role only.

create policy companies_select_own on public.companies
  for select to authenticated
  using (public.is_super_admin() or id = public.current_company_id());

create policy profiles_select_scoped on public.profiles
  for select to authenticated
  using (
    public.is_super_admin()
    or id = auth.uid()
    or (public.current_profile_role() = 'company_admin'
        and company_id = public.current_company_id())
  );

create policy pre_claims_select_scoped on public.pre_claims
  for select to authenticated
  using (
    public.is_super_admin()
    or employee_id = auth.uid()
    or (public.current_profile_role() = 'company_admin'
        and company_id = public.current_company_id())
  );

create policy actual_reviews_select_admin on public.actual_reviews
  for select to authenticated
  using (
    public.is_super_admin()
    or (public.current_profile_role() = 'company_admin'
        and company_id = public.current_company_id())
  );

create policy company_locations_select_company on public.company_locations
  for select to authenticated
  using (public.is_super_admin() or company_id = public.current_company_id());

create policy point_grants_select_scoped on public.point_grants
  for select to authenticated
  using (
    public.is_super_admin()
    or employee_id = auth.uid()
    or (public.current_profile_role() = 'company_admin'
        and company_id = public.current_company_id())
  );

create policy fraud_warning_grants_select_scoped on public.fraud_warning_grants
  for select to authenticated
  using (
    public.is_super_admin()
    or employee_id = auth.uid()
    or (public.current_profile_role() = 'company_admin'
        and company_id = public.current_company_id())
  );

create policy audit_logs_select_admin on public.audit_logs
  for select to authenticated
  using (
    public.is_super_admin()
    or (public.current_profile_role() = 'company_admin'
        and company_id = public.current_company_id())
  );

-- Function execution grants.
revoke all on function public.current_company_id() from public, anon;
revoke all on function public.current_profile_role() from public, anon;
revoke all on function public.company_timezone(uuid) from public, anon, authenticated;
revoke all on function public.transition_claim_status(uuid, uuid, text, uuid)
  from public, anon, authenticated;
revoke all on function public.check_rate_limit(text, integer, integer)
  from public, anon, authenticated;
revoke all on function public.get_company_leaderboard() from public, anon;
revoke all on function public.get_my_today_claims_count() from public, anon;
grant execute on function public.current_company_id() to authenticated, service_role;
grant execute on function public.current_profile_role() to authenticated, service_role;
grant execute on function public.company_timezone(uuid) to service_role;
grant execute on function public.transition_claim_status(uuid, uuid, text, uuid) to service_role;
grant execute on function public.check_rate_limit(text, integer, integer) to service_role;
grant execute on function public.get_company_leaderboard() to authenticated, service_role;
grant execute on function public.get_my_today_claims_count() to authenticated, service_role;

do $$
begin
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
              where n.nspname = 'public' and p.proname = 'current_role' and p.pronargs = 0) then
    execute 'revoke all on function public.current_role() from public, anon';
    execute 'grant execute on function public.current_role() to authenticated, service_role';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
              where n.nspname = 'public' and p.proname = 'is_super_admin' and p.pronargs = 0) then
    execute 'revoke all on function public.is_super_admin() from public, anon';
    execute 'grant execute on function public.is_super_admin() to authenticated, service_role';
  end if;
end $$;

-- Trigger functions are not callable APIs.
revoke all on function public.guard_pre_claim_status() from public, anon, authenticated;
revoke all on function public.adjust_points_on_claim_delete() from public, anon, authenticated;
revoke all on function public.enforce_employee_limit() from public, anon, authenticated;
revoke all on function public.sync_company_employee_count() from public, anon, authenticated;
revoke all on function public.enforce_daily_claim_limit() from public, anon, authenticated;
revoke all on function public.set_actual_review_content_hash() from public, anon, authenticated;
revoke all on function public.protect_company_fields() from public, anon, authenticated;
revoke all on function public.protect_profile_fields() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Storage: public-read avatars (app uses getPublicUrl), owner-only writes.
-- 3 MiB limit matches the client; MIME allow-list excludes SVG.
-- ---------------------------------------------------------------------------
do $$
declare r record;
begin
  if to_regclass('storage.buckets') is null or to_regclass('storage.objects') is null then
    raise notice 'storage schema not present; skipping avatars bucket/policies';
    return;
  end if;

  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('avatars', 'avatars', true, 3145728,
          array['image/png', 'image/jpeg', 'image/webp'])
  on conflict (id) do update set
    public = true,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

  for r in
    select policyname from pg_policies
     where schemaname = 'storage' and tablename = 'objects'
       and (policyname ilike '%avatar%'
            or coalesce(qual, '') ilike '%avatars%'
            or coalesce(with_check, '') ilike '%avatars%')
  loop
    execute format('drop policy if exists %I on storage.objects', r.policyname);
  end loop;

  execute $pol$
    create policy avatars_public_read on storage.objects
      for select to public
      using (bucket_id = 'avatars')
  $pol$;
  execute $pol$
    create policy avatars_owner_insert on storage.objects
      for insert to authenticated
      with check (
        bucket_id = 'avatars'
        and (storage.foldername(name))[1] = auth.uid()::text
      )
  $pol$;
  execute $pol$
    create policy avatars_owner_update on storage.objects
      for update to authenticated
      using (
        bucket_id = 'avatars'
        and (storage.foldername(name))[1] = auth.uid()::text
      )
      with check (
        bucket_id = 'avatars'
        and (storage.foldername(name))[1] = auth.uid()::text
      )
  $pol$;
  execute $pol$
    create policy avatars_owner_delete on storage.objects
      for delete to authenticated
      using (
        bucket_id = 'avatars'
        and (storage.foldername(name))[1] = auth.uid()::text
      )
  $pol$;
end $$;

commit;
