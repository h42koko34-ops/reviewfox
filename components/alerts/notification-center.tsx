'use client';

import { useCallback, useState } from 'react';
import Link from 'next/link';
import { Bell, BellOff, Check, Settings2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger,
} from '@/components/ui/sheet';
import { useLanguage } from '@/lib/i18n/language-context';
import {
  NOTIFICATION_TYPES, notificationCopy, notificationTypeLabel,
  type AppNotification, type NotificationPreferences, type NotificationType,
} from '@/lib/alerts/alerts';
import { relativeTime } from '@/lib/alerts/relative-time';
import {
  actOnNotification, dismissNotification, getNotificationCenter,
  getRetentionMetrics, markNotificationRead, muteNotifications,
  updateCompanyAlertSettings, updateNotificationPreferences,
} from '@/app/alerts/actions';

interface CompanySettings {
  employeeWeeklyGoal: number;
  inactivityAlertDays: number;
  quietStart: number;
  quietEnd: number;
  criticalBypass: boolean;
}

const PRIORITY_STYLE: Record<string, string> = {
  critical: 'border-red-500/50 bg-red-500/10',
  high: 'border-orange-500/50 bg-orange-500/10',
  normal: 'border-zinc-200 dark:border-zinc-800',
  low: 'border-zinc-200 dark:border-zinc-800 opacity-90',
};

export function NotificationCenter({ initialUnread = 0 }: { initialUnread?: number }) {
  const { language } = useLanguage();
  const ar = language === 'ar';
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<AppNotification[]>([]);
  const [unread, setUnread] = useState(initialUnread);
  const [prefs, setPrefs] = useState<NotificationPreferences | null>(null);
  const [settings, setSettings] = useState<CompanySettings | null>(null);
  const [metrics, setMetrics] = useState<unknown>(null);
  const [showPrefs, setShowPrefs] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const [result, metricsResult] = await Promise.allSettled([
        getNotificationCenter(),
        getRetentionMetrics(),
      ]);
      if (result.status === 'fulfilled' && result.value.success) {
        setItems(result.value.notifications ?? []);
        setUnread(result.value.unread ?? 0);
        setPrefs(result.value.preferences ?? null);
        setSettings(result.value.companySettings ?? null);
        if (result.value.companySettings
          && metricsResult.status === 'fulfilled' && metricsResult.value.success) {
          setMetrics(metricsResult.value.metrics);
        }
      } else {
        setLoadError(true);
      }
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  function failNotice() {
    setNotice(ar ? 'حصلت مشكلة، جرّب تاني.' : 'Something went wrong, try again.');
  }


  async function onRead(item: AppNotification) {
    const prevItems = items;
    const prevUnread = unread;
    setItems((prev) => prev.map((n) => n.id === item.id
      ? { ...n, readAt: new Date().toISOString() } : n));
    setUnread((u) => Math.max(0, u - (item.readAt ? 0 : 1)));
    const result = await markNotificationRead(item.id).catch(() => ({ success: false }));
    if (!result.success) {
      setItems(prevItems);
      setUnread(prevUnread);
      failNotice();
    }
  }

  async function onDismiss(item: AppNotification) {
    const prevItems = items;
    const prevUnread = unread;
    setItems((prev) => prev.filter((n) => n.id !== item.id));
    if (!item.readAt) setUnread((u) => Math.max(0, u - 1));
    const result = await dismissNotification(item.id).catch(() => ({ success: false }));
    if (!result.success) {
      setItems(prevItems);
      setUnread(prevUnread);
      failNotice();
    }
  }

  async function toggleType(type: NotificationType) {
    if (!prefs) return;
    const disabled = prefs.disabledTypes.includes(type)
      ? prefs.disabledTypes.filter((t) => t !== type)
      : [...prefs.disabledTypes, type];
    const prev = prefs;
    const next = { ...prefs, disabledTypes: disabled };
    setPrefs(next);
    const result = await updateNotificationPreferences({
      disabledTypes: disabled, quietStart: next.quietStart, quietEnd: next.quietEnd,
    }).catch(() => ({ success: false }));
    if (!result.success) {
      setPrefs(prev);
      failNotice();
    }
  }

  const metricsObj = metrics as {
    weeklyActiveManagers?: number; weeklyActiveEmployees?: number;
    byType?: Array<{ type: string; created: number; opened: number; acted: number }>;
  } | null;

  return (
    <Sheet open={open} onOpenChange={(next) => { setOpen(next); if (next) void load(); }}>
      <SheetTrigger render={
        <Button variant="ghost" size="icon" className="relative h-11 w-11"
          aria-label={ar ? 'الإشعارات' : 'Notifications'} />
      }>
          <Bell className="h-5 w-5" />
          {unread > 0 && (
            <span className="absolute -end-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-orange-500 px-1 text-[10px] font-bold text-white">
              {unread > 99 ? '99+' : unread}
            </span>
          )}
      </SheetTrigger>
      <SheetContent side={ar ? 'left' : 'right'} className="w-full max-w-md overflow-y-auto bg-popover pb-[env(safe-area-inset-bottom)] text-popover-foreground">
        <SheetHeader>
          <SheetTitle>{ar ? 'الإشعارات' : 'Notifications'}</SheetTitle>
        </SheetHeader>
        <div className="space-y-3 px-4 pb-6">
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" className="min-h-11" onClick={() => setShowPrefs((v) => !v)}>
              <Settings2 className="me-1 h-3.5 w-3.5" />
              {ar ? 'التفضيلات والكتم' : 'Preferences & mute'}
            </Button>
            <Button variant="outline" size="sm" className="min-h-11"
              onClick={async () => {
                const r = await muteNotifications(24).catch(() => ({ success: false }));
                if (r.success) {
                  setNotice(ar ? 'تم الكتم لمدة 24 ساعة.' : 'Muted for 24 hours.');
                  void load();
                } else failNotice();
              }}>
              <BellOff className="me-1 h-3.5 w-3.5" />
              {ar ? 'كتم 24 ساعة' : 'Mute 24h'}
            </Button>
            {prefs?.mutedUntil && new Date(prefs.mutedUntil) > new Date() && (
              <Button variant="ghost" size="sm" className="min-h-11"
                onClick={async () => {
                  const r = await muteNotifications(0).catch(() => ({ success: false }));
                  if (r.success) {
                    setNotice(ar ? 'تم إلغاء الكتم.' : 'Unmuted.');
                    void load();
                  } else failNotice();
                }}>
                {ar ? 'إلغاء الكتم' : 'Unmute'}
              </Button>
            )}
          </div>

          {notice && (
            <p role="status" className="rounded-xl border border-orange-500/40 bg-orange-500/10 px-3 py-2 text-xs font-semibold">
              {notice}
            </p>
          )}

          {showPrefs && prefs && (
            <div className="space-y-3 rounded-2xl border border-zinc-200 p-3 dark:border-zinc-800">
              <p className="text-xs font-bold">{ar ? 'أنواع التنبيهات' : 'Alert types'}</p>
              <div className="grid grid-cols-1 gap-1.5">
                {NOTIFICATION_TYPES.map((type) => (
                  <label key={type} className="flex min-h-11 items-center justify-between gap-2 text-xs">
                    <span>{notificationCopy(type, {}, language).title}</span>
                    <input type="checkbox" className="h-5 w-5 shrink-0"
                      checked={!prefs.disabledTypes.includes(type)}
                      onChange={() => void toggleType(type)}
                      aria-label={notificationCopy(type, {}, language).title} />
                  </label>
                ))}
              </div>
              <div className="flex items-center gap-2 text-xs">
                <span>{ar ? 'ساعات الهدوء' : 'Quiet hours'}</span>
                <input type="number" min={0} max={23} className="w-16 rounded border px-2 py-1 dark:bg-zinc-900"
                  value={prefs.quietStart ?? ''}
                  placeholder={settings ? String(settings.quietStart) : '22'}
                  onChange={(e) => setPrefs({ ...prefs, quietStart: e.target.value === '' ? null : Number(e.target.value) })}
                  aria-label={ar ? 'بداية الهدوء' : 'Quiet start'} />
                <span>–</span>
                <input type="number" min={0} max={23} className="w-16 rounded border px-2 py-1 dark:bg-zinc-900"
                  value={prefs.quietEnd ?? ''}
                  placeholder={settings ? String(settings.quietEnd) : '8'}
                  onChange={(e) => setPrefs({ ...prefs, quietEnd: e.target.value === '' ? null : Number(e.target.value) })}
                  aria-label={ar ? 'نهاية الهدوء' : 'Quiet end'} />
                <Button size="sm" variant="outline" className="min-h-11" onClick={async () => {
                  const r = await updateNotificationPreferences({
                    disabledTypes: prefs.disabledTypes,
                    quietStart: prefs.quietStart, quietEnd: prefs.quietEnd,
                  }).catch(() => ({ success: false }));
                  if (r.success) setNotice(ar ? 'تم حفظ التفضيلات.' : 'Preferences saved.');
                  else failNotice();
                }}>{ar ? 'حفظ' : 'Save'}</Button>
              </div>

              {settings && (
                <div className="space-y-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
                  <p className="text-xs font-bold">{ar ? 'إعدادات الشركة' : 'Company settings'}</p>
                  <label className="flex items-center justify-between text-xs">
                    {ar ? 'هدف الموظف الأسبوعي' : 'Employee weekly goal'}
                    <input type="number" min={1} max={100} className="w-20 rounded border px-2 py-1 dark:bg-zinc-900"
                      value={settings.employeeWeeklyGoal}
                      onChange={(e) => setSettings({ ...settings, employeeWeeklyGoal: Number(e.target.value) })} />
                  </label>
                  <label className="flex items-center justify-between text-xs">
                    {ar ? 'تنبيه الخمول بعد (أيام)' : 'Inactivity alert after (days)'}
                    <input type="number" min={1} max={90} className="w-20 rounded border px-2 py-1 dark:bg-zinc-900"
                      value={settings.inactivityAlertDays}
                      onChange={(e) => setSettings({ ...settings, inactivityAlertDays: Number(e.target.value) })} />
                  </label>
                  <label className="flex items-center justify-between text-xs">
                    {ar ? 'الحرج يتجاوز الهدوء والكتم' : 'Critical bypasses quiet/mute'}
                    <input type="checkbox" className="h-5 w-5 shrink-0" checked={settings.criticalBypass}
                      onChange={(e) => setSettings({ ...settings, criticalBypass: e.target.checked })} />
                  </label>
                  <Button size="sm" className="min-h-11" onClick={async () => {
                    const r = await updateCompanyAlertSettings(settings)
                      .catch(() => ({ success: false }));
                    if (r.success) setNotice(ar ? 'تم حفظ إعدادات الشركة.' : 'Company settings saved.');
                    else failNotice();
                  }}>
                    {ar ? 'حفظ إعدادات الشركة' : 'Save company settings'}
                  </Button>
                </div>
              )}
            </div>
          )}

          {loading && items.length === 0 && (
            <div aria-busy="true" aria-label={ar ? 'جارٍ تحميل الإشعارات' : 'Loading notifications'} className="space-y-3">
              {[0, 1, 2].map((i) => (
                <div key={i} className="animate-pulse rounded-2xl border border-zinc-200 p-3 dark:border-zinc-800">
                  <div className="h-4 w-2/3 rounded bg-zinc-200 dark:bg-zinc-800" />
                  <div className="mt-2 h-3 w-full rounded bg-zinc-200 dark:bg-zinc-800" />
                  <div className="mt-2 h-3 w-1/3 rounded bg-zinc-200 dark:bg-zinc-800" />
                </div>
              ))}
            </div>
          )}
          {!loading && loadError && (
            <div role="alert" className="rounded-2xl border border-red-500/40 bg-red-500/10 p-4 text-center">
              <p className="text-sm font-semibold">
                {ar ? 'تعذّر تحميل الإشعارات.' : 'Could not load notifications.'}
              </p>
              <Button size="sm" className="mt-3 min-h-11" onClick={() => void load()}>
                {ar ? 'إعادة محاولة' : 'Retry'}
              </Button>
            </div>
          )}
          {!loading && !loadError && items.length === 0 && (
            <p className="rounded-2xl border border-dashed border-zinc-300 p-4 text-center text-sm text-zinc-500 dark:border-zinc-700">
              {ar ? 'لا تنبيهات تحتاج انتباهك الآن. 🎉' : 'Nothing needs your attention right now. 🎉'}
            </p>
          )}

          {items.map((item) => {
            const copy = notificationCopy(item.type, item.params, language);
            return (
              <article key={item.id}
                className={`rounded-2xl border p-3 ${PRIORITY_STYLE[item.priority]} ${item.readAt ? 'opacity-70' : ''}`}>
                <div className="flex items-start justify-between gap-2">
                  <h3 className="text-sm font-bold">{copy.title}</h3>
                  {!item.readAt && <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-orange-500" aria-label={ar ? 'غير مقروء' : 'Unread'} />}
                </div>
                <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-300">{copy.reason}</p>
                <p className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                  <time dateTime={item.createdAt}>{relativeTime(item.createdAt, language)}</time>
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <Button size="sm" className="min-h-11" nativeButton={false}
                    render={<Link href={item.actionPath} />}
                    onClick={() => { setOpen(false); void actOnNotification(item.id); }}>
                    {copy.action}
                  </Button>
                  {!item.readAt && (
                    <Button variant="ghost" size="sm" className="min-h-11" onClick={() => void onRead(item)}>
                      <Check className="me-1 h-3.5 w-3.5" />{ar ? 'مقروء' : 'Read'}
                    </Button>
                  )}
                  <Button variant="ghost" size="sm" className="min-h-11" onClick={() => void onDismiss(item)}>
                    <X className="me-1 h-3.5 w-3.5" />{ar ? 'إغلاق' : 'Dismiss'}
                  </Button>
                </div>
              </article>
            );
          })}

          {metricsObj && (
            <div className="rounded-2xl border border-zinc-200 p-3 text-xs dark:border-zinc-800">
              <p className="font-bold">{ar ? 'قياس الاحتفاظ (مجمعات فقط)' : 'Retention measurement (aggregates only)'}</p>
              <p className="mt-1">
                {ar
                  ? `نشط أسبوعيًا: ${metricsObj.weeklyActiveManagers ?? 0} مدير، ${metricsObj.weeklyActiveEmployees ?? 0} موظف`
                  : `Weekly active: ${metricsObj.weeklyActiveManagers ?? 0} managers, ${metricsObj.weeklyActiveEmployees ?? 0} employees`}
              </p>
              {(metricsObj.byType ?? []).map((row) => (
                <p key={row.type} className="mt-0.5 text-zinc-500">
                  {notificationTypeLabel(row.type, language)}: {row.created} · {ar ? 'فتح' : 'opened'} {row.opened} · {ar ? 'تصرف' : 'acted'} {row.acted}
                </p>
              ))}
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
