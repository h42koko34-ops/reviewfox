# Backup & restore runbook (item 6)

Purpose: prove, on staging only, that an encrypted logical backup can be
restored and verified — before an incident forces the question. This
runbook never authorises writing to Production. A real Production restore
is a separate, explicitly approved incident action by the owner.

## Roles

| Role | Responsibility |
|---|---|
| Owner (Omar) | Approves the drill window and any real incident restore; holds/approves access to the backup passphrase. |
| Operator (person running the drill) | Executes the steps below, records timings/checksums/counts, stops on any failed check. |
| Reviewer | Independently confirms the target is staging/isolated (not Production) before the restore step, and signs off the drill log. |

One person may hold Operator + Reviewer for a drill only if the target check
(step 2) is still done as a separate, explicit read-back.

## What a backup contains (and must not)

- Logical JSON export of application tables, encrypted at rest
  (e.g. `*.json.gz.gpg`), with a recorded sha256 checksum and creation time.
- Excluded by design: auth password hashes, platform/Supabase settings,
  service-role keys and other secrets. If the verifier warns about
  secret-like fields, stop and confirm redaction before proceeding.
- The passphrase lives only in the approved secret store — never in chat,
  tickets, this repo, or the drill log.

## Staging restore drill

### 0. Preconditions
- [ ] Drill window agreed; staging may be overwritten.
- [ ] Backup artifact identified (name, creation time, recorded checksum).
- [ ] Expected row counts captured from the source at backup time
      (companies, profiles, claims, reviews, points ledger, …) — counts
      only, no customer content in the log.

### 1. Decrypt outside the verifier
Decrypt/decompress in a private working directory (never commit the result):

```bash
gpg --decrypt backup.json.gz.gpg | gunzip > /tmp/restore-drill/backup.json
```

### 2. Target check — never Production
Read back, out loud in the log: target project name/ref, region, and that it
is the staging/isolated project. Abort if any identifier matches Production,
if the target is ambiguous, or if credentials in the shell point anywhere
else. The verifier enforces part of this:

```bash
REVIEWFOX_TARGET_ENV=staging node scripts/restore-drill-verify.mjs \
  /tmp/restore-drill/backup.json \
  --expect companies=<n>,profiles=<n>,claims=<n> \
  --checksum <recorded-sha256>
```

It refuses (`exit 2`) when the target says production, connects nowhere,
and verifies: table structure, row counts vs `--expect`, declared counts,
and checksum (file sha256 or canonical tables sha256 — record which one the
producer used; add `--strict-checksum` once that is settled).
**Do not restore if it does not print PASS.**

### 3. Restore into staging only
Apply schema/migrations to the staging database first (same migration set as
the backup's source), then load table data in FK-safe order using the
approved staging credentials. Never run this step with Production
credentials present in the environment.

### 4. Verify after restore
- [ ] Table list matches the backup; row counts match step 0 exactly.
- [ ] Points integrity: per-employee/company point totals recomputed from
      the ledger/claims match stored balances; no duplicate claim awards.
- [ ] RLS: with two test companies, each role (owner/manager/employee/
      super-admin) sees only its own company data; cross-company reads
      return zero rows.
- [ ] App smoke on staging: login, dashboard, employee claim list,
      manager queue load without errors.
- [ ] Checksum + counts + timings written to the drill log (below).

### 5. Clean up
- [ ] Delete the decrypted JSON (`shred`/secure-delete where available).
- [ ] Remove any temporary credentials/tokens created for the drill.
- [ ] Staging test data from the drill is removed or clearly labelled.

## Incident restore (real data loss/corruption)

1. Stop writes first (maintenance mode / pause cron + webhooks) — restoring
   under live writes compounds the damage.
2. Owner approval recorded before any Production write; state the exact
   backup artifact, its timestamp, and expected data-loss window.
3. Prefer restoring into an isolated database and cutting over, over
   overwriting Production in place.
4. Run the same verification as drill steps 2–4 against the isolated copy
   before cutover. Auth users/passwords are not in the logical backup:
   plan re-invite/password-reset communication.
5. After cutover: re-enable cron/webhooks, watch error rates and claim
   flow, and write the incident log (cause, window, counts, checksum).

## Drill log template

```
Date / operator / reviewer:
Backup artifact + created_at + recorded checksum (and what it covers):
Target (staging project name/ref + region) — confirmed not Production: yes/no
Verifier output: PASS/FAIL, table counts, file + tables sha256
Restore start/end (duration):
Post-restore checks: counts / points / RLS two-company / app smoke
Cleanup done: decrypted file deleted, temp credentials removed
Issues / follow-ups:
```

## Success criteria

Staging restore succeeds with matching checksum and counts, points and RLS
checks pass, duration is recorded, and zero writes touched Production.
Repeat at least quarterly and after any schema change that alters table
shape.
