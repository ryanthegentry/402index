import type { Database } from 'better-sqlite3';
import { loadActiveDegradedRoutes } from './db.js';
import { isExcludedCatalogRow, isHealthyEligibleCatalogRow } from './discover-helpers.js';
import type { PrivacyTier } from './macaroon.js';
import { buildAnonymizedUpstreamHeaders, UNIFORM_ROUTER_USER_AGENT } from './privacy/headers.js';
import { isWaveASettleableCandidate, resolveApiBases, toCapabilitySlug, type Candidate } from './quote.js';
import { normalizePrivacyTier } from './vendors/registry.js';

const SERVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const FORBIDDEN_URL_SCHEME_RE = /^(?:https?|ftp|file|data|javascript|vbscript):/i;
const UPSTREAM_MAX_BYTES = 512 * 1024;
const MAX_INPUT_SCHEMA_BYTES = 32 * 1024;

export function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

export function asNullableNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  return null;
}

export function asNullableString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isTruthyFlag(val: unknown): boolean {
  return val === true || val === 1;
}

export function normalizeCapabilitiesList(raw: unknown): string[] {
  let items: unknown[] = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) items = parsed;
      } catch {
        items = [];
      }
    } else if (trimmed.length > 0) {
      items = trimmed.split(',');
    }
  }
  const slugs = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const slug = toCapabilitySlug(item);
    if (slug) slugs.add(slug);
  }
  return [...slugs];
}

export function normalizeRailsList(row: Record<string, unknown>): string[] {
  if (Array.isArray(row.rails) && row.rails.length > 0) {
    const out: string[] = [];
    for (const r of row.rails) {
      if (typeof r !== 'string') continue;
      const t = r.trim();
      if (!t) continue;
      if (t.toLowerCase() === 'both') {
        out.push('L402', 'x402');
      } else {
        out.push(t);
      }
    }
    if (out.length > 0) return out;
  }
  if (typeof row.protocol === 'string') {
    const p = row.protocol.trim();
    if (!p) return [];
    if (p.toLowerCase() === 'both') return ['L402', 'x402'];
    return [p];
  }
  return [];
}

export function parseBoundedInputSchema(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > MAX_INPUT_SCHEMA_BYTES) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  if (isPlainObject(raw)) {
    try {
      return Buffer.byteLength(JSON.stringify(raw), 'utf8') <= MAX_INPUT_SCHEMA_BYTES ? raw : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function normalizeSupplyTier(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

export function validateServiceId(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed !== raw ||
    !SERVICE_ID_RE.test(trimmed) ||
    trimmed.includes('..') ||
    FORBIDDEN_URL_SCHEME_RE.test(trimmed)
  ) {
    return {
      ok: false,
      error: 'VALIDATION_ERROR: service_id must match /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/ without traversal or URL schemes'
    };
  }
  return { ok: true, value: trimmed };
}

export async function fetchBoundedJson(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number
): Promise<
  | { ok: true; status: number; body: unknown }
  | { ok: false; status: number | null; reason: string; timedOut: boolean }
> {
  if (timeoutMs <= 0) {
    return { ok: false, status: null, reason: 'timeout', timedOut: true };
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: buildAnonymizedUpstreamHeaders({
        headers: { Accept: 'application/json' },
        userAgent: UNIFORM_ROUTER_USER_AGENT
      }),
      redirect: 'manual',
      signal: controller.signal
    });
    if (res.status < 200 || res.status >= 300) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: res.status, reason: `http_${res.status}`, timedOut: false };
    }
    const cl = res.headers.get('content-length');
    if (cl && Number.isFinite(Number(cl)) && Number(cl) > UPSTREAM_MAX_BYTES) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: res.status, reason: 'body_too_large', timedOut: false };
    }

    let text: string;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
          total += chunk.byteLength;
          if (total > UPSTREAM_MAX_BYTES) {
            await reader.cancel().catch(() => {});
            return { ok: false, status: res.status, reason: 'body_too_large', timedOut: false };
          }
          chunks.push(chunk);
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
      text = Buffer.concat(chunks).toString('utf8');
    } else {
      text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > UPSTREAM_MAX_BYTES) {
        return { ok: false, status: res.status, reason: 'body_too_large', timedOut: false };
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, status: res.status, reason: 'invalid_json', timedOut: false };
    }
    return { ok: true, status: res.status, body: parsed };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isTimeout =
      timedOut ||
      controller.signal.aborted ||
      (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'));
    return {
      ok: false,
      status: null,
      reason: isTimeout ? 'timeout' : msg,
      timedOut: isTimeout
    };
  } finally {
    clearTimeout(timer);
  }
}

export function buildTelemetryFromRow(row: Record<string, unknown> | null): {
  delivery_verified: boolean | null;
  delivery_rate: number | null;
  outcomes_count: number;
  loss_sats: number;
  latency_p50_ms: number | null;
  reliability_score: number | null;
} {
  if (!row) {
    return {
      delivery_verified: null,
      delivery_rate: null,
      outcomes_count: 0,
      loss_sats: 0,
      latency_p50_ms: null,
      reliability_score: null
    };
  }
  const deliveryVerified =
    typeof row.delivery_verified === 'boolean'
      ? row.delivery_verified
      : row.delivery_verified === 1
        ? true
        : row.delivery_verified === 0
          ? false
          : null;
  return {
    delivery_verified: deliveryVerified,
    delivery_rate: asNullableNumber(row.delivery_rate),
    outcomes_count: Math.max(0, Math.trunc(asNullableNumber(row.outcomes_count) ?? 0)),
    loss_sats: Math.max(0, Math.trunc(asNullableNumber(row.loss_sats) ?? 0)),
    latency_p50_ms: asNullableNumber(row.latency_p50_ms),
    reliability_score: asNullableNumber(row.reliability_score)
  };
}

export function isWaveASettleableCatalogRow(row: Record<string, unknown>): boolean {
  return isWaveASettleableCandidate({
    resaleTier: normalizeSupplyTier(row.resale_tier),
    protocol: asNullableString(row.protocol),
    rails: normalizeRailsList(row),
    paymentNetwork: asNullableString(row.payment_network),
    paymentAsset: asNullableString(row.payment_asset),
    mppIntent: asNullableString(row.mpp_intent)
  });
}

export function catalogRowToCandidate(
  row: Record<string, unknown>,
  db: Database,
  nowMs: number,
  fallback = false
): Candidate | null {
  const id = asNullableString(row.id);
  const url = asNullableString(row.url);
  if (!id || !url) return null;
  if (!isHealthyEligibleCatalogRow(row)) return null;

  const rails = normalizeRailsList(row);
  const priceSats = Math.max(0, Math.trunc(asNullableNumber(row.price_sats) ?? 0));
  const degradedRoutes = loadActiveDegradedRoutes(db, id, nowMs);
  const resaleTier = normalizeSupplyTier(row.resale_tier);
  const wrapperSlug = asNullableString(row.wrapper_slug);
  const paymentNetwork = asNullableString(row.payment_network);
  const paymentAsset = asNullableString(row.payment_asset);
  const mppIntent = asNullableString(row.mpp_intent);

  const candidate: Candidate = {
    id,
    name: asNullableString(row.name) ?? url,
    url,
    priceSats,
    latencyMs: asNullableNumber(row.latency_p50_ms),
    httpMethod: asNullableString(row.http_method) ?? 'GET',
    score: asNullableNumber(row.authority_score) ?? 0,
    fallback,
    degradedRoutes,
    belowCatalogFloor: false,
    protocol: asNullableString(row.protocol) ?? undefined,
    rails,
    ...(paymentNetwork !== null ? { paymentNetwork } : {}),
    ...(paymentAsset !== null ? { paymentAsset } : {}),
    ...(mppIntent !== null ? { mppIntent } : {}),
    deliveryRate: asNullableNumber(row.delivery_rate),
    deliveryVerified: isTruthyFlag(row.delivery_verified),
    capabilities: normalizeCapabilitiesList(row.capabilities),
    supplyTier: normalizeSupplyTier(row.supply_tier),
    privacyTier: normalizePrivacyTier(row.privacy_tier),
    inputSchema: parseBoundedInputSchema(row.input_schema),
    ...(resaleTier ? { resaleTier } : {}),
    ...(wrapperSlug ? { wrapperSlug } : {})
  };
  if (!isWaveASettleableCandidate(candidate)) return null;
  return candidate;
}

export async function fetchServiceWithFallbacks(params: {
  serviceId: string;
  indexApiBase: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  privacyTier?: PrivacyTier | null;
}): Promise<
  | { ok: true; row: Record<string, unknown>; fallbacks: Record<string, unknown>[] }
  | { ok: false; code: string; message: string }
> {
  const { serviceId, indexApiBase, fetchImpl, timeoutMs, privacyTier } = params;
  const { v1Base } = resolveApiBases(indexApiBase);
  const deadlineWall = Date.now() + timeoutMs;
  const svcUrl = `${v1Base}/services/${encodeURIComponent(serviceId)}`;
  const svcRes = await fetchBoundedJson(fetchImpl, svcUrl, deadlineWall - Date.now());
  if (!svcRes.ok) {
    if (svcRes.status === 404) {
      return { ok: false, code: 'SERVICE_NOT_FOUND', message: `Service "${serviceId}" not found` };
    }
    return {
      ok: false,
      code: 'UPSTREAM_FAILED',
      message: `Failed to fetch service "${serviceId}" (${svcRes.reason})`
    };
  }
  if (!isPlainObject(svcRes.body)) {
    return { ok: false, code: 'UPSTREAM_FAILED', message: `Malformed service response for "${serviceId}"` };
  }
  const row = svcRes.body;
  if (isExcludedCatalogRow(row)) {
    return {
      ok: false,
      code: 'SERVICE_UNAVAILABLE',
      message: `Service "${serviceId}" is quarantined, template, demo, or inactive`
    };
  }
  if (row.health_status !== 'healthy') {
    return {
      ok: false,
      code: 'SERVICE_UNHEALTHY',
      message: `Service "${serviceId}" is not healthy (status: ${String(row.health_status ?? 'unknown')})`
    };
  }

  let fallbacks: Record<string, unknown>[] = [];
  const rem = deadlineWall - Date.now();
  if (rem > 25) {
    const fbUrl = new URL(`${v1Base}/services/${encodeURIComponent(serviceId)}/fallbacks`);
    fbUrl.searchParams.set('limit', '5');
    if (privacyTier) fbUrl.searchParams.set('privacy_tier', privacyTier);
    const fbRes = await fetchBoundedJson(fetchImpl, fbUrl.toString(), rem);
    if (fbRes.ok && isPlainObject(fbRes.body) && Array.isArray(fbRes.body.fallbacks)) {
      fallbacks = fbRes.body.fallbacks.filter(isPlainObject);
    }
  }

  return { ok: true, row, fallbacks };
}
