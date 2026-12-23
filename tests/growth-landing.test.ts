import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  parseDemoRequest,
  sanitizeUtm,
  sanitizeUtmValue,
} from '../lib/growth/demo-request.ts';
import {
  DEMO_LABEL,
  demoBranchRows,
  demoEmployeeJourney,
  demoManagerQueue,
  demoRoiStats,
} from '../lib/growth/demo-data.ts';
import { PRIVATE_PATHS, PUBLIC_PATHS, appUrl } from '../lib/growth/site.ts';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const validForm = {
  businessType: 'مطعم أو كافيه',
  branchesCount: '3',
  employeesCount: '25',
  contact: 'Owner@Example.com',
  consent: 'on',
  website: '',
};

test('demo request requires explicit contact consent', () => {
  const without = parseDemoRequest({ ...validForm, consent: undefined });
  assert.equal(without.ok, false);
  if (!without.ok) assert.equal(without.field, 'consent');
  const withConsent = parseDemoRequest(validForm);
  assert.equal(withConsent.ok, true);
  if (withConsent.ok) {
    assert.equal(withConsent.value.contact, 'owner@example.com');
    assert.equal(withConsent.value.contactType, 'email');
    assert.equal(withConsent.value.branchesCount, 3);
  }
});

test('demo request enforces branch/employee bounds and business type', () => {
  for (const bad of [
    { branchesCount: '0' },
    { branchesCount: '501' },
    { branchesCount: '2.5' },
    { branchesCount: 'abc' },
    { employeesCount: '0' },
    { employeesCount: '10001' },
    { businessType: 'نشاط مخترع' },
    { contact: 'not-a-contact' },
  ]) {
    assert.equal(parseDemoRequest({ ...validForm, ...bad }).ok, false, JSON.stringify(bad));
  }
  const phone = parseDemoRequest({ ...validForm, contact: '0100 123 4567' });
  assert.equal(phone.ok, true);
  if (phone.ok) {
    assert.equal(phone.value.contactType, 'phone');
    assert.equal(phone.value.contact, '201001234567');
  }
});

test('honeypot submissions are flagged and never stored as valid', () => {
  const bot = parseDemoRequest({ ...validForm, website: 'https://spam.example' });
  assert.equal(bot.ok, false);
  if (!bot.ok) assert.equal(bot.field, 'honeypot');
});

test('UTM tags are sanitized to a conservative charset', () => {
  assert.equal(sanitizeUtmValue('Facebook-Ads_2026'), 'facebook-ads_2026');
  assert.equal(sanitizeUtmValue('  whatsapp  '), 'whatsapp');
  assert.equal(sanitizeUtmValue('<script>alert(1)</script>'), null);
  assert.equal(sanitizeUtmValue('owner@example.com'), null);
  assert.equal(sanitizeUtmValue('a'.repeat(65)), null);
  assert.equal(sanitizeUtmValue(''), null);
  assert.equal(sanitizeUtmValue(undefined), null);
  assert.deepEqual(
    sanitizeUtm({ utm_source: 'FB', utm_medium: 'bad value!', utm_campaign: 'launch' }),
    { utmSource: 'fb', utmMedium: null, utmCampaign: 'launch' },
  );
});

test('demo data is labelled illustrative and carries no real-looking fields', () => {
  assert.equal(DEMO_LABEL, 'بيانات توضيحية');
  const blob = JSON.stringify({
    demoEmployeeJourney,
    demoManagerQueue,
    demoRoiStats,
    demoBranchRows,
  });
  assert.match(blob, /توضيحي/);
  // No emails, phone-like numbers, URLs or currency claims in demo data.
  assert.doesNotMatch(blob, /@|https?:|01\d{9}|جنيه|ريال|EGP|SAR|\$/);
  for (const stat of demoRoiStats) assert.match(stat.label, /توضيحي/);
  for (const row of demoBranchRows) assert.match(row.branch, /توضيحي/);
  const demoPage = read('../app/demo/page.tsx');
  assert.match(demoPage, /DEMO_LABEL/);
  assert.doesNotMatch(demoPage, /createAdminClient|createClient|supabase|googleapis/i);
});

test('SEO constants: public paths only, private areas disallowed', () => {
  assert.deepEqual([...PUBLIC_PATHS], ['/', '/demo', '/privacy', '/terms', '/support', '/delete-account']);
  for (const priv of ['/dashboard', '/employee', '/super-admin', '/login', '/invite', '/api']) {
    assert.ok((PRIVATE_PATHS as readonly string[]).includes(priv), priv);
    assert.ok(!(PUBLIC_PATHS as readonly string[]).includes(priv), priv);
  }
  assert.equal(appUrl({}), 'https://reviewfox.vercel.app');
  assert.equal(appUrl({ NEXT_PUBLIC_APP_URL: 'https://example.com/path' }), 'https://example.com');
  assert.equal(appUrl({ NEXT_PUBLIC_APP_URL: 'not a url' }), 'https://reviewfox.vercel.app');

  const robots = read('../app/robots.ts');
  assert.match(robots, /PUBLIC_PATHS/);
  assert.match(robots, /PRIVATE_PATHS/);
  assert.match(robots, /sitemap/);
  const sitemap = read('../app/sitemap.ts');
  assert.match(sitemap, /PUBLIC_PATHS/);
  assert.doesNotMatch(sitemap, /'\/(dashboard|super-admin|employee|login|invite)/);

  const layout = read('../app/layout.tsx');
  assert.match(layout, /metadataBase/);
  assert.match(layout, /openGraph/);
  assert.match(layout, /twitter/);
  assert.match(layout, /canonical/);
  assert.doesNotMatch(layout, /AI-Powered Review Management/);
});

test('public pages carry no forbidden claims, prices or invented proof', () => {
  const publicSources = [
    '../app/page.tsx',
    '../app/demo/page.tsx',
    '../app/privacy/page.tsx',
    '../app/terms/page.tsx',
    '../app/support/page.tsx',
    '../app/login/page.tsx',
    '../components/growth/public-shell.tsx',
    '../components/growth/demo-request-form.tsx',
  ].map(read).join('\n');
  for (const forbidden of [
    'تقييم جوجل 5.0',
    'كشف الاحتيال الفوري',
    'رادار الحماية',
    'نطاق GPS موثق',
    'شهادات عملاء',
    'عملاؤنا',
  ]) {
    assert.ok(!publicSources.includes(forbidden), forbidden);
  }
  // No price/package numbers anywhere public (item 11 deferred).
  assert.doesNotMatch(publicSources, /\b(EGP|SAR|جنيه|ريال)\b/);
  // Honest FAQ anchors are present on the landing page.
  const landing = read('../app/page.tsx');
  assert.match(landing, /سياسة Google/);
  assert.match(landing, /PWA/);
  assert.match(landing, /هدف بنسعى له مش ضمان/);
  assert.match(landing, /فشلت مزامنة/);
  assert.match(landing, /اطلب عرضًا/);
  assert.match(landing, /شوف التجربة/);
  assert.match(landing, /تسجيل الدخول/);
});

test('privacy page states Google data, unlink, deletion and 180-day retention', () => {
  const privacy = read('../app/privacy/page.tsx');
  assert.match(privacy, /بيانات Google/);
  assert.match(privacy, /فصل بيانات الشركات/);
  assert.match(privacy, /إلغاء ربط Google/);
  assert.match(privacy, /الحذف والتصدير/);
  assert.match(privacy, /١٨٠ يومًا/);
  // No invented support email anywhere public.
  assert.doesNotMatch(privacy + read('../app/support/page.tsx'), /[\w.]+@[\w.]+\.\w+/);
});

test('growth migration is idempotent, RLS-on, service-role only', () => {
  const migration = read('../supabase/migrations/20261221050000_growth_landing_trial.sql');
  assert.match(migration, /create table if not exists public\.demo_requests/);
  assert.match(migration, /create table if not exists public\.growth_daily_counts/);
  assert.match(migration, /alter table public\.demo_requests enable row level security/);
  assert.match(migration, /alter table public\.growth_daily_counts enable row level security/);
  assert.match(migration, /revoke all on public\.demo_requests from public, anon, authenticated/);
  assert.match(migration, /revoke all on public\.growth_daily_counts from public, anon, authenticated/);
  assert.match(migration, /grant select, insert, update, delete on public\.demo_requests to service_role/);
  assert.match(migration, /create or replace function public\.record_growth_event/);
  assert.match(migration, /create or replace function public\.growth_funnel/);
  assert.match(migration, /revoke all on function public\.record_growth_event\(text, text\)\s+from public, anon, authenticated/);
  assert.match(migration, /revoke all on function public\.growth_funnel\(integer\)\s+from public, anon, authenticated/);
  assert.match(migration, /grant execute on function public\.record_growth_event\(text, text\) to service_role/);
  assert.match(migration, /grant execute on function public\.growth_funnel\(integer\) to service_role/);
  // No public policies, no grants to anon/authenticated, no PII in counts.
  assert.doesNotMatch(migration, /create policy/i);
  assert.doesNotMatch(migration, /to anon|to authenticated|to public;/);
  assert.match(migration, /primary key \(day, event_type, utm_source\)/);
  assert.match(migration, /180 days/);
  assert.match(migration, /trial_company_id uuid references public\.companies/);
  assert.match(migration, /status in \('new', 'contacted', 'trial_created', 'closed'\)/);
});
