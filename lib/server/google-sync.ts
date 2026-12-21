// File: lib/server/google-sync.ts
// Shared Google Business Profile connection logic for onboarding, the
// dashboard "sync now" action and the cron route.
//
// Truthfulness rules (onboarding items 2-6):
//  - Discovery only *reads* Google; it never creates or selects branches.
//  - Sync only touches company_locations rows the owner explicitly selected
//    (google_selected = true with a google_location_name). It never
//    discovers, auto-creates or auto-selects locations.
//  - HTTP failures are classified and surfaced, never swallowed as [].
//  - invalid_grant clears only the refresh token; email/connected_at stay
//    so the UI can show reconnect context.
//  - Disconnect clears token + sync state but keeps branches/reviews and
//    the selected flags, so a reconnect can reuse the selection.
// Secrets (refresh/access tokens) are never logged or put in audit details.
import 'server-only';
import { decryptSecret, encryptSecret } from '@/lib/security/crypto';
import { transitionClaim } from '@/lib/server/claims';
import type { DiscoveredGoogleLocation, GoogleErrorCode } from '@/lib/onboarding/types';
import type { EnabledFeatures } from '@/lib/types/database';

export type { DiscoveredGoogleLocation, GoogleErrorCode };

/** Minimal fetch shape so unit tests can inject a fake without a network. */
export type GoogleFetch = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export interface GoogleSyncOptions {
  fetchFn?: GoogleFetch;
  actorId?: string | null;
  now?: () => Date;
  /** Test seam: override AI matching (defaults to lib/ai/review-matcher). */
  matcher?: GoogleReviewMatcher;
}

export type GoogleMatchDecision = 'matched' | 'needs_review' | 'fraud_flagged' | null;

export interface GoogleMatchOutcome {
  aiResult: {
    confidence: number;
    ai_reasoning_ar: string;
    ai_reasoning_en: string;
    is_suspicious: boolean;
  };
  decision: GoogleMatchDecision;
  matchedClaimId: string | null;
  candidateClaimId: string | null;
}

export type GoogleReviewMatcher = (
  admin: Admin,
  company: GoogleCompanyRow,
  review: { reviewerName: string; reviewText: string; rating: number; reviewDateIso: string },
) => Promise<GoogleMatchOutcome>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Admin = any;

export type GoogleSyncErrorCode = GoogleErrorCode | 'invalid_selection';

/** Typed failure carrying a UI-mappable code (see googleErrorMessage). */
export class GoogleSyncError extends Error {
  code: GoogleSyncErrorCode;
  constructor(code: GoogleSyncErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'GoogleSyncError';
    this.code = code;
  }
}

export interface GoogleCompanyRow {
  id: string;
  status?: string | null;
  enabled_features?: unknown;
  reward_per_review?: number | null;
  google_refresh_token?: string | null;
  google_location_name?: string | null;
  google_connected_email?: string | null;
  google_connected_at?: string | null;
}

export interface SyncLocation {
  path: string;
  locationId: string | null;
  branchName: string | null;
}

export interface GoogleLocationSelection {
  path: string;
  title?: string | null;
  address?: string | null;
  branchName?: string | null;
  name?: string | null;
  /** Existing branch to link (e.g. the manual first branch), if any. */
  locationId?: string | null;
}

export interface NormalizedGoogleLocationSelection {
  path: string;
  title: string | null;
  address: string | null;
  branchName: string | null;
  locationId: string | null;
}

export interface SyncGoogleCompanyResult {
  ok: boolean;
  synced: number;
  status: 'ok' | 'error' | 'partial';
  errorCode: GoogleErrorCode | null;
  /** Number of selected locations sync was attempted for. */
  locations: number;
  failedLocations: number;
  locationPaths: string[];
}

const STAR_RATING_MAP: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
const MAX_REVIEW_PAGES_PER_LOCATION = 10; // 50/page => up to 500 reviews/location/run
const RETRY_UNMATCHED_LIMIT = 10;
const MAX_DISCOVERY_PAGES = 20;
const MAX_SELECTIONS = 100;
const LOCATION_PATH_PATTERN = /^accounts\/[A-Za-z0-9_-]+\/locations\/[A-Za-z0-9_-]+$/;
const ACCOUNT_PATH_PATTERN = /^accounts\/[A-Za-z0-9_-]+$/;

const defaultFetch: GoogleFetch = (url, init) =>
  fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(15_000) });

function fetchOf(opts?: GoogleSyncOptions): GoogleFetch {
  return opts?.fetchFn ?? defaultFetch;
}

function nowIso(opts?: GoogleSyncOptions): string {
  return (opts?.now ? opts.now() : new Date()).toISOString();
}

async function fetchJson(
  fetchFn: GoogleFetch,
  url: string,
  init: RequestInit,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }> {
  const res = await fetchFn(url, init);
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { ok: res.ok, status: res.status, data };
}

/** Best-effort audit row; never blocks the operation, never carries secrets. */
export async function auditGoogle(
  admin: Admin,
  companyId: string,
  actorId: string | null | undefined,
  action: string,
  details: Record<string, unknown> = {},
): Promise<void> {
  try {
    await admin.from('audit_logs').insert({
      company_id: companyId,
      actor_id: actorId ?? null,
      action,
      entity_type: 'company',
      entity_id: companyId,
      details,
    });
  } catch {
    /* audit is best-effort */
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

export function isValidGoogleLocationPath(path: unknown): path is string {
  return typeof path === 'string' && LOCATION_PATH_PATTERN.test(path.trim());
}

/**
 * Map a Google HTTP failure to a UI error code. `data` is the parsed error
 * body when available (OAuth `error` string or API `error.status`).
 */
export function classifyGoogleHttpError(
  status: number,
  data?: Record<string, unknown> | null,
): GoogleErrorCode {
  const oauthError = typeof data?.error === 'string' ? data.error : null;
  if (oauthError === 'invalid_grant') return 'token_expired';
  const apiError =
    data?.error && typeof data.error === 'object'
      ? (data.error as { status?: unknown })
      : null;
  const apiStatus = typeof apiError?.status === 'string' ? apiError.status : null;
  if (apiStatus === 'RESOURCE_EXHAUSTED') return 'rate_limited';
  if (apiStatus === 'PERMISSION_DENIED') return 'location_forbidden';
  if (apiStatus === 'UNAUTHENTICATED') return 'token_expired';
  if (status === 401) return 'token_expired';
  if (status === 403) return 'location_forbidden';
  if (status === 429) return 'rate_limited';
  return 'sync_failed';
}

/**
 * OAuth callback error mapping: a user declining consent is distinct from a
 * broken/missing authorization code.
 */
export function classifyOAuthCallbackError(
  errorParam: string | null | undefined,
  code: string | null | undefined,
): GoogleErrorCode | null {
  if (errorParam === 'access_denied') return 'access_denied';
  if (errorParam) return 'token_failed';
  if (!code || code.length > 512) return 'token_failed';
  return null;
}

export interface RefreshTokenResolution {
  ok: boolean;
  action: 'store_new' | 'keep_existing' | 'missing';
  errorCode: 'missing_refresh_token' | null;
}

/**
 * Item 2: Google sometimes returns no refresh_token on reconnect. That is
 * only fatal when there is no already-stored token to keep using; the caller
 * must not mark the company connected (email/connected_at) in that case.
 */
export function resolveRefreshTokenUpdate(
  newRefreshToken: string | null | undefined,
  existingRefreshToken?: string | null,
): RefreshTokenResolution;
export function resolveRefreshTokenUpdate(input: {
  newRefreshToken?: string | null;
  refreshToken?: string | null;
  existingRefreshToken?: string | null;
}): RefreshTokenResolution;
export function resolveRefreshTokenUpdate(
  a:
    | string
    | null
    | undefined
    | { newRefreshToken?: string | null; refreshToken?: string | null; existingRefreshToken?: string | null },
  b?: string | null,
): RefreshTokenResolution {
  const newToken =
    a && typeof a === 'object' ? (a.newRefreshToken ?? a.refreshToken ?? null) : a;
  const existingToken = a && typeof a === 'object' ? (a.existingRefreshToken ?? null) : b;
  if (typeof newToken === 'string' && newToken.trim()) {
    return { ok: true, action: 'store_new', errorCode: null };
  }
  if (typeof existingToken === 'string' && existingToken.trim()) {
    return { ok: true, action: 'keep_existing', errorCode: null };
  }
  return { ok: false, action: 'missing', errorCode: 'missing_refresh_token' };
}

/** Format a Business Information `storefrontAddress` (or a plain string). */
export function parseGoogleAddress(value: unknown): string | null {
  if (typeof value === 'string') return value.trim().slice(0, 500) || null;
  if (!value || typeof value !== 'object') return null;
  const addr = value as Record<string, unknown>;
  if (typeof addr.formattedAddress === 'string' && addr.formattedAddress.trim()) {
    return addr.formattedAddress.trim().slice(0, 500);
  }
  const parts: string[] = [];
  if (Array.isArray(addr.addressLines)) {
    for (const line of addr.addressLines) {
      if (typeof line === 'string' && line.trim()) parts.push(line.trim());
    }
  }
  for (const key of ['locality', 'administrativeArea', 'postalCode', 'regionCode']) {
    const v = addr[key];
    if (typeof v === 'string' && v.trim() && !parts.includes(v.trim())) parts.push(v.trim());
  }
  return parts.join(', ').slice(0, 500) || null;
}

export interface ExistingGoogleBranch {
  id: string;
  name?: string | null;
  google_location_name?: string | null;
  google_selected?: boolean | null;
  google_title?: string | null;
  google_address?: string | null;
}

/** Parse one raw Business Information location into the onboarding shape. */
export function parseDiscoveredGoogleLocation(
  accountName: string,
  raw: unknown,
  existing?: ExistingGoogleBranch | null,
): DiscoveredGoogleLocation | null {
  if (!raw || typeof raw !== 'object') return null;
  const loc = raw as Record<string, unknown>;
  const name = typeof loc.name === 'string' ? loc.name.trim() : '';
  if (!name) return null;
  const path = name.startsWith('accounts/') ? name : `${accountName}/${name}`;
  if (!isValidGoogleLocationPath(path)) return null;
  const title =
    (typeof loc.title === 'string' ? loc.title.trim().slice(0, 160) : '') ||
    existing?.google_title?.trim().slice(0, 160) ||
    null;
  return {
    path,
    title,
    address: parseGoogleAddress(loc.storefrontAddress) ?? existing?.google_address ?? null,
    selected: existing?.google_selected === true,
    locationId: existing?.id ?? null,
    branchName: existing?.name?.trim() || null,
  };
}

/**
 * The only locations sync may touch: explicitly selected branches with a
 * Google path. Deduped by path; unselected/unlinked rows never sync.
 */
export function selectedSyncLocations(
  rows: Array<{
    id?: string | null;
    name?: string | null;
    google_location_name?: string | null;
    google_selected?: boolean | null;
  }> | null | undefined,
): SyncLocation[] {
  const seen = new Set<string>();
  const result: SyncLocation[] = [];
  for (const row of rows ?? []) {
    const path = row.google_location_name?.trim();
    if (row.google_selected !== true || !path || seen.has(path)) continue;
    seen.add(path);
    result.push({
      path,
      locationId: row.id ?? null,
      branchName: row.name?.trim() || null,
    });
  }
  return result;
}

function cleanSelectionText(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new GoogleSyncError('invalid_selection');
  return value.trim().slice(0, max) || null;
}

/** Validate + normalize a selection payload (paths or selection objects). */
export function validateGoogleLocationSelections(
  input: unknown,
): NormalizedGoogleLocationSelection[] {
  if (!Array.isArray(input) || input.length > MAX_SELECTIONS) {
    throw new GoogleSyncError('invalid_selection', 'Invalid Google location selection.');
  }
  const byPath = new Map<string, NormalizedGoogleLocationSelection>();
  for (const item of input) {
    const raw: GoogleLocationSelection =
      typeof item === 'string' ? { path: item } : (item as GoogleLocationSelection);
    if (!raw || typeof raw !== 'object' || !isValidGoogleLocationPath(raw.path)) {
      throw new GoogleSyncError('invalid_selection', 'Invalid Google location path.');
    }
    const path = raw.path.trim();
    const normalized: NormalizedGoogleLocationSelection = {
      path,
      title: cleanSelectionText(raw.title, 160),
      address: cleanSelectionText(raw.address, 500),
      branchName: cleanSelectionText(raw.branchName ?? raw.name, 160),
      locationId: cleanSelectionText(raw.locationId, 64),
    };
    const prior = byPath.get(path);
    if (prior) {
      prior.title = prior.title ?? normalized.title;
      prior.address = prior.address ?? normalized.address;
      prior.branchName = prior.branchName ?? normalized.branchName;
      prior.locationId = prior.locationId ?? normalized.locationId;
    } else {
      byPath.set(path, normalized);
    }
  }
  return [...byPath.values()];
}

// ---------------------------------------------------------------------------
// Company + token plumbing
// ---------------------------------------------------------------------------

const COMPANY_COLUMNS =
  'id, status, enabled_features, reward_per_review, google_refresh_token, ' +
  'google_location_name, google_connected_email, google_connected_at';

async function loadCompany(admin: Admin, companyId: string): Promise<GoogleCompanyRow> {
  const { data, error } = await admin
    .from('companies')
    .select(COMPANY_COLUMNS)
    .eq('id', companyId)
    .maybeSingle();
  if (error || !data) throw new GoogleSyncError('db_error', 'Company not found.');
  return data as GoogleCompanyRow;
}

async function recordSyncStarted(admin: Admin, companyId: string, opts?: GoogleSyncOptions) {
  try {
    await admin
      .from('companies')
      .update({ google_sync_started_at: nowIso(opts) })
      .eq('id', companyId);
  } catch {
    /* state recording must not fail the sync itself */
  }
}

async function recordSyncEnd(
  admin: Admin,
  companyId: string,
  status: 'ok' | 'error' | 'partial',
  errorCode: GoogleErrorCode | null,
  synced: number,
  opts?: GoogleSyncOptions,
) {
  const patch: Record<string, unknown> = {
    google_last_sync_at: nowIso(opts),
    google_last_sync_status: status,
    google_last_sync_error: errorCode,
    google_last_sync_count: synced,
  };
  try {
    const { error } = await admin.from('companies').update(patch).eq('id', companyId);
    if (error) {
      // Pre-onboarding-migration schema: keep the older state columns truthful.
      const { google_last_sync_count: _omit, ...rest } = patch;
      void _omit;
      await admin.from('companies').update(rest).eq('id', companyId);
    }
  } catch {
    /* state recording must not fail the sync itself */
  }
}

/**
 * Exchange the stored refresh token for an access token.
 * Throws GoogleSyncError: not_connected (no token), token_expired
 * (invalid_grant — token cleared, email/connected_at kept, sync state
 * recorded), rate_limited, or token_failed for other exchange failures.
 * Rotated refresh tokens are stored encrypted.
 */
export async function getGoogleAccessToken(
  admin: Admin,
  company: GoogleCompanyRow,
  opts?: GoogleSyncOptions,
): Promise<string> {
  let refreshToken: string | null = null;
  try {
    refreshToken = decryptSecret(company.google_refresh_token);
  } catch {
    console.error('[ReviewFox][google] refresh token decrypt failed for a company.');
    throw new GoogleSyncError('token_expired');
  }
  if (!refreshToken) throw new GoogleSyncError('not_connected');

  let result: { ok: boolean; status: number; data: Record<string, unknown> | null };
  try {
    result = await fetchJson(fetchOf(opts), 'https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID ?? '',
        client_secret: process.env.GOOGLE_CLIENT_SECRET ?? '',
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    });
  } catch {
    throw new GoogleSyncError('sync_failed');
  }
  const { ok, status, data } = result;
  if (!ok || typeof data?.access_token !== 'string') {
    if (data?.error === 'invalid_grant') {
      // Definitive revocation/expiry: clear ONLY the token. Email and
      // connected_at remain so the UI can offer reconnect in context.
      const cleared = await admin
        .from('companies')
        .update({
          google_refresh_token: null,
          google_last_sync_at: nowIso(opts),
          google_last_sync_status: 'error',
          google_last_sync_error: 'token_expired',
          google_last_sync_count: 0,
        })
        .eq('id', company.id);
      if (cleared.error) {
        // Pre-onboarding-migration schema (no count column): the token must
        // still be cleared even if the newer state columns are absent.
        await admin
          .from('companies')
          .update({
            google_refresh_token: null,
            google_last_sync_status: 'error',
            google_last_sync_error: 'token_expired',
          })
          .eq('id', company.id)
          .then(() => undefined, () => undefined);
      }
      await auditGoogle(admin, company.id, opts?.actorId ?? null, 'google.sync', {
        result: 'failure',
        errorCode: 'token_expired',
      });
      console.error('[ReviewFox][google] Google access revoked (invalid_grant); token cleared.');
      throw new GoogleSyncError('token_expired');
    }
    if (status === 429) throw new GoogleSyncError('rate_limited');
    throw new GoogleSyncError('token_failed');
  }
  if (typeof data.refresh_token === 'string' && data.refresh_token) {
    try {
      await admin
        .from('companies')
        .update({ google_refresh_token: encryptSecret(data.refresh_token) })
        .eq('id', company.id);
    } catch {
      console.error('[ReviewFox][google] could not store rotated refresh token.');
    }
  }
  return data.access_token;
}

// ---------------------------------------------------------------------------
// Discovery (read-only)
// ---------------------------------------------------------------------------

/**
 * List every Google location the connected account manages, merged with the
 * company's existing branches (selected/locationId/branchName). Throws
 * GoogleSyncError (not_connected, token_expired, no_locations,
 * location_forbidden, rate_limited, sync_failed, db_error) instead of
 * silently returning [] on failure. Creates/selects nothing.
 */
export async function discoverGoogleLocations(
  admin: Admin,
  companyId: string,
  opts?: GoogleSyncOptions,
): Promise<DiscoveredGoogleLocation[]> {
  const company = await loadCompany(admin, companyId);
  const accessToken = await getGoogleAccessToken(admin, company, opts);
  const fetchFn = fetchOf(opts);
  const headers = { Authorization: `Bearer ${accessToken}` };

  const rawLocations: Array<{ accountName: string; raw: unknown }> = [];
  let accountPageToken: string | undefined;
  for (let page = 0; page < MAX_DISCOVERY_PAGES; page++) {
    const url = new URL('https://mybusinessaccountmanagement.googleapis.com/v1/accounts');
    url.searchParams.set('pageSize', '100');
    if (accountPageToken) url.searchParams.set('pageToken', accountPageToken);
    let accountsResult;
    try {
      accountsResult = await fetchJson(fetchFn, url.toString(), { headers });
    } catch {
      throw new GoogleSyncError('sync_failed');
    }
    if (!accountsResult.ok) {
      throw new GoogleSyncError(classifyGoogleHttpError(accountsResult.status, accountsResult.data));
    }
    const accounts = Array.isArray(accountsResult.data?.accounts)
      ? (accountsResult.data.accounts as Array<{ name?: unknown }>)
      : [];
    for (const account of accounts) {
      const accountName = typeof account.name === 'string' ? account.name.trim() : '';
      if (!ACCOUNT_PATH_PATTERN.test(accountName)) continue;
      let locPageToken: string | undefined;
      for (let locPage = 0; locPage < MAX_DISCOVERY_PAGES; locPage++) {
        const locUrl = new URL(
          `https://mybusinessbusinessinformation.googleapis.com/v1/${accountName}/locations`,
        );
        locUrl.searchParams.set('readMask', 'name,title,storefrontAddress');
        locUrl.searchParams.set('pageSize', '100');
        if (locPageToken) locUrl.searchParams.set('pageToken', locPageToken);
        let locResult;
        try {
          locResult = await fetchJson(fetchFn, locUrl.toString(), { headers });
        } catch {
          throw new GoogleSyncError('sync_failed');
        }
        if (!locResult.ok) {
          // A forbidden/rate-limited account must not look like "no
          // locations" or a partial list the owner might save over a
          // fuller selection.
          throw new GoogleSyncError(classifyGoogleHttpError(locResult.status, locResult.data));
        }
        const locs = Array.isArray(locResult.data?.locations) ? locResult.data.locations : [];
        for (const raw of locs) rawLocations.push({ accountName, raw });
        locPageToken =
          typeof locResult.data?.nextPageToken === 'string'
            ? locResult.data.nextPageToken
            : undefined;
        if (!locPageToken) break;
      }
    }
    accountPageToken =
      typeof accountsResult.data?.nextPageToken === 'string'
        ? accountsResult.data.nextPageToken
        : undefined;
    if (!accountPageToken) break;
  }

  const { data: branches, error: branchError } = await admin
    .from('company_locations')
    .select('id, name, google_location_name, google_selected, google_title, google_address')
    .eq('company_id', companyId);
  if (branchError) throw new GoogleSyncError('db_error');
  const existingByPath = new Map<string, ExistingGoogleBranch>();
  for (const row of (branches ?? []) as ExistingGoogleBranch[]) {
    if (row.google_location_name) existingByPath.set(row.google_location_name, row);
  }

  const seen = new Set<string>();
  const discovered: DiscoveredGoogleLocation[] = [];
  for (const { accountName, raw } of rawLocations) {
    const rawName =
      raw && typeof raw === 'object' && typeof (raw as { name?: unknown }).name === 'string'
        ? ((raw as { name: string }).name.trim())
        : '';
    const path = rawName.startsWith('accounts/') ? rawName : `${accountName}/${rawName}`;
    const parsed = parseDiscoveredGoogleLocation(accountName, raw, existingByPath.get(path));
    if (!parsed || seen.has(parsed.path)) continue;
    seen.add(parsed.path);
    discovered.push(parsed);
  }
  if (discovered.length === 0) throw new GoogleSyncError('no_locations');
  return discovered;
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

/**
 * Persist the owner's explicit location selection. Branches are created or
 * updated only for selected paths; previously selected Google branches that
 * are omitted are deselected (branch + reviews kept). The legacy primary
 * companies.google_location_name mirrors the first selection (or null).
 * Throws GoogleSyncError('invalid_selection' | 'db_error').
 */
export async function saveGoogleLocationSelection(
  admin: Admin,
  companyId: string,
  actorId: string | null,
  selections: Array<GoogleLocationSelection | string>,
): Promise<{
  ok: true;
  selectedCount: number;
  primaryPath: string | null;
  locations: DiscoveredGoogleLocation[];
}> {
  const normalized = validateGoogleLocationSelections(selections);

  const { data: branches, error: branchError } = await admin
    .from('company_locations')
    .select('id, name, google_location_name, google_selected, google_title, google_address')
    .eq('company_id', companyId);
  if (branchError) throw new GoogleSyncError('db_error');
  const existingRows = (branches ?? []) as ExistingGoogleBranch[];
  const existingByPath = new Map<string, ExistingGoogleBranch>();
  const existingById = new Map<string, ExistingGoogleBranch>();
  for (const row of existingRows) {
    existingById.set(row.id, row);
    if (row.google_location_name) existingByPath.set(row.google_location_name, row);
  }

  const saved: DiscoveredGoogleLocation[] = [];
  for (const selection of normalized) {
    let existing = existingByPath.get(selection.path);
    if (selection.locationId) {
      const linked = existingById.get(selection.locationId);
      if (!linked) throw new GoogleSyncError('invalid_selection', 'Branch not found.');
      if (linked.google_location_name && linked.google_location_name !== selection.path) {
        throw new GoogleSyncError('invalid_selection', 'Branch is linked to another Google location.');
      }
      if (existing && existing.id !== linked.id) {
        throw new GoogleSyncError('invalid_selection', 'Google location is linked to another branch.');
      }
      existing = linked;
    }
    const title = selection.title ?? existing?.google_title ?? null;
    const address = selection.address ?? existing?.google_address ?? null;
    let locationId: string;
    let branchName: string;
    if (existing) {
      // Keep the owner's branch name unless they explicitly renamed it here.
      branchName = selection.branchName ?? existing.name?.trim() ?? title ?? 'Google branch';
      const { error } = await admin
        .from('company_locations')
        .update({
          name: branchName,
          google_location_name: selection.path,
          google_selected: true,
          google_title: title,
          google_address: address,
          is_active: true,
        })
        .eq('id', existing.id)
        .eq('company_id', companyId);
      if (error) throw new GoogleSyncError('db_error');
      locationId = existing.id;
    } else {
      branchName =
        selection.branchName ??
        title ??
        `Google branch ${selection.path.split('/').pop() ?? ''}`.trim();
      const insert = await admin
        .from('company_locations')
        .insert({
          company_id: companyId,
          name: branchName,
          google_location_name: selection.path,
          google_selected: true,
          google_title: title,
          google_address: address,
          is_active: true,
        })
        .select('id')
        .single();
      if (insert.error || !insert.data) {
        // Concurrent save created it first: adopt and mark selected.
        const { data: raced } = await admin
          .from('company_locations')
          .select('id, name')
          .eq('company_id', companyId)
          .eq('google_location_name', selection.path)
          .maybeSingle();
        if (!raced) throw new GoogleSyncError('db_error');
        const { error } = await admin
          .from('company_locations')
          .update({ google_selected: true, google_title: title, google_address: address, is_active: true })
          .eq('id', raced.id)
          .eq('company_id', companyId);
        if (error) throw new GoogleSyncError('db_error');
        locationId = raced.id;
        branchName = raced.name?.trim() || branchName;
      } else {
        locationId = insert.data.id;
      }
    }
    saved.push({
      path: selection.path,
      title,
      address,
      selected: true,
      locationId,
      branchName,
    });
  }

  const selectedPaths = new Set(normalized.map((s) => s.path));
  const deselectIds = existingRows
    .filter(
      (row) =>
        row.google_selected === true &&
        row.google_location_name &&
        !selectedPaths.has(row.google_location_name),
    )
    .map((row) => row.id);
  if (deselectIds.length) {
    const { error } = await admin
      .from('company_locations')
      .update({ google_selected: false })
      .eq('company_id', companyId)
      .in('id', deselectIds);
    if (error) throw new GoogleSyncError('db_error');
  }

  const primaryPath = normalized[0]?.path ?? null;
  const { data: updated, error: companyError } = await admin
    .from('companies')
    .update({ google_location_name: primaryPath })
    .eq('id', companyId)
    .select('id');
  if (companyError || !updated?.length) throw new GoogleSyncError('db_error');

  await auditGoogle(admin, companyId, actorId, 'google.locations.update', {
    selectedCount: saved.length,
    deselectedCount: deselectIds.length,
    paths: saved.map((l) => l.path),
  });
  return { ok: true, selectedCount: saved.length, primaryPath, locations: saved };
}

// ---------------------------------------------------------------------------
// Disconnect
// ---------------------------------------------------------------------------

/**
 * Disconnect Google: clear token, connected email/at, primary location and
 * all sync state. Branches, reviews and google_selected flags are kept so a
 * reconnect reuses the selection (sync is impossible without a token).
 * Throws GoogleSyncError('db_error') if the company cannot be updated.
 */
export async function disconnectGoogle(
  admin: Admin,
  companyId: string,
  actorId: string | null,
): Promise<{ ok: true }> {
  const fullPatch: Record<string, unknown> = {
    google_refresh_token: null,
    google_connected_email: null,
    google_connected_at: null,
    google_location_name: null,
    google_sync_started_at: null,
    google_last_sync_at: null,
    google_last_sync_status: null,
    google_last_sync_error: null,
    google_last_sync_count: null,
  };
  let { data, error } = await admin
    .from('companies')
    .update(fullPatch)
    .eq('id', companyId)
    .select('id');
  if (error) {
    // Pre-onboarding-migration schema: still clear the core connection.
    const { google_sync_started_at: _a, google_last_sync_count: _b, ...corePatch } = fullPatch;
    void _a;
    void _b;
    ({ data, error } = await admin
      .from('companies')
      .update(corePatch)
      .eq('id', companyId)
      .select('id'));
  }
  if (error || !data?.length) throw new GoogleSyncError('db_error');
  await auditGoogle(admin, companyId, actorId, 'google.disconnect', { result: 'success' });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Review sync (selected locations only)
// ---------------------------------------------------------------------------

export interface GoogleReview {
  googleReviewId: string | null;
  reviewerName: string;
  reviewText: string;
  rating: number;
  reviewDateIso: string;
  reviewUpdateIso: string | null;
  ownerReplyComment: string | null;
  ownerReplyState: 'PENDING' | 'APPROVED' | 'REJECTED' | null;
  ownerReplyUpdateIso: string | null;
  ownerReplyPolicyViolation: string | null;
}

export function parseGoogleReview(raw: unknown): GoogleReview {
  const g = (raw ?? {}) as Record<string, unknown>;
  const reviewer = (g.reviewer ?? {}) as { displayName?: unknown };
  const name = typeof g.name === 'string' ? g.name : '';
  const createTime = typeof g.createTime === 'string' ? Date.parse(g.createTime) : NaN;
  const updateTime = typeof g.updateTime === 'string' ? Date.parse(g.updateTime) : NaN;
  const reply = (g.reviewReply ?? {}) as Record<string, unknown>;
  const replyUpdate = typeof reply.updateTime === 'string' ? Date.parse(reply.updateTime) : NaN;
  const replyState = typeof reply.reviewReplyState === 'string'
    && ['PENDING', 'APPROVED', 'REJECTED'].includes(reply.reviewReplyState)
    ? reply.reviewReplyState as GoogleReview['ownerReplyState'] : null;
  return {
    googleReviewId:
      (typeof g.reviewId === 'string' && g.reviewId) ||
      (name.includes('/reviews/') ? name.split('/reviews/')[1] : null) ||
      null,
    reviewerName:
      (typeof reviewer.displayName === 'string' ? reviewer.displayName.trim().slice(0, 150) : '') ||
      'Google User',
    reviewText: (typeof g.comment === 'string' ? g.comment : '').trim().slice(0, 4000),
    rating: STAR_RATING_MAP[String(g.starRating)] ?? 5,
    reviewDateIso: Number.isFinite(createTime)
      ? new Date(createTime).toISOString()
      : new Date().toISOString(),
    reviewUpdateIso: Number.isFinite(updateTime) ? new Date(updateTime).toISOString() : null,
    ownerReplyComment: typeof reply.comment === 'string' && reply.comment.trim()
      ? reply.comment.trim().slice(0, 4096) : null,
    ownerReplyState: replyState,
    ownerReplyUpdateIso: Number.isFinite(replyUpdate) ? new Date(replyUpdate).toISOString() : null,
    ownerReplyPolicyViolation: typeof reply.policyViolation === 'string'
      ? reply.policyViolation.slice(0, 200) : null,
  };
}

/** Paginated reviews for one location (newest first), bounded per run. */
async function fetchLocationReviews(
  fetchFn: GoogleFetch,
  accessToken: string,
  locationPath: string,
): Promise<{ reviews: GoogleReview[]; errorCode: GoogleErrorCode | null }> {
  const reviews: GoogleReview[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_REVIEW_PAGES_PER_LOCATION; page++) {
    const url = new URL(`https://mybusiness.googleapis.com/v4/${locationPath}/reviews`);
    url.searchParams.set('pageSize', '50');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    let result;
    try {
      result = await fetchJson(fetchFn, url.toString(), {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    } catch {
      return { reviews, errorCode: 'sync_failed' };
    }
    if (!result.ok) {
      return { reviews, errorCode: classifyGoogleHttpError(result.status, result.data) };
    }
    const pageReviews = Array.isArray(result.data?.reviews) ? result.data.reviews : [];
    for (const raw of pageReviews) reviews.push(parseGoogleReview(raw));
    pageToken =
      typeof result.data?.nextPageToken === 'string' ? result.data.nextPageToken : undefined;
    if (!pageToken || pageReviews.length === 0) break;
    // Reviews come newest-first; once a whole page is >90 days old, older
    // pages cannot match pending claims (30-day window) — stop paging.
    const oldest = reviews[reviews.length - 1];
    if (oldest && Date.parse(oldest.reviewDateIso) < Date.now() - 90 * 24 * 60 * 60 * 1000) break;
  }
  return { reviews, errorCode: null };
}

const RESTRICTIVE_FEATURES: EnabledFeatures = {
  quick_tags: false,
  voice_notes: false,
  promo_codes: false,
  ocr_scanner: false,
  qr_gateway: false,
  whatsapp_link: false,
  keyword_hooks: false,
};

function enabledFeaturesOf(company: GoogleCompanyRow): EnabledFeatures {
  return company.enabled_features && typeof company.enabled_features === 'object'
    ? { ...RESTRICTIVE_FEATURES, ...(company.enabled_features as Partial<EnabledFeatures>) }
    : { ...RESTRICTIVE_FEATURES };
}

/**
 * Run AI matching for a stored/new review and apply the claim decision.
 * The matcher is imported lazily: it pulls in the Gemini SDK, which the
 * discovery/selection paths (and unit tests) should not need to load.
 */
async function matchAndApply(
  admin: Admin,
  company: GoogleCompanyRow,
  review: { reviewerName: string; reviewText: string; rating: number; reviewDateIso: string },
  opts?: GoogleSyncOptions,
): Promise<GoogleMatchOutcome> {
  if (opts?.matcher) return opts.matcher(admin, company, review);
  const { decisionFor, loadMatchContext, matchReviewToClaims } =
    await import('@/lib/ai/review-matcher');
  const { candidateClaims, recentReviews } = await loadMatchContext(
    admin,
    company.id,
    review.reviewDateIso,
  );
  const aiResult = await matchReviewToClaims({
    review: {
      reviewer_name: review.reviewerName,
      review_text: review.reviewText,
      rating: review.rating,
      review_date: review.reviewDateIso,
    },
    candidateClaims,
    enabledFeatures: enabledFeaturesOf(company),
    recentReviews,
  });
  const decision = decisionFor(aiResult);
  return {
    aiResult,
    decision,
    matchedClaimId: decision ? aiResult.matched_claim_id : null,
    candidateClaimId: aiResult.matched_claim_id,
  };
}

async function applyDecision(
  admin: Admin,
  company: GoogleCompanyRow,
  matchedClaimId: string | null,
  decision: GoogleMatchDecision,
) {
  if (!decision || !matchedClaimId) return;
  await transitionClaim(admin, {
    claimId: matchedClaimId,
    companyId: company.id,
    to: decision,
    actorId: null,
    rewardPerReview: company.reward_per_review ?? undefined,
  });
}

/**
 * Sync reviews for the company's explicitly selected Google locations only.
 * Never discovers or creates locations. Zero selected => partial /
 * no_selected_locations with synced 0. Sync state (started_at, then
 * last_sync_at/status/error/count) is recorded for every outcome.
 * Returns a result object instead of throwing for expected failures.
 */
export async function syncGoogleCompany(
  admin: Admin,
  companyId: string,
  opts?: GoogleSyncOptions,
): Promise<SyncGoogleCompanyResult> {
  const finish = async (
    status: 'ok' | 'error' | 'partial',
    errorCode: GoogleErrorCode | null,
    synced: number,
    locations: SyncLocation[],
    failedLocations: number,
  ): Promise<SyncGoogleCompanyResult> => {
    await recordSyncEnd(admin, companyId, status, errorCode, synced, opts);
    return {
      ok: status === 'ok',
      synced,
      status,
      errorCode,
      locations: locations.length,
      failedLocations,
      locationPaths: locations.map((l) => l.path),
    };
  };

  await recordSyncStarted(admin, companyId, opts);

  let company: GoogleCompanyRow;
  try {
    company = await loadCompany(admin, companyId);
  } catch {
    return finish('error', 'db_error', 0, [], 0);
  }
  if (company.status && company.status !== 'active') {
    return finish('error', 'sync_failed', 0, [], 0);
  }
  if (!company.google_refresh_token) {
    return finish('error', 'not_connected', 0, [], 0);
  }

  const { data: branchRows, error: branchError } = await admin
    .from('company_locations')
    .select('id, name, google_location_name, google_selected')
    .eq('company_id', companyId)
    .eq('google_selected', true)
    .not('google_location_name', 'is', null);
  if (branchError) return finish('error', 'db_error', 0, [], 0);
  const locations = selectedSyncLocations(branchRows ?? []);
  if (locations.length === 0) {
    return finish('partial', 'no_selected_locations', 0, [], 0);
  }

  let accessToken: string;
  try {
    accessToken = await getGoogleAccessToken(admin, company, opts);
  } catch (err) {
    const code = err instanceof GoogleSyncError ? err.code : 'sync_failed';
    return finish('error', code === 'invalid_selection' ? 'sync_failed' : code, 0, locations, locations.length);
  }

  const fetchFn = fetchOf(opts);
  let synced = 0;
  let failedLocations = 0;
  let firstError: GoogleErrorCode | null = null;

  for (const { path: locationPath, locationId } of locations) {
    const { reviews: googleReviews, errorCode } = await fetchLocationReviews(
      fetchFn,
      accessToken,
      locationPath,
    );
    if (errorCode) {
      failedLocations += 1;
      firstError = firstError ?? errorCode;
      console.error('[ReviewFox][google] location fetch failed; continuing with other locations.');
      // Reviews fetched before a later-page failure are still processed.
      if (googleReviews.length === 0) continue;
    }
    for (const gReview of googleReviews) {
      try {
        // Dedupe by stable Google review id; fall back to name+date for
        // legacy rows / pre-migration schema.
        let existing: {
          id: string;
          reviewer_name: string | null;
          review_text: string | null;
          rating: number | null;
          matched_claim_id: string | null;
          location_id?: string | null;
          owner_reply_comment?: string | null;
          owner_reply_state?: string | null;
          owner_reply_update_time?: string | null;
          owner_reply_policy_violation?: string | null;
          review_update_time?: string | null;
        } | null = null;
        if (gReview.googleReviewId) {
          const byId = await admin
            .from('actual_reviews')
            .select('id, reviewer_name, review_text, rating, matched_claim_id, location_id, owner_reply_comment, owner_reply_state, owner_reply_update_time, owner_reply_policy_violation, review_update_time')
            .eq('company_id', company.id)
            .eq('google_review_id', gReview.googleReviewId)
            .maybeSingle();
          if (!byId.error) existing = byId.data;
        }
        if (!existing) {
          const byName = await admin
            .from('actual_reviews')
            .select('id, reviewer_name, review_text, rating, matched_claim_id, location_id, owner_reply_comment, owner_reply_state, owner_reply_update_time, owner_reply_policy_violation, review_update_time')
            .eq('company_id', company.id)
            .eq('reviewer_name', gReview.reviewerName)
            .eq('review_date', gReview.reviewDateIso)
            .maybeSingle();
          existing = byName.data ?? null;
        }

        if (existing) {
          // Reflect edits made on Google; never touch match/points here.
          const patch: Record<string, unknown> = {};
          if (existing.reviewer_name !== gReview.reviewerName) patch.reviewer_name = gReview.reviewerName;
          if ((existing.review_text ?? '') !== gReview.reviewText) patch.review_text = gReview.reviewText;
          if (existing.rating !== gReview.rating) patch.rating = gReview.rating;
          if (gReview.googleReviewId) patch.google_review_id = gReview.googleReviewId;
          if (locationId && !existing.location_id) patch.location_id = locationId;
          // Owner reply state from Google: never claim success locally.
          if ((existing.owner_reply_comment ?? null) !== gReview.ownerReplyComment) patch.owner_reply_comment = gReview.ownerReplyComment;
          if ((existing.owner_reply_state ?? null) !== gReview.ownerReplyState) patch.owner_reply_state = gReview.ownerReplyState;
          if ((existing.owner_reply_update_time ?? null) !== gReview.ownerReplyUpdateIso) patch.owner_reply_update_time = gReview.ownerReplyUpdateIso;
          if ((existing.owner_reply_policy_violation ?? null) !== gReview.ownerReplyPolicyViolation) patch.owner_reply_policy_violation = gReview.ownerReplyPolicyViolation;
          if ((existing.review_update_time ?? null) !== gReview.reviewUpdateIso) patch.review_update_time = gReview.reviewUpdateIso;
          if (Object.keys(patch).length) {
            const upd = await admin
              .from('actual_reviews')
              .update(patch)
              .eq('id', existing.id)
              .eq('company_id', company.id);
            if (upd.error) {
              const { google_review_id: _omit, owner_reply_comment: _r1,
                owner_reply_state: _r2, owner_reply_update_time: _r3,
                owner_reply_policy_violation: _r4, review_update_time: _r5,
                ...rest } = patch;
              void _omit; void _r1; void _r2; void _r3; void _r4; void _r5;
              if (Object.keys(rest).length) {
                await admin.from('actual_reviews').update(rest).eq('id', existing.id).eq('company_id', company.id);
              }
            }
          }
          continue;
        }

        const { aiResult, decision, matchedClaimId, candidateClaimId } =
          await matchAndApply(admin, company, gReview, opts);
        const insertRow: Record<string, unknown> = {
          company_id: company.id,
          reviewer_name: gReview.reviewerName,
          review_text: gReview.reviewText,
          rating: gReview.rating,
          review_date: gReview.reviewDateIso,
          matched_claim_id: matchedClaimId,
          candidate_claim_id: candidateClaimId,
          location_id: locationId,
          ai_confidence: aiResult.confidence,
          ai_reasoning_ar: aiResult.ai_reasoning_ar,
          ai_reasoning_en: aiResult.ai_reasoning_en,
          is_suspicious: aiResult.is_suspicious,
          owner_reply_comment: gReview.ownerReplyComment,
          owner_reply_state: gReview.ownerReplyState,
          owner_reply_update_time: gReview.ownerReplyUpdateIso,
          owner_reply_policy_violation: gReview.ownerReplyPolicyViolation,
          review_update_time: gReview.reviewUpdateIso,
        };
        if (gReview.googleReviewId) insertRow.google_review_id = gReview.googleReviewId;
        let { error: insertError } = await admin.from('actual_reviews').insert(insertRow);
        if (insertError && insertError.code !== '23505') {
          const { google_review_id: _omit, owner_reply_comment: _r1,
            owner_reply_state: _r2, owner_reply_update_time: _r3,
            owner_reply_policy_violation: _r4, review_update_time: _r5,
            ...withoutId } = insertRow;
          void _omit; void _r1; void _r2; void _r3; void _r4; void _r5;
          ({ error: insertError } = await admin.from('actual_reviews').insert(withoutId));
        }
        if (insertError) continue; // duplicate race or DB issue: isolate & move on
        synced += 1;
        await applyDecision(admin, company, matchedClaimId, decision);
      } catch {
        console.error('[ReviewFox][google] review sync failed; continuing.');
      }
    }
  }

  // Retry matching for recent reviews that never matched (AI outage, claim
  // submitted later, earlier low confidence). Bounded per run/company.
  try {
    const since = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
    const { data: unmatched } = await admin
      .from('actual_reviews')
      .select('id, reviewer_name, review_text, rating, review_date, review_queue_status')
      .eq('company_id', company.id)
      .is('matched_claim_id', null)
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(RETRY_UNMATCHED_LIMIT);
    for (const row of unmatched ?? []) {
      try {
        if (row.review_queue_status && row.review_queue_status !== 'open') continue;
        const { aiResult, decision, matchedClaimId, candidateClaimId } =
          await matchAndApply(admin, company, {
            reviewerName: row.reviewer_name ?? 'Google User',
            reviewText: row.review_text ?? '',
            rating: row.rating ?? 5,
            reviewDateIso: row.review_date ?? new Date().toISOString(),
          } as GoogleReview, opts);
        await admin
          .from('actual_reviews')
          .update({
            matched_claim_id: matchedClaimId,
            candidate_claim_id: candidateClaimId,
            ai_confidence: aiResult.confidence,
            ai_reasoning_ar: aiResult.ai_reasoning_ar,
            ai_reasoning_en: aiResult.ai_reasoning_en,
            is_suspicious: aiResult.is_suspicious,
          })
          .eq('id', row.id)
          .eq('company_id', company.id)
          .is('matched_claim_id', null);
        await applyDecision(admin, company, matchedClaimId, decision);
      } catch {
        console.error('[ReviewFox][google] unmatched-retry failed; continuing.');
      }
    }
  } catch {
    console.error('[ReviewFox][google] unmatched-retry pass failed.');
  }

  if (failedLocations === 0) return finish('ok', null, synced, locations, 0);
  if (failedLocations >= locations.length) {
    return finish('error', firstError ?? 'sync_failed', synced, locations, failedLocations);
  }
  return finish('partial', firstError ?? 'sync_failed', synced, locations, failedLocations);
}
