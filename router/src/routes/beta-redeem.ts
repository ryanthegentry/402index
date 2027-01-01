import { createHash, randomBytes } from 'node:crypto';
import express, { type Request, type Response, type Router } from 'express';
import type { Database } from 'better-sqlite3';
import type { RouterConfig } from '../config.js';
import type { BillingLedger } from '../billing/ledger.js';
import { computeTrialDedupHmac } from '../billing/trial-faucet.js';
import { issueVerificationKey } from '../auth.js';
import type { PrivacyTier } from '../macaroon.js';
import { DEFAULT_SESSION_TTL_MS } from '../accounts.js';
import { normalizeHost } from './safe-direct-fetch.js';

export const BETA_CREDIT_MICROS = 5_000_000; // $5.00
export const BETA_MAX_PRICE_MICROS = 250_000; // $0.25/call
export const MAX_MINT_INVITE_COUNT = 100;
export const MAX_BETA_CREDIT_MICROS = 50_000_000; // $50.00 hard safety ceiling on custom admin mints

const INVITE_CODE_RE = /^beta_[A-Za-z0-9_-]{16,128}$/;
const VALID_DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/;

export interface BetaRateLimitConfig {
  maxRequests: number;
  windowMs: number;
  maxBuckets?: number;
}

export interface BetaRedeemServiceDeps {
  db: Database;
  config: RouterConfig;
  billingLedger: BillingLedger;
  nowMs?: () => number;
  sessionTtlMs?: number;
}

export type BetaMintResult =
  | {
      ok: true;
      count: number;
      codes: string[];
      invites: {
        code: string;
        code_hash_prefix: string;
        credit_micros: number;
        max_price_micros: number;
        excluded_host: string | null;
        created_at_ms: number;
        expires_at_ms: number | null;
      }[];
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
    };

export type BetaRedeemResult =
  | {
      ok: true;
      status: 201;
      account_id: string;
      account_token: string;
      api_key: string;
      vk_id: string;
      account: {
        account_id: string;
        stripe_customer_id: string | null;
        frozen_at_ms: number | null;
        frozen_reason: string | null;
        created_at_ms: number;
        updated_at_ms: number;
      };
      key: {
        vk_id: string;
        token: string;
        principal: string;
        max_usd_per_run: null;
        max_usd_daily: null;
        expires_at: null;
        allowed_capabilities: null;
        allowed_tiers: null;
        privacy_tier: PrivacyTier | null;
      };
      balance: {
        account_id: string;
        paid_micros: number;
        beta_paid_micros: number;
        trial_paid_micros: number;
        trial_zero_cogs_micros: number;
        total_micros: number;
      };
      beta: {
        grant_method: 'beta_invite' | 'provider_domain';
        credit_micros: number;
        max_price_micros: number;
        excluded_host: string | null;
      };
      session?: {
        token: string;
        created_at_ms: number;
        expires_at_ms: number;
      };
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
    };

interface BetaInviteRow {
  code_hash: string;
  credit_micros: number;
  max_price_micros: number;
  excluded_host: string | null;
  created_at_ms: number;
  expires_at_ms: number | null;
  redeemed_at_ms: number | null;
  redeemed_account_id: string | null;
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function generateAccountToken(): string {
  return `402a_${randomBytes(32).toString('base64url')}`;
}

function generateInviteCode(): string {
  return `beta_${randomBytes(24).toString('base64url')}`;
}

export function validateBetaHost(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Host must be a non-empty string' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 255) {
    return { ok: false, error: 'Host must be a non-empty hostname' };
  }
  if (trimmed.includes('://') || trimmed.includes('/') || trimmed.includes(':') || /[\s\[\]]/.test(trimmed)) {
    return { ok: false, error: 'Host must be a bare hostname without scheme, path, port, or brackets' };
  }
  const normalized = normalizeHost(trimmed);
  if (!normalized || normalized.length > 253 || /^\d+\.\d+\.\d+\.\d+$/.test(normalized)) {
    return { ok: false, error: 'Host must be a valid domain name, not an IP address' };
  }
  if (!VALID_DOMAIN_RE.test(normalized)) {
    return { ok: false, error: 'Invalid domain format' };
  }
  return { ok: true, value: normalized };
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

export function createBetaRedeemService(deps: BetaRedeemServiceDeps) {
  const { db, config, billingLedger } = deps;
  const currentNowMs = () => (deps.nowMs ? deps.nowMs() : Date.now());
  const sessionTtlMs = deps.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;

  const stmtInsertInvite = db.prepare(
    `INSERT INTO beta_invite_codes
      (code_hash, credit_micros, max_price_micros, excluded_host, created_at_ms, expires_at_ms, redeemed_at_ms, redeemed_account_id)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`
  );
  const stmtFindInvite = db.prepare('SELECT * FROM beta_invite_codes WHERE code_hash = ?');
  const stmtMarkInviteRedeemed = db.prepare(
    `UPDATE beta_invite_codes
     SET redeemed_at_ms = ?, redeemed_account_id = ?
     WHERE code_hash = ? AND redeemed_at_ms IS NULL`
  );
  const stmtCountBetaGrants = db.prepare(
    "SELECT COUNT(*) AS c FROM trial_grants WHERE grant_method IN ('beta_invite', 'provider_domain')"
  );
  const stmtFindGrantByDedup = db.prepare('SELECT grant_id FROM trial_grants WHERE dedup_hmac = ?');
  const stmtInsertAccount = db.prepare(
    `INSERT INTO accounts (account_id, account_token_hash, stripe_customer_id, frozen_at_ms, frozen_reason, created_at_ms, updated_at_ms)
     VALUES (?, ?, NULL, NULL, NULL, ?, ?)`
  );
  const stmtInsertTrialGrant = db.prepare(
    `INSERT INTO trial_grants
      (account_id, grant_method, dedup_hmac, paid_trial_micros, zero_cogs_trial_micros,
       beta_paid_micros, max_price_micros, excluded_host, ref_id, granted_at_ms)
     VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?, ?)`
  );
  const stmtPruneSessions = db.prepare(
    `DELETE FROM account_sessions
     WHERE session_hash IN (
       SELECT session_hash FROM account_sessions WHERE expires_at_ms <= ? LIMIT 100
     )`
  );
  const stmtInsertSession = db.prepare(
    `INSERT INTO account_sessions (session_hash, account_id, created_at_ms, expires_at_ms, revoked_at_ms)
     VALUES (?, ?, ?, ?, NULL)`
  );

  function createSessionInTx(accountId: string, nowMs: number) {
    stmtPruneSessions.run(nowMs);
    const rawToken = randomBytes(32).toString('base64url');
    const sessionHash = sha256Hex(rawToken);
    const expiresAtMs = nowMs + sessionTtlMs;
    stmtInsertSession.run(sessionHash, accountId, nowMs, expiresAtMs);
    return { token: rawToken, created_at_ms: nowMs, expires_at_ms: expiresAtMs };
  }

  function provisionBetaAccountInTx(params: {
    grantMethod: 'beta_invite' | 'provider_domain';
    dedupHmac: string;
    creditMicros: number;
    maxPriceMicros: number;
    excludedHost: string | null;
    createSession: boolean;
    nowMs: number;
  }): Extract<BetaRedeemResult, { ok: true }> {
    const accountId = `acct_${randomBytes(16).toString('hex')}`;
    const accountToken = generateAccountToken();
    const tokenHash = sha256Hex(accountToken);
    const refId = `beta_grant:${accountId}`;

    stmtInsertAccount.run(accountId, tokenHash, params.nowMs, params.nowMs);
    stmtInsertTrialGrant.run(
      accountId,
      params.grantMethod,
      params.dedupHmac,
      params.creditMicros,
      params.maxPriceMicros,
      params.excludedHost,
      refId,
      params.nowMs
    );
    const creditRes = billingLedger.creditAccountInTx({
      accountId,
      kind: 'beta_grant',
      bucket: 'beta_paid',
      amountMicros: params.creditMicros,
      refId,
      nowMs: params.nowMs
    });
    const defaultPrivacyTier = config.defaultPrivacyTier ?? null;
    const issuedKey = issueVerificationKey(db, accountId, {
      privacyTier: defaultPrivacyTier,
      encryptionKeyHex: config.stateKeyHex
    });
    const session = params.createSession ? createSessionInTx(accountId, params.nowMs) : undefined;

    return {
      ok: true,
      status: 201,
      account_id: accountId,
      account_token: accountToken,
      api_key: issuedKey.token,
      vk_id: issuedKey.vkId,
      account: {
        account_id: accountId,
        stripe_customer_id: null,
        frozen_at_ms: null,
        frozen_reason: null,
        created_at_ms: params.nowMs,
        updated_at_ms: params.nowMs
      },
      key: {
        vk_id: issuedKey.vkId,
        token: issuedKey.token,
        principal: accountId,
        max_usd_per_run: null,
        max_usd_daily: null,
        expires_at: null,
        allowed_capabilities: null,
        allowed_tiers: null,
        privacy_tier: defaultPrivacyTier
      },
      balance: {
        account_id: accountId,
        paid_micros: creditRes.balance.paidMicros,
        beta_paid_micros: creditRes.balance.betaPaidMicros,
        trial_paid_micros: creditRes.balance.trialPaidMicros,
        trial_zero_cogs_micros: creditRes.balance.trialZeroCogsMicros,
        total_micros: creditRes.balance.totalMicros
      },
      beta: {
        grant_method: params.grantMethod,
        credit_micros: params.creditMicros,
        max_price_micros: params.maxPriceMicros,
        excluded_host: params.excludedHost
      },
      ...(session ? { session } : {})
    };
  }

  const mintInvitesTxn = db.transaction(
    (params: {
      count: number;
      creditMicros: number;
      maxPriceMicros: number;
      excludedHost: string | null;
      expiresAtMs: number | null;
      nowMs: number;
    }) => {
      const codes: string[] = [];
      const invites: Extract<BetaMintResult, { ok: true }>['invites'] = [];
      for (let i = 0; i < params.count; i++) {
        const code = generateInviteCode();
        const codeHash = sha256Hex(code);
        stmtInsertInvite.run(
          codeHash,
          params.creditMicros,
          params.maxPriceMicros,
          params.excludedHost,
          params.nowMs,
          params.expiresAtMs
        );
        codes.push(code);
        invites.push({
          code,
          code_hash_prefix: codeHash.slice(0, 12),
          credit_micros: params.creditMicros,
          max_price_micros: params.maxPriceMicros,
          excluded_host: params.excludedHost,
          created_at_ms: params.nowMs,
          expires_at_ms: params.expiresAtMs
        });
      }
      return { ok: true as const, count: codes.length, codes, invites };
    }
  );

  const redeemInviteTxn = db.transaction(
    (rawCode: string, createSession: boolean, nowMs: number): BetaRedeemResult => {
      const pepper = config.trialDedupPepper.trim();
      if (pepper.length === 0) {
        return {
          ok: false,
          status: 503,
          code: 'TRIAL_DEDUP_NOT_CONFIGURED',
          error: 'Closed-beta redemption is not configured'
        };
      }
      const code = rawCode.trim();
      if (!INVITE_CODE_RE.test(code)) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_INVITE_CODE',
          error: 'Invite code format is invalid'
        };
      }

      const codeHash = sha256Hex(code);
      const invite = stmtFindInvite.get(codeHash) as BetaInviteRow | undefined;
      if (!invite) {
        return {
          ok: false,
          status: 404,
          code: 'INVALID_INVITE_CODE',
          error: 'Invite code is invalid'
        };
      }
      if (invite.redeemed_at_ms !== null) {
        return {
          ok: false,
          status: 409,
          code: 'INVITE_ALREADY_REDEEMED',
          error: 'Invite code has already been redeemed'
        };
      }
      if (invite.expires_at_ms !== null && invite.expires_at_ms <= nowMs) {
        return {
          ok: false,
          status: 410,
          code: 'INVITE_EXPIRED',
          error: 'Invite code has expired'
        };
      }

      const usedRedemptions = (stmtCountBetaGrants.get() as { c: number }).c;
      if (usedRedemptions >= config.betaMaxRedemptions) {
        return {
          ok: false,
          status: 409,
          code: 'BETA_CAMPAIGN_CAP_REACHED',
          error: 'Closed-beta redemption cap has been reached'
        };
      }

      const dedupHmac = computeTrialDedupHmac(pepper, 'beta_invite', codeHash);
      if (stmtFindGrantByDedup.get(dedupHmac)) {
        return {
          ok: false,
          status: 409,
          code: 'INVITE_ALREADY_REDEEMED',
          error: 'Invite code has already been redeemed'
        };
      }

      const normalizedExcludedHost =
        typeof invite.excluded_host === 'string' && invite.excluded_host.trim().length > 0
          ? normalizeHost(invite.excluded_host)
          : null;

      const provisioned = provisionBetaAccountInTx({
        grantMethod: 'beta_invite',
        dedupHmac,
        creditMicros: invite.credit_micros,
        maxPriceMicros: invite.max_price_micros,
        excludedHost: normalizedExcludedHost,
        createSession,
        nowMs
      });

      const marked = stmtMarkInviteRedeemed.run(nowMs, provisioned.account_id, codeHash);
      if (marked.changes !== 1) {
        throw new Error('Concurrent invite redemption conflict');
      }

      return provisioned;
    }
  );

  const redeemDomainTxn = db.transaction(
    (normalizedDomain: string, createSession: boolean, nowMs: number): BetaRedeemResult => {
      const pepper = config.trialDedupPepper.trim();
      if (pepper.length === 0) {
        return {
          ok: false,
          status: 503,
          code: 'TRIAL_DEDUP_NOT_CONFIGURED',
          error: 'Closed-beta redemption is not configured'
        };
      }

      const dedupHmac = computeTrialDedupHmac(pepper, 'provider_domain', normalizedDomain);
      if (stmtFindGrantByDedup.get(dedupHmac)) {
        return {
          ok: false,
          status: 409,
          code: 'DOMAIN_ALREADY_CLAIMED',
          error: 'Closed-beta provider credit has already been claimed for this domain'
        };
      }

      const usedRedemptions = (stmtCountBetaGrants.get() as { c: number }).c;
      if (usedRedemptions >= config.betaMaxRedemptions) {
        return {
          ok: false,
          status: 409,
          code: 'BETA_CAMPAIGN_CAP_REACHED',
          error: 'Closed-beta redemption cap has been reached'
        };
      }

      return provisionBetaAccountInTx({
        grantMethod: 'provider_domain',
        dedupHmac,
        creditMicros: BETA_CREDIT_MICROS,
        maxPriceMicros: BETA_MAX_PRICE_MICROS,
        excludedHost: normalizedDomain,
        createSession,
        nowMs
      });
    }
  );

  return {
    mintInvites(input: {
      count?: unknown;
      credit_micros?: unknown;
      max_price_micros?: unknown;
      excluded_host?: unknown;
      expires_in_days?: unknown;
      expires_at_ms?: unknown;
    } = {}): BetaMintResult {
      const nowMs = currentNowMs();
      let count = 1;
      if (input.count !== undefined && input.count !== null) {
        if (typeof input.count !== 'number' || !Number.isSafeInteger(input.count) || input.count < 1 || input.count > MAX_MINT_INVITE_COUNT) {
          return {
            ok: false,
            status: 400,
            code: 'INVALID_INPUT',
            error: `count must be an integer between 1 and ${MAX_MINT_INVITE_COUNT}`
          };
        }
        count = input.count;
      }

      let creditMicros = BETA_CREDIT_MICROS;
      if (input.credit_micros !== undefined && input.credit_micros !== null) {
        if (
          typeof input.credit_micros !== 'number' ||
          !Number.isSafeInteger(input.credit_micros) ||
          input.credit_micros <= 0 ||
          input.credit_micros > MAX_BETA_CREDIT_MICROS
        ) {
          return {
            ok: false,
            status: 400,
            code: 'INVALID_INPUT',
            error: `credit_micros must be a positive integer <= ${MAX_BETA_CREDIT_MICROS}`
          };
        }
        creditMicros = input.credit_micros;
      }

      let maxPriceMicros = BETA_MAX_PRICE_MICROS;
      if (input.max_price_micros !== undefined && input.max_price_micros !== null) {
        if (
          typeof input.max_price_micros !== 'number' ||
          !Number.isSafeInteger(input.max_price_micros) ||
          input.max_price_micros <= 0 ||
          input.max_price_micros > creditMicros
        ) {
          return {
            ok: false,
            status: 400,
            code: 'INVALID_INPUT',
            error: 'max_price_micros must be a positive integer <= credit_micros'
          };
        }
        maxPriceMicros = input.max_price_micros;
      }

      let excludedHost: string | null = null;
      if (input.excluded_host !== undefined && input.excluded_host !== null && input.excluded_host !== '') {
        const hostCheck = validateBetaHost(input.excluded_host);
        if (!hostCheck.ok) {
          return { ok: false, status: 400, code: 'INVALID_EXCLUDED_HOST', error: hostCheck.error };
        }
        excludedHost = hostCheck.value;
      }

      let expiresAtMs: number | null = null;
      if (input.expires_at_ms !== undefined && input.expires_at_ms !== null) {
        if (
          typeof input.expires_at_ms !== 'number' ||
          !Number.isSafeInteger(input.expires_at_ms) ||
          input.expires_at_ms <= nowMs
        ) {
          return {
            ok: false,
            status: 400,
            code: 'INVALID_INPUT',
            error: 'expires_at_ms must be a future timestamp in epoch milliseconds'
          };
        }
        expiresAtMs = input.expires_at_ms;
      } else if (input.expires_in_days !== undefined && input.expires_in_days !== null) {
        if (
          typeof input.expires_in_days !== 'number' ||
          !Number.isFinite(input.expires_in_days) ||
          input.expires_in_days <= 0 ||
          input.expires_in_days > 3650
        ) {
          return {
            ok: false,
            status: 400,
            code: 'INVALID_INPUT',
            error: 'expires_in_days must be a positive number <= 3650'
          };
        }
        expiresAtMs = nowMs + Math.round(input.expires_in_days * 24 * 60 * 60 * 1000);
      }

      return mintInvitesTxn.immediate({
        count,
        creditMicros,
        maxPriceMicros,
        excludedHost,
        expiresAtMs,
        nowMs
      });
    },

    redeemInviteCode(params: { code: unknown; createSession?: boolean }): BetaRedeemResult {
      if (config.trialDedupPepper.trim().length === 0) {
        return {
          ok: false,
          status: 503,
          code: 'TRIAL_DEDUP_NOT_CONFIGURED',
          error: 'Closed-beta redemption is not configured'
        };
      }
      if (typeof params.code !== 'string' || params.code.trim().length === 0) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_INVITE_CODE',
          error: 'Invite code is required'
        };
      }
      return redeemInviteTxn.immediate(params.code, Boolean(params.createSession), currentNowMs());
    },

    redeemProviderDomain(params: { domain: unknown; createSession?: boolean }): BetaRedeemResult {
      if (config.trialDedupPepper.trim().length === 0) {
        return {
          ok: false,
          status: 503,
          code: 'TRIAL_DEDUP_NOT_CONFIGURED',
          error: 'Closed-beta redemption is not configured'
        };
      }
      const hostCheck = validateBetaHost(params.domain);
      if (!hostCheck.ok) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_DOMAIN',
          error: hostCheck.error
        };
      }
      return redeemDomainTxn.immediate(hostCheck.value, Boolean(params.createSession), currentNowMs());
    }
  };
}

export type BetaRedeemService = ReturnType<typeof createBetaRedeemService>;

export function createBetaPublicRouter(opts: {
  betaService: BetaRedeemService;
  rateLimit?: BetaRateLimitConfig;
  nowMs?: () => number;
}): Router {
  const router = express.Router();
  const currentNowMs = () => (opts.nowMs ? opts.nowMs() : Date.now());
  const maxRequests = opts.rateLimit?.maxRequests ?? 10;
  const windowMs = opts.rateLimit?.windowMs ?? 15 * 60_000;
  const maxBuckets = opts.rateLimit?.maxBuckets ?? 10_000;
  const buckets = new Map<string, { count: number; resetAt: number }>();

  const checkIpRateLimit = (req: Request, res: Response): boolean => {
    const now = currentNowMs();
    const clientIp = extractClientIp(req);
    let bucket = buckets.get(clientIp);
    if (!bucket || now >= bucket.resetAt) {
      if (!bucket && buckets.size >= maxBuckets) {
        for (const [k, b] of buckets) {
          if (now >= b.resetAt) buckets.delete(k);
        }
        if (buckets.size >= maxBuckets) {
          const oldest = buckets.keys().next().value;
          if (oldest !== undefined) buckets.delete(oldest);
        }
      }
      bucket = { count: 1, resetAt: now + windowMs };
      buckets.set(clientIp, bucket);
      return true;
    }
    if (bucket.count >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.setHeader('Cache-Control', 'no-store');
      res.status(429).json({ ok: false, code: 'RATE_LIMITED', error: 'Too many redemption attempts' });
      return false;
    }
    bucket.count += 1;
    return true;
  };

  router.post('/v1/beta/redeem', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!checkIpRateLimit(req, res)) return;
    const body = req.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: 'Request body must be a JSON object' });
      return;
    }
    const result = opts.betaService.redeemInviteCode({
      code: body.code,
      createSession: false
    });
    if (!result.ok) {
      res.status(result.status).json({ ok: false, code: result.code, error: result.error });
      return;
    }
    res.status(result.status).json(result);
  });

  return router;
}
