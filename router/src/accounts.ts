import { createHash, randomBytes } from 'node:crypto';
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
  type MacaroonCaveat
} from './macaroon.js';
import type { BillingLedger, AccountBalance } from './billing/ledger.js';
import { parseGithubProfile, type ParsedGithubProfile, type TrialFaucet } from './billing/trial-faucet.js';

export type AccountsErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'LIVE_BILLING_ENABLED'
  | 'ACCOUNT_FROZEN'
  | 'RATE_LIMITED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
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
  email: string;
  github_id: string | null;
  github_login: string | null;
  trial_granted_at_ms: number | null;
  trial_grant_method: string | null;
  waitlist_status: string | null;
  waitlisted_at_ms: number | null;
  github_created_at_ms: number | null;
  github_public_repos: number | null;
  github_public_gists: number | null;
  github_has_public_events: boolean | null;
  github_account_type: string | null;
  github_eligibility_checked_at_ms: number | null;
  stripe_customer_id: string | null;
  frozen_at_ms: number | null;
  frozen_reason: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface RawDeveloperAccountRow {
  account_id: string;
  email: string;
  github_id: string | null;
  github_login: string | null;
  trial_granted_at_ms: number | null;
  trial_grant_method: string | null;
  waitlist_status: string | null;
  waitlisted_at_ms: number | null;
  github_created_at_ms: number | null;
  github_public_repos: number | null;
  github_public_gists: number | null;
  github_has_public_events: number | null;
  github_account_type: string | null;
  github_eligibility_checked_at_ms: number | null;
  stripe_customer_id: string | null;
  frozen_at_ms: number | null;
  frozen_reason: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

function toDeveloperAccount(row: RawDeveloperAccountRow): DeveloperAccount {
  return {
    account_id: row.account_id,
    email: row.email,
    github_id: row.github_id,
    github_login: row.github_login,
    trial_granted_at_ms: row.trial_granted_at_ms ?? null,
    trial_grant_method: row.trial_grant_method ?? null,
    waitlist_status: row.waitlist_status ?? null,
    waitlisted_at_ms: row.waitlisted_at_ms ?? null,
    github_created_at_ms: row.github_created_at_ms ?? null,
    github_public_repos: row.github_public_repos ?? null,
    github_public_gists: row.github_public_gists ?? null,
    github_has_public_events:
      row.github_has_public_events === null || row.github_has_public_events === undefined
        ? null
        : row.github_has_public_events === 1,
    github_account_type: row.github_account_type ?? null,
    github_eligibility_checked_at_ms: row.github_eligibility_checked_at_ms ?? null,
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
}

export interface ParsedKeyBounds {
  maxUsdPerRun: number | null;
  maxUsdDaily: number | null;
  expiresAt: string | null;
  allowedCapabilities: string[] | null;
  allowedTiers: string[] | null;
}

export interface AccountsServiceOptions {
  encryptionKeyHex: string;
  consolePublicUrl: string;
  billingLedger: BillingLedger;
  trialFaucet?: TrialFaucet;
  stripeLiveBillingEnabled?: boolean;
  nowMs?: () => number;
  sessionTtlMs?: number;
  magicLinkTtlMs?: number;
  magicLinkMaxPerWindow?: number;
  magicLinkWindowMs?: number;
  deviceCodeTtlMs?: number;
  devicePollIntervalSec?: number;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ACCOUNT_ID_RE = /^acct_[0-9a-f]{32}$/;
const VK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
// Excludes 0, O, 1, I, L (31 unambiguous uppercase alphanumeric chars)
const DEVICE_USER_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const DEVICE_USER_CODE_RAW_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/;

const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DEFAULT_MAGIC_LINK_TTL_MS = 15 * 60 * 1000; // 15 min
const DEFAULT_MAGIC_LINK_MAX_PER_WINDOW = 3;
const DEFAULT_MAGIC_LINK_WINDOW_MS = 15 * 60 * 1000; // 15 min
const DEFAULT_DEVICE_CODE_TTL_MS = 10 * 60 * 1000; // 10 min
const DEFAULT_DEVICE_POLL_INTERVAL_SEC = 5;
const PRUNE_BATCH_LIMIT = 100;

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new AccountsError('INVALID_INPUT', 400, 'email must be a string');
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 254 || !EMAIL_RE.test(normalized)) {
    throw new AccountsError('INVALID_INPUT', 400, 'Invalid email address');
  }
  return normalized;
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

  return {
    maxUsdPerRun,
    maxUsdDaily,
    expiresAt,
    allowedCapabilities,
    allowedTiers
  };
}

const STORED_CAVEAT_KEYS = [
  'maxUsdPerRun',
  'maxUsdDaily',
  'expiresAt',
  'allowedCapabilities',
  'allowedTiers'
] as const;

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
  if (ownKeys.length !== STORED_CAVEAT_KEYS.length) {
    throw new Error('Stored device caveats has unexpected key count');
  }
  for (const key of ownKeys) {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      throw new Error('Forbidden property in stored device caveats');
    }
  }
  for (const key of STORED_CAVEAT_KEYS) {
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

  return {
    maxUsdPerRun,
    maxUsdDaily,
    expiresAt,
    allowedCapabilities,
    allowedTiers
  };
}

function serializeBalance(bal: AccountBalance | null, accountId: string): SerializedAccountBalance {
  if (!bal) {
    return {
      account_id: accountId,
      paid_micros: 0,
      trial_paid_micros: 0,
      trial_zero_cogs_micros: 0,
      total_micros: 0
    };
  }
  return {
    account_id: bal.accountId,
    paid_micros: bal.paidMicros,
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
  reputation_weight: number;
  revoked_at: string | null;
  created_at: string;
}

export function createAccountsService(db: Database, opts: AccountsServiceOptions) {
  const currentNowMs = () => (opts.nowMs ? opts.nowMs() : Date.now());
  const sessionTtlMs = opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const magicLinkTtlMs = opts.magicLinkTtlMs ?? DEFAULT_MAGIC_LINK_TTL_MS;
  const magicLinkMaxPerWindow = opts.magicLinkMaxPerWindow ?? DEFAULT_MAGIC_LINK_MAX_PER_WINDOW;
  const magicLinkWindowMs = opts.magicLinkWindowMs ?? DEFAULT_MAGIC_LINK_WINDOW_MS;
  const deviceCodeTtlMs = opts.deviceCodeTtlMs ?? DEFAULT_DEVICE_CODE_TTL_MS;
  const devicePollIntervalSec = opts.devicePollIntervalSec ?? DEFAULT_DEVICE_POLL_INTERVAL_SEC;
  const consolePublicUrl = opts.consolePublicUrl.replace(/\/+$/, '');

  // Prepared statements
  const ACCOUNT_SELECT =
    `account_id, email, github_id, github_login, trial_granted_at_ms, trial_grant_method,
     waitlist_status, waitlisted_at_ms, github_created_at_ms, github_public_repos,
     github_public_gists, github_has_public_events, github_account_type,
     github_eligibility_checked_at_ms, stripe_customer_id, frozen_at_ms, frozen_reason,
     created_at_ms, updated_at_ms`;
  const stmtFindAccountById = db.prepare(`SELECT ${ACCOUNT_SELECT} FROM accounts WHERE account_id = ?`);
  const stmtFindAccountByEmail = db.prepare(`SELECT ${ACCOUNT_SELECT} FROM accounts WHERE email = ?`);
  const stmtFindAccountByGithubId = db.prepare(`SELECT ${ACCOUNT_SELECT} FROM accounts WHERE github_id = ?`);
  const stmtInsertAccount = db.prepare(
    `INSERT INTO accounts (account_id, email, github_id, github_login, created_at_ms, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  const stmtLinkGithubToAccount = db.prepare(
    `UPDATE accounts SET github_id = ?, github_login = ?, updated_at_ms = ?
     WHERE account_id = ? AND github_id IS NULL`
  );
  const stmtUpdateGithubLogin = db.prepare(
    `UPDATE accounts SET github_login = ?, updated_at_ms = ? WHERE account_id = ?`
  );
  const stmtUpdateGithubProfile = db.prepare(
    `UPDATE accounts
     SET github_created_at_ms = ?,
         github_public_repos = ?,
         github_public_gists = ?,
         github_has_public_events = ?,
         github_account_type = ?,
         github_eligibility_checked_at_ms = ?,
         updated_at_ms = ?
     WHERE account_id = ?`
  );
  const stmtJoinWaitlist = db.prepare(
    `UPDATE accounts
     SET waitlist_status = 'waitlisted',
         waitlisted_at_ms = COALESCE(waitlisted_at_ms, ?),
         updated_at_ms = ?
     WHERE account_id = ?`
  );
  const stmtInitAccountBalance = db.prepare(
    `INSERT OR IGNORE INTO account_balances (account_id, paid_micros, trial_paid_micros, trial_zero_cogs_micros)
     VALUES (?, 0, 0, 0)`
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
            a.email, a.github_id, a.github_login, a.trial_granted_at_ms, a.trial_grant_method,
            a.waitlist_status, a.waitlisted_at_ms, a.github_created_at_ms, a.github_public_repos,
            a.github_public_gists, a.github_has_public_events, a.github_account_type,
            a.github_eligibility_checked_at_ms, a.stripe_customer_id, a.frozen_at_ms, a.frozen_reason,
            a.created_at_ms, a.updated_at_ms
     FROM account_sessions s
     INNER JOIN accounts a ON a.account_id = s.account_id
     WHERE s.session_hash = ? AND s.revoked_at_ms IS NULL AND s.expires_at_ms > ?`
  );
  const stmtRevokeSession = db.prepare(
    `UPDATE account_sessions SET revoked_at_ms = ?
     WHERE session_hash = ? AND revoked_at_ms IS NULL`
  );

  // Magic links
  const stmtPruneMagicLinks = db.prepare(
    `DELETE FROM magic_link_tokens
     WHERE token_hash IN (
       SELECT token_hash FROM magic_link_tokens
       WHERE expires_at_ms <= ?
       LIMIT ${PRUNE_BATCH_LIMIT}
     )`
  );
  const stmtCountRecentMagicLinks = db.prepare(
    `SELECT COUNT(*) AS count, MIN(created_at_ms) AS oldest_ms
     FROM magic_link_tokens
     WHERE email = ? AND created_at_ms > ?`
  );
  const stmtInsertMagicLink = db.prepare(
    `INSERT INTO magic_link_tokens (token_hash, email, created_at_ms, expires_at_ms, used_at_ms)
     VALUES (?, ?, ?, ?, NULL)`
  );
  const stmtConsumeMagicLink = db.prepare(
    `UPDATE magic_link_tokens
     SET used_at_ms = ?
     WHERE token_hash = ? AND used_at_ms IS NULL AND expires_at_ms > ?`
  );
  const stmtGetMagicLinkEmail = db.prepare(
    'SELECT email FROM magic_link_tokens WHERE token_hash = ?'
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
            allowed_capabilities, allowed_tiers, reputation_weight, revoked_at, created_at
     FROM verification_keys
     WHERE principal = ?
     ORDER BY created_at DESC, rowid DESC`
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

  function upsertAccountByEmailInTx(normalizedEmail: string, nowMs: number): DeveloperAccount {
    const existing = stmtFindAccountByEmail.get(normalizedEmail) as RawDeveloperAccountRow | undefined;
    if (existing) {
      stmtInitAccountBalance.run(existing.account_id);
      return toDeveloperAccount(existing);
    }
    const accountId = `acct_${randomBytes(16).toString('hex')}`;
    stmtInsertAccount.run(accountId, normalizedEmail, null, null, nowMs, nowMs);
    stmtInitAccountBalance.run(accountId);
    const created = stmtFindAccountById.get(accountId) as RawDeveloperAccountRow;
    return toDeveloperAccount(created);
  }

  const upsertGithubAndCreateSessionTxn = db.transaction(
    (
      githubId: string,
      githubLogin: string,
      normalizedEmail: string,
      githubProfile: ParsedGithubProfile | null,
      nowMs: number
    ) => {
      let accountId: string;
      const existingByGh = stmtFindAccountByGithubId.get(githubId) as RawDeveloperAccountRow | undefined;
      if (existingByGh) {
        stmtUpdateGithubLogin.run(githubLogin, nowMs, existingByGh.account_id);
        stmtInitAccountBalance.run(existingByGh.account_id);
        accountId = existingByGh.account_id;
      } else {
        const byEmail = stmtFindAccountByEmail.get(normalizedEmail) as RawDeveloperAccountRow | undefined;
        if (byEmail) {
          if (byEmail.github_id !== null && byEmail.github_id !== githubId) {
            throw new AccountsError(
              'CONFLICT',
              409,
              'Email address is already linked to a different GitHub account'
            );
          }
          const linked = stmtLinkGithubToAccount.run(githubId, githubLogin, nowMs, byEmail.account_id);
          if (linked.changes !== 1) {
            throw new AccountsError(
              'CONFLICT',
              409,
              'Email address is already linked to a different GitHub account'
            );
          }
          stmtInitAccountBalance.run(byEmail.account_id);
          accountId = byEmail.account_id;
        } else {
          accountId = `acct_${randomBytes(16).toString('hex')}`;
          stmtInsertAccount.run(accountId, normalizedEmail, githubId, githubLogin, nowMs, nowMs);
          stmtInitAccountBalance.run(accountId);
        }
      }

      if (githubProfile !== null) {
        stmtUpdateGithubProfile.run(
          githubProfile.createdAtMs,
          githubProfile.publicRepos,
          githubProfile.publicGists,
          githubProfile.hasPublicEvents,
          githubProfile.accountType,
          nowMs,
          nowMs,
          accountId
        );
      }

      const freshAccount = toDeveloperAccount(stmtFindAccountById.get(accountId) as RawDeveloperAccountRow);
      assertAccountNotFrozen(freshAccount);
      const session = createSessionInTx(accountId, nowMs);
      return { account: freshAccount, session };
    }
  );

  const createSessionTxn = db.transaction((accountId: string, nowMs: number) => {
    const raw = stmtFindAccountById.get(accountId) as RawDeveloperAccountRow | undefined;
    if (!raw) {
      throw new AccountsError('NOT_FOUND', 404, 'Account not found');
    }
    assertAccountNotFrozen(raw);
    const session = createSessionInTx(accountId, nowMs);
    return { account: toDeveloperAccount(raw), session };
  });

  const joinWaitlistTxn = db.transaction((accountId: string, nowMs: number) => {
    const raw = stmtFindAccountById.get(accountId) as RawDeveloperAccountRow | undefined;
    if (!raw) {
      throw new AccountsError('NOT_FOUND', 404, 'Account not found');
    }
    stmtJoinWaitlist.run(nowMs, nowMs, accountId);
    const updated = toDeveloperAccount(stmtFindAccountById.get(accountId) as RawDeveloperAccountRow);
    return {
      account: updated,
      waitlist_status: 'waitlisted' as const,
      waitlisted_at_ms: updated.waitlisted_at_ms ?? nowMs
    };
  });

  const createMagicLinkTxn = db.transaction((normalizedEmail: string, nowMs: number) => {
    stmtPruneMagicLinks.run(nowMs);
    const windowStart = nowMs - magicLinkWindowMs;
    const recent = stmtCountRecentMagicLinks.get(normalizedEmail, windowStart) as {
      count: number;
      oldest_ms: number | null;
    };
    if (recent.count >= magicLinkMaxPerWindow) {
      const oldest = recent.oldest_ms ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + magicLinkWindowMs - nowMs) / 1000));
      throw new AccountsError(
        'RATE_LIMITED',
        429,
        'Too many magic link requests for this email',
        { retryAfterSec }
      );
    }
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(rawToken);
    const expiresAtMs = nowMs + magicLinkTtlMs;
    stmtInsertMagicLink.run(tokenHash, normalizedEmail, nowMs, expiresAtMs);
    return { token: rawToken, email: normalizedEmail, expires_at_ms: expiresAtMs };
  });

  const consumeMagicLinkTxn = db.transaction((rawToken: string, nowMs: number) => {
    const tokenHash = sha256Hex(rawToken);
    const updated = stmtConsumeMagicLink.run(nowMs, tokenHash, nowMs);
    if (updated.changes !== 1) {
      throw new AccountsError('UNAUTHORIZED', 401, 'Magic link is invalid, expired, or already used');
    }
    const row = stmtGetMagicLinkEmail.get(tokenHash) as { email: string } | undefined;
    if (!row) {
      throw new AccountsError('UNAUTHORIZED', 401, 'Magic link is invalid');
    }
    const account = upsertAccountByEmailInTx(row.email, nowMs);
    assertAccountNotFrozen(account);
    const session = createSessionInTx(account.account_id, nowMs);
    return { account, session };
  });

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
        allowedTiers: null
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
      allowed_capabilities: row.allowed_capabilities ? (JSON.parse(row.allowed_capabilities) as string[]) : null,
      allowed_tiers: row.allowed_tiers ? (JSON.parse(row.allowed_tiers) as string[]) : null,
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
    oauthGithubLogin(input: {
      github_id: unknown;
      github_login: unknown;
      email: unknown;
      github_profile?: unknown;
    }) {
      const githubId = typeof input.github_id === 'number'
        ? String(input.github_id)
        : typeof input.github_id === 'string'
          ? input.github_id.trim()
          : '';
      if (githubId.length === 0 || githubId.length > 64) {
        throw new AccountsError('INVALID_INPUT', 400, 'github_id must be a non-empty string');
      }
      const githubLogin = typeof input.github_login === 'string' ? input.github_login.trim() : '';
      if (githubLogin.length === 0 || githubLogin.length > 128) {
        throw new AccountsError('INVALID_INPUT', 400, 'github_login must be a non-empty string');
      }
      const normalizedEmail = normalizeEmail(input.email);
      const githubProfile = parseGithubProfile(input.github_profile);
      const nowMs = currentNowMs();
      const { account: initialAccount, session } = upsertGithubAndCreateSessionTxn.immediate(
        githubId,
        githubLogin,
        normalizedEmail,
        githubProfile,
        nowMs
      );

      let trialClaim = null;
      if (opts.trialFaucet) {
        try {
          trialClaim = opts.trialFaucet.tryGrantGithubTrial(initialAccount.account_id, nowMs);
        } catch {
          trialClaim = null;
        }
      }

      const freshRow = stmtFindAccountById.get(initialAccount.account_id) as RawDeveloperAccountRow | undefined;
      const account = freshRow ? toDeveloperAccount(freshRow) : initialAccount;
      return {
        account,
        balance: getBalanceSerialized(account.account_id, nowMs),
        session,
        ...(trialClaim ? { trial_claim: trialClaim } : {})
      };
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

    joinWaitlist(accountId: string) {
      const validId = assertValidAccountId(accountId);
      if (opts.stripeLiveBillingEnabled === true) {
        throw new AccountsError('LIVE_BILLING_ENABLED', 409, 'Live USD billing is already enabled');
      }
      return joinWaitlistTxn.immediate(validId, currentNowMs());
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

    createMagicLink(rawEmail: unknown) {
      const normalizedEmail = normalizeEmail(rawEmail);
      return createMagicLinkTxn.immediate(normalizedEmail, currentNowMs());
    },

    consumeMagicLink(rawToken: unknown) {
      if (typeof rawToken !== 'string' || rawToken.trim().length === 0) {
        throw new AccountsError('UNAUTHORIZED', 401, 'Magic link token is required');
      }
      const nowMs = currentNowMs();
      const { account, session } = consumeMagicLinkTxn.immediate(rawToken.trim(), nowMs);
      return {
        account,
        balance: getBalanceSerialized(account.account_id, nowMs),
        session
      };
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
      try {
        const issued = issueVerificationKey(db, validId, {
          maxUsdPerRun: bounds.maxUsdPerRun,
          maxUsdDaily: bounds.maxUsdDaily,
          expiresAt: bounds.expiresAt,
          allowedCapabilities: bounds.allowedCapabilities,
          allowedTiers: bounds.allowedTiers,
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
          allowed_tiers: bounds.allowedTiers
        };
      } catch (err) {
        throw new AccountsError(
          'INVALID_INPUT',
          400,
          err instanceof Error ? err.message : 'Failed to issue verification key'
        );
      }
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
          allowed_tiers: verified.allowedTiers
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
      const account = stmtFindAccountById.get(accountId) as DeveloperAccount | undefined;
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
