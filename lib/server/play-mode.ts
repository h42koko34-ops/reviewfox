import 'server-only';
import { cookies, headers } from 'next/headers';
import {
  PLAY_COOKIE_NAME,
  isPlayPlatformParam,
  isPlayUserAgent,
} from '@/lib/android/play-mode';

/** True when the request comes from the Google Play Android shell. */
export async function isPlayRequest(
  searchParams?: Record<string, string | string[] | undefined>,
): Promise<boolean> {
  const platform = searchParams?.platform;
  if (isPlayPlatformParam(typeof platform === 'string' ? platform : null)) return true;
  const [headerList, cookieStore] = await Promise.all([headers(), cookies()]);
  if (isPlayUserAgent(headerList.get('user-agent'))) return true;
  return cookieStore.get(PLAY_COOKIE_NAME)?.value === '1';
}
