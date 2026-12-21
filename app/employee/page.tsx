// File: app/employee/page.tsx
'use client';

import { useEffect, useState } from 'react';
import { Sparkles } from 'lucide-react';
import type { EnabledFeatures, PreClaim } from '@/lib/types/database';
import { getEmployeeBundle } from './actions';
import { NewClaimForm } from '@/components/employee/new-claim-form';
import { DailyLimitBanner } from '@/components/employee/daily-limit-banner';
import { ProfileSettingsModal } from '@/components/account/profile-settings-modal';
import { EmployeeGoalCard } from '@/components/employee/goal-card';

const CACHE_KEY = 'rf_employee_bundle_cache';

export default function EmployeeNewClaimPage() {
  const [data, setData] = useState<{
    enabledFeatures: EnabledFeatures;
    maxDailyClaims: number;
    todayClaimsCount: number;
    timezone?: string;
    googleReviewUrl?: string | null;
  } | null>(() => {
    // قراءة الكاش فوراً في نفس اللحظة لمنع ظهور أي شاشة انتظار عند التنقل
    if (typeof window !== 'undefined') {
      try {
        const cached = sessionStorage.getItem(CACHE_KEY);
        if (cached) return JSON.parse(cached);
      } catch {
        // ignore cache error
      }
    }
    return null;
  });

  const [isLoading, setIsLoading] = useState(() => !data);

  useEffect(() => {
    let active = true;
    getEmployeeBundle().then((result) => {
      if (!active) return;
      if (result.success && result.enabledFeatures) {
        const freshData = {
          enabledFeatures: result.enabledFeatures,
          maxDailyClaims: result.maxDailyClaims ?? 5,
          todayClaimsCount: result.todayClaimsCount ?? 0,
          timezone: result.timezone,
          googleReviewUrl: result.googleReviewUrl,
        };
        setData(freshData);
        try {
          sessionStorage.setItem(CACHE_KEY, JSON.stringify(freshData));
        } catch {
          // ignore storage quota errors
        }
      }
      setIsLoading(false);
    });
    return () => {
      active = false;
    };
  }, []);

  if (isLoading || !data) {
    return (
      <div className="space-y-4" aria-busy="true" aria-label="Loading">
        <div className="h-14 animate-pulse rounded-2xl bg-zinc-200 dark:bg-zinc-800" />
        <div className="h-56 animate-pulse rounded-2xl bg-zinc-200 dark:bg-zinc-800" />
      </div>
    );
  }

  const remaining = Math.max(data.maxDailyClaims - data.todayClaimsCount, 0);

  return (
    <div className="space-y-4">
      {/* شريط علوي للوصول السريع لإعدادات حساب الفني */}
      <div className="flex items-center justify-between rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-4 py-3 shadow-sm">
        <div className="flex items-center gap-2 text-xs sm:text-sm font-bold text-zinc-800 dark:text-zinc-200">
          <Sparkles className="h-4 w-4 text-orange-500 shrink-0" />
          <span>بوابة الفني الذكية</span>
        </div>
        <ProfileSettingsModal />
      </div>

      <EmployeeGoalCard />

      <DailyLimitBanner used={data.todayClaimsCount} max={data.maxDailyClaims} />

      <NewClaimForm
        enabledFeatures={data.enabledFeatures}
        remaining={remaining}
        timezone={data.timezone}
        googleReviewUrl={data.googleReviewUrl}
        onSubmitted={(claim: PreClaim) => {
          setData((prev) => {
            if (!prev) return prev;
            const updated = { ...prev, todayClaimsCount: prev.todayClaimsCount + 1 };
            try {
              sessionStorage.setItem(CACHE_KEY, JSON.stringify(updated));
            } catch {
              // ignore
            }
            return updated;
          });
          void claim;
        }}
      />
    </div>
  );
}