import type { Database } from 'better-sqlite3';

export type LedgerErrorCode =
  | 'INSUFFICIENT_BALANCE'
  | 'TRIAL_DAILY_COGS_CAP_REACHED'
  | 'INVALID_AMOUNT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'RESERVATION_NOT_FOUND'
  | 'RESERVATION_FINALIZED'
  | 'RESERVATION_EXPIRED'
  | 'ACCOUNT_NOT_FOUND';

export class LedgerError extends Error {
  readonly code: LedgerErrorCode;

  constructor(code: LedgerErrorCode, message: string) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}

export type CreditKind = 'trial_grant' | 'beta_grant' | 'plan_allowance' | 'credit_pack' | 'x402_topup' | 'zaprite_topup';
export type LedgerEntryKind = CreditKind | 'reserve' | 'commit' | 'release' | 'overage_meter';
export type LedgerBucket = 'paid' | 'zero_cogs_trial' | 'paid_trial' | 'beta_paid';
export type ReservationStatus = 'pending' | 'committed' | 'released' | 'expired';

const VALID_CREDIT_KINDS = new Set<string>(['trial_grant', 'beta_grant', 'plan_allowance', 'credit_pack', 'x402_topup', 'zaprite_topup']);
const VALID_BUCKETS = new Set<string>(['paid', 'zero_cogs_trial', 'paid_trial', 'beta_paid']);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const DEFAULT_REAP_BATCH_SIZE = 100;
const MS_PER_UTC_DAY = 86_400_000;

export function utcDayBoundsMs(nowMs: number): { utcDayStartMs: number; utcDayEndMs: number } {
  const utcDayStartMs = Math.floor(nowMs / MS_PER_UTC_DAY) * MS_PER_UTC_DAY;
  return { utcDayStartMs, utcDayEndMs: utcDayStartMs + MS_PER_UTC_DAY };
}

export interface CreateBillingLedgerOptions {
  trialDailyCogsCapMicros?: number | null;
}

export interface DailyPaidTrialCogsStatus {
  utcDayStartMs: number;
  utcDayEndMs: number;
  pendingMicros: number;
  committedMicros: number;
  lossMicros: number;
  usedMicros: number;
  capMicros: number | null;
  capReached: boolean;
}

export interface AccountBalance {
  accountId: string;
  paidMicros: number;
  betaPaidMicros: number;
  trialPaidMicros: number;
  trialZeroCogsMicros: number;
  totalMicros: number;
}

export interface CreditAccountParams {
  accountId: string;
  kind: CreditKind;
  bucket: LedgerBucket;
  amountMicros: number;
  refId: string;
  nowMs?: number;
}

export interface RecordOverageMeterEntriesParams {
  accountId: string;
  amountMicros: number;
  refId: string;
  nowMs?: number;
}

export interface RecordOverageMeterEntriesResult {
  accountId: string;
  refId: string;
  amountMicros: number;
  idempotent: boolean;
}

export interface CreditAccountResult {
  accountId: string;
  refId: string;
  kind: CreditKind;
  bucket: LedgerBucket;
  amountMicros: number;
  idempotent: boolean;
  balance: AccountBalance;
}

export interface ReapExpiredOptions {
  accountId?: string;
  batchSize?: number;
}

export interface ReapExpiredResult {
  reapedCount: number;
  refundedMicros: number;
}

export interface ReserveFundsParams {
  accountId: string;
  amountMicros: number;
  refId: string;
  allowZeroCogsTrial: boolean;
  allowPaidTrial?: boolean;
  allowBetaPaid?: boolean;
  dailyPaidTrialCapMicros?: number | null;
  ttlMs: number;
  nowMs?: number;
}

export interface LedgerReservation {
  refId: string;
  accountId: string;
  status: 'pending';
  reservedMicros: number;
  paidDebitedMicros: number;
  betaPaidDebitedMicros: number;
  trialPaidDebitedMicros: number;
  trialZeroCogsDebitedMicros: number;
  allowZeroCogsTrial: boolean;
  allowPaidTrial: boolean;
  allowBetaPaid: boolean;
  usedZeroCogsTrial: boolean;
  usedPaidTrial: boolean;
  usedBetaPaid: boolean;
  expiresAtMs: number;
  idempotent: boolean;
}

export interface ReserveFundsUpToResult {
  reservation: LedgerReservation | null;
  reservedMicros: number;
  shortfallMicros: number;
}

export interface ExtendLedgerReservationParams {
  refId: string;
  accountId: string;
  ttlMs: number;
  nowMs?: number;
}

export interface ExtendedLedgerReservation {
  refId: string;
  accountId: string;
  status: 'pending';
  expiresAtMs: number;
}

export interface CommitLedgerReservationParams {
  refId: string;
  actualMicros: number;
  nowMs?: number;
}

export interface CommitLedgerReservationResult {
  refId: string;
  accountId: string;
  status: 'committed';
  reservedMicros: number;
  actualMicros: number;
  refundedMicros: number;
  alreadyCommitted: boolean;
}

export interface ReleaseLedgerReservationParams {
  refId: string;
  nowMs?: number;
}

export interface ReleaseLedgerReservationResult {
  refId: string;
  released: boolean;
  refundedMicros: number;
  status: 'released' | 'expired';
}

interface AccountBalanceRow {
  account_id: string;
  paid_micros: number;
  beta_paid_micros: number;
  trial_paid_micros: number;
  trial_zero_cogs_micros: number;
}

interface LedgerEntryRow {
  entry_id: number;
  account_id: string;
  kind: LedgerEntryKind;
  bucket: LedgerBucket;
  amount_micros: number;
  ref_id: string;
}

interface ReservationRow {
  ref_id: string;
  account_id: string;
  status: ReservationStatus;
  reserved_micros: number;
  actual_micros: number | null;
  paid_debited_micros: number;
  beta_paid_debited_micros: number;
  trial_paid_debited_micros: number;
  trial_zero_cogs_debited_micros: number;
  allow_zero_cogs_trial: number;
  allow_paid_trial: number;
  allow_beta_paid: number;
  trial_paid_committed_micros: number | null;
  beta_paid_committed_micros: number | null;
  created_at_ms: number;
  expires_at_ms: number;
  finalized_at_ms: number | null;
}

function validateNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new LedgerError('INVALID_AMOUNT', `${field} must be a non-empty string`);
  }
  return value;
}

function validatePositiveSafeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new LedgerError('INVALID_AMOUNT', `${field} must be a positive safe integer`);
  }
  return value;
}

function validateNonNegativeSafeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new LedgerError('INVALID_AMOUNT', `${field} must be a non-negative safe integer`);
  }
  return value;
}

function resolveNowMs(nowMs: number | undefined): number {
  return validateNonNegativeSafeInt(nowMs === undefined ? Date.now() : nowMs, 'nowMs');
}

function safeAdd(a: number, b: number, context: string): number {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) {
    throw new LedgerError('INVALID_AMOUNT', `${context}: operand is not a safe integer`);
  }
  const sum = BigInt(a) + BigInt(b);
  if (sum < 0n || sum > MAX_SAFE_BIGINT) {
    throw new LedgerError('INVALID_AMOUNT', `${context}: exceeds MAX_SAFE_INTEGER`);
  }
  return Number(sum);
}

function toAccountBalance(row: AccountBalanceRow): AccountBalance {
  const betaPaidMicros = row.beta_paid_micros ?? 0;
  const totalMicros = safeAdd(
    safeAdd(row.paid_micros, betaPaidMicros, 'balance total'),
    safeAdd(row.trial_paid_micros, row.trial_zero_cogs_micros, 'balance total'),
    'balance total'
  );
  return {
    accountId: row.account_id,
    paidMicros: row.paid_micros,
    betaPaidMicros,
    trialPaidMicros: row.trial_paid_micros,
    trialZeroCogsMicros: row.trial_zero_cogs_micros,
    totalMicros
  };
}

export function createBillingLedger(db: Database, opts?: CreateBillingLedgerOptions) {
  const defaultDailyPaidTrialCapMicros: number | null =
    opts?.trialDailyCogsCapMicros === undefined || opts.trialDailyCogsCapMicros === null
      ? null
      : validateNonNegativeSafeInt(opts.trialDailyCogsCapMicros, 'trialDailyCogsCapMicros');

  const stmtHasAccount = db.prepare('SELECT 1 AS present FROM account_balances WHERE account_id = ?');
  const stmtGetBalance = db.prepare(
    'SELECT account_id, paid_micros, beta_paid_micros, trial_paid_micros, trial_zero_cogs_micros FROM account_balances WHERE account_id = ?'
  );
  const stmtEnsureAccount = db.prepare(
    `INSERT INTO account_balances (account_id, paid_micros, beta_paid_micros, trial_paid_micros, trial_zero_cogs_micros)
     VALUES (?, 0, 0, 0, 0)
     ON CONFLICT(account_id) DO NOTHING`
  );
  const stmtUpdateBalances = db.prepare(
    `UPDATE account_balances
     SET paid_micros = ?,
         beta_paid_micros = ?,
         trial_paid_micros = ?,
         trial_zero_cogs_micros = ?,
         updated_at = datetime('now')
     WHERE account_id = ?`
  );
  const stmtEntriesByRef = db.prepare(
    'SELECT entry_id, account_id, kind, bucket, amount_micros, ref_id FROM billing_ledger_entries WHERE ref_id = ?'
  );
  const stmtInsertEntry = db.prepare(
    `INSERT INTO billing_ledger_entries (account_id, kind, bucket, amount_micros, ref_id, created_at_ms)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  const stmtGetReservation = db.prepare('SELECT * FROM billing_reservations WHERE ref_id = ?');
  const stmtInsertReservation = db.prepare(
    `INSERT INTO billing_reservations
      (ref_id, account_id, status, reserved_micros, actual_micros,
       paid_debited_micros, beta_paid_debited_micros, trial_paid_debited_micros, trial_zero_cogs_debited_micros,
       allow_zero_cogs_trial, allow_paid_trial, allow_beta_paid,
       trial_paid_committed_micros, beta_paid_committed_micros,
       created_at_ms, expires_at_ms, finalized_at_ms)
     VALUES (?, ?, 'pending', ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL)`
  );
  const stmtSelectExpiredAll = db.prepare(
    `SELECT * FROM billing_reservations
     WHERE status = 'pending' AND expires_at_ms <= ?
     ORDER BY expires_at_ms ASC, ref_id ASC
     LIMIT ?`
  );
  const stmtSelectExpiredForAccount = db.prepare(
    `SELECT * FROM billing_reservations
     WHERE account_id = ? AND status = 'pending' AND expires_at_ms <= ?
     ORDER BY expires_at_ms ASC, ref_id ASC
     LIMIT ?`
  );
  const stmtSelectExpiredPaidTrialAll = db.prepare(
    `SELECT * FROM billing_reservations
     WHERE status = 'pending'
       AND (trial_paid_debited_micros > 0 OR beta_paid_debited_micros > 0)
       AND expires_at_ms <= ?
     ORDER BY expires_at_ms ASC, ref_id ASC
     LIMIT ?`
  );
  const stmtSumPendingPaidTrialToday = db.prepare(
    `SELECT COALESCE(SUM(trial_paid_debited_micros + beta_paid_debited_micros), 0) AS total
     FROM billing_reservations
     WHERE status = 'pending'
       AND (trial_paid_debited_micros > 0 OR beta_paid_debited_micros > 0)
       AND expires_at_ms > ?
       AND created_at_ms >= ?
       AND created_at_ms < ?`
  );
  const stmtSumCommittedPaidTrialToday = db.prepare(
    `SELECT COALESCE(SUM(
        COALESCE(trial_paid_committed_micros, trial_paid_debited_micros) +
        COALESCE(beta_paid_committed_micros, beta_paid_debited_micros)
      ), 0) AS total
     FROM billing_reservations
     WHERE status = 'committed'
       AND (trial_paid_debited_micros > 0 OR beta_paid_debited_micros > 0)
       AND finalized_at_ms >= ?
       AND finalized_at_ms < ?`
  );
  const stmtSumPaidTrialLossesToday = db.prepare(
    `SELECT COALESCE(SUM(cogs_micros), 0) AS total
     FROM trial_paid_cogs_losses
     WHERE recorded_at_ms >= ? AND recorded_at_ms < ?`
  );
  const stmtInsertPaidTrialLoss = db.prepare(
    `INSERT INTO trial_paid_cogs_losses (ref_id, account_id, cogs_micros, recorded_at_ms)
     VALUES (?, ?, ?, ?)`
  );
  const stmtMarkExpired = db.prepare(
    `UPDATE billing_reservations
     SET status = 'expired', finalized_at_ms = ?
     WHERE ref_id = ? AND status = 'pending'`
  );
  const stmtMarkReleased = db.prepare(
    `UPDATE billing_reservations
     SET status = 'released', finalized_at_ms = ?
     WHERE ref_id = ? AND status = 'pending'`
  );
  const stmtMarkCommitted = db.prepare(
    `UPDATE billing_reservations
     SET status = 'committed', actual_micros = ?, trial_paid_committed_micros = ?, beta_paid_committed_micros = ?, finalized_at_ms = ?
     WHERE ref_id = ? AND status = 'pending'`
  );
  const stmtExtendReservation = db.prepare(
    `UPDATE billing_reservations
     SET expires_at_ms = ?
     WHERE ref_id = ? AND status = 'pending'`
  );

  function restoreReservationBucketsInTx(
    row: ReservationRow,
    kind: 'release',
    refId: string,
    nowMs: number
  ): void {
    const bal = stmtGetBalance.get(row.account_id) as AccountBalanceRow | undefined;
    if (!bal) {
      throw new LedgerError('ACCOUNT_NOT_FOUND', `account "${row.account_id}" not found`);
    }
    const nextPaid = safeAdd(bal.paid_micros, row.paid_debited_micros, 'restore paid_micros');
    const nextBetaPaid = safeAdd(bal.beta_paid_micros, row.beta_paid_debited_micros, 'restore beta_paid_micros');
    const nextTrialPaid = safeAdd(bal.trial_paid_micros, row.trial_paid_debited_micros, 'restore trial_paid_micros');
    const nextTrialZero = safeAdd(
      bal.trial_zero_cogs_micros,
      row.trial_zero_cogs_debited_micros,
      'restore trial_zero_cogs_micros'
    );
    safeAdd(
      safeAdd(nextPaid, nextBetaPaid, 'restore total'),
      safeAdd(nextTrialPaid, nextTrialZero, 'restore total'),
      'restore total'
    );

    stmtUpdateBalances.run(nextPaid, nextBetaPaid, nextTrialPaid, nextTrialZero, row.account_id);

    if (row.paid_debited_micros > 0) {
      stmtInsertEntry.run(row.account_id, kind, 'paid', row.paid_debited_micros, refId, nowMs);
    }
    if (row.beta_paid_debited_micros > 0) {
      stmtInsertEntry.run(row.account_id, kind, 'beta_paid', row.beta_paid_debited_micros, refId, nowMs);
    }
    if (row.trial_paid_debited_micros > 0) {
      stmtInsertEntry.run(row.account_id, kind, 'paid_trial', row.trial_paid_debited_micros, refId, nowMs);
    }
    if (row.trial_zero_cogs_debited_micros > 0) {
      stmtInsertEntry.run(row.account_id, kind, 'zero_cogs_trial', row.trial_zero_cogs_debited_micros, refId, nowMs);
    }
  }

  function expireSingleReservationInTx(row: ReservationRow, nowMs: number): boolean {
    const res = stmtMarkExpired.run(nowMs, row.ref_id);
    if (res.changes !== 1) return false;
    restoreReservationBucketsInTx(row, 'release', row.ref_id, nowMs);
    return true;
  }

  function reapBatchInTx(nowMs: number, accountId: string | undefined, batchSize: number): ReapExpiredResult {
    const rows = (
      accountId !== undefined
        ? stmtSelectExpiredForAccount.all(accountId, nowMs, batchSize)
        : stmtSelectExpiredAll.all(nowMs, batchSize)
    ) as ReservationRow[];

    let reapedCount = 0;
    let refundedMicros = 0;
    for (const row of rows) {
      if (expireSingleReservationInTx(row, nowMs)) {
        reapedCount += 1;
        refundedMicros = safeAdd(refundedMicros, row.reserved_micros, 'reap refundedMicros');
      }
    }
    return { reapedCount, refundedMicros };
  }

  function reapAllForAccountInTx(accountId: string, nowMs: number): void {
    while (true) {
      const { reapedCount } = reapBatchInTx(nowMs, accountId, DEFAULT_REAP_BATCH_SIZE);
      if (reapedCount < DEFAULT_REAP_BATCH_SIZE) break;
    }
  }

  function reapAllExpiredPaidTrialInTx(nowMs: number): void {
    while (true) {
      const rows = stmtSelectExpiredPaidTrialAll.all(nowMs, DEFAULT_REAP_BATCH_SIZE) as ReservationRow[];
      let reapedCount = 0;
      for (const row of rows) {
        if (expireSingleReservationInTx(row, nowMs)) reapedCount += 1;
      }
      if (rows.length < DEFAULT_REAP_BATCH_SIZE || reapedCount === 0) break;
    }
  }

  function computeDailyPaidTrialStatusInTx(nowMs: number, capMicros: number | null): DailyPaidTrialCogsStatus {
    const { utcDayStartMs, utcDayEndMs } = utcDayBoundsMs(nowMs);
    const pendingMicros = (
      stmtSumPendingPaidTrialToday.get(nowMs, utcDayStartMs, utcDayEndMs) as { total: number }
    ).total;
    const committedMicros = (
      stmtSumCommittedPaidTrialToday.get(utcDayStartMs, utcDayEndMs) as { total: number }
    ).total;
    const lossMicros = (
      stmtSumPaidTrialLossesToday.get(utcDayStartMs, utcDayEndMs) as { total: number }
    ).total;
    const usedMicros = safeAdd(
      pendingMicros,
      safeAdd(committedMicros, lossMicros, 'daily paid trial used'),
      'daily paid trial used'
    );
    const capReached = capMicros !== null && (capMicros === 0 || usedMicros >= capMicros);
    return {
      utcDayStartMs,
      utcDayEndMs,
      pendingMicros,
      committedMicros,
      lossMicros,
      usedMicros,
      capMicros,
      capReached
    };
  }

  const getDailyPaidTrialStatusTxn = db.transaction(
    (nowMs: number, capMicros: number | null): DailyPaidTrialCogsStatus => {
      reapAllExpiredPaidTrialInTx(nowMs);
      return computeDailyPaidTrialStatusInTx(nowMs, capMicros);
    }
  );

  const recordPaidTrialLossTxn = db.transaction(
    (refId: string, accountId: string, cogsMicros: number, nowMs: number): void => {
      stmtInsertPaidTrialLoss.run(refId, accountId, cogsMicros, nowMs);
    }
  );

  const reapBatchTxn = db.transaction((nowMs: number, accountId: string | undefined, batchSize: number) =>
    reapBatchInTx(nowMs, accountId, batchSize)
  );

  const getBalanceTxn = db.transaction((accountId: string, nowMs: number): AccountBalance | null => {
    const initial = stmtGetBalance.get(accountId) as AccountBalanceRow | undefined;
    if (!initial) return null;
    reapAllForAccountInTx(accountId, nowMs);
    const updated = stmtGetBalance.get(accountId) as AccountBalanceRow | undefined;
    return updated ? toAccountBalance(updated) : null;
  });

  function creditAccountInTx(
    accountId: string,
    kind: CreditKind,
    bucket: LedgerBucket,
    amountMicros: number,
    refId: string,
    nowMs: number
  ): CreditAccountResult {
    const existingEntries = stmtEntriesByRef.all(refId) as LedgerEntryRow[];
    if (existingEntries.length > 0) {
      if (
        existingEntries.length === 1 &&
        existingEntries[0].account_id === accountId &&
        existingEntries[0].kind === kind &&
        existingEntries[0].bucket === bucket &&
        existingEntries[0].amount_micros === amountMicros
      ) {
        const balRow = stmtGetBalance.get(accountId) as AccountBalanceRow | undefined;
        if (!balRow) {
          throw new LedgerError('ACCOUNT_NOT_FOUND', `account "${accountId}" missing for existing credit`);
        }
        return {
          accountId,
          refId,
          kind,
          bucket,
          amountMicros,
          idempotent: true,
          balance: toAccountBalance(balRow)
        };
      }
      throw new LedgerError('IDEMPOTENCY_CONFLICT', `refId "${refId}" already used with different ledger attributes`);
    }

    stmtEnsureAccount.run(accountId);
    const bal = stmtGetBalance.get(accountId) as AccountBalanceRow;

    let nextPaid = bal.paid_micros;
    let nextBetaPaid = bal.beta_paid_micros;
    let nextTrialPaid = bal.trial_paid_micros;
    let nextTrialZero = bal.trial_zero_cogs_micros;

    if (bucket === 'paid') {
      nextPaid = safeAdd(bal.paid_micros, amountMicros, 'credit paid_micros');
    } else if (bucket === 'beta_paid') {
      nextBetaPaid = safeAdd(bal.beta_paid_micros, amountMicros, 'credit beta_paid_micros');
    } else if (bucket === 'paid_trial') {
      nextTrialPaid = safeAdd(bal.trial_paid_micros, amountMicros, 'credit trial_paid_micros');
    } else {
      nextTrialZero = safeAdd(bal.trial_zero_cogs_micros, amountMicros, 'credit trial_zero_cogs_micros');
    }

    const totalMicros = safeAdd(
      safeAdd(nextPaid, nextBetaPaid, 'credit total'),
      safeAdd(nextTrialPaid, nextTrialZero, 'credit total'),
      'credit total'
    );

    stmtInsertEntry.run(accountId, kind, bucket, amountMicros, refId, nowMs);
    stmtUpdateBalances.run(nextPaid, nextBetaPaid, nextTrialPaid, nextTrialZero, accountId);

    return {
      accountId,
      refId,
      kind,
      bucket,
      amountMicros,
      idempotent: false,
      balance: {
        accountId,
        paidMicros: nextPaid,
        betaPaidMicros: nextBetaPaid,
        trialPaidMicros: nextTrialPaid,
        trialZeroCogsMicros: nextTrialZero,
        totalMicros
      }
    };
  }

  const creditAccountTxn = db.transaction(
    (
      accountId: string,
      kind: CreditKind,
      bucket: LedgerBucket,
      amountMicros: number,
      refId: string,
      nowMs: number
    ): CreditAccountResult => creditAccountInTx(accountId, kind, bucket, amountMicros, refId, nowMs)
  );

  function recordOverageMeterEntriesInTx(
    accountId: string,
    amountMicros: number,
    refId: string,
    nowMs: number
  ): RecordOverageMeterEntriesResult {
    const existingEntries = stmtEntriesByRef.all(refId) as LedgerEntryRow[];
    if (existingEntries.length > 0) {
      const hasMeter = existingEntries.some(
        (e) =>
          e.account_id === accountId &&
          e.kind === 'overage_meter' &&
          e.bucket === 'paid' &&
          e.amount_micros === amountMicros
      );
      const hasCommit = existingEntries.some(
        (e) =>
          e.account_id === accountId &&
          e.kind === 'commit' &&
          e.bucket === 'paid' &&
          e.amount_micros === -amountMicros
      );
      if (existingEntries.length === 2 && hasMeter && hasCommit) {
        return { accountId, refId, amountMicros, idempotent: true };
      }
      throw new LedgerError('IDEMPOTENCY_CONFLICT', `refId "${refId}" already used with different overage attributes`);
    }

    stmtEnsureAccount.run(accountId);
    stmtInsertEntry.run(accountId, 'overage_meter', 'paid', amountMicros, refId, nowMs);
    stmtInsertEntry.run(accountId, 'commit', 'paid', -amountMicros, refId, nowMs);
    return { accountId, refId, amountMicros, idempotent: false };
  }

  const recordOverageMeterEntriesTxn = db.transaction(
    (accountId: string, amountMicros: number, refId: string, nowMs: number): RecordOverageMeterEntriesResult =>
      recordOverageMeterEntriesInTx(accountId, amountMicros, refId, nowMs)
  );

  const reserveFundsTxn = db.transaction(
    (
      accountId: string,
      amountMicros: number,
      refId: string,
      allowZeroCogsTrial: boolean,
      allowPaidTrial: boolean,
      allowBetaPaid: boolean,
      effectiveCapMicros: number | null,
      ttlMs: number,
      nowMs: number
    ): LedgerReservation => {
      reapAllForAccountInTx(accountId, nowMs);
      if ((allowPaidTrial || allowBetaPaid) && effectiveCapMicros !== null) {
        reapAllExpiredPaidTrialInTx(nowMs);
      }

      const existingRes = stmtGetReservation.get(refId) as ReservationRow | undefined;
      if (existingRes) {
        if (
          existingRes.status === 'pending' &&
          existingRes.expires_at_ms > nowMs &&
          existingRes.account_id === accountId &&
          existingRes.reserved_micros === amountMicros &&
          (existingRes.allow_zero_cogs_trial === 1) === allowZeroCogsTrial &&
          (existingRes.allow_paid_trial === 1) === allowPaidTrial &&
          (existingRes.allow_beta_paid === 1) === allowBetaPaid
        ) {
          return {
            refId: existingRes.ref_id,
            accountId: existingRes.account_id,
            status: 'pending',
            reservedMicros: existingRes.reserved_micros,
            paidDebitedMicros: existingRes.paid_debited_micros,
            betaPaidDebitedMicros: existingRes.beta_paid_debited_micros,
            trialPaidDebitedMicros: existingRes.trial_paid_debited_micros,
            trialZeroCogsDebitedMicros: existingRes.trial_zero_cogs_debited_micros,
            allowZeroCogsTrial,
            allowPaidTrial,
            allowBetaPaid,
            usedZeroCogsTrial: existingRes.trial_zero_cogs_debited_micros > 0,
            usedPaidTrial: existingRes.trial_paid_debited_micros > 0,
            usedBetaPaid: existingRes.beta_paid_debited_micros > 0,
            expiresAtMs: existingRes.expires_at_ms,
            idempotent: true
          };
        }
        throw new LedgerError('IDEMPOTENCY_CONFLICT', `reservation refId "${refId}" conflict or already finalized`);
      }

      const existingEntries = stmtEntriesByRef.all(refId) as LedgerEntryRow[];
      if (existingEntries.length > 0) {
        throw new LedgerError('IDEMPOTENCY_CONFLICT', `refId "${refId}" already exists in billing_ledger_entries`);
      }

      const bal = stmtGetBalance.get(accountId) as AccountBalanceRow | undefined;
      if (!bal) {
        throw new LedgerError('ACCOUNT_NOT_FOUND', `account "${accountId}" does not exist`);
      }

      let remaining = amountMicros;
      let trialZeroDebited = 0;
      let trialPaidDebited = 0;
      let betaPaidDebited = 0;
      let paidDebited = 0;

      if (allowZeroCogsTrial) {
        trialZeroDebited = Math.min(bal.trial_zero_cogs_micros, remaining);
        remaining -= trialZeroDebited;
      }

      if (remaining > 0) {
        const eligibleRest =
          (allowPaidTrial ? BigInt(bal.trial_paid_micros) : 0n) +
          (allowBetaPaid ? BigInt(bal.beta_paid_micros) : 0n) +
          BigInt(bal.paid_micros);
        // Verify eligible balance affordability first so genuine exhaustion is
        // never misclassified as TRIAL_DAILY_COGS_CAP_REACHED.
        if (eligibleRest < BigInt(remaining)) {
          throw new LedgerError(
            'INSUFFICIENT_BALANCE',
            `account "${accountId}" has insufficient eligible balance for ${amountMicros} micros`
          );
        }

        const potentialTrialPaid = allowPaidTrial ? Math.min(bal.trial_paid_micros, remaining) : 0;
        const potentialBetaPaid = allowBetaPaid ? Math.min(bal.beta_paid_micros, remaining - potentialTrialPaid) : 0;
        const potentialCappedTotal = potentialTrialPaid + potentialBetaPaid;

        if (potentialCappedTotal > 0 && effectiveCapMicros !== null) {
          const dailyStatus = computeDailyPaidTrialStatusInTx(nowMs, effectiveCapMicros);
          const wouldExceed =
            effectiveCapMicros === 0 ||
            BigInt(dailyStatus.usedMicros) + BigInt(potentialCappedTotal) > BigInt(effectiveCapMicros);
          if (wouldExceed) {
            if (bal.paid_micros >= remaining) {
              trialPaidDebited = 0;
              betaPaidDebited = 0;
              paidDebited = remaining;
              remaining = 0;
            } else {
              throw new LedgerError(
                'TRIAL_DAILY_COGS_CAP_REACHED',
                `daily paid-trial COGS cap reached for UTC day (${dailyStatus.usedMicros}/${effectiveCapMicros} micros)`
              );
            }
          } else {
            trialPaidDebited = potentialTrialPaid;
            remaining -= trialPaidDebited;
            betaPaidDebited = potentialBetaPaid;
            remaining -= betaPaidDebited;
            paidDebited = Math.min(bal.paid_micros, remaining);
            remaining -= paidDebited;
          }
        } else {
          trialPaidDebited = potentialTrialPaid;
          remaining -= trialPaidDebited;
          betaPaidDebited = potentialBetaPaid;
          remaining -= betaPaidDebited;
          paidDebited = Math.min(bal.paid_micros, remaining);
          remaining -= paidDebited;
        }
      }

      if (remaining > 0) {
        throw new LedgerError(
          'INSUFFICIENT_BALANCE',
          `account "${accountId}" has insufficient eligible balance for ${amountMicros} micros`
        );
      }

      const expiresAtMs = safeAdd(nowMs, ttlMs, 'expiresAtMs');
      const nextPaid = bal.paid_micros - paidDebited;
      const nextBetaPaid = bal.beta_paid_micros - betaPaidDebited;
      const nextTrialPaid = bal.trial_paid_micros - trialPaidDebited;
      const nextTrialZero = bal.trial_zero_cogs_micros - trialZeroDebited;

      stmtInsertReservation.run(
        refId,
        accountId,
        amountMicros,
        paidDebited,
        betaPaidDebited,
        trialPaidDebited,
        trialZeroDebited,
        allowZeroCogsTrial ? 1 : 0,
        allowPaidTrial ? 1 : 0,
        allowBetaPaid ? 1 : 0,
        nowMs,
        expiresAtMs
      );
      stmtUpdateBalances.run(nextPaid, nextBetaPaid, nextTrialPaid, nextTrialZero, accountId);

      if (trialZeroDebited > 0) {
        stmtInsertEntry.run(accountId, 'reserve', 'zero_cogs_trial', -trialZeroDebited, refId, nowMs);
      }
      if (trialPaidDebited > 0) {
        stmtInsertEntry.run(accountId, 'reserve', 'paid_trial', -trialPaidDebited, refId, nowMs);
      }
      if (betaPaidDebited > 0) {
        stmtInsertEntry.run(accountId, 'reserve', 'beta_paid', -betaPaidDebited, refId, nowMs);
      }
      if (paidDebited > 0) {
        stmtInsertEntry.run(accountId, 'reserve', 'paid', -paidDebited, refId, nowMs);
      }

      return {
        refId,
        accountId,
        status: 'pending',
        reservedMicros: amountMicros,
        paidDebitedMicros: paidDebited,
        betaPaidDebitedMicros: betaPaidDebited,
        trialPaidDebitedMicros: trialPaidDebited,
        trialZeroCogsDebitedMicros: trialZeroDebited,
        allowZeroCogsTrial,
        allowPaidTrial,
        allowBetaPaid,
        usedZeroCogsTrial: trialZeroDebited > 0,
        usedPaidTrial: trialPaidDebited > 0,
        usedBetaPaid: betaPaidDebited > 0,
        expiresAtMs,
        idempotent: false
      };
    }
  );

  const reserveFundsUpToTxn = db.transaction(
    (
      accountId: string,
      amountMicros: number,
      refId: string,
      allowZeroCogsTrial: boolean,
      allowPaidTrial: boolean,
      allowBetaPaid: boolean,
      effectiveCapMicros: number | null,
      ttlMs: number,
      nowMs: number
    ): ReserveFundsUpToResult => {
      reapAllForAccountInTx(accountId, nowMs);
      if ((allowPaidTrial || allowBetaPaid) && effectiveCapMicros !== null) {
        reapAllExpiredPaidTrialInTx(nowMs);
      }

      const existingRes = stmtGetReservation.get(refId) as ReservationRow | undefined;
      if (existingRes) {
        if (
          existingRes.status === 'pending' &&
          existingRes.expires_at_ms > nowMs &&
          existingRes.account_id === accountId &&
          existingRes.reserved_micros <= amountMicros &&
          (existingRes.allow_zero_cogs_trial === 1) === allowZeroCogsTrial &&
          (existingRes.allow_paid_trial === 1) === allowPaidTrial &&
          (existingRes.allow_beta_paid === 1) === allowBetaPaid
        ) {
          return {
            reservation: {
              refId: existingRes.ref_id,
              accountId: existingRes.account_id,
              status: 'pending',
              reservedMicros: existingRes.reserved_micros,
              paidDebitedMicros: existingRes.paid_debited_micros,
              betaPaidDebitedMicros: existingRes.beta_paid_debited_micros,
              trialPaidDebitedMicros: existingRes.trial_paid_debited_micros,
              trialZeroCogsDebitedMicros: existingRes.trial_zero_cogs_debited_micros,
              allowZeroCogsTrial,
              allowPaidTrial,
              allowBetaPaid,
              usedZeroCogsTrial: existingRes.trial_zero_cogs_debited_micros > 0,
              usedPaidTrial: existingRes.trial_paid_debited_micros > 0,
              usedBetaPaid: existingRes.beta_paid_debited_micros > 0,
              expiresAtMs: existingRes.expires_at_ms,
              idempotent: true
            },
            reservedMicros: existingRes.reserved_micros,
            shortfallMicros: amountMicros - existingRes.reserved_micros
          };
        }
        throw new LedgerError('IDEMPOTENCY_CONFLICT', `reservation refId "${refId}" conflict or already finalized`);
      }

      const existingEntries = stmtEntriesByRef.all(refId) as LedgerEntryRow[];
      if (existingEntries.length > 0) {
        throw new LedgerError('IDEMPOTENCY_CONFLICT', `refId "${refId}" already exists in billing_ledger_entries`);
      }

      const bal = stmtGetBalance.get(accountId) as AccountBalanceRow | undefined;
      if (!bal) {
        return { reservation: null, reservedMicros: 0, shortfallMicros: amountMicros };
      }

      let remaining = amountMicros;
      let trialZeroDebited = 0;
      let trialPaidDebited = 0;
      let betaPaidDebited = 0;
      let paidDebited = 0;

      if (allowZeroCogsTrial) {
        trialZeroDebited = Math.min(bal.trial_zero_cogs_micros, remaining);
        remaining -= trialZeroDebited;
      }

      let sharedCapRoom: number | null = null;
      if (
        remaining > 0 &&
        effectiveCapMicros !== null &&
        ((allowPaidTrial && bal.trial_paid_micros > 0) || (allowBetaPaid && bal.beta_paid_micros > 0))
      ) {
        const dailyStatus = computeDailyPaidTrialStatusInTx(nowMs, effectiveCapMicros);
        sharedCapRoom = effectiveCapMicros === 0 ? 0 : Math.max(0, effectiveCapMicros - dailyStatus.usedMicros);
      }

      if (remaining > 0 && allowPaidTrial && bal.trial_paid_micros > 0) {
        const maxTrialPaid =
          sharedCapRoom !== null ? Math.min(bal.trial_paid_micros, sharedCapRoom) : bal.trial_paid_micros;
        trialPaidDebited = Math.min(maxTrialPaid, remaining);
        remaining -= trialPaidDebited;
        if (sharedCapRoom !== null) sharedCapRoom -= trialPaidDebited;
      }

      if (remaining > 0 && allowBetaPaid && bal.beta_paid_micros > 0) {
        const maxBetaPaid =
          sharedCapRoom !== null ? Math.min(bal.beta_paid_micros, sharedCapRoom) : bal.beta_paid_micros;
        betaPaidDebited = Math.min(maxBetaPaid, remaining);
        remaining -= betaPaidDebited;
        if (sharedCapRoom !== null) sharedCapRoom -= betaPaidDebited;
      }

      if (remaining > 0) {
        paidDebited = Math.min(bal.paid_micros, remaining);
        remaining -= paidDebited;
      }

      const reservedMicros = trialZeroDebited + trialPaidDebited + betaPaidDebited + paidDebited;
      const shortfallMicros = amountMicros - reservedMicros;

      if (reservedMicros === 0) {
        return { reservation: null, reservedMicros: 0, shortfallMicros: amountMicros };
      }

      const expiresAtMs = safeAdd(nowMs, ttlMs, 'expiresAtMs');
      const nextPaid = bal.paid_micros - paidDebited;
      const nextBetaPaid = bal.beta_paid_micros - betaPaidDebited;
      const nextTrialPaid = bal.trial_paid_micros - trialPaidDebited;
      const nextTrialZero = bal.trial_zero_cogs_micros - trialZeroDebited;

      stmtInsertReservation.run(
        refId,
        accountId,
        reservedMicros,
        paidDebited,
        betaPaidDebited,
        trialPaidDebited,
        trialZeroDebited,
        allowZeroCogsTrial ? 1 : 0,
        allowPaidTrial ? 1 : 0,
        allowBetaPaid ? 1 : 0,
        nowMs,
        expiresAtMs
      );
      stmtUpdateBalances.run(nextPaid, nextBetaPaid, nextTrialPaid, nextTrialZero, accountId);

      if (trialZeroDebited > 0) {
        stmtInsertEntry.run(accountId, 'reserve', 'zero_cogs_trial', -trialZeroDebited, refId, nowMs);
      }
      if (trialPaidDebited > 0) {
        stmtInsertEntry.run(accountId, 'reserve', 'paid_trial', -trialPaidDebited, refId, nowMs);
      }
      if (betaPaidDebited > 0) {
        stmtInsertEntry.run(accountId, 'reserve', 'beta_paid', -betaPaidDebited, refId, nowMs);
      }
      if (paidDebited > 0) {
        stmtInsertEntry.run(accountId, 'reserve', 'paid', -paidDebited, refId, nowMs);
      }

      return {
        reservation: {
          refId,
          accountId,
          status: 'pending',
          reservedMicros,
          paidDebitedMicros: paidDebited,
          betaPaidDebitedMicros: betaPaidDebited,
          trialPaidDebitedMicros: trialPaidDebited,
          trialZeroCogsDebitedMicros: trialZeroDebited,
          allowZeroCogsTrial,
          allowPaidTrial,
          allowBetaPaid,
          usedZeroCogsTrial: trialZeroDebited > 0,
          usedPaidTrial: trialPaidDebited > 0,
          usedBetaPaid: betaPaidDebited > 0,
          expiresAtMs,
          idempotent: false
        },
        reservedMicros,
        shortfallMicros
      };
    }
  );

  // Return discriminated union from transaction callbacks that may persist an expiry reap
  // so better-sqlite3 COMMITS the reap before the outer wrapper throws RESERVATION_EXPIRED.
  type TxOutcome<T> = { ok: true; value: T } | { ok: false; error: LedgerError };

  const extendReservationTxn = db.transaction(
    (refId: string, accountId: string, ttlMs: number, nowMs: number): TxOutcome<ExtendedLedgerReservation> => {
      const row = stmtGetReservation.get(refId) as ReservationRow | undefined;
      if (!row) {
        return { ok: false, error: new LedgerError('RESERVATION_NOT_FOUND', `reservation "${refId}" not found`) };
      }
      if (row.account_id !== accountId) {
        return {
          ok: false,
          error: new LedgerError('IDEMPOTENCY_CONFLICT', `reservation "${refId}" belongs to a different account`)
        };
      }
      if (row.status !== 'pending') {
        return {
          ok: false,
          error: new LedgerError('RESERVATION_FINALIZED', `reservation "${refId}" is already ${row.status}`)
        };
      }
      if (row.expires_at_ms <= nowMs) {
        expireSingleReservationInTx(row, nowMs);
        return {
          ok: false,
          error: new LedgerError('RESERVATION_EXPIRED', `reservation "${refId}" expired before extension`)
        };
      }

      const candidateExpiresAtMs = safeAdd(nowMs, ttlMs, 'extended expiresAtMs');
      const effectiveExpiresAtMs = Math.max(row.expires_at_ms, candidateExpiresAtMs);
      stmtExtendReservation.run(effectiveExpiresAtMs, refId);
      return {
        ok: true,
        value: {
          refId,
          accountId,
          status: 'pending',
          expiresAtMs: effectiveExpiresAtMs
        }
      };
    }
  );

  const commitReservationTxn = db.transaction(
    (refId: string, actualMicros: number, nowMs: number): TxOutcome<CommitLedgerReservationResult> => {
      const row = stmtGetReservation.get(refId) as ReservationRow | undefined;
      if (!row) {
        return { ok: false, error: new LedgerError('RESERVATION_NOT_FOUND', `reservation "${refId}" not found`) };
      }
      if (actualMicros > row.reserved_micros) {
        return {
          ok: false,
          error: new LedgerError(
            'INVALID_AMOUNT',
            `actualMicros (${actualMicros}) exceeds reservedMicros (${row.reserved_micros})`
          )
        };
      }
      if (row.status === 'committed') {
        if (row.actual_micros === actualMicros) {
          return {
            ok: true,
            value: {
              refId,
              accountId: row.account_id,
              status: 'committed',
              reservedMicros: row.reserved_micros,
              actualMicros,
              refundedMicros: row.reserved_micros - actualMicros,
              alreadyCommitted: true
            }
          };
        }
        return {
          ok: false,
          error: new LedgerError(
            'IDEMPOTENCY_CONFLICT',
            `reservation "${refId}" already committed with actualMicros=${row.actual_micros}, got ${actualMicros}`
          )
        };
      }
      if (row.status === 'released' || row.status === 'expired') {
        return {
          ok: false,
          error: new LedgerError('RESERVATION_FINALIZED', `cannot commit ${row.status} reservation "${refId}"`)
        };
      }
      if (row.expires_at_ms <= nowMs) {
        expireSingleReservationInTx(row, nowMs);
        return {
          ok: false,
          error: new LedgerError('RESERVATION_EXPIRED', `reservation "${refId}" expired before commit`)
        };
      }

      const unusedMicros = row.reserved_micros - actualMicros;
      let remaining = unusedMicros;
      const paidRefund = Math.min(row.paid_debited_micros, remaining);
      remaining -= paidRefund;
      const betaPaidRefund = Math.min(row.beta_paid_debited_micros, remaining);
      remaining -= betaPaidRefund;
      const trialPaidRefund = Math.min(row.trial_paid_debited_micros, remaining);
      remaining -= trialPaidRefund;
      const trialZeroRefund = Math.min(row.trial_zero_cogs_debited_micros, remaining);
      remaining -= trialZeroRefund;

      if (unusedMicros > 0) {
        const bal = stmtGetBalance.get(row.account_id) as AccountBalanceRow | undefined;
        if (!bal) {
          return {
            ok: false,
            error: new LedgerError('ACCOUNT_NOT_FOUND', `account "${row.account_id}" not found`)
          };
        }
        const nextPaid = safeAdd(bal.paid_micros, paidRefund, 'commit refund paid_micros');
        const nextBetaPaid = safeAdd(bal.beta_paid_micros, betaPaidRefund, 'commit refund beta_paid_micros');
        const nextTrialPaid = safeAdd(bal.trial_paid_micros, trialPaidRefund, 'commit refund trial_paid_micros');
        const nextTrialZero = safeAdd(
          bal.trial_zero_cogs_micros,
          trialZeroRefund,
          'commit refund trial_zero_cogs_micros'
        );
        safeAdd(
          safeAdd(nextPaid, nextBetaPaid, 'commit refund total'),
          safeAdd(nextTrialPaid, nextTrialZero, 'commit refund total'),
          'commit refund total'
        );
        stmtUpdateBalances.run(nextPaid, nextBetaPaid, nextTrialPaid, nextTrialZero, row.account_id);
      }

      const trialPaidCommitted = row.trial_paid_debited_micros - trialPaidRefund;
      const betaPaidCommitted = row.beta_paid_debited_micros - betaPaidRefund;
      stmtMarkCommitted.run(actualMicros, trialPaidCommitted, betaPaidCommitted, nowMs, refId);

      if (unusedMicros === 0) {
        const firstDebitedBucket: LedgerBucket =
          row.trial_zero_cogs_debited_micros > 0
            ? 'zero_cogs_trial'
            : row.trial_paid_debited_micros > 0
              ? 'paid_trial'
              : row.beta_paid_debited_micros > 0
                ? 'beta_paid'
                : 'paid';
        stmtInsertEntry.run(row.account_id, 'commit', firstDebitedBucket, 0, refId, nowMs);
      } else {
        if (paidRefund > 0) {
          stmtInsertEntry.run(row.account_id, 'commit', 'paid', paidRefund, refId, nowMs);
        }
        if (betaPaidRefund > 0) {
          stmtInsertEntry.run(row.account_id, 'commit', 'beta_paid', betaPaidRefund, refId, nowMs);
        }
        if (trialPaidRefund > 0) {
          stmtInsertEntry.run(row.account_id, 'commit', 'paid_trial', trialPaidRefund, refId, nowMs);
        }
        if (trialZeroRefund > 0) {
          stmtInsertEntry.run(row.account_id, 'commit', 'zero_cogs_trial', trialZeroRefund, refId, nowMs);
        }
      }

      return {
        ok: true,
        value: {
          refId,
          accountId: row.account_id,
          status: 'committed',
          reservedMicros: row.reserved_micros,
          actualMicros,
          refundedMicros: unusedMicros,
          alreadyCommitted: false
        }
      };
    }
  );

  const releaseReservationTxn = db.transaction(
    (refId: string, nowMs: number): ReleaseLedgerReservationResult => {
      const row = stmtGetReservation.get(refId) as ReservationRow | undefined;
      if (!row) {
        throw new LedgerError('RESERVATION_NOT_FOUND', `reservation "${refId}" not found`);
      }
      if (row.status === 'committed') {
        throw new LedgerError('RESERVATION_FINALIZED', `cannot release committed reservation "${refId}"`);
      }
      if (row.status === 'released' || row.status === 'expired') {
        return {
          refId,
          released: false,
          refundedMicros: 0,
          status: row.status
        };
      }

      stmtMarkReleased.run(nowMs, refId);
      restoreReservationBucketsInTx(row, 'release', refId, nowMs);
      return {
        refId,
        released: true,
        refundedMicros: row.reserved_micros,
        status: 'released'
      };
    }
  );

  return {
    hasAccount(accountId: string): boolean {
      if (typeof accountId !== 'string' || accountId.trim().length === 0) return false;
      return Boolean(stmtHasAccount.get(accountId));
    },

    getBalance(accountId: string, opts?: { nowMs?: number }): AccountBalance | null {
      const validAccount = validateNonEmptyString(accountId, 'accountId');
      const nowMs = resolveNowMs(opts?.nowMs);
      return getBalanceTxn.immediate(validAccount, nowMs);
    },

    creditAccountInTx(params: CreditAccountParams): CreditAccountResult {
      const accountId = validateNonEmptyString(params.accountId, 'accountId');
      const refId = validateNonEmptyString(params.refId, 'refId');
      const amountMicros = validatePositiveSafeInt(params.amountMicros, 'amountMicros');
      const nowMs = resolveNowMs(params.nowMs);
      if (!VALID_CREDIT_KINDS.has(params.kind)) {
        throw new LedgerError('INVALID_AMOUNT', `invalid credit kind "${String(params.kind)}"`);
      }
      if (!VALID_BUCKETS.has(params.bucket)) {
        throw new LedgerError('INVALID_AMOUNT', `invalid bucket "${String(params.bucket)}"`);
      }
      return creditAccountInTx(accountId, params.kind, params.bucket, amountMicros, refId, nowMs);
    },

    creditAccount(params: CreditAccountParams): CreditAccountResult {
      const accountId = validateNonEmptyString(params.accountId, 'accountId');
      const refId = validateNonEmptyString(params.refId, 'refId');
      const amountMicros = validatePositiveSafeInt(params.amountMicros, 'amountMicros');
      const nowMs = resolveNowMs(params.nowMs);
      if (!VALID_CREDIT_KINDS.has(params.kind)) {
        throw new LedgerError('INVALID_AMOUNT', `invalid credit kind "${String(params.kind)}"`);
      }
      if (!VALID_BUCKETS.has(params.bucket)) {
        throw new LedgerError('INVALID_AMOUNT', `invalid bucket "${String(params.bucket)}"`);
      }
      return creditAccountTxn.immediate(accountId, params.kind, params.bucket, amountMicros, refId, nowMs);
    },

    recordOverageMeterEntriesInTx(params: RecordOverageMeterEntriesParams): RecordOverageMeterEntriesResult {
      const accountId = validateNonEmptyString(params.accountId, 'accountId');
      const refId = validateNonEmptyString(params.refId, 'refId');
      const amountMicros = validatePositiveSafeInt(params.amountMicros, 'amountMicros');
      const nowMs = resolveNowMs(params.nowMs);
      return recordOverageMeterEntriesInTx(accountId, amountMicros, refId, nowMs);
    },

    recordOverageMeterEntries(params: RecordOverageMeterEntriesParams): RecordOverageMeterEntriesResult {
      const accountId = validateNonEmptyString(params.accountId, 'accountId');
      const refId = validateNonEmptyString(params.refId, 'refId');
      const amountMicros = validatePositiveSafeInt(params.amountMicros, 'amountMicros');
      const nowMs = resolveNowMs(params.nowMs);
      return recordOverageMeterEntriesTxn.immediate(accountId, amountMicros, refId, nowMs);
    },

    reapAllForAccountInTx(accountId: string, nowMs?: number): void {
      const validAccount = validateNonEmptyString(accountId, 'accountId');
      reapAllForAccountInTx(validAccount, resolveNowMs(nowMs));
    },

    reapExpiredReservations(nowMs?: number, opts?: ReapExpiredOptions): ReapExpiredResult {
      const resolvedNow = resolveNowMs(nowMs);
      const accountId =
        opts?.accountId !== undefined ? validateNonEmptyString(opts.accountId, 'accountId') : undefined;
      const batchSize =
        opts?.batchSize !== undefined
          ? validatePositiveSafeInt(opts.batchSize, 'batchSize')
          : DEFAULT_REAP_BATCH_SIZE;

      let totalReaped = 0;
      let totalRefunded = 0;
      while (true) {
        const batch = reapBatchTxn.immediate(resolvedNow, accountId, batchSize);
        totalReaped += batch.reapedCount;
        totalRefunded = safeAdd(totalRefunded, batch.refundedMicros, 'total reaped micros');
        if (batch.reapedCount < batchSize) break;
      }
      return { reapedCount: totalReaped, refundedMicros: totalRefunded };
    },

    reserveFunds(params: ReserveFundsParams): LedgerReservation {
      const accountId = validateNonEmptyString(params.accountId, 'accountId');
      const refId = validateNonEmptyString(params.refId, 'refId');
      const amountMicros = validatePositiveSafeInt(params.amountMicros, 'amountMicros');
      const ttlMs = validatePositiveSafeInt(params.ttlMs, 'ttlMs');
      const nowMs = resolveNowMs(params.nowMs);
      if (typeof params.allowZeroCogsTrial !== 'boolean') {
        throw new LedgerError('INVALID_AMOUNT', 'allowZeroCogsTrial must be a boolean');
      }
      const allowPaidTrial = params.allowPaidTrial === undefined ? true : params.allowPaidTrial;
      if (typeof allowPaidTrial !== 'boolean') {
        throw new LedgerError('INVALID_AMOUNT', 'allowPaidTrial must be a boolean');
      }
      const allowBetaPaid = params.allowBetaPaid === undefined ? false : params.allowBetaPaid;
      if (typeof allowBetaPaid !== 'boolean') {
        throw new LedgerError('INVALID_AMOUNT', 'allowBetaPaid must be a boolean');
      }
      const effectiveCapMicros =
        params.dailyPaidTrialCapMicros === undefined
          ? defaultDailyPaidTrialCapMicros
          : params.dailyPaidTrialCapMicros === null
            ? null
            : validateNonNegativeSafeInt(params.dailyPaidTrialCapMicros, 'dailyPaidTrialCapMicros');
      return reserveFundsTxn.immediate(
        accountId,
        amountMicros,
        refId,
        params.allowZeroCogsTrial,
        allowPaidTrial,
        allowBetaPaid,
        effectiveCapMicros,
        ttlMs,
        nowMs
      );
    },

    reserveFundsUpTo(params: ReserveFundsParams): ReserveFundsUpToResult {
      const accountId = validateNonEmptyString(params.accountId, 'accountId');
      const refId = validateNonEmptyString(params.refId, 'refId');
      const amountMicros = validatePositiveSafeInt(params.amountMicros, 'amountMicros');
      const ttlMs = validatePositiveSafeInt(params.ttlMs, 'ttlMs');
      const nowMs = resolveNowMs(params.nowMs);
      if (typeof params.allowZeroCogsTrial !== 'boolean') {
        throw new LedgerError('INVALID_AMOUNT', 'allowZeroCogsTrial must be a boolean');
      }
      const allowPaidTrial = params.allowPaidTrial === undefined ? true : params.allowPaidTrial;
      if (typeof allowPaidTrial !== 'boolean') {
        throw new LedgerError('INVALID_AMOUNT', 'allowPaidTrial must be a boolean');
      }
      const allowBetaPaid = params.allowBetaPaid === undefined ? false : params.allowBetaPaid;
      if (typeof allowBetaPaid !== 'boolean') {
        throw new LedgerError('INVALID_AMOUNT', 'allowBetaPaid must be a boolean');
      }
      const effectiveCapMicros =
        params.dailyPaidTrialCapMicros === undefined
          ? defaultDailyPaidTrialCapMicros
          : params.dailyPaidTrialCapMicros === null
            ? null
            : validateNonNegativeSafeInt(params.dailyPaidTrialCapMicros, 'dailyPaidTrialCapMicros');
      return reserveFundsUpToTxn.immediate(
        accountId,
        amountMicros,
        refId,
        params.allowZeroCogsTrial,
        allowPaidTrial,
        allowBetaPaid,
        effectiveCapMicros,
        ttlMs,
        nowMs
      );
    },

    recordPaidTrialCogsLoss(params: {
      refId: string;
      accountId: string;
      cogsMicros: number;
      nowMs?: number;
    }): void {
      const refId = validateNonEmptyString(params.refId, 'refId');
      const accountId = validateNonEmptyString(params.accountId, 'accountId');
      const cogsMicros = validatePositiveSafeInt(params.cogsMicros, 'cogsMicros');
      const nowMs = resolveNowMs(params.nowMs);
      recordPaidTrialLossTxn.immediate(refId, accountId, cogsMicros, nowMs);
    },

    getDailyPaidTrialCogsStatus(opts?: { nowMs?: number; capMicros?: number | null }): DailyPaidTrialCogsStatus {
      const nowMs = resolveNowMs(opts?.nowMs);
      const capMicros =
        opts?.capMicros === undefined
          ? defaultDailyPaidTrialCapMicros
          : opts.capMicros === null
            ? null
            : validateNonNegativeSafeInt(opts.capMicros, 'capMicros');
      return getDailyPaidTrialStatusTxn.immediate(nowMs, capMicros);
    },

    isDailyPaidTrialCapExceeded(opts?: { nowMs?: number; capMicros?: number | null }): boolean {
      const status = this.getDailyPaidTrialCogsStatus(opts);
      return status.capReached;
    },

    extendReservation(params: ExtendLedgerReservationParams): ExtendedLedgerReservation {
      const refId = validateNonEmptyString(params.refId, 'refId');
      const accountId = validateNonEmptyString(params.accountId, 'accountId');
      const ttlMs = validatePositiveSafeInt(params.ttlMs, 'ttlMs');
      const nowMs = resolveNowMs(params.nowMs);
      const outcome = extendReservationTxn.immediate(refId, accountId, ttlMs, nowMs);
      if (!outcome.ok) throw outcome.error;
      return outcome.value;
    },

    commitReservation(params: CommitLedgerReservationParams): CommitLedgerReservationResult {
      const refId = validateNonEmptyString(params.refId, 'refId');
      const actualMicros = validateNonNegativeSafeInt(params.actualMicros, 'actualMicros');
      const nowMs = resolveNowMs(params.nowMs);
      const outcome = commitReservationTxn.immediate(refId, actualMicros, nowMs);
      if (!outcome.ok) throw outcome.error;
      return outcome.value;
    },

    releaseReservation(params: ReleaseLedgerReservationParams): ReleaseLedgerReservationResult {
      const refId = validateNonEmptyString(params.refId, 'refId');
      const nowMs = resolveNowMs(params.nowMs);
      return releaseReservationTxn.immediate(refId, nowMs);
    }
  };
}

export type BillingLedger = ReturnType<typeof createBillingLedger>;
