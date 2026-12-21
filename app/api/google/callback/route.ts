// File: app/api/google/callback/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { encryptSecret, sanitizeReturnTo, verifyOAuthState } from '@/lib/security/crypto';
import { isEmail } from '@/lib/security/validation';
import {
  auditGoogle,
  classifyOAuthCallbackError,
  resolveRefreshTokenUpdate,
} from '@/lib/server/google-sync';
import type { GoogleErrorCode } from '@/lib/onboarding/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function appBase(request: NextRequest): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL;
  if (configured) {
    try {
      const u = new URL(configured);
      if (u.protocol === 'https:' || u.hostname === 'localhost') return u.origin;
    } catch {
      /* fall through to request origin */
    }
  }
  return request.nextUrl.origin;
}

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const base = appBase(request);

  // Only a short-lived HMAC-signed state is accepted; legacy unsigned state
  // (raw company id / plain JSON) is rejected before anything else happens.
  let state = null;
  try {
    state = verifyOAuthState(params.get('state'));
  } catch {
    state = null;
  }
  if (!state) {
    return NextResponse.redirect(`${base}/dashboard?google_error=invalid_state`);
  }
  const returnTo = sanitizeReturnTo(state.returnTo);
  const fail = (code: GoogleErrorCode) =>
    NextResponse.redirect(`${base}${returnTo}?google_error=${code}`);

  const admin = createAdminClient();
  // Audit connect failures/success without any secret material. Best-effort:
  // auditGoogle never throws, so it cannot mask the real outcome.
  const auditFailure = (errorCode: GoogleErrorCode) =>
    auditGoogle(admin, state.companyId, state.userId, 'google.connect', {
      result: 'failure',
      errorCode,
    });

  const code = params.get('code');
  // access_denied (user declined consent) is distinct from a broken code.
  const callbackError = classifyOAuthCallbackError(params.get('error'), code);
  if (callbackError || !code) {
    await auditFailure(callbackError ?? 'token_failed');
    return fail(callbackError ?? 'token_failed');
  }

  // The browser completing the flow must be the same authenticated user who
  // started it, with authority over that exact company — checked BEFORE any
  // token exchange or database write.
  const supabase = await createClient();
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();
  if (userError || !user || user.id !== state.userId) {
    await auditFailure('unauthorized');
    return fail('unauthorized');
  }

  const { data: profile } = await admin
    .from('profiles')
    .select('role, company_id, is_active')
    .eq('id', user.id)
    .maybeSingle();
  const authorized =
    profile?.is_active !== false &&
    (profile?.role === 'super_admin' ||
      (profile?.role === 'company_admin' && profile?.company_id === state.companyId));
  if (!authorized) {
    await auditFailure('unauthorized');
    return fail('unauthorized');
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    await auditFailure('server_error');
    return fail('server_error');
  }

  // Existing connection context, read before the exchange: whether a stored
  // refresh token exists decides if a token-less response is fatal (item 2),
  // and the stored email survives a userinfo hiccup.
  const { data: existingCompany, error: existingError } = await admin
    .from('companies')
    .select('id, google_refresh_token, google_connected_email, google_last_sync_error')
    .eq('id', state.companyId)
    .maybeSingle();
  if (existingError || !existingCompany) {
    await auditFailure('db_error');
    return fail('db_error');
  }

  try {
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: `${base}/api/google/callback`,
        grant_type: 'authorization_code',
      }),
      signal: AbortSignal.timeout(15_000),
    });
    // Token payloads are never logged.
    const tokenData = (await tokenResponse.json().catch(() => null)) as {
      access_token?: string;
      refresh_token?: string;
    } | null;
    if (!tokenResponse.ok || !tokenData?.access_token) {
      await auditFailure('token_failed');
      return fail('token_failed');
    }

    // Item 2: no new refresh_token and none stored => this "connection"
    // could never sync. Do not stamp email/connected_at; surface the real
    // problem. With a stored token, a token-less reconnect keeps it.
    const refresh = resolveRefreshTokenUpdate(
      tokenData.refresh_token ?? null,
      existingCompany.google_refresh_token ?? null,
    );
    if (!refresh.ok) {
      await auditFailure('missing_refresh_token');
      return fail('missing_refresh_token');
    }

    let connectedEmail: string | null = null;
    try {
      const userResponse = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (userResponse.ok) {
        const userData = (await userResponse.json().catch(() => null)) as { email?: unknown } | null;
        connectedEmail = isEmail(userData?.email) ? userData.email : null;
      }
    } catch {
      connectedEmail = null; // email is informational; connection can proceed
    }

    const update: Record<string, unknown> = {
      google_connected_email: connectedEmail ?? existingCompany.google_connected_email ?? null,
      google_connected_at: new Date().toISOString(),
    };
    if (refresh.action === 'store_new' && tokenData.refresh_token) {
      // Encrypted at rest; if the encryption key is missing we fail rather
      // than ever storing the refresh token in plaintext.
      update.google_refresh_token = encryptSecret(tokenData.refresh_token);
    }
    // A successful reconnect after token expiry clears the stale expired
    // state; other sync history is left for the next sync to overwrite.
    if (existingCompany.google_last_sync_error === 'token_expired') {
      update.google_last_sync_status = null;
      update.google_last_sync_error = null;
    }

    const { data: updated, error: dbError } = await admin
      .from('companies')
      .update(update)
      .eq('id', state.companyId)
      .select('id');
    if (dbError || !updated?.length) {
      console.error('[ReviewFox][google/callback] company update failed.');
      await auditFailure('db_error');
      return fail('db_error');
    }
    await auditGoogle(admin, state.companyId, state.userId, 'google.connect', {
      result: 'success',
      refreshTokenUpdated: refresh.action === 'store_new',
    });
    return NextResponse.redirect(`${base}${returnTo}?google_connected=true`);
  } catch (err) {
    console.error('[ReviewFox][google/callback] failed:', err instanceof Error ? err.name : 'unknown');
    await auditFailure('server_error');
    return fail('server_error');
  }
}
