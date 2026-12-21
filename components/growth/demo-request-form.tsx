'use client';

import { useActionState, useRef } from 'react';
import {
  recordPublicGrowthEvent,
  submitDemoRequest,
  type DemoRequestState,
} from '@/app/growth-actions';
import {
  BRANCHES_MAX,
  BRANCHES_MIN,
  BUSINESS_TYPES,
  EMPLOYEES_MAX,
  EMPLOYEES_MIN,
  type UtmTags,
} from '@/lib/growth/demo-request';

const initialState: DemoRequestState = { status: 'idle' };

const inputClass =
  'min-h-11 w-full rounded-xl border border-zinc-300 bg-white px-3 py-2 text-base text-zinc-900 placeholder:text-zinc-500 focus:border-orange-600 focus:outline-none focus:ring-2 focus:ring-orange-600/40 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-50';
const labelClass = 'mb-1 block text-sm font-bold text-zinc-800 dark:text-zinc-100';

export function DemoRequestForm({ utm }: { utm?: UtmTags }) {
  const [state, formAction, pending] = useActionState(submitDemoRequest, initialState);
  const started = useRef(false);

  const markStarted = () => {
    if (started.current) return;
    started.current = true;
    void recordPublicGrowthEvent('demo_request_start', utm?.utmSource ?? null).catch(
      () => undefined,
    );
  };

  if (state.status === 'success') {
    return (
      <div
        role="status"
        aria-live="polite"
        className="rounded-2xl border border-emerald-600/40 bg-emerald-50 p-5 text-base font-semibold text-emerald-900 dark:bg-emerald-950 dark:text-emerald-100"
      >
        {state.message}
      </div>
    );
  }

  return (
    <form action={formAction} onFocus={markStarted} noValidate className="space-y-4">
      {/* Honeypot: hidden from people, tempting to bots. */}
      <div aria-hidden="true" className="absolute -left-[9999px] top-auto h-px w-px overflow-hidden">
        <label htmlFor="demo-website">الموقع الإلكتروني</label>
        <input id="demo-website" name="website" type="text" tabIndex={-1} autoComplete="off" />
      </div>
      {utm?.utmSource ? <input type="hidden" name="utm_source" value={utm.utmSource} /> : null}
      {utm?.utmMedium ? <input type="hidden" name="utm_medium" value={utm.utmMedium} /> : null}
      {utm?.utmCampaign ? (
        <input type="hidden" name="utm_campaign" value={utm.utmCampaign} />
      ) : null}

      <div>
        <label htmlFor="demo-business-type" className={labelClass}>
          نوع النشاط
        </label>
        <select
          id="demo-business-type"
          name="businessType"
          required
          defaultValue=""
          aria-invalid={state.field === 'businessType' || undefined}
          className={inputClass}
        >
          <option value="" disabled>
            اختر نوع النشاط
          </option>
          {BUSINESS_TYPES.map((type) => (
            <option key={type} value={type}>
              {type}
            </option>
          ))}
        </select>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div>
          <label htmlFor="demo-branches" className={labelClass}>
            عدد الفروع
          </label>
          <input
            id="demo-branches"
            name="branchesCount"
            type="number"
            inputMode="numeric"
            min={BRANCHES_MIN}
            max={BRANCHES_MAX}
            required
            aria-invalid={state.field === 'branchesCount' || undefined}
            className={inputClass}
          />
        </div>
        <div>
          <label htmlFor="demo-employees" className={labelClass}>
            عدد الموظفين
          </label>
          <input
            id="demo-employees"
            name="employeesCount"
            type="number"
            inputMode="numeric"
            min={EMPLOYEES_MIN}
            max={EMPLOYEES_MAX}
            required
            aria-invalid={state.field === 'employeesCount' || undefined}
            className={inputClass}
          />
        </div>
      </div>

      <div>
        <label htmlFor="demo-contact" className={labelClass}>
          وسيلة التواصل (بريد إلكتروني أو رقم هاتف)
        </label>
        <input
          id="demo-contact"
          name="contact"
          type="text"
          autoComplete="email"
          required
          aria-invalid={state.field === 'contact' || undefined}
          aria-describedby="demo-contact-hint"
          className={inputClass}
        />
        <p id="demo-contact-hint" className="mt-1 text-sm text-zinc-600 dark:text-zinc-300">
          هنستخدمها بس للرد على طلب العرض، ومش هنبيعها أو نشاركها لتسويق.
        </p>
      </div>

      <div className="flex items-start gap-3">
        <input
          id="demo-consent"
          name="consent"
          type="checkbox"
          required
          aria-invalid={state.field === 'consent' || undefined}
          className="mt-1 h-5 w-5 shrink-0 accent-orange-700"
        />
        <label htmlFor="demo-consent" className="text-sm leading-6 text-zinc-800 dark:text-zinc-100">
          أوافق على التواصل معايا بخصوص طلب العرض ده. الموافقة دي للرد على الطلب فقط، ومش
          اشتراك في رسائل تسويقية.
        </label>
      </div>

      {state.status === 'error' && state.message ? (
        <p
          role="alert"
          aria-live="polite"
          className="rounded-xl border border-rose-600/40 bg-rose-50 p-3 text-sm font-semibold text-rose-900 dark:bg-rose-950 dark:text-rose-100"
        >
          {state.message}
        </p>
      ) : null}

      <button
        type="submit"
        disabled={pending}
        className="min-h-11 w-full rounded-xl bg-orange-700 px-5 py-3 text-base font-extrabold text-white transition hover:bg-orange-800 focus:outline-none focus:ring-2 focus:ring-orange-600 focus:ring-offset-2 disabled:opacity-60 motion-reduce:transition-none"
      >
        {pending ? 'جاري إرسال الطلب…' : 'اطلب عرضًا'}
      </button>
    </form>
  );
}
