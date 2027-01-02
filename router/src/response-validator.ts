// Bounded streaming & semantic JSON/text response validator (Wave A).
// Rejects binary/media, oversized streams, empty bodies, HTML error pages,
// invalid JSON, and unambiguous HTTP 200 soft-errors before capturing funds
// or marking paid credentials delivered.

export const DEFAULT_RESPONSE_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB

export type ResponseFailureCode =
  | 'upstream_empty_response'
  | 'upstream_invalid_json'
  | 'upstream_soft_error'
  | 'upstream_html_error_page'
  | 'unsupported_media_type'
  | 'response_too_large';

export interface ValidateResponseBodyOptions {
  contentType?: string | null;
  expectJson?: boolean;
  allowHtml?: boolean;
  skipSoftErrorCheck?: boolean;
}

export interface ReadAndValidateResponseOptions {
  expectJson?: boolean;
  maxBytes?: number;
  allowHtml?: boolean;
  skipSoftErrorCheck?: boolean;
}

export type BodyValidationResult =
  | { ok: true; parsedJson?: unknown }
  | { ok: false; code: ResponseFailureCode; reason: string; isClientInputError: boolean };

export type ResponseValidationResult =
  | { ok: true; text: string; byteLength: number; contentType: string; parsedJson?: unknown }
  | { ok: false; code: ResponseFailureCode; reason: string; isClientInputError: boolean };

const BINARY_EXACT_TYPES = new Set([
  'application/octet-stream',
  'application/pdf',
  'application/zip',
  'application/gzip'
]);

const BINARY_PREFIXES = ['image/', 'audio/', 'video/', 'font/'];

const SUBSTANTIVE_PAYLOAD_KEYS = [
  'result',
  'data',
  'results',
  'choices',
  'items',
  'output',
  'content',
  'answer'
];

const CLIENT_INPUT_ERROR_CODES = new Set([
  'invalid_params',
  'invalid_request',
  'validation_error',
  'bad_request',
  'missing_required_param',
  'missing_required_parameter',
  'invalid_argument',
  'invalid_input'
]);

const CLIENT_INPUT_ERROR_RE =
  /\b(?:invalid_params|invalid_request|validation_error|bad_request|missing_required_param)\b/i;

const HTML_DOC_RE = /^\s*(?:<!doctype\s+html\b|<html\b)/i;

function normalizeMediaType(contentType: string | null | undefined): string {
  if (typeof contentType !== 'string') return '';
  return contentType.split(';')[0].trim().toLowerCase();
}

function isBinaryMediaType(mediaType: string): boolean {
  if (!mediaType) return false;
  if (BINARY_EXACT_TYPES.has(mediaType)) return true;
  return BINARY_PREFIXES.some((prefix) => mediaType.startsWith(prefix));
}

function isJsonMediaType(mediaType: string): boolean {
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function isSubstantiveValue(val: unknown): boolean {
  if (val === null || val === undefined) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (typeof val === 'number') return Number.isFinite(val);
  if (typeof val === 'boolean') return true;
  if (Array.isArray(val)) return val.length > 0;
  if (isPlainObject(val)) return Object.keys(val).length > 0;
  return false;
}

function hasSubstantivePayload(obj: Record<string, unknown>): boolean {
  for (const key of SUBSTANTIVE_PAYLOAD_KEYS) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && isSubstantiveValue(obj[key])) {
      return true;
    }
  }
  return false;
}

export function parseNumericStatusErrorCode(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val === 0 ? 0 : val;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n)) return null;
    return n === 0 ? 0 : n;
  }
  return null;
}

function isClientInputToken(val: unknown): boolean {
  if (typeof val === 'number') {
    return val === -32600 || val === -32602;
  }
  if (typeof val === 'string') {
    const normalized = val.trim().toLowerCase();
    if (CLIENT_INPUT_ERROR_CODES.has(normalized)) return true;
    if (CLIENT_INPUT_ERROR_RE.test(normalized)) return true;
  }
  return false;
}

function classifyClientInputError(obj: Record<string, unknown>): boolean {
  if (
    isClientInputToken(obj.code) ||
    isClientInputToken(obj.error_code) ||
    isClientInputToken(obj.type) ||
    isClientInputToken(obj.error)
  ) {
    return true;
  }

  if (isPlainObject(obj.error)) {
    const e = obj.error;
    if (
      isClientInputToken(e.code) ||
      isClientInputToken(e.type) ||
      isClientInputToken(e.error_code) ||
      isClientInputToken(e.status)
    ) {
      return true;
    }
  }

  if (Array.isArray(obj.errors)) {
    for (const item of obj.errors) {
      if (isClientInputToken(item)) return true;
      if (isPlainObject(item)) {
        if (isClientInputToken(item.code) || isClientInputToken(item.type)) return true;
        if (isPlainObject(item.extensions) && isClientInputToken(item.extensions.code)) return true;
      }
    }
  }

  if (isPlainObject(obj.status)) {
    const st = obj.status;
    const numericCode = parseNumericStatusErrorCode(st.error_code);
    if (numericCode === 400 || numericCode === 422 || isClientInputToken(st.error_code)) {
      return true;
    }
    const isNonClientNumericCode =
      numericCode !== null &&
      (numericCode === 401 ||
        numericCode === 402 ||
        numericCode === 403 ||
        numericCode === 429 ||
        numericCode >= 500);
    if (!isNonClientNumericCode && isClientInputToken(st.error_message)) {
      return true;
    }
  }

  return false;
}

function detectJsonSoftError(parsed: unknown): { isSoftError: boolean; isClientInputError: boolean } {
  if (!isPlainObject(parsed)) {
    return { isSoftError: false, isClientInputError: false };
  }

  // Partial-success responses carrying substantive payload are valid deliveries
  if (hasSubstantivePayload(parsed)) {
    return { isSoftError: false, isClientInputError: false };
  }

  let softError = false;

  // 1. Explicit `error` field (truthy string, true, or non-null object)
  if (Object.prototype.hasOwnProperty.call(parsed, 'error')) {
    const errVal = parsed.error;
    if (typeof errVal === 'string' && errVal.trim().length > 0) {
      softError = true;
    } else if (errVal === true) {
      softError = true;
    } else if (isPlainObject(errVal) && Object.keys(errVal).length > 0) {
      softError = true;
    }
  }

  // 2. Non-empty `errors` array (e.g. GraphQL `{ data: null, errors: [...] }`)
  if (!softError && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    softError = true;
  }

  // 3. Explicit `ok: false` or `success: false`
  if (!softError && (parsed.ok === false || parsed.success === false)) {
    softError = true;
  }

  // 4. Explicit `status: "error" | "failed"`
  if (!softError && typeof parsed.status === 'string') {
    const st = parsed.status.trim().toLowerCase();
    if (st === 'error' || st === 'failed') {
      softError = true;
    }
  }

  // 5. All-error `statuses` array (e.g. Exa `/contents` `{ results: [], statuses: [{ status: "error", ... }] }`)
  if (
    !softError &&
    Array.isArray(parsed.statuses) &&
    parsed.statuses.length > 0 &&
    parsed.statuses.every((entry) => {
      if (!isPlainObject(entry) || typeof entry.status !== 'string') return false;
      const st = entry.status.trim().toLowerCase();
      return st === 'error' || st === 'failed';
    })
  ) {
    softError = true;
  }

  const statusObj = isPlainObject(parsed.status) ? parsed.status : null;
  const statusErrorCode = statusObj ? parseNumericStatusErrorCode(statusObj.error_code) : null;

  // 6. Nested `status.error_code` (e.g. CoinMarketCap `{ status: { error_code: 400, error_message: "..." }, data: [] }`)
  if (!softError && statusErrorCode !== null && statusErrorCode !== 0) {
    softError = true;
  }

  // 7. Zero-credit empty API status envelope (e.g. CoinMarketCap v3 unknown symbol `{ data: [], status: { error_code: "0", credit_count: 0 } }`)
  if (
    !softError &&
    statusObj !== null &&
    statusErrorCode === 0 &&
    statusObj.credit_count === 0 &&
    Object.prototype.hasOwnProperty.call(parsed, 'data') &&
    ((Array.isArray(parsed.data) && parsed.data.length === 0) ||
      (isPlainObject(parsed.data) && Object.keys(parsed.data).length === 0) ||
      parsed.data === null)
  ) {
    return { isSoftError: true, isClientInputError: true };
  }

  if (!softError) {
    return { isSoftError: false, isClientInputError: false };
  }

  return {
    isSoftError: true,
    isClientInputError: classifyClientInputError(parsed)
  };
}

export function validateResponseBody(
  text: string,
  opts?: ValidateResponseBodyOptions
): BodyValidationResult {
  const mediaType = normalizeMediaType(opts?.contentType);

  if (isBinaryMediaType(mediaType)) {
    return {
      ok: false,
      code: 'unsupported_media_type',
      reason: 'unsupported_media_type',
      isClientInputError: false
    };
  }

  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: 'upstream_empty_response',
      reason: 'upstream_empty_response',
      isClientInputError: false
    };
  }

  if (!opts?.allowHtml) {
    if (mediaType === 'text/html' || mediaType === 'application/xhtml+xml' || HTML_DOC_RE.test(trimmed)) {
      return {
        ok: false,
        code: 'upstream_html_error_page',
        reason: 'upstream_html_error_page',
        isClientInputError: false
      };
    }
  }

  const mustBeJson = isJsonMediaType(mediaType) || opts?.expectJson === true;
  let parsedJson: unknown = undefined;

  if (mustBeJson) {
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      return {
        ok: false,
        code: 'upstream_invalid_json',
        reason: 'upstream_invalid_json',
        isClientInputError: false
      };
    }
  } else if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    // Inspect JSON-shaped bodies sent under text/plain (or missing Content-Type) for soft-errors
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      parsedJson = undefined;
    }
  }

  if (parsedJson !== undefined) {
    if (opts?.skipSoftErrorCheck !== true) {
      const check = detectJsonSoftError(parsedJson);
      if (check.isSoftError) {
        return {
          ok: false,
          code: 'upstream_soft_error',
          reason: 'upstream_soft_error',
          isClientInputError: check.isClientInputError
        };
      }
    }
    return { ok: true, parsedJson };
  }

  return { ok: true };
}

async function cancelBodyQuietly(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // ignore cleanup errors
  }
}

export async function readAndValidateResponse(
  res: Response,
  opts?: ReadAndValidateResponseOptions
): Promise<ResponseValidationResult> {
  const rawContentType = res.headers.get('content-type') ?? '';
  const mediaType = normalizeMediaType(rawContentType);

  if (isBinaryMediaType(mediaType)) {
    await cancelBodyQuietly(res);
    return {
      ok: false,
      code: 'unsupported_media_type',
      reason: 'unsupported_media_type',
      isClientInputError: false
    };
  }

  const maxBytes =
    typeof opts?.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : DEFAULT_RESPONSE_MAX_BYTES;

  const clHeader = res.headers.get('content-length');
  if (clHeader !== null && clHeader.trim() !== '') {
    const declared = Number(clHeader.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await cancelBodyQuietly(res);
      return {
        ok: false,
        code: 'response_too_large',
        reason: 'response_too_large',
        isClientInputError: false
      };
    }
  }

  let text: string;
  let byteLength: number;

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let completed = false;
    try {
      while (true) {
        const readResult = await reader.read();
        if (readResult.done) {
          completed = true;
          break;
        }
        const value = readResult.value;
        const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return {
            ok: false,
            code: 'response_too_large',
            reason: 'response_too_large',
            isClientInputError: false
          };
        }
        chunks.push(chunk);
      }
    } finally {
      if (!completed) {
        await reader.cancel().catch(() => {});
      } else {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    }
    text = Buffer.concat(chunks).toString('utf8');
    byteLength = totalBytes;
  } else {
    text = await res.text();
    byteLength = Buffer.byteLength(text, 'utf8');
    if (byteLength > maxBytes) {
      return {
        ok: false,
        code: 'response_too_large',
        reason: 'response_too_large',
        isClientInputError: false
      };
    }
  }

  const bodyCheck = validateResponseBody(text, {
    contentType: rawContentType,
    expectJson: opts?.expectJson,
    allowHtml: opts?.allowHtml,
    skipSoftErrorCheck: opts?.skipSoftErrorCheck
  });

  if (!bodyCheck.ok) {
    return bodyCheck;
  }

  return {
    ok: true,
    text,
    byteLength,
    contentType: rawContentType,
    ...(bodyCheck.parsedJson !== undefined ? { parsedJson: bodyCheck.parsedJson } : {})
  };
}
