'use server';

import { headers } from 'next/headers';
import { createAdminClient } from '@/lib/supabase/admin';
import { checkRateLimit, clientIp } from '@/lib/security/rate-limit';
import { hashSecret } from '@/lib/security/crypto';
import {
  isGrowthEventType,
  parseDemoRequest,
} from '@/lib/growth/demo-request';
import { recordGrowthEvent } from '@/lib/server/growth';

export interface DemoRequestState {
  status: 'idle' | 'success' | 'error';
  message?: string;
  field?: string;
}

const SUCCESS_MESSAGE =
  'وصلنا طلبك، شكرًا. هنتواصل معاك على وسيلة التواصل اللي كتبتها عشان نرتب العرض.';

/**
 * Public demo-request submission. Strict validation, honeypot, and rate
 * limits per IP and per (hashed) contact before anything is stored.
 * No account is created here — a trial company is only ever set up
 * manually from Super Admin after contact.
 */
export async function submitDemoRequest(
  _prev: DemoRequestState,
  formData: FormData,
): Promise<DemoRequestState> {
  const raw: Record<string, unknown> = {};
  for (const key of [
    'businessType',
    'branchesCount',
    'employeesCount',
    'contact',
    'consent',
    'website',
    'utm_source',
    'utm_medium',
    'utm_campaign',
  ]) {
    raw[key] = formData.get(key) ?? undefined;
  }

  const parsed = parseDemoRequest(raw);
  if (!parsed.ok) {
    // Honeypot: answer like a success and store nothing, so bots learn
    // nothing from the response.
    if (parsed.field === 'honeypot') return { status: 'success', message: SUCCESS_MESSAGE };
    return { status: 'error', field: parsed.field, message: parsed.message };
  }
  const input = parsed.value;

  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return {
      status: 'error',
      message: 'خدمة طلب العرض غير متاحة مؤقتًا. حاول مرة أخرى لاحقًا.',
    };
  }

  try {
    const admin = createAdminClient();
    const ip = clientIp({ headers: await headers() });
    const [byIp, byContact] = await Promise.all([
      checkRateLimit(admin, `demo-request:ip:${ip}`, 5, 3600),
      checkRateLimit(admin, `demo-request:contact:${hashSecret(input.contact)}`, 3, 86400),
    ]);
    if (!byIp || !byContact) {
      return {
        status: 'error',
        message: 'وصلنا طلبات كتير من نفس وسيلة التواصل. انتظر شوية وحاول مرة أخرى.',
      };
    }

    const { error } = await admin.from('demo_requests').insert({
      business_type: input.businessType,
      branches_count: input.branchesCount,
      employees_count: input.employeesCount,
      contact: input.contact,
      contact_type: input.contactType,
      consent_at: new Date().toISOString(),
      utm_source: input.utm.utmSource,
      utm_medium: input.utm.utmMedium,
      utm_campaign: input.utm.utmCampaign,
    });
    if (error) {
      console.error('[ReviewFox] demo request insert failed', error.code ?? 'unknown');
      return {
        status: 'error',
        message: 'تعذر إرسال الطلب دلوقتي. حاول مرة أخرى بعد قليل.',
      };
    }

    await recordGrowthEvent('demo_request_submit', input.utm.utmSource, ip);
    return { status: 'success', message: SUCCESS_MESSAGE };
  } catch (err) {
    console.error('[ReviewFox] demo request failed', err instanceof Error ? err.message : 'unknown');
    return {
      status: 'error',
      message: 'تعذر إرسال الطلب دلوقتي. حاول مرة أخرى بعد قليل.',
    };
  }
}

/** Lightweight aggregate event ping from public pages (no PII, rate-limited). */
export async function recordPublicGrowthEvent(
  eventType: string,
  utmSource: string | null,
): Promise<void> {
  if (!isGrowthEventType(eventType)) return;
  // demo_request_submit is only recorded server-side on a real submission.
  if (eventType === 'demo_request_submit') return;
  const ip = clientIp({ headers: await headers() });
  await recordGrowthEvent(eventType, utmSource, ip);
}
