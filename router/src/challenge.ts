import { decode } from 'light-bolt11-decoder';
import { getAddress as checksumAddress, isAddress } from 'viem';
import {
  BASE_X402_NETWORK,
  parseX402FromResponse,
  type ParsedX402
} from './challenge-x402.js';
import type { PaymentRequest, Rail } from './settlement/index.js';

export const TEMPO_MPP_CHAIN_ID = 4217;
export const TEMPO_MPP_NETWORK = 'eip155:4217';
export const TEMPO_USDC_E_ADDRESS = '0x20c000000000000000000000b9537d11c60e8b50';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const EVM_ADDRESS_HEX_RE = /^0x[0-9a-fA-F]{40}$/;
const POSITIVE_INT_RE = /^[0-9]+$/;
const SAFE_TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const MAX_MPP_REQUEST_BYTES = 16 * 1024;
const MAX_RECEIPT_HEADER_BYTES = 16 * 1024;

export interface ParsedL402 {
  rail: 'l402';
  network: 'lightning';
  asset: 'BTC';
  amount: string;
  amountSats: number;
  payTo: null;
  credential: string;
  credentialKind: 'macaroon' | 'token';
  scheme: 'L402' | 'LSAT';
  invoice: string;
  raw: string;
  expiresAt: number | null;
}

export interface MppChallengeObject {
  id: string;
  realm: string;
  method: 'tempo';
  intent: 'charge';
  request: {
    amount: string;
    currency: string;
    recipient: string;
    description?: string;
    externalId?: string;
    methodDetails?: Record<string, unknown>;
    [key: string]: unknown;
  };
  expires?: string;
  opaque?: string;
  digest?: string;
  description?: string;
  header?: string;
}

export interface ParsedMpp extends PaymentRequest {
  rail: 'mpp';
  network: 'eip155:4217';
  asset: string;
  amount: string;
  amountSats: null;
  amountUsd: number;
  payTo: string;
  credential: string;
  raw: string;
  expiresAt: number | null;
  challenge: MppChallengeObject;
}

export type ChallengeErrorCode = 'BAD_SCHEME' | 'MISSING_FIELDS' | 'BAD_INVOICE';

export class ChallengeError extends Error {
  readonly code: ChallengeErrorCode;

  constructor(code: ChallengeErrorCode, message: string) {
    super(message);
    this.name = 'ChallengeError';
    this.code = code;
  }
}

interface Segment {
  scheme: string;
  params: Map<string, string>;
}

const SNIPPET_LIMIT = 60;
const TOKEN_CHAR = /[A-Za-z0-9!#$%&'*+\-.^_`|~]/;
const SECRET_PARAM = /\b(macaroon|token|request)(\s*=\s*")[^"]*"/gi;

/**
 * Split a WWW-Authenticate value into scheme segments. fetch() comma-joins
 * repeated headers, and servers interleave unrelated schemes, so a bare
 * `key="value"` regex over the whole string attributes params to the wrong
 * scheme. A linear scan also guarantees we never split on '=' — base64
 * credentials carry '=' as padding.
 */
function splitSegments(header: string): Segment[] {
  const segments: Segment[] = [];
  let current: Segment | null = null;
  let i = 0;

  while (i < header.length) {
    const ch = header[i]!;
    if (ch === ',' || /\s/.test(ch)) {
      i += 1;
      continue;
    }

    const start = i;
    while (i < header.length && TOKEN_CHAR.test(header[i]!)) i += 1;
    if (i === start) {
      i += 1;
      continue;
    }
    const word = header.slice(start, i);

    let j = i;
    while (j < header.length && /\s/.test(header[j]!)) j += 1;

    if (header[j] !== '=') {
      current = { scheme: word, params: new Map() };
      segments.push(current);
      i = j;
      continue;
    }

    j += 1;
    while (j < header.length && /\s/.test(header[j]!)) j += 1;

    let value: string;
    if (header[j] === '"') {
      j += 1;
      let buf = '';
      while (j < header.length && header[j] !== '"') {
        if (header[j] === '\\' && j + 1 < header.length) {
          buf += header[j + 1];
          j += 2;
          continue;
        }
        buf += header[j];
        j += 1;
      }
      j += 1;
      value = buf;
    } else {
      const valueStart = j;
      while (j < header.length && header[j] !== ',') j += 1;
      value = header.slice(valueStart, j).trim();
    }

    if (current && !current.params.has(word.toLowerCase())) {
      current.params.set(word.toLowerCase(), value);
    }
    i = j;
  }

  return segments;
}

/**
 * Prefer the value carried by the L402 segment itself; fall back to any other
 * segment. Real servers scatter these across comma-joined challenge lines.
 * Used ONLY for L402/LSAT — NEVER for MPP `Payment` segments.
 */
function pickParam(primary: Segment, all: Segment[], key: string): string | undefined {
  const own = primary.params.get(key);
  if (own) return own;
  for (const segment of all) {
    const value = segment.params.get(key);
    if (value) return value;
  }
  return undefined;
}

function snippet(header: string): string {
  const redacted = header.replace(SECRET_PARAM, (_m, key: string, eq: string) => `${key}${eq}[redacted]"`);
  return redacted.length > SNIPPET_LIMIT ? `${redacted.slice(0, SNIPPET_LIMIT)}…` : redacted;
}

function fail(code: ChallengeErrorCode, reason: string, header: string): never {
  throw new ChallengeError(code, `${reason}: ${snippet(header)}`);
}

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function bodySats(body: unknown): number | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  return positiveNumber(record.amountSats) ?? positiveNumber(record.price_sats);
}

function decodeInvoice(invoice: string, header: string): { sats: number; expiresAt: number | null } {
  let decoded: ReturnType<typeof decode>;
  try {
    decoded = decode(invoice);
  } catch {
    fail('BAD_INVOICE', 'invoice does not decode as bolt11', header);
  }

  const amount = decoded.sections.find((s) => s.name === 'amount');
  const msats = amount && 'value' in amount ? Number(amount.value) : NaN;
  if (!Number.isFinite(msats) || msats <= 0) {
    fail('BAD_INVOICE', 'invoice carries no amount', header);
  }

  const timestamp = decoded.sections.find((s) => s.name === 'timestamp');
  const seconds = timestamp && 'value' in timestamp ? Number(timestamp.value) : NaN;
  const expiry = Number(decoded.expiry);
  const expiresAt =
    Number.isFinite(seconds) && Number.isFinite(expiry) ? (seconds + expiry) * 1000 : null;

  return { sats: Math.ceil(msats / 1000), expiresAt };
}

export function parseL402Challenge(wwwAuthenticate: string, body: unknown): ParsedL402 {
  const header = typeof wwwAuthenticate === 'string' ? wwwAuthenticate : '';
  const segments = splitSegments(header);
  const primary = segments.find((s) => s.scheme.toUpperCase() === 'L402' || s.scheme.toUpperCase() === 'LSAT');

  if (!primary) {
    fail('BAD_SCHEME', 'no L402 or LSAT challenge in WWW-Authenticate', header);
  }

  const scheme = primary.scheme.toUpperCase() === 'LSAT' ? 'LSAT' : 'L402';
  const macaroon = pickParam(primary, segments, 'macaroon');
  const token = pickParam(primary, segments, 'token');
  const credential = macaroon ?? token;
  if (!credential) {
    fail('MISSING_FIELDS', 'challenge has neither macaroon nor token', header);
  }

  const invoice = pickParam(primary, segments, 'invoice');
  if (!invoice) {
    fail('MISSING_FIELDS', 'challenge has no invoice', header);
  }

  const { sats, expiresAt } = decodeInvoice(invoice, header);
  const amountSats = bodySats(body) ?? sats;

  return {
    rail: 'l402',
    network: 'lightning',
    asset: 'BTC',
    amount: String(amountSats),
    amountSats,
    payTo: null,
    credential,
    credentialKind: macaroon ? 'macaroon' : 'token',
    scheme,
    invoice,
    raw: header,
    expiresAt
  };
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function decodeBase64Flexible(raw: string, maxBytes: number): string {
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (!cleaned || Buffer.byteLength(cleaned, 'utf8') > maxBytes) {
    throw new Error('empty or oversized base64 payload');
  }
  const normalized = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 === 1) {
    throw new Error('invalid base64 encoding');
  }
  const pad = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(pad, 'base64').toString('utf8');
}

function validateEvmAddressStrict(raw: unknown, { disallowZero = false } = {}): `0x${string}` | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!EVM_ADDRESS_HEX_RE.test(trimmed) || !isAddress(trimmed, { strict: false })) return null;
  const checked = checksumAddress(trimmed);
  if (disallowZero && checked.toLowerCase() === ZERO_ADDRESS) return null;
  return checked;
}

/**
 * Pure parser for `WWW-Authenticate: Payment ...` (MPP) challenges.
 * Strictly per-segment parameter extraction — zero cross-segment fallback.
 * Filters and validates Tempo Mainnet (4217) USDC.e `charge` challenges and
 * preserves `opaque`, `expires`, `digest`, `description`, and `header` verbatim.
 */
export function parseMppChallenges(wwwAuthenticate: string): ParsedMpp[] {
  const header = typeof wwwAuthenticate === 'string' ? wwwAuthenticate : '';
  if (!header.trim()) return [];
  const segments = splitSegments(header);
  const results: ParsedMpp[] = [];

  for (const seg of segments) {
    if (seg.scheme.toLowerCase() !== 'payment') continue;

    // Strictly read ONLY from this segment's own params — never borrow from sibling segments.
    const id = seg.params.get('id');
    const realm = seg.params.get('realm');
    const method = seg.params.get('method');
    const intent = seg.params.get('intent');
    const requestEncoded = seg.params.get('request');
    if (!id || !realm || !method || !intent || !requestEncoded) continue;
    if (method !== 'tempo' || intent !== 'charge') continue;

    const headerParam = seg.params.get('header');
    if (headerParam !== undefined && !/^payment-authorization$/i.test(headerParam.trim())) {
      continue;
    }

    const expiresRaw = seg.params.get('expires');
    let expiresAt: number | null = null;
    if (expiresRaw !== undefined) {
      const parsedMs = Date.parse(expiresRaw);
      if (!Number.isFinite(parsedMs)) continue;
      expiresAt = parsedMs;
    }

    let requestDecoded: unknown;
    try {
      requestDecoded = JSON.parse(decodeBase64Flexible(requestEncoded, MAX_MPP_REQUEST_BYTES));
    } catch {
      continue;
    }
    if (!isPlainObject(requestDecoded)) continue;

    const rawAmount = requestDecoded.amount;
    if (typeof rawAmount !== 'string' || !POSITIVE_INT_RE.test(rawAmount.trim())) continue;
    const amountStr = rawAmount.trim();
    const amountUnits = BigInt(amountStr);
    if (amountUnits <= 0n) continue;

    const currency = validateEvmAddressStrict(requestDecoded.currency);
    if (!currency || currency.toLowerCase() !== TEMPO_USDC_E_ADDRESS.toLowerCase()) continue;

    const recipient = validateEvmAddressStrict(requestDecoded.recipient, { disallowZero: true });
    if (!recipient) continue;

    if (requestDecoded.methodDetails !== undefined) {
      if (!isPlainObject(requestDecoded.methodDetails)) continue;
      const md = requestDecoded.methodDetails;
      if (md.chainId !== undefined && md.chainId !== TEMPO_MPP_CHAIN_ID) continue;
      if (md.splits !== undefined) {
        if (!Array.isArray(md.splits)) continue;
        let splitsValid = true;
        for (const s of md.splits) {
          if (!isPlainObject(s)) {
            splitsValid = false;
            break;
          }
          if (!validateEvmAddressStrict(s.recipient, { disallowZero: true })) {
            splitsValid = false;
            break;
          }
          if (typeof s.amount !== 'string' || !POSITIVE_INT_RE.test(s.amount.trim()) || BigInt(s.amount.trim()) <= 0n) {
            splitsValid = false;
            break;
          }
        }
        if (!splitsValid) continue;
      }
    }

    const amountUsd = Number(amountUnits) / 1_000_000;
    if (!Number.isFinite(amountUsd) || amountUsd <= 0) continue;

    const opaqueRaw = seg.params.get('opaque');
    const digestRaw = seg.params.get('digest');
    const descriptionRaw = seg.params.get('description');

    const challengeObj: MppChallengeObject = {
      id,
      realm,
      method: 'tempo',
      intent: 'charge',
      request: requestDecoded as MppChallengeObject['request'],
      ...(expiresRaw !== undefined ? { expires: expiresRaw } : {}),
      ...(opaqueRaw !== undefined ? { opaque: opaqueRaw } : {}),
      ...(digestRaw !== undefined ? { digest: digestRaw } : {}),
      ...(descriptionRaw !== undefined ? { description: descriptionRaw } : {}),
      ...(headerParam !== undefined ? { header: headerParam } : {})
    };

    results.push({
      rail: 'mpp',
      network: TEMPO_MPP_NETWORK,
      asset: checksumAddress(TEMPO_USDC_E_ADDRESS),
      amount: amountStr,
      amountSats: null,
      amountUsd,
      payTo: recipient,
      credential: headerParam ?? '',
      raw: JSON.stringify(challengeObj),
      expiresAt,
      challenge: challengeObj
    });
  }

  return results;
}

export function extractMppReceiptTxHash(headers: Headers): string | null {
  const raw = (headers.get('payment-receipt') ?? '').trim();
  if (!raw || Buffer.byteLength(raw, 'utf8') > MAX_RECEIPT_HEADER_BYTES) {
    return null;
  }

  let parsed: unknown;
  try {
    if (raw.startsWith('{')) {
      parsed = JSON.parse(raw);
    } else {
      parsed = JSON.parse(decodeBase64Flexible(raw, MAX_RECEIPT_HEADER_BYTES));
    }
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  if (parsed.success === false) return null;
  if (typeof parsed.status !== 'string' || parsed.status.trim().toLowerCase() !== 'success') {
    return null;
  }

  const candidate = parsed.reference ?? parsed.transaction ?? parsed.txHash ?? parsed.transactionHash;
  if (typeof candidate !== 'string') return null;
  const txHash = candidate.trim();
  return SAFE_TX_HASH_RE.test(txHash) ? txHash : null;
}

export interface Parsed402Challenges {
  l402?: ParsedL402;
  x402?: ParsedX402;
  mpp?: ParsedMpp;
  errors: string[];
}

export function parse402Challenges(params: {
  headers: Headers;
  bodyText?: string | null;
  nowMs?: number;
}): Parsed402Challenges {
  const errors: string[] = [];
  const wwwAuth = params.headers.get('www-authenticate') ?? '';
  const paymentRequired = params.headers.get('payment-required');
  const bodyText = typeof params.bodyText === 'string' ? params.bodyText : '';

  let parsedBody: unknown = null;
  if (bodyText.trim().length > 0) {
    try {
      parsedBody = JSON.parse(bodyText);
    } catch {
      parsedBody = null;
    }
  }

  let l402: ParsedL402 | undefined;
  if (wwwAuth) {
    try {
      l402 = parseL402Challenge(wwwAuth, parsedBody);
    } catch (err) {
      errors.push(`l402: ${(err as Error).message}`);
    }
  }

  let x402: ParsedX402 | undefined;
  if ((paymentRequired && paymentRequired.trim().length > 0) || parsedBody !== null) {
    try {
      x402 = parseX402FromResponse({
        paymentRequiredHeader: paymentRequired,
        bodyText,
        networks: [BASE_X402_NETWORK],
        nowMs: params.nowMs
      });
    } catch (err) {
      errors.push(`x402: ${(err as Error).message}`);
    }
  }

  let mpp: ParsedMpp | undefined;
  if (wwwAuth) {
    const mppList = parseMppChallenges(wwwAuth);
    if (mppList.length > 0) {
      mpp = mppList[0];
    } else if (/\bpayment\b/i.test(wwwAuth)) {
      errors.push('mpp: no valid Tempo mainnet USDC.e charge challenge in WWW-Authenticate');
    }
  }

  return {
    ...(l402 ? { l402 } : {}),
    ...(x402 ? { x402 } : {}),
    ...(mpp ? { mpp } : {}),
    errors
  };
}

export function negotiate402Challenge(
  parsed: Parsed402Challenges,
  preferredRails: readonly Rail[],
  canSettle?: (req: PaymentRequest) => boolean
): PaymentRequest | null {
  for (const rail of preferredRails) {
    let candidate: PaymentRequest | undefined;
    if (rail === 'x402' && parsed.x402) {
      candidate = parsed.x402;
    } else if (rail === 'mpp' && parsed.mpp) {
      candidate = parsed.mpp;
    } else if (rail === 'l402' && parsed.l402) {
      candidate = {
        rail: 'l402',
        network: 'lightning',
        asset: 'BTC',
        amount: String(parsed.l402.amountSats),
        amountSats: parsed.l402.amountSats,
        payTo: null,
        credential: parsed.l402.credential,
        raw: parsed.l402.invoice,
        expiresAt: parsed.l402.expiresAt
      };
    }
    if (!candidate) continue;
    if (canSettle && !canSettle(candidate)) continue;
    return candidate;
  }
  return null;
}
