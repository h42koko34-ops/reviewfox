-- AI review-reply drafts with manager approval (items 1-10, 12).
-- Idempotent and additive. Apply on staging first; production requires a
-- separate approved step after a fresh backup. Do not deploy replies code
-- before this migration.
-- Item 11 (publishing to Google) is NOT implemented here: no external reply
-- is ever sent by this schema or code. Copy-manually is the only exit.
begin;

-- 1) Owner reply synced from Google + review version fields.
alter table public.actual_reviews
  add column if not exists owner_reply_comment text,
  add column if not exists owner_reply_state text,
  add column if not exists owner_reply_update_time timestamptz,
  add column if not exists owner_reply_policy_violation text,
  add column if not exists review_update_time timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'actual_reviews_owner_reply_state_check'
                   and conrelid = 'public.actual_reviews'::regclass) then
    alter table public.actual_reviews
      add constraint actual_reviews_owner_reply_state_check
      check (owner_reply_state is null
             or owner_reply_state in ('PENDING', 'APPROVED', 'REJECTED')) not valid;
  end if;
end $$;

create index if not exists actual_reviews_needs_reply_idx
  on public.actual_reviews (company_id, rating, review_date desc)
  where owner_reply_comment is null or owner_reply_state = 'REJECTED';

-- 5/8) Per-company settings, limits and kill switch.
alter table public.companies
  add column if not exists ai_replies_enabled boolean not null default false,
  add column if not exists reply_kill_switch boolean not null default false,
  add column if not exists reply_language text not null default 'auto',
  add column if not exists reply_tone text not null default 'warm',
  add column if not exists reply_signature text,
  add column if not exists reply_contact_channel text,
  add column if not exists reply_daily_limit integer not null default 50,
  add column if not exists reply_monthly_limit integer not null default 500,
  add column if not exists reply_monthly_budget_usd numeric not null default 5;

do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'companies_reply_settings_check'
                   and conrelid = 'public.companies'::regclass) then
    alter table public.companies add constraint companies_reply_settings_check check (
      reply_language in ('auto', 'ar', 'en')
      and reply_tone in ('warm', 'formal', 'concise')
      and reply_daily_limit between 1 and 1000
      and reply_monthly_limit between 1 and 10000
      and reply_monthly_budget_usd >= 0
    ) not valid;
  end if;
end $$;

-- 2) Drafts + audit events. Service-role only; employees and other
-- companies never read drafts through RLS (no policies are created).
create table if not exists public.review_reply_drafts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  review_id uuid not null references public.actual_reviews(id) on delete cascade,
  location_id uuid references public.company_locations(id) on delete set null,
  status text not null default 'draft'
    check (status in ('draft', 'approved', 'copied', 'dismissed', 'superseded',
                      'publish_pending', 'published_pending_google',
                      'published_approved', 'publish_rejected', 'publish_failed')),
  ai_text text not null,
  final_text text not null,
  review_fingerprint text not null,
  final_text_hash text,
  language text not null default 'ar' check (language in ('ar', 'en')),
  escalation text check (escalation is null
    or escalation in ('safety', 'legal', 'medical', 'discrimination', 'threat')),
  validation_issues jsonb not null default '[]'::jsonb,
  model text,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  est_cost_usd numeric not null default 0,
  generation_ms integer,
  edit_ratio numeric,
  created_by uuid references public.profiles(id) on delete set null,
  edited_by uuid references public.profiles(id) on delete set null,
  approved_by uuid references public.profiles(id) on delete set null,
  approved_at timestamptz,
  copied_at timestamptz,
  dismissed_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists review_reply_drafts_company_status_idx
  on public.review_reply_drafts (company_id, status, created_at desc);
create index if not exists review_reply_drafts_review_idx
  on public.review_reply_drafts (review_id, created_at desc);
create index if not exists review_reply_drafts_company_created_idx
  on public.review_reply_drafts (company_id, created_at desc);

create table if not exists public.review_reply_events (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  draft_id uuid references public.review_reply_drafts(id) on delete cascade,
  review_id uuid references public.actual_reviews(id) on delete cascade,
  actor_id uuid references public.profiles(id) on delete set null,
  event text not null check (event in ('generated', 'edited', 'approved',
    'copied', 'dismissed', 'superseded', 'settings_updated', 'limit_blocked')),
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists review_reply_events_company_idx
  on public.review_reply_events (company_id, created_at desc);

alter table public.review_reply_drafts enable row level security;
alter table public.review_reply_events enable row level security;

revoke all on public.review_reply_drafts from anon, authenticated;
revoke all on public.review_reply_events from anon, authenticated;
grant select, insert, update, delete on public.review_reply_drafts to service_role;
grant select, insert, update, delete on public.review_reply_events to service_role;

-- Safe settings columns readable by authenticated company members; the
-- contact channel is a public channel the company approved for replies.
grant select (ai_replies_enabled, reply_kill_switch, reply_language,
              reply_tone, reply_signature, reply_contact_channel,
              reply_daily_limit, reply_monthly_limit, reply_monthly_budget_usd)
  on public.companies to authenticated;
grant select (owner_reply_comment, owner_reply_state, owner_reply_update_time,
              owner_reply_policy_violation, review_update_time)
  on public.actual_reviews to authenticated;

-- 9) Aggregate quality/cost measurement only; no review or draft text.
create or replace function public.reply_quality_metrics(p_company_id uuid)
returns jsonb
language sql
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'drafts', (select count(*)::integer from public.review_reply_drafts
               where company_id = p_company_id),
    'approved', (select count(*)::integer from public.review_reply_drafts
                 where company_id = p_company_id
                   and status in ('approved', 'copied')),
    'copied', (select count(*)::integer from public.review_reply_drafts
               where company_id = p_company_id and status = 'copied'),
    'dismissed', (select count(*)::integer from public.review_reply_drafts
                  where company_id = p_company_id and status = 'dismissed'),
    'acceptedNoEdit', (select count(*)::integer from public.review_reply_drafts
                       where company_id = p_company_id
                         and status in ('approved', 'copied')
                         and coalesce(edit_ratio, 0) <= 0.02),
    'acceptedMinorEdit', (select count(*)::integer from public.review_reply_drafts
                          where company_id = p_company_id
                            and status in ('approved', 'copied')
                            and edit_ratio > 0.02 and edit_ratio <= 0.35),
    'acceptedMajorEdit', (select count(*)::integer from public.review_reply_drafts
                          where company_id = p_company_id
                            and status in ('approved', 'copied')
                            and edit_ratio > 0.35),
    'validationBlocked', (select count(*)::integer from public.review_reply_drafts
                          where company_id = p_company_id
                            and jsonb_array_length(validation_issues) > 0),
    'avgGenerationMs', (select round(avg(generation_ms))::integer
                        from public.review_reply_drafts
                        where company_id = p_company_id and generation_ms is not null),
    'avgDecisionSeconds', (select round(avg(extract(epoch from (approved_at - created_at))))::integer
                           from public.review_reply_drafts
                           where company_id = p_company_id and approved_at is not null),
    'totalEstCostUsd', coalesce((select sum(est_cost_usd)
                                 from public.review_reply_drafts
                                 where company_id = p_company_id), 0),
    'costPerApprovedUsd', (
      select case when count(*) filter (where status in ('approved', 'copied')) > 0
        then round((sum(est_cost_usd)
          / count(*) filter (where status in ('approved', 'copied')))::numeric, 6)
        else null end
      from public.review_reply_drafts where company_id = p_company_id)
  );
$$;

-- 10) Reply follow-up alerts through the existing in-app engine
-- (dedupe/mute/quiet-hours honored by insert_notification). No external
-- channel. Negative-review alerts already link to /dashboard, where the
-- replies tab lives.
create or replace function public.generate_reply_notifications(
  p_company_id uuid,
  p_now timestamptz default now()
) returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_inserted integer := 0;
  v_admin record;
  v_row record;
begin
  if not exists (select 1 from public.companies
                 where id = p_company_id and status = 'active') then
    return 0;
  end if;

  -- Resolve follow-ups whose reason disappeared.
  update public.notifications n set resolved_at = p_now, updated_at = p_now
  where n.company_id = p_company_id and n.resolved_at is null
    and n.dismissed_at is null
    and n.type = 'reply_approved_not_copied'
    and not exists (select 1 from public.review_reply_drafts d
                    where d.id = n.entity_id and d.status = 'approved');

  for v_admin in
    select id from public.profiles
    where company_id = p_company_id and role = 'company_admin' and is_active
  loop
    -- Approved more than a day ago and still not copied.
    for v_row in
      select d.id from public.review_reply_drafts d
      where d.company_id = p_company_id and d.status = 'approved'
        and d.approved_at < p_now - interval '1 day'
    loop
      if public.insert_notification(p_company_id, v_admin.id, 'company_admin',
          'reply_approved_not_copied', 'normal',
          'reply_approved_not_copied:' || v_row.id,
          'review_reply_draft', v_row.id, '{}'::jsonb,
          '/dashboard', null, p_now) then v_inserted := v_inserted + 1; end if;
    end loop;

    -- Google rejected an owner reply (synced state; publishing itself is
    -- a separate future gate and never happens from ReviewFox yet).
    for v_row in
      select r.id, r.rating from public.actual_reviews r
      where r.company_id = p_company_id and r.owner_reply_state = 'REJECTED'
        and r.created_at > p_now - interval '30 days'
    loop
      if public.insert_notification(p_company_id, v_admin.id, 'company_admin',
          'reply_google_rejected', 'high',
          'reply_google_rejected:' || v_row.id,
          'actual_review', v_row.id,
          jsonb_build_object('stars', coalesce(v_row.rating, 0)),
          '/dashboard', null, p_now) then v_inserted := v_inserted + 1; end if;
    end loop;
  end loop;

  return v_inserted;
end;
$$;

revoke all on function public.reply_quality_metrics(uuid)
  from public, anon, authenticated;
revoke all on function public.generate_reply_notifications(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.reply_quality_metrics(uuid) to service_role;
grant execute on function public.generate_reply_notifications(uuid, timestamptz) to service_role;

commit;
