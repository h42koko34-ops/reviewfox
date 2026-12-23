'use server';

// Super-admin billing management: draft/publish prices (Omar-approved
// numbers only), subscriptions, billable branches, invoices, manual
// payments, Pilot conversion. No payment gateway, no card data.
import { revalidatePath } from 'next/cache';
import { requireProfile, safeError } from '@/lib/server/auth';
import { isUuid } from '@/lib/security/validation';
import {
  branchMonthlySnapshot,
  buildInvoiceDraft,
  canTransition,
  isCurrencyCode,
  periodEnd,
  validatePlanConfig,
  SUBSCRIPTION_STATUSES,
  type SubscriptionStatus,
} from '@/lib/billing/billing';
import {
  billingEvent,
  loadBillingAdmin,
  planRowToConfig,
  PLAN_COLUMNS,
  type BillingAdminData,
  type PlanDbRow,
} from '@/lib/server/billing';

type Result = { success: boolean; error?: string; id?: string };

async function superAdmin() {
  return requireProfile(['super_admin'], { requireActiveCompany: false });
}

export async function getBillingAdmin(): Promise<{
  success: boolean; error?: string; data?: BillingAdminData | null;
}> {
  try {
    const { adminClient } = await superAdmin();
    return { success: true, data: await loadBillingAdmin(adminClient) };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load billing.') };
  }
}

/** Save a price draft. Draft numbers are never shown publicly. */
export async function saveBillingPlanDraft(input: unknown): Promise<Result> {
  try {
    const { adminClient, profile } = await superAdmin();
    const v = validatePlanConfig(input);
    if (!v.ok) return { success: false, error: v.error };
    const { data, error } = await adminClient.from('billing_plans').insert({
      status: 'draft',
      currency_code: v.value.currencyCode,
      branch_price_minor: v.value.branchPriceMinor,
      additional_branch_discount_pct: v.value.additionalBranchDiscountPct,
      annual_discount_pct: v.value.annualDiscountPct,
      additional_branch_price_minor: v.value.additionalBranchPriceMinor,
      volume_branch_price_minor: v.value.volumeBranchPriceMinor,
      annual_months_paid: v.value.annualMonthsPaid,
      pilot_days: v.value.pilotDays,
      grace_days: v.value.graceDays,
      created_by: profile.id,
    }).select('id').single();
    if (error || !data) return { success: false, error: safeError(error, 'Failed to save plan.') };
    await billingEvent(adminClient, {
      companyId: null, actorId: profile.id, action: 'plan_draft_saved',
      entityType: 'billing_plan', entityId: data.id,
      metadata: { currencyCode: v.value.currencyCode },
    });
    revalidatePath('/super-admin');
    return { success: true, id: data.id };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to save plan.') };
  }
}

/** Publish a draft: the explicit Omar-approval gate for public numbers. */
export async function publishBillingPlan(planId: string): Promise<Result> {
  try {
    const { adminClient, profile } = await superAdmin();
    if (!isUuid(planId)) return { success: false, error: 'Invalid plan.' };
    const { data: plan } = await adminClient
      .from('billing_plans').select(PLAN_COLUMNS).eq('id', planId).maybeSingle();
    if (!plan) return { success: false, error: 'Plan not found.' };
    if (plan.status === 'published') return { success: true, id: planId };
    // Archive the previously published plan for this currency first.
    await adminClient.from('billing_plans')
      .update({ status: 'archived', updated_at: new Date().toISOString() })
      .eq('currency_code', plan.currency_code).eq('status', 'published');
    const { error } = await adminClient.from('billing_plans').update({
      status: 'published',
      published_by: profile.id,
      published_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).eq('id', planId);
    if (error) return { success: false, error: safeError(error, 'Failed to publish plan.') };
    await billingEvent(adminClient, {
      companyId: null, actorId: profile.id, action: 'plan_published',
      entityType: 'billing_plan', entityId: planId,
      metadata: { currencyCode: plan.currency_code },
    });
    revalidatePath('/super-admin');
    revalidatePath('/');
    return { success: true, id: planId };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to publish plan.') };
  }
}

/** Set a company's subscription status/cycle/plan with lifecycle guard. */
export async function setCompanySubscription(input: {
  companyId: string;
  status: SubscriptionStatus;
  cycle?: 'monthly' | 'annual';
  planId?: string | null;
  pilotDays?: number;
  notes?: string | null;
}): Promise<Result> {
  try {
    const { adminClient, profile } = await superAdmin();
    if (!isUuid(input.companyId)) return { success: false, error: 'Invalid company.' };
    if (!(SUBSCRIPTION_STATUSES as readonly string[]).includes(input.status)) {
      return { success: false, error: 'Invalid status.' };
    }
    const { data: company } = await adminClient
      .from('companies').select('id, currency_code').eq('id', input.companyId).maybeSingle();
    if (!company) return { success: false, error: 'Company not found.' };
    const { data: current } = await adminClient
      .from('company_subscriptions').select('id, status, cycle, plan_id, currency_code')
      .eq('company_id', input.companyId).maybeSingle();
    const from = (current?.status as string) ?? 'legacy_free';
    if (!canTransition(from, input.status)) {
      return { success: false, error: `INVALID_TRANSITION:${from}->${input.status}` };
    }
    let plan: PlanDbRow | null = null;
    const planId = input.planId ?? current?.plan_id ?? null;
    if (planId) {
      if (!isUuid(planId)) return { success: false, error: 'Invalid plan.' };
      const { data } = await adminClient
        .from('billing_plans').select(PLAN_COLUMNS).eq('id', planId).maybeSingle();
      if (!data) return { success: false, error: 'Plan not found.' };
      plan = data as PlanDbRow;
    }
    if (input.status === 'active' && !plan) {
      return { success: false, error: 'PLAN_REQUIRED_FOR_ACTIVE' };
    }
    const now = new Date();
    const cycle = input.cycle ?? (current?.cycle === 'annual' ? 'annual' : 'monthly');
    const pilotDays = Math.min(180, Math.max(1, Math.trunc(input.pilotDays ?? plan?.pilot_days ?? 30)));
    const row = {
      company_id: input.companyId,
      plan_id: planId,
      status: input.status,
      cycle,
      currency_code: plan?.currency_code ?? company.currency_code ?? current?.currency_code ?? null,
      current_period_start: input.status === 'active' ? now.toISOString() : undefined,
      current_period_end: input.status === 'active'
        ? periodEnd(now.toISOString(), cycle) : undefined,
      pilot_ends_at: input.status === 'pilot' || input.status === 'trial'
        ? new Date(now.getTime() + pilotDays * 86400_000).toISOString() : undefined,
      grace_until: input.status === 'past_due'
        ? new Date(now.getTime() + (plan?.grace_days ?? 7) * 86400_000).toISOString() : undefined,
      notes: typeof input.notes === 'string' ? input.notes.slice(0, 1000) : undefined,
      updated_at: now.toISOString(),
    };
    const { data, error } = await adminClient
      .from('company_subscriptions')
      .upsert(row, { onConflict: 'company_id' })
      .select('id').single();
    if (error || !data) return { success: false, error: safeError(error, 'Failed to save subscription.') };
    await billingEvent(adminClient, {
      companyId: input.companyId, actorId: profile.id,
      action: 'subscription_status_changed', entityType: 'subscription',
      entityId: data.id, metadata: { from, to: input.status, cycle },
    });
    revalidatePath('/super-admin');
    revalidatePath('/dashboard');
    return { success: true, id: data.id };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to save subscription.') };
  }
}

/** Mark a branch billable (with price snapshot) or stop billing it. */
export async function setBranchBillable(input: {
  companyId: string; locationId: string; billable: boolean;
}): Promise<Result> {
  try {
    const { adminClient, profile } = await superAdmin();
    if (!isUuid(input.companyId) || !isUuid(input.locationId)) {
      return { success: false, error: 'Invalid branch.' };
    }
    const [{ data: sub }, { data: location }] = await Promise.all([
      adminClient.from('company_subscriptions')
        .select('id, plan_id').eq('company_id', input.companyId).maybeSingle(),
      adminClient.from('company_locations')
        .select('id, is_active').eq('id', input.locationId)
        .eq('company_id', input.companyId).maybeSingle(),
    ]);
    if (!sub) return { success: false, error: 'Subscription not found.' };
    if (!location) return { success: false, error: 'Branch not found in company.' };
    if (input.billable && location.is_active === false) {
      return { success: false, error: 'BRANCH_INACTIVE' };
    }
    let snapshot = 0;
    if (input.billable && sub.plan_id) {
      const { data: plan } = await adminClient
        .from('billing_plans').select(PLAN_COLUMNS).eq('id', sub.plan_id).maybeSingle();
      const { count } = await adminClient
        .from('subscription_branches').select('id', { count: 'exact', head: true })
        .eq('subscription_id', sub.id).eq('billable', true)
        .neq('location_id', input.locationId);
      if (plan) {
        snapshot = branchMonthlySnapshot(planRowToConfig(plan as PlanDbRow), (count ?? 0) + 1);
      }
    }
    const now = new Date().toISOString();
    const { data, error } = await adminClient.from('subscription_branches').upsert({
      subscription_id: sub.id,
      company_id: input.companyId,
      location_id: input.locationId,
      billable: input.billable,
      monthly_price_snapshot_minor: snapshot,
      activated_at: input.billable ? now : undefined,
      deactivated_at: input.billable ? null : now,
      updated_at: now,
    }, { onConflict: 'subscription_id,location_id' }).select('id').single();
    if (error || !data) return { success: false, error: safeError(error, 'Failed to update branch.') };
    await billingEvent(adminClient, {
      companyId: input.companyId, actorId: profile.id,
      action: input.billable ? 'branch_billable_on' : 'branch_billable_off',
      entityType: 'subscription_branch', entityId: data.id,
      metadata: { locationId: input.locationId },
    });
    revalidatePath('/super-admin');
    revalidatePath('/dashboard');
    return { success: true, id: data.id };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to update branch.') };
  }
}

/** Issue an invoice from the current subscription snapshot. */
export async function issueInvoice(input: { companyId: string; dueDays?: number }): Promise<Result> {
  try {
    const { adminClient, profile } = await superAdmin();
    if (!isUuid(input.companyId)) return { success: false, error: 'Invalid company.' };
    const { data: company } = await adminClient
      .from('companies').select('id, currency_code').eq('id', input.companyId).maybeSingle();
    if (!company) return { success: false, error: 'Company not found.' };
    // Item 9: explicit currency is required before any invoice exists.
    if (!isCurrencyCode(company.currency_code)) {
      return { success: false, error: 'CURRENCY_NOT_SET' };
    }
    const { data: sub } = await adminClient
      .from('company_subscriptions')
      .select('id, plan_id, status, cycle, currency_code, current_period_start, current_period_end')
      .eq('company_id', input.companyId).maybeSingle();
    if (!sub?.plan_id) return { success: false, error: 'PLAN_REQUIRED' };
    const { data: plan } = await adminClient
      .from('billing_plans').select(PLAN_COLUMNS).eq('id', sub.plan_id).maybeSingle();
    if (!plan) return { success: false, error: 'Plan not found.' };
    if ((plan as PlanDbRow).currency_code !== company.currency_code) {
      return { success: false, error: 'CURRENCY_MISMATCH' };
    }
    const { data: branches } = await adminClient
      .from('subscription_branches')
      .select('location_id, company_locations(name)')
      .eq('company_id', input.companyId).eq('billable', true)
      .order('activated_at', { ascending: true });
    const branchNames = ((branches ?? []) as Record<string, unknown>[])
      .map((b) => ((b.company_locations as { name?: string } | null)?.name) ?? 'فرع');
    const draft = buildInvoiceDraft({
      plan: planRowToConfig(plan as PlanDbRow),
      branchNames,
      cycle: sub.cycle === 'annual' ? 'annual' : 'monthly',
      status: sub.status as SubscriptionStatus,
    });
    const now = new Date();
    const dueDays = Math.min(90, Math.max(0, Math.trunc(input.dueDays ?? 7)));
    const { data, error } = await adminClient.from('invoices').insert({
      company_id: input.companyId,
      subscription_id: sub.id,
      status: 'issued',
      currency_code: draft.currencyCode,
      subtotal_minor: draft.subtotalMinor,
      discount_minor: draft.discountMinor,
      total_minor: draft.totalMinor,
      period_start: sub.current_period_start,
      period_end: sub.current_period_end,
      due_at: new Date(now.getTime() + dueDays * 86400_000).toISOString(),
      issued_at: now.toISOString(),
      snapshot: { lines: draft.lines, branchCount: branchNames.length, cycle: sub.cycle },
      created_by: profile.id,
    }).select('id, invoice_number').single();
    if (error || !data) return { success: false, error: safeError(error, 'Failed to issue invoice.') };
    await billingEvent(adminClient, {
      companyId: input.companyId, actorId: profile.id, action: 'invoice_issued',
      entityType: 'invoice', entityId: data.id,
      metadata: { number: data.invoice_number, currencyCode: draft.currencyCode },
    });
    try {
      await adminClient.rpc('generate_billing_notifications', { p_company_id: input.companyId });
    } catch { /* notifications are best effort */ }
    revalidatePath('/super-admin');
    revalidatePath('/dashboard');
    return { success: true, id: data.id };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to issue invoice.') };
  }
}

/** Record a manual payment; invoice flips to paid when covered. */
export async function recordManualPayment(input: {
  invoiceId: string; amountMinor: number;
  method?: 'manual_transfer' | 'cash' | 'other'; reference?: string | null;
}): Promise<Result> {
  try {
    const { adminClient, profile } = await superAdmin();
    if (!isUuid(input.invoiceId)) return { success: false, error: 'Invalid invoice.' };
    const amount = Math.trunc(Number(input.amountMinor));
    if (!Number.isFinite(amount) || amount <= 0) return { success: false, error: 'INVALID_AMOUNT' };
    const { data: invoice } = await adminClient
      .from('invoices').select('id, company_id, status, currency_code, total_minor')
      .eq('id', input.invoiceId).maybeSingle();
    if (!invoice) return { success: false, error: 'Invoice not found.' };
    if (invoice.status === 'void' || invoice.status === 'draft') {
      return { success: false, error: 'INVOICE_NOT_PAYABLE' };
    }
    const { data, error } = await adminClient.from('payments').insert({
      invoice_id: invoice.id,
      company_id: invoice.company_id,
      amount_minor: amount,
      currency_code: invoice.currency_code,
      method: ['manual_transfer', 'cash', 'other'].includes(input.method ?? '')
        ? input.method : 'manual_transfer',
      reference: typeof input.reference === 'string' ? input.reference.slice(0, 200) : null,
      recorded_by: profile.id,
    }).select('id').single();
    if (error || !data) return { success: false, error: safeError(error, 'Failed to record payment.') };
    const { data: payments } = await adminClient
      .from('payments').select('amount_minor').eq('invoice_id', invoice.id);
    const paid = ((payments ?? []) as { amount_minor: number }[])
      .reduce((s, p) => s + Number(p.amount_minor), 0);
    if (paid >= Number(invoice.total_minor) && invoice.status !== 'paid') {
      await adminClient.from('invoices')
        .update({ status: 'paid', updated_at: new Date().toISOString() })
        .eq('id', invoice.id);
    }
    await billingEvent(adminClient, {
      companyId: invoice.company_id, actorId: profile.id, action: 'payment_recorded',
      entityType: 'payment', entityId: data.id,
      metadata: { invoiceId: invoice.id, currencyCode: invoice.currency_code },
    });
    revalidatePath('/super-admin');
    revalidatePath('/dashboard');
    return { success: true, id: data.id };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to record payment.') };
  }
}

export async function voidInvoice(input: { invoiceId: string; reason?: string }): Promise<Result> {
  try {
    const { adminClient, profile } = await superAdmin();
    if (!isUuid(input.invoiceId)) return { success: false, error: 'Invalid invoice.' };
    const { data: invoice } = await adminClient
      .from('invoices').select('id, company_id, status').eq('id', input.invoiceId).maybeSingle();
    if (!invoice) return { success: false, error: 'Invoice not found.' };
    if (invoice.status === 'paid') return { success: false, error: 'PAID_INVOICE_CANNOT_VOID' };
    const { error } = await adminClient.from('invoices').update({
      status: 'void',
      void_reason: typeof input.reason === 'string' ? input.reason.slice(0, 500) : null,
      updated_at: new Date().toISOString(),
    }).eq('id', invoice.id);
    if (error) return { success: false, error: safeError(error, 'Failed to void invoice.') };
    await billingEvent(adminClient, {
      companyId: invoice.company_id, actorId: profile.id, action: 'invoice_voided',
      entityType: 'invoice', entityId: invoice.id,
    });
    revalidatePath('/super-admin');
    revalidatePath('/dashboard');
    return { success: true, id: invoice.id };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to void invoice.') };
  }
}

/**
 * Item 8: convert an accepted demo request into a one-branch Pilot for
 * an existing (manually created) company. No self-service accounts.
 */
export async function convertDemoToPilot(input: {
  demoRequestId: string; companyId: string; locationId?: string | null;
  pilotDays?: number; notes?: string | null;
}): Promise<Result> {
  try {
    const { adminClient, profile } = await superAdmin();
    if (!isUuid(input.demoRequestId) || !isUuid(input.companyId)) {
      return { success: false, error: 'Invalid request.' };
    }
    const { data: request } = await adminClient
      .from('demo_requests').select('id, status').eq('id', input.demoRequestId).maybeSingle();
    if (!request) return { success: false, error: 'Demo request not found.' };
    const pilotDays = Math.min(180, Math.max(1, Math.trunc(input.pilotDays ?? 30)));
    const now = new Date();
    const { data: sub, error } = await adminClient.from('company_subscriptions').upsert({
      company_id: input.companyId,
      status: 'pilot',
      pilot_ends_at: new Date(now.getTime() + pilotDays * 86400_000).toISOString(),
      demo_request_id: input.demoRequestId,
      notes: typeof input.notes === 'string' ? input.notes.slice(0, 1000) : null,
      updated_at: now.toISOString(),
    }, { onConflict: 'company_id' }).select('id').single();
    if (error || !sub) return { success: false, error: safeError(error, 'Failed to start Pilot.') };
    if (input.locationId && isUuid(input.locationId)) {
      await setBranchBillable({
        companyId: input.companyId, locationId: input.locationId, billable: true,
      });
    }
    await adminClient.from('demo_requests').update({
      status: 'trial_created',
      trial_company_id: input.companyId,
      updated_at: now.toISOString(),
    }).eq('id', input.demoRequestId);
    await billingEvent(adminClient, {
      companyId: input.companyId, actorId: profile.id, action: 'demo_converted_to_pilot',
      entityType: 'subscription', entityId: sub.id,
      metadata: { demoRequestId: input.demoRequestId, pilotDays },
    });
    revalidatePath('/super-admin');
    revalidatePath('/dashboard');
    return { success: true, id: sub.id };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to start Pilot.') };
  }
}

/** Item 9: explicit company currency; required before invoicing. */
export async function setCompanyCurrency(input: {
  companyId: string; currencyCode: string;
}): Promise<Result> {
  try {
    const { adminClient, profile } = await superAdmin();
    if (!isUuid(input.companyId) || !isCurrencyCode(input.currencyCode)) {
      return { success: false, error: 'Invalid currency.' };
    }
    const { error } = await adminClient.from('companies')
      .update({ currency_code: input.currencyCode }).eq('id', input.companyId);
    if (error) return { success: false, error: safeError(error, 'Failed to set currency.') };
    await adminClient.from('company_subscriptions')
      .update({ currency_code: input.currencyCode, updated_at: new Date().toISOString() })
      .eq('company_id', input.companyId);
    await billingEvent(adminClient, {
      companyId: input.companyId, actorId: profile.id, action: 'currency_set',
      entityType: 'company', entityId: input.companyId,
      metadata: { currencyCode: input.currencyCode },
    });
    revalidatePath('/super-admin');
    revalidatePath('/dashboard');
    return { success: true, id: input.companyId };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to set currency.') };
  }
}
