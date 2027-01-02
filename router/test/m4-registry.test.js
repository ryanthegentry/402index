import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildRegistry, SettlementError } from '../dist/settlement/index.js';
import { createBreezSparkSettlement } from '../dist/settlement/breez-spark.js';
import { createMockSettlement } from '../dist/settlement/mock.js';

const fx = JSON.parse(readFileSync(new URL('./fixtures/settlement.json', import.meta.url), 'utf8'));
const FX_NOW_MS = 1_785_300_000 * 1000;
const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const l402Req = (over = {}) => ({
  rail: 'l402', network: 'lightning', asset: 'BTC',
  amount: '580', amountSats: 580, payTo: null,
  credential: 'tok', raw: fx.paidInvoice580, expiresAt: null, ...over
});
const x402Req = {
  rail: 'x402', network: 'eip155:8453',
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  amount: '10000', amountSats: null, payTo: '0x85BdB78',
  credential: '', raw: 'base64stuff', expiresAt: null
};

const configuredBreez = {
  apiKey: 'test-key',
  mnemonic: TEST_MNEMONIC,
  storageDir: '/tmp/unused-m4-breez',
  maxFeeSats: 15,
  maxFeeBps: 500,
  configured: true
};

function registry(pin) {
  return buildRegistry({
    settlementAdapter: pin ?? 'breez-spark',
    breez: configuredBreez
  });
}

test('M4a: an in-range l402/lightning request selects breez-spark when configured', () => {
  const adapter = registry().select(l402Req({ amountSats: 1, amount: '1' }));
  assert.equal(adapter.name, 'breez-spark');
  assert.equal(adapter.movesRealFunds, true);
  assert.equal(adapter.minSats, 1);
});

test('M4b: a request under the settlement floor (0 sats) or with unconfigured breez selects nothing', () => {
  assert.equal(registry().select(l402Req({ amountSats: 0, amount: '0' })), null);
  const unconf = buildRegistry({ settlementAdapter: 'breez-spark' });
  assert.equal(unconf.select(l402Req()), null);
});

test('M4c: an x402 request selects the stub, which refuses to pay with RAIL_UNAVAILABLE', async () => {
  const adapter = registry().select(x402Req);
  assert.equal(adapter.name, 'x402-stub');
  assert.equal(adapter.movesRealFunds, false);
  await assert.rejects(
    () => adapter.pay(x402Req, { maxSats: 2000 }),
    (err) => err instanceof SettlementError && err.code === 'RAIL_UNAVAILABLE' && /EVM|key|USDC/i.test(err.message)
  );
});

test('M4d: an unknown rail selects nothing rather than throwing', () => {
  assert.equal(registry().select({ ...x402Req, rail: 'mpp' }), null);
});

test('M4e: pinning SETTLEMENT_ADAPTER=mock wins over movesRealFunds preference', () => {
  const adapter = registry('mock').select(l402Req());
  assert.equal(adapter.name, 'mock');
  assert.equal(adapter.movesRealFunds, false);
});

test('M4f: breez-spark pays a PaymentRequest through the pay() surface and enforces preimage verification', async () => {
  const breez = createBreezSparkSettlement({
    apiKey: 'test-key',
    mnemonic: TEST_MNEMONIC,
    storageDir: '/tmp/unused-m4f-breez',
    nowMs: () => FX_NOW_MS,
    sdkLoader: async () => ({
      defaultConfig: (network) => ({ network, apiKey: undefined, preferSparkOverLightning: true }),
      connect: async () => ({
        prepareSendPayment: async () => ({ paymentMethod: { type: 'bolt11Invoice', lightningFeeSats: 1n }, amount: 580n }),
        sendPayment: async () => ({
          payment: { id: 'p1', status: 'completed', amount: 580n, fees: 1n, details: { type: 'lightning', htlcDetails: {} } }
        }),
        getInfo: async () => ({ balanceSats: 0n }),
        receivePayment: async () => ({ paymentRequest: '', fee: 0n }),
        disconnect: async () => {}
      })
    })
  });
  assert.deepEqual(breez.rails, ['l402']);
  assert.ok(breez.canSettle(l402Req()));
  assert.ok(!breez.canSettle(x402Req), 'breez-spark cannot settle x402');
  // missing preimage must fail loudly with PREIMAGE_UNAVAILABLE, never silently pass
  await assert.rejects(
    () => breez.pay(l402Req(), { maxSats: 2000 }),
    (err) => err instanceof SettlementError && err.code === 'PREIMAGE_UNAVAILABLE'
  );
});

test('M4g: mock settles any rail it claims, deterministically, with movesRealFunds false', async () => {
  const mock = createMockSettlement();
  assert.equal(mock.movesRealFunds, false);
  assert.ok(mock.canSettle(l402Req()));
  const s = await mock.pay(l402Req(), { maxSats: 2000 });
  assert.equal(s.paidSats, 580);
  assert.equal(s.proofKind, 'preimage');
  assert.match(s.proof, /^[0-9a-f]{64}$/);
});
