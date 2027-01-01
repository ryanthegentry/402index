import { randomBytes } from 'node:crypto';
import Stripe from 'stripe';
import type { Database } from 'better-sqlite3';
import type { RouterConfig } from '../config.js';
import { ROLLING_WINDOW_MS, type SpendCapStore } from '../spend-caps.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../backup.js';
import type { BillingLedger } from './ledger.js';

export const CLOSED_LOOP_DAILY_CAP_MICROS = 2_000_000_000; // $2,000/day (31 CFR § 1010.100(ff)(4)(iii)(A))
export const CLOSED_LOOP_MAX_BALANCE_MICROS = 2_000_000_000; // $2,000 stored-value ceiling
export const CHECKOUT_RESERVATION_TTL_MS = 1_800_000; // 30 minutes
export const STRIPE_INTERACTIVE_TIMEOUT_MS = 5_000; // <= 6_000 ms
export const DEFAULT_STRIPE_OVERAGE_METER_EVENT_NAME = '402index_overage_micros';
export const STRIPE_OVERAGE_METER_UNIT = 'micro_usd';
export const STRIPE_OVERAGE_METER_UNIT_MICROS = 1; // 1 meter unit = 1 micro-USD = $0.000001

const LIVE_STRIPE_KEY_RE = /^(?:sk|rk)_live_/i;
const ACCOUNT_ID_RE = /^acct_[0-9a-f]{32}$/;

export type PlanId = 'starter' | 'builder' | 'scale';
export type CreditPackId = 'pack_10' | 'pack_25' | 'pack_100';
export type ZapriteCreditPackId =
  | 'pack_5'
  | 'pack_10'
  | 'pack_25'
  | 'pack_50'
  | 'pack_100'
  | 'pack_250'
  | 'pack_500';
export type CheckoutKind = 'credit_pack' | 'plan';

export interface MonthlyPlanSpec {
  id: PlanId;
  name: string;
  priceUsd: number;
  amountCents: number;
  allowanceMicros: number;
}

export interface CreditPackSpec {
  id: CreditPackId;
  name: string;
  priceUsd: number;
  amountCents: number;
  amountMicros: number;
}

export interface ZapriteCreditPackSpec {
  id: ZapriteCreditPackId;
  name: string;
  priceUsd: number;
  amountCents: number;
  amountMicros: number;
}

export const STRIPE_MONTHLY_PLANS: Readonly<Record<PlanId, Readonly<MonthlyPlanSpec>>> = Object.freeze({
  starter: Object.freeze({
    id: 'starter',
    name: 'Starter',
    priceUsd: 25,
    amountCents: 2500,
    allowanceMicros: 25_000_000
  }),
  builder: Object.freeze({
    id: 'builder',
    name: 'Builder',
    priceUsd: 100,
    amountCents: 10000,
    allowanceMicros: 100_000_000
  }),
  scale: Object.freeze({
    id: 'scale',
    name: 'Scale',
    priceUsd: 500,
    amountCents: 50000,
    allowanceMicros: 500_000_000
  })
});

export const STRIPE_CREDIT_PACKS: Readonly<Record<CreditPackId, Readonly<CreditPackSpec>>> = Object.freeze({
  pack_10: Object.freeze({
    id: 'pack_10',
    name: '$10 Credit Pack',
    priceUsd: 10,
    amountCents: 1000,
    amountMicros: 10_000_000
  }),
  pack_25: Object.freeze({
    id: 'pack_25',
    name: '$25 Credit Pack',
    priceUsd: 25,
    amountCents: 2500,
    amountMicros: 25_000_000
  }),
  pack_100: Object.freeze({
    id: 'pack_100',
    name: '$100 Credit Pack',
    priceUsd: 100,
    amountCents: 10000,
    amountMicros: 100_000_000
  })
});

export const ZAPRITE_CREDIT_PACKS: Readonly<Record<ZapriteCreditPackId, Readonly<ZapriteCreditPackSpec>>> =
  Object.freeze({
    pack_5: Object.freeze({
      id: 'pack_5',
      name: '$5 Credit Pack',
      priceUsd: 5,
      amountCents: 500,
      amountMicros: 5_000_000
    }),
    pack_10: Object.freeze({
      id: 'pack_10',
      name: '$10 Credit Pack',
      priceUsd: 10,
      amountCents: 1000,
      amountMicros: 10_000_000
    }),
    pack_25: Object.freeze({
      id: 'pack_25',
      name: '$25 Credit Pack',
      priceUsd: 25,
      amountCents: 2500,
      amountMicros: 25_000_000
    }),
    pack_50: Object.freeze({
      id: 'pack_50',
      name: '$50 Credit Pack',
      priceUsd: 50,
      amountCents: 5000,
      amountMicros: 50_000_000
    }),
    pack_100: Object.freeze({
      id: 'pack_100',
      name: '$100 Credit Pack',
      priceUsd: 100,
      amountCents: 10000,
      amountMicros: 100_000_000
    }),
    pack_250: Object.freeze({
      id: 'pack_250',
      name: '$250 Credit Pack',
      priceUsd: 250,
      amountCents: 25000,
      amountMicros: 250_000_000
    }),
    pack_500: Object.freeze({
      id: 'pack_500',
      name: '$500 Credit Pack',
      priceUsd: 500,
      amountCents: 50000,
      amountMicros: 500_000_000
    })
  });

export type StripeBillingErrorCode =
  | 'BILLING_NOT_LIVE'
  | 'ACCOUNT_NOT_FOUND'
  | 'ACCOUNT_FROZEN'
  | 'NO_STRIPE_CUSTOMER'
  | 'INVALID_BILLING_ITEM'
  | 'DAILY_CLOSED_LOOP_CAP_EXCEEDED'
  | 'CLOSED_LOOP_BALANCE_CAP_EXCEEDED'
  | 'STRIPE_NOT_CONFIGURED'
  | 'STRIPE_API_ERROR';

export class StripeBillingError extends Error {
  readonly code: StripeBillingErrorCode;
  readonly status: number;

  constructor(code: StripeBillingErrorCode, status: number, message: string) {
    super(message);
    this.name = 'StripeBillingError';
    this.code = code;
    this.status = status;
  }
}

export function isLiveStripeKey(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  return LIVE_STRIPE_KEY_RE.test(raw.trim());
}

export interface StripeBootSafetyInput {
  stripeSecretKey: string;
  stripeLiveBillingEnabled: boolean;
  fintechCounselSignedOff: boolean;
  stripeTestBillingEnabled: boolean;
}

export function assertStripeBootSafety(
  config: StripeBootSafetyInput,
  env: NodeJS.ProcessEnv = process.env
): void {
  const liveKey = isLiveStripeKey(config.stripeSecretKey);
  if (liveKey) {
    if (config.stripeLiveBillingEnabled !== true || config.fintechCounselSignedOff !== true) {
      throw new Error(
        'Refusing to boot with a live Stripe key (sk_live_*/rk_live_*) unless BOTH ' +
          'STRIPE_LIVE_BILLING_ENABLED=true AND FINTECH_COUNSEL_SIGNED_OFF=true'
      );
    }
  }
  if (config.stripeTestBillingEnabled === true) {
    if (env.NODE_ENV === 'production') {
      throw new Error('STRIPE_TEST_BILLING_ENABLED=true is forbidden when NODE_ENV=production');
    }
    if (liveKey) {
      throw new Error('STRIPE_TEST_BILLING_ENABLED=true is forbidden when a live Stripe key is configured');
    }
    if (config.stripeLiveBillingEnabled === true) {
      throw new Error('STRIPE_TEST_BILLING_ENABLED=true cannot be combined with STRIPE_LIVE_BILLING_ENABLED=true');
    }
  }
}

export function isStripeBillingActive(
  config: Pick<RouterConfig, 'stripeLiveBillingEnabled' | 'stripeTestBillingEnabled'>
): boolean {
  return config.stripeLiveBillingEnabled === true || config.stripeTestBillingEnabled === true;
}

export function expectedStripeLivemode(
  config: Pick<RouterConfig, 'stripeLiveBillingEnabled' | 'stripeTestBillingEnabled'>
): boolean {
  return config.stripeLiveBillingEnabled === true;
}

export function resolvePlanIdFromPriceId(
  config: Pick<RouterConfig, 'stripePriceStarter' | 'stripePriceBuilder' | 'stripePriceScale'>,
  priceId: string | null | undefined
): PlanId | null {
  if (typeof priceId !== 'string') return null;
  const trimmed = priceId.trim();
  if (!trimmed) return null;
  if (config.stripePriceStarter && trimmed === config.stripePriceStarter) return 'starter';
  if (config.stripePriceBuilder && trimmed === config.stripePriceBuilder) return 'builder';
  if (config.stripePriceScale && trimmed === config.stripePriceScale) return 'scale';
  return null;
}

export function isKnownPlanId(raw: unknown): raw is PlanId {
  return typeof raw === 'string' && Object.prototype.hasOwnProperty.call(STRIPE_MONTHLY_PLANS, raw);
}

export function isKnownCreditPackId(raw: unknown): raw is CreditPackId {
  return typeof raw === 'string' && Object.prototype.hasOwnProperty.call(STRIPE_CREDIT_PACKS, raw);
}

export function isKnownZapriteCreditPackId(raw: unknown): raw is ZapriteCreditPackId {
  return typeof raw === 'string' && Object.prototype.hasOwnProperty.call(ZAPRITE_CREDIT_PACKS, raw);
}

export interface StripeBillingLike {
  customers: {
    create(
      params: Record<string, unknown>,
      options?: { idempotencyKey?: string; timeout?: number }
    ): Promise<{ id: string }>;
  };
  checkout: {
    sessions: {
      create(
        params: Record<string, unknown>,
        options?: { idempotencyKey?: string; timeout?: number }
      ): Promise<{ id: string; url: string | null; expires_at?: number | null }>;
    };
  };
  billingPortal: {
    sessions: {
      create(
        params: Record<string, unknown>,
        options?: { timeout?: number }
      ): Promise<{ id?: string; url: string }>;
    };
  };
  billing: {
    meterEvents: {
      create(
        params: {
          event_name: string;
          payload: { stripe_customer_id: string; value: string };
          identifier: string;
          timestamp: number;
        },
        options?: { timeout?: number }
      ): Promise<unknown>;
    };
  };
  charges: {
    retrieve(
      id: string,
      options?: { timeout?: number }
    ): Promise<{
      id: string;
      customer?: string | { id: string } | null;
      payment_intent?: string | { id: string } | null;
      metadata?: Record<string, string> | null;
    }>;
  };
  paymentIntents: {
    retrieve(
      id: string,
      options?: { timeout?: number }
    ): Promise<{
      id: string;
      customer?: string | { id: string } | null;
      metadata?: Record<string, string> | null;
    }>;
  };
  webhooks: {
    constructEvent(payload: string | Buffer, header: string | Buffer | string[], secret: string): Stripe.Event;
  };
}

export interface ActiveSubscriptionInfo {
  subscription_id: string;
  account_id: string;
  stripe_customer_id: string;
  plan_id: PlanId;
  status: string;
  current_period_end_ms: number | null;
  updated_at_ms: number;
}

export interface AccountBillingSummary {
  billing_enabled: boolean;
  subscription: ActiveSubscriptionInfo | null;
  remaining_daily_cap_micros: number;
  daily_cap_micros: number;
  used_24h_micros: number;
  completed_loads_24h_micros: number;
  open_checkout_loads_micros: number;
  open_zaprite_topup_loads_micros: number;
  has_stripe_customer: boolean;
  plans: readonly MonthlyPlanSpec[];
  credit_packs: readonly CreditPackSpec[];
  zaprite_topup_enabled: boolean;
  zaprite_max_pack_usd: number;
  zaprite_credit_packs: readonly ZapriteCreditPackSpec[];
}

export interface StripePlansServiceOptions {
  config: RouterConfig;
  billingLedger: BillingLedger;
  spendCapStore: SpendCapStore;
  stripeImpl?: StripeBillingLike;
  nowMs?: () => number;
}

interface AccountBillingRow {
  account_id: string;
  stripe_customer_id: string | null;
  frozen_at_ms: number | null;
  frozen_reason: string | null;
}

interface OverageEventRow {
  run_id: string;
  account_id: string;
  stripe_customer_id: string;
  meter_event_name: string;
  amount_micros: number;
  status: 'pending' | 'reported' | 'failed';
  attempts: number;
  last_error: string | null;
  created_at_ms: number;
  reported_at_ms: number | null;
}

export function createStripePlansService(db: Database, opts: StripePlansServiceOptions) {
  const { config, billingLedger, spendCapStore } = opts;
  const currentNowMs = () => (opts.nowMs ? opts.nowMs() : Date.now());
  const secretEnv = secretEnvFromConfig(config);
  const consoleBase = config.consolePublicUrl.replace(/\/+$/, '');

  let cachedStripe: StripeBillingLike | null = opts.stripeImpl ?? null;
  function getStripeClient(): StripeBillingLike {
    if (cachedStripe) return cachedStripe;
    const key = config.stripeSecretKey.trim();
    if (!key) {
      throw new StripeBillingError('STRIPE_NOT_CONFIGURED', 503, 'STRIPE_SECRET_KEY is not configured');
    }
    cachedStripe = new Stripe(key, {
      apiVersion: Stripe.API_VERSION as Stripe.LatestApiVersion,
      typescript: true,
      timeout: STRIPE_INTERACTIVE_TIMEOUT_MS
    }) as unknown as StripeBillingLike;
    return cachedStripe;
  }

  const stmtGetAccount = db.prepare(
    `SELECT account_id, stripe_customer_id, frozen_at_ms, frozen_reason
     FROM accounts WHERE account_id = ?`
  );
  const stmtSetAccountCustomerIfNull = db.prepare(
    `UPDATE accounts
     SET stripe_customer_id = ?, updated_at_ms = ?
     WHERE account_id = ? AND stripe_customer_id IS NULL`
  );
  const stmtInsertStripeCustomer = db.prepare(
    `INSERT OR IGNORE INTO stripe_customers (stripe_customer_id, account_id, created_at_ms)
     VALUES (?, ?, ?)`
  );
  const stmtExpireStaleCheckouts = db.prepare(
    `UPDATE stripe_checkout_sessions
     SET status = 'expired'
     WHERE account_id = ? AND status IN ('pending_create', 'open') AND expires_at_ms <= ?`
  );
  const stmtSumCompletedLoads24h = db.prepare(
    `SELECT COALESCE(SUM(amount_micros), 0) AS total
     FROM billing_ledger_entries
     WHERE account_id = ?
       AND kind IN ('credit_pack', 'plan_allowance', 'x402_topup', 'zaprite_topup')
       AND amount_micros > 0
       AND COALESCE(created_at_ms, CAST(strftime('%s', created_at) AS INTEGER) * 1000) > ?`
  );
  const stmtSumOpenCheckouts = db.prepare(
    `SELECT COALESCE(SUM(amount_micros), 0) AS total
     FROM stripe_checkout_sessions
     WHERE account_id = ? AND status IN ('pending_create', 'open') AND expires_at_ms > ?`
  );
  const stmtSumOpenCheckoutsExcludingSession = db.prepare(
    `SELECT COALESCE(SUM(amount_micros), 0) AS total
     FROM stripe_checkout_sessions
     WHERE account_id = ?
       AND status IN ('pending_create', 'open')
       AND expires_at_ms > ?
       AND (stripe_session_id IS NULL OR stripe_session_id != ?)`
  );
  const stmtExpireStaleX402Reservations = db.prepare(
    `UPDATE x402_topup_reservations
     SET status = 'expired'
     WHERE account_id = ? AND status = 'pending' AND expires_at_ms <= ?`
  );
  const stmtSumOpenX402Topups = db.prepare(
    `SELECT COALESCE(SUM(amount_micros), 0) AS total
     FROM x402_topup_reservations
     WHERE account_id = ? AND status = 'pending' AND expires_at_ms > ?`
  );
  const stmtSumOpenX402TopupsExcludingReservation = db.prepare(
    `SELECT COALESCE(SUM(amount_micros), 0) AS total
     FROM x402_topup_reservations
     WHERE account_id = ?
       AND status = 'pending'
       AND expires_at_ms > ?
       AND reservation_id != ?`
  );
  const stmtSumActiveX402Settlements = db.prepare(
    `SELECT COALESCE(SUM(s.amount_micros), 0) AS total
     FROM x402_topup_settlements s
     WHERE s.account_id = ?
       AND s.status IN ('pending_settlement', 'uncertain')
       AND NOT EXISTS (
         SELECT 1 FROM x402_topup_reservations r
         WHERE r.reservation_id = s.reservation_id
           AND r.status = 'pending'
           AND r.expires_at_ms > ?
       )`
  );
  const stmtSumActiveX402SettlementsExcludingReservation = db.prepare(
    `SELECT COALESCE(SUM(s.amount_micros), 0) AS total
     FROM x402_topup_settlements s
     WHERE s.account_id = ?
       AND s.status IN ('pending_settlement', 'uncertain')
       AND s.reservation_id != ?
       AND NOT EXISTS (
         SELECT 1 FROM x402_topup_reservations r
         WHERE r.reservation_id = s.reservation_id
           AND r.status = 'pending'
           AND r.expires_at_ms > ?
       )`
  );
  const stmtFailStaleZapritePending = db.prepare(
    `UPDATE zaprite_topup_orders
     SET status = 'failed', checkout_url = NULL, updated_at_ms = ?
     WHERE account_id = ? AND status = 'pending_create' AND expires_at_ms <= ?`
  );
  const stmtFailStaleZapritePendingExcluding = db.prepare(
    `UPDATE zaprite_topup_orders
     SET status = 'failed', checkout_url = NULL, updated_at_ms = ?
     WHERE account_id = ? AND status = 'pending_create' AND expires_at_ms <= ? AND reservation_id != ?`
  );
  const stmtExpireStaleZapriteOpen = db.prepare(
    `UPDATE zaprite_topup_orders
     SET status = 'expired', checkout_url = NULL, updated_at_ms = ?
     WHERE account_id = ? AND status = 'open' AND expires_at_ms <= ?`
  );
  const stmtExpireStaleZapriteOpenExcluding = db.prepare(
    `UPDATE zaprite_topup_orders
     SET status = 'expired', checkout_url = NULL, updated_at_ms = ?
     WHERE account_id = ? AND status = 'open' AND expires_at_ms <= ? AND reservation_id != ?`
  );
  const stmtSumOpenZapriteTopups = db.prepare(
    `SELECT COALESCE(SUM(amount_micros), 0) AS total
     FROM zaprite_topup_orders
     WHERE account_id = ?
       AND (
         (status IN ('pending_create', 'open') AND expires_at_ms > ?)
         OR (status IN ('processing', 'underpaid') AND created_at_ms > ?)
       )`
  );
  const stmtSumOpenZapriteTopupsExcluding = db.prepare(
    `SELECT COALESCE(SUM(amount_micros), 0) AS total
     FROM zaprite_topup_orders
     WHERE account_id = ?
       AND reservation_id != ?
       AND (
         (status IN ('pending_create', 'open') AND expires_at_ms > ?)
         OR (status IN ('processing', 'underpaid') AND created_at_ms > ?)
       )`
  );
  const stmtGetPaidBalance = db.prepare(
    'SELECT paid_micros FROM account_balances WHERE account_id = ?'
  );
  const stmtSumPendingPaidReservations = db.prepare(
    `SELECT COALESCE(SUM(paid_debited_micros), 0) AS total
     FROM billing_reservations
     WHERE account_id = ? AND status = 'pending' AND expires_at_ms > ?`
  );
  const stmtInsertCheckoutReservation = db.prepare(
    `INSERT INTO stripe_checkout_sessions
      (reservation_id, stripe_session_id, account_id, kind, item_id, amount_micros, status, created_at_ms, expires_at_ms, completed_at_ms)
     VALUES (?, NULL, ?, ?, ?, ?, 'pending_create', ?, ?, NULL)`
  );
  const stmtMarkCheckoutOpen = db.prepare(
    `UPDATE stripe_checkout_sessions
     SET status = 'open', stripe_session_id = ?
     WHERE reservation_id = ? AND status = 'pending_create'`
  );
  const stmtMarkCheckoutFailed = db.prepare(
    `UPDATE stripe_checkout_sessions
     SET status = 'failed'
     WHERE reservation_id = ? AND status = 'pending_create'`
  );
  const stmtGetActiveSub = db.prepare(
    `SELECT s.subscription_id, s.account_id, s.stripe_customer_id, s.plan_id, s.status,
            s.current_period_end_ms, s.updated_at_ms
     FROM account_subscriptions s
     INNER JOIN accounts a ON a.account_id = s.account_id
     WHERE s.account_id = ? AND s.status = 'active' AND a.frozen_at_ms IS NULL
     ORDER BY s.updated_at_ms DESC
     LIMIT 1`
  );
  const stmtGetLatestSub = db.prepare(
    `SELECT subscription_id, account_id, stripe_customer_id, plan_id, status,
            current_period_end_ms, updated_at_ms
     FROM account_subscriptions
     WHERE account_id = ?
     ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at_ms DESC
     LIMIT 1`
  );
  const stmtGetOverageEvent = db.prepare(
    'SELECT * FROM stripe_overage_meter_events WHERE run_id = ?'
  );
  const stmtInsertOverageEvent = db.prepare(
    `INSERT INTO stripe_overage_meter_events
      (run_id, account_id, stripe_customer_id, meter_event_name, amount_micros, status, attempts, last_error, created_at_ms, reported_at_ms)
     VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL, ?, NULL)`
  );
  const stmtMarkOverageReported = db.prepare(
    `UPDATE stripe_overage_meter_events
     SET status = 'reported', attempts = attempts + 1, last_error = NULL, reported_at_ms = ?
     WHERE run_id = ?`
  );
  const stmtMarkOverageFailed = db.prepare(
    `UPDATE stripe_overage_meter_events
     SET status = 'failed', attempts = attempts + 1, last_error = ?
     WHERE run_id = ?`
  );
  const stmtListPendingOverages = db.prepare(
    `SELECT * FROM stripe_overage_meter_events
     WHERE status IN ('pending', 'failed')
     ORDER BY created_at_ms ASC, run_id ASC
     LIMIT ?`
  );

  function assertValidAccountId(accountId: string): void {
    if (typeof accountId !== 'string' || !ACCOUNT_ID_RE.test(accountId)) {
      throw new StripeBillingError('INVALID_BILLING_ITEM', 400, 'Invalid account_id');
    }
  }

  function readCapComponentsInTx(
    accountId: string,
    nowMs: number,
    excludeSessionId?: string | null,
    excludeX402ReservationId?: string | null,
    excludeZapriteReservationId?: string | null
  ): {
    completedLoads24hMicros: number;
    openCheckoutLoadsMicros: number;
    openX402TopupLoadsMicros: number;
    openZapriteTopupLoadsMicros: number;
    openLoadsMicros: number;
    currentPaidMicros: number;
  } {
    stmtExpireStaleCheckouts.run(accountId, nowMs);
    stmtExpireStaleX402Reservations.run(accountId, nowMs);
    if (excludeZapriteReservationId) {
      stmtFailStaleZapritePendingExcluding.run(nowMs, accountId, nowMs, excludeZapriteReservationId);
      stmtExpireStaleZapriteOpenExcluding.run(nowMs, accountId, nowMs, excludeZapriteReservationId);
    } else {
      stmtFailStaleZapritePending.run(nowMs, accountId, nowMs);
      stmtExpireStaleZapriteOpen.run(nowMs, accountId, nowMs);
    }
    billingLedger.reapAllForAccountInTx(accountId, nowMs);
    const cutoffMs = nowMs - ROLLING_WINDOW_MS;
    const zapriteProcessingCutoffMs = nowMs - 7 * 86_400_000;
    const completedLoads24hMicros = (
      stmtSumCompletedLoads24h.get(accountId, cutoffMs) as { total: number }
    ).total;
    const openCheckoutLoadsMicros = excludeSessionId
      ? (
          stmtSumOpenCheckoutsExcludingSession.get(accountId, nowMs, excludeSessionId) as {
            total: number;
          }
        ).total
      : (stmtSumOpenCheckouts.get(accountId, nowMs) as { total: number }).total;
    const openX402ReservationsMicros = excludeX402ReservationId
      ? (
          stmtSumOpenX402TopupsExcludingReservation.get(
            accountId,
            nowMs,
            excludeX402ReservationId
          ) as { total: number }
        ).total
      : (stmtSumOpenX402Topups.get(accountId, nowMs) as { total: number }).total;
    const activeX402SettlementsMicros = excludeX402ReservationId
      ? (
          stmtSumActiveX402SettlementsExcludingReservation.get(
            accountId,
            excludeX402ReservationId,
            nowMs
          ) as { total: number }
        ).total
      : (stmtSumActiveX402Settlements.get(accountId, nowMs) as { total: number }).total;
    const openX402TopupLoadsMicros = openX402ReservationsMicros + activeX402SettlementsMicros;
    const openZapriteTopupLoadsMicros = excludeZapriteReservationId
      ? (
          stmtSumOpenZapriteTopupsExcluding.get(
            accountId,
            excludeZapriteReservationId,
            nowMs,
            zapriteProcessingCutoffMs
          ) as { total: number }
        ).total
      : (
          stmtSumOpenZapriteTopups.get(
            accountId,
            nowMs,
            zapriteProcessingCutoffMs
          ) as { total: number }
        ).total;
    const openLoadsMicros =
      openCheckoutLoadsMicros + openX402TopupLoadsMicros + openZapriteTopupLoadsMicros;
    const balRow = stmtGetPaidBalance.get(accountId) as { paid_micros: number } | undefined;
    const pendingPaidMicros = (
      stmtSumPendingPaidReservations.get(accountId, nowMs) as { total: number }
    ).total;
    return {
      completedLoads24hMicros,
      openCheckoutLoadsMicros,
      openX402TopupLoadsMicros,
      openZapriteTopupLoadsMicros,
      openLoadsMicros,
      currentPaidMicros: (balRow?.paid_micros ?? 0) + pendingPaidMicros
    };
  }

  const persistCustomerTxn = db.transaction(
    (accountId: string, candidateCustomerId: string, nowMs: number): string => {
      stmtInsertStripeCustomer.run(candidateCustomerId, accountId, nowMs);
      stmtSetAccountCustomerIfNull.run(candidateCustomerId, nowMs, accountId);
      const acct = stmtGetAccount.get(accountId) as AccountBillingRow | undefined;
      return acct?.stripe_customer_id ?? candidateCustomerId;
    }
  );

  async function ensureStripeCustomer(accountId: string, nowMs: number): Promise<string> {
    const existing = stmtGetAccount.get(accountId) as AccountBillingRow | undefined;
    if (!existing) {
      throw new StripeBillingError('ACCOUNT_NOT_FOUND', 404, 'Account not found');
    }
    if (existing.frozen_at_ms !== null) {
      throw new StripeBillingError('ACCOUNT_FROZEN', 403, 'Account is frozen');
    }
    if (existing.stripe_customer_id) {
      stmtInsertStripeCustomer.run(existing.stripe_customer_id, accountId, nowMs);
      return existing.stripe_customer_id;
    }

    const stripe = getStripeClient();
    let created: { id: string };
    try {
      created = await stripe.customers.create(
        {
          metadata: { account_id: accountId }
        },
        {
          idempotencyKey: `customer-create:${accountId}`,
          timeout: STRIPE_INTERACTIVE_TIMEOUT_MS
        }
      );
    } catch (err) {
      throw new StripeBillingError(
        'STRIPE_API_ERROR',
        502,
        `Failed to create Stripe customer: ${sanitizeBackupText((err as Error)?.message || String(err), secretEnv)}`
      );
    }
    if (!created?.id) {
      throw new StripeBillingError('STRIPE_API_ERROR', 502, 'Stripe returned customer without id');
    }
    return persistCustomerTxn.immediate(accountId, created.id, nowMs);
  }

  const reserveCheckoutCapTxn = db.transaction(
    (params: {
      accountId: string;
      kind: CheckoutKind;
      itemId: string;
      requestedMicros: number;
      usageTotalMicros: number;
      nowMs: number;
    }): { reservationId: string; expiresAtMs: number } => {
      const account = stmtGetAccount.get(params.accountId) as AccountBillingRow | undefined;
      if (!account) {
        throw new StripeBillingError('ACCOUNT_NOT_FOUND', 404, 'Account not found');
      }
      if (account.frozen_at_ms !== null) {
        throw new StripeBillingError(
          'ACCOUNT_FROZEN',
          403,
          `Account is frozen${account.frozen_reason ? ` (${account.frozen_reason})` : ''}`
        );
      }

      const { completedLoads24hMicros, openLoadsMicros, currentPaidMicros } =
        readCapComponentsInTx(params.accountId, params.nowMs);

      const projectedDailyMicros =
        params.usageTotalMicros +
        completedLoads24hMicros +
        openLoadsMicros +
        params.requestedMicros;
      if (projectedDailyMicros > CLOSED_LOOP_DAILY_CAP_MICROS) {
        throw new StripeBillingError(
          'DAILY_CLOSED_LOOP_CAP_EXCEEDED',
          409,
          'Requested load would exceed the $2,000 rolling 24-hour closed-loop cap'
        );
      }

      const projectedBalanceMicros =
        currentPaidMicros + openLoadsMicros + params.requestedMicros;
      if (projectedBalanceMicros > CLOSED_LOOP_MAX_BALANCE_MICROS) {
        throw new StripeBillingError(
          'CLOSED_LOOP_BALANCE_CAP_EXCEEDED',
          409,
          'Requested load would exceed the $2,000 closed-loop stored-value balance cap'
        );
      }

      const reservationId = `chkres_${randomBytes(16).toString('hex')}`;
      const expiresAtMs = params.nowMs + CHECKOUT_RESERVATION_TTL_MS;
      stmtInsertCheckoutReservation.run(
        reservationId,
        params.accountId,
        params.kind,
        params.itemId,
        params.requestedMicros,
        params.nowMs,
        expiresAtMs
      );
      return { reservationId, expiresAtMs };
    }
  );

  function configuredPriceIdForPlan(planId: PlanId): string {
    if (planId === 'starter') return config.stripePriceStarter;
    if (planId === 'builder') return config.stripePriceBuilder;
    return config.stripePriceScale;
  }

  async function createCheckoutSession(input: {
    accountId: string;
    kind: unknown;
    itemId: unknown;
    nowMs?: number;
  }) {
    if (!isStripeBillingActive(config)) {
      throw new StripeBillingError('BILLING_NOT_LIVE', 403, 'Stripe USD billing is not enabled');
    }
    assertValidAccountId(input.accountId);

    if (input.kind !== 'credit_pack' && input.kind !== 'plan') {
      throw new StripeBillingError('INVALID_BILLING_ITEM', 400, 'kind must be "credit_pack" or "plan"');
    }
    const kind: CheckoutKind = input.kind;

    let itemId: PlanId | CreditPackId;
    let requestedMicros: number;
    if (kind === 'credit_pack') {
      if (!isKnownCreditPackId(input.itemId)) {
        throw new StripeBillingError('INVALID_BILLING_ITEM', 400, 'Unknown credit pack item_id');
      }
      itemId = input.itemId;
      requestedMicros = STRIPE_CREDIT_PACKS[itemId].amountMicros;
    } else {
      if (!isKnownPlanId(input.itemId)) {
        throw new StripeBillingError('INVALID_BILLING_ITEM', 400, 'Unknown monthly plan item_id');
      }
      itemId = input.itemId;
      requestedMicros = STRIPE_MONTHLY_PLANS[itemId].allowanceMicros;
    }

    const nowMs = input.nowMs ?? currentNowMs();
    // 1. Read SpendCapStore usage strictly OUTSIDE SQLite tx
    const usage = await spendCapStore.getPrincipalUsageMicros(input.accountId, nowMs);

    // 2. Atomically validate frozen status + $2,000/day & $2,000 stored-value caps and persist reservation
    const reserved = reserveCheckoutCapTxn.immediate({
      accountId: input.accountId,
      kind,
      itemId,
      requestedMicros,
      usageTotalMicros: usage.totalMicros,
      nowMs
    });

    // 3. Call Stripe strictly OUTSIDE SQLite tx; release quota on any error
    try {
      const customerId = await ensureStripeCustomer(input.accountId, nowMs);
      const stripe = getStripeClient();
      const successUrl = `${consoleBase}/console?notice=billing_success&session_id={CHECKOUT_SESSION_ID}`;
      const cancelUrl = `${consoleBase}/console?notice=billing_canceled`;
      const expiresAtSec = Math.floor(reserved.expiresAtMs / 1000);

      let sessionParams: Record<string, unknown>;
      if (kind === 'credit_pack') {
        const pack = STRIPE_CREDIT_PACKS[itemId as CreditPackId];
        sessionParams = {
          mode: 'payment',
          customer: customerId,
          client_reference_id: input.accountId,
          expires_at: expiresAtSec,
          success_url: successUrl,
          cancel_url: cancelUrl,
          line_items: [
            {
              price_data: {
                currency: 'usd',
                unit_amount: pack.amountCents,
                product_data: {
                  name: pack.name,
                  description:
                    'Closed-loop prepaid USD API credit pack (non-withdrawable, non-transferable, $2,000/day cap)'
                }
              },
              quantity: 1
            }
          ],
          metadata: {
            account_id: input.accountId,
            kind: 'credit_pack',
            item_id: pack.id,
            pack_id: pack.id,
            reservation_id: reserved.reservationId
          },
          payment_intent_data: {
            metadata: {
              account_id: input.accountId,
              kind: 'credit_pack',
              item_id: pack.id,
              pack_id: pack.id,
              reservation_id: reserved.reservationId
            }
          }
        };
      } else {
        const plan = STRIPE_MONTHLY_PLANS[itemId as PlanId];
        const configuredPrice = configuredPriceIdForPlan(plan.id);
        const lineItems: Record<string, unknown>[] = configuredPrice
          ? [{ price: configuredPrice, quantity: 1 }]
          : [
              {
                price_data: {
                  currency: 'usd',
                  unit_amount: plan.amountCents,
                  recurring: { interval: 'month' },
                  product_data: {
                    name: `402index ${plan.name} Monthly Plan`,
                    metadata: { plan_id: plan.id }
                  }
                },
                quantity: 1
              }
            ];
        if (config.stripePriceOverage) {
          lineItems.push({ price: config.stripePriceOverage });
        }
        sessionParams = {
          mode: 'subscription',
          customer: customerId,
          client_reference_id: input.accountId,
          expires_at: expiresAtSec,
          success_url: successUrl,
          cancel_url: cancelUrl,
          line_items: lineItems,
          metadata: {
            account_id: input.accountId,
            kind: 'plan',
            item_id: plan.id,
            plan_id: plan.id,
            reservation_id: reserved.reservationId
          },
          subscription_data: {
            metadata: {
              account_id: input.accountId,
              kind: 'plan',
              item_id: plan.id,
              plan_id: plan.id,
              reservation_id: reserved.reservationId
            }
          }
        };
      }

      const session = await stripe.checkout.sessions.create(sessionParams, {
        idempotencyKey: `checkout-create:${reserved.reservationId}`,
        timeout: STRIPE_INTERACTIVE_TIMEOUT_MS
      });
      if (!session?.id || !session?.url) {
        throw new Error('Stripe returned Checkout Session without id or url');
      }
      stmtMarkCheckoutOpen.run(session.id, reserved.reservationId);
      return {
        reservation_id: reserved.reservationId,
        session_id: session.id,
        url: session.url,
        expires_at_ms: reserved.expiresAtMs,
        kind,
        item_id: itemId,
        amount_micros: requestedMicros
      };
    } catch (err) {
      stmtMarkCheckoutFailed.run(reserved.reservationId);
      if (err instanceof StripeBillingError) throw err;
      throw new StripeBillingError(
        'STRIPE_API_ERROR',
        502,
        `Stripe Checkout creation failed: ${sanitizeBackupText((err as Error)?.message || String(err), secretEnv)}`
      );
    }
  }

  async function createPortalSession(input: { accountId: string }) {
    if (!isStripeBillingActive(config)) {
      throw new StripeBillingError('BILLING_NOT_LIVE', 403, 'Stripe USD billing is not enabled');
    }
    assertValidAccountId(input.accountId);
    const account = stmtGetAccount.get(input.accountId) as AccountBillingRow | undefined;
    if (!account) {
      throw new StripeBillingError('ACCOUNT_NOT_FOUND', 404, 'Account not found');
    }
    if (account.frozen_at_ms !== null) {
      throw new StripeBillingError(
        'ACCOUNT_FROZEN',
        403,
        `Account is frozen${account.frozen_reason ? ` (${account.frozen_reason})` : ''}`
      );
    }
    if (!account.stripe_customer_id) {
      throw new StripeBillingError('NO_STRIPE_CUSTOMER', 404, 'No Stripe customer associated with this account');
    }

    const stripe = getStripeClient();
    try {
      const portal = await stripe.billingPortal.sessions.create(
        {
          customer: account.stripe_customer_id,
          return_url: `${consoleBase}/console`
        },
        { timeout: STRIPE_INTERACTIVE_TIMEOUT_MS }
      );
      if (!portal?.url) {
        throw new Error('Stripe returned Billing Portal session without url');
      }
      return { url: portal.url };
    } catch (err) {
      if (err instanceof StripeBillingError) throw err;
      throw new StripeBillingError(
        'STRIPE_API_ERROR',
        502,
        `Stripe Customer Portal creation failed: ${sanitizeBackupText((err as Error)?.message || String(err), secretEnv)}`
      );
    }
  }

  function getActiveSubscription(accountId: string): ActiveSubscriptionInfo | null {
    if (!isStripeBillingActive(config) || config.stripePriceOverage.length === 0) return null;
    if (typeof accountId !== 'string' || !ACCOUNT_ID_RE.test(accountId)) return null;
    const row = stmtGetActiveSub.get(accountId) as ActiveSubscriptionInfo | undefined;
    return row ?? null;
  }

  const readSummaryDbTxn = db.transaction((accountId: string, nowMs: number) => {
    const account = stmtGetAccount.get(accountId) as AccountBillingRow | undefined;
    const caps = readCapComponentsInTx(accountId, nowMs);
    const sub = stmtGetLatestSub.get(accountId) as ActiveSubscriptionInfo | undefined;
    return { account, caps, sub: sub ?? null };
  });

  async function getAccountBillingSummary(
    accountId: string,
    nowMs?: number
  ): Promise<AccountBillingSummary> {
    const resolvedNow = nowMs ?? currentNowMs();
    const usage = await spendCapStore.getPrincipalUsageMicros(accountId, resolvedNow);
    const { account, caps, sub } = readSummaryDbTxn.immediate(accountId, resolvedNow);
    const usedTotal =
      usage.totalMicros + caps.completedLoads24hMicros + caps.openLoadsMicros;
    const remainingDailyCapMicros = Math.max(0, CLOSED_LOOP_DAILY_CAP_MICROS - usedTotal);
    const zapriteMaxPackUsd =
      typeof config.zapriteMaxPackUsd === 'number' && Number.isSafeInteger(config.zapriteMaxPackUsd)
        ? config.zapriteMaxPackUsd
        : 500;
    return {
      billing_enabled: isStripeBillingActive(config),
      subscription: sub,
      remaining_daily_cap_micros: remainingDailyCapMicros,
      daily_cap_micros: CLOSED_LOOP_DAILY_CAP_MICROS,
      used_24h_micros: usage.totalMicros,
      completed_loads_24h_micros: caps.completedLoads24hMicros,
      open_checkout_loads_micros: caps.openCheckoutLoadsMicros,
      open_zaprite_topup_loads_micros: caps.openZapriteTopupLoadsMicros,
      has_stripe_customer: Boolean(account?.stripe_customer_id),
      plans: Object.values(STRIPE_MONTHLY_PLANS),
      credit_packs: Object.values(STRIPE_CREDIT_PACKS),
      zaprite_topup_enabled: config.zapriteTopupEnabled === true,
      zaprite_max_pack_usd: zapriteMaxPackUsd,
      zaprite_credit_packs: Object.values(ZAPRITE_CREDIT_PACKS).filter(
        (pack) => pack.priceUsd <= zapriteMaxPackUsd
      )
    };
  }

  const recordOveragePendingTxn = db.transaction(
    (params: {
      runId: string;
      accountId: string;
      stripeCustomerId: string;
      amountMicros: number;
      nowMs: number;
    }): OverageEventRow => {
      const existing = stmtGetOverageEvent.get(params.runId) as OverageEventRow | undefined;
      if (existing) {
        return existing;
      }
      stmtInsertOverageEvent.run(
        params.runId,
        params.accountId,
        params.stripeCustomerId,
        config.stripeOverageMeterEventName,
        params.amountMicros,
        params.nowMs
      );
      billingLedger.recordOverageMeterEntriesInTx({
        accountId: params.accountId,
        amountMicros: params.amountMicros,
        refId: `overage:${params.runId}`,
        nowMs: params.nowMs
      });
      return stmtGetOverageEvent.get(params.runId) as OverageEventRow;
    }
  );

  function recordOveragePending(params: {
    runId: string;
    accountId: string;
    stripeCustomerId: string;
    amountMicros: number;
    nowMs?: number;
  }): OverageEventRow {
    const resolvedNow = params.nowMs ?? currentNowMs();
    return recordOveragePendingTxn.immediate({
      runId: params.runId,
      accountId: params.accountId,
      stripeCustomerId: params.stripeCustomerId,
      amountMicros: params.amountMicros,
      nowMs: resolvedNow
    });
  }

  async function reportOverageEvent(
    runId: string,
    nowMs?: number
  ): Promise<{ reported: boolean; alreadyReported: boolean; error?: string }> {
    const row = stmtGetOverageEvent.get(runId) as OverageEventRow | undefined;
    if (!row) {
      return { reported: false, alreadyReported: false, error: 'overage event not found' };
    }
    if (row.status === 'reported') {
      return { reported: true, alreadyReported: true };
    }
    const resolvedNow = nowMs ?? currentNowMs();
    try {
      const stripe = getStripeClient();
      const meterUnits = Math.round(row.amount_micros / STRIPE_OVERAGE_METER_UNIT_MICROS);
      await stripe.billing.meterEvents.create(
        {
          event_name: row.meter_event_name,
          payload: {
            stripe_customer_id: row.stripe_customer_id,
            value: String(meterUnits)
          },
          identifier: `overage:${row.run_id}`,
          timestamp: Math.floor(row.created_at_ms / 1000)
        },
        { timeout: STRIPE_INTERACTIVE_TIMEOUT_MS }
      );
      stmtMarkOverageReported.run(resolvedNow, row.run_id);
      return { reported: true, alreadyReported: false };
    } catch (err) {
      const safeErr = sanitizeBackupText((err as Error)?.message || String(err), secretEnv, 300);
      stmtMarkOverageFailed.run(safeErr, row.run_id);
      return { reported: false, alreadyReported: false, error: safeErr };
    }
  }

  async function flushPendingOverageEvents(
    optsFlush: { limit?: number; nowMs?: number; shouldStop?: () => boolean } = {}
  ) {
    const limit =
      typeof optsFlush.limit === 'number' && Number.isSafeInteger(optsFlush.limit) && optsFlush.limit > 0
        ? Math.min(200, optsFlush.limit)
        : 50;
    const rows = stmtListPendingOverages.all(limit) as OverageEventRow[];
    let processed = 0;
    let reported = 0;
    let failed = 0;
    for (let i = 0; i < rows.length; i += 1) {
      if (optsFlush.shouldStop?.()) break;
      if (i > 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (optsFlush.shouldStop?.()) break;
      }
      const res = await reportOverageEvent(rows[i].run_id, optsFlush.nowMs);
      processed += 1;
      if (res.reported) reported += 1;
      else failed += 1;
    }
    return { processed, reported, failed };
  }

  function startOverageRetryScheduler(intervalMs: number): { stop: () => Promise<void> } | null {
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) return null;
    let stopped = false;
    let inFlight: Promise<unknown> | null = null;
    const tick = () => {
      if (stopped || inFlight) return;
      inFlight = flushPendingOverageEvents({ limit: 50, shouldStop: () => stopped })
        .catch(() => {})
        .finally(() => {
          inFlight = null;
        });
    };
    const timer = setInterval(tick, intervalMs);
    timer.unref?.();
    return {
      async stop() {
        stopped = true;
        clearInterval(timer);
        if (inFlight) {
          await inFlight;
        }
      }
    };
  }

  return {
    getStripeClient,
    readCapComponentsInTx,
    createCheckoutSession,
    createPortalSession,
    getActiveSubscription,
    getAccountBillingSummary,
    recordOveragePending,
    reportOverageEvent,
    flushPendingOverageEvents,
    startOverageRetryScheduler
  };
}

export type StripePlansService = ReturnType<typeof createStripePlansService>;
