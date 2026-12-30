import { createHash } from 'node:crypto';
import type { PaymentRequest, Settlement, SettlementAdapter } from './index.js';
import { SettlementError } from './index.js';

// $0-COGS public/government API wrapper settlement adapter.
// Moves zero upstream funds (movesRealFunds: false, minSats: 0), so L402
// settlement floors (realFloors) stay unchanged, while emitting a deterministic
// public payment proof ("zero-cogs:<slug>:<sha256>") preserved verbatim in #439
// bilateral Ed25519 Merkle receipts.
export function createZeroCogsSettlement(): SettlementAdapter {
  async function pay(req: PaymentRequest): Promise<Settlement> {
    if (req.rail !== 'reseller') {
      throw new SettlementError(
        'RAIL_UNAVAILABLE',
        `zero-cogs adapter only settles rail "reseller", got "${req.rail}"`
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
    canSettle: (req: PaymentRequest) => req.rail === 'reseller',
    pay,
    async payInvoice(): Promise<Settlement> {
      throw new SettlementError('RAIL_UNAVAILABLE', 'zero-cogs adapter does not pay bolt11 invoices');
    }
  };
}
