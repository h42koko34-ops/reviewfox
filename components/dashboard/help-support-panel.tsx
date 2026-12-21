'use client';

// In-app help + internal support (item 10). Self-contained Arabic RTL
// panel: coordinator wires onSubmitSupport to a server action that
// re-validates with validateSupportRequest and inserts via service role.
import { useMemo, useState, useTransition } from 'react';
import {
  HELP_ARTICLES, SUPPORT_CATEGORIES, SUPPORT_CATEGORY_LABELS_AR,
  searchHelp, validateSupportRequest, type SupportCategory,
} from '@/lib/expansions/help';

export interface HelpSupportPanelProps {
  /** Screen context slug, e.g. 'dashboard:payroll'. */
  context?: string;
  onSubmitSupport?: (input: {
    category: SupportCategory; context: string | null; message: string;
  }) => Promise<{ success: boolean; error?: string }>;
}

export function HelpSupportPanel({ context, onSubmitSupport }: HelpSupportPanelProps) {
  const [query, setQuery] = useState('');
  const [openId, setOpenId] = useState<string | null>(HELP_ARTICLES[0]?.id ?? null);
  const [category, setCategory] = useState<SupportCategory>('other');
  const [message, setMessage] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const articles = useMemo(() => searchHelp(query), [query]);

  const submit = () => {
    const validated = validateSupportRequest({ category, context, message });
    if (!validated.ok) {
      setFeedback(validated.errors.includes('MESSAGE_TOO_SHORT')
        ? 'اكتب وصفًا أوضح للمشكلة (10 أحرف على الأقل).'
        : 'تعذر إرسال الطلب، راجع البيانات وحاول مرة أخرى.');
      return;
    }
    if (!onSubmitSupport) {
      setFeedback('إرسال طلبات الدعم غير مفعّل بعد في هذه الشاشة.');
      return;
    }
    startTransition(async () => {
      const result = await onSubmitSupport(validated.value);
      if (result.success) {
        setMessage('');
        setFeedback('تم إرسال طلب الدعم. سيصلك الرد داخل التطبيق.');
      } else {
        setFeedback(result.error ?? 'تعذر إرسال الطلب، حاول مرة أخرى.');
      }
    });
  };

  return (
    <section dir="rtl" className="space-y-4 text-right">
      <header>
        <h2 className="text-lg font-semibold">المساعدة والدعم</h2>
        <p className="text-sm text-muted-foreground">
          أدلة سريعة للميزات المنشورة، أو أرسل طلب دعم داخليًا لفريق ReviewFox.
          لا تكتب كلمات مرور أو مفاتيح أو أرقام عملاء في الرسالة.
        </p>
      </header>

      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="ابحث في الأدلة… مثال: ربط جوجل"
        className="w-full rounded-md border px-3 py-2 text-sm"
        aria-label="بحث في أدلة المساعدة"
      />

      <div className="space-y-2">
        {articles.length === 0 && (
          <p className="text-sm text-muted-foreground">لا نتائج مطابقة. جرّب كلمة أخرى أو أرسل طلب دعم.</p>
        )}
        {articles.map((article) => (
          <div key={article.id} className="rounded-md border">
            <button
              type="button"
              className="w-full px-3 py-2 text-right text-sm font-medium"
              onClick={() => setOpenId(openId === article.id ? null : article.id)}
              aria-expanded={openId === article.id}
            >
              {article.titleAr}
            </button>
            {openId === article.id && (
              <p className="px-3 pb-3 text-sm leading-6 text-muted-foreground">{article.bodyAr}</p>
            )}
          </div>
        ))}
      </div>

      <form
        className="space-y-2 rounded-md border p-3"
        onSubmit={(e) => { e.preventDefault(); submit(); }}
      >
        <label className="block text-sm font-medium" htmlFor="support-category">نوع الطلب</label>
        <select
          id="support-category"
          value={category}
          onChange={(e) => setCategory(e.target.value as SupportCategory)}
          className="w-full rounded-md border px-3 py-2 text-sm"
        >
          {SUPPORT_CATEGORIES.map((c) => (
            <option key={c} value={c}>{SUPPORT_CATEGORY_LABELS_AR[c]}</option>
          ))}
        </select>
        <label className="block text-sm font-medium" htmlFor="support-message">وصف المشكلة</label>
        <textarea
          id="support-message"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          rows={4}
          maxLength={2000}
          placeholder="مثال: مزامنة التقييمات توقفت منذ أمس رغم إعادة الربط"
          className="w-full rounded-md border px-3 py-2 text-sm"
        />
        <button
          type="submit"
          disabled={pending}
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
        >
          {pending ? 'جارٍ الإرسال…' : 'إرسال طلب الدعم'}
        </button>
        {feedback && <p className="text-sm" role="status">{feedback}</p>}
      </form>
    </section>
  );
}
