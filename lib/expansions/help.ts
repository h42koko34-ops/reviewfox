// In-app help + support requests (later-expansions item 10). Pure logic.
// Articles describe only shipped features; support requests are internal,
// tagged with company + context, and sanitized so secrets / customer
// phones never reach the support queue. No response-time promise is made.

export interface HelpArticle {
  id: string;
  category: SupportCategory;
  titleAr: string;
  bodyAr: string;
  keywords: string[];
}

export const SUPPORT_CATEGORIES = [
  'setup', 'claim', 'review_queue', 'google_connect', 'replies', 'payroll', 'other',
] as const;
export type SupportCategory = (typeof SUPPORT_CATEGORIES)[number];

export const SUPPORT_CATEGORY_LABELS_AR: Record<SupportCategory, string> = {
  setup: 'الإعداد الأول',
  claim: 'مطالبة الموظف',
  review_queue: 'قائمة مراجعة المدير',
  google_connect: 'ربط Google',
  replies: 'مسودات الردود',
  payroll: 'الرواتب والتصدير',
  other: 'أخرى',
};

export const HELP_ARTICLES: HelpArticle[] = [
  {
    id: 'setup-first-steps', category: 'setup',
    titleAr: 'بدء الإعداد: الشركة والفروع والموظفون',
    bodyAr: 'أكمل خطوات الإعداد بالترتيب: بيانات الشركة، إضافة فرع واحد على الأقل، دعوة الموظفين، ثم ضبط قيمة المكافأة. كل خطوة تُحفظ فورًا ويمكن الرجوع لها لاحقًا من لوحة التحكم.',
    keywords: ['إعداد', 'بداية', 'فرع', 'موظفين', 'دعوة', 'مكافأة'],
  },
  {
    id: 'claim-how', category: 'claim',
    titleAr: 'كيف يسجّل الموظف مطالبة تقييم؟',
    bodyAr: 'الموظف يدخل اسم العميل ورقم الفاتورة من بوابته، ويمكنه مسح الفاتورة بالكاميرا لقراءة الاسم تلقائيًا. تُطابق المطالبة مع تقييم Google عند وصوله، وتظهر النتيجة في لوحة المدير.',
    keywords: ['مطالبة', 'claim', 'فاتورة', 'مسح', 'ocr', 'كاميرا', 'نقاط'],
  },
  {
    id: 'review-queue-decide', category: 'review_queue',
    titleAr: 'مراجعة المطالبات المعلقة واتخاذ قرار',
    bodyAr: 'من قائمة مراجعة المدير تظهر المطالبات التي تحتاج قرارًا مع سبب الاشتباه أو نقص المطابقة. الاعتماد يمنح النقاط، والرفض يغلق المطالبة، وكل قرار يُسجّل باسم المدير ووقته.',
    keywords: ['مراجعة', 'اعتماد', 'رفض', 'معلقة', 'اشتباه', 'قرار'],
  },
  {
    id: 'google-connect-steps', category: 'google_connect',
    titleAr: 'ربط حساب Google ومزامنة التقييمات',
    bodyAr: 'من إعدادات الشركة اربط حساب Google الذي يدير صفحة النشاط، واختر الفرع الصحيح. بعد الربط تتزامن التقييمات تلقائيًا، ويمكن تشغيل مزامنة يدوية من نفس الشاشة. إذا انتهت الصلاحية أعد الربط بنفس الحساب.',
    keywords: ['جوجل', 'google', 'ربط', 'مزامنة', 'تقييمات', 'صلاحية'],
  },
  {
    id: 'replies-drafts', category: 'replies',
    titleAr: 'مسودات ردود التقييمات باعتماد المدير',
    bodyAr: 'تُولّد مسودة رد لكل تقييم يحتاج ردًا. راجع المسودة وعدّلها ثم اعتمدها وانسخها يدويًا إلى Google؛ لا يُنشر أي رد تلقائيًا. يمكنك إيقاف الميزة أو ضبط حدودها من إعدادات الشركة.',
    keywords: ['ردود', 'مسودة', 'نسخ', 'اعتماد', 'ذكاء اصطناعي'],
  },
  {
    id: 'payroll-export', category: 'payroll',
    titleAr: 'كشف الرواتب وتصدير Excel',
    bodyAr: 'اختر الفترة من لوحة العائد، وسيظهر كشف مكافآت كل موظف بناءً على المطالبات المطابقة. التصدير إلى Excel متاح إذا كانت صلاحية التصدير مفعّلة لشركتك، والأرقام في الملف تطابق الشاشة.',
    keywords: ['رواتب', 'payroll', 'تصدير', 'اكسل', 'excel', 'مكافآت', 'فترة'],
  },
];

/** Arabic-insensitive normalization for simple search. */
export function normalizeArabic(text: string): string {
  return text
    .toLowerCase()
    .replace(/[ً-ٰٟ]/g, '')
    .replace(/[إأآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim();
}

export function searchHelp(query: string, articles: HelpArticle[] = HELP_ARTICLES): HelpArticle[] {
  const q = normalizeArabic(query ?? '');
  if (!q) return articles;
  const terms = q.split(' ').filter(Boolean);
  return articles
    .map((article) => {
      const haystack = normalizeArabic(
        `${article.titleAr} ${article.bodyAr} ${article.keywords.join(' ')}`,
      );
      const score = terms.reduce(
        (sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0,
      );
      return { article, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((r) => r.article);
}

// --- Support request sanitization ------------------------------------------

const SECRET_PATTERNS: RegExp[] = [
  /Bearer\s+\S+/gi,
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, // JWT
  /\b(sk-|rfx_|ghp_|github_pat_)[A-Za-z0-9_-]+/g,
  /enc:v1:\S+/g,
  /\b(password|passwd|token|secret|api[_-]?key)\s*[:=]\s*\S+/gi,
  /\b[0-9a-f]{40,}\b/gi, // long hex (keys/hashes)
];
const PHONE_PATTERN = /(?:\+?\d[\d\s-]{8,}\d)/g;
const EMAIL_PATTERN = /[\w.+-]+@[\w-]+\.[\w.]+/g;

export function sanitizeSupportText(text: string): string {
  let out = text ?? '';
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[محذوف]');
  out = out.replace(EMAIL_PATTERN, '[بريد محذوف]');
  out = out.replace(PHONE_PATTERN, (m) =>
    (m.replace(/\D/g, '').length >= 10 ? '[رقم محذوف]' : m));
  // Strip control chars except newline/tab; collapse excess blank lines.
  out = out.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

export interface SupportRequestInput {
  category: string;
  /** Screen/feature context, e.g. 'dashboard:payroll'. Short slug only. */
  context?: string | null;
  message: string;
}

export type SupportValidation =
  | { ok: true; value: { category: SupportCategory; context: string | null; message: string } }
  | { ok: false; errors: string[] };

export const SUPPORT_MESSAGE_MIN = 10;
export const SUPPORT_MESSAGE_MAX = 2000;

export function validateSupportRequest(input: SupportRequestInput): SupportValidation {
  const errors: string[] = [];
  if (!(SUPPORT_CATEGORIES as readonly string[]).includes(input.category)) {
    errors.push('UNKNOWN_CATEGORY');
  }
  const message = sanitizeSupportText(input.message ?? '');
  if (message.length < SUPPORT_MESSAGE_MIN) errors.push('MESSAGE_TOO_SHORT');
  if (message.length > SUPPORT_MESSAGE_MAX) errors.push('MESSAGE_TOO_LONG');
  let context: string | null = null;
  if (input.context) {
    context = sanitizeSupportText(String(input.context)).slice(0, 80);
    if (!/^[\w:./-]+$/.test(context)) errors.push('INVALID_CONTEXT');
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: { category: input.category as SupportCategory, context, message },
  };
}
