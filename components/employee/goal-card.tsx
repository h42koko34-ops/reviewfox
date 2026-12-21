'use client';

import { useEffect, useState } from 'react';
import { Target, Trophy } from 'lucide-react';
import { useLanguage } from '@/lib/i18n/language-context';
import { ACHIEVEMENT_LABELS, type goalProgress } from '@/lib/alerts/alerts';
import { getEmployeeGoal } from '@/app/alerts/actions';

export function EmployeeGoalCard() {
  const { language } = useLanguage();
  const ar = language === 'ar';
  const [progress, setProgress] = useState<ReturnType<typeof goalProgress> | null>(null);
  const [achievements, setAchievements] = useState<string[]>([]);

  useEffect(() => {
    let active = true;
    getEmployeeGoal().then((result) => {
      if (!active || !result.success) return;
      setProgress(result.progress ?? null);
      setAchievements(result.achievements ?? []);
    });
    return () => { active = false; };
  }, []);

  if (!progress) return null;
  return (
    <section className="rounded-2xl border border-orange-500/30 bg-orange-500/5 px-4 py-3 shadow-sm"
      aria-label={ar ? 'هدف الأسبوع' : 'Weekly goal'}>
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-2 text-sm font-bold text-zinc-800 dark:text-zinc-100">
          <Target className="h-4 w-4 text-orange-500" />
          {ar ? 'هدف الأسبوع' : 'Weekly goal'}
        </p>
        <p className="text-xs font-semibold text-orange-600 dark:text-orange-400">
          {progress.matched} / {progress.goal}
          {progress.reached
            ? (ar ? ' · حققته 🏆' : ' · reached 🏆')
            : (ar ? ` · باقي ${progress.remaining}` : ` · ${progress.remaining} to go`)}
        </p>
      </div>
      <div className="mt-2 h-2 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800"
        role="progressbar" aria-valuenow={progress.percent} aria-valuemin={0} aria-valuemax={100}>
        <div className="h-full rounded-full bg-gradient-to-r from-orange-500 to-amber-400 transition-all"
          style={{ width: `${progress.percent}%` }} />
      </div>
      {achievements.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {achievements.map((code) => (
            <span key={code}
              className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
              <Trophy className="h-3 w-3" />
              {ACHIEVEMENT_LABELS[code]?.[language] ?? code}
            </span>
          ))}
        </div>
      )}
    </section>
  );
}
