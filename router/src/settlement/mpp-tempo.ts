import { createClient, getAddress as checksumAddress, http, isAddress, keccak256, type Client } from 'viem';
import { Transaction as ViemTempoTransaction } from 'viem/tempo';
import { tempo as tempoChain } from 'viem/tempo/chains';
import { Credential as MppxCredential } from 'mppx';
import { charge as tempoCharge } from 'mppx/tempo/client';
import { DEFAULT_TEMPO_RPC_URL } from '../config.js';
import type { MppChallengeObject } from '../challenge.js';
import type { PaymentRequest, Settlement, SettlementAdapter, SettlementPayOptions } from './index.js';
import { SettlementError } from './index.js';
import { SignerError, type SignerProvider } from './signer.js';
import { usdToMaxBaseUnits } from './x402.js';

export const TEMPO_CHAIN_ID = 4217;
export const TEMPO_NETWORK = 'eip155:4217';
export const TEMPO_USDC_E_ADDRESS = '0x20c000000000000000000000b9537d11c60e8b50' as const;
export const DEFAULT_TEMPO_RPC_TIMEOUT_MS = 20_000;

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const EVM_ADDRESS_HEX_RE = /^0x[0-9a-fA-F]{40}$/;
const POSITIVE_INT_RE = /^[0-9]+$/;
const SAFE_TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const CANONICAL_TEMPO_TX_HEX_RE = /^0x76(?:[0-9a-fA-F]{2})+$/;

export async function deriveCanonicalTempoPullTxHash(signature: unknown): Promise<string | undefined> {
  if (typeof signature !== 'string') return undefined;
  const trimmed = signature.trim();
  if (!CANONICAL_TEMPO_TX_HEX_RE.test(trimmed)) return undefined;

  try {
    const tx = ViemTempoTransaction.deserialize(trimmed as `0x76${string}`);
    if (!tx.signature || tx.feePayerSignature === null) return undefined;
    const canonical = await ViemTempoTransaction.serialize(
      tx as Parameters<typeof ViemTempoTransaction.serialize>[0]
    );
    if (canonical.toLowerCase() !== trimmed.toLowerCase()) return undefined;
    const candidate = keccak256(canonical);
    return SAFE_TX_HASH_RE.test(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export type TempoClientInput =
  | Client
  | ((params: { chainId?: number }) => Client | Promise<Client>);

export interface MppTempoSettlementOptions {
  signer: SignerProvider;
  tempoRpcUrl?: string;
  tempoClient?: TempoClientInput;
  rpcTimeoutMs?: number;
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

const PRE_CONNECT_ERROR_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);
const UNCERTAIN_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'ABORT_ERR',
  'UND_ERR_SOCKET',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT'
]);
const UNCERTAIN_ERROR_NAMES = new Set([
  'TimeoutError',
  'AbortError',
  'HttpRequestError',
  'WaitForTransactionReceiptTimeoutError'
]);
const UNCERTAIN_MSG_RE =
  /\b(?:timed?\s*out|timeout|socket\s+hang\s+up|econnreset|epipe|network\s+error|fetch\s+failed|connection\s+(?:reset|closed)|receipt.*timeout|aborted)\b/i;
const PRE_CONNECT_MSG_RE = /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b/;

function isUncertainTempoDispatchError(err: unknown): boolean {
  let sawUncertain = false;
  let cur: unknown = err;
  for (let depth = 0; depth < 6 && cur && typeof cur === 'object'; depth++) {
    const rec = cur as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
    if (typeof rec.code === 'string' && PRE_CONNECT_ERROR_CODES.has(rec.code)) {
      return false;
    }
    if (typeof rec.message === 'string' && PRE_CONNECT_MSG_RE.test(rec.message)) {
      return false;
    }
    if (typeof rec.name === 'string' && UNCERTAIN_ERROR_NAMES.has(rec.name)) {
      sawUncertain = true;
    }
    if (typeof rec.code === 'string' && UNCERTAIN_ERROR_CODES.has(rec.code)) {
      sawUncertain = true;
    }
    if (typeof rec.message === 'string' && UNCERTAIN_MSG_RE.test(rec.message)) {
      sawUncertain = true;
    }
    cur = rec.cause;
  }
  return sawUncertain;
}

async function withBoundedTimeout<T>(fn: () => Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const work = Promise.resolve().then(fn);
    work.catch(() => {});
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new SettlementError('SETTLEMENT_UNCERTAIN', `${label} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function parseAndValidateChallenge(req: PaymentRequest, nowMs: number): {
  challenge: MppChallengeObject;
  amountUnits: bigint;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(req.raw);
  } catch {
    throw new SettlementError('PAY_FAILED', 'MPP challenge raw payload is not valid JSON');
  }
  if (!isPlainObject(parsed)) {
    throw new SettlementError('PAY_FAILED', 'MPP challenge raw payload must be a JSON object');
  }

  const id = typeof parsed.id === 'string' ? parsed.id.trim() : '';
  const realm = typeof parsed.realm === 'string' ? parsed.realm.trim() : '';
  if (!id || !realm) {
    throw new SettlementError('PAY_FAILED', 'MPP challenge missing id or realm');
  }
  if (parsed.method !== 'tempo' || parsed.intent !== 'charge') {
    throw new SettlementError(
      'PAY_FAILED',
      `Unsupported MPP method/intent (${String(parsed.method)}/${String(parsed.intent)})`
    );
  }
  if (!isPlainObject(parsed.request)) {
    throw new SettlementError('PAY_FAILED', 'MPP challenge missing request object');
  }

  const request = parsed.request;
  const md = request.methodDetails;
  if (md !== undefined) {
    if (!isPlainObject(md)) {
      throw new SettlementError('PAY_FAILED', 'MPP challenge methodDetails must be an object');
    }
    if (md.chainId !== undefined && md.chainId !== TEMPO_CHAIN_ID) {
      throw new SettlementError('PAY_FAILED', `Unsupported Tempo chainId "${String(md.chainId)}" (expected ${TEMPO_CHAIN_ID})`);
    }
  }

  const currency = parseValidEvmAddress(request.currency);
  if (!currency || currency.toLowerCase() !== TEMPO_USDC_E_ADDRESS.toLowerCase()) {
    throw new SettlementError('PAY_FAILED', `Unsupported Tempo currency "${String(request.currency ?? '')}"`);
  }

  const reqPayTo = parseValidEvmAddress(req.payTo, { disallowZero: true });
  const recipient = parseValidEvmAddress(request.recipient, { disallowZero: true });
  if (!reqPayTo || !recipient || reqPayTo.toLowerCase() !== recipient.toLowerCase()) {
    throw new SettlementError('PAY_FAILED', 'Invalid or mismatched Tempo MPP recipient address');
  }

  const reqAmount = typeof req.amount === 'string' ? req.amount.trim() : '';
  const rawAmount = typeof request.amount === 'string' ? request.amount.trim() : '';
  if (!POSITIVE_INT_RE.test(reqAmount) || !POSITIVE_INT_RE.test(rawAmount)) {
    throw new SettlementError('PAY_FAILED', 'Invalid Tempo MPP amount');
  }
  const amountUnits = BigInt(reqAmount);
  if (amountUnits <= 0n || BigInt(rawAmount) !== amountUnits) {
    throw new SettlementError('PAY_FAILED', 'Tempo MPP amount must be > 0 and match canonical challenge');
  }

  if (isPlainObject(md) && md.splits !== undefined) {
    if (!Array.isArray(md.splits)) {
      throw new SettlementError('PAY_FAILED', 'Invalid Tempo MPP splits');
    }
    let splitSum = 0n;
    for (const s of md.splits) {
      if (!isPlainObject(s)) throw new SettlementError('PAY_FAILED', 'Invalid Tempo MPP split entry');
      if (!parseValidEvmAddress(s.recipient, { disallowZero: true })) {
        throw new SettlementError('PAY_FAILED', 'Invalid Tempo MPP split recipient');
      }
      if (typeof s.amount !== 'string' || !POSITIVE_INT_RE.test(s.amount.trim())) {
        throw new SettlementError('PAY_FAILED', 'Invalid Tempo MPP split amount');
      }
      const splitVal = BigInt(s.amount.trim());
      if (splitVal <= 0n) throw new SettlementError('PAY_FAILED', 'Tempo MPP split amount must be > 0');
      splitSum += splitVal;
    }
    if (splitSum >= amountUnits) {
      throw new SettlementError('PAY_FAILED', 'Tempo MPP splits exceed or equal total amount');
    }
  }

  if (req.expiresAt !== null && (!Number.isFinite(req.expiresAt) || req.expiresAt <= nowMs)) {
    throw new SettlementError('PAY_FAILED', 'MPP challenge has expired');
  }
  if (parsed.expires !== undefined) {
    if (typeof parsed.expires !== 'string') {
      throw new SettlementError('PAY_FAILED', 'MPP challenge expires must be an ISO string');
    }
    const expMs = Date.parse(parsed.expires);
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      throw new SettlementError('PAY_FAILED', 'MPP challenge has expired');
    }
  }

  return {
    challenge: parsed as unknown as MppChallengeObject,
    amountUnits
  };
}

export function createMppTempoSettlement(options: MppTempoSettlementOptions): SettlementAdapter {
  const { signer } = options;
  const tempoRpcUrl = (options.tempoRpcUrl ?? DEFAULT_TEMPO_RPC_URL).trim() || DEFAULT_TEMPO_RPC_URL;
  const rpcTimeoutMs =
    typeof options.rpcTimeoutMs === 'number' && Number.isFinite(options.rpcTimeoutMs) && options.rpcTimeoutMs > 0
      ? Math.trunc(options.rpcTimeoutMs)
      : DEFAULT_TEMPO_RPC_TIMEOUT_MS;

  let defaultClient: Client | null = null;
  const resolveClient = (params: { chainId?: number }): Client | Promise<Client> => {
    if (options.tempoClient) {
      return typeof options.tempoClient === 'function' ? options.tempoClient(params) : options.tempoClient;
    }
    if (!defaultClient) {
      defaultClient = createClient({
        chain: tempoChain,
        transport: http(tempoRpcUrl, { timeout: rpcTimeoutMs, retryCount: 0 })
      });
    }
    return defaultClient;
  };

  async function pay(req: PaymentRequest, opts: SettlementPayOptions): Promise<Settlement> {
    const started = Date.now();

    // Fail-closed pre-sign validation — ZERO SignerProvider or RPC calls until every guard passes.
    if (!signer.isConfigured('tempo')) {
      throw new SettlementError('RAIL_UNAVAILABLE', 'Tempo MPP signer is not configured');
    }
    if (req.rail !== 'mpp') {
      throw new SettlementError('RAIL_UNAVAILABLE', `mpp-tempo only settles rail "mpp", got "${req.rail}"`);
    }
    if (req.network !== TEMPO_NETWORK) {
      throw new SettlementError('PAY_FAILED', `Unsupported MPP network "${req.network}" (expected "${TEMPO_NETWORK}")`);
    }
    const reqAsset = parseValidEvmAddress(req.asset);
    if (!reqAsset || reqAsset.toLowerCase() !== TEMPO_USDC_E_ADDRESS.toLowerCase()) {
      throw new SettlementError('PAY_FAILED', `Unsupported Tempo MPP asset "${req.asset}" (expected USDC.e)`);
    }

    const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const { challenge, amountUnits } = parseAndValidateChallenge(req, nowMs);

    const maxMicros = usdToMaxBaseUnits(opts.maxUsd, 6);
    if (maxMicros === null) {
      throw new SettlementError('OVER_MAX', 'Tempo MPP settlement requires a finite positive maxUsd ceiling');
    }
    if (amountUnits > maxMicros) {
      throw new SettlementError(
        'OVER_MAX',
        `Tempo MPP amount ${amountUnits.toString()} exceeds maxUsd ceiling (${maxMicros.toString()} micro-USDC.e)`
      );
    }

    let authorizationHeader: string;
    let createCredentialStarted = false;
    try {
      const account = await signer.getViemAccount('tempo');
      const chargeMethod = tempoCharge({
        account,
        getClient: resolveClient,
        expectedChainId: TEMPO_CHAIN_ID,
        allowedChainIds: [TEMPO_CHAIN_ID],
        currencies: [TEMPO_USDC_E_ADDRESS],
        decimals: 6,
        maxAtomicAmount: maxMicros.toString()
      });

      createCredentialStarted = true;
      authorizationHeader = await withBoundedTimeout(
        () =>
          chargeMethod.createCredential({
            challenge: challenge as unknown as Parameters<typeof chargeMethod.createCredential>[0]['challenge'],
            context: {}
          }),
        rpcTimeoutMs,
        'Tempo MPP credential creation'
      );
    } catch (err) {
      if (err instanceof SettlementError) throw err;
      if (err instanceof SignerError && err.code === 'SIGNER_UNCONFIGURED') {
        throw new SettlementError('RAIL_UNAVAILABLE', err.message);
      }
      if (createCredentialStarted && isUncertainTempoDispatchError(err)) {
        throw new SettlementError(
          'SETTLEMENT_UNCERTAIN',
          `Tempo MPP settlement outcome uncertain: ${(err as Error)?.message ?? String(err)}`
        );
      }
      throw new SettlementError('PAY_FAILED', `Tempo MPP settlement failed: ${(err as Error)?.message ?? String(err)}`);
    }

    let txHash: string | undefined;
    try {
      const cred = MppxCredential.deserialize<{ type?: string; hash?: string; signature?: string }>(authorizationHeader);
      if (cred.payload?.type === 'hash' && typeof cred.payload.hash === 'string') {
        const candidate = cred.payload.hash.trim();
        if (SAFE_TX_HASH_RE.test(candidate)) {
          txHash = candidate;
        }
      } else if (
        cred.payload?.type === 'transaction' &&
        !challenge.request?.methodDetails?.feePayer
      ) {
        txHash = await deriveCanonicalTempoPullTxHash(cred.payload.signature);
      }
    } catch {
      // Leave txHash undefined if payload is not a verifiable push hash or canonical pull tx
    }

    return {
      proof: authorizationHeader,
      proofKind: 'authorization',
      ...(txHash ? { txHash } : {}),
      paidSats: 0,
      paidAmount: amountUnits.toString(),
      feeSats: 0,
      durationMs: Math.max(0, Date.now() - started),
      preimage: ''
    };
  }

  return {
    name: 'mpp-tempo',
    rails: ['mpp'],
    networks: [TEMPO_NETWORK],
    minSats: 0,
    movesRealFunds: true,
    canSettle: (req: PaymentRequest) =>
      req.rail === 'mpp' && req.network === TEMPO_NETWORK && signer.isConfigured('tempo'),
    pay,
    async payInvoice(): Promise<Settlement> {
      throw new SettlementError('RAIL_UNAVAILABLE', 'mpp-tempo does not pay bolt11 invoices');
    }
  };
}
