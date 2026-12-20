import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const migration = readFileSync(
  new URL('../supabase/migrations/20261220000000_reviewfox_security.sql', import.meta.url),
  'utf8',
);
const fraudPanel = readFileSync(
  new URL('../components/dashboard/fraud-center-panel.tsx', import.meta.url),
  'utf8',
);
const claimsSource = readFileSync(new URL('../lib/server/claims.ts', import.meta.url), 'utf8');
const claims = await import('../lib/server/claims.ts');

test('ai_confidence is an integer percentage 0..100 in DB and UI', () => {
  assert.match(migration, /ai_confidence integer check \(ai_confidence is null or ai_confidence between 0 and 100\)/);
  assert.match(migration, /actual_reviews_ai_confidence_check[\s\S]*between 0 and 100/);
  assert.doesNotMatch(migration, /ai_confidence between 0 and 1\)/);
  assert.doesNotMatch(fraudPanel, /ai_confidence \* 100/);
  assert.match(fraudPanel, /Math\.min\(100, Math\.max\(0, Math\.round\(review\.ai_confidence\)\)\)/);
});

test('migration matches production enums, defaults and employee_promo_code', () => {
  for (const enumName of ['claim_status', 'company_status', 'lang_code', 'user_role']) {
    assert.match(migration, new RegExp(`create type public\\.${enumName} as enum`));
  }
  assert.match(migration, /default_lang public\.lang_code not null default 'en'/);
  assert.match(migration, /preferred_lang public\.lang_code not null default 'en'/);
  assert.match(migration, /full_name text not null/);
  assert.match(migration, /email text not null unique/);
  assert.match(migration, /employee_promo_code text/);
  assert.doesNotMatch(migration, /add column if not exists employee_code/);
  assert.match(migration, /profiles_company_promo_uidx[\s\S]*lower\(btrim\(employee_promo_code\)\)/);
  assert.match(migration, /"can_add_employees":true/);
  assert.match(migration, /"ocr_scanner":false/);
});

test('points/warnings have one idempotent path and legacy triggers are replaced', () => {
  assert.match(migration, /drop trigger if exists %I on %I\.%I/);
  assert.match(migration, /create table if not exists public\.point_grants/);
  assert.match(migration, /create table if not exists public\.fraud_warning_grants/);
  assert.match(migration, /claim_id uuid not null unique references public\.pre_claims/);
  assert.match(migration, /on conflict \(claim_id\) do nothing/);
  assert.match(migration, /guard_pre_claim_status/);
  assert.match(migration, /reviewfox\.claim_transition/);
  // App code must not keep a direct status/points fallback that could run
  // alongside the legacy production reward trigger.
  assert.doesNotMatch(claimsSource, /\.from\('pre_claims'\)\s*\.update/);
  assert.doesNotMatch(claimsSource, /\.update\(\{ points:/);
  assert.doesNotMatch(claimsSource, /fraud_warnings: \(emp\.fraud_warnings/);
});

test('transitionClaim fails closed when RPC is unavailable (no fallback writes)', async () => {
  let tableWrites = 0;
  const admin = {
    rpc: async () => ({ data: null, error: { message: 'function does not exist' } }),
    from: () => {
      tableWrites += 1;
      throw new Error('fallback table access must not happen');
    },
  };
  const result = await claims.transitionClaim(admin, {
    claimId: '123e4567-e89b-42d3-a456-426614174000',
    companyId: '123e4567-e89b-42d3-a456-426614174001',
    to: 'matched',
    actorId: null,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'CLAIM_TRANSITION_UNAVAILABLE');
  assert.equal(tableWrites, 0);
});

test('leaderboard return-type change and storage owner policies are explicit', () => {
  assert.match(migration, /drop function if exists public\.get_company_leaderboard\(\);/);
  assert.match(migration, /returns table \(profile_id uuid, full_name text, points integer, fraud_warnings integer\)/);
  assert.match(migration, /file_size_limit[\s\S]*3145728/);
  assert.match(migration, /avatars_owner_insert/);
  assert.match(migration, /avatars_owner_delete/);
  assert.match(migration, /storage\.foldername\(name\)\)\[1\] = auth\.uid\(\)::text/);
});
