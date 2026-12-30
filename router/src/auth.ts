import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import {
  mintMacaroon,
  normalizeCapabilitiesList,
  normalizeTiersList,
  parseMacaroonWire,
  parseStrictExpiresAt,
  verifyMacaroon,
  type MacaroonCaveat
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
  maxUsdPerRun: number | null;
  maxUsdDaily: number | null;
  expiresAt: string | null;
  expiresAtMs: number | null;
  allowedCapabilities: string[] | null;
  allowedTiers: string[] | null;
  reputationWeight: number;
}

export interface IssueVerificationKeyOptions {
  maxUsdPerRun?: number | null;
  maxUsdDaily?: number | null;
  expiresAt?: string | number | null;
  allowedCapabilities?: string[] | null;
  allowedTiers?: string[] | null;
  caveats?: MacaroonCaveat[];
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
      allowedTiers
    },
    { nowMs: 0 }
  );

  db.prepare(
    `INSERT INTO verification_keys
      (vk_id, principal, root_secret, max_usd_per_run, max_usd_daily, expires_at,
       allowed_capabilities, allowed_tiers, reputation_weight)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0.0)`
  ).run(
    vkId,
    normalizedPrincipal,
    rootSecretHex,
    maxUsdPerRun,
    maxUsdDaily,
    expiresAtIso,
    allowedCapabilities !== null ? JSON.stringify(allowedCapabilities) : null,
    allowedTiers !== null ? JSON.stringify(allowedTiers) : null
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
  opts: { nowMs?: number } = {}
): AuthPrincipal | null {
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return null;
  const raw = authorization.slice('Bearer '.length).trim();
  if (raw.length === 0) return null;

  if (!raw.startsWith('402r_') && raw.includes('.')) {
    try {
      const parsedWire = parseMacaroonWire(raw);
      const row = db
        .prepare(
          `SELECT vk_id, principal, root_secret, max_usd_per_run, max_usd_daily, expires_at,
                  allowed_capabilities, allowed_tiers, reputation_weight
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
      const verified = verifyMacaroon(
        raw,
        {
          vkId: row.vk_id,
          rootSecretHex: row.root_secret,
          maxUsdPerRun: row.max_usd_per_run,
          maxUsdDaily: row.max_usd_daily,
          expiresAt: row.expires_at,
          allowedCapabilities: dbCaps,
          allowedTiers: dbTiers
        },
        { nowMs: opts.nowMs }
      );

      return {
        principal: row.principal,
        maxSatsPerJob: null,
        maxTotalSats: null,
        authKind: 'vk_macaroon',
        vkId: verified.vkId,
        maxUsdPerRun: verified.maxUsdPerRun,
        maxUsdDaily: verified.maxUsdDaily,
        expiresAt: verified.expiresAt,
        expiresAtMs: verified.expiresAtMs,
        allowedCapabilities: verified.allowedCapabilities,
        allowedTiers: verified.allowedTiers,
        reputationWeight: row.reputation_weight
      };
    } catch {
      return null;
    }
  }

  const row = db
    .prepare('SELECT principal, max_sats_per_job, max_total_sats FROM tokens WHERE token_hash = ? AND revoked_at IS NULL')
    .get(hashToken(raw)) as { principal: string; max_sats_per_job: number | null; max_total_sats: number | null } | undefined;
  if (!row) return null;
  return {
    principal: row.principal,
    maxSatsPerJob: row.max_sats_per_job,
    maxTotalSats: row.max_total_sats,
    authKind: 'legacy_402r',
    vkId: null,
    maxUsdPerRun: null,
    maxUsdDaily: null,
    expiresAt: null,
    expiresAtMs: null,
    allowedCapabilities: null,
    allowedTiers: null,
    reputationWeight: 0
  };
}
