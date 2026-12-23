// File: app/account/actions.ts
'use server';

import { createClient as createAnonClient } from '@supabase/supabase-js';
import { revalidatePath } from 'next/cache';
import { PROFILE_COLUMNS, requireProfile, safeError } from '@/lib/server/auth';
import { checkRateLimit } from '@/lib/security/rate-limit';
import {
  cleanAvatarUrl,
  cleanPhone,
  cleanStr,
  isEmail,
  isValidPassword,
  optStr,
} from '@/lib/security/validation';
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';
import type { Profile } from '@/lib/types/database';

/**
 * Verify the caller's current password with a throwaway anon client
 * (signInWithPassword). This never touches the caller's cookie session.
 * Returns true only on a confirmed match. Rate-limited per user.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function verifyCurrentPassword(adminClient: any, userId: string, email: string, password: unknown): Promise<boolean> {
  if (typeof password !== 'string' || password.length === 0 || password.length > 128) {
    return false;
  }
  const allowed = await checkRateLimit(adminClient, `account-verify:${userId}`, 5, 900);
  if (!allowed) return false;
  const anon = createAnonClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );
  const { data, error } = await anon.auth.signInWithPassword({ email, password });
  if (error || !data.user || data.user.id !== userId) return false;
  await anon.auth.signOut().catch(() => undefined);
  return true;
}

export async function updateMyAccountAction(input: {
  fullName: string;
  email: string;
  phone?: string;
  deskNumber?: string;
  promoCode?: string;
  avatarUrl?: string | null;
  newPassword?: string;
  /** Required when changing email or password. */
  currentPassword?: string;
}): Promise<{ success: boolean; emailChangePending?: boolean; error?: string }> {
  try {
    // Account self-service stays available even if the company is suspended.
    const { supabase, adminClient, user, profile } = await requireProfile(
      ['super_admin', 'company_admin', 'employee'],
      { requireActiveCompany: false }
    );
    if (!input || typeof input !== 'object') {
      return { success: false, error: 'بيانات غير صالحة.' };
    }

    const fullName = cleanStr(input.fullName, 120);
    if (!fullName) return { success: false, error: 'الاسم مطلوب (بحد أقصى 120 حرفًا).' };

    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
    if (!isEmail(email)) return { success: false, error: 'يرجى إدخال بريد إلكتروني صحيح.' };

    let phone: string | null = null;
    if (typeof input.phone === 'string' && input.phone.trim() !== '') {
      phone = cleanPhone(input.phone);
      if (!phone) return { success: false, error: 'يرجى إدخال رقم هاتف صحيح.' };
    } else if (input.phone !== '' && input.phone !== null && input.phone !== undefined) {
      return { success: false, error: 'يرجى إدخال رقم هاتف صحيح.' };
    }

    const avatarUrl = cleanAvatarUrl(input.avatarUrl);
    if (avatarUrl === undefined) {
      return { success: false, error: 'رابط الصورة يجب أن يكون رابط https صحيحًا.' };
    }

    // desk_number / promo code are assigned by management. An employee cannot
    // change their own (values sent by the form are ignored for employees);
    // other roles may set theirs with validation.
    // Only fields actually sent are written, so callers that omit phone or
    // avatar don't wipe the stored values.
    const profileUpdate: Record<string, unknown> = { full_name: fullName };
    if (input.phone !== undefined) profileUpdate.phone = phone;
    if (input.avatarUrl !== undefined) profileUpdate.avatar_url = avatarUrl;
    if (profile.role !== 'employee') {
      const deskNumber = optStr(input.deskNumber, 32);
      const promoCode = optStr(input.promoCode, 32);
      if (deskNumber === undefined || promoCode === undefined) {
        return { success: false, error: 'بيانات غير صالحة.' };
      }
      if (input.deskNumber !== undefined) profileUpdate.desk_number = deskNumber;
      if (input.promoCode !== undefined) profileUpdate.employee_promo_code = promoCode;
    }

    const emailChanged = !!user.email && email !== user.email.toLowerCase();
    // Passwords are never trimmed: spaces may be intentional.
    const newPassword =
      typeof input.newPassword === 'string' && input.newPassword.length > 0
        ? input.newPassword
        : null;
    if (newPassword !== null && !isValidPassword(newPassword)) {
      return { success: false, error: 'كلمة المرور الجديدة يجب أن تكون بين 10 و128 حرفًا.' };
    }

    if (emailChanged || newPassword !== null) {
      if (!user.email) return { success: false, error: 'تعذر التحقق من الحساب الحالي.' };
      if (newPassword !== null && newPassword === input.currentPassword) {
        return { success: false, error: 'كلمة المرور الجديدة يجب أن تختلف عن الحالية.' };
      }
      const verified = await verifyCurrentPassword(
        adminClient,
        user.id,
        user.email,
        input.currentPassword
      );
      if (!verified) {
        return { success: false, error: 'كلمة المرور الحالية غير صحيحة أو محاولات كثيرة، حاول لاحقًا.' };
      }
    }

    // 1) Profile fields first: if this fails, nothing in Auth has changed.
    //    Note: profile.email is deliberately NOT written here. On an email
    //    change it must only move after the user confirms via the email link
    //    (sync it from the auth confirmation flow / webhook), otherwise the
    //    profile would claim an address the user may not own.
    const { error: profileErr } = await adminClient
      .from('profiles')
      .update(profileUpdate)
      .eq('id', user.id);
    if (profileErr) {
      return { success: false, error: safeError(profileErr, 'فشل تحديث بيانات الحساب.') };
    }

    // 2) Password + display name through the user's own session.
    const { error: authErr } = await supabase.auth.updateUser({
      ...(newPassword !== null ? { password: newPassword } : {}),
      data: { full_name: fullName, ...(newPassword !== null ? { must_change_password: false } : {}) },
    });
    if (authErr) {
      return { success: false, error: 'تم حفظ البيانات، لكن تعذر تحديث كلمة المرور. حاول مرة أخرى.' };
    }

    // 3) Email change goes through Supabase's confirmation flow — no
    //    email_confirm shortcut. The change completes only when the user
    //    clicks the confirmation link sent to the new address.
    let emailChangePending = false;
    if (emailChanged) {
      const { error: emailErr } = await supabase.auth.updateUser({ email });
      if (emailErr) {
        return {
          success: false,
          error:
            newPassword !== null
              ? 'تم تغيير كلمة المرور، لكن تعذر بدء تغيير البريد الإلكتروني. حاول مرة أخرى.'
              : 'تعذر بدء تغيير البريد الإلكتروني. حاول مرة أخرى.',
        };
      }
      emailChangePending = true;
    }

    revalidatePath('/employee');
    revalidatePath('/dashboard');
    revalidatePath('/super-admin');
    return { success: true, emailChangePending };
  } catch (err) {
    return { success: false, error: safeError(err, 'فشل تحديث بيانات الحساب.') };
  }
}

export async function deleteMyAccountAction(
  currentPassword: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: userError,
    } = await supabase.auth.getUser();
    if (userError || !user || !user.email) {
      return { success: false, error: 'غير مصرح لك بهذا الإجراء.' };
    }

    const adminClient = createAdminClient();

    const verified = await verifyCurrentPassword(adminClient, user.id, user.email, currentPassword);
    if (!verified) {
      return { success: false, error: 'كلمة المرور الحالية غير صحيحة أو محاولات كثيرة، حاول لاحقًا.' };
    }

    const { data: profile } = await adminClient
      .from('profiles')
      .select(PROFILE_COLUMNS)
      .eq('id', user.id)
      .maybeSingle();

    if (profile) {
      // Never orphan the platform or a company by deleting its last admin.
      if (profile.role === 'super_admin') {
        const { count } = await adminClient
          .from('profiles')
          .select('id', { count: 'exact', head: true })
          .eq('role', 'super_admin');
        if ((count ?? 0) <= 1) {
          return { success: false, error: 'لا يمكن حذف آخر مشرف عام. عيّن مشرفًا آخر أولًا.' };
        }
      }
      if (profile.role === 'company_admin' && profile.company_id) {
        const { count } = await adminClient
          .from('profiles')
          .select('id', { count: 'exact', head: true })
          .eq('role', 'company_admin')
          .eq('company_id', profile.company_id);
        if ((count ?? 0) <= 1) {
          return { success: false, error: 'لا يمكن حذف آخر مدير للشركة. عيّن مديرًا آخر أولًا.' };
        }
      }
    }

    // 1) Archive, don't erase: claim/payroll history stays for the company,
    //    with the client's PII scrubbed. If scrubbing fails, abort before
    //    anything is deleted.
    const { error: archiveErr } = await adminClient
      .from('pre_claims')
      .update({
        client_phone: null,
        expected_client_name: null,
        voice_transcript: null,
        ocr_captured_name: null,
        client_device_hash: null,
        latitude: null,
        longitude: null,
      })
      .eq('employee_id', user.id);
    if (archiveErr) {
      return { success: false, error: safeError(archiveErr, 'تعذر حذف الحساب، لم يتم حذف أي بيانات.') };
    }
    // Device push tokens die with the account (FK cascade also covers it).
    await adminClient.from('device_push_tokens').delete().eq('profile_id', user.id);
    // Detach audit references so the profile delete is not blocked by FKs
    // (best effort: column may not exist before the migration).
    await adminClient.from('pre_claims').update({ decided_by: null }).eq('decided_by', user.id);

    // 2) Delete the profile, keeping a snapshot for compensation.
    const profileSnapshot = profile as Profile | null;
    if (profileSnapshot) {
      const { error: profileErr } = await adminClient
        .from('profiles')
        .delete()
        .eq('id', user.id);
      if (profileErr) {
        return { success: false, error: safeError(profileErr, 'تعذر حذف الحساب، لم يتم حذف أي بيانات.') };
      }
    }

    // 3) Delete the auth user. On failure, restore the profile so the account
    //    is not left half-deleted, and tell the user nothing was removed.
    const { error: deleteAuthErr } = await adminClient.auth.admin.deleteUser(user.id);
    if (deleteAuthErr) {
      console.error('[ReviewFox] auth delete failed during account deletion', deleteAuthErr);
      if (profileSnapshot) {
        const { error: restoreErr } = await adminClient.from('profiles').insert({
          id: profileSnapshot.id,
          company_id: profileSnapshot.company_id,
          role: profileSnapshot.role,
          full_name: profileSnapshot.full_name,
          email: profileSnapshot.email,
          phone: profileSnapshot.phone ?? null,
          avatar_url: profileSnapshot.avatar_url ?? null,
          preferred_lang: profileSnapshot.preferred_lang,
          employee_promo_code: profileSnapshot.employee_promo_code,
          desk_number: profileSnapshot.desk_number,
          points: profileSnapshot.points,
          fraud_warnings: profileSnapshot.fraud_warnings,
          is_active: profileSnapshot.is_active,
        });
        if (restoreErr) {
          console.error('[ReviewFox] profile restore after failed account deletion failed', restoreErr);
        }
      }
      return { success: false, error: 'تعذر حذف الحساب الآن، لم يتم حذف حسابك. حاول مرة أخرى لاحقًا.' };
    }

    await supabase.auth.signOut().catch(() => undefined);
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'فشل حذف الحساب.') };
  }
}
