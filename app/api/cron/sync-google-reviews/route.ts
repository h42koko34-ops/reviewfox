// File: app/api/cron/sync-google-reviews/route.ts
// Thin wrapper: auth + run lock + per-company sync via the shared
// lib/server/google-sync module (selected locations only) + claim expiry.
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { timingSafeEqualStr } from '@/lib/security/crypto';
import { checkRateLimit } from '@/lib/security/rate-limit';
import { transitionClaim } from '@/lib/server/claims';
import { syncGoogleCompany } from '@/lib/server/google-sync';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const EXPIRE_LIMIT = 100;

type Admin = ReturnType<typeof createAdminClient>;

/** Expire stale pending claims (>30 days) through the state machine. */
async function expireStaleClaims(admin: Admin, companyId: string) {
  try {
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { data: stale } = await admin
      .from('pre_claims')
      .select('id')
      .eq('company_id', companyId)
      .eq('status', 'pending')
      .lt('created_at', cutoff)
      .limit(EXPIRE_LIMIT);
    for (const claim of stale ?? []) {
      await transitionClaim(admin, { claimId: claim.id, companyId, to: 'expired', actorId: null });
    }
  } catch {
    console.error('[ReviewFox][cron] expiry pass failed.');
  }
}

export async function GET(request: NextRequest) {
  // Fail closed: no CRON_SECRET configured => endpoint is disabled.
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    console.error('[ReviewFox][cron] CRON_SECRET is not configured; refusing to run.');
    return NextResponse.json({ error: 'Cron is not configured.' }, { status: 503 });
  }
  const authHeader = request.headers.get('authorization') ?? '';
  if (!timingSafeEqualStr(authHeader, `Bearer ${cronSecret}`)) {
    return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
  }

  const admin = createAdminClient();

  // Run lock: at most one sync per 5-minute window (distributed via the
  // rate-limit RPC when migrated, bounded in-memory fallback otherwise).
  if (!(await checkRateLimit(admin, 'cron:sync-google-reviews', 1, 300))) {
    return NextResponse.json({ success: true, skipped: true, synced: 0 });
  }

  const { data: companies, error } = await admin
    .from('companies')
    .select('id')
    .eq('status', 'active')
    .not('google_refresh_token', 'is', null);
  if (error) {
    console.error('[ReviewFox][cron] companies query failed.');
    return NextResponse.json({ error: 'Cron sync failed.' }, { status: 500 });
  }

  let totalSynced = 0;
  let failedCompanies = 0;
  let partialCompanies = 0;
  for (const company of companies ?? []) {
    try {
      const result = await syncGoogleCompany(admin, company.id);
      totalSynced += result.synced;
      if (result.status === 'error') failedCompanies += 1;
      else if (result.status === 'partial') partialCompanies += 1;
    } catch {
      failedCompanies += 1;
      console.error('[ReviewFox][cron] company sync failed; continuing with others.');
    }
  }
  // Expiry applies to every active company, not only Google-connected ones.
  const { data: activeCompanies } = await admin.from('companies').select('id').eq('status', 'active');
  for (const c of activeCompanies ?? []) {
    await expireStaleClaims(admin, c.id);
  }
  return NextResponse.json({ success: true, synced: totalSynced, failedCompanies, partialCompanies });
}
