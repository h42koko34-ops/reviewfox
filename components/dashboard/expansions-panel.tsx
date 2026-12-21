'use client';

// Later-expansions panel (items 1 + 3): review-topic analysis and generic
// invoice CSV import. Self-contained: topics come from the `reviews` prop,
// CSV preview is computed locally and nothing is saved here — confirmation
// hands the valid-only payload to the optional `onConfirm` callback, which
// the coordinator wires to a server action.

import { useMemo, useRef, useState } from 'react';
import { AlertTriangle, BarChart3, CheckCircle2, FileUp, Loader2, Star, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  aggregateReviewTopics,
  DEFAULT_MIN_TOPIC_SAMPLE,
  type ReviewTopicInput,
} from '@/lib/expansions/review-topics';
import {
  buildInvoiceImportPayload,
  INVOICE_FIELDS,
  INVOICE_FIELD_LABELS,
  INVOICE_REASON_LABELS_AR,
  parseCsv,
  previewInvoiceCsv,
  suggestColumnMapping,
  type InvoiceColumnMapping,
  type InvoiceField,
  type InvoiceImportPayload,
} from '@/lib/expansions/invoice-csv';

export interface ExpansionsPanelProps {
  reviews?: ReviewTopicInput[];
  initialThreshold?: number;
  /** Idempotency keys already saved, so re-imports preview as duplicates. */
  existingIdempotencyKeys?: string[];
  onConfirm?: (payload: InvoiceImportPayload) => Promise<void> | void;
}

const cardClass =
  'rounded-2xl border border-zinc-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900';
const inputClass =
  'min-h-11 w-full rounded-xl border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 outline-none focus-visible:ring-2 focus-visible:ring-orange-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100';

function percent(value: number | null): string {
  return value === null ? '—' : `${(value * 100).toLocaleString('ar-EG', { maximumFractionDigits: 1 })}%`;
}

export function ExpansionsPanel({
  reviews = [],
  initialThreshold = DEFAULT_MIN_TOPIC_SAMPLE,
  existingIdempotencyKeys,
  onConfirm,
}: ExpansionsPanelProps) {
  const [threshold, setThreshold] = useState(Math.max(1, initialThreshold));
  const topics = useMemo(
    () => aggregateReviewTopics(reviews, { minSample: threshold }),
    [reviews, threshold],
  );

  const [csvText, setCsvText] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [mapping, setMapping] = useState<InvoiceColumnMapping | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [confirmState, setConfirmState] = useState<'idle' | 'done' | 'error'>('idle');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const parsed = useMemo(() => (csvText.trim() ? parseCsv(csvText) : null), [csvText]);
  const effectiveMapping = mapping ?? (parsed ? suggestColumnMapping(parsed.headers) : {});
  const preview = useMemo(
    () => (parsed
      ? previewInvoiceCsv(parsed, { mapping: effectiveMapping, existingKeys: existingIdempotencyKeys })
      : null),
    // effectiveMapping is derived from mapping/parsed; depend on those.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [parsed, mapping, existingIdempotencyKeys],
  );

  function loadCsv(text: string, name: string | null) {
    setCsvText(text);
    setFileName(name);
    setMapping(null);
    setConfirmState('idle');
  }

  async function onFileChosen(file: File | undefined) {
    if (!file) return;
    loadCsv(await file.text(), file.name);
  }

  function changeMapping(field: InvoiceField, value: string) {
    setMapping({ ...effectiveMapping, [field]: value === '' ? null : Number(value) });
    setConfirmState('idle');
  }

  async function confirmImport() {
    if (!preview || !onConfirm || preview.valid.length === 0) return;
    setConfirming(true);
    setConfirmState('idle');
    try {
      await onConfirm(buildInvoiceImportPayload(preview));
      setConfirmState('done');
    } catch {
      setConfirmState('error');
    } finally {
      setConfirming(false);
    }
  }

  return (
    <section dir="rtl" lang="ar" className="space-y-5" aria-label="تحليل موضوعات التقييمات واستيراد الفواتير">
      {/* Item 1: review topics */}
      <div className={cardClass}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="flex items-center gap-2 text-lg font-extrabold text-zinc-900 dark:text-white">
              <BarChart3 className="h-5 w-5 text-orange-500" aria-hidden />
              موضوعات التقييمات
            </h2>
            <p className="mt-1 max-w-3xl text-sm text-zinc-500 dark:text-zinc-400">
              تصنيف حتمي لما يذكره العملاء: الانتظار، السعر، الجودة، التعامل، النظافة.
              أعداد ومتوسطات فقط، من غير نصوص التقييمات أو بيانات شخصية.
            </p>
          </div>
          <label className="space-y-1 text-xs font-semibold text-zinc-500 dark:text-zinc-400">
            الحد الأدنى للعينة
            <input
              type="number"
              min={1}
              max={1000}
              value={threshold}
              onChange={(event) => setThreshold(Math.max(1, Number(event.target.value) || 1))}
              className={`${inputClass} w-28`}
              aria-label="الحد الأدنى لعدد التقييمات قبل عرض الموضوعات"
            />
          </label>
        </div>

        <p className="mt-3 text-sm font-bold text-zinc-700 dark:text-zinc-200" role="status">
          إجمالي التقييمات: {topics.totalReviews.toLocaleString('ar-EG')}
        </p>

        {!topics.sufficientSample ? (
          <div
            className="mt-4 flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
            role="status"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <span>
              العينة أصغر من الحد الأدنى ({topics.minSample.toLocaleString('ar-EG')} تقييمًا)،
              لذلك لا تُعرض أي استنتاجات عن الموضوعات حتى تكتمل العينة.
            </span>
          </div>
        ) : (
          <ul className="mt-4 space-y-3" aria-label="الموضوعات مرتبة بالأكثر ذكرًا">
            {topics.topics.map((stat) => (
              <li key={stat.topic} className="rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/50">
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span className="font-extrabold text-zinc-900 dark:text-white">{stat.labelAr}</span>
                  <span className="flex flex-wrap items-center gap-3 text-xs font-bold text-zinc-600 dark:text-zinc-300">
                    <span>{stat.count.toLocaleString('ar-EG')} ذكرًا ({percent(stat.share)})</span>
                    <span className="flex items-center gap-1">
                      <Star className="h-3.5 w-3.5 text-orange-500" aria-hidden />
                      {stat.avgRating === null
                        ? 'لا نجوم'
                        : stat.avgRating.toLocaleString('ar-EG', { maximumFractionDigits: 2 })}
                    </span>
                    <span>سلبي (نجمتان أو أقل): {percent(stat.negativeShare)}</span>
                  </span>
                </div>
                <div
                  className="mt-2 h-2.5 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800"
                  role="progressbar"
                  aria-label={`نسبة ذكر ${stat.labelAr}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(stat.share * 100)}
                >
                  <div
                    className="h-full rounded-full bg-orange-500"
                    style={{ width: `${Math.min(100, stat.share * 100)}%` }}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Item 3: invoice CSV import */}
      <div className={cardClass}>
        <h2 className="flex items-center gap-2 text-lg font-extrabold text-zinc-900 dark:text-white">
          <Upload className="h-5 w-5 text-orange-500" aria-hidden />
          استيراد فواتير CSV
        </h2>
        <p className="mt-1 max-w-3xl text-sm text-zinc-500 dark:text-zinc-400">
          ارفع ملفًا أو الصق محتواه، عيّن الأعمدة، وراجع المعاينة. لا يُحفظ شيء قبل التأكيد،
          وإعادة استيراد نفس الملف لا تنشئ صفوفًا مكررة.
        </p>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,text/csv,text/plain"
            className="sr-only"
            aria-label="اختيار ملف CSV للفواتير"
            onChange={(event) => void onFileChosen(event.target.files?.[0])}
          />
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => fileInputRef.current?.click()}
          >
            <FileUp className="h-4 w-4" aria-hidden />
            اختيار ملف
          </Button>
          {fileName && <span className="text-sm font-bold text-zinc-600 dark:text-zinc-300">{fileName}</span>}
        </div>

        <label className="mt-3 block space-y-1 text-xs font-semibold text-zinc-500 dark:text-zinc-400">
          أو الصق محتوى CSV هنا
          <textarea
            value={csvText}
            onChange={(event) => loadCsv(event.target.value, null)}
            rows={5}
            dir="auto"
            className={`${inputClass} font-mono`}
            placeholder={'رقم الفاتورة,التاريخ,اسم العميل,القيمة\n1001,2026-12-20,عميل,250'}
            aria-label="محتوى ملف CSV ملصوقًا"
          />
        </label>

        {parsed && preview && (
          <>
            <fieldset className="mt-4">
              <legend className="text-sm font-extrabold text-zinc-900 dark:text-white">تعيين الأعمدة</legend>
              <div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {INVOICE_FIELDS.map((field) => (
                  <label key={field} className="space-y-1 text-xs font-semibold text-zinc-500 dark:text-zinc-400">
                    {INVOICE_FIELD_LABELS[field].ar}
                    {field === 'invoiceNumber' || field === 'invoiceDate' ? ' (مطلوب)' : ''}
                    <select
                      value={effectiveMapping[field] ?? ''}
                      onChange={(event) => changeMapping(field, event.target.value)}
                      className={inputClass}
                      aria-label={`عمود ${INVOICE_FIELD_LABELS[field].ar}`}
                    >
                      <option value="">غير معيّن</option>
                      {parsed.headers.map((header, index) => (
                        <option key={`${header}-${index}`} value={index}>
                          {header || `عمود ${index + 1}`}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
            </fieldset>

            {preview.missingRequiredFields.length > 0 && (
              <p
                className="mt-4 rounded-xl border border-rose-300 bg-rose-50 p-3 text-sm font-bold text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300"
                role="alert"
              >
                عيّن عمودي رقم الفاتورة والتاريخ أولًا؛ من غيرهما لا يمكن استيراد أي صف.
              </p>
            )}

            <div className="mt-4 flex flex-wrap gap-2 text-sm font-extrabold" role="status" aria-label="نتيجة المعاينة">
              <span className="rounded-xl bg-emerald-50 px-3 py-2 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
                صالح: {preview.counts.valid.toLocaleString('ar-EG')}
              </span>
              <span className="rounded-xl bg-rose-50 px-3 py-2 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">
                مرفوض: {preview.counts.rejected.toLocaleString('ar-EG')}
              </span>
              <span className="rounded-xl bg-amber-50 px-3 py-2 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
                مكرر: {preview.counts.duplicates.toLocaleString('ar-EG')}
              </span>
              <span className="rounded-xl bg-zinc-100 px-3 py-2 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                الإجمالي: {preview.totalRows.toLocaleString('ar-EG')}
              </span>
            </div>

            {preview.valid.length > 0 && (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[520px] text-start text-sm">
                  <caption className="pb-2 text-start text-xs font-bold text-zinc-500">
                    أول {Math.min(10, preview.valid.length).toLocaleString('ar-EG')} صفوف صالحة
                  </caption>
                  <thead>
                    <tr className="border-b border-zinc-200 text-xs text-zinc-500 dark:border-zinc-800">
                      <th scope="col" className="py-2 pe-3 text-start">رقم الفاتورة</th>
                      <th scope="col" className="py-2 pe-3 text-start">التاريخ</th>
                      <th scope="col" className="py-2 pe-3 text-start">العميل</th>
                      <th scope="col" className="py-2 pe-3 text-start">القيمة</th>
                      <th scope="col" className="py-2 text-start">الفرع</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.valid.slice(0, 10).map((row) => (
                      <tr key={row.idempotencyKey} className="border-b border-zinc-100 dark:border-zinc-800/60">
                        <td className="py-2 pe-3 font-bold">{row.invoiceNumber}</td>
                        <td className="py-2 pe-3">{row.invoiceDate.slice(0, 10)}</td>
                        <td className="py-2 pe-3">{row.customerName ?? '—'}</td>
                        <td className="py-2 pe-3">{row.amount?.toLocaleString('ar-EG') ?? '—'}</td>
                        <td className="py-2">{row.branch ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {preview.rejected.length > 0 && (
              <div className="mt-4" role="alert" aria-label="الصفوف المرفوضة وأسبابها">
                <h3 className="text-sm font-extrabold text-rose-700 dark:text-rose-300">صفوف مرفوضة</h3>
                <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto text-sm text-zinc-700 dark:text-zinc-200">
                  {preview.rejected.slice(0, 50).map((row) => (
                    <li key={row.rowNumber}>
                      صف {row.rowNumber.toLocaleString('ar-EG')}
                      {row.invoiceNumber ? ` (فاتورة ${row.invoiceNumber})` : ''}:{' '}
                      {row.reasons.map((reason) => INVOICE_REASON_LABELS_AR[reason]).join('؛ ')}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {preview.duplicates.length > 0 && (
              <p className="mt-3 text-sm font-bold text-amber-700 dark:text-amber-300" role="status">
                {preview.counts.duplicates.toLocaleString('ar-EG')} صف مكرر سيُتخطى
                (داخل الملف أو محفوظ من قبل) ولن يُحفظ مرة ثانية.
              </p>
            )}

            <div className="mt-5 flex flex-wrap items-center gap-3">
              <Button
                type="button"
                className="min-h-11 bg-orange-500 text-white hover:bg-orange-600"
                disabled={!onConfirm || preview.valid.length === 0 || confirming}
                onClick={() => void confirmImport()}
                aria-label="تأكيد استيراد الصفوف الصالحة فقط"
              >
                {confirming && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
                تأكيد استيراد {preview.counts.valid.toLocaleString('ar-EG')} صف صالح
              </Button>
              {!onConfirm && (
                <span className="text-xs font-bold text-zinc-500">
                  المعاينة جاهزة؛ ربط الحفظ يتم عند دمج اللوحة في لوحة التحكم.
                </span>
              )}
              {confirmState === 'done' && (
                <span className="flex items-center gap-1 text-sm font-extrabold text-emerald-600" role="status">
                  <CheckCircle2 className="h-4 w-4" aria-hidden /> تم إرسال الصفوف الصالحة للحفظ.
                </span>
              )}
              {confirmState === 'error' && (
                <span className="text-sm font-extrabold text-rose-600" role="alert">
                  تعذر الحفظ؛ راجع المعاينة وحاول مرة أخرى.
                </span>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
