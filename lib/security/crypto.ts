import 'server-only';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

const ENC_PREFIX = 'enc:v1:';

function encryptionKey(): Buffer {
  const raw = process.env.SECRET_ENCRYPTION_KEY;
  if (!raw) throw new Error('SECRET_ENCRYPTION_KEY is not configured');
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('SECRET_ENCRYPTION_KEY must decode to 32 bytes');
  return key;
}

export function encryptSecret(plain: string): string {
  if (!plain || plain.startsWith(ENC_PREFIX)) return plain;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ENC_PREFIX + [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
}

/** Decrypts enc:v1 values; legacy plaintext passes through so old rows keep working until rotated/migrated. */
export function decryptSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  if (!value.startsWith(ENC_PREFIX)) return value;
  const [iv, tag, body] = value.slice(ENC_PREFIX.length).split('.').map((p) => Buffer.from(p, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

export const hashSecret = (secret: string) => createHash('sha256').update(secret).digest('hex');
export const generateSecret = (prefix = 'rfx_') => prefix + randomBytes(32).toString('hex');

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a); const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function stateSecret(): string {
  const s = process.env.OAUTH_STATE_SECRET || process.env.SECRET_ENCRYPTION_KEY;
  if (!s) throw new Error('OAUTH_STATE_SECRET is not configured');
  return s;
}

export interface OAuthState { companyId: string; userId: string; returnTo: string; exp: number; nonce: string }

export function signOAuthState(payload: Omit<OAuthState, 'exp' | 'nonce'>, ttlSeconds = 600): string {
  const full: OAuthState = { ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds, nonce: randomBytes(16).toString('hex') };
  const body = Buffer.from(JSON.stringify(full)).toString('base64url');
  const sig = createHmac('sha256', stateSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyOAuthState(state: string | null): OAuthState | null {
  if (!state) return null;
  const [body, sig, ...rest] = state.split('.');
  if (!body || !sig || rest.length) return null;
  const expected = createHmac('sha256', stateSecret()).update(body).digest('base64url');
  if (!timingSafeEqualStr(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as OAuthState;
    if (!parsed.companyId || !parsed.userId || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    parsed.returnTo = sanitizeReturnTo(parsed.returnTo);
    return parsed;
  } catch { return null; }
}

const ALLOWED_RETURN_PREFIXES = ['/dashboard', '/super-admin', '/employee'];
export function sanitizeReturnTo(raw: string | null | undefined, fallback = '/dashboard'): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return fallback;
  const path = raw.split(/[?#]/)[0];
  return ALLOWED_RETURN_PREFIXES.some((p) => path === p || path.startsWith(p + '/')) ? path : fallback;
}

/** HMAC signature for webhook bodies: hex HMAC-SHA256 of `${timestamp}.${rawBody}` keyed by the company secret. */
export function webhookSignature(secret: string, timestamp: string, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}
