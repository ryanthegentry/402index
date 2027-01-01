import { randomBytes } from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import type { Database } from 'better-sqlite3';
import { getAddress as checksumAddress, isAddress, recoverTypedDataAddress } from 'viem';
import type { RouterConfig } from '../config.js';
import type { SpendCapStore } from '../spend-caps.js';
import type { BillingLedger } from '../billing/ledger.js';
import {
  CLOSED_LOOP_DAILY_CAP_MICROS,
  CLOSED_LOOP_MAX_BALANCE_MICROS,
  STRIPE_CREDIT_PACKS,
  isKnownCreditPackId,
  type CreditPackSpec,
  type StripePlansService
} from '../billing/stripe-plans.js';
import { AccountsError, type AccountsService } from '../accounts.js';
import { resolveToken } from '../auth.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../backup.js';
import {
  BASE_USDC_ADDRESS,
  BASE_X402_NETWORK,
  normalizeX402Network
} from '../challenge-x402.js';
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

export const X402_TOPUP_RESERVATION_TTL_MS = 60_000;
export const X402_MAX_PAYMENT_SIGNATURE_BYTES = 16 * 1024;
export const X402_FACILITATOR_TIMEOUT_MS = 10_000;
export const X402_FACILITATOR_MAX_RESPONSE_BYTES = 64 * 1024;
export const X402_CHALLENGE_MAX_TIMEOUT_SECONDS = 300;

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const ACCOUNT_ID_RE = /^acct_[0-9a-f]{32}$/;
const EVM_ADDRESS_HEX_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_SIG_65_RE = /^0x[0-9a-fA-F]{130}$/;
const HEX_BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const NON_NEGATIVE_INT_RE = /^[0-9]+$/;
const BASE_CHAIN_ID = 8453;
const MAX_VALID_AFTER_SKEW_SEC = 60n;

export interface X402TopupBootSafetyInput {
  x402TopupEnabled: boolean;
  x402TopupPayTo: string;
  x402FacilitatorUrl: string;
  fintechCounselSignedOff: boolean;
}

export function assertX402TopupBootSafety(
  config: X402TopupBootSafetyInput,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (config.x402TopupEnabled !== true) {
    return;
  }

  const isProd = env.NODE_ENV === 'production';
  if (isProd && config.fintechCounselSignedOff !== true) {
    throw new Error(
      'Refusing to boot with X402_TOPUP_ENABLED=true in production without FINTECH_COUNSEL_SIGNED_OFF=true'
    );
  }

  const payToTrimmed = typeof config.x402TopupPayTo === 'string' ? config.x402TopupPayTo.trim() : '';
  if (!EVM_ADDRESS_HEX_RE.test(payToTrimmed) || !isAddress(payToTrimmed, { strict: false })) {
    throw new Error('X402_TOPUP_PAY_TO must be a valid non-zero EVM address when X402_TOPUP_ENABLED=true');
  }
  const checkedPayTo = checksumAddress(payToTrimmed);
  if (checkedPayTo.toLowerCase() === ZERO_ADDRESS) {
    throw new Error('X402_TOPUP_PAY_TO must not be the zero address when X402_TOPUP_ENABLED=true');
  }

  const rawUrl =
    typeof config.x402FacilitatorUrl === 'string'
      ? config.x402FacilitatorUrl.trim().replace(/\/+$/, '')
      : '';
  if (!rawUrl) {
    throw new Error('X402_FACILITATOR_URL is required when X402_TOPUP_ENABLED=true');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('X402_FACILITATOR_URL must be a valid URL');
  }
  if (parsed.username || parsed.password) {
    throw new Error('X402_FACILITATOR_URL must not contain userinfo');
  }
  if (isProd) {
    try {
      validateBaseUrl(rawUrl);
    } catch (err) {
      throw new Error(`X402_FACILITATOR_URL invalid for production: ${(err as Error).message}`);
    }
  } else if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.hostname.length === 0
  ) {
    throw new Error('X402_FACILITATOR_URL must use http: or https: with a non-empty hostname');
  }
}

export interface X402PaymentRequirements {
  scheme: 'exact';
  network: typeof BASE_X402_NETWORK;
  asset: typeof BASE_USDC_ADDRESS;
  amount: string;
  payTo: `0x${string}`;
  maxTimeoutSeconds: number;
  extra: {
    name: 'USD Coin';
    version: '2';
  };
}

export interface X402FacilitatorSettleParams {
  x402Version: 2;
  paymentPayload: Record<string, unknown>;
  paymentRequirements: X402PaymentRequirements;
}

export interface X402FacilitatorSettleResult {
  success: boolean;
  transaction?: string;
  network?: string;
  payer?: string;
  errorReason?: string;
  error?: string;
}

export interface X402FacilitatorClient {
  settle(params: X402FacilitatorSettleParams): Promise<X402FacilitatorSettleResult>;
}

export interface X402TopupRateLimitConfig {
  maxRequests: number;
  windowMs: number;
  maxBuckets?: number;
}

export interface X402TopupRouterDeps {
  db: Database;
  config: RouterConfig;
  billingLedger: BillingLedger;
  spendCapStore: SpendCapStore;
  stripePlans: StripePlansService;
  accountsService: AccountsService;
  facilitator?: X402FacilitatorClient;
  fetchImpl?: typeof fetch;
  resolveDns?: ResolveDnsFn;
  rateLimit?: X402TopupRateLimitConfig;
  nowMs?: () => number;
}

class FacilitatorHttpError extends Error {
  readonly status: 502 | 504;
  readonly code: 'FACILITATOR_ERROR' | 'FACILITATOR_TIMEOUT';

  constructor(code: 'FACILITATOR_ERROR' | 'FACILITATOR_TIMEOUT', status: 502 | 504, message: string) {
    super(message);
    this.name = 'FacilitatorHttpError';
    this.code = code;
    this.status = status;
  }
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function parseValidEvmAddress(raw: unknown, { disallowZero = false } = {}): `0x${string}` | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!EVM_ADDRESS_HEX_RE.test(trimmed) || !isAddress(trimmed, { strict: false })) return null;
  const checked = checksumAddress(trimmed);
  if (disallowZero && checked.toLowerCase() === ZERO_ADDRESS) return null;
  return checked;
}

function isPrivateOrLoopbackIp(rawIp: string | undefined): boolean {
  if (!rawIp || typeof rawIp !== 'string') return false;
  const trimmed = rawIp.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed === '::1') return true;
  if (/^f[cd][0-9a-f]{0,2}:/i.test(trimmed)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(trimmed)) return true;
  const ipv4 = trimmed.startsWith('::ffff:') ? trimmed.slice('::ffff:'.length) : trimmed;
  if (/^127\./.test(ipv4)) return true;
  if (/^10\./.test(ipv4)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ipv4)) return true;
  if (/^192\.168\./.test(ipv4)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ipv4)) return true;
  return false;
}

function extractClientIp(req: Request): string {
  const remoteAddr = req.socket?.remoteAddress || 'unknown';
  if (isPrivateOrLoopbackIp(remoteAddr)) {
    const xff = req.headers['x-forwarded-for'];
    const raw = Array.isArray(xff) ? xff.join(',') : typeof xff === 'string' ? xff : '';
    if (raw.trim().length > 0) {
      const parts = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length > 0) {
        return parts[parts.length - 1].toLowerCase().slice(0, 128);
      }
    }
  }
  return remoteAddr.toLowerCase().slice(0, 128);
}

function decodeBase64JsonObject(rawHeader: string): Record<string, unknown> | null {
  if (Buffer.byteLength(rawHeader, 'utf8') > X402_MAX_PAYMENT_SIGNATURE_BYTES) {
    return null;
  }
  const cleaned = rawHeader.trim().replace(/\s+/g, '');
  if (!cleaned) return null;
  const normalized = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 === 1) {
    return null;
  }
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  try {
    const decodedStr = Buffer.from(padded, 'base64').toString('utf8');
    if (Buffer.byteLength(decodedStr, 'utf8') > X402_MAX_PAYMENT_SIGNATURE_BYTES) {
      return null;
    }
    const parsed: unknown = JSON.parse(decodedStr);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface ValidatedX402PaymentPayload {
  payerFrom: `0x${string}`;
  nonce: `0x${string}`;
  validAfter: bigint;
  validBefore: bigint;
  signature: `0x${string}`;
}

function validatePaymentPayload(
  paymentPayload: Record<string, unknown>,
  pack: Readonly<CreditPackSpec>,
  checksumPayTo: `0x${string}`,
  nowMs: number
): ValidatedX402PaymentPayload | null {
  if (paymentPayload.x402Version !== 2) return null;

  const expectedAmount = String(pack.amountMicros);

  const accepted = paymentPayload.accepted;
  if (!isPlainObject(accepted)) return null;
  if (accepted.scheme !== 'exact') return null;
  if (normalizeX402Network(typeof accepted.network === 'string' ? accepted.network : undefined) !== BASE_X402_NETWORK) {
    return null;
  }
  const acceptedAsset = parseValidEvmAddress(accepted.asset);
  if (!acceptedAsset || acceptedAsset !== BASE_USDC_ADDRESS) return null;
  const acceptedPayTo = parseValidEvmAddress(accepted.payTo, { disallowZero: true });
  if (!acceptedPayTo || acceptedPayTo !== checksumPayTo) return null;
  if (
    typeof accepted.amount !== 'string' ||
    !NON_NEGATIVE_INT_RE.test(accepted.amount.trim()) ||
    accepted.amount.trim() !== expectedAmount
  ) {
    return null;
  }

  const payload = paymentPayload.payload;
  if (!isPlainObject(payload)) return null;
  if (typeof payload.signature !== 'string' || !HEX_SIG_65_RE.test(payload.signature.trim())) {
    return null;
  }
  const signature = payload.signature.trim() as `0x${string}`;

  const authorization = payload.authorization;
  if (!isPlainObject(authorization)) return null;

  const from = parseValidEvmAddress(authorization.from, { disallowZero: true });
  if (!from) return null;
  const to = parseValidEvmAddress(authorization.to, { disallowZero: true });
  if (!to || to !== checksumPayTo) return null;

  if (
    typeof authorization.value !== 'string' ||
    !NON_NEGATIVE_INT_RE.test(authorization.value.trim()) ||
    authorization.value.trim() !== expectedAmount
  ) {
    return null;
  }
  if (
    typeof authorization.validAfter !== 'string' ||
    !NON_NEGATIVE_INT_RE.test(authorization.validAfter.trim())
  ) {
    return null;
  }
  if (
    typeof authorization.validBefore !== 'string' ||
    !NON_NEGATIVE_INT_RE.test(authorization.validBefore.trim())
  ) {
    return null;
  }
  const nowSec = BigInt(Math.floor(nowMs / 1000));
  const validAfter = BigInt(authorization.validAfter.trim());
  const validBefore = BigInt(authorization.validBefore.trim());
  if (validAfter > nowSec + MAX_VALID_AFTER_SKEW_SEC) {
    return null;
  }
  if (validBefore <= nowSec || validBefore > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  if (typeof authorization.nonce !== 'string' || !HEX_BYTES32_RE.test(authorization.nonce.trim())) {
    return null;
  }

  return {
    payerFrom: from,
    nonce: authorization.nonce.trim().toLowerCase() as `0x${string}`,
    validAfter,
    validBefore,
    signature
  };
}

async function cancelBodyQuietly(res: globalThis.Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // ignore cleanup errors
  }
}

async function readNonProdResponseWithCap(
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
      throw new FacilitatorHttpError(
        'FACILITATOR_ERROR',
        502,
        `Facilitator response exceeds ${maxBytes} bytes`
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
            ? new FacilitatorHttpError('FACILITATOR_TIMEOUT', 504, 'Facilitator request timed out')
            : new FacilitatorHttpError('FACILITATOR_ERROR', 502, 'Facilitator request aborted');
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
          throw new FacilitatorHttpError(
            'FACILITATOR_ERROR',
            502,
            `Facilitator response exceeds ${maxBytes} bytes`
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
    throw new FacilitatorHttpError(
      'FACILITATOR_ERROR',
      502,
      `Facilitator response exceeds ${maxBytes} bytes`
    );
  }
  return text;
}

function createHttpX402Facilitator(opts: {
  baseUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  resolveDns?: ResolveDnsFn;
}): X402FacilitatorClient {
  const cleanBase = opts.baseUrl.trim().replace(/\/+$/, '');
  const settleUrl = `${cleanBase}/settle`;
  const fetchImpl = opts.fetchImpl ?? fetch;

  return {
    async settle(params: X402FacilitatorSettleParams): Promise<X402FacilitatorSettleResult> {
      const rawHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json'
      };
      if (opts.apiKey.length > 0) {
        rawHeaders.Authorization = `Bearer ${opts.apiKey}`;
      }
      const headers = buildAnonymizedUpstreamHeaders({
        routerHeaders: rawHeaders,
        userAgent: UNIFORM_ROUTER_USER_AGENT
      });
      const bodyStr = JSON.stringify(params);

      let status: number;
      let ok: boolean;
      let bodyText: string;

      if (process.env.NODE_ENV === 'production') {
        try {
          const res = await safeFetch(settleUrl, {
            baseUrl: cleanBase,
            method: 'POST',
            headers,
            body: bodyStr,
            timeoutMs: X402_FACILITATOR_TIMEOUT_MS,
            maxBytes: X402_FACILITATOR_MAX_RESPONSE_BYTES,
            maxRedirects: 0,
            fetchImpl,
            resolveDns: opts.resolveDns
          });
          status = res.status;
          ok = res.ok;
          bodyText = res.bodyText;
        } catch (err) {
          if (err instanceof VendorError && err.code === 'UPSTREAM_TIMEOUT') {
            throw new FacilitatorHttpError('FACILITATOR_TIMEOUT', 504, err.message);
          }
          const e = err as { name?: string; message?: string };
          if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
            throw new FacilitatorHttpError('FACILITATOR_TIMEOUT', 504, 'Facilitator request timed out');
          }
          throw new FacilitatorHttpError(
            'FACILITATOR_ERROR',
            502,
            e?.message || 'Facilitator request failed'
          );
        }
      } else {
        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, X402_FACILITATOR_TIMEOUT_MS);
        timer.unref?.();

        let res: globalThis.Response | null = null;
        try {
          res = await fetchImpl(settleUrl, {
            method: 'POST',
            headers,
            body: bodyStr,
            redirect: 'manual',
            signal: controller.signal
          });
          if (res.status >= 300 && res.status < 400) {
            await cancelBodyQuietly(res);
            throw new FacilitatorHttpError('FACILITATOR_ERROR', 502, 'Facilitator redirect blocked');
          }
          status = res.status;
          ok = res.ok;
          bodyText = await readNonProdResponseWithCap(
            res,
            X402_FACILITATOR_MAX_RESPONSE_BYTES,
            controller,
            () => timedOut
          );
        } catch (err) {
          if (res) {
            await cancelBodyQuietly(res);
          }
          if (err instanceof FacilitatorHttpError) throw err;
          const e = err as { name?: string; message?: string };
          if (timedOut || e?.name === 'TimeoutError' || e?.name === 'AbortError') {
            throw new FacilitatorHttpError('FACILITATOR_TIMEOUT', 504, 'Facilitator request timed out');
          }
          throw new FacilitatorHttpError(
            'FACILITATOR_ERROR',
            502,
            e?.message || 'Facilitator request failed'
          );
        } finally {
          clearTimeout(timer);
        }
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        throw new FacilitatorHttpError(
          'FACILITATOR_ERROR',
          502,
          `Facilitator returned non-JSON response (HTTP ${status})`
        );
      }

      if (!isPlainObject(parsed)) {
        throw new FacilitatorHttpError(
          'FACILITATOR_ERROR',
          502,
          `Facilitator returned unexpected payload (HTTP ${status})`
        );
      }

      if (parsed.success === false) {
        return {
          success: false,
          errorReason:
            typeof parsed.errorReason === 'string'
              ? parsed.errorReason
              : typeof parsed.error === 'string'
                ? parsed.error
                : undefined
        };
      }

      if (!ok) {
        throw new FacilitatorHttpError(
          'FACILITATOR_ERROR',
          502,
          `Facilitator returned HTTP ${status}`
        );
      }

      return {
        success: parsed.success === true,
        transaction: typeof parsed.transaction === 'string' ? parsed.transaction : undefined,
        network: typeof parsed.network === 'string' ? parsed.network : undefined,
        payer: typeof parsed.payer === 'string' ? parsed.payer : undefined,
        errorReason:
          typeof parsed.errorReason === 'string'
            ? parsed.errorReason
            : typeof parsed.error === 'string'
              ? parsed.error
              : undefined
      };
    }
  };
}

interface KeyedFixedWindowLimiter {
  check(key: string, nowMs: number): { allowed: true } | { allowed: false; retryAfterSec: number };
}

function createKeyedFixedWindowLimiter(opts: X402TopupRateLimitConfig): KeyedFixedWindowLimiter {
  const maxRequests = opts.maxRequests;
  const windowMs = opts.windowMs;
  const maxBuckets = opts.maxBuckets ?? 10_000;
  const buckets = new Map<string, { count: number; resetAt: number }>();

  return {
    check(key: string, nowMs: number) {
      let bucket = buckets.get(key);
      if (!bucket || nowMs >= bucket.resetAt) {
        if (!bucket && buckets.size >= maxBuckets) {
          for (const [k, b] of buckets) {
            if (nowMs >= b.resetAt) buckets.delete(k);
          }
          if (buckets.size >= maxBuckets) {
            const oldest = buckets.keys().next().value;
            if (oldest !== undefined) buckets.delete(oldest);
          }
        }
        bucket = { count: 1, resetAt: nowMs + windowMs };
        buckets.set(key, bucket);
        return { allowed: true };
      }
      if (bucket.count >= maxRequests) {
        const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000));
        return { allowed: false, retryAfterSec };
      }
      bucket.count += 1;
      return { allowed: true };
    }
  };
}

interface AccountRow {
  account_id: string;
  frozen_at_ms: number | null;
  frozen_reason: string | null;
}

export function createX402TopupRouter(deps: X402TopupRouterDeps): Router {
  const {
    db,
    config,
    billingLedger,
    spendCapStore,
    stripePlans,
    accountsService
  } = deps;
  const currentNowMs = () => (deps.nowMs ? deps.nowMs() : Date.now());
  const secretEnv = secretEnvFromConfig(config);

  const rateLimitCfg: X402TopupRateLimitConfig = {
    maxRequests: deps.rateLimit?.maxRequests ?? 30,
    windowMs: deps.rateLimit?.windowMs ?? 60_000,
    maxBuckets: deps.rateLimit?.maxBuckets ?? 10_000
  };
  const ipRateLimiter = createKeyedFixedWindowLimiter(rateLimitCfg);
  const accountRateLimiter = createKeyedFixedWindowLimiter(rateLimitCfg);

  const facilitatorClient: X402FacilitatorClient | null =
    deps.facilitator ??
    (config.x402TopupEnabled && config.x402FacilitatorUrl
      ? createHttpX402Facilitator({
          baseUrl: config.x402FacilitatorUrl,
          apiKey: config.x402FacilitatorApiKey,
          fetchImpl: deps.fetchImpl,
          resolveDns: deps.resolveDns
        })
      : null);

  const stmtGetAccount = db.prepare(
    'SELECT account_id, frozen_at_ms, frozen_reason FROM accounts WHERE account_id = ?'
  );
  const stmtInsertReservation = db.prepare(
    `INSERT INTO x402_topup_reservations
      (reservation_id, account_id, pack_id, amount_micros, status, created_at_ms, expires_at_ms, completed_at_ms)
     VALUES (?, ?, ?, ?, 'pending', ?, ?, NULL)`
  );
  const stmtReleaseReservation = db.prepare(
    `UPDATE x402_topup_reservations
     SET status = 'released', completed_at_ms = ?
     WHERE reservation_id = ? AND status = 'pending'`
  );
  const stmtCompleteReservation = db.prepare(
    `UPDATE x402_topup_reservations
     SET status = 'completed', completed_at_ms = ?
     WHERE reservation_id = ? AND status IN ('pending', 'expired')`
  );
  const stmtCompletePendingReservation = db.prepare(
    `UPDATE x402_topup_reservations
     SET status = 'completed', completed_at_ms = ?
     WHERE reservation_id = ? AND status = 'pending'`
  );
  const stmtFindTopupTx = db.prepare(
    'SELECT tx_hash, status FROM x402_topup_txs WHERE tx_hash = ?'
  );
  const stmtInsertTopupTx = db.prepare(
    `INSERT INTO x402_topup_txs
      (tx_hash, account_id, pack_id, amount_micros, network, asset, pay_to, payer, status, created_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const stmtFindActiveSettlementByNonce = db.prepare(
    `SELECT settlement_id, status
     FROM x402_topup_settlements
     WHERE payer = ? AND nonce = ? AND status IN ('pending_settlement', 'settled', 'uncertain')
     LIMIT 1`
  );
  const stmtInsertSettlement = db.prepare(
    `INSERT INTO x402_topup_settlements
      (settlement_id, reservation_id, account_id, pack_id, amount_micros, payer, nonce, valid_before_sec,
       status, tx_hash, error_detail, created_at_ms, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending_settlement', NULL, NULL, ?, ?)`
  );
  const stmtMarkSettlementFailed = db.prepare(
    `UPDATE x402_topup_settlements
     SET status = 'failed', error_detail = ?, updated_at_ms = ?
     WHERE settlement_id = ? AND status = 'pending_settlement'`
  );
  const stmtMarkSettlementUncertain = db.prepare(
    `UPDATE x402_topup_settlements
     SET status = 'uncertain', error_detail = ?, updated_at_ms = ?
     WHERE settlement_id = ? AND status = 'pending_settlement'`
  );
  const stmtMarkSettlementSettled = db.prepare(
    `UPDATE x402_topup_settlements
     SET status = 'settled', tx_hash = ?, error_detail = NULL, updated_at_ms = ?
     WHERE settlement_id = ? AND status = 'pending_settlement'`
  );

  type PrecheckResult =
    | { ok: true }
    | { ok: false; status: 401 | 403 | 409; error: string };

  const precheckChallengeCapsTxn = db.transaction(
    (params: {
      accountId: string;
      requestedMicros: number;
      usageTotalMicros: number;
      nowMs: number;
    }): PrecheckResult => {
      const account = stmtGetAccount.get(params.accountId) as AccountRow | undefined;
      if (!account) {
        return { ok: false, status: 401, error: 'UNAUTHORIZED' };
      }
      if (account.frozen_at_ms !== null) {
        return { ok: false, status: 403, error: 'ACCOUNT_FROZEN' };
      }

      const { completedLoads24hMicros, openLoadsMicros, currentPaidMicros } =
        stripePlans.readCapComponentsInTx(params.accountId, params.nowMs);

      const projectedDaily =
        params.usageTotalMicros + completedLoads24hMicros + openLoadsMicros + params.requestedMicros;
      if (projectedDaily > CLOSED_LOOP_DAILY_CAP_MICROS) {
        return { ok: false, status: 409, error: 'DAILY_CLOSED_LOOP_CAP_EXCEEDED' };
      }

      const projectedBalance = currentPaidMicros + openLoadsMicros + params.requestedMicros;
      if (projectedBalance > CLOSED_LOOP_MAX_BALANCE_MICROS) {
        return { ok: false, status: 409, error: 'CLOSED_LOOP_BALANCE_CAP_EXCEEDED' };
      }

      return { ok: true };
    }
  );

  type ReserveResult =
    | { ok: true; reservationId: string; settlementId: string }
    | { ok: false; status: 401 | 403 | 409; error: string };

  const reserveTopupCapTxn = db.transaction(
    (params: {
      accountId: string;
      packId: CreditPackSpec['id'];
      requestedMicros: number;
      payerLower: string;
      nonceLower: string;
      validBeforeSec: number;
      usageTotalMicros: number;
      nowMs: number;
    }): ReserveResult => {
      const account = stmtGetAccount.get(params.accountId) as AccountRow | undefined;
      if (!account) {
        return { ok: false, status: 401, error: 'UNAUTHORIZED' };
      }
      if (account.frozen_at_ms !== null) {
        return { ok: false, status: 403, error: 'ACCOUNT_FROZEN' };
      }

      const activeNonce = stmtFindActiveSettlementByNonce.get(
        params.payerLower,
        params.nonceLower
      ) as { settlement_id: string; status: string } | undefined;
      if (activeNonce) {
        return { ok: false, status: 409, error: 'PAYMENT_NONCE_ALREADY_USED' };
      }

      const { completedLoads24hMicros, openLoadsMicros, currentPaidMicros } =
        stripePlans.readCapComponentsInTx(params.accountId, params.nowMs);

      const projectedDaily =
        params.usageTotalMicros + completedLoads24hMicros + openLoadsMicros + params.requestedMicros;
      if (projectedDaily > CLOSED_LOOP_DAILY_CAP_MICROS) {
        return { ok: false, status: 409, error: 'DAILY_CLOSED_LOOP_CAP_EXCEEDED' };
      }

      const projectedBalance = currentPaidMicros + openLoadsMicros + params.requestedMicros;
      if (projectedBalance > CLOSED_LOOP_MAX_BALANCE_MICROS) {
        return { ok: false, status: 409, error: 'CLOSED_LOOP_BALANCE_CAP_EXCEEDED' };
      }

      const reservationId = `x402res_${randomBytes(16).toString('hex')}`;
      const settlementId = `x402set_${randomBytes(16).toString('hex')}`;
      const expiresAtMs = params.nowMs + X402_TOPUP_RESERVATION_TTL_MS;
      stmtInsertReservation.run(
        reservationId,
        params.accountId,
        params.packId,
        params.requestedMicros,
        params.nowMs,
        expiresAtMs
      );
      stmtInsertSettlement.run(
        settlementId,
        reservationId,
        params.accountId,
        params.packId,
        params.requestedMicros,
        params.payerLower,
        params.nonceLower,
        params.validBeforeSec,
        params.nowMs,
        params.nowMs
      );
      return { ok: true, reservationId, settlementId };
    }
  );

  const markSettlementFailedAndReleaseTxn = db.transaction(
    (settlementId: string, reservationId: string, detail: string, nowMs: number) => {
      stmtMarkSettlementFailed.run(detail, nowMs, settlementId);
      stmtReleaseReservation.run(nowMs, reservationId);
    }
  );

  const markSettlementUncertainAndReleaseTxn = db.transaction(
    (settlementId: string, reservationId: string, detail: string, nowMs: number) => {
      stmtMarkSettlementUncertain.run(detail, nowMs, settlementId);
      stmtReleaseReservation.run(nowMs, reservationId);
    }
  );

  type FinalizeResult =
    | { outcome: 'duplicate' }
    | { outcome: 'frozen_review' }
    | {
        outcome: 'over_cap_review';
        errorCode: 'DAILY_CLOSED_LOOP_CAP_EXCEEDED' | 'CLOSED_LOOP_BALANCE_CAP_EXCEEDED';
      }
    | {
        outcome: 'credited';
        balance: {
          accountId: string;
          paidMicros: number;
          betaPaidMicros: number;
          trialPaidMicros: number;
          trialZeroCogsMicros: number;
          totalMicros: number;
        };
      };

  const finalizeTopupTxn = db.transaction(
    (params: {
      settlementId: string;
      reservationId: string;
      accountId: string;
      pack: Readonly<CreditPackSpec>;
      normalizedTxHash: string;
      payTo: `0x${string}`;
      payer: `0x${string}`;
      usageTotalMicros: number;
      nowMs: number;
    }): FinalizeResult => {
      // 1. Replay check (same-account or cross-account, always canonical lowercase)
      const existingTx = stmtFindTopupTx.get(params.normalizedTxHash) as
        | { tx_hash: string; status: string }
        | undefined;
      if (existingTx) {
        stmtMarkSettlementFailed.run('TX_ALREADY_CREDITED', params.nowMs, params.settlementId);
        stmtReleaseReservation.run(params.nowMs, params.reservationId);
        return { outcome: 'duplicate' };
      }

      // 2. Re-check account existence & freeze state
      const account = stmtGetAccount.get(params.accountId) as AccountRow | undefined;
      if (!account || account.frozen_at_ms !== null) {
        stmtInsertTopupTx.run(
          params.normalizedTxHash,
          params.accountId,
          params.pack.id,
          params.pack.amountMicros,
          BASE_X402_NETWORK,
          BASE_USDC_ADDRESS,
          params.payTo,
          params.payer,
          'frozen_review',
          params.nowMs
        );
        stmtMarkSettlementSettled.run(params.normalizedTxHash, params.nowMs, params.settlementId);
        stmtCompletePendingReservation.run(params.nowMs, params.reservationId);
        return { outcome: 'frozen_review' };
      }

      // 3. Re-validate both $2,000 closed-loop caps excluding our own reservation
      const { completedLoads24hMicros, openLoadsMicros, currentPaidMicros } =
        stripePlans.readCapComponentsInTx(params.accountId, params.nowMs, null, params.reservationId);

      const exceedsDaily =
        params.usageTotalMicros +
          completedLoads24hMicros +
          openLoadsMicros +
          params.pack.amountMicros >
        CLOSED_LOOP_DAILY_CAP_MICROS;
      const exceedsBalance =
        currentPaidMicros + openLoadsMicros + params.pack.amountMicros >
        CLOSED_LOOP_MAX_BALANCE_MICROS;

      if (exceedsDaily || exceedsBalance) {
        stmtInsertTopupTx.run(
          params.normalizedTxHash,
          params.accountId,
          params.pack.id,
          params.pack.amountMicros,
          BASE_X402_NETWORK,
          BASE_USDC_ADDRESS,
          params.payTo,
          params.payer,
          'over_cap_review',
          params.nowMs
        );
        stmtMarkSettlementSettled.run(params.normalizedTxHash, params.nowMs, params.settlementId);
        stmtCompleteReservation.run(params.nowMs, params.reservationId);
        return {
          outcome: 'over_cap_review',
          errorCode: exceedsDaily
            ? 'DAILY_CLOSED_LOOP_CAP_EXCEEDED'
            : 'CLOSED_LOOP_BALANCE_CAP_EXCEEDED'
        };
      }

      // 4. Atomically record tx_hash + credit billing ledger + settle settlement row + complete reservation
      stmtInsertTopupTx.run(
        params.normalizedTxHash,
        params.accountId,
        params.pack.id,
        params.pack.amountMicros,
        BASE_X402_NETWORK,
        BASE_USDC_ADDRESS,
        params.payTo,
        params.payer,
        'credited',
        params.nowMs
      );
      const credit = billingLedger.creditAccountInTx({
        accountId: params.accountId,
        kind: 'x402_topup',
        bucket: 'paid',
        amountMicros: params.pack.amountMicros,
        refId: `x402:topup:${params.normalizedTxHash}`,
        nowMs: params.nowMs
      });
      stmtMarkSettlementSettled.run(params.normalizedTxHash, params.nowMs, params.settlementId);
      stmtCompleteReservation.run(params.nowMs, params.reservationId);
      return {
        outcome: 'credited',
        balance: credit.balance
      };
    }
  );

  const router = express.Router();

  router.post('/v1/billing/topup/x402', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');

    // Step 1: Feature Flag short-circuit before auth, rate limiting, DB reads, or validation
    if (config.x402TopupEnabled !== true) {
      res.status(403).json({ ok: false, error: 'FEATURE_DISABLED' });
      return;
    }

    const nowMs = currentNowMs();

    // Step 2: Per-IP bounded fixed-window rate limit before auth
    const clientIp = extractClientIp(req);
    const ipLimit = ipRateLimiter.check(clientIp, nowMs);
    if (!ipLimit.allowed) {
      res.setHeader('Retry-After', String(ipLimit.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return;
    }

    // Step 3: Strict Bearer authentication (never cookies, never 402r_*, never 402a_*, regardless of ROUTER_AUTH_MODE)
    const authHeader = req.headers.authorization;
    const bearerMatch =
      typeof authHeader === 'string' ? /^Bearer\s+(.+)$/i.exec(authHeader.trim()) : null;
    const rawToken = bearerMatch ? bearerMatch[1].trim() : '';
    if (!rawToken || rawToken.startsWith('402r_') || rawToken.startsWith('402a_')) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
      return;
    }

    let accountId: string;
    let vkId: string | null = null;

    if (rawToken.includes('.')) {
      let resolved = null;
      try {
        resolved = resolveToken(db, `Bearer ${rawToken}`, {
          nowMs,
          encryptionKeyHex: config.stateKeyHex
        });
      } catch {
        resolved = null;
      }
      if (!resolved || resolved.authKind !== 'vk_macaroon' || !ACCOUNT_ID_RE.test(resolved.principal)) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
        return;
      }
      const account = stmtGetAccount.get(resolved.principal) as AccountRow | undefined;
      if (!account) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
        return;
      }
      if (account.frozen_at_ms !== null) {
        res.status(403).json({ ok: false, error: 'ACCOUNT_FROZEN' });
        return;
      }
      accountId = account.account_id;
      vkId = resolved.vkId;
    } else {
      try {
        const resolved = accountsService.resolveSession(rawToken);
        accountId = resolved.account.account_id;
      } catch (err) {
        if (err instanceof AccountsError && err.code === 'ACCOUNT_FROZEN') {
          res.status(403).json({ ok: false, error: 'ACCOUNT_FROZEN' });
          return;
        }
        res.setHeader('WWW-Authenticate', 'Bearer');
        res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
        return;
      }
    }

    // Per-account bounded fixed-window rate limit after auth
    const acctLimit = accountRateLimiter.check(accountId, nowMs);
    if (!acctLimit.allowed) {
      res.setHeader('Retry-After', String(acctLimit.retryAfterSec));
      res.status(429).json({ ok: false, error: 'RATE_LIMITED' });
      return;
    }

    // Kill switch check (principal & optional vk)
    try {
      const killStatus = await spendCapStore.isKilled({ principal: accountId, vkId });
      if (killStatus.killed) {
        res.status(403).json({ ok: false, error: 'ACCOUNT_KILLED' });
        return;
      }
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: sanitizeBackupText((err as Error)?.message || String(err), secretEnv)
      });
      return;
    }

    // Step 4: Pack validation (reject non-objects, unknown pack_id, or arbitrary amount fields)
    const body = req.body as unknown;
    if (
      !isPlainObject(body) ||
      body.amount !== undefined ||
      body.amount_usd !== undefined ||
      body.amount_micros !== undefined ||
      body.amount_cents !== undefined ||
      !isKnownCreditPackId(body.pack_id)
    ) {
      res.status(400).json({ ok: false, error: 'INVALID_PACK' });
      return;
    }
    const pack = STRIPE_CREDIT_PACKS[body.pack_id];
    const checksumPayTo = checksumAddress(config.x402TopupPayTo.trim());

    // Inspect PAYMENT-SIGNATURE header
    const rawSigHeader = req.headers['payment-signature'];
    if (Array.isArray(rawSigHeader)) {
      res.status(400).json({ ok: false, error: 'INVALID_PAYMENT_SIGNATURE' });
      return;
    }

    // Step 5: Unpaid 402 Challenge (no PAYMENT-SIGNATURE header)
    if (rawSigHeader === undefined) {
      try {
        const usage = await spendCapStore.getPrincipalUsageMicros(accountId, nowMs);
        const precheck = precheckChallengeCapsTxn.immediate({
          accountId,
          requestedMicros: pack.amountMicros,
          usageTotalMicros: usage.totalMicros,
          nowMs
        });
        if (!precheck.ok) {
          if (precheck.status === 401) {
            res.setHeader('WWW-Authenticate', 'Bearer');
          }
          res.status(precheck.status).json({ ok: false, error: precheck.error });
          return;
        }

        const publicBase = config.publicUrl.trim().replace(/\/+$/, '');
        const resourceUrl = publicBase
          ? `${publicBase}/v1/billing/topup/x402`
          : `${req.protocol}://${req.get('host') || 'localhost'}/v1/billing/topup/x402`;

        const challenge = {
          x402Version: 2 as const,
          resource: {
            url: resourceUrl,
            description: `402index closed-loop prepaid credit pack (${pack.id})`,
            mimeType: 'application/json'
          },
          accepts: [
            {
              scheme: 'exact' as const,
              network: BASE_X402_NETWORK,
              asset: BASE_USDC_ADDRESS,
              amount: String(pack.amountMicros),
              payTo: checksumPayTo,
              maxTimeoutSeconds: X402_CHALLENGE_MAX_TIMEOUT_SECONDS,
              extra: {
                name: 'USD Coin' as const,
                version: '2' as const
              }
            }
          ]
        };

        res.setHeader(
          'PAYMENT-REQUIRED',
          Buffer.from(JSON.stringify(challenge), 'utf8').toString('base64')
        );
        res.status(402).json(challenge);
        return;
      } catch (err) {
        if (res.headersSent || res.writableEnded) return;
        res.status(500).json({
          ok: false,
          error: sanitizeBackupText((err as Error)?.message || String(err), secretEnv)
        });
        return;
      }
    }

    // Step 6: Paid Settlement (PAYMENT-SIGNATURE header present)
    const paymentPayload = decodeBase64JsonObject(rawSigHeader);
    if (!paymentPayload) {
      res.status(400).json({ ok: false, error: 'INVALID_PAYMENT_SIGNATURE' });
      return;
    }

    const validatedPayload = validatePaymentPayload(paymentPayload, pack, checksumPayTo, nowMs);
    if (!validatedPayload) {
      res.status(400).json({ ok: false, error: 'INVALID_PAYMENT_SIGNATURE' });
      return;
    }

    // Locally verify EIP-712 TransferWithAuthorization against server-authoritative Base USDC
    // constants BEFORE any SQLite write or cap reservation (blocks forged cap-lockout DoS).
    try {
      const recoveredSigner = await recoverTypedDataAddress({
        domain: {
          name: 'USD Coin',
          version: '2',
          chainId: BASE_CHAIN_ID,
          verifyingContract: BASE_USDC_ADDRESS
        },
        types: {
          TransferWithAuthorization: [
            { name: 'from', type: 'address' },
            { name: 'to', type: 'address' },
            { name: 'value', type: 'uint256' },
            { name: 'validAfter', type: 'uint256' },
            { name: 'validBefore', type: 'uint256' },
            { name: 'nonce', type: 'bytes32' }
          ]
        },
        primaryType: 'TransferWithAuthorization',
        message: {
          from: validatedPayload.payerFrom,
          to: checksumPayTo,
          value: BigInt(pack.amountMicros),
          validAfter: validatedPayload.validAfter,
          validBefore: validatedPayload.validBefore,
          nonce: validatedPayload.nonce
        },
        signature: validatedPayload.signature
      });
      if (recoveredSigner.toLowerCase() !== validatedPayload.payerFrom.toLowerCase()) {
        res.status(400).json({ ok: false, error: 'INVALID_PAYMENT_SIGNATURE' });
        return;
      }
    } catch {
      res.status(400).json({ ok: false, error: 'INVALID_PAYMENT_SIGNATURE' });
      return;
    }

    if (!facilitatorClient) {
      res.status(502).json({ ok: false, error: 'FACILITATOR_ERROR', detail: 'x402 facilitator not configured' });
      return;
    }

    let reservationId: string;
    let settlementId: string;
    try {
      // Read SpendCapStore usage strictly OUTSIDE SQLite tx
      const preUsage = await spendCapStore.getPrincipalUsageMicros(accountId, nowMs);
      const reserved = reserveTopupCapTxn.immediate({
        accountId,
        packId: pack.id,
        requestedMicros: pack.amountMicros,
        payerLower: validatedPayload.payerFrom.toLowerCase(),
        nonceLower: validatedPayload.nonce.toLowerCase(),
        validBeforeSec: Number(validatedPayload.validBefore),
        usageTotalMicros: preUsage.totalMicros,
        nowMs
      });
      if (!reserved.ok) {
        if (reserved.status === 401) {
          res.setHeader('WWW-Authenticate', 'Bearer');
        }
        res.status(reserved.status).json({ ok: false, error: reserved.error });
        return;
      }
      reservationId = reserved.reservationId;
      settlementId = reserved.settlementId;
    } catch (err) {
      if (res.headersSent || res.writableEnded) return;
      res.status(500).json({
        ok: false,
        error: sanitizeBackupText((err as Error)?.message || String(err), secretEnv)
      });
      return;
    }

    let settlementFinalized = false;
    try {
      // Construct authoritative server-side paymentRequirements (NEVER copy from client accepted)
      const paymentRequirements: X402PaymentRequirements = {
        scheme: 'exact',
        network: BASE_X402_NETWORK,
        asset: BASE_USDC_ADDRESS,
        amount: String(pack.amountMicros),
        payTo: checksumPayTo,
        maxTimeoutSeconds: X402_CHALLENGE_MAX_TIMEOUT_SECONDS,
        extra: {
          name: 'USD Coin',
          version: '2'
        }
      };

      // Call facilitator /settle strictly OUTSIDE SQLite tx
      let settleRes: X402FacilitatorSettleResult;
      try {
        settleRes = await facilitatorClient.settle({
          x402Version: 2,
          paymentPayload,
          paymentRequirements
        });
      } catch (err) {
        if (err instanceof FacilitatorHttpError) {
          const safeDetail = sanitizeBackupText(err.message, secretEnv);
          markSettlementUncertainAndReleaseTxn.immediate(settlementId, reservationId, safeDetail, currentNowMs());
          settlementFinalized = true;
          res.status(err.status).json({
            ok: false,
            error: err.code,
            detail: safeDetail
          });
          return;
        }
        const e = err as { name?: string; message?: string };
        const isTimeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
        const safeDetail = sanitizeBackupText(e?.message || String(err), secretEnv);
        markSettlementUncertainAndReleaseTxn.immediate(settlementId, reservationId, safeDetail, currentNowMs());
        settlementFinalized = true;
        res.status(isTimeout ? 504 : 502).json({
          ok: false,
          error: isTimeout ? 'FACILITATOR_TIMEOUT' : 'FACILITATOR_ERROR',
          detail: safeDetail
        });
        return;
      }

      if (settleRes && settleRes.success === false) {
        const reason = settleRes.errorReason ?? settleRes.error ?? 'Payment settlement rejected';
        const safeDetail = sanitizeBackupText(reason, secretEnv);
        markSettlementFailedAndReleaseTxn.immediate(settlementId, reservationId, safeDetail, currentNowMs());
        settlementFinalized = true;
        res.status(402).json({
          ok: false,
          error: 'SETTLEMENT_REJECTED',
          detail: safeDetail
        });
        return;
      }

      if (!settleRes || settleRes.success !== true) {
        const safeDetail = 'Facilitator returned ambiguous settlement payload';
        markSettlementUncertainAndReleaseTxn.immediate(settlementId, reservationId, safeDetail, currentNowMs());
        settlementFinalized = true;
        res.status(502).json({
          ok: false,
          error: 'FACILITATOR_ERROR',
          detail: safeDetail
        });
        return;
      }

      const settledNetwork = normalizeX402Network(settleRes.network);
      const rawTxHash = typeof settleRes.transaction === 'string' ? settleRes.transaction.trim() : '';
      if (settledNetwork !== BASE_X402_NETWORK || !HEX_BYTES32_RE.test(rawTxHash)) {
        const safeDetail = 'Facilitator returned invalid settlement network or transaction hash';
        markSettlementUncertainAndReleaseTxn.immediate(settlementId, reservationId, safeDetail, currentNowMs());
        settlementFinalized = true;
        res.status(502).json({
          ok: false,
          error: 'FACILITATOR_ERROR',
          detail: safeDetail
        });
        return;
      }

      const normalizedTxHash = rawTxHash.toLowerCase();
      const payer =
        parseValidEvmAddress(settleRes.payer, { disallowZero: true }) ?? validatedPayload.payerFrom;

      const postNowMs = currentNowMs();
      // Read post-settlement SpendCapStore usage strictly OUTSIDE SQLite tx
      const postUsage = await spendCapStore.getPrincipalUsageMicros(accountId, postNowMs);

      const finalized = finalizeTopupTxn.immediate({
        settlementId,
        reservationId,
        accountId,
        pack,
        normalizedTxHash,
        payTo: checksumPayTo,
        payer,
        usageTotalMicros: postUsage.totalMicros,
        nowMs: postNowMs
      });
      settlementFinalized = true;

      if (finalized.outcome === 'duplicate') {
        res.status(409).json({ ok: false, error: 'TX_ALREADY_CREDITED' });
        return;
      }

      if (finalized.outcome === 'frozen_review') {
        res.status(403).json({
          ok: false,
          error: 'ACCOUNT_FROZEN',
          review_status: 'frozen_review',
          tx_hash: normalizedTxHash
        });
        return;
      }

      if (finalized.outcome === 'over_cap_review') {
        res.status(409).json({
          ok: false,
          error: finalized.errorCode,
          review_status: 'over_cap_review',
          tx_hash: normalizedTxHash
        });
        return;
      }

      const paymentResponseHeader = {
        success: true,
        transaction: normalizedTxHash,
        network: BASE_X402_NETWORK,
        payer
      };
      res.setHeader(
        'PAYMENT-RESPONSE',
        Buffer.from(JSON.stringify(paymentResponseHeader), 'utf8').toString('base64')
      );
      res.status(200).json({
        ok: true,
        account_id: accountId,
        pack_id: pack.id,
        amount_micros: pack.amountMicros,
        tx_hash: normalizedTxHash,
        network: BASE_X402_NETWORK,
        asset: BASE_USDC_ADDRESS,
        pay_to: checksumPayTo,
        payer,
        balance: {
          account_id: finalized.balance.accountId,
          paid_micros: finalized.balance.paidMicros,
          beta_paid_micros: finalized.balance.betaPaidMicros,
          trial_paid_micros: finalized.balance.trialPaidMicros,
          trial_zero_cogs_micros: finalized.balance.trialZeroCogsMicros,
          total_micros: finalized.balance.totalMicros
        }
      });
    } catch (err) {
      if (!settlementFinalized) {
        try {
          markSettlementUncertainAndReleaseTxn.immediate(
            settlementId,
            reservationId,
            sanitizeBackupText((err as Error)?.message || String(err), secretEnv),
            currentNowMs()
          );
          settlementFinalized = true;
        } catch {
          // ignore cleanup failure if DB already closed
        }
      }
      if (res.headersSent || res.writableEnded) return;
      res.status(500).json({
        ok: false,
        error: sanitizeBackupText((err as Error)?.message || String(err), secretEnv)
      });
    } finally {
      if (!settlementFinalized) {
        try {
          markSettlementUncertainAndReleaseTxn.immediate(
            settlementId,
            reservationId,
            'unexpected_settlement_interruption',
            currentNowMs()
          );
        } catch {
          // ignore cleanup failure if DB already closed
        }
      }
    }
  });

  return router;
}
