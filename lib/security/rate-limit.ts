import 'server-only';

/**
 * Rate limiting backed by the `rate_limits` table / `check_rate_limit` RPC
 * (see supabase/migrations). Falls back to a bounded in-memory limiter when
 * the migration has not been applied yet, so behaviour degrades gracefully
 * instead of failing open completely.
 */
const memory = new Map<string, { count: number; resetAt: number }>();
const MEMORY_MAX_KEYS = 5000;

function memoryCheck(key: string, limit: number, windowSeconds: number): boolean {
  const now = Date.now();
  if (memory.size > MEMORY_MAX_KEYS) {
    for (const [k, v] of memory) if (v.resetAt <= now) memory.delete(k);
    if (memory.size > MEMORY_MAX_KEYS) memory.clear();
  }
  const entry = memory.get(key);
  if (!entry || now > entry.resetAt) {
    memory.set(key, { count: 1, resetAt: now + windowSeconds * 1000 });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count += 1;
  return true;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function checkRateLimit(admin: any, key: string, limit: number, windowSeconds: number): Promise<boolean> {
  try {
    const { data, error } = await admin.rpc('check_rate_limit', {
      p_key: key, p_limit: limit, p_window_seconds: windowSeconds,
    });
    if (!error && typeof data === 'boolean') return data;
  } catch { /* fall through to memory limiter */ }
  return memoryCheck(key, limit, windowSeconds);
}

export function clientIp(request: { headers: { get(name: string): string | null } }): string {
  return (request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    || request.headers.get('x-real-ip') || 'unknown').slice(0, 64);
}
