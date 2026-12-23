-- Google Play Android shell: FCM device tokens + public account-deletion
-- requests. Service-role only; anon/authenticated get nothing. Push copy
-- is generated server-side from safe notification params (no customer,
-- invoice, or review content ever leaves in a push payload).
begin;

create table if not exists public.device_push_tokens (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.profiles(id) on delete cascade,
  company_id uuid references public.companies(id) on delete cascade,
  platform text not null default 'android' check (platform in ('android')),
  token text not null check (char_length(token) between 20 and 4096),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (token)
);

create index if not exists device_push_tokens_profile_idx
  on public.device_push_tokens (profile_id, last_seen_at desc);
create index if not exists device_push_tokens_company_idx
  on public.device_push_tokens (company_id, last_seen_at desc);

alter table public.device_push_tokens enable row level security;
revoke all on public.device_push_tokens from public, anon, authenticated;
grant select, insert, update, delete on public.device_push_tokens to service_role;

-- One push per in-app notification: stamped only after FCM accepts it.
alter table public.notifications
  add column if not exists push_sent_at timestamptz;
create index if not exists notifications_push_pending_idx
  on public.notifications (company_id, created_at)
  where push_sent_at is null and dismissed_at is null and resolved_at is null;

create table if not exists public.account_deletion_requests (
  id uuid primary key default gen_random_uuid(),
  email text not null check (char_length(email) between 5 and 254),
  reason text check (reason is null or char_length(reason) <= 500),
  status text not null default 'pending'
    check (status in ('pending', 'verified', 'completed', 'rejected')),
  requested_profile_id uuid references public.profiles(id) on delete set null,
  decided_by uuid references public.profiles(id) on delete set null,
  decided_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists account_deletion_requests_status_idx
  on public.account_deletion_requests (status, created_at);
create index if not exists account_deletion_requests_email_idx
  on public.account_deletion_requests (lower(email), created_at desc);

alter table public.account_deletion_requests enable row level security;
revoke all on public.account_deletion_requests from public, anon, authenticated;
grant select, insert, update, delete on public.account_deletion_requests to service_role;

commit;
