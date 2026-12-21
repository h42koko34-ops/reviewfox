// File: components/super-admin/overview-bento.tsx
'use client';

import { motion } from 'framer-motion';
import { Building2, CheckCircle2, ShieldAlert } from 'lucide-react';
import { useLanguage } from '@/lib/i18n/language-context';
import type { OwnerRoiPlatform } from '@/lib/types/dashboard';
import { formatMoney } from '@/lib/owner/roi';

interface OverviewStats {
  activeCompanies: number;
  reviewsMatched: number;
  fraudBlocked: number;
}

export function OverviewBento({ stats, platform }: { stats: OverviewStats; platform?: OwnerRoiPlatform | null }) {
  const { t, dir } = useLanguage();
  const isAr = dir === 'rtl';
  const locale = isAr ? 'ar-EG' : 'en-US';

  const cards = [
    {
      label: t.overview.activeCompanies,
      value: stats.activeCompanies,
      icon: Building2,
      color: 'from-orange-500 to-amber-500',
    },
    {
      label: t.overview.reviewsMatched,
      value: stats.reviewsMatched,
      icon: CheckCircle2,
      color: 'from-emerald-500 to-teal-500',
    },
    {
      label: t.overview.fraudBlocked,
      value: stats.fraudBlocked,
      icon: ShieldAlert,
      color: 'from-rose-500 to-red-600',
    },
  ];

  return (
    <div className="w-full space-y-4">
      <h2 className="text-xl sm:text-2xl font-extrabold text-zinc-900 dark:text-white">
        {t.overview.sectionTitle}
      </h2>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 w-full">
        {cards.map((card, i) => (
          <motion.div
            key={card.label}
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4, delay: i * 0.08 }}
            className="relative overflow-hidden rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 shadow-sm w-full"
          >
            <div
              className={`absolute -right-6 -top-6 h-24 w-24 rounded-full bg-gradient-to-br ${card.color} opacity-20 blur-2xl pointer-events-none`}
            />
            <div
              className={`mb-4 flex h-11 w-11 items-center justify-center rounded-xl bg-gradient-to-br ${card.color} text-white shadow-md`}
            >
              <card.icon className="h-5 w-5" />
            </div>
            <p className="text-sm font-medium text-zinc-500 dark:text-zinc-400 truncate">
              {card.label}
            </p>
            <p className="mt-1 text-2xl sm:text-3xl font-extrabold text-zinc-900 dark:text-white">
              {card.value.toLocaleString()}
            </p>
          </motion.div>
        ))}
      </div>
      {platform && (
        <div className="rounded-2xl border border-zinc-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
          <h3 className="font-extrabold text-zinc-900 dark:text-white">
            {isAr ? 'مجاميع المنصة في الفترة' : 'Platform totals for the period'}
          </h3>
          <dl className="mt-4 grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
            {[
              [isAr ? 'مطالبات منشأة' : 'Claims created', platform.claimsCreated],
              [isAr ? 'مطالبات مطابقة' : 'Matched claims', platform.matchedClaims],
              [isAr ? 'تقييمات مؤكدة مرتبطة' : 'Confirmed linked reviews', platform.confirmedReviews],
              [isAr ? 'احتيال' : 'Fraud', platform.fraudClaims],
              [isAr ? 'مشبوهة مفتوحة' : 'Open suspicious', platform.suspiciousOpen],
              [isAr ? 'شركات موقوفة' : 'Suspended companies', platform.suspendedCompanies],
            ].map(([label, value]) => (
              <div key={String(label)} className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-950/50">
                <dt className="text-xs text-zinc-500">{label}</dt>
                <dd className="mt-1 font-extrabold">{Number(value).toLocaleString(locale)}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-4 flex flex-wrap gap-2 text-sm">
            {platform.rewardsByCurrency.map((row) => (
              <span key={row.currencyCode} className="rounded-full bg-orange-500/10 px-3 py-1 font-bold text-orange-700 dark:text-orange-300">
                {row.currencyCode}: {formatMoney(row.rewards, row.currencyCode === 'UNSET' ? null : row.currencyCode, locale)}
                {' · '}{row.matchedClaims.toLocaleString(locale)} {isAr ? 'مطابقة' : 'matched'}
              </span>
            ))}
          </div>
          {platform.inactiveCompanies.length > 0 && (
            <p className="mt-4 text-sm text-amber-700 dark:text-amber-300">
              {isAr ? 'شركات خاملة 30 يومًا:' : 'Companies inactive for 30 days:'}{' '}
              {platform.inactiveCompanies.map((c) => c.name).join('، ')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}