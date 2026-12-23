import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * Digital Asset Links for verified https app links. Fingerprints come
 * from env (Play App Signing certificate SHA-256, comma-separated) so no
 * fingerprint is hard-coded before Omar's Play account exists. Empty
 * until configured — custom-scheme deep links work meanwhile.
 */
export function GET() {
  const fingerprints = (process.env.REVIEWFOX_ANDROID_SHA256_FINGERPRINTS ?? '')
    .split(',')
    .map((value) => value.trim().toUpperCase())
    .filter((value) => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(value));
  const body = fingerprints.length
    ? [
        {
          relation: ['delegate_permission/common.handle_all_urls'],
          target: {
            namespace: 'android_app',
            package_name: 'com.reviewfox.app',
            sha256_cert_fingerprints: fingerprints,
          },
        },
      ]
    : [];
  return NextResponse.json(body, {
    headers: { 'Cache-Control': 'public, max-age=3600' },
  });
}
