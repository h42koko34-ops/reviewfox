// Pure alert logic shared by server actions, the notification center and
// tests. No external channel exists here: in-app only, by design.

export const NOTIFICATION_TYPES = [
  'negative_review',
  'claims_attention',
  'google_sync_failed',
  'invitation_expired',
  'onboarding_incomplete',
  'inactive_employees',
  'inactive_branches',
  'weekly_summary',
  'claim_matched',
  'claim_rejected',
  'daily_limit_near',
  'goal_reached',
  'reply_approved_not_copied',
  'reply_google_rejected',
  'billing_invoice_issued',
  'billing_due_soon',
  'billing_overdue',
  'billing_pilot_ending',
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];
export type NotificationPriority = 'critical' | 'high' | 'normal' | 'low';

export interface AppNotification {
  id: string;
  type: NotificationType;
  priority: NotificationPriority;
  params: Record<string, unknown>;
  actionPath: string;
  readAt: string | null;
  actedAt: string | null;
  createdAt: string;
}

export interface NotificationPreferences {
  disabledTypes: NotificationType[];
  mutedUntil: string | null;
  quietStart: number | null;
  quietEnd: number | null;
}

export const PRIORITY_ORDER: Record<NotificationPriority, number> = {
  critical: 0, high: 1, normal: 2, low: 3,
};

export function sortNotifications(list: AppNotification[]): AppNotification[] {
  return [...list].sort((a, b) =>
    PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]
    || b.createdAt.localeCompare(a.createdAt));
}

/** Quiet window may wrap midnight (22 -> 8). Equal start/end means off. */
export function isQuietHour(hour: number, start: number, end: number): boolean {
  if (start === end) return false;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

export function isNotificationType(value: unknown): value is NotificationType {
  return typeof value === 'string'
    && (NOTIFICATION_TYPES as readonly string[]).includes(value);
}

export function sanitizeDisabledTypes(values: unknown): NotificationType[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter(isNotificationType))];
}

export function sanitizeHour(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : null;
}

export function clampGoal(value: unknown): number {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? Math.min(100, Math.max(1, n)) : 5;
}

export function clampInactivityDays(value: unknown): number {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? Math.min(90, Math.max(1, n)) : 7;
}

export function goalProgress(matched: number, goal: number) {
  const safeGoal = clampGoal(goal);
  const safeMatched = Math.max(0, Math.trunc(matched) || 0);
  return {
    matched: safeMatched,
    goal: safeGoal,
    remaining: Math.max(0, safeGoal - safeMatched),
    percent: Math.min(100, Math.round((safeMatched / safeGoal) * 100)),
    reached: safeMatched >= safeGoal,
  };
}

/** Only in-app destinations a notification may open. */
export const ALLOWED_ACTION_PATHS = ['/dashboard', '/employee', '/employee/history'] as const;

export function safeActionPath(path: unknown): string {
  return typeof path === 'string'
    && (ALLOWED_ACTION_PATHS as readonly string[]).includes(path)
    ? path
    : '/dashboard';
}

const num = (params: Record<string, unknown>, key: string): number =>
  typeof params[key] === 'number' ? params[key] as number : 0;
const str = (params: Record<string, unknown>, key: string): string =>
  typeof params[key] === 'string' ? params[key] as string : '';

export interface NotificationCopy { title: string; reason: string; action: string }

/** Bilingual copy from safe params only (counts/stars/display names). */
export function notificationCopy(
  type: NotificationType,
  params: Record<string, unknown>,
  lang: 'ar' | 'en',
): NotificationCopy {
  const ar = lang === 'ar';
  switch (type) {
    case 'negative_review': {
      const branch = str(params, 'branchName');
      return {
        title: ar ? `تقييم سلبي جديد (${num(params, 'stars')} نجوم)` : `New negative review (${num(params, 'stars')} stars)`,
        reason: branch
          ? (ar ? `وصل في فرع ${branch} ويحتاج مراجعة سريعة.` : `Arrived at ${branch} and needs a quick review.`)
          : (ar ? 'وصل تقييم منخفض ويحتاج مراجعة سريعة.' : 'A low rating arrived and needs a quick review.'),
        action: ar ? 'راجع الآن' : 'Review now',
      };
    }
    case 'claims_attention':
      return {
        title: ar ? `${num(params, 'count')} مطالبة تنتظر قرارك` : `${num(params, 'count')} claims await your decision`,
        reason: ar ? 'تجاوزت مدة الانتظار المعتادة في قائمة المراجعة.' : 'They passed the usual waiting time in the review queue.',
        action: ar ? 'افتح قائمة المراجعة' : 'Open review queue',
      };
    case 'google_sync_failed':
      return {
        title: ar ? 'مزامنة Google توقفت' : 'Google sync stopped',
        reason: str(params, 'errorCode') === 'token_expired'
          ? (ar ? 'انتهت صلاحية الربط؛ أعد ربط Google لاستكمال المزامنة.' : 'The connection expired; reconnect Google to resume syncing.')
          : (ar ? 'فشلت آخر مزامنة؛ افتح الإعداد لمراجعة الربط.' : 'The last sync failed; open setup to check the connection.'),
        action: ar ? 'راجع الربط' : 'Check connection',
      };
    case 'invitation_expired':
      return {
        title: ar ? 'دعوة موظف انتهت صلاحيتها' : 'An employee invitation expired',
        reason: ar ? 'لم تُقبل الدعوة في وقتها؛ أرسل دعوة جديدة عند الحاجة.' : 'It was not accepted in time; send a new one if needed.',
        action: ar ? 'افتح الإعداد' : 'Open setup',
      };
    case 'onboarding_incomplete':
      return {
        title: ar ? 'إعداد شركتك لم يكتمل بعد' : 'Your company setup is not complete yet',
        reason: ar ? 'أكمل الخطوات المتبقية لتصل لأول مطابقة بثقة.' : 'Finish the remaining steps to reach a first match with confidence.',
        action: ar ? 'أكمل الإعداد' : 'Finish setup',
      };
    case 'inactive_employees':
      return {
        title: ar ? `${num(params, 'count')} موظف بلا نشاط منذ ${num(params, 'days')} أيام` : `${num(params, 'count')} employees inactive for ${num(params, 'days')} days`,
        reason: ar ? 'قد يحتاجون تذكيرًا بسيطًا أو مراجعة لجدولهم.' : 'They may need a gentle reminder or a schedule check.',
        action: ar ? 'راجع الفريق' : 'Review team',
      };
    case 'inactive_branches':
      return {
        title: ar ? `${num(params, 'count')} فرع بلا نشاط منذ ${num(params, 'days')} أيام` : `${num(params, 'count')} branches inactive for ${num(params, 'days')} days`,
        reason: ar ? 'تحقق أن الفرع يعمل وأن فريقه يسجل المطالبات.' : 'Check the branch is operating and its team records claims.',
        action: ar ? 'راجع الفروع' : 'Review branches',
      };
    case 'weekly_summary': {
      const best = str(params, 'bestEmployee');
      const branch = str(params, 'bestBranch');
      return {
        title: ar ? 'ملخص أسبوع شركتك' : 'Your company week in review',
        reason: ar
          ? `${num(params, 'reviews')} تقييم، ${num(params, 'matched')} مطابقة، ${num(params, 'pending')} معلقة، مكافآت ${num(params, 'rewards')}.${best ? ` الأفضل: ${best}.` : ''}${branch ? ` أفضل فرع: ${branch}.` : ''}`
          : `${num(params, 'reviews')} reviews, ${num(params, 'matched')} matched, ${num(params, 'pending')} pending, rewards ${num(params, 'rewards')}.${best ? ` Top: ${best}.` : ''}${branch ? ` Top branch: ${branch}.` : ''}`,
        action: ar ? 'افتح لوحة العائد' : 'Open ROI dashboard',
      };
    }
    case 'claim_matched':
      return {
        title: ar ? 'تمت مطابقة مطالبتك 🎉' : 'Your claim was matched 🎉',
        reason: ar ? 'أُضيفت نقطتك؛ راجع سجلك للتفاصيل.' : 'Your point was added; check your history for details.',
        action: ar ? 'افتح السجل' : 'Open history',
      };
    case 'claim_rejected':
      return {
        title: ar ? 'مطالبة لم تُقبل' : 'A claim was not accepted',
        reason: ar ? 'راجع السجل لمعرفة الحالة، واسأل مديرك عند الحاجة.' : 'Check your history for the status and ask your manager if needed.',
        action: ar ? 'افتح السجل' : 'Open history',
      };
    case 'daily_limit_near':
      return {
        title: ar ? 'اقتربت من حدك اليومي' : 'You are near your daily limit',
        reason: ar
          ? `استخدمت ${num(params, 'used')} من ${num(params, 'limit')} مطالبة اليوم.`
          : `You used ${num(params, 'used')} of ${num(params, 'limit')} claims today.`,
        action: ar ? 'افتح بوابتك' : 'Open your portal',
      };
    case 'reply_approved_not_copied':
      return {
        title: ar ? 'رد معتمد لم يُنسخ بعد' : 'An approved reply is not copied yet',
        reason: ar ? 'اعتمدت ردًا منذ أكثر من يوم؛ انسخه والصقه في Google لإنهائه.' : 'You approved a reply over a day ago; copy and paste it into Google to finish.',
        action: ar ? 'افتح الردود' : 'Open replies',
      };
    case 'reply_google_rejected':
      return {
        title: ar ? 'Google رفض ردًا منشورًا' : 'Google rejected a published reply',
        reason: ar ? 'راجع الرد وعدّله قبل إعادة المحاولة يدويًا.' : 'Review and edit the reply before retrying manually.',
        action: ar ? 'افتح الردود' : 'Open replies',
      };
    case 'billing_invoice_issued':
      return {
        title: ar ? 'صدرت فاتورة اشتراك جديدة' : 'A new subscription invoice was issued',
        reason: ar ? 'راجع الفاتورة وفروعها المحسوبة في تبويب الفوترة.' : 'Review the invoice and its billed branches in the billing tab.',
        action: ar ? 'افتح الفوترة' : 'Open billing',
      };
    case 'billing_due_soon':
      return {
        title: ar ? 'استحقاق فاتورة قريب' : 'An invoice is due soon',
        reason: ar ? 'موعد استحقاق فاتورة اشتراكك خلال أيام؛ راجعها في تبويب الفوترة.' : 'Your subscription invoice is due within days; review it in the billing tab.',
        action: ar ? 'افتح الفوترة' : 'Open billing',
      };
    case 'billing_overdue':
      return {
        title: ar ? 'فاتورة اشتراك متأخرة' : 'A subscription invoice is overdue',
        reason: ar ? 'تجاوزت فاتورة موعد استحقاقها؛ تواصل معنا لتسجيل الدفع اليدوي.' : 'An invoice passed its due date; contact us to record manual payment.',
        action: ar ? 'افتح الفوترة' : 'Open billing',
      };
    case 'billing_pilot_ending':
      return {
        title: ar ? 'فترة Pilot أو التجربة تقترب من الانتهاء' : 'Your Pilot or trial is ending soon',
        reason: ar ? 'راجع حالة اشتراكك وقرر الخطوة التالية قبل انتهاء الفترة.' : 'Review your subscription and decide the next step before it ends.',
        action: ar ? 'افتح الفوترة' : 'Open billing',
      };
    case 'goal_reached':
      return {
        title: ar ? 'حققت هدف الأسبوع 🏆' : 'You reached this week\'s goal 🏆',
        reason: ar
          ? `${num(params, 'matched')} مطابقة من هدف ${num(params, 'goal')}. أحسنت!`
          : `${num(params, 'matched')} matches of a ${num(params, 'goal')} goal. Well done!`,
        action: ar ? 'افتح بوابتك' : 'Open your portal',
      };
  }
}

export const ACHIEVEMENT_LABELS: Record<string, { ar: string; en: string }> = {
  first_match: { ar: 'أول مطابقة', en: 'First match' },
  weekly_goal: { ar: 'هدف الأسبوع', en: 'Weekly goal' },
  activity_streak_3: { ar: 'نشاط 3 أيام', en: '3 active days' },
};

/** Short human label per type, for aggregate measurement rows. Never raw keys. */
export const NOTIFICATION_TYPE_LABELS: Record<NotificationType, { ar: string; en: string }> = {
  negative_review: { ar: 'تقييم سلبي', en: 'Negative review' },
  claims_attention: { ar: 'مطالبات تنتظر قرارًا', en: 'Claims awaiting decision' },
  google_sync_failed: { ar: 'توقف مزامنة Google', en: 'Google sync stopped' },
  invitation_expired: { ar: 'دعوة منتهية', en: 'Expired invitation' },
  onboarding_incomplete: { ar: 'إعداد غير مكتمل', en: 'Incomplete setup' },
  inactive_employees: { ar: 'موظفون بلا نشاط', en: 'Inactive employees' },
  inactive_branches: { ar: 'فروع بلا نشاط', en: 'Inactive branches' },
  weekly_summary: { ar: 'الملخص الأسبوعي', en: 'Weekly summary' },
  claim_matched: { ar: 'مطابقة مطالبة', en: 'Claim matched' },
  claim_rejected: { ar: 'مطالبة غير مقبولة', en: 'Claim not accepted' },
  daily_limit_near: { ar: 'الاقتراب من الحد اليومي', en: 'Near daily limit' },
  goal_reached: { ar: 'تحقيق الهدف الأسبوعي', en: 'Weekly goal reached' },
  reply_approved_not_copied: { ar: 'رد معتمد لم يُنسخ', en: 'Approved reply not copied' },
  reply_google_rejected: { ar: 'رد رفضه Google', en: 'Reply rejected by Google' },
  billing_invoice_issued: { ar: 'فاتورة صادرة', en: 'Invoice issued' },
  billing_due_soon: { ar: 'استحقاق قريب', en: 'Due soon' },
  billing_overdue: { ar: 'فاتورة متأخرة', en: 'Overdue invoice' },
  billing_pilot_ending: { ar: 'انتهاء Pilot أو التجربة', en: 'Pilot/trial ending' },
};

export function notificationTypeLabel(type: string, lang: 'ar' | 'en'): string {
  if (isNotificationType(type)) return NOTIFICATION_TYPE_LABELS[type][lang];
  return lang === 'ar' ? 'تنبيه آخر' : 'Other alert';
}
