'use client';

import { useState, useTransition } from 'react';
import { CheckCircle2, Circle, Link2, RefreshCw, Send, ShieldCheck, Trash2, Unplug } from 'lucide-react';
import { toast } from 'sonner';
import { useLanguage } from '@/lib/i18n/language-context';
import type { Company } from '@/lib/types/database';
import { googleErrorMessage, type DiscoveredGoogleLocation, type OnboardingState } from '@/lib/onboarding/types';
import {
  createEmployeeInvitation,
  disconnectOnboardingGoogle,
  discoverOnboardingGoogleLocations,
  getOnboardingState,
  hideOnboardingTestClaim,
  resendEmployeeInvitation,
  revokeEmployeeInvitation,
  runOnboardingTestClaim,
  saveOnboardingGoogleLocations,
  syncOnboardingGoogleNow,
  updateOnboardingBasics,
} from '@/app/dashboard/onboarding-actions';

const STEP_LABELS: Record<string, [string, string]> = {
  basics: ['بيانات الشركة والفرع الأول', 'Company basics and first branch'],
  google: ['ربط Google بصلاحية مزامنة صالحة', 'Connect Google with valid sync access'],
  locations: ['اختيار فروع Google التابعة للشركة', 'Select your Google locations'],
  sync: ['مزامنة أولى مرئية', 'First visible sync'],
  employee: ['دعوة أول موظف', 'Invite first employee'],
  test_claim: ['Claim تجريبي موسوم', 'Labelled test claim'],
};

export function OnboardingPanel({ company, initialState }: { company: Company; initialState: OnboardingState | null }) {
  const { dir } = useLanguage();
  const isAr = dir === 'rtl';
  const [state, setState] = useState(initialState);
  const [discovered, setDiscovered] = useState<DiscoveredGoogleLocation[]>([]);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [inviteUrl, setInviteUrl] = useState('');
  const [pending, startTransition] = useTransition();
  const [basics, setBasics] = useState({
    currencyCode: initialState?.basics.currencyCode ?? 'EGP',
    rewardPerReview: String(initialState?.basics.rewardPerReview ?? 25),
    maxDailyClaims: String(initialState?.basics.maxDailyClaims ?? 20),
    timezone: initialState?.basics.timezone ?? 'Africa/Cairo',
    firstBranchName: initialState?.basics.firstBranchName ?? '',
  });
  const [invite, setInvite] = useState({ fullName: '', email: '', locationId: '' });

  const refresh = async () => {
    const result = await getOnboardingState();
    if (result.success && result.state) setState(result.state);
  };
  const run = (fn: () => Promise<void>) => startTransition(async () => { await fn(); });
  const fail = (error?: string, code?: string): void => { toast.error(code ? googleErrorMessage(code, isAr) : error || (isAr ? 'تعذر تنفيذ الخطوة.' : 'Step failed.')); };

  if (!state) {
    return (
      <section id="google-connect" className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-5 text-sm">
        {isAr ? 'تعذر تحميل حالة الإعداد. حدّث الصفحة أو تأكد من تطبيق migration الإعداد على قاعدة البيانات.' : 'Could not load onboarding state. Refresh or verify the onboarding migration.'}
      </section>
    );
  }

  const google = state.google;
  return (
    <section id="google-connect" className="space-y-5 rounded-2xl border border-orange-500/30 bg-white p-5 shadow-sm dark:bg-zinc-900">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-extrabold">{isAr ? 'إعداد الشركة وربط Google' : 'Company setup and Google connection'}</h2>
          <p className="mt-1 text-xs leading-relaxed text-zinc-500">
            {isAr
              ? 'نقرأ تقييمات الفروع التي تختارها فقط لمطابقتها بموظفيك. لا نرد تلقائيًا على التقييمات، ويمكنك فصل الربط في أي وقت. اطلب من العميل تقييمًا صادقًا؛ مكافأة الموظف ليست مقابل نجوم من العميل.'
              : 'We read reviews only from locations you select to match employees. We do not auto-reply, and you can disconnect anytime. Ask customers for honest reviews; employee rewards are not payment for stars.'}
          </p>
        </div>
        <span className="rounded-lg bg-orange-500/15 px-3 py-1 text-xs font-bold text-orange-600">{state.percent}%</span>
      </div>

      <div className="h-2 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
        <div className="h-full bg-orange-500 transition-all" style={{ width: `${state.percent}%` }} />
      </div>
      <ol className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {state.steps.map((step) => (
          <li key={step.key} className="flex items-center gap-2 rounded-xl border border-zinc-200 px-3 py-2 text-xs font-semibold dark:border-zinc-800">
            {step.done ? <CheckCircle2 className="h-4 w-4 text-emerald-500" /> : <Circle className="h-4 w-4 text-zinc-400" />}
            {STEP_LABELS[step.key][isAr ? 0 : 1]}
            {state.nextStep === step.key && <span className="ms-auto text-orange-500">{isAr ? 'التالي' : 'Next'}</span>}
          </li>
        ))}
      </ol>

      <div className="grid gap-4 lg:grid-cols-2">
        <form className="space-y-3 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800" onSubmit={(e) => { e.preventDefault(); run(async () => {
          const result = await updateOnboardingBasics({
            currencyCode: basics.currencyCode,
            rewardPerReview: Number(basics.rewardPerReview),
            maxDailyClaims: Number(basics.maxDailyClaims),
            timezone: basics.timezone,
            firstBranchName: basics.firstBranchName,
          });
          if (!result.success) return fail(result.error);
          toast.success(isAr ? 'تم حفظ بيانات الإعداد.' : 'Setup basics saved.'); await refresh();
        }); }}>
          <h3 className="text-sm font-bold">{isAr ? '1) أساسيات الشركة' : '1) Company basics'}</h3>
          <div className="grid grid-cols-2 gap-2">
            <label className="text-xs">{isAr ? 'العملة' : 'Currency'}<input className="mt-1 w-full rounded-lg border px-3 py-2 dark:bg-zinc-950" value={basics.currencyCode} onChange={(e) => setBasics({ ...basics, currencyCode: e.target.value.toUpperCase() })} maxLength={3} required /></label>
            <label className="text-xs">{isAr ? 'مكافأة التقييم' : 'Reward'}<input type="number" min="0" step="0.01" className="mt-1 w-full rounded-lg border px-3 py-2 dark:bg-zinc-950" value={basics.rewardPerReview} onChange={(e) => setBasics({ ...basics, rewardPerReview: e.target.value })} required /></label>
            <label className="text-xs">{isAr ? 'حد claims اليومي' : 'Daily claim limit'}<input type="number" min="1" max="1000" className="mt-1 w-full rounded-lg border px-3 py-2 dark:bg-zinc-950" value={basics.maxDailyClaims} onChange={(e) => setBasics({ ...basics, maxDailyClaims: e.target.value })} required /></label>
            <label className="text-xs">{isAr ? 'المنطقة الزمنية' : 'Timezone'}<input className="mt-1 w-full rounded-lg border px-3 py-2 dark:bg-zinc-950" value={basics.timezone} onChange={(e) => setBasics({ ...basics, timezone: e.target.value })} required /></label>
          </div>
          <label className="block text-xs">{isAr ? 'اسم الفرع الأول' : 'First branch name'}<input className="mt-1 w-full rounded-lg border px-3 py-2 dark:bg-zinc-950" value={basics.firstBranchName} onChange={(e) => setBasics({ ...basics, firstBranchName: e.target.value })} required /></label>
          <button disabled={pending} className="rounded-xl bg-orange-500 px-4 py-2 text-xs font-bold text-white disabled:opacity-50">{isAr ? 'حفظ الأساسيات' : 'Save basics'}</button>
        </form>

        <div className="space-y-3 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
          <h3 className="flex items-center gap-2 text-sm font-bold"><ShieldCheck className="h-4 w-4 text-orange-500" />{isAr ? '2) Google والفروع والمزامنة' : '2) Google, locations, sync'}</h3>
          <p className="text-xs text-zinc-500">
            {google.connected
              ? `${isAr ? 'متصل بصلاحية مزامنة' : 'Connected with sync access'}${google.email ? `: ${google.email}` : ''} · ${isAr ? 'فروع مختارة' : 'selected'}: ${google.selectedLocations}`
              : google.email
                ? (isAr ? 'يوجد إيميل سابق لكن لا توجد صلاحية مزامنة صالحة؛ أعد الربط.' : 'A previous email exists but sync access is invalid; reconnect.')
                : (isAr ? 'غير مربوط بعد.' : 'Not connected yet.')}
          </p>
          {google.lastSyncAt && <p className="text-xs text-zinc-500">{isAr ? 'آخر مزامنة' : 'Last sync'}: {new Date(google.lastSyncAt).toLocaleString(isAr ? 'ar-EG' : 'en')} · {google.lastSyncStatus} · {google.lastSyncCount ?? 0} {isAr ? 'تقييم جديد' : 'new reviews'}</p>}
          {google.lastSyncError && <p className="rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-600">{googleErrorMessage(google.lastSyncError, isAr)}</p>}
          <div className="flex flex-wrap gap-2">
            <a href={`/api/google/connect?companyId=${company.id}&returnTo=/dashboard`} className="inline-flex items-center gap-2 rounded-xl bg-orange-500 px-4 py-2 text-xs font-bold text-white"><Link2 className="h-4 w-4" />{google.connected ? (isAr ? 'إعادة ربط Google' : 'Reconnect Google') : (isAr ? 'ربط Google' : 'Connect Google')}</a>
            {google.connected && <button disabled={pending} onClick={() => run(async () => {
              const result = await discoverOnboardingGoogleLocations();
              if (!result.success) return fail(result.error, result.errorCode);
              setDiscovered(result.locations ?? []);
              setSelected(Object.fromEntries((result.locations ?? []).map((l) => [l.path, l.selected])));
            })} className="rounded-xl border px-4 py-2 text-xs font-bold disabled:opacity-50">{isAr ? 'اكتشاف الفروع' : 'Discover locations'}</button>}
            {google.connected && <button disabled={pending} onClick={() => run(async () => {
              const result = await syncOnboardingGoogleNow();
              if (!result.success) return fail(result.error, result.errorCode);
              toast.success(isAr ? `اكتملت المزامنة: ${result.synced ?? 0} تقييم جديد.` : `Sync complete: ${result.synced ?? 0} new reviews.`); await refresh();
            })} className="inline-flex items-center gap-2 rounded-xl border px-4 py-2 text-xs font-bold disabled:opacity-50"><RefreshCw className="h-4 w-4" />{isAr ? 'زامن الآن' : 'Sync now'}</button>}
            {google.connected && <button disabled={pending} onClick={() => { if (!window.confirm(isAr ? 'فصل Google؟ ستبقى التقييمات والفروع محفوظة.' : 'Disconnect Google? Reviews and branches will remain.')) return; run(async () => {
              const result = await disconnectOnboardingGoogle();
              if (!result.success) return fail(result.error);
              setDiscovered([]); toast.success(isAr ? 'تم فصل Google.' : 'Google disconnected.'); await refresh();
            }); }} className="inline-flex items-center gap-2 rounded-xl border border-red-500/40 px-4 py-2 text-xs font-bold text-red-600 disabled:opacity-50"><Unplug className="h-4 w-4" />{isAr ? 'فصل الربط' : 'Disconnect'}</button>}
          </div>
          {discovered.length > 0 && (
            <div className="space-y-2">
              {discovered.map((loc) => (
                <label key={loc.path} className="flex items-start gap-2 rounded-lg border px-3 py-2 text-xs dark:border-zinc-800">
                  <input type="checkbox" checked={Boolean(selected[loc.path])} onChange={(e) => setSelected({ ...selected, [loc.path]: e.target.checked })} />
                  <span><strong>{loc.title || loc.branchName || loc.path}</strong>{loc.address && <span className="block text-zinc-500">{loc.address}</span>}</span>
                </label>
              ))}
              <button disabled={pending} onClick={() => run(async () => {
                const selections = discovered.filter((l) => selected[l.path]).map((l) => ({ path: l.path, title: l.title, address: l.address, locationId: l.locationId, branchName: l.branchName || l.title || 'Google branch' }));
                const result = await saveOnboardingGoogleLocations({ selections });
                if (!result.success) return fail(result.error, result.errorCode);
                toast.success(isAr ? 'تم حفظ الفروع المختارة. اضغط «زامن الآن» للمزامنة الأولى.' : 'Selected locations saved. Press Sync now for first sync.'); await refresh();
              })} className="rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white disabled:opacity-50">{isAr ? 'حفظ اختيار الفروع' : 'Save location selection'}</button>
            </div>
          )}
        </div>

        <form className="space-y-3 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800" onSubmit={(e) => { e.preventDefault(); run(async () => {
          const result = await createEmployeeInvitation({ fullName: invite.fullName, email: invite.email, locationId: invite.locationId || null });
          if (!result.success) return fail(result.error);
          setInviteUrl(result.inviteUrl ?? ''); setInvite({ fullName: '', email: '', locationId: '' });
          toast.success(isAr ? 'تم إنشاء الدعوة. انسخ الرابط وأرسله للموظف.' : 'Invitation created. Copy and send the link.'); await refresh();
        }); }}>
          <h3 className="text-sm font-bold">{isAr ? '3) دعوة موظف آمنة' : '3) Secure employee invitation'}</h3>
          <input className="w-full rounded-lg border px-3 py-2 text-sm dark:bg-zinc-950" placeholder={isAr ? 'اسم الموظف' : 'Employee name'} value={invite.fullName} onChange={(e) => setInvite({ ...invite, fullName: e.target.value })} required />
          <input type="email" className="w-full rounded-lg border px-3 py-2 text-sm dark:bg-zinc-950" placeholder="employee@example.com" value={invite.email} onChange={(e) => setInvite({ ...invite, email: e.target.value })} required />
          <select className="w-full rounded-lg border px-3 py-2 text-sm dark:bg-zinc-950" value={invite.locationId} onChange={(e) => setInvite({ ...invite, locationId: e.target.value })}>
            <option value="">{isAr ? 'بدون فرع محدد' : 'No branch'}</option>
            {state.locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
          <button disabled={pending} className="inline-flex items-center gap-2 rounded-xl bg-orange-500 px-4 py-2 text-xs font-bold text-white disabled:opacity-50"><Send className="h-4 w-4" />{isAr ? 'إنشاء رابط دعوة 7 أيام' : 'Create 7-day invite link'}</button>
          {inviteUrl && <div className="flex gap-2"><input readOnly value={inviteUrl} className="min-w-0 flex-1 rounded-lg border px-3 py-2 text-xs dark:bg-zinc-950" /><button type="button" className="rounded-lg border px-3 text-xs font-bold" onClick={() => navigator.clipboard.writeText(inviteUrl)}>{isAr ? 'نسخ' : 'Copy'}</button></div>}
          <ul className="space-y-1 text-xs text-zinc-500">
            {state.invitations.slice(0, 5).map((inv) => (
              <li key={inv.id} className="flex flex-wrap items-center gap-2">
                <span>{inv.fullName} · {inv.email} · {inv.acceptedAt ? (isAr ? 'مقبولة' : 'accepted') : inv.revokedAt ? (isAr ? 'ملغاة' : 'revoked') : (isAr ? 'معلقة' : 'pending')}</span>
                {!inv.acceptedAt && !inv.revokedAt && <>
                  <button type="button" className="font-bold text-orange-600" onClick={() => run(async () => { const r = await resendEmployeeInvitation(inv.id); if (!r.success) return fail(r.error); setInviteUrl(r.inviteUrl ?? ''); await refresh(); })}>{isAr ? 'رابط جديد' : 'New link'}</button>
                  <button type="button" className="font-bold text-red-600" onClick={() => run(async () => { const r = await revokeEmployeeInvitation(inv.id); if (!r.success) return fail(r.error); await refresh(); })}>{isAr ? 'إلغاء' : 'Revoke'}</button>
                </>}
              </li>
            ))}
          </ul>
        </form>

        <div className="space-y-3 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
          <h3 className="text-sm font-bold">{isAr ? '4) Claim تجريبي موسوم' : '4) Labelled test claim'}</h3>
          <p className="text-xs leading-relaxed text-zinc-500">{isAr ? 'تجربة منفصلة تمامًا: لا نقاط، لا payroll، لا لوحة عائد، ولا قائمة قرارات.' : 'Fully separate: no points, payroll, ROI, or decision queue.'}</p>
          {state.testClaim ? (
            <div className="space-y-2 text-xs">
              <p className="rounded-lg bg-emerald-500/10 px-3 py-2 font-semibold text-emerald-700 dark:text-emerald-400">{isAr ? 'تجريبي' : 'Test'} · {state.testClaim.invoiceNumber} · {state.testClaim.status}</p>
              <button disabled={pending} onClick={() => run(async () => { const r = await hideOnboardingTestClaim(); if (!r.success) return fail(r.error); await refresh(); })} className="inline-flex items-center gap-2 rounded-xl border px-4 py-2 font-bold disabled:opacity-50"><Trash2 className="h-4 w-4" />{isAr ? 'إخفاء التجربة' : 'Hide test'}</button>
            </div>
          ) : (
            <button disabled={pending} onClick={() => run(async () => { const r = await runOnboardingTestClaim(); if (!r.success) return fail(r.error); toast.success(isAr ? 'اكتملت المطابقة التجريبية.' : 'Test match complete.'); await refresh(); })} className="rounded-xl bg-orange-500 px-4 py-2 text-xs font-bold text-white disabled:opacity-50">{isAr ? 'تشغيل التجربة' : 'Run test'}</button>
          )}
          {state.complete && <p className="rounded-lg bg-emerald-500/10 px-3 py-2 text-xs font-bold text-emerald-700 dark:text-emerald-400">{isAr ? 'الإعداد الأساسي مكتمل. تبقى هذه اللوحة في الإعدادات للفصل وإعادة الربط والمزامنة.' : 'Basic setup complete. This panel remains for disconnect, reconnect, and sync.'}</p>}
        </div>
      </div>
    </section>
  );
}
