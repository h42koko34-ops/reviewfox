import { redirect } from 'next/navigation';
import { getDashboardBundle, getManagerReviewQueue, getOwnerRoiDashboard } from './actions';
import { getOnboardingState } from './onboarding-actions';
import { DashboardClient, type CompanyWithGoogle } from '@/components/dashboard/dashboard-client';
import type { RoiPreset } from '@/lib/owner/roi';

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  const roiPreset = (typeof params.roi === 'string' ? params.roi : '30d') as RoiPreset;
  const [result, queue, roi, onboarding] = await Promise.all([
    getDashboardBundle(),
    getManagerReviewQueue({ status: 'actionable', limit: 20, offset: 0 }),
    getOwnerRoiDashboard({
      preset: roiPreset,
      from: typeof params.from === 'string' ? params.from : null,
      to: typeof params.to === 'string' ? params.to : null,
    }),
    getOnboardingState(),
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
      roiDashboard={roi.dashboard ?? null}
      roiPreset={roi.preset ?? '30d'}
      onboardingState={onboarding.state ?? null}
    />
  );
}
