// File: app/api/ocr/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { extractFromImage } from '@/lib/ai/ocr-extractor';
import { featuresOf, requireProfile } from '@/lib/server/auth';
import { checkRateLimit, clientIp } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
// Base64 inflates by ~4/3 plus JSON overhead; reject larger bodies before parsing.
const MAX_BODY_BYTES = Math.ceil(MAX_IMAGE_BYTES * 1.4) + 4096;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const DAILY_SCAN_LIMIT = 30;
const PER_MINUTE_LIMIT = 5;

type ImageKind = 'jpeg' | 'png' | 'webp';

/** Sniff the real image type from magic bytes — never trust declared MIME. */
function sniffKind(buf: Buffer): ImageKind | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'png';
  }
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

/** Parse pixel dimensions from headers only (no image library needed). */
function dimensions(buf: Buffer, kind: ImageKind): { width: number; height: number } | null {
  try {
    if (kind === 'png') {
      if (buf.length < 24 || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (kind === 'webp') {
      const fourcc = buf.toString('ascii', 12, 16);
      if (fourcc === 'VP8X' && buf.length >= 30) {
        return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
      }
      if (fourcc === 'VP8L' && buf.length >= 25) {
        const bits = buf.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
      if (fourcc === 'VP8 ' && buf.length >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      }
      return null;
    }
    // JPEG: walk segments looking for a Start-Of-Frame marker.
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) return null;
      const marker = buf[offset + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
      }
      const segmentLength = buf.readUInt16BE(offset + 2);
      if (segmentLength < 2) return null;
      offset += 2 + segmentLength;
    }
    return null;
  } catch {
    return null;
  }
}

function todayKey(timezone: string | null | undefined): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone || 'UTC' }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export async function POST(request: NextRequest) {
  try {
    // Body-size gate BEFORE parsing JSON.
    const contentLength = Number(request.headers.get('content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return NextResponse.json({ error: 'Image too large (max 4MB).' }, { status: 413 });
    }

    // Server-verified identity, employee role, active user + active company.
    let ctx;
    try {
      ctx = await requireProfile(['employee']);
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      if (code === 'UNAUTHENTICATED') return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
      if (code === 'COMPANY_SUSPENDED') {
        return NextResponse.json({ error: 'Your company account has been suspended.' }, { status: 403 });
      }
      return NextResponse.json({ error: 'Forbidden.' }, { status: 403 });
    }
    const { user, profile, company, adminClient } = ctx;
    if (!company || !profile.company_id) {
      return NextResponse.json({ error: 'Forbidden.' }, { status: 403 });
    }
    if (!featuresOf(company).ocr_scanner) {
      return NextResponse.json({ error: 'LOCKED_FEATURE' }, { status: 403 });
    }

    // Distributed limits: burst per minute + daily scan budget per employee.
    const ip = clientIp(request);
    const [minuteOk, dayOk] = await Promise.all([
      checkRateLimit(adminClient, `ocr:min:${user.id}:${ip}`, PER_MINUTE_LIMIT, 60),
      checkRateLimit(adminClient, `ocr:${user.id}:${todayKey(company.timezone)}`, DAILY_SCAN_LIMIT, 24 * 60 * 60),
    ]);
    if (!minuteOk || !dayOk) {
      return NextResponse.json(
        { error: 'Too many scan requests. Please wait and try again later.' },
        { status: 429 },
      );
    }

    // Do not burn OCR budget once the daily claim limit is already reached.
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const { count: todayClaimsCount } = await adminClient
      .from('pre_claims')
      .select('id', { count: 'exact', head: true })
      .eq('employee_id', user.id)
      .eq('company_id', profile.company_id)
      .gte('created_at', startOfToday.toISOString());
    if (
      typeof company.max_daily_claims_per_employee === 'number' &&
      company.max_daily_claims_per_employee > 0 &&
      (todayClaimsCount ?? 0) >= company.max_daily_claims_per_employee
    ) {
      return NextResponse.json({ error: 'Daily claim limit reached.' }, { status: 429 });
    }

    const rawBody = await request.text();
    if (rawBody.length > MAX_BODY_BYTES) {
      return NextResponse.json({ error: 'Image too large (max 4MB).' }, { status: 413 });
    }
    let body: { imageBase64?: unknown; mimeType?: unknown } | null = null;
    try {
      body = JSON.parse(rawBody) as { imageBase64?: unknown; mimeType?: unknown };
    } catch {
      body = null;
    }
    if (!body || typeof body.imageBase64 !== 'string' || typeof body.mimeType !== 'string') {
      return NextResponse.json({ error: 'imageBase64 and mimeType are required.' }, { status: 400 });
    }
    if (!ALLOWED_MIME_TYPES.has(body.mimeType)) {
      return NextResponse.json({ error: 'Unsupported image type. Use JPEG, PNG, or WebP.' }, { status: 400 });
    }
    const cleanBase64 = body.imageBase64.trim();
    if (cleanBase64.length < 100 || cleanBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanBase64)) {
      return NextResponse.json({ error: 'Invalid image payload.' }, { status: 400 });
    }
    const approxBytes = Math.ceil((cleanBase64.length * 3) / 4);
    if (approxBytes > MAX_IMAGE_BYTES) {
      return NextResponse.json({ error: 'Image too large (max 4MB).' }, { status: 413 });
    }

    const buf = Buffer.from(cleanBase64, 'base64');
    if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) {
      return NextResponse.json({ error: 'Invalid image payload.' }, { status: 400 });
    }
    const kind = sniffKind(buf);
    if (!kind || `image/${kind}` !== body.mimeType) {
      return NextResponse.json({ error: 'Image content does not match its declared type.' }, { status: 400 });
    }
    const dims = dimensions(buf, kind);
    if (
      !dims ||
      dims.width < 100 || dims.height < 100 ||
      dims.width > 8000 || dims.height > 8000 ||
      dims.width * dims.height > 25_000_000
    ) {
      return NextResponse.json({ error: 'Image dimensions are not acceptable.' }, { status: 400 });
    }

    const result = await extractFromImage(cleanBase64, body.mimeType);
    return NextResponse.json({ success: true, data: result }, { status: 200 });
  } catch (err) {
    console.error('[ReviewFox OCR] failed:', err instanceof Error ? err.name : 'unknown');
    return NextResponse.json(
      { error: 'Failed to process invoice image. Please try again with a clearer photo.' },
      { status: 500 },
    );
  }
}
