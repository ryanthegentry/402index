import type { Database } from 'better-sqlite3';

// Spend caps for real sats. checkJob() must be called before any money moves;
// recordSpend() after settlement succeeds. The ledger is persisted so the
// cumulative cap survives restarts.
export type GuardCode =
  | 'JOB_CAP'
  | 'TOTAL_CAP'
  | 'PRINCIPAL_JOB_CAP'
  | 'PRINCIPAL_TOTAL_CAP'
  | 'USD_RUN_CAP'
  | 'USD_DAILY_CAP'
  | 'KILL_SWITCH_ACTIVE'
  | 'RUN_CAP_EXCEEDED'
  | 'DAILY_CAP_EXCEEDED'
  | 'REFUND_ABUSE_CAP_EXCEEDED';

export class GuardError extends Error {
  code: GuardCode;
  constructor(code: GuardCode, message: string) {
    super(message);
    this.name = 'GuardError';
    this.code = code;
  }
}

export interface GuardLimits {
  maxSatsPerJob: number;
  maxTotalSats: number;
}

// Resolved per-request from the bearer token (overrides) or config (defaults).
export interface PrincipalLimits {
  principal: string;
  maxSatsPerJob: number;
  maxTotalSats: number;
  vkId?: string | null;
  maxUsdPerRun?: number | null;
  maxUsdDaily?: number | null;
  stateTtlSeconds?: number;
}

export function createGuards(db: Database, limits: GuardLimits) {
  const sumStmt = db.prepare('SELECT COALESCE(SUM(sats), 0) AS total FROM spend_ledger');
  const principalSumStmt = db.prepare('SELECT COALESCE(SUM(sats), 0) AS total FROM spend_ledger WHERE principal = ?');
  const insertStmt = db.prepare('INSERT INTO spend_ledger (sats, upstream) VALUES (?, ?)');
  const vkDailyLedgerStmt = db.prepare(
    `SELECT COALESCE(SUM(charged_usd), 0) AS total
     FROM spend_ledger
     WHERE vk_id = ?
       AND (delivered IS NULL OR delivered = 1)
       AND COALESCE(settled_at, created_at) >= datetime('now', 'start of day')`
  );
  const vkPendingStmt = db.prepare(
    `SELECT COALESCE(SUM(charged_usd), 0) AS total
     FROM pending_jobs
     WHERE vk_id = ?
       AND created_at >= datetime('now', ?)`
  );

  function totalSpent(): number {
    return (sumStmt.get() as { total: number }).total;
  }

  return {
    totalSpent,
    checkJob(sats: number, forPrincipal?: PrincipalLimits): void {
      if (sats > limits.maxSatsPerJob) {
        throw new GuardError('JOB_CAP', `job of ${sats} sats exceeds per-job cap ${limits.maxSatsPerJob}`);
      }
      const total = totalSpent();
      if (total + sats > limits.maxTotalSats) {
        throw new GuardError('TOTAL_CAP', `job of ${sats} sats would take total to ${total + sats}, over cap ${limits.maxTotalSats}`);
      }
      if (forPrincipal) {
        if (sats > forPrincipal.maxSatsPerJob) {
          throw new GuardError(
            'PRINCIPAL_JOB_CAP',
            `job of ${sats} sats exceeds principal "${forPrincipal.principal}" per-job cap ${forPrincipal.maxSatsPerJob}`
          );
        }
        const spent = (principalSumStmt.get(forPrincipal.principal) as { total: number }).total;
        if (spent + sats > forPrincipal.maxTotalSats) {
          throw new GuardError(
            'PRINCIPAL_TOTAL_CAP',
            `job of ${sats} sats would take principal "${forPrincipal.principal}" to ${spent + sats}, over cap ${forPrincipal.maxTotalSats}`
          );
        }
      }
    },
    checkUsdCaps(chargedUsd: number, forPrincipal?: PrincipalLimits): void {
      if (!forPrincipal) return;
      if (forPrincipal.maxUsdPerRun !== null && forPrincipal.maxUsdPerRun !== undefined) {
        if (
          !Number.isFinite(forPrincipal.maxUsdPerRun) ||
          forPrincipal.maxUsdPerRun <= 0 ||
          !Number.isFinite(chargedUsd) ||
          Math.round(chargedUsd * 1e6) > Math.round(forPrincipal.maxUsdPerRun * 1e6)
        ) {
          throw new GuardError(
            'USD_RUN_CAP',
            `charge of $${Number.isFinite(chargedUsd) ? chargedUsd.toFixed(2) : 'NaN'} exceeds per-run USD cap $${forPrincipal.maxUsdPerRun}`
          );
        }
      }
      if (forPrincipal.maxUsdDaily !== null && forPrincipal.maxUsdDaily !== undefined) {
        if (
          !Number.isFinite(forPrincipal.maxUsdDaily) ||
          forPrincipal.maxUsdDaily <= 0 ||
          typeof forPrincipal.vkId !== 'string' ||
          forPrincipal.vkId.length === 0 ||
          !Number.isFinite(chargedUsd)
        ) {
          throw new GuardError(
            'USD_DAILY_CAP',
            `cannot verify daily USD cap $${forPrincipal.maxUsdDaily} for charge`
          );
        }
        const ttlSeconds =
          typeof forPrincipal.stateTtlSeconds === 'number' &&
          Number.isFinite(forPrincipal.stateTtlSeconds) &&
          forPrincipal.stateTtlSeconds > 0
            ? Math.floor(forPrincipal.stateTtlSeconds)
            : 90;
        const ledgerTotal = (vkDailyLedgerStmt.get(forPrincipal.vkId) as { total: number }).total;
        const pendingTotal = (vkPendingStmt.get(forPrincipal.vkId, `-${ttlSeconds} seconds`) as { total: number }).total;
        const dailySpent = ledgerTotal + pendingTotal;
        if (
          !Number.isFinite(dailySpent) ||
          Math.round((dailySpent + chargedUsd) * 1e6) > Math.round(forPrincipal.maxUsdDaily * 1e6)
        ) {
          throw new GuardError(
            'USD_DAILY_CAP',
            `charge of $${chargedUsd.toFixed(2)} would take UTC-day spend to $${(dailySpent + chargedUsd).toFixed(2)}, over cap $${forPrincipal.maxUsdDaily}`
          );
        }
      }
    },
    recordSpend(sats: number, upstream: string): void {
      insertStmt.run(sats, upstream);
    }
  };
}
