// File: app/employee/actions.ts
'use server';

import { randomInt } from 'crypto';
import { revalidatePath } from 'next/cache';
import { featuresOf, requireProfile, safeError } from '@/lib/server/auth';
import { decryptSecret, hashSecret } from '@/lib/security/crypto';
import { checkRateLimit } from '@/lib/security/rate-limit';
import {
  cleanGoogleUrl,
  cleanPhone,
  cleanStr,
  isValidTimezone,
  numInRange,
  optStr,
} from '@/lib/security/validation';
import { sendAutomatedCompanyWhatsApp } from '@/lib/whatsapp/send-invite';
import type { EnabledFeatures, PreClaim, Profile } from '@/lib/types/database';
import { isUuid } from '@/lib/employee/claim-flow';

interface LeaderboardEntry {
  profile_id: string;
  full_name: string | null;
  points: number;
  fraud_warnings: number;
}

/**
 * Claim columns safe to return to the employee who owns the claim: no client
 * phone, no precise GPS, no device hash, no voice transcript echo.
 */
const EMPLOYEE_CLAIM_COLUMNS =
  'id, company_id, employee_id, expected_client_name, invoice_number, invoice_timestamp, verification_code, service_notes, quick_tags, ocr_captured_name, qr_scanned_at, location_zone, location_id, status, matched_at, client_submission_id, created_at';

const PLACE_ID_PATTERN = /^[A-Za-z0-9_-]{10,255}$/;
const COORDINATE_LIKE = /^-?\d{1,3}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}$/;

/** Offset of `timeZone` from UTC (ms) at the given instant. */
function timeZoneOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** UTC bounds [start, end) of today in the company's timezone. */
function todayBounds(timeZone: string | null | undefined): { start: Date; end: Date } {
  const tz = isValidTimezone(timeZone) ? timeZone : 'Africa/Cairo';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const midnightUtc = (dayOffset: number) => {
    const guess = Date.UTC(get('year'), get('month') - 1, get('day') + dayOffset);
    let start = guess - timeZoneOffsetMs(new Date(guess), tz);
    start = guess - timeZoneOffsetMs(new Date(start), tz);
    return new Date(start);
  };
  return { start: midnightUtc(0), end: midnightUtc(1) };
}

/** Server-generated visit code; client-supplied codes are never trusted. */
function generateVerificationCode(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i += 1) code += alphabet[randomInt(alphabet.length)];
  return `RF-${code}`;
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function getEmployeeBundle(): Promise<{
  success: boolean;
  profile?: Profile;
  enabledFeatures?: EnabledFeatures;
  maxDailyClaims?: number;
  todayClaimsCount?: number;
  timezone?: string;
  googleReviewUrl?: string | null;
  error?: string;
}> {
  try {
    const { adminClient, profile, company } = await requireProfile(['employee']);
    if (!company) return { success: false, error: 'Company not found.' };

    const { start, end } = todayBounds(company.timezone);
    const { count, error } = await adminClient
      .from('pre_claims')
      .select('id', { count: 'exact', head: true })
      .eq('company_id', profile.company_id as string)
      .eq('employee_id', profile.id)
      .gte('created_at', start.toISOString())
      .lt('created_at', end.toISOString());
    if (error) {
      return { success: false, error: safeError(error, 'Failed to load employee data.') };
    }

    return {
      success: true,
      profile,
      // Restrictive by default: missing/partial feature config means OFF,
      // never silently all-on.
      enabledFeatures: featuresOf(company),
      maxDailyClaims: company.max_daily_claims_per_employee,
      todayClaimsCount: typeof count === 'number' ? count : 0,
      timezone: isValidTimezone(company.timezone) ? company.timezone : 'Africa/Cairo',
      googleReviewUrl: cleanGoogleUrl(company.google_review_url),
    };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load employee data.') };
  }
}

export async function submitPreClaim(input: {
  expectedClientName: string;
  invoiceNumber: string;
  invoiceTimestamp: string;
  quickTags: string[] | null;
  voiceTranscript: string | null;
  /** Ignored: the verification code is always generated server-side. */
  verificationCode?: string | null;
  ocrCapturedName: string | null;
  qrScannedAt?: string | null;
  clientPhone: string | null;
  /** Explicit client consent to be contacted on WhatsApp. Without it the
   *  phone is neither stored nor messaged. */
  clientConsent?: boolean;
  latitude?: number | null;
  longitude?: number | null;
  locationZone?: string | null;
  clientSubmissionId?: string | null;
}): Promise<{ success: boolean; claim?: PreClaim; whatsappSent?: boolean; idempotentReplay?: boolean; error?: string }> {
  try {
    const { adminClient, profile, company } = await requireProfile(['employee']);
    const companyId = profile.company_id as string;
    if (!company) return { success: false, error: 'Company not found.' };
    if (!input || typeof input !== 'object') {
      return { success: false, error: 'Invalid claim data.' };
    }
    const features = featuresOf(company);

    // --- Strict validation of every field ---
    const expectedClientName = cleanStr(input.expectedClientName, 120);
    if (!expectedClientName || expectedClientName.length < 2) {
      return { success: false, error: 'Please provide the client name.' };
    }
    const invoiceNumber = cleanStr(input.invoiceNumber, 64);
    if (!invoiceNumber || /[\u0000-\u001f\u007f]/.test(invoiceNumber)) {
      return { success: false, error: 'Please provide a valid invoice number.' };
    }
    const invoiceDate = parseDate(input.invoiceTimestamp);
    const now = Date.now();
    if (
      !invoiceDate ||
      invoiceDate.getTime() > now + 24 * 60 * 60 * 1000 ||
      invoiceDate.getTime() < now - 180 * 24 * 60 * 60 * 1000
    ) {
      return { success: false, error: 'Please provide a valid invoice date and time.' };
    }

    let quickTags: string[] | null = null;
    if (input.quickTags !== null && input.quickTags !== undefined) {
      if (!Array.isArray(input.quickTags) || input.quickTags.length > 20) {
        return { success: false, error: 'Invalid quick tags.' };
      }
      const cleaned = input.quickTags.map((tag) => cleanStr(tag, 40));
      if (cleaned.some((tag) => tag === null)) {
        return { success: false, error: 'Invalid quick tags.' };
      }
      quickTags = [...new Set(cleaned as string[])];
      if (quickTags.length === 0) quickTags = null;
    }

    const voiceTranscript = optStr(input.voiceTranscript, 2000);
    if (voiceTranscript === undefined) {
      return { success: false, error: 'Voice note is too long.' };
    }
    const ocrCapturedName = optStr(input.ocrCapturedName, 120);
    if (ocrCapturedName === undefined) {
      return { success: false, error: 'Invalid captured name.' };
    }

    let qrScannedAt: string | null = null;
    if (input.qrScannedAt !== null && input.qrScannedAt !== undefined && input.qrScannedAt !== '') {
      const qrDate = parseDate(input.qrScannedAt);
      if (!qrDate || qrDate.getTime() > now + 5 * 60 * 1000 || qrDate.getTime() < now - 24 * 60 * 60 * 1000) {
        return { success: false, error: 'Invalid QR scan time.' };
      }
      qrScannedAt = qrDate.toISOString();
    }

    let clientPhone: string | null = null;
    if (input.clientPhone !== null && input.clientPhone !== undefined && input.clientPhone !== '') {
      clientPhone = cleanPhone(input.clientPhone);
      if (!clientPhone) {
        return { success: false, error: 'Please provide a valid client phone number.' };
      }
    }
    const clientConsent = input.clientConsent === true;

    const hasLat = input.latitude !== null && input.latitude !== undefined;
    const hasLng = input.longitude !== null && input.longitude !== undefined;
    if (hasLat !== hasLng) {
      return { success: false, error: 'Invalid location coordinates.' };
    }
    let latitude: number | null = null;
    let longitude: number | null = null;
    if (hasLat && hasLng) {
      const lat = numInRange(input.latitude, -90, 90);
      const lng = numInRange(input.longitude, -180, 180);
      if (lat === null || lng === null) {
        return { success: false, error: 'Invalid location coordinates.' };
      }
      // ~100m precision is plenty for branch attribution; never store exact GPS.
      latitude = Math.round(lat * 1000) / 1000;
      longitude = Math.round(lng * 1000) / 1000;
    }
    let locationZone = optStr(input.locationZone, 120);
    if (locationZone === undefined) {
      return { success: false, error: 'Invalid location zone.' };
    }
    // The client sometimes falls back to raw coordinates as the "zone" name.
    if (locationZone && COORDINATE_LIKE.test(locationZone)) locationZone = null;

    // --- Feature enforcement (server-side) ---
    // Data belonging to a disabled feature is stripped, not stored: the claim
    // itself still goes through. keyword_hooks has no client-supplied field in
    // this input, so there is nothing to strip here (matching side enforces it).
    if (!features.quick_tags) quickTags = null;
    const storedVoiceTranscript = features.voice_notes ? voiceTranscript : null;
    const storedOcrName = features.ocr_scanner ? ocrCapturedName : null;
    if (!features.qr_gateway) qrScannedAt = null;
    // Phone is PII: keep it only when the WhatsApp feature is on AND the
    // client explicitly consented to contact.
    const storedPhone = features.whatsapp_link && clientConsent ? clientPhone : null;

    const clientSubmissionId = input.clientSubmissionId ?? null;
    if (clientSubmissionId !== null && !isUuid(clientSubmissionId)) {
      return { success: false, error: 'Invalid submission id.' };
    }
    if (clientSubmissionId) {
      const { data: existing, error: existingError } = await adminClient
        .from('pre_claims')
        .select(EMPLOYEE_CLAIM_COLUMNS)
        .eq('company_id', companyId)
        .eq('employee_id', profile.id)
        .eq('client_submission_id', clientSubmissionId)
        .maybeSingle();
      if (existingError) return { success: false, error: safeError(existingError, 'Failed to submit pre-claim.') };
      if (existing) return { success: true, claim: existing as PreClaim, idempotentReplay: true };
    }

    // --- Daily limit, counted for real in the company's timezone ---
    const maxDaily = company.max_daily_claims_per_employee;
    const { start, end } = todayBounds(company.timezone);
    const countToday = async () => {
      const { count, error } = await adminClient
        .from('pre_claims')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', companyId)
        .eq('employee_id', profile.id)
        .gte('created_at', start.toISOString())
        .lt('created_at', end.toISOString());
      if (error) throw error;
      return count ?? 0;
    };
    if (!Number.isInteger(maxDaily) || maxDaily <= 0 || (await countToday()) >= maxDaily) {
      return { success: false, error: 'DAILY_LIMIT_REACHED' };
    }

    // --- Duplicate invoice inside the company (any status) ---
    const escapedInvoice = invoiceNumber.replace(/[%_\\]/g, (ch) => `\\${ch}`);
    const { data: duplicate, error: duplicateError } = await adminClient
      .from('pre_claims')
      .select('id')
      .eq('company_id', companyId)
      .ilike('invoice_number', escapedInvoice)
      .limit(1);
    if (duplicateError) {
      return { success: false, error: safeError(duplicateError, 'Failed to submit pre-claim.') };
    }
    if (duplicate && duplicate.length > 0) {
      return { success: false, error: 'DUPLICATE_INVOICE' };
    }

    const verificationCode = generateVerificationCode();
    const { data: claim, error } = await adminClient
      .from('pre_claims')
      .insert({
        company_id: companyId,
        employee_id: profile.id,
        expected_client_name: expectedClientName,
        invoice_number: invoiceNumber,
        invoice_timestamp: invoiceDate.toISOString(),
        quick_tags: quickTags ? { tags: quickTags } : null,
        voice_transcript: storedVoiceTranscript,
        verification_code: verificationCode,
        ocr_captured_name: storedOcrName,
        qr_scanned_at: qrScannedAt,
        client_phone: storedPhone,
        latitude,
        longitude,
        location_zone: locationZone,
        // Branch snapshot at claim creation; later reassignment never
        // rewrites historical attribution.
        location_id: profile.location_id ?? null,
        client_submission_id: clientSubmissionId,
        status: 'pending',
      })
      .select(EMPLOYEE_CLAIM_COLUMNS)
      .single();

    if (error || !claim) {
      if (error?.code === '23505' && clientSubmissionId) {
        const { data: existing } = await adminClient
          .from('pre_claims')
          .select(EMPLOYEE_CLAIM_COLUMNS)
          .eq('company_id', companyId)
          .eq('employee_id', profile.id)
          .eq('client_submission_id', clientSubmissionId)
          .maybeSingle();
        if (existing) return { success: true, claim: existing as PreClaim, idempotentReplay: true };
      }
      if (error?.code === '23505') return { success: false, error: 'DUPLICATE_INVOICE' };
      if (error?.message?.includes('Daily claim limit')) {
        return { success: false, error: 'DAILY_LIMIT_REACHED' };
      }
      return { success: false, error: safeError(error, 'Failed to submit pre-claim.') };
    }

    // Race guard for the daily limit: a concurrent submit may have slipped in
    // between the count and the insert.
    if ((await countToday()) > maxDaily) {
      await adminClient.from('pre_claims').delete().eq('id', claim.id).eq('company_id', companyId);
      return { success: false, error: 'DAILY_LIMIT_REACHED' };
    }

    // WhatsApp is intentionally separate: saving the claim never waits on it.
    revalidatePath('/employee');
    // EMPLOYEE_CLAIM_COLUMNS deliberately omits client_phone and GPS.
    return { success: true, claim: claim as PreClaim };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to submit pre-claim.') };
  }
}

export async function getMyClaims(opts?: {
  limit?: number;
  offset?: number;
}): Promise<{ success: boolean; claims?: PreClaim[]; total?: number; error?: string }> {
  try {
    const { adminClient, profile } = await requireProfile(['employee']);
    const limit =
      typeof opts?.limit === 'number' && Number.isInteger(opts.limit) && opts.limit > 0
        ? Math.min(opts.limit, 200)
        : 100;
    const offset =
      typeof opts?.offset === 'number' && Number.isInteger(opts.offset) && opts.offset >= 0
        ? opts.offset
        : 0;

    const { data, error, count } = await adminClient
      .from('pre_claims')
      .select(EMPLOYEE_CLAIM_COLUMNS, { count: 'exact' })
      .eq('company_id', profile.company_id as string)
      .eq('employee_id', profile.id)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) return { success: false, error: safeError(error, 'Failed to load claims.') };
    return { success: true, claims: (data ?? []) as PreClaim[], total: count ?? data?.length ?? 0 };
  } catch (err) {
    return { success: false, error: safeError(err, 'Failed to load claims.') };
  }
}

export async function getLeaderboard(): Promise<{
  success: boolean;
  entries?: LeaderboardEntry[];
  error?: string;
}> {
  try {
    // requireProfile enforces an active employee in an active company.
    const { supabase } = await requireProfile(['employee']);
    const { data, error } = await supabase.rpc('get_company_leaderboard');

    if (error || !Array.isArray(data)) {
      if (error) console.error('[ReviewFox] leaderboard RPC failed', error);
      return { success: false, error: 'Leaderboard is unavailable right now.' };
    }
    const entries: LeaderboardEntry[] = data.slice(0, 100).map((row: Record<string, unknown>) => ({
      profile_id: typeof row.profile_id === 'string' ? row.profile_id : '',
      full_name: typeof row.full_name === 'string' ? row.full_name : null,
      points: typeof row.points === 'number' && Number.isFinite(row.points) ? row.points : 0,
      fraud_warnings:
        typeof row.fraud_warnings === 'number' && Number.isFinite(row.fraud_warnings)
          ? row.fraud_warnings
          : 0,
    }));
    return { success: true, entries };
  } catch (err) {
    return { success: false, error: safeError(err, 'Leaderboard is unavailable right now.') };
  }
}

/** Optional post-save WhatsApp invite. Claim saving never waits on this. */
export async function sendClaimWhatsAppInvite(claimId: string): Promise<{ success: boolean; sent?: boolean; error?: string }> {
  try {
    if (!isUuid(claimId)) return { success: false, error: 'Invalid claim.' };
    const { adminClient, profile, company } = await requireProfile(['employee']);
    if (!company) return { success: false, error: 'Company not found.' };
    const features = featuresOf(company);
    if (!features.whatsapp_link) return { success: false, error: 'LOCKED_FEATURE' };
    const companyId = profile.company_id as string;
    const { data: claim, error } = await adminClient
      .from('pre_claims')
      .select('id, expected_client_name, verification_code, client_phone, client_consent, location_zone')
      .eq('id', claimId).eq('company_id', companyId).eq('employee_id', profile.id).maybeSingle();
    if (error || !claim) return { success: false, error: 'Claim not found.' };
    if (!claim.client_phone || claim.client_consent !== true) return { success: false, error: 'CONSENT_REQUIRED' };
    const [employeeAllowed, phoneAllowed] = await Promise.all([
      checkRateLimit(adminClient, `whatsapp:emp:${companyId}:${profile.id}`, 20, 3600),
      checkRateLimit(adminClient, `whatsapp:phone:${hashSecret(claim.client_phone)}`, 3, 86400),
    ]);
    if (!employeeAllowed || !phoneAllowed) return { success: false, error: 'RATE_LIMITED' };
    const { data: companyData } = await adminClient
      .from('companies')
      .select('name, google_place_id, google_review_url, whatsapp_phone_number_id, whatsapp_access_token')
      .eq('id', companyId).single();
    const cleanUrl = cleanGoogleUrl(companyData?.google_review_url);
    const placeId = typeof companyData?.google_place_id === 'string' && PLACE_ID_PATTERN.test(companyData.google_place_id.trim())
      ? companyData.google_place_id.trim() : null;
    const reviewLink = cleanUrl || (placeId ? `https://search.google.com/local/writereview?placeid=${encodeURIComponent(placeId)}` : null);
    if (!reviewLink) return { success: false, error: 'REVIEW_LINK_UNAVAILABLE' };
    let companyAccessToken: string | null = null;
    if (companyData?.whatsapp_access_token) {
      try { companyAccessToken = decryptSecret(companyData.whatsapp_access_token); }
      catch { return { success: false, error: 'WHATSAPP_UNAVAILABLE' }; }
    }
    const result = await sendAutomatedCompanyWhatsApp({
      clientPhone: claim.client_phone,
      clientName: claim.expected_client_name,
      companyName: companyData?.name || company.name || 'ReviewFox',
      employeeName: profile.full_name || 'فريق العمل',
      locationZone: claim.location_zone,
      latitude: null, longitude: null,
      googleReviewUrl: reviewLink,
      verificationCode: features.promo_codes ? claim.verification_code : null,
      companyPhoneId: companyData?.whatsapp_phone_number_id || null,
      companyAccessToken,
    });
    return { success: result.sent, sent: result.sent, error: result.sent ? undefined : 'WHATSAPP_UNAVAILABLE' };
  } catch (err) {
    return { success: false, error: safeError(err, 'WhatsApp invite failed.') };
  }
}
