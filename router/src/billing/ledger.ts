import type { Database } from 'better-sqlite3';

export type LedgerErrorCode =
  | 'INSUFFICIENT_BALANCE'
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

export type CreditKind = 'trial_grant' | 'plan_allowance' | 'credit_pack' | 'x402_topup';
export type LedgerEntryKind = CreditKind | 'reserve' | 'commit' | 'release' | 'overage_meter';
export type LedgerBucket = 'paid' | 'zero_cogs_trial' | 'paid_trial';
export type ReservationStatus = 'pending' | 'committed' | 'released' | 'expired';

const VALID_CREDIT_KINDS = new Set<string>(['trial_grant', 'plan_allowance', 'credit_pack', 'x402_topup']);
const VALID_BUCKETS = new Set<string>(['paid', 'zero_cogs_trial', 'paid_trial']);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const DEFAULT_REAP_BATCH_SIZE = 100;

export interface AccountBalance {
  accountId: string;
  paidMicros: number;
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
  ttlMs: number;
  nowMs?: number;
}

export interface LedgerReservation {
  refId: string;
  accountId: string;
  status: 'pending';
  reservedMicros: number;
  paidDebitedMicros: number;
  trialPaidDebitedMicros: number;
  trialZeroCogsDebitedMicros: number;
  allowZeroCogsTrial: boolean;
  usedZeroCogsTrial: boolean;
  expiresAtMs: number;
  idempotent: boolean;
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
  trial_paid_debited_micros: number;
  trial_zero_cogs_debited_micros: number;
  allow_zero_cogs_trial: number;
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
  const totalMicros = safeAdd(
    row.paid_micros,
    safeAdd(row.trial_paid_micros, row.trial_zero_cogs_micros, 'balance total'),
    'balance total'
  );
  return {
    accountId: row.account_id,
    paidMicros: row.paid_micros,
    trialPaidMicros: row.trial_paid_micros,
    trialZeroCogsMicros: row.trial_zero_cogs_micros,
    totalMicros
  };
}

export function createBillingLedger(db: Database) {
  const stmtHasAccount = db.prepare('SELECT 1 AS present FROM account_balances WHERE account_id = ?');
  const stmtGetBalance = db.prepare(
    'SELECT account_id, paid_micros, trial_paid_micros, trial_zero_cogs_micros FROM account_balances WHERE account_id = ?'
  );
  const stmtEnsureAccount = db.prepare(
    `INSERT INTO account_balances (account_id, paid_micros, trial_paid_micros, trial_zero_cogs_micros)
     VALUES (?, 0, 0, 0)
     ON CONFLICT(account_id) DO NOTHING`
  );
  const stmtUpdateBalances = db.prepare(
    `UPDATE account_balances
     SET paid_micros = ?,
         trial_paid_micros = ?,
         trial_zero_cogs_micros = ?,
         updated_at = datetime('now')
     WHERE account_id = ?`
  );
  const stmtEntriesByRef = db.prepare(
    'SELECT entry_id, account_id, kind, bucket, amount_micros, ref_id FROM billing_ledger_entries WHERE ref_id = ?'
  );
  const stmtInsertEntry = db.prepare(
    `INSERT INTO billing_ledger_entries (account_id, kind, bucket, amount_micros, ref_id)
     VALUES (?, ?, ?, ?, ?)`
  );
  const stmtGetReservation = db.prepare('SELECT * FROM billing_reservations WHERE ref_id = ?');
  const stmtInsertReservation = db.prepare(
    `INSERT INTO billing_reservations
      (ref_id, account_id, status, reserved_micros, actual_micros,
       paid_debited_micros, trial_paid_debited_micros, trial_zero_cogs_debited_micros,
       allow_zero_cogs_trial, created_at_ms, expires_at_ms, finalized_at_ms)
     VALUES (?, ?, 'pending', ?, NULL, ?, ?, ?, ?, ?, ?, NULL)`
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
     SET status = 'committed', actual_micros = ?, finalized_at_ms = ?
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
    refId: string
  ): void {
    const bal = stmtGetBalance.get(row.account_id) as AccountBalanceRow | undefined;
    if (!bal) {
      throw new LedgerError('ACCOUNT_NOT_FOUND', `account "${row.account_id}" not found`);
    }
    const nextPaid = safeAdd(bal.paid_micros, row.paid_debited_micros, 'restore paid_micros');
    const nextTrialPaid = safeAdd(bal.trial_paid_micros, row.trial_paid_debited_micros, 'restore trial_paid_micros');
    const nextTrialZero = safeAdd(
      bal.trial_zero_cogs_micros,
      row.trial_zero_cogs_debited_micros,
      'restore trial_zero_cogs_micros'
    );
    safeAdd(nextPaid, safeAdd(nextTrialPaid, nextTrialZero, 'restore total'), 'restore total');

    stmtUpdateBalances.run(nextPaid, nextTrialPaid, nextTrialZero, row.account_id);

    if (row.paid_debited_micros > 0) {
      stmtInsertEntry.run(row.account_id, kind, 'paid', row.paid_debited_micros, refId);
    }
    if (row.trial_paid_debited_micros > 0) {
      stmtInsertEntry.run(row.account_id, kind, 'paid_trial', row.trial_paid_debited_micros, refId);
    }
    if (row.trial_zero_cogs_debited_micros > 0) {
      stmtInsertEntry.run(row.account_id, kind, 'zero_cogs_trial', row.trial_zero_cogs_debited_micros, refId);
    }
  }

  function expireSingleReservationInTx(row: ReservationRow, nowMs: number): boolean {
    const res = stmtMarkExpired.run(nowMs, row.ref_id);
    if (res.changes !== 1) return false;
    restoreReservationBucketsInTx(row, 'release', row.ref_id);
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

  const creditAccountTxn = db.transaction(
    (
      accountId: string,
      kind: CreditKind,
      bucket: LedgerBucket,
      amountMicros: number,
      refId: string
    ): CreditAccountResult => {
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
      let nextTrialPaid = bal.trial_paid_micros;
      let nextTrialZero = bal.trial_zero_cogs_micros;

      if (bucket === 'paid') {
        nextPaid = safeAdd(bal.paid_micros, amountMicros, 'credit paid_micros');
      } else if (bucket === 'paid_trial') {
        nextTrialPaid = safeAdd(bal.trial_paid_micros, amountMicros, 'credit trial_paid_micros');
      } else {
        nextTrialZero = safeAdd(bal.trial_zero_cogs_micros, amountMicros, 'credit trial_zero_cogs_micros');
      }

      const totalMicros = safeAdd(nextPaid, safeAdd(nextTrialPaid, nextTrialZero, 'credit total'), 'credit total');

      stmtInsertEntry.run(accountId, kind, bucket, amountMicros, refId);
      stmtUpdateBalances.run(nextPaid, nextTrialPaid, nextTrialZero, accountId);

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
          trialPaidMicros: nextTrialPaid,
          trialZeroCogsMicros: nextTrialZero,
          totalMicros
        }
      };
    }
  );

  const reserveFundsTxn = db.transaction(
    (
      accountId: string,
      amountMicros: number,
      refId: string,
      allowZeroCogsTrial: boolean,
      ttlMs: number,
      nowMs: number
    ): LedgerReservation => {
      reapAllForAccountInTx(accountId, nowMs);

      const existingRes = stmtGetReservation.get(refId) as ReservationRow | undefined;
      if (existingRes) {
        if (
          existingRes.status === 'pending' &&
          existingRes.expires_at_ms > nowMs &&
          existingRes.account_id === accountId &&
          existingRes.reserved_micros === amountMicros &&
          (existingRes.allow_zero_cogs_trial === 1) === allowZeroCogsTrial
        ) {
          return {
            refId: existingRes.ref_id,
            accountId: existingRes.account_id,
            status: 'pending',
            reservedMicros: existingRes.reserved_micros,
            paidDebitedMicros: existingRes.paid_debited_micros,
            trialPaidDebitedMicros: existingRes.trial_paid_debited_micros,
            trialZeroCogsDebitedMicros: existingRes.trial_zero_cogs_debited_micros,
            allowZeroCogsTrial,
            usedZeroCogsTrial: existingRes.trial_zero_cogs_debited_micros > 0,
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
      let paidDebited = 0;

      if (allowZeroCogsTrial) {
        trialZeroDebited = Math.min(bal.trial_zero_cogs_micros, remaining);
        remaining -= trialZeroDebited;
      }
      trialPaidDebited = Math.min(bal.trial_paid_micros, remaining);
      remaining -= trialPaidDebited;

      paidDebited = Math.min(bal.paid_micros, remaining);
      remaining -= paidDebited;

      if (remaining > 0) {
        throw new LedgerError(
          'INSUFFICIENT_BALANCE',
          `account "${accountId}" has insufficient eligible balance for ${amountMicros} micros`
        );
      }

      const expiresAtMs = safeAdd(nowMs, ttlMs, 'expiresAtMs');
      const nextPaid = bal.paid_micros - paidDebited;
      const nextTrialPaid = bal.trial_paid_micros - trialPaidDebited;
      const nextTrialZero = bal.trial_zero_cogs_micros - trialZeroDebited;

      stmtInsertReservation.run(
        refId,
        accountId,
        amountMicros,
        paidDebited,
        trialPaidDebited,
        trialZeroDebited,
        allowZeroCogsTrial ? 1 : 0,
        nowMs,
        expiresAtMs
      );
      stmtUpdateBalances.run(nextPaid, nextTrialPaid, nextTrialZero, accountId);

      if (trialZeroDebited > 0) {
        stmtInsertEntry.run(accountId, 'reserve', 'zero_cogs_trial', -trialZeroDebited, refId);
      }
      if (trialPaidDebited > 0) {
        stmtInsertEntry.run(accountId, 'reserve', 'paid_trial', -trialPaidDebited, refId);
      }
      if (paidDebited > 0) {
        stmtInsertEntry.run(accountId, 'reserve', 'paid', -paidDebited, refId);
      }

      return {
        refId,
        accountId,
        status: 'pending',
        reservedMicros: amountMicros,
        paidDebitedMicros: paidDebited,
        trialPaidDebitedMicros: trialPaidDebited,
        trialZeroCogsDebitedMicros: trialZeroDebited,
        allowZeroCogsTrial,
        usedZeroCogsTrial: trialZeroDebited > 0,
        expiresAtMs,
        idempotent: false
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

      const nextExpiresAtMs = safeAdd(nowMs, ttlMs, 'extended expiresAtMs');
      stmtExtendReservation.run(nextExpiresAtMs, refId);
      return {
        ok: true,
        value: {
          refId,
          accountId,
          status: 'pending',
          expiresAtMs: nextExpiresAtMs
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
        const nextTrialPaid = safeAdd(bal.trial_paid_micros, trialPaidRefund, 'commit refund trial_paid_micros');
        const nextTrialZero = safeAdd(
          bal.trial_zero_cogs_micros,
          trialZeroRefund,
          'commit refund trial_zero_cogs_micros'
        );
        safeAdd(nextPaid, safeAdd(nextTrialPaid, nextTrialZero, 'commit refund total'), 'commit refund total');
        stmtUpdateBalances.run(nextPaid, nextTrialPaid, nextTrialZero, row.account_id);
      }

      stmtMarkCommitted.run(actualMicros, nowMs, refId);

      if (unusedMicros === 0) {
        const firstDebitedBucket: LedgerBucket =
          row.trial_zero_cogs_debited_micros > 0
            ? 'zero_cogs_trial'
            : row.trial_paid_debited_micros > 0
              ? 'paid_trial'
              : 'paid';
        stmtInsertEntry.run(row.account_id, 'commit', firstDebitedBucket, 0, refId);
      } else {
        if (paidRefund > 0) {
          stmtInsertEntry.run(row.account_id, 'commit', 'paid', paidRefund, refId);
        }
        if (trialPaidRefund > 0) {
          stmtInsertEntry.run(row.account_id, 'commit', 'paid_trial', trialPaidRefund, refId);
        }
        if (trialZeroRefund > 0) {
          stmtInsertEntry.run(row.account_id, 'commit', 'zero_cogs_trial', trialZeroRefund, refId);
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
      restoreReservationBucketsInTx(row, 'release', refId);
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

    creditAccount(params: CreditAccountParams): CreditAccountResult {
      const accountId = validateNonEmptyString(params.accountId, 'accountId');
      const refId = validateNonEmptyString(params.refId, 'refId');
      const amountMicros = validatePositiveSafeInt(params.amountMicros, 'amountMicros');
      if (!VALID_CREDIT_KINDS.has(params.kind)) {
        throw new LedgerError('INVALID_AMOUNT', `invalid credit kind "${String(params.kind)}"`);
      }
      if (!VALID_BUCKETS.has(params.bucket)) {
        throw new LedgerError('INVALID_AMOUNT', `invalid bucket "${String(params.bucket)}"`);
      }
      return creditAccountTxn.immediate(accountId, params.kind, params.bucket, amountMicros, refId);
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
      return reserveFundsTxn.immediate(
        accountId,
        amountMicros,
        refId,
        params.allowZeroCogsTrial,
        ttlMs,
        nowMs
      );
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
