// File: lib/expansions/csp.ts
// Content-Security-Policy construction + violation summarising (item 7).
//
// Gradual enforcement: the policy ships as Report-Only by default. Setting
// REVIEWFOX_CSP_ENFORCE=1 (staging first) flips the same policy to the
// enforcing header; unsetting it is the instant rollback. No code change is
// needed either way.
//
// Known limitation: Next.js emits inline bootstrap scripts/styles and this
// app does not yet thread per-request nonces, so script-src/style-src keep
// 'unsafe-inline'. 'unsafe-eval' is never allowed. Moving to nonces is the
// follow-up that would let 'unsafe-inline' be dropped.

export const CSP_REPORT_PATH = '/api/csp-report';
export const CSP_ENFORCE_ENV = 'REVIEWFOX_CSP_ENFORCE';

export function cspEnforced(env: Record<string, string | undefined> = process.env): boolean {
  return env[CSP_ENFORCE_ENV] === '1';
}

export function cspHeaderName(enforced: boolean): string {
  return enforced ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only';
}

/** Origin (scheme + host) of a URL, or null. Never returns path/query. */
function originOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

export interface CspOptions {
  /** NEXT_PUBLIC_SUPABASE_URL, when known, is pinned in addition to the wildcard. */
  supabaseUrl?: string;
  reportPath?: string;
}

export function buildCspPolicy(options: CspOptions = {}): string {
  const reportPath = options.reportPath ?? CSP_REPORT_PATH;
  const connect = new Set<string>([
    "'self'",
    'https://*.supabase.co',
    'wss://*.supabase.co',
  ]);
  const supabaseOrigin = originOf(options.supabaseUrl);
  if (supabaseOrigin) {
    connect.add(supabaseOrigin);
    // Realtime websocket for the same project host.
    connect.add(supabaseOrigin.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:'));
  }

  const directives: Array<[string, string[]]> = [
    ['default-src', ["'self'"]],
    // Next inline bootstrap; no 'unsafe-eval' ever.
    ['script-src', ["'self'", "'unsafe-inline'"]],
    ['style-src', ["'self'", "'unsafe-inline'"]],
    // Avatars/review images may be remote https; uploads preview via blob:.
    ['img-src', ["'self'", 'data:', 'blob:', 'https:']],
    // next/font self-hosts Cairo/Inter; data: covers inlined fallbacks.
    ['font-src', ["'self'", 'data:']],
    ['connect-src', [...connect]],
    ['worker-src', ["'self'"]],
    ['manifest-src', ["'self'"]],
    ['media-src', ["'self'", 'blob:']],
    ['object-src', ["'none'"]],
    ['frame-ancestors', ["'none'"]],
    ['base-uri', ["'self'"]],
    // Google OAuth is a server redirect from /api/google/connect, not a form
    // post, so form-action can stay same-origin.
    ['form-action', ["'self'"]],
    ['report-uri', [reportPath]],
    ['report-to', ['csp-endpoint']],
  ];
  return directives.map(([name, values]) => `${name} ${values.join(' ')}`).join('; ');
}

export function buildCspHeader(
  env: Record<string, string | undefined> = process.env,
): { key: string; value: string } {
  return {
    key: cspHeaderName(cspEnforced(env)),
    value: buildCspPolicy({ supabaseUrl: env.NEXT_PUBLIC_SUPABASE_URL }),
  };
}

// ---------------------------------------------------------------------------
// Violation summarising: aggregate counters only, no PII ever retained.
// document-uri is reduced to its path (query strings can carry tokens/ids),
// blocked-uri to scheme+host or a keyword, and script-sample / referrer /
// source-file are dropped entirely.
// ---------------------------------------------------------------------------

export interface CspViolationSummary {
  directive: string;
  blocked: string;
  documentPath: string;
  disposition: 'enforce' | 'report' | 'unknown';
}

const DIRECTIVE_RE = /^[a-z][a-z0-9-]{0,63}$/;
const KEYWORD_BLOCKED = new Set(['inline', 'eval', 'data', 'blob', 'self', 'wasm-eval']);

function sanitizeDirective(raw: unknown): string {
  if (typeof raw !== 'string') return 'unknown';
  // effective-directive may arrive as "script-src-elem"; violated-directive
  // may carry the full directive value ("script-src 'self'"). Keep first token.
  const token = raw.trim().toLowerCase().split(/\s+/)[0] ?? '';
  return DIRECTIVE_RE.test(token) ? token : 'unknown';
}

function sanitizeBlocked(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return 'unknown';
  const value = raw.trim().toLowerCase();
  if (KEYWORD_BLOCKED.has(value)) return value;
  try {
    const url = new URL(value);
    if (url.protocol === 'data:' || url.protocol === 'blob:') return url.protocol.slice(0, -1);
    if (url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'wss:' || url.protocol === 'ws:') {
      return url.origin.slice(0, 128);
    }
    return 'other-scheme';
  } catch {
    return 'unknown';
  }
}

function sanitizeDocumentPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '/';
  try {
    const url = new URL(raw);
    // Path only: drop query + fragment. Collapse id-like segments so counters
    // cannot accumulate per-record keys.
    const path = url.pathname
      .split('/')
      .map((seg) => (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(seg) || /^\d+$/.test(seg) ? ':id' : seg))
      .join('/');
    return (path || '/').slice(0, 128);
  } catch {
    return '/';
  }
}

function summarizeOne(body: Record<string, unknown>): CspViolationSummary {
  const dispositionRaw = body['disposition'];
  return {
    directive: sanitizeDirective(body['effective-directive'] ?? body['effectiveDirective'] ?? body['violated-directive'] ?? body['violatedDirective']),
    blocked: sanitizeBlocked(body['blocked-uri'] ?? body['blockedURL'] ?? body['blockedUrl']),
    documentPath: sanitizeDocumentPath(body['document-uri'] ?? body['documentURL'] ?? body['documentUrl']),
    disposition: dispositionRaw === 'enforce' || dispositionRaw === 'report' ? dispositionRaw : 'unknown',
  };
}

/**
 * Parse a CSP report payload in either wire format:
 *  - legacy report-uri: { "csp-report": { ... } }
 *  - Reporting API:     [{ type: "csp-violation", body: { ... } }]
 * Returns sanitized summaries only; unrecognised shapes yield [].
 */
export function summarizeCspReports(payload: unknown): CspViolationSummary[] {
  if (Array.isArray(payload)) {
    return payload
      .filter(
        (item): item is Record<string, unknown> =>
          typeof item === 'object' && item !== null &&
          (item as Record<string, unknown>)['type'] === 'csp-violation' &&
          typeof (item as Record<string, unknown>)['body'] === 'object' &&
          (item as Record<string, unknown>)['body'] !== null,
      )
      .slice(0, 50)
      .map((item) => summarizeOne(item['body'] as Record<string, unknown>));
  }
  if (typeof payload === 'object' && payload !== null) {
    const report = (payload as Record<string, unknown>)['csp-report'];
    if (typeof report === 'object' && report !== null) {
      return [summarizeOne(report as Record<string, unknown>)];
    }
  }
  return [];
}

export interface CspCounterSnapshot {
  total: number;
  overflow: number;
  byKey: Record<string, number>;
}

/**
 * Bounded in-memory aggregate counter. Keys are directive|blocked|disposition
 * (documentPath is intentionally not part of the key to bound cardinality and
 * avoid per-page tracking). Beyond maxKeys, new keys fold into `overflow`.
 * State resets on deploy/restart — this is a staging rollout signal, not an
 * audit log.
 */
export class CspViolationCounter {
  private counts = new Map<string, number>();
  private totalCount = 0;
  private overflowCount = 0;

  private readonly maxKeys: number;

  constructor(maxKeys = 200) {
    this.maxKeys = maxKeys;
  }

  record(summaries: CspViolationSummary[]): void {
    for (const s of summaries) {
      this.totalCount += 1;
      const key = `${s.directive}|${s.blocked}|${s.disposition}`;
      const existing = this.counts.get(key);
      if (existing !== undefined) {
        this.counts.set(key, existing + 1);
      } else if (this.counts.size < this.maxKeys) {
        this.counts.set(key, 1);
      } else {
        this.overflowCount += 1;
      }
    }
  }

  snapshot(): CspCounterSnapshot {
    return {
      total: this.totalCount,
      overflow: this.overflowCount,
      byKey: Object.fromEntries([...this.counts.entries()].sort((a, b) => b[1] - a[1])),
    };
  }

  reset(): void {
    this.counts.clear();
    this.totalCount = 0;
    this.overflowCount = 0;
  }
}
