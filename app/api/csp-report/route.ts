// File: app/api/csp-report/route.ts
// Receives CSP violation reports (report-uri + Reporting API). Stores only
// bounded in-memory aggregate counters (directive|blocked-origin|disposition)
// — never document URLs with query strings, script samples, referrers, IPs,
// or any per-user data. Counters reset on deploy; GET exposes the aggregate
// so a staging rollout can confirm "zero critical violations" before/with
// REVIEWFOX_CSP_ENFORCE=1. See lib/expansions/csp.ts.
import { NextResponse } from 'next/server';
import {
  CspViolationCounter,
  cspEnforced,
  summarizeCspReports,
} from '@/lib/expansions/csp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 16 * 1024;

// Module-level: one counter per server instance, intentionally ephemeral.
const counter = new CspViolationCounter();

export async function POST(request: Request) {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) {
    return new NextResponse(null, { status: 413 });
  }
  let text: string;
  try {
    text = await request.text();
  } catch {
    return new NextResponse(null, { status: 400 });
  }
  if (text.length > MAX_BODY_BYTES) {
    return new NextResponse(null, { status: 413 });
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    // Browsers only send JSON here; anything else is noise, not an error
    // worth surfacing to the reporting browser.
    return new NextResponse(null, { status: 204 });
  }
  counter.record(summarizeCspReports(payload));
  return new NextResponse(null, {
    status: 204,
    headers: { 'Cache-Control': 'no-store' },
  });
}

export async function GET() {
  return NextResponse.json(
    { enforced: cspEnforced(), ...counter.snapshot() },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
