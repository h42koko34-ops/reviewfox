// Deterministic review-topic analysis (later-expansions item 1).
//
// Pure functions, no I/O, no AI: a review is matched against Arabic/English
// keyword stems for five operational topics. Aggregation returns counts and
// star averages only — raw review text, names, phones, or any other field of
// the input rows never appear in the output. Conclusions are hidden below a
// minimum sample so a handful of reviews cannot read as a trend.

export type ReviewTopicKey =
  | 'waiting'
  | 'price'
  | 'quality'
  | 'staff'
  | 'cleanliness'
  | 'other';

export const REVIEW_TOPIC_KEYS: ReviewTopicKey[] = [
  'waiting', 'price', 'quality', 'staff', 'cleanliness', 'other',
];

export const REVIEW_TOPIC_LABELS: Record<ReviewTopicKey, { ar: string; en: string }> = {
  waiting: { ar: 'الانتظار وسرعة الخدمة', en: 'Waiting & speed' },
  price: { ar: 'السعر والقيمة', en: 'Price & value' },
  quality: { ar: 'الجودة', en: 'Quality' },
  staff: { ar: 'التعامل والموظفون', en: 'Staff & treatment' },
  cleanliness: { ar: 'النظافة', en: 'Cleanliness' },
  other: { ar: 'أخرى', en: 'Other' },
};

/** Default minimum reviews before any topic conclusion is shown. */
export const DEFAULT_MIN_TOPIC_SAMPLE = 10;

export interface ReviewTopicInput {
  text?: string | null;
  rating?: number | null;
  branchId?: string | null;
  createdAt?: string | Date | null;
}

export interface ReviewTopicStat {
  topic: ReviewTopicKey;
  labelAr: string;
  labelEn: string;
  /** Reviews mentioning this topic (a review may count in several topics). */
  count: number;
  /** count / totalReviews, 0..1. Shares may sum above 1 (multi-label). */
  share: number;
  /** Reviews in this topic that carried a usable 1..5 rating. */
  ratedCount: number;
  avgRating: number | null;
  /** Rated reviews in this topic with rating <= 2. */
  negativeCount: number;
  /** negativeCount / ratedCount, 0..1 (null when nothing was rated). */
  negativeShare: number | null;
}

export interface ReviewTopicsAggregate {
  totalReviews: number;
  minSample: number;
  /** False when totalReviews < minSample; topics is then empty (hidden). */
  sufficientSample: boolean;
  /** Per-topic stats sorted by count desc; empty below the sample threshold. */
  topics: ReviewTopicStat[];
  /** Same aggregate per branchId, each branch gated by the same threshold. */
  byBranch: { branchId: string; totalReviews: number; sufficientSample: boolean; topics: ReviewTopicStat[] }[];
}

export interface AggregateReviewTopicsOptions {
  minSample?: number;
  branchId?: string | null;
  from?: string | Date | null;
  to?: string | Date | null;
}

/**
 * Normalizes Arabic/English text for keyword matching: strips diacritics and
 * tatweel, folds letter variants (إأآ→ا, ة→ه, ى→ي, ؤ→و, ئ→ي), converts
 * Arabic-Indic digits, lowercases Latin, and turns punctuation into spaces.
 * Exported so the CSV importer can share the same normalization.
 */
export function normalizeForMatching(value: string): string {
  return value
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[إأآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Keyword stems per topic, written pre-normalization and normalized once at
// module load. Arabic stems match as substrings (الانتظار contains انتظار);
// English stems match at a word start (wait → waiting/waited, clean →
// cleanliness) so "counter" does not trip a short stem.
const TOPIC_KEYWORDS: Record<Exclude<ReviewTopicKey, 'other'>, string[]> = {
  waiting: [
    'انتظار', 'انتظرنا', 'انتظرت', 'بطيء', 'بطيئه', 'بطء', 'تأخير', 'اتأخر',
    'تأخر', 'زحمة', 'زحمه', 'طابور', 'دورنا', 'ساعة كاملة', 'وقت طويل',
    'طولنا', 'مستني', 'استنينا', 'سرعة الخدمة', 'سريع جدا', 'سريعة',
    'wait', 'slow', 'delay', 'queue', 'long time', 'took forever', 'fast service',
    'quick service', 'on time', 'late',
  ],
  price: [
    'سعر', 'أسعار', 'اسعار', 'غالي', 'غالية', 'رخيص', 'خصم', 'تكلفة',
    'فلوس', 'قيمة مقابل', 'يستاهل', 'مبالغ', 'أوفر', 'عرض سعر',
    'price', 'expensive', 'cheap', 'cost', 'discount', 'value for money',
    'overpriced', 'affordable', 'worth it', 'bill',
  ],
  quality: [
    'جودة', 'جوده', 'طعم', 'لذيذ', 'أكل', 'اكل', 'منتج', 'خامة', 'خامه',
    'ممتاز', 'رائع', 'سيئ', 'سيء', 'رديء', 'بايظ', 'خربان', 'مكسور',
    'طازج', 'بارد', 'سخن', 'مستوى', 'تجربة', 'تجربه',
    'quality', 'taste', 'tasty', 'delicious', 'food', 'product', 'broken',
    'fresh', 'cold food', 'excellent', 'terrible', 'awful', 'amazing',
    'experience', 'material',
  ],
  staff: [
    'موظف', 'موظفة', 'موظفه', 'تعامل', 'معاملة', 'معامله', 'أسلوب',
    'اسلوب', 'محترم', 'محترمة', 'ذوق', 'مهذب', 'وقح', 'عصبي', 'ابتسامة',
    'ابتسامه', 'استقبال', 'خدمة العملاء', 'الكاشير', 'الويتر', 'العامل',
    'staff', 'employee', 'rude', 'friendly', 'polite', 'helpful',
    'customer service', 'cashier', 'waiter', 'attitude', 'welcoming',
    'unprofessional', 'professional',
  ],
  cleanliness: [
    'نظافة', 'نظافه', 'نظيف', 'نظيفة', 'وسخ', 'وسخة', 'قذر', 'قذارة',
    'حمام', 'تراب', 'ريحة وحشة', 'رائحة', 'تعقيم', 'معقم', 'زبالة',
    'clean', 'dirty', 'hygiene', 'hygienic', 'bathroom', 'toilet',
    'smell', 'tidy', 'messy', 'sanitized', 'spotless',
  ],
};

const NORMALIZED_KEYWORDS: { topic: Exclude<ReviewTopicKey, 'other'>; stems: string[] }[] =
  (Object.entries(TOPIC_KEYWORDS) as [Exclude<ReviewTopicKey, 'other'>, string[]][]).map(
    ([topic, words]) => ({ topic, stems: words.map(normalizeForMatching).filter(Boolean) }),
  );

function stemMatches(normalizedText: string, paddedText: string, stem: string): boolean {
  if (/^[a-z0-9 ]+$/.test(stem)) {
    // Latin stem: must start a word (wait → waiting), phrases match whole.
    return paddedText.includes(` ${stem}`);
  }
  // Arabic stem: substring, so prefixes/suffixes (ال، نا، ت) still match.
  return normalizedText.includes(stem);
}

/** Scores per topic for one review text (0 = not mentioned). */
export function scoreReviewTopics(text: string | null | undefined): Record<ReviewTopicKey, number> {
  const scores: Record<ReviewTopicKey, number> = {
    waiting: 0, price: 0, quality: 0, staff: 0, cleanliness: 0, other: 0,
  };
  if (!text) return scores;
  const normalized = normalizeForMatching(text);
  if (!normalized) return scores;
  const padded = ` ${normalized} `;
  for (const { topic, stems } of NORMALIZED_KEYWORDS) {
    for (const stem of stems) {
      if (stemMatches(normalized, padded, stem)) {
        // Multi-word phrases are stronger evidence than a single stem.
        scores[topic] += stem.includes(' ') ? 2 : 1;
      }
    }
  }
  return scores;
}

/**
 * Topics a review mentions, strongest first. Returns ['other'] when no
 * keyword matches (including empty text) so every review is accounted for.
 */
export function classifyReviewTopics(text: string | null | undefined): ReviewTopicKey[] {
  const scores = scoreReviewTopics(text);
  const matched = REVIEW_TOPIC_KEYS
    .filter((topic) => topic !== 'other' && scores[topic] > 0)
    .sort((a, b) => scores[b] - scores[a] || REVIEW_TOPIC_KEYS.indexOf(a) - REVIEW_TOPIC_KEYS.indexOf(b));
  return matched.length > 0 ? matched : ['other'];
}

/** Single best topic for a review (ties break by REVIEW_TOPIC_KEYS order). */
export function classifyReviewTopic(text: string | null | undefined): ReviewTopicKey {
  return classifyReviewTopics(text)[0];
}

function usableRating(rating: number | null | undefined): number | null {
  return typeof rating === 'number' && Number.isFinite(rating) && rating >= 1 && rating <= 5
    ? rating
    : null;
}

function toTime(value: string | Date | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function topicStats(rows: ReviewTopicInput[], total: number): ReviewTopicStat[] {
  const buckets = new Map<ReviewTopicKey, { count: number; rated: number; ratingSum: number; negative: number }>();
  for (const topic of REVIEW_TOPIC_KEYS) buckets.set(topic, { count: 0, rated: 0, ratingSum: 0, negative: 0 });
  for (const row of rows) {
    const rating = usableRating(row.rating);
    for (const topic of classifyReviewTopics(row.text)) {
      const bucket = buckets.get(topic)!;
      bucket.count += 1;
      if (rating !== null) {
        bucket.rated += 1;
        bucket.ratingSum += rating;
        if (rating <= 2) bucket.negative += 1;
      }
    }
  }
  return REVIEW_TOPIC_KEYS
    .map((topic) => {
      const bucket = buckets.get(topic)!;
      return {
        topic,
        labelAr: REVIEW_TOPIC_LABELS[topic].ar,
        labelEn: REVIEW_TOPIC_LABELS[topic].en,
        count: bucket.count,
        share: total > 0 ? bucket.count / total : 0,
        ratedCount: bucket.rated,
        avgRating: bucket.rated > 0 ? bucket.ratingSum / bucket.rated : null,
        negativeCount: bucket.negative,
        negativeShare: bucket.rated > 0 ? bucket.negative / bucket.rated : null,
      };
    })
    .sort((a, b) => b.count - a.count || REVIEW_TOPIC_KEYS.indexOf(a.topic) - REVIEW_TOPIC_KEYS.indexOf(b.topic));
}

/**
 * Aggregates reviews into per-topic counts/averages. Below `minSample`
 * (default 10) the topic breakdown is withheld entirely — only the sample
 * size is reported — and the same gate applies per branch. Optional
 * branchId/from/to filters narrow the input first; `to` is inclusive of the
 * whole day when given as a date-only string. Output never contains review
 * text or any other input field beyond branchId keys.
 */
export function aggregateReviewTopics(
  rows: ReviewTopicInput[],
  options: AggregateReviewTopicsOptions = {},
): ReviewTopicsAggregate {
  const minSample = Math.max(1, Math.floor(options.minSample ?? DEFAULT_MIN_TOPIC_SAMPLE) || DEFAULT_MIN_TOPIC_SAMPLE);
  const fromTime = toTime(options.from);
  let toTimeValue = toTime(options.to);
  if (typeof options.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(options.to) && toTimeValue !== null) {
    toTimeValue += 24 * 60 * 60 * 1000 - 1;
  }
  const filtered = rows.filter((row) => {
    if (options.branchId && row.branchId !== options.branchId) return false;
    if (fromTime !== null || toTimeValue !== null) {
      const created = toTime(row.createdAt);
      if (created === null) return false;
      if (fromTime !== null && created < fromTime) return false;
      if (toTimeValue !== null && created > toTimeValue) return false;
    }
    return true;
  });

  const total = filtered.length;
  const sufficientSample = total >= minSample;

  const branchRows = new Map<string, ReviewTopicInput[]>();
  for (const row of filtered) {
    if (!row.branchId) continue;
    const list = branchRows.get(row.branchId) ?? [];
    list.push(row);
    branchRows.set(row.branchId, list);
  }
  const byBranch = [...branchRows.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([branchId, branchList]) => ({
      branchId,
      totalReviews: branchList.length,
      sufficientSample: branchList.length >= minSample,
      topics: branchList.length >= minSample ? topicStats(branchList, branchList.length) : [],
    }));

  return {
    totalReviews: total,
    minSample,
    sufficientSample,
    topics: sufficientSample ? topicStats(filtered, total) : [],
    byBranch,
  };
}
