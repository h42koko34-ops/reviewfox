export type RoiPreset = 'today' | '7d' | '30d' | 'this_month' | 'last_month' | 'custom';

export interface RoiPeriod {
  preset: RoiPreset;
  from: Date;
  to: Date;
  previousFrom: Date;
  previousTo: Date;
  label: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const ROI_PRESETS: RoiPreset[] = ['today', '7d', '30d', 'this_month', 'last_month', 'custom'];
export const CURRENCY_CODES = ['EGP', 'SAR', 'AED', 'KWD', 'QAR', 'USD', 'EUR'] as const;

function zonedParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: get('year'), month: get('month'), day: get('day') };
}

function timeZoneOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** UTC instant of local midnight for a calendar date in `timeZone`. */
export function zonedMidnightUtc(year: number, month: number, day: number, timeZone: string): Date {
  const guess = Date.UTC(year, month - 1, day);
  let start = guess - timeZoneOffsetMs(new Date(guess), timeZone);
  start = guess - timeZoneOffsetMs(new Date(start), timeZone);
  return new Date(start);
}

function addCalendarDays(year: number, month: number, day: number, days: number) {
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function parseCalendarDate(value: unknown): { year: number; month: number; day: number } | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]); const month = Number(match[2]); const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return { year, month, day };
}

const isoDate = (p: { year: number; month: number; day: number }) =>
  `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;

/**
 * Resolve a dashboard period in the company timezone. Bounds are half-open
 * [from,to); the comparison period is the immediately preceding equal span.
 * Custom end dates are inclusive in the UI and converted to next midnight.
 */
export function resolveRoiPeriod(input: {
  preset?: unknown;
  from?: unknown;
  to?: unknown;
  timeZone: string;
  now?: Date;
}): RoiPeriod {
  const preset = ROI_PRESETS.includes(input.preset as RoiPreset) ? (input.preset as RoiPreset) : '30d';
  const today = zonedParts(input.now ?? new Date(), input.timeZone);
  let startParts = today;
  let endParts = addCalendarDays(today.year, today.month, today.day, 1);

  if (preset === '7d') startParts = addCalendarDays(today.year, today.month, today.day, -6);
  if (preset === '30d') startParts = addCalendarDays(today.year, today.month, today.day, -29);
  if (preset === 'this_month') startParts = { year: today.year, month: today.month, day: 1 };
  if (preset === 'last_month') {
    const firstThis = { year: today.year, month: today.month, day: 1 };
    const prev = addCalendarDays(firstThis.year, firstThis.month, 1, -1);
    startParts = { year: prev.year, month: prev.month, day: 1 };
    endParts = firstThis;
  }
  if (preset === 'custom') {
    const customFrom = parseCalendarDate(input.from);
    const customTo = parseCalendarDate(input.to);
    if (customFrom && customTo) {
      startParts = customFrom;
      endParts = addCalendarDays(customTo.year, customTo.month, customTo.day, 1);
    }
  }

  let from = zonedMidnightUtc(startParts.year, startParts.month, startParts.day, input.timeZone);
  let to = zonedMidnightUtc(endParts.year, endParts.month, endParts.day, input.timeZone);
  if (to <= from || to.getTime() - from.getTime() > 366 * DAY_MS) {
    // Invalid custom range falls back to the safe default rather than an
    // unbounded aggregation.
    startParts = addCalendarDays(today.year, today.month, today.day, -29);
    endParts = addCalendarDays(today.year, today.month, today.day, 1);
    from = zonedMidnightUtc(startParts.year, startParts.month, startParts.day, input.timeZone);
    to = zonedMidnightUtc(endParts.year, endParts.month, endParts.day, input.timeZone);
  }
  const span = to.getTime() - from.getTime();
  return {
    preset,
    from,
    to,
    previousFrom: new Date(from.getTime() - span),
    previousTo: from,
    label: `${isoDate(startParts)}_${isoDate(addCalendarDays(endParts.year, endParts.month, endParts.day, -1))}`,
  };
}

export function deltaPercent(current: number | null | undefined, previous: number | null | undefined): number | null {
  if (current === null || current === undefined || previous === null || previous === undefined) return null;
  if (previous === 0) return current === 0 ? 0 : null;
  return Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10;
}

export function formatMoney(
  value: number | null | undefined,
  currencyCode: string | null | undefined,
  locale: string,
): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const amount = Number(value);
  if (currencyCode && /^[A-Z]{3}$/.test(currencyCode)) {
    try {
      return new Intl.NumberFormat(locale, {
        style: 'currency', currency: currencyCode, maximumFractionDigits: 2,
      }).format(amount);
    } catch { /* fall through to plain amount + code */ }
    return `${amount.toLocaleString(locale, { maximumFractionDigits: 2 })} ${currencyCode}`;
  }
  return amount.toLocaleString(locale, { maximumFractionDigits: 2 });
}

const FINANCIAL_KEYS = new Set(['rewards', 'totalReward', 'costPerMatched', 'rewardsPerConfirmedReview']);

/** Defence in depth: remove money fields before a payload reaches a manager
 * without can_view_financials, even if an RPC regression returned them. */
export function stripFinancials<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => stripFinancials(item)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = FINANCIAL_KEYS.has(key) ? null : stripFinancials(entry);
    }
    return out as T;
  }
  return value;
}

export function isCurrencyCode(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z]{3}$/.test(value);
}
