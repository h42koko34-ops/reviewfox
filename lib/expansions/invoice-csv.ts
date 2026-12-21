// Generic invoice CSV import (later-expansions item 3).
//
// Pure functions, no I/O and NO saving: parse a CSV file, suggest a column
// mapping (Arabic/English header aliases), and build a preview that splits
// rows into valid / rejected (each with reasons) / duplicates. A confirm
// payload can then be built from the valid rows only; persisting it is the
// caller's job. Every valid row carries a deterministic idempotency key, so
// re-importing the same file against the previously saved keys yields zero
// new rows. The whole file also gets a content fingerprint.

import { normalizeForMatching } from '@/lib/expansions/review-topics';

export type InvoiceField =
  | 'invoiceNumber'
  | 'invoiceDate'
  | 'customerName'
  | 'amount'
  | 'branch'
  | 'employee'
  | 'notes';

export const INVOICE_FIELDS: InvoiceField[] = [
  'invoiceNumber', 'invoiceDate', 'customerName', 'amount', 'branch', 'employee', 'notes',
];

export const REQUIRED_INVOICE_FIELDS: InvoiceField[] = ['invoiceNumber', 'invoiceDate'];

export const INVOICE_FIELD_LABELS: Record<InvoiceField, { ar: string; en: string }> = {
  invoiceNumber: { ar: 'رقم الفاتورة', en: 'Invoice number' },
  invoiceDate: { ar: 'تاريخ الفاتورة', en: 'Invoice date' },
  customerName: { ar: 'اسم العميل', en: 'Customer name' },
  amount: { ar: 'القيمة', en: 'Amount' },
  branch: { ar: 'الفرع', en: 'Branch' },
  employee: { ar: 'الموظف', en: 'Employee' },
  notes: { ar: 'ملاحظات', en: 'Notes' },
};

/** Column index per field (null/absent = not mapped). */
export type InvoiceColumnMapping = Partial<Record<InvoiceField, number | null>>;

export type InvoiceRowReason =
  | 'missing_required_column'
  | 'wrong_column_count'
  | 'missing_invoice_number'
  | 'invoice_number_too_long'
  | 'missing_invoice_date'
  | 'invalid_invoice_date'
  | 'future_invoice_date'
  | 'invoice_date_too_old'
  | 'invalid_amount'
  | 'customer_name_too_long'
  | 'branch_too_long'
  | 'employee_too_long'
  | 'notes_too_long';

export const INVOICE_REASON_LABELS_AR: Record<InvoiceRowReason, string> = {
  missing_required_column: 'عمود مطلوب غير معيّن (رقم الفاتورة أو التاريخ)',
  wrong_column_count: 'عدد الأعمدة مختلف عن رأس الملف',
  missing_invoice_number: 'رقم الفاتورة فارغ',
  invoice_number_too_long: 'رقم الفاتورة أطول من 64 حرفًا',
  missing_invoice_date: 'تاريخ الفاتورة فارغ',
  invalid_invoice_date: 'تاريخ الفاتورة غير مفهوم',
  future_invoice_date: 'تاريخ الفاتورة في المستقبل',
  invoice_date_too_old: 'تاريخ الفاتورة قديم جدًا (قبل 2000)',
  invalid_amount: 'القيمة ليست رقمًا موجبًا صالحًا',
  customer_name_too_long: 'اسم العميل أطول من 120 حرفًا',
  branch_too_long: 'اسم الفرع أطول من 120 حرفًا',
  employee_too_long: 'اسم الموظف أطول من 120 حرفًا',
  notes_too_long: 'الملاحظات أطول من 500 حرف',
};

export interface ParsedCsv {
  headers: string[];
  /** Data rows (header excluded); fully empty rows are dropped. */
  rows: { rowNumber: number; cells: string[] }[];
  delimiter: string;
}

export interface ValidInvoiceRow {
  rowNumber: number;
  invoiceNumber: string;
  /** ISO-8601 timestamp (UTC) parsed from the mapped date cell. */
  invoiceDate: string;
  customerName: string | null;
  amount: number | null;
  branch: string | null;
  employee: string | null;
  notes: string | null;
  idempotencyKey: string;
}

export interface RejectedInvoiceRow {
  rowNumber: number;
  reasons: InvoiceRowReason[];
  /** Invoice number as written, when present, to help locate the row. */
  invoiceNumber: string | null;
}

export interface DuplicateInvoiceRow {
  rowNumber: number;
  reason: 'duplicate_in_file' | 'duplicate_existing';
  invoiceNumber: string;
  idempotencyKey: string;
  /** Row number of the first occurrence, for in-file duplicates. */
  firstRowNumber: number | null;
}

export interface InvoiceCsvPreview {
  fileFingerprint: string;
  headers: string[];
  mapping: InvoiceColumnMapping;
  /** Required fields with no mapped column; when non-empty nothing is valid. */
  missingRequiredFields: InvoiceField[];
  totalRows: number;
  valid: ValidInvoiceRow[];
  rejected: RejectedInvoiceRow[];
  duplicates: DuplicateInvoiceRow[];
  counts: { valid: number; rejected: number; duplicates: number };
}

export interface InvoiceImportPayload {
  fileFingerprint: string;
  rows: Omit<ValidInvoiceRow, 'rowNumber'>[];
}

export interface PreviewInvoiceCsvOptions {
  mapping?: InvoiceColumnMapping;
  /** Idempotency keys already saved (from a previous import / the database). */
  existingKeys?: Iterable<string>;
  /** Already-saved invoices; their keys are computed and merged in. */
  existingInvoices?: { invoiceNumber: string; invoiceDate: string; branch?: string | null }[];
  /** Reference "now" for future-date validation (defaults to the real now). */
  now?: Date;
}

const HEADER_ALIASES: Record<InvoiceField, string[]> = {
  invoiceNumber: [
    'invoice number', 'invoice no', 'invoice id', 'invoice', 'receipt number',
    'receipt no', 'order number', 'order id', 'bill number', 'رقم الفاتورة',
    'رقم فاتورة', 'الفاتورة', 'رقم الإيصال', 'رقم الايصال', 'رقم الطلب',
    'رقم الأوردر', 'كود الفاتورة', 'مسلسل الفاتورة',
  ],
  invoiceDate: [
    'invoice date', 'date', 'datetime', 'timestamp', 'time', 'created at',
    'تاريخ الفاتورة', 'التاريخ', 'تاريخ', 'وقت الفاتورة', 'التاريخ والوقت',
    'تاريخ الإصدار', 'تاريخ الاصدار',
  ],
  customerName: [
    'customer name', 'customer', 'client name', 'client', 'name',
    'اسم العميل', 'العميل', 'اسم الزبون', 'الزبون', 'الاسم',
  ],
  amount: [
    'amount', 'total', 'price', 'value', 'grand total', 'invoice total',
    'القيمة', 'المبلغ', 'الإجمالي', 'الاجمالي', 'السعر', 'قيمة الفاتورة',
    'إجمالي الفاتورة', 'اجمالي الفاتورة', 'المجموع',
  ],
  branch: [
    'branch', 'branch name', 'location', 'store', 'shop', 'الفرع', 'اسم الفرع',
    'المحل', 'المتجر', 'الموقع',
  ],
  employee: [
    'employee', 'employee name', 'staff', 'salesperson', 'cashier', 'الموظف',
    'اسم الموظف', 'البائع', 'الكاشير', 'مندوب المبيعات',
  ],
  notes: ['notes', 'note', 'comment', 'description', 'ملاحظات', 'ملاحظة', 'وصف', 'بيان'],
};

const NORMALIZED_ALIASES: { field: InvoiceField; aliases: Set<string> }[] = INVOICE_FIELDS.map(
  (field) => ({ field, aliases: new Set(HEADER_ALIASES[field].map(normalizeForMatching)) }),
);

/**
 * Deterministic 64-bit-style fingerprint as 16 hex chars (two cyrb53 lanes),
 * stable across runs/platforms and safe for the project's ES2017 target.
 * Not cryptographic — it only needs to identify identical content/rows.
 */
export function fingerprintText(text: string): string {
  const lane = (seed: number): string => {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < text.length; i += 1) {
      const char = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ char, 2654435761);
      h2 = Math.imul(h2 ^ char, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  };
  return lane(0).slice(0, 8) + lane(0x9e3779b9).slice(0, 8);
}

/**
 * Stable identity of one invoice: normalized number + calendar date +
 * normalized branch. Amount/customer are excluded on purpose, so re-importing
 * a corrected export of the same invoice still dedupes instead of doubling.
 */
export function invoiceIdempotencyKey(invoice: {
  invoiceNumber: string;
  invoiceDate: string;
  branch?: string | null;
}): string {
  const datePart = invoice.invoiceDate.slice(0, 10);
  const identity = [
    normalizeForMatching(invoice.invoiceNumber),
    datePart,
    invoice.branch ? normalizeForMatching(invoice.branch) : '',
  ].join('|');
  return `inv_${fingerprintText(identity)}`;
}

function detectDelimiter(text: string): string {
  const firstLineEnd = text.search(/\r\n|\r|\n/);
  const firstLine = firstLineEnd === -1 ? text : text.slice(0, firstLineEnd);
  let inQuotes = false;
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 };
  for (const char of firstLine) {
    if (char === '"') inQuotes = !inQuotes;
    else if (!inQuotes && char in counts) counts[char] += 1;
  }
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return best && best[1] > 0 ? best[0] : ',';
}

/**
 * Parses CSV text: strips a UTF-8 BOM, auto-detects comma/semicolon/tab,
 * handles quoted fields (embedded delimiters, newlines, "" escapes) and
 * CRLF/CR/LF line endings. The first record is the header. Row numbers are
 * 1-based positions among data rows as they appear in the file (empty rows
 * are skipped but keep consuming their number, so numbers match the file).
 */
export function parseCsv(text: string): ParsedCsv {
  const source = text.replace(/^﻿/, '');
  const delimiter = detectDelimiter(source);
  const records: string[][] = [];
  let record: string[] = [];
  let cell = '';
  let inQuotes = false;
  let cellQuoted = false;

  const endCell = () => {
    record.push(cellQuoted ? cell : cell.trim());
    cell = '';
    cellQuoted = false;
  };
  const endRecord = () => {
    endCell();
    records.push(record);
    record = [];
  };

  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (inQuotes) {
      if (char === '"') {
        if (source[i + 1] === '"') { cell += '"'; i += 1; } else inQuotes = false;
      } else cell += char;
    } else if (char === '"' && cell.trim() === '') {
      inQuotes = true;
      cellQuoted = true;
      cell = '';
    } else if (char === delimiter) {
      endCell();
    } else if (char === '\r' || char === '\n') {
      if (char === '\r' && source[i + 1] === '\n') i += 1;
      endRecord();
    } else {
      cell += char;
    }
  }
  if (cell !== '' || record.length > 0) endRecord();

  const [headerRecord, ...dataRecords] = records;
  const headers = (headerRecord ?? []).map((header) => header.trim());
  const rows = dataRecords
    .map((cells, index) => ({ rowNumber: index + 1, cells }))
    .filter(({ cells }) => cells.some((value) => value.trim() !== ''));
  return { headers, rows, delimiter };
}

/**
 * Suggests a column for each field from Arabic/English header aliases.
 * Each column is claimed by at most one field (first field in
 * INVOICE_FIELDS order wins); unmapped fields are absent from the result.
 */
export function suggestColumnMapping(headers: string[]): InvoiceColumnMapping {
  const mapping: InvoiceColumnMapping = {};
  const claimed = new Set<number>();
  const normalizedHeaders = headers.map(normalizeForMatching);
  for (const { field, aliases } of NORMALIZED_ALIASES) {
    const index = normalizedHeaders.findIndex(
      (header, i) => header !== '' && !claimed.has(i) && aliases.has(header),
    );
    if (index !== -1) {
      mapping[field] = index;
      claimed.add(index);
    }
  }
  return mapping;
}

function toLatinDigits(value: string): string {
  return value
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
}

/**
 * Parses an invoice date cell: ISO dates/timestamps, YYYY/MM/DD, DD/MM/YYYY
 * (also with - or .), optional HH:mm[:ss] and AM/PM (ص/م), Arabic-Indic
 * digits, or an Excel serial number. Naive times are read as UTC so the
 * result is deterministic. Returns null when unparseable or impossible
 * (e.g. 31/02/2026).
 */
export function parseInvoiceDate(raw: string): Date | null {
  const value = toLatinDigits(raw.trim());
  if (!value) return null;

  if (/^\d{5}(\.\d+)?$/.test(value)) {
    const serial = Number(value);
    if (serial >= 20000 && serial <= 80000) {
      // Excel epoch 1899-12-30 (absorbs the historic 1900 leap-year bug).
      return new Date(Date.UTC(1899, 11, 30) + Math.round(serial * 24 * 60 * 60 * 1000));
    }
    return null;
  }

  const match = /^(\d{4}|\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4}|\d{1,2})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm|ص|م)?)?$/i
    .exec(value)
    ?? /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(value);
  if (!match) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && /\d{4}/.test(value) ? new Date(parsed) : null;
  }

  let year: number; let month: number; let day: number;
  if (match[1].length === 4) {
    year = Number(match[1]); month = Number(match[2]); day = Number(match[3]);
  } else if (match[3].length === 4) {
    day = Number(match[1]); month = Number(match[2]); year = Number(match[3]);
  } else {
    return null;
  }
  let hour = match[4] ? Number(match[4]) : 0;
  const minute = match[5] ? Number(match[5]) : 0;
  const second = match[6] ? Number(match[6]) : 0;
  const meridiem = match[7]?.toLowerCase();
  if (meridiem === 'pm' || meridiem === 'م') { if (hour < 12) hour += 12; }
  if (meridiem === 'am' || meridiem === 'ص') { if (hour === 12) hour = 0; }
  if (hour > 23 || minute > 59 || second > 59) return null;

  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day
  ) return null;
  return date;
}

/**
 * Parses an amount cell: Arabic-Indic digits, thousand separators, decimal
 * comma or point, and a trailing currency word (جنيه / ج.م / EGP …) are all
 * accepted. Returns null for anything that is not a positive finite number.
 */
export function parseInvoiceAmount(raw: string): number | null {
  let value = toLatinDigits(raw.trim())
    .replace(/(جنيه|ج\.?\s*م\.?|egp|sar|aed|kwd|usd|eur|ر\.?\s*س\.?|د\.?\s*إ\.?)/gi, '')
    .replace(/[\s ]/g, '');
  if (!value) return null;
  const hasDot = value.includes('.');
  const hasComma = value.includes(',');
  if (hasDot && hasComma) {
    // The last separator is the decimal one (1,250.50 or 1.250,50).
    if (value.lastIndexOf(',') > value.lastIndexOf('.')) {
      value = value.replace(/\./g, '').replace(',', '.');
    } else {
      value = value.replace(/,/g, '');
    }
  } else if (hasComma) {
    value = /^\d+,\d{1,2}$/.test(value) ? value.replace(',', '.') : value.replace(/,/g, '');
  }
  if (!/^\d+(\.\d+)?$/.test(value)) return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 && amount <= 100_000_000 ? amount : null;
}

function cellAt(cells: string[], mapping: InvoiceColumnMapping, field: InvoiceField): string {
  const index = mapping[field];
  return index === null || index === undefined ? '' : (cells[index] ?? '').trim();
}

function optionalText(value: string): string | null {
  return value === '' ? null : value;
}

/**
 * Builds the import preview. Nothing is saved: the caller shows valid /
 * rejected / duplicate rows, and only on explicit confirmation builds the
 * payload with buildInvoiceImportPayload and persists it.
 */
export function previewInvoiceCsv(
  input: string | ParsedCsv,
  options: PreviewInvoiceCsvOptions = {},
): InvoiceCsvPreview {
  const parsed = typeof input === 'string' ? parseCsv(input) : input;
  const fileFingerprint = typeof input === 'string'
    ? fingerprintText(input.replace(/^﻿/, '').replace(/\r\n?/g, '\n').trim())
    : fingerprintText([parsed.headers.join(','), ...parsed.rows.map((r) => r.cells.join(','))].join('\n'));
  const mapping = options.mapping ?? suggestColumnMapping(parsed.headers);
  const missingRequiredFields = REQUIRED_INVOICE_FIELDS.filter(
    (field) => mapping[field] === null || mapping[field] === undefined,
  );
  const now = options.now ?? new Date();
  const existing = new Set<string>(options.existingKeys ?? []);
  for (const invoice of options.existingInvoices ?? []) {
    existing.add(invoiceIdempotencyKey(invoice));
  }

  const valid: ValidInvoiceRow[] = [];
  const rejected: RejectedInvoiceRow[] = [];
  const duplicates: DuplicateInvoiceRow[] = [];
  const seenInFile = new Map<string, number>();

  for (const { rowNumber, cells } of parsed.rows) {
    const invoiceNumber = cellAt(cells, mapping, 'invoiceNumber');
    if (missingRequiredFields.length > 0) {
      rejected.push({ rowNumber, reasons: ['missing_required_column'], invoiceNumber: optionalText(invoiceNumber) });
      continue;
    }
    const reasons: InvoiceRowReason[] = [];
    if (cells.length !== parsed.headers.length) reasons.push('wrong_column_count');
    if (!invoiceNumber) reasons.push('missing_invoice_number');
    else if (invoiceNumber.length > 64) reasons.push('invoice_number_too_long');

    const dateCell = cellAt(cells, mapping, 'invoiceDate');
    let invoiceDate: Date | null = null;
    if (!dateCell) reasons.push('missing_invoice_date');
    else {
      invoiceDate = parseInvoiceDate(dateCell);
      if (!invoiceDate) reasons.push('invalid_invoice_date');
      else if (invoiceDate.getTime() > now.getTime() + 24 * 60 * 60 * 1000) reasons.push('future_invoice_date');
      else if (invoiceDate.getUTCFullYear() < 2000) reasons.push('invoice_date_too_old');
    }

    const amountCell = cellAt(cells, mapping, 'amount');
    const amount = amountCell === '' ? null : parseInvoiceAmount(amountCell);
    if (amountCell !== '' && amount === null) reasons.push('invalid_amount');

    const customerName = cellAt(cells, mapping, 'customerName');
    const branch = cellAt(cells, mapping, 'branch');
    const employee = cellAt(cells, mapping, 'employee');
    const notes = cellAt(cells, mapping, 'notes');
    if (customerName.length > 120) reasons.push('customer_name_too_long');
    if (branch.length > 120) reasons.push('branch_too_long');
    if (employee.length > 120) reasons.push('employee_too_long');
    if (notes.length > 500) reasons.push('notes_too_long');

    if (reasons.length > 0 || !invoiceDate) {
      rejected.push({ rowNumber, reasons, invoiceNumber: optionalText(invoiceNumber) });
      continue;
    }

    const row: ValidInvoiceRow = {
      rowNumber,
      invoiceNumber,
      invoiceDate: invoiceDate.toISOString(),
      customerName: optionalText(customerName),
      amount,
      branch: optionalText(branch),
      employee: optionalText(employee),
      notes: optionalText(notes),
      idempotencyKey: invoiceIdempotencyKey({
        invoiceNumber,
        invoiceDate: invoiceDate.toISOString(),
        branch: optionalText(branch),
      }),
    };
    const firstRowNumber = seenInFile.get(row.idempotencyKey);
    if (firstRowNumber !== undefined) {
      duplicates.push({
        rowNumber, reason: 'duplicate_in_file', invoiceNumber,
        idempotencyKey: row.idempotencyKey, firstRowNumber,
      });
    } else if (existing.has(row.idempotencyKey)) {
      seenInFile.set(row.idempotencyKey, rowNumber);
      duplicates.push({
        rowNumber, reason: 'duplicate_existing', invoiceNumber,
        idempotencyKey: row.idempotencyKey, firstRowNumber: null,
      });
    } else {
      seenInFile.set(row.idempotencyKey, rowNumber);
      valid.push(row);
    }
  }

  return {
    fileFingerprint,
    headers: parsed.headers,
    mapping,
    missingRequiredFields,
    totalRows: parsed.rows.length,
    valid,
    rejected,
    duplicates,
    counts: { valid: valid.length, rejected: rejected.length, duplicates: duplicates.length },
  };
}

/**
 * Confirm payload: valid rows only (rejected and duplicate rows can never
 * reach persistence through here), plus the file fingerprint for the import
 * record. Still no saving — the caller sends this to its own action.
 */
export function buildInvoiceImportPayload(preview: InvoiceCsvPreview): InvoiceImportPayload {
  return {
    fileFingerprint: preview.fileFingerprint,
    rows: preview.valid.map((row) => ({
      invoiceNumber: row.invoiceNumber,
      invoiceDate: row.invoiceDate,
      customerName: row.customerName,
      amount: row.amount,
      branch: row.branch,
      employee: row.employee,
      notes: row.notes,
      idempotencyKey: row.idempotencyKey,
    })),
  };
}
