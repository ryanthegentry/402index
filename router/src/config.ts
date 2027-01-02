import { createHmac } from 'node:crypto';
import { getAddress as checksumAddress } from 'viem';
import { join } from 'node:path';
import type { PrivacyTier } from './macaroon.js';
import {
  DEFAULT_BACKUP_INTERVAL_MS,
  DEFAULT_CHECK_INTERVAL_MS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_INITIAL_DELAY_MS,
  DEFAULT_RETRY_BACKOFF_MS,
  DEFAULT_VERIFY_INTERVAL_MS,
  REQUIRED_BACKUP_ENV,
  parsePositiveIntMs
} from './backup.js';
import { parseEd25519PrivateKey } from './receipts.js';
import {
  DEFAULT_SPREAD_BPS,
  DEFAULT_ZERO_COGS_FEE_MICROS,
  MAX_SPREAD_BPS,
  MAX_ZERO_COGS_FEE_MICROS
} from './billing/pricing.js';
import {
  assertStripeBootSafety,
  DEFAULT_STRIPE_OVERAGE_METER_EVENT_NAME,
  isLiveStripeKey
} from './billing/stripe-plans.js';
import { assertX402TopupBootSafety } from './routes/x402-topup.js';
import {
  assertZapriteBootSafety,
  DEFAULT_ZAPRITE_API_BASE,
  DEFAULT_ZAPRITE_MAX_PACK_USD,
  DEFAULT_ZAPRITE_WEBHOOK_SIGNATURE_HEADER,
  MAX_ZAPRITE_PACK_USD,
  MIN_ZAPRITE_PACK_USD
} from './billing/zaprite.js';
import { usdToMicros } from './spend-caps.js';
import { validateInternalBaseUrl } from './vendors/safe-fetch.js';

export { assertStripeBootSafety, assertX402TopupBootSafety, assertZapriteBootSafety, isLiveStripeKey };

export interface BackupConfig {
  enabled: boolean;
  configured: boolean;
  missingEnv: string[];
  repository: string;
  password: string;
  awsAccessKeyId: string;
  awsSecretAccessKey: string;
  awsDefaultRegion: string;
  awsRegion: string;
  awsSessionToken: string;
  sslCertFile: string;
  sslCertDir: string;
  initialDelayMs: number;
  checkIntervalMs: number;
  backupIntervalMs: number;
  verifyIntervalMs: number;
  retryBackoffMs: number;
  commandTimeoutMs: number;
  pathEnv: string;
}

export interface PrivyConfig {
  appId: string;
  appSecret: string;
  authorizationKey: string;
  baseWalletId: string;
  tempoWalletId: string;
  timeoutMs: number;
}

export interface RouterZeroCogsKeys {
  openMeteoCommercialApiKey: string;
  dataGovApiKey: string;
  usptoApiKey: string;
  epoConsumerKey: string;
  epoConsumerSecret: string;
  samGovApiKey: string;
  ukCompaniesHouseKey: string;
  nvdApiKey: string;
  blsApiKey: string;
  eiaApiKey: string;
  wtoApiKey: string;
  githubAdvisoryToken: string;
  unpaywallEmail: string;
}

export interface BreezConfig {
  apiKey: string;
  mnemonic: string;
  storageDir: string;
  maxFeeSats: number;
  maxFeeBps: number;
  configured: boolean;
}

export interface RouterConfig {
  port: number;
  dataDir: string;
  stateKeyHex: string;
  stripeSecretKey: string;
  settlementAdapter: 'breez-spark' | 'mock';
  breez: BreezConfig;
  maxSatsPerJob: number;
  maxTotalSats: number;
  stateTtlSeconds: number;
  provenFallbacks: string[];
  routeOrder: string[];
  // 'reject' serves only MCP 2026-07-28. 'stateless' also serves 2025-era
  // clients, where the SDK's legacy shim fulfils input_required with real
  // server→client elicitation and handler re-entry — the same handler code
  // serving both eras. Every deployed client today is 2025-era.
  legacyMode: 'reject' | 'stateless';
  // 'required' rejects any /mcp request without a valid bearer token and is
  // mandatory for any non-loopback bind — the settlement path must never sit
  // on an open port unauthenticated.
  authMode: 'required' | 'off';
  bindHost: string;
  // per-principal cap defaults; a token row may override per token. Defaults
  // equal the global caps, so nothing changes until a deployment sets them.
  principalMaxSatsPerJob: number;
  principalMaxTotalSats: number;
  // minutes between scheduled credential-recovery passes; 0 disables
  retryIntervalMinutes: number;
  // public base URL of this deployment (setup redirects + mcp add snippet);
  // empty falls back to the requesting host
  publicUrl: string;
  // public base URL of the developer console on 402index (default https://402index.io)
  consolePublicUrl: string;
  // Host-header allow-list for /mcp; empty allows any host
  allowedHosts: string[];
  // Optional CORS allow-list for /v1/* and /mcp (empty => '*')
  corsAllowedOrigins: string[];
  // Authenticated Bearer per-IP rate limit ceiling per minute (default 1200, range 1..100000)
  authIpRateLimitMax: number;
  // Operator bearer secret for /admin/* endpoints; empty or whitespace-only fails closed (503)
  adminSecret: string;
  // Shared bearer secret for /internal/outcomes; empty or whitespace-only fails closed (503)
  internalSecret: string;
  // Base URL for the 402index API (default https://402index.io/api/v1)
  indexApiBase: string;
  // Upstream timeout in milliseconds for MCP discover directory fetches (default 3500, range 100..5000)
  mcpDiscoverTimeoutMs: number;
  // Optional Redis URL for multi-replica SpendCapStore (default '' -> SQLite)
  redisUrl: string;
  // Optional commercial Open-Meteo API key (omits Open-Meteo wrappers when empty)
  openMeteoCommercialApiKey: string;
  // Optional Wave 1C/3B $0-COGS API keys & contact email (all default to ''; never required at boot)
  zeroCogsKeys: RouterZeroCogsKeys;
  // Per-job absorbed USD COGS loss ceiling across failover hops (default 1.0, range 0..2000)
  maxFailoverLossUsd: number;
  // Rolling-24h per-principal refund-abuse count cap (default 10)
  maxDailyRefundCount: number;
  // Rolling-24h per-principal refund-abuse USD cap (default 25, max 2000)
  maxDailyRefundUsd: number;
  // Spend reservation TTL in milliseconds (default 300_000, max 86_400_000)
  reservationTtlMs: number;
  // Bilateral Ed25519-signed Merkle delivery receipts (default false when both env vars unset)
  receiptsEnabled: boolean;
  // Ed25519 PKCS8 private key (PEM, \n-escaped PEM, or base64 DER) for signing receipt STHs
  receiptSigningKey: string;
  // Automated restic backup + weekly verify configuration
  backup: BackupConfig;
  // Optional Privy server-wallet signer configuration (Base + Tempo)
  privy: PrivyConfig;
  // Tempo Mainnet JSON-RPC endpoint (default https://rpc.tempo.xyz)
  tempoRpcUrl: string;
  // Opt-in Track 2 commercial wholesale vendor keys loaded from VENDOR_KEY_[A-Z0-9_]+
  vendorKeys: Record<string, string>;
  // Optional server-side HMAC-SHA256 salt for opaque vendor tenant identifiers (e.g. Exa userIdentifier)
  privacyTenantSalt: string;
  // Optional rotation epoch for opaque vendor tenant identifiers (default '0')
  privacyTenantEpoch: string;
  // Optional default privacy_tier applied to newly minted keys when omitted ('' -> null / unrestricted)
  defaultPrivacyTier: PrivacyTier | null;
  // Optional self-hosted Docling internal base URL (e.g. http://docling.railway.internal:5001)
  doclingBaseUrl: string;
  // Reseller spread in basis points (default 500 = 5%, range 0..10000)
  spreadBps: number;
  // Default zero-COGS fee in micro-USD (default 2000 = $0.002, range 1..1000000)
  zeroCogsFeeMicros: number;
  // Opt-in flag enabling live Stripe billing & live SetupIntent verification (default false)
  stripeLiveBillingEnabled: boolean;
  // Explicit fintech counsel sign-off required alongside STRIPE_LIVE_BILLING_ENABLED=true for live Stripe keys
  fintechCounselSignedOff: boolean;
  // Non-production test-mode Stripe billing flag (default false; forbidden in NODE_ENV=production or with live keys)
  stripeTestBillingEnabled: boolean;
  // Stripe webhook endpoint signing secret (trimmed; empty fails closed 503)
  stripeWebhookSecret: string;
  // Optional Stripe Price IDs for monthly plans and metered overages
  stripePriceStarter: string;
  stripePriceBuilder: string;
  stripePriceScale: string;
  stripePriceOverage: string;
  // Stripe Billing Meter event name for micro-USD overage reporting
  stripeOverageMeterEventName: string;
  // Opt-in retry interval (ms) for failed overage meter events; 0 disables background timer
  stripeOverageRetryIntervalMs: number;
  // Global UTC-day paid-trial COGS circuit breaker cap in USD (default 25, range 0..50)
  trialDailyCogsCapUsd: number;
  // Integer micro-USD equivalent of trialDailyCogsCapUsd
  trialDailyCogsCapMicros: number;
  // Server-side HMAC-SHA256 pepper for trial_grants.dedup_hmac (optional at boot; fails closed 503 on trial claims when unset)
  trialDedupPepper: string;
  // Global closed-beta redemption cap across invite codes + verified provider domains (default 50, range 1..10000)
  betaMaxRedemptions: number;
  // Feature-flagged closed-loop Base USDC x402 top-up endpoint (default false)
  x402TopupEnabled: boolean;
  // Destination EVM address receiving Base USDC top-up payments (checksummed when enabled)
  x402TopupPayTo: string;
  // x402 facilitator base URL (trailing slashes stripped)
  x402FacilitatorUrl: string;
  // Optional Bearer API key for authenticating to the x402 facilitator
  x402FacilitatorApiKey: string;
  // Opt-in zero-PII Zaprite Bitcoin/Lightning/Stablecoin top-ups (default false)
  zapriteTopupEnabled: boolean;
  // Zaprite API Bearer key (always loaded for secret redaction)
  zapriteApiKey: string;
  // Zaprite API base URL (default https://api.zaprite.com, trailing slashes stripped)
  zapriteApiBase: string;
  // Path secret token for POST /webhooks/zaprite/:token (always loaded for secret redaction)
  zapriteWebhookToken: string;
  // Optional HMAC-SHA256 signing secret for Zaprite webhooks (always loaded for secret redaction)
  zapriteWebhookHmacSecret: string;
  // Header name carrying HMAC signature (default x-zaprite-signature, lowercased)
  zapriteWebhookSignatureHeader: string;
  // Optional Zaprite custom checkout ID
  zapriteCustomCheckoutId: string;
  // Optional Zaprite organization ID pinned on orders & webhooks
  zapriteOrgId: string;
  // Maximum single Zaprite top-up pack / custom amount in whole USD (5..2000, default 500)
  zapriteMaxPackUsd: number;
  // Structured secret-redacted stdout access logging (default true in NODE_ENV=production, else false)
  accessLogEnabled: boolean;
}

const VENDOR_KEY_ENV_RE = /^VENDOR_KEY_[A-Z0-9_]+$/;

const DEFAULT_INDEX_API_BASE = 'https://402index.io/api/v1';
export const DEFAULT_CONSOLE_PUBLIC_URL = 'https://402index.io';
export const DEFAULT_TEMPO_RPC_URL = 'https://rpc.tempo.xyz';
const DEFAULT_MAX_DAILY_REFUND_COUNT = 10;
const DEFAULT_MAX_DAILY_REFUND_USD = 25;
const DEFAULT_RESERVATION_TTL_MS = 300_000;
const MAX_DAILY_REFUND_USD_CEILING = 2000;
export const DEFAULT_MAX_FAILOVER_LOSS_USD = 1.0;
export const MAX_FAILOVER_LOSS_USD_CEILING = 2000;
export const DEFAULT_STRIPE_OVERAGE_RETRY_INTERVAL_MS = 60_000;
const MAX_RESERVATION_TTL_MS = 86_400_000;
export const DEFAULT_PRIVY_SIGNER_TIMEOUT_MS = 20_000;
export const MAX_PRIVY_SIGNER_TIMEOUT_MS = 120_000;
export const DEFAULT_TRIAL_DAILY_COGS_CAP_USD = 25;
export const MAX_TRIAL_DAILY_COGS_CAP_USD = 50;
export const DEFAULT_BETA_MAX_REDEMPTIONS = 50;
export const MAX_BETA_MAX_REDEMPTIONS = 10_000;
export const DEFAULT_AUTH_IP_RATE_LIMIT_MAX = 1200;
export const MAX_AUTH_IP_RATE_LIMIT_MAX = 100_000;
export const DEFAULT_MCP_DISCOVER_TIMEOUT_MS = 3_500;
export const MIN_MCP_DISCOVER_TIMEOUT_MS = 100;
export const MAX_MCP_DISCOVER_TIMEOUT_MS = 5_000;

function parseCorsAllowedOrigins(raw: string | undefined): string[] {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of trimmed.split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new Error(`ROUTER_CORS_ALLOWED_ORIGINS contains invalid origin "${entry}"`);
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      !parsed.hostname ||
      parsed.origin === 'null'
    ) {
      throw new Error(`ROUTER_CORS_ALLOWED_ORIGINS must contain valid http(s) origins (got "${entry}")`);
    }
    if (!seen.has(parsed.origin)) {
      seen.add(parsed.origin);
      out.push(parsed.origin);
    }
  }
  return out;
}

function parseStrictBooleanFlag(
  raw: string | undefined,
  envName: string,
  defaultValue: boolean
): boolean {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return defaultValue;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  throw new Error(`${envName} must be "true" or "false"`);
}

function parseTrialDailyCogsCapUsd(raw: string | undefined): number {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return DEFAULT_TRIAL_DAILY_COGS_CAP_USD;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0 || n > MAX_TRIAL_DAILY_COGS_CAP_USD) {
    throw new Error(
      `TRIAL_DAILY_COGS_CAP_USD must be a finite number between 0 and ${MAX_TRIAL_DAILY_COGS_CAP_USD}`
    );
  }
  return n;
}

function parseRedisUrl(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('REDIS_URL must be a valid redis:// or rediss:// URL with a non-empty hostname');
  }
  if ((parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') || parsed.hostname.length === 0) {
    throw new Error('REDIS_URL must be a valid redis:// or rediss:// URL with a non-empty hostname');
  }
  return trimmed;
}

function parseStrictIntRange(
  raw: string | undefined,
  envName: string,
  defaultValue: number,
  minValue: number,
  maxValue: number
): number {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return defaultValue;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${envName} must be an integer between ${minValue} and ${maxValue}`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < minValue || n > maxValue) {
    throw new Error(`${envName} must be an integer between ${minValue} and ${maxValue}`);
  }
  return n;
}

function parseStrictPositiveInt(
  raw: string | undefined,
  envName: string,
  defaultValue: number,
  maxValue?: number
): number {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return defaultValue;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${envName} must be a positive integer`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n <= 0 || (maxValue !== undefined && n > maxValue)) {
    throw new Error(
      maxValue !== undefined
        ? `${envName} must be a positive integer <= ${maxValue}`
        : `${envName} must be a positive integer`
    );
  }
  return n;
}

function parseStrictPositiveUsd(
  raw: string | undefined,
  envName: string,
  defaultValue: number,
  maxValue: number
): number {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return defaultValue;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0 || n > maxValue) {
    throw new Error(`${envName} must be a positive finite number <= ${maxValue}`);
  }
  return n;
}

function parseNonNegativeUsdRange(
  raw: string | undefined,
  envName: string,
  defaultValue: number,
  maxValue: number
): number {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return defaultValue;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0 || n > maxValue) {
    throw new Error(`${envName} must be a finite number between 0 and ${maxValue}`);
  }
  return n;
}

function parseHttpUrl(raw: string | undefined, envName: string, defaultValue: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return defaultValue;
  const cleaned = trimmed.replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error(`${envName} must be a valid http(s) URL (got "${trimmed}")`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${envName} must use http: or https: scheme (got "${parsed.protocol}")`);
  }
  return cleaned;
}

function parseIndexApiBase(raw: string | undefined): string {
  return parseHttpUrl(raw, 'ROUTER_INDEX_API_BASE', DEFAULT_INDEX_API_BASE);
}

function parseTempoRpcUrl(raw: string | undefined): string {
  return parseHttpUrl(raw, 'TEMPO_RPC_URL', DEFAULT_TEMPO_RPC_URL);
}

function parseConsolePublicUrl(raw: string | undefined): string {
  return parseHttpUrl(raw, 'CONSOLE_PUBLIC_URL', DEFAULT_CONSOLE_PUBLIC_URL);
}

function parseDefaultPrivacyTier(raw: string | undefined): PrivacyTier | null {
  const trimmed = (raw ?? '').trim().toLowerCase();
  if (trimmed === '') return null;
  if (trimmed === 'green' || trimmed === 'yellow' || trimmed === 'red') {
    return trimmed;
  }
  throw new Error('ROUTER_DEFAULT_PRIVACY_TIER must be "", "green", "yellow", or "red"');
}

function parsePrivacyTenantEpoch(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return '0';
  if (trimmed.length > 64 || /[\r\n\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new Error('PRIVACY_TENANT_EPOCH must be <= 64 printable characters');
  }
  return trimmed;
}

/**
 * Resolves the effective privacy tenant HMAC salt for redaction and domain-separated tenant IDs.
 * Uses PRIVACY_TENANT_SALT when explicitly configured, falling back to an HKDF-style HMAC
 * derived from ROUTER_STATE_KEY. Note: config.privacyTenantSalt remains strictly bound to
 * PRIVACY_TENANT_SALT so Exa registration continues to fail closed when PRIVACY_TENANT_SALT is unset.
 */
export function resolveEffectivePrivacyTenantSalt(
  config: Pick<RouterConfig, 'privacyTenantSalt' | 'stateKeyHex'>
): string {
  const explicit = typeof config.privacyTenantSalt === 'string' ? config.privacyTenantSalt.trim() : '';
  if (explicit.length > 0) return explicit;
  return createHmac('sha256', Buffer.from(config.stateKeyHex, 'hex'))
    .update('402index-router:privacy-tenant-salt:v1', 'utf8')
    .digest('hex');
}

export function loadPrivyConfig(env: NodeJS.ProcessEnv = process.env): PrivyConfig {
  return {
    appId: (env.PRIVY_APP_ID ?? '').trim(),
    appSecret: (env.PRIVY_APP_SECRET ?? '').trim(),
    authorizationKey: (env.PRIVY_AUTHORIZATION_KEY ?? '').trim(),
    baseWalletId: (env.PRIVY_BASE_WALLET_ID ?? '').trim(),
    tempoWalletId: (env.PRIVY_TEMPO_WALLET_ID ?? '').trim(),
    timeoutMs: parseStrictPositiveInt(
      env.PRIVY_SIGNER_TIMEOUT_MS,
      'PRIVY_SIGNER_TIMEOUT_MS',
      DEFAULT_PRIVY_SIGNER_TIMEOUT_MS,
      MAX_PRIVY_SIGNER_TIMEOUT_MS
    )
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RouterConfig {
  const stateKeyHex = env.ROUTER_STATE_KEY || '';
  if (!/^[0-9a-fA-F]{64}$/.test(stateKeyHex)) {
    throw new Error('ROUTER_STATE_KEY must be 64 hex chars (openssl rand -hex 32)');
  }
  const authMode = env.ROUTER_AUTH_MODE === 'required' ? 'required' : 'off';
  const bindHost = env.ROUTER_BIND_HOST || '127.0.0.1';
  if (authMode !== 'required' && !['127.0.0.1', 'localhost', '::1'].includes(bindHost)) {
    throw new Error(
      `ROUTER_BIND_HOST=${bindHost} is non-loopback but ROUTER_AUTH_MODE is not 'required' — ` +
        'refusing to expose the settlement path on an open port without bearer auth'
    );
  }
  const dataDir = env.ROUTER_DATA_DIR || join(import.meta.dirname, '..', 'data');
  const maxSatsPerJob = Number(env.ROUTER_MAX_SATS_PER_JOB || 2000);
  const maxTotalSats = Number(env.ROUTER_MAX_TOTAL_SATS || 20000);
  const rawSettlementAdapter = (env.SETTLEMENT_ADAPTER ?? '').trim();
  let settlementAdapter: 'breez-spark' | 'mock';
  if (rawSettlementAdapter === '' || rawSettlementAdapter === 'breez-spark') {
    settlementAdapter = 'breez-spark';
  } else if (rawSettlementAdapter === 'mock') {
    settlementAdapter = 'mock';
  } else if (rawSettlementAdapter === 'golem' || rawSettlementAdapter === 'golem-http') {
    console.warn(
      `[config] Legacy SETTLEMENT_ADAPTER="${rawSettlementAdapter}" is deprecated and coerced to "breez-spark"`
    );
    settlementAdapter = 'breez-spark';
  } else {
    throw new Error(
      `Unsupported SETTLEMENT_ADAPTER "${rawSettlementAdapter}" (expected "breez-spark" or "mock")`
    );
  }
  const breezApiKey = (env.BREEZ_API_KEY ?? '').trim();
  const breezMnemonic = (env.BREEZ_MNEMONIC ?? '').trim();
  const breezStorageDir = (env.BREEZ_STORAGE_DIR ?? '').trim() || join(dataDir, 'breez');
  const breezMaxFeeSats = parseStrictIntRange(
    env.BREEZ_MAX_FEE_SATS,
    'BREEZ_MAX_FEE_SATS',
    15,
    0,
    10_000
  );
  const breezMaxFeeBps = parseStrictIntRange(
    env.BREEZ_MAX_FEE_BPS,
    'BREEZ_MAX_FEE_BPS',
    500,
    0,
    5000
  );
  const breez: BreezConfig = {
    apiKey: breezApiKey,
    mnemonic: breezMnemonic,
    storageDir: breezStorageDir,
    maxFeeSats: breezMaxFeeSats,
    maxFeeBps: breezMaxFeeBps,
    configured: breezApiKey.length > 0 && breezMnemonic.length > 0
  };

  const receiptSigningKey = (env.ROUTER_RECEIPT_SIGNING_KEY ?? '').trim();
  const rawReceiptsEnabled = (env.ROUTER_RECEIPTS_ENABLED ?? '').trim();
  let receiptsEnabled: boolean;
  if (rawReceiptsEnabled === '') {
    receiptsEnabled = receiptSigningKey.length > 0;
  } else if (rawReceiptsEnabled === 'true') {
    receiptsEnabled = true;
  } else if (rawReceiptsEnabled === 'false') {
    receiptsEnabled = false;
  } else {
    throw new Error('ROUTER_RECEIPTS_ENABLED must be "true" or "false"');
  }
  if (receiptsEnabled) {
    if (receiptSigningKey.length > 0) {
      parseEd25519PrivateKey(receiptSigningKey);
    } else if (env.NODE_ENV === 'production') {
      throw new Error(
        'ROUTER_RECEIPT_SIGNING_KEY is required when ROUTER_RECEIPTS_ENABLED=true in production'
      );
    }
  }
  const backupEnabled = env.BACKUP_ENABLED === 'true';
  const missingBackupEnv = REQUIRED_BACKUP_ENV.filter(
    (key) => typeof env[key] !== 'string' || env[key]!.trim() === ''
  );
  const backup: BackupConfig = {
    enabled: backupEnabled,
    configured: backupEnabled && missingBackupEnv.length === 0,
    missingEnv: missingBackupEnv,
    repository: String(env.RESTIC_REPOSITORY || '').trim(),
    password: String(env.RESTIC_PASSWORD || ''),
    awsAccessKeyId: String(env.AWS_ACCESS_KEY_ID || '').trim(),
    awsSecretAccessKey: String(env.AWS_SECRET_ACCESS_KEY || ''),
    awsDefaultRegion: String(env.AWS_DEFAULT_REGION || '').trim(),
    awsRegion: String(env.AWS_REGION || '').trim(),
    awsSessionToken: String(env.AWS_SESSION_TOKEN || '').trim(),
    sslCertFile: String(env.SSL_CERT_FILE || '').trim(),
    sslCertDir: String(env.SSL_CERT_DIR || '').trim(),
    initialDelayMs: parsePositiveIntMs(env.BACKUP_INITIAL_DELAY_MS, DEFAULT_INITIAL_DELAY_MS),
    checkIntervalMs: parsePositiveIntMs(env.BACKUP_CHECK_INTERVAL_MS, DEFAULT_CHECK_INTERVAL_MS),
    backupIntervalMs: parsePositiveIntMs(env.BACKUP_INTERVAL_MS, DEFAULT_BACKUP_INTERVAL_MS),
    verifyIntervalMs: parsePositiveIntMs(env.BACKUP_VERIFY_INTERVAL_MS, DEFAULT_VERIFY_INTERVAL_MS),
    retryBackoffMs: parsePositiveIntMs(env.BACKUP_RETRY_BACKOFF_MS, DEFAULT_RETRY_BACKOFF_MS),
    commandTimeoutMs: parsePositiveIntMs(env.BACKUP_COMMAND_TIMEOUT_MS, DEFAULT_COMMAND_TIMEOUT_MS),
    pathEnv: env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
  };

  const privy = loadPrivyConfig(env);
  const vendorKeys: Record<string, string> = {};
  for (const [key, rawVal] of Object.entries(env)) {
    if (!VENDOR_KEY_ENV_RE.test(key)) continue;
    if (typeof rawVal !== 'string') continue;
    const trimmed = rawVal.trim();
    if (trimmed.length > 0) {
      vendorKeys[key] = trimmed;
    }
  }
  const privacyTenantSalt = (env.PRIVACY_TENANT_SALT ?? '').trim();
  const privacyTenantEpoch = parsePrivacyTenantEpoch(env.PRIVACY_TENANT_EPOCH);
  const defaultPrivacyTier = parseDefaultPrivacyTier(env.ROUTER_DEFAULT_PRIVACY_TIER);
  const doclingBaseUrlRaw = (env.DOCLING_BASE_URL ?? '').trim().replace(/\/+$/, '');
  const doclingBaseUrl = doclingBaseUrlRaw.length > 0 ? validateInternalBaseUrl(doclingBaseUrlRaw).toString().replace(/\/+$/, '') : '';

  const stripeLiveBillingEnabled = parseStrictBooleanFlag(
    env.STRIPE_LIVE_BILLING_ENABLED,
    'STRIPE_LIVE_BILLING_ENABLED',
    false
  );
  const fintechCounselSignedOff = parseStrictBooleanFlag(
    env.FINTECH_COUNSEL_SIGNED_OFF,
    'FINTECH_COUNSEL_SIGNED_OFF',
    false
  );
  const stripeTestBillingEnabled = parseStrictBooleanFlag(
    env.STRIPE_TEST_BILLING_ENABLED,
    'STRIPE_TEST_BILLING_ENABLED',
    false
  );
  const stripeSecretKey = (env.STRIPE_SECRET_KEY ?? '').trim();
  const stripeWebhookSecret = (env.STRIPE_WEBHOOK_SECRET ?? '').trim();
  const stripePriceStarter = (env.STRIPE_PRICE_STARTER ?? '').trim();
  const stripePriceBuilder = (env.STRIPE_PRICE_BUILDER ?? '').trim();
  const stripePriceScale = (env.STRIPE_PRICE_SCALE ?? '').trim();
  const stripePriceOverage = (env.STRIPE_PRICE_OVERAGE ?? '').trim();
  const stripeOverageMeterEventName =
    (env.STRIPE_OVERAGE_METER_EVENT_NAME ?? '').trim() || DEFAULT_STRIPE_OVERAGE_METER_EVENT_NAME;
  const stripeBillingActive = stripeLiveBillingEnabled || stripeTestBillingEnabled;
  const defaultOverageRetryIntervalMs =
    stripeBillingActive && stripePriceOverage.length > 0
      ? DEFAULT_STRIPE_OVERAGE_RETRY_INTERVAL_MS
      : 0;
  const stripeOverageRetryIntervalMs = parseStrictIntRange(
    env.STRIPE_OVERAGE_RETRY_INTERVAL_MS,
    'STRIPE_OVERAGE_RETRY_INTERVAL_MS',
    defaultOverageRetryIntervalMs,
    0,
    86_400_000
  );
  const openMeteoCommercialApiKey = (env.OPEN_METEO_COMMERCIAL_API_KEY ?? '').trim();
  const zeroCogsKeys: RouterZeroCogsKeys = {
    openMeteoCommercialApiKey,
    dataGovApiKey: (env.DATA_GOV_API_KEY ?? '').trim(),
    usptoApiKey: (env.USPTO_API_KEY ?? '').trim(),
    epoConsumerKey: (env.EPO_CONSUMER_KEY ?? '').trim(),
    epoConsumerSecret: (env.EPO_CONSUMER_SECRET ?? '').trim(),
    samGovApiKey: (env.SAM_GOV_API_KEY ?? '').trim(),
    ukCompaniesHouseKey: (env.UK_COMPANIES_HOUSE_KEY ?? '').trim(),
    nvdApiKey: (env.NVD_API_KEY ?? '').trim(),
    blsApiKey: (env.BLS_API_KEY ?? '').trim(),
    eiaApiKey: (env.EIA_API_KEY ?? '').trim(),
    wtoApiKey: (env.WTO_API_KEY ?? '').trim(),
    githubAdvisoryToken: (env.GITHUB_ADVISORY_TOKEN ?? '').trim(),
    unpaywallEmail: (env.UNPAYWALL_EMAIL ?? '').trim()
  };
  const maxFailoverLossUsd = parseNonNegativeUsdRange(
    env.ROUTER_MAX_FAILOVER_LOSS_USD,
    'ROUTER_MAX_FAILOVER_LOSS_USD',
    DEFAULT_MAX_FAILOVER_LOSS_USD,
    MAX_FAILOVER_LOSS_USD_CEILING
  );
  const trialDailyCogsCapUsd = parseTrialDailyCogsCapUsd(env.TRIAL_DAILY_COGS_CAP_USD);
  const trialDailyCogsCapMicros = usdToMicros(trialDailyCogsCapUsd, { allowZero: true });
  const trialDedupPepper = (env.TRIAL_DEDUP_PEPPER ?? '').trim();
  const betaMaxRedemptions = parseStrictIntRange(
    env.BETA_MAX_REDEMPTIONS,
    'BETA_MAX_REDEMPTIONS',
    DEFAULT_BETA_MAX_REDEMPTIONS,
    1,
    MAX_BETA_MAX_REDEMPTIONS
  );
  const x402TopupEnabled = parseStrictBooleanFlag(
    env.X402_TOPUP_ENABLED,
    'X402_TOPUP_ENABLED',
    false
  );
  const x402TopupPayToRaw = (env.X402_TOPUP_PAY_TO ?? '').trim();
  const x402FacilitatorUrl = (env.X402_FACILITATOR_URL ?? '').trim().replace(/\/+$/, '');
  const x402FacilitatorApiKey = (env.X402_FACILITATOR_API_KEY ?? '').trim();

  const zapriteTopupEnabled = parseStrictBooleanFlag(
    env.ZAPRITE_TOPUP_ENABLED,
    'ZAPRITE_TOPUP_ENABLED',
    false
  );
  const zapriteApiKey = (env.ZAPRITE_API_KEY ?? '').trim();
  const zapriteApiBaseRaw = (env.ZAPRITE_API_BASE ?? '').trim().replace(/\/+$/, '');
  const zapriteApiBase = zapriteApiBaseRaw.length > 0 ? zapriteApiBaseRaw : DEFAULT_ZAPRITE_API_BASE;
  const zapriteWebhookToken = (env.ZAPRITE_WEBHOOK_TOKEN ?? '').trim();
  const zapriteWebhookHmacSecret = (env.ZAPRITE_WEBHOOK_HMAC_SECRET ?? '').trim();
  const zapriteWebhookSigRaw = (env.ZAPRITE_WEBHOOK_SIGNATURE_HEADER ?? '').trim().toLowerCase();
  const zapriteWebhookSignatureHeader =
    zapriteWebhookSigRaw.length > 0 ? zapriteWebhookSigRaw : DEFAULT_ZAPRITE_WEBHOOK_SIGNATURE_HEADER;
  const zapriteCustomCheckoutId = (env.ZAPRITE_CUSTOM_CHECKOUT_ID ?? '').trim();
  const zapriteOrgId = (env.ZAPRITE_ORG_ID ?? '').trim();
  const zapriteMaxPackUsd = parseStrictIntRange(
    env.ZAPRITE_MAX_PACK_USD,
    'ZAPRITE_MAX_PACK_USD',
    DEFAULT_ZAPRITE_MAX_PACK_USD,
    MIN_ZAPRITE_PACK_USD,
    MAX_ZAPRITE_PACK_USD
  );
  const accessLogEnabled = parseStrictBooleanFlag(
    env.ROUTER_ACCESS_LOG,
    'ROUTER_ACCESS_LOG',
    env.NODE_ENV === 'production'
  );

  const cfg: RouterConfig = {
    port: Number(env.ROUTER_PORT || env.PORT || 4402),
    dataDir,
    stateKeyHex,
    stripeSecretKey,
    settlementAdapter,
    breez,
    maxSatsPerJob,
    maxTotalSats,
    stateTtlSeconds: Number(env.ROUTER_STATE_TTL_SECONDS || 90),
    provenFallbacks: (env.ROUTER_PROVEN_FALLBACKS || '').split(',').map((s) => s.trim()).filter(Boolean),
    routeOrder: (env.ROUTER_ROUTE_ORDER || 'saas-reseller,direct-x402,direct-mpp,direct-l402,l402space').split(',').map((s) => s.trim()).filter(Boolean),
    legacyMode: env.ROUTER_LEGACY_MODE === 'stateless' ? 'stateless' : 'reject',
    authMode,
    bindHost,
    principalMaxSatsPerJob: Number(env.ROUTER_PRINCIPAL_MAX_SATS_PER_JOB || maxSatsPerJob),
    principalMaxTotalSats: Number(env.ROUTER_PRINCIPAL_MAX_TOTAL_SATS || maxTotalSats),
    retryIntervalMinutes: Number(env.ROUTER_RETRY_INTERVAL_MINUTES || 0),
    publicUrl: env.ROUTER_PUBLIC_URL || '',
    consolePublicUrl: parseConsolePublicUrl(env.CONSOLE_PUBLIC_URL),
    allowedHosts: (env.ROUTER_ALLOWED_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean),
    corsAllowedOrigins: parseCorsAllowedOrigins(env.ROUTER_CORS_ALLOWED_ORIGINS),
    authIpRateLimitMax: parseStrictIntRange(
      env.ROUTER_AUTH_IP_RATE_LIMIT_MAX,
      'ROUTER_AUTH_IP_RATE_LIMIT_MAX',
      DEFAULT_AUTH_IP_RATE_LIMIT_MAX,
      1,
      MAX_AUTH_IP_RATE_LIMIT_MAX
    ),
    adminSecret: env.ROUTER_ADMIN_SECRET || '',
    internalSecret: env.ROUTER_INTERNAL_SECRET || '',
    indexApiBase: parseIndexApiBase(env.ROUTER_INDEX_API_BASE),
    mcpDiscoverTimeoutMs: parseStrictIntRange(
      env.ROUTER_MCP_DISCOVER_TIMEOUT_MS,
      'ROUTER_MCP_DISCOVER_TIMEOUT_MS',
      DEFAULT_MCP_DISCOVER_TIMEOUT_MS,
      MIN_MCP_DISCOVER_TIMEOUT_MS,
      MAX_MCP_DISCOVER_TIMEOUT_MS
    ),
    redisUrl: parseRedisUrl(env.REDIS_URL),
    openMeteoCommercialApiKey,
    zeroCogsKeys,
    maxFailoverLossUsd,
    maxDailyRefundCount: parseStrictPositiveInt(
      env.ROUTER_MAX_DAILY_REFUND_COUNT,
      'ROUTER_MAX_DAILY_REFUND_COUNT',
      DEFAULT_MAX_DAILY_REFUND_COUNT
    ),
    maxDailyRefundUsd: parseStrictPositiveUsd(
      env.ROUTER_MAX_DAILY_REFUND_USD,
      'ROUTER_MAX_DAILY_REFUND_USD',
      DEFAULT_MAX_DAILY_REFUND_USD,
      MAX_DAILY_REFUND_USD_CEILING
    ),
    reservationTtlMs: parseStrictPositiveInt(
      env.ROUTER_RESERVATION_TTL_MS,
      'ROUTER_RESERVATION_TTL_MS',
      DEFAULT_RESERVATION_TTL_MS,
      MAX_RESERVATION_TTL_MS
    ),
    receiptsEnabled,
    receiptSigningKey,
    backup,
    privy,
    tempoRpcUrl: parseTempoRpcUrl(env.TEMPO_RPC_URL),
    vendorKeys,
    privacyTenantSalt,
    privacyTenantEpoch,
    defaultPrivacyTier,
    doclingBaseUrl,
    spreadBps: parseStrictIntRange(
      env.ROUTER_SPREAD_BPS,
      'ROUTER_SPREAD_BPS',
      DEFAULT_SPREAD_BPS,
      0,
      MAX_SPREAD_BPS
    ),
    zeroCogsFeeMicros: parseStrictIntRange(
      env.ROUTER_ZERO_COGS_FEE_MICROS,
      'ROUTER_ZERO_COGS_FEE_MICROS',
      DEFAULT_ZERO_COGS_FEE_MICROS,
      1,
      MAX_ZERO_COGS_FEE_MICROS
    ),
    stripeLiveBillingEnabled,
    fintechCounselSignedOff,
    stripeTestBillingEnabled,
    stripeWebhookSecret,
    stripePriceStarter,
    stripePriceBuilder,
    stripePriceScale,
    stripePriceOverage,
    stripeOverageMeterEventName,
    stripeOverageRetryIntervalMs,
    trialDailyCogsCapUsd,
    trialDailyCogsCapMicros,
    trialDedupPepper,
    betaMaxRedemptions,
    x402TopupEnabled,
    x402TopupPayTo: x402TopupPayToRaw,
    x402FacilitatorUrl,
    x402FacilitatorApiKey,
    zapriteTopupEnabled,
    zapriteApiKey,
    zapriteApiBase,
    zapriteWebhookToken,
    zapriteWebhookHmacSecret,
    zapriteWebhookSignatureHeader,
    zapriteCustomCheckoutId,
    zapriteOrgId,
    zapriteMaxPackUsd,
    accessLogEnabled
  };
  assertStripeBootSafety(cfg, env);
  assertX402TopupBootSafety(cfg, env);
  assertZapriteBootSafety(cfg, env);
  if (cfg.x402TopupEnabled) {
    cfg.x402TopupPayTo = checksumAddress(cfg.x402TopupPayTo);
  }
  return cfg;
}
