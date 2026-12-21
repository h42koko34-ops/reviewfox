import type { Metadata } from 'next';
import Link from 'next/link';
import { PublicShell } from '@/components/growth/public-shell';

export const metadata: Metadata = {
  title: 'ReviewFox | الشروط',
  description:
    'شروط استخدام ReviewFox: مطابقة تقييمات Google مع مطالبات الموظفين من غير شراء تقييمات، وحسابات تُنشأ بإشراف، ومسؤوليات الشركة والموظف.',
  alternates: { canonical: '/terms' },
};

const SECTIONS: { title: string; body: string[] }[] = [
  {
    title: 'الخدمة باختصار',
    body: [
      'ReviewFox أداة لمطابقة تقييمات Google مع مطالبات يسجلها موظفو الشركة، ومراجعة الحالات المشكوك فيها، وحساب نقاط ومكافآت الموظفين من بيانات موثقة. الخدمة لا تنشر تقييمات ولا تعدّلها ولا تضمن عددها أو نجومها.',
    ],
  },
  {
    title: 'الالتزام بسياسة Google',
    body: [
      'ممنوع استخدام ReviewFox لشراء التقييمات، أو مكافأة عميل مقابل عدد نجوم معين، أو توجيه العملاء الراضين فقط لكتابة تقييم، أو أي ممارسة تخالف سياسة Google للتقييمات. مكافأة الموظف عندنا على عملية موثقة وطلب صادق، والتقييم قرار العميل وحده. مخالفة النقطة دي ممكن تؤدي لإيقاف الحساب.',
    ],
  },
  {
    title: 'الحسابات والتجربة',
    body: [
      'مفيش إنشاء حساب ذاتي مفتوح. حسابات الشركات بتُنشأ بإشرافنا بعد طلب عرض وتواصل، وحسابات الموظفين بدعوة من مدير الشركة. الشركة التجريبية محدودة الغرض والمدة وبتتفق عليها قبل إنشائها.',
      'كل مستخدم مسؤول عن سرية بيانات دخوله، ومدير الشركة مسؤول عن دعوات موظفيه وصلاحياتهم وإيقاف من يترك العمل.',
    ],
  },
  {
    title: 'البيانات والمسؤولية',
    body: [
      'الشركة مسؤولة عن صحة بيانات المطالبات اللي موظفوها بيسجلوها وعن قرارات المدير في قائمة المراجعة وعن صرف المكافآت فعليًا لموظفيها. إحنا بنوفر المطابقة والأسباب والحساب والتصدير، وقرار الاعتماد والصرف عند الشركة.',
      'بنبذل جهدنا لاستمرارية المزامنة مع Google، لكن توفر خدمات Google وسياساتها خارج سيطرتنا. حالة المزامنة ظاهرة في اللوحة، والمطالبات المسجلة بتفضل محفوظة عند تعطل المزامنة.',
    ],
  },
  {
    title: 'الخصوصية والدعم',
    body: [
      'تعاملنا مع البيانات موضح في صفحة الخصوصية، ومنها بيانات Google المقروءة وفصل الشركات وإلغاء الربط والحذف والتصدير بطلب ومدة الاحتفاظ بطلبات العرض (١٨٠ يومًا).',
    ],
  },
];

export default function TermsPage() {
  return (
    <PublicShell>
      <article className="mx-auto max-w-3xl">
        <h1 className="text-3xl font-extrabold">الشروط</h1>
        <p className="mt-3 leading-8 text-zinc-700 dark:text-zinc-200">
          باستخدامك ReviewFox أو طلبك عرضًا أو تجربة، إنت موافق على الشروط دي وعلى{' '}
          <Link href="/privacy" className="font-bold text-orange-800 underline dark:text-orange-300">
            الخصوصية
          </Link>
          . لو مش موافق، ما تستخدمش الخدمة.
        </p>
        {SECTIONS.map((section) => (
          <section key={section.title} className="mt-8">
            <h2 className="text-xl font-extrabold">{section.title}</h2>
            {section.body.map((paragraph) => (
              <p key={paragraph.slice(0, 32)} className="mt-2 leading-8 text-zinc-700 dark:text-zinc-200">
                {paragraph}
              </p>
            ))}
          </section>
        ))}
      </article>
    </PublicShell>
  );
}
