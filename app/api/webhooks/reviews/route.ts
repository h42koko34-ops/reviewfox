// File: app/api/webhooks/reviews/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { decisionFor, loadMatchContext, matchReviewToClaims } from '@/lib/ai/review-matcher';
import { featuresOf } from '@/lib/server/auth';
import { transitionClaim } from '@/lib/server/claims';
import { hashSecret, timingSafeEqualStr, webhookSignature } from '@/lib/security/crypto';
import { checkRateLimit, clientIp } from '@/lib/security/rate-limit';
import { isUuid } from '@/lib/security/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 16 * 1024;
const COMPANY_COLUMNS = 'id, status, enabled_features, reward_per_review, webhook_secret_hash';

interface WebhookPayload {
  reviewer_name: string;
  review_text: string;
  rating: number;
  review_date: string;
  google_review_id?: string;
}

/**
 * Webhook authentication design (audit items 2/4):
 * The company secret itself is never stored — only webhook_secret_hash
 * (SHA-256). Senders authenticate with headers:
 *   x-reviewfox-company-id:     <company uuid>            (preferred)
 *   x-reviewfox-webhook-secret: <secret shown once at generation>
 * We compare hashSecret(presented) with the stored hash in constant time.
 * Optionally, senders may ALSO sign the body:
 *   x-reviewfox-timestamp: <unix seconds, within 5 minutes>
 *   x-reviewfox-signature: hex HMAC-SHA256 of `${timestamp}.${rawBody}`
 *                          keyed by SHA-256(secret) hex — a value the sender
 *                          can derive from the secret it holds, while the
 *                          server only ever stores that hash. If a signature
 *                          header is present it MUST verify.
 * Temporary compatibility: before the migration, a company may still have a
 * plaintext webhook_secret column; lookup by that value is supported but the
 * value is never returned or logged, and hash auth takes precedence.
 */
function parsePayload(raw: string): WebhookPayload | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const allowed = new Set(['reviewer_name', 'review_text', 'rating', 'review_date', 'google_review_id']);
  if (Object.keys(b).some((k) => !allowed.has(k))) return null;
  if (typeof b.reviewer_name !== 'string' || !b.reviewer_name.trim() || b.reviewer_name.trim().length > 150) return null;
  if (typeof b.review_text !== 'string' || b.review_text.length > 4000) return null;
  if (typeof b.rating !== 'number' || !Number.isInteger(b.rating) || b.rating < 1 || b.rating > 5) return null;
  if (typeof b.review_date !== 'string' || b.review_date.length > 40) return null;
  const t = Date.parse(b.review_date);
  if (!Number.isFinite(t) || t > Date.now() + 24 * 60 * 60 * 1000 || t < Date.UTC(2000, 0, 1)) return null;
  if (
    b.google_review_id !== undefined &&
    (typeof b.google_review_id !== 'string' || !b.google_review_id.trim() || b.google_review_id.length > 200)
  ) {
    return null;
  }
  return {
    reviewer_name: b.reviewer_name.trim(),
    review_text: b.review_text.trim(),
    rating: b.rating,
    review_date: new Date(t).toISOString(),
    google_review_id: typeof b.google_review_id === 'string' ? b.google_review_id.trim() : undefined,
  };
}

export async function POST(request: NextRequest) {
  try {
    const ip = clientIp(request);
    const admin = createAdminClient();

    // Pre-auth IP throttle to blunt secret guessing.
    if (!(await checkRateLimit(admin, `webhook:ip:${ip}`, 60, 60))) {
      return NextResponse.json({ error: 'Too many requests.' }, { status: 429 });
    }

    const contentLength = Number(request.headers.get('content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return NextResponse.json({ error: 'Payload too large.' }, { status: 413 });
    }
    const rawBody = await request.text();
    if (rawBody.length > MAX_BODY_BYTES) {
      return NextResponse.json({ error: 'Payload too large.' }, { status: 413 });
    }

    const secret = request.headers.get('x-reviewfox-webhook-secret')?.trim() ?? '';
    const companyIdHeader = request.headers.get('x-reviewfox-company-id')?.trim() ?? '';
    if (secret.length < 16 || secret.length > 256 || (companyIdHeader && !isUuid(companyIdHeader))) {
      return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
    }
    const presentedHash = hashSecret(secret);

    // Resolve the company by id (preferred) or by secret hash; fall back to
    // the legacy plaintext column only if the hash column/row is absent.
    type CompanyRow = {
      id: string;
      status: string;
      enabled_features: unknown;
      reward_per_review: number;
      webhook_secret_hash?: string | null;
    };
    let company: CompanyRow | null = null;
    const byHash = companyIdHeader
      ? await admin.from('companies').select(COMPANY_COLUMNS).eq('id', companyIdHeader).maybeSingle()
      : await admin.from('companies').select(COMPANY_COLUMNS).eq('webhook_secret_hash', presentedHash).maybeSingle();
    if (!byHash.error && byHash.data) {
      const row = byHash.data as CompanyRow;
      if (row.webhook_secret_hash && timingSafeEqualStr(row.webhook_secret_hash, presentedHash)) {
        company = row;
      }
    }
    if (!company) {
      // Legacy pre-migration rows: plaintext secret column still present.
      const legacy = await admin
        .from('companies')
        .select('id, status, enabled_features, reward_per_review, webhook_secret')
        .eq('webhook_secret', secret)
        .maybeSingle();
      if (!legacy.error && legacy.data && (!companyIdHeader || legacy.data.id === companyIdHeader)) {
        company = legacy.data as CompanyRow;
      }
    }
    if (!company || company.status !== 'active') {
      return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
    }

    // Optional HMAC signature + replay window. If present, it must verify
    // against the stored hash-derived key (see design note above).
    const signature = request.headers.get('x-reviewfox-signature')?.trim();
    const timestamp = request.headers.get('x-reviewfox-timestamp')?.trim();
    if (signature || timestamp) {
      const ts = Number(timestamp);
      const fresh =
        !!timestamp && Number.isFinite(ts) && Math.abs(Date.now() / 1000 - ts) <= 300;
      const key = company.webhook_secret_hash ?? presentedHash;
      const expected = fresh ? webhookSignature(key, timestamp!, rawBody) : '';
      if (!fresh || !signature || !timingSafeEqualStr(signature.toLowerCase(), expected)) {
        return NextResponse.json({ error: 'Invalid signature.' }, { status: 401 });
      }
    }

    if (!(await checkRateLimit(admin, `webhook:${ip}:${company.id}`, 30, 60))) {
      return NextResponse.json({ error: 'Too many requests.' }, { status: 429 });
    }

    const payload = parsePayload(rawBody);
    if (!payload) return NextResponse.json({ error: 'Invalid payload.' }, { status: 400 });

    // Dedupe before spending AI budget: google_review_id when provided,
    // otherwise reviewer name + date.
    let existingQuery = admin
      .from('actual_reviews')
      .select('id')
      .eq('company_id', company.id);
    existingQuery = payload.google_review_id
      ? existingQuery.eq('google_review_id', payload.google_review_id)
      : existingQuery.eq('reviewer_name', payload.reviewer_name).eq('review_date', payload.review_date);
    const { data: existing } = await existingQuery.maybeSingle();
    if (existing) return NextResponse.json({ success: true, duplicate: true }, { status: 200 });

    const { candidateClaims, recentReviews } = await loadMatchContext(admin, company.id, payload.review_date);
    const aiResult = await matchReviewToClaims({
      review: {
        reviewer_name: payload.reviewer_name,
        review_text: payload.review_text,
        rating: payload.rating,
        review_date: payload.review_date,
      },
      candidateClaims,
      enabledFeatures: featuresOf(company),
      recentReviews,
    });
    const decision = decisionFor(aiResult);
    const matchedClaimId = decision ? aiResult.matched_claim_id : null;
    const candidateClaimId = aiResult.matched_claim_id;

    const insertRow: Record<string, unknown> = {
      company_id: company.id,
      reviewer_name: payload.reviewer_name,
      review_text: payload.review_text,
      rating: payload.rating,
      review_date: payload.review_date,
      matched_claim_id: matchedClaimId,
      candidate_claim_id: candidateClaimId,
      ai_confidence: aiResult.confidence,
      ai_reasoning_ar: aiResult.ai_reasoning_ar,
      ai_reasoning_en: aiResult.ai_reasoning_en,
      is_suspicious: aiResult.is_suspicious,
    };
    if (payload.google_review_id) insertRow.google_review_id = payload.google_review_id;
    let { error: insertError } = await admin.from('actual_reviews').insert(insertRow);
    if (insertError && payload.google_review_id) {
      // google_review_id column may not exist pre-migration; retry without it.
      const { google_review_id: _omit, ...withoutId } = insertRow;
      void _omit;
      ({ error: insertError } = await admin.from('actual_reviews').insert(withoutId));
    }
    if (insertError) {
      if (insertError.code === '23505') {
        return NextResponse.json({ success: true, duplicate: true }, { status: 200 });
      }
      console.error('[ReviewFox][webhook] insert failed.');
      return NextResponse.json({ error: 'Failed to save review.' }, { status: 500 });
    }

    if (decision && matchedClaimId) {
      await transitionClaim(admin, {
        claimId: matchedClaimId,
        companyId: company.id,
        to: decision,
        actorId: null,
        rewardPerReview: company.reward_per_review,
      });
    }

    // Never echo the stored review or AI analysis back to the sender.
    return NextResponse.json({ success: true, duplicate: false }, { status: 200 });
  } catch (err) {
    console.error('[ReviewFox][webhook] failed:', err instanceof Error ? err.name : 'unknown');
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}
