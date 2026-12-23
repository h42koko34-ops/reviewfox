// File: proxy.ts (Next 16 replacement for the deprecated middleware.ts)
import { NextResponse, type NextRequest } from 'next/server';
import { updateSession } from '@/lib/supabase/middleware';
import {
  PLAY_COOKIE_NAME,
  isCommercePath,
  isPlayPlatformParam,
  isPlayUserAgent,
} from '@/lib/android/play-mode';

export async function proxy(request: NextRequest) {
  const playContext =
    isPlayUserAgent(request.headers.get('user-agent')) ||
    isPlayPlatformParam(request.nextUrl.searchParams.get('platform')) ||
    request.cookies.get(PLAY_COOKIE_NAME)?.value === '1';
  // Play shell is operations-only: sales/demo commerce never renders there.
  if (playContext && isCommercePath(request.nextUrl.pathname)) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    url.search = '?platform=android-play';
    const redirect = NextResponse.redirect(url);
    redirect.cookies.set(PLAY_COOKIE_NAME, '1', { path: '/', sameSite: 'lax' });
    return redirect;
  }
  const response = await updateSession(request);
  if (playContext) {
    response.cookies.set(PLAY_COOKIE_NAME, '1', { path: '/', sameSite: 'lax' });
  }
  return response;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)'],
};
