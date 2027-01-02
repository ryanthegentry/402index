import { randomUUID } from 'node:crypto';
import dns from 'node:dns';
import { isIPv4, isIPv6 } from 'node:net';
import {
  isBlockedHostname,
  isPrivateIp,
  type DnsLookupEntry,
  type ResolveDnsFn
} from './vendors/safe-fetch.js';
import { isForbiddenPrivacyHeaderName } from './privacy/headers.js';
import type { StructuredParams, UpstreamRequest } from './routes/index.js';

export const MAX_SCHEMA_DEPTH = 16;
export const MAX_COMBINATOR_BRANCHES = 32;
export const MAX_SCHEMA_EVAL_STEPS = 4096;

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT']);
const FORBIDDEN_PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const RFC7230_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHAR_RE = /[\r\n\u0000-\u001F\u007F]/;

const FORBIDDEN_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'payment-signature',
  'x-payment',
  'payment-authorization',
  'host',
  'cookie',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'te',
  'trailer',
  'keep-alive',
  'idempotency-key'
]);

const SINGLE_COLON_SEG_RE = /^:([A-Za-z_][A-Za-z0-9_-]*)$/;
const CATCHALL_COLON_SEG_RE = /^:([A-Za-z_][A-Za-z0-9_-]*)\+$/;
const BRACED_SEG_RE = /^(?:\{|%7[Bb])([A-Za-z_][A-Za-z0-9_-]*)(?:\}|%7[Dd])$/;

export type RequestBuildErrorCode = 'VALIDATION_ERROR' | 'SSRF_BLOCKED' | 'SELF_ROUTING_BLOCKED';

export class RequestBuildError extends Error {
  readonly code: RequestBuildErrorCode;
  readonly details?: unknown;

  constructor(code: RequestBuildErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'RequestBuildError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export interface EndpointDescriptor {
  url: string;
  httpMethod?: string | null;
  inputSchema?: Record<string, unknown> | null;
}

export interface BuildUpstreamRequestInput {
  input?: string;
  params?: StructuredParams;
}

export interface BuildUpstreamRequestOptions {
  resolveDns?: ResolveDnsFn;
  generateIdempotencyKey?: () => string;
}

const defaultResolveDns: ResolveDnsFn = async (hostname: string) => {
  const results = await dns.promises.lookup(hostname, { all: true });
  return Array.isArray(results) ? results : [results];
};

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function isScalar(val: unknown): val is string | number | boolean {
  if (typeof val === 'string' || typeof val === 'boolean') return true;
  if (typeof val === 'number' && Number.isFinite(val)) return true;
  return false;
}

function assertCleanStructure(value: unknown, depth: number, label: string): void {
  if (depth > MAX_SCHEMA_DEPTH) {
    throw new RequestBuildError('VALIDATION_ERROR', `${label} exceeds maximum nesting depth (${MAX_SCHEMA_DEPTH})`);
  }
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertCleanStructure(value[i], depth + 1, label);
    }
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
      throw new RequestBuildError('VALIDATION_ERROR', `${label} contains forbidden key "${key}"`);
    }
    assertCleanStructure((value as Record<string, unknown>)[key], depth + 1, label);
  }
}

function deepEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (depth > MAX_SCHEMA_DEPTH) return false;
  if (Object.is(a, b)) return true;
  if (typeof a === 'number' && typeof b === 'number' && a === 0 && b === 0) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!hasOwn(bObj, k) || !deepEqual(aObj[k], bObj[k], depth + 1)) return false;
  }
  return true;
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
    default:
      return true;
  }
}

type SchemaEvalResult = { ok: true } | { ok: false; fatal: boolean; message: string };

interface SchemaEvalState {
  steps: number;
}

function prevalidateCombinator(
  branches: unknown,
  keyword: 'anyOf' | 'oneOf',
  path: string
): SchemaEvalResult | null {
  if (!Array.isArray(branches)) {
    return { ok: false, fatal: true, message: `${path} ${keyword} must be a non-empty array` };
  }
  if (branches.length === 0) {
    return { ok: false, fatal: true, message: `${path} ${keyword} must not be empty` };
  }
  if (branches.length > MAX_COMBINATOR_BRANCHES) {
    return {
      ok: false,
      fatal: true,
      message: `${path} ${keyword} exceeds maximum branch count (${MAX_COMBINATOR_BRANCHES})`
    };
  }
  for (let i = 0; i < branches.length; i++) {
    const branch = branches[i];
    if (typeof branch !== 'boolean' && !isPlainObject(branch)) {
      return {
        ok: false,
        fatal: true,
        message: `${path} ${keyword}[${i}] must be a schema object or boolean`
      };
    }
  }
  return null;
}

function evalCombinatorBranch(
  value: unknown,
  branch: boolean | Record<string, unknown>,
  path: string,
  depth: number,
  state: SchemaEvalState
): SchemaEvalResult {
  if (typeof branch === 'boolean') {
    state.steps += 1;
    if (state.steps > MAX_SCHEMA_EVAL_STEPS) {
      return { ok: false, fatal: true, message: `Schema validation step budget exceeded at ${path}` };
    }
    if (depth > MAX_SCHEMA_DEPTH) {
      return { ok: false, fatal: true, message: `Schema validation depth exceeded at ${path}` };
    }
    return branch
      ? { ok: true }
      : { ok: false, fatal: false, message: `${path} rejected by false sub-schema` };
  }
  return evalJsonSchema(value, branch, path, depth, state);
}

function evalJsonSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  depth: number,
  state: SchemaEvalState
): SchemaEvalResult {
  state.steps += 1;
  if (state.steps > MAX_SCHEMA_EVAL_STEPS) {
    return { ok: false, fatal: true, message: `Schema validation step budget exceeded at ${path}` };
  }
  if (depth > MAX_SCHEMA_DEPTH) {
    return { ok: false, fatal: true, message: `Schema validation depth exceeded at ${path}` };
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type)
      ? schema.type.filter((t): t is string => typeof t === 'string')
      : typeof schema.type === 'string'
        ? [schema.type]
        : [];
    if (allowedTypes.length > 0 && !allowedTypes.some((t) => matchesJsonType(value, t))) {
      return {
        ok: false,
        fatal: false,
        message: `${path} must match type ${allowedTypes.join(' | ')}`
      };
    }
  }

  if (hasOwn(schema, 'const')) {
    if (!deepEqual(value, schema.const)) {
      return { ok: false, fatal: false, message: `${path} must equal constant value` };
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((candidate) => deepEqual(value, candidate))) {
      return { ok: false, fatal: false, message: `${path} must be one of the allowed enum values` };
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && Number.isFinite(schema.minimum)) {
      if (schema.exclusiveMinimum === true) {
        if (value <= schema.minimum) {
          return { ok: false, fatal: false, message: `${path} must be > ${schema.minimum}` };
        }
      } else if (value < schema.minimum) {
        return { ok: false, fatal: false, message: `${path} must be >= ${schema.minimum}` };
      }
    }
    if (typeof schema.maximum === 'number' && Number.isFinite(schema.maximum)) {
      if (schema.exclusiveMaximum === true) {
        if (value >= schema.maximum) {
          return { ok: false, fatal: false, message: `${path} must be < ${schema.maximum}` };
        }
      } else if (value > schema.maximum) {
        return { ok: false, fatal: false, message: `${path} must be <= ${schema.maximum}` };
      }
    }
    if (typeof schema.exclusiveMinimum === 'number' && Number.isFinite(schema.exclusiveMinimum)) {
      if (value <= schema.exclusiveMinimum) {
        return { ok: false, fatal: false, message: `${path} must be > ${schema.exclusiveMinimum}` };
      }
    }
    if (typeof schema.exclusiveMaximum === 'number' && Number.isFinite(schema.exclusiveMaximum)) {
      if (value >= schema.exclusiveMaximum) {
        return { ok: false, fatal: false, message: `${path} must be < ${schema.exclusiveMaximum}` };
      }
    }
  }

  if (typeof value === 'string') {
    // Intentionally NEVER execute schema.pattern via RegExp (ReDoS immunity)
    const charLen = [...value].length;
    if (typeof schema.minLength === 'number' && Number.isFinite(schema.minLength) && charLen < schema.minLength) {
      return { ok: false, fatal: false, message: `${path} length must be >= ${schema.minLength}` };
    }
    if (typeof schema.maxLength === 'number' && Number.isFinite(schema.maxLength) && charLen > schema.maxLength) {
      return { ok: false, fatal: false, message: `${path} length must be <= ${schema.maxLength}` };
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && Number.isFinite(schema.minItems) && value.length < schema.minItems) {
      return { ok: false, fatal: false, message: `${path} must have at least ${schema.minItems} items` };
    }
    if (typeof schema.maxItems === 'number' && Number.isFinite(schema.maxItems) && value.length > schema.maxItems) {
      return { ok: false, fatal: false, message: `${path} must have at most ${schema.maxItems} items` };
    }
    if (isPlainObject(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        const res = evalJsonSchema(value[i], schema.items, `${path}[${i}]`, depth + 1, state);
        if (!res.ok) return res;
      }
    }
  }

  if (isPlainObject(value)) {
    if (typeof schema.minProperties === 'number' && Number.isFinite(schema.minProperties)) {
      let definedCount = 0;
      for (const key of Object.keys(value)) {
        if (value[key] !== undefined) definedCount += 1;
      }
      if (definedCount < schema.minProperties) {
        return {
          ok: false,
          fatal: false,
          message: `${path} must have at least ${schema.minProperties} properties`
        };
      }
    }

    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey !== 'string') continue;
        if (!hasOwn(value, reqKey) || value[reqKey] === undefined) {
          return { ok: false, fatal: false, message: `Missing required parameter "${reqKey}"` };
        }
      }
    }

    const props = isPlainObject(schema.properties) ? schema.properties : null;
    for (const key of Object.keys(value)) {
      const propVal = value[key];
      if (propVal === undefined) continue;
      if (props && hasOwn(props, key)) {
        const propSchema = props[key];
        if (isPlainObject(propSchema)) {
          const res = evalJsonSchema(propVal, propSchema, `${path}.${key}`, depth + 1, state);
          if (!res.ok) return res;
        }
      } else if (schema.additionalProperties === false) {
        return { ok: false, fatal: false, message: `Unexpected parameter "${key}"` };
      } else if (isPlainObject(schema.additionalProperties)) {
        const res = evalJsonSchema(propVal, schema.additionalProperties, `${path}.${key}`, depth + 1, state);
        if (!res.ok) return res;
      }
    }
  }

  if (hasOwn(schema, 'anyOf') && schema.anyOf !== undefined) {
    const preErr = prevalidateCombinator(schema.anyOf, 'anyOf', path);
    if (preErr) return preErr;
    const branches = schema.anyOf as Array<boolean | Record<string, unknown>>;
    let matched = false;
    for (const branch of branches) {
      const res = evalCombinatorBranch(value, branch, path, depth + 1, state);
      if (!res.ok && res.fatal) return res;
      if (res.ok) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return { ok: false, fatal: false, message: `${path} must match at least one anyOf schema` };
    }
  }

  if (hasOwn(schema, 'oneOf') && schema.oneOf !== undefined) {
    const preErr = prevalidateCombinator(schema.oneOf, 'oneOf', path);
    if (preErr) return preErr;
    const branches = schema.oneOf as Array<boolean | Record<string, unknown>>;
    let matched = 0;
    for (const branch of branches) {
      const res = evalCombinatorBranch(value, branch, path, depth + 1, state);
      if (!res.ok && res.fatal) return res;
      if (res.ok) matched += 1;
    }
    if (matched === 0) {
      return { ok: false, fatal: false, message: `${path} must match exactly one oneOf schema (matched 0)` };
    }
    if (matched > 1) {
      return { ok: false, fatal: false, message: `${path} must match exactly one oneOf schema (matched ${matched})` };
    }
  }

  return { ok: true };
}

export function validateJsonSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path = '$'
): void {
  const res = evalJsonSchema(value, schema, path, 0, { steps: 0 });
  if (!res.ok) {
    throw new RequestBuildError('VALIDATION_ERROR', res.message);
  }
}

function isForbiddenHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  if (FORBIDDEN_HEADERS.has(lower) || lower === 'user-agent') return true;
  if (isForbiddenPrivacyHeaderName(lower)) return true;
  if (lower.startsWith('x-forwarded-') || lower.startsWith('proxy-') || lower.startsWith('x-402-')) return true;
  return false;
}

function encodeSinglePathParam(name: string, rawVal: unknown): string {
  if (!isScalar(rawVal)) {
    throw new RequestBuildError('VALIDATION_ERROR', `Path parameter "${name}" must be a scalar value`);
  }
  const str = String(rawVal);
  if (
    str.length === 0 ||
    str === '.' ||
    str === '..' ||
    str.includes('/') ||
    str.includes('\\') ||
    CONTROL_CHAR_RE.test(str)
  ) {
    throw new RequestBuildError('VALIDATION_ERROR', `Path parameter "${name}" contains disallowed characters or traversal`);
  }
  return encodeURIComponent(str);
}

function encodeCatchAllPathParam(name: string, rawVal: unknown): string {
  if (!isScalar(rawVal)) {
    throw new RequestBuildError('VALIDATION_ERROR', `Path parameter "${name}" must be a scalar value`);
  }
  const str = String(rawVal);
  if (str.length === 0 || str.startsWith('/') || str.endsWith('/') || str.includes('\\') || CONTROL_CHAR_RE.test(str)) {
    throw new RequestBuildError('VALIDATION_ERROR', `Path parameter "${name}" contains disallowed characters or traversal`);
  }
  const parts = str.split('/');
  if (parts.length === 0) {
    throw new RequestBuildError('VALIDATION_ERROR', `Path parameter "${name}" must not be empty`);
  }
  const encoded: string[] = [];
  for (const part of parts) {
    if (part.length === 0 || part === '.' || part === '..') {
      throw new RequestBuildError('VALIDATION_ERROR', `Path parameter "${name}" contains invalid path segment`);
    }
    encoded.push(encodeURIComponent(part));
  }
  return encoded.join('/');
}

/**
 * Synchronous static URL validation (zero DNS lookups). Allows only http:/https:
 * schemes, rejects empty/unparseable URLs, userinfo, blocked hostnames, and
 * private/reserved IP literals.
 */
export function parseAndValidateStaticUpstreamUrl(rawUrl: string): URL {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new RequestBuildError('SSRF_BLOCKED', 'Upstream URL must be a non-empty string');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new RequestBuildError('SSRF_BLOCKED', 'Invalid upstream URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RequestBuildError('SSRF_BLOCKED', `Unsupported upstream URL scheme "${parsed.protocol}"`);
  }
  if (parsed.username || parsed.password) {
    throw new RequestBuildError('SSRF_BLOCKED', 'Upstream URL must not contain userinfo');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!host || isBlockedHostname(host)) {
    throw new RequestBuildError('SSRF_BLOCKED', 'Upstream URL hostname is blocked');
  }

  if (isIPv4(host) || isIPv6(host) || host.includes(':')) {
    if (isPrivateIp(host)) {
      throw new RequestBuildError('SSRF_BLOCKED', 'Upstream URL targets a private or reserved IP');
    }
  }

  return parsed;
}

/**
 * Fail-closed SSRF guard for upstream URLs. Allows only http:/https: on public
 * non-private hosts, rejecting userinfo, blocked hostnames, private/reserved IPs,
 * and failed/empty/private DNS answers.
 */
export async function assertSafeUpstreamUrl(
  rawUrl: string,
  opts?: { resolveDns?: ResolveDnsFn }
): Promise<URL> {
  const parsed = parseAndValidateStaticUpstreamUrl(rawUrl);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');

  if (isIPv4(host) || isIPv6(host) || host.includes(':')) {
    return parsed;
  }

  const resolveDns = opts?.resolveDns ?? defaultResolveDns;
  let records: DnsLookupEntry[];
  try {
    const resolved = await resolveDns(host);
    records = Array.isArray(resolved) ? resolved : [];
  } catch {
    throw new RequestBuildError('SSRF_BLOCKED', 'Upstream DNS resolution failed');
  }

  if (records.length === 0) {
    throw new RequestBuildError('SSRF_BLOCKED', 'Upstream DNS resolution returned no addresses');
  }

  for (const rec of records) {
    const address = typeof rec === 'string' ? rec : rec?.address;
    if (!address || isPrivateIp(address)) {
      throw new RequestBuildError('SSRF_BLOCKED', 'Upstream hostname resolved to a private or reserved IP');
    }
  }

  return parsed;
}

export async function buildUpstreamRequest(
  endpoint: EndpointDescriptor,
  input: BuildUpstreamRequestInput,
  opts?: BuildUpstreamRequestOptions
): Promise<UpstreamRequest> {
  if (input.input !== undefined && input.params !== undefined) {
    throw new RequestBuildError('VALIDATION_ERROR', 'Provide either input or params, not both');
  }

  const method = (endpoint.httpMethod?.trim() || 'GET').toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    throw new RequestBuildError('VALIDATION_ERROR', `Unsupported HTTP method "${method}"`);
  }

  const generateIdempotencyKey = opts?.generateIdempotencyKey ?? randomUUID;

  // Legacy input: string compatibility path
  if (input.params === undefined && typeof input.input === 'string') {
    const originalUrl = await assertSafeUpstreamUrl(endpoint.url, { resolveDns: opts?.resolveDns });
    if (method === 'PUT') {
      throw new RequestBuildError('VALIDATION_ERROR', 'PUT endpoints require structured params');
    }
    const baseUrlStr = endpoint.url.trim();
    if (method === 'POST') {
      return {
        url: baseUrlStr,
        method: 'POST',
        body: JSON.stringify({ messages: [{ role: 'user', content: input.input }], max_tokens: 4000 }),
        rawInput: input.input,
        idempotencyKey: generateIdempotencyKey()
      };
    }
    const sep = baseUrlStr.includes('?') ? '&' : '?';
    const finalUrl = `${baseUrlStr}${sep}prompt=${encodeURIComponent(input.input)}`;
    if (new URL(finalUrl).origin !== originalUrl.origin) {
      throw new RequestBuildError('SSRF_BLOCKED', 'Upstream URL origin changed unexpectedly');
    }
    return {
      url: finalUrl,
      method: 'GET',
      rawInput: input.input
    };
  }

  // Structured params path: run static URL validation + schema/path/header/query/body
  // validation synchronously before awaiting DNS resolution.
  const originalUrl = parseAndValidateStaticUpstreamUrl(endpoint.url);

  const rawParams = input.params ?? {};
  const isArrayParams = Array.isArray(rawParams);
  if (!isPlainObject(rawParams) && !isArrayParams) {
    throw new RequestBuildError('VALIDATION_ERROR', 'params must be a plain object or array');
  }
  assertCleanStructure(rawParams, 0, 'params');

  const inputSchema =
    endpoint.inputSchema && isPlainObject(endpoint.inputSchema) ? endpoint.inputSchema : null;
  const parsedUrl = new URL(originalUrl.toString());
  const headers: Record<string, string> = {};
  let body: string | undefined;

  if (isArrayParams) {
    if (method !== 'POST' && method !== 'PUT') {
      throw new RequestBuildError('VALIDATION_ERROR', `Top-level array params are only allowed for POST/PUT, not ${method}`);
    }
    const schemaAllowsArray =
      inputSchema !== null &&
      (inputSchema.type === 'array' ||
        (Array.isArray(inputSchema.type) && inputSchema.type.includes('array')));
    if (!schemaAllowsArray) {
      throw new RequestBuildError(
        'VALIDATION_ERROR',
        'Top-level array params require an endpoint input_schema whose type explicitly permits "array"'
      );
    }
    assertCleanStructure(inputSchema, 0, 'input_schema');
    validateJsonSchema(rawParams, inputSchema, '$');

    const segments = parsedUrl.pathname.split('/');
    for (const seg of segments) {
      if (!seg) continue;
      if (CATCHALL_COLON_SEG_RE.test(seg) || SINGLE_COLON_SEG_RE.test(seg) || BRACED_SEG_RE.test(seg)) {
        throw new RequestBuildError(
          'VALIDATION_ERROR',
          `Top-level array params cannot bind path template segment "${seg}"`
        );
      }
    }

    body = JSON.stringify(rawParams);
  } else {
    if (inputSchema) {
      assertCleanStructure(inputSchema, 0, 'input_schema');
      validateJsonSchema(rawParams, inputSchema, '$');
    }

    const consumed = new Set<string>();

    // 1. Path template binding (strictly anchored to pathname segments)
    const segments = parsedUrl.pathname.split('/');
    let pathChanged = false;
    const boundSegments = segments.map((seg) => {
      if (!seg) return seg;
      const catchAllMatch = CATCHALL_COLON_SEG_RE.exec(seg);
      if (catchAllMatch) {
        const name = catchAllMatch[1];
        if (!hasOwn(rawParams, name) || rawParams[name] === undefined || rawParams[name] === null) {
          throw new RequestBuildError('VALIDATION_ERROR', `Missing required path parameter "${name}"`);
        }
        consumed.add(name);
        pathChanged = true;
        return encodeCatchAllPathParam(name, rawParams[name]);
      }
      const singleMatch = SINGLE_COLON_SEG_RE.exec(seg) ?? BRACED_SEG_RE.exec(seg);
      if (singleMatch) {
        const name = singleMatch[1];
        if (!hasOwn(rawParams, name) || rawParams[name] === undefined || rawParams[name] === null) {
          throw new RequestBuildError('VALIDATION_ERROR', `Missing required path parameter "${name}"`);
        }
        consumed.add(name);
        pathChanged = true;
        return encodeSinglePathParam(name, rawParams[name]);
      }
      return seg;
    });

    if (pathChanged) {
      const newPath = boundSegments.join('/');
      if (!newPath.startsWith('/') || newPath.startsWith('//')) {
        throw new RequestBuildError('SSRF_BLOCKED', 'Bound pathname is invalid');
      }
      parsedUrl.pathname = newPath;
      if (new URL(parsedUrl.toString()).origin !== originalUrl.origin) {
        throw new RequestBuildError('SSRF_BLOCKED', 'Path substitution caused URL origin drift');
      }
    }

    // 2. Safe header binding
    const declaredHeaders = new Map<string, string>();
    const schemaProps = inputSchema && isPlainObject(inputSchema.properties) ? inputSchema.properties : null;
    if (schemaProps) {
      for (const [propKey, propVal] of Object.entries(schemaProps)) {
        if (isPlainObject(propVal) && propVal.in === 'header') {
          const headerName =
            typeof propVal.headerName === 'string' && propVal.headerName.trim().length > 0
              ? propVal.headerName.trim()
              : propKey;
          declaredHeaders.set(propKey, headerName);
        }
      }
    }
    const schemaHeaderParams =
      inputSchema && isPlainObject(inputSchema.headerParams) ? inputSchema.headerParams : null;
    if (schemaHeaderParams) {
      for (const headerKey of Object.keys(schemaHeaderParams)) {
        if (!declaredHeaders.has(headerKey)) {
          declaredHeaders.set(headerKey, headerKey);
        }
      }
    }

    for (const [paramKey, headerName] of declaredHeaders.entries()) {
      if (consumed.has(paramKey)) continue;
      if (!hasOwn(rawParams, paramKey) || rawParams[paramKey] === undefined) continue;
      if (!RFC7230_TOKEN_RE.test(headerName)) {
        throw new RequestBuildError('VALIDATION_ERROR', `Invalid header name "${headerName}"`);
      }
      if (isForbiddenHeaderName(headerName)) {
        throw new RequestBuildError('VALIDATION_ERROR', `Header "${headerName}" is forbidden`);
      }
      const val = rawParams[paramKey];
      if (!isScalar(val)) {
        throw new RequestBuildError('VALIDATION_ERROR', `Header parameter "${paramKey}" must be a scalar value`);
      }
      const strVal = String(val);
      if (CONTROL_CHAR_RE.test(strVal)) {
        throw new RequestBuildError('VALIDATION_ERROR', `Header parameter "${paramKey}" contains disallowed control characters`);
      }
      headers[headerName] = strVal;
      consumed.add(paramKey);
    }

    // 3. Query params (all remaining on GET; explicitly declared query params on POST/PUT)
    const schemaQueryParams =
      inputSchema && isPlainObject(inputSchema.queryParams) ? inputSchema.queryParams : null;

    const queryKeys: string[] = [];
    for (const key of Object.keys(rawParams)) {
      if (consumed.has(key) || rawParams[key] === undefined) continue;
      if (method === 'GET') {
        queryKeys.push(key);
      } else {
        const propSchema = schemaProps && hasOwn(schemaProps, key) ? schemaProps[key] : null;
        const declaredInQuery =
          (isPlainObject(propSchema) && propSchema.in === 'query') ||
          Boolean(schemaQueryParams && hasOwn(schemaQueryParams, key));
        if (declaredInQuery) {
          queryKeys.push(key);
        }
      }
    }
    queryKeys.sort();

    for (const key of queryKeys) {
      const val = rawParams[key];
      parsedUrl.searchParams.delete(key);
      if (isScalar(val)) {
        parsedUrl.searchParams.append(key, String(val));
      } else if (Array.isArray(val)) {
        for (const item of val) {
          if (!isScalar(item)) {
            throw new RequestBuildError(
              'VALIDATION_ERROR',
              `Query parameter "${key}" array must contain only scalar values`
            );
          }
          parsedUrl.searchParams.append(key, String(item));
        }
      } else {
        throw new RequestBuildError(
          'VALIDATION_ERROR',
          `Query parameter "${key}" must be a scalar or array of scalars`
        );
      }
      consumed.add(key);
    }

    // 4. JSON body on POST / PUT
    if (method === 'POST' || method === 'PUT') {
      const bodyObj: Record<string, unknown> = {};
      for (const key of Object.keys(rawParams)) {
        if (consumed.has(key) || rawParams[key] === undefined) continue;
        bodyObj[key] = rawParams[key];
      }
      body = JSON.stringify(bodyObj);
    }
  }

  const finalUrlStr = parsedUrl.toString();
  if (new URL(finalUrlStr).origin !== originalUrl.origin) {
    throw new RequestBuildError('SSRF_BLOCKED', 'Compiled URL origin does not match endpoint origin');
  }

  // Async DNS + SSRF verification runs only after static URL & structured request validation pass
  await assertSafeUpstreamUrl(endpoint.url, { resolveDns: opts?.resolveDns });

  let idempotencyKey: string | undefined;
  if (method === 'POST' || method === 'PUT') {
    idempotencyKey = generateIdempotencyKey();
  }

  return {
    url: finalUrlStr,
    method,
    ...(body !== undefined ? { body } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    params: rawParams
  };
}
