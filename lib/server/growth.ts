import 'server-only';
import { createAdminClient } from '@/lib/supabase/admin';
import { checkRateLimit } from '@/lib/security/rate-limit';
import {
  isGrowthEventType,
  sanitizeUtmValue,
  type DemoRequestStatus,
  type GrowthEventType,
} from '@/lib/growth/demo-request';

/**
 * Aggregate-only conversion counting. Events carry no PII, no device
 * fingerprint and no per-visitor identifier — just a daily counter bucket
 * (day, event_type, utm_source). Best-effort: a missing table/RPC (before
 * the growth migration lands) or missing env must never break a public page.
 */
export async function recordGrowthEvent(
  eventType: GrowthEventType,
  utmSource: unknown,
  ip: string,
): Promise<void> {
  if (!isGrowthEventType(eventType)) return;
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  try {
    const admin = createAdminClient();
    // Bound abuse of the public counter: generous per-IP ceiling, the
    // aggregate stays meaningful without identifying anyone.
    const allowed = await checkRateLimit(admin, `growth-event:${ip}`, 120, 3600);
    if (!allowed) return;
    await admin.rpc('record_growth_event', {
      p_event_type: eventType,
      p_utm_source: sanitizeUtmValue(utmSource) ?? '',
    });
  } catch {
    // Counting must never surface an error to a visitor.
  }
}

export interface GrowthFunnel {
  landingView: number;
  ctaClick: number;
  demoRequestStart: number;
  demoRequestSubmit: number;
  demoView: number;
}

export interface DemoRequestRow {
  id: string;
  business_type: string;
  branches_count: number;
  employees_count: number;
  contact: string;
  contact_type: string;
  status: DemoRequestStatus;
  trial_company_id: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  created_at: string;
}

export interface GrowthPanelData {
  funnel: GrowthFunnel;
  requests: DemoRequestRow[];
}

const EMPTY_FUNNEL: GrowthFunnel = {
  landingView: 0,
  ctaClick: 0,
  demoRequestStart: 0,
  demoRequestSubmit: 0,
  demoView: 0,
};

/**
 * Super-admin growth panel data (last 30 days funnel + recent demo
 * requests). Returns null when the growth tables do not exist yet so the
 * super-admin page keeps working before the migration is applied.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadGrowthPanel(admin: any): Promise<GrowthPanelData | null> {
  try {
    const [funnelResult, requestsResult] = await Promise.all([
      admin.rpc('growth_funnel', { p_days: 30 }),
      admin
        .from('demo_requests')
        .select(
          'id, business_type, branches_count, employees_count, contact, contact_type, status, trial_company_id, utm_source, utm_medium, utm_campaign, created_at',
        )
        .order('created_at', { ascending: false })
        .limit(50),
    ]);
    if (funnelResult.error || requestsResult.error) return null;
    const funnel = { ...EMPTY_FUNNEL };
    for (const row of (funnelResult.data ?? []) as { event_type: string; total: number }[]) {
      const total = Number(row.total) || 0;
      if (row.event_type === 'landing_view') funnel.landingView = total;
      else if (row.event_type === 'cta_click') funnel.ctaClick = total;
      else if (row.event_type === 'demo_request_start') funnel.demoRequestStart = total;
      else if (row.event_type === 'demo_request_submit') funnel.demoRequestSubmit = total;
      else if (row.event_type === 'demo_view') funnel.demoView = total;
    }
    return { funnel, requests: (requestsResult.data ?? []) as DemoRequestRow[] };
  } catch {
    return null;
  }
}
