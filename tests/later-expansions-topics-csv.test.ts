import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  aggregateReviewTopics, classifyReviewTopic, type ReviewTopicKey,
} from '../lib/expansions/review-topics.ts';
import {
  buildInvoiceImportPayload, invoiceIdempotencyKey, parseCsv,
  parseInvoiceAmount, parseInvoiceDate, previewInvoiceCsv,
  suggestColumnMapping,
} from '../lib/expansions/invoice-csv.ts';

// 100 labeled reviews (Arabic/English/mixed), primary topic per label.
const LABELED: { text: string; topic: ReviewTopicKey }[] = [
  // waiting (20)
  ...[
    'الانتظار كان طويل جدًا قبل ما ييجي دورنا',
    'انتظرنا ساعة كاملة عشان الطلب يجهز',
    'الخدمة بطيئة والطابور واقف مش بيتحرك',
    'اتأخر الطلب علينا أكتر من نص ساعة',
    'زحمة شديدة واستنينا كتير بره',
    'مستني من بدري ومحدش نادى عليّا',
    'سرعة الخدمة ممتازة، خلصنا بسرعة', // note: also quality word; waiting phrase weighs more
    'التأخير كل مرة بيزيد عن اللي قبلها',
    'انتظرت كتير والبطء واضح في كل خطوة',
    'وقت طويل ضاع في الانتظار على الكاونتر',
    'We waited 40 minutes in a long queue',
    'The service was so slow, huge delay',
    'Waiting time is unacceptable here',
    'Fast service, we were seated on time',
    'It took forever to get our order',
    'Long wait and a slow queue at the door',
    'They were late with everything, big delay',
    'Quick service and no waiting at all',
    'انتظار طويل وبطيء في تسليم الطلبات',
    'الطابور طويل والانتظار مرهق',
  ].map((text) => ({ text, topic: 'waiting' as const })),
  // price (17)
  ...[
    'الأسعار غالية جدًا مقارنة بالمكان',
    'السعر مبالغ فيه ومش يستاهل',
    'رخيص ومناسب، قيمة مقابل الفلوس',
    'خصم كويس خلى التكلفة أقل',
    'غالي أوي، دفعت فلوس كتير',
    'أسعار معقولة وفيه عرض سعر حلو',
    'السعر عالي والخصم مش واضح',
    'تكلفة الزيارة كلها كانت كبيرة',
    'مش يستاهل السعر ده خالص',
    'Very expensive, the price is too high',
    'Cheap and affordable, great value for money',
    'Overpriced for what you get, high cost',
    'The discount made the bill reasonable',
    'Worth it, the price matches what we got',
    'Prices keep rising, too expensive now',
    'الفاتورة غالية والسعر مش مبرر',
    'سعر مناسب وخصم على الطلبات الكبيرة',
  ].map((text) => ({ text, topic: 'price' as const })),
  // quality (20)
  ...[
    'الطعم لذيذ والجودة عالية فعلًا',
    'الأكل طازج ومستوى الجودة ثابت',
    'منتج رديء وخامة ضعيفة جدًا',
    'تجربة رائعة والطعم ممتاز',
    'الأكل بارد والجودة سيئة المرة دي',
    'خامة المنتج بايظة ومكسور من أول استخدام',
    'مستوى الأكل ممتاز وطازج دايمًا',
    'جودة سيئة والطعم وحش',
    'المنتج خربان والخامة رديئة',
    'أكل لذيذ وتجربة تستحق التكرار',
    'Excellent quality and delicious taste',
    'The food was fresh and tasty',
    'Terrible quality, the product was broken',
    'Amazing experience, food quality is great',
    'Awful taste and poor material quality',
    'Cold food and the quality dropped',
    'Delicious food, excellent quality overall',
    'Product quality is amazing and fresh',
    'الجودة ممتازة والمنتج طازج',
    'طعم رائع وجودة تستاهل التجربة',
  ].map((text) => ({ text, topic: 'quality' as const })),
  // staff (17)
  ...[
    'الموظف محترم والتعامل راقي جدًا',
    'معاملة الموظفة ذوق وابتسامة حلوة',
    'أسلوب الكاشير وقح ومش مهذب',
    'استقبال جميل والموظفين محترمين',
    'خدمة العملاء ردت بسرعة وبذوق',
    'العامل عصبي والتعامل صعب',
    'الويتر مهذب وأسلوبه محترم',
    'موظف الاستقبال ذوق جدًا',
    'التعامل سيئ؟ لا، الموظف كان محترم',
    'Friendly staff and polite employee',
    'Rude cashier with a bad attitude',
    'Customer service was helpful and welcoming',
    'The waiter was professional and friendly',
    'Unprofessional staff, rude attitude',
    'Helpful employee, great customer service',
    'الموظفة محترمة والاستقبال منظم',
    'تعامل راقي من كل الموظفين',
  ].map((text) => ({ text, topic: 'staff' as const })),
  // cleanliness (16)
  ...[
    'المكان نظيف والحمام معقم',
    'النظافة ممتازة في كل ركن', // quality word present; cleanliness stems win
    'الحمام وسخ والريحة وحشة',
    'قذارة واضحة وتراب على الترابيزات',
    'نظيفة جدًا ورائحة التعقيم واضحة',
    'زبالة مرمية والنظافة معدومة',
    'الترابيزات نظيفة والحمام نظيف',
    'وسخة ومحتاجة تعقيم شامل',
    'Very clean place, spotless bathroom',
    'Dirty toilet and a bad smell',
    'Hygiene is great, everything sanitized',
    'Messy and dirty, poor cleanliness',
    'Clean and tidy, hygienic kitchen',
    'The bathroom was dirty and messy',
    'نظافة الحمام ممتازة ومعقم',
    'المكان قذر والنظافة سيئة',
  ].map((text) => ({ text, topic: 'cleanliness' as const })),
  // other (10)
  ...[
    'المكان قريب من محطة المترو',
    'ألوان الحوائط هادية ومريحة',
    'الإضاءة مريحة للعين بالليل',
    'الموسيقى هادية في الخلفية',
    'العنوان واضح على الخريطة',
    'Parking is available next door',
    'The location is easy to reach by bus',
    'Opening hours suit my schedule',
    'View from the window is lovely',
    'كراسي واسعة ومريحة للجلوس',
  ].map((text) => ({ text, topic: 'other' as const })),
];

test('100 labeled reviews: primary-topic accuracy >= 85%', () => {
  assert.equal(LABELED.length, 100);
  const misses = LABELED.filter(({ text, topic }) => classifyReviewTopic(text) !== topic);
  const accuracy = (LABELED.length - misses.length) / LABELED.length;
  assert.ok(
    accuracy >= 0.85,
    `accuracy ${accuracy} misses: ${misses.map((m) => `${m.topic}!=${classifyReviewTopic(m.text)}: ${m.text}`).join(' | ')}`,
  );
});

test('below the sample threshold every conclusion is hidden', () => {
  const few = LABELED.slice(0, 9).map(({ text }, i) => ({
    text, rating: 1, branchId: 'branch-a', createdAt: `2026-12-0${i + 1}`,
  }));
  const hidden = aggregateReviewTopics(few);
  assert.equal(hidden.totalReviews, 9);
  assert.equal(hidden.sufficientSample, false);
  assert.deepEqual(hidden.topics, []);
  assert.equal(hidden.byBranch[0].sufficientSample, false);
  assert.deepEqual(hidden.byBranch[0].topics, []);

  const enough = aggregateReviewTopics(
    [...few, { text: 'الانتظار طويل', rating: 2, branchId: 'branch-a', createdAt: '2026-12-10' }],
  );
  assert.equal(enough.sufficientSample, true);
  assert.ok(enough.topics.length > 0);
  // A stricter custom threshold hides the same data again.
  assert.equal(aggregateReviewTopics(few, { minSample: 20 }).sufficientSample, false);
});

test('aggregate counts, share, avg stars and negative share are exact', () => {
  const rows = [
    ...Array.from({ length: 6 }, () => ({ text: 'الانتظار طويل والخدمة بطيئة', rating: 2 })),
    ...Array.from({ length: 4 }, () => ({ text: 'المكان نظيف والحمام معقم', rating: 5 })),
    { text: 'الانتظار طويل والمكان نظيف', rating: 1 }, // counts in both topics
    { text: 'قريب من المترو', rating: null },
  ];
  const result = aggregateReviewTopics(rows, { minSample: 5 });
  const waiting = result.topics.find((t) => t.topic === 'waiting')!;
  const cleanliness = result.topics.find((t) => t.topic === 'cleanliness')!;
  assert.equal(result.totalReviews, 12);
  assert.equal(waiting.count, 7);
  assert.equal(cleanliness.count, 5);
  assert.ok(Math.abs(waiting.share - 7 / 12) < 1e-9);
  assert.ok(Math.abs(waiting.avgRating! - 13 / 7) < 1e-9);
  assert.equal(waiting.negativeCount, 7);
  assert.equal(waiting.negativeShare, 1);
  assert.equal(cleanliness.negativeShare, 0.2);
  assert.equal(result.topics[0].topic, 'waiting');
});

test('aggregate output never contains raw text or PII', () => {
  const secretName = 'ZaynabUniqueName';
  const secretPhone = '01009998877';
  const rows = Array.from({ length: 12 }, (_, i) => ({
    text: `الانتظار طويل، أنا ${secretName} رقمي ${secretPhone} وبريدي zaynab${i}@example.com`,
    rating: 1,
    branchId: 'branch-a',
    createdAt: '2026-12-15',
  }));
  const serialized = JSON.stringify(aggregateReviewTopics(rows));
  for (const forbidden of [secretName, secretPhone, 'example.com', 'الانتظار طويل، أنا']) {
    assert.ok(!serialized.includes(forbidden), `leaked: ${forbidden}`);
  }
});

test('branch and period filters narrow the aggregate', () => {
  const rows = [
    ...Array.from({ length: 10 }, () => ({
      text: 'الأسعار غالية', rating: 2, branchId: 'a', createdAt: '2026-12-01',
    })),
    ...Array.from({ length: 10 }, () => ({
      text: 'المكان نظيف', rating: 5, branchId: 'b', createdAt: '2026-11-01',
    })),
  ];
  const onlyA = aggregateReviewTopics(rows, { branchId: 'a' });
  assert.equal(onlyA.totalReviews, 10);
  assert.equal(onlyA.topics.find((t) => t.topic === 'price')!.count, 10);
  const december = aggregateReviewTopics(rows, { from: '2026-12-01', to: '2026-12-31' });
  assert.equal(december.totalReviews, 10);
});

const ARABIC_CSV = [
  'رقم الفاتورة,التاريخ,اسم العميل,القيمة,الفرع,الموظف,ملاحظات',
  '1001,2026-12-20,أحمد سامي,"1,250.50",فرع مدينة نصر,منى,"قال ""ممتاز"", شكرًا"',
  '1002,21/12/2026,سارة,٣٠٠ جنيه,فرع مدينة نصر,منى,',
  '1003,2026-12-21,"عميل, مهم",99.5,فرع المعادي,كريم,"سطر أول\nسطر ثانٍ"',
].join('\n');

test('CSV parser: BOM, Arabic headers, quoted commas/quotes/newlines', () => {
  const parsed = parseCsv(`﻿${ARABIC_CSV}`);
  assert.equal(parsed.headers[0], 'رقم الفاتورة');
  assert.equal(parsed.rows.length, 3);
  assert.equal(parsed.rows[0].cells[3], '1,250.50');
  assert.equal(parsed.rows[0].cells[6], 'قال "ممتاز", شكرًا');
  assert.equal(parsed.rows[2].cells[2], 'عميل, مهم');
  assert.equal(parsed.rows[2].cells[6], 'سطر أول\nسطر ثانٍ');

  const semicolon = parseCsv('invoice number;date;amount\n7;2026-12-20;10');
  assert.equal(semicolon.delimiter, ';');
  assert.equal(semicolon.rows[0].cells[0], '7');
});

test('column mapping suggestion understands Arabic and English aliases', () => {
  const ar = suggestColumnMapping(parseCsv(ARABIC_CSV).headers);
  assert.deepEqual(ar, {
    invoiceNumber: 0, invoiceDate: 1, customerName: 2, amount: 3,
    branch: 4, employee: 5, notes: 6,
  });
  const en = suggestColumnMapping(['Order ID', 'Created At', 'Client', 'Grand Total', 'Store', 'Cashier']);
  assert.deepEqual(en, {
    invoiceNumber: 0, invoiceDate: 1, customerName: 2, amount: 3, branch: 4, employee: 5,
  });
});

test('preview validates rows and parses Arabic digits, amounts and dates', () => {
  const preview = previewInvoiceCsv(ARABIC_CSV, { now: new Date('2026-12-22T00:00:00Z') });
  assert.equal(preview.counts.valid, 3);
  assert.equal(preview.valid[0].amount, 1250.5);
  assert.equal(preview.valid[1].amount, 300);
  assert.equal(preview.valid[1].invoiceDate, '2026-12-21T00:00:00.000Z');
  assert.ok(preview.valid.every((row) => row.idempotencyKey.startsWith('inv_')));
  assert.equal(parseInvoiceAmount('1.250,50'), 1250.5);
  assert.equal(parseInvoiceAmount('-5'), null);
  assert.equal(parseInvoiceDate('31/02/2026'), null);
  assert.equal(parseInvoiceDate('2026-12-20 03:30 م')?.toISOString(), '2026-12-20T15:30:00.000Z');
});

test('every rejected row carries its reasons; payload is valid-only', () => {
  const csv = [
    'invoice number,date,customer,amount',
    ',2026-12-20,No Number,10',
    '2001,not-a-date,Bad Date,10',
    '2002,2027-06-01,Future,10',
    '2003,2026-12-20,Bad Amount,abc',
    '2004,2026-12-20,Good,50',
    '2005,2026-12-20',
  ].join('\n');
  const preview = previewInvoiceCsv(csv, { now: new Date('2026-12-22T00:00:00Z') });
  assert.equal(preview.counts.valid, 1);
  const reasonsByRow = new Map(preview.rejected.map((row) => [row.rowNumber, row.reasons]));
  assert.ok(reasonsByRow.get(1)?.includes('missing_invoice_number'));
  assert.ok(reasonsByRow.get(2)?.includes('invalid_invoice_date'));
  assert.ok(reasonsByRow.get(3)?.includes('future_invoice_date'));
  assert.ok(reasonsByRow.get(4)?.includes('invalid_amount'));
  assert.ok(reasonsByRow.get(6)?.includes('wrong_column_count'));
  const payload = buildInvoiceImportPayload(preview);
  assert.equal(payload.rows.length, 1);
  assert.equal(payload.rows[0].invoiceNumber, '2004');
  assert.equal(payload.fileFingerprint, preview.fileFingerprint);
});

test('missing required columns reject everything with a clear reason', () => {
  const preview = previewInvoiceCsv('customer,amount\nAhmed,10');
  assert.deepEqual(preview.missingRequiredFields, ['invoiceNumber', 'invoiceDate']);
  assert.equal(preview.counts.valid, 0);
  assert.deepEqual(preview.rejected[0].reasons, ['missing_required_column']);
});

test('re-importing the same file creates zero new rows', () => {
  const first = previewInvoiceCsv(ARABIC_CSV, { now: new Date('2026-12-22T00:00:00Z') });
  assert.equal(first.counts.valid, 3);
  const savedKeys = buildInvoiceImportPayload(first).rows.map((row) => row.idempotencyKey);

  const second = previewInvoiceCsv(ARABIC_CSV, {
    now: new Date('2026-12-23T00:00:00Z'),
    existingKeys: savedKeys,
  });
  assert.equal(second.counts.valid, 0);
  assert.equal(second.counts.duplicates, 3);
  assert.ok(second.duplicates.every((row) => row.reason === 'duplicate_existing'));
  assert.equal(second.fileFingerprint, first.fileFingerprint);

  // Same identity via existing invoices instead of raw keys.
  const third = previewInvoiceCsv(ARABIC_CSV, {
    now: new Date('2026-12-23T00:00:00Z'),
    existingInvoices: first.valid.map((row) => ({
      invoiceNumber: row.invoiceNumber, invoiceDate: row.invoiceDate, branch: row.branch,
    })),
  });
  assert.equal(third.counts.valid, 0);
  assert.equal(
    invoiceIdempotencyKey({ invoiceNumber: ' 1001 ', invoiceDate: '2026-12-20T09:00:00.000Z', branch: 'فرع مدينة نصر' }),
    first.valid[0].idempotencyKey,
  );
});

test('duplicates inside one file keep the first occurrence only', () => {
  const csv = [
    'رقم الفاتورة,التاريخ,القيمة',
    '3001,2026-12-20,10',
    '3001,2026-12-20,999',
    '3002,2026-12-20,10',
  ].join('\n');
  const preview = previewInvoiceCsv(csv, { now: new Date('2026-12-22T00:00:00Z') });
  assert.equal(preview.counts.valid, 2);
  assert.equal(preview.valid[0].amount, 10);
  assert.equal(preview.duplicates.length, 1);
  assert.equal(preview.duplicates[0].reason, 'duplicate_in_file');
  assert.equal(preview.duplicates[0].firstRowNumber, 1);
  assert.equal(preview.duplicates[0].rowNumber, 2);
});

test('panel is Arabic RTL with 44px targets and aria wiring', () => {
  const source = readFileSync(
    new URL('../components/dashboard/expansions-panel.tsx', import.meta.url),
    'utf8',
  );
  assert.ok(source.includes('dir="rtl"'));
  assert.ok(source.includes('min-h-11'));
  assert.ok(source.includes('role="progressbar"'));
  assert.ok(source.includes('aria-label'));
  assert.ok(source.includes('onConfirm'));
  // The panel itself must not persist anything.
  assert.ok(!/supabase|fetch\(/.test(source));
});
