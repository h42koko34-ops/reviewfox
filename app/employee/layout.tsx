// File: app/employee/layout.tsx
import { redirect } from 'next/navigation';
import { requireProfile } from '@/lib/server/auth';
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';
import { ensureAlertsGenerated, unreadNotificationCount } from '@/lib/server/alerts';
import { EmployeeTopbar } from '@/components/employee/employee-topbar';
import { EmployeeBottomNav } from '@/components/employee/employee-bottom-nav';

/**
 * Map an auth failure to a redirect that cannot loop: wrong-role users go to
 * their own area, orphaned/inactive/unauthenticated users go to /login, and a
 * suspended company goes to /suspended.
 */
async function redirectForAuthError(err: unknown): Promise<never> {
  const message = err instanceof Error ? err.message : '';
  if (message === 'COMPANY_SUSPENDED') redirect('/suspended');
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
      if (profile?.role === 'super_admin') redirect('/super-admin');
      if (profile?.role === 'company_admin' && profile.company_id) redirect('/dashboard');
      // Orphaned profile (no company / unknown role): /login, never bounce
      // between role areas.
    }
  }
  if (message === 'USER_INACTIVE') {
    const supabase = await createClient();
    await supabase.auth.signOut().catch(() => undefined);
  }
  redirect('/login');
}

export default async function EmployeeLayout({ children }: { children: React.ReactNode }) {
  let ctx: Awaited<ReturnType<typeof requireProfile>>;
  try {
    // getUser-verified identity, role, and active user (a deactivated
    // employee is signed out to /login); company status checked below.
    ctx = await requireProfile(['employee'], { requireActiveCompany: false });
  } catch (err) {
    return redirectForAuthError(err);
  }

  if (!ctx.company || ctx.company.status !== 'active') {
    redirect('/suspended');
  }

  await ensureAlertsGenerated(ctx.adminClient, ctx.company.id);
  const unread = await unreadNotificationCount(ctx.adminClient, ctx.profile.id);

  return (
    <div className="min-h-screen bg-transparent text-zinc-900 dark:text-white transition-colors pb-24">
      <EmployeeTopbar fullName={ctx.profile.full_name ?? ''} points={ctx.profile.points} initialUnread={unread} />
      <main className="relative z-10 mx-auto max-w-md px-4 py-6">{children}</main>
      <EmployeeBottomNav />
    </div>
  );
}
