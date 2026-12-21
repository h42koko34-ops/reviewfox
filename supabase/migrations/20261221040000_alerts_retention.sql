-- In-app alerts + retention. Idempotent and additive.
-- Apply on staging first; production requires a separate approved step after a
-- fresh backup. Do not deploy alerts code before this migration.
-- No external channel is created or enabled here; in-app only.
begin;

alter table public.companies
  add column if not exists employee_weekly_goal integer not null default 5,
  add column if not exists inactivity_alert_days integer not null default 7,
  add column if not exists alert_quiet_start smallint not null default 22,
  add column if not exists alert_quiet_end smallint not null default 8,
  add column if not exists critical_alerts_bypass_quiet boolean not null default true,
  add column if not exists alerts_generated_at timestamptz;

alter table public.profiles
  add column if not exists last_seen_at timestamptz,
  add column if not exists updated_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'companies_alert_settings_check'
                 and conrelid = 'public.companies'::regclass) then
    alter table public.companies add constraint companies_alert_settings_check check (
      employee_weekly_goal between 1 and 100
      and inactivity_alert_days between 1 and 90
      and alert_quiet_start between 0 and 23
      and alert_quiet_end between 0 and 23
    ) not valid;
  end if;
end $$;

create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  recipient_profile_id uuid not null references public.profiles(id) on delete cascade,
  recipient_role text not null check (recipient_role in ('company_admin', 'employee')),
  type text not null,
  priority text not null default 'normal'
    check (priority in ('critical', 'high', 'normal', 'low')),
  -- company+type+entity+period signature; unique per recipient so the same
  -- event can never notify twice, even after read/dismiss.
  dedupe_key text not null,
  entity_type text,
  entity_id uuid,
  -- Safe display params only: counts, stars, branch/employee display names.
  -- Never review text, phone, invoice number, GPS or tokens.
  params jsonb not null default '{}'::jsonb,
  action_path text not null,
  read_at timestamptz,
  dismissed_at timestamptz,
  acted_at timestamptz,
  resolved_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (recipient_profile_id, dedupe_key)
);

create index if not exists notifications_recipient_active_idx
  on public.notifications (recipient_profile_id, created_at desc)
  where dismissed_at is null and resolved_at is null;
create index if not exists notifications_company_type_idx
  on public.notifications (company_id, type, created_at desc);

create table if not exists public.notification_preferences (
  profile_id uuid primary key references public.profiles(id) on delete cascade,
  company_id uuid not null references public.companies(id) on delete cascade,
  disabled_types text[] not null default '{}',
  muted_until timestamptz,
  quiet_start smallint check (quiet_start is null or quiet_start between 0 and 23),
  quiet_end smallint check (quiet_end is null or quiet_end between 0 and 23),
  updated_at timestamptz not null default now()
);

create table if not exists public.employee_achievements (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  employee_id uuid not null references public.profiles(id) on delete cascade,
  code text not null check (code in ('first_match', 'weekly_goal', 'activity_streak_3')),
  period_key text not null default 'all',
  earned_at timestamptz not null default now(),
  unique (employee_id, code, period_key)
);

create index if not exists employee_achievements_employee_idx
  on public.employee_achievements (employee_id, earned_at desc);

alter table public.notifications enable row level security;
alter table public.notification_preferences enable row level security;
alter table public.employee_achievements enable row level security;

revoke all on public.notifications from anon, authenticated;
revoke all on public.notification_preferences from anon, authenticated;
revoke all on public.employee_achievements from anon, authenticated;
grant select, insert, update, delete on public.notifications to service_role;
grant select, insert, update, delete on public.notification_preferences to service_role;
grant select, insert, update, delete on public.employee_achievements to service_role;

grant select (employee_weekly_goal, inactivity_alert_days, alert_quiet_start,
              alert_quiet_end, critical_alerts_bypass_quiet)
  on public.companies to authenticated;

-- Insert one notification honoring disabled types, mute and quiet hours.
-- Critical alerts bypass mute/quiet only when the company opted in; an
-- explicitly disabled type always wins. Returns true when a row was created.
create or replace function public.insert_notification(
  p_company_id uuid,
  p_recipient uuid,
  p_role text,
  p_type text,
  p_priority text,
  p_dedupe_key text,
  p_entity_type text,
  p_entity_id uuid,
  p_params jsonb,
  p_action_path text,
  p_expires_at timestamptz,
  p_now timestamptz
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_company public.companies%rowtype;
  v_pref public.notification_preferences%rowtype;
  v_hour integer;
  v_start integer;
  v_end integer;
  v_quiet boolean;
  v_bypass boolean;
  v_id uuid;
begin
  select * into v_company from public.companies where id = p_company_id;
  if not found or v_company.status <> 'active' then return false; end if;
  select * into v_pref from public.notification_preferences where profile_id = p_recipient;

  if v_pref.profile_id is not null and p_type = any (v_pref.disabled_types) then
    return false;
  end if;

  v_bypass := p_priority = 'critical' and v_company.critical_alerts_bypass_quiet;
  if not v_bypass then
    if v_pref.muted_until is not null and v_pref.muted_until > p_now then
      return false;
    end if;
    v_start := coalesce(v_pref.quiet_start, v_company.alert_quiet_start);
    v_end := coalesce(v_pref.quiet_end, v_company.alert_quiet_end);
    v_hour := extract(hour from (p_now at time zone coalesce(v_company.timezone, 'Africa/Cairo')))::integer;
    v_quiet := case
      when v_start = v_end then false
      when v_start < v_end then v_hour >= v_start and v_hour < v_end
      else v_hour >= v_start or v_hour < v_end
    end;
    if v_quiet then return false; end if;
  end if;

  insert into public.notifications (
    company_id, recipient_profile_id, recipient_role, type, priority,
    dedupe_key, entity_type, entity_id, params, action_path, expires_at,
    created_at, updated_at
  ) values (
    p_company_id, p_recipient, p_role, p_type, p_priority,
    p_dedupe_key, p_entity_type, p_entity_id, coalesce(p_params, '{}'::jsonb),
    p_action_path, p_expires_at, p_now, p_now
  )
  on conflict (recipient_profile_id, dedupe_key) do nothing
  returning id into v_id;
  return v_id is not null;
end;
$$;

-- Generate every due in-app alert for one company. Throttled to once per
-- five minutes unless forced, so layouts can call it on first open.
create or replace function public.generate_notifications(
  p_company_id uuid,
  p_force boolean default false,
  p_now timestamptz default now()
) returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_company public.companies%rowtype;
  v_inserted integer := 0;
  v_admin record;
  v_row record;
  v_count integer;
  v_week text;
  v_today text;
  v_tz text;
  v_params jsonb;
  v_oldest text;
begin
  select * into v_company from public.companies where id = p_company_id for update;
  if not found or v_company.status <> 'active' then return 0; end if;
  if not p_force and v_company.alerts_generated_at is not null
     and v_company.alerts_generated_at > p_now - interval '5 minutes' then
    return 0;
  end if;
  update public.companies set alerts_generated_at = p_now where id = p_company_id;
  v_tz := coalesce(v_company.timezone, 'Africa/Cairo');
  v_week := to_char(p_now at time zone v_tz, 'IYYY-"W"IW');
  v_today := to_char(p_now at time zone v_tz, 'YYYY-MM-DD');

  -- Resolve state alerts whose reason disappeared; expire period alerts.
  update public.notifications n set resolved_at = p_now, updated_at = p_now
  where n.company_id = p_company_id and n.resolved_at is null
    and n.dismissed_at is null
    and (
      (n.type = 'google_sync_failed' and coalesce(v_company.google_last_sync_status, '') <> 'error')
      or (n.type = 'onboarding_incomplete' and v_company.onboarding_completed_at is not null)
      or (n.expires_at is not null and n.expires_at <= p_now)
    );
  if not exists (
    select 1 from public.pre_claims c
    where c.company_id = p_company_id
      and ((c.status in ('needs_review', 'fraud_flagged') and c.created_at < p_now - interval '24 hours')
        or (c.status = 'pending' and c.created_at < p_now - interval '72 hours'))
  ) then
    update public.notifications set resolved_at = p_now, updated_at = p_now
    where company_id = p_company_id and type = 'claims_attention'
      and resolved_at is null and dismissed_at is null;
  end if;

  for v_admin in
    select id from public.profiles
    where company_id = p_company_id and role = 'company_admin' and is_active
  loop
    -- 3) Negative review (recent, stars + branch only).
    for v_row in
      select r.id, r.rating, coalesce(l.name, '') as branch_name
      from public.actual_reviews r
      left join public.company_locations l on l.id = r.location_id
      where r.company_id = p_company_id and r.rating is not null and r.rating <= 2
        and r.created_at > p_now - interval '14 days'
    loop
      if public.insert_notification(p_company_id, v_admin.id, 'company_admin',
          'negative_review', case when v_row.rating = 1 then 'critical' else 'high' end,
          'negative_review:' || v_row.id, 'actual_review', v_row.id,
          jsonb_build_object('stars', v_row.rating, 'branchName', v_row.branch_name),
          '/dashboard', null, p_now) then v_inserted := v_inserted + 1; end if;
    end loop;

    -- 4) Stale claims needing a decision (signature changes only with state).
    select count(*), min(c.id::text) into v_count, v_oldest
    from public.pre_claims c
    where c.company_id = p_company_id
      and ((c.status in ('needs_review', 'fraud_flagged') and c.created_at < p_now - interval '24 hours')
        or (c.status = 'pending' and c.created_at < p_now - interval '72 hours'));
    if v_count > 0 then
      if public.insert_notification(p_company_id, v_admin.id, 'company_admin',
          'claims_attention', 'high',
          'claims_attention:' || v_count || ':' || coalesce(v_oldest, ''),
          'pre_claim', null, jsonb_build_object('count', v_count),
          '/dashboard', null, p_now) then v_inserted := v_inserted + 1; end if;
    end if;

    -- 4) Google sync failure / expired token.
    if v_company.google_last_sync_status = 'error' then
      if public.insert_notification(p_company_id, v_admin.id, 'company_admin',
          'google_sync_failed', 'critical',
          'google_sync_failed:' || coalesce(extract(epoch from v_company.google_last_sync_at)::bigint::text, 'unknown'),
          'company', p_company_id,
          jsonb_build_object('errorCode', coalesce(v_company.google_last_sync_error, 'sync_failed')),
          '/dashboard', null, p_now) then v_inserted := v_inserted + 1; end if;
    end if;

    -- 4) Expired employee invitations (no email in params).
    for v_row in
      select i.id from public.employee_invitations i
      where i.company_id = p_company_id and i.accepted_at is null
        and i.revoked_at is null and i.expires_at <= p_now
        and i.expires_at > p_now - interval '14 days'
    loop
      if public.insert_notification(p_company_id, v_admin.id, 'company_admin',
          'invitation_expired', 'normal', 'invitation_expired:' || v_row.id,
          'employee_invitation', v_row.id, '{}'::jsonb,
          '/dashboard', null, p_now) then v_inserted := v_inserted + 1; end if;
    end loop;

    -- 4/9) Onboarding incomplete (weekly reminder signature).
    if v_company.onboarding_completed_at is null
       and v_company.created_at < p_now - interval '1 day' then
      if public.insert_notification(p_company_id, v_admin.id, 'company_admin',
          'onboarding_incomplete', 'normal',
          'onboarding_incomplete:' || v_week, 'company', p_company_id,
          '{}'::jsonb, '/dashboard', p_now + interval '7 days', p_now)
      then v_inserted := v_inserted + 1; end if;
    end if;

    -- 9) Inactive employees / branches (counts only, helpful wording).
    select count(*) into v_count from public.profiles p
    where p.company_id = p_company_id and p.role = 'employee' and p.is_active
      and p.created_at < p_now - make_interval(days => v_company.inactivity_alert_days)
      and not exists (
        select 1 from public.pre_claims c
        where c.employee_id = p.id
          and c.created_at > p_now - make_interval(days => v_company.inactivity_alert_days));
    if v_count > 0 then
      if public.insert_notification(p_company_id, v_admin.id, 'company_admin',
          'inactive_employees', 'low',
          'inactive_employees:' || v_week || ':' || v_count,
          'company', p_company_id,
          jsonb_build_object('count', v_count, 'days', v_company.inactivity_alert_days),
          '/dashboard', p_now + interval '7 days', p_now)
      then v_inserted := v_inserted + 1; end if;
    end if;

    select count(*) into v_count from public.company_locations l
    where l.company_id = p_company_id and coalesce(l.is_active, true)
      and l.created_at < p_now - make_interval(days => v_company.inactivity_alert_days)
      and not exists (
        select 1 from public.pre_claims c
        where c.location_id = l.id
          and c.created_at > p_now - make_interval(days => v_company.inactivity_alert_days));
    if v_count > 0 then
      if public.insert_notification(p_company_id, v_admin.id, 'company_admin',
          'inactive_branches', 'low',
          'inactive_branches:' || v_week || ':' || v_count,
          'company', p_company_id,
          jsonb_build_object('count', v_count, 'days', v_company.inactivity_alert_days),
          '/dashboard', p_now + interval '7 days', p_now)
      then v_inserted := v_inserted + 1; end if;
    end if;

    -- 8) Weekly summary from the same source rows as the ROI dashboard.
    select jsonb_build_object(
      'reviews', (select count(*) from public.actual_reviews r
                  where r.company_id = p_company_id and r.created_at > p_now - interval '7 days'),
      'matched', (select count(*) from public.pre_claims c
                  where c.company_id = p_company_id and c.status = 'matched'
                    and c.matched_at > p_now - interval '7 days'),
      'pending', (select count(*) from public.pre_claims c
                  where c.company_id = p_company_id
                    and c.status in ('pending', 'needs_review', 'fraud_flagged')),
      'rewards', coalesce((select sum(g.reward_amount_snapshot) from public.point_grants g
                  where g.company_id = p_company_id
                    and g.granted_at > p_now - interval '7 days'), 0),
      'bestEmployee', coalesce((select p.full_name from public.pre_claims c
                  join public.profiles p on p.id = c.employee_id
                  where c.company_id = p_company_id and c.status = 'matched'
                    and c.matched_at > p_now - interval '7 days'
                  group by p.full_name order by count(*) desc limit 1), ''),
      'bestBranch', coalesce((select l.name from public.pre_claims c
                  join public.company_locations l on l.id = c.location_id
                  where c.company_id = p_company_id and c.status = 'matched'
                    and c.matched_at > p_now - interval '7 days'
                  group by l.name order by count(*) desc limit 1), '')
    ) into v_params;
    if (v_params->>'reviews')::integer > 0 or (v_params->>'matched')::integer > 0
       or (v_params->>'pending')::integer > 0 then
      if public.insert_notification(p_company_id, v_admin.id, 'company_admin',
          'weekly_summary', 'low', 'weekly_summary:' || v_week,
          'company', p_company_id, v_params,
          '/dashboard', p_now + interval '7 days', p_now)
      then v_inserted := v_inserted + 1; end if;
    end if;
  end loop;

  -- 5/7) Employee alerts, goals and achievements.
  for v_row in
    select p.id, p.full_name,
      (select count(*) from public.pre_claims c
       where c.employee_id = p.id and c.status = 'matched'
         and c.matched_at >= date_trunc('week', p_now at time zone v_tz) at time zone v_tz) as week_matched,
      (select count(*) from public.pre_claims c
       where c.employee_id = p.id and c.status = 'matched') as total_matched,
      (select count(distinct (c.matched_at at time zone v_tz)::date)
       from public.pre_claims c
       where c.employee_id = p.id and c.status = 'matched'
         and c.matched_at > p_now - interval '7 days') as active_days,
      (select count(*) from public.pre_claims c
       where c.employee_id = p.id
         and (c.created_at at time zone v_tz)::date = (p_now at time zone v_tz)::date) as today_claims
    from public.profiles p
    where p.company_id = p_company_id and p.role = 'employee' and p.is_active
  loop
    for v_params in
      select jsonb_build_object('id', c.id, 'status', c.status) from public.pre_claims c
      where c.employee_id = v_row.id and c.status in ('matched', 'rejected')
        and coalesce(c.decided_at, c.matched_at, c.created_at) > p_now - interval '30 days'
    loop
      if public.insert_notification(p_company_id, v_row.id, 'employee',
          case when v_params->>'status' = 'matched' then 'claim_matched' else 'claim_rejected' end,
          'normal',
          'claim_' || (v_params->>'status') || ':' || (v_params->>'id'),
          'pre_claim', (v_params->>'id')::uuid, '{}'::jsonb,
          '/employee/history', null, p_now) then v_inserted := v_inserted + 1; end if;
    end loop;

    if v_company.max_daily_claims_per_employee > 1
       and v_row.today_claims >= v_company.max_daily_claims_per_employee - 1 then
      if public.insert_notification(p_company_id, v_row.id, 'employee',
          'daily_limit_near', 'normal', 'daily_limit_near:' || v_today,
          'profile', v_row.id,
          jsonb_build_object('used', v_row.today_claims,
                             'limit', v_company.max_daily_claims_per_employee),
          '/employee', p_now + interval '1 day', p_now)
      then v_inserted := v_inserted + 1; end if;
    end if;

    -- Achievements persist once per period; notification shares the dedupe.
    if v_row.total_matched >= 1 then
      insert into public.employee_achievements (company_id, employee_id, code, period_key, earned_at)
      values (p_company_id, v_row.id, 'first_match', 'all', p_now)
      on conflict (employee_id, code, period_key) do nothing;
    end if;
    if v_row.active_days >= 3 then
      insert into public.employee_achievements (company_id, employee_id, code, period_key, earned_at)
      values (p_company_id, v_row.id, 'activity_streak_3', v_week, p_now)
      on conflict (employee_id, code, period_key) do nothing;
    end if;
    if v_row.week_matched >= v_company.employee_weekly_goal then
      insert into public.employee_achievements (company_id, employee_id, code, period_key, earned_at)
      values (p_company_id, v_row.id, 'weekly_goal', v_week, p_now)
      on conflict (employee_id, code, period_key) do nothing;
      if public.insert_notification(p_company_id, v_row.id, 'employee',
          'goal_reached', 'normal', 'goal_reached:' || v_week,
          'profile', v_row.id,
          jsonb_build_object('matched', v_row.week_matched,
                             'goal', v_company.employee_weekly_goal),
          '/employee', p_now + interval '7 days', p_now)
      then v_inserted := v_inserted + 1; end if;
    end if;
  end loop;

  return v_inserted;
end;
$$;

-- 10) Aggregate retention measurement only: no per-user or sensitive rows.
create or replace function public.alerts_retention_metrics(p_company_id uuid)
returns jsonb
language sql
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'byType', coalesce((
      select jsonb_agg(row_to_json(t)) from (
        select type,
               count(*)::integer as created,
               count(read_at)::integer as opened,
               count(acted_at)::integer as acted,
               count(dismissed_at)::integer as dismissed,
               round(avg(extract(epoch from (acted_at - created_at)))
                     filter (where acted_at is not null))::integer as avg_seconds_to_action
        from public.notifications
        where company_id = p_company_id
        group by type order by type
      ) t), '[]'::jsonb),
    'weeklyActiveManagers', (
      select count(*)::integer from public.profiles
      where company_id = p_company_id and role = 'company_admin' and is_active
        and last_seen_at > now() - interval '7 days'),
    'weeklyActiveEmployees', (
      select count(*)::integer from public.profiles
      where company_id = p_company_id and role = 'employee' and is_active
        and last_seen_at > now() - interval '7 days')
  );
$$;

revoke all on function public.insert_notification(uuid, uuid, text, text, text, text, text, uuid, jsonb, text, timestamptz, timestamptz)
  from public, anon, authenticated;
revoke all on function public.generate_notifications(uuid, boolean, timestamptz)
  from public, anon, authenticated;
revoke all on function public.alerts_retention_metrics(uuid)
  from public, anon, authenticated;
grant execute on function public.generate_notifications(uuid, boolean, timestamptz) to service_role;
grant execute on function public.alerts_retention_metrics(uuid) to service_role;

commit;
