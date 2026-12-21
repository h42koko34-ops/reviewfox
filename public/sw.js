/* File: public/sw.js
 * Hand-written minimal service worker (item 8). No Push, no background sync.
 *
 * Cache policy — the whole point of this file:
 *  - Precache ONLY the offline page, manifest and icons. No company data.
 *  - NetworkOnly for /api and every authenticated area: responses are never
 *    written to Cache Storage, so one company's data can never be served to
 *    the next user of a shared device.
 *  - CacheFirst only for immutable static assets (/_next/static, icons,
 *    logo, manifest, font/image/css/js files).
 *  - Public page navigations are NetworkFirst and their HTML is NOT cached;
 *    offline, they fall back to the precached /offline page.
 * Bump CACHE_VERSION on any change here so old caches are dropped on activate.
 */
'use strict';

var CACHE_VERSION = 'reviewfox-v1';
var PRECACHE = CACHE_VERSION + '-precache';
var STATIC = CACHE_VERSION + '-static';

var PRECACHE_URLS = [
  '/offline',
  '/manifest.json',
  '/icons/icon-192.svg',
  '/icons/icon-512.svg',
  '/logo.png',
];

// Authenticated / per-company surfaces: NetworkOnly, never cached.
var PRIVATE_PREFIXES = [
  '/api',
  '/dashboard',
  '/employee',
  '/super-admin',
  '/login',
  '/account',
  '/alerts',
  '/invite',
  '/suspended',
  '/support',
];

function isPrivatePath(pathname) {
  return PRIVATE_PREFIXES.some(function (prefix) {
    return pathname === prefix || pathname.indexOf(prefix + '/') === 0;
  });
}

function isStaticAsset(url) {
  if (url.pathname.indexOf('/_next/static/') === 0) return true;
  if (url.pathname.indexOf('/icons/') === 0) return true;
  if (url.pathname === '/logo.png' || url.pathname === '/manifest.json') return true;
  return /\.(?:js|css|woff2?|ttf|otf|png|jpe?g|svg|webp|avif|ico)$/.test(url.pathname);
}

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(PRECACHE).then(function (cache) {
      // allSettled-style: one missing icon must not block the offline page.
      return Promise.all(
        PRECACHE_URLS.map(function (url) {
          return cache.add(url).catch(function () { /* optional asset */ });
        })
      );
    })
  );
  // No skipWaiting() here: a new worker waits until the user accepts the
  // update banner (components/pwa-register.tsx posts SKIP_WAITING), so an
  // in-progress claim form is never swapped mid-entry.
});

self.addEventListener('message', function (event) {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys
          .filter(function (key) { return key.indexOf(CACHE_VERSION) !== 0; })
          .map(function (key) { return caches.delete(key); })
      );
    }).then(function () { return self.clients.claim(); })
  );
});

function offlineFallback() {
  return caches.match('/offline').then(function (cached) {
    return cached || new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return; // mutations: straight to network

  var url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // cross-origin: untouched

  // NetworkOnly: private routes and API. Never read from or write to cache.
  if (isPrivatePath(url.pathname)) {
    if (request.mode === 'navigate') {
      event.respondWith(fetch(request).catch(offlineFallback));
    }
    // Non-navigation private requests (API fetches) are left to the network
    // entirely — no respondWith, so nothing can be cached or synthesised.
    return;
  }

  // CacheFirst: immutable static assets only.
  if (isStaticAsset(url)) {
    event.respondWith(
      caches.match(request).then(function (cached) {
        if (cached) return cached;
        return fetch(request).then(function (response) {
          if (response.ok) {
            var copy = response.clone();
            caches.open(STATIC).then(function (cache) { cache.put(request, copy); });
          }
          return response;
        });
      })
    );
    return;
  }

  // Public navigations: NetworkFirst, HTML never cached, offline fallback.
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(offlineFallback));
  }
});
