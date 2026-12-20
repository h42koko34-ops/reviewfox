// File: app/api/google/connect/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { requireProfile } from '@/lib/server/auth';
import { sanitizeReturnTo, signOAuthState } from '@/lib/security/crypto';
import { isUuid } from '@/lib/security/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const companyId = request.nextUrl.searchParams.get('companyId');
  const returnTo = sanitizeReturnTo(request.nextUrl.searchParams.get('returnTo'));
  if (!isUuid(companyId)) {
    return NextResponse.json({ error: 'Invalid company.' }, { status: 400 });
  }

  let ctx;
  try {
    // getUser-verified identity + active user/company enforced server-side.
    ctx = await requireProfile(['super_admin', 'company_admin']);
  } catch (err) {
    const code = err instanceof Error ? err.message : '';
    if (code === 'UNAUTHENTICATED') {
      return NextResponse.redirect(new URL('/login', request.url));
    }
    return NextResponse.json({ error: 'Forbidden.' }, { status: 403 });
  }
  const { user, profile, adminClient } = ctx;

  // A company_admin may only connect their own company; a super_admin may
  // connect any existing company.
  if (profile.role === 'company_admin' && profile.company_id !== companyId) {
    return NextResponse.json({ error: 'Forbidden.' }, { status: 403 });
  }
  const { data: company } = await adminClient
    .from('companies')
    .select('id, status')
    .eq('id', companyId)
    .maybeSingle();
  if (!company) return NextResponse.json({ error: 'Company not found.' }, { status: 404 });
  if (profile.role !== 'super_admin' && company.status !== 'active') {
    return NextResponse.json({ error: 'Forbidden.' }, { status: 403 });
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const appUrl = process.env.NEXT_PUBLIC_APP_URL;
  if (!clientId || !appUrl) {
    console.error('[ReviewFox][google/connect] Google OAuth is not configured.');
    return NextResponse.json({ error: 'Google connection is not configured.' }, { status: 500 });
  }

  let state: string;
  try {
    // Short-lived HMAC-signed state bound to this user + company. Unsigned
    // or legacy state formats are rejected by the callback.
    state = signOAuthState({ companyId, userId: user.id, returnTo }, 600);
  } catch {
    console.error('[ReviewFox][google/connect] OAUTH_STATE_SECRET is not configured.');
    return NextResponse.json({ error: 'Google connection is not configured.' }, { status: 500 });
  }

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', `${appUrl.replace(/\/$/, '')}/api/google/callback`);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set(
    'scope',
    ['https://www.googleapis.com/auth/business.manage', 'https://www.googleapis.com/auth/userinfo.email'].join(' '),
  );
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');
  authUrl.searchParams.set('state', state);
  return NextResponse.redirect(authUrl.toString());
}
