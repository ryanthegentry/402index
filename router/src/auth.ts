import { AsyncLocalStorage } from 'node:async_hooks';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import {
  mintMacaroon,
  normalizeCapabilitiesList,
  normalizeTiersList,
  parseMacaroonWire,
  parseStrictExpiresAt,
  parseStrictPrivacyTier,
  verifyMacaroon,
  type MacaroonCaveat,
  type PrivacyTier
} from './macaroon.js';

// Bearer-token identity for the hosted router (PRD D3/D9). Supports both
// legacy SHA-256-hashed `402r_` bearer tokens and delegated `<vk>.<macaroon>`
// credentials with strict monotonic caveat attenuation.

export interface AuthPrincipal {
  principal: string;
  // per-token cap overrides; null falls back to the config-level defaults
  maxSatsPerJob: number | null;
  maxTotalSats: number | null;
  authKind: 'legacy_402r' | 'vk_macaroon';
  vkId: string | null;
  tokenHash: string | null;
  maxUsdPerRun: number | null;
  maxUsdDaily: number | null;
  expiresAt: string | null;
  expiresAtMs: number | null;
  allowedCapabilities: string[] | null;
  allowedTiers: string[] | null;
  privacyTier: PrivacyTier | null;
  reputationWeight: number;
}

export interface IssueVerificationKeyOptions {
  maxUsdPerRun?: number | null;
  maxUsdDaily?: number | null;
  expiresAt?: string | number | null;
  allowedCapabilities?: string[] | null;
  allowedTiers?: string[] | null;
  privacyTier?: PrivacyTier | null;
  caveats?: MacaroonCaveat[];
  // Optional 64-hex key for AES-256-GCM at-rest encryption of root_secret.
  // Defaults to process.env.ROUTER_STATE_KEY when set; pass null to disable in isolated tests.
  encryptionKeyHex?: string | null;
}

const ROOT_SECRET_ENC_PREFIX = 'enc:v1:';
const ROOT_SECRET_IV_BYTES = 12;
const ROOT_SECRET_TAG_BYTES = 16;
const HEX64_RE = /^[0-9a-fA-F]{64}$/;

function deriveRootSecretWrappingKey(encryptionKeyHex: string): Buffer {
  if (typeof encryptionKeyHex !== 'string' || !HEX64_RE.test(encryptionKeyHex)) {
    throw new Error('encryptionKeyHex must be 64 hex characters (32 bytes)');
  }
  return createHmac('sha256', Buffer.from(encryptionKeyHex, 'hex'))
    .update('402index-router:vk-root-secret:v1', 'utf8')
    .digest();
}

export function encryptRootSecret(rootSecretHex: string, vkId: string, encryptionKeyHex: string): string {
  if (typeof rootSecretHex !== 'string' || !HEX64_RE.test(rootSecretHex)) {
    throw new Error('rootSecretHex must be 64 hex characters');
  }
  const key = deriveRootSecretWrappingKey(encryptionKeyHex);
  const iv = randomBytes(ROOT_SECRET_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(vkId, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(rootSecretHex, 'hex')), cipher.final()]);
  const packed = Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64url');
  return `${ROOT_SECRET_ENC_PREFIX}${packed}`;
}

export function decryptRootSecret(stored: string, vkId: string, encryptionKeyHex?: string | null): string {
  if (typeof stored !== 'string' || stored.length === 0) {
    throw new Error('stored root_secret must be a non-empty string');
  }
  if (!stored.startsWith(ROOT_SECRET_ENC_PREFIX)) {
    if (!HEX64_RE.test(stored)) {
      throw new Error('stored plaintext root_secret must be 64 hex characters');
    }
    return stored;
  }
  if (!encryptionKeyHex) {
    throw new Error('encryptionKeyHex is required to decrypt encrypted root_secret');
  }
  const key = deriveRootSecretWrappingKey(encryptionKeyHex);
  const raw = Buffer.from(stored.slice(ROOT_SECRET_ENC_PREFIX.length), 'base64url');
  if (raw.length <= ROOT_SECRET_IV_BYTES + ROOT_SECRET_TAG_BYTES) {
    throw new Error('encrypted root_secret payload is truncated');
  }
  const iv = raw.subarray(0, ROOT_SECRET_IV_BYTES);
  const tag = raw.subarray(raw.length - ROOT_SECRET_TAG_BYTES);
  const ciphertext = raw.subarray(ROOT_SECRET_IV_BYTES, raw.length - ROOT_SECRET_TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(vkId, 'utf8'));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  if (plain.length !== 32) {
    throw new Error('decrypted root_secret must be 32 bytes');
  }
  return plain.toString('hex');
}

function resolveDefaultEncryptionKey(explicit: string | null | undefined): string | null {
  if (explicit === null) return null;
  if (explicit !== undefined) return explicit;
  const envKey = process.env.ROUTER_STATE_KEY;
  return typeof envKey === 'string' && HEX64_RE.test(envKey) ? envKey : null;
}

interface VerificationKeyRow {
  vk_id: string;
  principal: string;
  root_secret: string;
  max_usd_per_run: number | null;
  max_usd_daily: number | null;
  expires_at: string | null;
  allowed_capabilities: string | null;
  allowed_tiers: string | null;
  privacy_tier: string | null;
  reputation_weight: number;
}

// Carries the authenticated principal from the HTTP layer into the tool
// handler without threading it through the MCP SDK's request surface.
export const authContext = new AsyncLocalStorage<AuthPrincipal>();

function hashToken(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function issueToken(
  db: Database,
  principal: string,
  limits: { maxSatsPerJob?: number; maxTotalSats?: number } = {}
): string {
  const raw = `402r_${randomBytes(24).toString('hex')}`;
  db.prepare(
    'INSERT INTO tokens (token_hash, principal, max_sats_per_job, max_total_sats) VALUES (?, ?, ?, ?)'
  ).run(hashToken(raw), principal, limits.maxSatsPerJob ?? null, limits.maxTotalSats ?? null);
  return raw;
}

export function revokeToken(db: Database, rawToken: string): boolean {
  const res = db
    .prepare("UPDATE tokens SET revoked_at = datetime('now') WHERE token_hash = ? AND revoked_at IS NULL")
    .run(hashToken(rawToken));
  return res.changes > 0;
}

export function revokeTokenByHash(db: Database, tokenHash: string): boolean {
  if (typeof tokenHash !== 'string' || !HEX64_RE.test(tokenHash)) {
    throw new Error('tokenHash must be a 64-character hex string');
  }
  const normalized = tokenHash.toLowerCase();
  const res = db
    .prepare("UPDATE tokens SET revoked_at = datetime('now') WHERE token_hash = ? AND revoked_at IS NULL")
    .run(normalized);
  return res.changes > 0;
}

export function isCredentialRevoked(db: Database, auth: AuthPrincipal | undefined): boolean {
  if (!auth) return false;
  if (auth.authKind === 'vk_macaroon') {
    if (!auth.vkId) return true;
    const row = db
      .prepare('SELECT revoked_at FROM verification_keys WHERE vk_id = ?')
      .get(auth.vkId) as { revoked_at: string | null } | undefined;
    return !row || row.revoked_at !== null;
  }
  if (!auth.tokenHash) return true;
  const row = db
    .prepare('SELECT revoked_at FROM tokens WHERE token_hash = ?')
    .get(auth.tokenHash) as { revoked_at: string | null } | undefined;
  return !row || row.revoked_at !== null;
}

export function issueVerificationKey(
  db: Database,
  principal: string,
  opts: IssueVerificationKeyOptions = {}
): { vkId: string; token: string } {
  if (typeof principal !== 'string' || principal.trim().length === 0) {
    throw new Error('principal must be a non-empty string');
  }
  const normalizedPrincipal = principal.trim();

  const maxUsdPerRun = opts.maxUsdPerRun ?? null;
  if (maxUsdPerRun !== null && (typeof maxUsdPerRun !== 'number' || !Number.isFinite(maxUsdPerRun) || maxUsdPerRun <= 0)) {
    throw new Error('maxUsdPerRun must be a positive finite number');
  }
  const maxUsdDaily = opts.maxUsdDaily ?? null;
  if (maxUsdDaily !== null && (typeof maxUsdDaily !== 'number' || !Number.isFinite(maxUsdDaily) || maxUsdDaily <= 0)) {
    throw new Error('maxUsdDaily must be a positive finite number');
  }
  const expiresAtIso =
    opts.expiresAt !== null && opts.expiresAt !== undefined
      ? new Date(parseStrictExpiresAt(opts.expiresAt)).toISOString()
      : null;
  const allowedCapabilities =
    opts.allowedCapabilities !== null && opts.allowedCapabilities !== undefined
      ? normalizeCapabilitiesList(opts.allowedCapabilities)
      : null;
  const allowedTiers =
    opts.allowedTiers !== null && opts.allowedTiers !== undefined
      ? normalizeTiersList(opts.allowedTiers)
      : null;
  const privacyTier =
    opts.privacyTier !== null && opts.privacyTier !== undefined
      ? parseStrictPrivacyTier(opts.privacyTier)
      : null;

  const vkId = `vk_${randomBytes(16).toString('hex')}`;
  const rootSecretHex = randomBytes(32).toString('hex');
  const id = randomBytes(16).toString('hex');
  const caveats = opts.caveats ?? [];

  const token = mintMacaroon({ vkId, rootSecretHex, id, caveats });
  // Validate initial caveats against root bounds (ignoring clock so pre-issued future/testing tokens can be minted).
  verifyMacaroon(
    token,
    {
      vkId,
      rootSecretHex,
      maxUsdPerRun,
      maxUsdDaily,
      expiresAt: expiresAtIso,
      allowedCapabilities,
      allowedTiers,
      privacyTier
    },
    { nowMs: 0 }
  );

  const wrappingKeyHex = resolveDefaultEncryptionKey(opts.encryptionKeyHex);
  const storedRootSecret = wrappingKeyHex
    ? encryptRootSecret(rootSecretHex, vkId, wrappingKeyHex)
    : rootSecretHex;

  db.prepare(
    `INSERT INTO verification_keys
      (vk_id, principal, root_secret, max_usd_per_run, max_usd_daily, expires_at,
       allowed_capabilities, allowed_tiers, privacy_tier, reputation_weight)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0.0)`
  ).run(
    vkId,
    normalizedPrincipal,
    storedRootSecret,
    maxUsdPerRun,
    maxUsdDaily,
    expiresAtIso,
    allowedCapabilities !== null ? JSON.stringify(allowedCapabilities) : null,
    allowedTiers !== null ? JSON.stringify(allowedTiers) : null,
    privacyTier
  );

  return { vkId, token };
}

export function revokeVerificationKey(db: Database, vkId: string): boolean {
  if (typeof vkId !== 'string' || vkId.length === 0) return false;
  const res = db
    .prepare("UPDATE verification_keys SET revoked_at = datetime('now') WHERE vk_id = ? AND revoked_at IS NULL")
    .run(vkId);
  return res.changes > 0;
}

export function revokeVerificationKeyForPrincipal(
  db: Database,
  vkId: string,
  principal: string
): boolean {
  if (typeof vkId !== 'string' || vkId.length === 0) return false;
  if (typeof principal !== 'string' || principal.trim().length === 0) return false;
  const res = db
    .prepare(
      "UPDATE verification_keys SET revoked_at = datetime('now') WHERE vk_id = ? AND principal = ? AND revoked_at IS NULL"
    )
    .run(vkId, principal.trim());
  return res.changes > 0;
}

function parseDbStringArrayColumn(raw: string | null, normalizer: (val: unknown) => string[]): string[] | null {
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new Error('column must be string or null');
  }
  const parsed: unknown = JSON.parse(raw);
  return normalizer(parsed);
}

export function resolveToken(
  db: Database,
  authorization: string | undefined,
  opts: { nowMs?: number; encryptionKeyHex?: string | null } = {}
): AuthPrincipal | null {
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return null;
  const raw = authorization.slice('Bearer '.length).trim();
  if (raw.length === 0 || raw.startsWith('402a_')) return null;

  if (!raw.startsWith('402r_') && raw.includes('.')) {
    try {
      const parsedWire = parseMacaroonWire(raw);
      const row = db
        .prepare(
          `SELECT vk_id, principal, root_secret, max_usd_per_run, max_usd_daily, expires_at,
                  allowed_capabilities, allowed_tiers, privacy_tier, reputation_weight
           FROM verification_keys
           WHERE vk_id = ? AND revoked_at IS NULL`
        )
        .get(parsedWire.vkId) as VerificationKeyRow | undefined;
      if (!row) return null;
      if (typeof row.principal !== 'string' || row.principal.trim().length === 0) return null;
      if (typeof row.reputation_weight !== 'number' || !Number.isFinite(row.reputation_weight) || row.reputation_weight < 0) {
        return null;
      }

      const dbCaps = parseDbStringArrayColumn(row.allowed_capabilities, normalizeCapabilitiesList);
      const dbTiers = parseDbStringArrayColumn(row.allowed_tiers, normalizeTiersList);
      const dbPrivacyTier =
        row.privacy_tier !== null && row.privacy_tier !== undefined
          ? parseStrictPrivacyTier(row.privacy_tier)
          : null;
      const wrappingKeyHex = resolveDefaultEncryptionKey(opts.encryptionKeyHex);
      const rootSecretHex = decryptRootSecret(row.root_secret, row.vk_id, wrappingKeyHex);
      const verified = verifyMacaroon(
        raw,
        {
          vkId: row.vk_id,
          rootSecretHex,
          maxUsdPerRun: row.max_usd_per_run,
          maxUsdDaily: row.max_usd_daily,
          expiresAt: row.expires_at,
          allowedCapabilities: dbCaps,
          allowedTiers: dbTiers,
          privacyTier: dbPrivacyTier
        },
        { nowMs: opts.nowMs }
      );

      return {
        principal: row.principal,
        maxSatsPerJob: null,
        maxTotalSats: null,
        authKind: 'vk_macaroon',
        vkId: verified.vkId,
        tokenHash: null,
        maxUsdPerRun: verified.maxUsdPerRun,
        maxUsdDaily: verified.maxUsdDaily,
        expiresAt: verified.expiresAt,
        expiresAtMs: verified.expiresAtMs,
        allowedCapabilities: verified.allowedCapabilities,
        allowedTiers: verified.allowedTiers,
        privacyTier: verified.privacyTier,
        reputationWeight: row.reputation_weight
      };
    } catch {
      return null;
    }
  }

  const tokenHash = hashToken(raw);
  const row = db
    .prepare('SELECT principal, max_sats_per_job, max_total_sats FROM tokens WHERE token_hash = ? AND revoked_at IS NULL')
    .get(tokenHash) as { principal: string; max_sats_per_job: number | null; max_total_sats: number | null } | undefined;
  if (!row) return null;
  return {
    principal: row.principal,
    maxSatsPerJob: row.max_sats_per_job,
    maxTotalSats: row.max_total_sats,
    authKind: 'legacy_402r',
    vkId: null,
    tokenHash,
    maxUsdPerRun: null,
    maxUsdDaily: null,
    expiresAt: null,
    expiresAtMs: null,
    allowedCapabilities: null,
    allowedTiers: null,
    privacyTier: null,
    reputationWeight: 0
  };
}
