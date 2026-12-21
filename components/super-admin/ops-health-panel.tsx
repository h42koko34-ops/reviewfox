'use client';

// Internal ops health (item 5), Super Admin only. Aggregate counts and
// statuses only — the report type carries no secrets or customer content.
// Coordinator computes the report server-side via evaluateOpsHealth.
import {
  HEALTH_STATUS_LABELS_AR, type HealthStatus, type OpsHealthReport,
} from '@/lib/expansions/ops-health';

const STATUS_CLASSES: Record<HealthStatus, string> = {
  ok: 'bg-emerald-100 text-emerald-800',
  warn: 'bg-amber-100 text-amber-800',
  critical: 'bg-red-100 text-red-800',
};

export interface OpsHealthPanelProps {
  report: OpsHealthReport;
  onRefresh?: () => void;
}

export function OpsHealthPanel({ report, onRefresh }: OpsHealthPanelProps) {
  return (
    <section dir="rtl" className="space-y-4 text-right">
      <header className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">صحة التشغيل الداخلية</h2>
          <p className="text-sm text-muted-foreground">
            آخر فحص: {new Date(report.generatedAt).toLocaleString('ar-EG')}
            {' '}— أرقام مجمعة فقط، بلا أسرار أو محتوى عملاء.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className={`rounded-full px-3 py-1 text-sm font-medium ${STATUS_CLASSES[report.status]}`}>
            {HEALTH_STATUS_LABELS_AR[report.status]}
          </span>
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              className="rounded-md border px-3 py-1 text-sm"
            >
              تحديث
            </button>
          )}
        </div>
      </header>

      <div className="grid gap-3 md:grid-cols-2">
        {report.checks.map((check) => (
          <article key={check.key} className="space-y-1 rounded-md border p-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{check.titleAr}</h3>
              <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_CLASSES[check.status]}`}>
                {HEALTH_STATUS_LABELS_AR[check.status]}
              </span>
            </div>
            <p className="text-sm leading-6">{check.reasonAr}</p>
            {check.status !== 'ok' && (
              <p className="text-sm leading-6 text-muted-foreground">
                الإجراء: {check.actionAr}
              </p>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
