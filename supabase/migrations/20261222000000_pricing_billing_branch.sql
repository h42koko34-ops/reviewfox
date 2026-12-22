-- Per-branch pricing & manual billing (items 1,2,4,5,6,7,8,9,10).
-- Idempotent and additive. Apply on staging first; production requires a
-- separate approved step after a fresh backup. Do not deploy billing
-- code before this migration.
--
-- Safety contract:
-- * NO price is seeded. billing_plans starts empty; a super admin drafts
--   values and explicitly publishes before any number is public.
-- * Existing companies get a legacy_free subscription: access unchanged,
--   nothing becomes payable until a super admin explicitly converts.
-- * Employees are never a billing unit; only explicitly billable
--   branches count. No payment gateway, no card data anywhere.
-- * New tables are service-role only (RLS on, no anon/authenticated
--   grants, no policies), matching review_reply_drafts style.
begin;

-- 1) Configurable plans: draft -> published (Omar-approved) -> archived.
create table if not exists public.billing_plans (
  id uuid primary key default gen_random_uuid(),
  status text not null default 'draft'
    check (status in ('draft', 'published', 'archived')),
  currency_code text not null check (currency_code ~ '^[A-Z]{3}$'),
  branch_price_minor bigint not null check (branch_price_minor > 0),
  additional_branch_discount_pct integer not null default 0
    check (additional_branch_discount_pct between 0 and 90),
  annual_discount_pct integer not null default 0
    check (annual_discount_pct between 0 and 90),
  pilot_days integer not null default 30 check (pilot_days between 1 and 180),
  grace_days integer not null default 7 check (grace_days between 0 and 60),
  created_by uuid references public.profiles(id) on delete set null,
  published_by uuid references public.profiles(id) on delete set null,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (status <> 'published' or published_at is not null)
);
-- At most one published plan per currency at a time.
create unique index if not exists billing_plans_one_published_idx
  on public.billing_plans (currency_code) where status = 'published';

-- 1/7/8) One subscription per company; demo_request_id links a Pilot
-- converted from an accepted demo request.
create table if not exists public.company_subscriptions (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null unique references public.companies(id) on delete cascade,
  plan_id uuid references public.billing_plans(id) on delete set null,
  status text not null default 'legacy_free'
    check (status in ('legacy_free', 'pilot', 'trial', 'active',
                      'past_due', 'paused', 'cancelled')),
  cycle text not null default 'monthly' check (cycle in ('monthly', 'annual')),
  currency_code text check (currency_code is null or currency_code ~ '^[A-Z]{3}$'),
  current_period_start timestamptz,
  current_period_end timestamptz,
  pilot_ends_at timestamptz,
  grace_until timestamptz,
  demo_request_id uuid references public.demo_requests(id) on delete set null,
  notes text check (notes is null or char_length(notes) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (current_period_end is null or current_period_start is null
         or current_period_end > current_period_start)
);
create index if not exists company_subscriptions_status_idx
  on public.company_subscriptions (status, current_period_end);

-- 1) Explicitly billable branches with a price snapshot at activation.
create table if not exists public.subscription_branches (
  id uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references public.company_subscriptions(id) on delete cascade,
  company_id uuid not null references public.companies(id) on delete cascade,
  location_id uuid not null references public.company_locations(id) on delete cascade,
  billable boolean not null default true,
  monthly_price_snapshot_minor bigint not null default 0
    check (monthly_price_snapshot_minor >= 0),
  activated_at timestamptz not null default now(),
  deactivated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (subscription_id, location_id)
);
create index if not exists subscription_branches_company_idx
  on public.subscription_branches (company_id, billable);

-- 6) Invoices with a frozen line snapshot; sequential human number.
create sequence if not exists public.invoice_number_seq;
create table if not exists public.invoices (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  subscription_id uuid references public.company_subscriptions(id) on delete set null,
  invoice_number text not null unique
    default ('RF-' || lpad(nextval('public.invoice_number_seq')::text, 6, '0')),
  status text not null default 'draft'
    check (status in ('draft', 'issued', 'paid', 'overdue', 'void')),
  currency_code text not null check (currency_code ~ '^[A-Z]{3}$'),
  subtotal_minor bigint not null default 0,
  discount_minor bigint not null default 0 check (discount_minor >= 0),
  total_minor bigint not null default 0 check (total_minor >= 0),
  period_start timestamptz,
  period_end timestamptz,
  due_at timestamptz,
  issued_at timestamptz,
  snapshot jsonb not null default '{}'::jsonb,
  void_reason text check (void_reason is null or char_length(void_reason) <= 500),
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists invoices_company_idx
  on public.invoices (company_id, status, due_at);
create index if not exists invoices_status_due_idx
  on public.invoices (status, due_at) where status in ('issued', 'overdue');

-- 6) Manual payments only: transfer/cash reference, never card data.
create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  company_id uuid not null references public.companies(id) on delete cascade,
  amount_minor bigint not null check (amount_minor > 0),
  currency_code text not null check (currency_code ~ '^[A-Z]{3}$'),
  method text not null default 'manual_transfer'
    check (method in ('manual_transfer', 'cash', 'other')),
  reference text check (reference is null or char_length(reference) <= 200),
  paid_at timestamptz not null default now(),
  recorded_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists payments_invoice_idx on public.payments (invoice_id);
create index if not exists payments_company_idx
  on public.payments (company_id, paid_at desc);

-- 5) Billing audit trail: every price/status/invoice/payment change.
create table if not exists public.billing_events (
  id uuid primary key default gen_random_uuid(),
  company_id uuid references public.companies(id) on delete cascade,
  actor_id uuid references public.profiles(id) on delete set null,
  action text not null check (char_length(action) between 1 and 80),
  entity_type text not null check (char_length(entity_type) between 1 and 80),
  entity_id uuid,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists billing_events_company_idx
  on public.billing_events (company_id, created_at desc);

-- 7) Existing companies start legacy_free: access preserved exactly.
insert into public.company_subscriptions (company_id, status, currency_code)
select id, 'legacy_free', currency_code from public.companies
on conflict (company_id) do nothing;

-- 10) Billing notifications through the existing in-app engine
-- (dedupe/mute/quiet-hours via insert_notification). Company admins
-- only; params carry counts/dates only, never amounts owed to others.
create or replace function public.generate_billing_notifications(
  p_company_id uuid
) returns integer
language plpgsql security definer set search_path = public as $$
declare
  v_admin record;
  v_invoice record;
  v_sub record;
  v_created integer := 0;
  v_now timestamptz := now();
begin
  for v_invoice in
    select id, status, due_at, issued_at from public.invoices
    where company_id = p_company_id and status in ('issued', 'overdue')
  loop
    for v_admin in
      select id from public.profiles
      where company_id = p_company_id and role = 'company_admin' and is_active
    loop
      if v_invoice.issued_at is not null
         and v_invoice.issued_at > v_now - interval '2 days' then
        if public.insert_notification(p_company_id, v_admin.id, 'company_admin',
          'billing_invoice_issued', 'normal',
          'billing_invoice_issued:' || v_invoice.id::text,
          'invoice', v_invoice.id, '{}'::jsonb, '/dashboard', null, v_now) then
          v_created := v_created + 1;
        end if;
      end if;
      if v_invoice.due_at is not null
         and v_invoice.due_at between v_now and v_now + interval '3 days' then
        if public.insert_notification(p_company_id, v_admin.id, 'company_admin',
          'billing_due_soon', 'high',
          'billing_due_soon:' || v_invoice.id::text,
          'invoice', v_invoice.id, '{}'::jsonb, '/dashboard', null, v_now) then
          v_created := v_created + 1;
        end if;
      end if;
      if v_invoice.due_at is not null and v_invoice.due_at < v_now then
        if public.insert_notification(p_company_id, v_admin.id, 'company_admin',
          'billing_overdue', 'high',
          'billing_overdue:' || v_invoice.id::text,
          'invoice', v_invoice.id, '{}'::jsonb, '/dashboard', null, v_now) then
          v_created := v_created + 1;
        end if;
      end if;
    end loop;
  end loop;

  select id, status, pilot_ends_at into v_sub
  from public.company_subscriptions where company_id = p_company_id;
  if v_sub.id is not null and v_sub.status in ('pilot', 'trial')
     and v_sub.pilot_ends_at is not null
     and v_sub.pilot_ends_at between v_now and v_now + interval '3 days' then
    for v_admin in
      select id from public.profiles
      where company_id = p_company_id and role = 'company_admin' and is_active
    loop
      if public.insert_notification(p_company_id, v_admin.id, 'company_admin',
        'billing_pilot_ending', 'high',
        'billing_pilot_ending:' || v_sub.id::text,
        'subscription', v_sub.id, '{}'::jsonb, '/dashboard', null, v_now) then
        v_created := v_created + 1;
      end if;
    end loop;
  end if;
  return v_created;
end $$;

revoke all on function public.generate_billing_notifications(uuid)
  from public, anon, authenticated;
grant execute on function public.generate_billing_notifications(uuid)
  to service_role;

-- RLS: enabled, no policies, service-role only.
alter table public.billing_plans enable row level security;
alter table public.company_subscriptions enable row level security;
alter table public.subscription_branches enable row level security;
alter table public.invoices enable row level security;
alter table public.payments enable row level security;
alter table public.billing_events enable row level security;

revoke all on public.billing_plans from anon, authenticated;
revoke all on public.company_subscriptions from anon, authenticated;
revoke all on public.subscription_branches from anon, authenticated;
revoke all on public.invoices from anon, authenticated;
revoke all on public.payments from anon, authenticated;
revoke all on public.billing_events from anon, authenticated;

grant select, insert, update, delete on public.billing_plans to service_role;
grant select, insert, update, delete on public.company_subscriptions to service_role;
grant select, insert, update, delete on public.subscription_branches to service_role;
grant select, insert, update, delete on public.invoices to service_role;
grant select, insert, update, delete on public.payments to service_role;
grant select, insert, update, delete on public.billing_events to service_role;
grant usage, select on sequence public.invoice_number_seq to service_role;

commit;
