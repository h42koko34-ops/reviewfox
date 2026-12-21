-- Employee claim idempotency: one draft submission id creates at most one
-- claim for the same employee in the same company. Nullable so historical
-- rows and older clients keep working. Apply on staging first; production
-- application is a separate approved step.
alter table public.pre_claims
  add column if not exists client_submission_id uuid;

create unique index if not exists pre_claims_employee_submission_uidx
  on public.pre_claims (company_id, employee_id, client_submission_id)
  where client_submission_id is not null;

comment on column public.pre_claims.client_submission_id is
  'Client-generated idempotency key for one employee claim draft; retries return the existing claim.';
