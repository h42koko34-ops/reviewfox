# Per-branch pricing & manual billing

Model approved by Omar (2026-12-22): price per active branch per month,
employees never counted per head. Items 1–10 and 12; payment gateway
(item 11) is deferred until a provider is chosen with explicit approval.

## Safety contract

- No price exists in code or seed data. A super admin saves a draft in
  the billing panel; only an explicit publish shows numbers on the
  public pricing section. Before that, the page explains the model and
  converts to «اطلب عرضًا».
- Existing companies start `legacy_free`: access unchanged, nothing
  payable until a super admin explicitly converts the subscription.
- Only branches explicitly marked billable count; inactive branches
  cannot be marked billable. Branch price is snapshotted at activation.
- Currency must be set explicitly on the company before any invoice;
  plan currency must match. Totals are grouped by currency, never mixed.
- Invoices freeze their line snapshot at issue; later price or branch
  changes never rewrite them. Payments are manual transfer/cash records
  only — no card data, no gateway, no auto-charge.
- Billing tables are service-role only (RLS on, no policies). Company
  billing view requires `can_view_financials` and is company-scoped.
- Notifications are in-app only (invoice issued / due soon / overdue /
  Pilot ending) through the existing dedupe/mute/quiet-hours engine.

## Exact tiers and annual months-paid (2026-12-23)

Approved tier prices (first branch / branches 2-9 / from the 10th) and
"pay 10 months, get a year" cannot be expressed exactly with integer
discount percentages, so plans carry explicit
`additional_branch_price_minor`, `volume_branch_price_minor` and
`annual_months_paid` (migration `20261223000000_pricing_tiers.sql`).
Explicit tiers win over the legacy percentage columns, which stay for
rollback. Approved numbers still live only in a draft plan row, never
in code, and publish only on Omar's explicit approval. Pilot terms
(first branch, `pilot_days`, free against a real Google connection and
written feedback) show on the public section once a plan is published.

## Production step (separate approval, not done here)

1. Fresh encrypted logical backup and verify it.
2. Apply `20261223000000_pricing_tiers.sql` once on Production.
3. Verify the new columns, counts, zero published plans, and that the
   existing company stays `legacy_free` with access unchanged.
4. Merge, deploy, smoke test landing/login/demo, check runtime errors.
5. Save the approved prices as a draft plan, show Omar the exact
   summary, and publish only on his separate explicit approval.
