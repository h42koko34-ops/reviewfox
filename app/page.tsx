// File: app/page.tsx — public Arabic landing page.
// Visitors see the sales page; a signed-in user is redirected to their
// role home. The session check is best-effort: missing env/session or any
// failure simply renders the landing page instead of erroring.
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { PublicShell } from '@/components/growth/public-shell';
import { DemoRequestForm } from '@/components/growth/demo-request-form';
import { GrowthTracker } from '@/components/growth/growth-tracker';
import { sanitizeUtm } from '@/lib/growth/demo-request';
import { DEMO_LABEL, demoManagerQueue, demoRoiStats } from '@/lib/growth/demo-data';
import { SITE_DESCRIPTION, SITE_TITLE } from '@/lib/growth/site';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: SITE_TITLE,
  description: SITE_DESCRIPTION,
  alternates: { canonical: '/' },
};

const ROLE_HOME: Record<string, string> = {
  super_admin: '/super-admin',
  company_admin: '/dashboard',
  employee: '/employee',
};

async function signedInHome(): Promise<string | null> {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    return null;
  }
  try {
    const { createClient } = await import('@/lib/supabase/server');
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return null;
    const { data: profile } = await supabase
      .from('profiles')
      .select('role, is_active')
      .eq('id', user.id)
      .maybeSingle();
    if (!profile || profile.is_active === false) return null;
    return ROLE_HOME[profile.role as string] ?? null;
  } catch {
    return null;
  }
}

const STEPS = [
  {
    title: '١. الموظف يسجل مطالبة',
    detail:
      'يصوّر فاتورة العميل، والنظام يقرأ بياناتها بـOCR، مع مسودة عند ضعف الشبكة ومنع تكرار نفس المطالبة.',
  },
  {
    title: '٢. النظام يزامن ويطابق',
    detail:
      'تقييمات Google تتزامن وتتطابق مع المطالبات بدرجة ثقة وأسباب مفهومة، والنقاط تُحتسب مرة واحدة فقط.',
  },
  {
    title: '٣. المدير يراجع، وصاحب الشركة يرى العائد',
    detail:
      'الحالات الحدّية والمشكوك فيها تروح لقائمة قرارات المدير، ولوحة العائد تعرض التقييمات المؤكدة وتكلفة المطابقة وأداء الموظف والفرع.',
  },
];

const CAPABILITIES = [
  {
    title: 'مطالبة موظف سريعة بـOCR',
    detail:
      'تسجيل بصورة فاتورة وقراءة تلقائية لبياناتها، ومسودة تتحفظ عند ضعف الشبكة، ومنع تكرار بيحمي من احتساب نفس العملية مرتين.',
  },
  {
    title: 'مطابقة ومراجعة مدير بأسباب واضحة',
    detail:
      'كل مطابقة ليها درجة ثقة وسبب مفهوم، والحالات المشكوك فيها بتتجمّع في قائمة قرارات بأولويات عشان المدير يقرر، مش النظام لوحده.',
  },
  {
    title: 'لوحة عائد وpayroll من نفس البيانات',
    detail:
      'تقييمات مؤكدة، تكلفة مطابقة، تحويل، وأداء موظف وفرع — وتصدير مكافآت وExcel متطابق مع اللوحة، بنقاط لا تتضاعف.',
  },
  {
    title: 'إعداد موجه وربط Google',
    detail:
      'ربط حساب Google باختيار فروع صريح، ومزامنة مرئية بحالتها، ودعوات موظفين — من غير ما حد يشارك كلمة مرور.',
  },
  {
    title: 'تنبيهات داخل التطبيق',
    detail:
      'تنبيه عند تقييم سلبي، أو حالة معلقة، أو فشل مزامنة، أو تحقيق موظف لهدفه — من غير تكرار مزعج.',
  },
];

const FAQS = [
  {
    q: 'هل ReviewFox بيشتري تقييمات أو بيكافئ العميل مقابل ٥ نجوم؟',
    a: 'لا. ده ممنوع في سياسة Google وإحنا ملتزمين بيها: لا شراء تقييمات، لا مكافأة عميل مقابل عدد نجوم، ولا توجيه الراضين بس. المكافأة عندنا للموظف على عملية موثقة وطلب صادق من العميل، والتقييم نفسه قرار العميل وحده.',
  },
  {
    q: 'هل الموظف محتاج ينزّل تطبيق من المتجر؟',
    a: 'لا، ReviewFox بيشتغل كتطبيق ويب تقدمي (PWA) من المتصفح، ويتثبّت على الشاشة الرئيسية لو حبيت، من غير متاجر تطبيقات.',
  },
  {
    q: 'الإعداد بياخد قد إيه؟',
    a: 'هدفنا إن الإعداد الموجه وربط Google واختيار الفروع يخلص في أقل من ١٥ دقيقة، لكن ده هدف بنسعى له مش ضمان — الوقت الفعلي بيختلف حسب عدد الفروع وجاهزية حساب Google.',
  },
  {
    q: 'ماذا لو فشلت مزامنة تقييمات Google؟',
    a: 'حالة المزامنة ظاهرة في اللوحة، وبيوصلك تنبيه داخل التطبيق عند الفشل، والمطالبات المسجلة بتفضل محفوظة لحد ما المزامنة ترجع وتتطابق — مفيش بيانات بتضيع.',
  },
  {
    q: 'هل أقدر أجرّب قبل ما أقرر؟',
    a: 'أيوه: شوف التجربة التوضيحية ببيانات وهمية موسومة، أو اطلب عرضًا وهنرتب معاك شركة تجريبية محدودة بعد ما نتواصل. مفيش إنشاء حساب ذاتي مفتوح، عشان كل تجربة تبقى مضبوطة وآمنة.',
  },
];

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const home = await signedInHome();
  if (home) redirect(home);

  const params = await searchParams;
  const utm = sanitizeUtm({
    utm_source: typeof params.utm_source === 'string' ? params.utm_source : undefined,
    utm_medium: typeof params.utm_medium === 'string' ? params.utm_medium : undefined,
    utm_campaign: typeof params.utm_campaign === 'string' ? params.utm_campaign : undefined,
  });

  return (
    <PublicShell>
      <GrowthTracker pageEvent="landing_view" utmSource={utm.utmSource} />

      {/* Hero: problem / solution */}
      <section className="mx-auto max-w-3xl text-center">
        <h1 className="text-3xl font-extrabold leading-snug sm:text-4xl">
          التقييمات بتيجي، بس مين من فريقك جابها؟ وازاي تحسب مكافأته بعدل؟
        </h1>
        <p className="mt-4 text-lg leading-8 text-zinc-700 dark:text-zinc-200">
          ReviewFox بيربط كل تقييم على Google بالموظف والفاتورة اللي وراه: اعرف أي موظف جاب
          التقييم، وراجع الحالات المشكوك فيها بأسباب واضحة، واحسب المكافآت من بيانات موثقة —
          من غير شراء تقييمات ومن غير وعود بعدد نجوم.
        </p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
          <a
            href="#demo-request"
            data-growth-cta
            className="inline-flex min-h-11 items-center rounded-xl bg-orange-700 px-6 py-3 text-base font-extrabold text-white hover:bg-orange-800 focus:outline-none focus:ring-2 focus:ring-orange-600 focus:ring-offset-2"
          >
            اطلب عرضًا
          </a>
          <Link
            href="/demo"
            data-growth-cta
            className="inline-flex min-h-11 items-center rounded-xl border-2 border-orange-700 px-6 py-3 text-base font-extrabold text-orange-800 hover:bg-orange-100 focus:outline-none focus:ring-2 focus:ring-orange-600 focus:ring-offset-2 dark:text-orange-300 dark:hover:bg-zinc-800"
          >
            شوف التجربة
          </Link>
          <Link
            href="/login"
            className="inline-flex min-h-11 items-center px-3 text-base font-bold text-zinc-800 underline-offset-4 hover:underline focus:outline-none focus:ring-2 focus:ring-orange-600 dark:text-zinc-100"
          >
            تسجيل الدخول
          </Link>
        </div>
      </section>

      {/* Illustrative UI mock — labelled demo data, no customer content */}
      <section aria-label="محاكاة توضيحية للوحة" className="mx-auto mt-12 max-w-4xl">
        <div className="rounded-3xl border border-orange-200 bg-white p-5 shadow-sm dark:border-zinc-700 dark:bg-zinc-900">
          <p className="mb-4 inline-block rounded-full bg-amber-100 px-3 py-1 text-sm font-extrabold text-amber-900 dark:bg-amber-900 dark:text-amber-100">
            {DEMO_LABEL} — محاكاة لشكل الواجهة فقط
          </p>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {demoRoiStats.map((stat) => (
              <div
                key={stat.label}
                className="rounded-2xl border border-zinc-200 p-4 dark:border-zinc-700"
              >
                <p className="text-sm font-bold text-zinc-600 dark:text-zinc-300">{stat.label}</p>
                <p className="mt-1 text-2xl font-extrabold">{stat.value}</p>
                <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-300">{stat.hint}</p>
              </div>
            ))}
          </div>
          <ul className="mt-4 space-y-2">
            {demoManagerQueue.slice(0, 2).map((item) => (
              <li
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-orange-50 px-4 py-3 text-sm dark:bg-zinc-800"
              >
                <span className="font-semibold">{item.reason}</span>
                <span className="rounded-full bg-white px-2 py-1 text-xs font-extrabold text-orange-800 dark:bg-zinc-900 dark:text-orange-300">
                  {item.status}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* How it works */}
      <section aria-labelledby="how-title" className="mx-auto mt-16 max-w-5xl">
        <h2 id="how-title" className="text-center text-2xl font-extrabold">
          كيف يعمل؟
        </h2>
        <ol className="mt-6 grid gap-4 md:grid-cols-3">
          {STEPS.map((step) => (
            <li
              key={step.title}
              className="rounded-3xl border border-orange-200 bg-white p-5 dark:border-zinc-700 dark:bg-zinc-900"
            >
              <h3 className="text-lg font-extrabold">{step.title}</h3>
              <p className="mt-2 leading-7 text-zinc-700 dark:text-zinc-200">{step.detail}</p>
            </li>
          ))}
        </ol>
      </section>

      {/* Implemented capabilities only */}
      <section aria-labelledby="cap-title" className="mx-auto mt-16 max-w-5xl">
        <h2 id="cap-title" className="text-center text-2xl font-extrabold">
          إيه اللي هتلاقيه فعلًا في المنتج؟
        </h2>
        <div className="mt-6 grid gap-4 md:grid-cols-2">
          {CAPABILITIES.map((cap) => (
            <article
              key={cap.title}
              className="rounded-3xl border border-orange-200 bg-white p-5 dark:border-zinc-700 dark:bg-zinc-900"
            >
              <h3 className="text-lg font-extrabold">{cap.title}</h3>
              <p className="mt-2 leading-7 text-zinc-700 dark:text-zinc-200">{cap.detail}</p>
            </article>
          ))}
        </div>
      </section>

      {/* FAQ */}
      <section aria-labelledby="faq-title" className="mx-auto mt-16 max-w-3xl">
        <h2 id="faq-title" className="text-center text-2xl font-extrabold">
          أسئلة شائعة
        </h2>
        <div className="mt-6 space-y-3">
          {FAQS.map((faq) => (
            <details
              key={faq.q}
              className="rounded-2xl border border-orange-200 bg-white p-5 dark:border-zinc-700 dark:bg-zinc-900"
            >
              <summary className="min-h-11 cursor-pointer text-base font-extrabold">
                {faq.q}
              </summary>
              <p className="mt-2 leading-7 text-zinc-700 dark:text-zinc-200">{faq.a}</p>
            </details>
          ))}
        </div>
      </section>

      {/* Pricing: no numbers until decided — convert to a demo request */}
      <section
        aria-labelledby="pricing-title"
        className="mx-auto mt-16 max-w-3xl rounded-3xl border border-orange-200 bg-white p-6 text-center dark:border-zinc-700 dark:bg-zinc-900"
      >
        <h2 id="pricing-title" className="text-2xl font-extrabold">
          الأسعار حسب حجم نشاطك
        </h2>
        <p className="mt-3 leading-7 text-zinc-700 dark:text-zinc-200">
          مش هنعرض باقات جاهزة ما تناسبكش. اطلب عرضًا يناسب عدد فروعك وموظفينك، وهنوضح لك
          التكلفة كاملة قبل أي التزام.
        </p>
        <a
          href="#demo-request"
          data-growth-cta
          className="mt-5 inline-flex min-h-11 items-center rounded-xl bg-orange-700 px-6 py-3 text-base font-extrabold text-white hover:bg-orange-800 focus:outline-none focus:ring-2 focus:ring-orange-600 focus:ring-offset-2"
        >
          اطلب عرضًا يناسب عدد فروعك
        </a>
      </section>

      {/* Demo request form */}
      <section
        id="demo-request"
        aria-labelledby="demo-request-title"
        className="relative mx-auto mt-16 max-w-xl scroll-mt-24 rounded-3xl border border-orange-200 bg-white p-6 dark:border-zinc-700 dark:bg-zinc-900"
      >
        <h2 id="demo-request-title" className="text-2xl font-extrabold">
          اطلب عرضًا
        </h2>
        <p className="mb-5 mt-2 leading-7 text-zinc-700 dark:text-zinc-200">
          أربع بيانات بس، وهنرد عليك نرتب العرض. مفيش إنشاء حساب تلقائي ومفيش التزام.
        </p>
        <DemoRequestForm utm={utm} />
      </section>
    </PublicShell>
  );
}
