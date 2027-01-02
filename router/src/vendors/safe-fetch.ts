import dns from 'node:dns';
import { isIPv4, isIPv6 } from 'node:net';
import { buildAnonymizedUpstreamHeaders } from '../privacy/headers.js';

// Standalone SSRF-safe fetch and IP/URL validation for $0-COGS public API wrappers.
// Kept strictly self-contained inside router/src/ (no cross-package imports).

export const DEFAULT_USER_AGENT = '402index-router/1.0 (+https://402index.io; hello@402index.io)';
export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_CALLER_URL_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_ALLOWED_REDIRECTS = 3;

export type VendorErrorCode =
  | 'VALIDATION_ERROR'
  | 'SSRF_BLOCKED'
  | 'RATE_LIMITED'
  | 'UPSTREAM_TIMEOUT'
  | 'RESPONSE_TOO_LARGE'
  | 'UPSTREAM_HTTP_ERROR'
  | 'PARSE_ERROR'
  | 'UNKNOWN_WRAPPER';

export class VendorError extends Error {
  readonly code: VendorErrorCode;
  readonly status?: number;
  readonly details?: unknown;

  constructor(
    code: VendorErrorCode,
    message: string,
    opts?: { status?: number; details?: unknown }
  ) {
    super(message);
    this.name = 'VendorError';
    this.code = code;
    if (opts?.status !== undefined) this.status = opts.status;
    if (opts?.details !== undefined) this.details = opts.details;
  }
}

export type DnsLookupEntry = { address: string; family?: number } | string;
export type ResolveDnsFn = (hostname: string) => Promise<DnsLookupEntry[]>;

export interface SafeFetchOptions {
  baseUrl: string | URL;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowCrossOriginRedirects?: boolean;
  allowPrivateBaseUrl?: boolean;
  returnRedirectResponse?: boolean;
  fetchImpl?: typeof fetch;
  resolveDns?: ResolveDnsFn;
  signal?: AbortSignal;
  userAgent?: string;
  binaryResponse?: boolean;
  skipBody?: boolean;
}

export interface SafeFetchResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  url: string;
  bodyText: string;
  bodyBytes?: Buffer;
  byteLength: number;
}

/**
 * Parse an IPv6 literal into 8 uint16 segments (handling [...], %zone, :: compression,
 * and trailing dotted-quad IPv4 notation). Returns null if malformed.
 */
function parseIpv6Segments(raw: string): number[] | null {
  if (typeof raw !== 'string') return null;
  const stripped = raw.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!stripped) return null;

  const doubleColonParts = stripped.split('::');
  if (doubleColonParts.length > 2) return null;

  const expandSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const octets = tok.split('.');
        if (octets.length !== 4) return null;
        const nums: number[] = [];
        for (const o of octets) {
          if (!/^\d{1,3}$/.test(o)) return null;
          const n = Number(o);
          if (n < 0 || n > 255) return null;
          nums.push(n);
        }
        out.push((nums[0] << 8) | nums[1]);
        out.push((nums[2] << 8) | nums[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const segs = expandSide(doubleColonParts[0]);
    return segs && segs.length === 8 ? segs : null;
  }

  const left = expandSide(doubleColonParts[0]);
  const right = expandSide(doubleColonParts[1]);
  if (!left || !right) return null;
  if (doubleColonParts[0].includes('.') && doubleColonParts[1].length > 0) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Full IPv4/IPv6 private, loopback, link-local, metadata, CGNAT, multicast,
 * reserved, NAT64, and mapped-IPv6 classifier. Fails closed on malformed input.
 */
export function isPrivateIp(ip: string | null | undefined): boolean {
  if (!ip || typeof ip !== 'string') return true;
  const trimmed = ip.trim().replace(/^\[|\]$/g, '');
  if (!trimmed) return true;

  // IPv6 checks
  if (isIPv6(trimmed) || trimmed.includes(':')) {
    const segs = parseIpv6Segments(trimmed);
    if (!segs) return true; // Malformed IPv6 = fail closed

    const [s0, s1, s2, s3, s4, s5, s6, s7] = segs;

    // IPv4-mapped IPv6 (::ffff:0:0/96) — delegate to IPv4 checks (handles dotted & hex)
    if (s0 === 0 && s1 === 0 && s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0xffff) {
      const v4 = `${(s6 >> 8) & 0xff}.${s6 & 0xff}.${(s7 >> 8) & 0xff}.${s7 & 0xff}`;
      return isPrivateIp(v4);
    }

    // Unspecified (::), loopback (::1), and deprecated IPv4-compatible (::/96)
    if (s0 === 0 && s1 === 0 && s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0) return true;

    // NAT64 well-known prefix (64:ff9b::/96) and local-use (64:ff9b:1::/48)
    if (
      s0 === 0x0064 &&
      s1 === 0xff9b &&
      ((s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0) || s2 === 0x0001)
    ) {
      return true;
    }

    // ULA fc00::/7 (fc00:: - fdff::)
    if ((s0 & 0xfe00) === 0xfc00) return true;

    // Link-local fe80::/10 (fe80:: - febf::)
    if ((s0 & 0xffc0) === 0xfe80) return true;

    // Site-local fec0::/10 (fec0:: - feff::)
    if ((s0 & 0xffc0) === 0xfec0) return true;

    // Multicast ff00::/8
    if ((s0 & 0xff00) === 0xff00) return true;

    // Documentation 2001:db8::/32
    if (s0 === 0x2001 && s1 === 0x0db8) return true;

    return false;
  }

  // IPv4 checks
  const parts = trimmed.split('.');
  if (parts.length !== 4) return true;
  const octets: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return true;
    const n = Number(p);
    if (n < 0 || n > 255) return true;
    octets.push(n);
  }

  const [a, b] = octets;
  if (a === 10) return true;                         // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true;  // 172.16.0.0/12
  if (a === 192 && b === 168) return true;           // 192.168.0.0/16
  if (a === 127) return true;                        // 127.0.0.0/8
  if (a === 169 && b === 254) return true;           // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 0) return true;                          // 0.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a >= 224 && a <= 239) return true;             // 224.0.0.0/4 (multicast)
  if (a >= 240) return true;                         // 240.0.0.0/4 (reserved + broadcast)

  return false;
}

const METADATA_HOSTNAMES = new Set(['metadata.google.internal', 'metadata.goog']);

/**
 * Narrow IP classifier for per-wrapper internal-origin opt-in (`allowPrivateBaseUrl: true`).
 * Allows private RFC1918 / ULA / CGNAT / loopback mesh addresses while strictly blocking
 * link-local/cloud-metadata, unspecified, multicast, reserved, and malformed IPs.
 */
export function isLinkLocalOrMetadataIp(ip: string | null | undefined): boolean {
  if (!ip || typeof ip !== 'string') return true;
  const trimmed = ip.trim().replace(/^\[|\]$/g, '');
  if (!trimmed) return true;

  if (isIPv6(trimmed) || trimmed.includes(':')) {
    const segs = parseIpv6Segments(trimmed);
    if (!segs) return true;
    const [s0, s1, s2, s3, s4, s5, s6, s7] = segs;

    // IPv4-mapped IPv6 (::ffff:0:0/96) -> delegate to IPv4 check
    if (s0 === 0 && s1 === 0 && s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0xffff) {
      const v4 = `${(s6 >> 8) & 0xff}.${s6 & 0xff}.${(s7 >> 8) & 0xff}.${s7 & 0xff}`;
      return isLinkLocalOrMetadataIp(v4);
    }

    // Unspecified (::)
    if (s0 === 0 && s1 === 0 && s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0 && s6 === 0 && s7 === 0) {
      return true;
    }

    // Link-local fe80::/10
    if ((s0 & 0xffc0) === 0xfe80) return true;

    // Multicast ff00::/8
    if ((s0 & 0xff00) === 0xff00) return true;

    return false;
  }

  const parts = trimmed.split('.');
  if (parts.length !== 4) return true;
  const octets: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return true;
    const n = Number(p);
    if (n < 0 || n > 255) return true;
    octets.push(n);
  }

  const [a, b] = octets;
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 0) return true;                // 0.0.0.0/8 unspecified
  if (a >= 224) return true;               // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast

  return false;
}

/**
 * Validates an internal-origin base URL (e.g. `http://docling.railway.internal:5001`)
 * when a wrapper explicitly sets `allowPrivateBaseUrl: true`.
 */
export function validateInternalBaseUrl(rawUrl: string): URL {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new VendorError('SSRF_BLOCKED', 'Internal upstream base URL must be a non-empty string');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new VendorError('SSRF_BLOCKED', 'Invalid internal upstream base URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new VendorError('SSRF_BLOCKED', 'Internal upstream base URL must use http: or https: scheme');
  }
  if (parsed.username || parsed.password) {
    throw new VendorError('SSRF_BLOCKED', 'Internal upstream base URL must not contain userinfo');
  }
  const host = parsed.hostname.trim().replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!host || METADATA_HOSTNAMES.has(host)) {
    throw new VendorError('SSRF_BLOCKED', 'Internal upstream base URL hostname is blocked');
  }
  if (isIPv4(host) || isIPv6(host) || host.includes(':')) {
    if (isLinkLocalOrMetadataIp(host)) {
      throw new VendorError('SSRF_BLOCKED', 'Internal upstream base URL targets link-local or metadata IP');
    }
  }
  return parsed;
}

/**
 * Validates a caller-supplied public URL (`document_url`, `image_url`, `audio_url`, `url`)
 * before forwarding to any upstream service. Strictly HTTPS-only, no userinfo, non-blocked
 * hostname, and live DNS resolution rejecting all private/reserved IPs.
 */
export async function validatePublicCallerUrl(
  rawUrl: string,
  opts?: { resolveDns?: ResolveDnsFn }
): Promise<URL> {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || /[\r\n\u0000-\u001F\u007F]/.test(rawUrl)) {
    throw new VendorError('SSRF_BLOCKED', 'Caller URL must be a valid HTTPS URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new VendorError('SSRF_BLOCKED', 'Invalid caller URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new VendorError('SSRF_BLOCKED', 'Caller URL must use https: scheme');
  }
  if (parsed.username || parsed.password) {
    throw new VendorError('SSRF_BLOCKED', 'Caller URL must not contain userinfo');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!host || isBlockedHostname(host)) {
    throw new VendorError('SSRF_BLOCKED', 'Caller URL hostname is blocked');
  }
  if (isIPv4(host) || isIPv6(host)) {
    if (isPrivateIp(host)) {
      throw new VendorError('SSRF_BLOCKED', 'Caller URL targets private or reserved IP');
    }
    return parsed;
  }

  const resolveDns = opts?.resolveDns ?? defaultResolveDns;
  let records: DnsLookupEntry[];
  try {
    const resolved = await resolveDns(host);
    records = Array.isArray(resolved) ? resolved : [];
  } catch {
    throw new VendorError('SSRF_BLOCKED', 'Caller URL DNS resolution failed');
  }
  if (records.length === 0) {
    throw new VendorError('SSRF_BLOCKED', 'Caller URL DNS resolution returned no addresses');
  }
  for (const rec of records) {
    const address = typeof rec === 'string' ? rec : rec?.address;
    if (!address || isPrivateIp(address)) {
      throw new VendorError('SSRF_BLOCKED', 'Caller URL hostname resolved to a private or reserved IP');
    }
  }
  return parsed;
}

export function isBlockedHostname(hostname: string): boolean {
  if (typeof hostname !== 'string') return true;
  const cleaned = hostname.trim().replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!cleaned) return true;
  if (
    cleaned === 'localhost' ||
    cleaned.endsWith('.localhost') ||
    cleaned.endsWith('.local') ||
    cleaned.endsWith('.internal')
  ) {
    return true;
  }
  if (isIPv4(cleaned) || isIPv6(cleaned) || cleaned.includes(':')) {
    return isPrivateIp(cleaned);
  }
  return false;
}

/**
 * Validates a static upstream base URL for a registered zero-COGS wrapper.
 * Rejects non-https, userinfo, empty/local/internal hostnames, and private/reserved IP literals.
 */
export function validateBaseUrl(rawUrl: string): URL {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new VendorError('SSRF_BLOCKED', 'Upstream base URL must be a non-empty string');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new VendorError('SSRF_BLOCKED', 'Invalid upstream base URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new VendorError('SSRF_BLOCKED', 'Upstream URL must use https: scheme');
  }
  if (parsed.username || parsed.password) {
    throw new VendorError('SSRF_BLOCKED', 'Upstream URL must not contain userinfo');
  }
  if (!parsed.hostname || isBlockedHostname(parsed.hostname)) {
    throw new VendorError('SSRF_BLOCKED', 'Upstream URL hostname is blocked');
  }
  return parsed;
}

const defaultResolveDns: ResolveDnsFn = async (hostname: string) => {
  const results = await dns.promises.lookup(hostname, { all: true });
  return Array.isArray(results) ? results : [results];
};

/**
 * Validates a constructed or redirected upstream URL against one or more registered
 * base URLs' exact origin, scheme, userinfo, hostname, and live DNS resolution.
 */
export async function validateUpstreamUrl(
  rawUrl: string,
  baseUrl: string | URL | readonly (string | URL)[],
  opts?: { resolveDns?: ResolveDnsFn; allowCrossOrigin?: boolean; allowPrivateBaseUrl?: boolean }
): Promise<URL> {
  const allowPrivate = opts?.allowPrivateBaseUrl === true;
  const baseList = Array.isArray(baseUrl) ? baseUrl : [baseUrl];
  if (baseList.length === 0) {
    throw new VendorError('SSRF_BLOCKED', 'Upstream base URL allowlist must not be empty');
  }
  const allowedOrigins = new Set<string>();
  for (const entry of baseList) {
    const str = entry instanceof URL ? entry.toString() : entry;
    const validatedBase = allowPrivate ? validateInternalBaseUrl(str) : validateBaseUrl(str);
    allowedOrigins.add(validatedBase.origin);
  }
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new VendorError('SSRF_BLOCKED', 'Upstream request URL must be a non-empty string');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new VendorError('SSRF_BLOCKED', 'Invalid upstream request URL');
  }
  if (allowPrivate) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new VendorError('SSRF_BLOCKED', 'Internal upstream request URL must use http: or https: scheme');
    }
    if (opts?.allowCrossOrigin === true) {
      throw new VendorError('SSRF_BLOCKED', 'Cross-origin requests are forbidden when allowPrivateBaseUrl is enabled');
    }
  } else if (parsed.protocol !== 'https:') {
    throw new VendorError('SSRF_BLOCKED', 'Upstream request URL must use https: scheme');
  }
  if (parsed.username || parsed.password) {
    throw new VendorError('SSRF_BLOCKED', 'Upstream request URL must not contain userinfo');
  }
  if (!opts?.allowCrossOrigin && !allowedOrigins.has(parsed.origin)) {
    throw new VendorError('SSRF_BLOCKED', 'Upstream request URL origin does not match registered base URL');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const lowerHost = host.toLowerCase().replace(/\.+$/, '');
  if (!host || (allowPrivate ? METADATA_HOSTNAMES.has(lowerHost) : isBlockedHostname(host))) {
    throw new VendorError('SSRF_BLOCKED', 'Upstream request hostname is blocked');
  }

  const checkIp = allowPrivate ? isLinkLocalOrMetadataIp : isPrivateIp;

  // Literal IP already validated by isBlockedHostname/isLinkLocalOrMetadataIp
  if (isIPv4(host) || isIPv6(host) || host.includes(':')) {
    if (checkIp(host)) {
      throw new VendorError('SSRF_BLOCKED', 'Upstream request targets private or reserved IP');
    }
    return parsed;
  }

  const resolveDns = opts?.resolveDns ?? defaultResolveDns;
  let records: DnsLookupEntry[];
  try {
    const resolved = await resolveDns(host);
    records = Array.isArray(resolved) ? resolved : [];
  } catch {
    throw new VendorError('SSRF_BLOCKED', 'Upstream DNS resolution failed');
  }

  if (records.length === 0) {
    throw new VendorError('SSRF_BLOCKED', 'Upstream DNS resolution returned no addresses');
  }

  for (const rec of records) {
    const address = typeof rec === 'string' ? rec : rec?.address;
    if (!address || checkIp(address)) {
      throw new VendorError('SSRF_BLOCKED', 'Upstream hostname resolved to a blocked IP');
    }
  }

  return parsed;
}

const CROSS_ORIGIN_SENSITIVE_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'apikey',
  'ocp-apim-subscription-key',
  'x-auth-token',
  'x-access-token',
  'payment-signature',
  'x-payment',
  'payment-authorization'
]);

const SENSITIVE_HEADER_PATTERN = /(?:^|-)(?:api-?key|token|secret|auth)(?:$|-)/i;

function isSensitiveCrossOriginHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return CROSS_ORIGIN_SENSITIVE_HEADERS.has(lower) || SENSITIVE_HEADER_PATTERN.test(lower);
}

function buildSafeHeaders(
  inputHeaders: Record<string, string> | undefined,
  userAgent: string
): Record<string, string> {
  let hasExplicitUa = false;
  if (inputHeaders) {
    for (const k of Object.keys(inputHeaders)) {
      if (k.toLowerCase() === 'user-agent') {
        hasExplicitUa = true;
        break;
      }
    }
  }
  return buildAnonymizedUpstreamHeaders({
    routerHeaders: inputHeaders,
    userAgent: hasExplicitUa ? undefined : userAgent,
    stripL402Authorization: true
  });
}

async function cancelBodyQuietly(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // ignore cleanup errors
  }
}

async function readBodyWithCapAndSignal(
  res: Response,
  maxBytes: number,
  controller: AbortController,
  isTimedOut: () => boolean,
  binaryResponse = false
): Promise<{ bodyText: string; bodyBytes?: Buffer; byteLength: number }> {
  // Upfront Content-Length fast rejection
  const clHeader = res.headers.get('content-length');
  if (clHeader !== null && clHeader.trim() !== '') {
    const declared = Number(clHeader.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await cancelBodyQuietly(res);
      controller.abort(new VendorError('RESPONSE_TOO_LARGE', `Upstream Content-Length exceeds ${maxBytes} bytes`));
      throw new VendorError('RESPONSE_TOO_LARGE', `Upstream response exceeds maxBytes (${maxBytes})`);
    }
  }

  if (controller.signal.aborted) {
    await cancelBodyQuietly(res);
    throw isTimedOut()
      ? new VendorError('UPSTREAM_TIMEOUT', 'Upstream request timed out')
      : new VendorError('UPSTREAM_HTTP_ERROR', 'Upstream request aborted');
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let completed = false;
    let onAbort: (() => void) | null = null;

    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        reject(
          isTimedOut()
            ? new VendorError('UPSTREAM_TIMEOUT', 'Upstream request timed out')
            : new VendorError('UPSTREAM_HTTP_ERROR', 'Upstream request aborted')
        );
        reader.cancel().catch(() => {});
      };
      if (controller.signal.aborted) {
        onAbort();
      } else {
        controller.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    // Prevent unhandled rejection if abort fires after we stop racing abortPromise
    abortPromise.catch(() => {});

    try {
      while (true) {
        const readResult = await Promise.race([reader.read(), abortPromise]);
        if (controller.signal.aborted) {
          throw isTimedOut()
            ? new VendorError('UPSTREAM_TIMEOUT', 'Upstream request timed out')
            : new VendorError('UPSTREAM_HTTP_ERROR', 'Upstream request aborted');
        }
        if (readResult.done) {
          completed = true;
          break;
        }
        const value = readResult.value;
        const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          if (onAbort) {
            controller.signal.removeEventListener('abort', onAbort);
            onAbort = null;
          }
          await reader.cancel().catch(() => {});
          controller.abort(new VendorError('RESPONSE_TOO_LARGE', `Upstream response exceeds ${maxBytes} bytes`));
          throw new VendorError('RESPONSE_TOO_LARGE', `Upstream response exceeds maxBytes (${maxBytes})`);
        }
        chunks.push(chunk);
      }
    } finally {
      if (onAbort) {
        controller.signal.removeEventListener('abort', onAbort);
        onAbort = null;
      }
      if (!completed) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
      } else {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    }

    const bodyBuf = Buffer.concat(chunks);
    if (binaryResponse) {
      return { bodyText: '', bodyBytes: bodyBuf, byteLength: totalBytes };
    }
    const bodyText = bodyBuf.toString('utf8');
    return { bodyText, byteLength: totalBytes };
  }

  // Fallback for non-streaming mock responses
  if (binaryResponse) {
    const ab = await res.arrayBuffer();
    const bodyBytes = Buffer.from(ab);
    const byteLength = bodyBytes.byteLength;
    if (byteLength > maxBytes) {
      controller.abort(new VendorError('RESPONSE_TOO_LARGE', `Upstream response exceeds ${maxBytes} bytes`));
      throw new VendorError('RESPONSE_TOO_LARGE', `Upstream response exceeds maxBytes (${maxBytes})`);
    }
    return { bodyText: '', bodyBytes, byteLength };
  }
  const text = await res.text();
  const byteLength = Buffer.byteLength(text, 'utf8');
  if (byteLength > maxBytes) {
    controller.abort(new VendorError('RESPONSE_TOO_LARGE', `Upstream response exceeds ${maxBytes} bytes`));
    throw new VendorError('RESPONSE_TOO_LARGE', `Upstream response exceeds maxBytes (${maxBytes})`);
  }
  return { bodyText: text, byteLength };
}

/**
 * SSRF-hardened, timeout-bounded, streaming-byte-capped fetch for public API wrappers.
 */
export async function safeFetch(url: string, opts: SafeFetchOptions): Promise<SafeFetchResponse> {
  if (opts.returnRedirectResponse === true && opts.maxRedirects !== undefined && opts.maxRedirects !== 0) {
    throw new VendorError('VALIDATION_ERROR', 'returnRedirectResponse requires maxRedirects === 0');
  }
  const allowPrivateBaseUrl = opts.allowPrivateBaseUrl === true;
  const baseStr = opts.baseUrl instanceof URL ? opts.baseUrl.toString() : opts.baseUrl;
  const base = allowPrivateBaseUrl ? validateInternalBaseUrl(baseStr) : validateBaseUrl(baseStr);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : DEFAULT_MAX_BYTES;
  const maxRedirects = allowPrivateBaseUrl
    ? 0
    : Math.min(Math.max(0, Math.floor(opts.maxRedirects ?? 0)), MAX_ALLOWED_REDIRECTS);
  const userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new VendorError('UPSTREAM_TIMEOUT', 'Upstream request timed out'));
  }, timeoutMs);
  timer.unref?.();

  const onExternalAbort = () => {
    controller.abort(opts.signal?.reason ?? new Error('Aborted'));
  };
  if (opts.signal) {
    if (opts.signal.aborted) {
      onExternalAbort();
    } else {
      opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    let currentUrl = url;
    let currentMethod = (opts.method ?? 'GET').toUpperCase();
    let currentBody = opts.body;
    let headers = buildSafeHeaders(opts.headers, userAgent);

    for (let hop = 0; ; hop++) {
      const validated = await validateUpstreamUrl(currentUrl, base, {
        resolveDns: opts.resolveDns,
        allowCrossOrigin: !allowPrivateBaseUrl && hop >= 1 && opts.allowCrossOriginRedirects === true,
        allowPrivateBaseUrl
      });

      if (controller.signal.aborted) {
        throw timedOut
          ? new VendorError('UPSTREAM_TIMEOUT', 'Upstream request timed out')
          : new VendorError('UPSTREAM_HTTP_ERROR', 'Upstream request aborted');
      }

      let res: Response;
      try {
        res = await fetchImpl(validated.toString(), {
          method: currentMethod,
          headers,
          ...(currentBody !== undefined && currentMethod !== 'GET' && currentMethod !== 'HEAD'
            ? { body: currentBody }
            : {}),
          redirect: 'manual',
          signal: controller.signal
        });
      } catch (err) {
        if (err instanceof VendorError) throw err;
        const e = err as { name?: string };
        if (timedOut || e?.name === 'TimeoutError' || e?.name === 'AbortError') {
          throw new VendorError('UPSTREAM_TIMEOUT', 'Upstream request timed out');
        }
        throw new VendorError('UPSTREAM_HTTP_ERROR', 'Upstream request failed');
      }

      if (res.status >= 300 && res.status < 400) {
        await cancelBodyQuietly(res);
        if (opts.returnRedirectResponse === true && maxRedirects === 0) {
          return {
            status: res.status,
            ok: false,
            headers: res.headers,
            url: validated.toString(),
            bodyText: '',
            byteLength: 0
          };
        }
        if (hop >= maxRedirects) {
          throw new VendorError('SSRF_BLOCKED', 'Upstream redirect blocked');
        }
        const location = res.headers.get('location');
        if (!location || !location.trim()) {
          throw new VendorError('SSRF_BLOCKED', 'Upstream redirect missing Location header');
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location.trim(), validated);
        } catch {
          throw new VendorError('SSRF_BLOCKED', 'Upstream redirect Location URL is invalid');
        }
        if (res.status === 303) {
          currentMethod = 'GET';
          currentBody = undefined;
        }
        if (nextUrl.origin !== validated.origin) {
          if (currentMethod !== 'GET' && currentMethod !== 'HEAD') {
            throw new VendorError(
              'SSRF_BLOCKED',
              'Cross-origin redirect is only permitted for GET or HEAD requests'
            );
          }
          const stripped: Record<string, string> = {};
          for (const [k, v] of Object.entries(headers)) {
            if (isSensitiveCrossOriginHeader(k)) {
              continue;
            }
            stripped[k] = v;
          }
          headers = stripped;
        }
        currentUrl = nextUrl.toString();
        continue;
      }

      if (currentMethod === 'HEAD' || opts.skipBody === true) {
        await cancelBodyQuietly(res);
        return {
          status: res.status,
          ok: res.ok,
          headers: res.headers,
          url: validated.toString(),
          bodyText: '',
          byteLength: 0
        };
      }

      const { bodyText, bodyBytes, byteLength } = await readBodyWithCapAndSignal(
        res,
        maxBytes,
        controller,
        () => timedOut,
        opts.binaryResponse === true
      );

      return {
        status: res.status,
        ok: res.ok,
        headers: res.headers,
        url: validated.toString(),
        bodyText,
        ...(bodyBytes !== undefined ? { bodyBytes } : {}),
        byteLength
      };
    }
  } finally {
    clearTimeout(timer);
    if (opts.signal) {
      opts.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export interface ProbePublicCallerUrlSizeOptions {
  maxBytes: number;
  timeoutMs?: number;
  maxRedirects?: number;
  allowCrossOriginRedirects?: boolean;
  fetchImpl?: typeof fetch;
  resolveDns?: ResolveDnsFn;
  userAgent?: string;
}

export interface ProbePublicCallerUrlSizeResult {
  byteLength: number;
  url: string;
}

function parseStrictContentLength(raw: string | null, maxBytes: number): number {
  if (raw === null) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Caller URL response missing Content-Length header (max ${maxBytes} bytes)`
    );
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Caller URL returned invalid Content-Length header (max ${maxBytes} bytes)`
    );
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Caller URL Content-Length must be a positive integer (max ${maxBytes} bytes)`
    );
  }
  if (n > maxBytes) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Caller URL file size (${n} bytes) exceeds maximum allowed size (${maxBytes} bytes)`
    );
  }
  return n;
}

function parseStrictContentRangeTotal(raw: string | null, maxBytes: number): number {
  if (raw === null) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Caller URL 206 response missing Content-Range header (max ${maxBytes} bytes)`
    );
  }
  const trimmed = raw.trim();
  const match = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(trimmed);
  if (!match) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Caller URL returned invalid Content-Range header (max ${maxBytes} bytes)`
    );
  }
  const total = Number(match[1]);
  if (!Number.isSafeInteger(total) || total <= 0) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Caller URL Content-Range total size must be a positive integer (max ${maxBytes} bytes)`
    );
  }
  if (total > maxBytes) {
    throw new VendorError(
      'VALIDATION_ERROR',
      `Caller URL file size (${total} bytes) exceeds maximum allowed size (${maxBytes} bytes)`
    );
  }
  return total;
}

/**
 * SSRF-safe, non-degrading pre-flight size probe for caller-supplied public URLs.
 * Performs HEAD (skipBody: true) and falls back once to Range: bytes=0-0 GET on 403/405
 * under a single shared wall-clock deadline. Preserves SSRF_BLOCKED and VALIDATION_ERROR;
 * translates every other failure into VALIDATION_ERROR so caller URLs never poison
 * candidate degradation state.
 */
export async function probePublicCallerUrlSize(
  rawUrl: string,
  opts: ProbePublicCallerUrlSizeOptions
): Promise<ProbePublicCallerUrlSizeResult> {
  if (
    typeof opts?.maxBytes !== 'number' ||
    !Number.isSafeInteger(opts.maxBytes) ||
    opts.maxBytes <= 0
  ) {
    throw new VendorError('VALIDATION_ERROR', 'maxBytes must be a positive integer');
  }

  const validated = await validatePublicCallerUrl(rawUrl, { resolveDns: opts.resolveDns });
  const effectiveTimeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_CALLER_URL_PROBE_TIMEOUT_MS;
  const maxRedirects = opts.maxRedirects ?? MAX_ALLOWED_REDIRECTS;
  const allowCrossOriginRedirects = opts.allowCrossOriginRedirects ?? true;
  const deadlineMs = Date.now() + effectiveTimeoutMs;

  const runProbe = async (
    method: 'HEAD' | 'GET',
    headers?: Record<string, string>
  ): Promise<SafeFetchResponse> => {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw new VendorError('VALIDATION_ERROR', 'Caller URL size probe timed out');
    }
    try {
      return await safeFetch(validated.toString(), {
        baseUrl: validated.origin,
        method,
        ...(headers ? { headers } : {}),
        skipBody: true,
        timeoutMs: remainingMs,
        maxRedirects,
        allowCrossOriginRedirects,
        fetchImpl: opts.fetchImpl,
        resolveDns: opts.resolveDns,
        userAgent: opts.userAgent
      });
    } catch (err) {
      if (err instanceof VendorError && (err.code === 'SSRF_BLOCKED' || err.code === 'VALIDATION_ERROR')) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new VendorError('VALIDATION_ERROR', `Caller URL size probe failed: ${msg}`);
    }
  };

  const headRes = await runProbe('HEAD');
  if (headRes.status >= 200 && headRes.status < 300) {
    const byteLength = parseStrictContentLength(headRes.headers.get('content-length'), opts.maxBytes);
    return { byteLength, url: headRes.url };
  }

  if (headRes.status === 403 || headRes.status === 405) {
    const getRes = await runProbe('GET', { Range: 'bytes=0-0' });
    if (getRes.status === 206) {
      const byteLength = parseStrictContentRangeTotal(getRes.headers.get('content-range'), opts.maxBytes);
      return { byteLength, url: getRes.url };
    }
    if (getRes.status === 200) {
      const byteLength = parseStrictContentLength(getRes.headers.get('content-length'), opts.maxBytes);
      return { byteLength, url: getRes.url };
    }
    throw new VendorError(
      'VALIDATION_ERROR',
      `Caller URL size probe GET fallback returned HTTP ${getRes.status}`
    );
  }

  throw new VendorError(
    'VALIDATION_ERROR',
    `Caller URL size probe returned HTTP ${headRes.status}`
  );
}
