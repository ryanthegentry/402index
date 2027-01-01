import { sanitizeBackupText } from '../backup.js';

export const UNIFORM_ROUTER_USER_AGENT = '402index-router/1.0';

const RFC7230_HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHAR_RE = /[\r\n\u0000-\u001F\u007F]/;

const BASE_ALLOWED_HEADERS = new Set(['accept', 'accept-encoding', 'content-type']);

const FORBIDDEN_EXACT_HEADERS = new Set([
  // Forwarding / IP
  'forwarded',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
  'fastly-client-ip',
  'x-client-ip',
  'via',
  // Client identity / browser
  'referer',
  'origin',
  'cookie',
  'accept-language',
  'dnt',
  'sec-gpc',
  // Router / tracing
  'x-402-referer',
  'x-402-title',
  'x-402-internal-proxy-secret',
  'x-request-id',
  'x-correlation-id',
  'traceparent',
  'tracestate',
  'baggage',
  'x-amzn-trace-id',
  // RFC 9110 hop-by-hop / framing
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length'
]);

const FORBIDDEN_PREFIXES = [
  'x-forwarded-',
  'sec-fetch-',
  'sec-ch-',
  'x-b3-',
  'proxy-'
];

export function isForbiddenPrivacyHeaderName(name: string): boolean {
  if (typeof name !== 'string' || name.length === 0) return true;
  const lower = name.trim().toLowerCase();
  if (lower.length === 0) return true;
  if (FORBIDDEN_EXACT_HEADERS.has(lower)) return true;
  for (const prefix of FORBIDDEN_PREFIXES) {
    if (lower.startsWith(prefix)) return true;
  }
  return false;
}

function isValidHeaderName(name: string): boolean {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    !CONTROL_CHAR_RE.test(name) &&
    RFC7230_HEADER_TOKEN_RE.test(name)
  );
}

function isValidHeaderValue(value: unknown): value is string {
  return typeof value === 'string' && !CONTROL_CHAR_RE.test(value);
}

export interface BuildAnonymizedUpstreamHeadersOptions {
  /** Caller / schema-derived headers filtered strictly through base allowlist + extraAllowedHeaderNames. */
  headers?: Record<string, string> | null;
  /** Trusted router / wrapper-declared headers (auth, static vendor headers, UUIDv4 Idempotency-Key, payment proofs). */
  routerHeaders?: Record<string, string> | null;
  /** Non-forbidden header names permitted in `headers` beyond the base allowlist. */
  extraAllowedHeaderNames?: Iterable<string> | null;
  /** Explicit User-Agent override; defaults to UNIFORM_ROUTER_USER_AGENT when neither this nor routerHeaders sets one. */
  userAgent?: string;
  /** Defense in depth: strip `Authorization: L402 ...` headers (used by non-L402 reseller safeFetch). */
  stripL402Authorization?: boolean;
}

export function buildAnonymizedUpstreamHeaders(
  opts: BuildAnonymizedUpstreamHeadersOptions = {}
): Record<string, string> {
  const extraAllowed = new Set<string>();
  if (opts.extraAllowedHeaderNames) {
    for (const rawName of opts.extraAllowedHeaderNames) {
      if (typeof rawName !== 'string') continue;
      const trimmed = rawName.trim();
      if (!isValidHeaderName(trimmed)) continue;
      const lower = trimmed.toLowerCase();
      if (isForbiddenPrivacyHeaderName(lower) || lower === 'user-agent') continue;
      extraAllowed.add(lower);
    }
  }

  // Track by lowercase key so we never emit duplicate case-variant headers
  const entries = new Map<string, [string, string]>();

  const setSafe = (rawKey: string, rawVal: unknown, isRouterHeader: boolean): void => {
    const key = rawKey.trim();
    if (!isValidHeaderName(key)) return;
    if (!isValidHeaderValue(rawVal)) return;
    const lower = key.toLowerCase();
    // Hard forbidden blocklist applies unconditionally, even against routerHeaders and extraAllowedHeaderNames
    if (isForbiddenPrivacyHeaderName(lower)) return;
    if (opts.stripL402Authorization && lower === 'authorization' && /^\s*l402\b/i.test(rawVal)) {
      return;
    }
    if (!isRouterHeader) {
      if (lower === 'user-agent') return;
      if (!BASE_ALLOWED_HEADERS.has(lower) && !extraAllowed.has(lower)) return;
    }
    entries.set(lower, [key, rawVal]);
  };

  if (opts.headers && typeof opts.headers === 'object') {
    for (const [k, v] of Object.entries(opts.headers)) {
      setSafe(k, v, false);
    }
  }

  if (opts.routerHeaders && typeof opts.routerHeaders === 'object') {
    for (const [k, v] of Object.entries(opts.routerHeaders)) {
      setSafe(k, v, true);
    }
  }

  const explicitUa =
    typeof opts.userAgent === 'string' &&
    opts.userAgent.trim().length > 0 &&
    !CONTROL_CHAR_RE.test(opts.userAgent)
      ? opts.userAgent
      : null;

  if (explicitUa !== null) {
    entries.set('user-agent', ['User-Agent', explicitUa]);
  } else if (!entries.has('user-agent')) {
    entries.set('user-agent', ['User-Agent', UNIFORM_ROUTER_USER_AGENT]);
  }

  const out: Record<string, string> = {};
  for (const [k, v] of entries.values()) {
    out[k] = v;
  }
  return out;
}

const L402_SPACE_PREFIX = '/l402/';

function scrubL402SpaceWrappedPath(parsed: URL): string {
  const host = parsed.hostname.toLowerCase();
  if (host !== 'l402.space' || !parsed.pathname.startsWith(L402_SPACE_PREFIX)) {
    return `${parsed.origin}${parsed.pathname}`;
  }
  const encodedInner = parsed.pathname.slice(L402_SPACE_PREFIX.length);
  if (!encodedInner) {
    return `${parsed.origin}${parsed.pathname}`;
  }
  try {
    const decodedInner = decodeURIComponent(encodedInner);
    const innerStripped = stripUrlQueryAndFragment(decodedInner);
    if (innerStripped === '[invalid-url]') {
      return `${parsed.origin}${L402_SPACE_PREFIX}[invalid-url]`;
    }
    const formattedInner = encodedInner.includes('%') ? encodeURIComponent(innerStripped) : innerStripped;
    return `${parsed.origin}${L402_SPACE_PREFIX}${formattedInner}`;
  } catch {
    return `${parsed.origin}${L402_SPACE_PREFIX}[invalid-url]`;
  }
}

export function stripUrlQueryAndFragment(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return '[invalid-url]';
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return '[invalid-url]';
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') {
    return '[invalid-url]';
  }
  return scrubL402SpaceWrappedPath(parsed);
}

const EMBEDDED_HTTP_URL_RE = /https?:\/\/[^\s"'`<>)}\]]+/gi;

export function sanitizePrivacyErrorText(
  raw: string,
  secretEnv?: Record<string, string | undefined>,
  maxLen = 500
): string {
  const rawStr = String(raw ?? '');
  const scrubbedUrls = rawStr.replace(EMBEDDED_HTTP_URL_RE, (match) => {
    // Preserve trailing sentence punctuation that is not part of the URL
    const trailingPunctMatch = /[.,;:!?]+$/.exec(match);
    const trailing = trailingPunctMatch ? trailingPunctMatch[0] : '';
    const candidate = trailing ? match.slice(0, -trailing.length) : match;
    return `${stripUrlQueryAndFragment(candidate)}${trailing}`;
  });
  return sanitizeBackupText(scrubbedUrls, secretEnv, maxLen);
}
