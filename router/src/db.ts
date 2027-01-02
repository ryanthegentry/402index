import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { sanitizePrivacyErrorText, stripUrlQueryAndFragment } from './privacy/headers.js';

export { stripUrlQueryAndFragment };

// The router's own SQLite state: nonce single-use, spend ledger, degraded candidates.
// Separate file from the 402index catalog DB, which the router only reads.

// The loss-ledger columns, added idempotently over any existing spend_ledger.
// `sats` stays the wallet-outflow column the spend cap sums; everything else
// is bookkeeping.
const LEDGER_COLUMNS: [string, string][] = [
  ['principal', 'TEXT'],
  ['service_id', 'TEXT'],
  ['rail', 'TEXT'],
  ['network', 'TEXT'],
  ['route', 'TEXT'],
  ['adapter', 'TEXT'],
  ['quoted_sats', 'INTEGER'],
  ['settled_sats', 'INTEGER'],
  ['fee_sats', 'INTEGER'],
  ['charged_usd', 'REAL'],
  ['btc_usd', 'REAL'],
  ['payment_intent', 'TEXT'],
  ['job_nonce', 'TEXT'],
  ['delivered', 'INTEGER'],
  ['loss_sats', 'INTEGER NOT NULL DEFAULT 0'],
  ['cogs_usd', 'REAL NOT NULL DEFAULT 0'],
  ['loss_usd', 'REAL NOT NULL DEFAULT 0'],
  ['failure_reason', 'TEXT'],
  ['latency_ms', 'INTEGER'],
  ['stage_timings', 'TEXT'],
  ['settled_at', 'TEXT'],
  ['resolved_at', 'TEXT'],
  ['resolution_seq', 'INTEGER'],
  ['vk_id', 'TEXT'],
  ['upstream_payment_proof', 'TEXT'],
  ['tool_schema_hash', 'TEXT'],
  ['app_referer', 'TEXT'],
  ['app_title', 'TEXT'],
  ['receipt_seq', 'INTEGER']
];

export function backfillResolutionSeq(db: Database.Database): void {
  const run = db.transaction(() => {
    const rows = db
      .prepare('SELECT id FROM spend_ledger WHERE delivered IN (0, 1) AND resolution_seq IS NULL ORDER BY id ASC')
      .all() as { id: number }[];
    if (rows.length === 0) return;
    const maxRow = db
      .prepare('SELECT COALESCE(MAX(resolution_seq), 0) AS maxSeq FROM spend_ledger')
      .get() as { maxSeq: number };
    let nextSeq = maxRow.maxSeq;
    const update = db.prepare('UPDATE spend_ledger SET resolution_seq = ? WHERE id = ?');
    for (const row of rows) {
      nextSeq += 1;
      update.run(nextSeq, row.id);
    }
  });
  run();
}

export function backfillSpendLedgerReceiptSeq(db: Database.Database): void {
  const run = db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT mr.ledger_id, MAX(mr.seq) AS seq
         FROM merkle_receipts mr
         INNER JOIN spend_ledger sl ON sl.id = mr.ledger_id
         WHERE sl.receipt_seq IS NULL
         GROUP BY mr.ledger_id`
      )
      .all() as { ledger_id: number; seq: number }[];
    if (rows.length === 0) return;
    const update = db.prepare('UPDATE spend_ledger SET receipt_seq = ? WHERE id = ?');
    for (const row of rows) {
      update.run(row.seq, row.ledger_id);
    }
  });
  run();
}

function migrateSpendLedger(db: Database.Database): void {
  const existing = new Set(
    (db.prepare('PRAGMA table_info(spend_ledger)').all() as { name: string }[]).map((c) => c.name)
  );
  for (const [name, type] of LEDGER_COLUMNS) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE spend_ledger ADD COLUMN ${name} ${type}`);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_spend_ledger_resolution_seq ON spend_ledger (resolution_seq)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_spend_ledger_vk_id_time ON spend_ledger (vk_id, settled_at, created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_spend_ledger_principal_id ON spend_ledger (principal, id DESC)');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_spend_ledger_principal_receipt_seq_id ON spend_ledger (principal, receipt_seq DESC, id DESC)'
  );
  backfillResolutionSeq(db);
  backfillSpendLedgerReceiptSeq(db);
}

// pending_jobs grew route/rail material in the multirail build; same
// idempotent treatment. `token` holds the credential (macaroon or token) and
// `invoice` holds the raw payment material — names kept for continuity.
const PENDING_JOB_COLUMNS: [string, string][] = [
  ['route', 'TEXT'],
  ['rail', 'TEXT'],
  ['network', 'TEXT'],
  ['btc_usd', 'REAL'],
  ['stage_timings', 'TEXT'],
  ['vk_id', 'TEXT'],
  ['charged_usd', 'REAL'],
  ['candidate_capabilities', 'TEXT'],
  ['candidate_supply_tier', 'TEXT'],
  ['candidate_privacy_tier', 'TEXT'],
  ['tool_schema_hash', 'TEXT'],
  ['asset', 'TEXT'],
  ['amount', 'TEXT'],
  ['amount_usd', 'REAL'],
  ['pay_to', 'TEXT'],
  ['expires_at', 'INTEGER'],
  ['headers_json', 'TEXT'],
  ['wrapper_params_json', 'TEXT'],
  ['cogs_usd', 'REAL'],
  ['failover_chain_json', 'TEXT'],
  ['billing_mode', 'TEXT'],
  ['reserved_micros', 'INTEGER'],
  ['used_zero_cogs_trial', 'INTEGER'],
  ['used_paid_trial', 'INTEGER'],
  ['used_beta_paid', 'INTEGER'],
  ['overage_authorized_micros', 'INTEGER NOT NULL DEFAULT 0'],
  ['quoted_fee_sats', 'INTEGER NOT NULL DEFAULT 0']
];

const ZERO_PII_ACCOUNT_COLUMNS = [
  'account_id',
  'account_token_hash',
  'stripe_customer_id',
  'frozen_at_ms',
  'frozen_reason',
  'created_at_ms',
  'updated_at_ms'
] as const;

const PEPPERED_TRIAL_GRANT_COLUMNS = [
  'grant_id',
  'account_id',
  'grant_method',
  'dedup_hmac',
  'paid_trial_micros',
  'zero_cogs_trial_micros',
  'beta_paid_micros',
  'max_price_micros',
  'excluded_host',
  'ref_id',
  'granted_at_ms'
] as const;

// Canonical SQLite UTC format (`YYYY-MM-DD HH:MM:SS`) matching SQLite datetime('now').
export function formatSqliteUtc(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  );
}

export const DEGRADED_BACKOFF_MS = [
  5 * 60 * 1000,
  15 * 60 * 1000,
  60 * 60 * 1000,
  6 * 60 * 60 * 1000
] as const;

export const DEGRADED_STALE_RESET_MS = 24 * 60 * 60 * 1000;

export function recordDegradedCandidate(
  db: Database.Database,
  opts: { serviceId: string; route: string; reason: string; nowMs?: number }
): { failureCount: number; degradedAt: string; expiresAt: string } {
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const nowUtc = formatSqliteUtc(nowMs);
  const staleCutoffUtc = formatSqliteUtc(nowMs - DEGRADED_STALE_RESET_MS);
  const exp1 = formatSqliteUtc(nowMs + DEGRADED_BACKOFF_MS[0]);
  const exp2 = formatSqliteUtc(nowMs + DEGRADED_BACKOFF_MS[1]);
  const exp3 = formatSqliteUtc(nowMs + DEGRADED_BACKOFF_MS[2]);
  const exp4 = formatSqliteUtc(nowMs + DEGRADED_BACKOFF_MS[3]);

  db.prepare(`
    INSERT INTO degraded_candidates (service_id, route, reason, degraded_at, failure_count, expires_at)
    VALUES (@serviceId, @route, @reason, @nowUtc, 1, @exp1)
    ON CONFLICT(service_id, route) DO UPDATE SET
      reason = excluded.reason,
      degraded_at = @nowUtc,
      failure_count = CASE
        WHEN COALESCE(degraded_candidates.expires_at, degraded_candidates.degraded_at) <= @staleCutoffUtc
          OR degraded_candidates.failure_count < 1
        THEN 1
        ELSE degraded_candidates.failure_count + 1
      END,
      expires_at = CASE
        WHEN COALESCE(degraded_candidates.expires_at, degraded_candidates.degraded_at) <= @staleCutoffUtc
          OR degraded_candidates.failure_count < 1
        THEN @exp1
        WHEN degraded_candidates.failure_count + 1 = 2 THEN @exp2
        WHEN degraded_candidates.failure_count + 1 = 3 THEN @exp3
        ELSE @exp4
      END
  `).run({
    serviceId: opts.serviceId,
    route: opts.route,
    reason: sanitizePrivacyErrorText(opts.reason),
    nowUtc,
    staleCutoffUtc,
    exp1,
    exp2,
    exp3,
    exp4
  });

  const row = db
    .prepare('SELECT failure_count, degraded_at, expires_at FROM degraded_candidates WHERE service_id = ? AND route = ?')
    .get(opts.serviceId, opts.route) as { failure_count: number; degraded_at: string; expires_at: string };
  return {
    failureCount: row.failure_count,
    degradedAt: row.degraded_at,
    expiresAt: row.expires_at
  };
}

export function clearDegradedCandidate(db: Database.Database, serviceId: string, route: string): void {
  db.prepare("DELETE FROM degraded_candidates WHERE service_id = ? AND route IN (?, '*')").run(serviceId, route);
}

export function loadActiveDegradedRoutes(
  db: Database.Database,
  serviceId: string,
  nowMs?: number
): string[] {
  const effectiveNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const nowUtc = formatSqliteUtc(effectiveNowMs);
  const rows = db
    .prepare(
      `SELECT route FROM degraded_candidates
       WHERE service_id = ?
         AND ((expires_at IS NOT NULL AND expires_at > ?)
           OR (expires_at IS NULL AND datetime(degraded_at, '+5 minutes') > ?))`
    )
    .all(serviceId, nowUtc, nowUtc) as { route: string }[];
  return rows.map((r) => r.route);
}

export { loadActiveDegradedRoutes as loadDegradedRoutesForService };

// Degradation moved from a service-keyed to a (service_id, route)-keyed table
// (D5): failures are per endpoint AND per route, and one shared row blinded
// the router to a working direct route. SQLite cannot alter a primary key, so
// v1 tables are rebuilt; v1 rows become route='*' — they blocked every route
// before, and they keep doing exactly that.
function migrateDegradedCandidates(db: Database.Database): void {
  let cols = db.prepare('PRAGMA table_info(degraded_candidates)').all() as { name: string }[];
  if (cols.length === 0) return;

  let rebuiltV1 = false;
  if (!cols.some((c) => c.name === 'route')) {
    db.exec(`
      ALTER TABLE degraded_candidates RENAME TO degraded_candidates_v1;
      CREATE TABLE degraded_candidates (
        service_id TEXT NOT NULL,
        route TEXT NOT NULL DEFAULT '*',
        reason TEXT,
        degraded_at TEXT NOT NULL DEFAULT (datetime('now')),
        failure_count INTEGER NOT NULL DEFAULT 1,
        expires_at TEXT,
        PRIMARY KEY (service_id, route)
      );
      INSERT INTO degraded_candidates (service_id, route, reason, degraded_at, failure_count, expires_at)
        SELECT service_id, '*', reason, degraded_at, 1, datetime(degraded_at, '+5 minutes') FROM degraded_candidates_v1;
      DROP TABLE degraded_candidates_v1;
    `);
    rebuiltV1 = true;
    cols = db.prepare('PRAGMA table_info(degraded_candidates)').all() as { name: string }[];
  }

  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has('failure_count')) {
    db.exec('ALTER TABLE degraded_candidates ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 1');
  }
  let addedExpiresAt = false;
  if (!colNames.has('expires_at')) {
    db.exec('ALTER TABLE degraded_candidates ADD COLUMN expires_at TEXT');
    addedExpiresAt = true;
  }
  if (rebuiltV1 || addedExpiresAt) {
    db.exec("UPDATE degraded_candidates SET expires_at = datetime(degraded_at, '+5 minutes') WHERE expires_at IS NULL");
  }
}

function migratePaidCredentials(db: Database.Database): void {
  const existing = new Set(
    (db.prepare('PRAGMA table_info(paid_credentials)').all() as { name: string }[]).map((c) => c.name)
  );
  if (!existing.has('headers_json')) {
    db.exec('ALTER TABLE paid_credentials ADD COLUMN headers_json TEXT');
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_paid_credentials_redeemed_at ON paid_credentials (redeemed, redeemed_at)'
  );

  // Backfill redeemed_at for any legacy redeemed rows missing a timestamp,
  // scrub sensitive body/headers/query/fragment from historical redeemed rows,
  // and prune redeemed rows older than 7 days in bounded 100-row batches.
  const scrubTx = db.transaction(() => {
    db.exec(
      'UPDATE paid_credentials SET redeemed_at = paid_at WHERE redeemed = 1 AND redeemed_at IS NULL'
    );
    const dirtyRows = db
      .prepare(
        `SELECT id, upstream, redeem_url
         FROM paid_credentials
         WHERE redeemed = 1
           AND (
             body IS NOT NULL
             OR headers_json IS NOT NULL
             OR instr(redeem_url, '?') > 0
             OR instr(redeem_url, '#') > 0
             OR instr(upstream, '?') > 0
             OR instr(upstream, '#') > 0
           )`
      )
      .all() as { id: number; upstream: string; redeem_url: string }[];
    const stmtScrub = db.prepare(
      'UPDATE paid_credentials SET body = NULL, headers_json = NULL, upstream = ?, redeem_url = ? WHERE id = ?'
    );
    for (const row of dirtyRows) {
      stmtScrub.run(
        stripUrlQueryAndFragment(row.upstream),
        stripUrlQueryAndFragment(row.redeem_url),
        row.id
      );
    }
  });
  scrubTx.immediate();

  const stmtPrune = db.prepare(
    `DELETE FROM paid_credentials
     WHERE id IN (
       SELECT id FROM paid_credentials
       WHERE redeemed = 1
         AND redeemed_at IS NOT NULL
         AND redeemed_at <= datetime('now', '-7 days')
       LIMIT 100
     )`
  );
  while (stmtPrune.run().changes === 100) {
    // continue draining in bounded 100-row batches
  }
}

function migratePendingJobs(db: Database.Database): void {
  const existing = new Set(
    (db.prepare('PRAGMA table_info(pending_jobs)').all() as { name: string }[]).map((c) => c.name)
  );
  for (const [name, type] of PENDING_JOB_COLUMNS) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE pending_jobs ADD COLUMN ${name} ${type}`);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_pending_jobs_vk_id ON pending_jobs (vk_id)');
}

function migrateVerificationKeys(db: Database.Database): void {
  const existing = new Set(
    (db.prepare('PRAGMA table_info(verification_keys)').all() as { name: string }[]).map((c) => c.name)
  );
  if (!existing.has('privacy_tier')) {
    db.exec('ALTER TABLE verification_keys ADD COLUMN privacy_tier TEXT');
  }
}

function migrateAccounts(db: Database.Database): void {
  const cols = (db.prepare('PRAGMA table_info(accounts)').all() as { name: string }[]).map((c) => c.name);
  const existing = new Set(cols);
  const matchesZeroPii =
    cols.length === ZERO_PII_ACCOUNT_COLUMNS.length &&
    ZERO_PII_ACCOUNT_COLUMNS.every((name, idx) => cols[idx] === name);

  if (!matchesZeroPii) {
    const tokenHashExpr = existing.has('account_token_hash') ? 'account_token_hash' : 'NULL';
    const stripeCustExpr = existing.has('stripe_customer_id') ? 'stripe_customer_id' : 'NULL';
    const frozenAtExpr = existing.has('frozen_at_ms') ? 'frozen_at_ms' : 'NULL';
    const frozenReasonExpr = existing.has('frozen_reason') ? 'frozen_reason' : 'NULL';

    const rebuild = db.transaction(() => {
      db.exec(`
        DROP INDEX IF EXISTS idx_accounts_email;
        DROP INDEX IF EXISTS idx_accounts_github_id;
        DROP INDEX IF EXISTS idx_accounts_stripe_customer_id;
        DROP TABLE IF EXISTS accounts_v2;
        CREATE TABLE accounts_v2 (
          account_id TEXT PRIMARY KEY,
          account_token_hash TEXT UNIQUE,
          stripe_customer_id TEXT,
          frozen_at_ms INTEGER,
          frozen_reason TEXT,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );
        INSERT INTO accounts_v2 (
          account_id,
          account_token_hash,
          stripe_customer_id,
          frozen_at_ms,
          frozen_reason,
          created_at_ms,
          updated_at_ms
        )
        SELECT
          account_id,
          ${tokenHashExpr},
          ${stripeCustExpr},
          ${frozenAtExpr},
          ${frozenReasonExpr},
          created_at_ms,
          updated_at_ms
        FROM accounts;
        DROP TABLE accounts;
        ALTER TABLE accounts_v2 RENAME TO accounts;
      `);
    });
    rebuild.immediate();
  }

  db.exec(`
    DROP INDEX IF EXISTS idx_accounts_email;
    DROP INDEX IF EXISTS idx_accounts_github_id;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_stripe_customer_id
      ON accounts (stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;
  `);
}

function migrateTrialGrants(db: Database.Database): void {
  const cols = (db.prepare('PRAGMA table_info(trial_grants)').all() as { name: string }[]).map((c) => c.name);
  const existing = new Set(cols);
  const tableRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'trial_grants'")
    .get() as { sql?: string } | undefined;
  const tableSql = tableRow?.sql ?? '';
  const hasAllCols =
    cols.length === PEPPERED_TRIAL_GRANT_COLUMNS.length &&
    PEPPERED_TRIAL_GRANT_COLUMNS.every((name, idx) => cols[idx] === name);
  const hasUpdatedChecks =
    tableSql.includes("'beta_invite'") &&
    tableSql.includes("'provider_domain'") &&
    tableSql.includes('paid_trial_micros >= 0');

  if (!hasAllCols || !hasUpdatedChecks) {
    const dedupHmacExpr = existing.has('dedup_hmac') ? 'dedup_hmac' : 'NULL';
    const paidTrialExpr = existing.has('paid_trial_micros') ? 'COALESCE(paid_trial_micros, 0)' : '0';
    const zeroCogsExpr = existing.has('zero_cogs_trial_micros') ? 'COALESCE(zero_cogs_trial_micros, 0)' : '0';
    const betaPaidExpr = existing.has('beta_paid_micros') ? 'COALESCE(beta_paid_micros, 0)' : '0';
    const maxPriceExpr = existing.has('max_price_micros') ? 'max_price_micros' : 'NULL';
    const excludedHostExpr = existing.has('excluded_host') ? 'excluded_host' : 'NULL';

    const rebuild = db.transaction(() => {
      db.exec(`
        DROP INDEX IF EXISTS idx_trial_grants_github_id;
        DROP INDEX IF EXISTS idx_trial_grants_card_fingerprint;
        DROP INDEX IF EXISTS idx_trial_grants_method;
        DROP TABLE IF EXISTS trial_grants_v2;
        CREATE TABLE trial_grants_v2 (
          grant_id INTEGER PRIMARY KEY AUTOINCREMENT,
          account_id TEXT NOT NULL UNIQUE,
          grant_method TEXT NOT NULL CHECK (grant_method IN ('github', 'stripe_setup_intent', 'beta_invite', 'provider_domain')),
          dedup_hmac TEXT UNIQUE,
          paid_trial_micros INTEGER NOT NULL DEFAULT 0 CHECK (paid_trial_micros >= 0),
          zero_cogs_trial_micros INTEGER NOT NULL DEFAULT 0 CHECK (zero_cogs_trial_micros >= 0),
          beta_paid_micros INTEGER NOT NULL DEFAULT 0 CHECK (beta_paid_micros >= 0),
          max_price_micros INTEGER CHECK (max_price_micros IS NULL OR max_price_micros > 0),
          excluded_host TEXT,
          ref_id TEXT NOT NULL UNIQUE,
          granted_at_ms INTEGER NOT NULL
        );
        INSERT INTO trial_grants_v2 (
          grant_id,
          account_id,
          grant_method,
          dedup_hmac,
          paid_trial_micros,
          zero_cogs_trial_micros,
          beta_paid_micros,
          max_price_micros,
          excluded_host,
          ref_id,
          granted_at_ms
        )
        SELECT
          grant_id,
          account_id,
          grant_method,
          ${dedupHmacExpr},
          ${paidTrialExpr},
          ${zeroCogsExpr},
          ${betaPaidExpr},
          ${maxPriceExpr},
          ${excludedHostExpr},
          ref_id,
          granted_at_ms
        FROM trial_grants;
        DROP TABLE trial_grants;
        ALTER TABLE trial_grants_v2 RENAME TO trial_grants;
      `);
    });
    rebuild.immediate();
  }

  db.exec(`
    DROP INDEX IF EXISTS idx_trial_grants_github_id;
    DROP INDEX IF EXISTS idx_trial_grants_card_fingerprint;
    CREATE INDEX IF NOT EXISTS idx_trial_grants_method
      ON trial_grants (grant_method);
    CREATE TABLE IF NOT EXISTS beta_invite_codes (
      code_hash TEXT PRIMARY KEY,
      credit_micros INTEGER NOT NULL DEFAULT 5000000 CHECK (credit_micros > 0),
      max_price_micros INTEGER NOT NULL DEFAULT 250000 CHECK (max_price_micros > 0),
      excluded_host TEXT,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER,
      redeemed_at_ms INTEGER,
      redeemed_account_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_beta_invite_codes_redeemed
      ON beta_invite_codes (redeemed_at_ms, expires_at_ms);
  `);
}

function migrateAccountBalances(db: Database.Database): void {
  const existing = new Set(
    (db.prepare('PRAGMA table_info(account_balances)').all() as { name: string }[]).map((c) => c.name)
  );
  if (!existing.has('beta_paid_micros')) {
    db.exec('ALTER TABLE account_balances ADD COLUMN beta_paid_micros INTEGER NOT NULL DEFAULT 0 CHECK (beta_paid_micros >= 0)');
  }
}

function migrateBillingLedgerEntries(db: Database.Database): void {
  const cols = (db.prepare('PRAGMA table_info(billing_ledger_entries)').all() as { name: string }[]).map((c) => c.name);
  const existing = new Set(cols);
  const tableRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'billing_ledger_entries'")
    .get() as { sql?: string } | undefined;
  const tableSql = tableRow?.sql ?? '';
  const needsRebuild =
    !existing.has('created_at_ms') ||
    !tableSql.includes("'beta_grant'") ||
    !tableSql.includes("'beta_paid'") ||
    !tableSql.includes("'zaprite_topup'");

  if (needsRebuild) {
    const createdAtMsExpr = existing.has('created_at_ms') ? 'created_at_ms' : 'NULL';
    const rebuild = db.transaction(() => {
      db.exec(`
        DROP TABLE IF EXISTS billing_ledger_entries_v2;
        CREATE TABLE billing_ledger_entries_v2 (
          entry_id INTEGER PRIMARY KEY AUTOINCREMENT,
          account_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('trial_grant','beta_grant','plan_allowance','credit_pack','x402_topup','zaprite_topup','reserve','commit','release','overage_meter')),
          bucket TEXT NOT NULL CHECK (bucket IN ('paid','zero_cogs_trial','paid_trial','beta_paid')),
          amount_micros INTEGER NOT NULL,
          ref_id TEXT NOT NULL CHECK (length(trim(ref_id)) > 0),
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          created_at_ms INTEGER
        );
        INSERT INTO billing_ledger_entries_v2 (
          entry_id, account_id, kind, bucket, amount_micros, ref_id, created_at, created_at_ms
        )
        SELECT
          entry_id, account_id, kind, bucket, amount_micros, ref_id, created_at, ${createdAtMsExpr}
        FROM billing_ledger_entries;
        DROP TABLE billing_ledger_entries;
        ALTER TABLE billing_ledger_entries_v2 RENAME TO billing_ledger_entries;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_ledger_ref_kind_bucket
          ON billing_ledger_entries (ref_id, kind, bucket);
        CREATE INDEX IF NOT EXISTS idx_billing_ledger_account_time
          ON billing_ledger_entries (account_id, created_at, entry_id);
        CREATE INDEX IF NOT EXISTS idx_billing_ledger_ref
          ON billing_ledger_entries (ref_id);
        CREATE INDEX IF NOT EXISTS idx_billing_ledger_account_kind_time_ms
          ON billing_ledger_entries (account_id, kind, created_at_ms);
      `);
    });
    rebuild.immediate();
  }

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_ledger_ref_kind_bucket
      ON billing_ledger_entries (ref_id, kind, bucket);
    CREATE INDEX IF NOT EXISTS idx_billing_ledger_account_time
      ON billing_ledger_entries (account_id, created_at, entry_id);
    CREATE INDEX IF NOT EXISTS idx_billing_ledger_ref
      ON billing_ledger_entries (ref_id);
    CREATE INDEX IF NOT EXISTS idx_billing_ledger_account_kind_time_ms
      ON billing_ledger_entries (account_id, kind, created_at_ms);
  `);
}

function migrateBillingReservations(db: Database.Database): void {
  const cols = (db.prepare('PRAGMA table_info(billing_reservations)').all() as { name: string }[]).map((c) => c.name);
  const existing = new Set(cols);
  const tableRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'billing_reservations'")
    .get() as { sql?: string } | undefined;
  const tableSql = tableRow?.sql ?? '';
  const needsRebuild =
    !existing.has('allow_paid_trial') ||
    !existing.has('trial_paid_committed_micros') ||
    !existing.has('beta_paid_debited_micros') ||
    !existing.has('allow_beta_paid') ||
    !existing.has('beta_paid_committed_micros') ||
    !tableSql.includes('beta_paid_debited_micros');

  if (needsRebuild) {
    const betaDebitedExpr = existing.has('beta_paid_debited_micros') ? 'beta_paid_debited_micros' : '0';
    const allowPaidTrialExpr = existing.has('allow_paid_trial') ? 'allow_paid_trial' : '1';
    const allowBetaPaidExpr = existing.has('allow_beta_paid') ? 'allow_beta_paid' : '0';
    const trialPaidCommittedExpr = existing.has('trial_paid_committed_micros') ? 'trial_paid_committed_micros' : 'NULL';
    const betaPaidCommittedExpr = existing.has('beta_paid_committed_micros') ? 'beta_paid_committed_micros' : 'NULL';
    const rebuild = db.transaction(() => {
      db.exec(`
        DROP TABLE IF EXISTS billing_reservations_v2;
        CREATE TABLE billing_reservations_v2 (
          ref_id TEXT PRIMARY KEY CHECK (length(trim(ref_id)) > 0),
          account_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending','committed','released','expired')),
          reserved_micros INTEGER NOT NULL CHECK (reserved_micros > 0),
          actual_micros INTEGER CHECK (actual_micros IS NULL OR (actual_micros >= 0 AND actual_micros <= reserved_micros)),
          paid_debited_micros INTEGER NOT NULL DEFAULT 0 CHECK (paid_debited_micros >= 0),
          beta_paid_debited_micros INTEGER NOT NULL DEFAULT 0 CHECK (beta_paid_debited_micros >= 0),
          trial_paid_debited_micros INTEGER NOT NULL DEFAULT 0 CHECK (trial_paid_debited_micros >= 0),
          trial_zero_cogs_debited_micros INTEGER NOT NULL DEFAULT 0 CHECK (trial_zero_cogs_debited_micros >= 0),
          allow_zero_cogs_trial INTEGER NOT NULL CHECK (allow_zero_cogs_trial IN (0, 1)),
          allow_paid_trial INTEGER NOT NULL DEFAULT 1 CHECK (allow_paid_trial IN (0, 1)),
          allow_beta_paid INTEGER NOT NULL DEFAULT 0 CHECK (allow_beta_paid IN (0, 1)),
          trial_paid_committed_micros INTEGER,
          beta_paid_committed_micros INTEGER,
          created_at_ms INTEGER NOT NULL,
          expires_at_ms INTEGER NOT NULL,
          finalized_at_ms INTEGER,
          CHECK (paid_debited_micros + beta_paid_debited_micros + trial_paid_debited_micros + trial_zero_cogs_debited_micros = reserved_micros)
        );
        INSERT INTO billing_reservations_v2 (
          ref_id, account_id, status, reserved_micros, actual_micros,
          paid_debited_micros, beta_paid_debited_micros, trial_paid_debited_micros, trial_zero_cogs_debited_micros,
          allow_zero_cogs_trial, allow_paid_trial, allow_beta_paid,
          trial_paid_committed_micros, beta_paid_committed_micros,
          created_at_ms, expires_at_ms, finalized_at_ms
        )
        SELECT
          ref_id, account_id, status, reserved_micros, actual_micros,
          paid_debited_micros, ${betaDebitedExpr}, trial_paid_debited_micros, trial_zero_cogs_debited_micros,
          allow_zero_cogs_trial, ${allowPaidTrialExpr}, ${allowBetaPaidExpr},
          ${trialPaidCommittedExpr}, ${betaPaidCommittedExpr},
          created_at_ms, expires_at_ms, finalized_at_ms
        FROM billing_reservations;
        DROP TABLE billing_reservations;
        ALTER TABLE billing_reservations_v2 RENAME TO billing_reservations;
        CREATE INDEX IF NOT EXISTS idx_billing_reservations_status_expires
          ON billing_reservations (status, expires_at_ms);
        CREATE INDEX IF NOT EXISTS idx_billing_reservations_account_status
          ON billing_reservations (account_id, status, expires_at_ms);
        CREATE INDEX IF NOT EXISTS idx_billing_reservations_trial_paid_time
          ON billing_reservations (status, created_at_ms, finalized_at_ms)
          WHERE trial_paid_debited_micros > 0 OR beta_paid_debited_micros > 0;
      `);
    });
    rebuild.immediate();
  }

  const idxRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_billing_reservations_trial_paid_time'")
    .get() as { sql?: string } | undefined;
  if (!idxRow?.sql || !idxRow.sql.includes('beta_paid_debited_micros')) {
    db.exec('DROP INDEX IF EXISTS idx_billing_reservations_trial_paid_time');
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_billing_reservations_status_expires
      ON billing_reservations (status, expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_billing_reservations_account_status
      ON billing_reservations (account_id, status, expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_billing_reservations_trial_paid_time
      ON billing_reservations (status, created_at_ms, finalized_at_ms)
      WHERE trial_paid_debited_micros > 0 OR beta_paid_debited_micros > 0;
  `);
}

function migrateRestIdempotencyKeys(db: Database.Database): void {
  const existing = new Set(
    (db.prepare('PRAGMA table_info(rest_idempotency_keys)').all() as { name: string }[]).map((c) => c.name)
  );
  if (!existing.has('claim_token')) {
    db.exec('ALTER TABLE rest_idempotency_keys ADD COLUMN claim_token TEXT');
  }
}

export function openRouterDb(dataDir: string): Database.Database {
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(join(dataDir, 'router.db'));
  db.pragma('journal_mode = DELETE');
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS state_nonces (
      nonce TEXT PRIMARY KEY,
      used_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS spend_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sats INTEGER NOT NULL,
      upstream TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS degraded_candidates (
      service_id TEXT NOT NULL,
      route TEXT NOT NULL DEFAULT '*',
      reason TEXT,
      degraded_at TEXT NOT NULL DEFAULT (datetime('now')),
      failure_count INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT,
      PRIMARY KEY (service_id, route)
    );
    CREATE TABLE IF NOT EXISTS pending_jobs (
      nonce TEXT PRIMARY KEY,
      invoice TEXT NOT NULL,
      token TEXT NOT NULL,
      wrapped_url TEXT NOT NULL,
      http_method TEXT NOT NULL,
      body TEXT,
      candidates_considered INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS paid_credentials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ledger_id INTEGER,
      service_id TEXT,
      upstream TEXT NOT NULL,
      route TEXT NOT NULL,
      redeem_url TEXT NOT NULL,
      http_method TEXT NOT NULL,
      body TEXT,
      headers_json TEXT,
      credential TEXT NOT NULL,
      proof TEXT NOT NULL,
      settled_sats INTEGER NOT NULL,
      redeemed INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      paid_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_attempt_at TEXT,
      redeemed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS tokens (
      token_hash TEXT PRIMARY KEY,
      principal TEXT NOT NULL,
      max_sats_per_job INTEGER,
      max_total_sats INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS verification_keys (
      vk_id TEXT PRIMARY KEY,
      principal TEXT NOT NULL,
      root_secret TEXT NOT NULL,
      max_usd_per_run REAL,
      max_usd_daily REAL,
      expires_at TEXT,
      allowed_capabilities TEXT,
      allowed_tiers TEXT,
      privacy_tier TEXT,
      reputation_weight REAL NOT NULL DEFAULT 0.0 CHECK (reputation_weight >= 0.0),
      revoked_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_verification_keys_principal ON verification_keys (principal);
    CREATE TABLE IF NOT EXISTS backup_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK (kind IN ('backup', 'verify')),
      ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      bytes INTEGER,
      lock_ms INTEGER,
      snapshot_id TEXT,
      snapshot_count INTEGER,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_backup_runs_kind_id ON backup_runs (kind, id DESC);
    CREATE TABLE IF NOT EXISTS spend_reservations (
      run_id TEXT PRIMARY KEY,
      principal TEXT NOT NULL,
      vk_id TEXT,
      reserved_micros INTEGER NOT NULL CHECK (reserved_micros > 0),
      actual_micros INTEGER CHECK (actual_micros IS NULL OR actual_micros >= 0),
      status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'released', 'expired')),
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      committed_at_ms INTEGER,
      released_at_ms INTEGER,
      refund_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_spend_reservations_principal_pending
      ON spend_reservations (principal, status, expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_spend_reservations_principal_committed
      ON spend_reservations (principal, status, committed_at_ms);
    CREATE INDEX IF NOT EXISTS idx_spend_reservations_vk_pending
      ON spend_reservations (vk_id, status, expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_spend_reservations_vk_committed
      ON spend_reservations (vk_id, status, committed_at_ms);
    CREATE INDEX IF NOT EXISTS idx_spend_reservations_status_expires
      ON spend_reservations (status, expires_at_ms);
    CREATE TABLE IF NOT EXISTS refund_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL UNIQUE,
      principal TEXT NOT NULL,
      vk_id TEXT,
      refunded_micros INTEGER NOT NULL CHECK (refunded_micros >= 0),
      reason TEXT NOT NULL,
      recorded_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_refund_events_principal_time
      ON refund_events (principal, recorded_at_ms);
    CREATE INDEX IF NOT EXISTS idx_refund_events_vk_time
      ON refund_events (vk_id, recorded_at_ms);
    CREATE TABLE IF NOT EXISTS kill_switches (
      scope TEXT PRIMARY KEY,
      active INTEGER NOT NULL CHECK (active IN (0, 1)),
      reason TEXT,
      actor TEXT,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS merkle_receipts (
      seq INTEGER PRIMARY KEY,
      ledger_id INTEGER NOT NULL,
      buyer_vk_id TEXT,
      service_id TEXT,
      leaf_hash TEXT NOT NULL,
      tree_root TEXT NOT NULL,
      signature TEXT NOT NULL,
      public_key_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_merkle_receipts_ledger_id ON merkle_receipts (ledger_id);
    CREATE INDEX IF NOT EXISTS idx_merkle_receipts_buyer_vk_seq ON merkle_receipts (buyer_vk_id, seq DESC);
    CREATE TABLE IF NOT EXISTS merkle_nodes (
      level INTEGER NOT NULL,
      node_index INTEGER NOT NULL,
      hash TEXT NOT NULL,
      PRIMARY KEY (level, node_index)
    );
    CREATE TABLE IF NOT EXISTS receipt_signing_keys (
      public_key_id TEXT PRIMARY KEY,
      public_key_pem TEXT NOT NULL,
      first_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS account_balances (
      account_id TEXT PRIMARY KEY,
      paid_micros INTEGER NOT NULL DEFAULT 0 CHECK (paid_micros >= 0),
      beta_paid_micros INTEGER NOT NULL DEFAULT 0 CHECK (beta_paid_micros >= 0),
      trial_paid_micros INTEGER NOT NULL DEFAULT 0 CHECK (trial_paid_micros >= 0),
      trial_zero_cogs_micros INTEGER NOT NULL DEFAULT 0 CHECK (trial_zero_cogs_micros >= 0),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS billing_ledger_entries (
      entry_id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('trial_grant','beta_grant','plan_allowance','credit_pack','x402_topup','zaprite_topup','reserve','commit','release','overage_meter')),
      bucket TEXT NOT NULL CHECK (bucket IN ('paid','zero_cogs_trial','paid_trial','beta_paid')),
      amount_micros INTEGER NOT NULL,
      ref_id TEXT NOT NULL CHECK (length(trim(ref_id)) > 0),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_at_ms INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_ledger_ref_kind_bucket
      ON billing_ledger_entries (ref_id, kind, bucket);
    CREATE INDEX IF NOT EXISTS idx_billing_ledger_account_time
      ON billing_ledger_entries (account_id, created_at, entry_id);
    CREATE INDEX IF NOT EXISTS idx_billing_ledger_ref
      ON billing_ledger_entries (ref_id);
    CREATE TABLE IF NOT EXISTS billing_reservations (
      ref_id TEXT PRIMARY KEY CHECK (length(trim(ref_id)) > 0),
      account_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','committed','released','expired')),
      reserved_micros INTEGER NOT NULL CHECK (reserved_micros > 0),
      actual_micros INTEGER CHECK (actual_micros IS NULL OR (actual_micros >= 0 AND actual_micros <= reserved_micros)),
      paid_debited_micros INTEGER NOT NULL DEFAULT 0 CHECK (paid_debited_micros >= 0),
      beta_paid_debited_micros INTEGER NOT NULL DEFAULT 0 CHECK (beta_paid_debited_micros >= 0),
      trial_paid_debited_micros INTEGER NOT NULL DEFAULT 0 CHECK (trial_paid_debited_micros >= 0),
      trial_zero_cogs_debited_micros INTEGER NOT NULL DEFAULT 0 CHECK (trial_zero_cogs_debited_micros >= 0),
      allow_zero_cogs_trial INTEGER NOT NULL CHECK (allow_zero_cogs_trial IN (0, 1)),
      allow_paid_trial INTEGER NOT NULL DEFAULT 1 CHECK (allow_paid_trial IN (0, 1)),
      allow_beta_paid INTEGER NOT NULL DEFAULT 0 CHECK (allow_beta_paid IN (0, 1)),
      trial_paid_committed_micros INTEGER,
      beta_paid_committed_micros INTEGER,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      finalized_at_ms INTEGER,
      CHECK (paid_debited_micros + beta_paid_debited_micros + trial_paid_debited_micros + trial_zero_cogs_debited_micros = reserved_micros)
    );
    CREATE INDEX IF NOT EXISTS idx_billing_reservations_status_expires
      ON billing_reservations (status, expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_billing_reservations_account_status
      ON billing_reservations (account_id, status, expires_at_ms);
    CREATE TABLE IF NOT EXISTS accounts (
      account_id TEXT PRIMARY KEY,
      account_token_hash TEXT UNIQUE,
      stripe_customer_id TEXT,
      frozen_at_ms INTEGER,
      frozen_reason TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS processed_stripe_events (
      stripe_event_id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      livemode INTEGER NOT NULL CHECK (livemode IN (0, 1)),
      account_id TEXT,
      status TEXT NOT NULL,
      processed_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stripe_customers (
      stripe_customer_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_stripe_customers_account
      ON stripe_customers (account_id);
    CREATE TABLE IF NOT EXISTS stripe_payment_refs (
      ref_key TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      stripe_customer_id TEXT,
      created_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stripe_checkout_sessions (
      reservation_id TEXT PRIMARY KEY,
      stripe_session_id TEXT,
      account_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('credit_pack', 'plan')),
      item_id TEXT NOT NULL,
      amount_micros INTEGER NOT NULL CHECK (amount_micros > 0),
      status TEXT NOT NULL CHECK (status IN ('pending_create', 'open', 'completed', 'expired', 'failed', 'over_cap_review')),
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      completed_at_ms INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_stripe_checkout_sessions_session_id
      ON stripe_checkout_sessions (stripe_session_id) WHERE stripe_session_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_stripe_checkout_sessions_account_open
      ON stripe_checkout_sessions (account_id, status, expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_stripe_checkout_sessions_account_completed
      ON stripe_checkout_sessions (account_id, status, completed_at_ms);
    CREATE TABLE IF NOT EXISTS x402_topup_txs (
      tx_hash TEXT PRIMARY KEY CHECK (tx_hash = lower(tx_hash) AND length(tx_hash) = 66),
      account_id TEXT NOT NULL,
      pack_id TEXT NOT NULL CHECK (pack_id IN ('pack_10', 'pack_25', 'pack_100')),
      amount_micros INTEGER NOT NULL CHECK (amount_micros > 0),
      network TEXT NOT NULL,
      asset TEXT NOT NULL,
      pay_to TEXT NOT NULL,
      payer TEXT,
      status TEXT NOT NULL CHECK (status IN ('credited', 'over_cap_review', 'frozen_review')),
      created_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_x402_topup_txs_account_time
      ON x402_topup_txs (account_id, created_at_ms);
    CREATE TABLE IF NOT EXISTS x402_topup_reservations (
      reservation_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      pack_id TEXT NOT NULL CHECK (pack_id IN ('pack_10', 'pack_25', 'pack_100')),
      amount_micros INTEGER NOT NULL CHECK (amount_micros > 0),
      status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'released', 'expired')),
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      completed_at_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_x402_topup_reservations_account_pending
      ON x402_topup_reservations (account_id, status, expires_at_ms);
    CREATE TABLE IF NOT EXISTS x402_topup_settlements (
      settlement_id TEXT PRIMARY KEY,
      reservation_id TEXT NOT NULL UNIQUE,
      account_id TEXT NOT NULL,
      pack_id TEXT NOT NULL CHECK (pack_id IN ('pack_10', 'pack_25', 'pack_100')),
      amount_micros INTEGER NOT NULL CHECK (amount_micros > 0),
      payer TEXT NOT NULL CHECK (payer = lower(payer)),
      nonce TEXT NOT NULL CHECK (nonce = lower(nonce) AND length(nonce) = 66),
      valid_before_sec INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending_settlement', 'settled', 'failed', 'uncertain')),
      tx_hash TEXT,
      error_detail TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_x402_topup_settlements_active_nonce
      ON x402_topup_settlements (payer, nonce)
      WHERE status IN ('pending_settlement', 'settled', 'uncertain');
    CREATE INDEX IF NOT EXISTS idx_x402_topup_settlements_account_status
      ON x402_topup_settlements (account_id, status);
    CREATE TABLE IF NOT EXISTS zaprite_topup_orders (
      reservation_id TEXT PRIMARY KEY,
      external_uniq_id TEXT NOT NULL UNIQUE,
      zaprite_order_id TEXT UNIQUE,
      zaprite_org_id TEXT,
      account_id TEXT NOT NULL,
      idempotency_key TEXT,
      pack_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      amount_micros INTEGER NOT NULL CHECK (amount_micros > 0 AND amount_micros = amount_cents * 10000),
      currency TEXT NOT NULL CHECK (currency = 'USD'),
      checkout_url TEXT,
      status TEXT NOT NULL CHECK (status IN (
        'pending_create', 'open', 'processing', 'underpaid',
        'credited', 'expired', 'failed', 'over_cap_review', 'frozen_review'
      )),
      zaprite_status TEXT,
      overpaid INTEGER NOT NULL DEFAULT 0 CHECK (overpaid IN (0, 1)),
      payment_method TEXT,
      payment_tx_ref TEXT,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      last_synced_at_ms INTEGER,
      paid_at_ms INTEGER,
      credited_at_ms INTEGER,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_zaprite_topup_orders_account_idem
      ON zaprite_topup_orders (account_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL AND status != 'failed';
    CREATE INDEX IF NOT EXISTS idx_zaprite_topup_orders_account_status
      ON zaprite_topup_orders (account_id, status, expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_zaprite_topup_orders_account_created
      ON zaprite_topup_orders (account_id, created_at_ms DESC);
    CREATE TABLE IF NOT EXISTS account_subscriptions (
      subscription_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      stripe_customer_id TEXT NOT NULL,
      plan_id TEXT NOT NULL CHECK (plan_id IN ('starter', 'builder', 'scale')),
      status TEXT NOT NULL,
      current_period_end_ms INTEGER,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_account_subscriptions_account_status
      ON account_subscriptions (account_id, status);
    CREATE TABLE IF NOT EXISTS stripe_overage_meter_events (
      run_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      stripe_customer_id TEXT NOT NULL,
      meter_event_name TEXT NOT NULL,
      amount_micros INTEGER NOT NULL CHECK (amount_micros > 0),
      status TEXT NOT NULL CHECK (status IN ('pending', 'reported', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at_ms INTEGER NOT NULL,
      reported_at_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_stripe_overage_meter_events_status_time
      ON stripe_overage_meter_events (status, created_at_ms);
    CREATE TABLE IF NOT EXISTS trial_grants (
      grant_id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL UNIQUE,
      grant_method TEXT NOT NULL CHECK (grant_method IN ('github', 'stripe_setup_intent', 'beta_invite', 'provider_domain')),
      dedup_hmac TEXT UNIQUE,
      paid_trial_micros INTEGER NOT NULL DEFAULT 0 CHECK (paid_trial_micros >= 0),
      zero_cogs_trial_micros INTEGER NOT NULL DEFAULT 0 CHECK (zero_cogs_trial_micros >= 0),
      beta_paid_micros INTEGER NOT NULL DEFAULT 0 CHECK (beta_paid_micros >= 0),
      max_price_micros INTEGER CHECK (max_price_micros IS NULL OR max_price_micros > 0),
      excluded_host TEXT,
      ref_id TEXT NOT NULL UNIQUE,
      granted_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_trial_grants_method
      ON trial_grants (grant_method);
    CREATE TABLE IF NOT EXISTS beta_invite_codes (
      code_hash TEXT PRIMARY KEY,
      credit_micros INTEGER NOT NULL DEFAULT 5000000 CHECK (credit_micros > 0),
      max_price_micros INTEGER NOT NULL DEFAULT 250000 CHECK (max_price_micros > 0),
      excluded_host TEXT,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER,
      redeemed_at_ms INTEGER,
      redeemed_account_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_beta_invite_codes_redeemed
      ON beta_invite_codes (redeemed_at_ms, expires_at_ms);
    CREATE TABLE IF NOT EXISTS trial_paid_cogs_losses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ref_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      cogs_micros INTEGER NOT NULL CHECK (cogs_micros > 0),
      recorded_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_trial_paid_cogs_losses_time
      ON trial_paid_cogs_losses (recorded_at_ms);
    CREATE TABLE IF NOT EXISTS account_sessions (
      session_hash TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      revoked_at_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_account_sessions_account
      ON account_sessions (account_id);
    CREATE INDEX IF NOT EXISTS idx_account_sessions_expires
      ON account_sessions (expires_at_ms);
    CREATE TABLE IF NOT EXISTS cli_device_codes (
      device_code_hash TEXT PRIMARY KEY,
      user_code TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'consumed', 'expired')),
      account_id TEXT,
      caveats_json TEXT,
      interval_sec INTEGER NOT NULL DEFAULT 5,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      approved_at_ms INTEGER,
      consumed_at_ms INTEGER,
      last_polled_at_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_cli_device_codes_expires
      ON cli_device_codes (expires_at_ms);
    CREATE TABLE IF NOT EXISTS rest_idempotency_keys (
      account_id TEXT NOT NULL,
      route TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('in_flight', 'completed')),
      status_code INTEGER,
      response_json TEXT,
      claim_token TEXT,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      PRIMARY KEY (account_id, route, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS idx_rest_idempotency_expires
      ON rest_idempotency_keys (expires_at_ms);
    CREATE TABLE IF NOT EXISTS app_attribution (
      day_utc TEXT NOT NULL,
      account_id TEXT NOT NULL,
      vk_id TEXT NOT NULL,
      surface TEXT NOT NULL,
      route TEXT NOT NULL,
      referer_origin_path TEXT NOT NULL,
      app_title TEXT NOT NULL,
      request_count INTEGER NOT NULL DEFAULT 0,
      delivered_count INTEGER NOT NULL DEFAULT 0,
      charged_micros INTEGER NOT NULL DEFAULT 0,
      first_seen_at_ms INTEGER NOT NULL,
      last_seen_at_ms INTEGER NOT NULL,
      PRIMARY KEY (day_utc, account_id, vk_id, surface, route, referer_origin_path, app_title)
    );
    CREATE INDEX IF NOT EXISTS idx_app_attribution_last_seen
      ON app_attribution (last_seen_at_ms);
    DROP TABLE IF EXISTS magic_link_tokens;
    DROP TABLE IF EXISTS cards;
    DROP TABLE IF EXISTS mandates;
    DROP TABLE IF EXISTS setup_sessions;
    DROP TABLE IF EXISTS pending_registrations;
  `);
  migrateSpendLedger(db);
  migratePendingJobs(db);
  migrateVerificationKeys(db);
  migrateDegradedCandidates(db);
  migratePaidCredentials(db);
  migrateAccounts(db);
  migrateTrialGrants(db);
  migrateAccountBalances(db);
  migrateBillingLedgerEntries(db);
  migrateBillingReservations(db);
  migrateRestIdempotencyKeys(db);
  return db;
}
