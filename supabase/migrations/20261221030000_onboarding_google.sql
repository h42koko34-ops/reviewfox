-- Guided onboarding + Google connection truthfulness.
-- Idempotent and additive. Apply on staging first; production requires a
-- separate approved step after a fresh backup. Do not deploy onboarding code
-- before this migration.
begin;

alter table public.companies
  add column if not exists google_last_sync_count integer,
  add column if not exists google_sync_started_at timestamptz,
  add column if not exists onboarding_completed_at timestamptz;

alter table public.company_locations
  add column if not exists google_selected boolean not null default false,
  add column if not exists google_title text,
  add column if not exists google_address text;

-- Branches already explicitly linked before this migration were the de facto
-- selection. Preserve them; newly discovered locations are never selected
-- automatically after this migration.
update public.company_locations
set google_selected = true
where google_location_name is not null
  and google_selected = false;

-- Preserve a legacy primary location as one explicit selected branch.
insert into public.company_locations (
  company_id, name, google_location_name, google_selected, is_active
)
select c.id, 'Google branch', c.google_location_name, true, true
from public.companies c
where c.google_location_name is not null
  and not exists (
    select 1 from public.company_locations l
    where l.company_id = c.id
      and l.google_location_name = c.google_location_name
  )
on conflict do nothing;

create table if not exists public.employee_invitations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  location_id uuid references public.company_locations(id) on delete set null,
  email text not null,
  full_name text not null,
  role text not null default 'employee' check (role = 'employee'),
  token_hash text not null unique,
  expires_at timestamptz not null,
  accepted_at timestamptz,
  accepted_profile_id uuid references public.profiles(id) on delete set null,
  revoked_at timestamptz,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (expires_at > created_at),
  check (accepted_at is null or revoked_at is null)
);

create index if not exists employee_invitations_company_created_idx
  on public.employee_invitations (company_id, created_at desc);
create index if not exists employee_invitations_company_email_idx
  on public.employee_invitations (company_id, lower(email));
create index if not exists employee_invitations_expiry_idx
  on public.employee_invitations (expires_at)
  where accepted_at is null and revoked_at is null;

-- Test claims deliberately live outside pre_claims/actual_reviews so they can
-- never grant points, enter payroll/ROI, or pollute the manager queue.
create table if not exists public.onboarding_test_claims (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  created_by uuid references public.profiles(id) on delete set null,
  employee_id uuid references public.profiles(id) on delete set null,
  location_id uuid references public.company_locations(id) on delete set null,
  expected_client_name text not null default 'عميل تجريبي',
  invoice_number text not null,
  simulated_review_name text not null default 'عميل تجريبي',
  simulated_rating integer not null default 5 check (simulated_rating between 1 and 5),
  status text not null default 'matched' check (status in ('pending', 'matched', 'needs_review')),
  completed_at timestamptz,
  hidden_at timestamptz,
  created_at timestamptz not null default now(),
  unique (company_id, invoice_number)
);

create index if not exists onboarding_test_claims_company_created_idx
  on public.onboarding_test_claims (company_id, created_at desc);

alter table public.employee_invitations enable row level security;
alter table public.onboarding_test_claims enable row level security;

revoke all on public.employee_invitations from anon, authenticated;
revoke all on public.onboarding_test_claims from anon, authenticated;
grant select, insert, update, delete on public.employee_invitations to service_role;
grant select, insert, update, delete on public.onboarding_test_claims to service_role;

grant select (google_last_sync_count, google_sync_started_at, onboarding_completed_at)
  on public.companies to authenticated;

commit;
