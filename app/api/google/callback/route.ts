// File: app/api/google/callback/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { encryptSecret, sanitizeReturnTo, verifyOAuthState } from '@/lib/security/crypto';
import { isEmail } from '@/lib/security/validation';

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
  const fail = (code: string) => NextResponse.redirect(`${base}${returnTo}?google_error=${code}`);

  const code = params.get('code');
  if (params.get('error') || !code || code.length > 512) return fail('access_denied');

  // The browser completing the flow must be the same authenticated user who
  // started it, with authority over that exact company — checked BEFORE any
  // token exchange or database write.
  const supabase = await createClient();
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();
  if (userError || !user || user.id !== state.userId) return fail('unauthorized');

  const admin = createAdminClient();
  const { data: profile } = await admin
    .from('profiles')
    .select('role, company_id, is_active')
    .eq('id', user.id)
    .maybeSingle();
  const authorized =
    profile?.is_active !== false &&
    (profile?.role === 'super_admin' ||
      (profile?.role === 'company_admin' && profile?.company_id === state.companyId));
  if (!authorized) return fail('unauthorized');

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) return fail('server_error');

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
    if (!tokenResponse.ok || !tokenData?.access_token) return fail('token_failed');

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
      google_connected_email: connectedEmail,
      google_connected_at: new Date().toISOString(),
    };
    if (tokenData.refresh_token) {
      // Encrypted at rest; if the encryption key is missing we fail rather
      // than ever storing the refresh token in plaintext.
      update.google_refresh_token = encryptSecret(tokenData.refresh_token);
    }

    const { data: updated, error: dbError } = await admin
      .from('companies')
      .update(update)
      .eq('id', state.companyId)
      .select('id');
    if (dbError || !updated?.length) {
      console.error('[ReviewFox][google/callback] company update failed.');
      return fail('db_error');
    }
    return NextResponse.redirect(`${base}${returnTo}?google_connected=true`);
  } catch (err) {
    console.error('[ReviewFox][google/callback] failed:', err instanceof Error ? err.name : 'unknown');
    return fail('server_error');
  }
}
