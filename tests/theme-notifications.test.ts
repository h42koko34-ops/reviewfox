import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  NOTIFICATION_TYPES, notificationTypeLabel,
} from '../lib/alerts/alerts.ts';
import { relativeTime } from '../lib/alerts/relative-time.ts';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('surface tokens exist in light and dark and are mapped in @theme', () => {
  const css = read('app/globals.css');
  for (const token of ['--card:', '--card-foreground:', '--popover:', '--popover-foreground:']) {
    // once in :root (light) and once in .dark
    assert.equal(css.split(token).length - 1, 2, token);
  }
  assert.match(css, /--color-card: hsl\(var\(--card\)\)/);
  assert.match(css, /--color-popover: hsl\(var\(--popover\)\)/);
  assert.match(css, /--color-popover-foreground: hsl\(var\(--popover-foreground\)\)/);
});

test('dark glass overrides are scoped to .dark only', () => {
  const css = read('app/globals.css');
  // No unscoped forced-dark rule remains.
  assert.doesNotMatch(css, /^\.bg-white,/m);
  assert.doesNotMatch(css, /^header \{/m);
  assert.doesNotMatch(css, /^\.text-zinc-900,/m);
  assert.doesNotMatch(css, /^input,$/m);
  assert.match(css, /\.dark \.bg-white,/);
  assert.match(css, /\.dark header \{/);
  assert.match(css, /html\.dark \{\s*color-scheme: dark;/);
  assert.match(css, /color-scheme: light;/);
  // fox palette lives in :root so light mode keeps brand colors.
  const rootBlock = css.slice(css.indexOf(':root {'), css.indexOf('.dark {'));
  assert.match(rootBlock, /--fox-500: #F97316;/);
});

test('theme toggle uses resolvedTheme with a 44px labelled target', () => {
  const toggle = read('components/theme-toggle.tsx');
  assert.match(toggle, /resolvedTheme/);
  assert.match(toggle, /h-11 w-11/);
  assert.match(toggle, /aria-label=\{label\}/);
  for (const nav of [
    'components/dashboard/dashboard-navbar.tsx',
    'components/employee/employee-topbar.tsx',
    'components/navbar.tsx',
  ]) {
    const src = read(nav);
    assert.match(src, /<ThemeToggle \/>/, nav);
    assert.doesNotMatch(src, /setTheme\(theme ===/, nav);
  }
});

test('notification sheet is an opaque mobile surface', () => {
  const sheet = read('components/ui/sheet.tsx');
  assert.match(sheet, /bg-popover/);
  assert.match(sheet, /bg-black\/55/);
  assert.match(sheet, /data-\[side=left\]:w-full/);
  assert.match(sheet, /data-\[side=right\]:w-full/);
  assert.match(sheet, /end-2 h-11 w-11/);
});

test('notification loading always settles with an error/retry state', () => {
  const center = read('components/alerts/notification-center.tsx');
  assert.match(center, /Promise\.allSettled/);
  assert.match(center, /finally \{\s*setLoading\(false\);/);
  assert.match(center, /loadError/);
  assert.match(center, /إعادة محاولة/);
  // Empty state must not show on failure.
  assert.match(center, /!loading && !loadError && items\.length === 0/);
  // Action navigation closes the sheet.
  assert.match(center, /setOpen\(false\); void actOnNotification/);
  // No raw metric keys or mixed-direction locale timestamps.
  assert.match(center, /notificationTypeLabel\(row\.type, language\)/);
  assert.doesNotMatch(center, /toLocaleString/);
});

test('every notification type has a human label, unknown types fall back', () => {
  for (const type of NOTIFICATION_TYPES) {
    assert.notEqual(notificationTypeLabel(type, 'ar'), type);
    assert.notEqual(notificationTypeLabel(type, 'en'), type);
    assert.doesNotMatch(notificationTypeLabel(type, 'ar'), /_/);
  }
  assert.equal(notificationTypeLabel('inactive_employees', 'ar'), 'موظفون بلا نشاط');
  assert.equal(notificationTypeLabel('onboarding_incomplete', 'ar'), 'إعداد غير مكتمل');
  assert.equal(notificationTypeLabel('bogus_type', 'ar'), 'تنبيه آخر');
});

test('relative time is readable Arabic and English', () => {
  const now = new Date('2026-12-22T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  assert.equal(relativeTime(ago(10_000), 'ar', now), 'الآن');
  assert.equal(relativeTime(ago(60_000), 'ar', now), 'منذ دقيقة');
  assert.equal(relativeTime(ago(5 * 60_000), 'ar', now), 'منذ 5 دقائق');
  assert.equal(relativeTime(ago(60 * 60_000), 'ar', now), 'منذ ساعة');
  assert.equal(relativeTime(ago(3 * 60 * 60_000), 'ar', now), 'منذ 3 ساعات');
  assert.equal(relativeTime(ago(24 * 60 * 60_000), 'ar', now), 'منذ يوم');
  assert.equal(relativeTime(ago(3 * 24 * 60 * 60_000), 'ar', now), 'منذ 3 أيام');
  assert.equal(relativeTime(ago(5 * 60_000), 'en', now), '5 minutes ago');
  assert.equal(relativeTime('not-a-date', 'ar', now), '');
  assert.match(relativeTime(ago(30 * 24 * 60 * 60_000), 'en', now), /2026/);
});
