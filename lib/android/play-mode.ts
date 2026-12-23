// Google Play shell context. The Android app appends this marker to its
// WebView user-agent (see capacitor.config.ts) and starts at
// /login?platform=android-play. Play builds are an operations tool for
// existing/invited accounts: no prices, purchase CTAs, or commercial
// billing UI may render in this context (Play Billing policy risk).
export const PLAY_USER_AGENT_MARKER = 'ReviewFoxAndroid';
export const PLAY_PLATFORM_VALUE = 'android-play';
export const PLAY_COOKIE_NAME = 'reviewfox_play';

export function isPlayUserAgent(userAgent: string | null | undefined): boolean {
  return typeof userAgent === 'string' && userAgent.includes(PLAY_USER_AGENT_MARKER);
}

export function isPlayPlatformParam(value: string | null | undefined): boolean {
  return value === PLAY_PLATFORM_VALUE;
}

/** Paths that must never render commerce inside the Play shell. */
export function isCommercePath(pathname: string): boolean {
  return pathname === '/' || pathname === '/demo';
}

/**
 * Only same-app relative paths may be opened from deep links / push data.
 * Rejects protocol-relative, backslash, and absolute URLs.
 */
export function safeInternalPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value, 'https://reviewfox.invalid');
    if (url.origin !== 'https://reviewfox.invalid') return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

/** Extract a safe in-app path from a deep-link URL, or null. */
export function deepLinkPath(raw: string, appOrigin: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol === 'reviewfox:') {
      // reviewfox://dashboard or reviewfox:///employee/history
      const hostPath = url.hostname ? `/${url.hostname}${url.pathname}` : url.pathname;
      return safeInternalPath(`${hostPath}${url.search}${url.hash}`);
    }
    if ((url.protocol === 'https:' || url.protocol === 'http:') && url.origin === appOrigin) {
      return safeInternalPath(`${url.pathname}${url.search}${url.hash}`);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Decide whether a link click must leave the WebView. Google OAuth, any
 * cross-origin http(s) link, and non-http schemes (wa.me is https, tel:,
 * mailto:) open externally; same-origin app navigation stays inside.
 */
export function shouldOpenExternally(
  href: string,
  currentOrigin: string,
): boolean {
  if (!href) return false;
  if (href.startsWith('#')) return false;
  let url: URL;
  try {
    url = new URL(href, currentOrigin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;
  if (url.origin !== currentOrigin) return true;
  // OAuth must run in the system browser/Custom Tab, never the WebView.
  if (url.pathname.startsWith('/api/google/connect')) return true;
  return false;
}

/** Generic push copy: never customer, invoice, or review content. */
export function sanitizePushText(raw: unknown, max = 120): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
