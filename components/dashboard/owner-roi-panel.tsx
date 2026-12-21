// File: components/dashboard/owner-roi-panel.tsx
'use client';

import { useMemo, useState, useTransition } from 'react';
import { toast } from 'sonner';
import {
  AlertTriangle, BadgeCheck, Building2, Coins, Loader2, Star,
  TrendingDown, TrendingUp, Users,
} from 'lucide-react';
import { useLanguage } from '@/lib/i18n/language-context';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { Company } from '@/lib/types/database';
import type { OwnerRoiAlert, OwnerRoiDashboard } from '@/lib/types/dashboard';
import {
  assignEmployeeLocation, getOwnerRoiDashboard, upsertCompanyLocation,
  type RoiPeriodInput,
} from '@/app/dashboard/actions';
import { deltaPercent, formatMoney, type RoiPreset } from '@/lib/owner/roi';
import { PayrollPanel } from '@/components/dashboard/payroll-panel';

const PRESETS: { key: RoiPreset; ar: string; en: string }[] = [
  { key: 'today', ar: 'اليوم', en: 'Today' },
  { key: '7d', ar: '7 أيام', en: '7 days' },
  { key: '30d', ar: '30 يومًا', en: '30 days' },
  { key: 'this_month', ar: 'هذا الشهر', en: 'This month' },
  { key: 'last_month', ar: 'الشهر الماضي', en: 'Last month' },
  { key: 'custom', ar: 'مخصص', en: 'Custom' },
];

const ALERT_COPY: Record<OwnerRoiAlert['code'], { ar: string; en: string }> = {
  old_actionable: { ar: 'حالات تنتظر قرارًا منذ أكثر من 72 ساعة', en: 'Cases waiting over 72 hours for a decision' },
  negative_reviews: { ar: 'تقييمات سلبية جديدة آخر 7 أيام', en: 'New negative reviews in the last 7 days' },
  google_not_connected: { ar: 'حساب Google غير مربوط', en: 'Google account is not connected' },
  google_sync_stale: { ar: 'مزامنة Google متأخرة أكثر من 48 ساعة', en: 'Google sync is stale over 48 hours' },
  google_sync_error: { ar: 'آخر مزامنة Google انتهت بخطأ أو جزئيًا', en: 'Last Google sync failed or was partial' },
  inactive_employees: { ar: 'موظفون نشطون بلا مطالبات منذ 14 يومًا', en: 'Active employees with no claims for 14 days' },
  inactive_locations: { ar: 'فروع بلا مطالبات منذ 14 يومًا', en: 'Branches with no claims for 14 days' },
  fraud_spike: { ar: 'قفزة احتيال مقارنة بالفترة السابقة', en: 'Fraud spike versus the previous period' },
};

function pct(value: number | null | undefined, locale: string): string {
  if (value === null || value === undefined) return '—';
  return `${(value * 100).toLocaleString(locale, { maximumFractionDigits: 1 })}%`;
}

export function OwnerRoiPanel({
  company,
  initialDashboard,
  initialPreset,
  onNavigate,
}: {
  company: Company;
  initialDashboard: OwnerRoiDashboard | null;
  initialPreset: RoiPreset;
  onNavigate: (target: 'queue' | 'employees' | 'google') => void;
}) {
  const { dir } = useLanguage();
  const isAr = dir === 'rtl';
  const locale = isAr ? 'ar-EG' : 'en-US';
  const [dashboard, setDashboard] = useState(initialDashboard);
  const [preset, setPreset] = useState<RoiPreset>(initialPreset);
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [error, setError] = useState<string | null>(initialDashboard ? null : 'load');
  const [isLoading, startLoading] = useTransition();
  const [locationForm, setLocationForm] = useState({ id: '', name: '', googleLocationName: '' });
  const [assignEmployee, setAssignEmployee] = useState('');
  const [assignLocation, setAssignLocation] = useState('');
  const [isSaving, startSaving] = useTransition();

  const periodInput: RoiPeriodInput = useMemo(
    () => ({ preset, from: customFrom || null, to: customTo || null }),
    [preset, customFrom, customTo],
  );

  function load(next: RoiPeriodInput) {
    startLoading(async () => {
      const result = await getOwnerRoiDashboard(next);
      if (result.success && result.dashboard) {
        setDashboard(result.dashboard);
        setError(null);
        if (typeof window !== 'undefined') {
          const params = new URLSearchParams(window.location.search);
          params.set('roi', String(next.preset ?? '30d'));
          if (next.from) params.set('from', next.from); else params.delete('from');
          if (next.to) params.set('to', next.to); else params.delete('to');
          window.history.replaceState({}, '', `/dashboard?${params.toString()}`);
        }
      } else {
        // Keep the previous period on screen; only flag the failure.
        setError(result.error ?? 'load');
        toast.error(isAr ? 'تعذر تحميل فترة العائد.' : 'Could not load the ROI period.');
      }
    });
  }

  function choosePreset(next: RoiPreset) {
    setPreset(next);
    if (next !== 'custom') load({ preset: next });
  }

  function refresh() {
    load(periodInput);
  }

  function saveLocation() {
    startSaving(async () => {
      const result = await upsertCompanyLocation({
        id: locationForm.id || null,
        name: locationForm.name,
        googleLocationName: locationForm.googleLocationName || null,
      });
      if (result.success) {
        toast.success(isAr ? 'تم حفظ الفرع.' : 'Branch saved.');
        setLocationForm({ id: '', name: '', googleLocationName: '' });
        refresh();
      } else toast.error(result.error ?? (isAr ? 'تعذر حفظ الفرع.' : 'Could not save branch.'));
    });
  }

  function saveAssignment() {
    if (!assignEmployee) return;
    startSaving(async () => {
      const result = await assignEmployeeLocation({
        employeeId: assignEmployee,
        locationId: assignLocation || null,
      });
      if (result.success) {
        toast.success(isAr ? 'تم تعيين الفرع.' : 'Branch assigned.');
        refresh();
      } else toast.error(result.error ?? (isAr ? 'تعذر التعيين.' : 'Could not assign.'));
    });
  }

  const s = dashboard?.summary;
  const prev = dashboard?.previousSummary;
  const currency = dashboard?.currencyCode ?? company.currency_code ?? null;
  const maxTrend = Math.max(1, ...(dashboard?.trend.map((p) => Math.max(p.claimsCreated, p.matchedClaims, p.confirmedReviews)) ?? [1]));
  const dateFmt = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: dashboard?.timezone ?? 'Africa/Cairo' });

  const cards = s && prev ? [
    {
      label: isAr ? 'تقييمات مؤكدة مرتبطة' : 'Confirmed linked reviews',
      value: s.confirmedReviews.toLocaleString(locale),
      delta: deltaPercent(s.confirmedReviews, prev.confirmedReviews),
      hint: isAr ? 'تقييم Google مرتبط بمطالبة مطابقة، بتاريخ التقييم.' : 'Google review linked to a matched claim, by review date.',
      icon: BadgeCheck,
    },
    {
      label: isAr ? 'مكافآت مستحقة' : 'Rewards due',
      value: formatMoney(s.rewards, currency, locale),
      delta: deltaPercent(s.rewards, prev.rewards),
      hint: isAr ? 'مجموع سعر المكافأة وقت المنح في الفترة.' : 'Grant-time reward snapshots in the period.',
      icon: Coins,
    },
    {
      label: isAr ? 'تكلفة كل مطالبة مطابقة' : 'Cost per matched claim',
      value: formatMoney(s.costPerMatched, currency, locale),
      delta: deltaPercent(s.costPerMatched, prev.costPerMatched),
      hint: isAr ? 'المكافآت ÷ المطالبات المطابقة في الفترة.' : 'Rewards divided by matched claims in the period.',
      icon: TrendingUp,
    },
    {
      label: isAr ? 'حالات تحتاج قرارًا الآن' : 'Cases needing a decision now',
      value: (dashboard?.actionableNow ?? 0).toLocaleString(locale),
      delta: null,
      hint: dashboard?.oldestActionableAt
        ? `${isAr ? 'الأقدم منذ' : 'Oldest since'} ${dateFmt.format(new Date(dashboard.oldestActionableAt))}`
        : (isAr ? 'لا حالات معلقة.' : 'Nothing waiting.'),
      icon: AlertTriangle,
    },
  ] : [];

  return (
    <section className="space-y-5" aria-label={isAr ? 'لوحة العائد التشغيلي' : 'Operational ROI dashboard'}>
      <div className="rounded-2xl border border-zinc-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-extrabold text-zinc-900 dark:text-white">
              {isAr ? 'العائد التشغيلي وتكلفة التقييم' : 'Operational return & review cost'}
            </h2>
            <p className="mt-1 max-w-3xl text-sm text-zinc-500 dark:text-zinc-400">
              {isAr
                ? 'تقييمات مؤكدة ومكافآت وتحويل بتعريفات ثابتة، من غير ربح أو إيراد مخترع.'
                : 'Confirmed reviews, rewards and conversion with fixed definitions — no invented revenue.'}
            </p>
            {dashboard && (
              <p className="mt-2 text-xs text-zinc-400">
                {dateFmt.format(new Date(dashboard.period.from))} — {dateFmt.format(new Date(dashboard.period.to))}
                {' · '}{dashboard.timezone}
                {' · '}{isAr ? 'مقارنة بالفترة السابقة المساوية' : 'vs previous equal period'}
              </p>
            )}
          </div>
          {isLoading && <Loader2 className="h-5 w-5 animate-spin text-orange-500" />}
        </div>

        <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label={isAr ? 'الفترة' : 'Period'}>
          {PRESETS.map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => choosePreset(item.key)}
              aria-pressed={preset === item.key}
              className={`min-h-11 rounded-xl px-4 py-2 text-sm font-bold transition ${
                preset === item.key
                  ? 'bg-orange-500 text-white'
                  : 'bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-200'
              }`}
            >
              {isAr ? item.ar : item.en}
            </button>
          ))}
        </div>
        {preset === 'custom' && (
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <label className="space-y-1 text-xs font-semibold text-zinc-500">
              {isAr ? 'من' : 'From'}
              <Input type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} />
            </label>
            <label className="space-y-1 text-xs font-semibold text-zinc-500">
              {isAr ? 'إلى (شامل)' : 'To (inclusive)'}
              <Input type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} />
            </label>
            <Button
              className="min-h-11 bg-orange-500 text-white hover:bg-orange-600"
              disabled={!customFrom || !customTo || isLoading}
              onClick={() => load({ preset: 'custom', from: customFrom, to: customTo })}
            >
              {isAr ? 'تطبيق' : 'Apply'}
            </Button>
          </div>
        )}

        {error && !dashboard && (
          <div className="mt-4 rounded-xl border border-rose-300 bg-rose-50 p-4 text-sm text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
            {isAr ? 'تعذر تحميل لوحة العائد.' : 'Could not load the ROI dashboard.'}
            <Button size="sm" variant="outline" className="ms-3" onClick={refresh}>
              {isAr ? 'إعادة المحاولة' : 'Retry'}
            </Button>
          </div>
        )}

        {s && prev && (
          <>
            <div className="mt-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
              {cards.map((card) => (
                <article key={card.label} className="rounded-2xl border border-zinc-200 bg-zinc-50 p-4 dark:border-zinc-800 dark:bg-zinc-950/50">
                  <card.icon className="h-5 w-5 text-orange-500" />
                  <p className="mt-2 text-xs font-semibold text-zinc-500 dark:text-zinc-400">{card.label}</p>
                  <p className="mt-1 break-words text-xl font-extrabold text-zinc-900 dark:text-white sm:text-2xl">{card.value}</p>
                  {card.delta !== null && (
                    <p className={`mt-1 flex items-center gap-1 text-xs font-bold ${card.delta >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                      {card.delta >= 0 ? <TrendingUp className="h-3.5 w-3.5" /> : <TrendingDown className="h-3.5 w-3.5" />}
                      {card.delta.toLocaleString(locale)}%
                    </p>
                  )}
                  <p className="mt-2 text-[11px] leading-relaxed text-zinc-400">{card.hint}</p>
                </article>
              ))}
            </div>

            <dl className="mt-4 grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
              {[
                [isAr ? 'مطالبات مطابقة' : 'Matched claims', s.matchedClaims.toLocaleString(locale)],
                [isAr ? 'معدل تحويل محسوم' : 'Resolved conversion', pct(s.resolvedConversion, locale)],
                [isAr ? 'متوسط النجوم' : 'Average rating', s.averageRating === null ? '—' : `${s.averageRating.toLocaleString(locale)} ★`],
                [isAr ? 'تقييمات سلبية' : 'Negative reviews', s.negativeReviews.toLocaleString(locale)],
                [isAr ? 'نسبة ارتباط المطابقة بتقييم' : 'Matched-to-review link rate', pct(s.linkRate, locale)],
                [isAr ? 'مكافآت لكل تقييم مؤكد' : 'Rewards per confirmed review', formatMoney(s.rewardsPerConfirmedReview, currency, locale)],
                [isAr ? 'تقييمات فعلية غير مرتبطة' : 'Unlinked actual reviews', s.unlinkedReviews.toLocaleString(locale)],
                [isAr ? 'نسبة إتمام المطالبات' : 'Claim completion rate', pct(s.completionRate, locale)],
              ].map(([label, value]) => (
                <div key={label} className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-950/50">
                  <dt className="text-xs text-zinc-500">{label}</dt>
                  <dd className="mt-1 font-extrabold text-zinc-900 dark:text-white">{value}</dd>
                </div>
              ))}
            </dl>
            {!dashboard?.google.connected && (
              <p className="mt-3 text-xs text-amber-600 dark:text-amber-400">
                {isAr
                  ? 'Google غير مربوط، لذلك التقييمات المؤكدة المرتبطة قد تكون صفرًا رغم وجود مكافآت يدوية.'
                  : 'Google is not connected, so confirmed linked reviews may be zero despite manual rewards.'}
              </p>
            )}
          </>
        )}
      </div>

      {dashboard && dashboard.alerts.length > 0 && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-5 dark:border-amber-900 dark:bg-amber-950/30">
          <h3 className="font-extrabold text-amber-900 dark:text-amber-200">
            {isAr ? 'تنبيهات قابلة للتصرف' : 'Actionable alerts'}
          </h3>
          <ul className="mt-3 space-y-2">
            {dashboard.alerts.map((alert) => (
              <li key={alert.code} className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-white/70 p-3 text-sm dark:bg-zinc-900/70">
                <span>
                  <strong>{isAr ? ALERT_COPY[alert.code].ar : ALERT_COPY[alert.code].en}</strong>
                  {' · '}{alert.count.toLocaleString(locale)}
                </span>
                <Button
                  size="sm" variant="outline" className="min-h-11"
                  onClick={() => {
                    if (alert.action === 'queue') onNavigate('queue');
                    else if (alert.action === 'google') onNavigate('google');
                    else if (alert.action === 'employees') onNavigate('employees');
                    else document.getElementById('owner-roi-locations')?.scrollIntoView({ behavior: 'smooth' });
                  }}
                >
                  {isAr ? 'افتح الإجراء' : 'Open action'}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {dashboard && s && (
        <div className="grid gap-5 lg:grid-cols-2">
          <div className="rounded-2xl border border-zinc-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
            <h3 className="font-extrabold text-zinc-900 dark:text-white">{isAr ? 'الاتجاه الزمني' : 'Trend'}</h3>
            {dashboard.trend.every((p) => p.claimsCreated + p.matchedClaims + p.confirmedReviews === 0) ? (
              <p className="mt-3 text-sm text-zinc-500">{isAr ? 'لا بيانات في هذه الفترة.' : 'No data in this period.'}</p>
            ) : (
              <>
                <div className="mt-4 flex h-36 items-end gap-1" aria-hidden="true">
                  {dashboard.trend.map((point) => (
                    <div key={point.bucketStart} className="flex min-w-2 flex-1 items-end justify-center gap-0.5">
                      <span className="w-1.5 rounded-t bg-zinc-300 dark:bg-zinc-700" style={{ height: `${Math.max(3, (point.claimsCreated / maxTrend) * 100)}%` }} />
                      <span className="w-1.5 rounded-t bg-orange-500" style={{ height: `${Math.max(3, (point.matchedClaims / maxTrend) * 100)}%` }} />
                      <span className="w-1.5 rounded-t bg-emerald-500" style={{ height: `${Math.max(3, (point.confirmedReviews / maxTrend) * 100)}%` }} />
                    </div>
                  ))}
                </div>
                <p className="mt-2 text-xs text-zinc-500">
                  {isAr ? 'رمادي: مطالبات منشأة · برتقالي: مطابقة · أخضر: تقييمات مؤكدة' : 'Grey: created · Orange: matched · Green: confirmed'}
                </p>
                <details className="mt-3">
                  <summary className="cursor-pointer text-sm font-bold text-orange-600">
                    {isAr ? 'جدول الاتجاه' : 'Trend table'}
                  </summary>
                  <div className="mt-2 max-h-64 overflow-auto">
                    <table className="w-full text-start text-xs">
                      <thead><tr>
                        <th className="p-2 text-start">{isAr ? 'الفترة' : 'Bucket'}</th>
                        <th className="p-2 text-start">{isAr ? 'منشأة' : 'Created'}</th>
                        <th className="p-2 text-start">{isAr ? 'مطابقة' : 'Matched'}</th>
                        <th className="p-2 text-start">{isAr ? 'مؤكدة' : 'Confirmed'}</th>
                        <th className="p-2 text-start">{isAr ? 'مكافآت' : 'Rewards'}</th>
                      </tr></thead>
                      <tbody>
                        {dashboard.trend.map((point) => (
                          <tr key={point.bucketStart} className="border-t border-zinc-100 dark:border-zinc-800">
                            <td className="p-2">{dateFmt.format(new Date(point.bucketStart))}</td>
                            <td className="p-2">{point.claimsCreated}</td>
                            <td className="p-2">{point.matchedClaims}</td>
                            <td className="p-2">{point.confirmedReviews}</td>
                            <td className="p-2">{formatMoney(point.rewards, currency, locale)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              </>
            )}
          </div>

          <div className="rounded-2xl border border-zinc-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
            <h3 className="flex items-center gap-2 font-extrabold text-zinc-900 dark:text-white">
              <Star className="h-4 w-4 text-orange-500" />
              {isAr ? 'قمع الجودة وتوزيع النجوم' : 'Quality funnel & rating distribution'}
            </h3>
            <dl className="mt-4 grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
              {[
                [isAr ? 'منشأة' : 'Created', s.claimsCreated],
                [isAr ? 'معلقة' : 'Pending', s.pending],
                [isAr ? 'تحتاج مراجعة' : 'Needs review', s.needsReview],
                [isAr ? 'مطابقة' : 'Matched', s.cohortMatched],
                [isAr ? 'مرفوضة' : 'Rejected', s.rejected],
                [isAr ? 'احتيال' : 'Fraud', s.fraud],
                [isAr ? 'منتهية' : 'Expired', s.expired],
                [isAr ? 'مشبوهة مفتوحة' : 'Open suspicious', s.suspiciousReviews],
                [isAr ? 'سلبية' : 'Negative', s.negativeReviews],
              ].map(([label, value]) => (
                <div key={String(label)} className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-950/50">
                  <dt className="text-xs text-zinc-500">{label}</dt>
                  <dd className="mt-1 font-extrabold">{Number(value).toLocaleString(locale)}</dd>
                </div>
              ))}
            </dl>
            <div className="mt-4 space-y-2">
              {([5, 4, 3, 2, 1] as const).map((stars) => {
                const count = s.ratingDistribution[String(stars) as '1' | '2' | '3' | '4' | '5'];
                const width = s.actualReviews > 0 ? (count / s.actualReviews) * 100 : 0;
                return (
                  <div key={stars} className="flex items-center gap-2 text-xs">
                    <span className="w-8">{stars} ★</span>
                    <span className="h-2 flex-1 overflow-hidden rounded bg-zinc-100 dark:bg-zinc-800">
                      <span className="block h-full bg-orange-500" style={{ width: `${width}%` }} />
                    </span>
                    <span className="w-10 text-end">{count.toLocaleString(locale)}</span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {dashboard && (
        <div className="rounded-2xl border border-zinc-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
          <h3 className="flex items-center gap-2 font-extrabold text-zinc-900 dark:text-white">
            <Users className="h-4 w-4 text-orange-500" />
            {isAr ? 'أداء الموظفين في الفترة' : 'Employee performance in period'}
          </h3>
          <p className="mt-1 text-sm text-zinc-500">
            {dashboard.bestEmployee
              ? `${isAr ? 'الأفضل بعينة كافية:' : 'Best with enough sample:'} ${dashboard.bestEmployee.fullName} · ${dashboard.bestEmployee.matchedClaims} ${isAr ? 'مطابقة' : 'matched'} · ${pct(dashboard.bestEmployee.resolvedConversion, locale)}`
              : (isAr ? 'لا يوجد أفضل موظف بعد؛ يلزم 5 حالات محسومة على الأقل حتى لا نتوّج عينة صغيرة.' : 'No best employee yet; at least 5 resolved cases are required.')}
          </p>
          <div className="mt-4 space-y-3 md:hidden">
            {dashboard.employees.map((employee) => (
              <article key={employee.employeeId} className="rounded-xl bg-zinc-50 p-4 text-sm dark:bg-zinc-950/50">
                <strong>{employee.fullName}</strong>
                {employee.smallSample && <span className="ms-2 text-xs text-amber-600">{isAr ? 'عينة صغيرة' : 'Small sample'}</span>}
                <p className="mt-2 text-zinc-500">
                  {employee.claimsCreated} {isAr ? 'منشأة' : 'created'} · {employee.matchedClaims} {isAr ? 'مطابقة' : 'matched'} · {pct(employee.resolvedConversion, locale)} · {formatMoney(employee.rewards, currency, locale)}
                </p>
                <p className="mt-1 text-xs text-zinc-400">{employee.locationName ?? (isAr ? 'غير منسوب لفرع' : 'Unassigned branch')}</p>
              </article>
            ))}
          </div>
          <div className="mt-4 hidden overflow-x-auto md:block">
            <table className="w-full text-start text-sm">
              <thead><tr className="text-zinc-500">
                <th className="p-2 text-start">{isAr ? 'الموظف' : 'Employee'}</th>
                <th className="p-2 text-start">{isAr ? 'الفرع' : 'Branch'}</th>
                <th className="p-2 text-start">{isAr ? 'منشأة' : 'Created'}</th>
                <th className="p-2 text-start">{isAr ? 'مطابقة' : 'Matched'}</th>
                <th className="p-2 text-start">{isAr ? 'تحويل محسوم' : 'Conversion'}</th>
                <th className="p-2 text-start">{isAr ? 'احتيال' : 'Fraud'}</th>
                <th className="p-2 text-start">{isAr ? 'مكافآت' : 'Rewards'}</th>
              </tr></thead>
              <tbody>
                {dashboard.employees.map((employee) => (
                  <tr key={employee.employeeId} className="border-t border-zinc-100 dark:border-zinc-800">
                    <td className="p-2 font-semibold">
                      {employee.fullName}
                      {employee.isFormer && <span className="ms-1 text-xs text-zinc-400">{isAr ? '(سابق)' : '(former)'}</span>}
                      {employee.smallSample && <span className="ms-2 text-xs text-amber-600">{isAr ? 'عينة صغيرة' : 'Small sample'}</span>}
                    </td>
                    <td className="p-2">{employee.locationName ?? (isAr ? 'غير منسوب' : 'Unassigned')}</td>
                    <td className="p-2">{employee.claimsCreated}</td>
                    <td className="p-2">{employee.matchedClaims}</td>
                    <td className="p-2">{pct(employee.resolvedConversion, locale)}</td>
                    <td className="p-2">{employee.fraud}</td>
                    <td className="p-2">{formatMoney(employee.rewards, currency, locale)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {dashboard && (
        <div id="owner-roi-locations" className="rounded-2xl border border-zinc-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
          <h3 className="flex items-center gap-2 font-extrabold text-zinc-900 dark:text-white">
            <Building2 className="h-4 w-4 text-orange-500" />
            {isAr ? 'الفروع' : 'Branches'}
          </h3>
          <p className="mt-1 text-sm text-zinc-500">
            {dashboard.bestLocation
              ? `${isAr ? 'أفضل فرع بعينة كافية:' : 'Best branch with enough sample:'} ${dashboard.bestLocation.name} · ${dashboard.bestLocation.matchedClaims} ${isAr ? 'مطابقة' : 'matched'}`
              : (isAr ? 'لا يوجد أفضل فرع بعد؛ القديم يبقى «غير منسوب» ولا يدخل الترتيب.' : 'No best branch yet; historical data stays unassigned and unranked.')}
          </p>
          <div className="mt-4 grid gap-3 md:grid-cols-2">
            {dashboard.locations.map((location) => (
              <article key={location.locationId ?? 'unassigned'} className="rounded-xl bg-zinc-50 p-4 text-sm dark:bg-zinc-950/50">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong>{location.isUnassigned ? (isAr ? 'غير منسوب' : 'Unassigned') : location.name}</strong>
                  {location.smallSample && <span className="text-xs text-amber-600">{isAr ? 'عينة صغيرة' : 'Small sample'}</span>}
                </div>
                <p className="mt-2 text-zinc-500">
                  {location.employeeCount} {isAr ? 'موظف' : 'employees'} · {location.claimsCreated} {isAr ? 'منشأة' : 'created'} · {location.matchedClaims} {isAr ? 'مطابقة' : 'matched'} · {location.confirmedReviews} {isAr ? 'مؤكدة' : 'confirmed'} · {pct(location.resolvedConversion, locale)} · {formatMoney(location.rewards, currency, locale)}
                </p>
                {!location.isUnassigned && (
                  <Button
                    size="sm" variant="outline" className="mt-3 min-h-11"
                    onClick={() => setLocationForm({
                      id: location.locationId ?? '', name: location.name,
                      googleLocationName: location.googleLocationName ?? '',
                    })}
                  >
                    {isAr ? 'تعديل' : 'Edit'}
                  </Button>
                )}
              </article>
            ))}
          </div>

          <div className="mt-5 grid gap-4 lg:grid-cols-2">
            <div className="space-y-3 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
              <h4 className="font-bold">{locationForm.id ? (isAr ? 'تعديل فرع' : 'Edit branch') : (isAr ? 'إضافة فرع' : 'Add branch')}</h4>
              <Input
                value={locationForm.name}
                onChange={(e) => setLocationForm((f) => ({ ...f, name: e.target.value }))}
                placeholder={isAr ? 'اسم الفرع' : 'Branch name'}
                aria-label={isAr ? 'اسم الفرع' : 'Branch name'}
              />
              <Input
                value={locationForm.googleLocationName}
                onChange={(e) => setLocationForm((f) => ({ ...f, googleLocationName: e.target.value }))}
                placeholder="accounts/.../locations/..."
                aria-label="Google location name"
                dir="ltr"
              />
              <div className="flex gap-2">
                <Button className="min-h-11 bg-orange-500 text-white hover:bg-orange-600" disabled={!locationForm.name.trim() || isSaving} onClick={saveLocation}>
                  {isSaving && <Loader2 className="me-2 h-4 w-4 animate-spin" />}
                  {isAr ? 'حفظ الفرع' : 'Save branch'}
                </Button>
                {locationForm.id && (
                  <Button variant="outline" className="min-h-11" onClick={() => setLocationForm({ id: '', name: '', googleLocationName: '' })}>
                    {isAr ? 'إلغاء التعديل' : 'Cancel edit'}
                  </Button>
                )}
              </div>
            </div>
            <div className="space-y-3 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
              <h4 className="font-bold">{isAr ? 'تعيين موظف لفرع' : 'Assign employee to branch'}</h4>
              <select
                value={assignEmployee} onChange={(e) => setAssignEmployee(e.target.value)}
                className="h-11 w-full rounded-md border border-zinc-300 bg-white px-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                aria-label={isAr ? 'الموظف' : 'Employee'}
              >
                <option value="">{isAr ? 'اختر موظفًا' : 'Select employee'}</option>
                {dashboard.employees.filter((e) => !e.isFormer).map((employee) => (
                  <option key={employee.employeeId} value={employee.employeeId}>{employee.fullName}</option>
                ))}
              </select>
              <select
                value={assignLocation} onChange={(e) => setAssignLocation(e.target.value)}
                className="h-11 w-full rounded-md border border-zinc-300 bg-white px-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                aria-label={isAr ? 'الفرع' : 'Branch'}
              >
                <option value="">{isAr ? 'غير منسوب' : 'Unassigned'}</option>
                {dashboard.locations.filter((l) => !l.isUnassigned && l.locationId).map((location) => (
                  <option key={location.locationId} value={location.locationId ?? ''}>{location.name}</option>
                ))}
              </select>
              <Button className="min-h-11 bg-orange-500 text-white hover:bg-orange-600" disabled={!assignEmployee || isSaving} onClick={saveAssignment}>
                {isAr ? 'حفظ التعيين' : 'Save assignment'}
              </Button>
              <p className="text-xs text-zinc-400">
                {isAr
                  ? 'التعيين يؤثر في المطالبات الجديدة فقط؛ القديم لا يُنسب تخمينًا.'
                  : 'Assignment affects new claims only; historical claims are never guessed.'}
              </p>
            </div>
          </div>
        </div>
      )}

      {dashboard && (
        <PayrollPanel
          company={company}
          rows={dashboard.payroll}
          currencyCode={currency}
          periodInput={periodInput}
          includeFinancials={dashboard.includeFinancials}
        />
      )}
    </section>
  );
}
