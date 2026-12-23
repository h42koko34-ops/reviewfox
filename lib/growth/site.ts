// Public-site constants shared by metadata, robots, sitemap and tests.

export const SITE_NAME = 'ReviewFox';
export const SITE_TITLE = 'ReviewFox | اعرف أي موظف جاب التقييم وراجع الحالات المشكوك فيها';
export const SITE_DESCRIPTION =
  'منصة عربية لمطابقة تقييمات Google مع مطالبات الموظفين، ومراجعة الحالات المشكوك فيها بأسباب واضحة، وحساب المكافآت من بيانات موثقة.';
export const SITE_IMAGE = '/logo.png';

const FALLBACK_APP_URL = 'https://reviewfox.vercel.app';

/** Canonical site origin from NEXT_PUBLIC_APP_URL, with a safe fallback. */
export function appUrl(env: Record<string, string | undefined> = process.env): string {
  const raw = env.NEXT_PUBLIC_APP_URL?.trim();
  if (raw) {
    try {
      const url = new URL(raw);
      if (url.protocol === 'https:' || url.protocol === 'http:') {
        return url.origin;
      }
    } catch {
      // fall through to the fallback
    }
  }
  return FALLBACK_APP_URL;
}

/** The only paths search engines may index. Everything else stays private. */
export const PUBLIC_PATHS = ['/', '/demo', '/privacy', '/terms', '/support', '/delete-account'] as const;

/** Private areas explicitly disallowed in robots.txt. */
export const PRIVATE_PATHS = [
  '/dashboard',
  '/employee',
  '/super-admin',
  '/login',
  '/invite',
  '/suspended',
  '/api',
] as const;
