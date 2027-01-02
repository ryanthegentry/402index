import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';
import type { RouterConfig } from './config.js';
import { sanitizeBackupText, secretEnvFromConfig } from './backup.js';
import { sanitizePrivacyErrorText } from './privacy/headers.js';
import { isCanonicalRouteSlug } from './routes/canonical-routes.js';

export interface RequestTelemetrySlot {
  routeOrService: string | null;
  rail: string | null;
  errorCode: string | null;
  errorSummary: string | null;
  isInvokeError: boolean;
}

export interface RequestTelemetryPatch {
  routeOrService?: string | null;
  rail?: string | null;
  errorCode?: string | null;
  errorSummary?: string | null;
  isInvokeError?: boolean;
}

export interface AccessLogMiddlewareOptions {
  config: RouterConfig;
  sink?: (line: string) => void;
  nowMs?: () => number;
}

export const requestTelemetryContext = new AsyncLocalStorage<RequestTelemetrySlot>();

const TELEMETRY_SLOT_SYMBOL = Symbol('402index.requestTelemetrySlot');
const ROUTE_OR_SERVICE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const FORBIDDEN_IDENTIFIER_PREFIX_RE = /^(?:402a_|402r_|beta_|vk_|sk_|rk_|whsec_|acct_)/i;
const RAIL_RE = /^[a-z0-9_-]{1,32}$/;
const ERROR_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]+/g;
const PERCENT_CRLF_RE = /%0[ad]/gi;
const CALLER_INPUT_ERROR_CODES = new Set([
  'VALIDATION_ERROR',
  'INVALID_INPUT',
  'NO_CANDIDATES'
]);

function getRequestTelemetrySlot(res?: Response): RequestTelemetrySlot | undefined {
  if (!res || !res.locals || typeof res.locals !== 'object') return undefined;
  return (res.locals as Record<symbol, RequestTelemetrySlot | undefined>)[TELEMETRY_SLOT_SYMBOL];
}

function resolveSlot(res?: Response): RequestTelemetrySlot | undefined {
  return requestTelemetryContext.getStore() ?? getRequestTelemetrySlot(res);
}

export function recordRequestTelemetry(patch: RequestTelemetryPatch, res?: Response): void {
  const slot = resolveSlot(res);
  if (!slot) return;
  if (patch.routeOrService !== undefined) {
    slot.routeOrService = patch.routeOrService;
  }
  if (patch.rail !== undefined) {
    slot.rail = patch.rail;
  }
  if (patch.errorCode !== undefined) {
    slot.errorCode = patch.errorCode;
  }
  if (patch.errorSummary !== undefined) {
    slot.errorSummary = patch.errorSummary;
  }
  if (patch.isInvokeError !== undefined) {
    slot.isInvokeError = patch.isInvokeError;
  }
}

export function clearRequestTelemetryError(res?: Response): void {
  const slot = resolveSlot(res);
  if (!slot) return;
  slot.errorCode = null;
  slot.errorSummary = null;
  slot.isInvokeError = false;
}

export function reenterRequestTelemetryMiddleware(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  const slot = getRequestTelemetrySlot(res);
  if (slot && requestTelemetryContext.getStore() !== slot) {
    requestTelemetryContext.run(slot, () => next());
    return;
  }
  next();
}

function normalizeRawPathname(rawUrl: string): string {
  const str = typeof rawUrl === 'string' && rawUrl.length > 0 ? rawUrl : '/';
  let end = str.length;
  const qIdx = str.indexOf('?');
  if (qIdx !== -1 && qIdx < end) end = qIdx;
  const hIdx = str.indexOf('#');
  if (hIdx !== -1 && hIdx < end) end = hIdx;
  let pathname = str.slice(0, end);
  if (!pathname.startsWith('/')) {
    pathname = `/${pathname}`;
  }
  pathname = pathname.replace(/\/{2,}/g, '/');
  if (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1);
  }
  return pathname;
}

function isZapriteWebhookPath(rawUrl: string): boolean {
  const normalized = normalizeRawPathname(rawUrl).toLowerCase();
  return normalized === '/webhooks/zaprite' || normalized.startsWith('/webhooks/zaprite/');
}

export function matchesAccessLogAllowlist(rawUrl: string): boolean {
  const normalized = normalizeRawPathname(rawUrl).toLowerCase();
  return (
    normalized === '/mcp' ||
    normalized.startsWith('/mcp/') ||
    normalized === '/v1' ||
    normalized.startsWith('/v1/') ||
    normalized === '/webhooks/zaprite' ||
    normalized.startsWith('/webhooks/zaprite/')
  );
}

function redactCredentialAndAccountPatterns(text: string): string {
  return text
    .replace(/\b402a_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\b402r_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\bbeta_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\bvk_[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_=-]+)*/g, '[REDACTED]')
    .replace(/\bsk_(?:live|test)_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\brk_(?:live|test)_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\bwhsec_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\bacct_[A-Za-z0-9_-]+/g, '[REDACTED]');
}

export function sanitizeAccessLogPath(
  rawUrl: string,
  secretEnv?: Record<string, string | undefined>,
  maxLen = 160
): string {
  let p = normalizeRawPathname(rawUrl);

  if (/^\/webhooks\/zaprite\/.+$/i.test(p)) {
    p = '/webhooks/zaprite/[REDACTED]';
  } else if (/^\/v1\/account\/keys\/(?!attenuate(?:$|\/))([^/]+)(\/.*)?$/i.test(p)) {
    p = p.replace(
      /^(\/v1\/account\/keys\/)(?!attenuate(?:$|\/))([^/]+)(\/.*)?$/i,
      (_m, p1: string, _p2: string, p3: string | undefined) => `${p1}[REDACTED]${p3 ?? ''}`
    );
  } else if (/^\/v1\/billing\/topup\/zaprite\/([^/]+)(\/.*)?$/i.test(p)) {
    p = p.replace(
      /^(\/v1\/billing\/topup\/zaprite\/)([^/]+)(\/.*)?$/i,
      (_m, p1: string, _p2: string, p3: string | undefined) => `${p1}[REDACTED]${p3 ?? ''}`
    );
  } else {
    const routeMatch = /^\/v1\/route\/([^/]+)(\/.*)?$/i.exec(p);
    if (routeMatch) {
      const slugLower = routeMatch[1].toLowerCase();
      const extra = routeMatch[2];
      p = !extra && isCanonicalRouteSlug(slugLower) ? `/v1/route/${slugLower}` : '/v1/route/[REDACTED]';
    } else {
      const receiptsMatch = /^\/v1\/receipts\/([^/]+)(\/.*)?$/i.exec(p);
      if (receiptsMatch) {
        const seq = receiptsMatch[1];
        const suffix = receiptsMatch[2] ?? '';
        if (POSITIVE_INT_RE.test(seq) && suffix.toLowerCase() === '/proof') {
          p = `/v1/receipts/${seq}/proof`;
        } else {
          p = `/v1/receipts/[REDACTED]${suffix}`;
        }
      }
    }
  }

  p = p.replace(CONTROL_CHARS_RE, '').replace(PERCENT_CRLF_RE, '');
  p = sanitizeBackupText(p, secretEnv, Math.max(maxLen * 2, 1024));
  p = redactCredentialAndAccountPatterns(p);
  p = p.replace(CONTROL_CHARS_RE, '').replace(PERCENT_CRLF_RE, '');

  if (p.length > maxLen) {
    p = p.slice(0, Math.max(0, maxLen));
  }
  return p || '/';
}

export function sanitizeAccessLogError(
  raw: unknown,
  secretEnv?: Record<string, string | undefined>,
  maxLen = 240
): string {
  let text = sanitizePrivacyErrorText(String(raw ?? ''), secretEnv, Math.max(maxLen * 2, 1024));
  text = text.replace(/\b(Bearer|L402|Basic)\s+\S+/gi, '$1 [REDACTED]');
  text = text.replace(/\breceived\s+(?:"[^"]*"|'[^']*')/gi, 'received "[REDACTED]"');
  text = redactCredentialAndAccountPatterns(text);
  text = text.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  if (text.length > maxLen) {
    text = maxLen > 3 ? `${text.slice(0, maxLen - 3)}...` : text.slice(0, Math.max(0, maxLen));
  }
  return text;
}

export function sanitizeRouteOrService(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!ROUTE_OR_SERVICE_RE.test(trimmed)) return null;
  if (FORBIDDEN_IDENTIFIER_PREFIX_RE.test(trimmed)) return null;
  return trimmed;
}

function sanitizeRail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  return RAIL_RE.test(normalized) ? normalized : null;
}

function sanitizeErrorCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!ERROR_CODE_RE.test(trimmed)) return null;
  if (FORBIDDEN_IDENTIFIER_PREFIX_RE.test(trimmed)) return null;
  return trimmed;
}

export function createAccessLogMiddleware(
  options: AccessLogMiddlewareOptions
): (req: Request, res: Response, next: NextFunction) => void {
  const secretEnv = secretEnvFromConfig(options.config);
  const sink =
    options.sink ??
    ((line: string) => {
      process.stdout.write(`${line}\n`);
    });
  const currentNowMs = () => (options.nowMs ? options.nowMs() : Date.now());

  return (req: Request, res: Response, next: NextFunction): void => {
    if (String(req.method || '').toUpperCase() === 'OPTIONS') {
      next();
      return;
    }

    const rawUrl = req.originalUrl || req.url || '/';
    if (!matchesAccessLogAllowlist(rawUrl)) {
      next();
      return;
    }

    const startedPerf = performance.now();
    const method = String(req.method || 'GET').toUpperCase();
    const isZaprite = isZapriteWebhookPath(rawUrl);

    const slot: RequestTelemetrySlot = {
      routeOrService: null,
      rail: null,
      errorCode: null,
      errorSummary: null,
      isInvokeError: false
    };
    if (res.locals && typeof res.locals === 'object') {
      (res.locals as Record<symbol, RequestTelemetrySlot | undefined>)[TELEMETRY_SLOT_SYMBOL] = slot;
    }

    let emitted = false;
    const emit = (aborted: boolean): void => {
      if (emitted) return;
      emitted = true;
      try {
        const status = aborted ? (res.headersSent ? res.statusCode : 499) : res.statusCode;
        const event: 'http_req' | 'invoke_error' | 'zaprite_webhook' = isZaprite
          ? 'zaprite_webhook'
          : slot.isInvokeError
            ? 'invoke_error'
            : 'http_req';

        let errorCode = sanitizeErrorCode(slot.errorCode);
        let errorSummary =
          errorCode && CALLER_INPUT_ERROR_CODES.has(errorCode)
            ? null
            : slot.errorSummary !== null && slot.errorSummary !== ''
              ? sanitizeAccessLogError(slot.errorSummary, secretEnv)
              : null;
        if (errorSummary === '') errorSummary = null;

        if (aborted) {
          if (!errorCode) {
            errorCode = 'CLIENT_ABORTED';
          }
        } else if (status >= 400 && !errorCode) {
          errorCode = `HTTP_${status}`;
          errorSummary = null;
        }

        const record = {
          ts: new Date(currentNowMs()).toISOString(),
          event,
          method,
          path: sanitizeAccessLogPath(rawUrl, secretEnv),
          status,
          duration_ms: Math.max(0, Math.round(performance.now() - startedPerf)),
          route_or_service: sanitizeRouteOrService(slot.routeOrService),
          rail: sanitizeRail(slot.rail),
          error_code: errorCode,
          error_summary: errorSummary
        };
        sink(JSON.stringify(record));
      } catch {
        // Logging must never throw an uncaught error from a response lifecycle event.
      }
    };

    res.on('finish', () => emit(false));
    res.on('close', () => emit(true));

    requestTelemetryContext.run(slot, () => next());
  };
}
