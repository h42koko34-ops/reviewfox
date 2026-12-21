// Internal ops health (later-expansions item 5). Pure aggregation over
// counts/timestamps only: inputs carry no secrets and no customer content,
// and the report echoes only the aggregate numbers it was given.

export type HealthStatus = 'ok' | 'warn' | 'critical';

export interface OpsHealthInput {
  googleSync: {
    companiesTotal: number;
    ok: number;
    error: number;
    partial: number;
    neverSynced: number;
    /** Connected companies whose last sync is older than the stale window. */
    stale: number;
  };
  cron: {
    lastRunAt: string | null;
    lastStatus: 'ok' | 'error' | 'unknown';
    expectedIntervalMinutes: number;
  };
  pendingClaims: {
    total: number;
    under1d: number;
    d1to3: number;
    d3to7: number;
    over7d: number;
  };
  errors: {
    ocrErrors24h: number;
    ocrTotal24h: number;
    aiErrors24h: number;
    aiTotal24h: number;
  };
  cost: {
    estimatedMonthUsd: number;
    budgetMonthUsd: number | null;
  };
  support?: { open: number; oldestOpenHours: number | null };
}

export interface HealthCheck {
  key: 'google_sync' | 'cron' | 'pending_claims' | 'ocr_ai_errors' | 'cost' | 'support';
  status: HealthStatus;
  titleAr: string;
  reasonAr: string;
  actionAr: string;
  metrics: Record<string, number | string | null>;
}

export interface OpsHealthReport {
  status: HealthStatus;
  generatedAt: string;
  checks: HealthCheck[];
}

const RANK: Record<HealthStatus, number> = { ok: 0, warn: 1, critical: 2 };
const worst = (a: HealthStatus, b: HealthStatus): HealthStatus =>
  (RANK[a] >= RANK[b] ? a : b);

const pct = (part: number, whole: number) => (whole > 0 ? part / whole : 0);

export function evaluateOpsHealth(
  input: OpsHealthInput, now: Date = new Date(),
): OpsHealthReport {
  const checks: HealthCheck[] = [];

  // Google sync: any erroring company is visible; a large share is critical.
  {
    const g = input.googleSync;
    const badShare = pct(g.error, g.companiesTotal);
    const status: HealthStatus = g.error === 0 && g.stale === 0 && g.partial === 0
      ? 'ok'
      : (badShare >= 0.25 || g.error >= 5 ? 'critical' : 'warn');
    checks.push({
      key: 'google_sync', status, titleAr: 'مزامنة Google',
      reasonAr: status === 'ok'
        ? 'كل الشركات المتصلة تتزامن بنجاح.'
        : `${g.error} شركة بخطأ مزامنة، ${g.partial} جزئية، ${g.stale} لم تتزامن في الوقت المتوقع.`,
      actionAr: status === 'ok'
        ? 'لا إجراء.'
        : 'راجع حالة ربط Google للشركات المتأثرة من لوحة التحكم الداخلية، واطلب إعادة الربط عند انتهاء الصلاحية.',
      metrics: { ...g },
    });
  }

  // Cron: missing or overdue by >2 intervals is critical (silent failure).
  {
    const c = input.cron;
    const ageMin = c.lastRunAt
      ? (now.getTime() - new Date(c.lastRunAt).getTime()) / 60_000
      : null;
    let status: HealthStatus = 'ok';
    let reasonAr = 'آخر تشغيل مجدول تم في وقته.';
    if (ageMin === null || Number.isNaN(ageMin)) {
      status = 'critical';
      reasonAr = 'لا يوجد أي تشغيل مجدول مسجل.';
    } else if (ageMin > c.expectedIntervalMinutes * 2) {
      status = 'critical';
      reasonAr = `آخر تشغيل منذ ${Math.round(ageMin)} دقيقة، والمتوقع كل ${c.expectedIntervalMinutes} دقيقة.`;
    } else if (ageMin > c.expectedIntervalMinutes * 1.5 || c.lastStatus === 'error') {
      status = 'warn';
      reasonAr = c.lastStatus === 'error'
        ? 'آخر تشغيل مجدول انتهى بخطأ.'
        : `آخر تشغيل منذ ${Math.round(ageMin)} دقيقة.`;
    }
    checks.push({
      key: 'cron', status, titleAr: 'المهام المجدولة (Cron)', reasonAr,
      actionAr: status === 'ok' ? 'لا إجراء.' : 'تحقق من جدولة Vercel وسجلات الدالة، ثم شغّل المزامنة يدويًا عند الحاجة.',
      metrics: {
        lastRunAt: c.lastRunAt, lastStatus: c.lastStatus,
        ageMinutes: ageMin === null ? null : Math.round(ageMin),
        expectedIntervalMinutes: c.expectedIntervalMinutes,
      },
    });
  }

  // Pending claims age: old queues mean customers waiting on decisions.
  {
    const p = input.pendingClaims;
    const status: HealthStatus = p.over7d > 0 ? 'critical'
      : (p.d3to7 > 0 || p.d1to3 >= 20 ? 'warn' : 'ok');
    checks.push({
      key: 'pending_claims', status, titleAr: 'مطالبات معلقة',
      reasonAr: status === 'ok'
        ? `${p.total} مطالبة معلقة، كلها حديثة.`
        : `${p.over7d} مطالبة أقدم من 7 أيام، ${p.d3to7} بين 3 و7 أيام، من أصل ${p.total}.`,
      actionAr: status === 'ok' ? 'لا إجراء.' : 'نبّه مديري الشركات المتأثرة لمراجعة قائمة المراجعة؛ لا قرار تلقائي.',
      metrics: { ...p },
    });
  }

  // OCR/AI error rates over 24h.
  {
    const e = input.errors;
    const ocrRate = pct(e.ocrErrors24h, e.ocrTotal24h);
    const aiRate = pct(e.aiErrors24h, e.aiTotal24h);
    const maxRate = Math.max(ocrRate, aiRate);
    const status: HealthStatus = maxRate >= 0.25 ? 'critical'
      : (maxRate >= 0.1 ? 'warn' : 'ok');
    checks.push({
      key: 'ocr_ai_errors', status, titleAr: 'أخطاء OCR وAI',
      reasonAr: status === 'ok'
        ? 'معدلات الخطأ ضمن الطبيعي خلال 24 ساعة.'
        : `OCR: ${e.ocrErrors24h}/${e.ocrTotal24h}، AI: ${e.aiErrors24h}/${e.aiTotal24h} خلال 24 ساعة.`,
      actionAr: status === 'ok' ? 'لا إجراء.' : 'راجع حصص ومفاتيح مزودي OCR/AI وسجلات الأخطاء المجمعة.',
      metrics: {
        ...e,
        ocrErrorRatePct: Math.round(ocrRate * 100),
        aiErrorRatePct: Math.round(aiRate * 100),
      },
    });
  }

  // Estimated cost vs budget (estimate only; no billing data).
  {
    const { estimatedMonthUsd, budgetMonthUsd } = input.cost;
    let status: HealthStatus = 'ok';
    let reasonAr = `التكلفة التقديرية هذا الشهر $${estimatedMonthUsd.toFixed(2)}.`;
    if (budgetMonthUsd !== null && budgetMonthUsd > 0) {
      const share = estimatedMonthUsd / budgetMonthUsd;
      if (share >= 1) { status = 'critical'; reasonAr += ' تجاوزت الميزانية.'; }
      else if (share >= 0.8) { status = 'warn'; reasonAr += ' قاربت الميزانية.'; }
    }
    checks.push({
      key: 'cost', status, titleAr: 'التكلفة التقديرية', reasonAr,
      actionAr: status === 'ok' ? 'لا إجراء.' : 'راجع حدود الاستخدام اليومية/الشهرية للشركات الأعلى استهلاكًا.',
      metrics: { estimatedMonthUsd, budgetMonthUsd },
    });
  }

  if (input.support) {
    const s = input.support;
    const status: HealthStatus = (s.oldestOpenHours ?? 0) >= 72 ? 'critical'
      : ((s.oldestOpenHours ?? 0) >= 24 ? 'warn' : 'ok');
    checks.push({
      key: 'support', status, titleAr: 'طلبات الدعم',
      reasonAr: `${s.open} طلب دعم مفتوح${s.oldestOpenHours !== null ? `، أقدمها منذ ${Math.round(s.oldestOpenHours)} ساعة` : ''}.`,
      actionAr: status === 'ok' ? 'لا إجراء.' : 'راجع طلبات الدعم الداخلية الأقدم أولًا.',
      metrics: { open: s.open, oldestOpenHours: s.oldestOpenHours },
    });
  }

  return {
    status: checks.reduce<HealthStatus>((acc, c) => worst(acc, c.status), 'ok'),
    generatedAt: now.toISOString(),
    checks,
  };
}

export const HEALTH_STATUS_LABELS_AR: Record<HealthStatus, string> = {
  ok: 'سليم', warn: 'يحتاج متابعة', critical: 'حرج',
};
