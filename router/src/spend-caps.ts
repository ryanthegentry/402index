import type { Database } from 'better-sqlite3';
import { GuardError } from './guards.js';
import type { RedisClient } from './redis-client.js';

// Authoritative USD spend cap, reservation, rolling-24h refund-abuse, and
// instant kill-switch store. Exact integer micro-USD accounting (1 USD = 1_000_000 micros).

export const HARD_MAX_DAILY_USD = 2000;
export const HARD_MAX_DAILY_MICROS = 2_000_000_000;
export const ROLLING_WINDOW_MS = 86_400_000;
export const DEFAULT_MAX_DAILY_REFUND_COUNT = 10;
export const DEFAULT_MAX_DAILY_REFUND_USD = 25;
export const DEFAULT_RESERVATION_TTL_MS = 300_000;
export const REDIS_KEY_PREFIX = 'spendcap:{402r}';

const VK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface SpendCapStoreConfig {
  maxDailyRefundCount?: number;
  maxDailyRefundUsd?: number;
  reservationTtlMs?: number;
}

export interface PreflightParams {
  principal: string;
  vkId?: string | null;
  amountUsd: number;
  maxPerRunUsd?: number | null;
  maxDailyUsd?: number | null;
  nowMs?: number;
}

export interface ReserveParams extends PreflightParams {
  runId: string;
  ttlMs?: number;
}

export interface ExtendReservationParams extends PreflightParams {
  runId: string;
  ttlMs?: number;
}

export interface ReservationResult {
  runId: string;
  reservedMicros: number;
  reservedUsd: number;
  expiresAtMs: number;
}

export interface CommitParams {
  runId: string;
  actualUsd: number;
  nowMs?: number;
}

export interface CommitResult {
  runId: string;
  actualMicros: number;
  actualUsd: number;
  alreadyCommitted: boolean;
}

export interface ReleaseParams {
  runId: string;
  refundReason?: string | null;
  refundedUsd?: number;
  nowMs?: number;
}

export interface ReleaseResult {
  released: boolean;
  refundRecorded: boolean;
}

export interface RefundAbuseStatus {
  blocked: boolean;
  count24h: number;
  usd24h: number;
  limitCount: number;
  limitUsd: number;
}

export interface KillSwitchCheckResult {
  killed: boolean;
  scope: string | null;
  reason: string | null;
}

export interface KillSwitchRecord {
  scope: string;
  active: boolean;
  reason: string | null;
  actor: string | null;
  updated_at_ms: number;
}

export interface SetKillSwitchParams {
  scope: string;
  active: boolean;
  reason?: string | null;
  actor?: string | null;
  nowMs?: number;
}

export interface PrincipalSpendSummary {
  principal: string;
  committed_24h_usd: number;
  pending_usd: number;
  remaining_hard_daily_usd: number;
  refunds_24h_count: number;
  refunds_24h_usd: number;
  refund_abuse_blocked: boolean;
  killed: boolean;
  kill_scope: string | null;
  kill_reason: string | null;
}

export interface VkSpendSummary {
  vk_id: string;
  committed_24h_usd: number;
  pending_usd: number;
  refunds_24h_count: number;
  refunds_24h_usd: number;
  killed: boolean;
  kill_scope: string | null;
  kill_reason: string | null;
}

export interface SpendSummaryParams {
  principal?: string;
  vkId?: string;
  nowMs?: number;
  limit?: number;
}

export interface SpendSummaryResult {
  backend: 'sqlite' | 'redis';
  hard_max_daily_usd: number;
  as_of_ms: number;
  principal_summary?: PrincipalSpendSummary;
  vk_summary?: VkSpendSummary;
  totals?: {
    principals_count: number;
    committed_24h_usd: number;
    pending_usd: number;
    refunds_24h_count: number;
    refunds_24h_usd: number;
  };
  principals?: PrincipalSpendSummary[];
  active_kill_switches: KillSwitchRecord[];
}

export interface PrincipalUsageMicros {
  committedMicros: number;
  pendingMicros: number;
  totalMicros: number;
}

export interface SpendCapStore {
  readonly backend: 'sqlite' | 'redis';
  preflight(params: PreflightParams): Promise<void>;
  reserve(params: ReserveParams): Promise<ReservationResult>;
  extendReservation(params: ExtendReservationParams): Promise<ReservationResult>;
  commit(params: CommitParams): Promise<CommitResult>;
  release(params: ReleaseParams): Promise<ReleaseResult>;
  checkRefundAbuse(params: { principal: string; vkId?: string | null; nowMs?: number }): Promise<RefundAbuseStatus>;
  isKilled(params: { principal: string; vkId?: string | null }): Promise<KillSwitchCheckResult>;
  setKillSwitch(params: SetKillSwitchParams): Promise<KillSwitchRecord>;
  listKillSwitches(params?: { includeInactive?: boolean }): Promise<KillSwitchRecord[]>;
  getPrincipalUsageMicros(principal: string, nowMs?: number): Promise<PrincipalUsageMicros>;
  getSpendSummary(params?: SpendSummaryParams): Promise<SpendSummaryResult>;
  close(): Promise<void>;
}

export function usdToMicros(usd: number, opts: { allowZero?: boolean } = {}): number {
  if (typeof usd !== 'number' || !Number.isFinite(usd)) {
    throw new RangeError('USD amount must be a finite number');
  }
  const micros = Math.round(usd * 1_000_000);
  if (!Number.isSafeInteger(micros)) {
    throw new RangeError('USD amount out of safe integer micro-USD range');
  }
  if (opts.allowZero) {
    if (usd < 0 || micros < 0) {
      throw new RangeError('USD amount must be >= 0');
    }
  } else if (usd <= 0 || micros <= 0) {
    throw new RangeError('USD amount must be > 0');
  }
  return micros;
}

export function microsToUsd(micros: number): number {
  if (typeof micros !== 'number' || !Number.isSafeInteger(micros)) {
    throw new RangeError('micros must be a safe integer');
  }
  return micros / 1_000_000;
}

export function validateKillSwitchScope(scope: unknown): string {
  if (typeof scope !== 'string') {
    throw new Error('Kill switch scope must be a string');
  }
  if (scope === '*') return '*';
  if (scope.startsWith('principal:')) {
    const principal = scope.slice('principal:'.length);
    if (
      principal.length === 0 ||
      principal.length > 256 ||
      principal.trim() !== principal ||
      /[\r\n\t\0]/.test(principal)
    ) {
      throw new Error('Invalid principal kill switch scope');
    }
    return scope;
  }
  if (scope.startsWith('vk:')) {
    const vkId = scope.slice('vk:'.length);
    if (!VK_ID_RE.test(vkId) || vkId.startsWith('402r_')) {
      throw new Error('Invalid vk kill switch scope');
    }
    return scope;
  }
  throw new Error('Kill switch scope must be "*", "principal:<p>", or "vk:<id>"');
}

function resolveNowMs(nowMs?: number): number {
  const n = nowMs === undefined ? Date.now() : nowMs;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
    throw new RangeError('nowMs must be a non-negative safe integer');
  }
  return n;
}

function resolveTtlMs(ttlMs: number | undefined, defaultTtlMs: number): number {
  const t = ttlMs === undefined ? defaultTtlMs : ttlMs;
  if (typeof t !== 'number' || !Number.isSafeInteger(t) || t <= 0 || t > ROLLING_WINDOW_MS) {
    throw new RangeError('ttlMs must be a positive safe integer <= 86400000');
  }
  return t;
}

function normalizePrincipal(principal: unknown): string {
  if (typeof principal !== 'string' || principal.trim().length === 0) {
    throw new Error('principal must be a non-empty string');
  }
  return principal;
}

function normalizeVkId(vkId: string | null | undefined): string | null {
  if (vkId === undefined || vkId === null || vkId === '') return null;
  if (typeof vkId !== 'string') {
    throw new Error('vkId must be a string or null');
  }
  return vkId;
}

function normalizeRunId(runId: unknown): string {
  if (typeof runId !== 'string' || runId.trim().length === 0) {
    throw new Error('runId must be a non-empty string');
  }
  return runId;
}

function resolveStoreConfig(cfg?: SpendCapStoreConfig) {
  const maxDailyRefundCount = cfg?.maxDailyRefundCount ?? DEFAULT_MAX_DAILY_REFUND_COUNT;
  if (!Number.isSafeInteger(maxDailyRefundCount) || maxDailyRefundCount <= 0) {
    throw new Error('maxDailyRefundCount must be a positive safe integer');
  }
  const maxDailyRefundUsd = cfg?.maxDailyRefundUsd ?? DEFAULT_MAX_DAILY_REFUND_USD;
  if (typeof maxDailyRefundUsd !== 'number' || !Number.isFinite(maxDailyRefundUsd) || maxDailyRefundUsd <= 0 || maxDailyRefundUsd > HARD_MAX_DAILY_USD) {
    throw new Error('maxDailyRefundUsd must be a positive finite number <= 2000');
  }
  const reservationTtlMs = cfg?.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS;
  if (!Number.isSafeInteger(reservationTtlMs) || reservationTtlMs <= 0 || reservationTtlMs > ROLLING_WINDOW_MS) {
    throw new Error('reservationTtlMs must be a positive safe integer <= 86400000');
  }
  return {
    maxDailyRefundCount,
    maxDailyRefundUsd,
    maxDailyRefundMicros: usdToMicros(maxDailyRefundUsd),
    reservationTtlMs
  };
}

function parseCapAmounts(params: PreflightParams): {
  amountMicros: number;
  maxPerRunMicros: number | null;
  maxDailyMicros: number | null;
  principalLimitMicros: number;
  vkLimitMicros: number | null;
} {
  let amountMicros: number;
  try {
    amountMicros = usdToMicros(params.amountUsd);
  } catch (err) {
    throw new GuardError('RUN_CAP_EXCEEDED', (err as Error).message);
  }

  let maxPerRunMicros: number | null = null;
  if (params.maxPerRunUsd !== undefined && params.maxPerRunUsd !== null) {
    try {
      maxPerRunMicros = usdToMicros(params.maxPerRunUsd);
    } catch (err) {
      throw new GuardError('RUN_CAP_EXCEEDED', `invalid maxPerRunUsd: ${(err as Error).message}`);
    }
  }

  let maxDailyMicros: number | null = null;
  if (params.maxDailyUsd !== undefined && params.maxDailyUsd !== null) {
    try {
      maxDailyMicros = usdToMicros(params.maxDailyUsd);
    } catch (err) {
      throw new GuardError('DAILY_CAP_EXCEEDED', `invalid maxDailyUsd: ${(err as Error).message}`);
    }
  }

  const vkId = normalizeVkId(params.vkId);
  const principalLimitMicros =
    vkId === null && maxDailyMicros !== null
      ? Math.min(maxDailyMicros, HARD_MAX_DAILY_MICROS)
      : HARD_MAX_DAILY_MICROS;
  const vkLimitMicros =
    vkId !== null && maxDailyMicros !== null
      ? Math.min(maxDailyMicros, HARD_MAX_DAILY_MICROS)
      : null;

  return { amountMicros, maxPerRunMicros, maxDailyMicros, principalLimitMicros, vkLimitMicros };
}

function formatUsd(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

// =========================================================================
// SQLite Backend (Default)
// =========================================================================

interface KillSwitchRow {
  scope: string;
  active: number;
  reason: string | null;
  actor: string | null;
  updated_at_ms: number;
}

interface ReservationRow {
  run_id: string;
  principal: string;
  vk_id: string | null;
  reserved_micros: number;
  actual_micros: number | null;
  status: 'pending' | 'committed' | 'released' | 'expired';
  created_at_ms: number;
  expires_at_ms: number;
  committed_at_ms: number | null;
  released_at_ms: number | null;
  refund_reason: string | null;
}

export class SqliteSpendCapStore implements SpendCapStore {
  readonly backend = 'sqlite' as const;
  private readonly db: Database;
  private readonly cfg: ReturnType<typeof resolveStoreConfig>;
  private readonly stmtGetActiveKill: ReturnType<Database['prepare']>;

  constructor(db: Database, config?: SpendCapStoreConfig) {
    this.db = db;
    this.cfg = resolveStoreConfig(config);
    this.stmtGetActiveKill = this.db.prepare(
      'SELECT scope, reason FROM kill_switches WHERE active = 1 AND scope = ? LIMIT 1'
    );
  }

  private getActiveKillByScopeSync(scope: string): { scope: string; reason: string | null } | undefined {
    const row = this.stmtGetActiveKill.get(scope) as { scope: string; reason: string | null } | undefined;
    return row ? { scope: row.scope, reason: row.reason ?? null } : undefined;
  }

  private checkKillSync(principal: string, vkId: string | null): KillSwitchCheckResult {
    const globalKs = this.getActiveKillByScopeSync('*');
    if (globalKs) return { killed: true, scope: '*', reason: globalKs.reason };
    const pScope = `principal:${principal}`;
    const pKs = this.getActiveKillByScopeSync(pScope);
    if (pKs) return { killed: true, scope: pScope, reason: pKs.reason };
    if (vkId) {
      const vScope = `vk:${vkId}`;
      const vKs = this.getActiveKillByScopeSync(vScope);
      if (vKs) return { killed: true, scope: vScope, reason: vKs.reason };
    }
    return { killed: false, scope: null, reason: null };
  }

  private readPrincipalRefundAbuseSync(principal: string, nowMs: number): RefundAbuseStatus {
    const cutoff = nowMs - ROLLING_WINDOW_MS;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(refunded_micros), 0) AS total
         FROM refund_events
         WHERE principal = ? AND recorded_at_ms > ?`
      )
      .get(principal, cutoff) as { cnt: number; total: number };
    const count24h = row.cnt;
    const totalMicros = row.total;
    return {
      blocked: count24h >= this.cfg.maxDailyRefundCount || totalMicros >= this.cfg.maxDailyRefundMicros,
      count24h,
      usd24h: microsToUsd(totalMicros),
      limitCount: this.cfg.maxDailyRefundCount,
      limitUsd: this.cfg.maxDailyRefundUsd
    };
  }

  private sumPrincipalSync(principal: string, nowMs: number, excludeRunId?: string): { committed: number; pending: number } {
    const cutoff = nowMs - ROLLING_WINDOW_MS;
    const commRow = this.db
      .prepare(
        `SELECT COALESCE(SUM(actual_micros), 0) AS total
         FROM spend_reservations
         WHERE principal = ? AND status = 'committed' AND committed_at_ms > ?`
      )
      .get(principal, cutoff) as { total: number };
    const pendRow = excludeRunId
      ? (this.db
          .prepare(
            `SELECT COALESCE(SUM(reserved_micros), 0) AS total
             FROM spend_reservations
             WHERE principal = ? AND status = 'pending' AND expires_at_ms > ? AND run_id != ?`
          )
          .get(principal, nowMs, excludeRunId) as { total: number })
      : (this.db
          .prepare(
            `SELECT COALESCE(SUM(reserved_micros), 0) AS total
             FROM spend_reservations
             WHERE principal = ? AND status = 'pending' AND expires_at_ms > ?`
          )
          .get(principal, nowMs) as { total: number });
    return { committed: commRow.total, pending: pendRow.total };
  }

  private sumVkSync(vkId: string, nowMs: number, excludeRunId?: string): { committed: number; pending: number } {
    const cutoff = nowMs - ROLLING_WINDOW_MS;
    const commRow = this.db
      .prepare(
        `SELECT COALESCE(SUM(actual_micros), 0) AS total
         FROM spend_reservations
         WHERE vk_id = ? AND status = 'committed' AND committed_at_ms > ?`
      )
      .get(vkId, cutoff) as { total: number };
    const pendRow = excludeRunId
      ? (this.db
          .prepare(
            `SELECT COALESCE(SUM(reserved_micros), 0) AS total
             FROM spend_reservations
             WHERE vk_id = ? AND status = 'pending' AND expires_at_ms > ? AND run_id != ?`
          )
          .get(vkId, nowMs, excludeRunId) as { total: number })
      : (this.db
          .prepare(
            `SELECT COALESCE(SUM(reserved_micros), 0) AS total
             FROM spend_reservations
             WHERE vk_id = ? AND status = 'pending' AND expires_at_ms > ?`
          )
          .get(vkId, nowMs) as { total: number });
    return { committed: commRow.total, pending: pendRow.total };
  }

  private assertCapsSync(
    principal: string,
    vkId: string | null,
    caps: ReturnType<typeof parseCapAmounts>,
    nowMs: number,
    excludeRunId?: string
  ): void {
    const ks = this.checkKillSync(principal, vkId);
    if (ks.killed) {
      throw new GuardError('KILL_SWITCH_ACTIVE', `kill switch active for scope "${ks.scope}"${ks.reason ? `: ${ks.reason}` : ''}`);
    }

    const abuse = this.readPrincipalRefundAbuseSync(principal, nowMs);
    if (abuse.blocked) {
      throw new GuardError(
        'REFUND_ABUSE_CAP_EXCEEDED',
        `principal "${principal}" reached rolling 24h refund cap (${abuse.count24h}/${abuse.limitCount} refunds, $${abuse.usd24h.toFixed(2)}/$${abuse.limitUsd.toFixed(2)})`
      );
    }

    if (caps.maxPerRunMicros !== null && caps.amountMicros > caps.maxPerRunMicros) {
      throw new GuardError(
        'RUN_CAP_EXCEEDED',
        `charge of ${formatUsd(caps.amountMicros)} exceeds per-run cap ${formatUsd(caps.maxPerRunMicros)}`
      );
    }

    const pSum = this.sumPrincipalSync(principal, nowMs, excludeRunId);
    if (pSum.committed + pSum.pending + caps.amountMicros > caps.principalLimitMicros) {
      throw new GuardError(
        'DAILY_CAP_EXCEEDED',
        `charge of ${formatUsd(caps.amountMicros)} would take principal "${principal}" rolling-24h spend to ${formatUsd(pSum.committed + pSum.pending + caps.amountMicros)}, over cap ${formatUsd(caps.principalLimitMicros)}`
      );
    }

    if (vkId !== null && caps.vkLimitMicros !== null) {
      const vSum = this.sumVkSync(vkId, nowMs, excludeRunId);
      if (vSum.committed + vSum.pending + caps.amountMicros > caps.vkLimitMicros) {
        throw new GuardError(
          'DAILY_CAP_EXCEEDED',
          `charge of ${formatUsd(caps.amountMicros)} would take key "${vkId}" rolling-24h spend to ${formatUsd(vSum.committed + vSum.pending + caps.amountMicros)}, over cap ${formatUsd(caps.vkLimitMicros)}`
        );
      }
    }
  }

  async preflight(params: PreflightParams): Promise<void> {
    const principal = normalizePrincipal(params.principal);
    const vkId = normalizeVkId(params.vkId);
    const nowMs = resolveNowMs(params.nowMs);
    const caps = parseCapAmounts(params);
    this.assertCapsSync(principal, vkId, caps, nowMs);
  }

  async reserve(params: ReserveParams): Promise<ReservationResult> {
    const principal = normalizePrincipal(params.principal);
    const vkId = normalizeVkId(params.vkId);
    const runId = normalizeRunId(params.runId);
    const nowMs = resolveNowMs(params.nowMs);
    const ttlMs = resolveTtlMs(params.ttlMs, this.cfg.reservationTtlMs);
    const caps = parseCapAmounts(params);
    const expiresAtMs = nowMs + ttlMs;

    const txn = this.db.transaction(() => {
      // Reap expired pending reservations first
      this.db
        .prepare("UPDATE spend_reservations SET status = 'expired' WHERE status = 'pending' AND expires_at_ms <= ?")
        .run(nowMs);

      const existing = this.db.prepare('SELECT run_id FROM spend_reservations WHERE run_id = ?').get(runId);
      if (existing) {
        throw new Error(`Reservation already exists for runId "${runId}"`);
      }

      this.assertCapsSync(principal, vkId, caps, nowMs);

      this.db
        .prepare(
          `INSERT INTO spend_reservations
             (run_id, principal, vk_id, reserved_micros, status, created_at_ms, expires_at_ms)
           VALUES (?, ?, ?, ?, 'pending', ?, ?)`
        )
        .run(runId, principal, vkId, caps.amountMicros, nowMs, expiresAtMs);
    });
    txn.immediate();

    return {
      runId,
      reservedMicros: caps.amountMicros,
      reservedUsd: microsToUsd(caps.amountMicros),
      expiresAtMs
    };
  }

  async extendReservation(params: ExtendReservationParams): Promise<ReservationResult> {
    const principal = normalizePrincipal(params.principal);
    const vkId = normalizeVkId(params.vkId);
    const runId = normalizeRunId(params.runId);
    const nowMs = resolveNowMs(params.nowMs);
    const ttlMs = resolveTtlMs(params.ttlMs, this.cfg.reservationTtlMs);
    const caps = parseCapAmounts(params);
    const newExpiresAtMs = nowMs + ttlMs;

    const txn = this.db.transaction(() => {
      // Check kill switch first even if reservation expired
      const ks = this.checkKillSync(principal, vkId);
      if (ks.killed) {
        throw new GuardError('KILL_SWITCH_ACTIVE', `kill switch active for scope "${ks.scope}"${ks.reason ? `: ${ks.reason}` : ''}`);
      }

      const row = this.db.prepare('SELECT * FROM spend_reservations WHERE run_id = ?').get(runId) as
        | ReservationRow
        | undefined;
      if (!row || row.status !== 'pending') {
        throw new GuardError('DAILY_CAP_EXCEEDED', 'spend reservation missing or not pending');
      }
      if (row.principal !== principal || (row.vk_id ?? null) !== vkId) {
        throw new GuardError('DAILY_CAP_EXCEEDED', 'spend reservation scope mismatch');
      }
      if (row.expires_at_ms <= nowMs) {
        this.db.prepare("UPDATE spend_reservations SET status = 'expired' WHERE run_id = ? AND status = 'pending'").run(runId);
        throw new GuardError('DAILY_CAP_EXCEEDED', 'spend reservation expired');
      }

      // Reap other expired pending reservations
      this.db
        .prepare("UPDATE spend_reservations SET status = 'expired' WHERE status = 'pending' AND expires_at_ms <= ?")
        .run(nowMs);

      this.assertCapsSync(principal, vkId, caps, nowMs, runId);

      const effectiveExpiresAtMs = Math.max(row.expires_at_ms, newExpiresAtMs);
      this.db
        .prepare("UPDATE spend_reservations SET reserved_micros = ?, expires_at_ms = ? WHERE run_id = ? AND status = 'pending'")
        .run(caps.amountMicros, effectiveExpiresAtMs, runId);
      return effectiveExpiresAtMs;
    });
    const effectiveExpiresAtMs = txn.immediate();

    return {
      runId,
      reservedMicros: caps.amountMicros,
      reservedUsd: microsToUsd(caps.amountMicros),
      expiresAtMs: effectiveExpiresAtMs
    };
  }

  async commit(params: CommitParams): Promise<CommitResult> {
    const runId = normalizeRunId(params.runId);
    const actualMicros = usdToMicros(params.actualUsd, { allowZero: true });
    const nowMs = resolveNowMs(params.nowMs);

    const txn = this.db.transaction((): CommitResult => {
      const row = this.db.prepare('SELECT * FROM spend_reservations WHERE run_id = ?').get(runId) as
        | ReservationRow
        | undefined;
      if (!row) {
        throw new Error(`Reservation not found for runId "${runId}"`);
      }
      if (row.status === 'released') {
        throw new Error(`Cannot commit released reservation "${runId}"`);
      }
      if (row.status === 'committed') {
        const committed = row.actual_micros ?? 0;
        return {
          runId,
          actualMicros: committed,
          actualUsd: microsToUsd(committed),
          alreadyCommitted: true
        };
      }
      if (actualMicros > row.reserved_micros) {
        throw new Error(`Actual amount ${actualMicros} exceeds reserved amount ${row.reserved_micros}`);
      }
      this.db
        .prepare(
          `UPDATE spend_reservations
           SET status = 'committed', actual_micros = ?, committed_at_ms = ?
           WHERE run_id = ?`
        )
        .run(actualMicros, nowMs, runId);
      return {
        runId,
        actualMicros,
        actualUsd: microsToUsd(actualMicros),
        alreadyCommitted: false
      };
    });
    return txn.immediate();
  }

  async release(params: ReleaseParams): Promise<ReleaseResult> {
    const runId = normalizeRunId(params.runId);
    const nowMs = resolveNowMs(params.nowMs);
    const reason =
      typeof params.refundReason === 'string' && params.refundReason.trim().length > 0
        ? params.refundReason.trim()
        : null;
    const refundedMicros =
      params.refundedUsd === undefined ? 0 : usdToMicros(params.refundedUsd, { allowZero: true });

    const txn = this.db.transaction((): ReleaseResult => {
      const row = this.db.prepare('SELECT * FROM spend_reservations WHERE run_id = ?').get(runId) as
        | ReservationRow
        | undefined;
      if (!row || row.status === 'committed' || row.status === 'released') {
        return { released: false, refundRecorded: false };
      }

      this.db
        .prepare(
          `UPDATE spend_reservations
           SET status = 'released', released_at_ms = ?, refund_reason = ?
           WHERE run_id = ?`
        )
        .run(nowMs, reason, runId);

      let refundRecorded = false;
      if (reason !== null) {
        const ins = this.db
          .prepare(
            `INSERT OR IGNORE INTO refund_events
               (run_id, principal, vk_id, refunded_micros, reason, recorded_at_ms)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(runId, row.principal, row.vk_id, refundedMicros, reason, nowMs);
        refundRecorded = ins.changes > 0;
      }

      return { released: true, refundRecorded };
    });
    return txn.immediate();
  }

  async checkRefundAbuse(params: { principal: string; vkId?: string | null; nowMs?: number }): Promise<RefundAbuseStatus> {
    const principal = normalizePrincipal(params.principal);
    const nowMs = resolveNowMs(params.nowMs);
    return this.readPrincipalRefundAbuseSync(principal, nowMs);
  }

  async isKilled(params: { principal: string; vkId?: string | null }): Promise<KillSwitchCheckResult> {
    const principal = normalizePrincipal(params.principal);
    const vkId = normalizeVkId(params.vkId);
    return this.checkKillSync(principal, vkId);
  }

  async setKillSwitch(params: SetKillSwitchParams): Promise<KillSwitchRecord> {
    const scope = validateKillSwitchScope(params.scope);
    if (typeof params.active !== 'boolean') {
      throw new Error('active must be a boolean');
    }
    const reason =
      typeof params.reason === 'string' && params.reason.trim().length > 0 ? params.reason.trim() : null;
    const actor =
      typeof params.actor === 'string' && params.actor.trim().length > 0 ? params.actor.trim() : null;
    const nowMs = resolveNowMs(params.nowMs);

    const record: KillSwitchRecord = {
      scope,
      active: params.active,
      reason,
      actor,
      updated_at_ms: nowMs
    };

    const txn = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO kill_switches (scope, active, reason, actor, updated_at_ms)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(scope) DO UPDATE SET
             active = excluded.active,
             reason = excluded.reason,
             actor = excluded.actor,
             updated_at_ms = excluded.updated_at_ms`
        )
        .run(scope, params.active ? 1 : 0, reason, actor, nowMs);
    });
    txn.immediate();

    return record;
  }

  async listKillSwitches(params: { includeInactive?: boolean } = {}): Promise<KillSwitchRecord[]> {
    const sql = params.includeInactive
      ? 'SELECT scope, active, reason, actor, updated_at_ms FROM kill_switches ORDER BY scope ASC'
      : 'SELECT scope, active, reason, actor, updated_at_ms FROM kill_switches WHERE active = 1 ORDER BY scope ASC';
    const rows = this.db.prepare(sql).all() as KillSwitchRow[];
    return rows.map((r) => ({
      scope: r.scope,
      active: r.active === 1,
      reason: r.reason ?? null,
      actor: r.actor ?? null,
      updated_at_ms: r.updated_at_ms
    }));
  }

  async getPrincipalUsageMicros(principal: string, nowMs?: number): Promise<PrincipalUsageMicros> {
    const p = normalizePrincipal(principal);
    const resolvedNow = resolveNowMs(nowMs);
    const sums = this.sumPrincipalSync(p, resolvedNow);
    return {
      committedMicros: sums.committed,
      pendingMicros: sums.pending,
      totalMicros: sums.committed + sums.pending
    };
  }

  async getSpendSummary(params: SpendSummaryParams = {}): Promise<SpendSummaryResult> {
    const nowMs = resolveNowMs(params.nowMs);
    const cutoff = nowMs - ROLLING_WINDOW_MS;
    const limit = Math.min(200, Math.max(1, params.limit ?? 50));
    const activeKillSwitches = await this.listKillSwitches({ includeInactive: false });

    const result: SpendSummaryResult = {
      backend: this.backend,
      hard_max_daily_usd: HARD_MAX_DAILY_USD,
      as_of_ms: nowMs,
      active_kill_switches: activeKillSwitches
    };

    const buildPrincipalSummary = (principal: string): PrincipalSpendSummary => {
      const sums = this.sumPrincipalSync(principal, nowMs);
      const abuse = this.readPrincipalRefundAbuseSync(principal, nowMs);
      const ks = this.checkKillSync(principal, null);
      const usedMicros = sums.committed + sums.pending;
      const remainingMicros = Math.max(0, HARD_MAX_DAILY_MICROS - usedMicros);
      return {
        principal,
        committed_24h_usd: microsToUsd(sums.committed),
        pending_usd: microsToUsd(sums.pending),
        remaining_hard_daily_usd: microsToUsd(remainingMicros),
        refunds_24h_count: abuse.count24h,
        refunds_24h_usd: abuse.usd24h,
        refund_abuse_blocked: abuse.blocked,
        killed: ks.killed,
        kill_scope: ks.scope,
        kill_reason: ks.reason
      };
    };

    if (params.principal) {
      result.principal_summary = buildPrincipalSummary(params.principal);
    }

    if (params.vkId) {
      const sums = this.sumVkSync(params.vkId, nowMs);
      const refRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt, COALESCE(SUM(refunded_micros), 0) AS total
           FROM refund_events
           WHERE vk_id = ? AND recorded_at_ms > ?`
        )
        .get(params.vkId, cutoff) as { cnt: number; total: number };
      const globalKs = this.getActiveKillByScopeSync('*');
      const vkKs = this.getActiveKillByScopeSync(`vk:${params.vkId}`);
      const activeKs = globalKs ?? vkKs ?? null;
      result.vk_summary = {
        vk_id: params.vkId,
        committed_24h_usd: microsToUsd(sums.committed),
        pending_usd: microsToUsd(sums.pending),
        refunds_24h_count: refRow.cnt,
        refunds_24h_usd: microsToUsd(refRow.total),
        killed: activeKs !== null,
        kill_scope: activeKs?.scope ?? null,
        kill_reason: activeKs?.reason ?? null
      };
    }

    if (!params.principal && !params.vkId) {
      const principalRows = this.db
        .prepare(
          `SELECT DISTINCT principal FROM (
             SELECT principal FROM spend_reservations
             WHERE (status = 'committed' AND committed_at_ms > ?)
                OR (status = 'pending' AND expires_at_ms > ?)
             UNION
             SELECT principal FROM refund_events WHERE recorded_at_ms > ?
           ) ORDER BY principal ASC LIMIT ?`
        )
        .all(cutoff, nowMs, cutoff, limit) as { principal: string }[];

      const principals = principalRows.map((r) => buildPrincipalSummary(r.principal));
      let committedMicros = 0;
      let pendingMicros = 0;
      let refundsCount = 0;
      let refundsMicros = 0;
      for (const r of principalRows) {
        const s = this.sumPrincipalSync(r.principal, nowMs);
        committedMicros += s.committed;
        pendingMicros += s.pending;
        const refRow = this.db
          .prepare(
            `SELECT COUNT(*) AS cnt, COALESCE(SUM(refunded_micros), 0) AS total
             FROM refund_events
             WHERE principal = ? AND recorded_at_ms > ?`
          )
          .get(r.principal, cutoff) as { cnt: number; total: number };
        refundsCount += refRow.cnt;
        refundsMicros += refRow.total;
      }

      result.totals = {
        principals_count: principals.length,
        committed_24h_usd: microsToUsd(committedMicros),
        pending_usd: microsToUsd(pendingMicros),
        refunds_24h_count: refundsCount,
        refunds_24h_usd: microsToUsd(refundsMicros)
      };
      result.principals = principals;
    }

    return result;
  }

  async close(): Promise<void> {
    // Lifecycle of routerDb is owned by createRouterApp().shutdown()
  }
}

// =========================================================================
// Redis Backend (Opt-in via REDIS_URL) — Lua 5.1, zero cjson, zero TIME
// =========================================================================

const KS_KEY = `${REDIS_KEY_PREFIX}:ks`;
const KS_META_KEY = `${REDIS_KEY_PREFIX}:ks_meta`;
const PRINCIPALS_KEY = `${REDIS_KEY_PREFIX}:principals`;
const RES_TTL_MS = 172_800_000; // 48h retention for finalized reservation hashes

const resKeyFor = (runId: string) => `${REDIS_KEY_PREFIX}:res:${runId}`;
const pPendingKeyFor = (p: string) => `${REDIS_KEY_PREFIX}:p:${p}:pending`;
const pPendingAmtKeyFor = (p: string) => `${REDIS_KEY_PREFIX}:p:${p}:pending_amt`;
const pCommittedKeyFor = (p: string) => `${REDIS_KEY_PREFIX}:p:${p}:committed`;
const pCommittedAmtKeyFor = (p: string) => `${REDIS_KEY_PREFIX}:p:${p}:committed_amt`;
const pRefundsKeyFor = (p: string) => `${REDIS_KEY_PREFIX}:p:${p}:refunds`;
const pRefundAmtKeyFor = (p: string) => `${REDIS_KEY_PREFIX}:p:${p}:refund_amt`;

const vkPendingKeyFor = (vk: string) => `${REDIS_KEY_PREFIX}:vk:${vk || '_none'}:pending`;
const vkPendingAmtKeyFor = (vk: string) => `${REDIS_KEY_PREFIX}:vk:${vk || '_none'}:pending_amt`;
const vkCommittedKeyFor = (vk: string) => `${REDIS_KEY_PREFIX}:vk:${vk || '_none'}:committed`;
const vkCommittedAmtKeyFor = (vk: string) => `${REDIS_KEY_PREFIX}:vk:${vk || '_none'}:committed_amt`;
const vkRefundsKeyFor = (vk: string) => `${REDIS_KEY_PREFIX}:vk:${vk || '_none'}:refunds`;
const vkRefundAmtKeyFor = (vk: string) => `${REDIS_KEY_PREFIX}:vk:${vk || '_none'}:refund_amt`;

const PREFLIGHT_LUA = `
local ksKey = KEYS[1]
local pPendingKey = KEYS[2]
local pPendingAmtKey = KEYS[3]
local pCommittedKey = KEYS[4]
local pCommittedAmtKey = KEYS[5]
local pRefundsKey = KEYS[6]
local pRefundAmtKey = KEYS[7]
local vkPendingKey = KEYS[8]
local vkPendingAmtKey = KEYS[9]
local vkCommittedKey = KEYS[10]
local vkCommittedAmtKey = KEYS[11]

local principal = ARGV[1]
local vkId = ARGV[2]
local amountMicros = tonumber(ARGV[3])
local maxPerRun = tonumber(ARGV[4])
local principalLimit = tonumber(ARGV[5])
local vkLimit = tonumber(ARGV[6])
local refundCountLimit = tonumber(ARGV[7])
local refundUsdLimit = tonumber(ARGV[8])
local nowMs = tonumber(ARGV[9])
local windowMs = tonumber(ARGV[10])
local cutoff = nowMs - windowMs

if redis.call('HGET', ksKey, '*') == '1' then
  return {'ERR', 'KILL_SWITCH_ACTIVE', '*'}
end
if redis.call('HGET', ksKey, 'principal:' .. principal) == '1' then
  return {'ERR', 'KILL_SWITCH_ACTIVE', 'principal:' .. principal}
end
if vkId ~= '' and redis.call('HGET', ksKey, 'vk:' .. vkId) == '1' then
  return {'ERR', 'KILL_SWITCH_ACTIVE', 'vk:' .. vkId}
end

local function sumActive(zKey, hKey, minExclusive)
  local ids = redis.call('ZRANGEBYSCORE', zKey, '(' .. tostring(minExclusive), '+inf')
  local total = 0
  local count = 0
  local n = #ids
  local i = 1
  while i <= n do
    local j = i + 255
    if j > n then j = n end
    local vals = redis.call('HMGET', hKey, unpack(ids, i, j))
    for k = 1, #vals do
      local v = vals[k]
      if v then
        total = total + tonumber(v)
        count = count + 1
      end
    end
    i = j + 1
  end
  return count, total
end

local refCount, refSum = sumActive(pRefundsKey, pRefundAmtKey, cutoff)
if refCount >= refundCountLimit or refSum >= refundUsdLimit then
  return {'ERR', 'REFUND_ABUSE_CAP_EXCEEDED', tostring(refCount) .. ':' .. tostring(refSum)}
end

if maxPerRun >= 0 and amountMicros > maxPerRun then
  return {'ERR', 'RUN_CAP_EXCEEDED', tostring(amountMicros) .. ':' .. tostring(maxPerRun)}
end

local _, pPend = sumActive(pPendingKey, pPendingAmtKey, nowMs)
local _, pComm = sumActive(pCommittedKey, pCommittedAmtKey, cutoff)
if pPend + pComm + amountMicros > principalLimit then
  return {'ERR', 'DAILY_CAP_EXCEEDED', 'principal:' .. tostring(pPend + pComm + amountMicros) .. ':' .. tostring(principalLimit)}
end

if vkId ~= '' and vkLimit >= 0 then
  local _, vPend = sumActive(vkPendingKey, vkPendingAmtKey, nowMs)
  local _, vComm = sumActive(vkCommittedKey, vkCommittedAmtKey, cutoff)
  if vPend + vComm + amountMicros > vkLimit then
    return {'ERR', 'DAILY_CAP_EXCEEDED', 'vk:' .. tostring(vPend + vComm + amountMicros) .. ':' .. tostring(vkLimit)}
  end
end

return {'OK'}
`;

const RESERVE_LUA = `
local ksKey = KEYS[1]
local resKey = KEYS[2]
local principalsKey = KEYS[3]
local pPendingKey = KEYS[4]
local pPendingAmtKey = KEYS[5]
local pCommittedKey = KEYS[6]
local pCommittedAmtKey = KEYS[7]
local pRefundsKey = KEYS[8]
local pRefundAmtKey = KEYS[9]
local vkPendingKey = KEYS[10]
local vkPendingAmtKey = KEYS[11]
local vkCommittedKey = KEYS[12]
local vkCommittedAmtKey = KEYS[13]

local runId = ARGV[1]
local principal = ARGV[2]
local vkId = ARGV[3]
local amountMicros = tonumber(ARGV[4])
local maxPerRun = tonumber(ARGV[5])
local principalLimit = tonumber(ARGV[6])
local vkLimit = tonumber(ARGV[7])
local refundCountLimit = tonumber(ARGV[8])
local refundUsdLimit = tonumber(ARGV[9])
local nowMs = tonumber(ARGV[10])
local expiresAtMs = tonumber(ARGV[11])
local windowMs = tonumber(ARGV[12])
local cutoff = nowMs - windowMs

if redis.call('HGET', ksKey, '*') == '1' then
  return {'ERR', 'KILL_SWITCH_ACTIVE', '*'}
end
if redis.call('HGET', ksKey, 'principal:' .. principal) == '1' then
  return {'ERR', 'KILL_SWITCH_ACTIVE', 'principal:' .. principal}
end
if vkId ~= '' and redis.call('HGET', ksKey, 'vk:' .. vkId) == '1' then
  return {'ERR', 'KILL_SWITCH_ACTIVE', 'vk:' .. vkId}
end

local function reapLe(zKey, hKey, maxScore)
  local expired = redis.call('ZRANGEBYSCORE', zKey, '-inf', tostring(maxScore), 'LIMIT', 0, 256)
  if #expired > 0 then
    redis.call('ZREM', zKey, unpack(expired))
    redis.call('HDEL', hKey, unpack(expired))
  end
end

local function sumActive(zKey, hKey, minExclusive)
  local ids = redis.call('ZRANGEBYSCORE', zKey, '(' .. tostring(minExclusive), '+inf')
  local total = 0
  local count = 0
  local n = #ids
  local i = 1
  while i <= n do
    local j = i + 255
    if j > n then j = n end
    local vals = redis.call('HMGET', hKey, unpack(ids, i, j))
    for k = 1, #vals do
      local v = vals[k]
      if v then
        total = total + tonumber(v)
        count = count + 1
      end
    end
    i = j + 1
  end
  return count, total
end

reapLe(pRefundsKey, pRefundAmtKey, cutoff)
local refCount, refSum = sumActive(pRefundsKey, pRefundAmtKey, cutoff)
if refCount >= refundCountLimit or refSum >= refundUsdLimit then
  return {'ERR', 'REFUND_ABUSE_CAP_EXCEEDED', tostring(refCount) .. ':' .. tostring(refSum)}
end

reapLe(pPendingKey, pPendingAmtKey, nowMs)
reapLe(pCommittedKey, pCommittedAmtKey, cutoff)
if vkId ~= '' then
  reapLe(vkPendingKey, vkPendingAmtKey, nowMs)
  reapLe(vkCommittedKey, vkCommittedAmtKey, cutoff)
end

if redis.call('EXISTS', resKey) == 1 then
  return {'ERR', 'DUPLICATE_RUN_ID', 'reservation already exists'}
end

if maxPerRun >= 0 and amountMicros > maxPerRun then
  return {'ERR', 'RUN_CAP_EXCEEDED', tostring(amountMicros) .. ':' .. tostring(maxPerRun)}
end

local _, pPend = sumActive(pPendingKey, pPendingAmtKey, nowMs)
local _, pComm = sumActive(pCommittedKey, pCommittedAmtKey, cutoff)
if pPend + pComm + amountMicros > principalLimit then
  return {'ERR', 'DAILY_CAP_EXCEEDED', 'principal:' .. tostring(pPend + pComm + amountMicros) .. ':' .. tostring(principalLimit)}
end

if vkId ~= '' and vkLimit >= 0 then
  local _, vPend = sumActive(vkPendingKey, vkPendingAmtKey, nowMs)
  local _, vComm = sumActive(vkCommittedKey, vkCommittedAmtKey, cutoff)
  if vPend + vComm + amountMicros > vkLimit then
    return {'ERR', 'DAILY_CAP_EXCEEDED', 'vk:' .. tostring(vPend + vComm + amountMicros) .. ':' .. tostring(vkLimit)}
  end
end

redis.call('HSET', resKey,
  'principal', principal,
  'vk_id', vkId,
  'reserved_micros', tostring(amountMicros),
  'status', 'pending',
  'created_at_ms', tostring(nowMs),
  'expires_at_ms', tostring(expiresAtMs)
)
redis.call('PEXPIRE', resKey, math.max(${RES_TTL_MS}, (expiresAtMs - nowMs) + ${RES_TTL_MS}))
redis.call('SADD', principalsKey, principal)
redis.call('ZADD', pPendingKey, expiresAtMs, runId)
redis.call('HSET', pPendingAmtKey, runId, tostring(amountMicros))
if vkId ~= '' then
  redis.call('ZADD', vkPendingKey, expiresAtMs, runId)
  redis.call('HSET', vkPendingAmtKey, runId, tostring(amountMicros))
end

return {'OK', tostring(expiresAtMs)}
`;

const EXTEND_LUA = `
local ksKey = KEYS[1]
local resKey = KEYS[2]
local pPendingKey = KEYS[3]
local pPendingAmtKey = KEYS[4]
local pCommittedKey = KEYS[5]
local pCommittedAmtKey = KEYS[6]
local pRefundsKey = KEYS[7]
local pRefundAmtKey = KEYS[8]
local vkPendingKey = KEYS[9]
local vkPendingAmtKey = KEYS[10]
local vkCommittedKey = KEYS[11]
local vkCommittedAmtKey = KEYS[12]

local runId = ARGV[1]
local principal = ARGV[2]
local vkId = ARGV[3]
local amountMicros = tonumber(ARGV[4])
local maxPerRun = tonumber(ARGV[5])
local principalLimit = tonumber(ARGV[6])
local vkLimit = tonumber(ARGV[7])
local refundCountLimit = tonumber(ARGV[8])
local refundUsdLimit = tonumber(ARGV[9])
local nowMs = tonumber(ARGV[10])
local newExpiresAtMs = tonumber(ARGV[11])
local windowMs = tonumber(ARGV[12])
local cutoff = nowMs - windowMs

if redis.call('HGET', ksKey, '*') == '1' then
  return {'ERR', 'KILL_SWITCH_ACTIVE', '*'}
end
if redis.call('HGET', ksKey, 'principal:' .. principal) == '1' then
  return {'ERR', 'KILL_SWITCH_ACTIVE', 'principal:' .. principal}
end
if vkId ~= '' and redis.call('HGET', ksKey, 'vk:' .. vkId) == '1' then
  return {'ERR', 'KILL_SWITCH_ACTIVE', 'vk:' .. vkId}
end

local status = redis.call('HGET', resKey, 'status')
if status ~= 'pending' then
  return {'ERR', 'DAILY_CAP_EXCEEDED', 'reservation missing or not pending'}
end
local storedPrincipal = redis.call('HGET', resKey, 'principal')
local storedVkId = redis.call('HGET', resKey, 'vk_id') or ''
if storedPrincipal ~= principal or storedVkId ~= vkId then
  return {'ERR', 'DAILY_CAP_EXCEEDED', 'reservation scope mismatch'}
end
local expiresAtMs = tonumber(redis.call('HGET', resKey, 'expires_at_ms') or '0')
if expiresAtMs <= nowMs then
  redis.call('HSET', resKey, 'status', 'expired')
  redis.call('PEXPIRE', resKey, ${RES_TTL_MS})
  redis.call('ZREM', pPendingKey, runId)
  redis.call('HDEL', pPendingAmtKey, runId)
  if vkId ~= '' then
    redis.call('ZREM', vkPendingKey, runId)
    redis.call('HDEL', vkPendingAmtKey, runId)
  end
  return {'ERR', 'DAILY_CAP_EXCEEDED', 'reservation expired'}
end

local function reapLe(zKey, hKey, maxScore)
  local expired = redis.call('ZRANGEBYSCORE', zKey, '-inf', tostring(maxScore), 'LIMIT', 0, 256)
  if #expired > 0 then
    redis.call('ZREM', zKey, unpack(expired))
    redis.call('HDEL', hKey, unpack(expired))
  end
end

local function sumActiveExcluding(zKey, hKey, minExclusive, excludeId)
  local ids = redis.call('ZRANGEBYSCORE', zKey, '(' .. tostring(minExclusive), '+inf')
  local total = 0
  local count = 0
  local n = #ids
  local i = 1
  while i <= n do
    local j = i + 255
    if j > n then j = n end
    local vals = redis.call('HMGET', hKey, unpack(ids, i, j))
    for k = 1, #vals do
      local id = ids[i + k - 1]
      local v = vals[k]
      if id ~= excludeId and v then
        total = total + tonumber(v)
        count = count + 1
      end
    end
    i = j + 1
  end
  return count, total
end

reapLe(pRefundsKey, pRefundAmtKey, cutoff)
local refCount, refSum = sumActiveExcluding(pRefundsKey, pRefundAmtKey, cutoff, '')
if refCount >= refundCountLimit or refSum >= refundUsdLimit then
  return {'ERR', 'REFUND_ABUSE_CAP_EXCEEDED', tostring(refCount) .. ':' .. tostring(refSum)}
end

reapLe(pPendingKey, pPendingAmtKey, nowMs)
reapLe(pCommittedKey, pCommittedAmtKey, cutoff)
if vkId ~= '' then
  reapLe(vkPendingKey, vkPendingAmtKey, nowMs)
  reapLe(vkCommittedKey, vkCommittedAmtKey, cutoff)
end

if maxPerRun >= 0 and amountMicros > maxPerRun then
  return {'ERR', 'RUN_CAP_EXCEEDED', tostring(amountMicros) .. ':' .. tostring(maxPerRun)}
end

local _, pPend = sumActiveExcluding(pPendingKey, pPendingAmtKey, nowMs, runId)
local _, pComm = sumActiveExcluding(pCommittedKey, pCommittedAmtKey, cutoff, '')
if pPend + pComm + amountMicros > principalLimit then
  return {'ERR', 'DAILY_CAP_EXCEEDED', 'principal:' .. tostring(pPend + pComm + amountMicros) .. ':' .. tostring(principalLimit)}
end

if vkId ~= '' and vkLimit >= 0 then
  local _, vPend = sumActiveExcluding(vkPendingKey, vkPendingAmtKey, nowMs, runId)
  local _, vComm = sumActiveExcluding(vkCommittedKey, vkCommittedAmtKey, cutoff, '')
  if vPend + vComm + amountMicros > vkLimit then
    return {'ERR', 'DAILY_CAP_EXCEEDED', 'vk:' .. tostring(vPend + vComm + amountMicros) .. ':' .. tostring(vkLimit)}
  end
end

local effectiveExpiresAtMs = math.max(expiresAtMs, newExpiresAtMs)
redis.call('HSET', resKey, 'expires_at_ms', tostring(effectiveExpiresAtMs), 'reserved_micros', tostring(amountMicros))
redis.call('PEXPIRE', resKey, math.max(${RES_TTL_MS}, (effectiveExpiresAtMs - nowMs) + ${RES_TTL_MS}))
redis.call('ZADD', pPendingKey, effectiveExpiresAtMs, runId)
redis.call('HSET', pPendingAmtKey, runId, tostring(amountMicros))
if vkId ~= '' then
  redis.call('ZADD', vkPendingKey, effectiveExpiresAtMs, runId)
  redis.call('HSET', vkPendingAmtKey, runId, tostring(amountMicros))
end

return {'OK', tostring(effectiveExpiresAtMs)}
`;

const COMMIT_LUA = `
local resKey = KEYS[1]
local principalsKey = KEYS[2]
local pPendingKey = KEYS[3]
local pPendingAmtKey = KEYS[4]
local pCommittedKey = KEYS[5]
local pCommittedAmtKey = KEYS[6]
local vkPendingKey = KEYS[7]
local vkPendingAmtKey = KEYS[8]
local vkCommittedKey = KEYS[9]
local vkCommittedAmtKey = KEYS[10]

local runId = ARGV[1]
local actualMicros = tonumber(ARGV[2])
local nowMs = tonumber(ARGV[3])

local status = redis.call('HGET', resKey, 'status')
if not status then
  return {'ERR', 'NOT_FOUND', 'reservation not found'}
end
if status == 'released' then
  return {'ERR', 'RELEASED', 'cannot commit released reservation'}
end
if status == 'committed' then
  return {'OK', '1', redis.call('HGET', resKey, 'actual_micros') or '0'}
end

local reservedMicros = tonumber(redis.call('HGET', resKey, 'reserved_micros') or '0')
if actualMicros > reservedMicros then
  return {'ERR', 'ACTUAL_EXCEEDS_RESERVED', tostring(actualMicros) .. ':' .. tostring(reservedMicros)}
end

local principal = redis.call('HGET', resKey, 'principal')
local vkId = redis.call('HGET', resKey, 'vk_id') or ''

redis.call('ZREM', pPendingKey, runId)
redis.call('HDEL', pPendingAmtKey, runId)
redis.call('ZADD', pCommittedKey, nowMs, runId)
redis.call('HSET', pCommittedAmtKey, runId, tostring(actualMicros))
redis.call('SADD', principalsKey, principal)
if vkId ~= '' then
  redis.call('ZREM', vkPendingKey, runId)
  redis.call('HDEL', vkPendingAmtKey, runId)
  redis.call('ZADD', vkCommittedKey, nowMs, runId)
  redis.call('HSET', vkCommittedAmtKey, runId, tostring(actualMicros))
end

redis.call('HSET', resKey,
  'status', 'committed',
  'actual_micros', tostring(actualMicros),
  'committed_at_ms', tostring(nowMs)
)
redis.call('PEXPIRE', resKey, ${RES_TTL_MS})

return {'OK', '0', tostring(actualMicros)}
`;

const RELEASE_LUA = `
local resKey = KEYS[1]
local pPendingKey = KEYS[2]
local pPendingAmtKey = KEYS[3]
local pRefundsKey = KEYS[4]
local pRefundAmtKey = KEYS[5]
local vkPendingKey = KEYS[6]
local vkPendingAmtKey = KEYS[7]
local vkRefundsKey = KEYS[8]
local vkRefundAmtKey = KEYS[9]

local runId = ARGV[1]
local refundReason = ARGV[2]
local refundedMicros = ARGV[3]
local nowMs = tonumber(ARGV[4])

local status = redis.call('HGET', resKey, 'status')
if not status or status == 'committed' or status == 'released' then
  return {'OK', '0', '0'}
end

local vkId = redis.call('HGET', resKey, 'vk_id') or ''

redis.call('ZREM', pPendingKey, runId)
redis.call('HDEL', pPendingAmtKey, runId)
if vkId ~= '' then
  redis.call('ZREM', vkPendingKey, runId)
  redis.call('HDEL', vkPendingAmtKey, runId)
end

redis.call('HSET', resKey, 'status', 'released', 'released_at_ms', tostring(nowMs))
if refundReason ~= '' then
  redis.call('HSET', resKey, 'refund_reason', refundReason)
end

local refundRecorded = '0'
if refundReason ~= '' then
  if redis.call('HEXISTS', pRefundAmtKey, runId) == 0 then
    redis.call('ZADD', pRefundsKey, nowMs, runId)
    redis.call('HSET', pRefundAmtKey, runId, refundedMicros)
    if vkId ~= '' then
      redis.call('ZADD', vkRefundsKey, nowMs, runId)
      redis.call('HSET', vkRefundAmtKey, runId, refundedMicros)
    end
    refundRecorded = '1'
  end
end

redis.call('PEXPIRE', resKey, ${RES_TTL_MS})

return {'OK', '1', refundRecorded}
`;

const REFUND_ABUSE_LUA = `
local pRefundsKey = KEYS[1]
local pRefundAmtKey = KEYS[2]
local nowMs = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local cutoff = nowMs - windowMs

local function sumActive(zKey, hKey, minExclusive)
  local ids = redis.call('ZRANGEBYSCORE', zKey, '(' .. tostring(minExclusive), '+inf')
  local total = 0
  local count = 0
  local n = #ids
  local i = 1
  while i <= n do
    local j = i + 255
    if j > n then j = n end
    local vals = redis.call('HMGET', hKey, unpack(ids, i, j))
    for k = 1, #vals do
      local v = vals[k]
      if v then
        total = total + tonumber(v)
        count = count + 1
      end
    end
    i = j + 1
  end
  return count, total
end

local count, total = sumActive(pRefundsKey, pRefundAmtKey, cutoff)
return {tostring(count), tostring(total)}
`;

const SCOPE_STATS_LUA = `
local pendingKey = KEYS[1]
local pendingAmtKey = KEYS[2]
local committedKey = KEYS[3]
local committedAmtKey = KEYS[4]
local refundsKey = KEYS[5]
local refundAmtKey = KEYS[6]
local nowMs = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local cutoff = nowMs - windowMs

local function sumActive(zKey, hKey, minExclusive)
  local ids = redis.call('ZRANGEBYSCORE', zKey, '(' .. tostring(minExclusive), '+inf')
  local total = 0
  local count = 0
  local n = #ids
  local i = 1
  while i <= n do
    local j = i + 255
    if j > n then j = n end
    local vals = redis.call('HMGET', hKey, unpack(ids, i, j))
    for k = 1, #vals do
      local v = vals[k]
      if v then
        total = total + tonumber(v)
        count = count + 1
      end
    end
    i = j + 1
  end
  return count, total
end

local _, pendSum = sumActive(pendingKey, pendingAmtKey, nowMs)
local _, commSum = sumActive(committedKey, committedAmtKey, cutoff)
local refCount, refSum = sumActive(refundsKey, refundAmtKey, cutoff)
return {tostring(commSum), tostring(pendSum), tostring(refCount), tostring(refSum)}
`;

export const LUA_SCRIPTS = Object.freeze({
  PREFLIGHT_LUA,
  RESERVE_LUA,
  EXTEND_LUA,
  COMMIT_LUA,
  RELEASE_LUA,
  REFUND_ABUSE_LUA,
  SCOPE_STATS_LUA
});

function parseKillMeta(raw: string | undefined): KillSwitchRecord | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as Partial<KillSwitchRecord>;
    if (typeof obj.scope !== 'string' || typeof obj.active !== 'boolean' || typeof obj.updated_at_ms !== 'number') {
      return null;
    }
    return {
      scope: obj.scope,
      active: obj.active,
      reason: typeof obj.reason === 'string' ? obj.reason : null,
      actor: typeof obj.actor === 'string' ? obj.actor : null,
      updated_at_ms: obj.updated_at_ms
    };
  } catch {
    return null;
  }
}

function throwLuaError(code: string, detail: string): never {
  if (code === 'KILL_SWITCH_ACTIVE') {
    throw new GuardError('KILL_SWITCH_ACTIVE', `kill switch active for scope "${detail}"`);
  }
  if (code === 'REFUND_ABUSE_CAP_EXCEEDED') {
    throw new GuardError('REFUND_ABUSE_CAP_EXCEEDED', `rolling 24h refund abuse cap exceeded (${detail})`);
  }
  if (code === 'RUN_CAP_EXCEEDED') {
    throw new GuardError('RUN_CAP_EXCEEDED', `charge exceeds per-run cap (${detail})`);
  }
  if (code === 'DAILY_CAP_EXCEEDED') {
    throw new GuardError('DAILY_CAP_EXCEEDED', `charge exceeds rolling 24h daily cap (${detail})`);
  }
  throw new Error(`${code}: ${detail}`);
}

export class RedisSpendCapStore implements SpendCapStore {
  readonly backend = 'redis' as const;
  private readonly client: RedisClient;
  private readonly cfg: ReturnType<typeof resolveStoreConfig>;

  constructor(client: RedisClient, config?: SpendCapStoreConfig) {
    this.client = client;
    this.cfg = resolveStoreConfig(config);
  }

  async preflight(params: PreflightParams): Promise<void> {
    const principal = normalizePrincipal(params.principal);
    const vkId = normalizeVkId(params.vkId) ?? '';
    const nowMs = resolveNowMs(params.nowMs);
    const caps = parseCapAmounts(params);

    const res = (await this.client.eval(
      PREFLIGHT_LUA,
      [
        KS_KEY,
        pPendingKeyFor(principal),
        pPendingAmtKeyFor(principal),
        pCommittedKeyFor(principal),
        pCommittedAmtKeyFor(principal),
        pRefundsKeyFor(principal),
        pRefundAmtKeyFor(principal),
        vkPendingKeyFor(vkId),
        vkPendingAmtKeyFor(vkId),
        vkCommittedKeyFor(vkId),
        vkCommittedAmtKeyFor(vkId)
      ],
      [
        principal,
        vkId,
        String(caps.amountMicros),
        String(caps.maxPerRunMicros ?? -1),
        String(caps.principalLimitMicros),
        String(caps.vkLimitMicros ?? -1),
        String(this.cfg.maxDailyRefundCount),
        String(this.cfg.maxDailyRefundMicros),
        String(nowMs),
        String(ROLLING_WINDOW_MS)
      ]
    )) as string[];

    if (!Array.isArray(res) || res[0] !== 'OK') {
      throwLuaError(String(res?.[1] ?? 'REDIS_ERROR'), String(res?.[2] ?? 'preflight failed'));
    }
  }

  async reserve(params: ReserveParams): Promise<ReservationResult> {
    const principal = normalizePrincipal(params.principal);
    const vkId = normalizeVkId(params.vkId) ?? '';
    const runId = normalizeRunId(params.runId);
    const nowMs = resolveNowMs(params.nowMs);
    const ttlMs = resolveTtlMs(params.ttlMs, this.cfg.reservationTtlMs);
    const caps = parseCapAmounts(params);
    const expiresAtMs = nowMs + ttlMs;

    const res = (await this.client.eval(
      RESERVE_LUA,
      [
        KS_KEY,
        resKeyFor(runId),
        PRINCIPALS_KEY,
        pPendingKeyFor(principal),
        pPendingAmtKeyFor(principal),
        pCommittedKeyFor(principal),
        pCommittedAmtKeyFor(principal),
        pRefundsKeyFor(principal),
        pRefundAmtKeyFor(principal),
        vkPendingKeyFor(vkId),
        vkPendingAmtKeyFor(vkId),
        vkCommittedKeyFor(vkId),
        vkCommittedAmtKeyFor(vkId)
      ],
      [
        runId,
        principal,
        vkId,
        String(caps.amountMicros),
        String(caps.maxPerRunMicros ?? -1),
        String(caps.principalLimitMicros),
        String(caps.vkLimitMicros ?? -1),
        String(this.cfg.maxDailyRefundCount),
        String(this.cfg.maxDailyRefundMicros),
        String(nowMs),
        String(expiresAtMs),
        String(ROLLING_WINDOW_MS)
      ]
    )) as string[];

    if (!Array.isArray(res) || res[0] !== 'OK') {
      throwLuaError(String(res?.[1] ?? 'REDIS_ERROR'), String(res?.[2] ?? 'reserve failed'));
    }

    return {
      runId,
      reservedMicros: caps.amountMicros,
      reservedUsd: microsToUsd(caps.amountMicros),
      expiresAtMs
    };
  }

  async extendReservation(params: ExtendReservationParams): Promise<ReservationResult> {
    const principal = normalizePrincipal(params.principal);
    const vkId = normalizeVkId(params.vkId) ?? '';
    const runId = normalizeRunId(params.runId);
    const nowMs = resolveNowMs(params.nowMs);
    const ttlMs = resolveTtlMs(params.ttlMs, this.cfg.reservationTtlMs);
    const caps = parseCapAmounts(params);
    const newExpiresAtMs = nowMs + ttlMs;

    const res = (await this.client.eval(
      EXTEND_LUA,
      [
        KS_KEY,
        resKeyFor(runId),
        pPendingKeyFor(principal),
        pPendingAmtKeyFor(principal),
        pCommittedKeyFor(principal),
        pCommittedAmtKeyFor(principal),
        pRefundsKeyFor(principal),
        pRefundAmtKeyFor(principal),
        vkPendingKeyFor(vkId),
        vkPendingAmtKeyFor(vkId),
        vkCommittedKeyFor(vkId),
        vkCommittedAmtKeyFor(vkId)
      ],
      [
        runId,
        principal,
        vkId,
        String(caps.amountMicros),
        String(caps.maxPerRunMicros ?? -1),
        String(caps.principalLimitMicros),
        String(caps.vkLimitMicros ?? -1),
        String(this.cfg.maxDailyRefundCount),
        String(this.cfg.maxDailyRefundMicros),
        String(nowMs),
        String(newExpiresAtMs),
        String(ROLLING_WINDOW_MS)
      ]
    )) as string[];

    if (!Array.isArray(res) || res[0] !== 'OK') {
      throwLuaError(String(res?.[1] ?? 'REDIS_ERROR'), String(res?.[2] ?? 'extend failed'));
    }

    const effectiveExpiresAtMs = Number(res[1]);
    return {
      runId,
      reservedMicros: caps.amountMicros,
      reservedUsd: microsToUsd(caps.amountMicros),
      expiresAtMs: Number.isFinite(effectiveExpiresAtMs) ? effectiveExpiresAtMs : newExpiresAtMs
    };
  }

  async commit(params: CommitParams): Promise<CommitResult> {
    const runId = normalizeRunId(params.runId);
    const actualMicros = usdToMicros(params.actualUsd, { allowZero: true });
    const nowMs = resolveNowMs(params.nowMs);

    const existing = await this.client.hgetall(resKeyFor(runId));
    if (!existing || !existing.status || !existing.principal) {
      throw new Error(`Reservation not found for runId "${runId}"`);
    }
    const principal = existing.principal;
    const vkId = existing.vk_id ?? '';

    const res = (await this.client.eval(
      COMMIT_LUA,
      [
        resKeyFor(runId),
        PRINCIPALS_KEY,
        pPendingKeyFor(principal),
        pPendingAmtKeyFor(principal),
        pCommittedKeyFor(principal),
        pCommittedAmtKeyFor(principal),
        vkPendingKeyFor(vkId),
        vkPendingAmtKeyFor(vkId),
        vkCommittedKeyFor(vkId),
        vkCommittedAmtKeyFor(vkId)
      ],
      [runId, String(actualMicros), String(nowMs)]
    )) as string[];

    if (!Array.isArray(res) || res[0] !== 'OK') {
      throwLuaError(String(res?.[1] ?? 'REDIS_ERROR'), String(res?.[2] ?? 'commit failed'));
    }

    const alreadyCommitted = res[1] === '1';
    const committedMicros = Number(res[2]);
    return {
      runId,
      actualMicros: committedMicros,
      actualUsd: microsToUsd(committedMicros),
      alreadyCommitted
    };
  }

  async release(params: ReleaseParams): Promise<ReleaseResult> {
    const runId = normalizeRunId(params.runId);
    const nowMs = resolveNowMs(params.nowMs);
    const reason =
      typeof params.refundReason === 'string' && params.refundReason.trim().length > 0
        ? params.refundReason.trim()
        : '';
    const refundedMicros =
      params.refundedUsd === undefined ? 0 : usdToMicros(params.refundedUsd, { allowZero: true });

    const existing = await this.client.hgetall(resKeyFor(runId));
    if (!existing || !existing.status || !existing.principal) {
      return { released: false, refundRecorded: false };
    }
    const principal = existing.principal;
    const vkId = existing.vk_id ?? '';

    const res = (await this.client.eval(
      RELEASE_LUA,
      [
        resKeyFor(runId),
        pPendingKeyFor(principal),
        pPendingAmtKeyFor(principal),
        pRefundsKeyFor(principal),
        pRefundAmtKeyFor(principal),
        vkPendingKeyFor(vkId),
        vkPendingAmtKeyFor(vkId),
        vkRefundsKeyFor(vkId),
        vkRefundAmtKeyFor(vkId)
      ],
      [runId, reason, String(refundedMicros), String(nowMs)]
    )) as string[];

    if (!Array.isArray(res) || res[0] !== 'OK') {
      throw new Error('Redis release failed');
    }
    return {
      released: res[1] === '1',
      refundRecorded: res[2] === '1'
    };
  }

  async checkRefundAbuse(params: { principal: string; vkId?: string | null; nowMs?: number }): Promise<RefundAbuseStatus> {
    const principal = normalizePrincipal(params.principal);
    const nowMs = resolveNowMs(params.nowMs);
    const res = (await this.client.eval(
      REFUND_ABUSE_LUA,
      [pRefundsKeyFor(principal), pRefundAmtKeyFor(principal)],
      [String(nowMs), String(ROLLING_WINDOW_MS)]
    )) as string[];
    const count24h = Number(res?.[0] ?? 0);
    const totalMicros = Number(res?.[1] ?? 0);
    return {
      blocked: count24h >= this.cfg.maxDailyRefundCount || totalMicros >= this.cfg.maxDailyRefundMicros,
      count24h,
      usd24h: microsToUsd(totalMicros),
      limitCount: this.cfg.maxDailyRefundCount,
      limitUsd: this.cfg.maxDailyRefundUsd
    };
  }

  async isKilled(params: { principal: string; vkId?: string | null }): Promise<KillSwitchCheckResult> {
    // Never cache kill switches in-process on Redis backend — always read live from Redis.
    const principal = normalizePrincipal(params.principal);
    const vkId = normalizeVkId(params.vkId);
    const ksMap = await this.client.hgetall(KS_KEY);

    let matchedScope: string | null = null;
    if (ksMap['*'] === '1') {
      matchedScope = '*';
    } else if (ksMap[`principal:${principal}`] === '1') {
      matchedScope = `principal:${principal}`;
    } else if (vkId && ksMap[`vk:${vkId}`] === '1') {
      matchedScope = `vk:${vkId}`;
    }

    if (!matchedScope) {
      return { killed: false, scope: null, reason: null };
    }

    const metaMap = await this.client.hgetall(KS_META_KEY);
    const meta = parseKillMeta(metaMap[matchedScope]);
    return { killed: true, scope: matchedScope, reason: meta?.reason ?? null };
  }

  async setKillSwitch(params: SetKillSwitchParams): Promise<KillSwitchRecord> {
    const scope = validateKillSwitchScope(params.scope);
    if (typeof params.active !== 'boolean') {
      throw new Error('active must be a boolean');
    }
    const reason =
      typeof params.reason === 'string' && params.reason.trim().length > 0 ? params.reason.trim() : null;
    const actor =
      typeof params.actor === 'string' && params.actor.trim().length > 0 ? params.actor.trim() : null;
    const nowMs = resolveNowMs(params.nowMs);

    const record: KillSwitchRecord = {
      scope,
      active: params.active,
      reason,
      actor,
      updated_at_ms: nowMs
    };

    await this.client.hset(KS_META_KEY, scope, JSON.stringify(record));
    if (params.active) {
      await this.client.hset(KS_KEY, scope, '1');
    } else {
      await this.client.hdel(KS_KEY, scope);
    }
    return record;
  }

  async listKillSwitches(params: { includeInactive?: boolean } = {}): Promise<KillSwitchRecord[]> {
    const [ksMap, metaMap] = await Promise.all([
      this.client.hgetall(KS_KEY),
      this.client.hgetall(KS_META_KEY)
    ]);

    const records = new Map<string, KillSwitchRecord>();
    for (const [scope, raw] of Object.entries(metaMap)) {
      const parsed = parseKillMeta(raw);
      if (parsed) {
        records.set(scope, { ...parsed, active: ksMap[scope] === '1' });
      }
    }
    for (const [scope, val] of Object.entries(ksMap)) {
      if (val === '1' && !records.has(scope)) {
        records.set(scope, { scope, active: true, reason: null, actor: null, updated_at_ms: 0 });
      }
    }

    const out = Array.from(records.values())
      .filter((r) => (params.includeInactive ? true : r.active))
      .sort((a, b) => a.scope.localeCompare(b.scope));
    return out;
  }

  private async readScopeStats(
    keys: [string, string, string, string, string, string],
    nowMs: number
  ): Promise<{ committed: number; pending: number; refundsCount: number; refundsMicros: number }> {
    const res = (await this.client.eval(SCOPE_STATS_LUA, keys, [String(nowMs), String(ROLLING_WINDOW_MS)])) as string[];
    return {
      committed: Number(res?.[0] ?? 0),
      pending: Number(res?.[1] ?? 0),
      refundsCount: Number(res?.[2] ?? 0),
      refundsMicros: Number(res?.[3] ?? 0)
    };
  }

  async getPrincipalUsageMicros(principal: string, nowMs?: number): Promise<PrincipalUsageMicros> {
    const p = normalizePrincipal(principal);
    const resolvedNow = resolveNowMs(nowMs);
    const raw = await this.readScopeStats(
      [
        pPendingKeyFor(p),
        pPendingAmtKeyFor(p),
        pCommittedKeyFor(p),
        pCommittedAmtKeyFor(p),
        pRefundsKeyFor(p),
        pRefundAmtKeyFor(p)
      ],
      resolvedNow
    );
    return {
      committedMicros: raw.committed,
      pendingMicros: raw.pending,
      totalMicros: raw.committed + raw.pending
    };
  }

  async getSpendSummary(params: SpendSummaryParams = {}): Promise<SpendSummaryResult> {
    const nowMs = resolveNowMs(params.nowMs);
    const limit = Math.min(200, Math.max(1, params.limit ?? 50));
    const activeKillSwitches = await this.listKillSwitches({ includeInactive: false });
    const activeKsByScope = new Map(activeKillSwitches.map((k) => [k.scope, k]));

    const result: SpendSummaryResult = {
      backend: this.backend,
      hard_max_daily_usd: HARD_MAX_DAILY_USD,
      as_of_ms: nowMs,
      active_kill_switches: activeKillSwitches
    };

    const buildPrincipalSummary = async (principal: string): Promise<{ summary: PrincipalSpendSummary; raw: { committed: number; pending: number; refundsCount: number; refundsMicros: number } }> => {
      const raw = await this.readScopeStats(
        [
          pPendingKeyFor(principal),
          pPendingAmtKeyFor(principal),
          pCommittedKeyFor(principal),
          pCommittedAmtKeyFor(principal),
          pRefundsKeyFor(principal),
          pRefundAmtKeyFor(principal)
        ],
        nowMs
      );
      const ks = activeKsByScope.get('*') ?? activeKsByScope.get(`principal:${principal}`) ?? null;
      const usedMicros = raw.committed + raw.pending;
      const remainingMicros = Math.max(0, HARD_MAX_DAILY_MICROS - usedMicros);
      return {
        raw,
        summary: {
          principal,
          committed_24h_usd: microsToUsd(raw.committed),
          pending_usd: microsToUsd(raw.pending),
          remaining_hard_daily_usd: microsToUsd(remainingMicros),
          refunds_24h_count: raw.refundsCount,
          refunds_24h_usd: microsToUsd(raw.refundsMicros),
          refund_abuse_blocked:
            raw.refundsCount >= this.cfg.maxDailyRefundCount ||
            raw.refundsMicros >= this.cfg.maxDailyRefundMicros,
          killed: ks !== null,
          kill_scope: ks?.scope ?? null,
          kill_reason: ks?.reason ?? null
        }
      };
    };

    if (params.principal) {
      result.principal_summary = (await buildPrincipalSummary(params.principal)).summary;
    }

    if (params.vkId) {
      const raw = await this.readScopeStats(
        [
          vkPendingKeyFor(params.vkId),
          vkPendingAmtKeyFor(params.vkId),
          vkCommittedKeyFor(params.vkId),
          vkCommittedAmtKeyFor(params.vkId),
          vkRefundsKeyFor(params.vkId),
          vkRefundAmtKeyFor(params.vkId)
        ],
        nowMs
      );
      const ks = activeKsByScope.get('*') ?? activeKsByScope.get(`vk:${params.vkId}`) ?? null;
      result.vk_summary = {
        vk_id: params.vkId,
        committed_24h_usd: microsToUsd(raw.committed),
        pending_usd: microsToUsd(raw.pending),
        refunds_24h_count: raw.refundsCount,
        refunds_24h_usd: microsToUsd(raw.refundsMicros),
        killed: ks !== null,
        kill_scope: ks?.scope ?? null,
        kill_reason: ks?.reason ?? null
      };
    }

    if (!params.principal && !params.vkId) {
      const allPrincipals = (await this.client.smembers(PRINCIPALS_KEY)).sort();
      const principals: PrincipalSpendSummary[] = [];
      let committedMicros = 0;
      let pendingMicros = 0;
      let refundsCount = 0;
      let refundsMicros = 0;

      for (const p of allPrincipals) {
        const { summary, raw } = await buildPrincipalSummary(p);
        if (raw.committed === 0 && raw.pending === 0 && raw.refundsCount === 0) continue;
        principals.push(summary);
        committedMicros += raw.committed;
        pendingMicros += raw.pending;
        refundsCount += raw.refundsCount;
        refundsMicros += raw.refundsMicros;
        if (principals.length >= limit) break;
      }

      result.totals = {
        principals_count: principals.length,
        committed_24h_usd: microsToUsd(committedMicros),
        pending_usd: microsToUsd(pendingMicros),
        refunds_24h_count: refundsCount,
        refunds_24h_usd: microsToUsd(refundsMicros)
      };
      result.principals = principals;
    }

    return result;
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
