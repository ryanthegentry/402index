import { createHash } from 'node:crypto';
import type { PaymentRequest, Settlement, SettlementAdapter, SettlementPayOptions } from './index.js';
import { SettlementError } from './index.js';

// $0-COGS public/government API wrapper settlement adapter.
// Moves zero upstream funds (movesRealFunds: false, minSats: 0), so L402
// settlement floors (realFloors) stay unchanged, while emitting a deterministic
// public payment proof ("zero-cogs:<slug>:<sha256>") preserved verbatim in #439
// bilateral Ed25519 Merkle receipts.
export function createZeroCogsSettlement(): SettlementAdapter {
  async function pay(req: PaymentRequest): Promise<Settlement> {
    if (req.rail !== 'reseller' || req.network !== 'zero-cogs') {
      throw new SettlementError(
        'RAIL_UNAVAILABLE',
        `zero-cogs adapter only settles rail "reseller" on network "zero-cogs", got "${req.rail}/${req.network}"`
      );
    }
    const slug = (req.credential ?? '').trim();
    if (!slug) {
      throw new SettlementError('PAY_FAILED', 'zero-cogs settlement requires wrapper slug in credential');
    }
    const digest = createHash('sha256').update(req.raw, 'utf8').digest('hex');
    const proof = `zero-cogs:${slug}:${digest}`;
    return {
      proof,
      proofKind: 'zero-cogs',
      paidSats: 0,
      paidAmount: '0',
      feeSats: 0,
      durationMs: 0,
      preimage: ''
    };
  }

  return {
    name: 'zero-cogs',
    rails: ['reseller'],
    networks: ['zero-cogs'],
    minSats: 0,
    movesRealFunds: false,
    canSettle: (req: PaymentRequest) => req.rail === 'reseller' && req.network === 'zero-cogs',
    pay,
    async payInvoice(): Promise<Settlement> {
      throw new SettlementError('RAIL_UNAVAILABLE', 'zero-cogs adapter does not pay bolt11 invoices');
    }
  };
}

// Track 2 commercial wholesale API wrapper settlement adapter.
// Moves real off-chain USD wholesale COGS (movesRealFunds: true, minSats: 0),
// enforces opts.maxUsd, and emits a deterministic non-secret payment proof
// ("wholesale:<slug>:<sha256(req.raw)>") preserved verbatim in #439 receipts.
export function createWholesaleResellerSettlement(): SettlementAdapter {
  async function pay(req: PaymentRequest, opts: SettlementPayOptions): Promise<Settlement> {
    if (req.rail !== 'reseller' || req.network !== 'commercial-wholesale') {
      throw new SettlementError(
        'RAIL_UNAVAILABLE',
        `wholesale-reseller adapter only settles rail "reseller" on network "commercial-wholesale", got "${req.rail}/${req.network}"`
      );
    }
    const slug = (req.credential ?? '').trim();
    if (!slug) {
      throw new SettlementError('PAY_FAILED', 'wholesale-reseller settlement requires wrapper slug in credential');
    }
    const amountUsd = req.amountUsd;
    if (typeof amountUsd !== 'number' || !Number.isFinite(amountUsd) || amountUsd <= 0) {
      throw new SettlementError('PAY_FAILED', 'wholesale-reseller settlement requires a positive amountUsd');
    }
    if (typeof opts?.maxUsd === 'number' && Number.isFinite(opts.maxUsd) && amountUsd > opts.maxUsd) {
      throw new SettlementError(
        'OVER_MAX',
        `wholesale-reseller amount $${amountUsd.toFixed(4)} exceeds maxUsd $${opts.maxUsd.toFixed(4)}`
      );
    }
    const digest = createHash('sha256').update(req.raw, 'utf8').digest('hex');
    const proof = `wholesale:${slug}:${digest}`;
    return {
      proof,
      proofKind: 'authorization',
      paidSats: 0,
      paidAmount: req.amount,
      feeSats: 0,
      durationMs: 0,
      preimage: ''
    };
  }

  return {
    name: 'wholesale-reseller',
    rails: ['reseller'],
    networks: ['commercial-wholesale'],
    minSats: 0,
    movesRealFunds: true,
    canSettle: (req: PaymentRequest) => req.rail === 'reseller' && req.network === 'commercial-wholesale',
    pay,
    async payInvoice(): Promise<Settlement> {
      throw new SettlementError('RAIL_UNAVAILABLE', 'wholesale-reseller adapter does not pay bolt11 invoices');
    }
  };
}
