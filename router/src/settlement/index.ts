import { decode as decodeBolt11 } from 'light-bolt11-decoder';
import type { BreezConfig } from '../config.js';
import { createBreezSparkSettlement } from './breez-spark.js';
import { createMockSettlement } from './mock.js';
import {
  createMppTempoSettlement,
  TEMPO_NETWORK,
  TEMPO_USDC_E_ADDRESS,
  type TempoClientInput
} from './mpp-tempo.js';
import type { SignerProvider } from './signer.js';
import { BASE_NETWORK, BASE_USDC_ADDRESS, createX402Settlement, createX402Stub } from './x402.js';
import { createWholesaleResellerSettlement, createZeroCogsSettlement } from './zero-cogs.js';

// Rail-agnostic settlement. The adapter answers "how do I pay this"; the
// route (routes/) answers "who quotes and where do I redeem". Adapter names
// are open strings — real-money accounting keys off movesRealFunds, never
// off a name.

export type Rail = 'l402' | 'x402' | 'mpp' | 'reseller';

export interface PaymentRequest {
  rail: Rail;
  network: string;           // 'lightning' | 'eip155:8453' | 'zero-cogs' | …
  asset: string;             // 'BTC' | 'USD' | ERC-20 contract address
  amount: string;            // exact, smallest native unit, decimal string
  amountSats: number | null; // null on non-sat rails; every caller must decide
  amountUsd?: number | null; // optional USD quote amount for non-sat / reseller rails
  payTo: string | null;
  credential: string;        // macaroon | token | wrapper slug — echoed on redemption
  raw: string;               // bolt11 for l402; base64 accepts-entry for x402; canonical request JSON for reseller
  expiresAt: number | null;
}

export interface SettlementPayOptions {
  maxSats: number;
  maxUsd?: number;
  nowMs?: number;
}

export interface Settlement {
  proof: string;
  proofKind: 'preimage' | 'txhash' | 'zero-cogs' | 'authorization';
  txHash?: string;
  paidSats: number;          // 0 on a non-sat rail
  paidAmount: string;        // exact native smallest unit
  feeSats: number;
  durationMs: number;
  /** @deprecated alias of proof when proofKind is 'preimage'; kept for the PoC-era tests */
  preimage: string;
}

export interface SettlementAdapter {
  name: string;              // open — no union
  rails: Rail[];
  networks: string[];        // '*' permitted
  minSats: number;
  movesRealFunds: boolean;
  canSettle(req: PaymentRequest): boolean;
  quoteFeeSats?(req: PaymentRequest, opts?: { nowMs?: number }): Promise<number>;
  pay(req: PaymentRequest, opts: SettlementPayOptions): Promise<Settlement>;
  /** @deprecated bolt11-only PoC surface; use pay() */
  payInvoice(invoice: string, opts: { maxSats: number }): Promise<Settlement>;
}

export class SettlementError extends Error {
  code:
    | 'PAY_FAILED'
    | 'PREIMAGE_UNAVAILABLE'
    | 'SETTLEMENT_UNCERTAIN'
    | 'BELOW_MIN'
    | 'OVER_MAX'
    | 'RAIL_UNAVAILABLE';
  constructor(code: SettlementError['code'], message: string) {
    super(message);
    this.name = 'SettlementError';
    this.code = code;
  }
}

const POSITIVE_DIGITS_RE = /^\d+$/;
const PAYMENT_HASH_HEX_RE = /^[0-9a-fA-F]{64}$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export function decodeInvoice(invoice: string): {
  amountSats: number;
  paymentHash: string;
  expiresAt: number | null;
} {
  let decoded: { sections: { name: string; value?: unknown }[]; expiry?: unknown };
  try {
    decoded = decodeBolt11(invoice) as {
      sections: { name: string; value?: unknown }[];
      expiry?: unknown;
    };
  } catch {
    throw new SettlementError('PAY_FAILED', 'bolt11 invoice could not be decoded');
  }

  const amountMsat = decoded.sections.find((s) => s.name === 'amount')?.value;
  const paymentHash = decoded.sections.find((s) => s.name === 'payment_hash')?.value;
  if (typeof amountMsat !== 'string' || !POSITIVE_DIGITS_RE.test(amountMsat)) {
    throw new SettlementError('PAY_FAILED', 'bolt11 invoice missing positive amount');
  }
  const msats = BigInt(amountMsat);
  if (msats <= 0n) {
    throw new SettlementError('PAY_FAILED', 'bolt11 invoice amount must be positive');
  }
  const satsBig = (msats + 999n) / 1000n;
  if (satsBig > MAX_SAFE_BIGINT) {
    throw new SettlementError('PAY_FAILED', 'bolt11 invoice amount exceeds safe integer range');
  }
  if (typeof paymentHash !== 'string' || !PAYMENT_HASH_HEX_RE.test(paymentHash)) {
    throw new SettlementError('PAY_FAILED', 'bolt11 invoice missing valid 64-hex payment hash');
  }

  const timestampSec = Number(decoded.sections.find((s) => s.name === 'timestamp')?.value);
  const expirySec = Number(decoded.expiry);
  const expiresAt =
    Number.isFinite(timestampSec) && Number.isFinite(expirySec)
      ? (timestampSec + expirySec) * 1000
      : null;

  return {
    amountSats: Number(satsBig),
    paymentHash: paymentHash.toLowerCase(),
    expiresAt
  };
}

// Turns a bolt11 into the canonical l402 PaymentRequest shape.
export function paymentRequestFromInvoice(invoice: string, credential: string): PaymentRequest {
  const { amountSats, expiresAt } = decodeInvoice(invoice);
  return {
    rail: 'l402',
    network: 'lightning',
    asset: 'BTC',
    amount: String(amountSats),
    amountSats,
    payTo: null,
    credential,
    raw: invoice,
    expiresAt
  };
}

export interface AdapterRegistry {
  register(a: SettlementAdapter, opts?: { onlyWhenPinned?: boolean }): void;
  select(req: PaymentRequest): SettlementAdapter | null;
  all(): SettlementAdapter[];
}

export function createAdapterRegistry(opts: { pinned?: string } = {}): AdapterRegistry {
  const adapters: { adapter: SettlementAdapter; onlyWhenPinned: boolean }[] = [];
  return {
    register(adapter, regOpts = {}) {
      adapters.push({ adapter, onlyWhenPinned: regOpts.onlyWhenPinned ?? false });
    },
    select(req) {
      const able = adapters
        .filter(({ adapter, onlyWhenPinned }) =>
          adapter.canSettle(req) &&
          (req.amountSats === null || req.amountSats >= adapter.minSats) &&
          (!onlyWhenPinned || opts.pinned === adapter.name)
        )
        .map(({ adapter }) => adapter);
      if (able.length === 0) return null;
      if (opts.pinned) {
        const pinned = able.find((a) => a.name === opts.pinned);
        if (pinned) return pinned;
      }
      return able.find((a) => a.movesRealFunds) ?? able[0];
    },
    all() {
      return adapters.map(({ adapter }) => adapter);
    }
  };
}

export function buildRegistry(config: {
  settlementAdapter: string;
  breez?: BreezConfig;
  breezSpark?: SettlementAdapter | null;
  signerProvider?: SignerProvider;
  tempoRpcUrl?: string;
  tempoClient?: TempoClientInput;
  tempoRpcTimeoutMs?: number;
  vendorKeys?: Record<string, string>;
}): AdapterRegistry {
  const registry = createAdapterRegistry({
    pinned: config.settlementAdapter === 'mock' ? 'mock' : undefined
  });
  if (config.breezSpark !== undefined) {
    if (config.breezSpark !== null) {
      registry.register(config.breezSpark);
    }
  } else if (config.settlementAdapter !== 'mock' && config.breez?.configured) {
    registry.register(createBreezSparkSettlement(config.breez));
  }
  const signer = config.signerProvider;
  // When an explicit SignerProvider is supplied (or Privy wallets are configured),
  // scope mock to L402 so SETTLEMENT_ADAPTER=mock never shadows SignerProvider-backed x402/MPP.
  const mockRails: Rail[] = signer ? ['l402'] : ['l402', 'x402'];
  // the mock is a test double: reachable only by explicit pin, never by fallback
  registry.register(createMockSettlement({ rails: mockRails }), { onlyWhenPinned: true });

  if (signer?.isConfigured('base')) {
    registry.register(createX402Settlement({ signer }));
  } else {
    registry.register(createX402Stub());
  }

  if (signer?.isConfigured('tempo')) {
    registry.register(
      createMppTempoSettlement({
        signer,
        tempoRpcUrl: config.tempoRpcUrl,
        tempoClient: config.tempoClient,
        rpcTimeoutMs: config.tempoRpcTimeoutMs
      })
    );
  }

  registry.register(createZeroCogsSettlement());
  if (config.vendorKeys && Object.keys(config.vendorKeys).length > 0) {
    registry.register(createWholesaleResellerSettlement());
  }
  return registry;
}

export function hasSettleableAdapterForRail(registry: AdapterRegistry, rail: Rail): boolean {
  let network: string;
  let asset: string;
  if (rail === 'x402') {
    network = BASE_NETWORK;
    asset = BASE_USDC_ADDRESS;
  } else if (rail === 'mpp') {
    network = TEMPO_NETWORK;
    asset = TEMPO_USDC_E_ADDRESS;
  } else if (rail === 'l402') {
    network = 'lightning';
    asset = 'BTC';
  } else {
    network = 'zero-cogs';
    asset = 'USD';
  }
  const probeReq: PaymentRequest = {
    rail,
    network,
    asset,
    amount: rail === 'l402' ? String(Number.MAX_SAFE_INTEGER) : '1',
    amountSats: rail === 'l402' ? Number.MAX_SAFE_INTEGER : null,
    amountUsd: null,
    payTo: null,
    credential: '',
    raw: '',
    expiresAt: null
  };
  const adapter = registry.select(probeReq);
  if (!adapter) return false;
  return adapter.movesRealFunds || rail === 'reseller' || adapter.name === 'mock';
}

export function filterSettleableRouteNames(routeNames: string[], registry: AdapterRegistry): string[] {
  const canX402 = hasSettleableAdapterForRail(registry, 'x402');
  const canMpp = hasSettleableAdapterForRail(registry, 'mpp');
  const canL402 = hasSettleableAdapterForRail(registry, 'l402');
  return routeNames.filter((name) => {
    if (name === 'direct-x402' && !canX402) return false;
    if (name === 'direct-mpp' && !canMpp) return false;
    if ((name === 'direct-l402' || name === 'l402space') && !canL402) return false;
    return true;
  });
}

export function filterSettleableRoutes<T extends { name: string }>(routes: T[], registry: AdapterRegistry): T[] {
  const canX402 = hasSettleableAdapterForRail(registry, 'x402');
  const canMpp = hasSettleableAdapterForRail(registry, 'mpp');
  const canL402 = hasSettleableAdapterForRail(registry, 'l402');
  return routes.filter((r) => {
    if (r.name === 'direct-x402' && !canX402) return false;
    if (r.name === 'direct-mpp' && !canMpp) return false;
    if ((r.name === 'direct-l402' || r.name === 'l402space') && !canL402) return false;
    return true;
  });
}
