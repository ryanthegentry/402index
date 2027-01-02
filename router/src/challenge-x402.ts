import { getAddress as checksumAddress, isAddress } from 'viem';
import type { PaymentRequest } from './settlement/index.js';

// Parses x402 v2 (`Payment-Required` base64/base64url JSON header) and x402 v1
// (402 JSON body or header with `maxAmountRequired` and `"base"` network alias)
// into the rail-agnostic PaymentRequest. Preserves `extra` verbatim so dynamic
// EIP-712 domain parameters (`name`, `version`) are never hardcoded.

export const BASE_X402_NETWORK = 'eip155:8453';
export const BASE_USDC_ADDRESS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const EVM_ADDRESS_HEX_RE = /^0x[0-9a-fA-F]{40}$/;
const POSITIVE_INT_RE = /^[0-9]+$/;
const SAFE_TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const MAX_CHALLENGE_BYTES = 64 * 1024;
const MAX_RESPONSE_HEADER_BYTES = 16 * 1024;
const MAX_UPSTREAM_ERROR_CODEPOINTS = 160;
const ANSI_CSI_RE = /\u001B\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g;
const ANSI_ESC_2BYTE_RE = /\u001B[@-Z\\-_]/g;
const LINE_WS_CONTROL_RE = /[\r\n\t\v\f\u0085\u2028\u2029]/g;
const C0_DEL_C1_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/g;
const BIDI_CONTROL_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

export class X402ParseError extends Error {
  code: 'MALFORMED' | 'NO_SETTLEABLE_NETWORK';
  constructor(code: X402ParseError['code'], message: string) {
    super(message);
    this.name = 'X402ParseError';
    this.code = code;
  }
}

export interface X402AcceptsEntry {
  scheme?: string;
  network?: string;
  asset?: string;
  amount?: string;
  maxAmountRequired?: string;
  payTo?: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
}

export interface ParsedX402 extends PaymentRequest {
  rail: 'x402';
  amountSats: null;
  amountUsd: number;
  credential: 'x402-v1' | 'x402-v2';
  extra?: Record<string, unknown>;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function sanitizeUpstreamErrorMessage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_ESC_2BYTE_RE, '')
    .replace(LINE_WS_CONTROL_RE, ' ')
    .replace(C0_DEL_C1_CONTROL_RE, '')
    .replace(BIDI_CONTROL_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  const cps = [...cleaned];
  return cps.length > MAX_UPSTREAM_ERROR_CODEPOINTS
    ? cps.slice(0, MAX_UPSTREAM_ERROR_CODEPOINTS).join('')
    : cleaned;
}

function formatNoSettleableNetworkMessage(offered: string, rawError: unknown): string {
  const base = `no accepts entry on a settleable network (offered: ${offered})`;
  const upstreamError = sanitizeUpstreamErrorMessage(rawError);
  return upstreamError ? `${base}: ${upstreamError}` : base;
}

function decodeBase64Flexible(raw: string): string {
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (!cleaned || Buffer.byteLength(cleaned, 'utf8') > MAX_CHALLENGE_BYTES) {
    throw new Error('empty or oversized base64 payload');
  }
  const normalized = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 === 1) {
    throw new Error('invalid base64 alphabet');
  }
  const pad = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(pad, 'base64').toString('utf8');
}

export function normalizeX402Network(network: string | undefined): string {
  if (typeof network !== 'string') return '';
  const trimmed = network.trim();
  if (trimmed.toLowerCase() === 'base') return BASE_X402_NETWORK;
  return trimmed;
}

function validateEvmAddress(raw: unknown, label: string, { disallowZero = false } = {}): `0x${string}` {
  if (typeof raw !== 'string') {
    throw new X402ParseError('MALFORMED', `x402 ${label} must be a string`);
  }
  const trimmed = raw.trim();
  if (!EVM_ADDRESS_HEX_RE.test(trimmed) || !isAddress(trimmed, { strict: false })) {
    throw new X402ParseError('MALFORMED', `x402 ${label} is not a valid EVM address`);
  }
  const checked = checksumAddress(trimmed);
  if (disallowZero && checked.toLowerCase() === ZERO_ADDRESS) {
    throw new X402ParseError('MALFORMED', `x402 ${label} must not be the zero address`);
  }
  return checked;
}

function parseX402Object(
  decoded: unknown,
  opts: { networks: string[]; nowMs?: number }
): ParsedX402 {
  if (!isPlainObject(decoded)) {
    throw new X402ParseError('MALFORMED', 'x402 challenge payload must be a JSON object');
  }
  const acceptsRaw = decoded.accepts;
  if (!Array.isArray(acceptsRaw) || acceptsRaw.length === 0) {
    throw new X402ParseError(
      'NO_SETTLEABLE_NETWORK',
      formatNoSettleableNetworkMessage('none', decoded.error)
    );
  }

  const wantedNetworks = new Set(opts.networks.map((n) => normalizeX402Network(n)));
  const accepts = acceptsRaw.filter((item): item is X402AcceptsEntry => isPlainObject(item));
  const networkMatches = accepts.filter((a) => {
    const normalized = normalizeX402Network(a.network);
    return normalized.length > 0 && wantedNetworks.has(normalized);
  });

  if (networkMatches.length === 0) {
    const offered = accepts.map((a) => a.network).filter(Boolean).join(', ') || 'none';
    throw new X402ParseError(
      'NO_SETTLEABLE_NETWORK',
      formatNoSettleableNetworkMessage(offered, decoded.error)
    );
  }

  const entry = networkMatches.find((a) => {
    if (a.scheme !== 'exact') return false;
    if (typeof a.asset !== 'string' || !a.asset.trim()) return false;
    const normNet = normalizeX402Network(a.network);
    if (normNet === BASE_X402_NETWORK) {
      const trimmedAsset = a.asset.trim();
      if (!EVM_ADDRESS_HEX_RE.test(trimmedAsset) || !isAddress(trimmedAsset, { strict: false })) {
        return false;
      }
      return trimmedAsset.toLowerCase() === BASE_USDC_ADDRESS.toLowerCase();
    }
    return true;
  });

  if (!entry) {
    const first = networkMatches[0];
    if (first.scheme !== 'exact') {
      throw new X402ParseError(
        'MALFORMED',
        `unsupported x402 scheme "${String(first.scheme ?? '')}" (expected "exact")`
      );
    }
    throw new X402ParseError(
      'MALFORMED',
      `unsupported x402 asset "${String(first.asset ?? '')}" (expected Base USDC)`
    );
  }

  const normalizedNetwork = normalizeX402Network(entry.network);
  const isV1 =
    decoded.x402Version === 1 ||
    (typeof entry.maxAmountRequired === 'string' && typeof entry.amount !== 'string') ||
    (typeof entry.network === 'string' && entry.network.trim().toLowerCase() === 'base');

  const rawAmount = typeof entry.amount === 'string' ? entry.amount : entry.maxAmountRequired;
  if (typeof rawAmount !== 'string' || !POSITIVE_INT_RE.test(rawAmount.trim())) {
    throw new X402ParseError('MALFORMED', 'accepts entry missing valid positive integer amount');
  }
  const amountStr = rawAmount.trim();
  const amountUnits = BigInt(amountStr);
  if (amountUnits <= 0n) {
    throw new X402ParseError('MALFORMED', 'accepts entry amount must be > 0');
  }

  if (typeof entry.asset !== 'string' || !entry.asset.trim()) {
    throw new X402ParseError('MALFORMED', 'accepts entry missing asset');
  }

  let asset = entry.asset.trim();
  let payTo: string | null = typeof entry.payTo === 'string' ? entry.payTo.trim() : null;
  if (normalizedNetwork === BASE_X402_NETWORK) {
    asset = validateEvmAddress(asset, 'asset');
    if (asset.toLowerCase() !== BASE_USDC_ADDRESS.toLowerCase()) {
      throw new X402ParseError('MALFORMED', `unsupported Base x402 asset "${asset}" (expected Base USDC)`);
    }
    payTo = validateEvmAddress(payTo, 'payTo', { disallowZero: true });
  } else if (payTo !== null && payTo.length === 0) {
    payTo = null;
  }

  const amountUsd = Number(amountUnits) / 1_000_000;
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
    throw new X402ParseError('MALFORMED', 'accepts entry amount overflows finite USD representation');
  }

  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  let expiresAt: number | null = null;
  if (entry.maxTimeoutSeconds !== undefined && entry.maxTimeoutSeconds !== null) {
    if (
      typeof entry.maxTimeoutSeconds !== 'number' ||
      !Number.isFinite(entry.maxTimeoutSeconds) ||
      entry.maxTimeoutSeconds <= 0
    ) {
      throw new X402ParseError('MALFORMED', 'accepts entry maxTimeoutSeconds must be a positive number');
    }
    expiresAt = nowMs + Math.floor(entry.maxTimeoutSeconds * 1000);
  }

  const extra = isPlainObject(entry.extra) ? { ...entry.extra } : undefined;
  const resource = isPlainObject(decoded.resource) ? decoded.resource : undefined;
  const canonicalRaw = resource
    ? JSON.stringify({ x402Version: isV1 ? 1 : 2, accepted: entry, resource })
    : JSON.stringify(entry);

  return {
    rail: 'x402',
    network: normalizedNetwork,
    asset,
    amount: amountStr,
    amountSats: null,
    amountUsd,
    payTo,
    credential: isV1 ? 'x402-v1' : 'x402-v2',
    raw: canonicalRaw,
    expiresAt,
    ...(extra ? { extra } : {})
  };
}

export function parseX402Challenge(
  headerValue: string,
  opts: { networks: string[]; nowMs?: number }
): ParsedX402 {
  let decoded: unknown;
  try {
    decoded = JSON.parse(decodeBase64Flexible(headerValue));
  } catch {
    throw new X402ParseError(
      'MALFORMED',
      `payment-required header is not base64 JSON (first 40 chars: ${String(headerValue ?? '').slice(0, 40)})`
    );
  }
  return parseX402Object(decoded, opts);
}

export function parseX402FromResponse(params: {
  paymentRequiredHeader?: string | null;
  bodyText?: string | null;
  networks?: string[];
  nowMs?: number;
}): ParsedX402 {
  const networks = params.networks ?? [BASE_X402_NETWORK];
  const header = typeof params.paymentRequiredHeader === 'string' ? params.paymentRequiredHeader.trim() : '';
  if (header.length > 0) {
    return parseX402Challenge(header, { networks, nowMs: params.nowMs });
  }

  const body = typeof params.bodyText === 'string' ? params.bodyText.trim() : '';
  if (!body) {
    throw new X402ParseError('MALFORMED', 'no x402 Payment-Required header or 402 JSON body present');
  }
  if (Buffer.byteLength(body, 'utf8') > MAX_CHALLENGE_BYTES) {
    throw new X402ParseError('MALFORMED', 'x402 402 JSON body exceeds 64 KiB limit');
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(body);
  } catch {
    throw new X402ParseError('MALFORMED', 'x402 402 body is not valid JSON');
  }
  return parseX402Object(decoded, { networks, nowMs: params.nowMs });
}

export function extractX402SettlementTxHash(headers: Headers): string | null {
  const raw = (headers.get('payment-response') ?? headers.get('x-payment-response') ?? '').trim();
  if (!raw || Buffer.byteLength(raw, 'utf8') > MAX_RESPONSE_HEADER_BYTES) {
    return null;
  }

  let parsed: unknown;
  try {
    if (raw.startsWith('{')) {
      parsed = JSON.parse(raw);
    } else {
      parsed = JSON.parse(decodeBase64Flexible(raw));
    }
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  if (parsed.success === false) return null;
  if (typeof parsed.status === 'string') {
    const status = parsed.status.trim().toLowerCase();
    if (status === 'failed' || status === 'error' || status === 'rejected') {
      return null;
    }
  }

  const candidate = parsed.transaction ?? parsed.txHash ?? parsed.transactionHash;
  if (typeof candidate !== 'string') return null;
  const txHash = candidate.trim();
  return SAFE_TX_HASH_RE.test(txHash) ? txHash : null;
}
