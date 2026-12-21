-- Later expansions, worker B slice: items 2 (finer permissions + branch
-- scope), 4 (company data lifecycle), 5 (internal ops health),
-- 10 (in-app help/support). Idempotent and additive.
-- Apply on staging first; production requires a separate approved step
-- after a fresh backup. Do not deploy code reading these columns/tables
-- before this migration.
--
-- Safety contract:
-- * capabilities/branch_scope default NULL = current access preserved
--   exactly (company_admin full access, all branches). Access only
--   narrows when an owner explicitly sets them.
-- * No automatic deletion anywhere: retention_days is display/alert only;
--   deletion requires a request, manual approval by a different actor,
--   and a 7-day cooling-off enforced in app logic + cooling_off_until.
-- * New tables are service-role only (RLS on, no anon/authenticated
--   grants, no policies), matching review_reply_drafts style.
begin;

-- 2) Finer permissions + branch scope on profiles.
-- capabilities: null = legacy full access; otherwise a jsonb preset object
--   {"preset":"branch_manager","grants":[...],"revokes":[...]} or an
--   explicit capability array. Validated in lib/expansions/permissions.ts.
-- branch_scope: null = all branches; empty array = no branches.
--   (uuid[] cannot carry an FK; membership in the profile's company is
--   validated server-side when an owner assigns scope.)
alter table public.profiles
  add column if not exists capabilities jsonb,
  add column if not exists branch_scope uuid[];

do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'profiles_capabilities_shape_check'
                   and conrelid = 'public.profiles'::regclass) then
    alter table public.profiles
      add constraint profiles_capabilities_shape_check
      check (capabilities is null
             or jsonb_typeof(capabilities) in ('object', 'array')) not valid;
  end if;
end $$;

-- 4) Retention settings on companies (display/alert only, no auto-delete).
alter table public.companies
  add column if not exists retention_days integer,
  add column if not exists retention_updated_at timestamptz,
  add column if not exists retention_updated_by uuid
    references public.profiles(id) on delete set null;

do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'companies_retention_days_check'
                   and conrelid = 'public.companies'::regclass) then
    alter table public.companies
      add constraint companies_retention_days_check
      check (retention_days is null
             or retention_days between 30 and 3650) not valid;
  end if;
end $$;

-- 4) Owner data-export requests (audit trail; file itself is generated
-- server-side, single-company, secrets stripped, phones masked).
create table if not exists public.data_export_requests (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  requested_by uuid references public.profiles(id) on delete set null,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected', 'cancelled',
                      'completed', 'expired')),
  format text not null default 'json' check (format in ('json')),
  manifest jsonb not null default '{}'::jsonb,
  decided_by uuid references public.profiles(id) on delete set null,
  decided_at timestamptz,
  completed_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists data_export_requests_company_idx
  on public.data_export_requests (company_id, status, created_at desc);
create unique index if not exists data_export_requests_one_pending_idx
  on public.data_export_requests (company_id, requested_by)
  where status = 'pending';

-- 4) Deletion/closure requests: manual approval by a different actor +
-- cooling-off. Nothing in this schema deletes company data.
create table if not exists public.data_deletion_requests (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  requested_by uuid references public.profiles(id) on delete set null,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected', 'cancelled',
                      'completed')),
  reason text check (reason is null or char_length(reason) <= 500),
  decided_by uuid references public.profiles(id) on delete set null,
  decided_at timestamptz,
  cooling_off_until timestamptz,
  cancelled_by uuid references public.profiles(id) on delete set null,
  cancelled_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (decided_by is null or requested_by is null
         or decided_by <> requested_by),
  check (status <> 'approved' or cooling_off_until is not null),
  check (status <> 'completed'
         or (cooling_off_until is not null
             and completed_at is not null
             and completed_at >= cooling_off_until))
);

create index if not exists data_deletion_requests_company_idx
  on public.data_deletion_requests (company_id, status, created_at desc);
-- At most one live (pending/approved) deletion request per company.
create unique index if not exists data_deletion_requests_one_live_idx
  on public.data_deletion_requests (company_id)
  where status in ('pending', 'approved');

-- 10) Internal support requests, tagged by company + screen context.
-- Message is sanitized server-side (secrets/phones stripped) and bounded.
create table if not exists public.support_requests (
  id uuid primary key default gen_random_uuid(),
  company_id uuid references public.companies(id) on delete set null,
  requested_by uuid references public.profiles(id) on delete set null,
  category text not null default 'other'
    check (category in ('setup', 'claim', 'review_queue', 'google_connect',
                        'replies', 'payroll', 'other')),
  context text check (context is null or char_length(context) <= 80),
  message text not null
    check (char_length(message) between 10 and 2000),
  status text not null default 'open'
    check (status in ('open', 'in_progress', 'resolved', 'closed')),
  resolved_by uuid references public.profiles(id) on delete set null,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists support_requests_status_idx
  on public.support_requests (status, created_at);
create index if not exists support_requests_company_idx
  on public.support_requests (company_id, created_at desc);

-- 5) Ops health snapshots: aggregate counts/status only. The detail jsonb
-- holds check results from lib/expansions/ops-health.ts (no secrets, no
-- customer content, no per-company names required).
create table if not exists public.ops_health_snapshots (
  id uuid primary key default gen_random_uuid(),
  status text not null check (status in ('ok', 'warn', 'critical')),
  detail jsonb not null default '{}'::jsonb,
  captured_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index if not exists ops_health_snapshots_captured_idx
  on public.ops_health_snapshots (captured_at desc);
create index if not exists ops_health_snapshots_status_idx
  on public.ops_health_snapshots (status, captured_at desc);

-- RLS: enabled, no policies, service-role only (same as reply drafts).
alter table public.data_export_requests enable row level security;
alter table public.data_deletion_requests enable row level security;
alter table public.support_requests enable row level security;
alter table public.ops_health_snapshots enable row level security;

revoke all on public.data_export_requests from anon, authenticated;
revoke all on public.data_deletion_requests from anon, authenticated;
revoke all on public.support_requests from anon, authenticated;
revoke all on public.ops_health_snapshots from anon, authenticated;

grant select, insert, update, delete on public.data_export_requests to service_role;
grant select, insert, update, delete on public.data_deletion_requests to service_role;
grant select, insert, update, delete on public.support_requests to service_role;
grant select, insert, update, delete on public.ops_health_snapshots to service_role;

-- Invoice CSV import (item 3): idempotent imported invoices per company.
create table if not exists public.invoice_imports (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  imported_by uuid references public.profiles(id) on delete set null,
  file_fingerprint text not null,
  row_count integer not null default 0 check (row_count >= 0),
  created_at timestamptz not null default now(),
  unique (company_id, file_fingerprint)
);
create table if not exists public.imported_invoices (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  import_id uuid references public.invoice_imports(id) on delete set null,
  invoice_number text not null,
  invoice_date timestamptz not null,
  customer_name text,
  amount numeric,
  branch_label text,
  employee_label text,
  notes text,
  idempotency_key text not null,
  created_at timestamptz not null default now(),
  unique (company_id, idempotency_key)
);
create index if not exists imported_invoices_company_date_idx on public.imported_invoices (company_id, invoice_date desc);
alter table public.invoice_imports enable row level security;
alter table public.imported_invoices enable row level security;
revoke all on public.invoice_imports from anon, authenticated;
revoke all on public.imported_invoices from anon, authenticated;
grant select, insert, update, delete on public.invoice_imports to service_role;
grant select, insert, update, delete on public.imported_invoices to service_role;

commit;
