import { randomBytes } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { RouterConfig } from '../config.js';
import type { SpendCapStore } from '../spend-caps.js';
import type { BillingLedger, AccountBalance } from './ledger.js';
import {
  CLOSED_LOOP_DAILY_CAP_MICROS,
  CLOSED_LOOP_MAX_BALANCE_MICROS,
  ZAPRITE_CREDIT_PACKS,
  isKnownZapriteCreditPackId,
  type StripePlansService,
  type ZapriteCreditPackId,
  type ZapriteCreditPackSpec
} from './stripe-plans.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../backup.js';
import {
  buildAnonymizedUpstreamHeaders,
  UNIFORM_ROUTER_USER_AGENT
} from '../privacy/headers.js';
import {
  safeFetch,
  validateBaseUrl,
  VendorError,
  type ResolveDnsFn
} from '../vendors/safe-fetch.js';

export {
  ZAPRITE_CREDIT_PACKS,
  isKnownZapriteCreditPackId,
  type ZapriteCreditPackId,
  type ZapriteCreditPackSpec
};

export const DEFAULT_ZAPRITE_API_BASE = 'https://api.zaprite.com';
export const DEFAULT_ZAPRITE_WEBHOOK_SIGNATURE_HEADER = 'x-zaprite-signature';
export const DEFAULT_ZAPRITE_MAX_PACK_USD = 500;
export const MIN_ZAPRITE_PACK_USD = 5;
export const MAX_ZAPRITE_PACK_USD = 2000;

export const ZAPRITE_ORDER_TTL_MS = 1_800_000; // 30 minutes
export const ZAPRITE_HTTP_TIMEOUT_MS = 6_000;
export const ZAPRITE_QUOTE_TIMEOUT_MS = 4_000;
export const ZAPRITE_MAX_RESPONSE_BYTES = 256 * 1024; // 256 KiB
export const ZAPRITE_QUOTE_MAX_RESPONSE_BYTES = 64 * 1024; // 64 KiB
export const ZAPRITE_POLL_MIN_INTERVAL_MS = 5_000;
export const ZAPRITE_MAX_OPEN_ORDERS_PER_ACCOUNT = 10;
export const ZAPRITE_EXPIRED_POLL_GRACE_MS = 7 * 86_400_000; // 7 days

const ACCOUNT_ID_RE = /^acct_[0-9a-f]{32}$/;
const WEBHOOK_TOKEN_PROD_RE = /^[A-Za-z0-9_-]{32,128}$/;
const WEBHOOK_TOKEN_DEV_RE = /^[A-Za-z0-9_-]{16,128}$/;
const RFC7230_HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9a-z]{1,64}$/;
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7E]{1,128}$/;

export type ZapriteOrderLocalStatus =
  | 'pending_create'
  | 'open'
  | 'processing'
  | 'underpaid'
  | 'credited'
  | 'expired'
  | 'failed'
  | 'over_cap_review'
  | 'frozen_review';

export type ZapritePaymentMethod = 'lightning' | 'bitcoin';

export interface ZapriteBootSafetyInput {
  zapriteTopupEnabled: boolean;
  zapriteApiKey: string;
  zapriteApiBase: string;
  zapriteWebhookToken: string;
  zapriteWebhookSignatureHeader: string;
  zapriteMaxPackUsd: number;
}

export function assertZapriteBootSafety(
  config: ZapriteBootSafetyInput,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (config.zapriteTopupEnabled !== true) {
    return;
  }

  const isProd = env.NODE_ENV === 'production';

  const apiKey = typeof config.zapriteApiKey === 'string' ? config.zapriteApiKey.trim() : '';
  if (!apiKey) {
    throw new Error('ZAPRITE_API_KEY is required when ZAPRITE_TOPUP_ENABLED=true');
  }

  const webhookToken =
    typeof config.zapriteWebhookToken === 'string' ? config.zapriteWebhookToken.trim() : '';
  const tokenRe = isProd ? WEBHOOK_TOKEN_PROD_RE : WEBHOOK_TOKEN_DEV_RE;
  if (!tokenRe.test(webhookToken)) {
    throw new Error(
      isProd
        ? 'ZAPRITE_WEBHOOK_TOKEN must match /^[A-Za-z0-9_-]{32,128}$/ in production when ZAPRITE_TOPUP_ENABLED=true'
        : 'ZAPRITE_WEBHOOK_TOKEN must match /^[A-Za-z0-9_-]{16,128}$/ when ZAPRITE_TOPUP_ENABLED=true'
    );
  }

  const rawBase =
    typeof config.zapriteApiBase === 'string'
      ? config.zapriteApiBase.trim().replace(/\/+$/, '')
      : '';
  if (!rawBase) {
    throw new Error('ZAPRITE_API_BASE is required when ZAPRITE_TOPUP_ENABLED=true');
  }
  let parsedBase: URL;
  try {
    parsedBase = new URL(rawBase);
  } catch {
    throw new Error('ZAPRITE_API_BASE must be a valid URL');
  }
  if (parsedBase.username || parsedBase.password) {
    throw new Error('ZAPRITE_API_BASE must not contain userinfo');
  }
  if (isProd) {
    try {
      validateBaseUrl(rawBase);
    } catch (err) {
      throw new Error(`ZAPRITE_API_BASE invalid for production: ${(err as Error).message}`);
    }
  } else if (
    (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') ||
    parsedBase.hostname.length === 0
  ) {
    throw new Error('ZAPRITE_API_BASE must use http: or https: with a non-empty hostname');
  }

  const sigHeader =
    typeof config.zapriteWebhookSignatureHeader === 'string'
      ? config.zapriteWebhookSignatureHeader.trim().toLowerCase()
      : '';
  if (!RFC7230_HEADER_TOKEN_RE.test(sigHeader)) {
    throw new Error(
      'ZAPRITE_WEBHOOK_SIGNATURE_HEADER must be a valid lowercased RFC 7230 header token (1..64 chars)'
    );
  }

  if (
    typeof config.zapriteMaxPackUsd !== 'number' ||
    !Number.isSafeInteger(config.zapriteMaxPackUsd) ||
    config.zapriteMaxPackUsd < MIN_ZAPRITE_PACK_USD ||
    config.zapriteMaxPackUsd > MAX_ZAPRITE_PACK_USD
  ) {
    throw new Error(
      `ZAPRITE_MAX_PACK_USD must be an integer between ${MIN_ZAPRITE_PACK_USD} and ${MAX_ZAPRITE_PACK_USD}`
    );
  }
}

export type ZapriteBillingErrorCode =
  | 'FEATURE_DISABLED'
  | 'INVALID_INPUT'
  | 'INVALID_PACK'
  | 'INVALID_AMOUNT'
  | 'INVALID_PAYMENT_METHOD'
  | 'INVALID_IDEMPOTENCY_KEY'
  | 'ACCOUNT_NOT_FOUND'
  | 'ACCOUNT_FROZEN'
  | 'ACCOUNT_KILLED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'IDEMPOTENCY_IN_FLIGHT'
  | 'TOO_MANY_OPEN_ORDERS'
  | 'DAILY_CLOSED_LOOP_CAP_EXCEEDED'
  | 'CLOSED_LOOP_BALANCE_CAP_EXCEEDED'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_STATE_CHANGED'
  | 'ZAPRITE_ORDER_MISMATCH'
  | 'ZAPRITE_UPSTREAM_ERROR'
  | 'ZAPRITE_UPSTREAM_TIMEOUT';

export class ZapriteBillingError extends Error {
  readonly code: ZapriteBillingErrorCode;
  readonly status: number;

  constructor(code: ZapriteBillingErrorCode, status: number, message: string) {
    super(message);
    this.name = 'ZapriteBillingError';
    this.code = code;
    this.status = status;
  }
}

export class ZapriteOrderMismatchError extends ZapriteBillingError {
  constructor(message: string) {
    super('ZAPRITE_ORDER_MISMATCH', 502, message);
    this.name = 'ZapriteOrderMismatchError';
  }
}

export class ZapriteUpstreamError extends ZapriteBillingError {
  readonly status: 502 | 504;

  constructor(
    code: 'ZAPRITE_UPSTREAM_ERROR' | 'ZAPRITE_UPSTREAM_TIMEOUT',
    status: 502 | 504,
    message: string
  ) {
    super(code, status, message);
    this.name = 'ZapriteUpstreamError';
    this.status = status;
  }
}

export interface ZapriteCreateOrderPayload {
  amount: number;
  currency: 'USD';
  externalUniqId: string;
  label: string;
  expiresAt: string;
  countdownToExpiry: true;
  redirectIfPending: false;
  sendReceiptToCustomer: false;
  allowSavePaymentProfile: false;
  tags: string[];
  metadata: {
    account_id: string;
    pack_id: string;
    reservation_id: string;
  };
  customCheckoutId?: string;
  redirectUrl?: string;
}

export interface ZapriteRemoteTransaction {
  id?: string;
  txId?: string;
  hash?: string;
  paymentHash?: string;
  status?: string;
  method?: string;
  paymentMethod?: string;
}

export interface ZapriteRemoteOrder {
  id: string;
  orgId: string;
  externalUniqId?: string;
  status?: string;
  currency?: string;
  totalAmount?: number;
  checkoutUrl?: string;
  paidAt?: string | null;
  paymentMethod?: string | null;
  metadata?: Record<string, unknown> | null;
  transactions?: ZapriteRemoteTransaction[] | null;
}

export interface ZapriteQuote {
  method: string;
  payment_url: string;
  btc_amount_sats: number | null;
  order_amount_cents: number;
  order_currency: 'USD';
}

export interface ZapriteClient {
  createOrder(params: ZapriteCreateOrderPayload): Promise<ZapriteRemoteOrder>;
  getOrder(orderId: string): Promise<ZapriteRemoteOrder>;
  createQuote?(params: {
    orderId: string;
    checkoutUrl: string;
    paymentMethod?: ZapritePaymentMethod;
    orderAmountCents?: number;
  }): Promise<Omit<ZapriteQuote, 'order_amount_cents'> & { order_amount_cents?: number } | null>;
}

export interface ZapriteTopupOrderRow {
  reservation_id: string;
  external_uniq_id: string;
  zaprite_order_id: string | null;
  zaprite_org_id: string | null;
  account_id: string;
  idempotency_key: string | null;
  pack_id: string;
  amount_cents: number;
  amount_micros: number;
  currency: 'USD';
  checkout_url: string | null;
  status: ZapriteOrderLocalStatus;
  zaprite_status: string | null;
  overpaid: number;
  payment_method: string | null;
  payment_tx_ref: string | null;
  created_at_ms: number;
  expires_at_ms: number;
  last_synced_at_ms: number | null;
  paid_at_ms: number | null;
  credited_at_ms: number | null;
  updated_at_ms: number;
}

export interface SerializedZapriteOrder {
  reservation_id: string;
  zaprite_order_id: string | null;
  account_id: string;
  pack_id: string;
  amount_cents: number;
  amount_micros: number;
  currency: 'USD';
  checkout_url: string | null;
  status: ZapriteOrderLocalStatus;
  zaprite_status: string | null;
  overpaid: boolean;
  payment_method: string | null;
  payment_tx_ref: string | null;
  created_at_ms: number;
  expires_at_ms: number;
  last_synced_at_ms: number | null;
  paid_at_ms: number | null;
  credited_at_ms: number | null;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function asNonEmptyString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isValidZapriteCheckoutUrl(raw: unknown, isProd: boolean): boolean {
  if (typeof raw !== 'string' || raw.trim().length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (isProd) {
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'pay.zaprite.com' &&
      parsed.port === '' &&
      parsed.pathname.startsWith('/order/') &&
      parsed.pathname.length > '/order/'.length
    );
  }
  return (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    parsed.hostname.length > 0
  );
}

export function extractCheckoutAccessToken(checkoutUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(checkoutUrl);
  } catch {
    return null;
  }
  if (parsed.hash && parsed.hash.length > 1) {
    const hashParams = new URLSearchParams(parsed.hash.slice(1));
    const fromHash = asNonEmptyString(hashParams.get('access'));
    if (fromHash) return fromHash;
  }
  const fromQuery = asNonEmptyString(parsed.searchParams.get('access'));
  if (fromQuery) return fromQuery;
  return null;
}

async function cancelBodyQuietly(res: globalThis.Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // ignore cleanup errors
  }
}

async function readNonProdBodyWithCap(
  res: globalThis.Response,
  maxBytes: number,
  controller: AbortController,
  isTimedOut: () => boolean
): Promise<string> {
  const clHeader = res.headers.get('content-length');
  if (clHeader !== null && clHeader.trim() !== '') {
    const declared = Number(clHeader.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await cancelBodyQuietly(res);
      controller.abort();
      throw new ZapriteUpstreamError(
        'ZAPRITE_UPSTREAM_ERROR',
        502,
        `Zaprite response exceeds ${maxBytes} bytes`
      );
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let completed = false;
    try {
      while (true) {
        if (controller.signal.aborted) {
          throw isTimedOut()
            ? new ZapriteUpstreamError('ZAPRITE_UPSTREAM_TIMEOUT', 504, 'Zaprite request timed out')
            : new ZapriteUpstreamError('ZAPRITE_UPSTREAM_ERROR', 502, 'Zaprite request aborted');
        }
        const readResult = await reader.read();
        if (readResult.done) {
          completed = true;
          break;
        }
        const chunk =
          readResult.value instanceof Uint8Array
            ? readResult.value
            : Buffer.from(readResult.value);
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          controller.abort();
          throw new ZapriteUpstreamError(
            'ZAPRITE_UPSTREAM_ERROR',
            502,
            `Zaprite response exceeds ${maxBytes} bytes`
          );
        }
        chunks.push(chunk);
      }
    } finally {
      if (!completed) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
      } else {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new ZapriteUpstreamError(
      'ZAPRITE_UPSTREAM_ERROR',
      502,
      `Zaprite response exceeds ${maxBytes} bytes`
    );
  }
  return text;
}

export function createHttpZapriteClient(opts: {
  apiBase: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  resolveDns?: ResolveDnsFn;
  secretEnv?: Record<string, string | undefined>;
}): ZapriteClient {
  const cleanBase = opts.apiBase.trim().replace(/\/+$/, '');
  const fetchImpl = opts.fetchImpl ?? fetch;
  const secretEnv = opts.secretEnv ?? { ZAPRITE_API_KEY: opts.apiKey };

  async function requestJson(params: {
    url: string;
    baseUrl: string;
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    maxBytes: number;
  }): Promise<{ status: number; ok: boolean; bodyText: string }> {
    const anonymizedHeaders = buildAnonymizedUpstreamHeaders({
      routerHeaders: params.headers,
      userAgent: UNIFORM_ROUTER_USER_AGENT
    });

    if (process.env.NODE_ENV === 'production') {
      try {
        const res = await safeFetch(params.url, {
          baseUrl: params.baseUrl,
          method: params.method,
          headers: anonymizedHeaders,
          ...(params.body !== undefined ? { body: params.body } : {}),
          timeoutMs: params.timeoutMs,
          maxBytes: params.maxBytes,
          maxRedirects: 0,
          userAgent: UNIFORM_ROUTER_USER_AGENT,
          fetchImpl,
          resolveDns: opts.resolveDns
        });
        return { status: res.status, ok: res.ok, bodyText: res.bodyText };
      } catch (err) {
        if (err instanceof VendorError && err.code === 'UPSTREAM_TIMEOUT') {
          throw new ZapriteUpstreamError(
            'ZAPRITE_UPSTREAM_TIMEOUT',
            504,
            sanitizeBackupText(err.message, secretEnv)
          );
        }
        const e = err as { name?: string; message?: string };
        if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
          throw new ZapriteUpstreamError('ZAPRITE_UPSTREAM_TIMEOUT', 504, 'Zaprite request timed out');
        }
        throw new ZapriteUpstreamError(
          'ZAPRITE_UPSTREAM_ERROR',
          502,
          sanitizeBackupText(e?.message || 'Zaprite request failed', secretEnv)
        );
      }
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, params.timeoutMs);
    timer.unref?.();

    let res: globalThis.Response | null = null;
    try {
      res = await fetchImpl(params.url, {
        method: params.method,
        headers: anonymizedHeaders,
        ...(params.body !== undefined ? { body: params.body } : {}),
        redirect: 'manual',
        signal: controller.signal
      });
      if (res.status >= 300 && res.status < 400) {
        await cancelBodyQuietly(res);
        throw new ZapriteUpstreamError('ZAPRITE_UPSTREAM_ERROR', 502, 'Zaprite redirect blocked');
      }
      const bodyText = await readNonProdBodyWithCap(
        res,
        params.maxBytes,
        controller,
        () => timedOut
      );
      return { status: res.status, ok: res.ok, bodyText };
    } catch (err) {
      if (res) await cancelBodyQuietly(res);
      if (err instanceof ZapriteUpstreamError) throw err;
      const e = err as { name?: string; message?: string };
      if (timedOut || e?.name === 'TimeoutError' || e?.name === 'AbortError') {
        throw new ZapriteUpstreamError('ZAPRITE_UPSTREAM_TIMEOUT', 504, 'Zaprite request timed out');
      }
      throw new ZapriteUpstreamError(
        'ZAPRITE_UPSTREAM_ERROR',
        502,
        sanitizeBackupText(e?.message || 'Zaprite request failed', secretEnv)
      );
    } finally {
      clearTimeout(timer);
    }
  }

  function parseApiOrderResponse(res: { status: number; ok: boolean; bodyText: string }): ZapriteRemoteOrder {
    if (!res.ok) {
      const safeSnippet = sanitizeBackupText(res.bodyText.slice(0, 200), secretEnv);
      if (res.status === 504) {
        throw new ZapriteUpstreamError(
          'ZAPRITE_UPSTREAM_TIMEOUT',
          504,
          `Zaprite returned HTTP 504${safeSnippet ? `: ${safeSnippet}` : ''}`
        );
      }
      throw new ZapriteUpstreamError(
        'ZAPRITE_UPSTREAM_ERROR',
        502,
        `Zaprite returned HTTP ${res.status}${safeSnippet ? `: ${safeSnippet}` : ''}`
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.bodyText);
    } catch {
      throw new ZapriteUpstreamError(
        'ZAPRITE_UPSTREAM_ERROR',
        502,
        `Zaprite returned non-JSON response (HTTP ${res.status})`
      );
    }
    if (!isPlainObject(parsed)) {
      throw new ZapriteUpstreamError(
        'ZAPRITE_UPSTREAM_ERROR',
        502,
        `Zaprite returned unexpected payload (HTTP ${res.status})`
      );
    }
    return parsed as unknown as ZapriteRemoteOrder;
  }

  return {
    async createOrder(params: ZapriteCreateOrderPayload): Promise<ZapriteRemoteOrder> {
      const res = await requestJson({
        url: `${cleanBase}/v1/orders`,
        baseUrl: cleanBase,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(params),
        timeoutMs: ZAPRITE_HTTP_TIMEOUT_MS,
        maxBytes: ZAPRITE_MAX_RESPONSE_BYTES
      });
      return parseApiOrderResponse(res);
    },

    async getOrder(orderId: string): Promise<ZapriteRemoteOrder> {
      const res = await requestJson({
        url: `${cleanBase}/v1/orders/${encodeURIComponent(orderId)}`,
        baseUrl: cleanBase,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          Accept: 'application/json'
        },
        timeoutMs: ZAPRITE_HTTP_TIMEOUT_MS,
        maxBytes: ZAPRITE_MAX_RESPONSE_BYTES
      });
      return parseApiOrderResponse(res);
    },

    async createQuote(params: {
      orderId: string;
      checkoutUrl: string;
      paymentMethod?: ZapritePaymentMethod;
      orderAmountCents?: number;
    }) {
      const orderAccess = extractCheckoutAccessToken(params.checkoutUrl);
      if (!orderAccess) return null;

      let checkoutOrigin: string;
      try {
        checkoutOrigin = new URL(params.checkoutUrl).origin;
      } catch {
        return null;
      }

      const quoteBody: Record<string, unknown> = {
        orderId: params.orderId,
        orderAccess
      };
      if (params.paymentMethod) {
        quoteBody.transactionMethod = params.paymentMethod.toUpperCase();
      }

      try {
        // NEVER send Authorization: Bearer ${ZAPRITE_API_KEY} to pay.zaprite.com
        const res = await requestJson({
          url: `${checkoutOrigin}/api/public/checkout/create-quote`,
          baseUrl: checkoutOrigin,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          body: JSON.stringify(quoteBody),
          timeoutMs: ZAPRITE_QUOTE_TIMEOUT_MS,
          maxBytes: ZAPRITE_QUOTE_MAX_RESPONSE_BYTES
        });
        if (!res.ok) return null;
        let parsed: unknown;
        try {
          parsed = JSON.parse(res.bodyText);
        } catch {
          return null;
        }
        if (!isPlainObject(parsed)) return null;

        const paymentUrl = asNonEmptyString(parsed.paymentUrl ?? parsed.payment_url);
        if (!paymentUrl) return null;
        const method =
          asNonEmptyString(parsed.method ?? parsed.transactionMethod) ??
          (params.paymentMethod ? params.paymentMethod.toUpperCase() : 'UNKNOWN');
        const rawBtc = parsed.btcAmount ?? parsed.btc_amount_sats;
        let btcAmountSats: number | null = null;
        if (typeof rawBtc === 'number' && Number.isFinite(rawBtc) && rawBtc >= 0) {
          btcAmountSats = Math.round(rawBtc);
        } else if (typeof rawBtc === 'string' && /^\d+$/.test(rawBtc.trim())) {
          const n = Number(rawBtc.trim());
          if (Number.isSafeInteger(n)) btcAmountSats = n;
        }
        return {
          method,
          payment_url: paymentUrl,
          btc_amount_sats: btcAmountSats,
          ...(params.orderAmountCents !== undefined
            ? { order_amount_cents: params.orderAmountCents }
            : {}),
          order_currency: 'USD' as const
        };
      } catch {
        return null;
      }
    }
  };
}

export function serializeZapriteOrder(row: ZapriteTopupOrderRow): SerializedZapriteOrder {
  return {
    reservation_id: row.reservation_id,
    zaprite_order_id: row.zaprite_order_id,
    account_id: row.account_id,
    pack_id: row.pack_id,
    amount_cents: row.amount_cents,
    amount_micros: row.amount_micros,
    currency: row.currency,
    checkout_url: row.checkout_url,
    status: row.status,
    zaprite_status: row.zaprite_status,
    overpaid: row.overpaid === 1,
    payment_method: row.payment_method,
    payment_tx_ref: row.payment_tx_ref,
    created_at_ms: row.created_at_ms,
    expires_at_ms: row.expires_at_ms,
    last_synced_at_ms: row.last_synced_at_ms,
    paid_at_ms: row.paid_at_ms,
    credited_at_ms: row.credited_at_ms
  };
}

function serializeBalance(bal: AccountBalance | null, accountId: string) {
  if (!bal) {
    return {
      account_id: accountId,
      paid_micros: 0,
      beta_paid_micros: 0,
      trial_paid_micros: 0,
      trial_zero_cogs_micros: 0,
      total_micros: 0
    };
  }
  return {
    account_id: bal.accountId,
    paid_micros: bal.paidMicros,
    beta_paid_micros: bal.betaPaidMicros,
    trial_paid_micros: bal.trialPaidMicros,
    trial_zero_cogs_micros: bal.trialZeroCogsMicros,
    total_micros: bal.totalMicros
  };
}

interface AccountRow {
  account_id: string;
  frozen_at_ms: number | null;
  frozen_reason: string | null;
}

export interface ZapriteServiceOptions {
  config: RouterConfig;
  billingLedger: BillingLedger;
  spendCapStore: SpendCapStore;
  stripePlans: StripePlansService;
  zapriteClient?: ZapriteClient;
  fetchImpl?: typeof fetch;
  resolveDns?: ResolveDnsFn;
  nowMs?: () => number;
}

export function createZapriteService(db: Database, opts: ZapriteServiceOptions) {
  const { config, billingLedger, spendCapStore, stripePlans } = opts;
  const currentNowMs = () => (opts.nowMs ? opts.nowMs() : Date.now());
  const secretEnv = secretEnvFromConfig(config);
  const consoleBase = config.consolePublicUrl ? config.consolePublicUrl.trim().replace(/\/+$/, '') : '';
  const maxPackUsd =
    typeof config.zapriteMaxPackUsd === 'number' && Number.isSafeInteger(config.zapriteMaxPackUsd)
      ? config.zapriteMaxPackUsd
      : DEFAULT_ZAPRITE_MAX_PACK_USD;

  const client: ZapriteClient =
    opts.zapriteClient ??
    createHttpZapriteClient({
      apiBase: config.zapriteApiBase,
      apiKey: config.zapriteApiKey,
      fetchImpl: opts.fetchImpl,
      resolveDns: opts.resolveDns,
      secretEnv
    });

  const stmtGetAccount = db.prepare(
    'SELECT account_id, frozen_at_ms, frozen_reason FROM accounts WHERE account_id = ?'
  );
  const stmtFailStalePending = db.prepare(
    `UPDATE zaprite_topup_orders
     SET status = 'failed', checkout_url = NULL, updated_at_ms = ?
     WHERE account_id = ? AND status = 'pending_create' AND expires_at_ms <= ?`
  );
  const stmtExpireStaleOpen = db.prepare(
    `UPDATE zaprite_topup_orders
     SET status = 'expired', checkout_url = NULL, updated_at_ms = ?
     WHERE account_id = ? AND status = 'open' AND expires_at_ms <= ?`
  );
  const stmtFindByAccountIdem = db.prepare(
    `SELECT * FROM zaprite_topup_orders
     WHERE account_id = ? AND idempotency_key = ? AND status != 'failed'
     LIMIT 1`
  );
  const stmtCountOpenOrders = db.prepare(
    `SELECT COUNT(*) AS cnt
     FROM zaprite_topup_orders
     WHERE account_id = ? AND status IN ('pending_create', 'open', 'processing', 'underpaid')`
  );
  const stmtInsertPendingOrder = db.prepare(
    `INSERT INTO zaprite_topup_orders
      (reservation_id, external_uniq_id, zaprite_order_id, zaprite_org_id, account_id,
       idempotency_key, pack_id, amount_cents, amount_micros, currency, checkout_url,
       status, zaprite_status, overpaid, payment_method, payment_tx_ref,
       created_at_ms, expires_at_ms, last_synced_at_ms, paid_at_ms, credited_at_ms, updated_at_ms)
     VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?, 'USD', NULL, 'pending_create', NULL, 0, NULL, NULL, ?, ?, NULL, NULL, NULL, ?)`
  );
  const stmtMarkOrderOpen = db.prepare(
    `UPDATE zaprite_topup_orders
     SET status = 'open',
         zaprite_order_id = ?,
         zaprite_org_id = ?,
         checkout_url = ?,
         zaprite_status = ?,
         last_synced_at_ms = ?,
         updated_at_ms = ?
     WHERE reservation_id = ? AND status = 'pending_create'`
  );
  const stmtMarkOrderFailed = db.prepare(
    `UPDATE zaprite_topup_orders
     SET status = 'failed', checkout_url = NULL, updated_at_ms = ?
     WHERE reservation_id = ? AND status = 'pending_create'`
  );
  const stmtGetByReservationId = db.prepare(
    'SELECT * FROM zaprite_topup_orders WHERE reservation_id = ?'
  );
  const stmtGetByZapriteOrderId = db.prepare(
    'SELECT * FROM zaprite_topup_orders WHERE zaprite_order_id = ?'
  );
  const stmtGetForAccountById = db.prepare(
    `SELECT * FROM zaprite_topup_orders
     WHERE account_id = ? AND (reservation_id = ? OR zaprite_order_id = ?)
     LIMIT 1`
  );
  const stmtUpdateSyncExpired = db.prepare(
    `UPDATE zaprite_topup_orders
     SET status = 'expired', checkout_url = NULL, zaprite_status = ?, last_synced_at_ms = ?, updated_at_ms = ?
     WHERE reservation_id = ? AND credited_at_ms IS NULL AND status NOT IN ('credited', 'failed', 'over_cap_review', 'frozen_review')`
  );
  const stmtUpdateSyncStatus = db.prepare(
    `UPDATE zaprite_topup_orders
     SET status = ?, zaprite_status = ?, last_synced_at_ms = ?, updated_at_ms = ?
     WHERE reservation_id = ? AND credited_at_ms IS NULL AND status NOT IN ('credited', 'failed', 'over_cap_review', 'frozen_review')`
  );
  const stmtUpdateSyncTouch = db.prepare(
    `UPDATE zaprite_topup_orders
     SET zaprite_status = ?, last_synced_at_ms = ?, updated_at_ms = ?
     WHERE reservation_id = ? AND credited_at_ms IS NULL AND status NOT IN ('credited', 'failed', 'over_cap_review', 'frozen_review')`
  );
  const stmtUpdateReviewStatus = db.prepare(
    `UPDATE zaprite_topup_orders
     SET status = ?,
         checkout_url = NULL,
         zaprite_status = ?,
         overpaid = ?,
         payment_method = ?,
         payment_tx_ref = ?,
         paid_at_ms = ?,
         last_synced_at_ms = ?,
         updated_at_ms = ?
     WHERE reservation_id = ? AND credited_at_ms IS NULL AND status NOT IN ('credited', 'failed', 'over_cap_review', 'frozen_review')`
  );
  const stmtMarkCredited = db.prepare(
    `UPDATE zaprite_topup_orders
     SET status = 'credited',
         zaprite_status = ?,
         overpaid = ?,
         payment_method = ?,
         payment_tx_ref = ?,
         paid_at_ms = ?,
         credited_at_ms = ?,
         last_synced_at_ms = ?,
         updated_at_ms = ?
     WHERE reservation_id = ?
       AND credited_at_ms IS NULL
       AND status NOT IN ('credited', 'failed', 'over_cap_review', 'frozen_review')`
  );

  function assertValidAccountId(accountId: string): void {
    if (typeof accountId !== 'string' || !ACCOUNT_ID_RE.test(accountId)) {
      throw new ZapriteBillingError('INVALID_INPUT', 400, 'Invalid account_id');
    }
  }

  function parseCreateOrderInput(body: unknown, rawIdempotencyKey: unknown): {
    packId: string;
    amountCents: number;
    amountMicros: number;
    paymentMethod?: ZapritePaymentMethod;
    includeQuote: boolean;
    idempotencyKey: string | null;
  } {
    if (!isPlainObject(body)) {
      throw new ZapriteBillingError('INVALID_INPUT', 400, 'Request body must be a JSON object');
    }
    if (
      body.amount !== undefined ||
      body.amount_cents !== undefined ||
      body.amount_micros !== undefined
    ) {
      throw new ZapriteBillingError(
        'INVALID_AMOUNT',
        400,
        'Only pack_id or whole-dollar amount_usd is accepted'
      );
    }

    const hasPackId = body.pack_id !== undefined && body.pack_id !== null;
    const hasAmountUsd = body.amount_usd !== undefined && body.amount_usd !== null;
    if (hasPackId === hasAmountUsd) {
      throw new ZapriteBillingError(
        'INVALID_PACK',
        400,
        'Provide exactly one of pack_id or amount_usd'
      );
    }

    let packId: string;
    let amountCents: number;
    let amountMicros: number;

    if (hasPackId) {
      if (!isKnownZapriteCreditPackId(body.pack_id)) {
        throw new ZapriteBillingError('INVALID_PACK', 400, 'Unknown pack_id');
      }
      const pack = ZAPRITE_CREDIT_PACKS[body.pack_id];
      if (pack.priceUsd > maxPackUsd) {
        throw new ZapriteBillingError(
          'INVALID_PACK',
          400,
          `Pack exceeds maximum allowed top-up of $${maxPackUsd}`
        );
      }
      packId = pack.id;
      amountCents = pack.amountCents;
      amountMicros = pack.amountMicros;
    } else {
      const usd = body.amount_usd;
      if (
        typeof usd !== 'number' ||
        !Number.isSafeInteger(usd) ||
        usd < MIN_ZAPRITE_PACK_USD ||
        usd > maxPackUsd
      ) {
        throw new ZapriteBillingError(
          'INVALID_AMOUNT',
          400,
          `amount_usd must be a whole integer between ${MIN_ZAPRITE_PACK_USD} and ${maxPackUsd}`
        );
      }
      packId = `custom_${usd}`;
      amountCents = usd * 100;
      amountMicros = amountCents * 10_000;
    }

    let paymentMethod: ZapritePaymentMethod | undefined;
    if (body.payment_method !== undefined && body.payment_method !== null) {
      if (body.payment_method !== 'lightning' && body.payment_method !== 'bitcoin') {
        throw new ZapriteBillingError(
          'INVALID_PAYMENT_METHOD',
          400,
          'payment_method must be "lightning" or "bitcoin"'
        );
      }
      paymentMethod = body.payment_method;
    }

    let includeQuote = false;
    if (body.include_quote !== undefined) {
      if (typeof body.include_quote !== 'boolean') {
        throw new ZapriteBillingError('INVALID_INPUT', 400, 'include_quote must be a boolean');
      }
      includeQuote = body.include_quote;
    }

    let idempotencyKey: string | null = null;
    if (rawIdempotencyKey !== undefined && rawIdempotencyKey !== null) {
      if (typeof rawIdempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(rawIdempotencyKey)) {
        throw new ZapriteBillingError(
          'INVALID_IDEMPOTENCY_KEY',
          400,
          'Idempotency-Key must be 1..128 visible ASCII characters'
        );
      }
      idempotencyKey = rawIdempotencyKey;
    }

    return { packId, amountCents, amountMicros, paymentMethod, includeQuote, idempotencyKey };
  }

  type ReserveOutcome =
    | { replayed: true; row: ZapriteTopupOrderRow }
    | {
        replayed: false;
        reservationId: string;
        externalUniqId: string;
        expiresAtMs: number;
      };

  const reserveZapriteOrderCapTxn = db.transaction(
    (params: {
      accountId: string;
      packId: string;
      amountCents: number;
      amountMicros: number;
      idempotencyKey: string | null;
      usageTotalMicros: number;
      nowMs: number;
    }): ReserveOutcome => {
      const account = stmtGetAccount.get(params.accountId) as AccountRow | undefined;
      if (!account) {
        throw new ZapriteBillingError('ACCOUNT_NOT_FOUND', 404, 'Account not found');
      }
      if (account.frozen_at_ms !== null) {
        throw new ZapriteBillingError(
          'ACCOUNT_FROZEN',
          403,
          `Account is frozen${account.frozen_reason ? ` (${account.frozen_reason})` : ''}`
        );
      }

      // Expire stale pending_create (-> failed) and open (-> expired) rows first
      stmtFailStalePending.run(params.nowMs, params.accountId, params.nowMs);
      stmtExpireStaleOpen.run(params.nowMs, params.accountId, params.nowMs);

      // Idempotency lookup: check amount_cents mismatch BEFORE pending_create
      if (params.idempotencyKey !== null) {
        const existing = stmtFindByAccountIdem.get(params.accountId, params.idempotencyKey) as
          | ZapriteTopupOrderRow
          | undefined;
        if (existing) {
          if (existing.amount_cents !== params.amountCents) {
            throw new ZapriteBillingError(
              'IDEMPOTENCY_CONFLICT',
              409,
              'Idempotency-Key already used with a different amount'
            );
          }
          if (existing.status === 'pending_create') {
            throw new ZapriteBillingError(
              'IDEMPOTENCY_IN_FLIGHT',
              409,
              'Top-up order creation with this Idempotency-Key is currently in flight'
            );
          }
          return { replayed: true, row: existing };
        }
      }

      // Enforce max open unpaid orders per account
      const openCount = (stmtCountOpenOrders.get(params.accountId) as { cnt: number }).cnt;
      if (openCount >= ZAPRITE_MAX_OPEN_ORDERS_PER_ACCOUNT) {
        throw new ZapriteBillingError(
          'TOO_MANY_OPEN_ORDERS',
          429,
          `Account already has ${ZAPRITE_MAX_OPEN_ORDERS_PER_ACCOUNT} open unpaid Zaprite orders`
        );
      }

      // Unified FinCEN $2,000/day and $2,000 stored-value cap check
      const { completedLoads24hMicros, openLoadsMicros, currentPaidMicros } =
        stripePlans.readCapComponentsInTx(params.accountId, params.nowMs);

      const projectedDaily =
        params.usageTotalMicros + completedLoads24hMicros + openLoadsMicros + params.amountMicros;
      if (projectedDaily > CLOSED_LOOP_DAILY_CAP_MICROS) {
        throw new ZapriteBillingError(
          'DAILY_CLOSED_LOOP_CAP_EXCEEDED',
          409,
          'Requested load would exceed the $2,000 rolling 24-hour closed-loop cap'
        );
      }

      const projectedBalance = currentPaidMicros + openLoadsMicros + params.amountMicros;
      if (projectedBalance > CLOSED_LOOP_MAX_BALANCE_MICROS) {
        throw new ZapriteBillingError(
          'CLOSED_LOOP_BALANCE_CAP_EXCEEDED',
          409,
          'Requested load would exceed the $2,000 closed-loop stored-value balance cap'
        );
      }

      const reservationId = `zptres_${randomBytes(16).toString('hex')}`;
      const externalUniqId = `402zpt_${randomBytes(16).toString('hex')}`;
      const expiresAtMs = params.nowMs + ZAPRITE_ORDER_TTL_MS;

      stmtInsertPendingOrder.run(
        reservationId,
        externalUniqId,
        params.accountId,
        params.idempotencyKey,
        params.packId,
        params.amountCents,
        params.amountMicros,
        params.nowMs,
        expiresAtMs,
        params.nowMs
      );

      return { replayed: false, reservationId, externalUniqId, expiresAtMs };
    }
  );

  async function createTopupOrder(input: {
    accountId: string;
    body: unknown;
    idempotencyKey?: unknown;
    nowMs?: number;
  }): Promise<{
    order: SerializedZapriteOrder;
    replayed: boolean;
    quote?: ZapriteQuote | null;
  }> {
    if (config.zapriteTopupEnabled !== true) {
      throw new ZapriteBillingError('FEATURE_DISABLED', 403, 'Zaprite top-ups are not enabled');
    }
    assertValidAccountId(input.accountId);

    const parsed = parseCreateOrderInput(input.body, input.idempotencyKey);
    const nowMs = input.nowMs ?? currentNowMs();

    // Read SpendCapStore usage strictly OUTSIDE SQLite tx
    const usage = await spendCapStore.getPrincipalUsageMicros(input.accountId, nowMs);

    const reserved = reserveZapriteOrderCapTxn.immediate({
      accountId: input.accountId,
      packId: parsed.packId,
      amountCents: parsed.amountCents,
      amountMicros: parsed.amountMicros,
      idempotencyKey: parsed.idempotencyKey,
      usageTotalMicros: usage.totalMicros,
      nowMs
    });

    if (reserved.replayed) {
      return {
        order: serializeZapriteOrder(reserved.row),
        replayed: true
      };
    }

    const { reservationId, externalUniqId, expiresAtMs } = reserved;
    const isProd = process.env.NODE_ENV === 'production';

    let remoteOrder: ZapriteRemoteOrder;
    try {
      const payload: ZapriteCreateOrderPayload = {
        amount: parsed.amountCents,
        currency: 'USD',
        externalUniqId,
        label: `402index API Credit Top-Up ($${(parsed.amountCents / 100).toFixed(2)})`,
        expiresAt: new Date(expiresAtMs).toISOString(),
        countdownToExpiry: true,
        redirectIfPending: false,
        sendReceiptToCustomer: false,
        allowSavePaymentProfile: false,
        tags: ['402index-topup'],
        metadata: {
          account_id: input.accountId,
          pack_id: parsed.packId,
          reservation_id: reservationId
        },
        ...(config.zapriteCustomCheckoutId
          ? { customCheckoutId: config.zapriteCustomCheckoutId }
          : {}),
        ...(consoleBase
          ? {
              redirectUrl: `${consoleBase}/console?notice=zaprite_return&reservation_id=${reservationId}`
            }
          : {})
      };

      remoteOrder = await client.createOrder(payload);

      const remoteId = asNonEmptyString(remoteOrder?.id);
      const remoteOrgId = asNonEmptyString(remoteOrder?.orgId);
      const remoteCheckoutUrl = asNonEmptyString(remoteOrder?.checkoutUrl);
      const remoteCurrency = asNonEmptyString(remoteOrder?.currency)?.toUpperCase();
      const remoteTotal = remoteOrder?.totalAmount;

      if (
        !remoteId ||
        !remoteOrgId ||
        (config.zapriteOrgId && remoteOrgId !== config.zapriteOrgId) ||
        !remoteCheckoutUrl ||
        !isValidZapriteCheckoutUrl(remoteCheckoutUrl, isProd) ||
        remoteCurrency !== 'USD' ||
        remoteTotal !== parsed.amountCents
      ) {
        throw new ZapriteUpstreamError(
          'ZAPRITE_UPSTREAM_ERROR',
          502,
          'Zaprite returned an invalid order payload'
        );
      }
    } catch (err) {
      stmtMarkOrderFailed.run(currentNowMs(), reservationId);
      if (err instanceof ZapriteBillingError) throw err;
      const e = err as { name?: string; status?: number; message?: string };
      const isTimeout = e?.name === 'TimeoutError' || e?.name === 'AbortError' || e?.status === 504;
      throw new ZapriteUpstreamError(
        isTimeout ? 'ZAPRITE_UPSTREAM_TIMEOUT' : 'ZAPRITE_UPSTREAM_ERROR',
        isTimeout ? 504 : 502,
        sanitizeBackupText(e?.message || String(err), secretEnv)
      );
    }

    const persistNowMs = currentNowMs();
    const zapriteStatus = asNonEmptyString(remoteOrder.status)?.toUpperCase() ?? 'PENDING';
    const updated = stmtMarkOrderOpen.run(
      remoteOrder.id.trim(),
      remoteOrder.orgId.trim(),
      remoteOrder.checkoutUrl!.trim(),
      zapriteStatus,
      persistNowMs,
      persistNowMs,
      reservationId
    );
    if (updated.changes !== 1) {
      const acct = stmtGetAccount.get(input.accountId) as AccountRow | undefined;
      if (acct && acct.frozen_at_ms !== null) {
        throw new ZapriteBillingError('ACCOUNT_FROZEN', 403, 'Account is frozen');
      }
      throw new ZapriteBillingError(
        'ORDER_STATE_CHANGED',
        409,
        'Order state changed before checkout could be finalized'
      );
    }

    const savedRow = stmtGetByReservationId.get(reservationId) as ZapriteTopupOrderRow;
    let quote: ZapriteQuote | null | undefined;

    if ((parsed.paymentMethod !== undefined || parsed.includeQuote) && client.createQuote) {
      try {
        const rawQuote = await client.createQuote({
          orderId: savedRow.zaprite_order_id!,
          checkoutUrl: savedRow.checkout_url!,
          ...(parsed.paymentMethod ? { paymentMethod: parsed.paymentMethod } : {}),
          orderAmountCents: savedRow.amount_cents
        });
        if (rawQuote && asNonEmptyString(rawQuote.payment_url)) {
          quote = {
            method: rawQuote.method,
            payment_url: rawQuote.payment_url,
            btc_amount_sats: rawQuote.btc_amount_sats ?? null,
            order_amount_cents: savedRow.amount_cents,
            order_currency: 'USD'
          };
        } else {
          quote = null;
        }
      } catch {
        quote = null;
      }
    }

    return {
      order: serializeZapriteOrder(savedRow),
      replayed: false,
      ...(quote !== undefined ? { quote } : {})
    };
  }

  function verifyRemoteOrderInvariants(row: ZapriteTopupOrderRow, order: ZapriteRemoteOrder): void {
    const meta = isPlainObject(order.metadata) ? order.metadata : {};
    const remoteCurrency = asNonEmptyString(order.currency)?.toUpperCase();
    const ok =
      asNonEmptyString(order.id) === row.zaprite_order_id &&
      asNonEmptyString(order.orgId) === row.zaprite_org_id &&
      (!config.zapriteOrgId || asNonEmptyString(order.orgId) === config.zapriteOrgId) &&
      asNonEmptyString(order.externalUniqId) === row.external_uniq_id &&
      remoteCurrency === 'USD' &&
      order.totalAmount === row.amount_cents &&
      meta.account_id === row.account_id &&
      meta.reservation_id === row.reservation_id;

    if (!ok) {
      throw new ZapriteOrderMismatchError(
        `Zaprite order ${row.zaprite_order_id} failed authoritative invariant verification`
      );
    }
  }

  const reconcileOrderTxn = db.transaction(
    (params: {
      reservationId: string;
      remoteOrder: ZapriteRemoteOrder;
      usageTotalMicros: number;
      nowMs: number;
    }): { idempotent: boolean; order: ZapriteTopupOrderRow } => {
      const currentRow = stmtGetByReservationId.get(params.reservationId) as
        | ZapriteTopupOrderRow
        | undefined;
      if (!currentRow) {
        throw new ZapriteBillingError('ORDER_NOT_FOUND', 404, 'Order not found');
      }
      if (
        currentRow.credited_at_ms !== null ||
        currentRow.status === 'credited' ||
        currentRow.status === 'failed' ||
        currentRow.status === 'over_cap_review' ||
        currentRow.status === 'frozen_review'
      ) {
        return { idempotent: true, order: currentRow };
      }

      const remoteStatus = asNonEmptyString(params.remoteOrder.status)?.toUpperCase() ?? '';
      const transactions = Array.isArray(params.remoteOrder.transactions)
        ? params.remoteOrder.transactions
        : [];
      const confirmedTx = transactions.find(
        (tx) => isPlainObject(tx) && asNonEmptyString(tx.status)?.toUpperCase() === 'CONFIRMED'
      );

      const paymentMethod =
        asNonEmptyString(
          confirmedTx?.method ?? confirmedTx?.paymentMethod ?? params.remoteOrder.paymentMethod
        ) ?? null;
      const paymentTxRef =
        asNonEmptyString(
          confirmedTx?.id ?? confirmedTx?.txId ?? confirmedTx?.hash ?? confirmedTx?.paymentHash
        ) ?? null;

      if (
        remoteStatus === 'EXPIRED' ||
        remoteStatus === 'CANCELED' ||
        remoteStatus === 'CANCELLED' ||
        remoteStatus === 'VOID'
      ) {
        stmtUpdateSyncExpired.run(remoteStatus, params.nowMs, params.nowMs, currentRow.reservation_id);
        return {
          idempotent: false,
          order: stmtGetByReservationId.get(currentRow.reservation_id) as ZapriteTopupOrderRow
        };
      }

      if (remoteStatus === 'PENDING') {
        if (currentRow.expires_at_ms <= params.nowMs) {
          stmtUpdateSyncExpired.run('PENDING', params.nowMs, params.nowMs, currentRow.reservation_id);
        } else {
          stmtUpdateSyncTouch.run('PENDING', params.nowMs, params.nowMs, currentRow.reservation_id);
        }
        return {
          idempotent: false,
          order: stmtGetByReservationId.get(currentRow.reservation_id) as ZapriteTopupOrderRow
        };
      }

      if (remoteStatus === 'PROCESSING') {
        stmtUpdateSyncStatus.run('processing', 'PROCESSING', params.nowMs, params.nowMs, currentRow.reservation_id);
        return {
          idempotent: false,
          order: stmtGetByReservationId.get(currentRow.reservation_id) as ZapriteTopupOrderRow
        };
      }

      if (remoteStatus === 'UNDERPAID') {
        stmtUpdateSyncStatus.run('underpaid', 'UNDERPAID', params.nowMs, params.nowMs, currentRow.reservation_id);
        return {
          idempotent: false,
          order: stmtGetByReservationId.get(currentRow.reservation_id) as ZapriteTopupOrderRow
        };
      }

      if (remoteStatus === 'PAID' || remoteStatus === 'COMPLETE' || remoteStatus === 'OVERPAID') {
        const paidAtMs =
          typeof params.remoteOrder.paidAt === 'string'
            ? Date.parse(params.remoteOrder.paidAt)
            : Number.NaN;
        if (!Number.isFinite(paidAtMs) || !confirmedTx) {
          // Hold as processing until both valid paidAt and at least one CONFIRMED tx exist
          stmtUpdateSyncStatus.run(
            'processing',
            remoteStatus,
            params.nowMs,
            params.nowMs,
            currentRow.reservation_id
          );
          return {
            idempotent: false,
            order: stmtGetByReservationId.get(currentRow.reservation_id) as ZapriteTopupOrderRow
          };
        }

        const isOverpaid = remoteStatus === 'OVERPAID' ? 1 : 0;

        // Re-check account existence and freeze status
        const acct = stmtGetAccount.get(currentRow.account_id) as AccountRow | undefined;
        if (!acct || acct.frozen_at_ms !== null) {
          stmtUpdateReviewStatus.run(
            'frozen_review',
            remoteStatus,
            isOverpaid,
            paymentMethod,
            paymentTxRef,
            paidAtMs,
            params.nowMs,
            params.nowMs,
            currentRow.reservation_id
          );
          return {
            idempotent: false,
            order: stmtGetByReservationId.get(currentRow.reservation_id) as ZapriteTopupOrderRow
          };
        }

        // Re-check unified caps excluding this reservation from both stale expiry & sum
        const { completedLoads24hMicros, openLoadsMicros, currentPaidMicros } =
          stripePlans.readCapComponentsInTx(
            currentRow.account_id,
            params.nowMs,
            null,
            null,
            currentRow.reservation_id
          );

        const exceedsDaily =
          params.usageTotalMicros +
            completedLoads24hMicros +
            openLoadsMicros +
            currentRow.amount_micros >
          CLOSED_LOOP_DAILY_CAP_MICROS;
        const exceedsBalance =
          currentPaidMicros + openLoadsMicros + currentRow.amount_micros >
          CLOSED_LOOP_MAX_BALANCE_MICROS;

        if (exceedsDaily || exceedsBalance) {
          stmtUpdateReviewStatus.run(
            'over_cap_review',
            remoteStatus,
            isOverpaid,
            paymentMethod,
            paymentTxRef,
            paidAtMs,
            params.nowMs,
            params.nowMs,
            currentRow.reservation_id
          );
          return {
            idempotent: false,
            order: stmtGetByReservationId.get(currentRow.reservation_id) as ZapriteTopupOrderRow
          };
        }

        // Atomically transition to credited and credit strictly row.amount_micros
        const res = stmtMarkCredited.run(
          remoteStatus,
          isOverpaid,
          paymentMethod,
          paymentTxRef,
          paidAtMs,
          params.nowMs,
          params.nowMs,
          params.nowMs,
          currentRow.reservation_id
        );
        if (res.changes !== 1) {
          const latest = stmtGetByReservationId.get(currentRow.reservation_id) as ZapriteTopupOrderRow;
          return { idempotent: true, order: latest };
        }

        billingLedger.creditAccountInTx({
          accountId: currentRow.account_id,
          kind: 'zaprite_topup',
          bucket: 'paid',
          amountMicros: currentRow.amount_micros,
          refId: `zaprite:order:${currentRow.zaprite_order_id}`,
          nowMs: params.nowMs
        });

        return {
          idempotent: false,
          order: stmtGetByReservationId.get(currentRow.reservation_id) as ZapriteTopupOrderRow
        };
      }

      // Unknown / unrecognized remote status: record timestamp without crediting
      stmtUpdateSyncTouch.run(
        remoteStatus || currentRow.zaprite_status,
        params.nowMs,
        params.nowMs,
        currentRow.reservation_id
      );
      return {
        idempotent: false,
        order: stmtGetByReservationId.get(currentRow.reservation_id) as ZapriteTopupOrderRow
      };
    }
  );

  async function syncAndReconcileOrder(
    row: ZapriteTopupOrderRow,
    optsSync: { bypassCooldown: boolean; nowMs?: number }
  ): Promise<{ idempotent: boolean; synced: boolean; order: ZapriteTopupOrderRow }> {
    const nowMs = optsSync.nowMs ?? currentNowMs();

    // Immediately return local row (zero Zaprite calls) for null zaprite_order_id,
    // pending_create, terminal credited/failed/review states, expired >7d on poll, or cooldown.
    if (
      row.zaprite_order_id === null ||
      row.status === 'pending_create' ||
      row.status === 'credited' ||
      row.status === 'failed' ||
      row.status === 'over_cap_review' ||
      row.status === 'frozen_review'
    ) {
      return { idempotent: true, synced: false, order: row };
    }

    if (!optsSync.bypassCooldown) {
      if (row.status === 'expired' && row.created_at_ms <= nowMs - ZAPRITE_EXPIRED_POLL_GRACE_MS) {
        return { idempotent: true, synced: false, order: row };
      }
      if (row.last_synced_at_ms !== null && nowMs - row.last_synced_at_ms < ZAPRITE_POLL_MIN_INTERVAL_MS) {
        return { idempotent: true, synced: false, order: row };
      }
    }

    let remoteOrder: ZapriteRemoteOrder;
    try {
      remoteOrder = await client.getOrder(row.zaprite_order_id);
    } catch (err) {
      if (err instanceof ZapriteBillingError) throw err;
      const e = err as { name?: string; status?: number; message?: string };
      const isTimeout = e?.name === 'TimeoutError' || e?.name === 'AbortError' || e?.status === 504;
      throw new ZapriteUpstreamError(
        isTimeout ? 'ZAPRITE_UPSTREAM_TIMEOUT' : 'ZAPRITE_UPSTREAM_ERROR',
        isTimeout ? 504 : 502,
        sanitizeBackupText(e?.message || String(err), secretEnv)
      );
    }

    verifyRemoteOrderInvariants(row, remoteOrder);

    const usage = await spendCapStore.getPrincipalUsageMicros(row.account_id, nowMs);
    const reconciled = reconcileOrderTxn.immediate({
      reservationId: row.reservation_id,
      remoteOrder,
      usageTotalMicros: usage.totalMicros,
      nowMs
    });

    return {
      idempotent: reconciled.idempotent,
      synced: true,
      order: reconciled.order
    };
  }

  function findOrderByZapriteOrderId(zapriteOrderId: string): ZapriteTopupOrderRow | null {
    const row = stmtGetByZapriteOrderId.get(zapriteOrderId) as ZapriteTopupOrderRow | undefined;
    return row ?? null;
  }

  async function getTopupOrder(input: {
    accountId: string;
    orderId: string;
    bypassCooldown?: boolean;
    nowMs?: number;
  }): Promise<{
    order: SerializedZapriteOrder;
    balance: ReturnType<typeof serializeBalance>;
  } | null> {
    assertValidAccountId(input.accountId);
    const cleanId = typeof input.orderId === 'string' ? input.orderId.trim() : '';
    if (!cleanId || cleanId.length > 128) return null;

    const row = stmtGetForAccountById.get(input.accountId, cleanId, cleanId) as
      | ZapriteTopupOrderRow
      | undefined;
    if (!row) return null;

    const nowMs = input.nowMs ?? currentNowMs();
    const synced = await syncAndReconcileOrder(row, {
      bypassCooldown: Boolean(input.bypassCooldown),
      nowMs
    });

    const bal = billingLedger.getBalance(input.accountId, { nowMs });
    return {
      order: serializeZapriteOrder(synced.order),
      balance: serializeBalance(bal, input.accountId)
    };
  }

  return {
    createTopupOrder,
    getTopupOrder,
    findOrderByZapriteOrderId,
    syncAndReconcileOrder
  };
}

export type ZapriteService = ReturnType<typeof createZapriteService>;
