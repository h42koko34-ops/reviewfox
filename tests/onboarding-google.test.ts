import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.SECRET_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.GOOGLE_CLIENT_ID = 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';

const google = await import('../lib/server/google-sync.ts');

// ---------------------------------------------------------------------------
// Minimal in-memory Supabase admin fake (only the query shapes google-sync
// uses). Rows are mutated in place so tests can assert final DB state.
// ---------------------------------------------------------------------------
type Row = Record<string, unknown>;

function makeAdmin(tables: Record<string, Row[]>) {
  let insertSeq = 0;
  class Query {
    table: string;
    op: 'select' | 'insert' | 'update' = 'select';
    patch: Row | null = null;
    inserted: Row | null = null;
    predicates: Array<(row: Row) => boolean> = [];
    limitN: number | null = null;
    private executed: Promise<{ data: unknown; error: null }> | null = null;

    constructor(table: string) {
      this.table = table;
      tables[table] ??= [];
    }
    select() { return this; }
    insert(row: Row) {
      this.op = 'insert';
      this.inserted = { id: `generated-${++insertSeq}`, ...row };
      return this;
    }
    update(patch: Row) { this.op = 'update'; this.patch = patch; return this; }
    eq(col: string, val: unknown) { this.predicates.push((r) => r[col] === val); return this; }
    in(col: string, vals: unknown[]) { this.predicates.push((r) => vals.includes(r[col])); return this; }
    is(col: string, val: unknown) { this.predicates.push((r) => (r[col] ?? null) === val); return this; }
    not(col: string, _op: string, val: unknown) {
      this.predicates.push((r) => (r[col] ?? null) !== val);
      return this;
    }
    gte(col: string, val: string) { this.predicates.push((r) => String(r[col]) >= val); return this; }
    lt(col: string, val: string) { this.predicates.push((r) => String(r[col]) < val); return this; }
    order() { return this; }
    limit(n: number) { this.limitN = n; return this; }

    private rows(): Row[] {
      let rows = tables[this.table].filter((r) => this.predicates.every((p) => p(r)));
      if (this.limitN !== null) rows = rows.slice(0, this.limitN);
      return rows;
    }
    private run(): { data: unknown; error: null } {
      if (this.op === 'insert' && this.inserted) {
        tables[this.table].push(this.inserted);
        return { data: [this.inserted], error: null };
      }
      if (this.op === 'update' && this.patch) {
        const rows = this.rows();
        for (const row of rows) Object.assign(row, this.patch);
        return { data: rows, error: null };
      }
      return { data: this.rows(), error: null };
    }
    then(resolve: (v: { data: unknown; error: null }) => unknown, reject?: (e: unknown) => unknown) {
      this.executed ??= Promise.resolve().then(() => this.run());
      return this.executed.then(resolve, reject);
    }
    async maybeSingle() {
      const { data } = this.run();
      const rows = data as Row[];
      return { data: rows[0] ?? null, error: null };
    }
    async single() {
      const { data } = this.run();
      const rows = data as Row[];
      return { data: rows[0] ?? null, error: rows[0] ? null : { code: 'PGRST116' } };
    }
  }
  return { from: (table: string) => new Query(table) };
}

function fakeFetch(routes: Array<{ match: string; status?: number; body: unknown }>) {
  const calls: string[] = [];
  const fetchFn = async (url: string) => {
    calls.push(url);
    const route = routes.find((r) => url.includes(r.match));
    if (!route) return { ok: false, status: 404, json: async () => ({}) };
    const status = route.status ?? 200;
    return { ok: status >= 200 && status < 300, status, json: async () => route.body };
  };
  return { fetchFn, calls };
}

const TOKEN_ROUTE = { match: 'oauth2.googleapis.com/token', body: { access_token: 'access-1' } };

function baseCompany(overrides: Row = {}): Row {
  return {
    id: 'company-1',
    status: 'active',
    enabled_features: {},
    reward_per_review: 10,
    google_refresh_token: 'stored-refresh-token',
    google_location_name: null,
    google_connected_email: 'owner@example.com',
    google_connected_at: '2026-12-01T00:00:00.000Z',
    google_sync_started_at: null,
    google_last_sync_at: null,
    google_last_sync_status: null,
    google_last_sync_error: null,
    google_last_sync_count: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('resolveRefreshTokenUpdate: missing token only fatal without a stored one', () => {
  assert.deepEqual(google.resolveRefreshTokenUpdate(null, null), {
    ok: false, action: 'missing', errorCode: 'missing_refresh_token',
  });
  assert.deepEqual(google.resolveRefreshTokenUpdate(undefined, ''), {
    ok: false, action: 'missing', errorCode: 'missing_refresh_token',
  });
  assert.deepEqual(google.resolveRefreshTokenUpdate(null, 'enc:v1:stored'), {
    ok: true, action: 'keep_existing', errorCode: null,
  });
  assert.deepEqual(google.resolveRefreshTokenUpdate('new-token', null), {
    ok: true, action: 'store_new', errorCode: null,
  });
  assert.deepEqual(
    google.resolveRefreshTokenUpdate({ newRefreshToken: null, existingRefreshToken: 'stored' }),
    { ok: true, action: 'keep_existing', errorCode: null },
  );
});

test('classifyOAuthCallbackError keeps access_denied distinct', () => {
  assert.equal(google.classifyOAuthCallbackError('access_denied', null), 'access_denied');
  assert.equal(google.classifyOAuthCallbackError('access_denied', 'code'), 'access_denied');
  assert.equal(google.classifyOAuthCallbackError('server_error', null), 'token_failed');
  assert.equal(google.classifyOAuthCallbackError(null, null), 'token_failed');
  assert.equal(google.classifyOAuthCallbackError(null, 'x'.repeat(513)), 'token_failed');
  assert.equal(google.classifyOAuthCallbackError(null, 'valid-code'), null);
});

test('classifyGoogleHttpError maps statuses and Google error bodies', () => {
  assert.equal(google.classifyGoogleHttpError(401), 'token_expired');
  assert.equal(google.classifyGoogleHttpError(403), 'location_forbidden');
  assert.equal(google.classifyGoogleHttpError(429), 'rate_limited');
  assert.equal(google.classifyGoogleHttpError(500), 'sync_failed');
  assert.equal(google.classifyGoogleHttpError(400, { error: 'invalid_grant' }), 'token_expired');
  assert.equal(
    google.classifyGoogleHttpError(403, { error: { status: 'RESOURCE_EXHAUSTED' } }),
    'rate_limited',
  );
  assert.equal(
    google.classifyGoogleHttpError(400, { error: { status: 'PERMISSION_DENIED' } }),
    'location_forbidden',
  );
});

test('selectedSyncLocations only returns explicitly selected linked branches', () => {
  const rows = [
    { id: 'a', name: 'A', google_location_name: 'accounts/1/locations/1', google_selected: true },
    { id: 'b', name: 'B', google_location_name: 'accounts/1/locations/2', google_selected: false },
    { id: 'c', name: 'C', google_location_name: null, google_selected: true },
    { id: 'd', name: 'D', google_location_name: 'accounts/1/locations/1', google_selected: true },
    { id: 'e', name: 'E', google_location_name: '  ', google_selected: true },
  ];
  assert.deepEqual(google.selectedSyncLocations(rows), [
    { path: 'accounts/1/locations/1', locationId: 'a', branchName: 'A' },
  ]);
  assert.deepEqual(google.selectedSyncLocations(null), []);
});

test('parseGoogleAddress and parseDiscoveredGoogleLocation handle address shapes', () => {
  assert.equal(
    google.parseGoogleAddress({
      addressLines: ['12 Nile St'],
      locality: 'Cairo',
      administrativeArea: 'Cairo Governorate',
      postalCode: '11511',
      regionCode: 'EG',
    }),
    '12 Nile St, Cairo, Cairo Governorate, 11511, EG',
  );
  assert.equal(google.parseGoogleAddress('  plain address '), 'plain address');
  assert.equal(google.parseGoogleAddress(null), null);
  assert.equal(google.parseGoogleAddress({ addressLines: [42, ''] }), null);

  const parsed = google.parseDiscoveredGoogleLocation(
    'accounts/123',
    {
      name: 'locations/456',
      title: '  Main Branch ',
      storefrontAddress: { addressLines: ['1 Main St'], locality: 'Giza' },
    },
    { id: 'loc-1', name: 'My Branch', google_selected: true },
  );
  assert.deepEqual(parsed, {
    path: 'accounts/123/locations/456',
    title: 'Main Branch',
    address: '1 Main St, Giza',
    selected: true,
    locationId: 'loc-1',
    branchName: 'My Branch',
  });
  assert.equal(google.parseDiscoveredGoogleLocation('accounts/123', { name: 'bogus' }), null);
  assert.equal(google.parseDiscoveredGoogleLocation('accounts/123', null), null);
});

test('validateGoogleLocationSelections validates paths and dedupes', () => {
  const normalized = google.validateGoogleLocationSelections([
    { path: 'accounts/1/locations/1', title: ' One ' },
    'accounts/1/locations/2',
    { path: 'accounts/1/locations/1', address: 'Addr' },
  ]);
  assert.deepEqual(normalized, [
    { path: 'accounts/1/locations/1', title: 'One', address: 'Addr', branchName: null, locationId: null },
    { path: 'accounts/1/locations/2', title: null, address: null, branchName: null, locationId: null },
  ]);
  assert.deepEqual(google.validateGoogleLocationSelections([]), []);
  for (const bad of [
    'not-an-array',
    [{ path: 'locations/1' }],
    [{ path: 'accounts/1/locations/1/reviews/2' }],
    [{ path: 'accounts/1/locations/1', title: 42 }],
    [null],
  ]) {
    assert.throws(
      () => google.validateGoogleLocationSelections(bad),
      (err: unknown) => err instanceof google.GoogleSyncError && err.code === 'invalid_selection',
    );
  }
});

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

test('discoverGoogleLocations merges existing branches and requests address', async () => {
  const tables = {
    companies: [baseCompany()],
    company_locations: [
      {
        id: 'loc-1', company_id: 'company-1', name: 'Cairo Branch',
        google_location_name: 'accounts/123/locations/456',
        google_selected: true, google_title: 'Old Title', google_address: null,
      },
    ],
    audit_logs: [],
  };
  const { fetchFn, calls } = fakeFetch([
    TOKEN_ROUTE,
    { match: 'mybusinessaccountmanagement', body: { accounts: [{ name: 'accounts/123' }] } },
    {
      match: 'mybusinessbusinessinformation',
      body: {
        locations: [
          {
            name: 'locations/456', title: 'Main',
            storefrontAddress: { addressLines: ['1 Main St'], locality: 'Cairo' },
          },
          { name: 'locations/789', title: 'Second' },
        ],
      },
    },
  ]);
  const discovered = await google.discoverGoogleLocations(makeAdmin(tables), 'company-1', { fetchFn });
  assert.deepEqual(discovered, [
    {
      path: 'accounts/123/locations/456', title: 'Main', address: '1 Main St, Cairo',
      selected: true, locationId: 'loc-1', branchName: 'Cairo Branch',
    },
    {
      path: 'accounts/123/locations/789', title: 'Second', address: null,
      selected: false, locationId: null, branchName: null,
    },
  ]);
  const locationsCall = calls.find((c) => c.includes('mybusinessbusinessinformation'));
  assert.ok(locationsCall && decodeURIComponent(locationsCall).includes('name,title,storefrontAddress'));
  // Discovery creates/selects nothing.
  assert.equal(tables.company_locations.length, 1);
});

test('discoverGoogleLocations surfaces HTTP errors instead of returning []', async () => {
  const tables = { companies: [baseCompany()], company_locations: [], audit_logs: [] };
  const forbidden = fakeFetch([
    TOKEN_ROUTE,
    { match: 'mybusinessaccountmanagement', body: { accounts: [{ name: 'accounts/123' }] } },
    { match: 'mybusinessbusinessinformation', status: 403, body: { error: { status: 'PERMISSION_DENIED' } } },
  ]);
  await assert.rejects(
    google.discoverGoogleLocations(makeAdmin(tables), 'company-1', { fetchFn: forbidden.fetchFn }),
    (err: unknown) => err instanceof google.GoogleSyncError && err.code === 'location_forbidden',
  );

  const empty = fakeFetch([
    TOKEN_ROUTE,
    { match: 'mybusinessaccountmanagement', body: { accounts: [{ name: 'accounts/123' }] } },
    { match: 'mybusinessbusinessinformation', body: { locations: [] } },
  ]);
  await assert.rejects(
    google.discoverGoogleLocations(makeAdmin(tables), 'company-1', { fetchFn: empty.fetchFn }),
    (err: unknown) => err instanceof google.GoogleSyncError && err.code === 'no_locations',
  );

  const rateLimited = fakeFetch([
    TOKEN_ROUTE,
    { match: 'mybusinessaccountmanagement', status: 429, body: {} },
  ]);
  await assert.rejects(
    google.discoverGoogleLocations(makeAdmin(tables), 'company-1', { fetchFn: rateLimited.fetchFn }),
    (err: unknown) => err instanceof google.GoogleSyncError && err.code === 'rate_limited',
  );
});

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

test('saveGoogleLocationSelection creates/updates selected and deselects omitted', async () => {
  const tables = {
    companies: [baseCompany({ google_location_name: 'accounts/1/locations/9' })],
    company_locations: [
      {
        id: 'loc-1', company_id: 'company-1', name: 'Kept Branch',
        google_location_name: 'accounts/1/locations/1',
        google_selected: true, google_title: 'Old', google_address: null, is_active: true,
      },
      {
        id: 'loc-9', company_id: 'company-1', name: 'Dropped Branch',
        google_location_name: 'accounts/1/locations/9',
        google_selected: true, google_title: 'Dropped', google_address: null, is_active: true,
      },
      {
        id: 'loc-manual', company_id: 'company-1', name: 'Manual Branch',
        google_location_name: null, google_selected: false,
        google_title: null, google_address: null, is_active: true,
      },
    ],
    audit_logs: [] as Row[],
  };
  const result = await google.saveGoogleLocationSelection(
    makeAdmin(tables), 'company-1', 'actor-1',
    [
      { path: 'accounts/1/locations/1', title: 'New Title', address: '1 St' },
      { path: 'accounts/1/locations/2', title: 'Second Branch', address: '2 St' },
    ],
  );
  assert.equal(result.ok, true);
  assert.equal(result.selectedCount, 2);
  assert.equal(result.primaryPath, 'accounts/1/locations/1');
  assert.equal(tables.companies[0].google_location_name, 'accounts/1/locations/1');

  const byPath = new Map(tables.company_locations.map((r) => [r.google_location_name, r]));
  assert.equal(byPath.get('accounts/1/locations/1')?.google_selected, true);
  assert.equal(byPath.get('accounts/1/locations/1')?.name, 'Kept Branch'); // owner name kept
  assert.equal(byPath.get('accounts/1/locations/1')?.google_title, 'New Title');
  assert.equal(byPath.get('accounts/1/locations/2')?.google_selected, true);
  assert.equal(byPath.get('accounts/1/locations/2')?.name, 'Second Branch');
  assert.equal(byPath.get('accounts/1/locations/9')?.google_selected, false); // deselected, kept
  assert.equal(tables.company_locations.length, 4); // manual branch untouched
  assert.equal(tables.audit_logs[0]?.action, 'google.locations.update');

  // Clearing the selection deselects everything and nulls the primary path.
  const cleared = await google.saveGoogleLocationSelection(makeAdmin(tables), 'company-1', 'actor-1', []);
  assert.equal(cleared.selectedCount, 0);
  assert.equal(tables.companies[0].google_location_name, null);
  assert.ok(tables.company_locations.every((r) => r.google_selected !== true));
});

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

test('syncGoogleCompany with zero selected records partial/no_selected_locations', async () => {
  const tables = {
    companies: [baseCompany()],
    company_locations: [
      {
        id: 'loc-1', company_id: 'company-1', name: 'Unselected',
        google_location_name: 'accounts/1/locations/1', google_selected: false,
      },
    ],
    audit_logs: [],
    actual_reviews: [],
    pre_claims: [],
  };
  const { fetchFn, calls } = fakeFetch([TOKEN_ROUTE]);
  const result = await google.syncGoogleCompany(makeAdmin(tables), 'company-1', { fetchFn });
  assert.deepEqual(
    { ok: result.ok, synced: result.synced, status: result.status, errorCode: result.errorCode, locations: result.locations },
    { ok: false, synced: 0, status: 'partial', errorCode: 'no_selected_locations', locations: 0 },
  );
  assert.equal(calls.length, 0); // no discovery, no token exchange, no review fetch
  assert.ok(tables.companies[0].google_sync_started_at);
  assert.equal(tables.companies[0].google_last_sync_status, 'partial');
  assert.equal(tables.companies[0].google_last_sync_error, 'no_selected_locations');
  assert.equal(tables.companies[0].google_last_sync_count, 0);
  assert.ok(tables.companies[0].google_last_sync_at);
});

test('syncGoogleCompany syncs only selected locations and records count', async () => {
  const tables = {
    companies: [baseCompany()],
    company_locations: [
      {
        id: 'loc-1', company_id: 'company-1', name: 'Selected',
        google_location_name: 'accounts/1/locations/1', google_selected: true,
      },
      {
        id: 'loc-2', company_id: 'company-1', name: 'Unselected',
        google_location_name: 'accounts/1/locations/2', google_selected: false,
      },
    ],
    audit_logs: [],
    actual_reviews: [] as Row[],
    pre_claims: [],
  };
  const { fetchFn, calls } = fakeFetch([
    TOKEN_ROUTE,
    {
      match: 'accounts/1/locations/1/reviews',
      body: {
        reviews: [
          {
            name: 'accounts/1/locations/1/reviews/rev-1',
            reviewId: 'rev-1',
            reviewer: { displayName: 'Mona' },
            comment: 'Great',
            starRating: 'FIVE',
            createTime: new Date().toISOString(),
          },
        ],
      },
    },
    { match: 'accounts/1/locations/2/reviews', body: { reviews: [] } },
  ]);
  const result = await google.syncGoogleCompany(makeAdmin(tables), 'company-1', {
    fetchFn,
    matcher: async () => ({
      aiResult: { confidence: 0, ai_reasoning_ar: '', ai_reasoning_en: '', is_suspicious: false },
      decision: null,
      matchedClaimId: null,
      candidateClaimId: null,
    }),
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.ok, true);
  assert.equal(result.synced, 1);
  assert.equal(result.locations, 1);
  assert.ok(!calls.some((c) => c.includes('locations/2')));
  assert.ok(!calls.some((c) => c.includes('mybusinessaccountmanagement')));
  assert.ok(!calls.some((c) => c.includes('mybusinessbusinessinformation')));
  assert.equal(tables.actual_reviews.length, 1);
  assert.equal(tables.actual_reviews[0].location_id, 'loc-1');
  assert.equal(tables.actual_reviews[0].google_review_id, 'rev-1');
  assert.equal(tables.companies[0].google_last_sync_status, 'ok');
  assert.equal(tables.companies[0].google_last_sync_error, null);
  assert.equal(tables.companies[0].google_last_sync_count, 1);
  // No branch was auto-created for the unselected location.
  assert.equal(tables.company_locations.length, 2);
});

test('syncGoogleCompany classifies location failures: all-failed error, mixed partial', async () => {
  const mkTables = () => ({
    companies: [baseCompany()],
    company_locations: [
      { id: 'loc-1', company_id: 'company-1', name: 'One', google_location_name: 'accounts/1/locations/1', google_selected: true },
      { id: 'loc-2', company_id: 'company-1', name: 'Two', google_location_name: 'accounts/1/locations/2', google_selected: true },
    ],
    audit_logs: [],
    actual_reviews: [] as Row[],
    pre_claims: [],
  });

  const allFailTables = mkTables();
  const allFail = fakeFetch([
    TOKEN_ROUTE,
    { match: 'locations/1/reviews', status: 403, body: {} },
    { match: 'locations/2/reviews', status: 403, body: {} },
  ]);
  const allFailResult = await google.syncGoogleCompany(
    makeAdmin(allFailTables), 'company-1', { fetchFn: allFail.fetchFn },
  );
  assert.equal(allFailResult.status, 'error');
  assert.equal(allFailResult.errorCode, 'location_forbidden');
  assert.equal(allFailResult.failedLocations, 2);
  assert.equal(allFailTables.companies[0].google_last_sync_error, 'location_forbidden');

  const mixedTables = mkTables();
  const mixed = fakeFetch([
    TOKEN_ROUTE,
    { match: 'locations/1/reviews', body: { reviews: [] } },
    { match: 'locations/2/reviews', status: 429, body: {} },
  ]);
  const mixedResult = await google.syncGoogleCompany(
    makeAdmin(mixedTables), 'company-1', { fetchFn: mixed.fetchFn },
  );
  assert.equal(mixedResult.status, 'partial');
  assert.equal(mixedResult.errorCode, 'rate_limited');
  assert.equal(mixedResult.failedLocations, 1);
  assert.equal(mixedTables.companies[0].google_last_sync_status, 'partial');
});

test('invalid_grant clears only the token and records token_expired', async () => {
  const tables = {
    companies: [baseCompany()],
    company_locations: [
      { id: 'loc-1', company_id: 'company-1', name: 'One', google_location_name: 'accounts/1/locations/1', google_selected: true },
    ],
    audit_logs: [] as Row[],
    actual_reviews: [],
    pre_claims: [],
  };
  const { fetchFn } = fakeFetch([
    { match: 'oauth2.googleapis.com/token', status: 400, body: { error: 'invalid_grant' } },
  ]);
  const result = await google.syncGoogleCompany(makeAdmin(tables), 'company-1', { fetchFn });
  assert.equal(result.status, 'error');
  assert.equal(result.errorCode, 'token_expired');
  assert.equal(result.synced, 0);
  const company = tables.companies[0];
  assert.equal(company.google_refresh_token, null);
  assert.equal(company.google_connected_email, 'owner@example.com'); // kept for reconnect
  assert.equal(company.google_connected_at, '2026-12-01T00:00:00.000Z');
  assert.equal(company.google_last_sync_status, 'error');
  assert.equal(company.google_last_sync_error, 'token_expired');
  assert.ok(tables.audit_logs.some((r) => (r.details as Row)?.errorCode === 'token_expired'));
});

test('syncGoogleCompany without a token reports not_connected', async () => {
  const tables = {
    companies: [baseCompany({ google_refresh_token: null })],
    company_locations: [],
    audit_logs: [],
    actual_reviews: [],
    pre_claims: [],
  };
  const result = await google.syncGoogleCompany(makeAdmin(tables), 'company-1', {
    fetchFn: fakeFetch([]).fetchFn,
  });
  assert.equal(result.status, 'error');
  assert.equal(result.errorCode, 'not_connected');
});

// ---------------------------------------------------------------------------
// Disconnect
// ---------------------------------------------------------------------------

test('disconnectGoogle clears connection + sync state, keeps branches/selection', async () => {
  const tables = {
    companies: [
      baseCompany({
        google_location_name: 'accounts/1/locations/1',
        google_sync_started_at: '2026-12-20T00:00:00.000Z',
        google_last_sync_at: '2026-12-20T00:01:00.000Z',
        google_last_sync_status: 'ok',
        google_last_sync_error: null,
        google_last_sync_count: 3,
      }),
    ],
    company_locations: [
      { id: 'loc-1', company_id: 'company-1', name: 'One', google_location_name: 'accounts/1/locations/1', google_selected: true },
    ],
    audit_logs: [] as Row[],
  };
  const result = await google.disconnectGoogle(makeAdmin(tables), 'company-1', 'actor-1');
  assert.deepEqual(result, { ok: true });
  const company = tables.companies[0];
  for (const col of [
    'google_refresh_token', 'google_connected_email', 'google_connected_at',
    'google_location_name', 'google_sync_started_at', 'google_last_sync_at',
    'google_last_sync_status', 'google_last_sync_error', 'google_last_sync_count',
  ]) {
    assert.equal(company[col], null, col);
  }
  assert.equal(tables.company_locations[0].google_selected, true);
  assert.equal(tables.audit_logs[0]?.action, 'google.disconnect');
});

test('saveGoogleLocationSelection can link an existing manual branch by locationId', async () => {
  const tables = {
    companies: [baseCompany()],
    company_locations: [
      {
        id: 'loc-manual', company_id: 'company-1', name: 'First Branch',
        google_location_name: null, google_selected: false,
        google_title: null, google_address: null, is_active: true,
      },
    ],
    audit_logs: [] as Row[],
  };
  const result = await google.saveGoogleLocationSelection(
    makeAdmin(tables), 'company-1', 'actor-1',
    [{ path: 'accounts/1/locations/1', title: 'Google Title', locationId: 'loc-manual' }],
  );
  assert.equal(result.locations[0].locationId, 'loc-manual');
  assert.equal(tables.company_locations.length, 1); // linked, not duplicated
  assert.equal(tables.company_locations[0].google_location_name, 'accounts/1/locations/1');
  assert.equal(tables.company_locations[0].google_selected, true);
  assert.equal(tables.company_locations[0].name, 'First Branch');
});
