import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { buildRegistry, SettlementError } from '../dist/settlement/index.js';
import { createBreezSparkSettlement } from '../dist/settlement/breez-spark.js';
import { createMockSettlement } from '../dist/settlement/mock.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fx = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'settlement.json'), 'utf8'));
const FX_NOW_MS = 1_785_300_000 * 1000;
const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

function makeBreez(handlers = {}) {
  const dir = mkdtempSync(join(tmpdir(), 't6-breez-'));
  const sdk = {
    async prepareSendPayment() {
      if (handlers.prepareSendPayment) return handlers.prepareSendPayment();
      return { paymentMethod: { type: 'bolt11Invoice', lightningFeeSats: 1n }, amount: 580n };
    },
    async sendPayment() {
      if (handlers.sendPayment) return handlers.sendPayment();
      return {
        payment: {
          id: 'p1',
          status: 'completed',
          amount: 580n,
          fees: 1n,
          details: { type: 'lightning', htlcDetails: { preimage: fx.preimage580 } }
        }
      };
    },
    async getInfo() {
      return { balanceSats: 5000n };
    },
    async receivePayment() {
      return { paymentRequest: fx.paidInvoice580, fee: 0n };
    },
    async disconnect() {}
  };
  const adapter = createBreezSparkSettlement({
    apiKey: 'test-key',
    mnemonic: TEST_MNEMONIC,
    storageDir: join(dir, 'breez'),
    nowMs: () => FX_NOW_MS,
    sdkLoader: async () => ({
      defaultConfig: (network) => ({ network, apiKey: undefined, preferSparkOverLightning: true }),
      connect: async () => sdk
    })
  });
  return { adapter, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('T6a: buildRegistry selects mock when pinned and breez-spark when configured', () => {
  const req = {
    rail: 'l402',
    network: 'lightning',
    asset: 'BTC',
    amount: '580',
    amountSats: 580,
    payTo: null,
    credential: 'c',
    raw: fx.paidInvoice580,
    expiresAt: null
  };
  const mockReg = buildRegistry({ settlementAdapter: 'mock' });
  assert.equal(mockReg.select(req).name, 'mock');

  const breezReg = buildRegistry({
    settlementAdapter: 'breez-spark',
    breez: {
      apiKey: 'test-key',
      mnemonic: TEST_MNEMONIC,
      storageDir: '/tmp/unused-breez',
      maxFeeSats: 15,
      maxFeeBps: 500,
      configured: true
    }
  });
  assert.equal(breezReg.select(req).name, 'breez-spark');
});

test('T6b: mock settlement is deterministic and spends nothing', async () => {
  const mock = createMockSettlement();
  const a = await mock.payInvoice(fx.paidInvoice580, { maxSats: 2000 });
  const b = await mock.payInvoice(fx.paidInvoice580, { maxSats: 2000 });
  assert.equal(a.preimage, b.preimage, 'same invoice, same synthetic preimage');
  assert.match(a.preimage, /^[0-9a-f]{64}$/);
  assert.equal(a.paidSats, 580, 'paidSats decoded from the bolt11 amount');
  assert.equal(mock.minSats, 0);
});

test('T6c: breez-spark has a 1-sat minimum floor', () => {
  const { adapter, cleanup } = makeBreez();
  try {
    assert.equal(adapter.minSats, 1);
    assert.equal(adapter.movesRealFunds, true);
  } finally {
    cleanup();
  }
});

test('T6d: breez-spark refuses an invoice over maxSats before connecting', async () => {
  const adapter = createBreezSparkSettlement({
    apiKey: 'test-key',
    mnemonic: TEST_MNEMONIC,
    storageDir: '/tmp/unused-breez-t6d',
    nowMs: () => FX_NOW_MS,
    sdkLoader: async () => { throw new Error('sdk must not load for over-max invoice'); }
  });
  await assert.rejects(
    () => adapter.payInvoice(fx.paidInvoice580, { maxSats: 500 }),
    (err) => err instanceof SettlementError && err.code === 'OVER_MAX'
  );
});

test('T6e: breez-spark verifies preimage against invoice payment hash and returns feeSats', async () => {
  const { adapter, cleanup } = makeBreez();
  try {
    const result = await adapter.payInvoice(fx.paidInvoice580, { maxSats: 2000 });
    assert.equal(result.preimage, fx.preimage580);
    assert.equal(result.paidSats, 580);
    assert.equal(result.feeSats, 1);
  } finally {
    cleanup();
  }
});

test('T6f: breez-spark confirmed failed payment surfaces as PAY_FAILED', async () => {
  const { adapter, cleanup } = makeBreez({
    sendPayment: async () => ({ payment: { id: 'p-fail', status: 'failed', amount: 580n, fees: 0n } })
  });
  try {
    await assert.rejects(
      () => adapter.payInvoice(fx.paidInvoice580, { maxSats: 2000 }),
      (err) => err instanceof SettlementError && err.code === 'PAY_FAILED'
    );
  } finally {
    cleanup();
  }
});

test('T6g: breez-spark rejects a preimage that does not match the invoice payment hash', async () => {
  const { adapter, cleanup } = makeBreez({
    sendPayment: async () => ({
      payment: {
        id: 'p-bad',
        status: 'completed',
        amount: 580n,
        fees: 1n,
        details: { type: 'lightning', htlcDetails: { preimage: 'f'.repeat(64) } }
      }
    })
  });
  try {
    await assert.rejects(
      () => adapter.payInvoice(fx.paidInvoice580, { maxSats: 2000 }),
      (err) => err instanceof SettlementError && err.code === 'PREIMAGE_UNAVAILABLE'
    );
  } finally {
    cleanup();
  }
});
