'use server';

import { requireProfile, safeError } from '@/lib/server/auth';
import { ensureAlertsGenerated, touchLastSeen, unreadNotificationCount } from '@/lib/server/alerts';
import {
  clampGoal, clampInactivityDays, goalProgress, isNotificationType,
  safeActionPath, sanitizeDisabledTypes, sanitizeHour, sortNotifications,
  type AppNotification, type NotificationPreferences,
} from '@/lib/alerts/alerts';
import { isUuid } from '@/lib/employee/claim-flow';

const NOTIFICATION_COLUMNS =
  'id, type, priority, params, action_path, read_at, acted_at, created_at';

interface CenterResult {
  success: boolean;
  notifications?: AppNotification[];
  unread?: number;
  preferences?: NotificationPreferences;
  companySettings?: {
    employeeWeeklyGoal: number;
    inactivityAlertDays: number;
    quietStart: number;
    quietEnd: number;
    criticalBypass: boolean;
  } | null;
  error?: string;
}

export async function getNotificationCenter(): Promise<CenterResult> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin', 'employee']);
    if (!company || !profile.company_id) return { success: false, error: 'Company not found.' };
    await ensureAlertsGenerated(adminClient, profile.company_id);
    await touchLastSeen(adminClient, profile.id);

    const [{ data: rows }, { data: pref }, { data: settings }] = await Promise.all([
      adminClient.from('notifications').select(NOTIFICATION_COLUMNS)
        .eq('company_id', profile.company_id)
        .eq('recipient_profile_id', profile.id)
        .is('dismissed_at', null).is('resolved_at', null)
        .order('created_at', { ascending: false }).limit(50),
      adminClient.from('notification_preferences')
        .select('disabled_types, muted_until, quiet_start, quiet_end')
        .eq('profile_id', profile.id).maybeSingle(),
      adminClient.from('companies')
        .select('employee_weekly_goal, inactivity_alert_days, alert_quiet_start, alert_quiet_end, critical_alerts_bypass_quiet')
        .eq('id', profile.company_id).maybeSingle(),
    ]);

    const notifications = sortNotifications((rows ?? [])
      .filter((r) => isNotificationType(r.type))
      .map((r) => ({
        id: r.id,
        type: r.type,
        priority: r.priority,
        params: (r.params ?? {}) as Record<string, unknown>,
        actionPath: safeActionPath(r.action_path),
        readAt: r.read_at,
        actedAt: r.acted_at,
        createdAt: r.created_at,
      })));

    return {
      success: true,
      notifications,
      unread: notifications.filter((n) => !n.readAt).length,
      preferences: {
        disabledTypes: sanitizeDisabledTypes(pref?.disabled_types ?? []),
        mutedUntil: pref?.muted_until ?? null,
        quietStart: pref?.quiet_start ?? null,
        quietEnd: pref?.quiet_end ?? null,
      },
      companySettings: profile.role === 'company_admin' && settings ? {
        employeeWeeklyGoal: settings.employee_weekly_goal,
        inactivityAlertDays: settings.inactivity_alert_days,
        quietStart: settings.alert_quiet_start,
        quietEnd: settings.alert_quiet_end,
        criticalBypass: settings.critical_alerts_bypass_quiet,
      } : null,
    };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load notifications.') };
  }
}

async function updateOwnNotification(
  id: string,
  patch: Record<string, string>,
): Promise<{ success: boolean; error?: string }> {
  try {
    if (!isUuid(id)) return { success: false, error: 'Invalid notification.' };
    const { adminClient, profile } = await requireProfile(['company_admin', 'employee']);
    const { error } = await adminClient.from('notifications')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('recipient_profile_id', profile.id)
      .eq('company_id', profile.company_id as string);
    if (error) return { success: false, error: safeError(error, 'Failed to update notification.') };
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to update notification.') };
  }
}

export async function markNotificationRead(id: string) {
  return updateOwnNotification(id, { read_at: new Date().toISOString() });
}

export async function dismissNotification(id: string) {
  const now = new Date().toISOString();
  return updateOwnNotification(id, { dismissed_at: now, read_at: now });
}

/** Record that the single action was taken (retention measurement). */
export async function actOnNotification(id: string) {
  const now = new Date().toISOString();
  return updateOwnNotification(id, { acted_at: now, read_at: now });
}

export async function updateNotificationPreferences(input: {
  disabledTypes: unknown;
  quietStart: unknown;
  quietEnd: unknown;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const { adminClient, profile } = await requireProfile(['company_admin', 'employee']);
    if (!profile.company_id) return { success: false, error: 'Company not found.' };
    const { error } = await adminClient.from('notification_preferences').upsert({
      profile_id: profile.id,
      company_id: profile.company_id,
      disabled_types: sanitizeDisabledTypes(input.disabledTypes),
      quiet_start: sanitizeHour(input.quietStart),
      quiet_end: sanitizeHour(input.quietEnd),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'profile_id' });
    if (error) return { success: false, error: safeError(error, 'Failed to save preferences.') };
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to save preferences.') };
  }
}

export async function muteNotifications(hours: number): Promise<{ success: boolean; error?: string }> {
  try {
    const { adminClient, profile } = await requireProfile(['company_admin', 'employee']);
    if (!profile.company_id) return { success: false, error: 'Company not found.' };
    const safeHours = Math.min(24 * 7, Math.max(0, Math.trunc(hours) || 0));
    const { error } = await adminClient.from('notification_preferences').upsert({
      profile_id: profile.id,
      company_id: profile.company_id,
      muted_until: safeHours > 0
        ? new Date(Date.now() + safeHours * 60 * 60 * 1000).toISOString()
        : null,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'profile_id' });
    if (error) return { success: false, error: safeError(error, 'Failed to mute notifications.') };
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to mute notifications.') };
  }
}

/** Company-level alert settings: goal, inactivity window, quiet hours. */
export async function updateCompanyAlertSettings(input: {
  employeeWeeklyGoal: unknown;
  inactivityAlertDays: unknown;
  quietStart: unknown;
  quietEnd: unknown;
  criticalBypass: unknown;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const { adminClient, profile } = await requireProfile(['company_admin']);
    if (!profile.company_id) return { success: false, error: 'Company not found.' };
    const { error } = await adminClient.from('companies').update({
      employee_weekly_goal: clampGoal(input.employeeWeeklyGoal),
      inactivity_alert_days: clampInactivityDays(input.inactivityAlertDays),
      alert_quiet_start: sanitizeHour(input.quietStart) ?? 22,
      alert_quiet_end: sanitizeHour(input.quietEnd) ?? 8,
      critical_alerts_bypass_quiet: input.criticalBypass === true,
    }).eq('id', profile.company_id);
    if (error) return { success: false, error: safeError(error, 'Failed to save alert settings.') };
    return { success: true };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to save alert settings.') };
  }
}

/** Aggregate retention metrics for the company admin (no per-user rows). */
export async function getRetentionMetrics(): Promise<{
  success: boolean; metrics?: unknown; error?: string;
}> {
  try {
    const { adminClient, profile } = await requireProfile(['company_admin']);
    if (!profile.company_id) return { success: false, error: 'Company not found.' };
    const { data, error } = await adminClient.rpc('alerts_retention_metrics', {
      p_company_id: profile.company_id,
    });
    if (error) return { success: false, error: safeError(error, 'Failed to load metrics.') };
    return { success: true, metrics: data };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load metrics.') };
  }
}

/** Employee weekly goal progress + earned achievements. */
export async function getEmployeeGoal(): Promise<{
  success: boolean;
  progress?: ReturnType<typeof goalProgress>;
  achievements?: string[];
  error?: string;
}> {
  try {
    const { adminClient, profile, company } = await requireProfile(['employee']);
    if (!company || !profile.company_id) return { success: false, error: 'Company not found.' };
    await ensureAlertsGenerated(adminClient, profile.company_id);
    const tz = company.timezone ?? 'Africa/Cairo';
    const { data: settings } = await adminClient.from('companies')
      .select('employee_weekly_goal').eq('id', profile.company_id).maybeSingle();
    // Week start (Monday) in company timezone, as a UTC instant.
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
    }).formatToParts(new Date());
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    const weekdayIndex = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
      .indexOf(get('weekday'));
    const monday = new Date(Date.UTC(
      Number(get('year')), Number(get('month')) - 1,
      Number(get('day')) - Math.max(0, weekdayIndex),
    ));
    const [{ count }, { data: achievements }] = await Promise.all([
      adminClient.from('pre_claims').select('id', { count: 'exact', head: true })
        .eq('employee_id', profile.id).eq('status', 'matched')
        .gte('matched_at', monday.toISOString()),
      adminClient.from('employee_achievements').select('code')
        .eq('employee_id', profile.id).order('earned_at', { ascending: false }).limit(10),
    ]);
    return {
      success: true,
      progress: goalProgress(count ?? 0, settings?.employee_weekly_goal ?? 5),
      achievements: [...new Set((achievements ?? []).map((a) => a.code as string))],
    };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load goal.') };
  }
}

export async function getUnreadNotificationCount(): Promise<number> {
  try {
    const { adminClient, profile, company } = await requireProfile(['company_admin', 'employee']);
    if (!company || !profile.company_id) return 0;
    await ensureAlertsGenerated(adminClient, profile.company_id);
    return unreadNotificationCount(adminClient, profile.id);
  } catch {
    return 0;
  }
}
