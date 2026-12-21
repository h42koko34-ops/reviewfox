// File: app/dashboard/page.tsx
import { redirect } from 'next/navigation';
import { getDashboardBundle, getManagerReviewQueue } from './actions';
import { DashboardClient, type CompanyWithGoogle } from '@/components/dashboard/dashboard-client';

export default async function DashboardPage() {
  const [result, queue] = await Promise.all([
    getDashboardBundle(),
    getManagerReviewQueue({ status: 'actionable', limit: 20, offset: 0 }),
  ]);

  if (!result.success || !result.company || !result.employees || !result.claims) {
    redirect('/login');
  }

  return (
    <DashboardClient
      company={result.company as CompanyWithGoogle}
      employees={result.employees}
      claims={result.claims}
      claimCounts={result.claimCounts}
      queueItems={queue.items ?? []}
      queueTotal={queue.total ?? 0}
      queueCounts={queue.counts}
      queueMetrics={queue.metrics}
    />
  );
}
