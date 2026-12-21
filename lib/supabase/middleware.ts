// File: lib/supabase/middleware.ts
import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

const ROLE_HOME: Record<string, string> = {
  super_admin: '/super-admin',
  company_admin: '/dashboard',
  employee: '/employee',
};

export async function updateSession(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (pathname.startsWith('/dashboard/employee')) {
    const url = request.nextUrl.clone();
    url.pathname = '/employee';
    url.search = '';
    return NextResponse.redirect(url);
  }

  const isSuperAdminRoute = pathname.startsWith('/super-admin');
  const isCompanyRoute = pathname.startsWith('/dashboard');
  const isEmployeeRoute = pathname.startsWith('/employee');
  const isAuthRoute = pathname === '/login' || pathname.startsWith('/login/');
  const isProtected = isSuperAdminRoute || isCompanyRoute || isEmployeeRoute;

  if (!isProtected && !isAuthRoute) {
    return NextResponse.next({ request });
  }

  let response = NextResponse.next({ request });
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    },
  );

  const redirectTo = (path: string, error?: string) => {
    const url = request.nextUrl.clone();
    url.pathname = path;
    url.search = error ? `?error=${error}` : '';
    const redirect = NextResponse.redirect(url);
    response.cookies.getAll().forEach((c) => redirect.cookies.set(c));
    return redirect;
  };

  // Server-verified identity. getSession() reads unverified cookie data and
  // must not drive authorization/redirect decisions (audit item 3).
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return isProtected ? redirectTo('/login') : response;
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('role, is_active')
    .eq('id', user.id)
    .maybeSingle();

  const role = profile?.role as string | undefined;
  const home = role ? ROLE_HOME[role] : undefined;

  // Authenticated account with no (usable) profile: stay on /login with an
  // error instead of bouncing between /login and a role home forever.
  if (!profile || !home || profile.is_active === false) {
    if (isAuthRoute) {
      return request.nextUrl.searchParams.has('error') ? response : redirectTo('/login', 'no_profile');
    }
    return redirectTo('/login', 'no_profile');
  }

  if (isAuthRoute) return redirectTo(home);

  // Role routing: each area only for its role (layouts re-check server-side).
  const allowed =
    (isSuperAdminRoute && role === 'super_admin') ||
    (isCompanyRoute && role === 'company_admin') ||
    (isEmployeeRoute && role === 'employee');
  if (!allowed) return redirectTo(home);

  // Accounts created by an admin must set their own password before using
  // the app (audit item 13). Settings pages stay reachable to do so.
  if (user.user_metadata?.must_change_password === true) {
    const changePath = role === 'employee' ? '/employee/settings' : home;
    if (pathname !== changePath) {
      const url = request.nextUrl.clone();
      url.pathname = changePath;
      url.search = '?change_password=1';
      const redirect = NextResponse.redirect(url);
      response.cookies.getAll().forEach((c) => redirect.cookies.set(c));
      return redirect;
    }
  }

  return response;
}
