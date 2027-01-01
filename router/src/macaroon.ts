import { createHmac, timingSafeEqual } from 'node:crypto';
import { toCapabilitySlug } from './quote.js';

// Zero-dependency HMAC-SHA256 caveat-chained macaroon engine for delegated
// `<vk_id>.<payload_b64url>` credentials with strict monotonic attenuation.

const MAX_TOKEN_BYTES = 8192;
const MAX_CAVEATS = 64;
const SIG_BYTES = 32;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const TIER_RE = /^[a-z0-9_-]{1,64}$/;
const ISO8601_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type MacaroonErrorCode =
  | 'FORMAT'
  | 'BOUNDS'
  | 'CAVEAT'
  | 'SIGNATURE'
  | 'MONOTONICITY'
  | 'EXPIRED';

export class MacaroonError extends Error {
  readonly code: MacaroonErrorCode;

  constructor(code: MacaroonErrorCode, message: string) {
    super(message);
    this.name = 'MacaroonError';
    this.code = code;
  }
}

export type PrivacyTier = 'green' | 'yellow' | 'red';

export const PRIVACY_TIER_RANK: Record<PrivacyTier, number> = Object.freeze({
  green: 0,
  yellow: 1,
  red: 2
});

export function parseStrictPrivacyTier(value: unknown): PrivacyTier {
  if (typeof value !== 'string') {
    throw new MacaroonError('CAVEAT', 'privacy_tier must be "green", "yellow", or "red"');
  }
  const normalized = value.trim().toLowerCase();
  if (normalized !== 'green' && normalized !== 'yellow' && normalized !== 'red') {
    throw new MacaroonError('CAVEAT', 'privacy_tier must be "green", "yellow", or "red"');
  }
  return normalized;
}

export type MacaroonCaveat =
  | { type: 'max_usd_per_run'; value: number }
  | { type: 'max_usd_daily'; value: number }
  | { type: 'expires_at'; value: number | string }
  | { type: 'capabilities'; value: string[] }
  | { type: 'tiers'; value: string[] }
  | { type: 'privacy_tier'; value: PrivacyTier };

export type CanonicalCaveat =
  | { type: 'max_usd_per_run'; value: number }
  | { type: 'max_usd_daily'; value: number }
  | { type: 'expires_at'; value: number }
  | { type: 'capabilities'; value: string[] }
  | { type: 'tiers'; value: string[] }
  | { type: 'privacy_tier'; value: PrivacyTier };

export interface ParsedMacaroonWire {
  vkId: string;
  v: 1;
  id: string;
  caveats: CanonicalCaveat[];
  sigBuf: Buffer;
}

export interface MintMacaroonOptions {
  vkId: string;
  rootSecretHex: string;
  id: string;
  caveats?: MacaroonCaveat[];
}

export interface RootKeyBounds {
  vkId: string;
  rootSecretHex: string;
  maxUsdPerRun: number | null;
  maxUsdDaily: number | null;
  expiresAt: string | number | null;
  allowedCapabilities: string[] | null;
  allowedTiers: string[] | null;
  privacyTier?: PrivacyTier | null;
}

export interface VerifiedMacaroon {
  vkId: string;
  id: string;
  maxUsdPerRun: number | null;
  maxUsdDaily: number | null;
  expiresAt: string | null;
  expiresAtMs: number | null;
  allowedCapabilities: string[] | null;
  allowedTiers: string[] | null;
  privacyTier: PrivacyTier | null;
}

interface EffectiveState {
  maxUsdPerRun: number | null;
  maxUsdDaily: number | null;
  expiresAtMs: number | null;
  allowedCapabilities: Set<string> | null;
  allowedTiers: Set<string> | null;
  privacyTier: PrivacyTier | null;
}

function assertExactOwnKeys(obj: unknown, expected: readonly string[], label: string): Record<string, unknown> {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new MacaroonError('FORMAT', `${label} must be a plain object`);
  }
  const ownKeys = Object.getOwnPropertyNames(obj);
  for (const key of ownKeys) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new MacaroonError('FORMAT', `${label} contains forbidden property`);
    }
  }
  if (ownKeys.length !== expected.length) {
    throw new MacaroonError('FORMAT', `${label} has unexpected keys`);
  }
  for (const key of expected) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      throw new MacaroonError('FORMAT', `${label} is missing required key`);
    }
  }
  return obj as Record<string, unknown>;
}

function parseJsonStrict(jsonText: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText, (key, value) => {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new MacaroonError('FORMAT', 'payload contains forbidden property');
      }
      return value;
    });
  } catch (err) {
    if (err instanceof MacaroonError) throw err;
    throw new MacaroonError('FORMAT', 'payload is not valid JSON');
  }
  return parsed;
}

function decodeCanonicalBase64Url(input: string, label: string): Buffer {
  if (typeof input !== 'string' || input.length === 0 || !B64URL_RE.test(input)) {
    throw new MacaroonError('FORMAT', `${label} is not valid base64url`);
  }
  if (input.length % 4 === 1) {
    throw new MacaroonError('FORMAT', `${label} has invalid base64url length`);
  }
  const buf = Buffer.from(input, 'base64url');
  if (buf.toString('base64url') !== input) {
    throw new MacaroonError('FORMAT', `${label} is not canonical base64url`);
  }
  return buf;
}

export function parseStrictExpiresAt(value: unknown): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new MacaroonError('CAVEAT', 'expires_at epoch ms must be a positive safe integer');
    }
    return value;
  }
  if (typeof value === 'string') {
    const match = ISO8601_RE.exec(value);
    if (!match) {
      throw new MacaroonError('CAVEAT', 'expires_at must be a strict ISO-8601 timestamp with explicit timezone');
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const frac = match[7];
    const tz = match[8];
    const tzSign = match[9];
    const tzHour = match[10] ? Number(match[10]) : 0;
    const tzMin = match[11] ? Number(match[11]) : 0;

    if (
      month < 1 || month > 12 ||
      day < 1 || day > 31 ||
      hour < 0 || hour > 23 ||
      minute < 0 || minute > 59 ||
      second < 0 || second > 59
    ) {
      throw new MacaroonError('CAVEAT', 'expires_at date/time component is out of range');
    }
    if (tz !== 'Z' && (tzHour > 23 || tzMin > 59)) {
      throw new MacaroonError('CAVEAT', 'expires_at timezone offset is out of range');
    }

    const ms = frac ? Number(frac.slice(0, 3).padEnd(3, '0')) : 0;
    const utcCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
    if (
      utcCheck.getUTCFullYear() !== year ||
      utcCheck.getUTCMonth() !== month - 1 ||
      utcCheck.getUTCDate() !== day ||
      utcCheck.getUTCHours() !== hour ||
      utcCheck.getUTCMinutes() !== minute ||
      utcCheck.getUTCSeconds() !== second
    ) {
      throw new MacaroonError('CAVEAT', 'expires_at calendar date rolled over');
    }

    let epochMs = utcCheck.getTime();
    if (tz !== 'Z') {
      const offsetMs = (tzHour * 60 + tzMin) * 60_000;
      epochMs = tzSign === '+' ? epochMs - offsetMs : epochMs + offsetMs;
    }
    if (!Number.isSafeInteger(epochMs) || epochMs <= 0) {
      throw new MacaroonError('CAVEAT', 'expires_at resolved epoch ms is invalid');
    }
    return epochMs;
  }
  throw new MacaroonError('CAVEAT', 'expires_at must be an integer epoch ms or ISO-8601 string');
}

export function normalizeCapabilitiesList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new MacaroonError('CAVEAT', 'capabilities must be a non-empty string array');
  }
  const slugs = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new MacaroonError('CAVEAT', 'capabilities entries must be strings');
    }
    const slug = toCapabilitySlug(item);
    if (!slug) {
      throw new MacaroonError('CAVEAT', 'capabilities entry normalized to an empty slug');
    }
    slugs.add(slug);
  }
  if (slugs.size === 0) {
    throw new MacaroonError('CAVEAT', 'capabilities set cannot be empty');
  }
  return [...slugs].sort();
}

export function normalizeTiersList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new MacaroonError('CAVEAT', 'tiers must be a non-empty string array');
  }
  const tiers = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new MacaroonError('CAVEAT', 'tiers entries must be strings');
    }
    const normalized = item.trim().toLowerCase();
    if (!TIER_RE.test(normalized)) {
      throw new MacaroonError('CAVEAT', 'tiers entry contains invalid characters');
    }
    tiers.add(normalized);
  }
  if (tiers.size === 0) {
    throw new MacaroonError('CAVEAT', 'tiers set cannot be empty');
  }
  return [...tiers].sort();
}

function canonicalizeCaveat(raw: unknown): CanonicalCaveat {
  const obj = assertExactOwnKeys(raw, ['type', 'value'], 'caveat');
  const type = obj.type;
  const value = obj.value;

  switch (type) {
    case 'max_usd_per_run': {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw new MacaroonError('CAVEAT', 'max_usd_per_run must be a positive finite number');
      }
      return { type: 'max_usd_per_run', value };
    }
    case 'max_usd_daily': {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw new MacaroonError('CAVEAT', 'max_usd_daily must be a positive finite number');
      }
      return { type: 'max_usd_daily', value };
    }
    case 'expires_at': {
      return { type: 'expires_at', value: parseStrictExpiresAt(value) };
    }
    case 'capabilities': {
      return { type: 'capabilities', value: normalizeCapabilitiesList(value) };
    }
    case 'tiers': {
      return { type: 'tiers', value: normalizeTiersList(value) };
    }
    case 'privacy_tier': {
      return { type: 'privacy_tier', value: parseStrictPrivacyTier(value) };
    }
    default:
      throw new MacaroonError('CAVEAT', 'unknown caveat type');
  }
}

export function encodeCaveatBytes(caveat: MacaroonCaveat): string {
  const c = canonicalizeCaveat(caveat);
  switch (c.type) {
    case 'max_usd_per_run':
      return `max_usd_per_run:${c.value}`;
    case 'max_usd_daily':
      return `max_usd_daily:${c.value}`;
    case 'expires_at':
      return `expires_at:${c.value}`;
    case 'capabilities':
      return `capabilities:${c.value.join(',')}`;
    case 'tiers':
      return `tiers:${c.value.join(',')}`;
    case 'privacy_tier':
      return `privacy_tier:${c.value}`;
  }
}

function assertValidVkId(vkId: unknown): string {
  if (typeof vkId !== 'string' || !ID_RE.test(vkId) || vkId.startsWith('402r_')) {
    throw new MacaroonError('FORMAT', 'invalid verification key id');
  }
  return vkId;
}

function parseRootSecret(rootSecretHex: unknown): Buffer {
  if (typeof rootSecretHex !== 'string' || !HEX64_RE.test(rootSecretHex)) {
    throw new MacaroonError('FORMAT', 'root_secret must be 64 hex characters');
  }
  return Buffer.from(rootSecretHex, 'hex');
}

function initialSignature(rootSecretBuf: Buffer, vkId: string, id: string): Buffer {
  return createHmac('sha256', rootSecretBuf).update(`v1\0${vkId}\0${id}`, 'utf8').digest();
}

function chainCaveats(startSig: Buffer, caveats: readonly CanonicalCaveat[]): Buffer {
  let sig = startSig;
  for (const caveat of caveats) {
    sig = createHmac('sha256', sig).update(encodeCaveatBytes(caveat), 'utf8').digest();
  }
  return sig;
}

function applyMonotonicCaveats(initial: EffectiveState, caveats: readonly CanonicalCaveat[]): EffectiveState {
  let maxUsdPerRun = initial.maxUsdPerRun;
  let maxUsdDaily = initial.maxUsdDaily;
  let expiresAtMs = initial.expiresAtMs;
  let allowedCapabilities = initial.allowedCapabilities ? new Set(initial.allowedCapabilities) : null;
  let allowedTiers = initial.allowedTiers ? new Set(initial.allowedTiers) : null;
  let privacyTier = initial.privacyTier;

  for (const caveat of caveats) {
    switch (caveat.type) {
      case 'max_usd_per_run': {
        if (maxUsdPerRun !== null && caveat.value > maxUsdPerRun) {
          throw new MacaroonError('MONOTONICITY', 'max_usd_per_run caveat cannot widen existing bound');
        }
        maxUsdPerRun = caveat.value;
        break;
      }
      case 'max_usd_daily': {
        if (maxUsdDaily !== null && caveat.value > maxUsdDaily) {
          throw new MacaroonError('MONOTONICITY', 'max_usd_daily caveat cannot widen existing bound');
        }
        maxUsdDaily = caveat.value;
        break;
      }
      case 'expires_at': {
        if (expiresAtMs !== null && caveat.value > expiresAtMs) {
          throw new MacaroonError('MONOTONICITY', 'expires_at caveat cannot widen existing bound');
        }
        expiresAtMs = caveat.value;
        break;
      }
      case 'capabilities': {
        if (caveat.value.length === 0) {
          throw new MacaroonError('MONOTONICITY', 'capabilities caveat cannot be empty');
        }
        if (allowedCapabilities !== null) {
          for (const cap of caveat.value) {
            if (!allowedCapabilities.has(cap)) {
              throw new MacaroonError('MONOTONICITY', 'capabilities caveat must be a subset of existing bound');
            }
          }
        }
        const next = new Set(caveat.value);
        if (next.size === 0) {
          throw new MacaroonError('MONOTONICITY', 'capabilities caveat cannot be empty');
        }
        allowedCapabilities = next;
        break;
      }
      case 'tiers': {
        if (caveat.value.length === 0) {
          throw new MacaroonError('MONOTONICITY', 'tiers caveat cannot be empty');
        }
        if (allowedTiers !== null) {
          for (const tier of caveat.value) {
            if (!allowedTiers.has(tier)) {
              throw new MacaroonError('MONOTONICITY', 'tiers caveat must be a subset of existing bound');
            }
          }
        }
        const next = new Set(caveat.value);
        if (next.size === 0) {
          throw new MacaroonError('MONOTONICITY', 'tiers caveat cannot be empty');
        }
        allowedTiers = next;
        break;
      }
      case 'privacy_tier': {
        if (privacyTier !== null && PRIVACY_TIER_RANK[caveat.value] > PRIVACY_TIER_RANK[privacyTier]) {
          throw new MacaroonError('MONOTONICITY', 'privacy_tier caveat cannot widen existing bound');
        }
        privacyTier = caveat.value;
        break;
      }
    }
  }

  return { maxUsdPerRun, maxUsdDaily, expiresAtMs, allowedCapabilities, allowedTiers, privacyTier };
}

export function parseMacaroonWire(token: string): ParsedMacaroonWire {
  if (typeof token !== 'string' || token.length === 0) {
    throw new MacaroonError('FORMAT', 'token must be a non-empty string');
  }
  if (Buffer.byteLength(token, 'utf8') > MAX_TOKEN_BYTES) {
    throw new MacaroonError('BOUNDS', 'token exceeds maximum byte length');
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    throw new MacaroonError('FORMAT', 'token must contain exactly one separator');
  }
  const [rawVkId, payloadB64Url] = parts;
  const vkId = assertValidVkId(rawVkId);
  const payloadBuf = decodeCanonicalBase64Url(payloadB64Url, 'payload');
  const parsed = parseJsonStrict(payloadBuf.toString('utf8'));
  const obj = assertExactOwnKeys(parsed, ['v', 'id', 'caveats', 'sig'], 'macaroon payload');

  if (obj.v !== 1) {
    throw new MacaroonError('FORMAT', 'unsupported macaroon version');
  }
  if (typeof obj.id !== 'string' || !ID_RE.test(obj.id)) {
    throw new MacaroonError('FORMAT', 'invalid macaroon id');
  }
  if (!Array.isArray(obj.caveats)) {
    throw new MacaroonError('FORMAT', 'caveats must be an array');
  }
  if (obj.caveats.length > MAX_CAVEATS) {
    throw new MacaroonError('BOUNDS', 'too many caveats');
  }
  const sigBuf = decodeCanonicalBase64Url(obj.sig as string, 'signature');
  if (sigBuf.length !== SIG_BYTES) {
    throw new MacaroonError('FORMAT', 'invalid signature byte length');
  }

  const caveats = obj.caveats.map((c) => canonicalizeCaveat(c));
  return { vkId, v: 1, id: obj.id, caveats, sigBuf };
}

function encodeMacaroonWire(vkId: string, id: string, caveats: CanonicalCaveat[], sigBuf: Buffer): string {
  const payload = {
    v: 1,
    id,
    caveats,
    sig: sigBuf.toString('base64url')
  };
  const payloadB64Url = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const token = `${vkId}.${payloadB64Url}`;
  if (Buffer.byteLength(token, 'utf8') > MAX_TOKEN_BYTES) {
    throw new MacaroonError('BOUNDS', 'encoded token exceeds maximum byte length');
  }
  return token;
}

export function mintMacaroon(opts: MintMacaroonOptions): string {
  const vkId = assertValidVkId(opts.vkId);
  const rootSecretBuf = parseRootSecret(opts.rootSecretHex);
  if (typeof opts.id !== 'string' || !ID_RE.test(opts.id)) {
    throw new MacaroonError('FORMAT', 'invalid macaroon id');
  }
  const rawCaveats = opts.caveats ?? [];
  if (!Array.isArray(rawCaveats)) {
    throw new MacaroonError('FORMAT', 'caveats must be an array');
  }
  if (rawCaveats.length > MAX_CAVEATS) {
    throw new MacaroonError('BOUNDS', 'too many caveats');
  }
  const caveats = rawCaveats.map((c) => canonicalizeCaveat(c));
  applyMonotonicCaveats(
    {
      maxUsdPerRun: null,
      maxUsdDaily: null,
      expiresAtMs: null,
      allowedCapabilities: null,
      allowedTiers: null,
      privacyTier: null
    },
    caveats
  );
  const sig = chainCaveats(initialSignature(rootSecretBuf, vkId, opts.id), caveats);
  return encodeMacaroonWire(vkId, opts.id, caveats, sig);
}

export function attenuateMacaroon(token: string, newCaveats: MacaroonCaveat[]): string {
  const parent = parseMacaroonWire(token);
  if (!Array.isArray(newCaveats)) {
    throw new MacaroonError('FORMAT', 'newCaveats must be an array');
  }
  if (parent.caveats.length + newCaveats.length > MAX_CAVEATS) {
    throw new MacaroonError('BOUNDS', 'attenuated token exceeds maximum caveat count');
  }
  const canonicalNew = newCaveats.map((c) => canonicalizeCaveat(c));
  const combined = [...parent.caveats, ...canonicalNew];
  applyMonotonicCaveats(
    {
      maxUsdPerRun: null,
      maxUsdDaily: null,
      expiresAtMs: null,
      allowedCapabilities: null,
      allowedTiers: null,
      privacyTier: null
    },
    combined
  );
  const nextSig = chainCaveats(parent.sigBuf, canonicalNew);
  return encodeMacaroonWire(parent.vkId, parent.id, combined, nextSig);
}

export function verifyMacaroon(
  token: string,
  rootKeyBounds: RootKeyBounds,
  opts: { nowMs?: number } = {}
): VerifiedMacaroon {
  const parsed = parseMacaroonWire(token);
  const expectedVkId = assertValidVkId(rootKeyBounds.vkId);
  if (parsed.vkId !== expectedVkId) {
    throw new MacaroonError('SIGNATURE', 'verification key id mismatch');
  }
  const rootSecretBuf = parseRootSecret(rootKeyBounds.rootSecretHex);

  const initialMaxUsdPerRun =
    rootKeyBounds.maxUsdPerRun === null || rootKeyBounds.maxUsdPerRun === undefined
      ? null
      : rootKeyBounds.maxUsdPerRun;
  if (initialMaxUsdPerRun !== null && (typeof initialMaxUsdPerRun !== 'number' || !Number.isFinite(initialMaxUsdPerRun) || initialMaxUsdPerRun <= 0)) {
    throw new MacaroonError('CAVEAT', 'invalid root maxUsdPerRun');
  }
  const initialMaxUsdDaily =
    rootKeyBounds.maxUsdDaily === null || rootKeyBounds.maxUsdDaily === undefined
      ? null
      : rootKeyBounds.maxUsdDaily;
  if (initialMaxUsdDaily !== null && (typeof initialMaxUsdDaily !== 'number' || !Number.isFinite(initialMaxUsdDaily) || initialMaxUsdDaily <= 0)) {
    throw new MacaroonError('CAVEAT', 'invalid root maxUsdDaily');
  }
  const initialExpiresAtMs =
    rootKeyBounds.expiresAt === null || rootKeyBounds.expiresAt === undefined
      ? null
      : parseStrictExpiresAt(rootKeyBounds.expiresAt);
  const initialCapabilities =
    rootKeyBounds.allowedCapabilities === null || rootKeyBounds.allowedCapabilities === undefined
      ? null
      : new Set(normalizeCapabilitiesList(rootKeyBounds.allowedCapabilities));
  const initialTiers =
    rootKeyBounds.allowedTiers === null || rootKeyBounds.allowedTiers === undefined
      ? null
      : new Set(normalizeTiersList(rootKeyBounds.allowedTiers));
  const initialPrivacyTier =
    rootKeyBounds.privacyTier === null || rootKeyBounds.privacyTier === undefined
      ? null
      : parseStrictPrivacyTier(rootKeyBounds.privacyTier);

  const expectedSig = chainCaveats(initialSignature(rootSecretBuf, parsed.vkId, parsed.id), parsed.caveats);
  if (expectedSig.length !== SIG_BYTES || parsed.sigBuf.length !== SIG_BYTES || !timingSafeEqual(expectedSig, parsed.sigBuf)) {
    throw new MacaroonError('SIGNATURE', 'macaroon signature verification failed');
  }

  const effective = applyMonotonicCaveats(
    {
      maxUsdPerRun: initialMaxUsdPerRun,
      maxUsdDaily: initialMaxUsdDaily,
      expiresAtMs: initialExpiresAtMs,
      allowedCapabilities: initialCapabilities,
      allowedTiers: initialTiers,
      privacyTier: initialPrivacyTier
    },
    parsed.caveats
  );

  const nowMs = opts.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new MacaroonError('EXPIRED', 'invalid evaluation timestamp');
  }
  if (effective.expiresAtMs !== null && nowMs >= effective.expiresAtMs) {
    throw new MacaroonError('EXPIRED', 'macaroon has expired');
  }

  return {
    vkId: parsed.vkId,
    id: parsed.id,
    maxUsdPerRun: effective.maxUsdPerRun,
    maxUsdDaily: effective.maxUsdDaily,
    expiresAt: effective.expiresAtMs !== null ? new Date(effective.expiresAtMs).toISOString() : null,
    expiresAtMs: effective.expiresAtMs,
    allowedCapabilities: effective.allowedCapabilities !== null ? [...effective.allowedCapabilities].sort() : null,
    allowedTiers: effective.allowedTiers !== null ? [...effective.allowedTiers].sort() : null,
    privacyTier: effective.privacyTier
  };
}
