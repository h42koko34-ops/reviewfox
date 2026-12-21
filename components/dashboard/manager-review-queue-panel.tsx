'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { AlertTriangle, Check, ChevronLeft, ChevronRight, Loader2, ShieldAlert, Star, Undo2, X } from 'lucide-react';
import { toast } from 'sonner';
import { decideClaim, getManagerReviewQueue, resolveSuspiciousReview } from '@/app/dashboard/actions';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useLanguage } from '@/lib/i18n/language-context';
import {
  allowedDecisions,
  DECISION_REASONS,
  decisionRequiresReason,
  type DecisionReason,
  type ManagerDecision,
} from '@/lib/manager/review-queue';
import type { Company, Profile } from '@/lib/types/database';
import type {
  ManagerQueueCounts,
  ManagerQueueItem,
  ManagerQueueMetrics,
} from '@/lib/types/dashboard';

const PAGE_SIZE = 20;
const PRIORITY_STYLES = [
  'border-rose-500/40 bg-rose-500/10 text-rose-600',
  'border-amber-500/40 bg-amber-500/10 text-amber-600',
  'border-sky-500/40 bg-sky-500/10 text-sky-600',
  'border-zinc-400/40 bg-zinc-400/10 text-zinc-500',
];

const REASON_LABELS: Record<DecisionReason, { ar: string; en: string }> = {
  name_mismatch: { ar: 'اسم غير متطابق', en: 'Name mismatch' },
  invoice_unconvincing: { ar: 'فاتورة غير مقنعة', en: 'Invoice not convincing' },
  time_unreasonable: { ar: 'وقت غير منطقي', en: 'Unreasonable timing' },
  location_mismatch: { ar: 'موقع مختلف', en: 'Location mismatch' },
  duplicate_or_fabricated_review: { ar: 'تقييم مكرر أو مصطنع', en: 'Duplicate or fabricated review' },
  missing_information: { ar: 'معلومة ناقصة', en: 'Missing information' },
  verified_match: { ar: 'مطابقة موثقة', en: 'Verified match' },
  other: { ar: 'أخرى', en: 'Other' },
};

interface Props {
  company: Company;
  employees: Profile[];
  initialItems: ManagerQueueItem[];
  initialTotal: number;
  initialCounts?: ManagerQueueCounts;
  initialMetrics?: ManagerQueueMetrics;
}

export function ManagerReviewQueuePanel({
  company,
  employees,
  initialItems,
  initialTotal,
  initialCounts,
  initialMetrics,
}: Props) {
  const { t, dir } = useLanguage();
  const isAr = dir === 'rtl';
  const [items, setItems] = useState(initialItems);
  const [total, setTotal] = useState(initialTotal);
  const [counts, setCounts] = useState(initialCounts);
  const [metrics, setMetrics] = useState(initialMetrics);
  const [selectedId, setSelectedId] = useState(initialItems[0]?.id ?? null);
  const [status, setStatus] = useState('actionable');
  const [priority, setPriority] = useState('');
  const [employeeId, setEmployeeId] = useState('');
  const [search, setSearch] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [pendingDecision, setPendingDecision] = useState<ManagerDecision | 'resolved' | 'dismissed' | null>(null);
  const [reason, setReason] = useState<DecisionReason>('verified_match');
  const [note, setNote] = useState('');
  const [lastApprovedClaimId, setLastApprovedClaimId] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const openedAtRef = useRef(0);

  const selected = useMemo(
    () => items.find((item) => item.id === selectedId) ?? items[0] ?? null,
    [items, selectedId],
  );
  const selectedIndex = selected ? items.findIndex((item) => item.id === selected.id) : -1;

  useEffect(() => {
    openedAtRef.current = Date.now();
  }, [selected?.id]);

  const load = useCallback(
    (nextPage = page, overrides?: Partial<{ status: string; priority: string; employeeId: string; search: string; from: string; to: string }>) => {
      const filters = {
        status: overrides?.status ?? status,
        priority: overrides?.priority ?? priority,
        employeeId: overrides?.employeeId ?? employeeId,
        search: overrides?.search ?? search,
        from: overrides?.from ?? from,
        to: overrides?.to ?? to,
      };
      startTransition(async () => {
        const result = await getManagerReviewQueue({
          status: filters.status,
          priority: filters.priority === '' ? null : Number(filters.priority),
          employeeId: filters.employeeId || null,
          search: filters.search,
          from: filters.from ? new Date(filters.from).toISOString() : null,
          to: filters.to ? new Date(`${filters.to}T23:59:59`).toISOString() : null,
          limit: PAGE_SIZE,
          offset: nextPage * PAGE_SIZE,
        });
        if (!result.success || !result.items) {
          setError(result.error ?? (isAr ? 'تعذر تحميل قائمة المراجعة.' : 'Failed to load review queue.'));
          return;
        }
        setError(null);
        setItems(result.items);
        setTotal(result.total ?? result.items.length);
        setCounts(result.counts);
        setMetrics(result.metrics);
        setPage(nextPage);
        setSelectedId((current) =>
          result.items!.some((item) => item.id === current) ? current : result.items![0]?.id ?? null,
        );
      });
    },
    [employeeId, from, isAr, page, priority, search, status, to],
  );

  const moveSelection = useCallback(
    (delta: number) => {
      if (!items.length) return;
      const next = Math.min(items.length - 1, Math.max(0, selectedIndex + delta));
      setPendingDecision(null); setNote(''); setSelectedId(items[next].id);
    },
    [items, selectedIndex],
  );

  const beginDecision = useCallback(
    (decision: ManagerDecision | 'resolved' | 'dismissed') => {
      setPendingDecision(decision);
      setReason(
        decision === 'matched'
          ? 'verified_match'
          : decision === 'fraud_flagged'
            ? 'duplicate_or_fabricated_review'
            : 'missing_information',
      );
    },
    [],
  );

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (pendingDecision || isPending || !selected?.claim) {
        if (event.key.toLowerCase() === 'j') moveSelection(1);
        if (event.key.toLowerCase() === 'k') moveSelection(-1);
        return;
      }
      const key = event.key.toLowerCase();
      const allowed = allowedDecisions(selected.claim.status);
      if (key === 'a' && allowed.includes('matched')) beginDecision('matched');
      if (key === 'r' && allowed.includes('rejected')) beginDecision('rejected');
      if (key === 'f' && allowed.includes('fraud_flagged')) beginDecision('fraud_flagged');
      if (key === 'j') moveSelection(1);
      if (key === 'k') moveSelection(-1);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [beginDecision, isPending, moveSelection, pendingDecision, selected]);

  function afterHandled(handledId: string) {
    const remaining = items.filter((item) => item.id !== handledId);
    setItems(remaining);
    setTotal((value) => Math.max(0, value - 1));
    setSelectedId(remaining[Math.min(selectedIndex, remaining.length - 1)]?.id ?? null);
    setPendingDecision(null);
    if (remaining.length === 0 && page > 0) load(page - 1);
    else load(page);
  }

  function confirmDecision() {
    if (!selected || !pendingDecision) return;
    const decisionMs = Date.now() - openedAtRef.current;
    startTransition(async () => {
      const result =
        selected.itemType === 'claim' && selected.claim
          ? await decideClaim({
              claimId: selected.claim.id,
              to: pendingDecision as ManagerDecision,
              reason,
              note,
              decisionMs,
            })
          : await resolveSuspiciousReview({
              reviewId: selected.id,
              status: pendingDecision as 'resolved' | 'dismissed',
              reason,
              note,
            });
      if (!result.success) {
        toast.error(result.error ?? (isAr ? 'تعذر تنفيذ القرار.' : 'Decision failed.'));
        return;
      }
      toast.success(isAr ? 'تم تسجيل القرار.' : 'Decision recorded.');
      setLastApprovedClaimId(
        selected.claim && pendingDecision === 'matched' ? selected.claim.id : null,
      );
      afterHandled(selected.id);
    });
  }

  function undoApproval() {
    if (!lastApprovedClaimId) return;
    startTransition(async () => {
      const result = await decideClaim({
        claimId: lastApprovedClaimId,
        to: 'rejected',
        reason: 'other',
        note: isAr ? 'تراجع المدير عن القبول' : 'Manager undid approval',
      });
      if (!result.success) {
        toast.error(result.error ?? (isAr ? 'تعذر التراجع.' : 'Undo failed.'));
        return;
      }
      toast.success(isAr ? 'تم التراجع وسحب النقطة.' : 'Approval undone and point removed.');
      setLastApprovedClaimId(null);
      load(page);
    });
  }

  const formatDate = (value: string | null | undefined) =>
    value ? new Intl.DateTimeFormat(isAr ? 'ar-EG' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : '—';

  return (
    <section className="rounded-2xl border border-white/20 bg-white/60 p-4 shadow-xl backdrop-blur-xl dark:border-white/10 dark:bg-zinc-900/60 sm:p-6">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-extrabold text-zinc-900 dark:text-white">
            {isAr ? 'قائمة قرارات المدير' : 'Manager decision queue'}
          </h2>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            {isAr ? 'المشبوه والأقدم أولًا، مع سبب الأولوية والتقييم المقابل في بطاقة واحدة.' : 'Suspicious and oldest first, with priority reason and matching review in one card.'}
          </p>
        </div>
        {lastApprovedClaimId && (
          <Button variant="outline" onClick={undoApproval} disabled={isPending} className="gap-2">
            <Undo2 className="h-4 w-4" /> {isAr ? 'تراجع عن آخر قبول' : 'Undo last approval'}
          </Button>
        )}
      </div>

      {metrics && (
        <div className="mb-4 grid grid-cols-2 gap-2 text-center text-xs sm:grid-cols-4">
          {[
            [isAr ? 'قابلة للقرار' : 'Actionable', metrics.actionable],
            [isAr ? 'أقدم انتظار (ساعة)' : 'Oldest wait (h)', metrics.oldestWaitingHours],
            [isAr ? 'محسوم 24 ساعة' : 'Resolved 24h', metrics.resolved24h],
            [isAr ? 'وسيط القرار (ث)' : 'Median decision (s)', Math.round(metrics.decisionMedianMs / 100) / 10],
          ].map(([label, value]) => (
            <div key={String(label)} className="rounded-xl bg-zinc-100/80 p-3 dark:bg-zinc-800/60">
              <div className="text-base font-extrabold">{value}</div>
              <div className="text-zinc-500">{label}</div>
            </div>
          ))}
        </div>
      )}

      <div className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-6">
        <select aria-label={isAr ? 'الحالة' : 'Status'} value={status} onChange={(e) => { setStatus(e.target.value); load(0, { status: e.target.value }); }} className="h-9 rounded-lg border bg-white px-2 text-sm dark:bg-zinc-900">
          <option value="actionable">{isAr ? 'قابلة للقرار' : 'Actionable'}</option>
          <option value="fraud_flagged">{t.common.statusLabels.fraud_flagged}</option>
          <option value="needs_review">{t.common.statusLabels.needs_review}</option>
          <option value="pending">{t.common.statusLabels.pending}</option>
          <option value="suspicious_review">{isAr ? 'تقييم مشبوه بلا مطالبة' : 'Suspicious review only'}</option>
          <option value="matched">{t.common.statusLabels.matched}</option>
          <option value="rejected">{t.common.statusLabels.rejected}</option>
          <option value="all">{isAr ? 'الكل' : 'All'}</option>
        </select>
        <select aria-label={isAr ? 'الأولوية' : 'Priority'} value={priority} onChange={(e) => { setPriority(e.target.value); load(0, { priority: e.target.value }); }} className="h-9 rounded-lg border bg-white px-2 text-sm dark:bg-zinc-900">
          <option value="">{isAr ? 'كل الأولويات' : 'All priorities'}</option>
          {[0, 1, 2, 3].map((value) => <option key={value} value={value}>P{value}</option>)}
        </select>
        <select aria-label={isAr ? 'الموظف' : 'Employee'} value={employeeId} onChange={(e) => { setEmployeeId(e.target.value); load(0, { employeeId: e.target.value }); }} className="h-9 rounded-lg border bg-white px-2 text-sm dark:bg-zinc-900">
          <option value="">{isAr ? 'كل الموظفين' : 'All employees'}</option>
          {employees.map((employee) => <option key={employee.id} value={employee.id}>{employee.full_name}</option>)}
        </select>
        <Input value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && load(0)} placeholder={isAr ? 'بحث عميل/فاتورة/موظف' : 'Search client/invoice/employee'} />
        <Input type="date" aria-label={isAr ? 'من تاريخ' : 'From'} value={from} onChange={(e) => { setFrom(e.target.value); load(0, { from: e.target.value }); }} />
        <Input type="date" aria-label={isAr ? 'إلى تاريخ' : 'To'} value={to} onChange={(e) => { setTo(e.target.value); load(0, { to: e.target.value }); }} />
      </div>

      {counts && (
        <p className="mb-3 text-xs text-zinc-500">
          {isAr
            ? `إجمالي قابل للقرار ${counts.actionable} · احتيال ${counts.fraudFlagged} · مراجعة ${counts.needsReview} · معلقة ${counts.pending} · تقييم مشبوه بلا مطالبة ${counts.suspiciousUnlinked}`
            : `Actionable ${counts.actionable} · Fraud ${counts.fraudFlagged} · Review ${counts.needsReview} · Pending ${counts.pending} · Suspicious only ${counts.suspiciousUnlinked}`}
        </p>
      )}
      {error && <p className="mb-3 rounded-xl bg-rose-500/10 p-3 text-sm text-rose-600">{error}</p>}
      {isPending && <p className="mb-3 flex items-center gap-2 text-xs text-zinc-400"><Loader2 className="h-4 w-4 animate-spin" />{t.common.loading}</p>}

      {!selected ? (
        <p className="py-12 text-center text-sm text-zinc-500">
          {isAr ? 'لا توجد حالات مطابقة. جرّب تغيير الفلاتر أو انتظر مطالبات جديدة.' : 'No matching cases. Change filters or wait for new claims.'}
        </p>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(240px,340px)_1fr]">
          <div className="max-h-[720px] space-y-2 overflow-y-auto pe-1">
            {items.map((item) => (
              <button
                key={`${item.itemType}-${item.id}`}
                type="button"
                onClick={() => { setPendingDecision(null); setNote(''); setSelectedId(item.id); }}
                className={`w-full rounded-xl border p-3 text-start transition ${item.id === selected.id ? 'border-orange-500 bg-orange-500/10' : 'border-zinc-200 bg-white/60 hover:border-orange-300 dark:border-zinc-800 dark:bg-zinc-900/50'}`}
              >
                <div className="mb-1 flex items-center justify-between gap-2">
                  <Badge variant="outline" className={PRIORITY_STYLES[item.priority]}>P{item.priority}</Badge>
                  <span className="text-[11px] text-zinc-400">{formatDate(item.waitingSince)}</span>
                </div>
                <p className="text-sm font-bold">{item.claim?.expectedClientName ?? item.review?.reviewerName ?? '—'}</p>
                <p className="text-xs text-zinc-500">{item.claim ? `${item.claim.employeeName ?? '—'} · ${item.claim.invoiceNumber}` : (isAr ? 'تقييم مشبوه بلا مطالبة' : 'Suspicious review only')}</p>
                <p className="mt-1 text-xs text-zinc-500">{isAr ? item.priorityReason.ar : item.priorityReason.en}</p>
              </button>
            ))}
          </div>

          <article className="rounded-2xl border border-zinc-200 bg-white/80 p-4 dark:border-zinc-800 dark:bg-zinc-900/70">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Badge variant="outline" className={PRIORITY_STYLES[selected.priority]}>P{selected.priority}</Badge>
                {selected.claim && <Badge variant="outline">{t.common.statusLabels[selected.claim.status]}</Badge>}
                {selected.review?.isSuspicious && <Badge variant="outline" className="gap-1 border-rose-500/30 bg-rose-500/10 text-rose-600"><ShieldAlert className="h-3 w-3" />{t.dashboard.fraud.suspiciousBadge}</Badge>}
              </div>
              <p className="text-xs font-semibold text-zinc-500">{isAr ? selected.priorityReason.ar : selected.priorityReason.en}</p>
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              <div className="rounded-xl bg-zinc-100/80 p-4 dark:bg-zinc-800/60">
                <h3 className="mb-2 font-extrabold">{isAr ? 'المطالبة' : 'Claim'}</h3>
                {selected.claim ? (
                  <dl className="space-y-1 text-sm">
                    <div>{isAr ? 'الموظف' : 'Employee'}: <strong>{selected.claim.employeeName ?? '—'}</strong></div>
                    <div>{isAr ? 'العميل' : 'Client'}: {selected.claim.expectedClientName}</div>
                    <div>OCR: {selected.claim.ocrCapturedName ?? '—'}</div>
                    <div>{isAr ? 'الفاتورة' : 'Invoice'}: {selected.claim.invoiceNumber}</div>
                    <div>{isAr ? 'وقت الفاتورة' : 'Invoice time'}: {formatDate(selected.claim.invoiceTimestamp)}</div>
                    <div>{isAr ? 'المنطقة' : 'Zone'}: {selected.claim.locationZone ?? '—'}</div>
                    <div>{isAr ? 'أُنشئت' : 'Created'}: {formatDate(selected.claim.createdAt)}</div>
                    {selected.claim.serviceNotes && <div>{isAr ? 'ملاحظة' : 'Note'}: {selected.claim.serviceNotes}</div>}
                  </dl>
                ) : <p className="text-sm text-zinc-500">{isAr ? 'لا توجد مطالبة مرتبطة.' : 'No linked claim.'}</p>}
                {selected.employeeContext && (
                  <p className="mt-3 text-xs text-zinc-500">
                    {isAr
                      ? `سياق الموظف: نقاط ${selected.employeeContext.points}، تحذيرات ${selected.employeeContext.fraudWarnings}، آخر 30 يومًا ${selected.employeeContext.claims30d} مطالبة (${selected.employeeContext.matched30d} مقبولة، ${selected.employeeContext.rejected30d} مرفوضة، ${selected.employeeContext.fraud30d} احتيال)`
                      : `Employee: ${selected.employeeContext.points} points, ${selected.employeeContext.fraudWarnings} warnings, ${selected.employeeContext.claims30d} claims in 30d (${selected.employeeContext.matched30d} matched, ${selected.employeeContext.rejected30d} rejected, ${selected.employeeContext.fraud30d} fraud)`}
                  </p>
                )}
              </div>

              <div className="rounded-xl bg-zinc-100/80 p-4 dark:bg-zinc-800/60">
                <h3 className="mb-2 font-extrabold">{isAr ? 'التقييم الفعلي / المرشح' : 'Actual / candidate review'}</h3>
                {selected.review ? (
                  <div className="space-y-2 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <strong>{selected.review.reviewerName ?? '—'}</strong>
                      {selected.review.rating !== null && <span className="flex items-center gap-1 text-amber-500"><Star className="h-4 w-4 fill-amber-500" />{selected.review.rating}/5</span>}
                    </div>
                    <p>{selected.review.reviewText ?? '—'}</p>
                    <p className="text-xs text-zinc-500">{formatDate(selected.review.reviewDate)}</p>
                    {selected.review.candidateClaimId && !selected.review.matchedClaimId && (
                      <p className="text-xs font-bold text-sky-600">{isAr ? 'مرشح AI غير مؤكد، لم تُمنح نقطة بعد.' : 'Unconfirmed AI candidate; no point granted yet.'}</p>
                    )}
                    {selected.review.aiConfidence !== null ? (
                      <div className="rounded-lg bg-white/70 p-3 text-xs dark:bg-zinc-900/60">
                        <strong>{t.dashboard.fraud.confidenceLabel}: {selected.review.aiConfidence}%</strong>
                        <p className="mt-1 text-zinc-500">{isAr ? selected.review.aiReasoningAr : selected.review.aiReasoningEn}</p>
                      </div>
                    ) : (
                      <p className="text-xs text-zinc-500">{isAr ? 'تفسير AI وثقته غير متاحين لصلاحيتك الحالية.' : 'AI reasoning/confidence are not available for your permission.'}</p>
                    )}
                  </div>
                ) : <p className="text-sm text-zinc-500">{isAr ? 'لا يوجد تقييم مقابل بعد.' : 'No matching review yet.'}</p>}
              </div>
            </div>

            <div className="mt-3 rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
              <h3 className="mb-2 text-sm font-extrabold">{isAr ? 'مقارنة وإشارات خطر قابلة للتفسير' : 'Comparison and explainable risk signals'}</h3>
              <div className="flex flex-wrap gap-2">
                {selected.riskSignals.length === 0 && <span className="text-xs text-zinc-500">{isAr ? 'لا إشارات إضافية.' : 'No additional signals.'}</span>}
                {selected.riskSignals.map((signal) => (
                  <span key={signal.code} className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold ${signal.severity === 'danger' ? 'bg-rose-500/10 text-rose-600' : signal.severity === 'warning' ? 'bg-amber-500/10 text-amber-600' : 'bg-emerald-500/10 text-emerald-600'}`}>
                    {signal.severity !== 'info' && <AlertTriangle className="h-3 w-3" />}
                    {isAr ? signal.ar : signal.en}
                  </span>
                ))}
              </div>
              <p className="mt-2 text-[11px] text-zinc-400">{isAr ? 'الإشارة ليست إثبات احتيال ولا تعاقب الموظف تلقائيًا.' : 'A signal is not proof of fraud and never auto-punishes an employee.'}</p>
            </div>

            {selected.auditTrail.length > 0 && (
              <div className="mt-3 rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
                <h3 className="mb-2 text-sm font-extrabold">{isAr ? 'خط التدقيق' : 'Audit trail'}</h3>
                <ul className="space-y-1 text-xs text-zinc-500">
                  {selected.auditTrail.map((entry) => (
                    <li key={entry.id}>
                      {formatDate(entry.createdAt)} · {entry.actorName ?? (isAr ? 'النظام' : 'System')} · {entry.from ?? '—'} ← {entry.to ?? entry.action}
                      {entry.reason ? ` · ${entry.reason}` : ''}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {pendingDecision ? (
              <div className="sticky bottom-0 mt-4 rounded-2xl border border-orange-500/40 bg-white p-4 shadow-lg dark:bg-zinc-900">
                <p className="mb-2 text-sm font-extrabold">
                  {pendingDecision === 'matched' && (isAr ? `تأكيد القبول ومنح نقطة ومكافأة ${company.reward_per_review}؟` : `Approve and grant one point and reward ${company.reward_per_review}?`)}
                  {pendingDecision === 'rejected' && selected.claim?.status === 'matched' && (isAr ? 'تأكيد الرفض وسحب النقطة والمكافأة؟' : 'Reject and remove the point/reward?')}
                  {pendingDecision === 'rejected' && selected.claim?.status !== 'matched' && (isAr ? 'تأكيد رفض المطالبة؟' : 'Reject this claim?')}
                  {pendingDecision === 'fraud_flagged' && (isAr ? 'تأكيد تعليمها احتيالًا وإضافة تحذير للموظف؟' : 'Flag as fraud and add an employee warning?')}
                  {(pendingDecision === 'resolved' || pendingDecision === 'dismissed') && (isAr ? 'تأكيد إغلاق التقييم المشبوه مع سبب موثق؟' : 'Close this suspicious review with a documented reason?')}
                </p>
                <div className="grid gap-2 sm:grid-cols-2">
                  <select aria-label={isAr ? 'سبب القرار' : 'Decision reason'} value={reason} onChange={(e) => setReason(e.target.value as DecisionReason)} className="h-9 rounded-lg border bg-white px-2 text-sm dark:bg-zinc-900">
                    {DECISION_REASONS.map((value) => <option key={value} value={value}>{isAr ? REASON_LABELS[value].ar : REASON_LABELS[value].en}</option>)}
                  </select>
                  <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder={isAr ? 'ملاحظة قصيرة (إلزامية مع أخرى)' : 'Short note (required for Other)'} />
                </div>
                {selected.claim && (pendingDecision === 'matched' || pendingDecision === 'rejected' || pendingDecision === 'fraud_flagged') && decisionRequiresReason(selected.claim.status, pendingDecision) && (
                  <p className="mt-2 text-xs text-amber-600">{isAr ? 'سبب القرار إلزامي لهذا الإجراء.' : 'A decision reason is required for this action.'}</p>
                )}
                <div className="mt-3 flex gap-2">
                  <Button onClick={confirmDecision} disabled={isPending || (reason === 'other' && !note.trim())} className="min-h-11 flex-1">
                    {isAr ? 'تأكيد القرار' : 'Confirm decision'}
                  </Button>
                  <Button variant="outline" onClick={() => setPendingDecision(null)} disabled={isPending} className="min-h-11">
                    {t.common.cancel}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="sticky bottom-0 mt-4 flex flex-wrap gap-2 bg-white/90 py-2 backdrop-blur dark:bg-zinc-900/90">
                {selected.claim ? (
                  <>
                    {allowedDecisions(selected.claim.status).includes('matched') && (
                      <Button onClick={() => beginDecision('matched')} disabled={isPending} className="min-h-11 flex-1 bg-emerald-600 text-white hover:bg-emerald-700"><Check className="h-4 w-4" />{isAr ? 'قبول (A)' : 'Approve (A)'}</Button>
                    )}
                    {allowedDecisions(selected.claim.status).includes('rejected') && (
                      <Button variant="outline" onClick={() => beginDecision('rejected')} disabled={isPending} className="min-h-11 flex-1 border-rose-500/40 text-rose-600"><X className="h-4 w-4" />{isAr ? 'رفض (R)' : 'Reject (R)'}</Button>
                    )}
                    {allowedDecisions(selected.claim.status).includes('fraud_flagged') && (
                      <Button variant="outline" onClick={() => beginDecision('fraud_flagged')} disabled={isPending} className="min-h-11 flex-1 border-rose-600/50 text-rose-700"><ShieldAlert className="h-4 w-4" />{isAr ? 'احتيال (F)' : 'Fraud (F)'}</Button>
                    )}
                  </>
                ) : (
                  <>
                    <Button onClick={() => beginDecision('resolved')} disabled={isPending} className="min-h-11 flex-1">{isAr ? 'إغلاق كمعالج' : 'Close as resolved'}</Button>
                    <Button variant="outline" onClick={() => beginDecision('dismissed')} disabled={isPending} className="min-h-11 flex-1">{isAr ? 'تجاهل موثق' : 'Dismiss with reason'}</Button>
                  </>
                )}
              </div>
            )}
            <p className="mt-2 hidden text-[11px] text-zinc-400 lg:block">{isAr ? 'اختصارات: A قبول، R رفض، F احتيال، J/K تنقل. لا قبول جماعي للمشبوه.' : 'Shortcuts: A approve, R reject, F fraud, J/K navigate. No bulk approval for suspicious cases.'}</p>
          </article>
        </div>
      )}

      <div className="mt-4 flex items-center justify-between text-sm">
        <Button variant="outline" disabled={isPending || page === 0} onClick={() => load(page - 1)} className="gap-1">
          {isAr ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
          {isAr ? 'السابق' : 'Previous'}
        </Button>
        <span className="text-xs text-zinc-500">
          {isAr ? `صفحة ${page + 1} · إجمالي مطابق ${total}` : `Page ${page + 1} · ${total} matching`}
        </span>
        <Button variant="outline" disabled={isPending || (page + 1) * PAGE_SIZE >= total} onClick={() => load(page + 1)} className="gap-1">
          {isAr ? 'التالي' : 'Next'}
          {isAr ? <ChevronLeft className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </Button>
      </div>
    </section>
  );
}
