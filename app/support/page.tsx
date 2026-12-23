import type { Metadata } from 'next';
import Link from 'next/link';
import { PublicShell } from '@/components/growth/public-shell';
import { DemoRequestForm } from '@/components/growth/demo-request-form';
import { isPlayRequest } from '@/lib/server/play-mode';

export const metadata: Metadata = {
  title: 'ReviewFox | الدعم والتواصل',
  description:
    'تواصل مع ReviewFox لطلب عرض أو تجربة أو دعم أو طلب حذف وتصدير بيانات، عبر نموذج طلب العرض.',
  alternates: { canonical: '/support' },
};

export default async function SupportPage() {
  const playMode = await isPlayRequest();
  return (
    <PublicShell>
      <article className="mx-auto max-w-3xl">
        <h1 className="text-3xl font-extrabold">الدعم والتواصل</h1>
        <p className="mt-3 leading-8 text-zinc-700 dark:text-zinc-200">
          {playMode ? 'لو إنت عميل حالي، سجّل دخولك واستخدم دعم داخل التطبيق. لحذف الحساب والبيانات استخدم صفحة حذف الحساب المرتبطة تحت.' : 'أسرع طريقة توصّلنا هي نموذج «اطلب عرضًا» تحت: اكتب وسيلة تواصل صحيحة وهنرد عليك. النموذج نفسه ينفع لطلب عرض أو تجربة، ولأسئلة الدعم، ولطلبات حذف أو تصدير البيانات'}
          الموضحة في{' '}
          <Link href="/privacy" className="font-bold text-orange-800 underline dark:text-orange-300">
            صفحة الخصوصية
          </Link>
          .
        </p>
        <ul className="mt-5 list-disc space-y-2 ps-6 leading-8 text-zinc-700 dark:text-zinc-200">
          <li>لو إنت عميل حالي، سجّل دخولك أولًا — تنبيهات المزامنة والحالات المعلقة بتظهر داخل التطبيق.</li>
          <li>لو فشلت مزامنة Google، حالة المزامنة ظاهرة في لوحتك والمطالبات محفوظة لحد ما ترجع.</li>
          <li>لطلب حذف طلب عرض بعته قبل كده، ابعت من نفس وسيلة التواصل وهنحذفه؛ وطلبات العرض بتتحذف تلقائيًا بعد ١٨٠ يومًا كحد أقصى.</li>
          <li><Link href="/delete-account" className="font-bold text-orange-800 underline dark:text-orange-300">حذف الحساب والبيانات</Link> متاح من داخل التطبيق ومن صفحة ويب عامة.</li>
        </ul>
      </article>

      {!playMode && (
      <section
        aria-labelledby="support-form-title"
        className="relative mx-auto mt-10 max-w-xl rounded-3xl border border-orange-200 bg-white p-6 dark:border-zinc-700 dark:bg-zinc-900"
      >
        <h2 id="support-form-title" className="text-2xl font-extrabold">
          اطلب عرضًا أو تواصل مع الدعم
        </h2>
        <p className="mb-5 mt-2 leading-7 text-zinc-700 dark:text-zinc-200">
          أربع بيانات بس وموافقة تواصل، وهنرد عليك على الوسيلة اللي كتبتها.
        </p>
        <DemoRequestForm />
      </section>
      )}
    </PublicShell>
  );
}
