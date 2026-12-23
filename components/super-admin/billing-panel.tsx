'use client';

// Super-admin billing: draft prices (never public), explicit publish,
// subscriptions, invoices and manual payments. No payment gateway.
import { useState, useTransition } from 'react';
import {
  getBillingAdmin,
  issueInvoice,
  publishBillingPlan,
  recordManualPayment,
  saveBillingPlanDraft,
  setCompanyCurrency,
  setCompanySubscription,
  voidInvoice,
} from '@/app/super-admin/billing-actions';
import { formatMoney, type SubscriptionStatus } from '@/lib/billing/billing';
import type { BillingAdminData } from '@/lib/server/billing';

const STATUSES: SubscriptionStatus[] = [
  'legacy_free', 'pilot', 'trial', 'active', 'past_due', 'paused', 'cancelled',
];

export function BillingPanel({ initial }: { initial: BillingAdminData }) {
  const [data, setData] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [form, setForm] = useState({
    currencyCode: 'EGP', branchPrice: '', additionalPrice: '',
    volumePrice: '', annualMonthsPaid: '12', pilotDays: '30', graceDays: '7',
  });

  const refresh = async () => {
    const r = await getBillingAdmin();
    if (r.success && r.data) setData(r.data);
  };
  const run = (fn: () => Promise<{ success: boolean; error?: string }>, ok: string) => {
    setError(null); setNotice(null);
    startTransition(async () => {
      const r = await fn();
      if (!r.success) { setError(r.error ?? 'FAILED'); return; }
      setNotice(ok);
      await refresh();
    });
  };

  const inputCls = 'min-h-11 w-full rounded-lg border border-zinc-300 px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900';
  const btnCls = 'min-h-11 rounded-lg bg-orange-700 px-4 text-sm font-extrabold text-white disabled:opacity-50';
  const ghostCls = 'min-h-11 rounded-lg border border-orange-700 px-3 text-sm font-bold text-orange-800 disabled:opacity-50 dark:text-orange-300';

  return (
    <section aria-labelledby="billing-admin-title" className="rounded-3xl border border-orange-200 bg-white p-5 dark:border-zinc-700 dark:bg-zinc-900">
      <h2 id="billing-admin-title" className="text-xl font-extrabold">فوترة الاشتراك بالفرع</h2>
      <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-300">
        الأسعار مسودة لا تظهر للزوار؛ النشر وحده يعرض الرقم في صفحة البيع. الدفع يدوي فقط.
      </p>
      {error && <p role="alert" className="mt-3 rounded-xl bg-rose-50 p-3 text-sm font-bold text-rose-900 dark:bg-rose-950 dark:text-rose-100">{error}</p>}
      {notice && <p className="mt-3 rounded-xl bg-emerald-50 p-3 text-sm font-bold text-emerald-900 dark:bg-emerald-950 dark:text-emerald-100">{notice}</p>}

      <h3 className="mt-6 text-lg font-extrabold">خطة سعر جديدة (مسودة)</h3>
      <div className="mt-3 grid gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {([
          ['currencyCode', 'العملة (EGP)'],
          ['branchPrice', 'سعر الفرع الأول شهريًا'],
          ['additionalPrice', 'سعر الفرع 2–9 شهريًا'],
          ['volumePrice', 'سعر الفرع من العاشر شهريًا'],
          ['annualMonthsPaid', 'السنوي: شهور مدفوعة من 12'],
          ['pilotDays', 'أيام Pilot'],
          ['graceDays', 'أيام سماح'],
        ] as const).map(([key, label]) => (
          <div key={key}>
            <label htmlFor={`plan-${key}`} className="mb-1 block text-sm font-bold">{label}</label>
            <input
              id={`plan-${key}`}
              className={inputCls}
              value={form[key]}
              onChange={(e) => setForm({ ...form, [key]: e.target.value })}
              inputMode={key === 'currencyCode' ? 'text' : 'decimal'}
            />
          </div>
        ))}
      </div>
      <button
        type="button" disabled={pending} className={`${btnCls} mt-3`}
        onClick={() => run(() => saveBillingPlanDraft({
          currencyCode: form.currencyCode.trim().toUpperCase(),
          branchPriceMinor: Math.round(Number(form.branchPrice) * 100),
          additionalBranchDiscountPct: 0,
          annualDiscountPct: 0,
          additionalBranchPriceMinor: form.additionalPrice
            ? Math.round(Number(form.additionalPrice) * 100) : null,
          volumeBranchPriceMinor: form.volumePrice
            ? Math.round(Number(form.volumePrice) * 100) : null,
          annualMonthsPaid: Number(form.annualMonthsPaid),
          pilotDays: Number(form.pilotDays),
          graceDays: Number(form.graceDays),
        }), 'اتحفظت المسودة؛ لم يظهر أي رقم للزوار.')}
      >
        حفظ كمسودة
      </button>

      {data.plans.length > 0 && (
        <ul className="mt-4 space-y-2">
          {data.plans.map((plan) => (
            <li key={plan.id} className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-zinc-200 px-4 py-3 text-sm dark:border-zinc-700">
              <span className="font-bold">
                الفرع الأول {formatMoney(plan.branchPriceMinor, plan.currencyCode)}
                {plan.additionalBranchPriceMinor != null
                  ? `، 2–9 ${formatMoney(plan.additionalBranchPriceMinor, plan.currencyCode)}`
                  : `، إضافي −${plan.additionalBranchDiscountPct}٪`}
                {plan.volumeBranchPriceMinor != null
                  ? `، من العاشر ${formatMoney(plan.volumeBranchPriceMinor, plan.currencyCode)}`
                  : ''}
                {plan.annualMonthsPaid != null
                  ? `، سنوي ${plan.annualMonthsPaid} شهور`
                  : `، سنوي −${plan.annualDiscountPct}٪`}
                {`، Pilot ${plan.pilotDays} يوم`}
                {' — '}{plan.status === 'published' ? 'منشورة' : plan.status === 'draft' ? 'مسودة' : 'مؤرشفة'}
              </span>
              {plan.status === 'draft' && (
                <button
                  type="button" disabled={pending} className={ghostCls}
                  onClick={() => {
                    if (!window.confirm('نشر هذا السعر سيعرضه للزوار في صفحة البيع. متابعة؟')) return;
                    run(() => publishBillingPlan(plan.id), 'اتنشر السعر في صفحة البيع.');
                  }}
                >
                  نشر السعر
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      <h3 className="mt-6 text-lg font-extrabold">اشتراكات الشركات</h3>
      {data.openInvoicesByCurrency.length > 0 && (
        <p className="mt-1 text-sm font-bold">
          فواتير مفتوحة: {data.openInvoicesByCurrency
            .map((t) => formatMoney(t.amountMinor, t.currencyCode)).join('، ')}
        </p>
      )}
      <ul className="mt-3 space-y-3">
        {data.subscriptions.map((sub) => (
          <li key={sub.companyId} className="rounded-2xl border border-zinc-200 p-4 dark:border-zinc-700">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-extrabold">{sub.companyName}</span>
              <span className="text-sm text-zinc-600 dark:text-zinc-300">
                {sub.status} — {sub.billableBranches} فرع محسوب — {sub.currencyCode ?? 'عملة غير مضبوطة'}
              </span>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <label className="sr-only" htmlFor={`sub-status-${sub.companyId}`}>حالة الاشتراك</label>
              <select
                id={`sub-status-${sub.companyId}`}
                className="min-h-11 rounded-lg border border-zinc-300 px-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                defaultValue={sub.status}
                disabled={pending}
                onChange={(e) => run(
                  () => setCompanySubscription({
                    companyId: sub.companyId,
                    status: e.target.value as SubscriptionStatus,
                    planId: data.plans.find((p) => p.status === 'published')?.id
                      ?? data.plans[0]?.id ?? null,
                  }),
                  'اتحدثت حالة الاشتراك.',
                )}
              >
                {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
              {!sub.currencyCode && (
                <button
                  type="button" disabled={pending} className={ghostCls}
                  onClick={() => run(
                    () => setCompanyCurrency({ companyId: sub.companyId, currencyCode: 'EGP' }),
                    'اتضبطت عملة الشركة EGP.',
                  )}
                >
                  ضبط العملة EGP
                </button>
              )}
              <button
                type="button" disabled={pending} className={ghostCls}
                onClick={() => run(() => issueInvoice({ companyId: sub.companyId }), 'صدرت الفاتورة.')}
              >
                إصدار فاتورة
              </button>
            </div>
          </li>
        ))}
      </ul>

      <h3 className="mt-6 text-lg font-extrabold">أحدث الفواتير</h3>
      {data.recentInvoices.length === 0 ? (
        <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-300">لا توجد فواتير بعد.</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {data.recentInvoices.map((inv) => (
            <li key={inv.id} className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-zinc-200 px-4 py-3 text-sm dark:border-zinc-700">
              <span className="font-bold">
                <span dir="ltr">{inv.number}</span> — {inv.companyName} —{' '}
                {formatMoney(inv.totalMinor, inv.currencyCode)} — {inv.status}
              </span>
              {(inv.status === 'issued' || inv.status === 'overdue') && (
                <span className="flex gap-2">
                  <button
                    type="button" disabled={pending} className={ghostCls}
                    onClick={() => run(
                      () => recordManualPayment({ invoiceId: inv.id, amountMinor: inv.totalMinor }),
                      'اتسجل الدفع اليدوي.',
                    )}
                  >
                    تسجيل دفع كامل
                  </button>
                  <button
                    type="button" disabled={pending} className={ghostCls}
                    onClick={() => run(() => voidInvoice({ invoiceId: inv.id }), 'اتلغت الفاتورة.')}
                  >
                    إلغاء
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
