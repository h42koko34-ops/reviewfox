'use server';

// Later-expansions server actions (items 1-5, 10). Every action verifies
// identity + role server-side, scopes to the caller's company and branch
// scope, and never returns secrets. Deletion is request-only: nothing here
// deletes company data. No external sending of any kind.

import { requireProfile, safeError } from '@/lib/server/auth';
import { hasCapability, filterByBranchScope, type PermissionProfile } from '@/lib/expansions/permissions';
import { buildCompanyExport } from '@/lib/expansions/data-lifecycle';
import { validateSupportRequest } from '@/lib/expansions/help';
import { evaluateOpsHealth, type OpsHealthReport } from '@/lib/expansions/ops-health';
import type { InvoiceImportPayload } from '@/lib/expansions/invoice-csv';
import type { ReviewTopicInput } from '@/lib/expansions/review-topics';

async function ctx(capability: Parameters<typeof hasCapability>[1]) {
  const { adminClient, profile, company } = await requireProfile(['company_admin']);
  if (!company || !profile.company_id) throw new Error('FORBIDDEN');
  if (!hasCapability(profile as PermissionProfile, capability)) throw new Error('FORBIDDEN');
  return { adminClient, profile, company };
}

async function audit(adminClient: Awaited<ReturnType<typeof ctx>>['adminClient'], companyId: string, actorId: string, action: string, detail: Record<string, unknown>) {
  await adminClient.from('audit_logs').insert({
    company_id: companyId, actor_id: actorId, action, entity_type: 'expansions', entity_id: null, details: detail,
  }).then(() => undefined, () => undefined);
}

/** Reviews for topic analysis + already-imported invoice keys (items 1, 3). */
export async function getExpansionsData(): Promise<{
  success: boolean; error?: string;
  reviews?: ReviewTopicInput[]; existingIdempotencyKeys?: string[];
}> {
  try {
    const { adminClient, profile, company } = await ctx('view_reviews');
    const [{ data: reviews }, { data: invoices }] = await Promise.all([
      adminClient.from('actual_reviews')
        .select('review_text, rating, location_id, review_date, created_at')
        .eq('company_id', company.id)
        .order('created_at', { ascending: false }).limit(1000),
      adminClient.from('imported_invoices')
        .select('idempotency_key').eq('company_id', company.id).limit(5000),
    ]);
    const scoped = filterByBranchScope(
      (reviews ?? []).map((r) => ({
        text: r.review_text as string | null,
        rating: r.rating as number | null,
        branchId: r.location_id as string | null,
        createdAt: (r.review_date as string | null) ?? (r.created_at as string),
        location_id: r.location_id as string | null,
      })),
      profile as PermissionProfile,
      (r) => r.location_id,
    );
    return {
      success: true,
      reviews: scoped.map((r) => ({ text: r.text, rating: r.rating, branchId: r.branchId, createdAt: r.createdAt })),
      existingIdempotencyKeys: (invoices ?? []).map((i) => i.idempotency_key as string),
    };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load expansions data.') };
  }
}

/** Confirm a previewed CSV import; unique keys make re-import a no-op. */
export async function confirmInvoiceImport(payload: InvoiceImportPayload): Promise<{
  success: boolean; error?: string; inserted?: number; skipped?: number;
}> {
  try {
    const { adminClient, profile, company } = await ctx('view_dashboard');
    const rows = Array.isArray(payload?.rows) ? payload.rows.slice(0, 2000) : [];
    if (!payload?.fileFingerprint || rows.length === 0) return { success: false, error: 'EMPTY_IMPORT' };
    const { data: imp } = await adminClient.from('invoice_imports')
      .upsert(
        { company_id: company.id, imported_by: profile.id, file_fingerprint: String(payload.fileFingerprint).slice(0, 128), row_count: rows.length },
        { onConflict: 'company_id,file_fingerprint' },
      ).select('id').single();
    const { data: insertedRows, error } = await adminClient.from('imported_invoices')
      .upsert(rows.map((r) => ({
        company_id: company.id,
        import_id: imp?.id ?? null,
        invoice_number: String(r.invoiceNumber).slice(0, 120),
        invoice_date: r.invoiceDate,
        customer_name: r.customerName?.slice(0, 200) ?? null,
        amount: typeof r.amount === 'number' && Number.isFinite(r.amount) ? r.amount : null,
        branch_label: r.branch?.slice(0, 120) ?? null,
        employee_label: r.employee?.slice(0, 120) ?? null,
        notes: r.notes?.slice(0, 500) ?? null,
        idempotency_key: String(r.idempotencyKey).slice(0, 200),
      })), { onConflict: 'company_id,idempotency_key', ignoreDuplicates: true })
      .select('id');
    if (error) throw error;
    const inserted = insertedRows?.length ?? 0;
    await audit(adminClient, company.id, profile.id, 'invoice_import', { inserted, submitted: rows.length });
    return { success: true, inserted, skipped: rows.length - inserted };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to import invoices.') };
  }
}

/** In-app support request (item 10); sanitized, no external channel. */
export async function submitSupportRequest(input: {
  category: string; context: string; message: string;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const { adminClient, profile, company } = await ctx('view_dashboard');
    const validated = validateSupportRequest(input);
    if (!validated.ok) return { success: false, error: validated.errors.join(',') };
    const { error } = await adminClient.from('support_requests').insert({
      company_id: company.id, requested_by: profile.id,
      category: validated.value.category, context: validated.value.context,
      message: validated.value.message, status: 'open',
    });
    if (error) throw error;
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to submit support request.') };
  }
}

/** Owner data export (item 4): single company, secrets stripped, audited. */
export async function requestCompanyExport(): Promise<{
  success: boolean; error?: string; json?: string;
}> {
  try {
    const { adminClient, profile, company } = await ctx('export_data');
    const tables = ['profiles', 'pre_claims', 'actual_reviews', 'company_locations', 'imported_invoices'] as const;
    const data: Record<string, Record<string, unknown>[]> = {};
    for (const table of tables) {
      const { data: rows } = await adminClient.from(table).select('*')
        .eq('company_id', company.id).limit(5000);
      data[table] = (rows ?? []) as Record<string, unknown>[];
    }
    const exp = buildCompanyExport({
      companyId: company.id,
      company: { id: company.id, name: company.name },
      collections: data,
    });
    await adminClient.from('data_export_requests').insert({
      company_id: company.id, requested_by: profile.id, status: 'completed',
      manifest: exp.manifest, completed_at: new Date().toISOString(),
    });
    await audit(adminClient, company.id, profile.id, 'data_export', { tables: Object.keys(data) });
    return { success: true, json: JSON.stringify(exp, null, 2) };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to export company data.') };
  }
}

/** Deletion/closure request only (item 4): manual approval + cooling-off. */
export async function requestCompanyDeletion(reason: string): Promise<{
  success: boolean; error?: string;
}> {
  try {
    const { adminClient, profile, company } = await ctx('request_deletion');
    const { error } = await adminClient.from('data_deletion_requests').insert({
      company_id: company.id, requested_by: profile.id, status: 'pending',
      reason: String(reason ?? '').slice(0, 500),
    });
    if (error) throw error;
    await audit(adminClient, company.id, profile.id, 'data_deletion_requested', {});
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to record deletion request.') };
  }
}

/** Internal ops health for super admin (item 5): aggregates only. */
export async function getOpsHealth(): Promise<{
  success: boolean; error?: string; report?: OpsHealthReport;
}> {
  try {
    const { adminClient } = await requireProfile(['super_admin'], { requireActiveCompany: false });
    const now = Date.now();
    const day = 86_400_000;
    const [{ data: companies }, { data: pending }, { count: openSupport }] = await Promise.all([
      adminClient.from('companies')
        .select('google_connected_email, google_last_sync_at, google_last_sync_status').limit(1000),
      adminClient.from('pre_claims').select('created_at').eq('status', 'pending').limit(5000),
      adminClient.from('support_requests').select('id', { count: 'exact', head: true }).eq('status', 'open'),
    ]);
    const connected = (companies ?? []).filter((c) => c.google_connected_email);
    const sync = { companiesTotal: connected.length, ok: 0, error: 0, partial: 0, neverSynced: 0, stale: 0 };
    let lastSync: string | null = null;
    for (const c of connected) {
      if (!c.google_last_sync_at) sync.neverSynced += 1;
      else {
        if (!lastSync || c.google_last_sync_at > lastSync) lastSync = c.google_last_sync_at;
        if (now - new Date(c.google_last_sync_at).getTime() > 2 * day) sync.stale += 1;
      }
      if (c.google_last_sync_status === 'error') sync.error += 1;
      else if (c.google_last_sync_status === 'partial') sync.partial += 1;
      else if (c.google_last_sync_at) sync.ok += 1;
    }
    const buckets = { total: pending?.length ?? 0, under1d: 0, d1to3: 0, d3to7: 0, over7d: 0 };
    for (const p of pending ?? []) {
      const age = now - new Date(p.created_at).getTime();
      if (age < day) buckets.under1d += 1;
      else if (age < 3 * day) buckets.d1to3 += 1;
      else if (age < 7 * day) buckets.d3to7 += 1;
      else buckets.over7d += 1;
    }
    const report = evaluateOpsHealth({
      googleSync: sync,
      cron: { lastRunAt: lastSync, lastStatus: sync.error > 0 ? 'error' : 'unknown', expectedIntervalMinutes: 1440 },
      pendingClaims: buckets,
      errors: { ocrErrors24h: 0, ocrTotal24h: 0, aiErrors24h: 0, aiTotal24h: 0 },
      cost: { estimatedMonthUsd: 0, budgetMonthUsd: null },
      support: { open: openSupport ?? 0, oldestOpenHours: null },
    });
    await adminClient.from('ops_health_snapshots').insert({
      status: report.status, detail: { checks: report.checks.map((c) => ({ key: c.key, status: c.status })) },
    }).then(() => undefined, () => undefined);
    return { success: true, report };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load ops health.') };
  }
}
