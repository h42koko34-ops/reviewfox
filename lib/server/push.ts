import 'server-only';
import { createSign } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { isNotificationType, notificationCopy, safeActionPath } from '@/lib/alerts/alerts';
import { sanitizePushText } from '@/lib/android/play-mode';

// FCM HTTP v1 sender. Credentials come only from server env:
//   FCM_PROJECT_ID, FCM_CLIENT_EMAIL, FCM_PRIVATE_KEY (PEM, \n-escaped ok)
// Without them push is a no-op (in-app notifications still work), which is
// the state until Omar creates the Firebase project under his account.
// Push copy is generic: title/reason from safe params, never customer,
// invoice, phone, GPS, or review text.

interface FcmConfig { projectId: string; clientEmail: string; privateKey: string }

function fcmConfig(env: Record<string, string | undefined> = process.env): FcmConfig | null {
  const projectId = env.FCM_PROJECT_ID?.trim();
  const clientEmail = env.FCM_CLIENT_EMAIL?.trim();
  const privateKey = env.FCM_PRIVATE_KEY?.replace(/\\n/g, '\n').trim();
  if (!projectId || !clientEmail || !privateKey) return null;
  return { projectId, clientEmail, privateKey };
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

let cachedToken: { value: string; expiresAt: number } | null = null;

async function accessToken(config: FcmConfig): Promise<string | null> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(JSON.stringify({
    iss: config.clientEmail,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  const signature = signer.sign(config.privateKey).toString('base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${header}.${claims}.${signature}`,
    }),
  }).catch(() => null);
  if (!res?.ok) return null;
  const json = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
  if (!json?.access_token) return null;
  cachedToken = { value: json.access_token, expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000 };
  return cachedToken.value;
}

export interface PushMessage { title: string; body: string; path: string }

/** Pure payload builder (tested): generic copy + safe in-app path only. */
export function buildPushMessage(
  type: unknown,
  params: Record<string, unknown> | null | undefined,
  actionPath: unknown,
): PushMessage | null {
  if (!isNotificationType(type)) return null;
  // Billing notifications never push to Play devices (commerce stays out).
  if (type.startsWith('billing_')) return null;
  const copy = notificationCopy(type, params ?? {}, 'ar');
  return {
    title: sanitizePushText(copy.title, 80) || 'ReviewFox',
    body: sanitizePushText(copy.reason, 160),
    path: safeActionPath(actionPath),
  };
}

async function sendToToken(
  config: FcmConfig,
  token: string,
  message: PushMessage,
): Promise<'sent' | 'stale' | 'failed'> {
  const auth = await accessToken(config);
  if (!auth) return 'failed';
  const res = await fetch(
    `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(config.projectId)}/messages:send`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          token,
          notification: { title: message.title, body: message.body },
          data: { path: message.path },
          android: {
            priority: 'high',
            notification: { channel_id: 'reviewfox_alerts', visibility: 'PRIVATE' },
          },
        },
      }),
    },
  ).catch(() => null);
  if (!res) return 'failed';
  if (res.ok) return 'sent';
  const text = await res.text().catch(() => '');
  if (res.status === 404 || text.includes('UNREGISTERED') || text.includes('INVALID_ARGUMENT')) {
    return 'stale';
  }
  return 'failed';
}

/**
 * Dispatch push for freshly generated in-app notifications of one company.
 * Best effort: stamps push_sent_at only after FCM accepts at least one
 * device, prunes stale tokens, and never throws into page loads.
 */
export async function dispatchCompanyPush(
  adminClient: SupabaseClient,
  companyId: string,
): Promise<{ sent: number; pruned: number }> {
  const config = fcmConfig();
  if (!config) return { sent: 0, pruned: 0 };
  let sent = 0;
  let pruned = 0;
  try {
    const { data: pending } = await adminClient
      .from('notifications')
      .select('id, recipient_profile_id, type, params, action_path')
      .eq('company_id', companyId)
      .is('push_sent_at', null)
      .is('dismissed_at', null)
      .is('resolved_at', null)
      .is('read_at', null)
      .gte('created_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString())
      .order('created_at', { ascending: true })
      .limit(50);
    for (const row of pending ?? []) {
      const message = buildPushMessage(row.type, row.params as Record<string, unknown>, row.action_path);
      if (!message) {
        // Billing/unknown types: stamp so they are not rescanned forever.
        await adminClient.from('notifications')
          .update({ push_sent_at: new Date().toISOString() }).eq('id', row.id);
        continue;
      }
      const { data: devices } = await adminClient
        .from('device_push_tokens')
        .select('id, token')
        .eq('profile_id', row.recipient_profile_id)
        .eq('platform', 'android')
        .limit(5);
      if (!devices?.length) continue; // no device yet; retry within 24h window
      let delivered = false;
      for (const device of devices) {
        const result = await sendToToken(config, device.token as string, message);
        if (result === 'sent') { delivered = true; sent += 1; }
        if (result === 'stale') {
          pruned += 1;
          await adminClient.from('device_push_tokens').delete().eq('id', device.id);
        }
      }
      if (delivered) {
        await adminClient.from('notifications')
          .update({ push_sent_at: new Date().toISOString() }).eq('id', row.id);
      }
    }
  } catch {
    // Push must never break alert generation or page loads.
  }
  return { sent, pruned };
}
