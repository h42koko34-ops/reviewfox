#!/usr/bin/env node
// File: scripts/restore-drill-verify.mjs
// Verifies a DECRYPTED logical backup JSON before a staging restore drill
// (item 6). It never connects anywhere: no network, no database, no writes.
// Decryption happens outside this script; pass the resulting JSON file.
//
// Accepted backup shapes (tolerant on purpose — the backup producer may add
// fields):
//   { meta|metadata: { created_at, checksum|sha256, ... },
//     tables: { <name>: [rows...] | { rows: [...], count?: n } },
//     counts?: { <name>: n } }
//   or a bare { <table>: [rows...], ... } object.
//
// Usage:
//   node scripts/restore-drill-verify.mjs <backup.json> \
//     [--expect companies=1,profiles=3] [--expect-file counts.json] \
//     [--checksum <sha256hex>] [--strict-checksum] [--target staging]
//
// Refuses (exit 2) if the target environment says production — this tool is
// for staging/isolated drills only. Exit 1 = verification failed, 0 = pass.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function isProductionTarget(value) {
  if (!value) return false;
  return /^(prod|production|live)$/i.test(String(value).trim()) ||
    /(^|[-_/])prod(uction)?($|[-_/])/i.test(String(value).trim());
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

function tablesOf(backup) {
  if (!backup || typeof backup !== 'object' || Array.isArray(backup)) return null;
  if (backup.tables && typeof backup.tables === 'object' && !Array.isArray(backup.tables)) {
    return backup.tables;
  }
  // Bare shape: every array-valued top-level key is a table.
  const bare = {};
  for (const [key, value] of Object.entries(backup)) {
    if (Array.isArray(value)) bare[key] = value;
  }
  return Object.keys(bare).length > 0 ? bare : null;
}

function rowsOf(entry) {
  if (Array.isArray(entry)) return entry;
  if (entry && typeof entry === 'object' && Array.isArray(entry.rows)) return entry.rows;
  return null;
}

const SECRET_KEY_RE = /(password_hash|service_role|secret|private_key|refresh_token|access_token)/i;

/**
 * Pure verification. `rawText` is the exact file content (for file checksum);
 * `expectedCounts` maps table -> row count that must match exactly.
 */
export function verifyBackup({ backup, rawText = '', expectedCounts = {}, checksum = null, strictChecksum = false }) {
  const errors = [];
  const warnings = [];
  const counts = {};

  const tables = tablesOf(backup);
  if (!tables) {
    return { ok: false, errors: ['backup has no tables object / table arrays'], warnings, counts };
  }

  for (const [name, entry] of Object.entries(tables)) {
    const rows = rowsOf(entry);
    if (!rows) {
      errors.push(`table "${name}": expected an array of rows or { rows: [...] }`);
      continue;
    }
    counts[name] = rows.length;
    if (entry && typeof entry === 'object' && !Array.isArray(entry) &&
        typeof entry.count === 'number' && entry.count !== rows.length) {
      errors.push(`table "${name}": declared count ${entry.count} != actual rows ${rows.length}`);
    }
    const badRow = rows.findIndex((r) => !r || typeof r !== 'object' || Array.isArray(r));
    if (badRow !== -1) errors.push(`table "${name}": row ${badRow} is not an object`);
    // A logical backup must not carry auth hashes / secrets (see runbook).
    // Report key names only, never values.
    const secretKeys = new Set();
    for (const row of rows) {
      if (row && typeof row === 'object') {
        for (const key of Object.keys(row)) if (SECRET_KEY_RE.test(key)) secretKeys.add(key);
      }
    }
    if (secretKeys.size > 0) {
      warnings.push(`table "${name}": contains secret-like fields (${[...secretKeys].join(', ')}) — confirm they are redacted/encrypted before restore`);
    }
  }

  const declared = (backup && typeof backup === 'object' && backup.counts) || {};
  for (const [name, n] of Object.entries(declared)) {
    if (typeof n === 'number' && counts[name] !== undefined && counts[name] !== n) {
      errors.push(`counts.${name}=${n} != actual rows ${counts[name]}`);
    }
  }

  for (const [name, n] of Object.entries(expectedCounts)) {
    if (counts[name] === undefined) {
      errors.push(`expected table "${name}" is missing from backup`);
    } else if (counts[name] !== n) {
      errors.push(`table "${name}": expected ${n} rows, found ${counts[name]}`);
    }
  }

  const meta = (backup && (backup.meta || backup.metadata)) || {};
  const metaChecksum = typeof meta.checksum === 'string' ? meta.checksum
    : typeof meta.sha256 === 'string' ? meta.sha256 : null;
  const fileChecksum = rawText ? sha256Hex(rawText) : null;
  const tablesChecksum = sha256Hex(canonical(tables));
  const matches = (value) =>
    value !== null && [fileChecksum, tablesChecksum].includes(value.toLowerCase());

  if (checksum) {
    if (!/^[0-9a-f]{64}$/i.test(checksum)) errors.push('--checksum is not a sha256 hex digest');
    else if (!matches(checksum)) errors.push('checksum mismatch: matches neither file sha256 nor canonical tables sha256');
  }
  if (metaChecksum) {
    if (!/^[0-9a-f]{64}$/i.test(metaChecksum)) {
      warnings.push('meta checksum field is present but not a sha256 hex digest');
    } else if (!matches(metaChecksum)) {
      // The producer may checksum the encrypted artifact instead; that is
      // legitimate but must be recorded in the drill log, hence warning
      // unless --strict-checksum was requested.
      const msg = 'meta checksum matches neither file sha256 nor canonical tables sha256 (producer may checksum the encrypted file — record which in the drill log)';
      if (strictChecksum) errors.push(msg); else warnings.push(msg);
    }
  }

  return { ok: errors.length === 0, errors, warnings, counts, fileChecksum, tablesChecksum };
}

function parseArgs(argv) {
  const args = { file: null, expectedCounts: {}, checksum: null, strictChecksum: false, target: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--expect') {
      for (const pair of (argv[++i] ?? '').split(',')) {
        const [name, n] = pair.split('=');
        if (name && Number.isFinite(Number(n))) args.expectedCounts[name.trim()] = Number(n);
      }
    } else if (arg === '--expect-file') {
      Object.assign(args.expectedCounts, JSON.parse(readFileSync(argv[++i], 'utf8')));
    } else if (arg === '--checksum') args.checksum = argv[++i];
    else if (arg === '--strict-checksum') args.strictChecksum = true;
    else if (arg === '--target') args.target = argv[++i];
    else if (!arg.startsWith('--') && !args.file) args.file = arg;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exit(2);
  }
  const target = args.target ?? process.env.REVIEWFOX_TARGET_ENV ?? process.env.TARGET_ENV ?? null;
  if (isProductionTarget(target)) {
    console.error(`REFUSED: target "${target}" looks like production. Restore drills run on staging/isolated databases only.`);
    process.exit(2);
  }
  if (!args.file) {
    console.error('usage: node scripts/restore-drill-verify.mjs <backup.json> [--expect t=n,...] [--checksum sha256] [--target staging]');
    process.exit(2);
  }
  const rawText = readFileSync(args.file, 'utf8');
  let backup;
  try {
    backup = JSON.parse(rawText);
  } catch {
    console.error('FAIL: backup file is not valid JSON (decrypt/decompress it first, outside this script)');
    process.exit(1);
  }
  const result = verifyBackup({ backup, rawText, expectedCounts: args.expectedCounts, checksum: args.checksum, strictChecksum: args.strictChecksum });
  console.log(`tables: ${Object.entries(result.counts).map(([k, v]) => `${k}=${v}`).join(', ') || '(none)'}`);
  console.log(`file sha256:   ${result.fileChecksum}`);
  console.log(`tables sha256: ${result.tablesChecksum}`);
  for (const w of result.warnings) console.log(`warning: ${w}`);
  for (const e of result.errors) console.error(`FAIL: ${e}`);
  console.log(result.ok ? 'PASS: backup structure/counts/checksum verified (no connection was made)' : 'FAIL: do not restore this backup until the errors above are resolved');
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
