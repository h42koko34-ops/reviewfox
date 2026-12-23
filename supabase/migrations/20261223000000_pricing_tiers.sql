-- Exact per-branch price tiers + annual months-paid.
-- Idempotent and additive. Apply on staging first; production requires
-- a separate approved step after a fresh backup. Do not deploy this
-- code before this migration (plan reads select the new columns).
--
-- Why: approved tier prices (first / 2-9 / 10+) and "pay 10 months,
-- get a year" cannot be expressed exactly with integer discount
-- percentages, and approved numbers must never be approximated.
-- The old percentage columns stay for rollback/back-compat; explicit
-- tier prices win in lib/billing/billing.ts when set. No price is
-- seeded here; plans still start empty and publish only on approval.
begin;

alter table public.billing_plans
  add column if not exists additional_branch_price_minor bigint
    check (additional_branch_price_minor is null
           or additional_branch_price_minor > 0),
  add column if not exists volume_branch_price_minor bigint
    check (volume_branch_price_minor is null
           or volume_branch_price_minor > 0),
  add column if not exists annual_months_paid integer
    check (annual_months_paid is null
           or annual_months_paid between 1 and 12);

commit;
