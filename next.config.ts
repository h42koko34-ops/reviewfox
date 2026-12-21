// File: next.config.ts
import type { NextConfig } from 'next';
import withPWAInit from '@ducanh2912/next-pwa';

// Authenticated pages and API responses must never be cached by the service
// worker: they contain per-company data. Only static assets are precached by
// next-pwa; runtime requests to private routes are NetworkOnly.
const withPWA = withPWAInit({
  dest: 'public',
  cacheOnFrontEndNav: false,
  aggressiveFrontEndNavCaching: false,
  reloadOnOnline: true,
  // @ducanh2912/next-pwa hooks into webpack; it is not Turbopack-compatible.
  // Next 16 defaults to Turbopack, so the PWA wrapper stays disabled unless
  // the build explicitly runs with webpack:
  //   NEXT_PWA_WEBPACK=1 next build --webpack
  // Revisit when migrating to a Turbopack-compatible PWA setup (e.g. Serwist).
  disable:
    process.env.NODE_ENV === 'development' || process.env.NEXT_PWA_WEBPACK !== '1',
  workboxOptions: {
    disableDevLogs: true,
    runtimeCaching: [
      {
        urlPattern: /^\/(api|dashboard|employee|super-admin|login|suspended)(\/.*)?$/,
        handler: 'NetworkOnly',
      },
    ],
  },
});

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
  // Report-only until framework inline scripts/styles are audited; move to an
  // enforcing policy with nonces before relying on it.
  {
    key: 'Content-Security-Policy-Report-Only',
    value: [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      "font-src 'self' data:",
      "connect-src 'self' https://*.supabase.co wss://*.supabase.co",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  turbopack: {},
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default withPWA(nextConfig);
