import Database from 'better-sqlite3'
import { mkdirSync, unlinkSync, existsSync, statSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'
import { createHash } from 'crypto'
import { ensureQueryLogDaily, ensureQueryLogMcpIndexes, rollupQueryLog, QUERY_LOG_RETENTION_DAYS } from './services/query-log-rollup.js'
import { ensureQuarantineSchema } from './services/visibility.js'
import { ensureBazaarPresenceSchema } from './aggregators/bazaar-presence.js'
import { ensureSchedulerEvents, pruneSchedulerEvents } from './services/scheduler-events.js'
import { instrumentDatabase, runJob } from './util/diag.js'
import { normalizeUrl } from './services/url-normalize.js'
import { MAX_PRICE_USD } from './services/detect-protocol.js'
import {
  notifyVecWorkerUpsert,
  notifyVecWorkerDelete,
  notifyVecWorkerDeleteBatch,
} from './services/vec-worker.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const DB_PATH = process.env.DB_PATH || join(__dirname, '..', 'data', '402index.db')

mkdirSync(dirname(DB_PATH), { recursive: true })

function openDatabase() {
  try {
    return new Database(DB_PATH)
  } catch (err) {
    const msg = err.message || ''
    if (err.code === 'SQLITE_IOERR' || err.code === 'SQLITE_CORRUPT' ||
        msg.includes('SQLITE_IOERR') || msg.includes('SQLITE_CORRUPT') ||
        msg.includes('database disk image is malformed')) {
      console.warn(`[db] Corrupt/unreadable database: ${msg}`)
      console.warn('[db] Deleting and recreating (data rebuilt from polls + YAML)...')
      for (const suffix of ['', '-shm', '-wal']) {
        const f = DB_PATH + suffix
        if (existsSync(f)) unlinkSync(f)
      }
      return new Database(DB_PATH)
    }
    throw err
  }
}

// instrumentDatabase is a no-op unless DIAG_ENABLED=1 (src/util/diag.js).
const db = instrumentDatabase(openDatabase())

db.pragma('journal_mode = DELETE')
db.pragma('foreign_keys = ON')
db.pragma('busy_timeout = 5000')

// Enable incremental auto_vacuum to reclaim space after deletes.
// auto_vacuum mode can only be changed on a fresh DB or after a full VACUUM.
const currentAutoVacuum = db.pragma('auto_vacuum', { simple: true })
if (currentAutoVacuum !== 2) { // 2 = INCREMENTAL
  console.log('[db] Converting to auto_vacuum=INCREMENTAL (one-time VACUUM)...')
  db.pragma('auto_vacuum = INCREMENTAL')
  db.exec('VACUUM')
  console.log('[db] VACUUM complete, auto_vacuum=INCREMENTAL enabled')
}

// ─── sqlite-vec extension (optional) ─────────────────────────────────────────
let SQLITE_VEC_AVAILABLE = false
if (process.env.DISABLE_SQLITE_VEC === '1') {
  console.log('[db] sqlite-vec disabled via DISABLE_SQLITE_VEC=1')
} else {
  try {
    if (process.env.FORCE_SQLITE_VEC_FAIL === '1') {
      throw new Error('forced failure via FORCE_SQLITE_VEC_FAIL=1')
    }
    const require = createRequire(import.meta.url)
    const sqliteVec = require('sqlite-vec')
    sqliteVec.load(db)
    SQLITE_VEC_AVAILABLE = true
    console.log('[db] sqlite-vec loaded')
  } catch (err) {
    console.warn(`[db] sqlite-vec unavailable, falling back to pure-JS cosine: ${err.message}`)
  }
}
console.log(`[db] SQLITE_VEC_AVAILABLE=${SQLITE_VEC_AVAILABLE}`)
export { SQLITE_VEC_AVAILABLE }

// Allowed values for health_checks.status (must cover every checkStatus emitted by classifyHealthStatus).
export const HEALTH_CHECK_STATUSES = [
  'healthy', 'degraded', 'down', 'timeout', 'error', 'rate_limited', 'method_not_allowed', 'not_acceptable',
]
const HEALTH_CHECK_STATUSES_SQL = HEALTH_CHECK_STATUSES.map(s => `'${s}'`).join(', ')

db.exec(`
  CREATE TABLE IF NOT EXISTS services (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    url TEXT NOT NULL,
    protocol TEXT NOT NULL CHECK(protocol IN ('L402', 'x402', 'both')),
    price_sats INTEGER,
    price_usd REAL,
    payment_asset TEXT,
    payment_network TEXT,
    category TEXT,
    input_schema TEXT,
    output_schema TEXT,
    provider TEXT,
    source TEXT NOT NULL,
    source_id TEXT,
    featured INTEGER DEFAULT 0,
    registered_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    health_status TEXT DEFAULT 'unknown' CHECK(health_status IN ('healthy', 'degraded', 'down', 'unknown')),
    uptime_30d REAL,
    latency_p50_ms INTEGER,
    last_checked TEXT,
    last_seen_healthy TEXT,
    consecutive_failures INTEGER DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_services_protocol ON services(protocol);
  CREATE INDEX IF NOT EXISTS idx_services_category ON services(category);
  CREATE INDEX IF NOT EXISTS idx_services_source ON services(source);
  CREATE INDEX IF NOT EXISTS idx_services_health ON services(health_status);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_services_url_protocol ON services(url, protocol);

  CREATE TABLE IF NOT EXISTS health_checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service_id TEXT NOT NULL REFERENCES services(id),
    checked_at TEXT NOT NULL DEFAULT (datetime('now')),
    status TEXT NOT NULL CHECK(status IN (${HEALTH_CHECK_STATUSES_SQL})),
    response_time_ms INTEGER,
    http_status INTEGER,
    error_message TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_health_checks_service ON health_checks(service_id, checked_at);
  CREATE INDEX IF NOT EXISTS idx_health_checks_checked_at ON health_checks(checked_at);

  CREATE TABLE IF NOT EXISTS sync_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS webhooks (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    secret TEXT NOT NULL,
    events TEXT NOT NULL DEFAULT 'service.new',
    protocol_filter TEXT,
    is_active INTEGER DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_triggered_at TEXT,
    failure_count INTEGER DEFAULT 0
  );
`)

// Migration: remove CHECK constraint on source to support compound values (e.g. 'satring,l402apps')
const schemaRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='services'").get()
if (schemaRow && schemaRow.sql.includes("source IN (")) {
  console.log('[db] Migrating: removing source CHECK constraint...')
  db.pragma('foreign_keys = OFF')
  db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE services_v2 (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      url TEXT NOT NULL,
      protocol TEXT NOT NULL CHECK(protocol IN ('L402', 'x402', 'both')),
      price_sats INTEGER,
      price_usd REAL,
      payment_asset TEXT,
      payment_network TEXT,
      category TEXT,
      input_schema TEXT,
      output_schema TEXT,
      provider TEXT,
      source TEXT NOT NULL,
      source_id TEXT,
      featured INTEGER DEFAULT 0,
      registered_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      health_status TEXT DEFAULT 'unknown' CHECK(health_status IN ('healthy', 'degraded', 'down', 'unknown')),
      uptime_30d REAL,
      latency_p50_ms INTEGER,
      last_checked TEXT,
      last_seen_healthy TEXT,
      consecutive_failures INTEGER DEFAULT 0
    );
    INSERT INTO services_v2 SELECT * FROM services;
    DROP TABLE services;
    ALTER TABLE services_v2 RENAME TO services;
    CREATE INDEX idx_services_protocol ON services(protocol);
    CREATE INDEX idx_services_category ON services(category);
    CREATE INDEX idx_services_source ON services(source);
    CREATE INDEX idx_services_health ON services(health_status);
    CREATE UNIQUE INDEX idx_services_url_protocol ON services(url, protocol);
    COMMIT;
  `)
  db.pragma('foreign_keys = ON')
  db.pragma('foreign_key_check')
  console.log('[db] Migration complete')
}

// Migration: add classification columns for template/demo detection
for (const col of ['is_template', 'is_demo', 'verified']) {
  try {
    db.exec(`ALTER TABLE services ADD COLUMN ${col} INTEGER DEFAULT 0`)
    console.log(`[db] Added column: ${col}`)
  } catch {
    // Column already exists — expected after first run
  }
}

// Migration: add contact_email for self-registered services
try {
  db.exec('ALTER TABLE services ADD COLUMN contact_email TEXT')
  console.log('[db] Added column: contact_email')
} catch {
  // Column already exists
}

// Migration: add status column for pending approval flow
try {
  db.exec("ALTER TABLE services ADD COLUMN status TEXT DEFAULT 'active'")
  console.log('[db] Added column: status')
} catch {
  // Column already exists
}

// Migration: rename category crypto/bitcoin → bitcoin
try {
  const result = db.prepare("UPDATE services SET category = 'bitcoin' WHERE category = 'crypto/bitcoin'").run()
  if (result.changes > 0) {
    console.log(`[db] Migrated ${result.changes} services from crypto/bitcoin to bitcoin`)
  }
} catch (err) {
  console.warn(`[db] Category migration note: ${err.message}`)
}

// Migration: backfill payment_asset and payment_network based on source/protocol.
//
// This used to run as 14 whole-table UPDATEs on every boot, before listen: 350s on the
// production volume on 2026-12-01, and it reported "Backfilled ... for 195680 services" every
// time. The rows were not new: Bazaar's x402 v2 items name the network in CAIP-2 form
// ('eip155:8453'), mapNetworkToPaymentNetwork passed that through, every Bazaar poll wrote it
// back, and every boot normalized it to 'Base' again. The mapping now handles CAIP-2 ids
// (src/aggregators/bazaar-utils.js), so the backfill runs once per PAYMENT_BACKFILL_VERSION,
// after listen, in rowid chunks (scheduler.js), and records completion in sync_state.
export const PAYMENT_BACKFILL_VERSION = '2'
const PAYMENT_BACKFILL_KEY = 'payment_backfill_version'

const LIGHTNING_SOURCE = "(source = 'satring' OR source LIKE '%l402apps%')"
const CAIP2_NETWORKS = {
  'eip155:8453': 'Base',
  'eip155:1': 'Ethereum',
  'eip155:42161': 'Arbitrum',
  'eip155:10': 'Optimism',
  'eip155:137': 'Polygon',
  'eip155:84532': 'Base Sepolia',
}
const caip2Cases = Object.entries(CAIP2_NETWORKS)
  .map(([id, name]) => `WHEN payment_network = '${id}' THEN '${name}'`).join('\n      ')
const caip2List = Object.keys(CAIP2_NETWORKS).map(id => `'${id}'`).join(', ')

// Same effect as the old statement list, applied to one rowid range per statement:
//   bazaar: NULL asset -> USDC, NULL network -> Base
//   satring / l402apps: NULL asset -> BTC, NULL network -> Lightning
//   'BTC/Lightning' -> BTC, 'lightning' -> Lightning, CAIP-2 network ids -> friendly names
const PAYMENT_BACKFILL_SQL = `
  UPDATE services NOT INDEXED SET
    payment_asset = CASE
      WHEN payment_asset IS NULL AND source = 'bazaar' THEN 'USDC'
      WHEN payment_asset IS NULL AND ${LIGHTNING_SOURCE} THEN 'BTC'
      WHEN payment_asset = 'BTC/Lightning' THEN 'BTC'
      ELSE payment_asset END,
    payment_network = CASE
      WHEN payment_network IS NULL AND source = 'bazaar' THEN 'Base'
      WHEN payment_network IS NULL AND ${LIGHTNING_SOURCE} THEN 'Lightning'
      WHEN payment_network = 'lightning' THEN 'Lightning'
      ${caip2Cases}
      ELSE payment_network END
  WHERE rowid > @from AND rowid <= @to AND (
    ((payment_asset IS NULL OR payment_network IS NULL) AND (source = 'bazaar' OR ${LIGHTNING_SOURCE}))
    OR payment_asset = 'BTC/Lightning'
    OR payment_network = 'lightning'
    OR payment_network IN (${caip2List})
  )`

/** True when this database has not yet completed the current payment backfill (a PK lookup). */
export function paymentBackfillNeeded(database = db) {
  const row = database.prepare('SELECT value FROM sync_state WHERE key = ?').get(PAYMENT_BACKFILL_KEY)
  return row?.value !== PAYMENT_BACKFILL_VERSION
}

/**
 * Run the payment backfill in rowid ranges of chunkRows, giving the event loop a turn between
 * ranges, then record completion. Skips immediately when already done for this version.
 * @returns {Promise<{ skipped: boolean, changed: number }>}
 */
export async function runPaymentBackfill(database = db, { chunkRows = 5000, pause = () => new Promise(r => setImmediate(r)) } = {}) {
  if (!paymentBackfillNeeded(database)) return { skipped: true, changed: 0 }
  const update = database.prepare(PAYMENT_BACKFILL_SQL)
  const { lo, hi } = database.prepare('SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM services').get()
  let changed = 0
  for (let from = (lo ?? 1) - 1; hi != null && from < hi; from += chunkRows) {
    changed += update.run({ from, to: from + chunkRows }).changes
    await pause()
  }
  database.prepare(`
    INSERT INTO sync_state (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(PAYMENT_BACKFILL_KEY, PAYMENT_BACKFILL_VERSION)
  console.log(`[db] Payment backfill v${PAYMENT_BACKFILL_VERSION} complete: normalized payment_asset/payment_network on ${changed} services`)
  return { skipped: false, changed }
}

// Migration: add http_method for POST-gated L402 endpoints
try {
  db.exec("ALTER TABLE services ADD COLUMN http_method TEXT DEFAULT 'GET'")
  console.log('[db] Added column: http_method')
} catch {
  // Column already exists
}

// Migration: add probe_body for endpoints that need specific POST body to trigger L402
try {
  db.exec('ALTER TABLE services ADD COLUMN probe_body TEXT')
  console.log('[db] Added column: probe_body')
} catch {
  // Column already exists
}

// Migration: add reliability_score (computed, 0-100)
try {
  db.exec('ALTER TABLE services ADD COLUMN reliability_score REAL')
  console.log('[db] Added column: reliability_score')
} catch {
  // Column already exists
}

// Migration: x402 payment validation columns
for (const col of ['x402_payment_valid', 'x402_facilitator_reachable', 'x402_asset_known']) {
  try {
    db.exec(`ALTER TABLE services ADD COLUMN ${col} INTEGER`)
    console.log(`[db] Added column: ${col}`)
  } catch {
    // Column already exists
  }
}

// Migration: bLIP-0026 + L402 v2 metadata + content domain columns (nullable)
for (const col of ['l402_version', 'agent_spec_url', 'capabilities',
                   'token_format', 'invoice_type', 'pricing_model', 'content_domain']) {
  try {
    db.exec(`ALTER TABLE services ADD COLUMN ${col} TEXT`)
    console.log(`[db] Added column: ${col}`)
  } catch {
    // column already exists — safe to ignore
  }
}

// Migration: remove l402apps homepage listings (not actual L402 endpoints)
const homepageUrls = [
  'https://getalby.com/',
  'https://www.amboss.tech/',
  'https://ganamos.earth/',
  'https://ordinalsbot.com/',
  'https://satring.com/',
  'https://community.sphinx.chat/bounties',
  'https://voltage.cloud/',
  'https://moneydevkit.com/',
  'https://sphinx.chat/',
  'https://www.l402apps.com/lottery',
]
try {
  const deleteHomepageChecks = db.prepare('DELETE FROM health_checks WHERE service_id IN (SELECT id FROM services WHERE url = ?)')
  const deleteHomepage = db.prepare('DELETE FROM services WHERE url = ?')
  let removed = 0
  for (const url of homepageUrls) {
    deleteHomepageChecks.run(url)
    const result = deleteHomepage.run(url)
    removed += result.changes
  }
  if (removed > 0) {
    console.log(`[db] Removed ${removed} homepage listings from l402apps`)
  }
} catch (err) {
  console.warn(`[db] Homepage cleanup note: ${err.message}`)
}

// Migration: expand health_checks status CHECK constraint to cover all HEALTH_CHECK_STATUSES

/**
 * Rebuild health_checks if its status CHECK constraint is missing any allowed value.
 *
 * Detection reads the stored CREATE TABLE text rather than probing with an INSERT: a probe
 * insert always fails under `foreign_keys = ON` (the fake service_id has no parent row), which
 * made this migration re-run on every boot and rewrite the whole table each time.
 *
 * The rebuild runs in one transaction and drops any leftover health_checks_new first, so a run
 * killed part-way (SQLITE_FULL, restart) cannot wedge every later boot.
 *
 * @returns {boolean} true if the table was rebuilt, false if it was already current.
 */
export function migrateHealthChecksStatusConstraint(database = db) {
  const table = database.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'health_checks'"
  ).get()
  if (!table) return false

  const missing = HEALTH_CHECK_STATUSES.filter(s => !table.sql.includes(`'${s}'`))
  if (missing.length === 0) return false

  console.log(`[db] Migrating health_checks status CHECK constraint (missing: ${missing.join(', ')})...`)
  const rebuild = database.transaction(() => {
    database.exec('DROP TABLE IF EXISTS health_checks_new')
    database.exec(`
      CREATE TABLE health_checks_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        service_id TEXT NOT NULL REFERENCES services(id),
        checked_at TEXT NOT NULL DEFAULT (datetime('now')),
        status TEXT NOT NULL CHECK(status IN (${HEALTH_CHECK_STATUSES_SQL})),
        response_time_ms INTEGER,
        http_status INTEGER,
        error_message TEXT
      );
      INSERT INTO health_checks_new SELECT * FROM health_checks;
      DROP TABLE health_checks;
      ALTER TABLE health_checks_new RENAME TO health_checks;
      CREATE INDEX IF NOT EXISTS idx_health_checks_service ON health_checks(service_id, checked_at);
      CREATE INDEX IF NOT EXISTS idx_health_checks_checked_at ON health_checks(checked_at);
    `)
  })
  rebuild()
  console.log('[db] health_checks CHECK constraint updated')
  return true
}

try {
  migrateHealthChecksStatusConstraint(db)
  db.exec('CREATE INDEX IF NOT EXISTS idx_health_checks_checked_at ON health_checks(checked_at)')
} catch (err) {
  console.warn(`[db] health_checks migration note: ${err.message}`)
}

// Migration: add domain_verified flag (protects provider edits from poller overwrite)
try {
  db.exec('ALTER TABLE services ADD COLUMN domain_verified INTEGER DEFAULT 0')
  console.log('[db] Added column: domain_verified')
} catch {
  // Column already exists
}

// Migration: add approval_reason for tracking how services were approved
try {
  db.exec('ALTER TABLE services ADD COLUMN approval_reason TEXT')
  console.log('[db] Added column: approval_reason')
} catch {
  // Column already exists
}

// Migration: add provider_deleted flag (soft delete by domain-verified owner)
try {
  db.exec('ALTER TABLE services ADD COLUMN provider_deleted INTEGER DEFAULT 0')
  console.log('[db] Added column: provider_deleted')
} catch {
  // Column already exists
}

// Migration: add deleted_at timestamp for soft-deleted services
try {
  db.exec('ALTER TABLE services ADD COLUMN deleted_at TEXT')
  console.log('[db] Added column: deleted_at')
} catch {
  // Column already exists
}

// Migration: add hostname column for exact-match queries (replaces LIKE on url)
try {
  db.exec('ALTER TABLE services ADD COLUMN hostname TEXT')
  console.log('[db] Added column: hostname')
} catch {
  // Column already exists
}

// Backfill: extract hostname from url for all rows where hostname is NULL
try {
  const hostnameRows = db.prepare('SELECT id, url FROM services WHERE hostname IS NULL').all()
  if (hostnameRows.length > 0) {
    const hostnameUpdate = db.prepare('UPDATE services SET hostname = ? WHERE id = ?')
    const backfillHostnames = db.transaction(() => {
      let count = 0
      for (const row of hostnameRows) {
        try {
          const hostname = new URL(row.url).hostname.toLowerCase()
          hostnameUpdate.run(hostname, row.id)
          count++
        } catch {
          // Malformed URL — skip, hostname stays NULL
        }
      }
      return count
    })
    const filled = backfillHostnames()
    if (filled > 0) {
      console.log(`[db] Backfilled hostname for ${filled} services`)
    }
  }
} catch (err) {
  console.warn(`[db] Hostname backfill note: ${err.message}`)
}

// Index: create index on hostname for fast exact-match lookups
try {
  db.exec('CREATE INDEX IF NOT EXISTS idx_services_hostname ON services(hostname)')
} catch (err) {
  console.warn(`[db] Hostname index note: ${err.message}`)
}

// l402_compliant is derived from l402_format (1 = binary v2_tlv/v1_binary, 0 = legacy/non-binary
// v0_text/json/unknown, NULL = non-L402 or unprobed). Format-only metadata does not degrade
// health_status (per BLIP-0026); payment-hash mismatches degrade health_status + l402_degrade_reason.
// Migration: L402 spec compliance columns
try {
  db.exec('ALTER TABLE services ADD COLUMN l402_compliant INTEGER')
  console.log('[db] Added column: l402_compliant')
} catch {
  // Column already exists
}
try {
  db.exec('ALTER TABLE services ADD COLUMN l402_degrade_reason TEXT')
  console.log('[db] Added column: l402_degrade_reason')
} catch {
  // Column already exists
}

// Migration: l402_format column (format metadata, replaces compliance pass/fail)
try {
  db.exec('ALTER TABLE services ADD COLUMN l402_format TEXT')
  console.log('[db] Added column: l402_format')
} catch {
  // Column already exists
}

// Backfill l402_format from l402_compliant + l402_degrade_reason
try {
  const backfillResult = db.prepare(`
    UPDATE services SET l402_format = CASE
      WHEN l402_compliant = 1 THEN 'v2_tlv'
      WHEN l402_degrade_reason LIKE '%JSON%' OR l402_degrade_reason LIKE '%json%' THEN 'json'
      WHEN l402_degrade_reason LIKE '%v0 text%' OR l402_degrade_reason LIKE '%libmacaroons%' THEN 'v0_text'
      WHEN l402_degrade_reason LIKE '%unrecognized%' THEN 'unknown'
      WHEN l402_compliant = 0 THEN 'unknown'
      ELSE NULL
    END
    WHERE protocol = 'L402' AND l402_format IS NULL AND l402_compliant IS NOT NULL
  `).run()
  if (backfillResult.changes > 0) {
    console.log(`[db] Backfilled l402_format for ${backfillResult.changes} services`)
  }
} catch (e) {
  console.warn('[db] l402_format backfill skipped:', e.message)
}

export const BACKFILL_L402_COMPLIANT_SQL = `
  UPDATE services SET l402_compliant = CASE
    WHEN l402_format IN ('v2_tlv', 'v1_binary') THEN 1
    WHEN l402_format IN ('v0_text', 'json', 'unknown') THEN 0
  END
  WHERE protocol = 'L402'
    AND l402_format IN ('v2_tlv', 'v1_binary', 'v0_text', 'json', 'unknown')
    AND l402_compliant IS NULL
`

/**
 * Idempotent, indexed startup backfill deriving l402_compliant from l402_format for L402 rows.
 * Uses idx_services_protocol and performs zero writes once rows are populated.
 */
export function backfillL402Compliant(database = db) {
  const result = database.prepare(BACKFILL_L402_COMPLIANT_SQL).run()
  if (result.changes > 0) {
    console.log(`[db] Backfilled l402_compliant for ${result.changes} L402 services`)
  }
  return result
}

try {
  backfillL402Compliant(db)
} catch (e) {
  console.warn('[db] l402_compliant backfill skipped:', e.message)
}

// Migration: consecutive latency spike counter (buffer before degrading on slow 402s)
try {
  db.exec('ALTER TABLE services ADD COLUMN consecutive_latency_spikes INTEGER DEFAULT 0')
  console.log('[db] Added column: consecutive_latency_spikes')
} catch (e) {
  if (!e.message.includes('duplicate column')) throw e
}

// Migration: lnget interop flag
try {
  db.exec('ALTER TABLE services ADD COLUMN lnget_compatible INTEGER')
  console.log('[db] Added lnget_compatible column')
  // Backfill from l402_format
  db.exec(`
    UPDATE services SET lnget_compatible = CASE
      WHEN protocol != 'L402' THEN NULL
      WHEN l402_format = 'v2_tlv' THEN 1
      WHEN l402_format IS NOT NULL THEN 0
      ELSE NULL
    END
  `)
  console.log('[db] Backfilled lnget_compatible from l402_format')
} catch (e) {
  if (!e.message.includes('duplicate column')) throw e
}

// Migration: expand protocol CHECK constraint to include 'MPP'
try {
  const needsMppMigration = (() => {
    try {
      db.exec("INSERT INTO services (id, name, url, protocol, source) VALUES ('__mpp_test__', 'test', 'https://test.mpp', 'MPP', 'test')")
      db.exec("DELETE FROM services WHERE id = '__mpp_test__'")
      return false
    } catch {
      return true
    }
  })()

  if (needsMppMigration) {
    console.log('[db] Migrating: expanding protocol CHECK to include MPP...')
    const currentSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='services'").get()
    const newSchema = currentSchema.sql.replace(
      /CHECK\(protocol IN \('L402', 'x402', 'both'\)\)/,
      "CHECK(protocol IN ('L402', 'x402', 'both', 'MPP'))"
    )
    // Handle both quoted and unquoted table names in schema SQL
    const tempSchema = newSchema.replace(/CREATE TABLE (?:"services"|services)/i, 'CREATE TABLE services_mpp')
    db.pragma('foreign_keys = OFF')
    db.exec(`
      BEGIN IMMEDIATE;
      ${tempSchema};
      INSERT INTO services_mpp SELECT * FROM services;
      DROP TABLE services;
      ALTER TABLE services_mpp RENAME TO services;
      CREATE INDEX IF NOT EXISTS idx_services_protocol ON services(protocol);
      CREATE INDEX IF NOT EXISTS idx_services_category ON services(category);
      CREATE INDEX IF NOT EXISTS idx_services_source ON services(source);
      CREATE INDEX IF NOT EXISTS idx_services_health ON services(health_status);
      CREATE INDEX IF NOT EXISTS idx_services_hostname ON services(hostname);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_services_url_protocol ON services(url, protocol);
      COMMIT;
    `)
    db.pragma('foreign_keys = ON')
    db.pragma('foreign_key_check')
    console.log('[db] Protocol CHECK constraint updated to include MPP')
  }
} catch (err) {
  console.warn(`[db] Protocol migration note: ${err.message}`)
}

// Migration: add probe_status column for unprobeable gateway services (#236)
try {
  db.exec("ALTER TABLE services ADD COLUMN probe_status TEXT DEFAULT 'probeable' CHECK(probe_status IN ('probeable', 'unprobeable'))")
  console.log('[db] Added column: probe_status')
} catch {
  // Column already exists
}

// Index for purgeSoftDeleted(): its "provider_deleted = 1 AND deleted_at < ?" lookup was a full
// scan of services (287s before listen on the 2026-12-01 boot). Partial, so it holds only the
// soft-deleted rows and costs nothing on writes to live rows. Building it reads the table once,
// on the first boot after deploy. Created after the table-rebuild migrations above, which
// would drop it.
try {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_soft_deleted'").get()
  if (!exists) {
    const started = Date.now()
    db.exec('CREATE INDEX IF NOT EXISTS idx_services_soft_deleted ON services(deleted_at) WHERE provider_deleted = 1')
    console.log(`[db] Created index idx_services_soft_deleted in ${Date.now() - started}ms`)
  }
} catch (err) {
  console.warn(`[db] Soft-delete index note: ${err.message}`)
}

// Partial index for loadFeatured() unfeature UPDATE ("featured = 1 AND url NOT IN (...)").
// Holds only the ~10 featured rows, so writes to normal rows pay nothing and loadFeatured()
// runs in <1ms instead of scanning the full services table. Built once pre-listen under
// healthcheckTimeout so it never takes an exclusive write lock during live traffic.
try {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_featured'").get()
  if (!exists) {
    const started = Date.now()
    db.exec('CREATE INDEX IF NOT EXISTS idx_services_featured ON services(featured) WHERE featured = 1')
    console.log(`[db] Created index idx_services_featured in ${Date.now() - started}ms`)
  }
} catch (err) {
  console.warn(`[db] Featured index note: ${err.message}`)
}

// Partial index for syncCuratedManifests() listCuratedTaggedServices ("source_id GLOB 'curated/*'").
// Holds only the ~192 curated rows, avoiding a full-table scan post-listen during boot.listings.
// Built once pre-listen under healthcheckTimeout after table-rebuild migrations.
try {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_curated_source_id'").get()
  if (!exists) {
    const started = Date.now()
    db.exec("CREATE INDEX IF NOT EXISTS idx_services_curated_source_id ON services(source_id) WHERE source_id GLOB 'curated/*'")
    console.log(`[db] Created index idx_services_curated_source_id in ${Date.now() - started}ms`)
  }
} catch (err) {
  console.warn(`[db] Curated source_id index note: ${err.message}`)
}

// Partial indexes matching ACTIVE in src/services/visibility.js literally, so
// GET /api/v1/services?protocol=... and keyset ?cursor= queries use indexed scans
// over only active rows (skipping ~345k retired rows) with zero temp B-tree sorts.
try {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_active_protocol_id'").get()
  if (!exists) {
    const started = Date.now()
    db.exec("CREATE INDEX IF NOT EXISTS idx_services_active_protocol_id ON services(protocol, id) WHERE (status = 'active' OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL)")
    console.log(`[db] Created index idx_services_active_protocol_id in ${Date.now() - started}ms`)
  }
} catch (err) {
  console.warn(`[db] Active protocol+id index note: ${err.message}`)
}

try {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_active_id'").get()
  if (!exists) {
    const started = Date.now()
    db.exec("CREATE INDEX IF NOT EXISTS idx_services_active_id ON services(id) WHERE (status = 'active' OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL)")
    console.log(`[db] Created index idx_services_active_id in ${Date.now() - started}ms`)
  }
} catch (err) {
  console.warn(`[db] Active id index note: ${err.message}`)
}

// Partial composite index for POST /api/v1/register hourly per-host rate-limit counting
// (source = 'self-registered' AND hostname = @host AND registered_at > datetime('now', '-1 hour')).
// Strictly partial so aggregator rows pay zero write overhead.
try {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_selfreg_host_registered_at'").get()
  if (!exists) {
    const started = Date.now()
    db.exec("CREATE INDEX IF NOT EXISTS idx_services_selfreg_host_registered_at ON services(hostname, registered_at) WHERE source = 'self-registered'")
    console.log(`[db] Created index idx_services_selfreg_host_registered_at in ${Date.now() - started}ms`)
  }
} catch (err) {
  console.warn(`[db] Self-registered rate-limit index note: ${err.message}`)
}

// Deferred post-listen freelist draining runs via runDeferredBootTasks() in src/scheduler.js.

// ─── FTS5 Full-Text Search Index (DISABLED — corrupt vtab recovery) ────────
// Dropped during the 2026-04-15 outage and never rebuilt: no code path queries FTS5,
// keyword matching runs through LIKE in src/queries/services.js. This stays as a guard
// against a database that still carries the old objects.
//
// It used to log unconditionally, so `[db] Dropped FTS5 index and triggers` appeared on
// every boot long after there was anything left to drop — which read like a recurring
// fault during the 2026-07-25 search investigation. Log only when it actually removes
// something.
try {
  const ftsObjects = db.prepare(
    "SELECT COUNT(*) AS c FROM sqlite_master WHERE name IN ('services_fts', 'services_fts_insert', 'services_fts_update', 'services_fts_delete')"
  ).get().c
  if (ftsObjects > 0) {
    db.exec('DROP TRIGGER IF EXISTS services_fts_insert')
    db.exec('DROP TRIGGER IF EXISTS services_fts_update')
    db.exec('DROP TRIGGER IF EXISTS services_fts_delete')
    db.exec('DROP TABLE IF EXISTS services_fts')
    console.log(`[db] Dropped ${ftsObjects} leftover FTS5 object(s) (recovery mode)`)
  }
} catch (err) {
  console.warn(`[db] FTS5 cleanup note: ${err.message}`)
}

// ─── Service Embeddings (semantic search foundation, #136) ───────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS service_embeddings (
    service_id TEXT PRIMARY KEY
      REFERENCES services(id) ON DELETE NO ACTION,
    embedding BLOB NOT NULL,
    model TEXT NOT NULL,
    -- embedded_at is epoch SECONDS (INTEGER), NOT ISO datetime TEXT.
    -- Intentional break from the services-table TEXT convention: enables
    -- fast range comparisons and compact storage for hot-path ranking queries.
    embedded_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_service_embeddings_embedded_at
    ON service_embeddings(embedded_at);
`)

// ─── Vector KNN index ────────────────────────────────────────────────────────
// vec_service_embeddings is the only vector store and the index the search path queries.
// service_embeddings (float32 BLOB copies) is no longer written as of 2026-10-27; the table
// stays so old handles and the purge path keep working, and it is emptied out of band.
//
// Until 2026-07-25 this table was created only inside test/queries-hybrid.test.js.
// Production never had it, so every semantic search threw `no such table`, the bare
// catch in queries/services.js relabelled that as `vec-deadline`, and 100% of q=
// searches silently fell back to LIKE-only. The tests passed because the fixture
// built the table the application never did.
//
// Two things are deliberately NOT done here, per the 2026-04-15 FTS5 outage:
//   * no triggers on services or service_embeddings, and
//   * no backfill at startup.
// That outage came from a startup backfill interleaving with concurrent poller
// writes through sync triggers, which corrupted the FTS5 shadow tables. vec0 has
// shadow tables too, so the same shape is off-limits. Creating the virtual table
// is DDL only — it moves no rows — and the index is kept current by explicit calls
// from the single embedding write path. Existing rows are loaded once, out of band,
// by scripts/backfill-vec-index.mjs.

export const VEC_DIMENSIONS = 1536

export function ensureVecIndex(database = db) {
  if (!SQLITE_VEC_AVAILABLE) return false
  try {
    database.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS vec_service_embeddings USING vec0(service_id text primary key, embedding float[${VEC_DIMENSIONS}])`
    )
    return true
  } catch (err) {
    console.warn(`[db] vec index unavailable: ${err.message}`)
    return false
  }
}

// vec0 rejects INSERT OR REPLACE with a UNIQUE constraint error, so the upsert is
// delete-then-insert inside a transaction.
export function syncVecEmbedding(serviceId, blob, database = db) {
  if (!SQLITE_VEC_AVAILABLE) return false
  try {
    const del = database.prepare('DELETE FROM vec_service_embeddings WHERE service_id = ?')
    const ins = database.prepare('INSERT INTO vec_service_embeddings(service_id, embedding) VALUES (?, ?)')
    let rowid = 0
    database.transaction(() => {
      del.run(serviceId)
      rowid = Number(ins.run(serviceId, blob).lastInsertRowid)
    })()
    if (!database.inTransaction) {
      notifyVecWorkerUpsert(database, serviceId, blob, rowid)
    }
    return true
  } catch (err) {
    console.warn(`[db] syncVecEmbedding failed for ${serviceId}: ${err.message}`)
    return false
  }
}

export function deleteVecEmbedding(serviceId, database = db, { notifyWorker = true } = {}) {
  if (!SQLITE_VEC_AVAILABLE) return false
  try {
    database.prepare('DELETE FROM vec_service_embeddings WHERE service_id = ?').run(serviceId)
    if (notifyWorker && !database.inTransaction) {
      notifyVecWorkerDelete(database, serviceId)
    }
    return true
  } catch (err) {
    console.warn(`[db] deleteVecEmbedding failed for ${serviceId}: ${err.message}`)
    return false
  }
}

/**
 * Whether this specific handle has the vec index. SQLITE_VEC_AVAILABLE only says the
 * extension loaded — an injected database (tests, scripts) can lack the table, and an
 * unguarded DELETE against it would roll back the transaction it sits in.
 */
export function hasVecIndex(database = db) {
  if (!SQLITE_VEC_AVAILABLE) return false
  try {
    return database.prepare(
      "SELECT COUNT(*) AS c FROM sqlite_master WHERE name = 'vec_service_embeddings'"
    ).get().c > 0
  } catch {
    return false
  }
}

/** Row counts for the embedding store and its index. Used by /health and the backfill. */
export function getVecIndexStats(database = db) {
  const stats = { available: SQLITE_VEC_AVAILABLE, embeddings: 0, indexed: 0 }
  try {
    // One store since 2026-10-27: service_embeddings is no longer written, so both counters
    // come from the vec index. embeddings is kept for /health readers that compare the two.
    // Count via sqlite-vec's compact rowids shadow table (covering PK index) instead of scanning
    // the full vec0 virtual table, which reads gigabytes of float32 chunks (~5s synchronous block).
    if (hasVecIndex(database)) {
      const hasRowids = database.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vec_service_embeddings_rowids'"
      ).get()
      stats.indexed = database.prepare(
        hasRowids
          ? 'SELECT COUNT(*) AS c FROM vec_service_embeddings_rowids'
          : 'SELECT COUNT(*) AS c FROM vec_service_embeddings'
      ).get().c
      stats.embeddings = stats.indexed
    }
  } catch (err) {
    console.warn(`[db] getVecIndexStats failed: ${err.message}`)
  }
  return stats
}

ensureVecIndex()

// ─── Daily Snapshots ────────────────────────────────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS daily_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    snapshot_date TEXT NOT NULL UNIQUE,
    total_endpoints INTEGER,
    verified_endpoints INTEGER,
    total_providers INTEGER,
    verified_providers INTEGER,
    healthy_endpoints INTEGER,
    degraded_endpoints INTEGER,
    down_endpoints INTEGER,
    l402_endpoints INTEGER,
    l402_verified INTEGER,
    l402_healthy INTEGER,
    l402_providers INTEGER,
    x402_endpoints INTEGER,
    x402_verified INTEGER,
    x402_healthy INTEGER,
    x402_providers INTEGER,
    mpp_endpoints INTEGER,
    mpp_verified INTEGER,
    mpp_healthy INTEGER,
    mpp_providers INTEGER,
    avg_reliability_score REAL,
    median_latency_ms INTEGER,
    p90_latency_ms INTEGER,
    categories_json TEXT,
    top_providers_json TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_daily_snapshots_date ON daily_snapshots(snapshot_date);
`)

// ─── Domain Claims ──────────────────────────────────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS domain_claims (
    id TEXT PRIMARY KEY,
    domain TEXT NOT NULL UNIQUE,
    verification_token TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK(status IN ('pending', 'verified', 'expired')),
    claimed_at TEXT NOT NULL DEFAULT (datetime('now')),
    verified_at TEXT,
    expires_at TEXT NOT NULL,
    last_check_at TEXT,
    contact_email TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_domain_claims_domain ON domain_claims(domain);
  CREATE INDEX IF NOT EXISTS idx_domain_claims_status ON domain_claims(status);
`)

// Migration: expand domain_claims status CHECK to include 'revoked'
try {
  const needsMigration = (() => {
    try {
      db.exec("INSERT INTO domain_claims (id, domain, verification_token, status, expires_at) VALUES ('__dc_test__', '__dc_test__', 'x', 'revoked', datetime('now'))")
      db.exec("DELETE FROM domain_claims WHERE id = '__dc_test__'")
      return false
    } catch {
      return true
    }
  })()

  if (needsMigration) {
    console.log('[db] Migrating domain_claims: expanding status CHECK to include revoked...')
    db.exec(`
      CREATE TABLE domain_claims_new (
        id TEXT PRIMARY KEY,
        domain TEXT NOT NULL UNIQUE,
        verification_token TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending', 'verified', 'expired', 'revoked')),
        claimed_at TEXT NOT NULL DEFAULT (datetime('now')),
        verified_at TEXT,
        expires_at TEXT NOT NULL,
        last_check_at TEXT,
        contact_email TEXT
      );
      INSERT INTO domain_claims_new SELECT * FROM domain_claims;
      DROP TABLE domain_claims;
      ALTER TABLE domain_claims_new RENAME TO domain_claims;
      CREATE UNIQUE INDEX idx_domain_claims_domain ON domain_claims(domain);
      CREATE INDEX idx_domain_claims_status ON domain_claims(status);
    `)
    console.log('[db] domain_claims CHECK constraint updated')
  }
} catch (err) {
  console.warn(`[db] domain_claims migration note: ${err.message}`)
}

// Migration: add token_hashed column to domain_claims (new rows default to 1)
try {
  db.exec('ALTER TABLE domain_claims ADD COLUMN token_hashed INTEGER NOT NULL DEFAULT 1')
  // Existing rows get DEFAULT 1, but pre-migration rows actually have raw tokens.
  // Set all existing rows to 0 so the hash migration picks them up.
  db.exec('UPDATE domain_claims SET token_hashed = 0')
  console.log('[db] Added column: domain_claims.token_hashed')
} catch {
  // Column already exists — expected on subsequent boots
}

/**
 * Migrate unhashed verification tokens to SHA-256 hashes.
 * Idempotent: only processes rows where token_hashed = 0.
 * Each row is updated atomically (hash + flag in one statement).
 */
export function migrateTokenHashes() {
  const rows = db.prepare('SELECT id, verification_token FROM domain_claims WHERE token_hashed = 0').all()
  if (rows.length === 0) return

  const update = db.prepare('UPDATE domain_claims SET verification_token = ?, token_hashed = 1 WHERE id = ?')
  const migrate = db.transaction(() => {
    for (const row of rows) {
      const hashed = createHash('sha256').update(row.verification_token).digest('hex')
      update.run(hashed, row.id)
    }
  })
  migrate()
  console.log(`[db] Migrated ${rows.length} domain_claims token(s) to SHA-256 hashes`)
}

// Run migration on boot
migrateTokenHashes()

// Migration: add rotation columns to domain_claims for self-serve token rotation
for (const col of ['rotation_token TEXT', 'rotation_expires_at TEXT']) {
  try {
    db.exec(`ALTER TABLE domain_claims ADD COLUMN ${col}`)
    console.log(`[db] Added column: domain_claims.${col.split(' ')[0]}`)
  } catch {
    // Column already exists
  }
}

export const SYNC_VERIFIED_DOMAIN_SQL = Object.freeze({
  verifiedDomains: "SELECT domain FROM domain_claims WHERE status = 'verified' ORDER BY domain ASC",
  domainRowidChunk: 'SELECT rowid FROM services WHERE hostname = ? AND rowid > ? ORDER BY rowid ASC LIMIT ?',
  flagByRowid: `
    UPDATE services
    SET domain_verified = 1, updated_at = datetime('now')
    WHERE rowid = ?
      AND (domain_verified = 0 OR domain_verified IS NULL)
      AND (status = 'active' OR status IS NULL)
      AND (provider_deleted = 0 OR provider_deleted IS NULL)
  `,
  // Unary + on health_status disqualifies low-selectivity idx_services_health while preserving
  // primary-key rowid seek semantics.
  restoreByRowid: `
    UPDATE services
    SET status = 'active',
        domain_verified = 1,
        retired_batch = NULL,
        retired_at = NULL,
        upstream_missing_since = NULL,
        updated_at = datetime('now')
    WHERE rowid = ?
      AND status = 'retired'
      AND retired_batch LIKE 'auto-pass-%'
      AND +health_status = 'healthy'
      AND (provider_deleted = 0 OR provider_deleted IS NULL)
  `,
})

function prepareVerifiedDomainSync(database) {
  const verifiedDomainsStmt = database.prepare(SYNC_VERIFIED_DOMAIN_SQL.verifiedDomains)
  const domainRowidChunkStmt = database.prepare(SYNC_VERIFIED_DOMAIN_SQL.domainRowidChunk)
  const flagByRowidStmt = database.prepare(SYNC_VERIFIED_DOMAIN_SQL.flagByRowid)
  const restoreByRowidStmt = database.prepare(SYNC_VERIFIED_DOMAIN_SQL.restoreByRowid)
  const applyChunk = database.transaction((rowids) => {
    let flagged = 0
    let restored = 0
    for (const rowid of rowids) {
      flagged += flagByRowidStmt.run(rowid).changes
      restored += restoreByRowidStmt.run(rowid).changes
    }
    return { flagged, restored }
  })
  return { verifiedDomainsStmt, domainRowidChunkStmt, applyChunk }
}

/**
 * Sync domain_verified=1 onto active services whose hostname has a verified claim,
 * and restore healthy verified rows that Bazaar presence churn auto-retired.
 * Iterates verified domains in bounded rowid chunks using COVERING INDEX idx_services_hostname
 * and INTEGER PRIMARY KEY (rowid=?) updates.
 */
export function syncVerifiedDomainFlags(database = db, { chunkRows = 500 } = {}) {
  if (!database?.open) return { flagged: 0, restored: 0 }
  const chunkSize = Number.isFinite(chunkRows) && chunkRows >= 1 ? Math.floor(chunkRows) : 500
  const { verifiedDomainsStmt, domainRowidChunkStmt, applyChunk } = prepareVerifiedDomainSync(database)
  const domains = verifiedDomainsStmt.pluck().all()
  let flagged = 0
  let restored = 0

  for (const domain of domains) {
    let lastRowid = 0
    while (true) {
      const rowids = domainRowidChunkStmt.pluck().all(domain, lastRowid, chunkSize)
      if (rowids.length > 0) {
        const res = applyChunk(rowids)
        flagged += res.flagged
        restored += res.restored
        lastRowid = rowids[rowids.length - 1]
      }
      if (rowids.length < chunkSize) break
    }
  }

  if (flagged > 0 || restored > 0) {
    console.log(`[db] Synced verified domain flags: flagged=${flagged}, restored_retired=${restored}`)
  }
  return { flagged, restored }
}

/**
 * Async yielding variant of syncVerifiedDomainFlags for deferred boot maintenance.
 * Yields via `pause()` after every rowid chunk and between verified domains whenever more work
 * remains, and exits cleanly without throwing if `shouldAbort()` trips or `database` closes.
 */
export async function syncVerifiedDomainFlagsAsync(
  database = db,
  {
    chunkRows = 500,
    pause = () => new Promise(r => setImmediate(r)),
    shouldAbort = null,
  } = {},
) {
  const stopped = () => Boolean(shouldAbort?.() || !database?.open)
  if (stopped()) return { flagged: 0, restored: 0 }

  const chunkSize = Number.isFinite(chunkRows) && chunkRows >= 1 ? Math.floor(chunkRows) : 500
  let flagged = 0
  let restored = 0

  try {
    const { verifiedDomainsStmt, domainRowidChunkStmt, applyChunk } = prepareVerifiedDomainSync(database)
    const domains = verifiedDomainsStmt.pluck().all()

    for (let di = 0; di < domains.length; di++) {
      if (stopped()) break
      const domain = domains[di]
      let lastRowid = 0

      while (true) {
        if (stopped()) break
        const rowids = domainRowidChunkStmt.pluck().all(domain, lastRowid, chunkSize)
        if (rowids.length > 0) {
          const res = applyChunk(rowids)
          flagged += res.flagged
          restored += res.restored
          lastRowid = rowids[rowids.length - 1]
        }

        const hasMoreChunksInDomain = rowids.length >= chunkSize
        const hasMoreDomains = di + 1 < domains.length
        if (hasMoreChunksInDomain) {
          await pause()
          if (stopped()) break
          continue
        }
        if (hasMoreDomains) {
          await pause()
          if (stopped()) break
        }
        break
      }
    }
  } catch (err) {
    if (!database?.open) return { flagged, restored }
    throw err
  }

  if (flagged > 0 || restored > 0) {
    console.log(`[db] Synced verified domain flags: flagged=${flagged}, restored_retired=${restored}`)
  }
  return { flagged, restored }
}

// ─── Bazaar Suppressed URLs ─────────────────────────────────────────────────
// Prevents the Bazaar poller from re-importing URLs that an admin deleted
// (dead/broken upstream rows) or a verified provider deleted. Cleared when a
// provider explicitly self-registers the URL via POST /api/v1/register.

db.exec(`
  CREATE TABLE IF NOT EXISTS bazaar_suppressed_urls (
    url TEXT PRIMARY KEY,
    reason TEXT NOT NULL DEFAULT 'admin-deleted',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`)

const suppressUrlStmt = db.prepare(`
  INSERT INTO bazaar_suppressed_urls (url, reason, created_at)
  VALUES (?, ?, datetime('now'))
  ON CONFLICT(url) DO UPDATE SET reason = excluded.reason, created_at = datetime('now')
`)
const unsuppressUrlStmt = db.prepare('DELETE FROM bazaar_suppressed_urls WHERE url = ?')
const isSuppressedUrlStmt = db.prepare('SELECT 1 FROM bazaar_suppressed_urls WHERE url = ?')

export function suppressBazaarUrl(rawUrl, reason = 'admin-deleted', database = db) {
  const normalized = normalizeUrl(rawUrl)
  if (!normalized) return false
  if (database === db) {
    suppressUrlStmt.run(normalized, reason)
  } else {
    database.prepare(`
      INSERT INTO bazaar_suppressed_urls (url, reason, created_at)
      VALUES (?, ?, datetime('now'))
      ON CONFLICT(url) DO UPDATE SET reason = excluded.reason, created_at = datetime('now')
    `).run(normalized, reason)
  }
  return true
}

export function unsuppressBazaarUrl(rawUrl, database = db) {
  const normalized = normalizeUrl(rawUrl)
  if (!normalized) return false
  const res = database === db
    ? unsuppressUrlStmt.run(normalized)
    : database.prepare('DELETE FROM bazaar_suppressed_urls WHERE url = ?').run(normalized)
  return res.changes > 0
}

export function isBazaarUrlSuppressed(rawUrl, database = db) {
  const normalized = normalizeUrl(rawUrl)
  if (!normalized) return false
  const row = database === db
    ? isSuppressedUrlStmt.get(normalized)
    : database.prepare('SELECT 1 FROM bazaar_suppressed_urls WHERE url = ?').get(normalized)
  return Boolean(row)
}

// ─── Protocol Changes (detected during health checks) ───────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS protocol_changes (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    hostname TEXT NOT NULL,
    service_id TEXT NOT NULL,
    registered_protocol TEXT NOT NULL,
    detected_protocol TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('addition', 'removal')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'dismissed')),
    detection_count INTEGER NOT NULL DEFAULT 1,
    first_detected_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_detected_at TEXT NOT NULL DEFAULT (datetime('now')),
    reviewed_at TEXT,
    created_service_id TEXT,
    contact_email TEXT,
    UNIQUE(url, detected_protocol, type)
  );
  CREATE INDEX IF NOT EXISTS idx_protocol_changes_status ON protocol_changes(status);
`)

// ─── Registration Attempts (failed probe logs) ─────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS registration_attempts (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    protocol TEXT NOT NULL,
    name TEXT,
    provider TEXT,
    contact_email TEXT,
    http_method TEXT,
    probe_body TEXT,
    attempted_at TEXT NOT NULL DEFAULT (datetime('now')),
    failure_reason TEXT NOT NULL,
    probe_http_status INTEGER,
    probe_error TEXT,
    suggested_protocol TEXT,
    ip_address TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_reg_attempts_date ON registration_attempts(attempted_at);
`)

/**
 * Idempotently scrub historical PII columns (`registration_attempts.ip_address`,
 * `registration_attempts.contact_email`, `protocol_changes.contact_email`) in
 * bounded rowid chunks. Skips gracefully on minimal test fixtures missing those
 * tables or columns.
 */
export function scrubHistoricalPii(database = db, { chunkRows = 5000 } = {}) {
  const result = { registrationAttemptsScrubbed: 0, protocolChangesScrubbed: 0 }
  if (!database?.open) return result
  const chunkSize = Number.isFinite(chunkRows) && chunkRows >= 1 ? Math.floor(chunkRows) : 5000

  try {
    const hasRegTable = Boolean(database.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'registration_attempts'"
    ).get())
    if (hasRegTable) {
      const regCols = new Set(database.prepare('PRAGMA table_info(registration_attempts)').all().map(c => c.name))
      const setParts = []
      const whereParts = []
      if (regCols.has('ip_address')) {
        setParts.push('ip_address = NULL')
        whereParts.push('ip_address IS NOT NULL')
      }
      if (regCols.has('contact_email')) {
        setParts.push('contact_email = NULL')
        whereParts.push('contact_email IS NOT NULL')
      }
      if (setParts.length > 0) {
        const whereSql = whereParts.join(' OR ')
        const hasPending = Boolean(database.prepare(
          `SELECT 1 FROM registration_attempts WHERE ${whereSql} LIMIT 1`
        ).get())
        if (hasPending) {
          const stmt = database.prepare(`
            UPDATE registration_attempts
            SET ${setParts.join(', ')}
            WHERE rowid IN (
              SELECT rowid FROM registration_attempts
              WHERE ${whereSql}
              LIMIT ?
            )
          `)
          while (database.open) {
            const changes = stmt.run(chunkSize).changes
            result.registrationAttemptsScrubbed += changes
            if (changes < chunkSize) break
          }
        }
      }
    }
  } catch (err) {
    if (database?.open) console.warn(`[db] registration_attempts PII scrub note: ${err.message}`)
  }

  try {
    const hasPcTable = Boolean(database.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'protocol_changes'"
    ).get())
    if (hasPcTable) {
      const pcCols = new Set(database.prepare('PRAGMA table_info(protocol_changes)').all().map(c => c.name))
      if (pcCols.has('contact_email')) {
        const hasPending = Boolean(database.prepare(
          'SELECT 1 FROM protocol_changes WHERE contact_email IS NOT NULL LIMIT 1'
        ).get())
        if (hasPending) {
          const stmt = database.prepare(`
            UPDATE protocol_changes
            SET contact_email = NULL
            WHERE rowid IN (
              SELECT rowid FROM protocol_changes
              WHERE contact_email IS NOT NULL
              LIMIT ?
            )
          `)
          while (database.open) {
            const changes = stmt.run(chunkSize).changes
            result.protocolChangesScrubbed += changes
            if (changes < chunkSize) break
          }
        }
      }
    }
  } catch (err) {
    if (database?.open) console.warn(`[db] protocol_changes PII scrub note: ${err.message}`)
  }

  if (result.registrationAttemptsScrubbed > 0 || result.protocolChangesScrubbed > 0) {
    console.log(
      `[db] Scrubbed historical PII: registration_attempts=${result.registrationAttemptsScrubbed}, protocol_changes=${result.protocolChangesScrubbed}`
    )
  }
  return result
}

scrubHistoricalPii(db)

// ─── Query Log ──────────────────────────────────────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS query_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL DEFAULT (datetime('now')),
    query_text TEXT,
    filters TEXT,
    result_count INTEGER,
    response_time_ms INTEGER,
    user_agent TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_query_log_timestamp ON query_log(timestamp);
`)
export function ensureRouterOutcomesSchema(database = db) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS router_outcomes (
      id INTEGER PRIMARY KEY,
      resolution_seq INTEGER,
      service_id TEXT,
      upstream TEXT,
      rail TEXT,
      network TEXT,
      route TEXT,
      delivered INTEGER NOT NULL CHECK(delivered IN (0, 1)),
      latency_ms INTEGER,
      settled_sats INTEGER,
      charged_usd REAL,
      loss_sats INTEGER NOT NULL DEFAULT 0,
      failure_reason TEXT,
      resolved_at TEXT,
      app_referer TEXT,
      app_title TEXT,
      synced_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_router_outcomes_service_id ON router_outcomes(service_id);
    CREATE INDEX IF NOT EXISTS idx_router_outcomes_resolved_at ON router_outcomes(resolved_at);
    CREATE INDEX IF NOT EXISTS idx_router_outcomes_resolution_seq ON router_outcomes(resolution_seq);
  `)
  const cols = new Set(database.prepare('PRAGMA table_info(router_outcomes)').all().map(c => c.name))
  if (!cols.has('app_referer')) {
    database.exec('ALTER TABLE router_outcomes ADD COLUMN app_referer TEXT')
  }
  if (!cols.has('app_title')) {
    database.exec('ALTER TABLE router_outcomes ADD COLUMN app_title TEXT')
  }
}

export function ensureGraphTablesSchema(database = db) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS endpoint_capabilities (
      service_id TEXT NOT NULL,
      capability_slug TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 1.0,
      source TEXT NOT NULL DEFAULT 'category',
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (service_id, capability_slug)
    );
    CREATE INDEX IF NOT EXISTS idx_endpoint_capabilities_slug ON endpoint_capabilities(capability_slug);

    CREATE TABLE IF NOT EXISTS fallback_edges (
      from_service_id TEXT NOT NULL,
      to_service_id TEXT NOT NULL,
      capability_slug TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 100,
      source TEXT NOT NULL DEFAULT 'derived',
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (from_service_id, to_service_id, capability_slug)
    );
    CREATE INDEX IF NOT EXISTS idx_fallback_edges_from_cap ON fallback_edges(from_service_id, capability_slug);

    CREATE TABLE IF NOT EXISTS graph_endpoint_scores (
      service_id TEXT PRIMARY KEY,
      authority_score REAL NOT NULL DEFAULT 0,
      host_fanout_score REAL NOT NULL DEFAULT 0,
      is_template_cluster INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    DROP INDEX IF EXISTS idx_graph_scores_cluster_auth;
  `)
}

export function ensureAggregatorHealthSchema(database = db) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS aggregator_health (
      source TEXT PRIMARY KEY,
      last_run_at TEXT,
      last_success_at TEXT,
      last_error TEXT,
      last_http_status INTEGER,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      backoff_until TEXT,
      last_api_count INTEGER,
      last_db_count INTEGER,
      last_drift_pct REAL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `)
}

export function ensureEndpointVerificationsSchema(database = db) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS endpoint_verifications (
      service_id TEXT PRIMARY KEY,
      checked_at TEXT NOT NULL,
      claims_json TEXT NOT NULL,
      checks_json TEXT NOT NULL,
      pass_score REAL NOT NULL,
      evidence_hash TEXT NOT NULL,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_endpoint_verifications_checked_at
      ON endpoint_verifications(checked_at);
  `)
}

export function ensureJanitorSchema(database = db) {
  const hasTable = Boolean(database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'janitor_proposals'"
  ).get())
  const cols = database.prepare('PRAGMA table_info(services)').all()
  const needsCol = cols.length > 0 && !cols.some(c => c.name === 'janitor_flagged_template')
  if (hasTable && !needsCol) return

  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS janitor_proposals (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        service_id TEXT NOT NULL,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        confidence REAL NOT NULL,
        reason TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        reviewed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_janitor_proposals_status_created
        ON janitor_proposals(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_janitor_proposals_service_id
        ON janitor_proposals(service_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_janitor_proposals_pending_dedup
        ON janitor_proposals(service_id, action) WHERE status = 'pending';
    `)
    if (needsCol) {
      database.exec('ALTER TABLE services ADD COLUMN janitor_flagged_template INTEGER DEFAULT 0')
    }
  })()
}

export function ensureCuratedColumnsSchema(database = db) {
  const cols = new Set(database.prepare('PRAGMA table_info(services)').all().map(c => c.name))
  if (cols.size === 0) return
  if (!cols.has('supply_tier')) {
    database.exec('ALTER TABLE services ADD COLUMN supply_tier TEXT')
    console.log('[db] Added column: supply_tier')
  }
  if (!cols.has('resale_tier')) {
    database.exec('ALTER TABLE services ADD COLUMN resale_tier TEXT')
    console.log('[db] Added column: resale_tier')
  }
  if (!cols.has('mpp_intent')) {
    database.exec('ALTER TABLE services ADD COLUMN mpp_intent TEXT')
    console.log('[db] Added column: mpp_intent')
  }
  if (!cols.has('privacy_tier')) {
    database.exec('ALTER TABLE services ADD COLUMN privacy_tier TEXT')
    console.log('[db] Added column: privacy_tier')
  }
  database.exec('CREATE INDEX IF NOT EXISTS idx_services_privacy_tier ON services (privacy_tier) WHERE privacy_tier IS NOT NULL')
  if (cols.has('source_id')) {
    database.exec("CREATE INDEX IF NOT EXISTS idx_services_curated_source_id ON services(source_id) WHERE source_id GLOB 'curated/*'")
  }
}

export function ensureJanitorCursorIndex(database = db) {
  database.exec('CREATE INDEX IF NOT EXISTS idx_services_janitor_tree ON services(hostname, url, id)')
}

ensureQueryLogDaily(db)
ensureQueryLogMcpIndexes(db)
ensureQuarantineSchema(db)
ensureBazaarPresenceSchema(db)
ensureCuratedColumnsSchema(db)
ensureSchedulerEvents(db)
ensureRouterOutcomesSchema(db)
ensureGraphTablesSchema(db)
ensureAggregatorHealthSchema(db)
ensureEndpointVerificationsSchema(db)
ensureJanitorSchema(db)

// Migration: add degraded_reason column for hybrid search degradation tracking
try {
  db.exec('ALTER TABLE query_log ADD COLUMN degraded_reason TEXT')
  console.log('[db] Added column: query_log.degraded_reason')
} catch {
  // Column already exists
}

const LOG_QUERY_INSERT_SQL =
  'INSERT INTO query_log (timestamp, query_text, filters, result_count, response_time_ms, user_agent, degraded_reason) VALUES (@timestamp, @queryText, @filters, @resultCount, @responseTimeMs, @userAgent, @degradedReason)'
const logQueryStmt = db.prepare(LOG_QUERY_INSERT_SQL)

export const MAX_QUERY_LOG_BUFFER = 5000
const QUERY_LOG_FLUSH_INTERVAL_MS = 5000
const QUERY_LOG_WATERMARK = 100

let queryLogBuffer = []
let queryLogFlushTimer = null
let queryLogImmediate = null

function formatSqliteUtcNow() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ')
}

export function stopQueryLogFlusher() {
  if (queryLogFlushTimer) {
    clearInterval(queryLogFlushTimer)
    queryLogFlushTimer = null
  }
  if (queryLogImmediate) {
    clearImmediate(queryLogImmediate)
    queryLogImmediate = null
  }
}

export function flushQueryLog(database = db) {
  if (queryLogImmediate) {
    clearImmediate(queryLogImmediate)
    queryLogImmediate = null
  }
  if (queryLogBuffer.length === 0) return 0
  if (!database?.open) return 0

  const batch = queryLogBuffer
  queryLogBuffer = []

  try {
    const stmt = database === db ? logQueryStmt : database.prepare(LOG_QUERY_INSERT_SQL)
    const insertAll = database.transaction((rows) => {
      for (const row of rows) {
        stmt.run(row)
      }
    })
    insertAll(batch)
    return batch.length
  } catch (err) {
    console.warn(`[db] flushQueryLog failed (dropped ${batch.length} entries): ${err.message}`)
    return 0
  }
}

export function logQuery({ queryText = null, filters = null, resultCount = null, responseTimeMs = null, userAgent = null, degradedReason = null } = {}) {
  try {
    if (queryLogBuffer.length >= MAX_QUERY_LOG_BUFFER) {
      queryLogBuffer.shift()
    }
    queryLogBuffer.push({
      timestamp: formatSqliteUtcNow(),
      queryText,
      filters,
      resultCount,
      responseTimeMs,
      userAgent,
      degradedReason,
    })

    if (!queryLogFlushTimer) {
      queryLogFlushTimer = setInterval(() => {
        flushQueryLog()
      }, QUERY_LOG_FLUSH_INTERVAL_MS)
      queryLogFlushTimer.unref?.()
    }

    if (queryLogBuffer.length >= QUERY_LOG_WATERMARK && !queryLogImmediate) {
      queryLogImmediate = setImmediate(() => {
        queryLogImmediate = null
        flushQueryLog()
      })
      queryLogImmediate.unref?.()
    }
  } catch (err) {
    console.warn(`[db] logQuery failed: ${err.message}`)
  }
}

/**
 * Fold query_log rows older than 30 days into query_log_daily (src/services/query-log-rollup.js).
 * Bounded to 10 chunks of 20k rows per call so one hourly run stays short; a backlog drains
 * over successive runs or through scripts/ops/rollup-query-log.mjs.
 */
export function pruneQueryLog(database = db, { maxVacuumSteps = 10 } = {}) {
  if (!database?.open) return
  try {
    const { rolled } = rollupQueryLog(database, { maxChunks: 10 })
    if (rolled > 0) {
      console.log(`[db] Rolled up ${rolled} query log entries older than ${QUERY_LOG_RETENTION_DAYS} days into query_log_daily`)
      drainFreelist(database, 1000, { maxSteps: maxVacuumSteps })
    }
  } catch (err) {
    console.warn(`[db] Query log rollup failed: ${err.message}`)
  }
}

/**
 * Hand free pages back to the filesystem 1,000 pages (~4 MB) per transaction. One unbounded
 * incremental_vacuum after a large delete is a single big transaction, and in journal_mode=delete
 * its rollback journal needs disk the volume may not have.
 */
export function drainFreelist(database = db, pages = 1000, { maxSteps = Infinity } = {}) {
  if (!database?.open) return 0
  const stepPages = Number.isFinite(pages) && pages >= 1 ? Math.floor(pages) : 1000
  const limit = maxSteps === Infinity ? Infinity : (Number.isFinite(maxSteps) && maxSteps >= 0 ? Math.floor(maxSteps) : 10)
  let steps = 0
  while (steps < limit && database.open) {
    const before = database.pragma('freelist_count', { simple: true })
    if (before <= 0) break
    database.pragma(`incremental_vacuum(${stepPages})`)
    steps++
    const after = database.pragma('freelist_count', { simple: true })
    if (after >= before) break
  }
  return steps
}

/**
 * Post-listen async freelist drainer: yields between bounded incremental_vacuum(pages) steps
 * and stops cleanly if shouldAbort() triggers or the database closes mid-yield.
 */
export async function drainFreelistAsync(
  database = db,
  { pages = 1000, maxSteps = 20, pause = () => new Promise(r => setImmediate(r)), shouldAbort = null } = {},
) {
  const stopped = () => Boolean(shouldAbort?.() || !database?.open)
  if (stopped()) return 0
  const stepPages = Number.isFinite(pages) && pages >= 1 ? Math.floor(pages) : 1000
  const limit = Number.isFinite(maxSteps) && maxSteps >= 0 ? Math.floor(maxSteps) : 20
  let steps = 0
  try {
    while (steps < limit && !stopped()) {
      const before = database.pragma('freelist_count', { simple: true })
      if (before <= 0) break
      database.pragma(`incremental_vacuum(${stepPages})`)
      steps++
      const after = database.pragma('freelist_count', { simple: true })
      if (after >= before) break
      if (steps < limit && after > 0) {
        await pause()
      }
    }
  } catch (err) {
    if (!database?.open) return steps
    console.warn(`[db] drainFreelistAsync note: ${err.message}`)
  }
  return steps
}

/**
 * O(1) disk & page-count diagnostics (no full-table COUNT(*) scans).
 * Safely skips statSync for :memory: or non-existent paths.
 */
export function logDiskDiagnostics(database = db) {
  if (!database?.open) return null
  try {
    const dbPath = typeof database.name === 'string' ? database.name : ''
    const isFile = Boolean(dbPath && dbPath !== ':memory:' && existsSync(dbPath))
    const fileSize = (p) => (existsSync(p) ? statSync(p).size : 0)
    const dbSize = isFile ? fileSize(dbPath) : 0
    const walSize = isFile ? fileSize(dbPath + '-wal') : 0
    const shmSize = isFile ? fileSize(dbPath + '-shm') : 0
    const journalSize = isFile ? fileSize(dbPath + '-journal') : 0
    const pageCount = database.pragma('page_count', { simple: true })
    const pageSize = database.pragma('page_size', { simple: true })
    const freelistCount = database.pragma('freelist_count', { simple: true })
    if (isFile) {
      console.log(`[db] Disk usage: db=${(dbSize / 1024 / 1024).toFixed(1)}MB, wal=${(walSize / 1024 / 1024).toFixed(1)}MB, shm=${(shmSize / 1024 / 1024).toFixed(1)}MB, journal=${(journalSize / 1024 / 1024).toFixed(1)}MB`)
    }
    console.log(`[db] Pages: ${pageCount} x ${pageSize}B = ${(pageCount * pageSize / 1024 / 1024).toFixed(1)}MB (freelist=${freelistCount})`)
    return { dbSize, walSize, shmSize, journalSize, pageCount, pageSize, freelistCount }
  } catch (err) {
    if (!database?.open) return null
    console.warn(`[db] Disk diagnostics failed: ${err.message}`)
    return null
  }
}

const SERVICES_ANALYZE_LAST_AT_KEY = 'services_analyze_last_at'
const SERVICES_ANALYZE_INTERVAL_MS = 24 * 60 * 60 * 1000
export const MPP_PRICE_CLEANUP_VERSION = '2'
const MPP_PRICE_CLEANUP_KEY = 'mpp_price_cleanup_version'
const MPP_PRICE_CLEANUP_REQUIRED_COLS = [
  'id',
  'protocol',
  'source',
  'price_usd',
  'payment_asset',
  'payment_network',
  'supply_tier',
  'updated_at',
]
const MPP_PRICE_CLEANUP_V1_MAX_RAW = MAX_PRICE_USD * 1e6
const MPP_PRICE_CLEANUP_V1_CANDIDATES_SQL = `
  SELECT id FROM services
  WHERE protocol = 'MPP'
    AND (
      instr(',' || COALESCE(source, '') || ',', ',self-registered,') > 0
      OR instr(',' || COALESCE(source, '') || ',', ',mppscan,') > 0
    )
    AND COALESCE(supply_tier, '') != 'tier1_curated'
    AND (
      payment_asset IN ('USDC', 'USDT', 'USDC.e', 'OUSD', 'pathUSD')
      OR (payment_asset IS NULL AND payment_network = 'Tempo')
    )
    AND typeof(price_usd) IN ('integer', 'real')
    AND price_usd >= 100
    AND price_usd <= ${MPP_PRICE_CLEANUP_V1_MAX_RAW}
    AND price_usd = CAST(price_usd AS INTEGER)
    AND lower(COALESCE(payment_network, '')) NOT IN ('nano', 'kaspa', 'lightning')
    AND lower(COALESCE(payment_network, '')) NOT LIKE 'nano:%'
    AND lower(COALESCE(payment_network, '')) NOT LIKE 'kaspa:%'
`
const V2_NANO_USD_ASSETS = new Set(['usdc', 'usdt', 'usdc.e', 'ousd', 'pathusd', 'usd'])

export function mppPriceCleanupNeeded(database = db) {
  if (!database?.open) return false
  try {
    const hasSyncState = Boolean(database.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_state'"
    ).get())
    if (!hasSyncState) return false

    const hasServices = Boolean(database.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'services'"
    ).get())
    if (!hasServices) return false

    const colSet = new Set(database.prepare('PRAGMA table_info(services)').all().map(c => c.name))
    for (const col of MPP_PRICE_CLEANUP_REQUIRED_COLS) {
      if (!colSet.has(col)) return false
    }

    const marker = database.prepare('SELECT value FROM sync_state WHERE key = ?').get(MPP_PRICE_CLEANUP_KEY)
    return (Number(marker?.value) || 0) < Number(MPP_PRICE_CLEANUP_VERSION)
  } catch {
    return false
  }
}

/**
 * One-time versioned post-listen cleanup:
 * - Phase v1 (prevVersion < 1 only): normalizes unscaled micro-USDC MPP rows
 *   (self-registered / mppscan) via idx_services_protocol in bounded PK chunks,
 *   then checkpoints marker '1' before Phase v2 so v1 never re-runs.
 * - Phase v2 (prevVersion < 2): repairs Nano rail and astronomical/negative
 *   price_usd rows across MPP and self-registered rows via rowid-paginated
 *   idx_services_protocol and idx_services_source scans in bounded <= 500 chunks.
 * Advances updated_at so incremental graph.sync picks up repaired rows.
 * Never throws; honors shouldAbort() and database.open without advancing marker on abort.
 */
export async function runMppPriceCleanup(
  database = db,
  {
    chunkRows = 500,
    pause = () => new Promise(r => setImmediate(r)),
    shouldAbort = null,
  } = {},
) {
  const stopped = () => Boolean(shouldAbort?.() || !database?.open)
  if (stopped()) return { updated: 0, skipped: true, aborted: true }
  if (!mppPriceCleanupNeeded(database)) return { updated: 0, skipped: true, aborted: false }

  const chunkSize = Number.isFinite(chunkRows) && chunkRows >= 1
    ? Math.min(500, Math.floor(chunkRows))
    : 500

  let updated = 0
  try {
    const marker = database.prepare('SELECT value FROM sync_state WHERE key = ?').get(MPP_PRICE_CLEANUP_KEY)
    const prevVersion = Number(marker?.value) || 0

    const writeMarkerStmt = database.prepare(`
      INSERT INTO sync_state (key, value, updated_at)
      VALUES (?, ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
    `)

    // Phase v1: ONLY when prevVersion < 1 (skipped on '1' -> '2' upgrades to prevent double-division)
    if (prevVersion < 1) {
      const ids = database.prepare(MPP_PRICE_CLEANUP_V1_CANDIDATES_SQL).pluck().all()
      if (ids.length > 0) {
        const updateV1Stmt = database.prepare(`
          UPDATE services
          SET price_usd = price_usd / 1000000.0,
              updated_at = datetime('now')
          WHERE id = ?
            AND typeof(price_usd) IN ('integer', 'real')
            AND price_usd >= 100
            AND price_usd <= ${MPP_PRICE_CLEANUP_V1_MAX_RAW}
            AND price_usd = CAST(price_usd AS INTEGER)
        `)
        const applyV1Chunk = database.transaction((chunk) => {
          let count = 0
          for (const id of chunk) {
            count += updateV1Stmt.run(id).changes
          }
          return count
        })

        for (let i = 0; i < ids.length; i += chunkSize) {
          if (stopped()) return { updated, skipped: false, aborted: true }
          updated += applyV1Chunk(ids.slice(i, i + chunkSize))
          if (i + chunkSize < ids.length) {
            await pause()
          }
        }
      }

      if (stopped()) return { updated, skipped: false, aborted: true }

      writeMarkerStmt.run(MPP_PRICE_CLEANUP_KEY, '1')
      await pause()
      if (stopped()) return { updated, skipped: false, aborted: true }
    }

    // Phase v2: rowid-paginated scans via idx_services_protocol and idx_services_source
    if (prevVersion < 2) {
      const scanV2MppStmt = database.prepare(`
        SELECT rowid, id, price_usd, payment_asset, payment_network, supply_tier
        FROM services
        WHERE protocol = 'MPP' AND rowid > ?
        ORDER BY rowid
        LIMIT ?
      `)
      const scanV2SelfRegStmt = database.prepare(`
        SELECT rowid, id, protocol, price_usd, payment_asset, payment_network, supply_tier
        FROM services
        WHERE source = 'self-registered' AND rowid > ?
        ORDER BY rowid
        LIMIT ?
      `)
      const updateV2NanoStmt = database.prepare(`
        UPDATE services
        SET price_usd = NULL,
            payment_asset = CASE
              WHEN lower(COALESCE(payment_asset, '')) IN ('usdc', 'usdt', 'usdc.e', 'ousd', 'pathusd', 'usd') THEN 'XNO'
              ELSE payment_asset
            END,
            updated_at = datetime('now')
        WHERE id = ?
      `)
      const updateV2BoundsStmt = database.prepare(`
        UPDATE services
        SET price_usd = NULL,
            updated_at = datetime('now')
        WHERE id = ?
          AND typeof(price_usd) IN ('integer', 'real')
          AND (price_usd > ? OR price_usd < 0)
      `)

      const applyV2Chunk = database.transaction((rows, skipMpp) => {
        let count = 0
        for (const row of rows) {
          if (skipMpp && row.protocol === 'MPP') continue
          if (row.supply_tier === 'tier1_curated') continue

          const netLower = typeof row.payment_network === 'string'
            ? row.payment_network.trim().toLowerCase()
            : ''
          const assetLower = typeof row.payment_asset === 'string'
            ? row.payment_asset.trim().toLowerCase()
            : ''

          // Mutually exclusive branch 1: Nano rail
          if (netLower === 'nano' || netLower.startsWith('nano:')) {
            if (row.price_usd !== null || V2_NANO_USD_ASSETS.has(assetLower)) {
              count += updateV2NanoStmt.run(row.id).changes
            }
            continue
          }

          // Mutually exclusive branch 2: Astronomical or negative numeric price_usd
          if (
            typeof row.price_usd === 'number' &&
            (!Number.isFinite(row.price_usd) || row.price_usd > MAX_PRICE_USD || row.price_usd < 0)
          ) {
            count += updateV2BoundsStmt.run(row.id, MAX_PRICE_USD).changes
          }
        }
        return count
      })

      for (const [scanStmt, skipMpp] of [[scanV2MppStmt, false], [scanV2SelfRegStmt, true]]) {
        let lastRowid = 0
        while (true) {
          if (stopped()) return { updated, skipped: false, aborted: true }
          const rows = scanStmt.all(lastRowid, chunkSize)
          if (rows.length === 0) break
          updated += applyV2Chunk(rows, skipMpp)
          lastRowid = rows[rows.length - 1].rowid
          if (rows.length < chunkSize) break
          await pause()
        }
      }

      if (stopped()) return { updated, skipped: false, aborted: true }

      writeMarkerStmt.run(MPP_PRICE_CLEANUP_KEY, MPP_PRICE_CLEANUP_VERSION)
    }

    if (updated > 0) {
      console.log(`[db] MPP micro-USDC price cleanup v${MPP_PRICE_CLEANUP_VERSION} normalized ${updated} row(s)`)
    }
    return { updated, skipped: false, aborted: false }
  } catch (err) {
    if (!database?.open) return { updated, skipped: false, aborted: true }
    console.warn(`[db] runMppPriceCleanup failed: ${err.message}`)
    return { updated, skipped: false, aborted: false }
  }
}

/**
 * Populate sqlite_stat1 and sqlite_stat4 for `services` indexes one index at a time
 * with PRAGMA analysis_limit = 0, cooperative event-loop yields, and abort/close safety.
 * Skips empty or tiny (< minRows) tables via a bounded O(1) probe so degenerate stats are
 * never written. Never throws (protects against SQLITE_FULL or mid-yield shutdown).
 */
export async function analyzeServicesIndexesAsync(
  database = db,
  {
    force = false,
    minRows = 100,
    pause = () => new Promise(r => setImmediate(r)),
    shouldAbort = null,
  } = {},
) {
  const analyzed = []
  const stopped = () => Boolean(shouldAbort?.() || !database?.open)
  if (stopped()) return { analyzed, skipped: true }

  try {
    const rowFloor = Number.isFinite(minRows) && minRows >= 0 ? Math.floor(minRows) : 100
    if (rowFloor > 0) {
      const { c } = database
        .prepare('SELECT COUNT(*) AS c FROM (SELECT 1 FROM services LIMIT ?)')
        .get(rowFloor)
      if (c < rowFloor) return { analyzed, skipped: true }
    }

    const allIndexes = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'services' ORDER BY name")
      .pluck()
      .all()
    if (allIndexes.length === 0) return { analyzed, skipped: true }

    const hasStat4Table = Boolean(database.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat4'"
    ).get())
    const hasStat1Table = Boolean(database.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'"
    ).get())
    const hasServicesStat4 = hasStat4Table && Boolean(database.prepare(
      "SELECT 1 FROM sqlite_stat4 WHERE tbl = 'services' LIMIT 1"
    ).get())

    let targetIndexes
    let isFullPass
    if (force === true || !hasServicesStat4) {
      targetIndexes = allIndexes
      isFullPass = true
    } else {
      const existingStat1 = hasStat1Table
        ? new Set(database.prepare("SELECT idx FROM sqlite_stat1 WHERE tbl = 'services'").pluck().all())
        : new Set()
      targetIndexes = allIndexes.filter(idx => !existingStat1.has(idx))
      isFullPass = targetIndexes.length === allIndexes.length
    }

    if (targetIndexes.length === 0) return { analyzed, skipped: true }

    let aborted = false
    for (let i = 0; i < targetIndexes.length; i++) {
      if (stopped()) {
        aborted = true
        break
      }
      const idx = targetIndexes[i]
      database.pragma('analysis_limit = 0')
      database.exec(`ANALYZE "${idx.replace(/"/g, '""')}"`)
      analyzed.push(idx)
      if (i < targetIndexes.length - 1) {
        await pause()
      }
    }

    const completedFullPass = !aborted && !stopped() && analyzed.length > 0 && analyzed.length === targetIndexes.length && isFullPass
    if (completedFullPass) {
      const hasSyncState = Boolean(database.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_state'"
      ).get())
      if (hasSyncState) {
        database.prepare(`
          INSERT INTO sync_state (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
        `).run(SERVICES_ANALYZE_LAST_AT_KEY, new Date().toISOString())
      }
    }

    if (analyzed.length > 0) {
      console.log(`[db] Analyzed ${analyzed.length} services index(es) (fullPass=${completedFullPass})`)
    }
    return { analyzed, skipped: false }
  } catch (err) {
    if (!database?.open) return { analyzed, skipped: analyzed.length === 0 }
    console.warn(`[db] analyzeServicesIndexesAsync failed: ${err.message}`)
    return { analyzed, skipped: analyzed.length === 0 }
  }
}

/**
 * Heavy boot maintenance deferred until after HTTP app.listen() so cold boots never 502.
 * Yields via setImmediate and exits cooperatively on shouldAbort() or database close.
 */
export async function runDeferredBootTasks(
  database = db,
  {
    vacuumPages = 1000,
    maxVacuumSteps = 20,
    pause = () => new Promise(r => setImmediate(r)),
    shouldAbort = null,
  } = {},
) {
  const result = {
    diagnostics: null,
    verifiedSync: { flagged: 0, restored: 0 },
    vacuumSteps: 0,
  }
  const stopped = () => Boolean(shouldAbort?.() || !database?.open)
  if (stopped()) return result
  try {
    result.diagnostics = logDiskDiagnostics(database)

    await pause()
    if (stopped()) return result

    result.verifiedSync = await syncVerifiedDomainFlagsAsync(database, { pause, shouldAbort })

    await pause()
    if (stopped()) return result

    result.vacuumSteps = await drainFreelistAsync(database, {
      pages: vacuumPages,
      maxSteps: maxVacuumSteps,
      pause,
      shouldAbort,
    })

    await pause()
    if (stopped()) return result

    await analyzeServicesIndexesAsync(database, {
      force: false,
      pause,
      shouldAbort,
    })

    await pause()
    if (stopped()) return result

    await runMppPriceCleanup(database, {
      pause,
      shouldAbort,
    })
  } catch (err) {
    if (database?.open) {
      console.warn(`[db] Deferred boot tasks failed: ${err.message}`)
    }
  }
  return result
}

// ─── Pruning ────────────────────────────────────────────────────────────────

/**
 * Hard-delete services soft-deleted more than `retentionDays` ago.
 *
 * health_checks and service_embeddings both reference services(id) with no ON DELETE CASCADE,
 * so the child rows must go first or the whole statement fails on a FOREIGN KEY constraint and
 * nothing is ever purged. Runs in one transaction so a failure leaves no orphaned children.
 *
 * @returns {number} count of services hard-deleted.
 */
export function purgeSoftDeleted(database = db, retentionDays = 30, { maxVacuumSteps = 10 } = {}) {
  if (!database?.open) return 0
  const cutoff = `-${retentionDays} days`
  try {
    const purge = database.transaction(() => {
      const doomed = database.prepare(
        "SELECT id FROM services WHERE provider_deleted = 1 AND deleted_at < datetime('now', ?)"
      ).all(cutoff).map(r => r.id)
      if (doomed.length === 0) return []

      const hasVerifications = Boolean(database.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'endpoint_verifications'"
      ).get())
      const hasJanitorProposals = Boolean(database.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'janitor_proposals'"
      ).get())
      const vecExists = hasVecIndex(database)
      const CHUNK_SIZE = 900
      for (let i = 0; i < doomed.length; i += CHUNK_SIZE) {
        const chunk = doomed.slice(i, i + CHUNK_SIZE)
        const placeholders = chunk.map(() => '?').join(', ')
        database.prepare(`DELETE FROM health_checks WHERE service_id IN (${placeholders})`).run(...chunk)
        database.prepare(`DELETE FROM service_embeddings WHERE service_id IN (${placeholders})`).run(...chunk)
        // vec_service_embeddings is a virtual table and cannot carry a foreign key, so
        // its rows would otherwise outlive the services they describe and keep scoring
        // in KNN results. Same id list, same transaction as the blob store.
        if (vecExists) {
          database.prepare(`DELETE FROM vec_service_embeddings WHERE service_id IN (${placeholders})`).run(...chunk)
        }
        if (hasVerifications) {
          database.prepare(`DELETE FROM endpoint_verifications WHERE service_id IN (${placeholders})`).run(...chunk)
        }
        if (hasJanitorProposals) {
          database.prepare(`DELETE FROM janitor_proposals WHERE service_id IN (${placeholders})`).run(...chunk)
        }
        database.prepare(`DELETE FROM services WHERE id IN (${placeholders})`).run(...chunk)
      }
      return doomed
    })

    const doomed = purge()
    const removed = doomed.length
    if (removed > 0) {
      if (!database.inTransaction) {
        notifyVecWorkerDeleteBatch(database, doomed)
      }
      console.log(`[db] Hard-deleted ${removed} soft-deleted services older than ${retentionDays} days`)
      if (maxVacuumSteps > 0) drainFreelist(database, 1000, { maxSteps: maxVacuumSteps })
    }
    return removed
  } catch (err) {
    if (database?.open) console.warn(`[db] Soft-delete purge failed: ${err.message}`)
    return 0
  }
}

/** Unified yielding prune entry point (delegates to pruneAllAsync). */
export function pruneAll({ boot = false, database = db, ...rest } = {}) {
  return pruneAllAsync(database, { boot, ...rest })
}

/**
 * Yielding prune for both boot (db.prune-boot) and hourly maintenance (db.prune):
 * yields between bounded delete and vacuum chunks, aborts cooperatively on shouldAbort(),
 * and guards every step with database.open so SIGTERM shutdown never rejects.
 */
export async function pruneAllAsync(databaseOrOptions = db, maybeOptions) {
  let database = db
  let options = {}
  if (databaseOrOptions && typeof databaseOrOptions.prepare === 'function') {
    database = databaseOrOptions
    options = maybeOptions || {}
  } else if (databaseOrOptions && typeof databaseOrOptions === 'object') {
    options = databaseOrOptions
  }

  const {
    boot = false,
    deleteChunkSize = 20000,
    maxDeleteChunks = 25,
    vacuumPages = 1000,
    maxVacuumSteps = 10,
    pause = () => new Promise(r => setImmediate(r)),
    shouldAbort = null,
  } = options

  const summary = {
    healthChecksDeleted: 0,
    queryLogRolled: 0,
    softDeletedPurged: 0,
    registrationAttemptsDeleted: 0,
  }
  const stopped = () => Boolean(shouldAbort?.() || !database?.open)
  if (stopped()) return summary

  const chunkLimit = Number.isFinite(deleteChunkSize) && deleteChunkSize >= 1 ? Math.floor(deleteChunkSize) : 20000
  const maxChunks = Number.isFinite(maxDeleteChunks) && maxDeleteChunks >= 1 ? Math.floor(maxDeleteChunks) : 25

  try {
    // 1. Prune health_checks in bounded chunks
    try {
      const delHealthStmt = database.prepare(`
        DELETE FROM health_checks
        WHERE id IN (
          SELECT id FROM health_checks
          WHERE checked_at < datetime('now', '-3 days')
          LIMIT ?
        )
      `)
      for (let i = 0; i < maxChunks && !stopped(); i++) {
        const changes = delHealthStmt.run(chunkLimit).changes
        summary.healthChecksDeleted += changes
        if (changes < chunkLimit) break
        await pause()
      }
      if (summary.healthChecksDeleted > 0 && !stopped()) {
        console.log(`[db] Pruned ${summary.healthChecksDeleted} health checks older than 3 days`)
        await drainFreelistAsync(database, { pages: vacuumPages, maxSteps: maxVacuumSteps, pause, shouldAbort })
      }
    } catch (err) {
      if (stopped()) return summary
      console.warn(`[db] Prune failed: ${err.message}`)
    }

    await pause()
    if (stopped()) return summary

    // 2. Roll up query_log (skipped when boot: true)
    if (!boot) {
      try {
        for (let i = 0; i < 10 && !stopped(); i++) {
          const { rolled } = rollupQueryLog(database, { maxChunks: 1 })
          summary.queryLogRolled += rolled
          if (rolled === 0) break
          await pause()
        }
        if (summary.queryLogRolled > 0 && !stopped()) {
          console.log(`[db] Rolled up ${summary.queryLogRolled} query log entries older than ${QUERY_LOG_RETENTION_DAYS} days into query_log_daily`)
          await drainFreelistAsync(database, { pages: vacuumPages, maxSteps: maxVacuumSteps, pause, shouldAbort })
        }
      } catch (err) {
        if (stopped()) return summary
        console.warn(`[db] Query log rollup failed: ${err.message}`)
      }

      await pause()
      if (stopped()) return summary
    }

    // 3. Purge soft-deleted services (skipping sync vacuum so drainFreelistAsync can yield)
    summary.softDeletedPurged = purgeSoftDeleted(database, 30, { maxVacuumSteps: 0 })
    if (summary.softDeletedPurged > 0 && !stopped()) {
      await drainFreelistAsync(database, { pages: vacuumPages, maxSteps: maxVacuumSteps, pause, shouldAbort })
    }

    await pause()
    if (stopped()) return summary

    // 4. Prune registration_attempts in bounded chunks
    try {
      const delRegStmt = database.prepare(`
        DELETE FROM registration_attempts
        WHERE rowid IN (
          SELECT rowid FROM registration_attempts
          WHERE attempted_at < datetime('now', '-7 days')
          LIMIT ?
        )
      `)
      for (let i = 0; i < maxChunks && !stopped(); i++) {
        const changes = delRegStmt.run(chunkLimit).changes
        summary.registrationAttemptsDeleted += changes
        if (changes < chunkLimit) break
        await pause()
      }
      if (summary.registrationAttemptsDeleted > 0 && !stopped()) {
        console.log(`[db] Pruned ${summary.registrationAttemptsDeleted} registration attempts older than 7 days`)
        await drainFreelistAsync(database, { pages: vacuumPages, maxSteps: maxVacuumSteps, pause, shouldAbort })
      }
    } catch (err) {
      if (stopped()) return summary
      console.warn(`[db] Registration attempts prune failed: ${err.message}`)
    }

    await pause()
    if (stopped()) return summary

    // 5. Prune scheduler_events
    try {
      pruneSchedulerEvents(database)
    } catch (err) {
      if (database?.open) console.warn(`[db] Scheduler events prune failed: ${err.message}`)
    }

    // 6. Refresh services index statistics at most once every 24h (skipped on boot prune)
    if (!boot) {
      await pause()
      if (stopped()) return summary

      let shouldAnalyze = true
      try {
        const hasSyncState = Boolean(database.prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_state'"
        ).get())
        if (hasSyncState) {
          const row = database.prepare('SELECT value FROM sync_state WHERE key = ?').get(SERVICES_ANALYZE_LAST_AT_KEY)
          if (row?.value) {
            const lastAtMs = Date.parse(row.value)
            if (Number.isFinite(lastAtMs) && (Date.now() - lastAtMs) < SERVICES_ANALYZE_INTERVAL_MS) {
              shouldAnalyze = false
            }
          }
        }
      } catch (err) {
        if (stopped()) return summary
        console.warn(`[db] services_analyze_last_at check failed: ${err.message}`)
      }

      if (shouldAnalyze && !stopped()) {
        await analyzeServicesIndexesAsync(database, {
          force: true,
          pause,
          shouldAbort,
        })
      }
    }
  } catch (err) {
    if (database?.open) {
      console.warn(`[db] pruneAllAsync failed: ${err.message}`)
    }
  }

  return summary
}

const VEC_PRUNE_CURSOR_KEY = 'vec_prune_last_rowid'

/**
 * Chunked, cooperative stale-vector pruner for vec_service_embeddings (#555, #569).
 * Scans vec_service_embeddings_rowids in yielded rowid-cursored sub-batches (never scanning
 * vec_service_embeddings directly), deletes vectors whose service is missing, non-active
 * (pending/rejected/retired), provider-deleted, or flagged is_template_cluster=1 via
 * DELETE FROM vec_service_embeddings, persists the exact last-processed rowid in sync_state
 * (resetting to '0' only on EOF), and drains freed pages via drainFreelistAsync.
 */
export async function pruneStaleVecEmbeddingsAsync(
  database = db,
  {
    scanBatchSize = 500,
    maxScanRows = 5000,
    maxDeletes = 500,
    deleteTxSize = 50,
    vacuumPages = 1000,
    maxVacuumSteps = 10,
    pause = () => new Promise(r => setImmediate(r)),
    shouldAbort = null,
  } = {},
) {
  const summary = {
    scanned: 0,
    deleted: 0,
    vacuumSteps: 0,
    resetCursor: false,
    aborted: false,
  }
  const stopped = () => Boolean(shouldAbort?.() || !database?.open)
  if (stopped()) {
    summary.aborted = Boolean(shouldAbort?.())
    return summary
  }
  if (!hasVecIndex(database)) return summary

  const hasRowids = Boolean(database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vec_service_embeddings_rowids'"
  ).get())
  if (!hasRowids) return summary

  const scanBatch = Number.isFinite(scanBatchSize) && scanBatchSize >= 1 ? Math.floor(scanBatchSize) : 500
  const maxScan = Number.isFinite(maxScanRows) && maxScanRows >= 1 ? Math.floor(maxScanRows) : 5000
  const maxDel = Number.isFinite(maxDeletes) && maxDeletes >= 1 ? Math.floor(maxDeletes) : 500
  const delTx = Number.isFinite(deleteTxSize) && deleteTxSize >= 1 ? Math.floor(deleteTxSize) : 50

  const hasGraphScores = Boolean(database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'graph_endpoint_scores'"
  ).get())

  const cursorRow = database.prepare('SELECT value FROM sync_state WHERE key = ?').get(VEC_PRUNE_CURSOR_KEY)
  const parsedCursor = cursorRow ? parseInt(cursorRow.value, 10) : 0
  let cursorRowid = Number.isFinite(parsedCursor) && parsedCursor >= 0 ? parsedCursor : 0
  const initialCursorRowid = cursorRowid

  const saveCursor = (val) => {
    if (!database?.open) return
    database.prepare(`
      INSERT INTO sync_state (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
    `).run(VEC_PRUNE_CURSOR_KEY, String(val))
  }

  const selectRowidsStmt = database.prepare(
    'SELECT rowid, id FROM vec_service_embeddings_rowids WHERE rowid > ? ORDER BY rowid ASC LIMIT ?'
  )
  const deleteVecStmt = database.prepare('DELETE FROM vec_service_embeddings WHERE service_id = ?')
  const deleteBatchTx = database.transaction((ids) => {
    for (const id of ids) {
      deleteVecStmt.run(id)
    }
  })

  let eof = false
  try {
    while (!stopped() && summary.scanned < maxScan && summary.deleted < maxDel) {
      const batchLimit = Math.min(scanBatch, maxScan - summary.scanned)
      if (batchLimit <= 0) break

      const batch = selectRowidsStmt.all(cursorRowid, batchLimit)
      if (batch.length === 0) {
        eof = true
        break
      }

      const ids = batch.map((r) => r.id)
      const serviceById = new Map()
      const templateClusterIds = new Set()
      const IN_CHUNK = 900
      for (let i = 0; i < ids.length; i += IN_CHUNK) {
        const chunk = ids.slice(i, i + IN_CHUNK)
        const placeholders = chunk.map(() => '?').join(', ')
        const svcRows = database
          .prepare(`SELECT id, status, provider_deleted FROM services WHERE id IN (${placeholders})`)
          .all(...chunk)
        for (const r of svcRows) {
          serviceById.set(r.id, r)
        }
        if (hasGraphScores) {
          const tplRows = database
            .prepare(`SELECT service_id FROM graph_endpoint_scores WHERE service_id IN (${placeholders}) AND is_template_cluster = 1`)
            .all(...chunk)
          for (const r of tplRows) {
            templateClusterIds.add(r.service_id)
          }
        }
      }

      let staleChunkIds = []
      let pendingRowid = cursorRowid
      let hitDeleteLimit = false
      let completedFullBatch = true

      const flushStaleChunk = async () => {
        if (staleChunkIds.length === 0) return true
        if (stopped()) return false
        const flushedIds = staleChunkIds
        deleteBatchTx(flushedIds)
        if (!database.inTransaction) {
          notifyVecWorkerDeleteBatch(database, flushedIds)
        }
        summary.deleted += flushedIds.length
        cursorRowid = pendingRowid
        staleChunkIds = []
        await pause()
        return !stopped()
      }

      for (let i = 0; i < batch.length; i++) {
        if (stopped()) {
          completedFullBatch = false
          break
        }
        const entry = batch[i]
        const svc = serviceById.get(entry.id)
        const isStale = !svc || (svc.status !== 'active' && svc.status !== null) || svc.provider_deleted === 1 || templateClusterIds.has(entry.id)

        if (!isStale) {
          summary.scanned++
          pendingRowid = entry.rowid
          if (staleChunkIds.length === 0) {
            cursorRowid = pendingRowid
          }
          continue
        }

        if (summary.deleted + staleChunkIds.length >= maxDel) {
          hitDeleteLimit = true
          completedFullBatch = false
          break
        }

        summary.scanned++
        staleChunkIds.push(entry.id)
        pendingRowid = entry.rowid

        if (staleChunkIds.length >= delTx || summary.deleted + staleChunkIds.length >= maxDel) {
          const ok = await flushStaleChunk()
          if (!ok) {
            completedFullBatch = false
            break
          }
          if (summary.deleted >= maxDel) {
            hitDeleteLimit = i < batch.length - 1
            completedFullBatch = i === batch.length - 1
            break
          }
        }
      }

      if (staleChunkIds.length > 0 && !stopped()) {
        await flushStaleChunk()
      } else if (staleChunkIds.length === 0 && !stopped() && pendingRowid > cursorRowid) {
        cursorRowid = pendingRowid
      }

      if (completedFullBatch && !hitDeleteLimit && !stopped() && batch.length < batchLimit) {
        eof = true
        break
      }
      if (hitDeleteLimit || summary.deleted >= maxDel || summary.scanned >= maxScan || stopped()) {
        break
      }
      await pause()
    }

    if (eof && !stopped()) {
      saveCursor(0)
      summary.resetCursor = true
    } else if (cursorRowid !== initialCursorRowid && database?.open) {
      saveCursor(cursorRowid)
    }

    if (summary.deleted > 0 && !stopped()) {
      console.log(`[db] Pruned ${summary.deleted} stale vec_service_embeddings entries (scanned=${summary.scanned}, eof=${eof})`)
      summary.vacuumSteps = await drainFreelistAsync(database, {
        pages: vacuumPages,
        maxSteps: maxVacuumSteps,
        pause,
        shouldAbort,
      })
    }
    summary.aborted = Boolean(shouldAbort?.())
  } catch (err) {
    if (database?.open) {
      console.warn(`[db] pruneStaleVecEmbeddingsAsync failed: ${err.message}`)
    }
  }

  return summary
}

// The boot prune runs from startScheduler() after listen (src/scheduler.js), not at import.
setInterval(() => {
  Promise.resolve(runJob('db.prune', () => pruneAllAsync()))
    .catch(err => console.warn(`[db] Hourly prune failed: ${err.message}`))
}, 60 * 60 * 1000).unref()

// SQLite closure is coordinated by src/scheduler.js shutdown() so SIGTERM/SIGINT
// drains HTTP and in-flight jobs before closing the database.

export default db
