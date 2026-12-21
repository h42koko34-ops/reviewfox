-- Manager review queue: weak AI candidates, suspicious-review handling,
-- decision reasons/timing in the atomic claim transition, prioritized queue
-- and operational metrics. Apply on staging first; production application is
-- a separate approved step. Idempotent.

alter table public.actual_reviews
  add column if not exists candidate_claim_id uuid references public.pre_claims (id) on delete set null,
  add column if not exists review_queue_status text not null default 'open',
  add column if not exists reviewed_by uuid references public.profiles (id) on delete set null,
  add column if not exists reviewed_at timestamptz,
  add column if not exists review_reason text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'actual_reviews_queue_status_check'
       and conrelid = 'public.actual_reviews'::regclass
  ) then
    alter table public.actual_reviews
      add constraint actual_reviews_queue_status_check
      check (review_queue_status in ('open', 'resolved', 'dismissed'));
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'actual_reviews_review_reason_length_check'
       and conrelid = 'public.actual_reviews'::regclass
  ) then
    alter table public.actual_reviews
      add constraint actual_reviews_review_reason_length_check
      check (review_reason is null or char_length(review_reason) <= 500);
  end if;
end $$;

update public.actual_reviews
   set candidate_claim_id = coalesce(candidate_claim_id, matched_claim_id),
       review_queue_status = case
         when matched_claim_id is not null then 'resolved'
         else review_queue_status
       end
 where candidate_claim_id is null or matched_claim_id is not null;

create index if not exists actual_reviews_candidate_claim_idx
  on public.actual_reviews (company_id, candidate_claim_id)
  where candidate_claim_id is not null;
create index if not exists actual_reviews_suspicious_queue_idx
  on public.actual_reviews (company_id, review_queue_status, created_at)
  where is_suspicious and matched_claim_id is null and candidate_claim_id is null;
create index if not exists pre_claims_company_queue_idx
  on public.pre_claims (company_id, status, created_at);
create index if not exists audit_logs_entity_created_idx
  on public.audit_logs (company_id, entity_type, entity_id, created_at desc);

grant select (candidate_claim_id, review_queue_status, reviewed_by, reviewed_at, review_reason)
  on public.actual_reviews to authenticated;

comment on column public.actual_reviews.candidate_claim_id is
  'Best AI candidate claim, including confidence below 70; matched_claim_id remains the confirmed/decided link.';
comment on column public.actual_reviews.review_queue_status is
  'Manager handling state for suspicious reviews: open, resolved, or dismissed.';

-- Replace the transition RPC with a reason/timing-aware version. Existing
-- named-argument calls with four arguments keep working via defaults.
drop function if exists public.transition_claim_status(uuid, uuid, text, uuid);
create or replace function public.transition_claim_status(
  p_claim_id uuid,
  p_company_id uuid,
  p_to text,
  p_actor uuid default null,
  p_reason text default null,
  p_decision_ms integer default null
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
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  if p_to not in ('pending','matched','needs_review','rejected','fraud_flagged','expired') then
    return jsonb_build_object('ok', false, 'error', 'INVALID_TRANSITION');
  end if;
  if v_reason is not null and char_length(v_reason) > 500 then
    return jsonb_build_object('ok', false, 'error', 'REASON_TOO_LONG');
  end if;
  if p_decision_ms is not null and (p_decision_ms < 0 or p_decision_ms > 3600000) then
    return jsonb_build_object('ok', false, 'error', 'INVALID_DECISION_MS');
  end if;

  select * into v_claim from public.pre_claims
   where id = p_claim_id and company_id = p_company_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'NOT_FOUND');
  end if;
  v_from := v_claim.status::text;
  if v_from = p_to then
    return jsonb_build_object('ok', true, 'from', v_from, 'idempotent', true);
  end if;
  if not (
    (v_from = 'pending'       and p_to in ('matched','needs_review','rejected','fraud_flagged','expired')) or
    (v_from = 'needs_review'  and p_to in ('matched','rejected','fraud_flagged','expired')) or
    (v_from = 'fraud_flagged' and p_to in ('matched','rejected')) or
    (v_from = 'matched'       and p_to = 'rejected')
  ) then
    return jsonb_build_object('ok', false, 'error', 'INVALID_TRANSITION', 'from', v_from);
  end if;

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
    -- Consequential manager decisions must carry a reason: fraud adds a
    -- warning; rejecting a matched claim removes a point/reward.
    if v_reason is null and (p_to = 'fraud_flagged' or (v_from = 'matched' and p_to = 'rejected')) then
      return jsonb_build_object('ok', false, 'error', 'REASON_REQUIRED', 'from', v_from);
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

  perform set_config('reviewfox.claim_transition', 'off', true);

  -- A manager decision closes linked suspicious-review work items. Confirm
  -- the match link only on approval; rejection/fraud keeps candidate history.
  if p_actor is not null and p_to in ('matched', 'rejected', 'fraud_flagged') then
    update public.actual_reviews set
      matched_claim_id = case when p_to = 'matched' then v_claim.id else matched_claim_id end,
      candidate_claim_id = coalesce(candidate_claim_id, v_claim.id),
      review_queue_status = 'resolved',
      reviewed_by = p_actor,
      reviewed_at = now(),
      review_reason = v_reason
     where company_id = p_company_id
       and (matched_claim_id = v_claim.id or candidate_claim_id = v_claim.id);
  end if;

  insert into public.audit_logs (company_id, actor_id, action, entity_type, entity_id, details)
  values (p_company_id, p_actor, 'claim_transition', 'pre_claim', v_claim.id,
          jsonb_build_object(
            'from', v_from,
            'to', p_to,
            'reason', v_reason,
            'decision_ms', p_decision_ms
          ));
  return jsonb_build_object('ok', true, 'from', v_from);
end $$;

revoke all on function public.transition_claim_status(uuid, uuid, text, uuid, text, integer)
  from public, anon, authenticated;
grant execute on function public.transition_claim_status(uuid, uuid, text, uuid, text, integer)
  to service_role;

-- Close/dismiss a suspicious review that has no claim decision attached.
create or replace function public.resolve_suspicious_review(
  p_review_id uuid,
  p_company_id uuid,
  p_actor uuid,
  p_status text,
  p_reason text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_review public.actual_reviews%rowtype;
  v_actor_role public.user_role;
  v_actor_company uuid;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  if p_status not in ('resolved', 'dismissed') or v_reason is null or char_length(v_reason) > 500 then
    return jsonb_build_object('ok', false, 'error', 'INVALID_REVIEW_RESOLUTION');
  end if;
  select role, company_id into v_actor_role, v_actor_company
    from public.profiles where id = p_actor;
  if not found or not (
    v_actor_role = 'super_admin'
    or (v_actor_role = 'company_admin' and v_actor_company = p_company_id)
  ) then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;

  select * into v_review from public.actual_reviews
   where id = p_review_id and company_id = p_company_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'NOT_FOUND');
  end if;
  if not v_review.is_suspicious then
    return jsonb_build_object('ok', false, 'error', 'NOT_SUSPICIOUS');
  end if;
  if v_review.review_queue_status = p_status then
    return jsonb_build_object('ok', true, 'idempotent', true);
  end if;
  if v_review.review_queue_status <> 'open' then
    return jsonb_build_object('ok', false, 'error', 'ALREADY_HANDLED');
  end if;

  update public.actual_reviews set
    review_queue_status = p_status,
    reviewed_by = p_actor,
    reviewed_at = now(),
    review_reason = v_reason
   where id = v_review.id;

  insert into public.audit_logs (company_id, actor_id, action, entity_type, entity_id, details)
  values (p_company_id, p_actor, 'suspicious_review_handled', 'actual_review', v_review.id,
          jsonb_build_object('from', 'open', 'to', p_status, 'reason', v_reason));
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public.resolve_suspicious_review(uuid, uuid, uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.resolve_suspicious_review(uuid, uuid, uuid, text, text)
  to service_role;

-- Prioritized manager queue. Service-role only; the server action derives
-- p_company_id from the verified manager profile. Raw phone/device/GPS/code
-- values never leave this function—only repeat counts and presence flags.
create or replace function public.manager_review_queue(
  p_company_id uuid,
  p_status text default 'actionable',
  p_priority integer default null,
  p_employee_id uuid default null,
  p_search text default null,
  p_from timestamptz default null,
  p_to timestamptz default null,
  p_limit integer default 20,
  p_offset integer default 0
) returns jsonb
language sql stable security definer set search_path = public as $$
with params as (
  select
    least(greatest(coalesce(p_limit, 20), 1), 100) as lim,
    greatest(coalesce(p_offset, 0), 0) as off,
    nullif(btrim(coalesce(p_search, '')), '') as q
),
claim_items as (
  select
    'claim'::text as item_type,
    c.id as item_id,
    c.created_at as waiting_since,
    case
      when c.status = 'fraud_flagged' or coalesce(r.is_suspicious, false) then 0
      when c.status = 'needs_review' then 1
      when c.status = 'pending' and (
        (r.id is not null and coalesce(r.ai_confidence, 0) < 70)
        or c.created_at < now() - interval '72 hours'
      ) then 2
      else 3
    end as priority,
    r.ai_confidence,
    jsonb_build_object(
      'itemType', 'claim',
      'id', c.id,
      'claim', jsonb_build_object(
        'id', c.id,
        'employeeId', c.employee_id,
        'employeeName', e.full_name,
        'expectedClientName', c.expected_client_name,
        'ocrCapturedName', c.ocr_captured_name,
        'invoiceNumber', c.invoice_number,
        'invoiceTimestamp', c.invoice_timestamp,
        'locationZone', c.location_zone,
        'quickTags', c.quick_tags,
        'serviceNotes', left(c.service_notes, 500),
        'status', c.status,
        'createdAt', c.created_at,
        'decidedBy', c.decided_by,
        'decidedAt', c.decided_at,
        'rewardAmountSnapshot', c.reward_amount_snapshot
      ),
      'review', case when r.id is null then null else jsonb_build_object(
        'id', r.id,
        'reviewerName', r.reviewer_name,
        'reviewText', left(r.review_text, 2000),
        'rating', r.rating,
        'reviewDate', r.review_date,
        'matchedClaimId', r.matched_claim_id,
        'candidateClaimId', r.candidate_claim_id,
        'aiConfidence', r.ai_confidence,
        'aiReasoningAr', r.ai_reasoning_ar,
        'aiReasoningEn', r.ai_reasoning_en,
        'isSuspicious', r.is_suspicious,
        'queueStatus', r.review_queue_status,
        'createdAt', r.created_at
      ) end,
      'employeeContext', jsonb_build_object(
        'points', e.points,
        'fraudWarnings', e.fraud_warnings,
        'claims30d', coalesce(stats.claims_30d, 0),
        'matched30d', coalesce(stats.matched_30d, 0),
        'rejected30d', coalesce(stats.rejected_30d, 0),
        'fraud30d', coalesce(stats.fraud_30d, 0),
        'claimsToday', coalesce(stats.claims_today, 0)
      ),
      'signals', jsonb_build_object(
        'phoneRepeatCount', case when c.client_phone is null then 0 else (
          select count(*) from public.pre_claims x
           where x.company_id = c.company_id and x.client_phone = c.client_phone
        ) end,
        'deviceRepeatCount', case when c.client_device_hash is null then 0 else (
          select count(*) from public.pre_claims x
           where x.company_id = c.company_id and x.client_device_hash = c.client_device_hash
        ) end,
        'codeInReview', case when r.id is null then false else (
          (c.verification_code is not null and length(btrim(c.verification_code)) >= 3
            and position(lower(btrim(c.verification_code)) in lower(coalesce(r.review_text, ''))) > 0)
          or (e.employee_promo_code is not null and length(btrim(e.employee_promo_code)) >= 3
            and position(lower(btrim(e.employee_promo_code)) in lower(coalesce(r.review_text, ''))) > 0)
          or (e.desk_number is not null and length(btrim(e.desk_number)) >= 3
            and position(lower(btrim(e.desk_number)) in lower(coalesce(r.review_text, ''))) > 0)
        ) end,
        'hasVerificationCode', c.verification_code is not null,
        'hasLocationZone', c.location_zone is not null
      ),
      'auditTrail', coalesce(trail.items, '[]'::jsonb)
    ) as payload
  from public.pre_claims c
  join public.profiles e on e.id = c.employee_id and e.company_id = c.company_id
  left join lateral (
    select ar.*
      from public.actual_reviews ar
     where ar.company_id = c.company_id
       and (ar.matched_claim_id = c.id or ar.candidate_claim_id = c.id)
     order by ar.is_suspicious desc, ar.ai_confidence desc nulls last, ar.created_at desc
     limit 1
  ) r on true
  left join lateral (
    select
      count(*) filter (where x.created_at >= now() - interval '30 days') as claims_30d,
      count(*) filter (where x.created_at >= now() - interval '30 days' and x.status = 'matched') as matched_30d,
      count(*) filter (where x.created_at >= now() - interval '30 days' and x.status = 'rejected') as rejected_30d,
      count(*) filter (where x.created_at >= now() - interval '30 days' and x.status = 'fraud_flagged') as fraud_30d,
      count(*) filter (where x.created_at >= date_trunc('day', now())) as claims_today
      from public.pre_claims x
     where x.company_id = c.company_id and x.employee_id = c.employee_id
  ) stats on true
  left join lateral (
    select jsonb_agg(jsonb_build_object(
      'id', a.id,
      'actorId', a.actor_id,
      'actorName', actor.full_name,
      'action', a.action,
      'from', a.details->>'from',
      'to', a.details->>'to',
      'reason', a.details->>'reason',
      'createdAt', a.created_at
    ) order by a.created_at desc) as items
      from (
        select * from public.audit_logs al
         where al.company_id = c.company_id
           and al.entity_type = 'pre_claim'
           and al.entity_id = c.id
         order by al.created_at desc
         limit 10
      ) a
      left join public.profiles actor on actor.id = a.actor_id
  ) trail on true
  where c.company_id = p_company_id
    and (
      p_status = 'all'
      or (p_status = 'actionable' and c.status in ('fraud_flagged', 'needs_review', 'pending'))
      or c.status::text = p_status
    )
    and (p_employee_id is null or c.employee_id = p_employee_id)
    and (p_from is null or c.created_at >= p_from)
    and (p_to is null or c.created_at < p_to)
    and (
      (select q from params) is null
      or c.expected_client_name ilike '%' || replace(replace((select q from params), '%', '\%'), '_', '\_') || '%'
      or c.invoice_number ilike '%' || replace(replace((select q from params), '%', '\%'), '_', '\_') || '%'
      or e.full_name ilike '%' || replace(replace((select q from params), '%', '\%'), '_', '\_') || '%'
      or coalesce(r.reviewer_name, '') ilike '%' || replace(replace((select q from params), '%', '\%'), '_', '\_') || '%'
    )
),
review_items as (
  select
    'suspicious_review'::text as item_type,
    r.id as item_id,
    r.created_at as waiting_since,
    2 as priority,
    r.ai_confidence,
    jsonb_build_object(
      'itemType', 'suspicious_review',
      'id', r.id,
      'claim', null,
      'review', jsonb_build_object(
        'id', r.id,
        'reviewerName', r.reviewer_name,
        'reviewText', left(r.review_text, 2000),
        'rating', r.rating,
        'reviewDate', r.review_date,
        'matchedClaimId', r.matched_claim_id,
        'candidateClaimId', r.candidate_claim_id,
        'aiConfidence', r.ai_confidence,
        'aiReasoningAr', r.ai_reasoning_ar,
        'aiReasoningEn', r.ai_reasoning_en,
        'isSuspicious', r.is_suspicious,
        'queueStatus', r.review_queue_status,
        'createdAt', r.created_at
      ),
      'employeeContext', null,
      'signals', jsonb_build_object(
        'phoneRepeatCount', 0,
        'deviceRepeatCount', 0,
        'codeInReview', false,
        'hasVerificationCode', false,
        'hasLocationZone', false
      ),
      'auditTrail', coalesce(trail.items, '[]'::jsonb)
    ) as payload
  from public.actual_reviews r
  left join lateral (
    select jsonb_agg(jsonb_build_object(
      'id', a.id,
      'actorId', a.actor_id,
      'actorName', actor.full_name,
      'action', a.action,
      'from', a.details->>'from',
      'to', a.details->>'to',
      'reason', a.details->>'reason',
      'createdAt', a.created_at
    ) order by a.created_at desc) as items
      from (
        select * from public.audit_logs al
         where al.company_id = r.company_id
           and al.entity_type = 'actual_review'
           and al.entity_id = r.id
         order by al.created_at desc
         limit 10
      ) a
      left join public.profiles actor on actor.id = a.actor_id
  ) trail on true
  where r.company_id = p_company_id
    and r.is_suspicious
    and r.matched_claim_id is null
    and r.candidate_claim_id is null
    and (
      (p_status in ('actionable', 'suspicious_review') and r.review_queue_status = 'open')
      or p_status = 'all'
    )
    and p_employee_id is null
    and (p_from is null or r.created_at >= p_from)
    and (p_to is null or r.created_at < p_to)
    and (
      (select q from params) is null
      or coalesce(r.reviewer_name, '') ilike '%' || replace(replace((select q from params), '%', '\%'), '_', '\_') || '%'
      or coalesce(r.review_text, '') ilike '%' || replace(replace((select q from params), '%', '\%'), '_', '\_') || '%'
    )
),
all_items as (
  select * from claim_items
  union all
  select * from review_items
),
filtered as (
  select * from all_items
   where p_priority is null or priority = p_priority
),
page as (
  select payload || jsonb_build_object(
           'priority', priority,
           'waitingSince', waiting_since
         ) as item,
         priority,
         waiting_since,
         ai_confidence
    from filtered
   order by priority asc, waiting_since asc, ai_confidence asc nulls last, item_id asc
   limit (select lim from params)
   offset (select off from params)
),
counts as (
  select jsonb_build_object(
    'totalFiltered', (select count(*) from filtered),
    'actionable', (
      select count(*) from public.pre_claims
       where company_id = p_company_id
         and status in ('fraud_flagged', 'needs_review', 'pending')
    ) + (
      select count(*) from public.actual_reviews
       where company_id = p_company_id and is_suspicious
         and matched_claim_id is null and candidate_claim_id is null
         and review_queue_status = 'open'
    ),
    'pending', (select count(*) from public.pre_claims where company_id = p_company_id and status = 'pending'),
    'needsReview', (select count(*) from public.pre_claims where company_id = p_company_id and status = 'needs_review'),
    'fraudFlagged', (select count(*) from public.pre_claims where company_id = p_company_id and status = 'fraud_flagged'),
    'matched', (select count(*) from public.pre_claims where company_id = p_company_id and status = 'matched'),
    'suspiciousUnlinked', (
      select count(*) from public.actual_reviews
       where company_id = p_company_id and is_suspicious
         and matched_claim_id is null and candidate_claim_id is null
         and review_queue_status = 'open'
    )
  ) as value
)
select jsonb_build_object(
  'items', coalesce((select jsonb_agg(item order by priority asc, waiting_since asc, ai_confidence asc nulls last) from page), '[]'::jsonb),
  'total', (select count(*) from filtered),
  'counts', (select value from counts)
);
$$;

revoke all on function public.manager_review_queue(uuid, text, integer, uuid, text, timestamptz, timestamptz, integer, integer)
  from public, anon, authenticated;
grant execute on function public.manager_review_queue(uuid, text, integer, uuid, text, timestamptz, timestamptz, integer, integer)
  to service_role;

create or replace function public.manager_review_metrics(p_company_id uuid)
returns jsonb
language sql stable security definer set search_path = public as $$
with actionable as (
  select created_at from public.pre_claims
   where company_id = p_company_id
     and status in ('fraud_flagged', 'needs_review', 'pending')
  union all
  select created_at from public.actual_reviews
   where company_id = p_company_id and is_suspicious
     and matched_claim_id is null and candidate_claim_id is null
     and review_queue_status = 'open'
),
decisions as (
  select *
    from public.audit_logs
   where company_id = p_company_id
     and action = 'claim_transition'
     and actor_id is not null
     and details->>'to' in ('matched', 'rejected', 'fraud_flagged')
)
select jsonb_build_object(
  'actionable', (select count(*) from actionable),
  'oldestWaitingHours', coalesce((
    select round((extract(epoch from (now() - min(created_at))) / 3600)::numeric, 1)
      from actionable
  ), 0),
  'medianWaitingHours', coalesce((
    select round((percentile_cont(0.5) within group (
      order by extract(epoch from (now() - created_at)) / 3600
    ))::numeric, 1) from actionable
  ), 0),
  'resolved24h', (select count(*) from decisions where created_at >= now() - interval '24 hours'),
  'resolved72h', (select count(*) from decisions where created_at >= now() - interval '72 hours'),
  'decisionMedianMs', coalesce((
    select round(percentile_cont(0.5) within group (
      order by (details->>'decision_ms')::numeric
    )) from decisions
     where details->>'decision_ms' ~ '^[0-9]+$'
       and created_at >= now() - interval '30 days'
  ), 0),
  'decisionP90Ms', coalesce((
    select round(percentile_cont(0.9) within group (
      order by (details->>'decision_ms')::numeric
    )) from decisions
     where details->>'decision_ms' ~ '^[0-9]+$'
       and created_at >= now() - interval '30 days'
  ), 0),
  'reversalRate30d', case
    when (select count(*) from decisions where created_at >= now() - interval '30 days') = 0 then 0
    else round((
      (select count(*) from decisions
        where created_at >= now() - interval '30 days'
          and details->>'from' = 'matched'
          and details->>'to' = 'rejected')::numeric
      / (select count(*) from decisions where created_at >= now() - interval '30 days')
    ) * 100, 1)
  end
);
$$;

revoke all on function public.manager_review_metrics(uuid)
  from public, anon, authenticated;
grant execute on function public.manager_review_metrics(uuid) to service_role;
