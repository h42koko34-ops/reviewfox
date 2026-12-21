'use client';

import { useCallback, useEffect, useState, useTransition } from 'react';
import { toast } from 'sonner';
import { useLanguage } from '@/lib/i18n/language-context';
import {
  approveReplyDraft,
  dismissReplyDraft,
  generateReplyDraft,
  getReplyQueue,
  markReplyCopied,
  saveReplyDraft,
  updateReplySettings,
  type ReplyQueueItem,
} from '@/app/dashboard/reply-actions';

// "Needs a reply" queue: AI draft -> manager edit/approve -> manual copy.
// Nothing is published to Google from here (separate future gate).

type Settings = {
  ai_replies_enabled: boolean; reply_kill_switch: boolean;
  reply_language: string; reply_tone: string;
  reply_signature: string | null; reply_contact_channel: string | null;
  reply_daily_limit: number; reply_monthly_limit: number;
  reply_monthly_budget_usd: number;
};

const ISSUE_LABELS: Record<string, { ar: string; en: string }> = {
  promise: { ar: 'وعد غير مسموح', en: 'Promise not allowed' },
  compensation: { ar: 'تعويض/خصم غير مسموح', en: 'Compensation/discount not allowed' },
  review_manipulation: { ar: 'طلب تغيير التقييم ممنوع', en: 'Asking to change the review is banned' },
  blame: { ar: 'لوم للعميل', en: 'Blames the customer' },
  profanity: { ar: 'لغة مسيئة', en: 'Offensive language' },
  legal_admission: { ar: 'اعتراف قانوني', en: 'Legal admission' },
  phone_number: { ar: 'رقم هاتف غير معتمد', en: 'Unapproved phone number' },
  email_address: { ar: 'بريد غير معتمد', en: 'Unapproved email' },
  unapproved_link: { ar: 'رابط غير معتمد', en: 'Unapproved link' },
  too_short: { ar: 'النص قصير جدًا', en: 'Too short' },
  too_long: { ar: 'النص طويل جدًا', en: 'Too long' },
  too_many_bytes: { ar: 'تجاوز حد Google', en: 'Over Google byte limit' },
};

export function ReviewRepliesPanel() {
  const { dir } = useLanguage();
  const isAr = dir === 'rtl';
  const [items, setItems] = useState<ReplyQueueItem[]>([]);
  const [counts, setCounts] = useState({ needsReply: 0, negativeNeedsReply: 0, approvedNotCopied: 0 });
  const [settings, setSettings] = useState<Settings | null>(null);
  const [metrics, setMetrics] = useState<Record<string, unknown> | null>(null);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [stars, setStars] = useState<number | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [, startTransition] = useTransition();

  const load = useCallback(async () => {
    const result = await getReplyQueue({ stars, limit: 20, offset: 0 });
    if (result.success) {
      setItems(result.items ?? []);
      if (result.counts) setCounts(result.counts);
      if (result.settings) setSettings(result.settings as Settings);
      setMetrics(result.metrics ?? null);
    }
    setLoaded(true);
  }, [stars]);

  useEffect(() => { startTransition(() => { void load(); }); }, [load]);

  const run = async (key: string, fn: () => Promise<{ success: boolean; error?: string }>, okMsg: string) => {
    setBusy(key);
    try {
      const result = await fn();
      if (result.success) { toast.success(okMsg); await load(); }
      else toast.error(result.error ?? (isAr ? 'حدث خطأ' : 'Something went wrong'));
    } finally { setBusy(null); }
  };

  const copyDraft = async (draftId: string) => {
    setBusy(`copy-${draftId}`);
    try {
      const result = await markReplyCopied({ draftId });
      if (result.success && result.text) {
        await navigator.clipboard.writeText(result.text).catch(() => undefined);
        toast.success(isAr
          ? 'نُسخ الرد المعتمد. الصقه يدويًا في Google — لم يُنشر تلقائيًا.'
          : 'Approved reply copied. Paste it into Google manually — nothing was published automatically.');
        await load();
      } else toast.error(result.error ?? 'Error');
    } finally { setBusy(null); }
  };

  const saveSettings = async (patch: Partial<Settings>) => {
    if (!settings) return;
    const next = { ...settings, ...patch };
    setSettings(next);
    await run('settings', () => updateReplySettings({
      enabled: next.ai_replies_enabled, killSwitch: next.reply_kill_switch,
      language: next.reply_language, tone: next.reply_tone,
      signature: next.reply_signature ?? '', contactChannel: next.reply_contact_channel ?? '',
      dailyLimit: next.reply_daily_limit, monthlyLimit: next.reply_monthly_limit,
      monthlyBudgetUsd: Number(next.reply_monthly_budget_usd),
    }), isAr ? 'حُفظت إعدادات الردود' : 'Reply settings saved');
  };

  if (!loaded) return <p className="text-sm text-zinc-500">{isAr ? 'جارٍ التحميل…' : 'Loading…'}</p>;

  return (
    <div id="replies" className="space-y-4">
      <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 shadow-sm">
        <h2 className="text-base font-extrabold text-zinc-900 dark:text-white">
          {isAr ? 'يحتاج ردًا' : 'Needs a reply'}
          <span className="ms-2 text-sm font-bold text-orange-500">
            {counts.needsReply} {isAr ? 'تقييم' : 'reviews'}
            {counts.negativeNeedsReply > 0 && ` · ${counts.negativeNeedsReply} ${isAr ? 'سلبي' : 'negative'}`}
            {counts.approvedNotCopied > 0 && ` · ${counts.approvedNotCopied} ${isAr ? 'معتمد لم يُنسخ' : 'approved, not copied'}`}
          </span>
        </h2>
        <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
          {isAr
            ? 'مسودة AI عند طلبك فقط، تعتمدها بنفسك ثم تنسخها يدويًا إلى Google. لا يُنشر أي رد تلقائيًا.'
            : 'AI drafts on your request only; you approve, then copy manually into Google. Nothing is published automatically.'}
        </p>
        {metrics && Number(metrics.drafts ?? 0) > 0 && (
          <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
            {isAr ? 'جودة المسودات' : 'Draft quality'}: {String(metrics.approved ?? 0)}/{String(metrics.drafts ?? 0)}{' '}
            {isAr ? 'معتمدة' : 'approved'} · {isAr ? 'تكلفة تقديرية' : 'est. cost'} ${Number(metrics.totalEstCostUsd ?? 0).toFixed(4)}
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          {[null, 1, 2, 3, 4, 5].map((s) => (
            <button key={String(s)} type="button" onClick={() => setStars(s)}
              className={`min-h-[44px] rounded-lg px-3 text-xs font-bold ${stars === s ? 'bg-orange-500 text-white' : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300'}`}>
              {s === null ? (isAr ? 'الكل' : 'All') : `${s}★`}
            </button>
          ))}
        </div>
        {settings && (
          <div className="mt-4 flex flex-wrap items-center gap-3 text-xs font-bold text-zinc-600 dark:text-zinc-300">
            <label className="flex min-h-[44px] items-center gap-2">
              <input type="checkbox" checked={settings.ai_replies_enabled}
                onChange={(e) => void saveSettings({ ai_replies_enabled: e.target.checked })} />
              {isAr ? 'تفعيل مسودات AI' : 'Enable AI drafts'}
            </label>
            <label className="flex min-h-[44px] items-center gap-2">
              <input type="checkbox" checked={settings.reply_kill_switch}
                onChange={(e) => void saveSettings({ reply_kill_switch: e.target.checked })} />
              {isAr ? 'إيقاف طارئ للتوليد' : 'Generation kill switch'}
            </label>
            <select aria-label={isAr ? 'لغة الرد' : 'Reply language'} value={settings.reply_language}
              onChange={(e) => void saveSettings({ reply_language: e.target.value })}
              className="min-h-[44px] rounded-lg bg-zinc-100 dark:bg-zinc-800 px-2">
              <option value="auto">{isAr ? 'لغة التقييم' : 'Review language'}</option>
              <option value="ar">العربية</option>
              <option value="en">English</option>
            </select>
            <select aria-label={isAr ? 'نبرة الرد' : 'Reply tone'} value={settings.reply_tone}
              onChange={(e) => void saveSettings({ reply_tone: e.target.value })}
              className="min-h-[44px] rounded-lg bg-zinc-100 dark:bg-zinc-800 px-2">
              <option value="warm">{isAr ? 'ودودة' : 'Warm'}</option>
              <option value="formal">{isAr ? 'رسمية' : 'Formal'}</option>
              <option value="concise">{isAr ? 'مختصرة' : 'Concise'}</option>
            </select>
          </div>
        )}
      </div>

      {items.length === 0 && (
        <p className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 text-sm text-zinc-500">
          {isAr ? 'لا تقييمات بلا رد حاليًا 🎉' : 'No unanswered reviews right now 🎉'}
        </p>
      )}

      {items.map(({ review, branchName, draft }) => {
        const reviewId = review.id as string;
        const draftId = draft?.id as string | undefined;
        const draftText = draftId ? (edits[draftId] ?? (draft?.final_text as string)) : '';
        const issues = (draft?.validation_issues as string[] | undefined) ?? [];
        return (
          <article key={reviewId} className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 shadow-sm">
            <header className="flex flex-wrap items-center gap-2 text-xs font-bold text-zinc-500">
              <span className="text-orange-500">{'★'.repeat(Number(review.rating ?? 0))}</span>
              <span>{String(review.reviewer_name ?? '')}</span>
              {branchName && <span>· {branchName}</span>}
              {review.owner_reply_state === 'REJECTED' && (
                <span className="text-red-500">{isAr ? 'Google رفض الرد السابق' : 'Google rejected the previous reply'}</span>
              )}
              {draft?.escalation ? (
                <span className="text-red-500">{isAr ? '⚠ حالة حساسة: راجع بعناية قبل الاعتماد' : '⚠ Sensitive case: review carefully before approving'}</span>
              ) : null}
            </header>
            <p className="mt-2 text-sm text-zinc-800 dark:text-zinc-100">
              {String(review.review_text ?? '') || (isAr ? '(تقييم بلا نص)' : '(no text)')}
            </p>

            {!draft && (
              <button type="button" disabled={busy === `gen-${reviewId}` || !settings?.ai_replies_enabled}
                onClick={() => void run(`gen-${reviewId}`, () => generateReplyDraft({ reviewId }),
                  isAr ? 'جهزت المسودة' : 'Draft ready')}
                className="mt-3 min-h-[44px] rounded-lg bg-orange-500 px-4 text-sm font-bold text-white disabled:opacity-50">
                {isAr ? 'اقترح ردًا' : 'Suggest a reply'}
              </button>
            )}

            {draft && draftId && (
              <div className="mt-3 space-y-2">
                <label className="block text-xs font-bold text-zinc-500" htmlFor={`draft-${draftId}`}>
                  {isAr ? 'مسودة الرد (قابلة للتعديل)' : 'Reply draft (editable)'}
                  {' · '}{String(draft.status)}
                </label>
                <textarea id={`draft-${draftId}`} value={draftText} rows={3}
                  onChange={(e) => setEdits((prev) => ({ ...prev, [draftId]: e.target.value }))}
                  className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 p-3 text-sm text-zinc-900 dark:text-white" />
                <p className="text-xs text-zinc-400">{draftText.length}/600</p>
                {issues.length > 0 && (
                  <ul className="text-xs font-bold text-red-500">
                    {issues.map((code) => (
                      <li key={code}>⚠ {ISSUE_LABELS[code]?.[isAr ? 'ar' : 'en'] ?? code}</li>
                    ))}
                  </ul>
                )}
                <div className="flex flex-wrap gap-2">
                  <button type="button" disabled={busy === `gen-${reviewId}`}
                    onClick={() => void run(`gen-${reviewId}`, () => generateReplyDraft({ reviewId }),
                      isAr ? 'أعدت الصياغة' : 'Rephrased')}
                    className="min-h-[44px] rounded-lg bg-zinc-100 dark:bg-zinc-800 px-3 text-xs font-bold">
                    {isAr ? 'إعادة صياغة' : 'Rephrase'}
                  </button>
                  <button type="button" disabled={busy === `save-${draftId}`}
                    onClick={() => void run(`save-${draftId}`, () => saveReplyDraft({ draftId, finalText: draftText }),
                      isAr ? 'حُفظ التعديل' : 'Edit saved')}
                    className="min-h-[44px] rounded-lg bg-zinc-100 dark:bg-zinc-800 px-3 text-xs font-bold">
                    {isAr ? 'حفظ التعديل' : 'Save edit'}
                  </button>
                  {draft.status === 'draft' && (
                    <button type="button" disabled={busy === `approve-${draftId}`}
                      onClick={() => void run(`approve-${draftId}`,
                        () => approveReplyDraft({ draftId, escalationAck: Boolean(draft.escalation) }),
                        isAr ? 'اعتُمد الرد' : 'Reply approved')}
                      className="min-h-[44px] rounded-lg bg-emerald-600 px-3 text-xs font-bold text-white">
                      {isAr ? 'اعتماد النص' : 'Approve text'}
                    </button>
                  )}
                  {(draft.status === 'approved' || draft.status === 'copied') && (
                    <button type="button" disabled={busy === `copy-${draftId}`}
                      onClick={() => void copyDraft(draftId)}
                      className="min-h-[44px] rounded-lg bg-orange-500 px-3 text-xs font-bold text-white">
                      {isAr ? 'نسخ للصق في Google' : 'Copy for Google'}
                    </button>
                  )}
                  <button type="button" disabled={busy === `dismiss-${draftId}`}
                    onClick={() => void run(`dismiss-${draftId}`,
                      () => dismissReplyDraft({ draftId, reason: isAr ? 'تجاهل من المدير' : 'Dismissed by manager' }),
                      isAr ? 'تم التجاهل' : 'Dismissed')}
                    className="min-h-[44px] rounded-lg bg-zinc-100 dark:bg-zinc-800 px-3 text-xs font-bold text-zinc-500">
                    {isAr ? 'تجاهل' : 'Dismiss'}
                  </button>
                </div>
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}
