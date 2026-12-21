-- Owner ROI dashboard: explicit branch attribution, financial permission,
-- currency, Google sync state, and server-side period aggregation.
-- Idempotent and additive. Historical rows keep location_id null ("unassigned");
-- no branch is ever guessed for old data.

alter table public.companies
  add column if not exists currency_code text,
  add column if not exists google_last_sync_at timestamptz,
  add column if not exists google_last_sync_status text,
  add column if not exists google_last_sync_error text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'companies_currency_code_chk') then
    alter table public.companies add constraint companies_currency_code_chk
      check (currency_code is null or currency_code ~ '^[A-Z]{3}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'companies_google_sync_status_chk') then
    alter table public.companies add constraint companies_google_sync_status_chk
      check (google_last_sync_status is null or google_last_sync_status in ('ok','error','partial'));
  end if;
end $$;

-- Preserve current owner access when introducing the financial permission;
-- Super Admin can explicitly turn it off afterwards.
update public.companies
   set admin_permissions = '{"can_view_financials":true}'::jsonb || admin_permissions
 where not (admin_permissions ? 'can_view_financials');

alter table public.companies
  alter column admin_permissions set default
    '{"can_add_employees":true,"can_export_excel":false,"can_approve_needs_review":false,"can_edit_reward_amount":true,"can_view_ai_reasoning":true,"can_view_financials":true}'::jsonb;

alter table public.company_locations
  add column if not exists is_active boolean not null default true;

alter table public.profiles
  add column if not exists location_id uuid references public.company_locations(id) on delete set null;
alter table public.pre_claims
  add column if not exists location_id uuid references public.company_locations(id) on delete set null;
alter table public.actual_reviews
  add column if not exists location_id uuid references public.company_locations(id) on delete set null;

create unique index if not exists company_locations_company_google_uidx
  on public.company_locations (company_id, google_location_name)
  where google_location_name is not null;
create index if not exists point_grants_company_granted_idx
  on public.point_grants (company_id, granted_at desc);
create index if not exists point_grants_employee_granted_idx
  on public.point_grants (employee_id, granted_at desc);
create index if not exists pre_claims_company_created_idx
  on public.pre_claims (company_id, created_at desc);
create index if not exists pre_claims_company_matched_idx
  on public.pre_claims (company_id, matched_at desc) where matched_at is not null;
create index if not exists pre_claims_company_location_created_idx
  on public.pre_claims (company_id, location_id, created_at desc);
create index if not exists actual_reviews_company_review_matched_idx
  on public.actual_reviews (company_id, review_date desc, matched_claim_id);
create index if not exists actual_reviews_company_location_review_idx
  on public.actual_reviews (company_id, location_id, review_date desc);
create index if not exists profiles_company_location_idx
  on public.profiles (company_id, location_id) where role = 'employee';
create index if not exists fraud_warning_grants_company_granted_idx
  on public.fraud_warning_grants (company_id, granted_at desc);

-- A location may only be attached inside its own company.
create or replace function public.validate_company_location()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.location_id is not null and not exists (
    select 1 from public.company_locations l
     where l.id = new.location_id and l.company_id = new.company_id
  ) then
    raise exception 'location_id does not belong to company_id';
  end if;
  return new;
end $$;

-- Claim branch is a snapshot of the employee's branch at creation time.
create or replace function public.snapshot_claim_location()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.location_id is null then
    select p.location_id into new.location_id
      from public.profiles p
     where p.id = new.employee_id and p.company_id = new.company_id;
  end if;
  return new;
end $$;

-- A matched review inherits the claim branch only when sync did not already
-- identify the Google location explicitly.
create or replace function public.inherit_review_location()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.location_id is null and new.matched_claim_id is not null then
    select pc.location_id into new.location_id
      from public.pre_claims pc
     where pc.id = new.matched_claim_id and pc.company_id = new.company_id;
  end if;
  return new;
end $$;

drop trigger if exists a_snapshot_claim_location on public.pre_claims;
create trigger a_snapshot_claim_location
  before insert on public.pre_claims
  for each row execute function public.snapshot_claim_location();

drop trigger if exists a_inherit_review_location on public.actual_reviews;
create trigger a_inherit_review_location
  before insert or update of matched_claim_id, location_id on public.actual_reviews
  for each row execute function public.inherit_review_location();

drop trigger if exists z_validate_profile_location on public.profiles;
create trigger z_validate_profile_location
  before insert or update of location_id, company_id on public.profiles
  for each row execute function public.validate_company_location();

drop trigger if exists z_validate_claim_location on public.pre_claims;
create trigger z_validate_claim_location
  before insert or update of location_id, company_id on public.pre_claims
  for each row execute function public.validate_company_location();

drop trigger if exists z_validate_review_location on public.actual_reviews;
create trigger z_validate_review_location
  before insert or update of location_id, company_id on public.actual_reviews
  for each row execute function public.validate_company_location();

-- Safe-column reads for the new fields. Sync error text stays server-only.
grant select (currency_code, google_last_sync_at, google_last_sync_status)
  on public.companies to authenticated;
grant select (location_id) on public.profiles to authenticated;
grant select (location_id) on public.pre_claims to authenticated;
grant select (location_id) on public.actual_reviews to authenticated;
grant select, insert, update, delete on public.company_locations to service_role;

-- ---------------------------------------------------------------------------
-- Period summary. Dates are half-open [from,to). Confirmed reviews are keyed
-- by review_date and require a matched claim; rewards are keyed by the
-- point-grant ledger and use historical snapshots. Claim conversion is a
-- created-in-period cohort with current status.
-- ---------------------------------------------------------------------------
create or replace function public.owner_roi_period_summary(
  p_company_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_include_financials boolean
) returns jsonb
language sql stable security definer set search_path = public as $$
with cohort as (
  select * from public.pre_claims
   where company_id = p_company_id and created_at >= p_from and created_at < p_to
), grants as (
  select * from public.point_grants
   where company_id = p_company_id and granted_at >= p_from and granted_at < p_to
), reviews as (
  select r.*,
         (r.matched_claim_id is not null and exists (
           select 1 from public.pre_claims pc
            where pc.id = r.matched_claim_id and pc.company_id = p_company_id
              and pc.status = 'matched'
         )) as is_confirmed
    from public.actual_reviews r
   where r.company_id = p_company_id
     and coalesce(r.review_date, r.created_at) >= p_from
     and coalesce(r.review_date, r.created_at) < p_to
), agg as (
  select
    (select count(*) from reviews where is_confirmed) as confirmed_reviews,
    (select count(*) from grants) as matched_claims,
    (select coalesce(sum(reward_amount_snapshot),0) from grants) as rewards,
    (select count(*) from cohort) as claims_created,
    (select count(*) from cohort where status = 'matched') as cohort_matched,
    (select count(*) from cohort where status in ('matched','rejected','fraud_flagged','expired')) as cohort_resolved,
    (select count(*) from cohort where status = 'pending') as pending,
    (select count(*) from cohort where status = 'needs_review') as needs_review,
    (select count(*) from cohort where status = 'rejected') as rejected,
    (select count(*) from cohort where status = 'fraud_flagged') as fraud,
    (select count(*) from cohort where status = 'expired') as expired,
    (select count(*) from reviews) as actual_reviews,
    (select count(*) from reviews where not is_confirmed) as unlinked_reviews,
    (select count(*) from reviews where is_suspicious and coalesce(review_queue_status,'open') = 'open') as suspicious_reviews,
    (select count(*) from reviews where rating <= 2) as negative_reviews,
    (select round(avg(rating)::numeric,2) from reviews where rating is not null) as avg_rating,
    (select round(avg(rating)::numeric,2) from reviews where rating is not null and is_confirmed) as avg_confirmed_rating,
    (select count(*) from reviews where rating = 1) as stars1,
    (select count(*) from reviews where rating = 2) as stars2,
    (select count(*) from reviews where rating = 3) as stars3,
    (select count(*) from reviews where rating = 4) as stars4,
    (select count(*) from reviews where rating = 5) as stars5
)
select jsonb_build_object(
  'confirmedReviews', confirmed_reviews,
  'matchedClaims', matched_claims,
  'rewards', case when p_include_financials then rewards else null end,
  'costPerMatched', case when p_include_financials and matched_claims > 0
    then round(rewards / matched_claims, 2) else null end,
  'rewardsPerConfirmedReview', case when p_include_financials and confirmed_reviews > 0
    then round(rewards / confirmed_reviews, 2) else null end,
  'linkRate', case when matched_claims > 0
    then round(confirmed_reviews::numeric / matched_claims, 4) else null end,
  'claimsCreated', claims_created,
  'cohortMatched', cohort_matched,
  'cohortResolved', cohort_resolved,
  'resolvedConversion', case when cohort_resolved > 0
    then round(cohort_matched::numeric / cohort_resolved, 4) else null end,
  'completionRate', case when claims_created > 0
    then round(cohort_matched::numeric / claims_created, 4) else null end,
  'pending', pending,
  'needsReview', needs_review,
  'rejected', rejected,
  'fraud', fraud,
  'expired', expired,
  'actualReviews', actual_reviews,
  'unlinkedReviews', unlinked_reviews,
  'suspiciousReviews', suspicious_reviews,
  'negativeReviews', negative_reviews,
  'averageRating', avg_rating,
  'averageConfirmedRating', avg_confirmed_rating,
  'ratingDistribution', jsonb_build_object('1',stars1,'2',stars2,'3',stars3,'4',stars4,'5',stars5)
) from agg;
$$;

create or replace function public.owner_roi_dashboard(
  p_company_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_prev_from timestamptz,
  p_prev_to timestamptz,
  p_include_financials boolean
) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_company public.companies%rowtype;
  v_bucket interval;
  v_result jsonb;
begin
  if p_from is null or p_to is null or p_to <= p_from then
    raise exception 'invalid ROI period';
  end if;
  select * into v_company from public.companies where id = p_company_id;
  if not found then raise exception 'company not found'; end if;
  v_bucket := case when p_to - p_from <= interval '62 days'
    then interval '1 day' else interval '7 days' end;

  with current_summary as (
    select public.owner_roi_period_summary(p_company_id,p_from,p_to,p_include_financials) as s
  ), previous_summary as (
    select public.owner_roi_period_summary(p_company_id,p_prev_from,p_prev_to,p_include_financials) as s
  ), buckets as (
    select generate_series(
      date_trunc(case when v_bucket = interval '1 day' then 'day' else 'week' end,
                 p_from at time zone coalesce(v_company.timezone,'Africa/Cairo'))
        at time zone coalesce(v_company.timezone,'Africa/Cairo'),
      p_to - interval '1 microsecond', v_bucket) as bucket_start
  ), trend as (
    select coalesce(jsonb_agg(jsonb_build_object(
      'bucketStart', b.bucket_start,
      'claimsCreated', (select count(*) from public.pre_claims pc
        where pc.company_id=p_company_id and pc.created_at>=greatest(b.bucket_start,p_from)
          and pc.created_at<least(b.bucket_start+v_bucket,p_to)),
      'matchedClaims', (select count(*) from public.point_grants g
        where g.company_id=p_company_id and g.granted_at>=greatest(b.bucket_start,p_from)
          and g.granted_at<least(b.bucket_start+v_bucket,p_to)),
      'confirmedReviews', (select count(*) from public.actual_reviews r
        join public.pre_claims pc on pc.id=r.matched_claim_id and pc.company_id=p_company_id and pc.status='matched'
        where r.company_id=p_company_id
          and coalesce(r.review_date,r.created_at)>=greatest(b.bucket_start,p_from)
          and coalesce(r.review_date,r.created_at)<least(b.bucket_start+v_bucket,p_to)),
      'rewards', case when p_include_financials then
        (select coalesce(sum(g.reward_amount_snapshot),0) from public.point_grants g
          where g.company_id=p_company_id and g.granted_at>=greatest(b.bucket_start,p_from)
            and g.granted_at<least(b.bucket_start+v_bucket,p_to)) else null end
    ) order by b.bucket_start), '[]'::jsonb) as rows from buckets b
  ), employee_ids as (
    select id as employee_id from public.profiles
     where company_id=p_company_id and role='employee'
    union select employee_id from public.pre_claims
     where company_id=p_company_id and created_at>=p_from and created_at<p_to
    union select employee_id from public.point_grants
     where company_id=p_company_id and granted_at>=p_from and granted_at<p_to
  ), employees as (
    select e.employee_id,
      coalesce(p.full_name, 'Former employee') as full_name,
      (p.id is null) as is_former,
      coalesce(p.is_active,false) as is_active,
      p.location_id,
      l.name as location_name,
      coalesce(p.points,0) as points,
      coalesce(p.fraud_warnings,0) as fraud_warnings,
      (select count(*) from public.pre_claims pc where pc.company_id=p_company_id
        and pc.employee_id=e.employee_id and pc.created_at>=p_from and pc.created_at<p_to) as claims_created,
      (select count(*) from public.pre_claims pc where pc.company_id=p_company_id
        and pc.employee_id=e.employee_id and pc.created_at>=p_from and pc.created_at<p_to
        and pc.status='matched') as cohort_matched,
      (select count(*) from public.pre_claims pc where pc.company_id=p_company_id
        and pc.employee_id=e.employee_id and pc.created_at>=p_from and pc.created_at<p_to
        and pc.status in ('matched','rejected','fraud_flagged','expired')) as cohort_resolved,
      (select count(*) from public.pre_claims pc where pc.company_id=p_company_id
        and pc.employee_id=e.employee_id and pc.created_at>=p_from and pc.created_at<p_to
        and pc.status='fraud_flagged') as fraud,
      (select count(*) from public.point_grants g where g.company_id=p_company_id
        and g.employee_id=e.employee_id and g.granted_at>=p_from and g.granted_at<p_to) as matched_claims,
      (select coalesce(sum(g.reward_amount_snapshot),0) from public.point_grants g
        where g.company_id=p_company_id and g.employee_id=e.employee_id
          and g.granted_at>=p_from and g.granted_at<p_to) as rewards,
      (select max(pc.created_at) from public.pre_claims pc
        where pc.company_id=p_company_id and pc.employee_id=e.employee_id) as last_claim_at
    from employee_ids e
    left join public.profiles p on p.id=e.employee_id and p.company_id=p_company_id
    left join public.company_locations l on l.id=p.location_id
  ), employee_rows as (
    select coalesce(jsonb_agg(jsonb_build_object(
      'employeeId', employee_id, 'fullName', full_name, 'isFormer', is_former,
      'isActive', is_active, 'locationId', location_id, 'locationName', location_name,
      'points', points, 'fraudWarnings', fraud_warnings,
      'claimsCreated', claims_created, 'cohortMatched', cohort_matched,
      'cohortResolved', cohort_resolved,
      'resolvedConversion', case when cohort_resolved>0
        then round(cohort_matched::numeric/cohort_resolved,4) else null end,
      'fraud', fraud, 'matchedClaims', matched_claims,
      'rewards', case when p_include_financials then rewards else null end,
      'lastClaimAt', last_claim_at,
      'smallSample', cohort_resolved < 5
    ) order by matched_claims desc,
      case when cohort_resolved>0 then cohort_matched::numeric/cohort_resolved else -1 end desc,
      claims_created desc, full_name), '[]'::jsonb) as rows,
    (select jsonb_build_object('employeeId',employee_id,'fullName',full_name,
        'matchedClaims',matched_claims,'cohortResolved',cohort_resolved,
        'resolvedConversion',round(cohort_matched::numeric/cohort_resolved,4))
       from employees where cohort_resolved>=5 and matched_claims>0
       order by matched_claims desc,
         cohort_matched::numeric/cohort_resolved desc limit 1) as best
    from employees
  ), location_keys as (
    select id as location_id, name, google_location_name, google_review_url,
           google_place_id, is_active, false as is_unassigned
      from public.company_locations where company_id=p_company_id
    union all
    select null, 'Unassigned', null, null, null, true, true
     where exists (select 1 from public.pre_claims where company_id=p_company_id and location_id is null)
        or exists (select 1 from public.actual_reviews where company_id=p_company_id and location_id is null)
        or exists (select 1 from public.profiles where company_id=p_company_id and role='employee' and location_id is null)
  ), locations as (
    select k.*,
      (select count(*) from public.profiles p where p.company_id=p_company_id
        and p.role='employee' and p.location_id is not distinct from k.location_id) as employee_count,
      (select count(*) from public.pre_claims pc where pc.company_id=p_company_id
        and pc.location_id is not distinct from k.location_id
        and pc.created_at>=p_from and pc.created_at<p_to) as claims_created,
      (select count(*) from public.pre_claims pc where pc.company_id=p_company_id
        and pc.location_id is not distinct from k.location_id
        and pc.created_at>=p_from and pc.created_at<p_to and pc.status='matched') as cohort_matched,
      (select count(*) from public.pre_claims pc where pc.company_id=p_company_id
        and pc.location_id is not distinct from k.location_id
        and pc.created_at>=p_from and pc.created_at<p_to
        and pc.status in ('matched','rejected','fraud_flagged','expired')) as cohort_resolved,
      (select count(*) from public.pre_claims pc where pc.company_id=p_company_id
        and pc.location_id is not distinct from k.location_id
        and pc.created_at>=p_from and pc.created_at<p_to and pc.status='fraud_flagged') as fraud,
      (select count(*) from public.point_grants g join public.pre_claims pc on pc.id=g.claim_id
        where g.company_id=p_company_id and pc.location_id is not distinct from k.location_id
          and g.granted_at>=p_from and g.granted_at<p_to) as matched_claims,
      (select coalesce(sum(g.reward_amount_snapshot),0)
         from public.point_grants g join public.pre_claims pc on pc.id=g.claim_id
        where g.company_id=p_company_id and pc.location_id is not distinct from k.location_id
          and g.granted_at>=p_from and g.granted_at<p_to) as rewards,
      (select count(*) from public.actual_reviews r
         join public.pre_claims pc on pc.id=r.matched_claim_id and pc.company_id=p_company_id and pc.status='matched'
        where r.company_id=p_company_id
          and coalesce(r.location_id,pc.location_id) is not distinct from k.location_id
          and coalesce(r.review_date,r.created_at)>=p_from
          and coalesce(r.review_date,r.created_at)<p_to) as confirmed_reviews,
      (select max(pc.created_at) from public.pre_claims pc
        where pc.company_id=p_company_id and pc.location_id is not distinct from k.location_id) as last_claim_at
    from location_keys k
  ), location_rows as (
    select coalesce(jsonb_agg(jsonb_build_object(
      'locationId', location_id, 'name', name, 'isUnassigned', is_unassigned,
      'isActive', is_active, 'googleLocationName', google_location_name,
      'googleReviewUrl', google_review_url, 'googlePlaceId', google_place_id,
      'employeeCount', employee_count, 'claimsCreated', claims_created,
      'cohortMatched', cohort_matched, 'cohortResolved', cohort_resolved,
      'resolvedConversion', case when cohort_resolved>0
        then round(cohort_matched::numeric/cohort_resolved,4) else null end,
      'fraud', fraud, 'matchedClaims', matched_claims,
      'confirmedReviews', confirmed_reviews,
      'rewards', case when p_include_financials then rewards else null end,
      'lastClaimAt', last_claim_at, 'smallSample', cohort_resolved < 5
    ) order by is_unassigned, matched_claims desc, claims_created desc, name), '[]'::jsonb) as rows,
    (select jsonb_build_object('locationId',location_id,'name',name,
        'matchedClaims',matched_claims,'cohortResolved',cohort_resolved,
        'resolvedConversion',round(cohort_matched::numeric/cohort_resolved,4))
       from locations where not is_unassigned and cohort_resolved>=5 and matched_claims>0
       order by matched_claims desc,
         cohort_matched::numeric/cohort_resolved desc limit 1) as best
    from locations
  ), payroll as (
    select coalesce(jsonb_agg(jsonb_build_object(
      'employeeId', employee_id, 'fullName', full_name, 'isFormer', is_former,
      'matchedCount', matched_claims,
      'totalReward', case when p_include_financials then rewards else null end
    ) order by full_name), '[]'::jsonb) as rows
    from employees
  ), actionable as (
    select
      (select count(*) from public.pre_claims where company_id=p_company_id
        and status in ('pending','needs_review','fraud_flagged'))
      + (select count(*) from public.actual_reviews where company_id=p_company_id
          and is_suspicious and matched_claim_id is null
          and coalesce(review_queue_status,'open')='open') as total,
      (select min(created_at) from (
        select created_at from public.pre_claims where company_id=p_company_id
          and status in ('pending','needs_review','fraud_flagged')
        union all
        select created_at from public.actual_reviews where company_id=p_company_id
          and is_suspicious and matched_claim_id is null
          and coalesce(review_queue_status,'open')='open'
      ) q) as oldest_at
  ), alert_rows as (
    select coalesce(jsonb_agg(alert order by severity_rank, code), '[]'::jsonb) as rows
    from (
      select 1 as severity_rank, 'old_actionable' as code,
        jsonb_build_object('code','old_actionable','severity','high','count',a.total,
          'oldestAt',a.oldest_at,'action','queue') as alert
        from actionable a where a.oldest_at < now() - interval '72 hours'
      union all
      select 2, 'negative_reviews',
        jsonb_build_object('code','negative_reviews','severity','medium',
          'count',count(*),'action','queue')
        from public.actual_reviews
       where company_id=p_company_id and rating<=2
         and coalesce(review_date,created_at)>=now()-interval '7 days'
       having count(*) > 0
      union all
      select 1, 'google_not_connected',
        jsonb_build_object('code','google_not_connected','severity','high','count',1,'action','google')
       where v_company.google_connected_email is null
      union all
      select 2, 'google_sync_stale',
        jsonb_build_object('code','google_sync_stale','severity','medium','count',1,
          'lastSyncAt',v_company.google_last_sync_at,'action','google')
       where v_company.google_connected_email is not null
         and (v_company.google_last_sync_at is null
              or v_company.google_last_sync_at < now()-interval '48 hours')
      union all
      select 1, 'google_sync_error',
        jsonb_build_object('code','google_sync_error','severity','high','count',1,
          'lastSyncAt',v_company.google_last_sync_at,'action','google')
       where v_company.google_last_sync_status in ('error','partial')
      union all
      select 3, 'inactive_employees',
        jsonb_build_object('code','inactive_employees','severity','low','count',count(*),'action','employees')
        from employees where is_active and not is_former
         and (last_claim_at is null or last_claim_at < now()-interval '14 days')
       having count(*) > 0
      union all
      select 3, 'inactive_locations',
        jsonb_build_object('code','inactive_locations','severity','low','count',count(*),'action','locations')
        from locations where is_active and not is_unassigned
         and (last_claim_at is null or last_claim_at < now()-interval '14 days')
       having count(*) > 0
      union all
      select 2, 'fraud_spike',
        jsonb_build_object('code','fraud_spike','severity','medium',
          'count',(c.s->>'fraud')::integer,'action','queue')
        from current_summary c, previous_summary p
       where (c.s->>'fraud')::integer >= 3
         and (c.s->>'fraud')::integer > 2 * greatest((p.s->>'fraud')::integer,1)
    ) alerts
  )
  select jsonb_build_object(
    'companyId', p_company_id,
    'currencyCode', v_company.currency_code,
    'timezone', coalesce(v_company.timezone,'Africa/Cairo'),
    'includeFinancials', p_include_financials,
    'period', jsonb_build_object('from',p_from,'to',p_to,
      'previousFrom',p_prev_from,'previousTo',p_prev_to),
    'summary', (select s from current_summary),
    'previousSummary', (select s from previous_summary),
    'actionableNow', (select total from actionable),
    'oldestActionableAt', (select oldest_at from actionable),
    'trend', (select rows from trend),
    'employees', (select rows from employee_rows),
    'bestEmployee', (select best from employee_rows),
    'locations', (select rows from location_rows),
    'bestLocation', (select best from location_rows),
    'payroll', (select rows from payroll),
    'alerts', (select rows from alert_rows),
    'google', jsonb_build_object(
      'connected', v_company.google_connected_email is not null,
      'connectedEmail', v_company.google_connected_email,
      'lastSyncAt', v_company.google_last_sync_at,
      'lastSyncStatus', v_company.google_last_sync_status)
  ) into v_result;
  return v_result;
end $$;

-- Super Admin platform view: period totals without mixing currencies.
create or replace function public.owner_roi_platform(
  p_from timestamptz,
  p_to timestamptz
) returns jsonb
language sql stable security definer set search_path = public as $$
with rewards_by_currency as (
  select coalesce(c.currency_code,'UNSET') as currency_code,
         count(g.id) as matched_claims,
         coalesce(sum(g.reward_amount_snapshot),0) as rewards
    from public.companies c
    left join public.point_grants g
      on g.company_id=c.id and g.granted_at>=p_from and g.granted_at<p_to
   group by coalesce(c.currency_code,'UNSET')
), inactive as (
  select c.id, c.name, c.google_connected_email,
         (select max(pc.created_at) from public.pre_claims pc where pc.company_id=c.id) as last_claim_at
    from public.companies c
   where c.status='active'
     and not exists (select 1 from public.pre_claims pc
                      where pc.company_id=c.id and pc.created_at>=now()-interval '30 days')
)
select jsonb_build_object(
  'period', jsonb_build_object('from',p_from,'to',p_to),
  'activeCompanies', (select count(*) from public.companies where status='active'),
  'suspendedCompanies', (select count(*) from public.companies where status='suspended'),
  'claimsCreated', (select count(*) from public.pre_claims where created_at>=p_from and created_at<p_to),
  'matchedClaims', (select count(*) from public.point_grants where granted_at>=p_from and granted_at<p_to),
  'confirmedReviews', (select count(*) from public.actual_reviews r
      join public.pre_claims pc on pc.id=r.matched_claim_id and pc.company_id=r.company_id and pc.status='matched'
     where coalesce(r.review_date,r.created_at)>=p_from and coalesce(r.review_date,r.created_at)<p_to),
  'fraudClaims', (select count(*) from public.pre_claims
     where created_at>=p_from and created_at<p_to and status='fraud_flagged'),
  'suspiciousOpen', (select count(*) from public.actual_reviews
     where is_suspicious and matched_claim_id is null and coalesce(review_queue_status,'open')='open'),
  'rewardsByCurrency', coalesce((select jsonb_agg(jsonb_build_object(
      'currencyCode',currency_code,'matchedClaims',matched_claims,'rewards',rewards)
      order by currency_code) from rewards_by_currency), '[]'::jsonb),
  'inactiveCompanies', coalesce((select jsonb_agg(jsonb_build_object(
      'companyId',id,'name',name,'googleConnected',google_connected_email is not null,
      'lastClaimAt',last_claim_at) order by name) from inactive), '[]'::jsonb)
);
$$;

revoke all on function public.validate_company_location() from public, anon, authenticated;
revoke all on function public.snapshot_claim_location() from public, anon, authenticated;
revoke all on function public.inherit_review_location() from public, anon, authenticated;
revoke all on function public.owner_roi_period_summary(uuid,timestamptz,timestamptz,boolean)
  from public, anon, authenticated;
revoke all on function public.owner_roi_dashboard(uuid,timestamptz,timestamptz,timestamptz,timestamptz,boolean)
  from public, anon, authenticated;
revoke all on function public.owner_roi_platform(timestamptz,timestamptz)
  from public, anon, authenticated;
grant execute on function public.owner_roi_dashboard(uuid,timestamptz,timestamptz,timestamptz,timestamptz,boolean)
  to service_role;
grant execute on function public.owner_roi_platform(timestamptz,timestamptz)
  to service_role;
