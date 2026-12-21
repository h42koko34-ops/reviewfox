// Company data lifecycle (later-expansions item 4): owner export,
// deletion-request state machine, retention display. Pure logic.
//
// Safety contract:
// - Export contains ONE company only; foreign rows are dropped, counted.
// - Secrets (tokens, hashes, passwords, encrypted values) are stripped
//   recursively by key name and by value shape; phones masked by default.
// - Deletion is NEVER automatic and NEVER executed by this module. It only
//   models request -> manual approval by a DIFFERENT actor -> 7-day
//   cooling-off (cancellable) -> eligible for a separate manual step.

export const COOLING_OFF_DAYS = 7;

const SECRET_KEY = /(token|secret|password|passwd|hash|api[_-]?key|private|credential|authorization|cookie|session|refresh|access[_-]?key|service[_-]?role|anon[_-]?key|webhook|signature[_-]?key|encryption)/i;
const PHONE_KEY = /(phone|mobile|whatsapp|msisdn)/i;

export function maskPhone(value: string): string {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 7) return '***';
  return `${digits.slice(0, 3)}***${digits.slice(-2)}`;
}

function looksSecretValue(value: string): boolean {
  return value.startsWith('enc:v1:')
    || /^Bearer\s+\S+/i.test(value)
    || /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value) // JWT
    || /^(sk-|rfx_|ghp_|github_pat_)/.test(value);
}

/** Deep-copy a value with secret keys/values removed and phones masked. */
export function stripSecrets<T>(value: T, opts: { maskPhones?: boolean } = {}): T {
  const maskPhones = opts.maskPhones !== false;
  if (Array.isArray(value)) {
    return value.map((v) => stripSecrets(v, opts)) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY.test(key)) continue;
      if (typeof v === 'string' && looksSecretValue(v)) continue;
      if (maskPhones && PHONE_KEY.test(key) && typeof v === 'string' && v) {
        out[key] = maskPhone(v);
      } else {
        out[key] = stripSecrets(v, opts);
      }
    }
    return out as T;
  }
  return value;
}

export interface CompanyExport {
  format: 'reviewfox-company-export-v1';
  companyId: string;
  exportedAt: string;
  company: Record<string, unknown>;
  collections: Record<string, Record<string, unknown>[]>;
  manifest: {
    counts: Record<string, number>;
    droppedForeignRows: number;
    phonesMasked: boolean;
    secretsStripped: true;
  };
}

/**
 * Build a single-company export. Rows whose company_id differs from the
 * target are dropped (and counted in the manifest) rather than exported;
 * a company record for a different id is a hard error.
 */
export function buildCompanyExport(input: {
  companyId: string;
  company: Record<string, unknown>;
  collections: Record<string, readonly Record<string, unknown>[]>;
  maskPhones?: boolean;
  exportedAt?: Date;
}): CompanyExport {
  if (!input.companyId) throw new Error('COMPANY_ID_REQUIRED');
  if (input.company.id !== input.companyId) throw new Error('COMPANY_MISMATCH');
  const collections: Record<string, Record<string, unknown>[]> = {};
  const counts: Record<string, number> = {};
  let dropped = 0;
  for (const [name, rows] of Object.entries(input.collections)) {
    const kept = rows.filter((row) => {
      const cid = row.company_id;
      // Rows without company_id (e.g. the company itself) are only kept
      // when their own id matches; otherwise fail closed.
      const ok = cid === input.companyId
        || (cid === undefined && row.id === input.companyId);
      if (!ok) dropped += 1;
      return ok;
    });
    collections[name] = stripSecrets(kept, { maskPhones: input.maskPhones });
    counts[name] = kept.length;
  }
  return {
    format: 'reviewfox-company-export-v1',
    companyId: input.companyId,
    exportedAt: (input.exportedAt ?? new Date()).toISOString(),
    company: stripSecrets(input.company, { maskPhones: input.maskPhones }),
    collections,
    manifest: {
      counts,
      droppedForeignRows: dropped,
      phonesMasked: input.maskPhones !== false,
      secretsStripped: true,
    },
  };
}

// --- Deletion request state machine ---------------------------------------

export type DeletionStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'completed';

export interface DeletionRequest {
  id: string;
  companyId: string;
  requestedBy: string;
  status: DeletionStatus;
  reason?: string | null;
  requestedAt: string;
  decidedBy?: string | null;
  decidedAt?: string | null;
  coolingOffUntil?: string | null;
  cancelledBy?: string | null;
  cancelledAt?: string | null;
  completedAt?: string | null;
}

export type DeletionAction = 'approve' | 'reject' | 'cancel' | 'complete';

export function createDeletionRequest(input: {
  id: string; companyId: string; requestedBy: string;
  reason?: string | null; now?: Date;
}): DeletionRequest {
  if (!input.companyId || !input.requestedBy) throw new Error('INVALID_REQUEST');
  return {
    id: input.id,
    companyId: input.companyId,
    requestedBy: input.requestedBy,
    status: 'pending',
    reason: input.reason?.slice(0, 500) ?? null,
    requestedAt: (input.now ?? new Date()).toISOString(),
    decidedBy: null, decidedAt: null, coolingOffUntil: null,
    cancelledBy: null, cancelledAt: null, completedAt: null,
  };
}

/** True only after manual approval AND the full cooling-off has elapsed. */
export function canExecuteDeletion(req: DeletionRequest, now: Date = new Date()): boolean {
  return req.status === 'approved'
    && !!req.coolingOffUntil
    && now.getTime() >= new Date(req.coolingOffUntil).getTime();
}

export type TransitionResult =
  | { ok: true; request: DeletionRequest }
  | { ok: false; error: string };

/**
 * Pure transition; never deletes anything. 'complete' only records that a
 * separate, manually-run deletion finished, and is refused before
 * approval + cooling-off. Approval must come from a different actor than
 * the requester (four-eyes), so one compromised owner account cannot both
 * request and approve.
 */
export function transitionDeletion(
  req: DeletionRequest, action: DeletionAction, actorId: string, now: Date = new Date(),
): TransitionResult {
  if (!actorId) return { ok: false, error: 'ACTOR_REQUIRED' };
  const at = now.toISOString();
  switch (action) {
    case 'approve': {
      if (req.status !== 'pending') return { ok: false, error: 'NOT_PENDING' };
      if (actorId === req.requestedBy) return { ok: false, error: 'APPROVER_MUST_DIFFER' };
      const cooling = new Date(now.getTime() + COOLING_OFF_DAYS * 86_400_000);
      return {
        ok: true,
        request: {
          ...req, status: 'approved', decidedBy: actorId, decidedAt: at,
          coolingOffUntil: cooling.toISOString(),
        },
      };
    }
    case 'reject': {
      if (req.status !== 'pending') return { ok: false, error: 'NOT_PENDING' };
      if (actorId === req.requestedBy) return { ok: false, error: 'APPROVER_MUST_DIFFER' };
      return { ok: true, request: { ...req, status: 'rejected', decidedBy: actorId, decidedAt: at } };
    }
    case 'cancel': {
      // Cancellable while pending or during cooling-off; never after done.
      if (req.status !== 'pending' && req.status !== 'approved') {
        return { ok: false, error: 'NOT_CANCELLABLE' };
      }
      return {
        ok: true,
        request: { ...req, status: 'cancelled', cancelledBy: actorId, cancelledAt: at },
      };
    }
    case 'complete': {
      if (!canExecuteDeletion(req, now)) return { ok: false, error: 'COOLING_OFF_NOT_ELAPSED' };
      return { ok: true, request: { ...req, status: 'completed', completedAt: at } };
    }
    default:
      return { ok: false, error: 'UNKNOWN_ACTION' };
  }
}

// --- Retention display (no auto-delete, ever) ------------------------------

export interface RetentionDisplay {
  retentionDays: number | null;
  autoDelete: false;
  labelAr: string;
  noteAr: string;
}

export function retentionDisplay(
  company: { retention_days?: number | null },
): RetentionDisplay {
  const days = company.retention_days ?? null;
  if (days === null) {
    return {
      retentionDays: null,
      autoDelete: false,
      labelAr: 'الاحتفاظ: غير محدد',
      noteAr: 'لا يوجد حذف تلقائي. البيانات تبقى حتى يطلب المالك حذفها ويُعتمد الطلب يدويًا.',
    };
  }
  return {
    retentionDays: days,
    autoDelete: false,
    labelAr: `الاحتفاظ المستهدف: ${days} يوم`,
    noteAr: 'إعداد عرض وتنبيه فقط؛ لا حذف تلقائي عند انتهاء المدة قبل قرار واعتماد يدوي.',
  };
}

export function validateRetentionDays(days: unknown): number | null | 'INVALID' {
  if (days === null || days === undefined) return null;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 30 || days > 3650) {
    return 'INVALID';
  }
  return days;
}
