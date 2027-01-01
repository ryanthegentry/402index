import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import type Stripe from 'stripe';
import type { Database } from 'better-sqlite3';
import type { RouterConfig } from '../config.js';
import type { SpendCapStore } from '../spend-caps.js';
import type { BillingLedger } from '../billing/ledger.js';
import {
  CLOSED_LOOP_DAILY_CAP_MICROS,
  CLOSED_LOOP_MAX_BALANCE_MICROS,
  STRIPE_CREDIT_PACKS,
  STRIPE_INTERACTIVE_TIMEOUT_MS,
  STRIPE_MONTHLY_PLANS,
  expectedStripeLivemode,
  isKnownCreditPackId,
  isKnownPlanId,
  isStripeBillingActive,
  resolvePlanIdFromPriceId,
  type PlanId,
  type StripePlansService
} from '../billing/stripe-plans.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../backup.js';

const ACCOUNT_ID_RE = /^acct_[0-9a-f]{32}$/;

export interface StripeWebhooksDeps {
  db: Database;
  config: RouterConfig;
  billingLedger: BillingLedger;
  spendCapStore: SpendCapStore;
  stripePlans: StripePlansService;
  nowMs?: () => number;
}

function asNonEmptyString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractStripeId(val: unknown): string | null {
  if (typeof val === 'string') return asNonEmptyString(val);
  if (val && typeof val === 'object' && 'id' in val) {
    return asNonEmptyString((val as { id?: unknown }).id);
  }
  return null;
}

function validAccountIdOrNull(val: unknown): string | null {
  const s = asNonEmptyString(val);
  return s && ACCOUNT_ID_RE.test(s) ? s : null;
}

export function createStripeWebhooksRouter(deps: StripeWebhooksDeps): Router {
  const { db, config, billingLedger, spendCapStore, stripePlans } = deps;
  const currentNowMs = () => (deps.nowMs ? deps.nowMs() : Date.now());
  const secretEnv = secretEnvFromConfig(config);

  const stmtFindProcessedEvent = db.prepare(
    'SELECT status FROM processed_stripe_events WHERE stripe_event_id = ?'
  );
  const stmtInsertProcessedEvent = db.prepare(
    `INSERT INTO processed_stripe_events
      (stripe_event_id, event_type, livemode, account_id, status, processed_at_ms)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  const stmtAccountExists = db.prepare('SELECT account_id, frozen_at_ms FROM accounts WHERE account_id = ?');
  const stmtFindAccountByCustomer = db.prepare(
    `SELECT account_id FROM stripe_customers WHERE stripe_customer_id = ?
     UNION
     SELECT account_id FROM accounts WHERE stripe_customer_id = ?
     LIMIT 1`
  );
  const stmtFindAccountByPaymentRef = db.prepare(
    'SELECT account_id FROM stripe_payment_refs WHERE ref_key = ?'
  );
  const stmtFindCheckoutBySessionId = db.prepare(
    'SELECT reservation_id, account_id, kind, item_id, amount_micros, status FROM stripe_checkout_sessions WHERE stripe_session_id = ?'
  );
  const stmtFindSubscriptionById = db.prepare(
    'SELECT subscription_id, account_id, stripe_customer_id, plan_id, status FROM account_subscriptions WHERE subscription_id = ?'
  );
  const stmtInsertStripeCustomer = db.prepare(
    'INSERT OR IGNORE INTO stripe_customers (stripe_customer_id, account_id, created_at_ms) VALUES (?, ?, ?)'
  );
  const stmtSetAccountCustomerIfNull = db.prepare(
    'UPDATE accounts SET stripe_customer_id = ?, updated_at_ms = ? WHERE account_id = ? AND stripe_customer_id IS NULL'
  );
  const stmtInsertPaymentRef = db.prepare(
    'INSERT OR IGNORE INTO stripe_payment_refs (ref_key, account_id, stripe_customer_id, created_at_ms) VALUES (?, ?, ?, ?)'
  );
  const stmtMarkCheckoutCompleted = db.prepare(
    `UPDATE stripe_checkout_sessions
     SET status = 'completed', completed_at_ms = ?
     WHERE stripe_session_id = ?`
  );
  const stmtMarkCheckoutOverCap = db.prepare(
    `UPDATE stripe_checkout_sessions
     SET status = 'over_cap_review'
     WHERE stripe_session_id = ?`
  );
  const stmtInsertOverCapCheckout = db.prepare(
    `INSERT OR IGNORE INTO stripe_checkout_sessions
      (reservation_id, stripe_session_id, account_id, kind, item_id, amount_micros, status, created_at_ms, expires_at_ms, completed_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, 'over_cap_review', ?, ?, NULL)`
  );
  const stmtMarkCheckoutExpired = db.prepare(
    `UPDATE stripe_checkout_sessions
     SET status = 'expired'
     WHERE stripe_session_id = ? AND status IN ('pending_create', 'open')`
  );
  const stmtFindOpenPlanCheckout = db.prepare(
    `SELECT stripe_session_id FROM stripe_checkout_sessions
     WHERE account_id = ? AND kind = 'plan' AND item_id = ? AND status = 'open' AND expires_at_ms > ?
     ORDER BY created_at_ms DESC LIMIT 1`
  );
  const stmtUpsertSubscription = db.prepare(
    `INSERT INTO account_subscriptions
      (subscription_id, account_id, stripe_customer_id, plan_id, status, current_period_end_ms, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(subscription_id) DO UPDATE SET
       plan_id = excluded.plan_id,
       status = excluded.status,
       current_period_end_ms = COALESCE(excluded.current_period_end_ms, account_subscriptions.current_period_end_ms),
       updated_at_ms = excluded.updated_at_ms`
  );
  const stmtFreezeAccount = db.prepare(
    `UPDATE accounts
     SET frozen_at_ms = COALESCE(frozen_at_ms, ?),
         frozen_reason = ?,
         updated_at_ms = ?
     WHERE account_id = ?`
  );
  const stmtRevokeAllVks = db.prepare(
    "UPDATE verification_keys SET revoked_at = datetime('now') WHERE principal = ? AND revoked_at IS NULL"
  );
  const stmtRevokeAllLegacyTokens = db.prepare(
    "UPDATE tokens SET revoked_at = datetime('now') WHERE principal = ? AND revoked_at IS NULL"
  );
  const stmtRevokeAllSessions = db.prepare(
    'UPDATE account_sessions SET revoked_at_ms = ? WHERE account_id = ? AND revoked_at_ms IS NULL'
  );
  const stmtExpireAccountDevices = db.prepare(
    "UPDATE cli_device_codes SET status = 'expired' WHERE account_id = ? AND status IN ('pending', 'approved')"
  );
  const stmtExpireAccountOpenCheckouts = db.prepare(
    "UPDATE stripe_checkout_sessions SET status = 'expired' WHERE account_id = ? AND status IN ('pending_create', 'open')"
  );
  const stmtExpireAccountOpenX402Reservations = db.prepare(
    "UPDATE x402_topup_reservations SET status = 'expired' WHERE account_id = ? AND status = 'pending'"
  );
  const stmtFailAccountPendingZapriteOrders = db.prepare(
    "UPDATE zaprite_topup_orders SET status = 'failed', checkout_url = NULL, updated_at_ms = ? WHERE account_id = ? AND status = 'pending_create'"
  );
  const stmtExpireAccountOpenZapriteOrders = db.prepare(
    "UPDATE zaprite_topup_orders SET status = 'expired', checkout_url = NULL, updated_at_ms = ? WHERE account_id = ? AND status = 'open'"
  );

  function lookupAccountByCustomer(customerId: string | null): string | null {
    if (!customerId) return null;
    const row = stmtFindAccountByCustomer.get(customerId, customerId) as { account_id: string } | undefined;
    return row?.account_id ?? null;
  }

  function lookupAccountByPaymentRef(refKey: string | null): string | null {
    if (!refKey) return null;
    const row = stmtFindAccountByPaymentRef.get(refKey) as { account_id: string } | undefined;
    return row?.account_id ?? null;
  }

  function recordRefsInTx(
    accountId: string,
    customerId: string | null,
    refKeys: (string | null)[],
    nowMs: number
  ): void {
    if (customerId) {
      stmtInsertStripeCustomer.run(customerId, accountId, nowMs);
      stmtSetAccountCustomerIfNull.run(customerId, nowMs, accountId);
    }
    for (const refKey of refKeys) {
      if (refKey) {
        stmtInsertPaymentRef.run(refKey, accountId, customerId, nowMs);
      }
    }
  }

  const recordSimpleEventTxn = db.transaction(
    (eventId: string, eventType: string, livemode: boolean, accountId: string | null, status: string, nowMs: number) => {
      if (stmtFindProcessedEvent.get(eventId)) return { duplicate: true };
      stmtInsertProcessedEvent.run(eventId, eventType, livemode ? 1 : 0, accountId, status, nowMs);
      return { duplicate: false };
    }
  );

  const handleCheckoutExpiredTxn = db.transaction(
    (eventId: string, livemode: boolean, sessionId: string | null, accountId: string | null, nowMs: number) => {
      if (stmtFindProcessedEvent.get(eventId)) return { duplicate: true };
      if (sessionId) {
        stmtMarkCheckoutExpired.run(sessionId);
      }
      stmtInsertProcessedEvent.run(eventId, 'checkout.session.expired', livemode ? 1 : 0, accountId, 'processed', nowMs);
      return { duplicate: false };
    }
  );

  const handleSubscriptionCheckoutCompletedTxn = db.transaction(
    (params: {
      eventId: string;
      livemode: boolean;
      sessionId: string | null;
      accountId: string | null;
      customerId: string | null;
      subscriptionId: string | null;
      planId: PlanId | null;
      nowMs: number;
    }) => {
      if (stmtFindProcessedEvent.get(params.eventId)) return { duplicate: true, status: 'duplicate' };
      const accountRow = params.accountId
        ? (stmtAccountExists.get(params.accountId) as { account_id: string; frozen_at_ms: number | null } | undefined)
        : undefined;
      if (accountRow && accountRow.frozen_at_ms !== null) {
        if (params.sessionId) {
          stmtMarkCheckoutExpired.run(params.sessionId);
        }
        stmtInsertProcessedEvent.run(
          params.eventId,
          'checkout.session.completed',
          params.livemode ? 1 : 0,
          params.accountId,
          'frozen_review',
          params.nowMs
        );
        return { duplicate: false, status: 'frozen_review' };
      }
      if (params.accountId && accountRow) {
        recordRefsInTx(
          params.accountId,
          params.customerId,
          [
            params.sessionId ? `cs:${params.sessionId}` : null,
            params.subscriptionId ? `sub:${params.subscriptionId}` : null
          ],
          params.nowMs
        );
        if (params.subscriptionId && params.customerId && params.planId) {
          stmtUpsertSubscription.run(
            params.subscriptionId,
            params.accountId,
            params.customerId,
            params.planId,
            'active',
            null,
            params.nowMs
          );
        }
      }
      if (params.sessionId) {
        stmtMarkCheckoutCompleted.run(params.nowMs, params.sessionId);
      }
      stmtInsertProcessedEvent.run(
        params.eventId,
        'checkout.session.completed',
        params.livemode ? 1 : 0,
        params.accountId,
        'processed',
        params.nowMs
      );
      return { duplicate: false, status: 'processed' };
    }
  );

  const handleCreditPackCheckoutCompletedTxn = db.transaction(
    (params: {
      eventId: string;
      livemode: boolean;
      sessionId: string;
      accountId: string;
      customerId: string | null;
      paymentIntentId: string | null;
      packId: keyof typeof STRIPE_CREDIT_PACKS;
      usageTotalMicros: number;
      nowMs: number;
    }) => {
      if (stmtFindProcessedEvent.get(params.eventId)) return { duplicate: true, status: 'duplicate' };
      const accountRow = stmtAccountExists.get(params.accountId) as
        | { account_id: string; frozen_at_ms: number | null }
        | undefined;
      if (!accountRow || accountRow.frozen_at_ms !== null) {
        stmtMarkCheckoutExpired.run(params.sessionId);
        stmtInsertProcessedEvent.run(
          params.eventId,
          'checkout.session.completed',
          params.livemode ? 1 : 0,
          params.accountId,
          'frozen_review',
          params.nowMs
        );
        return { duplicate: false, status: 'frozen_review' };
      }
      const pack = STRIPE_CREDIT_PACKS[params.packId];
      recordRefsInTx(
        params.accountId,
        params.customerId,
        [`cs:${params.sessionId}`, params.paymentIntentId ? `pi:${params.paymentIntentId}` : null],
        params.nowMs
      );

      const { completedLoads24hMicros, openLoadsMicros, currentPaidMicros } =
        stripePlans.readCapComponentsInTx(params.accountId, params.nowMs, params.sessionId);

      const exceedsDaily =
        params.usageTotalMicros + completedLoads24hMicros + openLoadsMicros + pack.amountMicros >
        CLOSED_LOOP_DAILY_CAP_MICROS;
      const exceedsBalance =
        currentPaidMicros + openLoadsMicros + pack.amountMicros > CLOSED_LOOP_MAX_BALANCE_MICROS;

      if (exceedsDaily || exceedsBalance) {
        const updated = stmtMarkCheckoutOverCap.run(params.sessionId);
        if (updated.changes === 0) {
          stmtInsertOverCapCheckout.run(
            `oob_${params.sessionId}`,
            params.sessionId,
            params.accountId,
            'credit_pack',
            pack.id,
            pack.amountMicros,
            params.nowMs,
            params.nowMs
          );
        }
        stmtInsertProcessedEvent.run(
          params.eventId,
          'checkout.session.completed',
          params.livemode ? 1 : 0,
          params.accountId,
          'over_cap_review',
          params.nowMs
        );
        return { duplicate: false, status: 'over_cap_review' };
      }

      billingLedger.creditAccountInTx({
        accountId: params.accountId,
        kind: 'credit_pack',
        bucket: 'paid',
        amountMicros: pack.amountMicros,
        refId: `stripe:checkout:${params.sessionId}`,
        nowMs: params.nowMs
      });
      stmtMarkCheckoutCompleted.run(params.nowMs, params.sessionId);
      stmtInsertProcessedEvent.run(
        params.eventId,
        'checkout.session.completed',
        params.livemode ? 1 : 0,
        params.accountId,
        'processed',
        params.nowMs
      );
      return { duplicate: false, status: 'processed' };
    }
  );

  const handleInvoicePaidTxn = db.transaction(
    (params: {
      eventId: string;
      livemode: boolean;
      invoiceId: string;
      accountId: string;
      customerId: string | null;
      subscriptionId: string | null;
      paymentIntentId: string | null;
      chargeId: string | null;
      planId: PlanId;
      currentPeriodEndMs: number | null;
      billingReason: string | null;
      usageTotalMicros: number;
      nowMs: number;
    }) => {
      if (stmtFindProcessedEvent.get(params.eventId)) return { duplicate: true, status: 'duplicate' };
      const accountRow = stmtAccountExists.get(params.accountId) as
        | { account_id: string; frozen_at_ms: number | null }
        | undefined;
      if (!accountRow || accountRow.frozen_at_ms !== null) {
        if (params.billingReason === 'subscription_create') {
          const openRow = stmtFindOpenPlanCheckout.get(params.accountId, params.planId, params.nowMs) as
            | { stripe_session_id: string | null }
            | undefined;
          if (openRow?.stripe_session_id) {
            stmtMarkCheckoutExpired.run(openRow.stripe_session_id);
          }
        }
        stmtInsertProcessedEvent.run(
          params.eventId,
          'invoice.paid',
          params.livemode ? 1 : 0,
          params.accountId,
          'frozen_review',
          params.nowMs
        );
        return { duplicate: false, status: 'frozen_review' };
      }
      const plan = STRIPE_MONTHLY_PLANS[params.planId];
      recordRefsInTx(
        params.accountId,
        params.customerId,
        [
          `in:${params.invoiceId}`,
          params.paymentIntentId ? `pi:${params.paymentIntentId}` : null,
          params.chargeId ? `ch:${params.chargeId}` : null
        ],
        params.nowMs
      );

      if (params.subscriptionId && params.customerId) {
        stmtUpsertSubscription.run(
          params.subscriptionId,
          params.accountId,
          params.customerId,
          params.planId,
          'active',
          params.currentPeriodEndMs,
          params.nowMs
        );
      }

      // If invoice.paid arrives before checkout.session.completed on initial subscription creation,
      // exclude that matching open plan checkout reservation so it does not double-count itself.
      let matchingOpenPlanSessionId: string | null = null;
      if (params.billingReason === 'subscription_create') {
        const openRow = stmtFindOpenPlanCheckout.get(params.accountId, params.planId, params.nowMs) as
          | { stripe_session_id: string | null }
          | undefined;
        matchingOpenPlanSessionId = openRow?.stripe_session_id ?? null;
      }

      const { completedLoads24hMicros, openLoadsMicros, currentPaidMicros } =
        stripePlans.readCapComponentsInTx(
          params.accountId,
          params.nowMs,
          matchingOpenPlanSessionId
        );

      const exceedsDaily =
        params.usageTotalMicros + completedLoads24hMicros + openLoadsMicros + plan.allowanceMicros >
        CLOSED_LOOP_DAILY_CAP_MICROS;
      const exceedsBalance =
        currentPaidMicros + openLoadsMicros + plan.allowanceMicros >
        CLOSED_LOOP_MAX_BALANCE_MICROS;
      if (exceedsDaily || exceedsBalance) {
        stmtInsertProcessedEvent.run(
          params.eventId,
          'invoice.paid',
          params.livemode ? 1 : 0,
          params.accountId,
          'over_cap_review',
          params.nowMs
        );
        return { duplicate: false, status: 'over_cap_review' };
      }

      billingLedger.creditAccountInTx({
        accountId: params.accountId,
        kind: 'plan_allowance',
        bucket: 'paid',
        amountMicros: plan.allowanceMicros,
        refId: `stripe:invoice:${params.invoiceId}`,
        nowMs: params.nowMs
      });
      if (matchingOpenPlanSessionId) {
        stmtMarkCheckoutCompleted.run(params.nowMs, matchingOpenPlanSessionId);
      }
      stmtInsertProcessedEvent.run(
        params.eventId,
        'invoice.paid',
        params.livemode ? 1 : 0,
        params.accountId,
        'processed',
        params.nowMs
      );
      return { duplicate: false, status: 'processed' };
    }
  );

  const handleSubscriptionChangeTxn = db.transaction(
    (params: {
      eventId: string;
      eventType: string;
      livemode: boolean;
      subscriptionId: string;
      accountId: string | null;
      customerId: string | null;
      planId: PlanId | null;
      status: string;
      currentPeriodEndMs: number | null;
      nowMs: number;
    }) => {
      if (stmtFindProcessedEvent.get(params.eventId)) return { duplicate: true, status: 'duplicate' };
      const accountRow = params.accountId
        ? (stmtAccountExists.get(params.accountId) as { account_id: string; frozen_at_ms: number | null } | undefined)
        : undefined;
      if (accountRow && accountRow.frozen_at_ms !== null) {
        stmtInsertProcessedEvent.run(
          params.eventId,
          params.eventType,
          params.livemode ? 1 : 0,
          params.accountId,
          'frozen_review',
          params.nowMs
        );
        return { duplicate: false, status: 'frozen_review' };
      }
      if (params.accountId && params.customerId && params.planId) {
        recordRefsInTx(params.accountId, params.customerId, [`sub:${params.subscriptionId}`], params.nowMs);
        stmtUpsertSubscription.run(
          params.subscriptionId,
          params.accountId,
          params.customerId,
          params.planId,
          params.status,
          params.currentPeriodEndMs,
          params.nowMs
        );
      }
      stmtInsertProcessedEvent.run(
        params.eventId,
        params.eventType,
        params.livemode ? 1 : 0,
        params.accountId,
        'processed',
        params.nowMs
      );
      return { duplicate: false, status: 'processed' };
    }
  );

  const handleDisputeFreezeTxn = db.transaction(
    (params: {
      eventId: string;
      livemode: boolean;
      accountId: string;
      disputeId: string;
      nowMs: number;
    }) => {
      if (stmtFindProcessedEvent.get(params.eventId)) return { duplicate: true };
      const reason = `stripe_dispute:${params.disputeId}`;
      stmtInsertProcessedEvent.run(
        params.eventId,
        'charge.dispute.created',
        params.livemode ? 1 : 0,
        params.accountId,
        'dispute_frozen',
        params.nowMs
      );
      stmtFreezeAccount.run(params.nowMs, reason, params.nowMs, params.accountId);
      stmtRevokeAllVks.run(params.accountId);
      stmtRevokeAllLegacyTokens.run(params.accountId);
      stmtRevokeAllSessions.run(params.nowMs, params.accountId);
      stmtExpireAccountDevices.run(params.accountId);
      stmtExpireAccountOpenCheckouts.run(params.accountId);
      stmtExpireAccountOpenX402Reservations.run(params.accountId);
      stmtFailAccountPendingZapriteOrders.run(params.nowMs, params.accountId);
      stmtExpireAccountOpenZapriteOrders.run(params.nowMs, params.accountId);
      return { duplicate: false };
    }
  );

  function resolvePlanFromInvoice(invoice: Record<string, unknown>, existingSubPlan: PlanId | null): PlanId | null {
    const lines = (invoice.lines as { data?: Record<string, unknown>[] } | undefined)?.data;
    let sawOnlyOverageLines = Array.isArray(lines) && lines.length > 0 && Boolean(config.stripePriceOverage);
    if (Array.isArray(lines)) {
      for (const line of lines) {
        const priceObj = (line.price ?? (line.pricing as { price_details?: { price?: unknown } } | undefined)?.price_details?.price) as
          | string
          | { id?: string; product?: { metadata?: Record<string, unknown> } | string }
          | undefined;
        const priceId = typeof priceObj === 'string' ? priceObj : asNonEmptyString(priceObj?.id);
        const byConfig = resolvePlanIdFromPriceId(config, priceId);
        if (byConfig) return byConfig;

        const lineMetaPlan = (line.metadata as Record<string, unknown> | undefined)?.plan_id;
        if (isKnownPlanId(lineMetaPlan)) return lineMetaPlan;

        if (priceObj && typeof priceObj === 'object' && priceObj.product && typeof priceObj.product === 'object') {
          const prodPlan = (priceObj.product.metadata as Record<string, unknown> | undefined)?.plan_id;
          if (isKnownPlanId(prodPlan)) return prodPlan;
        }

        if (!priceId || priceId !== config.stripePriceOverage) {
          sawOnlyOverageLines = false;
        }
      }
    }
    if (sawOnlyOverageLines) return null;
    const subDetailsMeta = (
      (invoice.subscription_details as { metadata?: Record<string, unknown> } | undefined)?.metadata ??
      (invoice.parent as { subscription_details?: { metadata?: Record<string, unknown> } } | undefined)
        ?.subscription_details?.metadata
    );
    if (isKnownPlanId(subDetailsMeta?.plan_id)) return subDetailsMeta.plan_id;
    const invMeta = invoice.metadata as Record<string, unknown> | undefined;
    if (isKnownPlanId(invMeta?.plan_id)) return invMeta.plan_id;
    return existingSubPlan;
  }

  function extractInvoicePeriodEndMs(invoice: Record<string, unknown>): number | null {
    const lines = (invoice.lines as { data?: Record<string, unknown>[] } | undefined)?.data;
    if (Array.isArray(lines)) {
      for (const line of lines) {
        const endSec = (line.period as { end?: unknown } | undefined)?.end;
        if (typeof endSec === 'number' && Number.isFinite(endSec) && endSec > 0) {
          return Math.round(endSec * 1000);
        }
      }
    }
    const periodEnd = invoice.period_end;
    if (typeof periodEnd === 'number' && Number.isFinite(periodEnd) && periodEnd > 0) {
      return Math.round(periodEnd * 1000);
    }
    return null;
  }

  const router = express.Router();
  const rawBodyParser = express.raw({ type: 'application/json', limit: '256kb' });
  const rawBodyErrorHandler = (err: unknown, _req: Request, res: Response, next: NextFunction): void => {
    if (!err) {
      next();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const e = err as { type?: string; status?: number };
    if (e?.type === 'entity.too.large' || e?.status === 413) {
      res.status(413).json({ ok: false, error: 'Webhook payload too large' });
      return;
    }
    res.status(400).json({ ok: false, error: 'Invalid webhook payload' });
  };

  router.post('/webhooks/stripe', rawBodyParser, rawBodyErrorHandler, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');

    const webhookSecret = config.stripeWebhookSecret.trim();
    if (!isStripeBillingActive(config) || webhookSecret.length === 0) {
      res.status(503).json({ ok: false, error: 'Stripe webhooks are not enabled' });
      return;
    }

    const sigHeader = req.headers['stripe-signature'];
    if (!Buffer.isBuffer(req.body) || typeof sigHeader !== 'string' || sigHeader.trim().length === 0) {
      res.status(400).json({ ok: false, error: 'Missing raw payload or Stripe-Signature header' });
      return;
    }

    let event: Stripe.Event;
    try {
      const stripe = stripePlans.getStripeClient();
      event = stripe.webhooks.constructEvent(req.body, sigHeader, webhookSecret);
    } catch {
      res.status(400).json({ ok: false, error: 'Invalid Stripe webhook signature' });
      return;
    }

    const expectedLive = expectedStripeLivemode(config);
    if (Boolean(event.livemode) !== expectedLive) {
      res.status(400).json({ ok: false, error: 'Stripe event livemode mismatch' });
      return;
    }

    if (stmtFindProcessedEvent.get(event.id)) {
      res.status(200).json({ ok: true, duplicate: true });
      return;
    }

    const nowMs = currentNowMs();
    try {
      if (event.type === 'checkout.session.completed') {
        const session = event.data.object as unknown as Record<string, unknown>;
        const sessionId = asNonEmptyString(session.id);
        const mode = asNonEmptyString(session.mode);
        const customerId = extractStripeId(session.customer);
        const paymentIntentId = extractStripeId(session.payment_intent);
        const subscriptionId = extractStripeId(session.subscription);
        const meta = (session.metadata ?? {}) as Record<string, unknown>;
        const storedChk = sessionId
          ? (stmtFindCheckoutBySessionId.get(sessionId) as
              | { reservation_id: string; account_id: string; kind: string; item_id: string; amount_micros: number; status: string }
              | undefined)
          : undefined;
        const accountId =
          validAccountIdOrNull(meta.account_id) ??
          validAccountIdOrNull(session.client_reference_id) ??
          storedChk?.account_id ??
          lookupAccountByCustomer(customerId);

        if (mode === 'subscription') {
          const planCandidate = meta.plan_id ?? meta.item_id ?? (storedChk?.kind === 'plan' ? storedChk.item_id : null);
          handleSubscriptionCheckoutCompletedTxn.immediate({
            eventId: event.id,
            livemode: Boolean(event.livemode),
            sessionId,
            accountId,
            customerId,
            subscriptionId,
            planId: isKnownPlanId(planCandidate) ? planCandidate : null,
            nowMs
          });
          res.status(200).json({ ok: true });
          return;
        }

        if (mode === 'payment') {
          const paymentStatus = asNonEmptyString(session.payment_status);
          const currency = asNonEmptyString(session.currency)?.toLowerCase() ?? '';
          const amountTotal = typeof session.amount_total === 'number' ? session.amount_total : -1;
          const packCandidate = meta.item_id ?? meta.pack_id ?? (storedChk?.kind === 'credit_pack' ? storedChk.item_id : null);
          const validPack = isKnownCreditPackId(packCandidate) ? STRIPE_CREDIT_PACKS[packCandidate] : null;
          const accountValid = accountId !== null && Boolean(stmtAccountExists.get(accountId));

          if (
            !sessionId ||
            !accountValid ||
            paymentStatus !== 'paid' ||
            currency !== 'usd' ||
            !validPack ||
            amountTotal !== validPack.amountCents
          ) {
            recordSimpleEventTxn.immediate(
              event.id,
              event.type,
              Boolean(event.livemode),
              accountId,
              'ignored_invalid_payment',
              nowMs
            );
            res.status(200).json({ ok: true, ignored: true });
            return;
          }

          const usage = await spendCapStore.getPrincipalUsageMicros(accountId!, nowMs);
          const outcome = handleCreditPackCheckoutCompletedTxn.immediate({
            eventId: event.id,
            livemode: Boolean(event.livemode),
            sessionId,
            accountId: accountId!,
            customerId,
            paymentIntentId,
            packId: validPack.id,
            usageTotalMicros: usage.totalMicros,
            nowMs
          });
          res.status(200).json({ ok: true, status: outcome.status });
          return;
        }

        recordSimpleEventTxn.immediate(event.id, event.type, Boolean(event.livemode), accountId, 'ignored', nowMs);
        res.status(200).json({ ok: true, ignored: true });
        return;
      }

      if (event.type === 'checkout.session.expired') {
        const session = event.data.object as unknown as Record<string, unknown>;
        const sessionId = asNonEmptyString(session.id);
        const meta = (session.metadata ?? {}) as Record<string, unknown>;
        const accountId =
          validAccountIdOrNull(meta.account_id) ??
          (sessionId
            ? ((stmtFindCheckoutBySessionId.get(sessionId) as { account_id: string } | undefined)?.account_id ?? null)
            : null);
        handleCheckoutExpiredTxn.immediate(event.id, Boolean(event.livemode), sessionId, accountId, nowMs);
        res.status(200).json({ ok: true });
        return;
      }

      if (event.type === 'invoice.paid') {
        const invoice = event.data.object as unknown as Record<string, unknown>;
        const invoiceId = asNonEmptyString(invoice.id);
        const status = asNonEmptyString(invoice.status);
        const isPaid = status === 'paid' || invoice.paid === true;
        const currency = asNonEmptyString(invoice.currency)?.toLowerCase() ?? '';
        const amountPaid =
          typeof invoice.amount_paid === 'number' && Number.isFinite(invoice.amount_paid) ? invoice.amount_paid : 0;
        const billingReason = asNonEmptyString(invoice.billing_reason);
        const customerId = extractStripeId(invoice.customer);
        const paymentIntentId = extractStripeId(invoice.payment_intent);
        const chargeId = extractStripeId(invoice.charge);
        const subscriptionId =
          extractStripeId(invoice.subscription) ??
          extractStripeId(
            (invoice.parent as { subscription_details?: { subscription?: unknown } } | undefined)
              ?.subscription_details?.subscription
          );
        const isEligibleBillingReason =
          billingReason === 'subscription_create' || billingReason === 'subscription_cycle';
        const isSubscriptionInvoice = subscriptionId !== null && isEligibleBillingReason;

        const existingSub = subscriptionId
          ? (stmtFindSubscriptionById.get(subscriptionId) as
              | { subscription_id: string; account_id: string; stripe_customer_id: string; plan_id: PlanId; status: string }
              | undefined)
          : undefined;
        const subDetailsMeta = (
          (invoice.subscription_details as { metadata?: Record<string, unknown> } | undefined)?.metadata ??
          (invoice.parent as { subscription_details?: { metadata?: Record<string, unknown> } } | undefined)
            ?.subscription_details?.metadata ??
          {}
        );
        const invMeta = (invoice.metadata ?? {}) as Record<string, unknown>;
        const accountId =
          validAccountIdOrNull(subDetailsMeta.account_id) ??
          validAccountIdOrNull(invMeta.account_id) ??
          existingSub?.account_id ??
          lookupAccountByCustomer(customerId);
        const planId = resolvePlanFromInvoice(invoice, existingSub?.plan_id ?? null);
        const planSpec = planId ? STRIPE_MONTHLY_PLANS[planId] : null;
        const accountValid = accountId !== null && Boolean(stmtAccountExists.get(accountId));

        if (
          !invoiceId ||
          !isPaid ||
          !planSpec ||
          amountPaid < planSpec.amountCents ||
          currency !== 'usd' ||
          !isSubscriptionInvoice ||
          !accountValid ||
          !planId
        ) {
          recordSimpleEventTxn.immediate(
            event.id,
            event.type,
            Boolean(event.livemode),
            accountId,
            'ignored_invalid_invoice',
            nowMs
          );
          res.status(200).json({ ok: true, ignored: true });
          return;
        }

        const usage = await spendCapStore.getPrincipalUsageMicros(accountId!, nowMs);
        const outcome = handleInvoicePaidTxn.immediate({
          eventId: event.id,
          livemode: Boolean(event.livemode),
          invoiceId,
          accountId: accountId!,
          customerId,
          subscriptionId,
          paymentIntentId,
          chargeId,
          planId,
          currentPeriodEndMs: extractInvoicePeriodEndMs(invoice),
          billingReason,
          usageTotalMicros: usage.totalMicros,
          nowMs
        });
        res.status(200).json({ ok: true, status: outcome.status });
        return;
      }

      if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
        const sub = event.data.object as unknown as Record<string, unknown>;
        const subscriptionId = asNonEmptyString(sub.id);
        const customerId = extractStripeId(sub.customer);
        const meta = (sub.metadata ?? {}) as Record<string, unknown>;
        const existingSub = subscriptionId
          ? (stmtFindSubscriptionById.get(subscriptionId) as
              | { subscription_id: string; account_id: string; stripe_customer_id: string; plan_id: PlanId; status: string }
              | undefined)
          : undefined;
        const accountId =
          validAccountIdOrNull(meta.account_id) ??
          existingSub?.account_id ??
          lookupAccountByCustomer(customerId);

        let planId: PlanId | null = null;
        const items = (sub.items as { data?: Record<string, unknown>[] } | undefined)?.data;
        if (Array.isArray(items)) {
          for (const item of items) {
            const priceId = extractStripeId(item.price);
            const matched = resolvePlanIdFromPriceId(config, priceId);
            if (matched) {
              planId = matched;
              break;
            }
          }
        }
        if (!planId && isKnownPlanId(meta.plan_id)) planId = meta.plan_id;
        if (!planId && existingSub?.plan_id) planId = existingSub.plan_id;

        const rawStatus = asNonEmptyString(sub.status);
        const subStatus =
          event.type === 'customer.subscription.deleted' ? (rawStatus ?? 'canceled') : (rawStatus ?? 'incomplete');
        const periodEndSec =
          typeof sub.current_period_end === 'number'
            ? sub.current_period_end
            : typeof (items?.[0]?.current_period_end) === 'number'
              ? (items[0].current_period_end as number)
              : null;
        const currentPeriodEndMs =
          periodEndSec !== null && Number.isFinite(periodEndSec) && periodEndSec > 0
            ? Math.round(periodEndSec * 1000)
            : null;

        if (!subscriptionId) {
          recordSimpleEventTxn.immediate(event.id, event.type, Boolean(event.livemode), accountId, 'ignored', nowMs);
          res.status(200).json({ ok: true, ignored: true });
          return;
        }

        handleSubscriptionChangeTxn.immediate({
          eventId: event.id,
          eventType: event.type,
          livemode: Boolean(event.livemode),
          subscriptionId,
          accountId,
          customerId,
          planId,
          status: subStatus,
          currentPeriodEndMs,
          nowMs
        });
        res.status(200).json({ ok: true });
        return;
      }

      if (event.type === 'charge.dispute.created') {
        const dispute = event.data.object as unknown as Record<string, unknown>;
        const disputeId = asNonEmptyString(dispute.id) ?? event.id;
        const meta = (dispute.metadata ?? {}) as Record<string, unknown>;
        const chargeId = extractStripeId(dispute.charge);
        let paymentIntentId = extractStripeId(dispute.payment_intent);
        let customerId = extractStripeId(dispute.customer);

        let accountId =
          validAccountIdOrNull(meta.account_id) ??
          lookupAccountByPaymentRef(paymentIntentId ? `pi:${paymentIntentId}` : null) ??
          lookupAccountByPaymentRef(chargeId ? `ch:${chargeId}` : null) ??
          lookupAccountByCustomer(customerId);

        // Fallback to Stripe API outside SQLite tx if needed
        if (!accountId && chargeId) {
          const stripe = stripePlans.getStripeClient();
          const charge = await stripe.charges.retrieve(chargeId, { timeout: STRIPE_INTERACTIVE_TIMEOUT_MS });
          const chargeCustomerId = extractStripeId(charge.customer);
          const chargePiId = extractStripeId(charge.payment_intent);
          if (chargeCustomerId) customerId = chargeCustomerId;
          if (chargePiId) paymentIntentId = chargePiId;
          accountId =
            validAccountIdOrNull(charge.metadata?.account_id) ??
            lookupAccountByPaymentRef(chargePiId ? `pi:${chargePiId}` : null) ??
            lookupAccountByCustomer(chargeCustomerId);
        }

        if (!accountId && paymentIntentId) {
          const stripe = stripePlans.getStripeClient();
          const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { timeout: STRIPE_INTERACTIVE_TIMEOUT_MS });
          const piCustomerId = extractStripeId(pi.customer);
          accountId =
            validAccountIdOrNull(pi.metadata?.account_id) ??
            lookupAccountByCustomer(piCustomerId);
        }

        if (!accountId || !stmtAccountExists.get(accountId)) {
          recordSimpleEventTxn.immediate(
            event.id,
            event.type,
            Boolean(event.livemode),
            null,
            'dispute_unmatched_account',
            nowMs
          );
          res.status(200).json({ ok: true, unmatched: true });
          return;
        }

        // CRITICAL: activate kill switch (including Redis) BEFORE marking processed_stripe_events!
        // Any transient Redis error returns 500 so Stripe retries cleanly.
        await spendCapStore.setKillSwitch({
          scope: `principal:${accountId}`,
          active: true,
          reason: `stripe_dispute:${disputeId}`,
          actor: 'stripe-webhook',
          nowMs
        });

        handleDisputeFreezeTxn.immediate({
          eventId: event.id,
          livemode: Boolean(event.livemode),
          accountId,
          disputeId,
          nowMs
        });
        res.status(200).json({ ok: true, frozen: true, account_id: accountId });
        return;
      }

      recordSimpleEventTxn.immediate(event.id, event.type, Boolean(event.livemode), null, 'ignored', nowMs);
      res.status(200).json({ ok: true, ignored: true });
    } catch (err) {
      if (res.headersSent || res.writableEnded) return;
      res.status(500).json({
        ok: false,
        error: sanitizeBackupText((err as Error)?.message || String(err), secretEnv)
      });
    }
  });

  return router;
}
