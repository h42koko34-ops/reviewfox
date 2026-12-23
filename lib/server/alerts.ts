import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { dispatchCompanyPush } from '@/lib/server/push';

/** Generate due alerts (RPC throttles to 5 minutes) — best effort. */
export async function ensureAlertsGenerated(
  adminClient: SupabaseClient,
  companyId: string,
): Promise<void> {
  try {
    await adminClient.rpc('generate_notifications', {
      p_company_id: companyId, p_force: false,
    });
    // Reply follow-ups share dedupe/mute/quiet-hours; pre-migration this
    // RPC simply errors and is ignored.
    await adminClient.rpc('generate_reply_notifications', {
      p_company_id: companyId,
    });
    await adminClient.rpc('generate_billing_notifications', {
      p_company_id: companyId,
    });
    // Android push for the fresh in-app notifications (no-op without FCM
    // env; billing notifications are never pushed to Play devices).
    await dispatchCompanyPush(adminClient, companyId);
  } catch {
    // Alerts must never break a page load; the center retries on open.
  }
}

export async function unreadNotificationCount(
  adminClient: SupabaseClient,
  profileId: string,
): Promise<number> {
  const { count } = await adminClient
    .from('notifications')
    .select('id', { count: 'exact', head: true })
    .eq('recipient_profile_id', profileId)
    .is('read_at', null)
    .is('dismissed_at', null)
    .is('resolved_at', null);
  return typeof count === 'number' ? count : 0;
}

/** Weekly-activity signal for retention metrics, throttled to hourly writes. */
export async function touchLastSeen(
  adminClient: SupabaseClient,
  profileId: string,
): Promise<void> {
  try {
    const { data } = await adminClient
      .from('profiles').select('last_seen_at').eq('id', profileId).maybeSingle();
    const last = data?.last_seen_at ? new Date(data.last_seen_at).getTime() : 0;
    if (Date.now() - last > 60 * 60 * 1000) {
      await adminClient.from('profiles')
        .update({ last_seen_at: new Date().toISOString() }).eq('id', profileId);
    }
  } catch {
    // Best effort only.
  }
}
