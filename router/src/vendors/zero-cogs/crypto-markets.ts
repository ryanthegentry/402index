import { z } from 'zod';
import {
  VendorError,
  type VendorRegistry,
  type WrapperRateLimitConfig
} from '../registry.js';

// Wave 1B $0-COGS public API wrappers: Hyperliquid, Polymarket (Gamma + CLOB),
// Mempool.space, Public EVM RPC (5 chains), Blockscout V2 (5 chains), Honeypot.is, Web3.bio, ENSData, and LI.FI.
// Strictly self-contained inside router/src/ (zero imports from root src/).

// =========================================================================
// Shared Per-Host Rate-Limit Configs
// =========================================================================

const HYPERLIQUID_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  requestsPerSecond: 3,
  burst: 3,
  maxWaitMs: 3_000,
  maxQueueDepth: 8
});

const POLYMARKET_GAMMA_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  requestsPerSecond: 3,
  burst: 3,
  maxWaitMs: 3_000,
  maxQueueDepth: 8
});

const POLYMARKET_CLOB_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  requestsPerSecond: 3,
  burst: 3,
  maxWaitMs: 3_000,
  maxQueueDepth: 8
});

const MEMPOOL_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  requestsPerSecond: 2,
  burst: 2,
  minIntervalMs: 500,
  maxWaitMs: 4_000,
  maxQueueDepth: 8
});

// No bucketKey set: SaasResellerRoute derives default bucketKey from validatedUrl.hostname,
// giving each of the 5 public EVM RPC hosts its own isolated rate-limit bucket.
const EVM_RPC_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  requestsPerSecond: 2,
  burst: 2,
  minIntervalMs: 500,
  maxWaitMs: 4_000,
  maxQueueDepth: 8
});

// No bucketKey set: SaasResellerRoute derives default bucketKey from validatedUrl.hostname,
// giving each of the 5 Blockscout chain hosts its own isolated rate-limit bucket.
const BLOCKSCOUT_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  requestsPerSecond: 2,
  burst: 2,
  minIntervalMs: 500,
  maxWaitMs: 4_000,
  maxQueueDepth: 8
});

const HONEYPOT_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  requestsPerSecond: 1,
  burst: 2,
  minIntervalMs: 1_000,
  maxWaitMs: 4_000,
  maxQueueDepth: 8
});

const WEB3BIO_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  requestsPerSecond: 2,
  burst: 2,
  minIntervalMs: 500,
  maxWaitMs: 4_000,
  maxQueueDepth: 8
});

const ENSDATA_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  requestsPerSecond: 2,
  burst: 2,
  minIntervalMs: 500,
  maxWaitMs: 4_000,
  maxQueueDepth: 8
});

const LIFI_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  requestsPerSecond: 1,
  burst: 2,
  minIntervalMs: 1_000,
  maxWaitMs: 4_000,
  maxQueueDepth: 8
});

// =========================================================================
// Shared Validation & Normalization Helpers
// =========================================================================

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const EVM_TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const BTC_TXID_RE = /^[0-9a-fA-F]{64}$/;
const BTC_BASE58_RE = /^[13][a-km-zA-HJ-NP-Z1-9]{25,34}$/;
const BTC_BECH32_RE =
  /^(?:bc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{25,87}|BC1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{25,87})$/;
const HYPERLIQUID_COIN_RE = /^@?[A-Za-z0-9_-]{1,31}$/;
const DOMAIN_LABEL_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const WEB3BIO_HANDLE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/;
const WEB3BIO_PLATFORM_RE = /^[a-z]{2,32}$/;
const FORBIDDEN_PATH_CHARS_RE = /\.\.|[\/\\?#%\s\x00-\x1f\x7f]/;

const EVM_RPC_CHAIN_URLS = new Map<string, string>([
  ['ethereum', 'https://ethereum-rpc.publicnode.com'],
  ['base', 'https://mainnet.base.org'],
  ['optimism', 'https://mainnet.optimism.io'],
  ['arbitrum', 'https://arb1.arbitrum.io/rpc'],
  ['polygon', 'https://polygon-bor-rpc.publicnode.com']
]);

const EVM_RPC_ALLOWED_BASE_URLS = Object.freeze([
  'https://mainnet.base.org',
  'https://mainnet.optimism.io',
  'https://arb1.arbitrum.io',
  'https://polygon-bor-rpc.publicnode.com'
]);

const EVM_RPC_RATE_LIMIT_MSG_RE = /rate.?limit|too many requests|limit exceeded/i;
const EVM_RPC_BALANCE_HEX_RE = /^0x[0-9a-fA-F]{1,64}$/;
const EVM_RPC_CODE_HEX_RE = /^0x(?:[0-9a-fA-F]{2})*$/;

const BLOCKSCOUT_CHAIN_BASE_URLS = new Map<string, string>([
  ['ethereum', 'https://eth.blockscout.com'],
  ['base', 'https://base.blockscout.com'],
  ['optimism', 'https://optimism.blockscout.com'],
  ['arbitrum', 'https://arbitrum.blockscout.com'],
  ['polygon', 'https://polygon.blockscout.com']
]);

const BLOCKSCOUT_ALLOWED_BASE_URLS = Object.freeze([
  'https://base.blockscout.com',
  'https://optimism.blockscout.com',
  'https://arbitrum.blockscout.com',
  'https://polygon.blockscout.com'
]);

const HYPERLIQUID_INTERVAL_MS: Record<'1m' | '5m' | '15m' | '1h' | '4h' | '1d', number> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000
};

const strictBooleanSchema = z
  .union([z.boolean(), z.literal('true'), z.literal('false')])
  .transform((v) => (typeof v === 'boolean' ? v : v === 'true'));

function strictIntSchema(min: number, max: number) {
  return z
    .union([
      z.number().int().refine((n) => Number.isSafeInteger(n), 'Must be a safe integer'),
      z.string().regex(/^\d+$/, 'Must be a base-10 non-negative integer string')
    ])
    .transform((v, ctx) => {
      const n = typeof v === 'number' ? v : Number(v);
      if (!Number.isSafeInteger(n) || n < min || n > max) {
        ctx.addIssue({
          code: 'custom',
          message: `Must be an integer between ${min} and ${max}`
        });
        return z.NEVER;
      }
      return n;
    });
}

const evmAddressSchema = z.string().regex(EVM_ADDRESS_RE, 'Must be a 0x-prefixed 40-hex EVM address');
const evmTxHashSchema = z.string().regex(EVM_TX_HASH_RE, 'Must be a 0x-prefixed 64-hex EVM transaction hash');
const btcTxidSchema = z
  .string()
  .regex(BTC_TXID_RE, 'Must be a 64-hex Bitcoin txid')
  .transform((s) => s.toLowerCase());

const btcAddressSchema = z
  .string()
  .refine((s) => BTC_BASE58_RE.test(s) || BTC_BECH32_RE.test(s), 'Must be a valid Base58Check or single-case Bech32/Bech32m Bitcoin address')
  .transform((s) => (BTC_BECH32_RE.test(s) ? s.toLowerCase() : s));

const hyperliquidCoinSchema = z
  .string()
  .regex(HYPERLIQUID_COIN_RE, 'Must be a valid Hyperliquid symbol (e.g. BTC, kPEPE, @107)');

const blockscoutChainSchema = z.enum(['ethereum', 'base', 'optimism', 'arbitrum', 'polygon']);

const lifiChainSchema = z
  .union([
    z.number().int().refine((n) => Number.isSafeInteger(n) && n >= 1, 'Chain ID must be a positive safe integer'),
    z.string().refine((s) => {
      if (/^\d+$/.test(s)) {
        const n = Number(s);
        return Number.isSafeInteger(n) && n >= 1;
      }
      return /^[A-Za-z]{2,16}$/.test(s);
    }, 'Chain must be a positive integer ID or 2-16 letter chain key')
  ])
  .transform((v) => (typeof v === 'number' ? String(v) : /^\d+$/.test(v) ? String(Number(v)) : v));

const lifiTokenSchema = z
  .string()
  .refine(
    (s) => EVM_ADDRESS_RE.test(s) || (/^[A-Za-z0-9._-]{1,32}$/.test(s) && !s.includes('..')),
    'Token must be an EVM address or valid 1-32 char symbol without ".."'
  );

const lifiSlippageSchema = z
  .union([
    z.number().refine((n) => Number.isFinite(n), 'Slippage must be finite'),
    z.string().regex(/^(?:\d+(?:\.\d+)?|\.\d+)$/, 'Slippage must be a decimal number string')
  ])
  .transform((v, ctx) => {
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n) || n <= 0 || n > 0.5) {
      ctx.addIssue({
        code: 'custom',
        message: 'Slippage must be in the range (0, 0.5]'
      });
      return z.NEVER;
    }
    return n;
  });

function isValidEnsName(s: string): boolean {
  if (EVM_ADDRESS_RE.test(s)) return true;
  if (s.length === 0 || s.length > 253) return false;
  if (!s.includes('.') || FORBIDDEN_PATH_CHARS_RE.test(s)) return false;
  const labels = s.split('.');
  if (labels.length < 2) return false;
  return labels.every((label) => DOMAIN_LABEL_RE.test(label));
}

const ensNameSchema = z
  .string()
  .refine(isValidEnsName, 'Must be a 0x EVM address or valid multi-label ENS domain')
  .transform((s) => s.toLowerCase());

function isValidWeb3BioIdentity(s: string): boolean {
  if (s.length === 0 || s.length > 253) return false;
  if (FORBIDDEN_PATH_CHARS_RE.test(s)) return false;
  if (EVM_ADDRESS_RE.test(s) || WEB3BIO_HANDLE_RE.test(s)) return true;
  const commaIdx = s.indexOf(',');
  if (commaIdx !== -1 && s.indexOf(',', commaIdx + 1) === -1) {
    const platform = s.slice(0, commaIdx);
    const handle = s.slice(commaIdx + 1);
    if (!WEB3BIO_PLATFORM_RE.test(platform)) return false;
    return EVM_ADDRESS_RE.test(handle) || WEB3BIO_HANDLE_RE.test(handle);
  }
  return false;
}

const web3BioIdentitySchema = z
  .string()
  .refine(isValidWeb3BioIdentity, 'Must be a valid EVM address, handle/domain, or platform,handle identity');

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function asOptionalString(val: unknown): string | null {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  return null;
}

function asWeiString(val: unknown): string | null {
  if (typeof val === 'string' && val.length > 0) return val;
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  return null;
}

function asOptionalNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim().length > 0) {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function parseJsonStringOrArray(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val.map((item) => String(item));
  }
  if (typeof val === 'string' && val.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(val);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item));
      }
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeGammaMarket(m: Record<string, unknown>) {
  return {
    id: asOptionalString(m.id),
    slug: asOptionalString(m.slug),
    question: asOptionalString(m.question),
    conditionId: asOptionalString(m.conditionId),
    active: typeof m.active === 'boolean' ? m.active : null,
    closed: typeof m.closed === 'boolean' ? m.closed : null,
    endDate: asOptionalString(m.endDate),
    outcomes: parseJsonStringOrArray(m.outcomes),
    outcomePrices: parseJsonStringOrArray(m.outcomePrices),
    clobTokenIds: parseJsonStringOrArray(m.clobTokenIds),
    volume: asOptionalString(m.volume ?? m.volumeNum),
    volume24hr: asOptionalNumber(m.volume24hr),
    liquidity: asOptionalString(m.liquidity ?? m.liquidityNum)
  };
}

const polymarketGammaQuerySchema = z.object({
  limit: strictIntSchema(1, 100).optional(),
  offset: strictIntSchema(0, 100_000).optional(),
  active: strictBooleanSchema.optional(),
  closed: strictBooleanSchema.optional(),
  archived: strictBooleanSchema.optional(),
  slug: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).optional(),
  order: z.enum(['volume', 'volume24hr', 'liquidity', 'startDate', 'endDate', 'createdAt', 'id']).optional(),
  ascending: strictBooleanSchema.optional()
});

function buildGammaUrl(path: '/markets' | '/events', params: z.infer<typeof polymarketGammaQuerySchema>): string {
  const u = new URL(`https://gamma-api.polymarket.com${path}`);
  u.searchParams.set('limit', String(params.limit ?? 20));
  if (params.offset !== undefined) u.searchParams.set('offset', String(params.offset));
  if (params.active !== undefined) u.searchParams.set('active', String(params.active));
  if (params.closed !== undefined) u.searchParams.set('closed', String(params.closed));
  if (params.archived !== undefined) u.searchParams.set('archived', String(params.archived));
  if (params.slug !== undefined) u.searchParams.set('slug', params.slug);
  if (params.order !== undefined) u.searchParams.set('order', params.order);
  if (params.ascending !== undefined) u.searchParams.set('ascending', String(params.ascending));
  return u.toString();
}

const JSON_POST_HEADERS = Object.freeze({
  'Content-Type': 'application/json',
  Accept: 'application/json'
});

const JSON_GET_HEADERS = Object.freeze({
  Accept: 'application/json'
});

function isEvmRpcRateLimitError(errVal: unknown): boolean {
  if (!isPlainObject(errVal)) return false;
  if (errVal.code === -32005 || errVal.code === -32029) return true;
  return typeof errVal.message === 'string' && EVM_RPC_RATE_LIMIT_MSG_RE.test(errVal.message);
}

function throwEvmRpcError(errors: readonly unknown[]): never {
  if (errors.some(isEvmRpcRateLimitError)) {
    throw new VendorError('RATE_LIMITED', 'Public EVM RPC rate limit exceeded');
  }
  throw new VendorError('UPSTREAM_HTTP_ERROR', 'Public EVM RPC returned an error', {
    status: 502
  });
}

function parseEvmRpcAddressBatch(bodyText: string, params?: { chain: string; address: string }) {
  const parsed: unknown = JSON.parse(bodyText);
  if (isPlainObject(parsed) && parsed.error !== undefined) {
    throwEvmRpcError([parsed.error]);
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    !isPlainObject(parsed[0]) ||
    !isPlainObject(parsed[1])
  ) {
    throw new Error('Expected 2-element JSON-RPC batch response array from Public EVM RPC');
  }

  const batchItems: Record<string, unknown>[] = [parsed[0], parsed[1]];
  const itemErrors: unknown[] = [];
  for (const item of batchItems) {
    if (item.error !== undefined) {
      itemErrors.push(item.error);
    }
  }
  if (itemErrors.length > 0) {
    throwEvmRpcError(itemErrors);
  }

  let balanceItem: Record<string, unknown> | null = null;
  let codeItem: Record<string, unknown> | null = null;
  for (const item of batchItems) {
    if (item.id === 1) {
      if (balanceItem !== null) {
        throw new Error('Duplicate JSON-RPC response id 1');
      }
      balanceItem = item;
    } else if (item.id === 2) {
      if (codeItem !== null) {
        throw new Error('Duplicate JSON-RPC response id 2');
      }
      codeItem = item;
    } else {
      throw new Error('Unexpected JSON-RPC response id');
    }
  }
  if (!balanceItem || !codeItem) {
    throw new Error('Missing required JSON-RPC response id');
  }

  const balanceHex = balanceItem.result;
  if (typeof balanceHex !== 'string' || !EVM_RPC_BALANCE_HEX_RE.test(balanceHex)) {
    throw new Error('Invalid eth_getBalance hex result from Public EVM RPC');
  }
  const coinBalanceWei = BigInt(balanceHex).toString(10);

  const codeHex = codeItem.result;
  if (typeof codeHex !== 'string' || (codeHex !== '0x0' && !EVM_RPC_CODE_HEX_RE.test(codeHex))) {
    throw new Error('Invalid eth_getCode hex result from Public EVM RPC');
  }
  const isContract = codeHex !== '0x' && codeHex !== '0x0';

  return {
    chain: params?.chain ?? null,
    hash: params?.address ?? null,
    name: null,
    coinBalanceWei,
    exchangeRateUsd: null,
    isContract,
    isVerified: null,
    hasTokens: null,
    hasTokenTransfers: null,
    ensDomainName: null,
    blockNumberBalanceUpdatedAt: null
  };
}

// =========================================================================
// Registration Entry Point (16 Wave 1B Wrappers)
// =========================================================================

export function registerCryptoMarketWrappers(registry: VendorRegistry): void {
  // 1. hyperliquid-mids
  registry.register({
    slug: 'hyperliquid-mids',
    name: 'Hyperliquid Mid Prices',
    provider: 'Hyperliquid',
    description: 'Live Hyperliquid mid-market prices for all coins or a single symbol (perp or spot index).',
    capability: 'finance-pricing',
    upstreamBaseUrl: 'https://api.hyperliquid.xyz',
    httpMethod: 'POST',
    paramsSchema: z.object({
      coin: hyperliquidCoinSchema.optional()
    }),
    inputSchema: {
      type: 'object',
      properties: {
        coin: { type: 'string', description: 'Optional Hyperliquid coin symbol (e.g. BTC, kPEPE, @107)' }
      }
    },
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: HYPERLIQUID_RATE_LIMIT,
    cacheTtlMs: 5_000,
    buildRequest: () => ({
      url: 'https://api.hyperliquid.xyz/info',
      method: 'POST',
      headers: { ...JSON_POST_HEADERS },
      body: JSON.stringify({ type: 'allMids' })
    }),
    parseResponse: (_res, bodyText, params) => {
      const parsed: unknown = JSON.parse(bodyText);
      if (!isPlainObject(parsed)) {
        throw new Error('Expected JSON object from Hyperliquid allMids');
      }
      if (params?.coin !== undefined) {
        const reqCoin = params.coin;
        const readMid = (key: string): string | null => {
          if (!Object.hasOwn(parsed, key)) return null;
          const v = parsed[key];
          if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) {
            return String(v);
          }
          return null;
        };
        const exact = readMid(reqCoin);
        if (exact !== null) {
          return { coin: reqCoin, found: true, mid: exact };
        }
        const upper = reqCoin.toUpperCase();
        const fallback = readMid(upper);
        if (fallback !== null) {
          return { coin: upper, found: true, mid: fallback };
        }
        return { coin: reqCoin, found: false, mid: null };
      }
      const mids: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) {
          mids[k] = String(v);
        }
      }
      return { count: Object.keys(mids).length, mids };
    }
  });

  // 2. hyperliquid-perp-meta
  registry.register({
    slug: 'hyperliquid-perp-meta',
    name: 'Hyperliquid Perpetuals Meta & Asset Contexts',
    provider: 'Hyperliquid',
    description: 'Hyperliquid perpetual universe metadata, funding rates, open interest, and mark/oracle prices.',
    capability: 'finance-pricing',
    upstreamBaseUrl: 'https://api.hyperliquid.xyz',
    httpMethod: 'POST',
    paramsSchema: z.object({
      coin: hyperliquidCoinSchema.optional()
    }),
    inputSchema: {
      type: 'object',
      properties: {
        coin: { type: 'string', description: 'Optional perpetual symbol filter (e.g. BTC, kPEPE)' }
      }
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: HYPERLIQUID_RATE_LIMIT,
    cacheTtlMs: 10_000,
    buildRequest: () => ({
      url: 'https://api.hyperliquid.xyz/info',
      method: 'POST',
      headers: { ...JSON_POST_HEADERS },
      body: JSON.stringify({ type: 'metaAndAssetCtxs' })
    }),
    parseResponse: (_res, bodyText, params) => {
      const parsed: unknown = JSON.parse(bodyText);
      if (
        !Array.isArray(parsed) ||
        parsed.length < 2 ||
        !isPlainObject(parsed[0]) ||
        !Array.isArray(parsed[0].universe) ||
        !Array.isArray(parsed[1])
      ) {
        throw new Error('Expected [meta, assetCtxs] tuple from Hyperliquid metaAndAssetCtxs');
      }
      const universe = parsed[0].universe;
      const ctxs = parsed[1];
      const assets = [];
      for (let i = 0; i < universe.length; i++) {
        const u = universe[i];
        if (!isPlainObject(u) || typeof u.name !== 'string') continue;
        const ctx = isPlainObject(ctxs[i]) ? ctxs[i] : null;
        assets.push({
          name: u.name,
          szDecimals: asOptionalNumber(u.szDecimals),
          maxLeverage: asOptionalNumber(u.maxLeverage),
          onlyIsolated: Boolean(u.onlyIsolated ?? false),
          isDelisted: Boolean(u.isDelisted ?? false),
          funding: ctx ? asOptionalString(ctx.funding) : null,
          openInterest: ctx ? asOptionalString(ctx.openInterest) : null,
          markPx: ctx ? asOptionalString(ctx.markPx) : null,
          oraclePx: ctx ? asOptionalString(ctx.oraclePx) : null,
          midPx: ctx ? asOptionalString(ctx.midPx) : null,
          prevDayPx: ctx ? asOptionalString(ctx.prevDayPx) : null,
          dayNtlVlm: ctx ? asOptionalString(ctx.dayNtlVlm) : null,
          premium: ctx ? asOptionalString(ctx.premium) : null
        });
      }

      if (params?.coin !== undefined) {
        const reqCoin = params.coin;
        const exact = assets.find((a) => a.name === reqCoin);
        if (exact) return { coin: exact.name, found: true, asset: exact };
        const lower = reqCoin.toLowerCase();
        const ci = assets.find((a) => a.name.toLowerCase() === lower);
        if (ci) return { coin: ci.name, found: true, asset: ci };
        return { coin: reqCoin, found: false, asset: null };
      }

      return { count: assets.length, assets };
    }
  });

  // 3. hyperliquid-candles
  const hyperliquidCandlesSchema = z
    .object({
      coin: hyperliquidCoinSchema,
      interval: z.enum(['1m', '5m', '15m', '1h', '4h', '1d']),
      startTime: strictIntSchema(1, Number.MAX_SAFE_INTEGER),
      endTime: strictIntSchema(1, Number.MAX_SAFE_INTEGER)
    })
    .superRefine((data, ctx) => {
      if (data.endTime <= data.startTime) {
        ctx.addIssue({
          code: 'custom',
          path: ['endTime'],
          message: 'endTime must be strictly greater than startTime'
        });
        return;
      }
      const intervalMs = HYPERLIQUID_INTERVAL_MS[data.interval];
      if ((data.endTime - data.startTime) / intervalMs > 5_000) {
        ctx.addIssue({
          code: 'custom',
          path: ['endTime'],
          message: 'Requested candle window exceeds Hyperliquid 5,000-candle maximum'
        });
      }
    });

  registry.register({
    slug: 'hyperliquid-candles',
    name: 'Hyperliquid OHLCV Candles',
    provider: 'Hyperliquid',
    description: 'Historical OHLCV candlestick snapshot from Hyperliquid (up to 5,000 candles per request).',
    capability: 'finance-pricing',
    upstreamBaseUrl: 'https://api.hyperliquid.xyz',
    httpMethod: 'POST',
    paramsSchema: hyperliquidCandlesSchema,
    inputSchema: {
      type: 'object',
      properties: {
        coin: { type: 'string', description: 'Hyperliquid coin symbol (e.g. BTC, kPEPE, @107)' },
        interval: { type: 'string', enum: ['1m', '5m', '15m', '1h', '4h', '1d'] },
        startTime: { type: 'integer', description: 'Start epoch timestamp in milliseconds' },
        endTime: { type: 'integer', description: 'End epoch timestamp in milliseconds (<= 5000 candles after startTime)' }
      },
      required: ['coin', 'interval', 'startTime', 'endTime']
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: HYPERLIQUID_RATE_LIMIT,
    cacheTtlMs: 15_000,
    buildRequest: ({ coin, interval, startTime, endTime }) => ({
      url: 'https://api.hyperliquid.xyz/info',
      method: 'POST',
      headers: { ...JSON_POST_HEADERS },
      body: JSON.stringify({
        type: 'candleSnapshot',
        req: { coin, interval, startTime, endTime }
      })
    }),
    parseResponse: (_res, bodyText, params) => {
      const parsed: unknown = JSON.parse(bodyText);
      if (!Array.isArray(parsed)) {
        throw new Error('Expected candle array from Hyperliquid candleSnapshot');
      }
      const candles = parsed
        .filter(isPlainObject)
        .slice(0, 5_000)
        .map((c) => ({
          openTime: asOptionalNumber(c.t),
          closeTime: asOptionalNumber(c.T),
          symbol: asOptionalString(c.s) ?? params?.coin ?? null,
          interval: asOptionalString(c.i) ?? params?.interval ?? null,
          open: asOptionalString(c.o),
          high: asOptionalString(c.h),
          low: asOptionalString(c.l),
          close: asOptionalString(c.c),
          volume: asOptionalString(c.v),
          trades: asOptionalNumber(c.n)
        }));
      return {
        coin: params?.coin ?? null,
        interval: params?.interval ?? null,
        count: candles.length,
        candles
      };
    }
  });

  // 4. polymarket-markets
  registry.register({
    slug: 'polymarket-markets',
    name: 'Polymarket Markets',
    provider: 'Polymarket',
    description: 'Search and filter Polymarket prediction markets via Gamma API with normalized outcomes and prices.',
    capability: 'prediction-markets',
    upstreamBaseUrl: 'https://gamma-api.polymarket.com',
    httpMethod: 'GET',
    paramsSchema: polymarketGammaQuerySchema,
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        offset: { type: 'integer', minimum: 0 },
        active: { type: 'boolean' },
        closed: { type: 'boolean' },
        archived: { type: 'boolean' },
        slug: { type: 'string' },
        order: { type: 'string', enum: ['volume', 'volume24hr', 'liquidity', 'startDate', 'endDate', 'createdAt', 'id'] },
        ascending: { type: 'boolean' }
      }
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: POLYMARKET_GAMMA_RATE_LIMIT,
    cacheTtlMs: 30_000,
    buildRequest: (params) => ({
      url: buildGammaUrl('/markets', params),
      method: 'GET',
      headers: { ...JSON_GET_HEADERS }
    }),
    parseResponse: (_res, bodyText, params) => {
      const parsed: unknown = JSON.parse(bodyText);
      if (!Array.isArray(parsed)) {
        throw new Error('Expected array from Polymarket Gamma /markets');
      }
      const cap = Math.min(params?.limit ?? 20, 100);
      const markets = parsed.filter(isPlainObject).slice(0, cap).map(normalizeGammaMarket);
      return { count: markets.length, markets };
    }
  });

  // 5. polymarket-events
  registry.register({
    slug: 'polymarket-events',
    name: 'Polymarket Events',
    provider: 'Polymarket',
    description: 'List Polymarket prediction events and their nested markets via Gamma API.',
    capability: 'prediction-markets',
    upstreamBaseUrl: 'https://gamma-api.polymarket.com',
    httpMethod: 'GET',
    paramsSchema: polymarketGammaQuerySchema,
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        offset: { type: 'integer', minimum: 0 },
        active: { type: 'boolean' },
        closed: { type: 'boolean' },
        archived: { type: 'boolean' },
        slug: { type: 'string' },
        order: { type: 'string', enum: ['volume', 'volume24hr', 'liquidity', 'startDate', 'endDate', 'createdAt', 'id'] },
        ascending: { type: 'boolean' }
      }
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: POLYMARKET_GAMMA_RATE_LIMIT,
    cacheTtlMs: 30_000,
    buildRequest: (params) => ({
      url: buildGammaUrl('/events', params),
      method: 'GET',
      headers: { ...JSON_GET_HEADERS }
    }),
    parseResponse: (_res, bodyText, params) => {
      const parsed: unknown = JSON.parse(bodyText);
      if (!Array.isArray(parsed)) {
        throw new Error('Expected array from Polymarket Gamma /events');
      }
      const cap = Math.min(params?.limit ?? 20, 100);
      const events = parsed
        .filter(isPlainObject)
        .slice(0, cap)
        .map((e) => {
          const nested = Array.isArray(e.markets) ? e.markets.filter(isPlainObject) : [];
          return {
            id: asOptionalString(e.id),
            slug: asOptionalString(e.slug),
            title: asOptionalString(e.title),
            active: typeof e.active === 'boolean' ? e.active : null,
            closed: typeof e.closed === 'boolean' ? e.closed : null,
            startDate: asOptionalString(e.startDate),
            endDate: asOptionalString(e.endDate),
            volume: asOptionalNumber(e.volume),
            volume24hr: asOptionalNumber(e.volume24hr),
            liquidity: asOptionalNumber(e.liquidity),
            marketCount: nested.length,
            markets: nested.slice(0, 50).map(normalizeGammaMarket)
          };
        });
      return { count: events.length, events };
    }
  });

  // 6. polymarket-orderbook
  registry.register({
    slug: 'polymarket-orderbook',
    name: 'Polymarket CLOB Orderbook',
    provider: 'Polymarket',
    description: 'Live orderbook best bid/ask, spread, midpoint, and top-5 depth for a Polymarket CLOB token_id.',
    capability: 'prediction-markets',
    upstreamBaseUrl: 'https://clob.polymarket.com',
    httpMethod: 'GET',
    paramsSchema: z.object({
      token_id: z.string().regex(/^\d{1,78}$/, 'token_id must be a 1-78 digit decimal string')
    }),
    inputSchema: {
      type: 'object',
      properties: {
        token_id: { type: 'string', description: 'Polymarket CLOB uint256 token ID as a decimal string' }
      },
      required: ['token_id']
    },
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: POLYMARKET_CLOB_RATE_LIMIT,
    cacheTtlMs: 5_000,
    buildRequest: ({ token_id }) => {
      const u = new URL('https://clob.polymarket.com/book');
      u.searchParams.set('token_id', token_id);
      return {
        url: u.toString(),
        method: 'GET',
        headers: { ...JSON_GET_HEADERS }
      };
    },
    parseResponse: (_res, bodyText, params) => {
      const parsed: unknown = JSON.parse(bodyText);
      if (!isPlainObject(parsed)) {
        throw new Error('Expected JSON object from Polymarket CLOB /book');
      }
      const parseLevels = (raw: unknown) => {
        if (!Array.isArray(raw)) return [];
        const out: { price: string; size: string; priceNum: number }[] = [];
        for (const item of raw) {
          if (!isPlainObject(item)) continue;
          const priceStr = asOptionalString(item.price);
          const sizeStr = asOptionalString(item.size);
          if (priceStr === null || sizeStr === null) continue;
          const priceNum = Number(priceStr);
          const sizeNum = Number(sizeStr);
          if (!Number.isFinite(priceNum) || !Number.isFinite(sizeNum)) continue;
          out.push({ price: priceStr, size: sizeStr, priceNum });
        }
        return out;
      };

      const bids = parseLevels(parsed.bids).sort((a, b) => b.priceNum - a.priceNum);
      const asks = parseLevels(parsed.asks).sort((a, b) => a.priceNum - b.priceNum);

      const bestBid = bids.length > 0 ? bids[0].priceNum : null;
      const bestAsk = asks.length > 0 ? asks[0].priceNum : null;
      const spread =
        bestBid !== null && bestAsk !== null ? Number((bestAsk - bestBid).toFixed(8)) : null;
      const midpoint =
        bestBid !== null && bestAsk !== null ? Number(((bestBid + bestAsk) / 2).toFixed(8)) : null;

      return {
        market: asOptionalString(parsed.market),
        assetId: asOptionalString(parsed.asset_id) ?? params?.token_id ?? null,
        timestamp: asOptionalString(parsed.timestamp),
        tickSize: asOptionalString(parsed.tick_size),
        minOrderSize: asOptionalString(parsed.min_order_size),
        bidLevels: bids.length,
        askLevels: asks.length,
        bestBid,
        bestAsk,
        spread,
        midpoint,
        topBids: bids.slice(0, 5).map(({ price, size }) => ({ price, size })),
        topAsks: asks.slice(0, 5).map(({ price, size }) => ({ price, size }))
      };
    }
  });

  // 7. mempool-fees
  registry.register({
    slug: 'mempool-fees',
    name: 'Mempool.space Recommended Bitcoin Fees',
    provider: 'Mempool.space',
    description: 'Recommended Bitcoin on-chain fee rates (sat/vB) from mempool.space.',
    capability: 'onchain-data',
    upstreamBaseUrl: 'https://mempool.space',
    httpMethod: 'GET',
    paramsSchema: z.object({}),
    inputSchema: {
      type: 'object',
      properties: {}
    },
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: MEMPOOL_RATE_LIMIT,
    cacheTtlMs: 15_000,
    buildRequest: () => ({
      url: 'https://mempool.space/api/v1/fees/recommended',
      method: 'GET',
      headers: { ...JSON_GET_HEADERS }
    }),
    parseResponse: (_res, bodyText) => {
      const parsed: unknown = JSON.parse(bodyText);
      if (!isPlainObject(parsed)) {
        throw new Error('Expected JSON object from mempool.space fees');
      }
      return {
        fastestFee: asOptionalNumber(parsed.fastestFee),
        halfHourFee: asOptionalNumber(parsed.halfHourFee),
        hourFee: asOptionalNumber(parsed.hourFee),
        economyFee: asOptionalNumber(parsed.economyFee),
        minimumFee: asOptionalNumber(parsed.minimumFee),
        unit: 'sat/vB'
      };
    }
  });

  // 8. mempool-tx
  registry.register({
    slug: 'mempool-tx',
    name: 'Mempool.space Bitcoin Transaction Summary',
    provider: 'Mempool.space',
    description: 'Compact Bitcoin transaction summary (fee, weight, counts, total output sats, confirmation status).',
    capability: 'onchain-data',
    upstreamBaseUrl: 'https://mempool.space',
    httpMethod: 'GET',
    paramsSchema: z.object({
      txid: btcTxidSchema
    }),
    inputSchema: {
      type: 'object',
      properties: {
        txid: { type: 'string', description: '64-character hex Bitcoin transaction ID' }
      },
      required: ['txid']
    },
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: MEMPOOL_RATE_LIMIT,
    cacheTtlMs: 30_000,
    buildRequest: ({ txid }) => ({
      url: `https://mempool.space/api/tx/${txid}`,
      method: 'GET',
      headers: { ...JSON_GET_HEADERS }
    }),
    parseResponse: (_res, bodyText) => {
      const parsed: unknown = JSON.parse(bodyText);
      if (!isPlainObject(parsed) || typeof parsed.txid !== 'string') {
        throw new Error('Expected transaction object from mempool.space');
      }
      const vin = Array.isArray(parsed.vin) ? parsed.vin : [];
      const vout = Array.isArray(parsed.vout) ? parsed.vout : [];
      let totalOutputSats = 0;
      for (const out of vout) {
        if (isPlainObject(out) && typeof out.value === 'number' && Number.isFinite(out.value)) {
          totalOutputSats += out.value;
        }
      }
      const statusObj = isPlainObject(parsed.status) ? parsed.status : null;
      return {
        txid: parsed.txid,
        version: asOptionalNumber(parsed.version),
        locktime: asOptionalNumber(parsed.locktime),
        size: asOptionalNumber(parsed.size),
        weight: asOptionalNumber(parsed.weight),
        fee: asOptionalNumber(parsed.fee),
        inputCount: vin.length,
        outputCount: vout.length,
        totalOutputSats,
        status: {
          confirmed: Boolean(statusObj?.confirmed ?? false),
          blockHeight: statusObj ? asOptionalNumber(statusObj.block_height) : null,
          blockHash: statusObj ? asOptionalString(statusObj.block_hash) : null,
          blockTime: statusObj ? asOptionalNumber(statusObj.block_time) : null
        }
      };
    }
  });

  // 9. mempool-address
  registry.register({
    slug: 'mempool-address',
    name: 'Mempool.space Bitcoin Address Balance',
    provider: 'Mempool.space',
    description: 'Confirmed and mempool balance statistics for a Bitcoin address from mempool.space.',
    capability: 'onchain-data',
    upstreamBaseUrl: 'https://mempool.space',
    httpMethod: 'GET',
    paramsSchema: z.object({
      address: btcAddressSchema
    }),
    inputSchema: {
      type: 'object',
      properties: {
        address: { type: 'string', description: 'Bitcoin Base58Check or single-case Bech32/Bech32m address' }
      },
      required: ['address']
    },
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: MEMPOOL_RATE_LIMIT,
    cacheTtlMs: 15_000,
    buildRequest: ({ address }) => ({
      url: `https://mempool.space/api/address/${encodeURIComponent(address)}`,
      method: 'GET',
      headers: { ...JSON_GET_HEADERS }
    }),
    parseResponse: (_res, bodyText) => {
      const parsed: unknown = JSON.parse(bodyText);
      if (!isPlainObject(parsed) || typeof parsed.address !== 'string') {
        throw new Error('Expected address object from mempool.space');
      }
      const chain = isPlainObject(parsed.chain_stats) ? parsed.chain_stats : {};
      const mempool = isPlainObject(parsed.mempool_stats) ? parsed.mempool_stats : {};
      const chainFunded = asOptionalNumber(chain.funded_txo_sum) ?? 0;
      const chainSpent = asOptionalNumber(chain.spent_txo_sum) ?? 0;
      const mempoolFunded = asOptionalNumber(mempool.funded_txo_sum) ?? 0;
      const mempoolSpent = asOptionalNumber(mempool.spent_txo_sum) ?? 0;
      const confirmedBalanceSats = chainFunded - chainSpent;
      const mempoolDeltaSats = mempoolFunded - mempoolSpent;
      return {
        address: parsed.address,
        confirmedBalanceSats,
        mempoolDeltaSats,
        totalBalanceSats: confirmedBalanceSats + mempoolDeltaSats,
        chainStats: {
          fundedTxoCount: asOptionalNumber(chain.funded_txo_count) ?? 0,
          fundedTxoSum: chainFunded,
          spentTxoCount: asOptionalNumber(chain.spent_txo_count) ?? 0,
          spentTxoSum: chainSpent,
          txCount: asOptionalNumber(chain.tx_count) ?? 0
        },
        mempoolStats: {
          fundedTxoCount: asOptionalNumber(mempool.funded_txo_count) ?? 0,
          fundedTxoSum: mempoolFunded,
          spentTxoCount: asOptionalNumber(mempool.spent_txo_count) ?? 0,
          spentTxoSum: mempoolSpent,
          txCount: asOptionalNumber(mempool.tx_count) ?? 0
        }
      };
    }
  });

  // 10. evm-rpc-address
  registry.register({
    slug: 'evm-rpc-address',
    name: 'Public EVM RPC Address Lookup',
    provider: 'Public EVM RPC',
    description: 'Multi-chain EVM address balance and contract detection via public JSON-RPC (ethereum, base, optimism, arbitrum, polygon).',
    capability: 'onchain-data',
    upstreamBaseUrl: 'https://ethereum-rpc.publicnode.com',
    allowedBaseUrls: EVM_RPC_ALLOWED_BASE_URLS,
    httpMethod: 'POST',
    maxRedirects: 0,
    allowCrossOriginRedirects: false,
    paramsSchema: z.object({
      chain: blockscoutChainSchema,
      address: evmAddressSchema
    }),
    inputSchema: {
      type: 'object',
      properties: {
        chain: { type: 'string', enum: ['ethereum', 'base', 'optimism', 'arbitrum', 'polygon'] },
        address: { type: 'string', description: '0x-prefixed 40-hex EVM address' }
      },
      required: ['chain', 'address']
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: EVM_RPC_RATE_LIMIT,
    cacheTtlMs: 15_000,
    buildRequest: ({ chain, address }) => {
      const rpcUrl = EVM_RPC_CHAIN_URLS.get(chain);
      if (!rpcUrl) {
        throw new VendorError('VALIDATION_ERROR', `Unsupported EVM RPC chain "${chain}"`);
      }
      return {
        url: rpcUrl,
        method: 'POST',
        headers: { ...JSON_POST_HEADERS },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [address, 'latest'] },
          { jsonrpc: '2.0', id: 2, method: 'eth_getCode', params: [address, 'latest'] }
        ])
      };
    },
    parseResponse: (_res, bodyText, params) => parseEvmRpcAddressBatch(bodyText, params)
  });

  // 11. blockscout-address
  registry.register({
    slug: 'blockscout-address',
    name: 'Blockscout V2 EVM Address Lookup',
    provider: 'Blockscout',
    description: 'Multi-chain EVM address balance and contract metadata via Blockscout V2 (ethereum, base, optimism, arbitrum, polygon).',
    capability: 'onchain-data',
    upstreamBaseUrl: 'https://eth.blockscout.com',
    allowedBaseUrls: BLOCKSCOUT_ALLOWED_BASE_URLS,
    httpMethod: 'GET',
    paramsSchema: z.object({
      chain: blockscoutChainSchema,
      address: evmAddressSchema
    }),
    inputSchema: {
      type: 'object',
      properties: {
        chain: { type: 'string', enum: ['ethereum', 'base', 'optimism', 'arbitrum', 'polygon'] },
        address: { type: 'string', description: '0x-prefixed 40-hex EVM address' }
      },
      required: ['chain', 'address']
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: BLOCKSCOUT_RATE_LIMIT,
    cacheTtlMs: 15_000,
    buildRequest: ({ chain, address }) => {
      const baseUrl = BLOCKSCOUT_CHAIN_BASE_URLS.get(chain);
      if (!baseUrl) {
        throw new VendorError('VALIDATION_ERROR', `Unsupported Blockscout chain "${chain}"`);
      }
      return {
        url: `${baseUrl}/api/v2/addresses/${address}`,
        method: 'GET',
        headers: { ...JSON_GET_HEADERS }
      };
    },
    parseResponse: (_res, bodyText, params) => {
      const parsed: unknown = JSON.parse(bodyText);
      if (!isPlainObject(parsed)) {
        throw new Error('Expected JSON object from Blockscout V2 address endpoint');
      }
      return {
        chain: params?.chain ?? null,
        hash: asOptionalString(parsed.hash) ?? params?.address ?? null,
        name: asOptionalString(parsed.name),
        coinBalanceWei: asWeiString(parsed.coin_balance),
        exchangeRateUsd: asOptionalString(parsed.exchange_rate),
        isContract: Boolean(parsed.is_contract ?? false),
        isVerified: Boolean(parsed.is_verified ?? false),
        hasTokens: Boolean(parsed.has_tokens ?? false),
        hasTokenTransfers: Boolean(parsed.has_token_transfers ?? false),
        ensDomainName: asOptionalString(parsed.ens_domain_name),
        blockNumberBalanceUpdatedAt: asOptionalNumber(parsed.block_number_balance_updated_at)
      };
    }
  });

  // 11. blockscout-tx
  registry.register({
    slug: 'blockscout-tx',
    name: 'Blockscout V2 EVM Transaction Lookup',
    provider: 'Blockscout',
    description: 'Multi-chain EVM transaction details via Blockscout V2 (ethereum, base, optimism, arbitrum, polygon).',
    capability: 'onchain-data',
    upstreamBaseUrl: 'https://eth.blockscout.com',
    allowedBaseUrls: BLOCKSCOUT_ALLOWED_BASE_URLS,
    httpMethod: 'GET',
    paramsSchema: z.object({
      chain: blockscoutChainSchema,
      txHash: evmTxHashSchema
    }),
    inputSchema: {
      type: 'object',
      properties: {
        chain: { type: 'string', enum: ['ethereum', 'base', 'optimism', 'arbitrum', 'polygon'] },
        txHash: { type: 'string', description: '0x-prefixed 64-hex EVM transaction hash' }
      },
      required: ['chain', 'txHash']
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: BLOCKSCOUT_RATE_LIMIT,
    cacheTtlMs: 30_000,
    buildRequest: ({ chain, txHash }) => {
      const baseUrl = BLOCKSCOUT_CHAIN_BASE_URLS.get(chain);
      if (!baseUrl) {
        throw new VendorError('VALIDATION_ERROR', `Unsupported Blockscout chain "${chain}"`);
      }
      return {
        url: `${baseUrl}/api/v2/transactions/${txHash}`,
        method: 'GET',
        headers: { ...JSON_GET_HEADERS }
      };
    },
    parseResponse: (_res, bodyText, params) => {
      const parsed: unknown = JSON.parse(bodyText);
      if (!isPlainObject(parsed)) {
        throw new Error('Expected JSON object from Blockscout V2 transaction endpoint');
      }
      const fromObj = isPlainObject(parsed.from) ? parsed.from : null;
      const toObj = isPlainObject(parsed.to) ? parsed.to : null;
      const createdContractObj = isPlainObject(parsed.created_contract) ? parsed.created_contract : null;
      const feeObj = isPlainObject(parsed.fee) ? parsed.fee : null;
      return {
        chain: params?.chain ?? null,
        hash: asOptionalString(parsed.hash) ?? params?.txHash ?? null,
        status: asOptionalString(parsed.status),
        result: asOptionalString(parsed.result),
        method: asOptionalString(parsed.method),
        blockNumber: asOptionalNumber(parsed.block_number ?? parsed.block),
        timestamp: asOptionalString(parsed.timestamp),
        from: fromObj ? asOptionalString(fromObj.hash) : asOptionalString(parsed.from),
        to: toObj ? asOptionalString(toObj.hash) : asOptionalString(parsed.to),
        createdContract: createdContractObj ? asOptionalString(createdContractObj.hash) : null,
        valueWei: asWeiString(parsed.value),
        feeWei: feeObj ? asWeiString(feeObj.value) : asWeiString(parsed.fee),
        gasUsed: asOptionalString(parsed.gas_used),
        gasLimit: asOptionalString(parsed.gas_limit),
        gasPriceWei: asWeiString(parsed.gas_price),
        nonce: asOptionalNumber(parsed.nonce),
        confirmations: asOptionalNumber(parsed.confirmations)
      };
    }
  });

  // 12. honeypot-token-check
  const HONEYPOT_SCOPE_NOTE =
    'Honeypot.is evaluates swap mechanics and buy/sell taxes only; it does not verify whether a token contract is canonical, migrated, or deprecated.';
  registry.register({
    slug: 'honeypot-token-check',
    name: 'Honeypot.is Token Security Check',
    provider: 'Honeypot.is',
    description:
      'Check an EVM token contract for honeypot risk, buy/sell taxes, and simulation flags via Honeypot.is v2. Evaluates swap mechanics and taxes only; does not verify whether a token contract is canonical, migrated, or deprecated.',
    capability: 'token-security',
    upstreamBaseUrl: 'https://api.honeypot.is',
    httpMethod: 'GET',
    paramsSchema: z.object({
      address: evmAddressSchema,
      chainId: strictIntSchema(1, Number.MAX_SAFE_INTEGER).optional(),
      pair: evmAddressSchema.optional()
    }),
    inputSchema: {
      type: 'object',
      properties: {
        address: { type: 'string', description: '0x-prefixed 40-hex token contract address' },
        chainId: { type: 'integer', description: 'Optional numeric EVM chain ID (sent as chainID)' },
        pair: { type: 'string', description: 'Optional 0x-prefixed liquidity pair address' }
      },
      required: ['address']
    },
    priceUsd: 0.02,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: HONEYPOT_RATE_LIMIT,
    cacheTtlMs: 60_000,
    buildRequest: ({ address, chainId, pair }) => {
      const u = new URL('https://api.honeypot.is/v2/IsHoneypot');
      u.searchParams.set('address', address);
      if (chainId !== undefined) u.searchParams.set('chainID', String(chainId));
      if (pair !== undefined) u.searchParams.set('pair', pair);
      return {
        url: u.toString(),
        method: 'GET',
        headers: { ...JSON_GET_HEADERS }
      };
    },
    parseResponse: (_res, bodyText, params) => {
      const parsed: unknown = JSON.parse(bodyText);
      if (!isPlainObject(parsed)) {
        throw new Error('Expected JSON object from Honeypot.is');
      }
      const token = isPlainObject(parsed.token) ? parsed.token : null;
      const summary = isPlainObject(parsed.summary) ? parsed.summary : null;
      const honeypotResult = isPlainObject(parsed.honeypotResult) ? parsed.honeypotResult : null;
      const simulationResult = isPlainObject(parsed.simulationResult) ? parsed.simulationResult : null;
      const contractCode = isPlainObject(parsed.contractCode) ? parsed.contractCode : null;
      const flags = Array.isArray(summary?.flags)
        ? summary.flags
            .slice(0, 20)
            .map((f) =>
              isPlainObject(f)
                ? asOptionalString(f.flag) ?? asOptionalString(f.description)
                : asOptionalString(f)
            )
            .filter((x): x is string => x !== null && x.length > 0)
        : [];
      return {
        address: (token ? asOptionalString(token.address) : null) ?? params?.address ?? null,
        chainId: asOptionalNumber(parsed.chainId ?? parsed.chainID) ?? params?.chainId ?? null,
        token: token
          ? {
              name: asOptionalString(token.name),
              symbol: asOptionalString(token.symbol),
              decimals: asOptionalNumber(token.decimals),
              totalHolders: asOptionalNumber(token.totalHolders)
            }
          : null,
        simulationSuccess: typeof parsed.simulationSuccess === 'boolean' ? parsed.simulationSuccess : null,
        simulationError: asOptionalString(parsed.simulationError),
        isHoneypot: typeof honeypotResult?.isHoneypot === 'boolean' ? honeypotResult.isHoneypot : null,
        honeypotReason: asOptionalString(honeypotResult?.honeypotReason),
        risk: asOptionalString(summary?.risk),
        riskLevel: asOptionalNumber(summary?.riskLevel),
        flags,
        taxes: simulationResult
          ? {
              buyTax: asOptionalNumber(simulationResult.buyTax),
              sellTax: asOptionalNumber(simulationResult.sellTax),
              transferTax: asOptionalNumber(simulationResult.transferTax)
            }
          : null,
        openSource: typeof contractCode?.openSource === 'boolean' ? contractCode.openSource : null,
        isProxy: typeof contractCode?.isProxy === 'boolean' ? contractCode.isProxy : null,
        scopeNote: HONEYPOT_SCOPE_NOTE
      };
    }
  });

  // 13. web3bio-profile
  registry.register({
    slug: 'web3bio-profile',
    name: 'Web3.bio Identity Profile Lookup',
    provider: 'Web3.bio',
    description: 'Resolve cross-platform Web3 identity profiles (ENS, Farcaster, Lens, Basenames, 0x) via Web3.bio.',
    capability: 'domain-intel',
    upstreamBaseUrl: 'https://api.web3.bio',
    httpMethod: 'GET',
    paramsSchema: z.object({
      identity: web3BioIdentitySchema
    }),
    inputSchema: {
      type: 'object',
      properties: {
        identity: {
          type: 'string',
          description: 'EVM address, handle/domain (e.g. vitalik.eth), or platform,handle (e.g. farcaster,dwr.eth)'
        }
      },
      required: ['identity']
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: WEB3BIO_RATE_LIMIT,
    cacheTtlMs: 60_000,
    buildRequest: ({ identity }) => ({
      url: `https://api.web3.bio/profile/${encodeURIComponent(identity)}`,
      method: 'GET',
      headers: { ...JSON_GET_HEADERS }
    }),
    parseResponse: (_res, bodyText, params) => {
      const parsed: unknown = JSON.parse(bodyText);
      if (!Array.isArray(parsed)) {
        throw new Error('Expected JSON array from Web3.bio profile API');
      }
      const profiles = parsed
        .filter(isPlainObject)
        .slice(0, 50)
        .map((p) => {
          const links: Record<string, string | null> = {};
          if (isPlainObject(p.links)) {
            for (const [k, v] of Object.entries(p.links).slice(0, 20)) {
              links[k] = isPlainObject(v)
                ? asOptionalString(v.link) ?? asOptionalString(v.handle)
                : asOptionalString(v);
            }
          }
          return {
            address: asOptionalString(p.address),
            identity: asOptionalString(p.identity),
            platform: asOptionalString(p.platform),
            displayName: asOptionalString(p.displayName),
            avatar: asOptionalString(p.avatar),
            description: asOptionalString(p.description),
            location: asOptionalString(p.location),
            email: asOptionalString(p.email),
            links
          };
        });
      return {
        identity: params?.identity ?? null,
        count: profiles.length,
        profiles
      };
    }
  });

  // 14. ensdata-resolve
  registry.register({
    slug: 'ensdata-resolve',
    name: 'ENSData Name & Address Resolution',
    provider: 'ENSData',
    description: 'Forward and reverse ENS resolution plus profile records via ENSData.',
    capability: 'domain-intel',
    upstreamBaseUrl: 'https://ensdata.net',
    httpMethod: 'GET',
    paramsSchema: z.object({
      name: ensNameSchema
    }),
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'ENS domain (e.g. vitalik.eth) or 0x EVM address' }
      },
      required: ['name']
    },
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: ENSDATA_RATE_LIMIT,
    cacheTtlMs: 60_000,
    buildRequest: ({ name }) => ({
      url: `https://ensdata.net/${encodeURIComponent(name)}`,
      method: 'GET',
      headers: { ...JSON_GET_HEADERS }
    }),
    parseResponse: (_res, bodyText, params) => {
      const parsed: unknown = JSON.parse(bodyText);
      if (!isPlainObject(parsed)) {
        throw new Error('Expected JSON object from ENSData');
      }
      if (parsed.error === true || Boolean(parsed.error)) {
        throw new VendorError('UPSTREAM_HTTP_ERROR', 'ENSData reported lookup error', {
          status: 404
        });
      }
      const records = isPlainObject(parsed.records) ? parsed.records : null;
      return {
        query: params?.name ?? null,
        ens: asOptionalString(parsed.ens ?? parsed.ens_primary),
        address: asOptionalString(parsed.address),
        avatar: asOptionalString(parsed.avatar ?? parsed.avatar_url),
        avatarSmall: asOptionalString(parsed.avatar_small),
        contentHash: asOptionalString(parsed.contentHash ?? parsed.contenthash),
        resolverAddress: asOptionalString(parsed.resolverAddress),
        twitter: asOptionalString(parsed.twitter ?? records?.['com.twitter']),
        github: asOptionalString(parsed.github ?? records?.['com.github']),
        url: asOptionalString(parsed.url ?? records?.url),
        description: asOptionalString(parsed.description ?? records?.description)
      };
    }
  });

  // 15. lifi-quote
  registry.register({
    slug: 'lifi-quote',
    name: 'LI.FI Cross-Chain Swap & Bridge Quote',
    provider: 'LI.FI',
    description: 'Live cross-chain swap/bridge route quote with string-preserved uint256 token amounts via LI.FI.',
    capability: 'onchain-data',
    upstreamBaseUrl: 'https://li.quest',
    httpMethod: 'GET',
    paramsSchema: z.object({
      fromChain: lifiChainSchema,
      toChain: lifiChainSchema,
      fromToken: lifiTokenSchema,
      toToken: lifiTokenSchema,
      fromAmount: z
        .string()
        .regex(/^[1-9]\d{0,77}$/, 'fromAmount must be a positive base-10 integer string without leading zeros'),
      fromAddress: evmAddressSchema,
      toAddress: evmAddressSchema.optional(),
      slippage: lifiSlippageSchema.optional()
    }),
    inputSchema: {
      type: 'object',
      properties: {
        fromChain: { type: 'string', description: 'Source chain ID or key (e.g. "1" or "ETH")' },
        toChain: { type: 'string', description: 'Destination chain ID or key (e.g. "8453" or "BAS")' },
        fromToken: { type: 'string', description: 'Source token EVM address or symbol' },
        toToken: { type: 'string', description: 'Destination token EVM address or symbol' },
        fromAmount: { type: 'string', description: 'Input amount in base units as a positive integer string' },
        fromAddress: { type: 'string', description: 'Sender 0x EVM address' },
        toAddress: { type: 'string', description: 'Optional recipient 0x EVM address' },
        slippage: { type: 'number', description: 'Optional max slippage in (0, 0.5]' }
      },
      required: ['fromChain', 'toChain', 'fromToken', 'toToken', 'fromAmount', 'fromAddress']
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: LIFI_RATE_LIMIT,
    cacheTtlMs: 0,
    buildRequest: (params) => {
      const u = new URL('https://li.quest/v1/quote');
      u.searchParams.set('fromChain', params.fromChain);
      u.searchParams.set('toChain', params.toChain);
      u.searchParams.set('fromToken', params.fromToken);
      u.searchParams.set('toToken', params.toToken);
      u.searchParams.set('fromAmount', params.fromAmount);
      u.searchParams.set('fromAddress', params.fromAddress);
      if (params.toAddress !== undefined) u.searchParams.set('toAddress', params.toAddress);
      if (params.slippage !== undefined) u.searchParams.set('slippage', String(params.slippage));
      return {
        url: u.toString(),
        method: 'GET',
        headers: { ...JSON_GET_HEADERS }
      };
    },
    parseResponse: (_res, bodyText) => {
      const parsed: unknown = JSON.parse(bodyText);
      if (!isPlainObject(parsed)) {
        throw new Error('Expected JSON object from LI.FI /v1/quote');
      }
      const action = isPlainObject(parsed.action) ? parsed.action : null;
      const estimate = isPlainObject(parsed.estimate) ? parsed.estimate : null;
      const fromToken = action && isPlainObject(action.fromToken) ? action.fromToken : null;
      const toToken = action && isPlainObject(action.toToken) ? action.toToken : null;

      const gasCosts = Array.isArray(estimate?.gasCosts)
        ? estimate.gasCosts
            .filter(isPlainObject)
            .slice(0, 10)
            .map((g) => ({
              type: asOptionalString(g.type),
              amount: asWeiString(g.amount),
              amountUsd: asOptionalString(g.amountUSD),
              tokenSymbol: isPlainObject(g.token) ? asOptionalString(g.token.symbol) : null
            }))
        : [];

      const feeCosts = Array.isArray(estimate?.feeCosts)
        ? estimate.feeCosts
            .filter(isPlainObject)
            .slice(0, 10)
            .map((f) => ({
              name: asOptionalString(f.name),
              percentage: asOptionalString(f.percentage),
              amount: asWeiString(f.amount),
              amountUsd: asOptionalString(f.amountUSD),
              tokenSymbol: isPlainObject(f.token) ? asOptionalString(f.token.symbol) : null
            }))
        : [];

      return {
        id: asOptionalString(parsed.id),
        type: asOptionalString(parsed.type),
        tool: asOptionalString(parsed.tool),
        fromChainId: asOptionalNumber(action?.fromChainId),
        toChainId: asOptionalNumber(action?.toChainId),
        fromToken: fromToken
          ? {
              address: asOptionalString(fromToken.address),
              symbol: asOptionalString(fromToken.symbol),
              decimals: asOptionalNumber(fromToken.decimals)
            }
          : null,
        toToken: toToken
          ? {
              address: asOptionalString(toToken.address),
              symbol: asOptionalString(toToken.symbol),
              decimals: asOptionalNumber(toToken.decimals)
            }
          : null,
        fromAmount: asWeiString(action?.fromAmount ?? estimate?.fromAmount),
        toAmount: asWeiString(estimate?.toAmount),
        toAmountMin: asWeiString(estimate?.toAmountMin),
        fromAmountUsd: asOptionalString(estimate?.fromAmountUSD),
        toAmountUsd: asOptionalString(estimate?.toAmountUSD),
        approvalAddress: asOptionalString(estimate?.approvalAddress),
        executionDurationSec: asOptionalNumber(estimate?.executionDuration),
        gasCosts,
        feeCosts
      };
    }
  });
}
