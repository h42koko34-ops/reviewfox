import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import {
  deepLinkPath,
  isCommercePath,
  isPlayPlatformParam,
  isPlayUserAgent,
  safeInternalPath,
  sanitizePushText,
  shouldOpenExternally,
} from '../lib/android/play-mode.ts';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('play context detection: UA marker and platform param only', () => {
  assert.equal(isPlayUserAgent('Mozilla/5.0 ReviewFoxAndroid/1.0'), true);
  assert.equal(isPlayUserAgent('Mozilla/5.0 Chrome/140'), false);
  assert.equal(isPlayUserAgent(null), false);
  assert.equal(isPlayPlatformParam('android-play'), true);
  assert.equal(isPlayPlatformParam('ios'), false);
  assert.equal(isCommercePath('/'), true);
  assert.equal(isCommercePath('/demo'), true);
  assert.equal(isCommercePath('/login'), false);
  assert.equal(isCommercePath('/dashboard'), false);
});

test('deep links resolve only to safe in-app paths', () => {
  assert.equal(deepLinkPath('reviewfox://dashboard', 'https://reviewfox.vercel.app'), '/dashboard');
  assert.equal(deepLinkPath('reviewfox:///employee/history', 'https://reviewfox.vercel.app'), '/employee/history');
  assert.equal(
    deepLinkPath('https://reviewfox.vercel.app/dashboard?x=1', 'https://reviewfox.vercel.app'),
    '/dashboard?x=1',
  );
  assert.equal(deepLinkPath('https://evil.example/dashboard', 'https://reviewfox.vercel.app'), null);
  assert.equal(safeInternalPath('//evil.example'), null);
  assert.equal(safeInternalPath('https://evil.example'), null);
  assert.equal(safeInternalPath('/\\evil'), null);
  assert.equal(safeInternalPath('/employee/history'), '/employee/history');
});

test('external navigation: OAuth and cross-origin leave the WebView', () => {
  const origin = 'https://reviewfox.vercel.app';
  assert.equal(shouldOpenExternally('/api/google/connect?companyId=1', origin), true);
  assert.equal(shouldOpenExternally('https://accounts.google.com/o/oauth2/v2/auth', origin), true);
  assert.equal(shouldOpenExternally('https://wa.me/201000000000', origin), true);
  assert.equal(shouldOpenExternally('tel:+201000000000', origin), true);
  assert.equal(shouldOpenExternally('/dashboard', origin), false);
  assert.equal(shouldOpenExternally('#demo-request', origin), false);
});

test('push copy is sanitized and billing never pushes', async () => {
  assert.equal(sanitizePushText('  a\n b\t c  '), 'a b c');
  // buildPushMessage lives in a server-only module; assert its contract
  // statically so the test runner needs no server env.
  const push = read('lib/server/push.ts');
  assert.match(push, /type\.startsWith\('billing_'\)/);
  assert.match(push, /channel_id: 'reviewfox_alerts'/);
  assert.match(push, /visibility: 'PRIVATE'/);
  assert.doesNotMatch(push, /review_text|client_phone|invoice_number/);
});

test('android project: API 36, permissions, deep links, no cleartext', () => {
  assert.equal(existsSync(new URL('../android/app/build.gradle', import.meta.url)), true);
  const variables = read('android/variables.gradle');
  assert.match(variables, /compileSdkVersion = 37/);
  assert.match(variables, /targetSdkVersion = 36/);
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android\.permission\.CAMERA/);
  assert.match(manifest, /android\.permission\.POST_NOTIFICATIONS/);
  assert.match(manifest, /android:scheme="reviewfox"/);
  assert.match(manifest, /android:usesCleartextTraffic="false"/);
  assert.match(manifest, /android:allowBackup="false"/);
  assert.doesNotMatch(manifest, /ACCESS_FINE_LOCATION|READ_CONTACTS|RECORD_AUDIO/);
  const build = read('android/app/build.gradle');
  assert.match(build, /applicationId "com\.reviewfox\.app"/);
  assert.match(build, /REVIEWFOX_UPLOAD_KEYSTORE/);
  const config = read('capacitor.config.ts');
  assert.match(config, /ReviewFoxAndroid\/1\.0/);
  assert.match(config, /platform=android-play/);
  assert.match(config, /allowNavigation: \[\]/);
});

test('commerce hidden in Play context, web unchanged', () => {
  const proxy = read('proxy.ts');
  assert.match(proxy, /isCommercePath/);
  assert.match(proxy, /platform=android-play/);
  const dashboard = read('components/dashboard/dashboard-client.tsx');
  assert.match(dashboard, /usePlayMode/);
  assert.match(dashboard, /!playMode && \(/);
  const shell = read('components/growth/public-shell.tsx');
  assert.match(shell, /isPlayRequest/);
  assert.match(shell, /delete-account/);
  const support = read('app/support/page.tsx');
  assert.match(support, /!playMode && \(/);
});

test('migration: push tokens + deletion requests are service-role only', () => {
  const migration = read('supabase/migrations/20261223010000_google_play_push_deletion.sql');
  assert.match(migration, /create table if not exists public\.device_push_tokens/);
  assert.match(migration, /create table if not exists public\.account_deletion_requests/);
  assert.match(migration, /push_sent_at/);
  assert.equal((migration.match(/revoke all on public\./g) ?? []).length, 2);
  assert.doesNotMatch(migration, /grant .* to (anon|authenticated)/);
});

test('secrets and binaries stay out of git', () => {
  const gitignore = read('.gitignore');
  assert.match(gitignore, /\*\.keystore/);
  assert.match(gitignore, /android\/app\/google-services\.json/);
  assert.match(gitignore, /android\/keystore\.properties/);
});
