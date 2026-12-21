// File: app/super-admin/layout.tsx
import { redirect } from 'next/navigation';
import { requireProfile } from '@/lib/server/auth';
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';
import { SuperAdminNavbar } from '@/components/navbar';

/**
 * Map an auth failure to a redirect that cannot loop: wrong-role users go to
 * their own area; orphaned/inactive/unauthenticated users go to /login.
 */
async function redirectForAuthError(err: unknown): Promise<never> {
  const message = err instanceof Error ? err.message : '';
  if (message === 'FORBIDDEN') {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (user) {
      const { data: profile } = await createAdminClient()
        .from('profiles')
        .select('role, company_id')
        .eq('id', user.id)
        .maybeSingle();
      if (profile?.role === 'company_admin' && profile.company_id) redirect('/dashboard');
      if (profile?.role === 'employee' && profile.company_id) redirect('/employee');
    }
  }
  if (message === 'USER_INACTIVE') {
    const supabase = await createClient();
    await supabase.auth.signOut().catch(() => undefined);
  }
  redirect('/login');
}

export default async function SuperAdminLayout({ children }: { children: React.ReactNode }) {
  try {
    // getUser-verified identity + super_admin role + active user.
    await requireProfile(['super_admin'], { requireActiveCompany: false });
  } catch (err) {
    return redirectForAuthError(err);
  }

  return (
    <div className="min-h-screen w-full bg-gradient-to-br from-orange-50 via-white to-amber-50 dark:from-zinc-950 dark:via-zinc-900 dark:to-zinc-950 flex flex-col overflow-x-hidden">
      <SuperAdminNavbar />
      <main className="flex-1 w-full mx-auto px-4 sm:px-6 lg:px-8 py-6">{children}</main>
    </div>
  );
}
