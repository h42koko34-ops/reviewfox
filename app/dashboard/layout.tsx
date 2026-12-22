// File: app/dashboard/layout.tsx
import { redirect } from 'next/navigation';
import { requireProfile } from '@/lib/server/auth';
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';
import { ensureAlertsGenerated, unreadNotificationCount } from '@/lib/server/alerts';
import { DashboardNavbar } from '@/components/dashboard/dashboard-navbar';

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
      if (profile?.role === 'employee' && profile.company_id) redirect('/employee');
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

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  let ctx: Awaited<ReturnType<typeof requireProfile>>;
  try {
    // getUser-verified identity, role, and active user; company status is
    // checked below so suspended admins land on /suspended, not /login.
    ctx = await requireProfile(['company_admin'], { requireActiveCompany: false });
  } catch (err) {
    return redirectForAuthError(err);
  }

  if (!ctx.company || ctx.company.status !== 'active') {
    redirect('/suspended');
  }

  await ensureAlertsGenerated(ctx.adminClient, ctx.company.id);
  const unread = await unreadNotificationCount(ctx.adminClient, ctx.profile.id);

  return (
    <div className="min-h-screen bg-transparent text-zinc-900 dark:text-white">
      <DashboardNavbar companyName={ctx.company.name ?? ''} initialUnread={unread} />
      <main className="relative z-10">{children}</main>
    </div>
  );
}
