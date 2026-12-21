// File: app/invite/[token]/actions.ts
'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { createAdminClient } from '@/lib/supabase/admin';
import { checkRateLimit, clientIp } from '@/lib/security/rate-limit';
import { isValidPassword } from '@/lib/security/validation';
import {
  hashInviteToken,
  inviteStatus,
  isPlausibleInviteToken,
} from '@/lib/onboarding/invitations';

type AcceptError =
  | 'invalid' | 'expired' | 'used' | 'password' | 'mismatch'
  | 'quota' | 'rate_limited' | 'failed';

/**
 * Accept an employee invitation. The raw token arrives from the invite URL;
 * only its SHA-256 hash is queried. Every failure is a generic code rendered
 * by the page — nothing here reveals whether an email/account exists, and
 * the token is never logged.
 */
export async function acceptEmployeeInvitation(formData: FormData): Promise<void> {
  const tokenRaw = formData.get('token');
  const token = typeof tokenRaw === 'string' ? tokenRaw.trim() : '';
  const password = formData.get('password');
  const confirm = formData.get('confirmPassword');

  let target = '/login?invited=1';
  const fail = (code: AcceptError) => {
    // Token is already in the URL the invitee opened; echoing it back to the
    // same page keeps the form usable after a validation error.
    target = isPlausibleInviteToken(token)
      ? `/invite/${token}?error=${code}`
      : `/login?invite_error=${code}`;
  };

  try {
    if (!isPlausibleInviteToken(token)) {
      fail('invalid');
    } else if (!isValidPassword(password)) {
      fail('password');
    } else if (password !== confirm) {
      fail('mismatch');
    } else {
      const tokenHash = hashInviteToken(token);
      const admin = createAdminClient();
      const ip = clientIp({ headers: await headers() });
      const [byToken, byIp] = await Promise.all([
        checkRateLimit(admin, `invite-accept:token:${tokenHash}`, 10, 900),
        checkRateLimit(admin, `invite-accept:ip:${ip}`, 30, 900),
      ]);
      if (!byToken || !byIp) {
        fail('rate_limited');
      } else {
        target = await accept(admin, tokenHash, password, fail) ?? target;
      }
    }
  } catch {
    // No logging: error objects on this path could carry invite detail.
    if (target === '/login?invited=1') fail('failed');
  }
  redirect(target);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function accept(admin: any, tokenHash: string, password: string, fail: (c: AcceptError) => void) {
  const { data: invitation, error: fetchError } = await admin
    .from('employee_invitations')
    .select('id, company_id, location_id, email, full_name, expires_at, accepted_at, revoked_at')
    .eq('token_hash', tokenHash)
    .maybeSingle();
  if (fetchError || !invitation) {
    fail('invalid');
    return null;
  }
  const status = inviteStatus({
    expiresAt: invitation.expires_at,
    acceptedAt: invitation.accepted_at,
    revokedAt: invitation.revoked_at,
  });
  if (status === 'expired') { fail('expired'); return null; }
  if (status !== 'pending') { fail('used'); return null; }

  const { data: company, error: companyError } = await admin
    .from('companies')
    .select('id, status, default_lang, max_employees')
    .eq('id', invitation.company_id)
    .maybeSingle();
  if (companyError || !company || company.status !== 'active') {
    fail('invalid');
    return null;
  }

  const email = String(invitation.email).trim().toLowerCase();
  const countEmployees = async () => {
    const { count, error } = await admin
      .from('profiles')
      .select('id', { count: 'exact', head: true })
      .eq('company_id', company.id)
      .eq('role', 'employee');
    if (error) throw error;
    return count ?? 0;
  };
  if ((await countEmployees()) >= company.max_employees) {
    fail('quota');
    return null;
  }

  // Duplicate email/profile collapses into the same generic failure as any
  // other unusable invite — no account-existence oracle.
  const { data: existingProfile, error: profileLookupError } = await admin
    .from('profiles').select('id').eq('email', email).maybeSingle();
  if (profileLookupError || existingProfile) {
    fail('used');
    return null;
  }

  // Branch must still belong to the company; a stale/inactive branch simply
  // leaves the employee unassigned rather than blocking acceptance.
  let locationId: string | null = null;
  if (invitation.location_id) {
    const { data: location } = await admin
      .from('company_locations')
      .select('id, is_active')
      .eq('id', invitation.location_id)
      .eq('company_id', company.id)
      .maybeSingle();
    if (location && location.is_active !== false) locationId = location.id;
  }

  const { data: createdUser, error: authError } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: invitation.full_name, role: 'employee' },
  });
  if (authError || !createdUser?.user) {
    fail('used');
    return null;
  }
  const userId = createdUser.user.id as string;
  const rollback = async () => {
    try { await admin.from('profiles').delete().eq('id', userId); } catch { /* best effort */ }
    try { await admin.auth.admin.deleteUser(userId); } catch { /* best effort */ }
  };

  const { error: profileError } = await admin.from('profiles').insert({
    id: userId,
    company_id: company.id,
    role: 'employee',
    full_name: invitation.full_name,
    email,
    preferred_lang: company.default_lang === 'ar' ? 'ar' : 'en',
    location_id: locationId,
  });
  if (profileError) {
    await rollback();
    fail('failed');
    return null;
  }

  // Quota race guard, mirroring addEmployeeAsCompanyAdmin.
  const actualCount = await countEmployees();
  if (actualCount > company.max_employees) {
    await rollback();
    fail('quota');
    return null;
  }

  // Claim the invitation conditionally: a concurrent accept/revoke/expiry
  // between the read above and here makes this update match zero rows, and
  // the just-created account is rolled back.
  const now = new Date().toISOString();
  const { data: claimed, error: claimError } = await admin
    .from('employee_invitations')
    .update({ accepted_at: now, accepted_profile_id: userId, updated_at: now })
    .eq('id', invitation.id)
    .eq('token_hash', tokenHash)
    .is('accepted_at', null)
    .is('revoked_at', null)
    .gt('expires_at', now)
    .select('id')
    .maybeSingle();
  if (claimError || !claimed) {
    await rollback();
    fail('used');
    return null;
  }

  try {
    await admin.from('companies')
      .update({ current_employees_count: actualCount })
      .eq('id', company.id);
  } catch { /* cached counter is best effort */ }
  try {
    await admin.from('audit_logs').insert({
      company_id: company.id,
      actor_id: userId,
      action: 'employee.invitation.accept',
      entity_type: 'employee_invitation',
      entity_id: invitation.id,
      details: { locationId },
    });
  } catch { /* audit is best-effort */ }

  return '/login?invited=1';
}
