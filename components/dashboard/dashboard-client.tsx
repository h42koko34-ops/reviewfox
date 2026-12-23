// File: components/dashboard/dashboard-client.tsx
'use client';

import { useEffect, useState } from 'react';
import { Building2 } from 'lucide-react';
import { toast } from 'sonner';
import { useLanguage } from '@/lib/i18n/language-context';
import type { Company, Profile } from '@/lib/types/database';
import type { ClaimWithEmployee, ManagerQueueCounts, ManagerQueueItem, ManagerQueueMetrics, OwnerRoiDashboard } from '@/lib/types/dashboard';
import type { RoiPreset } from '@/lib/owner/roi';
import { OverviewStats } from '@/components/dashboard/overview-stats';
import { FeatureShowcase } from '@/components/dashboard/feature-showcase';
import { EmployeesPanel } from '@/components/dashboard/employees-panel';
import { ClaimsPanel } from '@/components/dashboard/claims-panel';
import { ManagerReviewQueuePanel } from '@/components/dashboard/manager-review-queue-panel';
import { OwnerRoiPanel } from '@/components/dashboard/owner-roi-panel';
import { ProfileSettingsModal } from '@/components/account/profile-settings-modal';
import { OnboardingPanel } from '@/components/dashboard/onboarding-panel';
import { ReviewRepliesPanel } from '@/components/dashboard/review-replies-panel';
import { ExpansionsPanel } from '@/components/dashboard/expansions-panel';
import { HelpSupportPanel } from '@/components/dashboard/help-support-panel';
import { BillingPanel } from '@/components/dashboard/billing-panel';
import { usePlayMode } from '@/components/android/use-play-mode';
import { getExpansionsData, confirmInvoiceImport, submitSupportRequest, requestCompanyExport, requestCompanyDeletion } from '@/app/dashboard/expansions-actions';
import type { ReviewTopicInput } from '@/lib/expansions/review-topics';
import { googleErrorMessage, type OnboardingState } from '@/lib/onboarding/types';

// Safe company shape only: secret/token columns never reach the client.
export type CompanyWithGoogle = Company;

interface DashboardClientProps {
  company: CompanyWithGoogle;
  employees: Profile[];
  claims: ClaimWithEmployee[];
  claimCounts?: Record<string, number>;
  queueItems: ManagerQueueItem[];
  queueTotal: number;
  queueCounts?: ManagerQueueCounts;
  queueMetrics?: ManagerQueueMetrics;
  roiDashboard: OwnerRoiDashboard | null;
  roiPreset: RoiPreset;
  onboardingState: OnboardingState | null;
}

export function DashboardClient({ company, employees, claims, claimCounts, queueItems, queueTotal, queueCounts, queueMetrics, roiDashboard, roiPreset, onboardingState }: DashboardClientProps) {
  const { t, dir } = useLanguage();
  const playMode = usePlayMode();
  const isAr = dir === 'rtl';
  const [activeTab, setActiveTab] = useState<'queue' | 'replies' | 'employees' | 'claims' | 'expansions' | 'billing' | 'help'>((queueCounts?.actionable ?? queueTotal) > 0 ? 'queue' : 'employees');

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('google_connected') === 'true') {
        toast.success(
          isAr
            ? 'تم ربط حساب Google Business الخاص بشركتك بنجاح! 🎉'
            : 'Google Business account connected successfully! 🎉'
        );
        window.history.replaceState({}, '', '/dashboard');
      } else if (params.get('google_error')) {
        toast.error(googleErrorMessage(params.get('google_error'), isAr));
        window.history.replaceState({}, '', '/dashboard');
      }
    }
  }, [isAr]);

  const pendingCount = claimCounts?.pending ?? claims.filter((c) => c.status === 'pending').length;
  const needsReviewCount = claimCounts?.needs_review ?? claims.filter((c) => c.status === 'needs_review').length;
  const suspiciousCount = (claimCounts?.fraud_flagged ?? claims.filter((c) => c.status === 'fraud_flagged').length) + (queueCounts?.suspiciousUnlinked ?? 0);

  return (
    <div className="mx-auto max-w-7xl space-y-6 px-4 py-8 sm:px-6">
      {/* شريط عنوان الشركة وإعدادات حساب المدير */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-5 py-4 shadow-sm">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-orange-500/10 text-orange-500">
            <Building2 className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-extrabold text-zinc-900 dark:text-white">
              {company.name}
            </h1>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              {isAr ? 'لوحة تحكم وإدارة تقييمات الشركة' : 'Company Reviews Management Dashboard'}
            </p>
          </div>
        </div>

        <ProfileSettingsModal />
      </div>

      <OnboardingPanel company={company} initialState={onboardingState} />

      <OwnerRoiPanel
        company={company}
        initialDashboard={roiDashboard}
        initialPreset={roiPreset}
        onNavigate={(target) => {
          if (target === 'google') {
            document.getElementById('google-connect')?.scrollIntoView({ behavior: 'smooth' });
          } else {
            setActiveTab(target);
          }
        }}
      />

      <OverviewStats
        totalEmployees={company.current_employees_count}
        pendingClaims={pendingCount}
        needsReview={needsReviewCount}
        suspiciousReviews={suspiciousCount}
      />

      <FeatureShowcase features={company.enabled_features} />

      {/* شريط التبويبات الأفقي النظيف */}
      <div className="space-y-5">
        <div className="inline-grid w-full sm:w-auto grid-cols-4 sm:grid-cols-7 gap-1.5 rounded-xl bg-zinc-100 dark:bg-zinc-900 p-1.5 border border-zinc-200/70 dark:border-zinc-800">
          <button
            type="button"
            onClick={() => setActiveTab('queue')}
            className={`rounded-lg px-4 py-2 text-xs sm:text-sm font-bold transition ${
              activeTab === 'queue'
                ? 'bg-orange-500 text-white shadow-sm'
                : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800'
            }`}
          >
            {isAr ? 'قائمة القرارات' : 'Decision Queue'}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('replies')}
            className={`rounded-lg px-4 py-2 text-xs sm:text-sm font-bold transition ${
              activeTab === 'replies'
                ? 'bg-orange-500 text-white shadow-sm'
                : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800'
            }`}
          >
            {isAr ? 'يحتاج ردًا' : 'Needs Reply'}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('employees')}
            className={`rounded-lg px-4 py-2 text-xs sm:text-sm font-bold transition ${
              activeTab === 'employees'
                ? 'bg-orange-500 text-white shadow-sm'
                : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800'
            }`}
          >
            {t.dashboard.tabs.employees}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('claims')}
            className={`rounded-lg px-4 py-2 text-xs sm:text-sm font-bold transition ${
              activeTab === 'claims'
                ? 'bg-orange-500 text-white shadow-sm'
                : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800'
            }`}
          >
            {t.dashboard.tabs.claims}
          </button>
          <button type="button" onClick={() => setActiveTab('expansions')} className={`rounded-lg px-4 py-2 text-xs sm:text-sm font-bold transition ${activeTab === 'expansions' ? 'bg-orange-500 text-white shadow-sm' : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800'}`}>
            {isAr ? 'التوسعات' : 'Expansions'}
          </button>
          {!playMode && (
            <button type="button" onClick={() => setActiveTab('billing')} className={`rounded-lg px-4 py-2 text-xs sm:text-sm font-bold transition ${activeTab === 'billing' ? 'bg-orange-500 text-white shadow-sm' : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800'}`}>
              {isAr ? 'الفوترة' : 'Billing'}
            </button>
          )}
          <button type="button" onClick={() => setActiveTab('help')} className={`rounded-lg px-4 py-2 text-xs sm:text-sm font-bold transition ${activeTab === 'help' ? 'bg-orange-500 text-white shadow-sm' : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800'}`}>
            {isAr ? 'المساعدة' : 'Help'}
          </button>
        </div>

        <div>
          {activeTab === 'queue' && (
            <ManagerReviewQueuePanel
              company={company}
              employees={employees}
              initialItems={queueItems}
              initialTotal={queueTotal}
              initialCounts={queueCounts}
              initialMetrics={queueMetrics}
            />
          )}
          {activeTab === 'replies' && <ReviewRepliesPanel />}
          {activeTab === 'employees' && (
            <EmployeesPanel company={company} initialEmployees={employees} locations={roiDashboard?.locations ?? []} />
          )}
          {activeTab === 'claims' && (
            <ClaimsPanel company={company} initialClaims={claims} />
          )}
          {activeTab === 'expansions' && <ExpansionsTab isAr={isAr} />}
          {activeTab === 'billing' && !playMode && <BillingPanel isAr={isAr} />}
          {activeTab === 'help' && (
            <HelpSupportPanel context="dashboard" onSubmitSupport={async (input) => {
              const r = await submitSupportRequest({ category: input.category, context: input.context ?? 'dashboard', message: input.message });
              if (!r.success) throw new Error(r.error ?? 'FAILED');
              return { success: true };
            }} />
          )}
        </div>
      </div>
    </div>
  );
}

function ExpansionsTab({ isAr }: { isAr: boolean }) {
  const [reviews, setReviews] = useState<ReviewTopicInput[]>([]);
  const [keys, setKeys] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    getExpansionsData().then((r) => {
      if (r.success) { setReviews(r.reviews ?? []); setKeys(r.existingIdempotencyKeys ?? []); }
      setLoaded(true);
    }).catch(() => setLoaded(true));
  }, []);
  if (!loaded) return <p className="text-sm text-zinc-500">{isAr ? 'جاري التحميل…' : 'Loading…'}</p>;
  return (
    <div className="space-y-6">
      <ExpansionsPanel reviews={reviews} existingIdempotencyKeys={keys} onConfirm={async (payload) => {
        const r = await confirmInvoiceImport(payload);
        if (!r.success) throw new Error(r.error ?? 'FAILED');
        toast.success(isAr ? `تم استيراد ${r.inserted ?? 0} فاتورة` : `Imported ${r.inserted ?? 0} invoices`);
        const fresh = await getExpansionsData();
        if (fresh.success) setKeys(fresh.existingIdempotencyKeys ?? []);
      }} />
      <div className="flex flex-wrap gap-3">
        <button type="button" className="min-h-11 rounded-lg border px-4 text-sm font-bold" onClick={async () => {
          const r = await requestCompanyExport();
          if (r.success && r.json) {
            const url = URL.createObjectURL(new Blob([r.json], { type: 'application/json' }));
            const a = document.createElement('a'); a.href = url; a.download = 'reviewfox-company-export.json'; a.click();
            URL.revokeObjectURL(url);
          } else toast.error(r.error ?? 'FAILED');
        }}>{isAr ? 'تصدير بيانات الشركة' : 'Export company data'}</button>
        <button type="button" className="min-h-11 rounded-lg border border-red-300 px-4 text-sm font-bold text-red-600" onClick={async () => {
          if (!window.confirm(isAr ? 'طلب إغلاق/حذف يحتاج اعتمادًا يدويًا وفترة تراجع. متابعة؟' : 'Deletion requires manual approval and cooling-off. Continue?')) return;
          const r = await requestCompanyDeletion('owner request from dashboard');
          if (r.success) toast.success(isAr ? 'تم تسجيل الطلب للاعتماد اليدوي' : 'Request recorded for manual approval');
          else toast.error(r.error ?? 'FAILED');
        }}>{isAr ? 'طلب إغلاق/حذف' : 'Request closure/deletion'}</button>
      </div>
    </div>
  );
}
