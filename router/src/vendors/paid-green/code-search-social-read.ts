import { z } from 'zod';
import {
  VendorError,
  isWholesaleKeyValidForAuth,
  type BuiltUpstreamRequest,
  type PrepareFetchContext,
  type VendorRegistry
} from '../registry.js';

// Wave 3C Module 3: Exa Code/Answer & X v2 Read-Only wrappers (5 total)
// - Exa (2): exa-answer, exa-code-search (requires BOTH VENDOR_KEY_EXA & privacyTenantSalt; cacheTtlMs: 0)
// - X v2 Read-Only (3): x-search-recent, x-post-lookup, x-user-lookup (strict GET-only https://api.x.com)
// All keys & salt flow strictly through opts.

const MIN_MS = 60_000;
const CONTROL_CHAR_RE = /[\r\n\u0000-\u001F\u007F]/;
const NUMERIC_ID_RE = /^\d{1,20}$/;
const X_USERNAME_RE = /^[A-Za-z0-9_]{1,15}$/;
const TWEET_URL_ID_RE = /^[0-9]{1,30}$/;
const TWEET_URL_USERNAME_RE = /^[A-Za-z0-9_]{1,32}$/;

const JSON_ACCEPT_HEADERS = Object.freeze({ Accept: 'application/json' });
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

function injectExaTenantHmac(req: BuiltUpstreamRequest, ctx?: PrepareFetchContext): BuiltUpstreamRequest {
  const hmac = typeof ctx?.tenantHmac === 'string' ? ctx.tenantHmac.trim() : '';
  if (!hmac) {
    throw new VendorError('VALIDATION_ERROR', 'Missing opaque tenant HMAC context for Exa wrapper');
  }
  let parsedBody: Record<string, unknown> = {};
  if (typeof req.body === 'string' && req.body.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(req.body);
      if (isPlainObject(parsed)) parsedBody = parsed;
    } catch {
      throw new VendorError('VALIDATION_ERROR', 'Malformed Exa request body');
    }
  }
  return {
    ...req,
    body: JSON.stringify({
      ...parsedBody,
      userIdentifier: hmac
    })
  };
}

interface CompactXUser {
  id: string;
  username: string | null;
  name: string | null;
  verified: boolean | null;
  public_metrics: Record<string, unknown> | null;
}

function parseXAuthorUsers(data: Record<string, unknown>): Map<string, CompactXUser> {
  const userMap = new Map<string, CompactXUser>();
  const includes = isPlainObject(data.includes) ? data.includes : null;
  const rawUsers = includes && Array.isArray(includes.users) ? includes.users : [];
  for (const u of rawUsers) {
    if (!isPlainObject(u)) continue;
    const id = typeof u.id === 'string' ? u.id.trim() : '';
    if (!id || !NUMERIC_ID_RE.test(id)) continue;
    const username = typeof u.username === 'string' && u.username.trim().length > 0 ? u.username.trim() : null;
    const name = typeof u.name === 'string' && u.name.trim().length > 0 ? u.name.trim() : null;
    userMap.set(id, {
      id,
      username,
      name,
      verified: typeof u.verified === 'boolean' ? u.verified : null,
      public_metrics: isPlainObject(u.public_metrics) ? u.public_metrics : null
    });
  }
  return userMap;
}

function enrichXTweet(
  tweet: Record<string, unknown>,
  userMap: ReadonlyMap<string, CompactXUser>
): Record<string, unknown> {
  const authorId = typeof tweet.author_id === 'string' ? tweet.author_id.trim() : '';
  const user = authorId && NUMERIC_ID_RE.test(authorId) ? userMap.get(authorId) : undefined;
  const rawTweetId = typeof tweet.id === 'string' ? tweet.id.trim() : '';
  const validTweetId = rawTweetId && TWEET_URL_ID_RE.test(rawTweetId) ? rawTweetId : null;
  let url: string | null = null;
  if (validTweetId) {
    const username = user?.username;
    url =
      typeof username === 'string' && TWEET_URL_USERNAME_RE.test(username)
        ? `https://x.com/${username}/status/${validTweetId}`
        : `https://x.com/i/status/${validTweetId}`;
  }
  return {
    ...tweet,
    author_username: user?.username ?? null,
    author_name: user?.name ?? null,
    url
  };
}

function assertXReadSuccess(data: Record<string, unknown>, slug: string): void {
  if (Array.isArray(data.errors) && data.errors.length > 0 && data.data === undefined) {
    const first = isPlainObject(data.errors[0]) ? data.errors[0] : null;
    const msg =
      (first && (typeof first.detail === 'string' ? first.detail : typeof first.message === 'string' ? first.message : '')) ||
      `${slug} upstream returned errors`;
    throw new VendorError('UPSTREAM_HTTP_ERROR', msg);
  }
  if (typeof data.status === 'number' && data.status >= 400 && data.data === undefined) {
    throw new VendorError('UPSTREAM_HTTP_ERROR', typeof data.detail === 'string' ? data.detail : `${slug} error ${data.status}`);
  }
  if (typeof data.title === 'string' && typeof data.detail === 'string' && data.data === undefined) {
    throw new VendorError('UPSTREAM_HTTP_ERROR', `${data.title}: ${data.detail}`);
  }
}

export function registerCodeSearchSocialReadWrappers(
  registry: VendorRegistry,
  opts?: { vendorKeys?: Record<string, string>; privacyTenantSalt?: string }
): void {
  const vendorKeys = opts?.vendorKeys ?? {};
  const tenantSalt = typeof opts?.privacyTenantSalt === 'string' ? opts.privacyTenantSalt.trim() : '';

  // Fail closed: Exa wrappers register ONLY when both VENDOR_KEY_EXA and PRIVACY_TENANT_SALT are set
  const exaAuth = { mode: 'header' as const, envVar: 'VENDOR_KEY_EXA', headerName: 'x-api-key' };
  if (tenantSalt.length > 0 && isWholesaleKeyValidForAuth(exaAuth, vendorKeys[exaAuth.envVar])) {
    const exaRateLimit = {
      bucketKey: 'api.exa.ai',
      requestsPerSecond: 5,
      burst: 10,
      minIntervalMs: 200
    };

    // 1. exa-answer
    registry.register({
      slug: 'exa-answer',
      name: 'Exa Cited Answer',
      provider: 'Exa',
      description: 'Direct cited web answer via Exa /answer with opaque per-tenant HMAC isolation.',
      capability: 'fact-verification',
      upstreamBaseUrl: 'https://api.exa.ai',
      httpMethod: 'POST',
      priceUsd: 0.008,
      cogsUsd: 0.005,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: exaAuth,
      rateLimit: exaRateLimit,
      cacheTtlMs: 0,
      maxRedirects: 0,
      timeoutMs: 25_000,
      paramsSchema: z
        .object({
          query: safeNonEmptyString(500, 'query'),
          text: z.boolean().optional().default(true)
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 500 },
          text: { type: 'boolean', default: true }
        }
      },
      buildRequest(params) {
        return {
          url: 'https://api.exa.ai/answer',
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify({
            query: params.query,
            text: params.text
          })
        };
      },
      prepareFetch(req, _params, ctx) {
        return injectExaTenantHmac(req, ctx);
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'exa-answer');
        if (data.error || typeof data.answer !== 'string') {
          throw new VendorError(
            'UPSTREAM_HTTP_ERROR',
            typeof data.error === 'string' ? data.error : 'Exa /answer returned error response'
          );
        }
        return {
          provider: 'exa',
          answer: data.answer,
          citations: Array.isArray(data.citations) ? data.citations : []
        };
      }
    });

    // 2. exa-code-search
    registry.register({
      slug: 'exa-code-search',
      name: 'Exa Code & Technical Docs Context Search',
      provider: 'Exa',
      description: 'Code and technical documentation context retrieval via Exa /context with opaque per-tenant HMAC isolation.',
      capability: 'web-search',
      upstreamBaseUrl: 'https://api.exa.ai',
      httpMethod: 'POST',
      priceUsd: 0.008,
      cogsUsd: 0.005,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: exaAuth,
      rateLimit: exaRateLimit,
      cacheTtlMs: 0,
      maxRedirects: 0,
      timeoutMs: 25_000,
      paramsSchema: z
        .object({
          query: safeNonEmptyString(500, 'query'),
          tokensNum: z
            .union([z.literal('dynamic'), z.number().int().min(1_000).max(10_000)])
            .optional()
            .default('dynamic')
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 500 },
          tokensNum: {
            description: '"dynamic" or integer 1000..10000',
            default: 'dynamic'
          }
        }
      },
      buildRequest(params) {
        return {
          url: 'https://api.exa.ai/context',
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify({
            query: params.query,
            tokensNum: params.tokensNum
          })
        };
      },
      prepareFetch(req, _params, ctx) {
        return injectExaTenantHmac(req, ctx);
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'exa-code-search');
        if (data.error || (data.response === undefined && !Array.isArray(data.results))) {
          throw new VendorError(
            'UPSTREAM_HTTP_ERROR',
            typeof data.error === 'string' ? data.error : 'Exa /context returned error response'
          );
        }
        return {
          provider: 'exa',
          response: typeof data.response === 'string' ? data.response : '',
          results: Array.isArray(data.results) ? data.results : []
        };
      }
    });
  }

  // X v2 Read-Only (strict GET-only pinned to https://api.x.com)
  const xAuth = {
    mode: 'header' as const,
    envVar: 'VENDOR_KEY_X_READ',
    headerName: 'Authorization',
    scheme: 'Bearer'
  };
  if (isWholesaleKeyValidForAuth(xAuth, vendorKeys[xAuth.envVar])) {
    const xRateLimit = {
      bucketKey: 'api.x.com',
      requestsPerSecond: 5,
      burst: 10,
      minIntervalMs: 200
    };

    // 3. x-search-recent
    registry.register({
      slug: 'x-search-recent',
      name: 'X v2 Recent Posts Search (Read-Only)',
      provider: 'X API v2',
      description:
        'Read-only recent post search on X API v2 (GET /2/tweets/search/recent, max_results=10) with expanded author @username and profile metadata.',
      capability: 'social-news',
      upstreamBaseUrl: 'https://api.x.com',
      httpMethod: 'GET',
      priceUsd: 0.18,
      cogsUsd: 0.15,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: xAuth,
      rateLimit: xRateLimit,
      cacheTtlMs: 2 * MIN_MS,
      maxRedirects: 0,
      timeoutMs: 15_000,
      paramsSchema: z
        .object({
          query: safeNonEmptyString(512, 'query'),
          max_results: z.number().int().min(10).max(10).optional().default(10),
          sort_order: z.enum(['recency', 'relevancy']).optional()
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 512 },
          max_results: { type: 'integer', minimum: 10, maximum: 10, default: 10 },
          sort_order: { type: 'string', enum: ['recency', 'relevancy'] }
        }
      },
      buildRequest(params) {
        const u = new URL('/2/tweets/search/recent', 'https://api.x.com');
        u.searchParams.set('query', params.query);
        u.searchParams.set('max_results', String(params.max_results));
        u.searchParams.set('tweet.fields', 'created_at,author_id,public_metrics,lang');
        u.searchParams.set('expansions', 'author_id');
        u.searchParams.set('user.fields', 'username,name,verified,public_metrics');
        if (params.sort_order) u.searchParams.set('sort_order', params.sort_order);
        return {
          url: u.toString(),
          method: 'GET',
          headers: { ...JSON_ACCEPT_HEADERS },
          body: undefined
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'x-search-recent');
        assertXReadSuccess(data, 'x-search-recent');
        const userMap = parseXAuthorUsers(data);
        const rawTweets = Array.isArray(data.data) ? data.data : [];
        return {
          provider: 'x',
          data: rawTweets.filter(isPlainObject).map((tweet) => enrichXTweet(tweet, userMap)),
          users: Object.fromEntries(userMap),
          meta: isPlainObject(data.meta) ? data.meta : null
        };
      }
    });

    // 4. x-post-lookup
    registry.register({
      slug: 'x-post-lookup',
      name: 'X v2 Post Lookup (Read-Only)',
      provider: 'X API v2',
      description:
        'Read-only lookup of a single X post by numeric tweet_id (GET /2/tweets/:id) with expanded author @username and profile metadata.',
      capability: 'social-news',
      upstreamBaseUrl: 'https://api.x.com',
      httpMethod: 'GET',
      priceUsd: 0.02,
      cogsUsd: 0.015,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: xAuth,
      rateLimit: xRateLimit,
      cacheTtlMs: 5 * MIN_MS,
      maxRedirects: 0,
      timeoutMs: 15_000,
      paramsSchema: z
        .object({
          tweet_id: z.string().trim().regex(NUMERIC_ID_RE, 'tweet_id must be 1-20 numeric digits')
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tweet_id'],
        properties: {
          tweet_id: { type: 'string', pattern: '^\\d{1,20}$' }
        }
      },
      buildRequest(params) {
        const u = new URL(`/2/tweets/${encodeURIComponent(params.tweet_id)}`, 'https://api.x.com');
        u.searchParams.set('tweet.fields', 'created_at,author_id,public_metrics,lang');
        u.searchParams.set('expansions', 'author_id');
        u.searchParams.set('user.fields', 'username,name,verified,public_metrics');
        return {
          url: u.toString(),
          method: 'GET',
          headers: { ...JSON_ACCEPT_HEADERS },
          body: undefined
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'x-post-lookup');
        assertXReadSuccess(data, 'x-post-lookup');
        const userMap = parseXAuthorUsers(data);
        return {
          provider: 'x',
          data: isPlainObject(data.data) ? enrichXTweet(data.data, userMap) : null,
          users: Object.fromEntries(userMap)
        };
      }
    });

    // 5. x-user-lookup
    registry.register({
      slug: 'x-user-lookup',
      name: 'X v2 User Profile Lookup (Read-Only)',
      provider: 'X API v2',
      description: 'Read-only lookup of a single X user profile by username or numeric user_id.',
      capability: 'social-news',
      upstreamBaseUrl: 'https://api.x.com',
      httpMethod: 'GET',
      priceUsd: 0.005,
      cogsUsd: 0.002,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: xAuth,
      rateLimit: xRateLimit,
      cacheTtlMs: 10 * MIN_MS,
      maxRedirects: 0,
      timeoutMs: 15_000,
      paramsSchema: z
        .object({
          username: z.string().trim().regex(X_USERNAME_RE, 'username must match /^[A-Za-z0-9_]{1,15}$/').optional(),
          user_id: z.string().trim().regex(NUMERIC_ID_RE, 'user_id must be 1-20 numeric digits').optional()
        })
        .strict()
        .superRefine((val, ctx) => {
          const count = Number(Boolean(val.username)) + Number(Boolean(val.user_id));
          if (count !== 1) {
            ctx.addIssue({ code: 'custom', message: 'Provide exactly one of username or user_id' });
          }
        }),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          username: { type: 'string', pattern: '^[A-Za-z0-9_]{1,15}$' },
          user_id: { type: 'string', pattern: '^\\d{1,20}$' }
        }
      },
      buildRequest(params) {
        const path = params.username
          ? `/2/users/by/username/${encodeURIComponent(params.username)}`
          : `/2/users/${encodeURIComponent(params.user_id!)}`;
        const u = new URL(path, 'https://api.x.com');
        u.searchParams.set('user.fields', 'created_at,description,public_metrics,verified');
        return {
          url: u.toString(),
          method: 'GET',
          headers: { ...JSON_ACCEPT_HEADERS },
          body: undefined
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'x-user-lookup');
        assertXReadSuccess(data, 'x-user-lookup');
        return {
          provider: 'x',
          data: isPlainObject(data.data) ? data.data : null
        };
      }
    });
  }
}
