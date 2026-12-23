// File: app/super-admin/page.tsx
import { SAFE_COMPANY_COLUMNS, requireProfile } from '@/lib/server/auth';
import { OverviewBento } from '@/components/super-admin/overview-bento';
import { CompanyControlPanel } from '@/components/super-admin/company-control-panel';
import type { Company } from '@/lib/types/database';
import { getOwnerRoiPlatform } from './actions';
import { loadGrowthPanel } from '@/lib/server/growth';
import { GrowthPanel } from '@/components/super-admin/growth-panel';
import { OpsHealthPanel } from '@/components/super-admin/ops-health-panel';
import { getOpsHealth } from '@/app/dashboard/expansions-actions';
import { BillingPanel } from '@/components/super-admin/billing-panel';
import { loadBillingAdmin } from '@/lib/server/billing';
import { isPlayRequest } from '@/lib/server/play-mode';

const PAGE_SIZE = 1000;

export default async function SuperAdminPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  // Verified super_admin (the layout also enforces this; the page never
  // trusts RLS alone for the admin client below).
  const { adminClient } = await requireProfile(['super_admin'], {
    requireActiveCompany: false,
  });

  const opsHealth = await getOpsHealth();
  const platformResult = await getOwnerRoiPlatform({
    preset: typeof params.roi === 'string' ? params.roi : '30d',
    from: typeof params.from === 'string' ? params.from : null,
    to: typeof params.to === 'string' ? params.to : null,
  });
  const [
    { count: activeCompanies },
    { count: reviewsMatched },
    { count: fraudBlocked },
  ] = await Promise.all([
    adminClient
      .from('companies')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'active'),
    adminClient
      .from('pre_claims')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'matched'),
    adminClient
      .from('pre_claims')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'fraud_flagged'),
  ]);

  // Safe columns only — webhook/Google/WhatsApp secrets never reach the
  // browser. Fully paginated so the list is never silently truncated.
  const companies: Company[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await adminClient
      .from('companies')
      .select(SAFE_COMPANY_COLUMNS)
      .order('created_at', { ascending: false })
      .range(from, from + PAGE_SIZE - 1);
    if (error) {
      console.error('[ReviewFox] failed to load companies for super-admin', error);
      break;
    }
    const rows = (data ?? []) as Company[];
    if (rows.length) {
      const { data: tokenRows } = await adminClient
        .from('companies').select('id, google_refresh_token').in('id', rows.map((r) => r.id));
      const connected = new Set((tokenRows ?? []).filter((r: { google_refresh_token?: string | null }) => r.google_refresh_token).map((r: { id: string }) => r.id));
      rows.forEach((r) => { r.google_connected = connected.has(r.id); });
    }
    companies.push(...rows);
    if (!data || data.length < PAGE_SIZE) break;
  }

  // Growth funnel + demo requests; null before the growth migration lands,
  // so this page never breaks on a missing table.
  const growth = await loadGrowthPanel(adminClient);
  const playMode = await isPlayRequest(params);
  const billing = playMode ? null : await loadBillingAdmin(adminClient);

  return (
    <div className="w-full min-h-screen flex flex-col">
      <div className="flex-1 w-full max-w-7xl mx-auto space-y-8 px-4 py-8 sm:px-6 lg:px-8">
        {/* عنوان اللوحة */}
        <div className="flex flex-col gap-2">
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-zinc-900 dark:text-zinc-50">
            لوحة تحكم المشرف العام
          </h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            تحكم كامل في الميزات والصلاحيات والحصص والموظفين والشركات.
          </p>
        </div>

        {opsHealth.report && <OpsHealthPanel report={opsHealth.report} />}
        {/* الإحصائيات البينتو */}
        <div className="w-full">
          <OverviewBento
            stats={{
              activeCompanies: activeCompanies ?? 0,
              reviewsMatched: reviewsMatched ?? 0,
              fraudBlocked: fraudBlocked ?? 0,
            }}
            platform={platformResult.platform ?? null}
          />
        </div>

        {/* قمع النمو وطلبات العرض */}
        {growth && !playMode ? (
          <div className="w-full">
            <GrowthPanel
              funnel={growth.funnel}
              requests={growth.requests}
              companies={companies.map((c) => ({ id: c.id, name: c.name }))}
            />
          </div>
        ) : null}

        {billing ? (
          <div className="w-full">
            <BillingPanel initial={billing} />
          </div>
        ) : null}

        {/* لوحة التحكم بالشركات */}
        <div className="w-full">
          <CompanyControlPanel initialCompanies={companies} />
        </div>
      </div>
    </div>
  );
}
