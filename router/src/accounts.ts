import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import {
  issueVerificationKey,
  resolveToken,
  revokeVerificationKeyForPrincipal
} from './auth.js';
import {
  attenuateMacaroon,
  MacaroonError,
  normalizeCapabilitiesList,
  normalizeTiersList,
  parseStrictExpiresAt,
  parseStrictPrivacyTier,
  type MacaroonCaveat,
  type PrivacyTier
} from './macaroon.js';
import type { BillingLedger, AccountBalance } from './billing/ledger.js';
import {
  computeTrialDedupHmac,
  evaluateGithubProfileInRam,
  parseGithubProfile,
  TRIAL_PAID_GRANT_MICROS,
  TRIAL_ZERO_COGS_GRANT_MICROS,
  type TrialFaucet,
  type TrialGrantRecord
} from './billing/trial-faucet.js';

export type AccountsErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'ACCOUNT_FROZEN'
  | 'RATE_LIMITED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'TRIAL_DEDUP_NOT_CONFIGURED'
  | 'AUTHORIZATION_PENDING'
  | 'SLOW_DOWN'
  | 'ACCESS_DENIED'
  | 'EXPIRED_TOKEN'
  | 'INVALID_GRANT';

export class AccountsError extends Error {
  readonly code: AccountsErrorCode;
  readonly status: number;
  readonly retryAfterSec?: number;
  readonly oauthError?: string;

  constructor(
    code: AccountsErrorCode,
    status: number,
    message: string,
    extra?: { retryAfterSec?: number; oauthError?: string }
  ) {
    super(message);
    this.name = 'AccountsError';
    this.code = code;
    this.status = status;
    this.retryAfterSec = extra?.retryAfterSec;
    this.oauthError = extra?.oauthError;
  }
}

export interface DeveloperAccount {
  account_id: string;
  stripe_customer_id: string | null;
  frozen_at_ms: number | null;
  frozen_reason: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface RawDeveloperAccountRow {
  account_id: string;
  account_token_hash: string | null;
  stripe_customer_id: string | null;
  frozen_at_ms: number | null;
  frozen_reason: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

function toDeveloperAccount(row: RawDeveloperAccountRow): DeveloperAccount {
  return {
    account_id: row.account_id,
    stripe_customer_id: row.stripe_customer_id ?? null,
    frozen_at_ms: row.frozen_at_ms ?? null,
    frozen_reason: row.frozen_reason ?? null,
    created_at_ms: row.created_at_ms,
    updated_at_ms: row.updated_at_ms
  };
}

function assertAccountNotFrozen(account: { frozen_at_ms: number | null; frozen_reason: string | null }): void {
  if (account.frozen_at_ms !== null && account.frozen_at_ms !== undefined) {
    throw new AccountsError(
      'ACCOUNT_FROZEN',
      403,
      `Account is frozen${account.frozen_reason ? ` (${account.frozen_reason})` : ''}`
    );
  }
}

export interface SerializedAccountBalance {
  account_id: string;
  paid_micros: number;
  beta_paid_micros: number;
  trial_paid_micros: number;
  trial_zero_cogs_micros: number;
  total_micros: number;
}

export interface AccountKeySummary {
  vk_id: string;
  principal: string;
  max_usd_per_run: number | null;
  max_usd_daily: number | null;
  expires_at: string | null;
  allowed_capabilities: string[] | null;
  allowed_tiers: string[] | null;
  privacy_tier: PrivacyTier | null;
  reputation_weight: number;
  revoked_at: string | null;
  created_at: string;
}

export interface AccountHistoryEntry {
  ledger_id: number;
  vk_id: string | null;
  service_id: string | null;
  upstream: string | null;
  rail: string | null;
  network: string | null;
  route: string | null;
  charged_usd: number | null;
  delivered: number | null;
  latency_ms: number | null;
  failure_reason: string | null;
  settled_at: string | null;
  resolved_at: string | null;
  created_at: string;
  receipt_seq: number | null;
  receipt_leaf_hash: string | null;
  receipt_tree_root: string | null;
  receipt_public_key_id: string | null;
}

export interface KeyBoundsInput {
  max_usd_per_run?: unknown;
  max_usd_daily?: unknown;
  expires_at?: unknown;
  allowed_capabilities?: unknown;
  allowed_tiers?: unknown;
  privacy_tier?: unknown;
}

export interface ParsedKeyBounds {
  maxUsdPerRun: number | null;
  maxUsdDaily: number | null;
  expiresAt: string | null;
  allowedCapabilities: string[] | null;
  allowedTiers: string[] | null;
  privacyTier: PrivacyTier | null;
}

export interface AccountsServiceOptions {
  encryptionKeyHex: string;
  consolePublicUrl: string;
  billingLedger: BillingLedger;
  trialFaucet?: TrialFaucet;
  trialDedupPepper?: string;
  defaultPrivacyTier?: PrivacyTier | null;
  stripeLiveBillingEnabled?: boolean;
  nowMs?: () => number;
  sessionTtlMs?: number;
  deviceCodeTtlMs?: number;
  devicePollIntervalSec?: number;
}

const ACCOUNT_ID_RE = /^acct_[0-9a-f]{32}$/;
export const ACCOUNT_TOKEN_RE = /^402a_[A-Za-z0-9_-]{32,128}$/;
const VK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
// Excludes 0, O, 1, I, L (31 unambiguous uppercase alphanumeric chars)
const DEVICE_USER_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const DEVICE_USER_CODE_RAW_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/;

export const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_DEVICE_CODE_TTL_MS = 10 * 60 * 1000; // 10 min
const DEFAULT_DEVICE_POLL_INTERVAL_SEC = 5;
const PRUNE_BATCH_LIMIT = 100;

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function generateAccountToken(): string {
  return `402a_${randomBytes(32).toString('base64url')}`;
}

export function assertValidAccountId(raw: unknown): string {
  if (typeof raw !== 'string' || !ACCOUNT_ID_RE.test(raw)) {
    throw new AccountsError('INVALID_INPUT', 400, 'Invalid account_id');
  }
  return raw;
}

export function normalizeDeviceUserCode(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new AccountsError('INVALID_INPUT', 400, 'user_code must be a string');
  }
  const compact = raw.replace(/[\s-]+/g, '').toUpperCase();
  if (!DEVICE_USER_CODE_RAW_RE.test(compact)) {
    throw new AccountsError('INVALID_INPUT', 400, 'Invalid user_code format');
  }
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

function generateDeviceUserCode(): string {
  const alphabetLen = DEVICE_USER_CODE_ALPHABET.length; // 31
  const maxUnbiased = Math.floor(256 / alphabetLen) * alphabetLen; // 248
  const chars: string[] = [];
  while (chars.length < 8) {
    const buf = randomBytes(16);
    for (let i = 0; i < buf.length && chars.length < 8; i++) {
      if (buf[i] < maxUnbiased) {
        chars.push(DEVICE_USER_CODE_ALPHABET[buf[i] % alphabetLen]);
      }
    }
  }
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`;
}

function parseOptionalPositiveNumber(raw: unknown, field: string): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new AccountsError('INVALID_INPUT', 400, `${field} must be a positive number`);
    }
    return parsed;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) {
      throw new AccountsError('INVALID_INPUT', 400, `${field} must be a positive number`);
    }
    return raw;
  }
  throw new AccountsError('INVALID_INPUT', 400, `${field} must be a positive number`);
}

function parseOptionalStringList(raw: unknown, field: string): string[] | null {
  if (raw === undefined || raw === null) return null;
  let items: string[];
  if (typeof raw === 'string') {
    items = raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  } else if (Array.isArray(raw)) {
    items = [];
    for (const item of raw) {
      if (typeof item !== 'string') {
        throw new AccountsError('INVALID_INPUT', 400, `${field} entries must be strings`);
      }
      const trimmed = item.trim();
      if (trimmed.length > 0) items.push(trimmed);
    }
  } else {
    throw new AccountsError('INVALID_INPUT', 400, `${field} must be an array or comma-separated string`);
  }
  // Never return [] because MacaroonError rejects empty arrays
  return items.length > 0 ? items : null;
}

export function parseKeyBounds(input: KeyBoundsInput = {}): ParsedKeyBounds {
  const maxUsdPerRun = parseOptionalPositiveNumber(input.max_usd_per_run, 'max_usd_per_run');
  const maxUsdDaily = parseOptionalPositiveNumber(input.max_usd_daily, 'max_usd_daily');

  let expiresAt: string | null = null;
  if (input.expires_at !== undefined && input.expires_at !== null) {
    if (typeof input.expires_at === 'string' && input.expires_at.trim().length === 0) {
      expiresAt = null;
    } else {
      try {
        const ms = parseStrictExpiresAt(
          typeof input.expires_at === 'string' ? input.expires_at.trim() : input.expires_at
        );
        expiresAt = new Date(ms).toISOString();
      } catch (err) {
        throw new AccountsError(
          'INVALID_INPUT',
          400,
          err instanceof Error ? err.message : 'Invalid expires_at'
        );
      }
    }
  }

  const rawCaps = parseOptionalStringList(input.allowed_capabilities, 'allowed_capabilities');
  const rawTiers = parseOptionalStringList(input.allowed_tiers, 'allowed_tiers');

  let allowedCapabilities: string[] | null = null;
  if (rawCaps !== null) {
    try {
      allowedCapabilities = normalizeCapabilitiesList(rawCaps);
    } catch (err) {
      throw new AccountsError(
        'INVALID_INPUT',
        400,
        err instanceof Error ? err.message : 'Invalid allowed_capabilities'
      );
    }
  }

  let allowedTiers: string[] | null = null;
  if (rawTiers !== null) {
    try {
      allowedTiers = normalizeTiersList(rawTiers);
    } catch (err) {
      throw new AccountsError(
        'INVALID_INPUT',
        400,
        err instanceof Error ? err.message : 'Invalid allowed_tiers'
      );
    }
  }

  let privacyTier: PrivacyTier | null = null;
  if (input.privacy_tier !== undefined && input.privacy_tier !== null) {
    if (typeof input.privacy_tier === 'string' && input.privacy_tier.trim().length === 0) {
      privacyTier = null;
    } else {
      try {
        privacyTier = parseStrictPrivacyTier(input.privacy_tier);
      } catch (err) {
        throw new AccountsError(
          'INVALID_INPUT',
          400,
          err instanceof Error ? err.message : 'Invalid privacy_tier'
        );
      }
    }
  }

  return {
    maxUsdPerRun,
    maxUsdDaily,
    expiresAt,
    allowedCapabilities,
    allowedTiers,
    privacyTier
  };
}

const STORED_CAVEAT_REQUIRED_KEYS = [
  'maxUsdPerRun',
  'maxUsdDaily',
  'expiresAt',
  'allowedCapabilities',
  'allowedTiers'
] as const;

const STORED_CAVEAT_ALLOWED_KEYS = new Set<string>([
  ...STORED_CAVEAT_REQUIRED_KEYS,
  'privacyTier'
]);

const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function parseStoredDeviceCaveats(rawJson: string): ParsedKeyBounds {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) {
    throw new Error('Stored device caveats must be a non-empty JSON string');
  }
  const parsed: unknown = JSON.parse(rawJson, (key, value) => {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      throw new Error('Forbidden property in stored device caveats');
    }
    return value;
  });
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.getPrototypeOf(parsed) !== Object.prototype
  ) {
    throw new Error('Stored device caveats must be a plain object');
  }
  const ownKeys = Object.getOwnPropertyNames(parsed);
  if (ownKeys.length < STORED_CAVEAT_REQUIRED_KEYS.length || ownKeys.length > STORED_CAVEAT_ALLOWED_KEYS.size) {
    throw new Error('Stored device caveats has unexpected key count');
  }
  for (const key of ownKeys) {
    if (FORBIDDEN_JSON_KEYS.has(key) || !STORED_CAVEAT_ALLOWED_KEYS.has(key)) {
      throw new Error('Unexpected property in stored device caveats');
    }
  }
  for (const key of STORED_CAVEAT_REQUIRED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) {
      throw new Error(`Stored device caveats missing required key ${key}`);
    }
  }

  const obj = parsed as Record<string, unknown>;

  let maxUsdPerRun: number | null = null;
  if (obj.maxUsdPerRun !== null) {
    if (typeof obj.maxUsdPerRun !== 'number' || !Number.isFinite(obj.maxUsdPerRun) || obj.maxUsdPerRun <= 0) {
      throw new Error('Stored maxUsdPerRun must be a positive finite number or null');
    }
    maxUsdPerRun = obj.maxUsdPerRun;
  }

  let maxUsdDaily: number | null = null;
  if (obj.maxUsdDaily !== null) {
    if (typeof obj.maxUsdDaily !== 'number' || !Number.isFinite(obj.maxUsdDaily) || obj.maxUsdDaily <= 0) {
      throw new Error('Stored maxUsdDaily must be a positive finite number or null');
    }
    maxUsdDaily = obj.maxUsdDaily;
  }

  let expiresAt: string | null = null;
  if (obj.expiresAt !== null) {
    if (typeof obj.expiresAt !== 'string' || obj.expiresAt.trim() !== obj.expiresAt) {
      throw new Error('Stored expiresAt must be an ISO-8601 string or null');
    }
    const ms = parseStrictExpiresAt(obj.expiresAt);
    expiresAt = new Date(ms).toISOString();
  }

  let allowedCapabilities: string[] | null = null;
  if (obj.allowedCapabilities !== null) {
    if (
      !Array.isArray(obj.allowedCapabilities) ||
      obj.allowedCapabilities.length === 0 ||
      !obj.allowedCapabilities.every((item) => typeof item === 'string')
    ) {
      throw new Error('Stored allowedCapabilities must be a non-empty string array or null');
    }
    allowedCapabilities = normalizeCapabilitiesList(obj.allowedCapabilities);
  }

  let allowedTiers: string[] | null = null;
  if (obj.allowedTiers !== null) {
    if (
      !Array.isArray(obj.allowedTiers) ||
      obj.allowedTiers.length === 0 ||
      !obj.allowedTiers.every((item) => typeof item === 'string')
    ) {
      throw new Error('Stored allowedTiers must be a non-empty string array or null');
    }
    allowedTiers = normalizeTiersList(obj.allowedTiers);
  }

  let privacyTier: PrivacyTier | null = null;
  if (Object.prototype.hasOwnProperty.call(obj, 'privacyTier') && obj.privacyTier !== null) {
    if (typeof obj.privacyTier !== 'string' || obj.privacyTier.trim() !== obj.privacyTier) {
      throw new Error('Stored privacyTier must be a valid privacy tier string or null');
    }
    privacyTier = parseStrictPrivacyTier(obj.privacyTier);
  }

  return {
    maxUsdPerRun,
    maxUsdDaily,
    expiresAt,
    allowedCapabilities,
    allowedTiers,
    privacyTier
  };
}

function safeParseKeyStringArrayForDisplay(
  raw: string | null | undefined,
  vkId: string,
  column: 'allowed_capabilities' | 'allowed_tiers'
): string[] | null {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
      return parsed;
    }
  } catch {
    // fall through to non-secret warning
  }
  console.warn(`[accounts] Ignoring invalid ${column} JSON for verification key ${vkId}`);
  return null;
}

function parseStrictStoredStringArray(
  raw: string | null | undefined,
  normalizer: (val: unknown) => string[],
  column: 'allowed_capabilities' | 'allowed_tiers'
): string[] | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw new AccountsError('INVALID_INPUT', 400, `Stored key has invalid ${column}`);
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return normalizer(parsed);
  } catch (err) {
    throw new AccountsError(
      'INVALID_INPUT',
      400,
      err instanceof Error ? err.message : `Stored key has invalid ${column}`
    );
  }
}

function serializeBalance(bal: AccountBalance | null, accountId: string): SerializedAccountBalance {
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

interface DeviceCodeRow {
  device_code_hash: string;
  user_code: string;
  status: 'pending' | 'approved' | 'denied' | 'consumed' | 'expired';
  account_id: string | null;
  caveats_json: string | null;
  interval_sec: number;
  created_at_ms: number;
  expires_at_ms: number;
  approved_at_ms: number | null;
  consumed_at_ms: number | null;
  last_polled_at_ms: number | null;
}

interface VerificationKeyListRow {
  vk_id: string;
  principal: string;
  max_usd_per_run: number | null;
  max_usd_daily: number | null;
  expires_at: string | null;
  allowed_capabilities: string | null;
  allowed_tiers: string | null;
  privacy_tier: string | null;
  reputation_weight: number;
  revoked_at: string | null;
  created_at: string;
}

export type EphemeralGithubTrialResult =
  | {
      ok: true;
      granted: true;
      account: DeveloperAccount;
      account_token: string;
      key: {
        vk_id: string;
        token: string;
        principal: string;
        max_usd_per_run: number | null;
        max_usd_daily: number | null;
        expires_at: string | null;
        allowed_capabilities: string[] | null;
        allowed_tiers: string[] | null;
        privacy_tier: PrivacyTier | null;
      };
      session: {
        token: string;
        created_at_ms: number;
        expires_at_ms: number;
      };
      grant: TrialGrantRecord;
      balance: SerializedAccountBalance;
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
    };

export function createAccountsService(db: Database, opts: AccountsServiceOptions) {
  const currentNowMs = () => (opts.nowMs ? opts.nowMs() : Date.now());
  const sessionTtlMs = opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const deviceCodeTtlMs = opts.deviceCodeTtlMs ?? DEFAULT_DEVICE_CODE_TTL_MS;
  const devicePollIntervalSec = opts.devicePollIntervalSec ?? DEFAULT_DEVICE_POLL_INTERVAL_SEC;
  const consolePublicUrl = opts.consolePublicUrl.replace(/\/+$/, '');
  const dedupPepper = typeof opts.trialDedupPepper === 'string' ? opts.trialDedupPepper.trim() : '';

  const ACCOUNT_SELECT =
    `account_id, account_token_hash, stripe_customer_id, frozen_at_ms, frozen_reason,
     created_at_ms, updated_at_ms`;
  const stmtFindAccountById = db.prepare(`SELECT ${ACCOUNT_SELECT} FROM accounts WHERE account_id = ?`);
  const stmtFindAccountByTokenHash = db.prepare(
    `SELECT ${ACCOUNT_SELECT} FROM accounts WHERE account_token_hash = ?`
  );
  const stmtInsertAnonymousAccount = db.prepare(
    `INSERT INTO accounts (account_id, account_token_hash, stripe_customer_id, frozen_at_ms, frozen_reason, created_at_ms, updated_at_ms)
     VALUES (?, ?, NULL, NULL, NULL, ?, ?)`
  );
  const stmtInitAccountBalance = db.prepare(
    `INSERT OR IGNORE INTO account_balances (account_id, paid_micros, trial_paid_micros, trial_zero_cogs_micros)
     VALUES (?, 0, 0, 0)`
  );
  const stmtCreditTrialBuckets = db.prepare(
    `UPDATE account_balances
     SET trial_paid_micros = trial_paid_micros + ?,
         trial_zero_cogs_micros = trial_zero_cogs_micros + ?,
         updated_at = datetime('now')
     WHERE account_id = ?`
  );
  const stmtInsertLedgerTrialEntry = db.prepare(
    `INSERT INTO billing_ledger_entries (account_id, kind, bucket, amount_micros, ref_id, created_at_ms)
     VALUES (?, 'trial_grant', ?, ?, ?, ?)`
  );
  const stmtFindTrialGrantByDedupHmac = db.prepare(
    'SELECT * FROM trial_grants WHERE dedup_hmac = ?'
  );
  const stmtFindTrialGrantByAccount = db.prepare(
    'SELECT * FROM trial_grants WHERE account_id = ?'
  );
  const stmtInsertTrialGrant = db.prepare(
    `INSERT INTO trial_grants
      (account_id, grant_method, dedup_hmac, paid_trial_micros, zero_cogs_trial_micros,
       beta_paid_micros, max_price_micros, excluded_host, ref_id, granted_at_ms)
     VALUES (?, 'github', ?, ?, ?, 0, NULL, NULL, ?, ?)`
  );

  // Sessions
  const stmtPruneSessions = db.prepare(
    `DELETE FROM account_sessions
     WHERE session_hash IN (
       SELECT session_hash FROM account_sessions
       WHERE expires_at_ms <= ?
       LIMIT ${PRUNE_BATCH_LIMIT}
     )`
  );
  const stmtInsertSession = db.prepare(
    `INSERT INTO account_sessions (session_hash, account_id, created_at_ms, expires_at_ms, revoked_at_ms)
     VALUES (?, ?, ?, ?, NULL)`
  );
  const stmtResolveSession = db.prepare(
    `SELECT s.account_id, s.created_at_ms AS session_created_at_ms, s.expires_at_ms AS session_expires_at_ms,
            a.account_token_hash, a.stripe_customer_id, a.frozen_at_ms, a.frozen_reason,
            a.created_at_ms, a.updated_at_ms
     FROM account_sessions s
     INNER JOIN accounts a ON a.account_id = s.account_id
     WHERE s.session_hash = ? AND s.revoked_at_ms IS NULL AND s.expires_at_ms > ?`
  );
  const stmtRevokeSession = db.prepare(
    `UPDATE account_sessions SET revoked_at_ms = ?
     WHERE session_hash = ? AND revoked_at_ms IS NULL`
  );

  // CLI device codes
  const stmtPruneDeviceCodes = db.prepare(
    `DELETE FROM cli_device_codes
     WHERE device_code_hash IN (
       SELECT device_code_hash FROM cli_device_codes
       WHERE expires_at_ms <= ?
       LIMIT ${PRUNE_BATCH_LIMIT}
     )`
  );
  const stmtInsertDeviceCode = db.prepare(
    `INSERT INTO cli_device_codes
      (device_code_hash, user_code, status, account_id, caveats_json, interval_sec,
       created_at_ms, expires_at_ms, approved_at_ms, consumed_at_ms, last_polled_at_ms)
     VALUES (?, ?, 'pending', NULL, NULL, ?, ?, ?, NULL, NULL, NULL)`
  );
  const stmtLookupDeviceByUserCode = db.prepare(
    `SELECT user_code, status, expires_at_ms, created_at_ms
     FROM cli_device_codes
     WHERE user_code = ?`
  );
  const stmtApproveDeviceCode = db.prepare(
    `UPDATE cli_device_codes
     SET status = 'approved', account_id = ?, caveats_json = ?, approved_at_ms = ?
     WHERE user_code = ? AND status = 'pending' AND expires_at_ms > ?`
  );
  const stmtDenyDeviceCode = db.prepare(
    `UPDATE cli_device_codes
     SET status = 'denied', account_id = ?
     WHERE user_code = ? AND status = 'pending' AND expires_at_ms > ?`
  );
  const stmtGetDeviceByHash = db.prepare(
    'SELECT * FROM cli_device_codes WHERE device_code_hash = ?'
  );
  const stmtMarkDeviceExpired = db.prepare(
    `UPDATE cli_device_codes SET status = 'expired' WHERE device_code_hash = ? AND status != 'expired'`
  );
  const stmtTouchDevicePoll = db.prepare(
    'UPDATE cli_device_codes SET last_polled_at_ms = ? WHERE device_code_hash = ?'
  );
  const stmtConsumeApprovedDevice = db.prepare(
    `UPDATE cli_device_codes
     SET status = 'consumed', consumed_at_ms = ?, last_polled_at_ms = ?
     WHERE device_code_hash = ? AND status = 'approved' AND expires_at_ms > ?`
  );

  // Keys & history
  const stmtListKeys = db.prepare(
    `SELECT vk_id, principal, max_usd_per_run, max_usd_daily, expires_at,
            allowed_capabilities, allowed_tiers, privacy_tier, reputation_weight, revoked_at, created_at
     FROM verification_keys
     WHERE principal = ?
     ORDER BY created_at DESC, rowid DESC`
  );
  const stmtGetActiveKeyForPrincipal = db.prepare(
    `SELECT vk_id, principal, max_usd_per_run, max_usd_daily, expires_at,
            allowed_capabilities, allowed_tiers, privacy_tier, reputation_weight, revoked_at, created_at
     FROM verification_keys
     WHERE vk_id = ? AND principal = ? AND revoked_at IS NULL`
  );
  const stmtAccountHistory = db.prepare(
    `SELECT
       sl.id AS ledger_id,
       sl.vk_id,
       sl.service_id,
       sl.upstream,
       sl.rail,
       sl.network,
       sl.route,
       sl.charged_usd,
       sl.delivered,
       sl.latency_ms,
       sl.failure_reason,
       sl.settled_at,
       sl.resolved_at,
       sl.created_at,
       mr.seq AS receipt_seq,
       mr.leaf_hash AS receipt_leaf_hash,
       mr.tree_root AS receipt_tree_root,
       mr.public_key_id AS receipt_public_key_id
     FROM spend_ledger sl
     LEFT JOIN merkle_receipts mr ON mr.ledger_id = sl.id
     WHERE sl.principal = ?
     ORDER BY sl.id DESC
     LIMIT ?`
  );

  function createSessionInTx(accountId: string, nowMs: number) {
    stmtPruneSessions.run(nowMs);
    const rawToken = randomBytes(32).toString('base64url');
    const sessionHash = sha256Hex(rawToken);
    const expiresAtMs = nowMs + sessionTtlMs;
    stmtInsertSession.run(sessionHash, accountId, nowMs, expiresAtMs);
    return { token: rawToken, created_at_ms: nowMs, expires_at_ms: expiresAtMs };
  }

  function verifyAccountTokenInDb(rawToken: unknown): RawDeveloperAccountRow {
    if (typeof rawToken !== 'string') {
      throw new AccountsError('UNAUTHORIZED', 401, 'Invalid account token');
    }
    const trimmed = rawToken.trim();
    if (!ACCOUNT_TOKEN_RE.test(trimmed)) {
      throw new AccountsError('UNAUTHORIZED', 401, 'Invalid account token');
    }
    const candidateHash = sha256Hex(trimmed);
    const row = stmtFindAccountByTokenHash.get(candidateHash) as RawDeveloperAccountRow | undefined;
    if (!row || typeof row.account_token_hash !== 'string') {
      throw new AccountsError('UNAUTHORIZED', 401, 'Invalid account token');
    }
    const a = Buffer.from(candidateHash, 'utf8');
    const b = Buffer.from(row.account_token_hash, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new AccountsError('UNAUTHORIZED', 401, 'Invalid account token');
    }
    assertAccountNotFrozen(row);
    return row;
  }

  const createAnonymousAccountTxn = db.transaction((withSession: boolean, nowMs: number) => {
    const accountId = `acct_${randomBytes(16).toString('hex')}`;
    const accountToken = generateAccountToken();
    const tokenHash = sha256Hex(accountToken);
    stmtInsertAnonymousAccount.run(accountId, tokenHash, nowMs, nowMs);
    stmtInitAccountBalance.run(accountId);
    const row = stmtFindAccountById.get(accountId) as RawDeveloperAccountRow;
    const session = withSession ? createSessionInTx(accountId, nowMs) : undefined;
    return {
      account: toDeveloperAccount(row),
      account_token: accountToken,
      ...(session ? { session } : {})
    };
  });

  const loginWithAccountTokenTxn = db.transaction((rawToken: unknown, nowMs: number) => {
    const row = verifyAccountTokenInDb(rawToken);
    const session = createSessionInTx(row.account_id, nowMs);
    return { account: toDeveloperAccount(row), session };
  });

  const createSessionTxn = db.transaction((accountId: string, nowMs: number) => {
    const raw = stmtFindAccountById.get(accountId) as RawDeveloperAccountRow | undefined;
    if (!raw) {
      throw new AccountsError('NOT_FOUND', 404, 'Account not found');
    }
    assertAccountNotFrozen(raw);
    const session = createSessionInTx(accountId, nowMs);
    return { account: toDeveloperAccount(raw), session };
  });

  const rotateKeyTxn = db.transaction((accountId: string, vkId: string) => {
    const account = stmtFindAccountById.get(accountId) as RawDeveloperAccountRow | undefined;
    if (!account) {
      throw new AccountsError('NOT_FOUND', 404, 'Account not found');
    }
    assertAccountNotFrozen(account);

    const existing = stmtGetActiveKeyForPrincipal.get(vkId, accountId) as VerificationKeyListRow | undefined;
    if (!existing) {
      throw new AccountsError('NOT_FOUND', 404, 'Verification key not found or already revoked');
    }

    let privacyTier: PrivacyTier | null = null;
    if (existing.privacy_tier !== null && existing.privacy_tier !== undefined) {
      try {
        privacyTier = parseStrictPrivacyTier(existing.privacy_tier);
      } catch (err) {
        throw new AccountsError(
          'INVALID_INPUT',
          400,
          err instanceof Error ? err.message : 'Stored key has invalid privacy_tier'
        );
      }
    }

    const allowedCapabilities = parseStrictStoredStringArray(
      existing.allowed_capabilities,
      normalizeCapabilitiesList,
      'allowed_capabilities'
    );
    const allowedTiers = parseStrictStoredStringArray(
      existing.allowed_tiers,
      normalizeTiersList,
      'allowed_tiers'
    );

    const revoked = revokeVerificationKeyForPrincipal(db, vkId, accountId);
    if (!revoked) {
      throw new AccountsError('NOT_FOUND', 404, 'Verification key not found or already revoked');
    }

    const issued = issueVerificationKey(db, accountId, {
      maxUsdPerRun: existing.max_usd_per_run,
      maxUsdDaily: existing.max_usd_daily,
      expiresAt: existing.expires_at,
      allowedCapabilities,
      allowedTiers,
      privacyTier,
      encryptionKeyHex: opts.encryptionKeyHex
    });

    return {
      rotated_from_vk_id: vkId,
      vk_id: issued.vkId,
      token: issued.token,
      principal: accountId,
      max_usd_per_run: existing.max_usd_per_run,
      max_usd_daily: existing.max_usd_daily,
      expires_at: existing.expires_at,
      allowed_capabilities: allowedCapabilities,
      allowed_tiers: allowedTiers,
      privacy_tier: privacyTier
    };
  });

  const claimEphemeralGithubTrialTxn = db.transaction(
    (dedupHmac: string, nowMs: number): EphemeralGithubTrialResult => {
      const existingGrant = stmtFindTrialGrantByDedupHmac.get(dedupHmac) as TrialGrantRecord | undefined;
      if (existingGrant) {
        return {
          ok: false,
          status: 409,
          code: 'TRIAL_ALREADY_CLAIMED_GITHUB',
          error: 'A free trial has already been claimed with this GitHub account'
        };
      }

      const accountId = `acct_${randomBytes(16).toString('hex')}`;
      const accountToken = generateAccountToken();
      const tokenHash = sha256Hex(accountToken);
      const refId = `trial_grant:${accountId}`;

      stmtInsertAnonymousAccount.run(accountId, tokenHash, nowMs, nowMs);
      stmtInitAccountBalance.run(accountId);
      stmtInsertTrialGrant.run(
        accountId,
        dedupHmac,
        TRIAL_PAID_GRANT_MICROS,
        TRIAL_ZERO_COGS_GRANT_MICROS,
        refId,
        nowMs
      );
      stmtInsertLedgerTrialEntry.run(accountId, 'paid_trial', TRIAL_PAID_GRANT_MICROS, refId, nowMs);
      stmtInsertLedgerTrialEntry.run(accountId, 'zero_cogs_trial', TRIAL_ZERO_COGS_GRANT_MICROS, refId, nowMs);
      stmtCreditTrialBuckets.run(TRIAL_PAID_GRANT_MICROS, TRIAL_ZERO_COGS_GRANT_MICROS, accountId);

      const defaultPrivacyTier = opts.defaultPrivacyTier ?? null;
      const issuedKey = issueVerificationKey(db, accountId, {
        privacyTier: defaultPrivacyTier,
        encryptionKeyHex: opts.encryptionKeyHex
      });
      const session = createSessionInTx(accountId, nowMs);

      const accountRow = stmtFindAccountById.get(accountId) as RawDeveloperAccountRow;
      const grant = stmtFindTrialGrantByAccount.get(accountId) as TrialGrantRecord;

      return {
        ok: true,
        granted: true,
        account: toDeveloperAccount(accountRow),
        account_token: accountToken,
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
        session,
        grant,
        balance: {
          account_id: accountId,
          paid_micros: 0,
          beta_paid_micros: 0,
          trial_paid_micros: TRIAL_PAID_GRANT_MICROS,
          trial_zero_cogs_micros: TRIAL_ZERO_COGS_GRANT_MICROS,
          total_micros: TRIAL_PAID_GRANT_MICROS + TRIAL_ZERO_COGS_GRANT_MICROS
        }
      };
    }
  );

  const startDeviceAuthTxn = db.transaction((nowMs: number) => {
    stmtPruneDeviceCodes.run(nowMs);
    const deviceCode = randomBytes(32).toString('base64url');
    const deviceCodeHash = sha256Hex(deviceCode);
    const expiresAtMs = nowMs + deviceCodeTtlMs;
    let userCode = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = generateDeviceUserCode();
      try {
        stmtInsertDeviceCode.run(deviceCodeHash, candidate, devicePollIntervalSec, nowMs, expiresAtMs);
        userCode = candidate;
        break;
      } catch (err) {
        if (attempt === 4) throw err;
      }
    }
    return {
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: `${consolePublicUrl}/console/device`,
      verification_uri_complete: `${consolePublicUrl}/console/device?user_code=${encodeURIComponent(userCode)}`,
      expires_in: Math.floor(deviceCodeTtlMs / 1000),
      interval: devicePollIntervalSec
    };
  });

  type PollOutcome =
    | {
        ok: true;
        access_token: string;
        token_type: 'Bearer';
        vk_id: string;
        account_id: string;
      }
    | {
        ok: false;
        error: string;
        error_description: string;
        interval?: number;
      };

  const pollDeviceAuthTxn = db.transaction((rawDeviceCode: string, nowMs: number): PollOutcome => {
    const hash = sha256Hex(rawDeviceCode);
    const row = stmtGetDeviceByHash.get(hash) as DeviceCodeRow | undefined;
    if (!row || row.status === 'consumed') {
      return {
        ok: false,
        error: 'invalid_grant',
        error_description: 'Device code is invalid or already consumed'
      };
    }
    if (row.status === 'denied') {
      return {
        ok: false,
        error: 'access_denied',
        error_description: 'The authorization request was denied'
      };
    }
    if (row.status === 'expired' || row.expires_at_ms <= nowMs) {
      stmtMarkDeviceExpired.run(hash);
      return {
        ok: false,
        error: 'expired_token',
        error_description: 'The device code has expired'
      };
    }
    if (
      row.last_polled_at_ms !== null &&
      nowMs - row.last_polled_at_ms < row.interval_sec * 1000
    ) {
      stmtTouchDevicePoll.run(nowMs, hash);
      return {
        ok: false,
        error: 'slow_down',
        error_description: 'Polling too frequently',
        interval: row.interval_sec
      };
    }
    if (row.status === 'pending') {
      stmtTouchDevicePoll.run(nowMs, hash);
      return {
        ok: false,
        error: 'authorization_pending',
        error_description: 'Waiting for developer approval'
      };
    }
    if (row.status === 'approved') {
      if (!row.account_id) {
        return {
          ok: false,
          error: 'invalid_grant',
          error_description: 'Approved device code missing account'
        };
      }
      const acctRow = stmtFindAccountById.get(row.account_id) as RawDeveloperAccountRow | undefined;
      if (!acctRow || acctRow.frozen_at_ms !== null) {
        stmtMarkDeviceExpired.run(hash);
        return {
          ok: false,
          error: 'access_denied',
          error_description: 'Account is frozen'
        };
      }
      let bounds: ParsedKeyBounds = {
        maxUsdPerRun: null,
        maxUsdDaily: null,
        expiresAt: null,
        allowedCapabilities: null,
        allowedTiers: null,
        privacyTier: opts.defaultPrivacyTier ?? null
      };
      if (row.caveats_json !== null) {
        try {
          bounds = parseStoredDeviceCaveats(row.caveats_json);
        } catch {
          stmtMarkDeviceExpired.run(hash);
          return {
            ok: false,
            error: 'invalid_grant',
            error_description: 'Device authorization caveats are invalid'
          };
        }
      }
      const consumed = stmtConsumeApprovedDevice.run(nowMs, nowMs, hash, nowMs);
      if (consumed.changes !== 1) {
        return {
          ok: false,
          error: 'invalid_grant',
          error_description: 'Device code is invalid or already consumed'
        };
      }
      const issued = issueVerificationKey(db, row.account_id, {
        maxUsdPerRun: bounds.maxUsdPerRun,
        maxUsdDaily: bounds.maxUsdDaily,
        expiresAt: bounds.expiresAt,
        allowedCapabilities: bounds.allowedCapabilities,
        allowedTiers: bounds.allowedTiers,
        privacyTier: bounds.privacyTier,
        encryptionKeyHex: opts.encryptionKeyHex
      });
      return {
        ok: true,
        access_token: issued.token,
        token_type: 'Bearer',
        vk_id: issued.vkId,
        account_id: row.account_id
      };
    }
    return {
      ok: false,
      error: 'invalid_grant',
      error_description: 'Device code is invalid'
    };
  });

  function getBalanceSerialized(accountId: string, nowMs: number): SerializedAccountBalance {
    const bal = opts.billingLedger.getBalance(accountId, { nowMs });
    return serializeBalance(bal, accountId);
  }

  function listKeys(accountId: string): AccountKeySummary[] {
    const validId = assertValidAccountId(accountId);
    const rows = stmtListKeys.all(validId) as VerificationKeyListRow[];
    return rows.map((row) => ({
      vk_id: row.vk_id,
      principal: row.principal,
      max_usd_per_run: row.max_usd_per_run,
      max_usd_daily: row.max_usd_daily,
      expires_at: row.expires_at,
      allowed_capabilities: safeParseKeyStringArrayForDisplay(
        row.allowed_capabilities,
        row.vk_id,
        'allowed_capabilities'
      ),
      allowed_tiers: safeParseKeyStringArrayForDisplay(
        row.allowed_tiers,
        row.vk_id,
        'allowed_tiers'
      ),
      privacy_tier:
        row.privacy_tier === 'green' || row.privacy_tier === 'yellow' || row.privacy_tier === 'red'
          ? row.privacy_tier
          : null,
      reputation_weight: row.reputation_weight,
      revoked_at: row.revoked_at,
      created_at: row.created_at
    }));
  }

  function getAccountHistory(accountId: string, limit = 50): AccountHistoryEntry[] {
    const validId = assertValidAccountId(accountId);
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(200, Math.max(1, limit)) : 50;
    return stmtAccountHistory.all(validId, safeLimit) as AccountHistoryEntry[];
  }

  return {
    createAnonymousAccount(options: { createSession?: boolean } = {}) {
      const nowMs = currentNowMs();
      const created = createAnonymousAccountTxn.immediate(Boolean(options.createSession), nowMs);
      return {
        ...created,
        balance: getBalanceSerialized(created.account.account_id, nowMs)
      };
    },

    authenticateAccountToken(rawToken: unknown): DeveloperAccount {
      return toDeveloperAccount(verifyAccountTokenInDb(rawToken));
    },

    loginWithAccountToken(rawToken: unknown) {
      const nowMs = currentNowMs();
      const { account, session } = loginWithAccountTokenTxn.immediate(rawToken, nowMs);
      return {
        account,
        balance: getBalanceSerialized(account.account_id, nowMs),
        session
      };
    },

    claimEphemeralGithubTrial(input: {
      github_id?: unknown;
      github_profile?: unknown;
      [key: string]: unknown;
    }): EphemeralGithubTrialResult {
      if (dedupPepper.length === 0) {
        return {
          ok: false,
          status: 503,
          code: 'TRIAL_DEDUP_NOT_CONFIGURED',
          error: 'Trial deduplication pepper is not configured'
        };
      }
      const githubId =
        typeof input.github_id === 'number' && Number.isSafeInteger(input.github_id)
          ? String(input.github_id)
          : typeof input.github_id === 'string'
            ? input.github_id.trim()
            : '';
      if (githubId.length === 0 || githubId.length > 64) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_INPUT',
          error: 'github_id must be a non-empty string'
        };
      }
      const nowMs = currentNowMs();
      const profile = parseGithubProfile(input.github_profile ?? input);
      const elig = evaluateGithubProfileInRam(githubId, profile, nowMs);
      if (!elig.eligible) {
        return {
          ok: false,
          status: 403,
          code: elig.code,
          error: elig.reason
        };
      }
      const dedupHmac = computeTrialDedupHmac(dedupPepper, 'github', githubId);
      return claimEphemeralGithubTrialTxn.immediate(dedupHmac, nowMs);
    },

    getAccountDashboard(accountId: string, historyLimit = 50) {
      const validId = assertValidAccountId(accountId);
      const raw = stmtFindAccountById.get(validId) as RawDeveloperAccountRow | undefined;
      if (!raw) {
        throw new AccountsError('NOT_FOUND', 404, 'Account not found');
      }
      const account = toDeveloperAccount(raw);
      const nowMs = currentNowMs();
      return {
        account,
        balance: getBalanceSerialized(validId, nowMs),
        trial: opts.trialFaucet ? opts.trialFaucet.getAccountTrialStatus(validId, nowMs) : null,
        stripe_live_billing_enabled: Boolean(opts.stripeLiveBillingEnabled),
        keys: listKeys(validId),
        history: getAccountHistory(validId, historyLimit)
      };
    },

    getAccountById(accountId: string): DeveloperAccount | null {
      const validId = assertValidAccountId(accountId);
      const raw = stmtFindAccountById.get(validId) as RawDeveloperAccountRow | undefined;
      return raw ? toDeveloperAccount(raw) : null;
    },

    createSession(accountId: string) {
      const validId = assertValidAccountId(accountId);
      const nowMs = currentNowMs();
      const { account, session } = createSessionTxn.immediate(validId, nowMs);
      return {
        account,
        balance: getBalanceSerialized(validId, nowMs),
        session
      };
    },

    resolveSession(rawToken: unknown) {
      if (typeof rawToken !== 'string' || rawToken.trim().length === 0) {
        throw new AccountsError('UNAUTHORIZED', 401, 'Invalid session');
      }
      const nowMs = currentNowMs();
      const hash = sha256Hex(rawToken.trim());
      const row = stmtResolveSession.get(hash, nowMs) as
        | (RawDeveloperAccountRow & { session_created_at_ms: number; session_expires_at_ms: number })
        | undefined;
      if (!row) {
        throw new AccountsError('UNAUTHORIZED', 401, 'Session is invalid or expired');
      }
      assertAccountNotFrozen(row);
      const account = toDeveloperAccount(row);
      return {
        account,
        balance: getBalanceSerialized(account.account_id, nowMs),
        session: {
          created_at_ms: row.session_created_at_ms,
          expires_at_ms: row.session_expires_at_ms
        }
      };
    },

    revokeSession(rawToken: unknown): boolean {
      if (typeof rawToken !== 'string' || rawToken.trim().length === 0) return false;
      const hash = sha256Hex(rawToken.trim());
      const res = stmtRevokeSession.run(currentNowMs(), hash);
      return res.changes > 0;
    },

    listKeys,

    mintKey(accountId: string, boundsInput: KeyBoundsInput = {}) {
      const validId = assertValidAccountId(accountId);
      const account = stmtFindAccountById.get(validId) as RawDeveloperAccountRow | undefined;
      if (!account) {
        throw new AccountsError('NOT_FOUND', 404, 'Account not found');
      }
      assertAccountNotFrozen(account);
      const bounds = parseKeyBounds(boundsInput);
      const effectivePrivacyTier =
        boundsInput.privacy_tier === undefined ? (opts.defaultPrivacyTier ?? null) : bounds.privacyTier;
      try {
        const issued = issueVerificationKey(db, validId, {
          maxUsdPerRun: bounds.maxUsdPerRun,
          maxUsdDaily: bounds.maxUsdDaily,
          expiresAt: bounds.expiresAt,
          allowedCapabilities: bounds.allowedCapabilities,
          allowedTiers: bounds.allowedTiers,
          privacyTier: effectivePrivacyTier,
          encryptionKeyHex: opts.encryptionKeyHex
        });
        return {
          vk_id: issued.vkId,
          token: issued.token,
          principal: validId,
          max_usd_per_run: bounds.maxUsdPerRun,
          max_usd_daily: bounds.maxUsdDaily,
          expires_at: bounds.expiresAt,
          allowed_capabilities: bounds.allowedCapabilities,
          allowed_tiers: bounds.allowedTiers,
          privacy_tier: effectivePrivacyTier
        };
      } catch (err) {
        throw new AccountsError(
          'INVALID_INPUT',
          400,
          err instanceof Error ? err.message : 'Failed to issue verification key'
        );
      }
    },

    rotateKey(accountId: string, vkId: unknown) {
      const validId = assertValidAccountId(accountId);
      if (typeof vkId !== 'string' || !VK_ID_RE.test(vkId) || vkId.startsWith('402r_')) {
        throw new AccountsError('INVALID_INPUT', 400, 'Invalid vk_id');
      }
      return rotateKeyTxn.immediate(validId, vkId);
    },

    attenuateKey(accountId: string, input: KeyBoundsInput & { token?: unknown }) {
      const validId = assertValidAccountId(accountId);
      const account = stmtFindAccountById.get(validId) as RawDeveloperAccountRow | undefined;
      if (!account) {
        throw new AccountsError('NOT_FOUND', 404, 'Account not found');
      }
      assertAccountNotFrozen(account);
      if (typeof input.token !== 'string' || input.token.trim().length === 0) {
        throw new AccountsError('INVALID_INPUT', 400, 'token is required');
      }
      const rawToken = input.token.trim();
      const nowMs = currentNowMs();
      const resolved = resolveToken(db, `Bearer ${rawToken}`, {
        nowMs,
        encryptionKeyHex: opts.encryptionKeyHex
      });
      if (!resolved || resolved.authKind !== 'vk_macaroon' || resolved.principal !== validId) {
        throw new AccountsError(
          'FORBIDDEN',
          403,
          'Token is invalid, revoked, or does not belong to this account'
        );
      }

      const bounds = parseKeyBounds(input);
      const caveats: MacaroonCaveat[] = [];
      if (bounds.maxUsdPerRun !== null) {
        caveats.push({ type: 'max_usd_per_run', value: bounds.maxUsdPerRun });
      }
      if (bounds.maxUsdDaily !== null) {
        caveats.push({ type: 'max_usd_daily', value: bounds.maxUsdDaily });
      }
      if (bounds.expiresAt !== null) {
        caveats.push({ type: 'expires_at', value: bounds.expiresAt });
      }
      if (bounds.allowedCapabilities !== null) {
        caveats.push({ type: 'capabilities', value: bounds.allowedCapabilities });
      }
      if (bounds.allowedTiers !== null) {
        caveats.push({ type: 'tiers', value: bounds.allowedTiers });
      }
      if (bounds.privacyTier !== null) {
        caveats.push({ type: 'privacy_tier', value: bounds.privacyTier });
      }
      if (caveats.length === 0) {
        throw new AccountsError(
          'INVALID_INPUT',
          400,
          'At least one caveat is required to attenuate a key'
        );
      }

      let attenuatedToken: string;
      try {
        attenuatedToken = attenuateMacaroon(rawToken, caveats);
      } catch (err) {
        if (err instanceof MacaroonError) {
          throw new AccountsError('INVALID_INPUT', 400, err.message);
        }
        throw err;
      }

      // Re-verify against DB root bounds to ensure monotonicity against root_key limits
      const verified = resolveToken(db, `Bearer ${attenuatedToken}`, {
        nowMs,
        encryptionKeyHex: opts.encryptionKeyHex
      });
      if (!verified || verified.principal !== validId) {
        throw new AccountsError(
          'INVALID_INPUT',
          400,
          'Attenuated caveats must strictly narrow the parent key bounds and not be expired'
        );
      }

      return {
        vk_id: verified.vkId,
        token: attenuatedToken,
        effective: {
          max_usd_per_run: verified.maxUsdPerRun,
          max_usd_daily: verified.maxUsdDaily,
          expires_at: verified.expiresAt,
          allowed_capabilities: verified.allowedCapabilities,
          allowed_tiers: verified.allowedTiers,
          privacy_tier: verified.privacyTier
        }
      };
    },

    revokeKey(accountId: string, vkId: unknown) {
      const validId = assertValidAccountId(accountId);
      if (typeof vkId !== 'string' || !VK_ID_RE.test(vkId) || vkId.startsWith('402r_')) {
        throw new AccountsError('INVALID_INPUT', 400, 'Invalid vk_id');
      }
      const revoked = revokeVerificationKeyForPrincipal(db, vkId, validId);
      if (!revoked) {
        throw new AccountsError('NOT_FOUND', 404, 'Verification key not found or already revoked');
      }
      return { vk_id: vkId, revoked: true };
    },

    getAccountHistory,

    startDeviceAuth() {
      return startDeviceAuthTxn.immediate(currentNowMs());
    },

    lookupDeviceByUserCode(rawUserCode: unknown) {
      const normalized = normalizeDeviceUserCode(rawUserCode);
      const row = stmtLookupDeviceByUserCode.get(normalized) as
        | { user_code: string; status: string; expires_at_ms: number; created_at_ms: number }
        | undefined;
      if (!row) return null;
      const nowMs = currentNowMs();
      return {
        user_code: row.user_code,
        status: row.status === 'pending' && row.expires_at_ms <= nowMs ? 'expired' : row.status,
        expires_at_ms: row.expires_at_ms,
        created_at_ms: row.created_at_ms
      };
    },

    approveDeviceAuth(input: KeyBoundsInput & { user_code: unknown; account_id: unknown }) {
      const accountId = assertValidAccountId(input.account_id);
      const account = stmtFindAccountById.get(accountId) as RawDeveloperAccountRow | undefined;
      if (!account) {
        throw new AccountsError('NOT_FOUND', 404, 'Account not found');
      }
      assertAccountNotFrozen(account);
      const userCode = normalizeDeviceUserCode(input.user_code);
      const bounds = parseKeyBounds(input);
      const nowMs = currentNowMs();
      const updated = stmtApproveDeviceCode.run(
        accountId,
        JSON.stringify(bounds),
        nowMs,
        userCode,
        nowMs
      );
      if (updated.changes !== 1) {
        throw new AccountsError('NOT_FOUND', 404, 'Device code is invalid, expired, or already handled');
      }
      return { user_code: userCode, status: 'approved' as const };
    },

    denyDeviceAuth(input: { user_code: unknown; account_id: unknown }) {
      const accountId = assertValidAccountId(input.account_id);
      const account = stmtFindAccountById.get(accountId) as RawDeveloperAccountRow | undefined;
      if (!account) {
        throw new AccountsError('NOT_FOUND', 404, 'Account not found');
      }
      const userCode = normalizeDeviceUserCode(input.user_code);
      const nowMs = currentNowMs();
      const updated = stmtDenyDeviceCode.run(accountId, userCode, nowMs);
      if (updated.changes !== 1) {
        throw new AccountsError('NOT_FOUND', 404, 'Device code is invalid, expired, or already handled');
      }
      return { user_code: userCode, status: 'denied' as const };
    },

    pollDeviceAuth(rawDeviceCode: unknown): PollOutcome {
      if (typeof rawDeviceCode !== 'string' || rawDeviceCode.trim().length === 0) {
        return {
          ok: false,
          error: 'invalid_grant',
          error_description: 'device_code is required'
        };
      }
      return pollDeviceAuthTxn.immediate(rawDeviceCode.trim(), currentNowMs());
    }
  };
}

export type AccountsService = ReturnType<typeof createAccountsService>;
