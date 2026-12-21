// Tests for later-expansions items 6-9 (restore drill, CSP, PWA, perf/a11y).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const csp = await import('../lib/expansions/csp.ts');
const perf = await import('../lib/expansions/perf-budget.ts');
// @ts-expect-error plain .mjs script, no types
const restore = await import('../scripts/restore-drill-verify.mjs');

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// --- Item 7: CSP -----------------------------------------------------------

test('CSP defaults to report-only; flag flips to enforcing, same policy', () => {
  const off = csp.buildCspHeader({});
  const on = csp.buildCspHeader({ REVIEWFOX_CSP_ENFORCE: '1' });
  const other = csp.buildCspHeader({ REVIEWFOX_CSP_ENFORCE: 'yes' });
  assert.equal(off.key, 'Content-Security-Policy-Report-Only');
  assert.equal(other.key, 'Content-Security-Policy-Report-Only');
  assert.equal(on.key, 'Content-Security-Policy');
  assert.equal(off.value, on.value);
});

test('CSP policy: supabase connect, img/font, report endpoint, no unsafe-eval', () => {
  const policy = csp.buildCspPolicy({ supabaseUrl: 'https://abc.supabase.co/rest/v1?x=1' });
  assert.ok(!policy.includes('unsafe-eval'));
  assert.match(policy, /connect-src[^;]*https:\/\/\*\.supabase\.co/);
  assert.match(policy, /connect-src[^;]*wss:\/\/\*\.supabase\.co/);
  assert.match(policy, /connect-src[^;]*https:\/\/abc\.supabase\.co/);
  assert.match(policy, /img-src 'self' data: blob: https:/);
  assert.match(policy, /font-src 'self' data:/);
  assert.match(policy, /object-src 'none'/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /report-uri \/api\/csp-report/);
  assert.match(policy, /worker-src 'self'/);
  // Query string from the env URL must never leak into the header.
  assert.ok(!policy.includes('x=1'));
});

test('CSP report sanitization strips PII from both wire formats', () => {
  const legacy = csp.summarizeCspReports({
    'csp-report': {
      'document-uri': 'https://app.example/dashboard?token=secret123&company=42',
      'violated-directive': "script-src 'self'",
      'blocked-uri': 'https://evil.example/x.js?u=person@example.com',
      'script-sample': 'alert(document.cookie)',
      referrer: 'https://app.example/login?next=/dashboard',
      disposition: 'report',
    },
  });
  assert.equal(legacy.length, 1);
  assert.deepEqual(legacy[0], {
    directive: 'script-src',
    blocked: 'https://evil.example',
    documentPath: '/dashboard',
    disposition: 'report',
  });
  const serialized = JSON.stringify(legacy);
  for (const leak of ['secret123', 'person@example.com', 'cookie', 'company=42']) {
    assert.ok(!serialized.includes(leak), `leaked ${leak}`);
  }

  const reportingApi = csp.summarizeCspReports([
    {
      type: 'csp-violation',
      body: {
        documentURL: 'https://app.example/employee/12345678-1234-1234-1234-123456789abc?phone=0100',
        effectiveDirective: 'img-src',
        blockedURL: 'data:image/png;base64,AAAA',
        disposition: 'enforce',
      },
    },
    { type: 'deprecation', body: { id: 'x' } },
  ]);
  assert.equal(reportingApi.length, 1);
  assert.equal(reportingApi[0].blocked, 'data');
  assert.equal(reportingApi[0].documentPath, '/employee/:id');
  assert.ok(!JSON.stringify(reportingApi).includes('0100'));

  assert.deepEqual(csp.summarizeCspReports(null), []);
  assert.deepEqual(csp.summarizeCspReports({ nope: true }), []);
  assert.deepEqual(csp.summarizeCspReports('garbage'), []);
});

test('CSP counter aggregates with bounded cardinality', () => {
  const counter = new csp.CspViolationCounter(2);
  const mk = (directive: string) => ({
    directive, blocked: 'inline', documentPath: '/x', disposition: 'report' as const,
  });
  counter.record([mk('script-src'), mk('script-src'), mk('img-src'), mk('font-src'), mk('style-src')]);
  const snap = counter.snapshot();
  assert.equal(snap.total, 5);
  assert.equal(snap.byKey['script-src|inline|report'], 2);
  assert.equal(Object.keys(snap.byKey).length, 2);
  assert.equal(snap.overflow, 2);
});

// --- Item 8: PWA -----------------------------------------------------------

test('service worker: NetworkOnly private routes, no API caching, no push', () => {
  const sw = read('public/sw.js');
  for (const route of ['/api', '/dashboard', '/employee', '/super-admin', '/login']) {
    assert.ok(sw.includes(`'${route}'`), `missing private route ${route}`);
  }
  assert.match(sw, /NetworkOnly/);
  assert.match(sw, /isPrivatePath/);
  // Precache is offline page + manifest + icons only.
  const precache = sw.match(/PRECACHE_URLS = \[([\s\S]*?)\]/)?.[1] ?? '';
  assert.ok(precache.includes('/offline'));
  for (const bad of ['/dashboard', '/api', '/employee', '/login']) {
    assert.ok(!precache.includes(bad), `precache must not contain ${bad}`);
  }
  // No push / sync handlers, update flow via SKIP_WAITING message.
  assert.ok(!/addEventListener\(['"]push/.test(sw));
  assert.ok(!/showNotification/.test(sw));
  assert.match(sw, /SKIP_WAITING/);
  assert.match(sw, /skipWaiting/);
  // Cache writes exist only in the static-asset branch.
  assert.equal((sw.match(/cache\.put/g) ?? []).length, 1);
  assert.match(sw, /isStaticAsset/);
});

test('offline page fetches no data and shows no company data', () => {
  const page = read('app/offline/page.tsx');
  for (const bad of ['fetch(', 'supabase', 'createClient', 'requireProfile', 'cookies(', 'headers(']) {
    assert.ok(!page.includes(bad), `offline page must not use ${bad}`);
  }
});

test('pwa register is production-only with update + install UI, no push', () => {
  const src = read('components/pwa-register.tsx');
  assert.match(src, /NODE_ENV !== 'production'/);
  assert.match(src, /register\('\/sw\.js'/);
  assert.match(src, /SKIP_WAITING/);
  assert.match(src, /beforeinstallprompt/);
  assert.ok(!src.includes('pushManager'));
  const layout = read('app/layout.tsx');
  assert.match(layout, /PwaRegister/);
  const manifest = JSON.parse(read('public/manifest.json'));
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.icons.some((i: { type: string }) => i.type === 'image/svg+xml'));
});

// --- Item 9: performance / accessibility -----------------------------------

test('perf budget checker passes within budget and flags overruns', () => {
  const ok = perf.checkPerfBudgets([
    { route: '/', group: 'public', jsKb: 300, cssKb: 50, lcpMs: 2000, cls: 0.05 },
    { route: '/dashboard', group: 'dashboard', jsKb: 600 },
  ]);
  assert.equal(ok.pass, true);
  assert.equal(ok.checked, 5);

  const bad = perf.checkPerfBudgets([
    { route: '/', group: 'public', jsKb: 999, lcpMs: 9000 },
    { route: '/employee', group: 'employee', tbtMs: Number.NaN },
  ]);
  assert.equal(bad.pass, false);
  assert.equal(bad.violations.length, 3);
  assert.equal(bad.violations[0].metric, 'jsKb');
  assert.ok(bad.violations[0].overBy > 0);

  // Missing metrics are skipped, not zero-filled.
  assert.deepEqual(perf.checkPerfBudgets([{ route: '/', group: 'public' }]),
    { pass: true, checked: 0, violations: [] });
});

test('globals.css has focus-visible, touch target, reduced motion', () => {
  const css = read('app/globals.css');
  assert.match(css, /:focus-visible/);
  assert.match(css, /\.touch-target\s*\{[^}]*min-height:\s*44px/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
});

// --- Item 6: restore drill -------------------------------------------------

const goodBackup = () => ({
  meta: { created_at: '2026-12-21T00:00:00Z' },
  tables: {
    companies: [{ id: 'c1' }],
    profiles: [{ id: 'p1' }, { id: 'p2' }],
    claims: [],
  },
  counts: { companies: 1, profiles: 2, claims: 0 },
});

test('restore verify accepts a well-formed backup with matching counts/checksum', () => {
  const backup = goodBackup();
  const raw = JSON.stringify(backup);
  const result = restore.verifyBackup({
    backup,
    rawText: raw,
    expectedCounts: { companies: 1, profiles: 2, claims: 0 },
    checksum: restore.sha256Hex(raw),
  });
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.deepEqual(result.counts, { companies: 1, profiles: 2, claims: 0 });
});

test('restore verify rejects count mismatch, missing table, bad checksum, bad shape', () => {
  const backup = goodBackup();
  const raw = JSON.stringify(backup);
  assert.equal(restore.verifyBackup({ backup, rawText: raw, expectedCounts: { companies: 5 } }).ok, false);
  assert.equal(restore.verifyBackup({ backup, rawText: raw, expectedCounts: { invoices: 1 } }).ok, false);
  assert.equal(restore.verifyBackup({ backup, rawText: raw, checksum: 'a'.repeat(64) }).ok, false);
  assert.equal(restore.verifyBackup({ backup: { tables: { x: 'nope' } }, rawText: '{}' }).ok, false);
  assert.equal(restore.verifyBackup({ backup: null, rawText: '' }).ok, false);
  const declaredMismatch = { tables: { t: [{ id: 1 }] }, counts: { t: 9 } };
  assert.equal(restore.verifyBackup({ backup: declaredMismatch, rawText: '{}' }).ok, false);
});

test('restore verify warns on secret-like fields without echoing values', () => {
  const backup = { tables: { users: [{ id: 'u1', password_hash: 'super-secret-value' }] } };
  const result = restore.verifyBackup({ backup, rawText: JSON.stringify(backup) });
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((w: string) => w.includes('password_hash')));
  assert.ok(!JSON.stringify(result).includes('super-secret-value'));
});

test('restore script refuses a production target and passes staging', () => {
  assert.equal(restore.isProductionTarget('production'), true);
  assert.equal(restore.isProductionTarget('reviewfox-prod'), true);
  assert.equal(restore.isProductionTarget('staging'), false);
  assert.equal(restore.isProductionTarget(null), false);

  const dir = mkdtempSync(join(tmpdir(), 'restore-drill-'));
  const file = join(dir, 'backup.json');
  writeFileSync(file, JSON.stringify(goodBackup()));
  const script = new URL('../scripts/restore-drill-verify.mjs', import.meta.url).pathname;

  const out = execFileSync('node', [script, file, '--target', 'staging', '--expect', 'companies=1,profiles=2'], { encoding: 'utf8' });
  assert.match(out, /PASS/);

  assert.throws(
    () => execFileSync('node', [script, file, '--target', 'production'], { encoding: 'utf8', stdio: 'pipe' }),
    (err: { status?: number }) => err.status === 2,
  );
  assert.throws(
    () => execFileSync('node', [script, file, '--expect', 'companies=99'], { encoding: 'utf8', stdio: 'pipe' }),
    (err: { status?: number }) => err.status === 1,
  );
});
