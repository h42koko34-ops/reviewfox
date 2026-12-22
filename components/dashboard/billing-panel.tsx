'use client';

// Company billing tab: status, billable branches, next due, invoices
// with frozen lines. Financial permission is enforced server-side.
import { useEffect, useState } from 'react';
import { getCompanyBilling } from '@/app/dashboard/billing-actions';
import { formatMoney } from '@/lib/billing/billing';
import type { CompanyBilling } from '@/lib/server/billing';

const STATUS_LABELS: Record<string, string> = {
  legacy_free: 'حساب حالي بلا فوترة',
  pilot: 'Pilot تجريبي',
  trial: 'فترة تجربة',
  active: 'اشتراك نشط',
  past_due: 'متأخر — فترة سماح',
  paused: 'موقوف مؤقتًا',
  cancelled: 'ملغي',
};
const INVOICE_LABELS: Record<string, string> = {
  draft: 'مسودة', issued: 'صادرة', paid: 'مدفوعة', overdue: 'متأخرة', void: 'ملغاة',
};

export function BillingPanel({ isAr }: { isAr: boolean }) {
  const [billing, setBilling] = useState<CompanyBilling | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    getCompanyBilling().then((r) => {
      if (r.success) setBilling(r.billing ?? null);
      else setError(r.error === 'LOCKED_FEATURE'
        ? (isAr ? 'صلاحية عرض البيانات المالية غير مفعلة لحسابك.' : 'Financial view is not enabled for your account.')
        : (r.error ?? 'FAILED'));
      setLoaded(true);
    }).catch(() => { setError('FAILED'); setLoaded(true); });
  }, [isAr]);

  if (!loaded) return <p className="text-sm text-zinc-500">{isAr ? 'جاري التحميل…' : 'Loading…'}</p>;
  if (error) return <p role="alert" className="rounded-xl bg-rose-50 p-4 text-sm font-bold text-rose-900 dark:bg-rose-950 dark:text-rose-100">{error}</p>;
  if (!billing) {
    return (
      <p className="rounded-2xl border border-zinc-200 p-5 text-sm font-bold dark:border-zinc-700">
        {isAr ? 'لا يوجد اشتراك فوترة لشركتك بعد؛ وصولك الحالي لا يتأثر.' : 'No billing subscription yet; your access is unaffected.'}
      </p>
    );
  }

  const date = (iso: string | null) => iso
    ? new Date(iso).toLocaleDateString(isAr ? 'ar-EG' : 'en-US') : '—';

  return (
    <section aria-labelledby="billing-title" className="space-y-5 rounded-3xl border border-orange-200 bg-white p-5 dark:border-zinc-700 dark:bg-zinc-900">
      <h2 id="billing-title" className="text-xl font-extrabold">
        {isAr ? 'فوترة الاشتراك بالفرع' : 'Per-branch subscription billing'}
      </h2>
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-2xl border border-zinc-200 p-4 dark:border-zinc-700">
          <dt className="text-sm font-bold text-zinc-600 dark:text-zinc-300">{isAr ? 'الحالة' : 'Status'}</dt>
          <dd className="mt-1 text-lg font-extrabold">{STATUS_LABELS[billing.status] ?? billing.status}</dd>
        </div>
        <div className="rounded-2xl border border-zinc-200 p-4 dark:border-zinc-700">
          <dt className="text-sm font-bold text-zinc-600 dark:text-zinc-300">{isAr ? 'الفروع المحسوبة' : 'Billable branches'}</dt>
          <dd className="mt-1 text-lg font-extrabold">{billing.billableBranches.length}</dd>
        </div>
        <div className="rounded-2xl border border-zinc-200 p-4 dark:border-zinc-700">
          <dt className="text-sm font-bold text-zinc-600 dark:text-zinc-300">{isAr ? 'المستحق القادم' : 'Next due'}</dt>
          <dd className="mt-1 text-lg font-extrabold">
            {billing.nextDueMinor === null
              ? '—'
              : formatMoney(billing.nextDueMinor, billing.currencyCode, isAr ? 'ar' : 'en')}
          </dd>
        </div>
        <div className="rounded-2xl border border-zinc-200 p-4 dark:border-zinc-700">
          <dt className="text-sm font-bold text-zinc-600 dark:text-zinc-300">
            {billing.pilotEndsAt ? (isAr ? 'انتهاء Pilot/التجربة' : 'Pilot/trial ends') : (isAr ? 'نهاية الفترة' : 'Period ends')}
          </dt>
          <dd className="mt-1 text-lg font-extrabold">{date(billing.pilotEndsAt ?? billing.currentPeriodEnd)}</dd>
        </div>
      </dl>

      {billing.billableBranches.length > 0 && (
        <ul className="space-y-2">
          {billing.billableBranches.map((b) => (
            <li key={b.locationId} className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-orange-50 px-4 py-3 text-sm dark:bg-zinc-800">
              <span className="font-bold">{b.name}</span>
              <span>{formatMoney(b.monthlyMinor, billing.currencyCode, isAr ? 'ar' : 'en')} / {isAr ? 'شهر' : 'month'}</span>
            </li>
          ))}
        </ul>
      )}

      <h3 className="text-lg font-extrabold">{isAr ? 'الفواتير' : 'Invoices'}</h3>
      {billing.invoices.length === 0 ? (
        <p className="text-sm text-zinc-600 dark:text-zinc-300">
          {isAr ? 'لا توجد فواتير بعد.' : 'No invoices yet.'}
        </p>
      ) : (
        <ul className="space-y-3">
          {billing.invoices.map((inv) => (
            <li key={inv.id} className="rounded-2xl border border-zinc-200 p-4 dark:border-zinc-700">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-extrabold" dir="ltr">{inv.number}</span>
                <span className="rounded-full bg-orange-100 px-3 py-1 text-xs font-extrabold text-orange-900 dark:bg-zinc-800 dark:text-orange-200">
                  {INVOICE_LABELS[inv.status] ?? inv.status}
                </span>
              </div>
              <p className="mt-1 text-sm text-zinc-700 dark:text-zinc-200">
                {formatMoney(inv.totalMinor, inv.currencyCode, isAr ? 'ar' : 'en')}
                {inv.paidMinor > 0 && inv.paidMinor < inv.totalMinor
                  ? ` — ${isAr ? 'مدفوع جزئيًا' : 'partially paid'} ${formatMoney(inv.paidMinor, inv.currencyCode, isAr ? 'ar' : 'en')}`
                  : ''}
                {' — '}{isAr ? 'الاستحقاق' : 'Due'} {date(inv.dueAt)}
              </p>
              {inv.lines.length > 0 && (
                <ul className="mt-2 space-y-1 text-sm text-zinc-600 dark:text-zinc-300">
                  {inv.lines.map((line, i) => (
                    <li key={i} className="flex justify-between gap-3">
                      <span>{line.label}</span>
                      <span>{formatMoney(line.amountMinor, inv.currencyCode, isAr ? 'ar' : 'en')}</span>
                    </li>
                  ))}
                </ul>
              )}
              <button
                type="button"
                className="mt-3 min-h-11 rounded-lg border px-4 text-sm font-bold"
                onClick={() => window.print()}
              >
                {isAr ? 'طباعة / حفظ PDF' : 'Print / save PDF'}
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="text-sm text-zinc-600 dark:text-zinc-300">
        {isAr
          ? 'الدفع حاليًا يدوي بالتحويل أو نقدًا ويُسجل من إدارة ReviewFox؛ لا توجد بطاقات أو دفع تلقائي.'
          : 'Payment is manual (transfer/cash) recorded by ReviewFox admin; no cards or auto-charge.'}
      </p>
    </section>
  );
}
