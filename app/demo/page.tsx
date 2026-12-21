// Isolated public demo: invented, clearly labelled data only.
// Read-only — no database, no Google connection, nothing to submit here.
import type { Metadata } from 'next';
import Link from 'next/link';
import { PublicShell } from '@/components/growth/public-shell';
import { GrowthTracker } from '@/components/growth/growth-tracker';
import {
  DEMO_LABEL,
  demoBranchRows,
  demoEmployeeJourney,
  demoManagerQueue,
  demoRoiStats,
} from '@/lib/growth/demo-data';

export const metadata: Metadata = {
  title: 'ReviewFox | تجربة توضيحية',
  description:
    'تجربة توضيحية ببيانات وهمية موسومة لرحلة الموظف وقائمة قرارات المدير ولوحة العائد في ReviewFox.',
  alternates: { canonical: '/demo' },
};

const cardClass =
  'rounded-3xl border border-orange-200 bg-white p-5 dark:border-zinc-700 dark:bg-zinc-900';

function DemoBadge() {
  return (
    <span className="inline-block rounded-full bg-amber-100 px-3 py-1 text-sm font-extrabold text-amber-900 dark:bg-amber-900 dark:text-amber-100">
      {DEMO_LABEL}
    </span>
  );
}

export default function DemoPage() {
  return (
    <PublicShell>
      <GrowthTracker pageEvent="demo_view" />
      <section className="mx-auto max-w-3xl text-center">
        <DemoBadge />
        <h1 className="mt-4 text-3xl font-extrabold leading-snug">تجربة توضيحية للمنتج</h1>
        <p className="mt-3 text-lg leading-8 text-zinc-700 dark:text-zinc-200">
          كل اللي هتشوفه هنا بيانات وهمية موسومة بوضوح عشان تتخيل شكل الشغل اليومي. الصفحة
          للقراءة فقط: مفيش حساب حقيقي، ولا ربط Google، ولا بيانات عملاء.
        </p>
      </section>

      <section aria-labelledby="demo-employee" className="mx-auto mt-12 max-w-5xl">
        <h2 id="demo-employee" className="text-2xl font-extrabold">
          رحلة الموظف <DemoBadge />
        </h2>
        <ol className="mt-5 grid gap-4 md:grid-cols-3">
          {demoEmployeeJourney.map((step) => (
            <li key={step.title} className={cardClass}>
              <h3 className="text-lg font-extrabold">{step.title}</h3>
              <p className="mt-2 leading-7 text-zinc-700 dark:text-zinc-200">{step.detail}</p>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="demo-manager" className="mx-auto mt-12 max-w-5xl">
        <h2 id="demo-manager" className="text-2xl font-extrabold">
          قائمة قرارات المدير <DemoBadge />
        </h2>
        <ul className="mt-5 space-y-3">
          {demoManagerQueue.map((item) => (
            <li key={item.id} className={cardClass}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-extrabold">{item.branch}</p>
                <span className="rounded-full bg-orange-100 px-3 py-1 text-sm font-extrabold text-orange-900 dark:bg-orange-900 dark:text-orange-100">
                  {item.status}
                </span>
              </div>
              <p className="mt-2 leading-7 text-zinc-700 dark:text-zinc-200">{item.reason}</p>
              <p className="mt-1 text-sm font-bold text-zinc-600 dark:text-zinc-300">
                {item.confidence} — القرار النهائي للمدير، والأسباب ظاهرة قدامه.
              </p>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="demo-roi" className="mx-auto mt-12 max-w-5xl">
        <h2 id="demo-roi" className="text-2xl font-extrabold">
          لوحة العائد <DemoBadge />
        </h2>
        <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {demoRoiStats.map((stat) => (
            <div key={stat.label} className={cardClass}>
              <p className="text-sm font-bold text-zinc-600 dark:text-zinc-300">{stat.label}</p>
              <p className="mt-1 text-2xl font-extrabold">{stat.value}</p>
              <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-300">{stat.hint}</p>
            </div>
          ))}
        </div>
        <div className={`${cardClass} mt-4 overflow-x-auto`}>
          <table className="w-full text-right">
            <caption className="pb-3 text-right font-extrabold">
              أداء الفروع — {DEMO_LABEL}
            </caption>
            <thead>
              <tr className="border-b border-zinc-200 dark:border-zinc-700">
                <th scope="col" className="py-2 font-extrabold">الفرع</th>
                <th scope="col" className="py-2 font-extrabold">مطالبات مطابقة (توضيحي)</th>
                <th scope="col" className="py-2 font-extrabold">بانتظار مراجعة (توضيحي)</th>
              </tr>
            </thead>
            <tbody>
              {demoBranchRows.map((row) => (
                <tr key={row.branch} className="border-b border-zinc-100 dark:border-zinc-800">
                  <td className="py-2">{row.branch}</td>
                  <td className="py-2">{row.matched}</td>
                  <td className="py-2">{row.pending}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="mx-auto mt-12 max-w-3xl text-center">
        <p className="leading-7 text-zinc-700 dark:text-zinc-200">
          عجبك الشكل؟ اطلب عرضًا وهنرتب معاك تجربة محدودة على نشاطك بعد ما نتواصل.
        </p>
        <Link
          href="/#demo-request"
          data-growth-cta
          className="mt-4 inline-flex min-h-11 items-center rounded-xl bg-orange-700 px-6 py-3 text-base font-extrabold text-white hover:bg-orange-800 focus:outline-none focus:ring-2 focus:ring-orange-600 focus:ring-offset-2"
        >
          اطلب عرضًا
        </Link>
      </section>
    </PublicShell>
  );
}
