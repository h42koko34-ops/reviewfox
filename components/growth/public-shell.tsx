import Image from 'next/image';
import Link from 'next/link';
import { isPlayRequest } from '@/lib/server/play-mode';

const navLinkClass =
  'inline-flex min-h-11 items-center rounded-lg px-3 text-sm font-bold text-zinc-800 underline-offset-4 hover:underline focus:outline-none focus:ring-2 focus:ring-orange-600 dark:text-zinc-100';

/** Lightweight header/footer for the public pages (landing, demo, trust). */
export async function PublicShell({ children }: { children: React.ReactNode }) {
  const playMode = await isPlayRequest();
  return (
    <div className="min-h-screen bg-orange-50 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-50">
      <header className="border-b border-orange-200/70 bg-white/80 dark:border-zinc-800 dark:bg-zinc-900/80">
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-2 px-4 py-2 sm:px-6">
          <Link href="/" className="flex min-h-11 items-center gap-2" aria-label="ReviewFox — الصفحة الرئيسية">
            <Image src="/logo.png" alt="" width={32} height={32} className="rounded-lg" />
            <span className="text-lg font-extrabold">
              Review<span className="text-orange-700 dark:text-orange-400">Fox</span>
            </span>
          </Link>
          <nav aria-label="روابط عامة" className="flex flex-wrap items-center">
            {!playMode && (
              <Link href="/demo" className={navLinkClass}>
                شوف التجربة
              </Link>
            )}
            <Link href="/support" className={navLinkClass}>
              الدعم
            </Link>
            <Link href="/login" className={navLinkClass}>
              تسجيل الدخول
            </Link>
            {!playMode && (
              <Link
                href="/#demo-request"
                data-growth-cta
                className="inline-flex min-h-11 items-center rounded-xl bg-orange-700 px-4 text-sm font-extrabold text-white hover:bg-orange-800 focus:outline-none focus:ring-2 focus:ring-orange-600 focus:ring-offset-2"
              >
                اطلب عرضًا
              </Link>
            )}
          </nav>
        </div>
      </header>
      <main className="mx-auto w-full max-w-6xl px-4 py-10 sm:px-6">{children}</main>
      <footer className="border-t border-orange-200/70 py-6 dark:border-zinc-800">
        <nav
          aria-label="روابط الثقة"
          className="mx-auto flex w-full max-w-6xl flex-wrap items-center gap-1 px-4 sm:px-6"
        >
          <Link href="/privacy" className={navLinkClass}>
            الخصوصية
          </Link>
          <Link href="/terms" className={navLinkClass}>
            الشروط
          </Link>
          <Link href="/support" className={navLinkClass}>
            الدعم والتواصل
          </Link>
          {!playMode && (
            <Link href="/demo" className={navLinkClass}>
              التجربة التوضيحية
            </Link>
          )}
          <Link href="/delete-account" className={navLinkClass}>
            حذف الحساب والبيانات
          </Link>
        </nav>
      </footer>
    </div>
  );
}
