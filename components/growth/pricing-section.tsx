'use client';

// Public per-branch pricing. Numbers render ONLY from a published plan
// (server-gated by publicPricing); before Omar approves a price this
// section explains the model and converts to a demo request.
import { useState } from 'react';
import { formatMoney, quoteBranches, type BillingPlanConfig } from '@/lib/billing/billing';

export function PricingSection({ plan }: { plan: BillingPlanConfig | null }) {
  const [branches, setBranches] = useState(1);
  const [annual, setAnnual] = useState(false);
  const quote = plan ? quoteBranches(plan, branches, annual ? 'annual' : 'monthly') : null;

  return (
    <section
      aria-labelledby="pricing-title"
      className="mx-auto mt-16 max-w-3xl rounded-3xl border border-orange-200 bg-white p-6 text-center dark:border-zinc-700 dark:bg-zinc-900"
    >
      <h2 id="pricing-title" className="text-2xl font-extrabold">
        التسعير بالفرع، والموظفون بلا حساب لكل موظف
      </h2>
      <p className="mt-3 leading-7 text-zinc-700 dark:text-zinc-200">
        تدفع عن كل فرع نشط فقط: ربط Google للفرع، موظفوه كلهم، المطالبات والمطابقة،
        قائمة مراجعة المدير، ولوحة العائد وتصدير المكافآت — من غير ما تستبعد موظفين
        عشان تقلل الفاتورة.
      </p>

      <div className="mx-auto mt-6 max-w-md text-start">
        <label htmlFor="pricing-branches" className="mb-1 block text-sm font-bold">
          عدد فروعك النشطة: {branches}
        </label>
        <input
          id="pricing-branches"
          type="range"
          min={1}
          max={20}
          value={branches}
          onChange={(e) => setBranches(Number(e.target.value))}
          className="min-h-11 w-full accent-orange-700"
        />
        {plan && quote ? (
          <>
            <div className="mt-2 flex items-center gap-3">
              <button
                type="button"
                aria-pressed={!annual}
                onClick={() => setAnnual(false)}
                className={`min-h-11 rounded-lg px-4 text-sm font-extrabold ${!annual ? 'bg-orange-700 text-white' : 'border border-orange-700 text-orange-800 dark:text-orange-300'}`}
              >
                شهري
              </button>
              <button
                type="button"
                aria-pressed={annual}
                onClick={() => setAnnual(true)}
                className={`min-h-11 rounded-lg px-4 text-sm font-extrabold ${annual ? 'bg-orange-700 text-white' : 'border border-orange-700 text-orange-800 dark:text-orange-300'}`}
              >
                سنوي{plan.annualMonthsPaid != null && plan.annualMonthsPaid < 12
                  ? ` (ادفع ${plan.annualMonthsPaid} شهور وخد سنة)`
                  : plan.annualDiscountPct > 0 ? ` (خصم ${plan.annualDiscountPct}٪)` : ''}
              </button>
            </div>
            <p className="mt-4 text-center text-3xl font-extrabold" aria-live="polite">
              {formatMoney(quote.totalMinor, quote.currencyCode)}
              <span className="text-base font-bold text-zinc-600 dark:text-zinc-300">
                {' '}/ {annual ? 'سنة' : 'شهر'}
              </span>
            </p>
            <p className="mt-1 text-center text-sm text-zinc-600 dark:text-zinc-300">
              الفرع الأول {formatMoney(plan.branchPriceMinor, plan.currencyCode)} شهريًا
              {plan.additionalBranchPriceMinor != null
                ? `، ومن الفرع التاني للتاسع ${formatMoney(plan.additionalBranchPriceMinor, plan.currencyCode)} للفرع`
                : plan.additionalBranchDiscountPct > 0
                  ? `، وكل فرع إضافي بخصم ${plan.additionalBranchDiscountPct}٪`
                  : ''}
              {plan.volumeBranchPriceMinor != null
                ? `، ومن الفرع العاشر ${formatMoney(plan.volumeBranchPriceMinor, plan.currencyCode)} للفرع`
                : ''}
              . الموظفون بلا حد داخل الفرع، وPilot أول فرع {plan.pilotDays} يوم مجانًا
              مقابل ربط Google حقيقي وملاحظات مكتوبة.
            </p>
          </>
        ) : (
          <p className="mt-3 rounded-2xl bg-orange-50 p-4 text-center text-sm font-bold leading-7 text-orange-900 dark:bg-zinc-800 dark:text-orange-200">
            الأسعار النهائية تُعلن قريبًا. اطلب عرضًا دلوقتي وهنوضح لك تكلفة فروعك
            كاملة قبل أي التزام، مع إمكانية Pilot لفرع واحد.
          </p>
        )}
      </div>

      <a
        href="#demo-request"
        data-growth-cta
        className="mt-6 inline-flex min-h-11 items-center rounded-xl bg-orange-700 px-6 py-3 text-base font-extrabold text-white hover:bg-orange-800 focus:outline-none focus:ring-2 focus:ring-orange-600 focus:ring-offset-2"
      >
        اطلب عرضًا يناسب عدد فروعك
      </a>
    </section>
  );
}
