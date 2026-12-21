// File: app/api/cron/sync-google-reviews/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { decisionFor, loadMatchContext, matchReviewToClaims } from '@/lib/ai/review-matcher';
import { featuresOf } from '@/lib/server/auth';
import { transitionClaim } from '@/lib/server/claims';
import { decryptSecret, encryptSecret, timingSafeEqualStr } from '@/lib/security/crypto';
import { checkRateLimit } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const STAR_RATING_MAP: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
const MAX_REVIEW_PAGES_PER_LOCATION = 10; // 50/page => up to 500 reviews/location/run
const RETRY_UNMATCHED_LIMIT = 10;
const EXPIRE_LIMIT = 100;

type Admin = ReturnType<typeof createAdminClient>;

interface CompanyRow {
  id: string;
  status: string;
  enabled_features: unknown;
  reward_per_review: number;
  google_refresh_token: string | null;
  google_location_name?: string | null;
}

interface DiscoveredLocation { path: string; title: string | null }
interface SyncLocation { path: string; locationId: string | null }

interface GoogleReview {
  googleReviewId: string | null;
  reviewerName: string;
  reviewText: string;
  rating: number;
  reviewDateIso: string;
}

async function fetchJson(url: string, init: RequestInit, timeoutMs = 15_000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { ok: res.ok, status: res.status, data };
}

/**
 * Exchange the (decrypted) refresh token. Rotated refresh tokens are stored
 * encrypted; invalid_grant marks the company disconnected so the UI can ask
 * for reconnection instead of failing silently forever.
 */
async function getAccessToken(
  admin: Admin,
  company: CompanyRow,
): Promise<string | null> {
  let refreshToken: string | null = null;
  try {
    refreshToken = decryptSecret(company.google_refresh_token);
  } catch {
    console.error('[ReviewFox][cron] refresh token decrypt failed for a company.');
    return null;
  }
  if (!refreshToken) return null;
  try {
    const { ok, data } = await fetchJson('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID ?? '',
        client_secret: process.env.GOOGLE_CLIENT_SECRET ?? '',
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    if (!ok || typeof data?.access_token !== 'string') {
      if (data?.error === 'invalid_grant') {
        // Definitive revocation/expiry: clear connection markers + token.
        const cleared = await admin
          .from('companies')
          .update({ google_refresh_token: null, google_connected_email: null, google_connected_at: null })
          .eq('id', company.id);
        if (cleared.error) {
          await admin.from('companies').update({ google_refresh_token: null }).eq('id', company.id);
        }
        console.error('[ReviewFox][cron] Google connection revoked (invalid_grant); company marked disconnected.');
      }
      return null;
    }
    if (typeof data.refresh_token === 'string' && data.refresh_token) {
      try {
        await admin
          .from('companies')
          .update({ google_refresh_token: encryptSecret(data.refresh_token) })
          .eq('id', company.id);
      } catch {
        console.error('[ReviewFox][cron] could not store rotated refresh token (encryption key?).');
      }
    }
    return data.access_token;
  } catch {
    return null;
  }
}

/** All locations for the connected Google account(s), paginated. */
async function discoverLocations(accessToken: string): Promise<DiscoveredLocation[]> {
  const locations: DiscoveredLocation[] = [];
  let accountPageToken: string | undefined;
  do {
    const url = new URL('https://mybusinessaccountmanagement.googleapis.com/v1/accounts');
    url.searchParams.set('pageSize', '100');
    if (accountPageToken) url.searchParams.set('pageToken', accountPageToken);
    const { ok, data } = await fetchJson(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!ok) break;
    const accounts = Array.isArray(data?.accounts) ? (data.accounts as { name?: string }[]) : [];
    for (const account of accounts) {
      if (!account.name) continue;
      let locPageToken: string | undefined;
      do {
        const locUrl = new URL(
          `https://mybusinessbusinessinformation.googleapis.com/v1/${account.name}/locations`,
        );
        locUrl.searchParams.set('readMask', 'name,title');
        locUrl.searchParams.set('pageSize', '100');
        if (locPageToken) locUrl.searchParams.set('pageToken', locPageToken);
        const loc = await fetchJson(locUrl.toString(), {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!loc.ok) break;
        const locs = Array.isArray(loc.data?.locations) ? (loc.data.locations as { name?: string; title?: string }[]) : [];
        for (const l of locs) if (l.name) locations.push({ path: `${account.name}/${l.name}`, title: l.title?.trim().slice(0,160) || null });
        locPageToken = typeof loc.data?.nextPageToken === 'string' ? loc.data.nextPageToken : undefined;
      } while (locPageToken);
    }
    accountPageToken = typeof data?.nextPageToken === 'string' ? data.nextPageToken : undefined;
  } while (accountPageToken);
  return locations;
}

/**
 * Location paths to sync, each resolved to an explicit company_locations
 * branch row so synced reviews carry branch attribution. Stored paths,
 * existing branch rows and every discovered Google location are included.
 */
async function locationsForCompany(
  admin: Admin,
  company: CompanyRow,
  accessToken: string,
): Promise<SyncLocation[]> {
  const titles = new Map<string, string | null>();
  if (company.google_location_name) titles.set(company.google_location_name, null);
  const knownIds = new Map<string, string>();
  try {
    const { data, error } = await admin
      .from('company_locations')
      .select('id, name, google_location_name')
      .eq('company_id', company.id);
    if (!error && Array.isArray(data)) {
      for (const row of data as { id: string; name?: string; google_location_name?: string | null }[]) {
        if (row.google_location_name) {
          titles.set(row.google_location_name, row.name ?? null);
          knownIds.set(row.google_location_name, row.id);
        }
      }
    }
  } catch {
    /* locations table not migrated yet — safe fallback below */
  }
  const discovered = await discoverLocations(accessToken).catch(() => [] as DiscoveredLocation[]);
  for (const loc of discovered) titles.set(loc.path, loc.title ?? titles.get(loc.path) ?? null);
  if (!company.google_location_name && discovered.length) {
    await admin
      .from('companies')
      .update({ google_location_name: discovered[0].path })
      .eq('id', company.id)
      .then(() => undefined, () => undefined);
  }
  const result: SyncLocation[] = [];
  for (const [path, title] of titles) {
    let locationId = knownIds.get(path) ?? null;
    if (!locationId) {
      try {
        const { data, error } = await admin
          .from('company_locations')
          .insert({
            company_id: company.id,
            name: title || `Google branch ${path.split('/').pop() ?? ''}`.trim(),
            google_location_name: path,
          })
          .select('id')
          .single();
        if (!error && data) locationId = data.id;
        else {
          const { data: existing } = await admin
            .from('company_locations').select('id')
            .eq('company_id', company.id).eq('google_location_name', path).maybeSingle();
          locationId = existing?.id ?? null;
        }
      } catch { locationId = null; }
    }
    result.push({ path, locationId });
  }
  return result;
}

async function recordSyncState(
  admin: Admin, companyId: string,
  status: 'ok' | 'error' | 'partial', errorText: string | null,
) {
  try {
    await admin.from('companies').update({
      google_last_sync_at: new Date().toISOString(),
      google_last_sync_status: status,
      google_last_sync_error: errorText,
    }).eq('id', companyId);
  } catch { /* pre-migration schema: sync itself must not fail */ }
}

/** Paginated reviews for one location (newest first), bounded per run. */
async function fetchLocationReviews(accessToken: string, locationPath: string): Promise<GoogleReview[]> {
  const reviews: GoogleReview[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_REVIEW_PAGES_PER_LOCATION; page++) {
    const url = new URL(`https://mybusiness.googleapis.com/v4/${locationPath}/reviews`);
    url.searchParams.set('pageSize', '50');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const { ok, data } = await fetchJson(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!ok) break;
    const pageReviews = Array.isArray(data?.reviews) ? (data.reviews as Record<string, unknown>[]) : [];
    for (const g of pageReviews) {
      const reviewer = (g.reviewer ?? {}) as { displayName?: string };
      const name = typeof g.name === 'string' ? g.name : '';
      const createTime = typeof g.createTime === 'string' ? Date.parse(g.createTime) : NaN;
      reviews.push({
        googleReviewId:
          (typeof g.reviewId === 'string' && g.reviewId) ||
          (name.includes('/reviews/') ? name.split('/reviews/')[1] : null) ||
          null,
        reviewerName: (reviewer.displayName ?? '').trim().slice(0, 150) || 'Google User',
        reviewText: (typeof g.comment === 'string' ? g.comment : '').trim().slice(0, 4000),
        rating: STAR_RATING_MAP[String(g.starRating)] ?? 5,
        reviewDateIso: Number.isFinite(createTime) ? new Date(createTime).toISOString() : new Date().toISOString(),
      });
    }
    pageToken = typeof data?.nextPageToken === 'string' ? data.nextPageToken : undefined;
    if (!pageToken || pageReviews.length === 0) break;
    // Reviews come newest-first; once a whole page is >90 days old, older
    // pages cannot match pending claims (30-day window) — stop paging.
    const oldest = reviews[reviews.length - 1];
    if (oldest && Date.parse(oldest.reviewDateIso) < Date.now() - 90 * 24 * 60 * 60 * 1000) break;
  }
  return reviews;
}

/** Run AI matching for a stored/new review and apply the claim decision. */
async function matchAndApply(
  admin: Admin,
  company: CompanyRow,
  review: { reviewerName: string; reviewText: string; rating: number; reviewDateIso: string },
) {
  const { candidateClaims, recentReviews } = await loadMatchContext(admin, company.id, review.reviewDateIso);
  const aiResult = await matchReviewToClaims({
    review: {
      reviewer_name: review.reviewerName,
      review_text: review.reviewText,
      rating: review.rating,
      review_date: review.reviewDateIso,
    },
    candidateClaims,
    enabledFeatures: featuresOf(company),
    recentReviews,
  });
  const decision = decisionFor(aiResult);
  return {
    aiResult,
    decision,
    matchedClaimId: decision ? aiResult.matched_claim_id : null,
    candidateClaimId: aiResult.matched_claim_id,
  };
}

async function applyDecision(
  admin: Admin,
  company: CompanyRow,
  matchedClaimId: string | null,
  decision: ReturnType<typeof decisionFor>,
) {
  if (!decision || !matchedClaimId) return;
  await transitionClaim(admin, {
    claimId: matchedClaimId,
    companyId: company.id,
    to: decision,
    actorId: null,
    rewardPerReview: company.reward_per_review,
  });
}

async function syncCompany(admin: Admin, company: CompanyRow): Promise<number> {
  let synced = 0;
  const accessToken = await getAccessToken(admin, company);
  if (!accessToken) {
    await recordSyncState(admin, company.id, 'error', 'google_access_token_failed');
    return 0;
  }
  const locations = await locationsForCompany(admin, company, accessToken);
  let locationFailures = 0;

  for (const { path: locationPath, locationId } of locations) {
    let googleReviews: GoogleReview[] = [];
    try {
      googleReviews = await fetchLocationReviews(accessToken, locationPath);
    } catch {
      locationFailures += 1;
      console.error('[ReviewFox][cron] location fetch failed; continuing with other locations.');
      continue;
    }
    for (const gReview of googleReviews) {
      try {
        // Dedupe by stable Google review id; fall back to name+date for
        // legacy rows / pre-migration schema.
        let existing: { id: string; reviewer_name: string | null; review_text: string | null; rating: number | null; matched_claim_id: string | null; location_id?: string | null } | null = null;
        if (gReview.googleReviewId) {
          const byId = await admin
            .from('actual_reviews')
            .select('id, reviewer_name, review_text, rating, matched_claim_id, location_id')
            .eq('company_id', company.id)
            .eq('google_review_id', gReview.googleReviewId)
            .maybeSingle();
          if (!byId.error) existing = byId.data;
        }
        if (!existing) {
          const byName = await admin
            .from('actual_reviews')
            .select('id, reviewer_name, review_text, rating, matched_claim_id, location_id')
            .eq('company_id', company.id)
            .eq('reviewer_name', gReview.reviewerName)
            .eq('review_date', gReview.reviewDateIso)
            .maybeSingle();
          existing = byName.data ?? null;
        }

        if (existing) {
          // Reflect edits made on Google; never touch match/points here.
          const patch: Record<string, unknown> = {};
          if (existing.reviewer_name !== gReview.reviewerName) patch.reviewer_name = gReview.reviewerName;
          if ((existing.review_text ?? '') !== gReview.reviewText) patch.review_text = gReview.reviewText;
          if (existing.rating !== gReview.rating) patch.rating = gReview.rating;
          if (gReview.googleReviewId) patch.google_review_id = gReview.googleReviewId;
          if (locationId && !existing.location_id) patch.location_id = locationId;
          if (Object.keys(patch).length) {
            const upd = await admin
              .from('actual_reviews')
              .update(patch)
              .eq('id', existing.id)
              .eq('company_id', company.id);
            if (upd.error && patch.google_review_id) {
              const { google_review_id: _omit, ...rest } = patch;
              void _omit;
              if (Object.keys(rest).length) {
                await admin.from('actual_reviews').update(rest).eq('id', existing.id).eq('company_id', company.id);
              }
            }
          }
          continue;
        }

        const { aiResult, decision, matchedClaimId, candidateClaimId } = await matchAndApply(admin, company, gReview);
        const insertRow: Record<string, unknown> = {
          company_id: company.id,
          reviewer_name: gReview.reviewerName,
          review_text: gReview.reviewText,
          rating: gReview.rating,
          review_date: gReview.reviewDateIso,
          matched_claim_id: matchedClaimId,
          candidate_claim_id: candidateClaimId,
          location_id: locationId,
          ai_confidence: aiResult.confidence,
          ai_reasoning_ar: aiResult.ai_reasoning_ar,
          ai_reasoning_en: aiResult.ai_reasoning_en,
          is_suspicious: aiResult.is_suspicious,
        };
        if (gReview.googleReviewId) insertRow.google_review_id = gReview.googleReviewId;
        let { error: insertError } = await admin.from('actual_reviews').insert(insertRow);
        if (insertError && gReview.googleReviewId && insertError.code !== '23505') {
          const { google_review_id: _omit, ...withoutId } = insertRow;
          void _omit;
          ({ error: insertError } = await admin.from('actual_reviews').insert(withoutId));
        }
        if (insertError) continue; // duplicate race or DB issue: isolate & move on
        synced += 1;
        await applyDecision(admin, company, matchedClaimId, decision);
      } catch {
        console.error('[ReviewFox][cron] review sync failed; continuing.');
      }
    }
  }

  // Retry matching for recent reviews that never matched (AI outage, claim
  // submitted later, earlier low confidence). Bounded per run/company.
  try {
    const since = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
    const { data: unmatched } = await admin
      .from('actual_reviews')
      .select('id, reviewer_name, review_text, rating, review_date, review_queue_status')
      .eq('company_id', company.id)
      .is('matched_claim_id', null)
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(RETRY_UNMATCHED_LIMIT);
    for (const row of unmatched ?? []) {
      try {
        if (row.review_queue_status && row.review_queue_status !== 'open') continue;
        const { aiResult, decision, matchedClaimId, candidateClaimId } = await matchAndApply(admin, company, {
          reviewerName: row.reviewer_name ?? 'Google User',
          reviewText: row.review_text ?? '',
          rating: row.rating ?? 5,
          reviewDateIso: row.review_date ?? new Date().toISOString(),
        });
        await admin
          .from('actual_reviews')
          .update({
            matched_claim_id: matchedClaimId,
            candidate_claim_id: candidateClaimId,
            ai_confidence: aiResult.confidence,
            ai_reasoning_ar: aiResult.ai_reasoning_ar,
            ai_reasoning_en: aiResult.ai_reasoning_en,
            is_suspicious: aiResult.is_suspicious,
          })
          .eq('id', row.id)
          .eq('company_id', company.id)
          .is('matched_claim_id', null);
        await applyDecision(admin, company, matchedClaimId, decision);
      } catch {
        console.error('[ReviewFox][cron] unmatched-retry failed; continuing.');
      }
    }
  } catch {
    console.error('[ReviewFox][cron] unmatched-retry pass failed.');
  }

  await recordSyncState(
    admin, company.id,
    locations.length === 0 || locationFailures > 0 ? 'partial' : 'ok',
    locations.length === 0 ? 'no_google_locations'
      : locationFailures > 0 ? 'some_locations_failed' : null,
  );
  return synced;
}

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

  const columns =
    'id, status, enabled_features, reward_per_review, google_refresh_token, google_location_name';
  let { data: companies, error } = await admin
    .from('companies')
    .select(columns)
    .eq('status', 'active')
    .not('google_refresh_token', 'is', null);
  if (error) {
    // google_location_name may not exist pre-migration.
    const fallback = await admin
      .from('companies')
      .select('id, status, enabled_features, reward_per_review, google_refresh_token')
      .eq('status', 'active')
      .not('google_refresh_token', 'is', null);
    companies = fallback.data as typeof companies;
    error = fallback.error;
  }
  if (error) {
    console.error('[ReviewFox][cron] companies query failed.');
    return NextResponse.json({ error: 'Cron sync failed.' }, { status: 500 });
  }

  let totalSynced = 0;
  let failedCompanies = 0;
  for (const company of (companies ?? []) as CompanyRow[]) {
    try {
      totalSynced += await syncCompany(admin, company);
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
  return NextResponse.json({ success: true, synced: totalSynced, failedCompanies });
}
