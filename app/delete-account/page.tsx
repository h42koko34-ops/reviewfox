import type { Metadata } from 'next';
import Link from 'next/link';
import { PublicShell } from '@/components/growth/public-shell';
import { DeletionRequestForm } from './deletion-request-form';

export const metadata: Metadata = {
  title: 'ReviewFox | حذف الحساب والبيانات',
  description:
    'احذف حساب ReviewFox من داخل التطبيق، أو اطلب حذف الحساب والبيانات من صفحة الويب العامة بعد التحقق من ملكية البريد.',
  alternates: { canonical: '/delete-account' },
};

export default function DeleteAccountPage() {
  return (
    <PublicShell>
      <article className="mx-auto max-w-3xl">
        <h1 className="text-3xl font-extrabold">حذف الحساب والبيانات</h1>
        <p className="mt-3 leading-8 text-zinc-700 dark:text-zinc-200">
          تقدر تحذف حسابك بطريقتين. الحذف نهائي لحساب الدخول وملفك الشخصي، وبيانات تعريف
          العميل بتتشال من المطالبات المرتبطة بيك. قد تبقى سجلات تشغيلية مجردة من البيانات
          الشخصية لحساب مكافآت الشركة أو التزامات قانونية، وهنوضح ده عند التنفيذ.
        </p>

        <section className="mt-8 rounded-3xl border border-orange-200 bg-white p-6 dark:border-zinc-700 dark:bg-zinc-900">
          <h2 className="text-xl font-extrabold">١. الحذف الفوري من داخل التطبيق</h2>
          <ol className="mt-3 list-decimal space-y-2 ps-6 leading-8 text-zinc-700 dark:text-zinc-200">
            <li><Link href="/login" className="font-bold text-orange-800 underline dark:text-orange-300">سجّل دخولك</Link> في ReviewFox.</li>
            <li>افتح إعدادات الحساب من صورتك أو قائمة الحساب.</li>
            <li>اختر «حذف الحساب»، أكّد بكلمة المرور الحالية، وسيُحذف الحساب فورًا.</li>
          </ol>
          <p className="mt-3 leading-8 text-zinc-700 dark:text-zinc-200">
            لو إنت آخر مدير للشركة أو آخر مشرف عام، لازم تعيّن بديلًا أولًا حتى لا تتعطل الشركة.
          </p>
        </section>

        <section className="mt-8 rounded-3xl border border-orange-200 bg-white p-6 dark:border-zinc-700 dark:bg-zinc-900">
          <h2 className="text-xl font-extrabold">٢. طلب حذف من الويب</h2>
          <p className="mt-3 leading-8 text-zinc-700 dark:text-zinc-200">
            لو مش قادر تسجّل دخولك، ابعت بريد الحساب هنا. هنسجل طلبًا معلقًا ونتحقق من ملكية
            البريد قبل أي حذف، عشان محدش يحذف حساب غيره.
          </p>
          <DeletionRequestForm />
        </section>

        <p className="mt-8 leading-8 text-zinc-700 dark:text-zinc-200">
          تفاصيل البيانات والاحتفاظ في{' '}
          <Link href="/privacy" className="font-bold text-orange-800 underline dark:text-orange-300">
            صفحة الخصوصية
          </Link>
          .
        </p>
      </article>
    </PublicShell>
  );
}
