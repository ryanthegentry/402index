import { randomBytes } from 'node:crypto';
import { getAddress as checksumAddress, isAddress } from 'viem';
import type { PaymentRequest, Settlement, SettlementAdapter, SettlementPayOptions } from './index.js';
import { SettlementError } from './index.js';
import { SignerError, type SignerProvider } from './signer.js';

export const BASE_NETWORK = 'eip155:8453';
export const BASE_CHAIN_ID = 8453;
export const BASE_USDC_ADDRESS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as const;
export const MAX_X402_TIMEOUT_SECONDS = 300;

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const EVM_ADDRESS_HEX_RE = /^0x[0-9a-fA-F]{40}$/;
const POSITIVE_INT_RE = /^[0-9]+$/;

/**
 * Converts a finite positive USD ceiling into exact truncated base units
 * (default 6 decimals for USDC/USDC.e). Never rounds up past `maxUsd`.
 */
export function usdToMaxBaseUnits(maxUsd: number | undefined, decimals = 6): bigint | null {
  if (typeof maxUsd !== 'number' || !Number.isFinite(maxUsd) || maxUsd <= 0) {
    return null;
  }
  const raw = maxUsd.toString().toLowerCase();
  const [mantissa, expPart] = raw.split('e');
  const exp = expPart ? Number.parseInt(expPart, 10) : 0;
  if (!Number.isSafeInteger(exp)) return null;
  const [intPart, fracPart = ''] = mantissa.split('.');
  const digits = `${intPart}${fracPart}`;
  if (!/^[0-9]+$/.test(digits)) return null;
  const shift = decimals + exp - fracPart.length;
  if (shift >= 0) {
    return BigInt(`${digits}${'0'.repeat(shift)}`);
  }
  const cut = digits.length + shift;
  if (cut <= 0) return 0n;
  return BigInt(digits.slice(0, cut));
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function parseValidEvmAddress(raw: unknown, { disallowZero = false } = {}): `0x${string}` | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!EVM_ADDRESS_HEX_RE.test(trimmed) || !isAddress(trimmed, { strict: false })) return null;
  const checked = checksumAddress(trimmed);
  if (disallowZero && checked.toLowerCase() === ZERO_ADDRESS) return null;
  return checked;
}

// The deliberate stub, registered when no Base signer is configured.
export function createX402Stub(): SettlementAdapter {
  const refuse = async (): Promise<Settlement> => {
    throw new SettlementError(
      'RAIL_UNAVAILABLE',
      'x402 settlement is designed but not funded: it needs an EVM private key holding USDC on Base ' +
        '(eip155:8453) and a USDC-denominated spend cap. Neither exists on this system by decision.'
    );
  };
  return {
    name: 'x402-stub',
    rails: ['x402'],
    networks: [BASE_NETWORK],
    minSats: 0,
    movesRealFunds: false,
    canSettle: (req: PaymentRequest) => req.rail === 'x402',
    pay: refuse,
    payInvoice: refuse
  };
}

export interface X402SettlementOptions {
  signer: SignerProvider;
}

interface ParsedCanonicalRaw {
  x402Version: 1 | 2;
  accepted: Record<string, unknown>;
  resource?: Record<string, unknown>;
}

function parseCanonicalX402Raw(raw: string, credential: string): ParsedCanonicalRaw {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SettlementError('PAY_FAILED', 'x402 challenge raw payload is not valid JSON');
  }
  if (!isPlainObject(parsed)) {
    throw new SettlementError('PAY_FAILED', 'x402 challenge raw payload must be a JSON object');
  }

  let accepted: Record<string, unknown>;
  let resource: Record<string, unknown> | undefined;
  let explicitVersion: number | undefined;
  if (isPlainObject(parsed.accepted)) {
    accepted = parsed.accepted;
    resource = isPlainObject(parsed.resource) ? parsed.resource : undefined;
    explicitVersion = typeof parsed.x402Version === 'number' ? parsed.x402Version : undefined;
  } else {
    accepted = parsed;
    explicitVersion = typeof parsed.x402Version === 'number' ? parsed.x402Version : undefined;
  }

  const isV1 =
    credential === 'x402-v1' ||
    explicitVersion === 1 ||
    (typeof accepted.maxAmountRequired === 'string' && typeof accepted.amount !== 'string') ||
    (typeof accepted.network === 'string' && accepted.network.trim().toLowerCase() === 'base');

  return {
    x402Version: isV1 ? 1 : 2,
    accepted,
    ...(resource ? { resource } : {})
  };
}

export function createX402Settlement(options: X402SettlementOptions): SettlementAdapter {
  const { signer } = options;

  async function pay(req: PaymentRequest, opts: SettlementPayOptions): Promise<Settlement> {
    const started = Date.now();

    // Fail-closed pre-sign validation — ZERO SignerProvider calls until every guard passes.
    if (!signer.isConfigured('base')) {
      throw new SettlementError('RAIL_UNAVAILABLE', 'Base x402 signer is not configured');
    }
    if (req.rail !== 'x402') {
      throw new SettlementError('RAIL_UNAVAILABLE', `x402-base only settles rail "x402", got "${req.rail}"`);
    }
    if (req.network !== BASE_NETWORK) {
      throw new SettlementError('PAY_FAILED', `Unsupported x402 network "${req.network}" (expected "${BASE_NETWORK}")`);
    }

    const reqAsset = parseValidEvmAddress(req.asset);
    if (!reqAsset || reqAsset.toLowerCase() !== BASE_USDC_ADDRESS.toLowerCase()) {
      throw new SettlementError('PAY_FAILED', `Unsupported Base x402 asset "${req.asset}" (expected Base USDC)`);
    }

    const reqPayTo = parseValidEvmAddress(req.payTo, { disallowZero: true });
    if (!reqPayTo) {
      throw new SettlementError('PAY_FAILED', 'Invalid or missing x402 payTo EVM address');
    }

    if (typeof req.amount !== 'string' || !POSITIVE_INT_RE.test(req.amount.trim())) {
      throw new SettlementError('PAY_FAILED', 'Invalid x402 base-unit amount');
    }
    const amountUnits = BigInt(req.amount.trim());
    if (amountUnits <= 0n) {
      throw new SettlementError('PAY_FAILED', 'x402 base-unit amount must be > 0');
    }

    const { x402Version, accepted, resource } = parseCanonicalX402Raw(req.raw, req.credential);

    if (accepted.scheme !== 'exact') {
      throw new SettlementError('PAY_FAILED', `Unsupported x402 scheme "${String(accepted.scheme ?? '')}"`);
    }
    const rawNet = typeof accepted.network === 'string' ? accepted.network.trim() : '';
    const normalizedRawNet = rawNet.toLowerCase() === 'base' ? BASE_NETWORK : rawNet;
    if (normalizedRawNet !== BASE_NETWORK) {
      throw new SettlementError('PAY_FAILED', `x402 canonical payload network "${rawNet}" does not match ${BASE_NETWORK}`);
    }

    const rawAsset = parseValidEvmAddress(accepted.asset);
    if (!rawAsset || rawAsset.toLowerCase() !== BASE_USDC_ADDRESS.toLowerCase()) {
      throw new SettlementError('PAY_FAILED', 'x402 canonical payload asset does not match Base USDC');
    }

    const rawPayTo = parseValidEvmAddress(accepted.payTo, { disallowZero: true });
    if (!rawPayTo || rawPayTo.toLowerCase() !== reqPayTo.toLowerCase()) {
      throw new SettlementError('PAY_FAILED', 'x402 canonical payload payTo mismatch');
    }

    const canonicalAmount =
      typeof accepted.amount === 'string'
        ? accepted.amount.trim()
        : typeof accepted.maxAmountRequired === 'string'
          ? accepted.maxAmountRequired.trim()
          : '';
    if (!POSITIVE_INT_RE.test(canonicalAmount) || BigInt(canonicalAmount) !== amountUnits) {
      throw new SettlementError('PAY_FAILED', 'x402 canonical payload amount mismatch');
    }

    const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    if (accepted.maxTimeoutSeconds !== undefined && accepted.maxTimeoutSeconds !== null) {
      if (
        typeof accepted.maxTimeoutSeconds !== 'number' ||
        !Number.isFinite(accepted.maxTimeoutSeconds) ||
        accepted.maxTimeoutSeconds <= 0 ||
        accepted.maxTimeoutSeconds > MAX_X402_TIMEOUT_SECONDS
      ) {
        throw new SettlementError(
          'PAY_FAILED',
          `x402 maxTimeoutSeconds (${String(accepted.maxTimeoutSeconds)}) must be in (0, ${MAX_X402_TIMEOUT_SECONDS}]`
        );
      }
    }
    if (req.expiresAt !== null) {
      if (!Number.isFinite(req.expiresAt) || req.expiresAt <= nowMs) {
        throw new SettlementError('PAY_FAILED', 'x402 challenge has expired');
      }
      if (req.expiresAt - nowMs > MAX_X402_TIMEOUT_SECONDS * 1000) {
        throw new SettlementError(
          'PAY_FAILED',
          `x402 challenge expiresAt exceeds maximum ${MAX_X402_TIMEOUT_SECONDS}s authorization window`
        );
      }
    }

    const maxMicros = usdToMaxBaseUnits(opts.maxUsd, 6);
    if (maxMicros === null) {
      throw new SettlementError('OVER_MAX', 'x402 settlement requires a finite positive maxUsd ceiling');
    }
    if (amountUnits > maxMicros) {
      throw new SettlementError(
        'OVER_MAX',
        `x402 amount ${amountUnits.toString()} exceeds maxUsd ceiling (${maxMicros.toString()} micro-USDC)`
      );
    }

    const extra = isPlainObject(accepted.extra) ? accepted.extra : undefined;
    const domainName =
      typeof extra?.name === 'string' && extra.name.trim().length > 0 ? extra.name : 'USD Coin';
    const domainVersion =
      typeof extra?.version === 'string' && extra.version.trim().length > 0 ? extra.version : '2';

    const nowSec = Math.floor(nowMs / 1000);
    const validAfter = BigInt(Math.max(0, nowSec - 600));
    const validBeforeSec =
      req.expiresAt !== null
        ? Math.min(nowSec + MAX_X402_TIMEOUT_SECONDS, Math.max(nowSec + 1, Math.ceil(req.expiresAt / 1000)))
        : typeof accepted.maxTimeoutSeconds === 'number'
          ? nowSec + Math.max(1, Math.floor(accepted.maxTimeoutSeconds))
          : nowSec + MAX_X402_TIMEOUT_SECONDS;
    if (validBeforeSec - nowSec > MAX_X402_TIMEOUT_SECONDS) {
      throw new SettlementError(
        'PAY_FAILED',
        `x402 validBefore exceeds maximum ${MAX_X402_TIMEOUT_SECONDS}s authorization window`
      );
    }

    const nonce = `0x${randomBytes(32).toString('hex')}` as `0x${string}`;

    let from: `0x${string}`;
    let signature: `0x${string}`;
    try {
      from = await signer.getAddress('base');
      signature = await signer.signTypedData('base', {
        domain: {
          name: domainName,
          version: domainVersion,
          chainId: BASE_CHAIN_ID,
          verifyingContract: BASE_USDC_ADDRESS
        },
        types: {
          TransferWithAuthorization: [
            { name: 'from', type: 'address' },
            { name: 'to', type: 'address' },
            { name: 'value', type: 'uint256' },
            { name: 'validAfter', type: 'uint256' },
            { name: 'validBefore', type: 'uint256' },
            { name: 'nonce', type: 'bytes32' }
          ]
        },
        primaryType: 'TransferWithAuthorization',
        message: {
          from,
          to: reqPayTo,
          value: amountUnits,
          validAfter,
          validBefore: BigInt(validBeforeSec),
          nonce
        }
      });
    } catch (err) {
      if (err instanceof SignerError && err.code === 'SIGNER_UNCONFIGURED') {
        throw new SettlementError('RAIL_UNAVAILABLE', err.message);
      }
      throw new SettlementError('PAY_FAILED', `Base x402 signing failed: ${(err as Error)?.message ?? String(err)}`);
    }

    const authorization = {
      from,
      to: reqPayTo,
      value: amountUnits.toString(),
      validAfter: validAfter.toString(),
      validBefore: String(validBeforeSec),
      nonce
    };

    const wirePayload =
      x402Version === 1
        ? {
            x402Version: 1,
            scheme: 'exact',
            network: typeof accepted.network === 'string' && accepted.network.trim() ? accepted.network.trim() : 'base',
            payload: { signature, authorization }
          }
        : {
            x402Version: 2,
            ...(resource ? { resource } : {}),
            accepted,
            payload: { signature, authorization }
          };

    return {
      proof: Buffer.from(JSON.stringify(wirePayload), 'utf8').toString('base64'),
      proofKind: 'authorization',
      paidSats: 0,
      paidAmount: amountUnits.toString(),
      feeSats: 0,
      durationMs: Math.max(0, Date.now() - started),
      preimage: ''
    };
  }

  return {
    name: 'x402-base',
    rails: ['x402'],
    networks: [BASE_NETWORK],
    minSats: 0,
    movesRealFunds: true,
    canSettle: (req: PaymentRequest) =>
      req.rail === 'x402' && req.network === BASE_NETWORK && signer.isConfigured('base'),
    pay,
    async payInvoice(): Promise<Settlement> {
      throw new SettlementError('RAIL_UNAVAILABLE', 'x402-base does not pay bolt11 invoices');
    }
  };
}
