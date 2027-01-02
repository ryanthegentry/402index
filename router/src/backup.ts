import { spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { resolveEffectivePrivacyTenantSalt, type RouterConfig } from './config.js';
import {
  runSnapshotInWorker,
  type RunSnapshotInWorkerOptions,
  type SnapshotResult
} from './backup-snapshot-worker.js';

export const DEFAULT_SNAPSHOT_PATH = '/tmp/router-backup.db';
export const DEFAULT_RESTIC_CACHE_DIR = '/tmp/restic-cache';
export const RESTIC_HOST = 'router';
export const RESTIC_TAG = 'router';
export const MIN_TMP_HEADROOM_BYTES = 512 * 1024 * 1024; // 512 MiB
export const BACKUP_STALE_HOURS = 36;
export const BACKUP_STALE_MS = BACKUP_STALE_HOURS * 3_600_000;

export const DEFAULT_INITIAL_DELAY_MS = 300_000; // 5 min
export const DEFAULT_CHECK_INTERVAL_MS = 3_600_000; // 1 h
export const DEFAULT_BACKUP_INTERVAL_MS = 86_400_000; // 24 h
export const DEFAULT_VERIFY_INTERVAL_MS = 604_800_000; // 7 d
export const DEFAULT_RETRY_BACKOFF_MS = 3_600_000; // 1 h
export const DEFAULT_COMMAND_TIMEOUT_MS = 1_800_000; // 30 min

const MAX_TIMER_MS = 2_147_483_647;
const MAX_CAPTURE_BYTES = 64 * 1024;
const DEFAULT_KILL_GRACE_MS = 5_000;
const RETENTION_ROW_LIMIT = 200;

export const REQUIRED_BACKUP_ENV = [
  'RESTIC_REPOSITORY',
  'RESTIC_PASSWORD',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY'
] as const;

const OPTIONAL_RESTIC_ENV = [
  'AWS_DEFAULT_REGION',
  'AWS_REGION',
  'AWS_SESSION_TOKEN',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR'
] as const;

const SECRET_ENV_KEYS = [
  'RESTIC_PASSWORD',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'RESTIC_REPOSITORY',
  'ROUTER_ADMIN_SECRET',
  'ROUTER_INTERNAL_SECRET',
  'ROUTER_STATE_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'X402_FACILITATOR_API_KEY',
  'ZAPRITE_API_KEY',
  'ZAPRITE_WEBHOOK_TOKEN',
  'ZAPRITE_WEBHOOK_HMAC_SECRET',
  'BREEZ_API_KEY',
  'BREEZ_MNEMONIC',
  'REDIS_URL',
  'ROUTER_RECEIPT_SIGNING_KEY',
  'PRIVY_APP_SECRET',
  'PRIVY_AUTHORIZATION_KEY',
  'OPEN_METEO_COMMERCIAL_API_KEY',
  'DATA_GOV_API_KEY',
  'USPTO_API_KEY',
  'EPO_CONSUMER_KEY',
  'EPO_CONSUMER_SECRET',
  'SAM_GOV_API_KEY',
  'UK_COMPANIES_HOUSE_KEY',
  'NVD_API_KEY',
  'BLS_API_KEY',
  'EIA_API_KEY',
  'WTO_API_KEY',
  'GITHUB_ADVISORY_TOKEN',
  'TRIAL_DEDUP_PEPPER',
  'PRIVACY_TENANT_SALT'
] as const;

const VENDOR_KEY_ENV_RE = /^VENDOR_KEY_[A-Z0-9_]+$/;
const REMOTE_REPO_SCHEME = /^(?:s3|sftp|rest|b2|azure|gs|rclone|https?):/i;

export interface PublicBackupStatus {
  enabled: boolean;
  in_progress: boolean;
  last_success_at: string | null;
  age_hours: number | null;
  stale: boolean;
  last_lock_ms: number | null;
  last_bytes: number | null;
  last_snapshot_id: string | null;
  last_error: string | null;
  consecutive_failures: number;
  last_verify_at: string | null;
  last_verify_ok: boolean | null;
}

export const EMPTY_PUBLIC_BACKUP_STATUS: Readonly<PublicBackupStatus> = Object.freeze({
  enabled: false,
  in_progress: false,
  last_success_at: null,
  age_hours: null,
  stale: false,
  last_lock_ms: null,
  last_bytes: null,
  last_snapshot_id: null,
  last_error: null,
  consecutive_failures: 0,
  last_verify_at: null,
  last_verify_ok: null
});

export interface BackupRunResult {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  snapshotId?: string | null;
  bytes?: number | null;
  lockHeldMs?: number | null;
  durationMs?: number | null;
  error?: string;
}

export interface VerifyRunResult {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  snapshotCount?: number | null;
  durationMs?: number | null;
  error?: string;
}

export interface ScheduledTickResult {
  ranBackup: boolean;
  ranVerify: boolean;
}

export interface BackupControllerOverrides {
  dbPath?: string;
  snapshotPath?: string;
  cacheDir?: string;
  statSyncFn?: typeof fs.statSync;
  statfsSyncFn?: (p: string) => { bavail: number; bsize: number };
  unlinkSyncFn?: typeof fs.unlinkSync;
  snapshotFn?: (opts: RunSnapshotInWorkerOptions) => Promise<SnapshotResult>;
  spawnFn?: typeof spawn;
  killGraceMs?: number;
  now?: () => number;
  runBackup?: () => Promise<BackupRunResult>;
  runVerify?: () => Promise<VerifyRunResult>;
}

export interface BackupControllerDeps extends BackupControllerOverrides {
  db: Database;
  config: RouterConfig;
}

export interface BackupController {
  start(): void;
  stop(): void;
  isRunning(): boolean;
  runBackup(): Promise<BackupRunResult>;
  runVerify(): Promise<VerifyRunResult>;
  runScheduledTick(): Promise<ScheduledTickResult>;
  getPublicStatus(): PublicBackupStatus;
}

export function parsePositiveIntMs(raw: unknown, defaultValue: number): number {
  if (raw === undefined || raw === null) return defaultValue;
  const trimmed = String(raw).trim();
  if (trimmed === '') return defaultValue;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || !Number.isFinite(n) || n <= 0 || n >= MAX_TIMER_MS) {
    return defaultValue;
  }
  return n;
}

export function constantTimeSecretEqual(candidate: string, expected: string): boolean {
  if (typeof candidate !== 'string' || typeof expected !== 'string') return false;
  if (expected.trim().length === 0) return false;
  const a = createHash('sha256').update(candidate, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export function buildResticEnv(
  env: Record<string, string | undefined> = {},
  { cacheDir = DEFAULT_RESTIC_CACHE_DIR }: { cacheDir?: string } = {}
): Record<string, string> {
  const source = env || {};
  const resolvedCacheDir = path.resolve(cacheDir);
  if (resolvedCacheDir !== '/tmp' && !resolvedCacheDir.startsWith('/tmp/')) {
    throw new Error(`RESTIC_CACHE_DIR must be under /tmp (got ${resolvedCacheDir})`);
  }

  const childEnv: Record<string, string> = {
    PATH: source.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    TMPDIR: '/tmp',
    RESTIC_CACHE_DIR: resolvedCacheDir,
    RESTIC_REPOSITORY: String(source.RESTIC_REPOSITORY || '').trim(),
    RESTIC_PASSWORD: String(source.RESTIC_PASSWORD || ''),
    AWS_ACCESS_KEY_ID: String(source.AWS_ACCESS_KEY_ID || '').trim(),
    AWS_SECRET_ACCESS_KEY: String(source.AWS_SECRET_ACCESS_KEY || '')
  };

  for (const key of OPTIONAL_RESTIC_ENV) {
    const val = source[key];
    if (typeof val === 'string' && val.trim() !== '') {
      childEnv[key] = val.trim();
    }
  }

  return childEnv;
}

function addSecretToken(secretValues: Set<string>, val: unknown, minLen = 1): void {
  if (typeof val !== 'string') return;
  const trimmed = val.trim();
  if (trimmed.length < minLen) return;
  if (val.length >= minLen) secretValues.add(val);
  secretValues.add(trimmed);
  try {
    if (val.length >= minLen) secretValues.add(encodeURIComponent(val));
    secretValues.add(encodeURIComponent(trimmed));
  } catch {
    // ignore invalid surrogate sequences
  }
}

function addRepoRedactionTokens(repo: unknown, secretValues: Set<string>): void {
  if (typeof repo !== 'string') return;
  const trimmed = repo.trim();
  if (!trimmed || !REMOTE_REPO_SCHEME.test(trimmed)) return;

  const stripped = trimmed.replace(/^(?:s3|sftp|rest|b2|azure|gs|rclone):/i, '');
  if (stripped && stripped !== trimmed) {
    addSecretToken(secretValues, stripped, 3);
  }

  let parsed: URL | null = null;
  try {
    if (/^https?:\/\//i.test(stripped)) {
      parsed = new URL(stripped);
    } else if (stripped && !stripped.startsWith('/') && stripped.includes('/')) {
      parsed = new URL(`https://${stripped}`);
    }
  } catch {
    parsed = null;
  }

  if (!parsed) return;

  if (parsed.username) {
    addSecretToken(secretValues, parsed.username, 1);
    try {
      addSecretToken(secretValues, decodeURIComponent(parsed.username), 1);
    } catch {
      // ignore
    }
  }
  if (parsed.password) {
    addSecretToken(secretValues, parsed.password, 1);
    try {
      addSecretToken(secretValues, decodeURIComponent(parsed.password), 1);
    } catch {
      // ignore
    }
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (parsed.origin && parsed.origin !== 'null') {
    addSecretToken(secretValues, `${parsed.origin}${parsed.pathname}`, 3);
    addSecretToken(secretValues, `${parsed.origin}${cleanPath}`, 3);
    addSecretToken(secretValues, parsed.origin, 3);
  }
  if (parsed.host) {
    addSecretToken(secretValues, `${parsed.host}${parsed.pathname}`, 3);
    addSecretToken(secretValues, `${parsed.host}${cleanPath}`, 3);
    addSecretToken(secretValues, parsed.host, 3);
  }
  if (parsed.hostname) {
    addSecretToken(secretValues, `${parsed.hostname}${parsed.pathname}`, 3);
    addSecretToken(secretValues, `${parsed.hostname}${cleanPath}`, 3);
    addSecretToken(secretValues, parsed.hostname, 3);
  }

  const firstSeg = parsed.pathname.split('/').filter(Boolean)[0];
  if (firstSeg) {
    addSecretToken(secretValues, firstSeg, 3);
    try {
      addSecretToken(secretValues, decodeURIComponent(firstSeg), 3);
    } catch {
      // ignore
    }
  }
}

function addRedisUrlRedactionTokens(redisUrl: unknown, secretValues: Set<string>): void {
  if (typeof redisUrl !== 'string') return;
  const trimmed = redisUrl.trim();
  if (!trimmed) return;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return;
  }
  if (parsed.username) {
    addSecretToken(secretValues, parsed.username, 1);
    try {
      addSecretToken(secretValues, decodeURIComponent(parsed.username), 1);
    } catch {
      // ignore
    }
  }
  if (parsed.password) {
    addSecretToken(secretValues, parsed.password, 1);
    try {
      addSecretToken(secretValues, decodeURIComponent(parsed.password), 1);
    } catch {
      // ignore
    }
  }
  if (parsed.username && parsed.password) {
    addSecretToken(secretValues, `${parsed.username}:${parsed.password}`, 2);
  }
  const hostLower = parsed.hostname.toLowerCase();
  if (parsed.hostname && !['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostLower)) {
    addSecretToken(secretValues, parsed.hostname, 3);
    if (parsed.host) addSecretToken(secretValues, parsed.host, 3);
  }
}

function addPemRedactionTokens(raw: unknown, secretValues: Set<string>): void {
  if (typeof raw !== 'string') return;
  const trimmed = raw.trim();
  if (!trimmed) return;
  const normalized = trimmed.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n');
  addSecretToken(secretValues, normalized, 1);
  addSecretToken(secretValues, normalized.replace(/\n/g, '\\n'), 1);
  addSecretToken(secretValues, normalized.replace(/\n+/g, ' '), 1);
  const bodyLines: string[] = [];
  for (const line of normalized.split('\n')) {
    const clean = line.trim();
    if (!clean || clean.startsWith('-----')) continue;
    bodyLines.push(clean);
    if (clean.length >= 8) {
      addSecretToken(secretValues, clean, 8);
    }
  }
  const joinedBody = bodyLines.join('');
  if (joinedBody.length >= 8) {
    addSecretToken(secretValues, joinedBody, 8);
  }
}

function addPrivyRedactionTokens(
  source: Record<string, string | undefined>,
  secretValues: Set<string>
): void {
  const rawAuthKey = source.PRIVY_AUTHORIZATION_KEY;
  if (typeof rawAuthKey === 'string' && rawAuthKey.trim().length > 0) {
    addPemRedactionTokens(rawAuthKey, secretValues);
    const trimmed = rawAuthKey.trim();
    if (/^(?:wallet-auth|wallet-api):/i.test(trimmed)) {
      const stripped = trimmed.replace(/^(?:wallet-auth|wallet-api):/i, '').trim();
      if (stripped.length > 0) {
        addSecretToken(secretValues, stripped, 1);
        addPemRedactionTokens(stripped, secretValues);
      }
    }
  }

  const rawAppId = source.PRIVY_APP_ID;
  const rawAppSecret = source.PRIVY_APP_SECRET;
  if (typeof rawAppId === 'string' && typeof rawAppSecret === 'string') {
    const appId = rawAppId.trim();
    const appSecret = rawAppSecret.trim();
    if (appId.length > 0 && appSecret.length > 0) {
      addSecretToken(
        secretValues,
        Buffer.from(`${appId}:${appSecret}`, 'utf8').toString('base64'),
        4
      );
      if (rawAppId !== appId || rawAppSecret !== appSecret) {
        addSecretToken(
          secretValues,
          Buffer.from(`${rawAppId}:${rawAppSecret}`, 'utf8').toString('base64'),
          4
        );
      }
    }
  }
}

function addZeroCogsBasicAuthRedactionTokens(
  source: Record<string, string | undefined>,
  secretValues: Set<string>
): void {
  const rawUk = source.UK_COMPANIES_HOUSE_KEY;
  if (typeof rawUk === 'string' && rawUk.trim().length > 0) {
    const ukKey = rawUk.trim();
    addSecretToken(secretValues, Buffer.from(`${ukKey}:`, 'utf8').toString('base64'), 4);
    if (rawUk !== ukKey) {
      addSecretToken(secretValues, Buffer.from(`${rawUk}:`, 'utf8').toString('base64'), 4);
    }
  }

  const rawEpoKey = source.EPO_CONSUMER_KEY;
  const rawEpoSecret = source.EPO_CONSUMER_SECRET;
  if (typeof rawEpoKey === 'string' && typeof rawEpoSecret === 'string') {
    const epoKey = rawEpoKey.trim();
    const epoSecret = rawEpoSecret.trim();
    if (epoKey.length > 0 && epoSecret.length > 0) {
      addSecretToken(
        secretValues,
        Buffer.from(`${epoKey}:${epoSecret}`, 'utf8').toString('base64'),
        4
      );
      if (rawEpoKey !== epoKey || rawEpoSecret !== epoSecret) {
        addSecretToken(
          secretValues,
          Buffer.from(`${rawEpoKey}:${rawEpoSecret}`, 'utf8').toString('base64'),
          4
        );
      }
    }
  }
}

function addBreezRedactionTokens(
  source: Record<string, string | undefined>,
  secretValues: Set<string>
): void {
  const rawMnemonic = source.BREEZ_MNEMONIC;
  if (typeof rawMnemonic === 'string' && rawMnemonic.trim().length > 0) {
    addSecretToken(secretValues, rawMnemonic, 1);
    const collapsed = rawMnemonic.trim().replace(/\s+/g, ' ');
    if (collapsed.length > 0) {
      addSecretToken(secretValues, collapsed, 1);
    }
  }
}

export function sanitizeBackupText(
  input: unknown,
  env: Record<string, string | undefined> = {},
  maxLen = 500
): string {
  let text = String(input ?? '');
  const source = env || {};

  const secretValues = new Set<string>();
  for (const key of SECRET_ENV_KEYS) {
    const val = source[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      addSecretToken(secretValues, val, 1);
    }
  }
  for (const [key, val] of Object.entries(source)) {
    if (!VENDOR_KEY_ENV_RE.test(key)) continue;
    if (typeof val === 'string' && val.trim().length > 0) {
      addSecretToken(secretValues, val, 1);
      const trimmed = val.trim();
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
        const left = trimmed.slice(0, colonIdx);
        const right = trimmed.slice(colonIdx + 1);
        addSecretToken(secretValues, left, 4);
        addSecretToken(secretValues, right, 4);
        addSecretToken(secretValues, Buffer.from(trimmed, 'utf8').toString('base64'), 4);
        if (val !== trimmed) {
          addSecretToken(secretValues, Buffer.from(val, 'utf8').toString('base64'), 4);
        }
      }
    }
  }
  addRepoRedactionTokens(source.RESTIC_REPOSITORY, secretValues);
  addRedisUrlRedactionTokens(source.REDIS_URL, secretValues);
  addPemRedactionTokens(source.ROUTER_RECEIPT_SIGNING_KEY, secretValues);
  addPrivyRedactionTokens(source, secretValues);
  addZeroCogsBasicAuthRedactionTokens(source, secretValues);
  addBreezRedactionTokens(source, secretValues);

  const sortedSecrets = Array.from(secretValues).sort((a, b) => b.length - a.length);
  for (const secret of sortedSecrets) {
    if (secret.length > 0) {
      text = text.split(secret).join('[REDACTED]');
    }
  }

  // Redact URL userinfo (user:pass@ or user@ after ://)
  text = text.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+)@/g, '$1[REDACTED]@');

  // Redact Authorization headers, API-key headers, Privy authorization signatures, and AWS4-HMAC-SHA256 signatures
  text = text.replace(/(authorization\s*[:=]\s*)([^\r\n;]+)/gi, '$1[REDACTED]');
  text = text.replace(
    /(["']?(?:x-api-key|api[-_]?key|ocp-apim-subscription-key|registrationkey|x-auth-token|x-access-token|x-vendor-key|x-secret-key)["']?\s*[:=]\s*["']?)([^\r\n;,}&"']+)/gi,
    '$1[REDACTED]'
  );
  text = text.replace(
    /(["']?privy-authorization-signature["']?\s*[:=]\s*["']?)([^\r\n;,}"']+)/gi,
    '$1[REDACTED]'
  );
  text = text.replace(/(AWS4-HMAC-SHA256\s+)[^\r\n]+/gi, '$1[REDACTED]');

  // Redact AWS/S3 pre-signed URL query params (X-Amz-*, Signature, AWSAccessKeyId) and vendor query tokens
  text = text.replace(
    /([?&](?:X-Amz-[A-Za-z0-9-]+|Signature|AWSAccessKeyId|access_token|token)=)([^&\s'"`<>]+)/gi,
    '$1[REDACTED]'
  );

  // Redact Zaprite webhook path tokens and checkout #access= fragments
  text = text.replace(/\/webhooks\/zaprite\/[^/\s?"'#]+/gi, '/webhooks/zaprite/[REDACTED]');
  text = text.replace(/#access=[^&\s"'<>]+/gi, '#access=[REDACTED]');

  // Redact 402index bearer credentials and closed-beta invite codes (402a_* master tokens, 402r_* legacy tokens, beta_* invites, vk_* verification keys/macaroons)
  text = text.replace(/\b402a_[A-Za-z0-9_-]+/g, '[REDACTED]');
  text = text.replace(/\b402r_[A-Za-z0-9_-]+/g, '[REDACTED]');
  text = text.replace(/\bbeta_[A-Za-z0-9_-]+/g, '[REDACTED]');
  text = text.replace(/\bvk_[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_=-]+)*/g, '[REDACTED]');

  // Collapse control whitespace for clean single-line logs/details and truncate
  text = text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length > maxLen) {
    text = text.slice(0, Math.max(0, maxLen - 3)) + '...';
  }
  return text;
}

export function secretEnvFromConfig(config: RouterConfig): Record<string, string | undefined> {
  const vendorKeyEntries: Record<string, string | undefined> = {};
  if (config.vendorKeys && typeof config.vendorKeys === 'object') {
    for (const [k, v] of Object.entries(config.vendorKeys)) {
      if (VENDOR_KEY_ENV_RE.test(k) && typeof v === 'string' && v.trim().length > 0) {
        vendorKeyEntries[k] = v;
      }
    }
  }
  return {
    PATH: config.backup.pathEnv,
    RESTIC_REPOSITORY: config.backup.repository,
    RESTIC_PASSWORD: config.backup.password,
    AWS_ACCESS_KEY_ID: config.backup.awsAccessKeyId,
    AWS_SECRET_ACCESS_KEY: config.backup.awsSecretAccessKey,
    AWS_DEFAULT_REGION: config.backup.awsDefaultRegion,
    AWS_REGION: config.backup.awsRegion,
    AWS_SESSION_TOKEN: config.backup.awsSessionToken,
    SSL_CERT_FILE: config.backup.sslCertFile,
    SSL_CERT_DIR: config.backup.sslCertDir,
    ROUTER_ADMIN_SECRET: config.adminSecret,
    ROUTER_INTERNAL_SECRET: config.internalSecret,
    ROUTER_STATE_KEY: config.stateKeyHex,
    STRIPE_SECRET_KEY: config.stripeSecretKey,
    STRIPE_WEBHOOK_SECRET: config.stripeWebhookSecret,
    X402_FACILITATOR_API_KEY: config.x402FacilitatorApiKey,
    ZAPRITE_API_KEY: config.zapriteApiKey ?? '',
    ZAPRITE_WEBHOOK_TOKEN: config.zapriteWebhookToken ?? '',
    ZAPRITE_WEBHOOK_HMAC_SECRET: config.zapriteWebhookHmacSecret ?? '',
    BREEZ_API_KEY: config.breez?.apiKey ?? '',
    BREEZ_MNEMONIC: config.breez?.mnemonic ?? '',
    REDIS_URL: config.redisUrl,
    ROUTER_RECEIPT_SIGNING_KEY: config.receiptSigningKey,
    PRIVY_APP_ID: config.privy.appId,
    PRIVY_APP_SECRET: config.privy.appSecret,
    PRIVY_AUTHORIZATION_KEY: config.privy.authorizationKey,
    OPEN_METEO_COMMERCIAL_API_KEY:
      config.zeroCogsKeys?.openMeteoCommercialApiKey || config.openMeteoCommercialApiKey,
    DATA_GOV_API_KEY: config.zeroCogsKeys?.dataGovApiKey ?? '',
    USPTO_API_KEY: config.zeroCogsKeys?.usptoApiKey ?? '',
    EPO_CONSUMER_KEY: config.zeroCogsKeys?.epoConsumerKey ?? '',
    EPO_CONSUMER_SECRET: config.zeroCogsKeys?.epoConsumerSecret ?? '',
    SAM_GOV_API_KEY: config.zeroCogsKeys?.samGovApiKey ?? '',
    UK_COMPANIES_HOUSE_KEY: config.zeroCogsKeys?.ukCompaniesHouseKey ?? '',
    NVD_API_KEY: config.zeroCogsKeys?.nvdApiKey ?? '',
    BLS_API_KEY: config.zeroCogsKeys?.blsApiKey ?? '',
    EIA_API_KEY: config.zeroCogsKeys?.eiaApiKey ?? '',
    WTO_API_KEY: config.zeroCogsKeys?.wtoApiKey ?? '',
    GITHUB_ADVISORY_TOKEN: config.zeroCogsKeys?.githubAdvisoryToken ?? '',
    TRIAL_DEDUP_PEPPER: config.trialDedupPepper,
    PRIVACY_TENANT_SALT: resolveEffectivePrivacyTenantSalt(config),
    ...vendorKeyEntries
  };
}

function isUnderData(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  return resolved === '/data' || resolved.startsWith('/data/');
}

function assertRepoNotUnderData(repo: string): void {
  const trimmed = String(repo || '').trim();
  if (!trimmed) return;
  if (/^local:/i.test(trimmed)) {
    const localPath = trimmed.slice('local:'.length);
    if (isUnderData(localPath)) {
      throw new Error('Refusing local RESTIC_REPOSITORY under /data');
    }
    return;
  }
  if (!REMOTE_REPO_SCHEME.test(trimmed) && isUnderData(trimmed)) {
    throw new Error('Refusing local RESTIC_REPOSITORY under /data');
  }
}

function idempotentUnlink(filePath: string, unlinkSyncFn: typeof fs.unlinkSync = fs.unlinkSync): void {
  try {
    unlinkSyncFn(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
}

interface ResticExecResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  summary: { snapshot_id?: string } | null;
}

interface ExecResticOpts {
  resticEnv: Record<string, string>;
  timeoutMs: number;
  killGraceMs: number;
  spawnFn: typeof spawn;
  parseJsonLines?: boolean;
}

function execRestic(args: string[], opts: ExecResticOpts): Promise<ResticExecResult> {
  const { resticEnv, timeoutMs, killGraceMs, spawnFn, parseJsonLines = false } = opts;

  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnFn('restic', args, {
        env: resticEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false
      });
    } catch (err) {
      reject(err);
      return;
    }

    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let lineBuffer = '';
    let summary: { snapshot_id?: string } | null = null;
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (err: Error | null, value?: ResticExecResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (err) reject(err);
      else resolve(value as ResticExecResult);
    };

    const processJsonLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed || trimmed[0] !== '{') return;
      try {
        const obj = JSON.parse(trimmed) as { message_type?: string; snapshot_id?: string };
        if (obj && obj.message_type === 'summary') {
          summary = obj;
        }
      } catch {
        // ignore non-JSON lines
      }
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, killGraceMs);
    }, timeoutMs);

    if (child.stdout) {
      child.stdout.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        if (stdoutBytes < MAX_CAPTURE_BYTES) {
          const remaining = MAX_CAPTURE_BYTES - stdoutBytes;
          stdoutChunks.push(buf.length <= remaining ? buf : buf.subarray(0, remaining));
          stdoutBytes += Math.min(buf.length, remaining);
        }
        if (parseJsonLines) {
          lineBuffer += buf.toString('utf8');
          let nl = lineBuffer.indexOf('\n');
          while (nl !== -1) {
            processJsonLine(lineBuffer.slice(0, nl));
            lineBuffer = lineBuffer.slice(nl + 1);
            nl = lineBuffer.indexOf('\n');
          }
          if (lineBuffer.length > MAX_CAPTURE_BYTES) {
            lineBuffer = lineBuffer.slice(-MAX_CAPTURE_BYTES);
          }
        }
      });
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        if (stderrBytes < MAX_CAPTURE_BYTES) {
          const remaining = MAX_CAPTURE_BYTES - stderrBytes;
          stderrChunks.push(buf.length <= remaining ? buf : buf.subarray(0, remaining));
          stderrBytes += Math.min(buf.length, remaining);
        }
      });
    }

    child.on('error', (err) => {
      finish(err);
    });

    child.on('close', (code, signal) => {
      if (parseJsonLines && lineBuffer.trim().length > 0) {
        processJsonLine(lineBuffer);
      }
      finish(null, {
        code,
        signal,
        timedOut,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        summary
      });
    });
  });
}

function isRepoLockedResult(result: ResticExecResult): boolean {
  return result.code === 11 || /repository is already locked/i.test(result.stderr || '');
}

async function runResticWithUnlockRetry(args: string[], execOpts: ExecResticOpts): Promise<ResticExecResult> {
  const first = await execRestic(args, execOpts);
  if (first.code === 0 || first.timedOut || !isRepoLockedResult(first)) {
    return first;
  }
  await execRestic(['unlock'], { ...execOpts, parseJsonLines: false });
  return execRestic(args, execOpts);
}

function formatResticFailure(
  commandLabel: string,
  res: ResticExecResult,
  secretEnv: Record<string, string | undefined>
): string {
  if (res.timedOut) {
    return `restic ${commandLabel} timed out`;
  }
  const detail = sanitizeBackupText(res.stderr || res.stdout || '', secretEnv, 300);
  return `restic ${commandLabel} failed (code=${res.code ?? 'null'}${res.signal ? ` signal=${res.signal}` : ''})${detail ? `: ${detail}` : ''}`;
}

async function ensureRepositoryExists(
  execOpts: ExecResticOpts,
  secretEnv: Record<string, string | undefined>
): Promise<void> {
  const probe = await execRestic(['cat', 'config'], { ...execOpts, parseJsonLines: false });
  if (probe.code === 0) return;

  if (probe.code === 10 && !probe.timedOut) {
    const initRes = await execRestic(['init'], { ...execOpts, parseJsonLines: false });
    if (initRes.code === 0) return;

    if (/config file already exists/i.test(initRes.stderr || '')) {
      const reprobe = await execRestic(['cat', 'config'], { ...execOpts, parseJsonLines: false });
      if (reprobe.code === 0) return;
      throw new Error(formatResticFailure('cat config', reprobe, secretEnv));
    }
    throw new Error(formatResticFailure('init', initRes, secretEnv));
  }

  throw new Error(formatResticFailure('cat config', probe, secretEnv));
}

interface BackupRunRow {
  id: number;
  kind: 'backup' | 'verify';
  ok: number;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  bytes: number | null;
  lock_ms: number | null;
  snapshot_id: string | null;
  snapshot_count: number | null;
  error: string | null;
}

interface BackupRunInsert {
  kind: 'backup' | 'verify';
  ok: boolean;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  bytes?: number | null;
  lockMs?: number | null;
  snapshotId?: string | null;
  snapshotCount?: number | null;
  error?: string | null;
}

function recordBackupRun(
  db: Database,
  row: BackupRunInsert,
  secretEnv: Record<string, string | undefined>
): void {
  if (!db.open) return;
  try {
    db.prepare(
      `INSERT INTO backup_runs
        (kind, ok, started_at, finished_at, duration_ms, bytes, lock_ms, snapshot_id, snapshot_count, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      row.kind,
      row.ok ? 1 : 0,
      row.startedAt,
      row.finishedAt,
      row.durationMs,
      row.bytes ?? null,
      row.lockMs ?? null,
      row.snapshotId ?? null,
      row.snapshotCount ?? null,
      row.error ? sanitizeBackupText(row.error, secretEnv) : null
    );

    // Prune to latest 200 rows while preserving the latest ok = 1 row for each kind
    db.prepare(
      `DELETE FROM backup_runs
       WHERE id NOT IN (
         SELECT id FROM backup_runs ORDER BY id DESC LIMIT ?
       )
       AND id NOT IN (
         SELECT MAX(id) FROM backup_runs WHERE ok = 1 GROUP BY kind HAVING MAX(id) IS NOT NULL
       )`
    ).run(RETENTION_ROW_LIMIT);
  } catch (err) {
    console.warn(
      `[backup] Could not persist backup_runs row: ${sanitizeBackupText((err as Error)?.message || err, secretEnv)}`
    );
  }
}

interface KindTimestamps {
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
}

function readKindTimestamps(db: Database, kind: 'backup' | 'verify'): KindTimestamps {
  if (!db.open) return { lastSuccessAt: null, lastAttemptAt: null };
  try {
    const lastSuccess = db
      .prepare('SELECT finished_at FROM backup_runs WHERE kind = ? AND ok = 1 ORDER BY id DESC LIMIT 1')
      .get(kind) as { finished_at: string } | undefined;
    const lastAttempt = db
      .prepare('SELECT started_at FROM backup_runs WHERE kind = ? ORDER BY id DESC LIMIT 1')
      .get(kind) as { started_at: string } | undefined;
    return {
      lastSuccessAt: lastSuccess?.finished_at ?? null,
      lastAttemptAt: lastAttempt?.started_at ?? null
    };
  } catch {
    return { lastSuccessAt: null, lastAttemptAt: null };
  }
}

function isJobDue(
  lastSuccessAt: string | null,
  intervalMs: number,
  lastAttemptAt: string | null,
  backoffMs: number,
  nowMs: number
): boolean {
  if (lastAttemptAt) {
    const attemptMs = Date.parse(lastAttemptAt);
    if (Number.isFinite(attemptMs) && nowMs - attemptMs < backoffMs) {
      return false;
    }
  }
  if (!lastSuccessAt) return true;
  const successMs = Date.parse(lastSuccessAt);
  if (!Number.isFinite(successMs)) return true;
  return nowMs - successMs >= intervalMs;
}

export function createBackupController(deps: BackupControllerDeps): BackupController {
  const {
    db,
    config,
    dbPath = path.join(config.dataDir, 'router.db'),
    snapshotPath = DEFAULT_SNAPSHOT_PATH,
    cacheDir = DEFAULT_RESTIC_CACHE_DIR,
    statSyncFn = fs.statSync,
    statfsSyncFn = (p: string) => fs.statfsSync(p),
    unlinkSyncFn = fs.unlinkSync,
    snapshotFn = runSnapshotInWorker,
    spawnFn = spawn,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    now = Date.now,
    runBackup: customRunBackup,
    runVerify: customRunVerify
  } = deps;

  const secretEnv = secretEnvFromConfig(config);
  let running = false;
  let stopped = false;
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let checkTimer: ReturnType<typeof setInterval> | null = null;

  const runExclusive = async <T extends { ok: boolean; skipped?: boolean; reason?: string }>(
    fn: () => Promise<T>
  ): Promise<T> => {
    if (running) {
      return { ok: false, skipped: true, reason: 'in-progress' } as T;
    }
    running = true;
    try {
      return await fn();
    } finally {
      running = false;
    }
  };

  const runBackup = async (): Promise<BackupRunResult> => {
    const backupCfg = config.backup;
    if (!backupCfg.enabled) {
      return { ok: false, skipped: true, reason: 'disabled' };
    }
    if (!backupCfg.configured) {
      const nowIso = new Date(now()).toISOString();
      const msg = 'Backup enabled but not configured';
      console.error(`[backup] Misconfigured — missing required backup env vars (${backupCfg.missingEnv.length})`);
      recordBackupRun(
        db,
        {
          kind: 'backup',
          ok: false,
          startedAt: nowIso,
          finishedAt: nowIso,
          durationMs: 0,
          error: msg
        },
        secretEnv
      );
      return { ok: false, error: msg };
    }

    if (customRunBackup) {
      return runExclusive(() => customRunBackup());
    }

    return runExclusive(async (): Promise<BackupRunResult> => {
      const startMs = now();
      const startedAt = new Date(startMs).toISOString();

      try {
        if (!dbPath || dbPath === ':memory:' || /^file::memory:/i.test(dbPath)) {
          throw new Error('Cannot back up an in-memory SQLite database');
        }
        if (isUnderData(snapshotPath)) {
          throw new Error(`Refusing to write backup snapshot under /data (${path.resolve(snapshotPath)})`);
        }
        assertRepoNotUnderData(backupCfg.repository);

        // Unlink any orphaned managed snapshot BEFORE checking statfsSync
        idempotentUnlink(snapshotPath, unlinkSyncFn);

        const dbBytes = statSyncFn(dbPath).size;
        const tmpDir = path.dirname(snapshotPath);
        let statfs: { bavail: number; bsize: number };
        try {
          statfs = statfsSyncFn(tmpDir);
        } catch (err) {
          throw new Error(`statfsSync failed for ${tmpDir}: ${(err as Error)?.message || err}`);
        }
        const freeBytes = Number(statfs?.bavail) * Number(statfs?.bsize);
        const requiredBytes = dbBytes + MIN_TMP_HEADROOM_BYTES;
        if (!Number.isFinite(freeBytes) || freeBytes < requiredBytes) {
          throw new Error(
            `Insufficient /tmp free space for snapshot (free=${freeBytes} required=${requiredBytes})`
          );
        }

        const resticEnv = buildResticEnv(secretEnv, { cacheDir });
        const execOpts: ExecResticOpts = {
          resticEnv,
          timeoutMs: backupCfg.commandTimeoutMs,
          killGraceMs,
          spawnFn
        };

        // 1. Ensure repository exists (init ONLY on exit code 10)
        await ensureRepositoryExists(execOpts, secretEnv);

        // 2-4. Off-thread snapshot, restic backup, immediate unlink before forget --prune
        let snapshotMeta: SnapshotResult | undefined;
        let snapshotId: string | null = null;
        try {
          snapshotMeta = await snapshotFn({
            dbPath,
            snapshotPath,
            timeoutMs: backupCfg.commandTimeoutMs
          });

          const backupRes = await runResticWithUnlockRetry(
            ['backup', '--host', RESTIC_HOST, '--tag', RESTIC_TAG, '--json', '--', snapshotPath],
            { ...execOpts, parseJsonLines: true }
          );
          if (backupRes.code !== 0 || backupRes.timedOut) {
            throw new Error(formatResticFailure('backup', backupRes, secretEnv));
          }
          snapshotId = backupRes.summary?.snapshot_id || null;

          // Immediately unlink snapshot BEFORE running forget --prune
          idempotentUnlink(snapshotPath, unlinkSyncFn);
        } finally {
          try {
            idempotentUnlink(snapshotPath, unlinkSyncFn);
          } catch {
            // ignore cleanup errors
          }
        }

        // 5. Scoped retention + prune
        const forgetRes = await runResticWithUnlockRetry(
          [
            'forget',
            '--host',
            RESTIC_HOST,
            '--tag',
            RESTIC_TAG,
            '--group-by',
            'host,tags',
            '--keep-daily',
            '7',
            '--keep-weekly',
            '4',
            '--keep-monthly',
            '3',
            '--prune'
          ],
          { ...execOpts, parseJsonLines: false }
        );
        if (forgetRes.code !== 0 || forgetRes.timedOut) {
          throw new Error(formatResticFailure('forget', forgetRes, secretEnv));
        }

        const endMs = now();
        const durationMs = Math.max(0, endMs - startMs);
        const finishedAt = new Date(endMs).toISOString();
        const bytes = snapshotMeta?.snapshotBytes ?? dbBytes;
        const lockHeldMs = snapshotMeta?.lockHeldMs ?? null;

        recordBackupRun(
          db,
          {
            kind: 'backup',
            ok: true,
            startedAt,
            finishedAt,
            durationMs,
            bytes,
            lockMs: lockHeldMs,
            snapshotId
          },
          secretEnv
        );

        return {
          ok: true,
          snapshotId,
          bytes,
          lockHeldMs,
          durationMs
        };
      } catch (err) {
        const endMs = now();
        const durationMs = Math.max(0, endMs - startMs);
        const finishedAt = new Date(endMs).toISOString();
        const sanitizedError = sanitizeBackupText((err as Error)?.message || String(err), secretEnv);

        console.error(`[backup] Backup failed: ${sanitizedError}`);
        recordBackupRun(
          db,
          {
            kind: 'backup',
            ok: false,
            startedAt,
            finishedAt,
            durationMs,
            error: sanitizedError
          },
          secretEnv
        );

        return { ok: false, error: sanitizedError };
      }
    });
  };

  const runVerify = async (): Promise<VerifyRunResult> => {
    const backupCfg = config.backup;
    if (!backupCfg.enabled) {
      return { ok: false, skipped: true, reason: 'disabled' };
    }
    if (!backupCfg.configured) {
      const nowIso = new Date(now()).toISOString();
      const msg = 'Backup enabled but not configured';
      console.error(`[backup] Misconfigured — missing required backup env vars (${backupCfg.missingEnv.length})`);
      recordBackupRun(
        db,
        {
          kind: 'verify',
          ok: false,
          startedAt: nowIso,
          finishedAt: nowIso,
          durationMs: 0,
          error: msg
        },
        secretEnv
      );
      return { ok: false, error: msg };
    }

    if (customRunVerify) {
      return runExclusive(() => customRunVerify());
    }

    return runExclusive(async (): Promise<VerifyRunResult> => {
      const startMs = now();
      const startedAt = new Date(startMs).toISOString();

      try {
        assertRepoNotUnderData(backupCfg.repository);
        const resticEnv = buildResticEnv(secretEnv, { cacheDir });
        const execOpts: ExecResticOpts = {
          resticEnv,
          timeoutMs: backupCfg.commandTimeoutMs,
          killGraceMs,
          spawnFn,
          parseJsonLines: false
        };

        // 1. List snapshots (never calls restic init)
        const snapRes = await runResticWithUnlockRetry(
          ['snapshots', '--host', RESTIC_HOST, '--tag', RESTIC_TAG, '--json'],
          execOpts
        );
        if (snapRes.code !== 0 || snapRes.timedOut) {
          throw new Error(formatResticFailure('snapshots', snapRes, secretEnv));
        }

        let snapshots: unknown;
        try {
          snapshots = JSON.parse(snapRes.stdout || '[]');
        } catch {
          throw new Error('Failed to parse restic snapshots JSON output');
        }
        if (!Array.isArray(snapshots) || snapshots.length === 0) {
          throw new Error('No snapshots found in repository');
        }

        // 2. Verify 1/10 data subset decryption + integrity
        const checkRes = await runResticWithUnlockRetry(['check', '--read-data-subset=1/10'], execOpts);
        if (checkRes.code !== 0 || checkRes.timedOut) {
          throw new Error(formatResticFailure('check', checkRes, secretEnv));
        }

        const endMs = now();
        const durationMs = Math.max(0, endMs - startMs);
        const finishedAt = new Date(endMs).toISOString();

        recordBackupRun(
          db,
          {
            kind: 'verify',
            ok: true,
            startedAt,
            finishedAt,
            durationMs,
            snapshotCount: snapshots.length
          },
          secretEnv
        );

        return { ok: true, snapshotCount: snapshots.length, durationMs };
      } catch (err) {
        const endMs = now();
        const durationMs = Math.max(0, endMs - startMs);
        const finishedAt = new Date(endMs).toISOString();
        const sanitizedError = sanitizeBackupText((err as Error)?.message || String(err), secretEnv);

        console.error(`[backup] Verification failed: ${sanitizedError}`);
        recordBackupRun(
          db,
          {
            kind: 'verify',
            ok: false,
            startedAt,
            finishedAt,
            durationMs,
            error: sanitizedError
          },
          secretEnv
        );

        return { ok: false, error: sanitizedError };
      }
    });
  };

  const runScheduledTick = async (): Promise<ScheduledTickResult> => {
    const backupCfg = config.backup;
    if (!backupCfg.enabled || !backupCfg.configured) {
      return { ranBackup: false, ranVerify: false };
    }

    let ranBackup = false;
    let ranVerify = false;

    const backupTs = readKindTimestamps(db, 'backup');
    if (
      isJobDue(
        backupTs.lastSuccessAt,
        backupCfg.backupIntervalMs,
        backupTs.lastAttemptAt,
        backupCfg.retryBackoffMs,
        now()
      )
    ) {
      ranBackup = true;
      await runBackup();
    }

    const verifyTs = readKindTimestamps(db, 'verify');
    if (
      isJobDue(
        verifyTs.lastSuccessAt,
        backupCfg.verifyIntervalMs,
        verifyTs.lastAttemptAt,
        backupCfg.retryBackoffMs,
        now()
      )
    ) {
      ranVerify = true;
      await runVerify();
    }

    return { ranBackup, ranVerify };
  };

  const getPublicStatus = (): PublicBackupStatus => {
    const backupCfg = config.backup;
    const fallback: PublicBackupStatus = {
      ...EMPTY_PUBLIC_BACKUP_STATUS,
      enabled: backupCfg.enabled,
      in_progress: running,
      stale: backupCfg.enabled,
      last_error: backupCfg.enabled && !backupCfg.configured ? 'Backup enabled but not configured' : null
    };

    if (!db.open) return fallback;

    try {
      const latestBackupSuccess = db
        .prepare("SELECT finished_at, bytes, lock_ms, snapshot_id FROM backup_runs WHERE kind = 'backup' AND ok = 1 ORDER BY id DESC LIMIT 1")
        .get() as Pick<BackupRunRow, 'finished_at' | 'bytes' | 'lock_ms' | 'snapshot_id'> | undefined;

      const latestBackup = db
        .prepare("SELECT ok, error FROM backup_runs WHERE kind = 'backup' ORDER BY id DESC LIMIT 1")
        .get() as Pick<BackupRunRow, 'ok' | 'error'> | undefined;

      const latestVerifySuccess = db
        .prepare("SELECT finished_at FROM backup_runs WHERE kind = 'verify' AND ok = 1 ORDER BY id DESC LIMIT 1")
        .get() as Pick<BackupRunRow, 'finished_at'> | undefined;

      const latestVerify = db
        .prepare("SELECT ok, error FROM backup_runs WHERE kind = 'verify' ORDER BY id DESC LIMIT 1")
        .get() as Pick<BackupRunRow, 'ok' | 'error'> | undefined;

      const failuresRow = db
        .prepare(
          `SELECT COUNT(*) AS c FROM backup_runs
           WHERE kind = 'backup' AND ok = 0
             AND id > COALESCE((SELECT MAX(id) FROM backup_runs WHERE kind = 'backup' AND ok = 1), 0)`
        )
        .get() as { c: number } | undefined;

      const nowMsRaw = Number(now());
      const nowMs = Number.isFinite(nowMsRaw) ? nowMsRaw : Date.now();
      const lastSuccessAt = latestBackupSuccess?.finished_at ?? null;
      const lastSuccessMs = lastSuccessAt ? Date.parse(lastSuccessAt) : NaN;

      let ageHours: number | null = null;
      let stale = false;
      if (Number.isFinite(lastSuccessMs)) {
        const rawAgeMs = nowMs - lastSuccessMs;
        const rounded = Math.round((Math.max(0, rawAgeMs) / 3_600_000) * 100) / 100;
        ageHours = Number.isFinite(rounded) ? rounded : null;
        stale = backupCfg.enabled ? rawAgeMs > BACKUP_STALE_MS : false;
      } else {
        ageHours = null;
        stale = backupCfg.enabled;
      }

      let lastError: string | null = null;
      if (backupCfg.enabled && !backupCfg.configured) {
        lastError = 'Backup enabled but not configured';
      } else {
        const lastBackupError = latestBackup && latestBackup.ok === 0 ? latestBackup.error : null;
        const lastVerifyError = latestVerify && latestVerify.ok === 0 ? latestVerify.error : null;
        const rawErr = lastBackupError || lastVerifyError || null;
        if (typeof rawErr === 'string' && rawErr.trim().length > 0) {
          if (/^Missing required backup env vars:/i.test(rawErr.trim())) {
            lastError = 'Backup enabled but not configured';
          } else {
            lastError = sanitizeBackupText(rawErr, secretEnv) || null;
          }
        }
      }

      return {
        enabled: backupCfg.enabled,
        in_progress: running,
        last_success_at: lastSuccessAt,
        age_hours: ageHours,
        stale,
        last_lock_ms:
          typeof latestBackupSuccess?.lock_ms === 'number' && Number.isFinite(latestBackupSuccess.lock_ms)
            ? latestBackupSuccess.lock_ms
            : null,
        last_bytes:
          typeof latestBackupSuccess?.bytes === 'number' && Number.isFinite(latestBackupSuccess.bytes)
            ? latestBackupSuccess.bytes
            : null,
        last_snapshot_id:
          typeof latestBackupSuccess?.snapshot_id === 'string' ? latestBackupSuccess.snapshot_id : null,
        last_error: lastError,
        consecutive_failures:
          typeof failuresRow?.c === 'number' && Number.isInteger(failuresRow.c) && failuresRow.c >= 0
            ? failuresRow.c
            : 0,
        last_verify_at: latestVerifySuccess?.finished_at ?? null,
        last_verify_ok: latestVerify ? latestVerify.ok === 1 : null
      };
    } catch {
      return fallback;
    }
  };

  const stop = (): void => {
    stopped = true;
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (checkTimer) {
      clearInterval(checkTimer);
      checkTimer = null;
    }
  };

  const start = (): void => {
    if (!config.backup.enabled || !config.backup.configured) return;
    if (initialTimer || checkTimer) return;
    stopped = false;

    const triggerTick = (): void => {
      if (stopped) return;
      void runScheduledTick().catch((err) => {
        console.error(
          `[backup] Scheduled tick error: ${sanitizeBackupText((err as Error)?.message || err, secretEnv)}`
        );
      });
    };

    initialTimer = setTimeout(() => {
      initialTimer = null;
      if (stopped) return;
      triggerTick();
      checkTimer = setInterval(triggerTick, config.backup.checkIntervalMs);
      checkTimer.unref?.();
    }, config.backup.initialDelayMs);
    initialTimer.unref?.();
  };

  return {
    start,
    stop,
    isRunning: () => running,
    runBackup,
    runVerify,
    runScheduledTick,
    getPublicStatus
  };
}
