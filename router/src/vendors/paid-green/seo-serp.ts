import { z } from 'zod';
import {
  VendorError,
  isWholesaleKeyValidForAuth,
  type PostParseRedirectRequest,
  type VendorRegistry
} from '../registry.js';
import { isBlockedHostname } from '../safe-fetch.js';

// Wave 3C Module 1: SEO & SERP wrappers (6 total)
// - DataForSEO (4): dataforseo-serp, dataforseo-keywords, dataforseo-backlinks, dataforseo-onpage
// - Serper (2): serper-search, serper-news
// All keys flow strictly through opts.vendorKeys.

const MIN_MS = 60_000;
const CONTROL_CHAR_RE = /[\r\n\u0000-\u001F\u007F]/;
const LANG_CODE_RE = /^[a-z]{2}(?:-[A-Z]{2})?$/;
const COUNTRY_CODE_RE = /^[a-z]{2}$/i;
const DOMAIN_OR_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._:/?=&%-]{0,252}$/;
const GOOGLE_REDIRECT_HOST_RE = /^(?:www\.|m\.)?google\.(?:com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/i;
const GOOGLE_INTERSTITIAL_HOST_RE =
  /^(?:consent|accounts|sorry)\.google\.(?:com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/i;
const GOOGLE_SORRY_HOST_RE = /^sorry\.google\.(?:com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/i;
const RELATIVE_SORRY_LOCATION_RE = /^\/sorry(?:[/?#]|$)/i;
const URL_SCHEME_PREFIX_RE = /^[a-z][a-z0-9+.-]*:/i;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_GOTO_SEARCH_LENGTH = 4096;

const JSON_POST_HEADERS = Object.freeze({
  'Content-Type': 'application/json',
  Accept: 'application/json'
});

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function parseJsonObject(bodyText: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new VendorError('PARSE_ERROR', `${label}: invalid JSON response`);
  }
  if (!isPlainObject(parsed)) {
    throw new VendorError('PARSE_ERROR', `${label}: response must be a JSON object`);
  }
  return parsed;
}

function safeNonEmptyString(maxLen: number, field: string) {
  return z
    .string()
    .refine((s) => !CONTROL_CHAR_RE.test(s), `${field} must not contain control characters`)
    .transform((s) => s.trim())
    .pipe(z.string().min(1, `${field} is required`).max(maxLen, `${field} must be <= ${maxLen} chars`));
}

function httpsUrlString(field: string) {
  return safeNonEmptyString(2048, field).refine((s) => {
    try {
      const u = new URL(s);
      return u.protocol === 'https:' && !u.username && !u.password;
    } catch {
      return false;
    }
  }, `${field} must be a valid https: URL without userinfo`);
}

function asOptionalNonEmptyString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asOptionalFiniteNumber(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function synthesizeAiOverviewText(item: Record<string, unknown>): string | null {
  if (item.type !== 'ai_overview') return null;
  const direct = asOptionalNonEmptyString(item.markdown);
  if (direct) return direct;
  if (!Array.isArray(item.items)) return null;
  const parts: string[] = [];
  for (const sub of item.items) {
    if (!isPlainObject(sub)) continue;
    const text = asOptionalNonEmptyString(sub.markdown) ?? asOptionalNonEmptyString(sub.text);
    if (text) parts.push(text);
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

function unwrapGoogleRedirectUrl(rawUrl: string): { url: string; domain: string } | null {
  let currentUrl = rawUrl;
  let unwrapped: { url: string; domain: string } | null = null;

  for (let hop = 0; hop < 2; hop += 1) {
    if (CONTROL_CHAR_RE.test(currentUrl)) {
      return unwrapped;
    }
    let outer: URL;
    try {
      outer = new URL(currentUrl);
    } catch {
      return unwrapped;
    }
    if (
      (outer.protocol !== 'http:' && outer.protocol !== 'https:') ||
      !GOOGLE_REDIRECT_HOST_RE.test(outer.hostname) ||
      (outer.pathname !== '/url' && outer.pathname !== '/goto')
    ) {
      return unwrapped;
    }

    const candidates = [outer.searchParams.get('q'), outer.searchParams.get('url')];
    let nextTarget: URL | null = null;
    for (const rawCandidate of candidates) {
      if (typeof rawCandidate !== 'string' || CONTROL_CHAR_RE.test(rawCandidate)) continue;
      const candidate = rawCandidate.trim();
      if (!candidate || CONTROL_CHAR_RE.test(candidate)) continue;
      let parsed: URL;
      try {
        parsed = new URL(candidate);
      } catch {
        continue;
      }
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        parsed.hostname.length > 0 &&
        parsed.username === '' &&
        parsed.password === '' &&
        !CONTROL_CHAR_RE.test(parsed.href)
      ) {
        nextTarget = parsed;
        break;
      }
    }

    if (!nextTarget) {
      return unwrapped;
    }

    currentUrl = nextTarget.toString();
    unwrapped = {
      url: currentUrl,
      domain: nextTarget.hostname
    };
  }

  return unwrapped;
}

function normalizeOpaqueGoogleGotoUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || CONTROL_CHAR_RE.test(rawUrl)) {
    return null;
  }
  let outer: URL;
  try {
    outer = new URL(rawUrl);
  } catch {
    return null;
  }
  if (
    (outer.protocol !== 'http:' && outer.protocol !== 'https:') ||
    outer.username !== '' ||
    outer.password !== '' ||
    outer.port !== '' ||
    !GOOGLE_REDIRECT_HOST_RE.test(outer.hostname) ||
    outer.pathname !== '/goto' ||
    outer.search.length > MAX_GOTO_SEARCH_LENGTH
  ) {
    return null;
  }
  const urlParam = outer.searchParams.get('url');
  if (
    typeof urlParam !== 'string' ||
    urlParam.trim().length === 0 ||
    CONTROL_CHAR_RE.test(urlParam) ||
    URL_SCHEME_PREFIX_RE.test(urlParam.trim())
  ) {
    return null;
  }
  if (unwrapGoogleRedirectUrl(rawUrl) !== null) {
    return null;
  }
  return `https://www.google.com/goto${outer.search}`;
}

function isGoogleInterstitialOrLoop(u: URL): boolean {
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (GOOGLE_INTERSTITIAL_HOST_RE.test(host)) {
    return true;
  }
  if (GOOGLE_REDIRECT_HOST_RE.test(host)) {
    const path = u.pathname.toLowerCase();
    if (
      path === '/sorry' ||
      path.startsWith('/sorry/') ||
      path === '/goto' ||
      path.startsWith('/goto/') ||
      path === '/url' ||
      path.startsWith('/url/')
    ) {
      return true;
    }
  }
  return false;
}

function isGoogleSorryLocation(rawLocation: string | null): boolean {
  if (typeof rawLocation !== 'string' || CONTROL_CHAR_RE.test(rawLocation)) {
    return false;
  }
  const trimmed = rawLocation.trim();
  if (!trimmed) {
    return false;
  }
  if (RELATIVE_SORRY_LOCATION_RE.test(trimmed)) {
    return true;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (GOOGLE_SORRY_HOST_RE.test(host)) {
    return true;
  }
  if (GOOGLE_REDIRECT_HOST_RE.test(host)) {
    const path = parsed.pathname.toLowerCase();
    if (path === '/sorry' || path.startsWith('/sorry/')) {
      return true;
    }
  }
  return false;
}

function validateResolvedGotoLocation(
  rawLocation: string | null
): { url: string; domain: string } | null {
  if (typeof rawLocation !== 'string' || CONTROL_CHAR_RE.test(rawLocation)) {
    return null;
  }
  const trimmed = rawLocation.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.hostname.length === 0 ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    CONTROL_CHAR_RE.test(parsed.href)
  ) {
    return null;
  }

  let finalUrl = parsed;
  const parsedHost = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (GOOGLE_REDIRECT_HOST_RE.test(parsedHost) && parsed.pathname === '/url') {
    const unwrapped = unwrapGoogleRedirectUrl(parsed.toString());
    if (!unwrapped) {
      return null;
    }
    try {
      finalUrl = new URL(unwrapped.url);
    } catch {
      return null;
    }
  }

  if (
    (finalUrl.protocol !== 'http:' && finalUrl.protocol !== 'https:') ||
    finalUrl.hostname.length === 0 ||
    finalUrl.username !== '' ||
    finalUrl.password !== '' ||
    CONTROL_CHAR_RE.test(finalUrl.href) ||
    isBlockedHostname(finalUrl.hostname) ||
    isGoogleInterstitialOrLoop(finalUrl)
  ) {
    return null;
  }

  return {
    url: finalUrl.toString(),
    domain: finalUrl.hostname
  };
}

function projectDataForSeoSerpItem(item: Record<string, unknown>) {
  const rawUrl = typeof item.url === 'string' ? item.url : null;
  const unwrapped = rawUrl !== null ? unwrapGoogleRedirectUrl(rawUrl) : null;
  return {
    rank_group: asOptionalFiniteNumber(item.rank_group),
    rank_absolute: asOptionalFiniteNumber(item.rank_absolute),
    type: typeof item.type === 'string' ? item.type : null,
    title: typeof item.title === 'string' ? item.title : null,
    url: unwrapped ? unwrapped.url : rawUrl,
    domain: unwrapped ? unwrapped.domain : (typeof item.domain === 'string' ? item.domain : null),
    breadcrumb: typeof item.breadcrumb === 'string' ? item.breadcrumb : null,
    description: typeof item.description === 'string' ? item.description : null,
    ai_overview_text: synthesizeAiOverviewText(item)
  };
}

function assertDataForSeoSuccess(data: Record<string, unknown>, slug: string): Record<string, unknown> {
  if (data.status_code !== 20000) {
    const msg = typeof data.status_message === 'string' ? data.status_message : `status_code=${String(data.status_code)}`;
    throw new VendorError('UPSTREAM_HTTP_ERROR', `${slug} upstream error: ${msg}`);
  }
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  if (tasks.length === 0 || !isPlainObject(tasks[0])) {
    throw new VendorError('UPSTREAM_HTTP_ERROR', `${slug} upstream returned no tasks`);
  }
  const task = tasks[0];
  if (task.status_code !== 20000) {
    const msg = typeof task.status_message === 'string' ? task.status_message : `task status_code=${String(task.status_code)}`;
    throw new VendorError('UPSTREAM_HTTP_ERROR', `${slug} task error: ${msg}`);
  }
  return task;
}

export function registerSeoSerpWrappers(
  registry: VendorRegistry,
  opts?: { vendorKeys?: Record<string, string> }
): void {
  const vendorKeys = opts?.vendorKeys ?? {};

  const dfsAuth = { mode: 'basic_pair' as const, envVar: 'VENDOR_KEY_DATAFORSEO' };
  if (isWholesaleKeyValidForAuth(dfsAuth, vendorKeys[dfsAuth.envVar])) {
    const dfsRateLimit = {
      bucketKey: 'api.dataforseo.com',
      requestsPerSecond: 10,
      burst: 20,
      minIntervalMs: 100
    };

    // 1. dataforseo-serp
    registry.register({
      slug: 'dataforseo-serp',
      name: 'DataForSEO Google Organic SERP',
      provider: 'DataForSEO',
      description:
        'Live Google organic SERP results (capped at depth <= 20) via DataForSEO with local Google /url redirect unwrapping and compact item projection by default (set resolve_goto_urls: true for upstream redirect resolution, which can add 30-60s latency; set raw: true for full DataForSEO items).',
      capability: 'web-seo-audit',
      upstreamBaseUrl: 'https://api.dataforseo.com',
      httpMethod: 'POST',
      priceUsd: 0.006,
      cogsUsd: 0.004,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: dfsAuth,
      rateLimit: dfsRateLimit,
      cacheTtlMs: 10 * MIN_MS,
      maxRedirects: 0,
      timeoutMs: 120_000,
      paramsSchema: z
        .object({
          keyword: safeNonEmptyString(300, 'keyword'),
          location_code: z.number().int().min(1).max(999_999).optional().default(2840),
          language_code: z.string().trim().regex(LANG_CODE_RE, 'invalid language_code').optional().default('en'),
          device: z.enum(['desktop', 'mobile']).optional().default('desktop'),
          depth: z.number().int().min(1).max(20).optional().default(10),
          raw: z.boolean().optional().default(false),
          resolve_goto_urls: z.boolean().optional().default(false)
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['keyword'],
        properties: {
          keyword: { type: 'string', minLength: 1, maxLength: 300 },
          location_code: { type: 'integer', minimum: 1, default: 2840 },
          language_code: { type: 'string', default: 'en' },
          device: { type: 'string', enum: ['desktop', 'mobile'], default: 'desktop' },
          depth: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
          raw: { type: 'boolean', default: false },
          resolve_goto_urls: {
            type: 'boolean',
            default: false,
            description:
              'When true, asks DataForSEO to resolve Google /goto redirects upstream (can add 30-60s of latency). Defaults to false; standard Google /url redirects are unwrapped locally at 0ms.'
          }
        }
      },
      buildRequest(params) {
        const payload: Record<string, unknown> = {
          keyword: params.keyword,
          location_code: params.location_code,
          language_code: params.language_code,
          device: params.device,
          depth: params.depth
        };
        if (params.resolve_goto_urls === true) {
          payload.resolve_goto_urls = true;
        }
        return {
          url: 'https://api.dataforseo.com/v3/serp/google/organic/live/advanced',
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify([payload])
        };
      },
      parseResponse(_res, bodyText, params) {
        const data = parseJsonObject(bodyText, 'dataforseo-serp');
        const task = assertDataForSeoSuccess(data, 'dataforseo-serp');
        const resultArr = Array.isArray(task.result) ? task.result : [];
        const first = isPlainObject(resultArr[0]) ? resultArr[0] : {};
        const rawItems = Array.isArray(first.items) ? first.items.slice(0, 20) : [];
        const items =
          params?.raw === true
            ? rawItems
            : rawItems.filter(isPlainObject).map(projectDataForSeoSerpItem);
        return {
          provider: 'dataforseo',
          keyword: first.keyword ?? null,
          se_results_count: first.se_results_count ?? null,
          items
        };
      },
      postParseRedirects: {
        allowedBaseUrls: ['https://www.google.com'],
        rateLimit: {
          bucketKey: 'www.google.com:goto',
          requestsPerSecond: 10,
          burst: 10,
          maxWaitMs: 1_500,
          maxQueueDepth: 20,
          maxConcurrency: 5
        },
        maxUrls: 20,
        maxConcurrency: 5,
        perRequestTimeoutMs: 2_000,
        totalBudgetMs: 6_000,
        degradedCacheTtlMs: MIN_MS,
        shouldRun(_primary, params) {
          return params?.raw !== true && params?.resolve_goto_urls !== true;
        },
        extractRequests(primary) {
          if (!isPlainObject(primary) || !Array.isArray(primary.items)) {
            return [];
          }
          const seen = new Set<string>();
          const requests: PostParseRedirectRequest[] = [];
          for (const item of primary.items) {
            if (!isPlainObject(item)) continue;
            const normalized = normalizeOpaqueGoogleGotoUrl(item.url);
            if (!normalized || seen.has(normalized)) continue;
            seen.add(normalized);
            requests.push({ url: normalized });
          }
          return requests;
        },
        shouldShortCircuit(outcome) {
          return (
            outcome.status === 429 ||
            (REDIRECT_STATUSES.has(outcome.status) && isGoogleSorryLocation(outcome.location))
          );
        },
        applyResults(primary, outcomes) {
          if (!isPlainObject(primary) || !Array.isArray(primary.items)) {
            return { result: primary, degraded: false };
          }
          let degraded = false;
          const nextItems = primary.items.map((item) => {
            if (!isPlainObject(item)) return item;
            const normalized = normalizeOpaqueGoogleGotoUrl(item.url);
            if (!normalized) return item;
            const outcome = outcomes.get(normalized);
            if (!outcome || !REDIRECT_STATUSES.has(outcome.status)) {
              degraded = true;
              return item;
            }
            const resolved = validateResolvedGotoLocation(outcome.location);
            if (!resolved) {
              degraded = true;
              return item;
            }
            return {
              ...item,
              url: resolved.url,
              domain: resolved.domain
            };
          });
          return {
            result: {
              ...primary,
              items: nextItems
            },
            degraded
          };
        }
      }
    });

    // 2. dataforseo-keywords
    registry.register({
      slug: 'dataforseo-keywords',
      name: 'DataForSEO Keyword Search Volume',
      provider: 'DataForSEO',
      description:
        'Google Ads keyword search volume, CPC, and competition metrics (flat $0.11 per call for up to 20 keywords; batch up to 20 keywords per request; search_volume: null means low or unindexed Google Ads search volume).',
      capability: 'web-seo-audit',
      upstreamBaseUrl: 'https://api.dataforseo.com',
      httpMethod: 'POST',
      priceUsd: 0.11,
      cogsUsd: 0.09,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: dfsAuth,
      rateLimit: dfsRateLimit,
      cacheTtlMs: 30 * MIN_MS,
      maxRedirects: 0,
      timeoutMs: 25_000,
      paramsSchema: z
        .object({
          keywords: z.array(safeNonEmptyString(200, 'keyword')).min(1).max(20),
          location_code: z.number().int().min(1).max(999_999).optional().default(2840),
          language_code: z.string().trim().regex(LANG_CODE_RE, 'invalid language_code').optional().default('en')
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['keywords'],
        properties: {
          keywords: {
            type: 'array',
            minItems: 1,
            maxItems: 20,
            items: { type: 'string', minLength: 1, maxLength: 200 }
          },
          location_code: { type: 'integer', minimum: 1, default: 2840 },
          language_code: { type: 'string', default: 'en' }
        }
      },
      buildRequest(params) {
        return {
          url: 'https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/live',
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify([
            {
              keywords: params.keywords,
              location_code: params.location_code,
              language_code: params.language_code
            }
          ])
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'dataforseo-keywords');
        const task = assertDataForSeoSuccess(data, 'dataforseo-keywords');
        return {
          provider: 'dataforseo',
          results: Array.isArray(task.result) ? task.result.slice(0, 20) : []
        };
      }
    });

    // 3. dataforseo-backlinks
    registry.register({
      slug: 'dataforseo-backlinks',
      name: 'DataForSEO Backlinks Summary',
      provider: 'DataForSEO',
      description: 'Domain/URL backlink profile summary including referring domains and rank metrics.',
      capability: 'web-seo-audit',
      upstreamBaseUrl: 'https://api.dataforseo.com',
      httpMethod: 'POST',
      priceUsd: 0.025,
      cogsUsd: 0.02,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: dfsAuth,
      rateLimit: dfsRateLimit,
      cacheTtlMs: 30 * MIN_MS,
      maxRedirects: 0,
      timeoutMs: 25_000,
      paramsSchema: z
        .object({
          target: safeNonEmptyString(253, 'target').refine(
            (s) => DOMAIN_OR_TARGET_RE.test(s),
            'target must be a valid domain or URL'
          ),
          include_subdomains: z.boolean().optional().default(true)
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['target'],
        properties: {
          target: { type: 'string', minLength: 1, maxLength: 253 },
          include_subdomains: { type: 'boolean', default: true }
        }
      },
      buildRequest(params) {
        return {
          url: 'https://api.dataforseo.com/v3/backlinks/summary/live',
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify([
            {
              target: params.target,
              include_subdomains: params.include_subdomains
            }
          ])
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'dataforseo-backlinks');
        const task = assertDataForSeoSuccess(data, 'dataforseo-backlinks');
        const resultArr = Array.isArray(task.result) ? task.result : [];
        return {
          provider: 'dataforseo',
          summary: isPlainObject(resultArr[0]) ? resultArr[0] : null
        };
      }
    });

    // 4. dataforseo-onpage
    registry.register({
      slug: 'dataforseo-onpage',
      name: 'DataForSEO On-Page Instant Audit',
      provider: 'DataForSEO',
      description: 'Single-URL instant technical SEO and on-page audit via DataForSEO.',
      capability: 'web-seo-audit',
      upstreamBaseUrl: 'https://api.dataforseo.com',
      httpMethod: 'POST',
      priceUsd: 0.01,
      cogsUsd: 0.005,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: dfsAuth,
      callerUrlFields: ['url'],
      rateLimit: dfsRateLimit,
      cacheTtlMs: 15 * MIN_MS,
      maxRedirects: 0,
      timeoutMs: 30_000,
      paramsSchema: z
        .object({
          url: httpsUrlString('url'),
          enable_javascript: z.boolean().optional().default(false)
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['url'],
        properties: {
          url: { type: 'string', format: 'uri', minLength: 1, maxLength: 2048 },
          enable_javascript: { type: 'boolean', default: false }
        }
      },
      buildRequest(params) {
        return {
          url: 'https://api.dataforseo.com/v3/on_page/instant_pages',
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify([
            {
              url: params.url,
              enable_javascript: params.enable_javascript
            }
          ])
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'dataforseo-onpage');
        const task = assertDataForSeoSuccess(data, 'dataforseo-onpage');
        const resultArr = Array.isArray(task.result) ? task.result : [];
        const first = isPlainObject(resultArr[0]) ? resultArr[0] : {};
        return {
          provider: 'dataforseo',
          items: Array.isArray(first.items) ? first.items.slice(0, 5) : []
        };
      }
    });
  }

  const serperAuth = { mode: 'header' as const, envVar: 'VENDOR_KEY_SERPER', headerName: 'X-API-KEY' };
  if (isWholesaleKeyValidForAuth(serperAuth, vendorKeys[serperAuth.envVar])) {
    const serperRateLimit = {
      bucketKey: 'google.serper.dev',
      requestsPerSecond: 10,
      burst: 20,
      minIntervalMs: 100
    };

    // 5. serper-search
    registry.register({
      slug: 'serper-search',
      name: 'Serper Google Web Search',
      provider: 'Serper',
      description: 'Fast Google web search results (capped at num <= 20) via Serper.',
      capability: 'web-search',
      upstreamBaseUrl: 'https://google.serper.dev',
      httpMethod: 'POST',
      priceUsd: 0.003,
      cogsUsd: 0.001,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: serperAuth,
      rateLimit: serperRateLimit,
      cacheTtlMs: 10 * MIN_MS,
      maxRedirects: 0,
      timeoutMs: 15_000,
      paramsSchema: z
        .object({
          q: safeNonEmptyString(500, 'q'),
          num: z.number().int().min(1).max(20).optional().default(10),
          gl: z.string().trim().regex(COUNTRY_CODE_RE, 'gl must be 2-letter country code').optional(),
          hl: z.string().trim().regex(LANG_CODE_RE, 'hl must be valid language code').optional()
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['q'],
        properties: {
          q: { type: 'string', minLength: 1, maxLength: 500 },
          num: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
          gl: { type: 'string', minLength: 2, maxLength: 2 },
          hl: { type: 'string' }
        }
      },
      buildRequest(params) {
        return {
          url: 'https://google.serper.dev/search',
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify({
            q: params.q,
            num: params.num,
            ...(params.gl ? { gl: params.gl.toLowerCase() } : {}),
            ...(params.hl ? { hl: params.hl } : {})
          })
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'serper-search');
        if (
          (typeof data.statusCode === 'number' && data.statusCode >= 400) ||
          (typeof data.message === 'string' && !Array.isArray(data.organic))
        ) {
          throw new VendorError('UPSTREAM_HTTP_ERROR', `serper-search error: ${String(data.message ?? data.statusCode)}`);
        }
        return {
          provider: 'serper',
          organic: Array.isArray(data.organic) ? data.organic.slice(0, 20) : [],
          knowledgeGraph: isPlainObject(data.knowledgeGraph) ? data.knowledgeGraph : null,
          answerBox: isPlainObject(data.answerBox) ? data.answerBox : null
        };
      }
    });

    // 6. serper-news
    registry.register({
      slug: 'serper-news',
      name: 'Serper Google News Search',
      provider: 'Serper',
      description: 'Real-time Google News search results (capped at num <= 20) via Serper.',
      capability: 'social-news',
      upstreamBaseUrl: 'https://google.serper.dev',
      httpMethod: 'POST',
      priceUsd: 0.003,
      cogsUsd: 0.001,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: serperAuth,
      rateLimit: serperRateLimit,
      cacheTtlMs: 5 * MIN_MS,
      maxRedirects: 0,
      timeoutMs: 15_000,
      paramsSchema: z
        .object({
          q: safeNonEmptyString(500, 'q'),
          num: z.number().int().min(1).max(20).optional().default(10),
          gl: z.string().trim().regex(COUNTRY_CODE_RE, 'gl must be 2-letter country code').optional(),
          hl: z.string().trim().regex(LANG_CODE_RE, 'hl must be valid language code').optional(),
          tbs: z.enum(['qdr:h', 'qdr:d', 'qdr:w', 'qdr:m', 'qdr:y']).optional()
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['q'],
        properties: {
          q: { type: 'string', minLength: 1, maxLength: 500 },
          num: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
          gl: { type: 'string', minLength: 2, maxLength: 2 },
          hl: { type: 'string' },
          tbs: { type: 'string', enum: ['qdr:h', 'qdr:d', 'qdr:w', 'qdr:m', 'qdr:y'] }
        }
      },
      buildRequest(params) {
        return {
          url: 'https://google.serper.dev/news',
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify({
            q: params.q,
            num: params.num,
            ...(params.gl ? { gl: params.gl.toLowerCase() } : {}),
            ...(params.hl ? { hl: params.hl } : {}),
            ...(params.tbs ? { tbs: params.tbs } : {})
          })
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'serper-news');
        if (
          (typeof data.statusCode === 'number' && data.statusCode >= 400) ||
          (typeof data.message === 'string' && !Array.isArray(data.news))
        ) {
          throw new VendorError('UPSTREAM_HTTP_ERROR', `serper-news error: ${String(data.message ?? data.statusCode)}`);
        }
        return {
          provider: 'serper',
          news: Array.isArray(data.news) ? data.news.slice(0, 20) : []
        };
      }
    });
  }
}
