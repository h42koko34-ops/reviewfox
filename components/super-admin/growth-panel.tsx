'use client';

import { useState, useTransition } from 'react';
import { updateDemoRequest } from '@/app/super-admin/growth-actions';
import type { DemoRequestRow, GrowthFunnel } from '@/lib/server/growth';
import {
  DEMO_REQUEST_STATUSES,
  type DemoRequestStatus,
} from '@/lib/growth/demo-request';

const STATUS_LABELS: Record<DemoRequestStatus, string> = {
  new: 'جديد',
  contacted: 'تم التواصل',
  trial_created: 'اتعملت شركة تجريبية',
  closed: 'مغلق',
};

function percent(part: number, whole: number): string {
  if (!whole) return '—';
  return `${Math.round((part / whole) * 100)}٪`;
}

export function GrowthPanel({
  funnel,
  requests,
  companies,
}: {
  funnel: GrowthFunnel;
  requests: DemoRequestRow[];
  companies: { id: string; name: string }[];
}) {
  const [rows, setRows] = useState(requests);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const funnelSteps = [
    { label: 'زيارة صفحة البيع', value: funnel.landingView },
    { label: 'ضغطة CTA', value: funnel.ctaClick },
    { label: 'بدء طلب عرض', value: funnel.demoRequestStart },
    { label: 'طلب عرض مرسل', value: funnel.demoRequestSubmit },
    { label: 'دخول التجربة التوضيحية', value: funnel.demoView },
  ];

  const save = (row: DemoRequestRow, status: DemoRequestStatus, trialCompanyId: string | null) => {
    setError(null);
    startTransition(async () => {
      const result = await updateDemoRequest({ id: row.id, status, trialCompanyId });
      if (!result.success) {
        setError(result.error ?? 'تعذر تحديث الطلب.');
        return;
      }
      setRows((prev) =>
        prev.map((r) =>
          r.id === row.id ? { ...r, status, trial_company_id: trialCompanyId } : r,
        ),
      );
    });
  };

  return (
    <section
      aria-labelledby="growth-title"
      className="rounded-3xl border border-orange-200 bg-white p-5 dark:border-zinc-700 dark:bg-zinc-900"
    >
      <h2 id="growth-title" className="text-xl font-extrabold">
        قمع النمو وطلبات العرض (آخر ٣٠ يومًا)
      </h2>
      <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-300">
        أعداد مجمعة فقط، من غير بيانات شخصية في أحداث القياس.
      </p>

      <dl className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        {funnelSteps.map((step, index) => (
          <div
            key={step.label}
            className="rounded-2xl border border-zinc-200 p-4 dark:border-zinc-700"
          >
            <dt className="text-sm font-bold text-zinc-600 dark:text-zinc-300">{step.label}</dt>
            <dd className="mt-1 text-2xl font-extrabold">{step.value}</dd>
            {index > 0 && index < 4 ? (
              <dd className="mt-1 text-sm text-zinc-600 dark:text-zinc-300">
                {percent(step.value, funnelSteps[index - 1].value)} من الخطوة السابقة
              </dd>
            ) : null}
          </div>
        ))}
      </dl>

      <h3 className="mt-6 text-lg font-extrabold">طلبات عرض حديثة</h3>
      {error ? (
        <p role="alert" className="mt-2 rounded-xl bg-rose-50 p-3 text-sm font-bold text-rose-900 dark:bg-rose-950 dark:text-rose-100">
          {error}
        </p>
      ) : null}
      {rows.length === 0 ? (
        <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-300">
          لا توجد طلبات عرض بعد.
        </p>
      ) : (
        <ul className="mt-3 space-y-3">
          {rows.map((row) => (
            <li
              key={row.id}
              className="rounded-2xl border border-zinc-200 p-4 dark:border-zinc-700"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-extrabold" dir="auto">
                  {row.contact}
                </p>
                <p className="text-sm text-zinc-600 dark:text-zinc-300">
                  {new Date(row.created_at).toLocaleDateString('ar-EG')}
                </p>
              </div>
              <p className="mt-1 text-sm text-zinc-700 dark:text-zinc-200">
                {row.business_type} — {row.branches_count} فرع، {row.employees_count} موظف
                {row.utm_source ? ` — مصدر: ${row.utm_source}` : ''}
              </p>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor={`status-${row.id}`} className="mb-1 block text-sm font-bold">
                    الحالة
                  </label>
                  <select
                    id={`status-${row.id}`}
                    value={row.status}
                    disabled={pending}
                    onChange={(e) =>
                      save(row, e.target.value as DemoRequestStatus, row.trial_company_id)
                    }
                    className="min-h-11 w-full rounded-xl border border-zinc-300 bg-white px-3 py-2 dark:border-zinc-600 dark:bg-zinc-900"
                  >
                    {DEMO_REQUEST_STATUSES.map((status) => (
                      <option key={status} value={status}>
                        {STATUS_LABELS[status]}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor={`company-${row.id}`} className="mb-1 block text-sm font-bold">
                    شركة تجريبية مرتبطة (اختياري)
                  </label>
                  <select
                    id={`company-${row.id}`}
                    value={row.trial_company_id ?? ''}
                    disabled={pending}
                    onChange={(e) =>
                      save(row, row.status, e.target.value === '' ? null : e.target.value)
                    }
                    className="min-h-11 w-full rounded-xl border border-zinc-300 bg-white px-3 py-2 dark:border-zinc-600 dark:bg-zinc-900"
                  >
                    <option value="">بدون ربط</option>
                    {companies.map((company) => (
                      <option key={company.id} value={company.id}>
                        {company.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
