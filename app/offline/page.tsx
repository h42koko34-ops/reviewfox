// File: app/offline/page.tsx
// Static offline fallback precached by public/sw.js (item 8). It must stay
// free of data fetching and company/user data: it is the one page served
// from cache, possibly on a shared device, to whoever is holding it.
import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'غير متصل — ReviewFox',
  robots: { index: false, follow: false },
};

export default function OfflinePage() {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="text-2xl font-bold">لا يوجد اتصال بالإنترنت</h1>
      <p className="text-base leading-relaxed opacity-80">
        تعذّر تحميل الصفحة الآن. تحقّق من الاتصال ثم حاول مرة أخرى — لن تُفقد
        أي بيانات محفوظة في حسابك.
      </p>
      {/* Plain anchor (full navigation) so the service worker re-checks the
          network instead of client-routing to a page it cannot fetch. */}
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
      <a
        href="/"
        className="touch-target inline-flex items-center justify-center rounded-full bg-orange-500 px-6 py-3 font-semibold text-white"
      >
        إعادة المحاولة
      </a>
    </main>
  );
}
