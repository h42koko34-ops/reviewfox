// File: lib/expansions/perf-budget.ts
// Measurable performance budgets (item 9). Budgets are deliberately plain
// numbers a staging measurement (Lighthouse / build output) can be checked
// against in CI or a PR description; this module only compares, it does not
// measure. Recorded measurements live in docs/performance-accessibility.md.

export interface PerfBudget {
  /** First-load JS for the route, KB (gzip-agnostic: use the same measure each time). */
  jsKb: number;
  cssKb: number;
  /** Largest Contentful Paint budget, ms (mid-tier Android, 4G throttling). */
  lcpMs: number;
  /** Total Blocking Time budget, ms. */
  tbtMs: number;
  /** Cumulative Layout Shift budget (unitless). */
  cls: number;
}

export const PERF_BUDGETS: Record<string, PerfBudget> = {
  // Public landing / login: first impression, tightest budget.
  public: { jsKb: 350, cssKb: 80, lcpMs: 2500, tbtMs: 300, cls: 0.1 },
  // Employee claim flow: used on phones at the counter.
  employee: { jsKb: 400, cssKb: 80, lcpMs: 3000, tbtMs: 350, cls: 0.1 },
  // Authenticated dashboards: heavier charts/tables tolerated, still bounded.
  dashboard: { jsKb: 600, cssKb: 100, lcpMs: 3500, tbtMs: 500, cls: 0.1 },
};

export interface PerfMeasurement {
  route: string;
  /** Key into PERF_BUDGETS; unknown groups fall back to `dashboard`. */
  group: string;
  jsKb?: number;
  cssKb?: number;
  lcpMs?: number;
  tbtMs?: number;
  cls?: number;
}

export interface PerfViolation {
  route: string;
  metric: keyof PerfBudget;
  actual: number;
  budget: number;
  overBy: number;
}

export interface PerfCheckResult {
  pass: boolean;
  checked: number;
  violations: PerfViolation[];
}

const METRICS: Array<keyof PerfBudget> = ['jsKb', 'cssKb', 'lcpMs', 'tbtMs', 'cls'];

/**
 * Compare measurements against budgets. Missing metrics are skipped (not
 * treated as zero), so a build-output-only check (js/css) and a Lighthouse
 * check (lcp/tbt/cls) can both use this. Non-finite/negative values are
 * violations of their metric rather than silently passing.
 */
export function checkPerfBudgets(
  measurements: PerfMeasurement[],
  budgets: Record<string, PerfBudget> = PERF_BUDGETS,
): PerfCheckResult {
  const violations: PerfViolation[] = [];
  let checked = 0;
  for (const m of measurements) {
    const budget = budgets[m.group] ?? budgets['dashboard'];
    if (!budget) continue;
    for (const metric of METRICS) {
      const actual = m[metric];
      if (actual === undefined) continue;
      checked += 1;
      const limit = budget[metric];
      if (!Number.isFinite(actual) || actual < 0 || actual > limit) {
        violations.push({
          route: m.route,
          metric,
          actual,
          budget: limit,
          overBy: Number.isFinite(actual) ? Math.round((actual - limit) * 1000) / 1000 : Number.POSITIVE_INFINITY,
        });
      }
    }
  }
  return { pass: violations.length === 0, checked, violations };
}
