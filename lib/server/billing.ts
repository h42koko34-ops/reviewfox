import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  deriveInvoiceStatus,
  publicPricing,
  quoteBranches,
  totalsByCurrency,
  type BillingPlanConfig,
  type InvoiceStatus,
  type PlanRow,
  type SubscriptionStatus,
} from '@/lib/billing/billing';

// Server-side billing reads. Every query is company-scoped by the
// caller-verified company id; super-admin reads are explicit. Amounts
// never leave with a missing currency, and draft prices never reach
// the public page (publicPricing gate).

export interface PlanDbRow {
  id: string; status: string; currency_code: string;
  branch_price_minor: number; additional_branch_discount_pct: number;
  annual_discount_pct: number;
  additional_branch_price_minor: number | null;
  volume_branch_price_minor: number | null;
  annual_months_paid: number | null;
  pilot_days: number; grace_days: number;
  published_at: string | null; created_at: string;
}

export const planRowToConfig = (r: PlanDbRow): PlanRow => ({
  id: r.id,
  status: r.status as PlanRow['status'],
  currencyCode: r.currency_code,
  branchPriceMinor: Number(r.branch_price_minor),
  additionalBranchDiscountPct: r.additional_branch_discount_pct,
  annualDiscountPct: r.annual_discount_pct,
  additionalBranchPriceMinor: r.additional_branch_price_minor == null
    ? null : Number(r.additional_branch_price_minor),
  volumeBranchPriceMinor: r.volume_branch_price_minor == null
    ? null : Number(r.volume_branch_price_minor),
  annualMonthsPaid: r.annual_months_paid ?? null,
  pilotDays: r.pilot_days,
  graceDays: r.grace_days,
  publishedAt: r.published_at,
});

export const PLAN_COLUMNS =
  'id, status, currency_code, branch_price_minor, additional_branch_discount_pct, annual_discount_pct, additional_branch_price_minor, volume_branch_price_minor, annual_months_paid, pilot_days, grace_days, published_at, created_at';

/** Published plan for the public page, or null (show no numbers). */
export async function loadPublicPricing(
  admin: SupabaseClient,
): Promise<BillingPlanConfig | null> {
  try {
    const { data } = await admin
      .from('billing_plans').select(PLAN_COLUMNS)
      .eq('status', 'published')
      .order('published_at', { ascending: false })
      .limit(1).maybeSingle();
    return publicPricing(data ? planRowToConfig(data as PlanDbRow) : null);
  } catch {
    return null; // pre-migration: pricing section stays number-free
  }
}

export interface CompanyBilling {
  status: SubscriptionStatus;
  cycle: 'monthly' | 'annual';
  currencyCode: string | null;
  currentPeriodEnd: string | null;
  pilotEndsAt: string | null;
  graceUntil: string | null;
  billableBranches: { locationId: string; name: string; monthlyMinor: number }[];
  nextDueMinor: number | null;
  invoices: {
    id: string; number: string; status: InvoiceStatus; currencyCode: string;
    totalMinor: number; paidMinor: number; dueAt: string | null;
    issuedAt: string | null; lines: { label: string; amountMinor: number }[];
  }[];
}

/** One company's billing view. Caller enforces financial permission. */
export async function loadCompanyBilling(
  admin: SupabaseClient,
  companyId: string,
): Promise<CompanyBilling | null> {
  const { data: sub } = await admin
    .from('company_subscriptions')
    .select('id, plan_id, status, cycle, currency_code, current_period_end, pilot_ends_at, grace_until')
    .eq('company_id', companyId).maybeSingle();
  if (!sub) return null;

  const [{ data: branches }, { data: invoices }, { data: plan }] = await Promise.all([
    admin.from('subscription_branches')
      .select('location_id, monthly_price_snapshot_minor, company_locations(name)')
      .eq('company_id', companyId).eq('billable', true),
    admin.from('invoices')
      .select('id, invoice_number, status, currency_code, total_minor, due_at, issued_at, snapshot')
      .eq('company_id', companyId)
      .order('created_at', { ascending: false }).limit(24),
    sub.plan_id
      ? admin.from('billing_plans').select(PLAN_COLUMNS).eq('id', sub.plan_id).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);

  const invoiceRows = (invoices ?? []) as Record<string, unknown>[];
  const paidByInvoice = new Map<string, number>();
  if (invoiceRows.length) {
    const { data: payments } = await admin
      .from('payments').select('invoice_id, amount_minor')
      .eq('company_id', companyId)
      .in('invoice_id', invoiceRows.map((i) => i.id as string));
    for (const p of (payments ?? []) as { invoice_id: string; amount_minor: number }[]) {
      paidByInvoice.set(p.invoice_id, (paidByInvoice.get(p.invoice_id) ?? 0) + Number(p.amount_minor));
    }
  }

  const billableBranches = ((branches ?? []) as Record<string, unknown>[]).map((b) => ({
    locationId: b.location_id as string,
    name: ((b.company_locations as { name?: string } | null)?.name) ?? 'فرع',
    monthlyMinor: Number(b.monthly_price_snapshot_minor ?? 0),
  }));

  const nowIso = new Date().toISOString();
  let nextDueMinor: number | null = null;
  if (plan && sub.status === 'active') {
    nextDueMinor = quoteBranches(
      planRowToConfig(plan as PlanDbRow), billableBranches.length,
      sub.cycle === 'annual' ? 'annual' : 'monthly',
    ).totalMinor;
  }

  return {
    status: sub.status as SubscriptionStatus,
    cycle: sub.cycle === 'annual' ? 'annual' : 'monthly',
    currencyCode: sub.currency_code ?? null,
    currentPeriodEnd: sub.current_period_end ?? null,
    pilotEndsAt: sub.pilot_ends_at ?? null,
    graceUntil: sub.grace_until ?? null,
    billableBranches,
    nextDueMinor,
    invoices: invoiceRows.map((i) => {
      const paidMinor = paidByInvoice.get(i.id as string) ?? 0;
      const snapshot = (i.snapshot ?? {}) as { lines?: { label: string; amountMinor: number }[] };
      return {
        id: i.id as string,
        number: i.invoice_number as string,
        status: deriveInvoiceStatus({
          status: i.status as InvoiceStatus,
          totalMinor: Number(i.total_minor),
          paidMinor,
          dueAt: (i.due_at as string | null) ?? null,
          nowIso,
        }),
        currencyCode: i.currency_code as string,
        totalMinor: Number(i.total_minor),
        paidMinor,
        dueAt: (i.due_at as string | null) ?? null,
        issuedAt: (i.issued_at as string | null) ?? null,
        lines: Array.isArray(snapshot.lines) ? snapshot.lines : [],
      };
    }),
  };
}

export interface BillingAdminData {
  plans: PlanRow[];
  subscriptions: {
    companyId: string; companyName: string; status: string; cycle: string;
    currencyCode: string | null; billableBranches: number;
    currentPeriodEnd: string | null; pilotEndsAt: string | null;
  }[];
  openInvoicesByCurrency: { currencyCode: string; amountMinor: number }[];
  recentInvoices: {
    id: string; number: string; companyId: string; companyName: string;
    status: string; currencyCode: string; totalMinor: number; dueAt: string | null;
  }[];
}

/** Super-admin billing overview; totals grouped by currency, never mixed. */
export async function loadBillingAdmin(admin: SupabaseClient): Promise<BillingAdminData | null> {
  try {
    const [{ data: plans }, { data: subs }, { data: invoices }, { data: companies }] =
      await Promise.all([
        admin.from('billing_plans').select(PLAN_COLUMNS)
          .order('created_at', { ascending: false }).limit(20),
        admin.from('company_subscriptions')
          .select('company_id, status, cycle, currency_code, current_period_end, pilot_ends_at')
          .limit(1000),
        admin.from('invoices')
          .select('id, invoice_number, company_id, status, currency_code, total_minor, due_at')
          .order('created_at', { ascending: false }).limit(50),
        admin.from('companies').select('id, name, currency_code').limit(1000),
      ]);
    if (!plans && !subs) return null;
    const nameOf = new Map(((companies ?? []) as { id: string; name: string }[])
      .map((c) => [c.id, c.name]));
    const { data: branchRows } = await admin
      .from('subscription_branches').select('company_id')
      .eq('billable', true).limit(5000);
    const branchCount = new Map<string, number>();
    for (const b of (branchRows ?? []) as { company_id: string }[]) {
      branchCount.set(b.company_id, (branchCount.get(b.company_id) ?? 0) + 1);
    }
    const invoiceRows = (invoices ?? []) as Record<string, unknown>[];
    return {
      plans: ((plans ?? []) as PlanDbRow[]).map(planRowToConfig),
      subscriptions: ((subs ?? []) as Record<string, unknown>[]).map((s) => ({
        companyId: s.company_id as string,
        companyName: nameOf.get(s.company_id as string) ?? 'شركة',
        status: s.status as string,
        cycle: s.cycle as string,
        currencyCode: (s.currency_code as string | null) ?? null,
        billableBranches: branchCount.get(s.company_id as string) ?? 0,
        currentPeriodEnd: (s.current_period_end as string | null) ?? null,
        pilotEndsAt: (s.pilot_ends_at as string | null) ?? null,
      })),
      openInvoicesByCurrency: totalsByCurrency(
        invoiceRows
          .filter((i) => i.status === 'issued' || i.status === 'overdue')
          .map((i) => ({
            currencyCode: i.currency_code as string,
            amountMinor: Number(i.total_minor),
          })),
      ),
      recentInvoices: invoiceRows.map((i) => ({
        id: i.id as string,
        number: i.invoice_number as string,
        companyId: i.company_id as string,
        companyName: nameOf.get(i.company_id as string) ?? 'شركة',
        status: i.status as string,
        currencyCode: i.currency_code as string,
        totalMinor: Number(i.total_minor),
        dueAt: (i.due_at as string | null) ?? null,
      })),
    };
  } catch {
    return null; // pre-migration
  }
}

export async function billingEvent(
  admin: SupabaseClient,
  input: {
    companyId: string | null; actorId: string; action: string;
    entityType: string; entityId: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  try {
    await admin.from('billing_events').insert({
      company_id: input.companyId,
      actor_id: input.actorId,
      action: input.action,
      entity_type: input.entityType,
      entity_id: input.entityId,
      metadata: input.metadata ?? {},
    });
  } catch {
    // Audit must never block the billing operation itself.
  }
}
