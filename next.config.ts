// File: next.config.ts
import type { NextConfig } from 'next';
import { CSP_REPORT_PATH, buildCspHeader } from './lib/expansions/csp';

// PWA (item 8): hand-written public/sw.js registered by
// components/pwa-register.tsx in production. The previous
// @ducanh2912/next-pwa wrapper was disabled under Turbopack (the default
// build) and would overwrite public/sw.js in a webpack build, so it is no
// longer wired in; the dependency can be removed in a cleanup change.
// The service worker precaches only /offline + icons and is NetworkOnly for
// /api and authenticated routes — see public/sw.js.

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  {
    key: 'Permissions-Policy',
    value: 'camera=(self), microphone=(self), geolocation=(self), payment=()',
  },
  {
    key: 'Strict-Transport-Security',
    value: 'max-age=63072000; includeSubDomains; preload',
  },
  // CSP (item 7): Report-Only by default; REVIEWFOX_CSP_ENFORCE=1 flips the
  // identical policy to enforcing (staging first, unset = instant rollback).
  // Violations aggregate at /api/csp-report — counters only, no PII.
  buildCspHeader(),
  { key: 'Reporting-Endpoints', value: `csp-endpoint="${CSP_REPORT_PATH}"` },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  turbopack: {},
  async headers() {
    return [
      { source: '/:path*', headers: securityHeaders },
      {
        // The service worker script itself must revalidate so updates are
        // discovered promptly; its scope is the site root.
        source: '/sw.js',
        headers: [
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
          { key: 'Service-Worker-Allowed', value: '/' },
        ],
      },
    ];
  },
};

export default nextConfig;
