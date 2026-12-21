-- Growth landing + demo requests + aggregate conversion counts.
-- Idempotent and additive. Apply on staging first; production requires a
-- separate approved step. No prices/packages, no self-service signup, no
-- external channel: demo requests land in Super Admin only.
-- Retention: demo_requests rows are kept at most 180 days (enforced by the
-- cleanup inside record_growth_event callers' housekeeping below and
-- stated on the public privacy page).
begin;

create table if not exists public.demo_requests (
  id uuid primary key default gen_random_uuid(),
  business_type text not null check (char_length(business_type) between 2 and 80),
  branches_count integer not null check (branches_count between 1 and 500),
  employees_count integer not null check (employees_count between 1 and 10000),
  contact text not null check (char_length(contact) between 5 and 254),
  contact_type text not null check (contact_type in ('email', 'phone')),
  -- Explicit consent to be contacted about this request only.
  consent_at timestamptz not null,
  status text not null default 'new'
    check (status in ('new', 'contacted', 'trial_created', 'closed')),
  -- Optional link once a trial company is created manually in Super Admin.
  trial_company_id uuid references public.companies(id) on delete set null,
  utm_source text check (utm_source is null or utm_source ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  utm_medium text check (utm_medium is null or utm_medium ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  utm_campaign text check (utm_campaign is null or utm_campaign ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists demo_requests_created_idx
  on public.demo_requests (created_at desc);
create index if not exists demo_requests_status_idx
  on public.demo_requests (status, created_at desc);

-- Aggregate-only conversion counting: one counter per day/event/source.
-- No PII, no fingerprint, no per-visitor row ever lands here.
create table if not exists public.growth_daily_counts (
  day date not null default current_date,
  event_type text not null check (event_type in (
    'landing_view', 'cta_click', 'demo_request_start',
    'demo_request_submit', 'demo_view'
  )),
  utm_source text not null default ''
    check (utm_source = '' or utm_source ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  count bigint not null default 0 check (count >= 0),
  primary key (day, event_type, utm_source)
);

alter table public.demo_requests enable row level security;
alter table public.growth_daily_counts enable row level security;

-- No public policies: anon/authenticated get nothing, service_role only.
revoke all on public.demo_requests from public, anon, authenticated;
revoke all on public.growth_daily_counts from public, anon, authenticated;
grant select, insert, update, delete on public.demo_requests to service_role;
grant select, insert, update, delete on public.growth_daily_counts to service_role;

create or replace function public.record_growth_event(
  p_event_type text,
  p_utm_source text default ''
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_event_type not in (
    'landing_view', 'cta_click', 'demo_request_start',
    'demo_request_submit', 'demo_view'
  ) then
    return;
  end if;
  if p_utm_source is null
     or (p_utm_source <> '' and p_utm_source !~ '^[a-z0-9][a-z0-9._-]{0,63}$') then
    p_utm_source := '';
  end if;

  insert into public.growth_daily_counts as g (day, event_type, utm_source, count)
  values (current_date, p_event_type, p_utm_source, 1)
  on conflict (day, event_type, utm_source)
  do update set count = g.count + 1;

  -- Opportunistic retention housekeeping (cheap, indexed by created_at):
  -- demo requests live at most 180 days, as stated on /privacy.
  delete from public.demo_requests
  where created_at < now() - interval '180 days';
end;
$$;

create or replace function public.growth_funnel(p_days integer default 30)
returns table (event_type text, total bigint)
language sql security definer set search_path = public as $$
  select g.event_type, coalesce(sum(g.count), 0)::bigint as total
  from public.growth_daily_counts g
  where g.day >= current_date - make_interval(days => greatest(1, least(coalesce(p_days, 30), 365)))
  group by g.event_type;
$$;

revoke all on function public.record_growth_event(text, text)
  from public, anon, authenticated;
revoke all on function public.growth_funnel(integer)
  from public, anon, authenticated;
grant execute on function public.record_growth_event(text, text) to service_role;
grant execute on function public.growth_funnel(integer) to service_role;

commit;
