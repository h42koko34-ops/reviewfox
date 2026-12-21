import type { AdminPermissions, EnabledFeatures } from '@/lib/types/database';

export const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
export const isEmail = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());
export const cleanStr = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim().length > 0 && v.trim().length <= max ? v.trim() : null;
export const optStr = (v: unknown, max: number): string | null | undefined =>
  v === null || v === undefined || v === '' ? null : cleanStr(v, max) ?? undefined;
export const isValidPassword = (v: unknown): v is string =>
  typeof v === 'string' && v.length >= 10 && v.length <= 128;
export const intInRange = (v: unknown, min: number, max: number): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null;
export const numInRange = (v: unknown, min: number, max: number): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null;

export function cleanPhone(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  let d = v.replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('01')) d = '20' + d.slice(1);
  else if (d.length === 10 && d.startsWith('05')) d = '966' + d.slice(1);
  return d.length >= 10 && d.length <= 15 ? d : null;
}

export function cleanGoogleUrl(v: unknown): string | null | undefined {
  const s = optStr(v, 500);
  if (s === null || s === undefined) return s;
  try {
    const u = new URL(s);
    const okHost = /(^|\.)google\.[a-z.]+$/.test(u.hostname) || u.hostname === 'g.page' || u.hostname === 'maps.app.goo.gl';
    return u.protocol === 'https:' && okHost ? u.toString() : undefined;
  } catch { return undefined; }
}

export function cleanAvatarUrl(v: unknown): string | null | undefined {
  const s = optStr(v, 1000);
  if (s === null || s === undefined) return s;
  try { const u = new URL(s); return u.protocol === 'https:' ? u.toString() : undefined; }
  catch { return undefined; }
}

const FEATURE_KEYS: (keyof EnabledFeatures)[] = ['quick_tags','voice_notes','promo_codes','ocr_scanner','qr_gateway','whatsapp_link','keyword_hooks'];
const PERMISSION_KEYS: (keyof AdminPermissions)[] = ['can_add_employees','can_export_excel','can_approve_needs_review','can_edit_reward_amount','can_view_ai_reasoning','can_view_financials','can_manage_replies'];

/** Strict parse: unknown keys or non-booleans reject; missing keys default to false (restrictive). */
export function parseFeatures(v: unknown): EnabledFeatures | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const obj = v as Record<string, unknown>;
  if (Object.keys(obj).some((k) => !FEATURE_KEYS.includes(k as keyof EnabledFeatures))) return null;
  const out = {} as EnabledFeatures;
  for (const k of FEATURE_KEYS) {
    if (obj[k] !== undefined && typeof obj[k] !== 'boolean') return null;
    out[k] = obj[k] === true;
  }
  return out;
}
export function parsePermissions(v: unknown): AdminPermissions | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const obj = v as Record<string, unknown>;
  if (Object.keys(obj).some((k) => !PERMISSION_KEYS.includes(k as keyof AdminPermissions))) return null;
  const out = {} as AdminPermissions;
  for (const k of PERMISSION_KEYS) {
    if (obj[k] !== undefined && typeof obj[k] !== 'boolean') return null;
    out[k] = (k === 'can_view_financials' || k === 'can_manage_replies') && obj[k] === undefined ? true : obj[k] === true;
  }
  return out;
}

/** Neutralise spreadsheet formula injection in exported cells. */
export const excelSafe = (v: string): string => (/^[=+\-@\t\r]/.test(v) ? "'" + v : v);

export function isValidTimezone(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 60) return false;
  try { Intl.DateTimeFormat('en', { timeZone: v }); return true; } catch { return false; }
}
