import { NextResponse } from 'next/server';
import { requireProfile, safeError } from '@/lib/server/auth';
import { checkRateLimit } from '@/lib/security/rate-limit';

export const dynamic = 'force-dynamic';

/** Register/refresh this device's FCM token for the signed-in profile. */
export async function POST(request: Request) {
  try {
    const { adminClient, profile } = await requireProfile(
      ['super_admin', 'company_admin', 'employee'],
      { requireActiveCompany: false },
    );
    const allowed = await checkRateLimit(adminClient, `push-register:${profile.id}`, 20, 3600);
    if (!allowed) return NextResponse.json({ error: 'RATE_LIMITED' }, { status: 429 });
    const body = (await request.json().catch(() => null)) as { token?: unknown; platform?: unknown } | null;
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    if (body?.platform !== 'android' || token.length < 20 || token.length > 4096) {
      return NextResponse.json({ error: 'INVALID_TOKEN' }, { status: 400 });
    }
    const now = new Date().toISOString();
    const { error } = await adminClient.from('device_push_tokens').upsert(
      {
        profile_id: profile.id,
        company_id: profile.company_id,
        platform: 'android',
        token,
        last_seen_at: now,
        updated_at: now,
      },
      { onConflict: 'token' },
    );
    if (error) {
      return NextResponse.json({ error: safeError(error, 'PUSH_REGISTER_FAILED') }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (message === 'UNAUTHENTICATED' || message === 'FORBIDDEN' || message === 'USER_INACTIVE') {
      return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
    }
    return NextResponse.json({ error: safeError(err, 'PUSH_REGISTER_FAILED') }, { status: 500 });
  }
}

/** Remove this profile's device tokens (logout / opt-out). */
export async function DELETE(request: Request) {
  try {
    const { adminClient, profile } = await requireProfile(
      ['super_admin', 'company_admin', 'employee'],
      { requireActiveCompany: false },
    );
    const body = (await request.json().catch(() => null)) as { token?: unknown } | null;
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    let query = adminClient.from('device_push_tokens').delete().eq('profile_id', profile.id);
    if (token) query = query.eq('token', token);
    const { error } = await query;
    if (error) {
      return NextResponse.json({ error: safeError(error, 'PUSH_UNREGISTER_FAILED') }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (message === 'UNAUTHENTICATED' || message === 'FORBIDDEN' || message === 'USER_INACTIVE') {
      return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
    }
    return NextResponse.json({ error: safeError(err, 'PUSH_UNREGISTER_FAILED') }, { status: 500 });
  }
}
