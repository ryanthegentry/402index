import { createHash } from 'node:crypto';
import {
  isForbiddenPrivacyHeaderName,
  sanitizePrivacyErrorText,
  UNIFORM_ROUTER_USER_AGENT
} from '../privacy/headers.js';
import { deriveOpaqueVendorTenantId } from '../privacy/tenant-id.js';
import type { Candidate } from '../quote.js';
import { canonicalJson } from '../receipts.js';
import {
  DEFAULT_CALLER_URL_PROBE_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  VendorError,
  probePublicCallerUrlSize,
  safeFetch,
  validatePublicCallerUrl,
  validateUpstreamUrl,
  type ResolveDnsFn
} from '../vendors/safe-fetch.js';
import {
  DEFAULT_RATE_LIMIT_MAX_WAIT_MS,
  buildCacheKey,
  createUpstreamRateLimiter,
  createVendorCache,
  isWholesaleKeyValidForAuth,
  splitPairSecret,
  type BuiltUpstreamRequest,
  type PostParseRedirectOutcome,
  type PostParseRedirectRequest,
  type UpstreamRateLimiter,
  type VendorCache,
  type VendorRegistry,
  type VendorWrapperSpec
} from '../vendors/registry.js';
import type { ZeroCogsApiKeys } from '../vendors/zero-cogs/index.js';
import type { RedeemJob, Route, RouteQuote, RouteQuoteContext, UpstreamRequest } from './index.js';

export interface SaasResellerRouteOptions {
  registry: VendorRegistry;
  vendorKeys?: Record<string, string>;
  privacyTenantSalt?: string;
  privacyTenantEpoch?: string;
  openMeteoCommercialApiKey?: string;
  zeroCogsKeys?: ZeroCogsApiKeys;
  fetchImpl?: typeof fetch;
  resolveDns?: ResolveDnsFn;
  cache?: VendorCache;
  rateLimiter?: UpstreamRateLimiter;
  nowMs?: () => number;
}

interface DatasetCacheEntry {
  dataset: unknown;
  expiresAt: number;
}

interface OAuthTokenCacheEntry {
  accessToken: string;
  expiresAt: number;
}

const OAUTH_TOKEN_MAX_BYTES = 64 * 1024;
const DEFAULT_OAUTH_SAFETY_MARGIN_MS = 60_000;
const CONTROL_CHAR_RE = /[\r\n\u0000-\u001F\u007F]/;
const ASYNC_JOB_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_ASYNC_POLLS = 30;
const DEFAULT_ASYNC_POLL_INTERVAL_MS = 1_500;
const MAX_SECONDARY_FALLBACK_TIMEOUT_MS = 10_000;
const MAX_POST_PARSE_REDIRECT_URLS = 20;
const MAX_POST_PARSE_REDIRECT_CONCURRENCY = 5;
const MAX_POST_PARSE_REDIRECT_PER_REQUEST_TIMEOUT_MS = 2_000;
const MAX_POST_PARSE_REDIRECT_TOTAL_BUDGET_MS = 6_000;
const REDIRECT_HTTP_STATUSES = new Set([301, 302, 303, 307, 308]);
const FALLBACK_STRIP_HEADERS = new Set([
  'authorization',
  'user-agent',
  'x-api-key',
  'api-key',
  'apikey',
  'x-auth-token',
  'x-access-token',
  'ocp-apim-subscription-key',
  'payment-signature',
  'x-payment',
  'payment-authorization'
]);

function sleepUnref(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function formatValidationErrorMessage(
  slug: string,
  issues: readonly { message?: string }[]
): string {
  const summary = issues
    .map((i) => (typeof i.message === 'string' ? i.message.trim() : ''))
    .filter(Boolean)
    .join('; ');
  return summary
    ? `Invalid parameters for wrapper "${slug}": ${summary}`
    : `Invalid parameters for wrapper "${slug}"`;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function extractWrapperParams(req: UpstreamRequest): Record<string, unknown> {
  if (Array.isArray(req.params)) {
    throw new VendorError(
      'VALIDATION_ERROR',
      'Reseller wrappers require a JSON object for params, not an array'
    );
  }
  if (isPlainObject(req.params)) {
    return req.params;
  }
  if (typeof req.rawInput === 'string' && req.rawInput.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(req.rawInput);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      // fall through to body / URL query params
    }
  }
  if (typeof req.body === 'string' && req.body.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(req.body);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      // fall through to URL query params
    }
  }
  try {
    const parsedUrl = new URL(req.url);
    const out: Record<string, unknown> = {};
    for (const [k, v] of parsedUrl.searchParams.entries()) {
      out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function sanitizeHeaders(
  raw: Record<string, string> | null | undefined,
  stripHeaderLower?: ReadonlySet<string>
): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') continue;
    const lower = k.toLowerCase();
    // Never transmit Authorization: L402 or forbidden privacy headers on reseller upstreams
    if (lower === 'authorization' && /^\s*l402\b/i.test(v)) {
      continue;
    }
    if (isForbiddenPrivacyHeaderName(lower)) {
      continue;
    }
    if (stripHeaderLower && stripHeaderLower.has(lower)) {
      continue;
    }
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function createSaasResellerRoute(options: SaasResellerRouteOptions): Route {
  const { registry, resolveDns } = options;
  const vendorKeys: Record<string, string> = { ...(options.vendorKeys ?? {}) };
  const trimOpt = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const zc = options.zeroCogsKeys ?? {};
  const openMeteoKey =
    trimOpt(zc.openMeteoCommercialApiKey) || trimOpt(options.openMeteoCommercialApiKey);
  const dataGovKey = trimOpt(zc.dataGovApiKey);
  const usptoKey = trimOpt(zc.usptoApiKey);
  const epoConsumerKey = trimOpt(zc.epoConsumerKey);
  const epoConsumerSecret = trimOpt(zc.epoConsumerSecret);
  const samGovKey = trimOpt(zc.samGovApiKey);
  const ukCompaniesHouseKey = trimOpt(zc.ukCompaniesHouseKey);
  const nvdKey = trimOpt(zc.nvdApiKey);
  const blsKey = trimOpt(zc.blsApiKey);
  const eiaKey = trimOpt(zc.eiaApiKey);
  const wtoKey = trimOpt(zc.wtoApiKey);
  const githubAdvisoryToken = trimOpt(zc.githubAdvisoryToken);
  const privacyTenantSalt = trimOpt(options.privacyTenantSalt);
  const privacyTenantEpoch = trimOpt(options.privacyTenantEpoch) || '0';

  // Explicitly exclude non-secret unpaywallEmail from redactionEnv and secretCandidates
  const redactionEnv: Record<string, string> = {
    ...vendorKeys,
    ...(privacyTenantSalt ? { PRIVACY_TENANT_SALT: privacyTenantSalt } : {}),
    ...(openMeteoKey ? { OPEN_METEO_COMMERCIAL_API_KEY: openMeteoKey } : {}),
    ...(dataGovKey ? { DATA_GOV_API_KEY: dataGovKey } : {}),
    ...(usptoKey ? { USPTO_API_KEY: usptoKey } : {}),
    ...(epoConsumerKey ? { EPO_CONSUMER_KEY: epoConsumerKey } : {}),
    ...(epoConsumerSecret ? { EPO_CONSUMER_SECRET: epoConsumerSecret } : {}),
    ...(samGovKey ? { SAM_GOV_API_KEY: samGovKey } : {}),
    ...(ukCompaniesHouseKey ? { UK_COMPANIES_HOUSE_KEY: ukCompaniesHouseKey } : {}),
    ...(nvdKey ? { NVD_API_KEY: nvdKey } : {}),
    ...(blsKey ? { BLS_API_KEY: blsKey } : {}),
    ...(eiaKey ? { EIA_API_KEY: eiaKey } : {}),
    ...(wtoKey ? { WTO_API_KEY: wtoKey } : {}),
    ...(githubAdvisoryToken ? { GITHUB_ADVISORY_TOKEN: githubAdvisoryToken } : {})
  };
  const staticVendorSecrets: string[] = [];
  const pairLeftByEnvVar = new Map<string, string>();
  for (const [envVar, rawVal] of Object.entries(vendorKeys)) {
    const trimmed = trimOpt(rawVal);
    if (!trimmed) continue;
    staticVendorSecrets.push(trimmed);
    const pair = splitPairSecret(trimmed);
    if (pair) {
      const [left, right] = pair;
      if (left.length >= 4) pairLeftByEnvVar.set(envVar, left);
      if (right.length >= 4) staticVendorSecrets.push(right);
      const b64 = Buffer.from(trimmed, 'utf8').toString('base64');
      if (b64.length >= 4) staticVendorSecrets.push(b64);
    }
  }
  const staticSecretCandidates: readonly string[] = [
    privacyTenantSalt,
    ...staticVendorSecrets,
    openMeteoKey,
    dataGovKey,
    usptoKey,
    epoConsumerKey,
    epoConsumerSecret,
    samGovKey,
    ukCompaniesHouseKey,
    nvdKey,
    blsKey,
    eiaKey,
    wtoKey,
    githubAdvisoryToken,
    ukCompaniesHouseKey ? Buffer.from(`${ukCompaniesHouseKey}:`, 'utf8').toString('base64') : '',
    epoConsumerKey && epoConsumerSecret
      ? Buffer.from(`${epoConsumerKey}:${epoConsumerSecret}`, 'utf8').toString('base64')
      : ''
  ].filter((s) => s.length > 0);

  let cachedSpecCount = -1;
  let cachedQuoteSecretCandidates: readonly string[] = staticSecretCandidates;

  function getQuoteSecretCandidates(): readonly string[] {
    if (pairLeftByEnvVar.size === 0) {
      return staticSecretCandidates;
    }
    const specs = registry.list();
    if (specs.length === cachedSpecCount) {
      return cachedQuoteSecretCandidates;
    }
    const pairLeftAllowedEnvVars = new Set<string>();
    for (const spec of specs) {
      const mode = spec.wholesaleAuth?.mode;
      if (mode === 'split_headers' || mode === 'goplus_token') {
        pairLeftAllowedEnvVars.add(spec.wholesaleAuth!.envVar);
      }
    }
    if (pairLeftAllowedEnvVars.size === 0) {
      cachedQuoteSecretCandidates = staticSecretCandidates;
    } else {
      const dynamicLeftSecrets: string[] = [];
      for (const [envVar, left] of pairLeftByEnvVar.entries()) {
        if (pairLeftAllowedEnvVars.has(envVar)) {
          dynamicLeftSecrets.push(left);
        }
      }
      cachedQuoteSecretCandidates =
        dynamicLeftSecrets.length > 0
          ? [...staticSecretCandidates, ...dynamicLeftSecrets]
          : staticSecretCandidates;
    }
    cachedSpecCount = specs.length;
    return cachedQuoteSecretCandidates;
  }

  const defaultFetchImpl = options.fetchImpl;
  const nowFn = options.nowMs ?? (() => Date.now());
  const cache = options.cache ?? createVendorCache({ nowMs: nowFn });
  const rateLimiter = options.rateLimiter ?? createUpstreamRateLimiter({ nowMs: nowFn });
  // Instance-scoped dataset & OAuth2 token caches + single-flight deduplication maps (never module-global)
  const datasetStore = new Map<string, DatasetCacheEntry>();
  const datasetInFlight = new Map<string, Promise<unknown>>();
  const oauthTokenStore = new Map<string, OAuthTokenCacheEntry>();
  const oauthTokenInFlight = new Map<string, Promise<string>>();

  function resolveWholesaleKey(spec: VendorWrapperSpec): string | null {
    if (spec.resaleTier !== 'commercial_wholesale') return null;
    const auth = spec.wholesaleAuth;
    if (!auth?.envVar) return null;
    const raw = vendorKeys[auth.envVar];
    if (!isWholesaleKeyValidForAuth(auth, raw)) return null;
    return raw.trim();
  }

  function getWholesaleStripHeaders(spec: VendorWrapperSpec): string[] {
    if (spec.resaleTier !== 'commercial_wholesale' || !spec.wholesaleAuth) return [];
    const auth = spec.wholesaleAuth;
    if (auth.mode === undefined || auth.mode === 'header') {
      return [auth.headerName.toLowerCase()];
    }
    if (auth.mode === 'basic_pair' || auth.mode === 'goplus_token') {
      return ['authorization'];
    }
    if (auth.mode === 'split_headers') {
      return [auth.headerNames[0].toLowerCase(), auth.headerNames[1].toLowerCase()];
    }
    return [];
  }

  async function validateCallerUrls(
    spec: VendorWrapperSpec,
    params: Record<string, unknown> | undefined,
    probeOpts?: { fetchImpl?: typeof fetch; timeoutMs?: number }
  ): Promise<void> {
    if (!spec.callerUrlFields) return;
    if (spec.callerUrlPreflight && !params) {
      throw new VendorError(
        'VALIDATION_ERROR',
        `Missing validated parameters required for caller URL pre-flight on wrapper "${spec.slug}"`
      );
    }
    if (!params) return;
    for (const field of spec.callerUrlFields) {
      const val = params[field];
      if (typeof val === 'string' && val.trim().length > 0) {
        if (spec.callerUrlPreflight) {
          const preflight = spec.callerUrlPreflight;
          const baseTimeoutMs = preflight.timeoutMs ?? DEFAULT_CALLER_URL_PROBE_TIMEOUT_MS;
          const clampedTimeoutMs =
            typeof probeOpts?.timeoutMs === 'number' &&
            Number.isFinite(probeOpts.timeoutMs) &&
            probeOpts.timeoutMs > 0
              ? Math.min(baseTimeoutMs, probeOpts.timeoutMs)
              : baseTimeoutMs;
          await probePublicCallerUrlSize(val, {
            maxBytes: preflight.maxBytes,
            timeoutMs: clampedTimeoutMs,
            maxRedirects: preflight.maxRedirects,
            allowCrossOriginRedirects: preflight.allowCrossOriginRedirects,
            fetchImpl: probeOpts?.fetchImpl ?? defaultFetchImpl,
            resolveDns,
            userAgent: UNIFORM_ROUTER_USER_AGENT
          });
        } else {
          await validatePublicCallerUrl(val, { resolveDns });
        }
      }
    }
  }

  function scrubExtraSecrets(text: string, extraSecrets?: readonly string[]): string {
    if (!extraSecrets || extraSecrets.length === 0) return text;
    let out = text;
    for (const secret of extraSecrets) {
      if (!secret) continue;
      out = out.split(secret).join('[REDACTED]');
      try {
        const encoded = encodeURIComponent(secret);
        if (encoded && encoded !== secret) {
          out = out.split(encoded).join('[REDACTED]');
        }
      } catch {
        // ignore invalid surrogate sequences
      }
    }
    return out;
  }

  function scrubError(err: unknown, extraSecrets?: readonly string[]): never {
    if (err instanceof VendorError) {
      const cleaned = scrubExtraSecrets(
        sanitizePrivacyErrorText(scrubExtraSecrets(err.message, extraSecrets), redactionEnv),
        extraSecrets
      );
      throw new VendorError(err.code, cleaned, {
        status: err.status,
        details: err.details
      });
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const msg = scrubExtraSecrets(
      sanitizePrivacyErrorText(scrubExtraSecrets(rawMsg, extraSecrets), redactionEnv),
      extraSecrets
    );
    throw new VendorError('UPSTREAM_HTTP_ERROR', msg);
  }

  async function resolveOAuth2AccessToken(
    spec: VendorWrapperSpec,
    effectiveTimeoutMs: number,
    fetchImplOverride?: typeof fetch
  ): Promise<string> {
    const oauthCfg = spec.oauth2ClientCredentials!;
    const oauthKey = `${spec.slug}:${oauthCfg.tokenUrl}`;
    const existing = oauthTokenStore.get(oauthKey);
    if (existing) {
      if (nowFn() < existing.expiresAt) {
        return existing.accessToken;
      }
      oauthTokenStore.delete(oauthKey);
    }

    let inFlight = oauthTokenInFlight.get(oauthKey);
    if (!inFlight) {
      const basicAuth = Buffer.from(`${oauthCfg.clientId}:${oauthCfg.clientSecret}`, 'utf8').toString('base64');
      const tokenUrlOrigin = new URL(oauthCfg.tokenUrl).origin;
      const loadToken = (async () => {
        const tokenRes = await safeFetch(oauthCfg.tokenUrl, {
          baseUrl: tokenUrlOrigin,
          method: 'POST',
          headers: {
            Authorization: `Basic ${basicAuth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json'
          },
          body: 'grant_type=client_credentials',
          maxBytes: OAUTH_TOKEN_MAX_BYTES,
          maxRedirects: 0,
          allowCrossOriginRedirects: false,
          timeoutMs: effectiveTimeoutMs,
          userAgent: UNIFORM_ROUTER_USER_AGENT,
          fetchImpl: fetchImplOverride ?? defaultFetchImpl,
          resolveDns
        });
        if (!tokenRes.ok) {
          throw new VendorError('UPSTREAM_HTTP_ERROR', `OAuth2 token endpoint returned HTTP ${tokenRes.status}`, {
            status: tokenRes.status
          });
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(tokenRes.bodyText);
        } catch {
          throw new VendorError('PARSE_ERROR', `Failed to parse OAuth2 token response for "${spec.slug}"`);
        }
        if (!isPlainObject(parsed)) {
          throw new VendorError('PARSE_ERROR', `OAuth2 token response must be a JSON object for "${spec.slug}"`);
        }
        const rawToken = parsed.access_token;
        if (typeof rawToken !== 'string' || rawToken.trim().length === 0 || CONTROL_CHAR_RE.test(rawToken)) {
          throw new VendorError('PARSE_ERROR', `OAuth2 token response missing valid access_token for "${spec.slug}"`);
        }
        const accessToken = rawToken.trim();
        const rawExpiresIn = parsed.expires_in;
        let expiresInSec: number | null = null;
        if (typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn) && rawExpiresIn > 0) {
          expiresInSec = rawExpiresIn;
        } else if (typeof rawExpiresIn === 'string' && rawExpiresIn.trim().length > 0) {
          const n = Number(rawExpiresIn.trim());
          if (Number.isFinite(n) && n > 0) {
            expiresInSec = n;
          }
        }
        if (expiresInSec === null) {
          throw new VendorError('PARSE_ERROR', `OAuth2 token response missing valid expires_in for "${spec.slug}"`);
        }
        const safetyMarginMs = oauthCfg.safetyMarginMs ?? DEFAULT_OAUTH_SAFETY_MARGIN_MS;
        const ttlMs = expiresInSec * 1000;
        const effectiveTtlMs =
          ttlMs > safetyMarginMs ? Math.max(0, ttlMs - safetyMarginMs) : Math.floor(expiresInSec * 500);
        oauthTokenStore.set(oauthKey, {
          accessToken,
          expiresAt: nowFn() + effectiveTtlMs
        });
        return accessToken;
      })();

      const tracked = loadToken.finally(() => {
        if (oauthTokenInFlight.get(oauthKey) === tracked) {
          oauthTokenInFlight.delete(oauthKey);
        }
      });
      oauthTokenInFlight.set(oauthKey, tracked);
      inFlight = tracked;
    }

    return inFlight;
  }

  async function resolveGoPlusAccessToken(
    spec: VendorWrapperSpec,
    wholesaleKey: string,
    effectiveTimeoutMs: number,
    fetchImplOverride?: typeof fetch
  ): Promise<{ token: string; cacheKey: string | null }> {
    const wa = spec.wholesaleAuth!;
    if (wa.mode !== 'goplus_token') {
      throw new VendorError('VALIDATION_ERROR', `Wrapper "${spec.slug}" is not configured for goplus_token`);
    }
    if (!wholesaleKey.includes(':')) {
      return { token: wholesaleKey, cacheKey: null };
    }
    const pair = splitPairSecret(wholesaleKey);
    if (!pair) {
      throw new VendorError('VALIDATION_ERROR', `Malformed GoPlus credential pair for "${spec.slug}"`);
    }
    const [appKey, appSecret] = pair;
    const cacheKey = `goplus:${wa.envVar}:${wa.tokenUrl}`;
    const existing = oauthTokenStore.get(cacheKey);
    if (existing) {
      if (nowFn() < existing.expiresAt) {
        return { token: existing.accessToken, cacheKey };
      }
      oauthTokenStore.delete(cacheKey);
    }

    let inFlight = oauthTokenInFlight.get(cacheKey);
    if (!inFlight) {
      const tokenUrlOrigin = new URL(wa.tokenUrl).origin;
      const loadToken = (async () => {
        const time = Math.floor(nowFn() / 1000);
        const sign = createHash('sha1').update(`${appKey}${time}${appSecret}`, 'utf8').digest('hex');
        const tokenRes = await safeFetch(wa.tokenUrl, {
          baseUrl: tokenUrlOrigin,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          body: JSON.stringify({ app_key: appKey, time, sign }),
          maxBytes: OAUTH_TOKEN_MAX_BYTES,
          maxRedirects: 0,
          allowCrossOriginRedirects: false,
          timeoutMs: effectiveTimeoutMs,
          userAgent: UNIFORM_ROUTER_USER_AGENT,
          fetchImpl: fetchImplOverride ?? defaultFetchImpl,
          resolveDns
        });
        if (!tokenRes.ok) {
          throw new VendorError('UPSTREAM_HTTP_ERROR', `GoPlus token endpoint returned HTTP ${tokenRes.status}`, {
            status: tokenRes.status
          });
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(tokenRes.bodyText);
        } catch {
          throw new VendorError('PARSE_ERROR', `Failed to parse GoPlus token response for "${spec.slug}"`);
        }
        if (!isPlainObject(parsed) || parsed.code !== 1 || !isPlainObject(parsed.result)) {
          throw new VendorError('UPSTREAM_HTTP_ERROR', `GoPlus token exchange failed for "${spec.slug}"`);
        }
        const rawToken = parsed.result.access_token;
        if (typeof rawToken !== 'string' || rawToken.trim().length === 0 || CONTROL_CHAR_RE.test(rawToken)) {
          throw new VendorError('PARSE_ERROR', `GoPlus token response missing valid access_token for "${spec.slug}"`);
        }
        const accessToken = rawToken.trim();
        const rawExpiresIn = parsed.result.expires_in;
        let expiresInSec: number | null = null;
        if (typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn) && rawExpiresIn > 0) {
          expiresInSec = rawExpiresIn;
        } else if (typeof rawExpiresIn === 'string' && rawExpiresIn.trim().length > 0) {
          const n = Number(rawExpiresIn.trim());
          if (Number.isFinite(n) && n > 0) expiresInSec = n;
        }
        if (expiresInSec === null) {
          throw new VendorError('PARSE_ERROR', `GoPlus token response missing valid expires_in for "${spec.slug}"`);
        }
        const safetyMarginMs = wa.safetyMarginMs ?? DEFAULT_OAUTH_SAFETY_MARGIN_MS;
        const ttlMs = expiresInSec * 1000;
        const effectiveTtlMs =
          ttlMs > safetyMarginMs ? Math.max(0, ttlMs - safetyMarginMs) : Math.floor(expiresInSec * 500);
        oauthTokenStore.set(cacheKey, {
          accessToken,
          expiresAt: nowFn() + effectiveTtlMs
        });
        return accessToken;
      })();

      const tracked = loadToken.finally(() => {
        if (oauthTokenInFlight.get(cacheKey) === tracked) {
          oauthTokenInFlight.delete(cacheKey);
        }
      });
      oauthTokenInFlight.set(cacheKey, tracked);
      inFlight = tracked;
    }

    const token = await inFlight;
    return { token, cacheKey };
  }

  function resolveWrapper(candidate: Candidate): VendorWrapperSpec | undefined {
    const candidateTier =
      typeof candidate.resaleTier === 'string' && candidate.resaleTier.trim().length > 0
        ? candidate.resaleTier.trim().toLowerCase()
        : null;

    let spec: VendorWrapperSpec | undefined;
    if (typeof candidate.wrapperSlug === 'string' && candidate.wrapperSlug.trim().length > 0) {
      spec = registry.get(candidate.wrapperSlug.trim());
    } else if (
      (candidateTier === 'zero_cogs_public' || candidateTier === 'commercial_wholesale') &&
      typeof candidate.id === 'string' &&
      candidate.id.trim().length > 0
    ) {
      spec = registry.get(candidate.id.trim());
    }

    if (!spec) return undefined;
    if (candidateTier !== null && candidateTier !== spec.resaleTier) {
      return undefined;
    }
    return spec;
  }

  function allowedBaseUrls(spec: VendorWrapperSpec): string[] {
    return [spec.upstreamBaseUrl, ...(spec.allowedBaseUrls ?? [])];
  }

  return {
    name: 'saas-reseller',

    supports(candidate: Candidate): boolean {
      const spec = resolveWrapper(candidate);
      if (!spec) return false;
      if (spec.resaleTier === 'commercial_wholesale') {
        return resolveWholesaleKey(spec) !== null;
      }
      return true;
    },

    async quote(
      candidate: Candidate,
      req: UpstreamRequest,
      ctx?: Partial<RouteQuoteContext>
    ): Promise<RouteQuote> {
      const spec = resolveWrapper(candidate);
      if (!spec) {
        throw new VendorError('UNKNOWN_WRAPPER', `No reseller wrapper registered for candidate "${candidate.id}"`);
      }

      const isWholesale = spec.resaleTier === 'commercial_wholesale';
      let wholesaleKey: string | null = null;
      if (isWholesale) {
        wholesaleKey = resolveWholesaleKey(spec);
        if (!wholesaleKey) {
          throw new VendorError(
            'UNKNOWN_WRAPPER',
            `Wholesale vendor key is not configured for wrapper "${spec.slug}"`
          );
        }
      }

      try {
        const rawParams = extractWrapperParams(req);
        const parsed = spec.paramsSchema.safeParse(rawParams);
        if (!parsed.success) {
          throw new VendorError(
            'VALIDATION_ERROR',
            formatValidationErrorMessage(spec.slug, parsed.error.issues),
            { details: parsed.error.issues }
          );
        }

        const wrapperParams = isPlainObject(parsed.data)
          ? (parsed.data as Record<string, unknown>)
          : undefined;
        await validateCallerUrls(spec, wrapperParams, {
          fetchImpl: ctx?.fetchImpl ?? defaultFetchImpl,
          timeoutMs: ctx?.timeoutMs
        });
        const built = spec.buildRequest(parsed.data);
        const method = (built.method ?? spec.httpMethod).toUpperCase();
        const validatedUrl = await validateUpstreamUrl(built.url, allowedBaseUrls(spec), {
          resolveDns,
          allowPrivateBaseUrl: spec.allowPrivateBaseUrl === true
        });
        if (
          isWholesale &&
          spec.wholesaleAuth?.mode === 'query_param' &&
          validatedUrl.searchParams.has(spec.wholesaleAuth.paramName)
        ) {
          throw new VendorError(
            'VALIDATION_ERROR',
            `Wrapper "${spec.slug}" must not include auth query param "${spec.wholesaleAuth.paramName}" in quote URL`
          );
        }
        const stripHeaderList = getWholesaleStripHeaders(spec);
        const stripHeaders = stripHeaderList.length > 0 ? new Set(stripHeaderList) : undefined;
        const headers = sanitizeHeaders(built.headers, stripHeaders);

        const canonicalReqPayload: Record<string, unknown> = {
          body: built.body ?? null,
          headers: headers ?? null,
          method,
          params: wrapperParams ?? null,
          slug: spec.slug,
          url: validatedUrl.toString()
        };
        if (spec.postProcess) {
          canonicalReqPayload.params = parsed.data;
        }
        const canonicalReqJson = canonicalJson(canonicalReqPayload);

        // Defense in depth: ensure no vendor/commercial secret ever enters quote payload or URL
        const secretCandidates = [wholesaleKey, ...getQuoteSecretCandidates()].filter(
          (s): s is string => typeof s === 'string' && s.length > 0
        );
        for (const secretVal of secretCandidates) {
          const encodedKey = encodeURIComponent(secretVal);
          if (
            validatedUrl.toString().includes(secretVal) ||
            validatedUrl.toString().includes(encodedKey) ||
            canonicalReqJson.includes(secretVal) ||
            canonicalReqJson.includes(encodedKey)
          ) {
            throw new VendorError(
              'VALIDATION_ERROR',
              `Wrapper "${spec.slug}" must not embed credentials in quote URL or headers`
            );
          }
        }

        return {
          route: 'saas-reseller',
          paymentRequest: {
            rail: 'reseller',
            network: isWholesale ? 'commercial-wholesale' : 'zero-cogs',
            asset: 'USD',
            amount: String(Math.round(spec.priceUsd * 1_000_000)),
            amountSats: 0,
            amountUsd: spec.priceUsd,
            payTo: null,
            credential: spec.slug,
            raw: canonicalReqJson,
            expiresAt: null
          },
          redeemUrl: validatedUrl.toString(),
          httpMethod: method,
          body: built.body,
          headers,
          params: parsed.data as Record<string, unknown>,
          inputSchema: spec.inputSchema,
          cogsUsd: spec.cogsUsd,
          ...(wrapperParams !== undefined ? { wrapperParams } : {}),
          credentialKind: 'token'
        };
      } catch (err) {
        scrubError(err);
      }
    },

    async redeem(job: RedeemJob, _settlement, opts): Promise<Response> {
      const spec = registry.get(job.credential);
      if (!spec) {
        throw new VendorError('UNKNOWN_WRAPPER', `Unknown reseller wrapper "${job.credential}"`);
      }

      const isWholesale = spec.resaleTier === 'commercial_wholesale';
      let wholesaleKey: string | null = null;
      if (isWholesale) {
        wholesaleKey = resolveWholesaleKey(spec);
        if (!wholesaleKey || !spec.wholesaleAuth) {
          throw new VendorError(
            'UNKNOWN_WRAPPER',
            `Wholesale vendor key is not configured for wrapper "${spec.slug}"`
          );
        }
      }

      let activeOAuthToken: string | null = null;
      let activeDynamicTokenKey: string | null = null;
      const oauthKey = spec.oauth2ClientCredentials
        ? `${spec.slug}:${spec.oauth2ClientCredentials.tokenUrl}`
        : null;

      try {
        const rawJobParams = job.wrapper_params ?? job.params;
        let validatedParams: Record<string, unknown> | undefined;
        if (rawJobParams !== undefined && rawJobParams !== null) {
          const parsedParams = spec.paramsSchema.safeParse(rawJobParams);
          if (!parsedParams.success) {
            throw new VendorError(
              'VALIDATION_ERROR',
              formatValidationErrorMessage(spec.slug, parsedParams.error.issues),
              { details: parsedParams.error.issues }
            );
          }
          validatedParams = isPlainObject(parsedParams.data)
            ? (parsedParams.data as Record<string, unknown>)
            : undefined;
        } else if (spec.postProcess || spec.datasetCache) {
          const parsedParams = spec.paramsSchema.safeParse({});
          if (!parsedParams.success) {
            throw new VendorError(
              'VALIDATION_ERROR',
              formatValidationErrorMessage(spec.slug, parsedParams.error.issues),
              { details: parsedParams.error.issues }
            );
          }
          validatedParams = isPlainObject(parsedParams.data)
            ? (parsedParams.data as Record<string, unknown>)
            : undefined;
        }

        const wrapperTimeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const effectiveTimeoutMs =
          typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
            ? Math.min(opts.timeoutMs, wrapperTimeoutMs)
            : wrapperTimeoutMs;
        const redeemDeadlineMs = nowFn() + effectiveTimeoutMs;

        if (spec.callerUrlPreflight && !validatedParams) {
          throw new VendorError(
            'VALIDATION_ERROR',
            `Missing validated parameters required for caller URL pre-flight on wrapper "${spec.slug}"`
          );
        }

        await validateCallerUrls(spec, validatedParams, {
          fetchImpl: opts.fetchImpl ?? defaultFetchImpl,
          timeoutMs: effectiveTimeoutMs
        });

        const validatedUrl = await validateUpstreamUrl(job.redeem_url, allowedBaseUrls(spec), {
          resolveDns,
          allowPrivateBaseUrl: spec.allowPrivateBaseUrl === true
        });
        const safeUrlString = validatedUrl.toString();
        const bucketKey = spec.rateLimit.bucketKey ?? validatedUrl.hostname.toLowerCase();

        const stripHeaderList = getWholesaleStripHeaders(spec);
        if (spec.oauth2ClientCredentials) {
          stripHeaderList.push('authorization');
        }
        const stripHeaders = stripHeaderList.length > 0 ? new Set(stripHeaderList) : undefined;
        const hasCredentialLockdown =
          isWholesale || Boolean(spec.oauth2ClientCredentials) || spec.allowPrivateBaseUrl === true;
        const hideResolvedUrl = Boolean(spec.prepareFetch) || spec.wholesaleAuth?.mode === 'query_param';

        const tenantHmac =
          privacyTenantSalt.length > 0 &&
          typeof job.principal === 'string' &&
          job.principal.trim().length > 0
            ? deriveOpaqueVendorTenantId(job.principal.trim(), {
                salt: privacyTenantSalt,
                vendorSlug: spec.slug,
                rotationEpoch: privacyTenantEpoch
              })
            : undefined;

        const applyAuthAndBuildRequest = async (
          targetUrl: string,
          targetHeaders: Record<string, string> | undefined,
          timeoutBudgetMs: number
        ): Promise<{ url: string; headers: Record<string, string> }> => {
          const finalHeaders = sanitizeHeaders(targetHeaders, stripHeaders) ?? {};
          let finalUrl = targetUrl;

          if (isWholesale && spec.wholesaleAuth && wholesaleKey) {
            const wa = spec.wholesaleAuth;
            if (wa.mode === undefined || wa.mode === 'header') {
              finalHeaders[wa.headerName] = wa.scheme
                ? `${wa.scheme.trim()} ${wholesaleKey}`
                : wholesaleKey;
            } else if (wa.mode === 'basic_pair') {
              const encoded = Buffer.from(wholesaleKey, 'utf8').toString('base64');
              finalHeaders['Authorization'] = `Basic ${encoded}`;
            } else if (wa.mode === 'split_headers') {
              const pair = splitPairSecret(wholesaleKey);
              if (!pair) {
                throw new VendorError('VALIDATION_ERROR', `Malformed split_headers credential for "${spec.slug}"`);
              }
              finalHeaders[wa.headerNames[0]] = pair[0];
              finalHeaders[wa.headerNames[1]] = pair[1];
            } else if (wa.mode === 'query_param') {
              const authUrl = new URL(targetUrl);
              authUrl.searchParams.set(wa.paramName, wholesaleKey);
              finalUrl = authUrl.toString();
            } else if (wa.mode === 'goplus_token') {
              const gp = await resolveGoPlusAccessToken(
                spec,
                wholesaleKey,
                timeoutBudgetMs,
                opts.fetchImpl
              );
              activeOAuthToken = gp.token;
              activeDynamicTokenKey = gp.cacheKey;
              finalHeaders['Authorization'] = gp.token;
            }
          }
          if (spec.oauth2ClientCredentials) {
            activeOAuthToken = await resolveOAuth2AccessToken(
              spec,
              timeoutBudgetMs,
              opts.fetchImpl
            );
            activeDynamicTokenKey = oauthKey;
            finalHeaders['Authorization'] = `Bearer ${activeOAuthToken}`;
          }
          return { url: finalUrl, headers: finalHeaders };
        };

        const executeUpstreamFetch = async () => {
          const baseHeaders = sanitizeHeaders(job.headers, stripHeaders);
          const baseReq: BuiltUpstreamRequest = {
            url: safeUrlString,
            method: job.http_method.toUpperCase() as BuiltUpstreamRequest['method'],
            headers: baseHeaders ? { ...baseHeaders } : undefined,
            body: job.body ?? undefined
          };
          const preparedReq = spec.prepareFetch
            ? spec.prepareFetch(baseReq, validatedParams, tenantHmac ? { tenantHmac } : undefined)
            : baseReq;

          const { url: fetchUrl, headers: finalHeaders } = await applyAuthAndBuildRequest(
            preparedReq.url,
            preparedReq.headers,
            effectiveTimeoutMs
          );

          const res = await safeFetch(fetchUrl, {
            baseUrl: validatedUrl.origin,
            method: preparedReq.method ?? job.http_method,
            headers: Object.keys(finalHeaders).length > 0 ? finalHeaders : undefined,
            body: preparedReq.body ?? undefined,
            timeoutMs: effectiveTimeoutMs,
            maxBytes: spec.maxBytes,
            maxRedirects: hasCredentialLockdown ? 0 : (spec.maxRedirects ?? 0),
            allowCrossOriginRedirects: hasCredentialLockdown ? false : spec.allowCrossOriginRedirects === true,
            allowPrivateBaseUrl: spec.allowPrivateBaseUrl === true,
            binaryResponse: spec.binaryResponse === true,
            userAgent: UNIFORM_ROUTER_USER_AGENT,
            fetchImpl: opts.fetchImpl ?? defaultFetchImpl,
            resolveDns
          });

          if (res.status === 401 && activeDynamicTokenKey && activeOAuthToken) {
            const cachedTok = oauthTokenStore.get(activeDynamicTokenKey);
            if (cachedTok && cachedTok.accessToken === activeOAuthToken) {
              oauthTokenStore.delete(activeDynamicTokenKey);
            }
          }

          return res;
        };

        // Shared static-dataset cache path (e.g. OFAC SDN CSV, EPSS gzip) with single-flight dedup
        if (spec.datasetCache) {
          const dc = spec.datasetCache;
          const datasetKey = buildCacheKey({
            slug: spec.slug,
            method: job.http_method,
            url: safeUrlString,
            body: job.body
          });

          const existing = datasetStore.get(datasetKey);
          if (existing) {
            if (nowFn() < existing.expiresAt) {
              let result: unknown;
              try {
                result = dc.queryDataset(existing.dataset, validatedParams);
              } catch {
                throw new VendorError('PARSE_ERROR', `Failed to query dataset for "${spec.slug}"`);
              }
              return new Response(JSON.stringify(result), {
                status: 200,
                headers: { 'content-type': 'application/json', 'x-402index-cache': 'HIT' }
              });
            }
            datasetStore.delete(datasetKey);
          }

          let inFlight = datasetInFlight.get(datasetKey);
          if (!inFlight) {
            const loadPromise = (async () => {
              const release = await rateLimiter.acquire(bucketKey, spec.rateLimit);
              let res;
              try {
                res = await executeUpstreamFetch();
              } finally {
                if (typeof release === 'function') release();
              }
              if (!res.ok) {
                throw new VendorError('UPSTREAM_HTTP_ERROR', `Upstream returned HTTP ${res.status}`, {
                  status: res.status
                });
              }
              let dataset: unknown;
              try {
                dataset = dc.parseDataset(
                  {
                    status: res.status,
                    headers: res.headers,
                    url: hideResolvedUrl ? safeUrlString : (res.url || safeUrlString),
                    ...(res.bodyBytes !== undefined ? { bodyBytes: res.bodyBytes } : {})
                  },
                  res.bodyText
                );
              } catch (err) {
                if (err instanceof VendorError) throw err;
                throw new VendorError('PARSE_ERROR', `Failed to parse upstream response for "${spec.slug}"`);
              }
              datasetStore.set(datasetKey, {
                dataset,
                expiresAt: nowFn() + dc.ttlMs
              });
              return dataset;
            })();
            const tracked = loadPromise.finally(() => {
              if (datasetInFlight.get(datasetKey) === tracked) {
                datasetInFlight.delete(datasetKey);
              }
            });
            datasetInFlight.set(datasetKey, tracked);
            inFlight = tracked;
          }

          const dataset = await inFlight;
          let result: unknown;
          try {
            result = dc.queryDataset(dataset, validatedParams);
          } catch {
            throw new VendorError('PARSE_ERROR', `Failed to query dataset for "${spec.slug}"`);
          }

          return new Response(JSON.stringify(result), {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-402index-cache': 'MISS' }
          });
        }
        const cacheTtlMs = spec.cacheTtlMs ?? 0;
        const cacheKey = buildCacheKey({
          slug: spec.slug,
          method: job.http_method,
          url: safeUrlString,
          body: job.body,
          ...(validatedParams !== undefined && !spec.postProcess ? { params: validatedParams } : {})
        });

        // Cache check MUST happen BEFORE rate limiting so cache hits bypass the limiter
        if (cacheTtlMs > 0) {
          const cached = cache.get(cacheKey);
          if (cached !== undefined) {
            let output: unknown = cached;
            if (spec.postProcess) {
              try {
                output = spec.postProcess(cached, validatedParams);
              } catch {
                throw new VendorError('PARSE_ERROR', `Failed to post-process cached response for "${spec.slug}"`);
              }
            }
            return new Response(JSON.stringify(output), {
              status: 200,
              headers: { 'content-type': 'application/json', 'x-402index-cache': 'HIT' }
            });
          }
        }

        const release = await rateLimiter.acquire(bucketKey, spec.rateLimit);
        let res;
        try {
          res = await executeUpstreamFetch();
        } finally {
          if (typeof release === 'function') release();
        }

        // Bounded post-permit async polling (permit is already released above)
        if (spec.asyncPoll) {
          if (!res.ok) {
            throw new VendorError('UPSTREAM_HTTP_ERROR', `Upstream returned HTTP ${res.status}`, {
              status: res.status
            });
          }
          const ap = spec.asyncPoll;
          const submitMeta = {
            status: res.status,
            headers: res.headers,
            url: hideResolvedUrl ? safeUrlString : (res.url || safeUrlString),
            ...(res.bodyBytes !== undefined ? { bodyBytes: res.bodyBytes } : {})
          };
          if (!ap.isComplete(submitMeta, res.bodyText)) {
            const jobId = ap.extractJobId(submitMeta, res.bodyText);
            if (typeof jobId !== 'string' || !ASYNC_JOB_ID_RE.test(jobId)) {
              throw new VendorError('PARSE_ERROR', `Invalid async job ID returned by "${spec.slug}"`);
            }
            const pollPath = ap.buildPollPath(jobId);
            const pollUrlObj = new URL(pollPath, validatedUrl.origin);
            if (pollUrlObj.origin !== validatedUrl.origin) {
              throw new VendorError('SSRF_BLOCKED', `Async poll URL origin mismatch for "${spec.slug}"`);
            }
            const maxPolls = Math.min(MAX_ASYNC_POLLS, Math.max(1, Math.floor(ap.maxPolls ?? MAX_ASYNC_POLLS)));
            const pollIntervalMs = Math.max(1, Math.floor(ap.pollIntervalMs ?? DEFAULT_ASYNC_POLL_INTERVAL_MS));

            let completed = false;
            for (let attempt = 0; attempt < maxPolls; attempt++) {
              const remainingBeforeSleep = redeemDeadlineMs - nowFn();
              if (remainingBeforeSleep <= 0) {
                throw new VendorError('UPSTREAM_TIMEOUT', `Async poll deadline exceeded for "${spec.slug}"`);
              }
              await sleepUnref(Math.min(pollIntervalMs, remainingBeforeSleep));

              const remainingForPoll = redeemDeadlineMs - nowFn();
              if (remainingForPoll <= 0) {
                throw new VendorError('UPSTREAM_TIMEOUT', `Async poll deadline exceeded for "${spec.slug}"`);
              }

              const { url: pollFetchUrl, headers: pollHeaders } = await applyAuthAndBuildRequest(
                pollUrlObj.toString(),
                { Accept: 'application/json' },
                remainingForPoll
              );
              const pollRes = await safeFetch(pollFetchUrl, {
                baseUrl: validatedUrl.origin,
                method: 'GET',
                headers: Object.keys(pollHeaders).length > 0 ? pollHeaders : undefined,
                timeoutMs: remainingForPoll,
                maxBytes: spec.maxBytes,
                maxRedirects: 0,
                allowCrossOriginRedirects: false,
                allowPrivateBaseUrl: spec.allowPrivateBaseUrl === true,
                userAgent: UNIFORM_ROUTER_USER_AGENT,
                fetchImpl: opts.fetchImpl ?? defaultFetchImpl,
                resolveDns
              });
              if (!pollRes.ok) {
                throw new VendorError('UPSTREAM_HTTP_ERROR', `Upstream poll returned HTTP ${pollRes.status}`, {
                  status: pollRes.status
                });
              }
              const pollMeta = {
                status: pollRes.status,
                headers: pollRes.headers,
                url: safeUrlString
              };
              if (ap.isComplete(pollMeta, pollRes.bodyText)) {
                res = pollRes;
                completed = true;
                break;
              }
            }
            if (!completed) {
              throw new VendorError('UPSTREAM_TIMEOUT', `Async poll exhausted maxPolls (${maxPolls}) for "${spec.slug}"`);
            }
          }
        }

        const statusAccepted = res.ok || (spec.acceptedStatuses?.includes(res.status) ?? false);
        if (!statusAccepted) {
          throw new VendorError('UPSTREAM_HTTP_ERROR', `Upstream returned HTTP ${res.status}`, {
            status: res.status
          });
        }

        let parsed: unknown;
        try {
          parsed = spec.parseResponse(
            {
              status: res.status,
              headers: res.headers,
              url: hideResolvedUrl ? safeUrlString : (res.url || safeUrlString),
              ...(res.bodyBytes !== undefined ? { bodyBytes: res.bodyBytes } : {})
            },
            res.bodyText,
            validatedParams
          );
        } catch (err) {
          if (err instanceof VendorError) throw err;
          throw new VendorError('PARSE_ERROR', `Failed to parse upstream response for "${spec.slug}"`);
        }

        let fallbackDegraded = false;
        if (res.ok && spec.secondaryFallback) {
          const fb = spec.secondaryFallback;
          let triggerFallback = false;
          try {
            triggerFallback = fb.shouldFallback(parsed, validatedParams) === true;
          } catch {
            triggerFallback = false;
            fallbackDegraded = true;
          }

          if (triggerFallback) {
            try {
              if (redeemDeadlineMs - nowFn() <= 0) {
                fallbackDegraded = true;
              } else {
                const fbReq = fb.buildRequest(validatedParams, parsed);
                const validatedFbUrl = await validateUpstreamUrl(fbReq.url, fb.allowedBaseUrls, {
                  resolveDns,
                  allowPrivateBaseUrl: false
                });
                const fbBucketKey = fb.rateLimit.bucketKey ?? validatedFbUrl.hostname.toLowerCase();
                const releaseFb = await rateLimiter.acquire(fbBucketKey, fb.rateLimit);
                try {
                  const fbTimeoutMs = Math.min(
                    fb.timeoutMs ?? MAX_SECONDARY_FALLBACK_TIMEOUT_MS,
                    MAX_SECONDARY_FALLBACK_TIMEOUT_MS,
                    redeemDeadlineMs - nowFn()
                  );
                  if (fbTimeoutMs <= 0) {
                    fallbackDegraded = true;
                  } else {
                    const fbHeaders = sanitizeHeaders(fbReq.headers, FALLBACK_STRIP_HEADERS);
                    const fbRes = await safeFetch(validatedFbUrl.toString(), {
                      baseUrl: validatedFbUrl.origin,
                      method: 'GET',
                      headers: fbHeaders,
                      timeoutMs: fbTimeoutMs,
                      maxBytes: fb.maxBytes,
                      maxRedirects: 0,
                      allowCrossOriginRedirects: false,
                      allowPrivateBaseUrl: false,
                      userAgent: UNIFORM_ROUTER_USER_AGENT,
                      fetchImpl: opts.fetchImpl ?? defaultFetchImpl,
                      resolveDns
                    });
                    if (!fbRes.ok) {
                      fallbackDegraded = true;
                    } else {
                      parsed = fb.mergeResponse(
                        parsed,
                        {
                          status: fbRes.status,
                          headers: fbRes.headers,
                          url: fbRes.url || validatedFbUrl.toString()
                        },
                        fbRes.bodyText,
                        validatedParams
                      );
                    }
                  }
                } finally {
                  if (typeof releaseFb === 'function') releaseFb();
                }
              }
            } catch {
              fallbackDegraded = true;
            }
          }
        }

        let redirectsDegraded = false;
        if (res.ok && spec.postParseRedirects) {
          const hook = spec.postParseRedirects;
          let shouldRunRedirects = false;
          try {
            shouldRunRedirects = hook.shouldRun(parsed, validatedParams) === true;
          } catch {
            shouldRunRedirects = false;
            redirectsDegraded = true;
          }

          if (shouldRunRedirects) {
            try {
              const extracted = hook.extractRequests(parsed, validatedParams);
              if (!Array.isArray(extracted)) {
                redirectsDegraded = true;
              } else {
                const maxUrls = Math.min(
                  hook.maxUrls ?? MAX_POST_PARSE_REDIRECT_URLS,
                  MAX_POST_PARSE_REDIRECT_URLS
                );
                const uniqueRequests: PostParseRedirectRequest[] = [];
                const seenUrls = new Set<string>();
                let exceededMaxUrls = false;

                for (const entry of extracted) {
                  if (
                    !isPlainObject(entry) ||
                    typeof entry.url !== 'string' ||
                    entry.url.trim().length === 0
                  ) {
                    redirectsDegraded = true;
                    continue;
                  }
                  if (seenUrls.has(entry.url)) {
                    continue;
                  }
                  seenUrls.add(entry.url);
                  if (uniqueRequests.length >= maxUrls) {
                    exceededMaxUrls = true;
                    continue;
                  }
                  uniqueRequests.push({
                    url: entry.url,
                    headers: isPlainObject(entry.headers)
                      ? (entry.headers as Record<string, string>)
                      : undefined
                  });
                }

                if (exceededMaxUrls) {
                  redirectsDegraded = true;
                }

                if (uniqueRequests.length > 0) {
                  const remainingRedeemMs = redeemDeadlineMs - nowFn();
                  if (remainingRedeemMs <= 0) {
                    redirectsDegraded = true;
                  } else {
                    const effectiveBudgetMs = Math.min(
                      hook.totalBudgetMs ?? MAX_POST_PARSE_REDIRECT_TOTAL_BUDGET_MS,
                      MAX_POST_PARSE_REDIRECT_TOTAL_BUDGET_MS,
                      remainingRedeemMs
                    );
                    const budgetDeadlineMs = nowFn() + effectiveBudgetMs;
                    const budgetController = new AbortController();
                    const budgetTimer = setTimeout(() => {
                      budgetController.abort();
                    }, effectiveBudgetMs);
                    budgetTimer.unref?.();

                    const redirectStripHeaders = new Set<string>([
                      ...FALLBACK_STRIP_HEADERS,
                      ...stripHeaderList
                    ]);

                    const outcomes = new Map<string, PostParseRedirectOutcome>();
                    let shortCircuited = false;
                    let cursor = 0;

                    try {
                      const workerCount = Math.min(
                        hook.maxConcurrency ?? MAX_POST_PARSE_REDIRECT_CONCURRENCY,
                        MAX_POST_PARSE_REDIRECT_CONCURRENCY,
                        uniqueRequests.length
                      );

                      const runWorker = async (): Promise<void> => {
                        while (true) {
                          const idx = cursor;
                          cursor += 1;
                          if (idx >= uniqueRequests.length) {
                            return;
                          }
                          const req = uniqueRequests[idx];

                          if (
                            shortCircuited ||
                            budgetController.signal.aborted ||
                            budgetDeadlineMs - nowFn() <= 0
                          ) {
                            redirectsDegraded = true;
                            return;
                          }

                          try {
                            const validatedTargetUrl = await validateUpstreamUrl(
                              req.url,
                              hook.allowedBaseUrls,
                              {
                                resolveDns,
                                allowPrivateBaseUrl: false
                              }
                            );

                            const remainingBeforeAcquire = budgetDeadlineMs - nowFn();
                            if (
                              shortCircuited ||
                              budgetController.signal.aborted ||
                              remainingBeforeAcquire <= 0
                            ) {
                              redirectsDegraded = true;
                              return;
                            }

                            const redirectBucketKey =
                              hook.rateLimit.bucketKey ?? validatedTargetUrl.hostname.toLowerCase();
                            const acquireMaxWaitMs = Math.min(
                              hook.rateLimit.maxWaitMs ?? DEFAULT_RATE_LIMIT_MAX_WAIT_MS,
                              remainingBeforeAcquire
                            );
                            const releaseRedirect = await rateLimiter.acquire(
                              redirectBucketKey,
                              {
                                ...hook.rateLimit,
                                maxWaitMs: acquireMaxWaitMs
                              },
                              { signal: budgetController.signal }
                            );

                            try {
                              const remainingBeforeFetch = budgetDeadlineMs - nowFn();
                              if (
                                shortCircuited ||
                                budgetController.signal.aborted ||
                                remainingBeforeFetch <= 0
                              ) {
                                redirectsDegraded = true;
                                return;
                              }

                              const perReqTimeoutMs = Math.min(
                                hook.perRequestTimeoutMs ??
                                  MAX_POST_PARSE_REDIRECT_PER_REQUEST_TIMEOUT_MS,
                                MAX_POST_PARSE_REDIRECT_PER_REQUEST_TIMEOUT_MS,
                                remainingBeforeFetch
                              );
                              const redirectHeaders = sanitizeHeaders(
                                req.headers,
                                redirectStripHeaders
                              );

                              const redirectRes = await safeFetch(validatedTargetUrl.toString(), {
                                baseUrl: validatedTargetUrl.origin,
                                method: 'GET',
                                headers: redirectHeaders,
                                timeoutMs: perReqTimeoutMs,
                                maxRedirects: 0,
                                allowCrossOriginRedirects: false,
                                allowPrivateBaseUrl: false,
                                returnRedirectResponse: true,
                                skipBody: true,
                                signal: budgetController.signal,
                                userAgent: UNIFORM_ROUTER_USER_AGENT,
                                fetchImpl: opts.fetchImpl ?? defaultFetchImpl,
                                resolveDns
                              });

                              const outcome: PostParseRedirectOutcome = {
                                url: req.url,
                                status: redirectRes.status,
                                location: redirectRes.headers.get('location')
                              };
                              outcomes.set(req.url, outcome);

                              let triggerShortCircuit = outcome.status === 429;
                              if (!triggerShortCircuit && hook.shouldShortCircuit) {
                                try {
                                  triggerShortCircuit = hook.shouldShortCircuit(outcome) === true;
                                } catch {
                                  redirectsDegraded = true;
                                }
                              }
                              if (triggerShortCircuit) {
                                shortCircuited = true;
                                redirectsDegraded = true;
                                budgetController.abort();
                                return;
                              }

                              if (!REDIRECT_HTTP_STATUSES.has(outcome.status)) {
                                redirectsDegraded = true;
                              }
                            } finally {
                              if (typeof releaseRedirect === 'function') {
                                releaseRedirect();
                              }
                            }
                          } catch {
                            redirectsDegraded = true;
                          }
                        }
                      };

                      const workers: Promise<void>[] = [];
                      for (let i = 0; i < workerCount; i += 1) {
                        workers.push(runWorker());
                      }
                      await Promise.all(workers);
                    } finally {
                      clearTimeout(budgetTimer);
                    }

                    if (outcomes.size < uniqueRequests.length) {
                      redirectsDegraded = true;
                    }

                    try {
                      const applied = hook.applyResults(parsed, outcomes, validatedParams);
                      if (applied && typeof applied === 'object' && 'result' in applied) {
                        parsed = applied.result;
                        if (applied.degraded === true) {
                          redirectsDegraded = true;
                        }
                      } else {
                        redirectsDegraded = true;
                      }
                    } catch {
                      redirectsDegraded = true;
                    }
                  }
                }
              }
            } catch {
              redirectsDegraded = true;
            }
          }
        }

        // Never cache non-2xx accepted responses (e.g. 404 negative lookups)
        if (res.ok && cacheTtlMs > 0) {
          let allowCache = true;
          if (spec.shouldCache) {
            try {
              allowCache = spec.shouldCache(parsed) === true;
            } catch {
              allowCache = false;
            }
          }
          if (allowCache) {
            let effectiveCacheTtlMs = cacheTtlMs;
            if (fallbackDegraded && spec.secondaryFallback?.degradedCacheTtlMs !== undefined) {
              effectiveCacheTtlMs = Math.min(
                effectiveCacheTtlMs,
                spec.secondaryFallback.degradedCacheTtlMs
              );
            }
            if (redirectsDegraded && spec.postParseRedirects?.degradedCacheTtlMs !== undefined) {
              effectiveCacheTtlMs = Math.min(
                effectiveCacheTtlMs,
                spec.postParseRedirects.degradedCacheTtlMs
              );
            }
            if (effectiveCacheTtlMs > 0) {
              cache.set(cacheKey, parsed, effectiveCacheTtlMs);
            }
          }
        }

        let output: unknown = parsed;
        if (spec.postProcess) {
          try {
            output = spec.postProcess(parsed, validatedParams);
          } catch {
            throw new VendorError('PARSE_ERROR', `Failed to post-process upstream response for "${spec.slug}"`);
          }
        }

        return new Response(JSON.stringify(output), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-402index-cache': 'MISS' }
        });
      } catch (err) {
        scrubError(err, activeOAuthToken ? [activeOAuthToken] : undefined);
      }
    }
  };
}
