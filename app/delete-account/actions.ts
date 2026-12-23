'use server';

import { headers } from 'next/headers';
import { createAdminClient } from '@/lib/supabase/admin';
import { checkRateLimit, clientIp } from '@/lib/security/rate-limit';
import { hashSecret } from '@/lib/security/crypto';
import { isEmail } from '@/lib/security/validation';

export interface DeletionRequestState {
  status: 'idle' | 'success' | 'error';
  message?: string;
}

const SUCCESS =
  'وصلنا طلب حذف الحساب. هنتحقق من ملكية البريد أولًا، وبعدها ننفذ الحذف ونوضح لك إيه اتحذف وإيه قد يبقى مجردًا من البيانات الشخصية لأسباب تشغيلية أو قانونية.';

/**
 * Public account-deletion request (Play Data safety requirement).
 * Stores a pending request only — deletion itself runs after identity
 * verification, or instantly in-app from account settings with password.
 */
export async function submitDeletionRequest(
  _prev: DeletionRequestState,
  formData: FormData,
): Promise<DeletionRequestState> {
  const email = String(formData.get('email') ?? '').trim().toLowerCase();
  const reasonRaw = String(formData.get('reason') ?? '').trim();
  const honeypot = String(formData.get('website') ?? '');
  if (honeypot) return { status: 'success', message: SUCCESS };
  if (!isEmail(email) || email.length > 254) {
    return { status: 'error', message: 'يرجى إدخال بريد الحساب الإلكتروني صحيحًا.' };
  }
  if (reasonRaw.length > 500) {
    return { status: 'error', message: 'سبب الحذف اختياري وبحد أقصى 500 حرف.' };
  }
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return { status: 'error', message: 'خدمة طلب الحذف غير متاحة مؤقتًا. حاول مرة أخرى لاحقًا.' };
  }
  try {
    const admin = createAdminClient();
    const ip = clientIp({ headers: await headers() });
    const [byIp, byEmail] = await Promise.all([
      checkRateLimit(admin, `delete-account:ip:${ip}`, 5, 3600),
      checkRateLimit(admin, `delete-account:email:${hashSecret(email)}`, 3, 86400),
    ]);
    if (!byIp || !byEmail) {
      return { status: 'error', message: 'وصلنا طلبات كتير. انتظر شوية وحاول مرة أخرى.' };
    }
    const { error } = await admin.from('account_deletion_requests').insert({
      email,
      reason: reasonRaw || null,
    });
    if (error) {
      console.error('[ReviewFox] deletion request insert failed', error.code ?? 'unknown');
      return { status: 'error', message: 'تعذر إرسال الطلب دلوقتي. حاول مرة أخرى بعد قليل.' };
    }
    return { status: 'success', message: SUCCESS };
  } catch (err) {
    console.error('[ReviewFox] deletion request failed', err instanceof Error ? err.message : 'unknown');
    return { status: 'error', message: 'تعذر إرسال الطلب دلوقتي. حاول مرة أخرى بعد قليل.' };
  }
}
