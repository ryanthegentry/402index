import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, statSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';

import { loadConfig } from '../dist/config.js';
import { openRouterDb } from '../dist/db.js';
import { priceQuoteMicros, satsToMicrosCeil, computeSpreadPriceMicros } from '../dist/billing/pricing.js';
import {
  buildRegistry,
  createAdapterRegistry,
  decodeInvoice,
  filterSettleableRouteNames,
  filterSettleableRoutes,
  hasSettleableAdapterForRail,
  SettlementError
} from '../dist/settlement/index.js';
import { createBreezSparkSettlement } from '../dist/settlement/breez-spark.js';
import { createRouterApp } from '../dist/index.js';
import { mintState, verifyState } from '../dist/state.js';
import { createDirectL402Route } from '../dist/routes/direct-l402.js';
import { createL402SpaceRoute } from '../dist/routes/l402space.js';
import { createDirectX402Route } from '../dist/routes/direct-x402.js';
import { createDirectMppRoute } from '../dist/routes/direct-mpp.js';
import { createSaasResellerRoute } from '../dist/routes/saas-reseller.js';
import {
  executeDirectLedgerCall,
  quoteDirectCandidates,
  shouldDegradeOnFeeQuoteError
} from '../dist/tools/invoke.js';
import { createGuards } from '../dist/guards.js';
import { createLedger } from '../dist/ledger.js';
import { createCredentials } from '../dist/credentials.js';
import { createBillingLedger } from '../dist/billing/ledger.js';
import { callInvoke } from './helpers/invoke-harness.js';

const STATE_KEY = 'ab'.repeat(32);
const BASE_TS_SEC = 1_785_300_000;
const BASE_NOW_MS = BASE_TS_SEC * 1000 + 60_000; // 60s after invoice creation, well before 3600s expiry
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const TEST_API_KEY = 'test-breez-api-key-fixture';

// Minimal deterministic BOLT11 builder for test invoices with known preimage & amount.
const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function bech32Polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= GEN[i];
  }
  return chk;
}
function bech32HrpExpand(hrp) {
  const ret = [];
  for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) >> 5);
  ret.push(0);
  for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) & 31);
  return ret;
}
function bytesToWords5(bytes) {
  const out = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}
function intToWords5(val, count) {
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    out.push(Number((BigInt(val) >> BigInt(i * 5)) & 31n));
  }
  return out;
}
function makeBolt11({ amountSats = 1, amountHrp = null, preimageHex = '11'.repeat(32), timestampSec = BASE_TS_SEC, expirySec = 3600 } = {}) {
  const hrp = amountHrp !== null ? `lnbc${amountHrp}` : amountSats > 0 ? `lnbc${amountSats * 10}n` : 'lnbc';
  const hash = createHash('sha256').update(Buffer.from(preimageHex, 'hex')).digest();
  const data = [
    ...intToWords5(timestampSec, 7),
    1, 1, 20, ...bytesToWords5(hash), // tag 'p' (payment_hash), 52 words
    6, 0, 4, ...intToWords5(expirySec, 4), // tag 'x' (expiry), 4 words
    ...new Array(104).fill(0) // 65-byte signature placeholder
  ];
  const pm = bech32Polymod([...bech32HrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [];
  for (let i = 0; i < 6; i++) checksum.push((pm >> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...checksum].map((w) => BECH32_CHARSET[w]).join('')}`;
}

function makeL402Req(invoice, amountSats, over = {}) {
  return {
    rail: 'l402',
    network: 'lightning',
    asset: 'BTC',
    amount: String(amountSats),
    amountSats,
    payTo: null,
    credential: 'mac-test',
    raw: invoice,
    expiresAt: (BASE_TS_SEC + 3600) * 1000,
    ...over
  };
}

function makeMockSdkModule(sdkHandlers = {}) {
  const calls = { defaultConfig: [], connect: [], prepare: [], send: [], getInfo: [], receive: [], disconnect: 0 };
  const sdk = {
    async prepareSendPayment(req) {
      calls.prepare.push(req);
      if (sdkHandlers.prepareSendPayment) return sdkHandlers.prepareSendPayment(req);
      return {
        paymentMethod: { type: 'bolt11Invoice', lightningFeeSats: 2n },
        amount: 1n
      };
    },
    async sendPayment(req) {
      calls.send.push(req);
      if (sdkHandlers.sendPayment) return sdkHandlers.sendPayment(req);
      return {
        payment: {
          id: 'pay-1',
          paymentType: 'send',
          status: 'completed',
          amount: 1n,
          fees: 2n,
          timestamp: BASE_TS_SEC,
          method: 'lightning',
          details: {
            type: 'lightning',
            invoice: req.prepareResponse?.invoice ?? '',
            destinationPubkey: '02' + '00'.repeat(32),
            htlcDetails: {
              paymentHash: createHash('sha256').update(Buffer.from('11'.repeat(32), 'hex')).digest('hex'),
              preimage: '11'.repeat(32),
              expiryTime: BASE_TS_SEC + 3600,
              status: 'preimageShared'
            }
          }
        }
      };
    },
    async getInfo(req) {
      calls.getInfo.push(req);
      if (sdkHandlers.getInfo) return sdkHandlers.getInfo(req);
      return { identityPubkey: '02' + 'aa'.repeat(32), balanceSats: 5000n, tokenBalances: new Map(), recoverableFundsSats: 0 };
    },
    async receivePayment(req) {
      calls.receive.push(req);
      if (sdkHandlers.receivePayment) return sdkHandlers.receivePayment(req);
      return {
        paymentRequest: makeBolt11({ amountSats: req.paymentMethod.amountSats, preimageHex: 'aa'.repeat(32) }),
        fee: 0n
      };
    },
    async disconnect() {
      calls.disconnect += 1;
      if (sdkHandlers.disconnect) return sdkHandlers.disconnect();
    }
  };
  const mod = {
    defaultConfig(network) {
      calls.defaultConfig.push(network);
      return { network, apiKey: undefined, preferSparkOverLightning: true };
    },
    async connect(req) {
      calls.connect.push(req);
      if (sdkHandlers.connect) return sdkHandlers.connect(req, sdk);
      return sdk;
    }
  };
  return { mod, sdk, calls };
}

async function callMcpInvoke(baseUrl, args, opts = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'invoke',
        arguments: args,
        ...(opts.requestState ? { _meta: { 'io.modelcontextprotocol/requestState': opts.requestState } } : {}),
        ...(opts.inputResponses ? { inputResponses: opts.inputResponses } : {})
      }
    })
  });
  return res.json();
}

describe('1. Config parsing, legacy coercion, and unconfigured boot', () => {
  test('coerces legacy SETTLEMENT_ADAPTER=golem and golem-http to breez-spark with non-secret warning; rejects unknown values', () => {
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      const defCfg = loadConfig({ ROUTER_STATE_KEY: STATE_KEY });
      assert.equal(defCfg.settlementAdapter, 'breez-spark');
      assert.equal(defCfg.breez.configured, false);
      assert.equal(defCfg.breez.maxFeeSats, 15);
      assert.equal(defCfg.breez.maxFeeBps, 500);
      assert.equal(defCfg.breez.storageDir, join(defCfg.dataDir, 'breez'));
      assert.equal('golemHttpUrl' in defCfg, false);
      assert.equal('golemHttpApiKey' in defCfg, false);
      assert.equal('golemCliDir' in defCfg, false);

      const golemCfg = loadConfig({
        ROUTER_STATE_KEY: STATE_KEY,
        SETTLEMENT_ADAPTER: 'golem',
        BREEZ_API_KEY: 'super-secret-breez-key',
        BREEZ_MNEMONIC: TEST_MNEMONIC
      });
      assert.equal(golemCfg.settlementAdapter, 'breez-spark');
      assert.equal(golemCfg.breez.configured, true);

      const golemHttpCfg = loadConfig({
        ROUTER_STATE_KEY: STATE_KEY,
        SETTLEMENT_ADAPTER: 'golem-http'
      });
      assert.equal(golemHttpCfg.settlementAdapter, 'breez-spark');
      assert.equal(golemHttpCfg.breez.configured, false);

      assert.ok(warnings.length >= 2, 'expected deprecation warnings for legacy golem adapters');
      for (const w of warnings) {
        assert.equal(w.includes('super-secret-breez-key'), false);
        assert.equal(w.includes(TEST_MNEMONIC), false);
      }

      assert.throws(
        () => loadConfig({ ROUTER_STATE_KEY: STATE_KEY, SETTLEMENT_ADAPTER: 'unknown-rail' }),
        /SETTLEMENT_ADAPTER/
      );
    } finally {
      console.warn = origWarn;
    }
  });

  test('validates BREEZ_MAX_FEE_SATS (0..10000), BREEZ_MAX_FEE_BPS (0..5000), and BREEZ_STORAGE_DIR', () => {
    const customDir = join(tmpdir(), 'custom-breez-dir');
    const cfg = loadConfig({
      ROUTER_STATE_KEY: STATE_KEY,
      BREEZ_API_KEY: `  ${TEST_API_KEY}  `,
      BREEZ_MNEMONIC: `  ${TEST_MNEMONIC}  `,
      BREEZ_STORAGE_DIR: `  ${customDir}  `,
      BREEZ_MAX_FEE_SATS: '0',
      BREEZ_MAX_FEE_BPS: '5000'
    });
    assert.equal(cfg.breez.apiKey, TEST_API_KEY);
    assert.equal(cfg.breez.mnemonic, TEST_MNEMONIC);
    assert.equal(cfg.breez.storageDir, customDir);
    assert.equal(cfg.breez.maxFeeSats, 0);
    assert.equal(cfg.breez.maxFeeBps, 5000);
    assert.equal(cfg.breez.configured, true);

    assert.throws(() => loadConfig({ ROUTER_STATE_KEY: STATE_KEY, BREEZ_MAX_FEE_SATS: '10001' }), /BREEZ_MAX_FEE_SATS/);
    assert.throws(() => loadConfig({ ROUTER_STATE_KEY: STATE_KEY, BREEZ_MAX_FEE_SATS: '-1' }), /BREEZ_MAX_FEE_SATS/);
    assert.throws(() => loadConfig({ ROUTER_STATE_KEY: STATE_KEY, BREEZ_MAX_FEE_BPS: '5001' }), /BREEZ_MAX_FEE_BPS/);
    assert.throws(() => loadConfig({ ROUTER_STATE_KEY: STATE_KEY, BREEZ_MAX_FEE_BPS: '12.5' }), /BREEZ_MAX_FEE_BPS/);
  });

  test('unconfigured boot omits breez-spark from buildRegistry and does not create storageDir', () => {
    const dir = mkdtempSync(join(tmpdir(), 'breez-unconf-'));
    const storageDir = join(dir, 'breez');
    try {
      const cfg = loadConfig({ ROUTER_STATE_KEY: STATE_KEY, ROUTER_DATA_DIR: dir });
      const reg = buildRegistry({ settlementAdapter: cfg.settlementAdapter, breez: cfg.breez });
      assert.equal(reg.all().some((a) => a.name === 'breez-spark'), false);
      assert.equal(hasSettleableAdapterForRail(reg, 'l402'), false);
      assert.equal(existsSync(storageDir), false, 'storageDir must not be created when unconfigured');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('2. Rail settleability probes, route filtering, and decodeInvoice hardening', () => {
  test('hasSettleableAdapterForRail, filterSettleableRoutes, and filterSettleableRouteNames gate direct-l402 & l402space', () => {
    const routeNames = ['saas-reseller', 'direct-x402', 'direct-mpp', 'direct-l402', 'l402space'];
    const routes = [
      createSaasResellerRoute({}),
      createDirectX402Route(),
      createDirectMppRoute(),
      createDirectL402Route(),
      createL402SpaceRoute()
    ];

    // Unconfigured L402
    const unconfReg = buildRegistry({ settlementAdapter: 'breez-spark' });
    assert.equal(hasSettleableAdapterForRail(unconfReg, 'l402'), false);
    assert.deepEqual(filterSettleableRouteNames(routeNames, unconfReg), ['saas-reseller']);
    assert.deepEqual(filterSettleableRoutes(routes, unconfReg).map((r) => r.name), ['saas-reseller']);

    // Configured breez-spark (minSats: 1, requires amountSats !== null)
    const breezAdapter = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(tmpdir(), 'unused-breez'),
      sdkLoader: async () => { throw new Error('must not load SDK during probe'); }
    });
    const breezReg = buildRegistry({ settlementAdapter: 'breez-spark', breezSpark: breezAdapter });
    assert.equal(hasSettleableAdapterForRail(breezReg, 'l402'), true);
    assert.deepEqual(filterSettleableRouteNames(routeNames, breezReg), ['saas-reseller', 'direct-l402', 'l402space']);
    assert.deepEqual(
      filterSettleableRoutes(routes, breezReg).map((r) => r.name),
      ['saas-reseller', 'direct-l402', 'l402space']
    );

    // Configured L402 double with minSats > 1 (e.g. 500) must also pass the probe
    const highFloorReg = createAdapterRegistry();
    highFloorReg.register({
      name: 'high-floor-l402',
      rails: ['l402'],
      networks: ['lightning'],
      minSats: 500,
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'l402' && req.network === 'lightning' && req.amountSats !== null,
      pay: async () => { throw new Error('unused'); },
      payInvoice: async () => { throw new Error('unused'); }
    });
    assert.equal(hasSettleableAdapterForRail(highFloorReg, 'l402'), true);
    assert.deepEqual(filterSettleableRouteNames(['direct-l402', 'l402space'], highFloorReg), ['direct-l402', 'l402space']);
  });

  test('decodeInvoice uses BigInt ceiling, validates paymentHash, returns expiresAt, and wraps errors as SettlementError', () => {
    const preimage = '22'.repeat(32);
    const expectedHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    const inv1sat = makeBolt11({ amountSats: 1, preimageHex: preimage, timestampSec: BASE_TS_SEC, expirySec: 600 });
    const decoded = decodeInvoice(inv1sat);
    assert.equal(decoded.amountSats, 1);
    assert.equal(decoded.paymentHash, expectedHash);
    assert.equal(decoded.expiresAt, (BASE_TS_SEC + 600) * 1000);

    // Sub-sat msat (1500p = 150 msat -> ceil to 1 sat; 15000p = 1500 msat -> ceil to 2 sats)
    const invSubSat = makeBolt11({ amountHrp: '15000p', preimageHex: preimage });
    assert.equal(decodeInvoice(invSubSat).amountSats, 2);

    // Malformed invoice -> SettlementError('PAY_FAILED')
    assert.throws(
      () => decodeInvoice('not-a-bolt11'),
      (err) => err instanceof SettlementError && err.code === 'PAY_FAILED'
    );

    // Zero-amount invoice -> SettlementError('PAY_FAILED')
    const amountless = makeBolt11({ amountSats: 0, preimageHex: preimage });
    assert.throws(
      () => decodeInvoice(amountless),
      (err) => err instanceof SettlementError && err.code === 'PAY_FAILED'
    );
  });
});

describe('3. Breez-Spark adapter settlement, error classification, timeouts, and lifecycle', () => {
  test('settles a 1-sat L402 invoice with preferSpark: false, bigint SDK fields, sha256 verification, and 0o700 storageDir', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'breez-1sat-'));
    const storageDir = join(dir, 'breez');
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const preimage = '33'.repeat(32);
    const inv = makeBolt11({ amountSats: 1, preimageHex: preimage });
    const expectedHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');

    const { mod, calls } = makeMockSdkModule({
      prepareSendPayment: async () => ({
        paymentMethod: { type: 'bolt11Invoice', lightningFeeSats: 2n },
        amount: 1n
      }),
      sendPayment: async () => ({
        payment: {
          id: 'p-1',
          paymentType: 'send',
          status: 'completed',
          amount: 1n,
          fees: 2n,
          timestamp: BASE_TS_SEC,
          method: 'lightning',
          details: {
            type: 'lightning',
            invoice: inv,
            destinationPubkey: '02' + '00'.repeat(32),
            htlcDetails: { paymentHash: expectedHash, preimage, expiryTime: BASE_TS_SEC + 3600, status: 'preimageShared' }
          }
        }
      })
    });

    const adapter = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir,
      maxFeeSats: 15,
      maxFeeBps: 500,
      nowMs: () => BASE_NOW_MS,
      sdkLoader: async () => mod
    });

    assert.equal(adapter.name, 'breez-spark');
    assert.equal(adapter.minSats, 1);
    assert.equal(adapter.movesRealFunds, true);
    assert.equal(existsSync(storageDir), false, 'storageDir created lazily on first connect');

    const req = makeL402Req(inv, 1);
    const fee = await adapter.quoteFeeSats(req, { nowMs: BASE_NOW_MS });
    assert.equal(fee, 2);
    assert.equal(existsSync(storageDir), true);
    assert.equal(statSync(storageDir).mode & 0o777, 0o700);
    assert.deepEqual(calls.prepare[0].paymentRequest, { type: 'input', input: inv });

    const settled = await adapter.pay(req, { maxSats: 3, nowMs: BASE_NOW_MS });
    assert.equal(settled.proof, preimage);
    assert.equal(settled.preimage, preimage);
    assert.equal(settled.proofKind, 'preimage');
    assert.equal(settled.paidSats, 1);
    assert.equal(settled.paidAmount, '1');
    assert.equal(settled.feeSats, 2);

    assert.equal(calls.connect.length, 1, 'single shared connection');
    assert.equal(calls.connect[0].config.apiKey, TEST_API_KEY);
    assert.equal(calls.connect[0].config.preferSparkOverLightning, false);
    assert.deepEqual(calls.send[0].options, {
      type: 'bolt11Invoice',
      preferSpark: false,
      completionTimeoutSecs: 30
    });

    const bal = await adapter.getBalance();
    assert.equal(bal.balanceSats, 5000);

    await adapter.disconnect();
    assert.equal(calls.disconnect, 1);
  });

  test('strictly classifies pre-dispatch errors, fee caps, failed/pending/timeout, and preimage mismatches', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'breez-err-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const preimage = '44'.repeat(32);
    const inv = makeBolt11({ amountSats: 10, preimageHex: preimage, timestampSec: BASE_TS_SEC, expirySec: 600 });
    const req = makeL402Req(inv, 10);

    // 1. Expired invoice -> PAY_FAILED without connecting
    let connectCalled = false;
    const expiredAdapter = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 's1'),
      nowMs: () => (BASE_TS_SEC + 600) * 1000,
      sdkLoader: async () => { connectCalled = true; throw new Error('must not connect'); }
    });
    await assert.rejects(
      () => expiredAdapter.quoteFeeSats(req),
      (e) => e instanceof SettlementError && e.code === 'PAY_FAILED'
    );
    await assert.rejects(
      () => expiredAdapter.pay(req, { maxSats: 100 }),
      (e) => e instanceof SettlementError && e.code === 'PAY_FAILED'
    );
    assert.equal(connectCalled, false);

    // 2. req.amountSats vs BOLT11 mismatch -> PAY_FAILED without connecting
    await assert.rejects(
      () => expiredAdapter.pay(makeL402Req(inv, 5), { maxSats: 100, nowMs: BASE_NOW_MS }),
      (e) => e instanceof SettlementError && e.code === 'PAY_FAILED'
    );

    // 3. Fast-fail OVER_MAX when invoice > maxSats without connecting
    await assert.rejects(
      () => expiredAdapter.pay(req, { maxSats: 9, nowMs: BASE_NOW_MS }),
      (e) => e instanceof SettlementError && e.code === 'OVER_MAX'
    );
    assert.equal(connectCalled, false);

    // 4. Non-bolt11Invoice method -> PAY_FAILED
    const nonBolt11 = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 's2'),
      nowMs: () => BASE_NOW_MS,
      sdkLoader: async () => makeMockSdkModule({
        prepareSendPayment: async () => ({ paymentMethod: { type: 'sparkAddress', address: 'sp1...', fee: 0n }, amount: 10n })
      }).mod
    });
    await assert.rejects(
      () => nonBolt11.quoteFeeSats(req),
      (e) => e instanceof SettlementError && e.code === 'PAY_FAILED'
    );

    // 5. Missing or negative lightningFeeSats -> PAY_FAILED (never ?? 0)
    const missingFee = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 's3'),
      nowMs: () => BASE_NOW_MS,
      sdkLoader: async () => makeMockSdkModule({
        prepareSendPayment: async () => ({ paymentMethod: { type: 'bolt11Invoice', lightningFeeSats: undefined }, amount: 10n })
      }).mod
    });
    await assert.rejects(
      () => missingFee.quoteFeeSats(req),
      (e) => e instanceof SettlementError && e.code === 'PAY_FAILED'
    );

    // 6. Fee exceeds safety cap -> OVER_MAX; amountSats + fee > maxSats -> OVER_MAX
    const highFee = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 's4'),
      maxFeeSats: 15,
      maxFeeBps: 500,
      nowMs: () => BASE_NOW_MS,
      sdkLoader: async () => makeMockSdkModule({
        prepareSendPayment: async () => ({ paymentMethod: { type: 'bolt11Invoice', lightningFeeSats: 16n }, amount: 10n })
      }).mod
    });
    await assert.rejects(
      () => highFee.quoteFeeSats(req),
      (e) => e instanceof SettlementError && e.code === 'OVER_MAX'
    );
    const overTotal = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 's5'),
      maxFeeSats: 15,
      maxFeeBps: 500,
      nowMs: () => BASE_NOW_MS,
      sdkLoader: async () => makeMockSdkModule({
        prepareSendPayment: async () => ({ paymentMethod: { type: 'bolt11Invoice', lightningFeeSats: 5n }, amount: 10n })
      }).mod
    });
    await assert.rejects(
      () => overTotal.pay(req, { maxSats: 14, nowMs: BASE_NOW_MS }),
      (e) => e instanceof SettlementError && e.code === 'OVER_MAX'
    );

    // 7. payment.status === 'failed' -> PAY_FAILED
    const failedPay = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 's6'),
      nowMs: () => BASE_NOW_MS,
      sdkLoader: async () => makeMockSdkModule({
        sendPayment: async () => ({ payment: { id: 'p-f', status: 'failed', amount: 10n, fees: 0n } })
      }).mod
    });
    await assert.rejects(
      () => failedPay.pay(req, { maxSats: 50, nowMs: BASE_NOW_MS }),
      (e) => e instanceof SettlementError && e.code === 'PAY_FAILED'
    );

    // 8. payment.status === 'pending', post-dispatch timeout, post-dispatch throw -> SETTLEMENT_UNCERTAIN
    const pendingPay = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 's7'),
      nowMs: () => BASE_NOW_MS,
      sdkLoader: async () => makeMockSdkModule({
        sendPayment: async () => ({ payment: { id: 'p-p', status: 'pending', amount: 10n, fees: 2n } })
      }).mod
    });
    await assert.rejects(
      () => pendingPay.pay(req, { maxSats: 50, nowMs: BASE_NOW_MS }),
      (e) => e instanceof SettlementError && e.code === 'SETTLEMENT_UNCERTAIN'
    );

    const timeoutPay = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 's8'),
      nowMs: () => BASE_NOW_MS,
      sendTimeoutMs: 25,
      sdkLoader: async () => makeMockSdkModule({
        sendPayment: () => new Promise((resolve) => {
          const h = setTimeout(() => resolve({ payment: { status: 'pending' } }), 5_000);
          t.after(() => clearTimeout(h));
        })
      }).mod
    });
    await assert.rejects(
      () => timeoutPay.pay(req, { maxSats: 50, nowMs: BASE_NOW_MS }),
      (e) => e instanceof SettlementError && e.code === 'SETTLEMENT_UNCERTAIN'
    );

    const throwPostDispatch = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 's9'),
      nowMs: () => BASE_NOW_MS,
      sdkLoader: async () => makeMockSdkModule({
        sendPayment: async () => { throw new Error('network reset mid-payment'); }
      }).mod
    });
    await assert.rejects(
      () => throwPostDispatch.pay(req, { maxSats: 50, nowMs: BASE_NOW_MS }),
      (e) => e instanceof SettlementError && e.code === 'SETTLEMENT_UNCERTAIN'
    );

    // 9. Preimage mismatch -> PREIMAGE_UNAVAILABLE
    const wrongPreimage = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 's10'),
      nowMs: () => BASE_NOW_MS,
      sdkLoader: async () => makeMockSdkModule({
        sendPayment: async () => ({
          payment: {
            id: 'p-bad',
            status: 'completed',
            amount: 10n,
            fees: 2n,
            details: { type: 'lightning', htlcDetails: { paymentHash: '00'.repeat(32), preimage: 'ff'.repeat(32) } }
          }
        })
      }).mod
    });
    await assert.rejects(
      () => wrongPreimage.pay(req, { maxSats: 50, nowMs: BASE_NOW_MS }),
      (e) => e instanceof SettlementError && e.code === 'PREIMAGE_UNAVAILABLE'
    );

    // 10. Pre-dispatch prepareSendPayment failure -> PAY_FAILED
    const prepFail = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 's11'),
      nowMs: () => BASE_NOW_MS,
      sdkLoader: async () => makeMockSdkModule({
        prepareSendPayment: async () => { throw new Error('no route'); }
      }).mod
    });
    await assert.rejects(
      () => prepFail.pay(req, { maxSats: 50, nowMs: BASE_NOW_MS }),
      (e) => e instanceof SettlementError && e.code === 'PAY_FAILED'
    );
  });

  test('recovers from transient connect failure, no-ops disconnect when unconnected, self-disconnects late connect, and bounds shutdown', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'breez-life-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    // 1. No-op disconnect when unconnected (never calls sdkLoader)
    let loaded = false;
    const idleAdapter = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 'idle'),
      sdkLoader: async () => { loaded = true; return makeMockSdkModule().mod; }
    });
    await idleAdapter.disconnect();
    assert.equal(loaded, false);

    // 2. Transient connect failure recovers on next call
    let connectAttempts = 0;
    const { mod: recoverMod } = makeMockSdkModule({
      connect: async (_req, sdk) => {
        connectAttempts += 1;
        if (connectAttempts === 1) throw new Error('transient spark outage');
        return sdk;
      }
    });
    const recoverAdapter = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 'recover'),
      sdkLoader: async () => recoverMod
    });
    await assert.rejects(
      () => recoverAdapter.getBalance(),
      (e) => e instanceof SettlementError && e.code === 'PAY_FAILED'
    );
    const bal = await recoverAdapter.getBalance();
    assert.equal(bal.balanceSats, 5000);
    assert.equal(connectAttempts, 2);

    // 3. Late-resolving connect() after disconnect() self-disconnects immediately
    let resolveConnect;
    let lateDisconnects = 0;
    const { mod: lateMod } = makeMockSdkModule({
      connect: (_req, sdk) => new Promise((res) => { resolveConnect = () => res(sdk); }),
      disconnect: async () => { lateDisconnects += 1; }
    });
    const lateAdapter = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 'late'),
      sdkLoader: async () => lateMod
    });
    const pendingBal = lateAdapter.getBalance();
    await new Promise((r) => setTimeout(r, 10));
    const discPromise = lateAdapter.disconnect();
    resolveConnect();
    await assert.rejects(() => pendingBal, (e) => e instanceof SettlementError && e.code === 'PAY_FAILED');
    await discPromise;
    assert.equal(lateDisconnects, 1, 'late-resolving connect must self-disconnect exactly once');

    // 4. shutdown() bounds hanging disconnect() and still closes routerDb
    const hangingBreez = {
      name: 'breez-spark',
      rails: ['l402'],
      networks: ['lightning'],
      minSats: 1,
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'l402' && req.network === 'lightning' && req.amountSats !== null,
      pay: async () => { throw new Error('unused'); },
      payInvoice: async () => { throw new Error('unused'); },
      quoteFeeSats: async () => 0,
      getBalance: async () => ({ balanceSats: 0 }),
      createInvoice: async () => { throw new Error('unused'); },
      disconnect: () => new Promise((resolve) => {
        const h = setTimeout(resolve, 5_000);
        t.after(() => clearTimeout(h));
      })
    };
    const appDir = mkdtempSync(join(tmpdir(), 'breez-shutdown-'));
    t.after(() => rmSync(appDir, { recursive: true, force: true }));
    const cfg = loadConfig({ ROUTER_STATE_KEY: STATE_KEY, ROUTER_DATA_DIR: appDir });
    const { shutdown, routerDb } = createRouterApp(cfg, {
      breezSpark: hangingBreez,
      breezDisconnectTimeoutMs: 40
    });
    const start = Date.now();
    await shutdown();
    assert.ok(Date.now() - start < 1000, 'shutdown must bound hanging disconnect');
    assert.equal(routerDb.open, false, 'routerDb must still close after bounded disconnect timeout');
  });
});

describe('4. SSP fee pass-through, pricing, failover, caps, and real-SQLite migration', () => {
  test('priceQuoteMicros adds feeSats without mutating paymentRequest and rejects amountSats: 0 with feeSats > 0', () => {
    const req1 = makeL402Req(makeBolt11({ amountSats: 1 }), 1);
    const priced = priceQuoteMicros({ paymentRequest: req1, btcUsd: 100_000, feeSats: 3, spreadBps: 500 });
    const expectedCogs = satsToMicrosCeil(4, 100_000);
    assert.equal(priced.cogsMicros, expectedCogs);
    assert.equal(priced.buyerPriceMicros, computeSpreadPriceMicros(expectedCogs, 500));
    assert.equal(req1.amountSats, 1, 'must never mutate paymentRequest.amountSats');

    // Must reject amountSats: 0 even when feeSats is positive
    assert.throws(
      () => priceQuoteMicros({ paymentRequest: { ...req1, amountSats: 0 }, btcUsd: 100_000, feeSats: 5 }),
      RangeError
    );
    assert.throws(
      () => priceQuoteMicros({ paymentRequest: req1, btcUsd: 100_000, feeSats: -1 }),
      RangeError
    );
    assert.throws(
      () => priceQuoteMicros({ paymentRequest: req1, btcUsd: 100_000, feeSats: 1.5 }),
      RangeError
    );
  });

  test('prepareJob, quoteDirectCandidates, quote-to-pay drift cap, and non-degradation on adapter fee error', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'breez-invoke-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const db = openRouterDb(dir);
    t.after(() => db.close());

    const preimage1 = '55'.repeat(32);
    const inv1 = makeBolt11({ amountSats: 1, preimageHex: preimage1 });
    const preimage10 = '66'.repeat(32);
    const inv10 = makeBolt11({ amountSats: 10, preimageHex: preimage10 });

    const cfg = loadConfig({
      ROUTER_STATE_KEY: STATE_KEY,
      ROUTER_DATA_DIR: dir,
      ROUTER_ROUTE_ORDER: 'direct-l402',
      ROUTER_SPREAD_BPS: '500',
      ROUTER_MAX_SATS_PER_JOB: '50',
      BREEZ_API_KEY: TEST_API_KEY,
      BREEZ_MNEMONIC: TEST_MNEMONIC
    });

    const billingLedger = createBillingLedger(db, { trialDailyCogsCapMicros: 25_000_000 });
    billingLedger.creditAccount({
      accountId: 'acct-ssp',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 10_000_000,
      refId: 'seed:ssp-1'
    });

    const tokenHash = 'aa'.repeat(32);
    db.prepare('INSERT INTO tokens (token_hash, principal) VALUES (?, ?)').run(tokenHash, 'acct-ssp');
    const auth = {
      principal: 'acct-ssp',
      tokenHash,
      maxSatsPerJob: 50,
      maxTotalSats: 5000,
      vkId: null,
      maxUsdPerRun: null,
      maxUsdDaily: null,
      allowedCapabilities: null,
      allowedTiers: null,
      privacyTier: null,
      expiresAtMs: null
    };

    const candidate = {
      id: 'svc-l402-1sat',
      name: '1-sat API',
      url: 'https://api.l402test.example/ping',
      priceSats: 1,
      latencyMs: 50,
      httpMethod: 'GET',
      score: 1,
      fallback: false,
      degradedRoutes: [],
      belowCatalogFloor: false,
      protocol: 'L402',
      rails: ['l402'],
      capabilities: ['ping'],
      supplyTier: 'tier1_curated',
      privacyTier: 'green'
    };

    // 1. 1-sat invoice + 3-sat fee -> quotedUsd/cogsUsd reflect 4 sats
    let activeInv = inv1;
    let quotedFee = 3;
    let payMaxSatsSeen = null;
    let feeShouldThrow = false;
    const fetchImpl = async (url, init = {}) => {
      const authHdr = init.headers?.Authorization ?? init.headers?.authorization;
      if (authHdr && String(authHdr).startsWith('L402 ')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('payment required', {
        status: 402,
        headers: { 'www-authenticate': `L402 macaroon="MAC123=", invoice="${activeInv}"` }
      });
    };

    const adapter = {
      name: 'breez-spark',
      rails: ['l402'],
      networks: ['lightning'],
      minSats: 1,
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'l402' && req.network === 'lightning' && req.amountSats !== null,
      async quoteFeeSats() {
        if (feeShouldThrow) {
          throw new SettlementError('PAY_FAILED', `sdk failed with key=${TEST_API_KEY}`);
        }
        return quotedFee;
      },
      async pay(req, opts) {
        payMaxSatsSeen = opts.maxSats;
        if (req.amountSats + 5 > opts.maxSats) {
          throw new SettlementError('OVER_MAX', 'fee drifted above maxSats');
        }
        return {
          proof: preimage1,
          proofKind: 'preimage',
          preimage: preimage1,
          paidSats: req.amountSats,
          paidAmount: String(req.amountSats),
          feeSats: quotedFee,
          durationMs: 5
        };
      },
      payInvoice: async () => { throw new Error('unused'); }
    };

    const registry = createAdapterRegistry();
    registry.register(adapter);
    const deps = {
      config: cfg,
      routerDb: db,
      guards: createGuards(db, { maxSatsPerJob: cfg.maxSatsPerJob, maxTotalSats: cfg.maxTotalSats }),
      registry,
      routes: [createDirectL402Route({ resolveDns: PUBLIC_DNS })],
      ledger: createLedger(db),
      credentials: createCredentials(db),
      fetchImpl,
      btcUsd: async () => 100_000,
      nowMs: () => BASE_NOW_MS,
      billingLedger,
      resolveDns: PUBLIC_DNS
    };

    const q1 = await quoteDirectCandidates(deps, {
      capability: 'ping',
      input: 'hello',
      maxPriceUsd: 1.0,
      auth,
      candidatesOverride: [candidate]
    });
    assert.equal(q1.ok, true, JSON.stringify(q1));
    const exp1Cogs = satsToMicrosCeil(4, 100_000);
    assert.equal(q1.cogsUsd, exp1Cogs / 1e6);
    assert.equal(q1.quotedMicros, computeSpreadPriceMicros(exp1Cogs, 500));
    assert.equal(q1.quotedSats, 1);
    assert.equal(q1.quotedFeeSats, 3);

    // 2. 10-sat invoice + 4-sat fee -> reflects 14 sats
    activeInv = inv10;
    quotedFee = 4;
    const q10 = await quoteDirectCandidates(deps, {
      capability: 'ping',
      input: 'hello',
      maxPriceUsd: 1.0,
      auth,
      candidatesOverride: [{ ...candidate, priceSats: 10 }]
    });
    assert.equal(q10.ok, true, JSON.stringify(q10));
    const exp10Cogs = satsToMicrosCeil(14, 100_000);
    assert.equal(q10.cogsUsd, exp10Cogs / 1e6);
    assert.equal(q10.quotedMicros, computeSpreadPriceMicros(exp10Cogs, 500));
    assert.equal(q10.quotedSats, 10);
    assert.equal(q10.quotedFeeSats, 4);

    // 3. Quote-to-pay fee drift: adapter.pay maxSats is bounded to quotedSats + quotedFeeSats (10 + 4 = 14 < 50)
    const driftRes = await executeDirectLedgerCall(deps, {
      capability: 'ping',
      input: 'hello',
      maxPriceUsd: 1.0,
      auth,
      candidatesOverride: [{ ...candidate, priceSats: 10 }]
    });
    assert.equal(driftRes.ok, false);
    assert.equal(payMaxSatsSeen, 14, 'maxSats passed to adapter.pay must be bounded to quotedSats + quotedFeeSats');

    // 4. Adapter quoteFeeSats failure must NOT degrade remote candidate and must redact secrets
    feeShouldThrow = true;
    const quoteErrRes = await executeDirectLedgerCall(deps, {
      capability: 'ping',
      input: 'hello',
      maxPriceUsd: 1.0,
      auth,
      candidatesOverride: [candidate]
    });
    assert.equal(quoteErrRes.ok, false);
    assert.equal(quoteErrRes.error.includes(TEST_API_KEY), false, 'must sanitize secret from quote error');
    const degradedRows = db.prepare('SELECT * FROM degraded_candidates WHERE service_id = ?').all(candidate.id);
    assert.equal(degradedRows.length, 0, 'adapter quote error must NOT degrade remote candidate');

    // 5. guards.checkJob evaluates amountSats + quotedFeeSats
    feeShouldThrow = false;
    activeInv = inv10;
    quotedFee = 45; // 10 + 45 = 55 > maxSatsPerJob 50
    const capRes = await quoteDirectCandidates(deps, {
      capability: 'ping',
      input: 'hello',
      maxPriceUsd: 1.0,
      auth,
      candidatesOverride: [candidate]
    });
    assert.equal(capRes.ok, false);
    assert.match(capRes.error, /JOB_CAP/);
  });

  test('SETTLEMENT_UNCERTAIN outflow row books quotedFeeSats and failover loop applies quoteFeeSats', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'breez-uncertain-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const db = openRouterDb(dir);
    t.after(() => db.close());

    const preimageA = '77'.repeat(32);
    const invA = makeBolt11({ amountSats: 10, preimageHex: preimageA });
    const preimageB = '88'.repeat(32);
    const invB = makeBolt11({ amountSats: 5, preimageHex: preimageB });

    const cfg = loadConfig({
      ROUTER_STATE_KEY: STATE_KEY,
      ROUTER_DATA_DIR: dir,
      ROUTER_ROUTE_ORDER: 'direct-l402',
      ROUTER_SPREAD_BPS: '500',
      ROUTER_MAX_SATS_PER_JOB: '100',
      ROUTER_MAX_FAILOVER_LOSS_USD: '5'
    });
    const billingLedger = createBillingLedger(db, { trialDailyCogsCapMicros: 25_000_000 });
    billingLedger.creditAccount({
      accountId: 'acct-failover',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 10_000_000,
      refId: 'seed:fo-1'
    });

    const tokenHash = 'bb'.repeat(32);
    db.prepare('INSERT INTO tokens (token_hash, principal) VALUES (?, ?)').run(tokenHash, 'acct-failover');
    const auth = {
      principal: 'acct-failover',
      tokenHash,
      maxSatsPerJob: 100,
      maxTotalSats: 5000,
      vkId: null,
      maxUsdPerRun: null,
      maxUsdDaily: null,
      allowedCapabilities: null,
      allowedTiers: null,
      privacyTier: null,
      expiresAtMs: null
    };

    const payMaxSeen = [];
    const adapter = {
      name: 'breez-spark',
      rails: ['l402'],
      networks: ['lightning'],
      minSats: 1,
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'l402' && req.network === 'lightning' && req.amountSats !== null,
      async quoteFeeSats(req) {
        return req.amountSats === 10 ? 3 : 2;
      },
      async pay(req, opts) {
        payMaxSeen.push(opts.maxSats);
        if (req.amountSats === 10) {
          throw new SettlementError('SETTLEMENT_UNCERTAIN', 'timeout after dispatch');
        }
        return {
          proof: preimageB,
          proofKind: 'preimage',
          preimage: preimageB,
          paidSats: 5,
          paidAmount: '5',
          feeSats: 2,
          durationMs: 4
        };
      },
      payInvoice: async () => { throw new Error('unused'); }
    };

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      const authHdr = init.headers?.Authorization ?? init.headers?.authorization;
      if (u.includes('primary.example')) {
        return new Response('pay', { status: 402, headers: { 'www-authenticate': `L402 macaroon="M1=", invoice="${invA}"` } });
      }
      if (u.includes('fallback.example')) {
        if (authHdr && String(authHdr).startsWith('L402 ')) {
          return new Response(JSON.stringify({ answer: 'from-fallback' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('pay', { status: 402, headers: { 'www-authenticate': `L402 macaroon="M2=", invoice="${invB}"` } });
      }
      throw new Error(`unexpected url ${u}`);
    };

    const registry = createAdapterRegistry();
    registry.register(adapter);
    const deps = {
      config: cfg,
      routerDb: db,
      guards: createGuards(db, { maxSatsPerJob: cfg.maxSatsPerJob, maxTotalSats: cfg.maxTotalSats }),
      registry,
      routes: [createDirectL402Route({ resolveDns: PUBLIC_DNS })],
      ledger: createLedger(db),
      credentials: createCredentials(db),
      fetchImpl,
      btcUsd: async () => 100_000,
      nowMs: () => BASE_NOW_MS,
      billingLedger,
      resolveDns: PUBLIC_DNS
    };

    const primaryCand = {
      id: 'svc-primary',
      name: 'Primary',
      url: 'https://primary.example/v1',
      priceSats: 10,
      latencyMs: 50,
      httpMethod: 'GET',
      score: 1,
      fallback: false,
      degradedRoutes: [],
      belowCatalogFloor: false,
      protocol: 'L402',
      rails: ['l402'],
      capabilities: ['ping'],
      supplyTier: 'tier1_curated',
      privacyTier: 'green',
      fallbacks: [
        {
          id: 'svc-fallback',
          name: 'Fallback',
          url: 'https://fallback.example/v1',
          priceSats: 5,
          latencyMs: 50,
          httpMethod: 'GET',
          score: 0.9,
          fallback: true,
          degradedRoutes: [],
          belowCatalogFloor: false,
          protocol: 'L402',
          rails: ['l402'],
          capabilities: ['ping'],
          supplyTier: 'tier1_curated',
          privacyTier: 'green'
        }
      ]
    };

    const res = await executeDirectLedgerCall(deps, {
      capability: 'ping',
      input: 'hello',
      maxPriceUsd: 1.0,
      auth,
      candidatesOverride: [primaryCand]
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.serviceId, 'svc-fallback');
    assert.equal(res.feeSats, 2);
    assert.equal(res.candidatesConsidered, 2);
    assert.equal(typeof res.stageTimings.failover_quote_ms, 'number');
    assert.deepEqual(payMaxSeen, [13, 7], 'primary capped at 10+3=13, fallback capped at 5+2=7');

    const rows = db.prepare('SELECT service_id, sats, settled_sats, fee_sats, loss_sats, delivered FROM spend_ledger ORDER BY id ASC').all();
    assert.equal(rows.length, 2);
    // Primary uncertain row books quotedFeeSats=3
    assert.equal(rows[0].service_id, 'svc-primary');
    assert.equal(rows[0].settled_sats, 10);
    assert.equal(rows[0].fee_sats, 3);
    assert.equal(rows[0].sats, 13);
    assert.equal(rows[0].loss_sats, 13);
    assert.equal(rows[0].delivered, 0);
    // Fallback winning row
    assert.equal(rows[1].service_id, 'svc-fallback');
    assert.equal(rows[1].settled_sats, 5);
    assert.equal(rows[1].fee_sats, 2);
    assert.equal(rows[1].sats, 7);
    assert.equal(rows[1].delivered, 1);

    // Non-L402 rail (x402) omits quotedSats, quotedFeeSats, and feeSats
    const x402Challenge = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepts: [
          {
            scheme: 'exact',
            network: 'eip155:8453',
            asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            amount: '10000',
            payTo: '0x1111111111111111111111111111111111111111',
            maxTimeoutSeconds: 60
          }
        ]
      }),
      'utf8'
    ).toString('base64');
    const x402Registry = createAdapterRegistry();
    x402Registry.register({
      name: 'mock-x402',
      rails: ['x402'],
      networks: ['*'],
      minSats: 0,
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'x402',
      pay: async (req) => ({
        proof: 'x402-proof',
        proofKind: 'x402_payload',
        paidSats: 0,
        paidAmount: req.amount,
        feeSats: 0,
        durationMs: 1
      }),
      payInvoice: async () => { throw new Error('unused'); }
    });
    const x402Cand = {
      id: 'svc-x402-no-fee',
      name: 'x402 Ping',
      url: 'https://x402-ping.example/v1',
      priceSats: 0,
      priceUsd: 0.01,
      latencyMs: 20,
      httpMethod: 'GET',
      score: 1,
      fallback: false,
      degradedRoutes: [],
      belowCatalogFloor: false,
      protocol: 'x402',
      rails: ['x402'],
      capabilities: ['ping'],
      supplyTier: 'tier1_curated',
      privacyTier: 'green'
    };
    const x402Deps = {
      ...deps,
      registry: x402Registry,
      routes: [createDirectX402Route({ resolveDns: PUBLIC_DNS })],
      fetchImpl: async (_url, init = {}) => {
        const paidSig = init.headers?.['PAYMENT-SIGNATURE'] || init.headers?.['payment-signature'];
        if (paidSig) {
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('pay', { status: 402, headers: { 'payment-required': x402Challenge } });
      }
    };
    const qX402 = await quoteDirectCandidates(x402Deps, {
      capability: 'ping',
      input: 'hello',
      maxPriceUsd: 1.0,
      auth,
      candidatesOverride: [x402Cand]
    });
    assert.equal(qX402.ok, true, JSON.stringify(qX402));
    assert.equal('quotedSats' in qX402, false);
    assert.equal('quotedFeeSats' in qX402, false);

    const execX402 = await executeDirectLedgerCall(x402Deps, {
      capability: 'ping',
      input: 'hello',
      maxPriceUsd: 1.0,
      auth,
      candidatesOverride: [x402Cand]
    });
    assert.equal(execX402.ok, true, JSON.stringify(execX402));
    assert.equal('feeSats' in execX402, false);
  });

  test('migrates legacy pending_jobs lacking quoted_fee_sats and round-trips quotedFeeSats through consent-retry and spend_ledger', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'breez-migrate-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    // Create a legacy pending_jobs table lacking quoted_fee_sats
    const rawDb = new Database(join(dir, 'router.db'));
    rawDb.exec(`
      CREATE TABLE pending_jobs (
        nonce TEXT PRIMARY KEY,
        invoice TEXT NOT NULL,
        token TEXT NOT NULL,
        wrapped_url TEXT NOT NULL,
        http_method TEXT NOT NULL,
        body TEXT,
        candidates_considered INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO pending_jobs (nonce, invoice, token, wrapped_url, http_method)
      VALUES ('legacy-1', 'lnbc1', 'tok', 'https://example.com', 'GET');
    `);
    rawDb.close();

    // Verify migration adds quoted_fee_sats with DEFAULT 0
    const migratedDb = openRouterDb(dir);
    const cols = migratedDb.prepare('PRAGMA table_info(pending_jobs)').all().map((c) => c.name);
    assert.ok(cols.includes('quoted_fee_sats'), 'pending_jobs must gain quoted_fee_sats column');
    const legacyRow = migratedDb.prepare('SELECT quoted_fee_sats FROM pending_jobs WHERE nonce = ?').get('legacy-1');
    assert.equal(legacyRow.quoted_fee_sats, 0);

    // StatePayload accepts quotedFeeSats and rejects invalid values
    const validBlob = mintState(STATE_KEY, {
      principal: 'p1',
      upstream: 'https://example.com',
      serviceId: 's1',
      argsDigest: 'd1',
      quotedSats: 1,
      quotedFeeSats: 3,
      quotedUsd: 0.01,
      paymentIntentId: 'ledger:1',
      issuedAt: BASE_TS_SEC,
      ttlSeconds: 90,
      nonce: 'n-valid-1'
    });
    const verified = verifyState(STATE_KEY, migratedDb, validBlob, { principal: 'p1', argsDigest: 'd1', now: BASE_TS_SEC + 10 });
    assert.equal(verified.quotedFeeSats, 3);
    migratedDb.close();

    // Full MCP consent-retry round-trip with pending_jobs.quoted_fee_sats and spend_ledger.fee_sats
    const preimage = '99'.repeat(32);
    const inv = makeBolt11({ amountSats: 1, preimageHex: preimage });
    const { mod } = makeMockSdkModule({
      prepareSendPayment: async () => ({ paymentMethod: { type: 'bolt11Invoice', lightningFeeSats: 3n }, amount: 1n }),
      sendPayment: async () => ({
        payment: {
          id: 'p-consent',
          status: 'completed',
          amount: 1n,
          fees: 3n,
          details: {
            type: 'lightning',
            htlcDetails: {
              paymentHash: createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex'),
              preimage
            }
          }
        }
      })
    });

    const breezSpark = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 'breez'),
      nowMs: () => BASE_NOW_MS,
      sdkLoader: async () => mod
    });

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/ping/routes')) {
        return new Response(
          JSON.stringify({
            routes: [{
              id: 'svc-1sat',
              name: '1-sat',
              url: 'https://one-sat.example/ping',
              protocol: 'L402',
              rails: ['l402'],
              capabilities: ['ping'],
              supply_tier: 'tier1_curated',
              privacy_tier: 'green',
              health_status: 'healthy',
              http_method: 'GET',
              price_sats: 1,
              lnget_compatible: true,
              fallbacks: []
            }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://one-sat.example/ping')) {
        const authHdr = init.headers?.Authorization ?? init.headers?.authorization;
        if (authHdr && String(authHdr).startsWith('L402 ')) {
          return new Response(JSON.stringify({ pong: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('pay', { status: 402, headers: { 'www-authenticate': `L402 macaroon="MAC1=", invoice="${inv}"` } });
      }
      throw new Error(`unexpected fetch ${u}`);
    };

    const cfg = loadConfig({
      ROUTER_STATE_KEY: STATE_KEY,
      ROUTER_DATA_DIR: dir,
      ROUTER_ROUTE_ORDER: 'direct-l402',
      BREEZ_API_KEY: TEST_API_KEY,
      BREEZ_MNEMONIC: TEST_MNEMONIC
    });
    const { app, shutdown, routerDb, billingLedger } = createRouterApp(cfg, {
      breezSpark,
      fetchImpl,
      btcUsd: async () => 100_000,
      nowMs: () => BASE_NOW_MS,
      resolveDns: PUBLIC_DNS
    });
    billingLedger.creditAccount({
      accountId: 'wire-test-agent',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 10_000_000,
      refId: 'seed:consent-1sat'
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const args = { capability: 'ping', input: 'hello', max_price_usd: 1.0 };

    const cold = await callInvoke(baseUrl, args);
    assert.equal(cold.result.resultType, 'input_required');
    const pj = routerDb.prepare('SELECT quoted_fee_sats FROM pending_jobs WHERE nonce != ?').get('legacy-1');
    assert.equal(pj.quoted_fee_sats, 3, 'pending_jobs must persist quoted_fee_sats');

    const done = await callInvoke(baseUrl, args, {
      inputResponses: { consent: { action: 'accept', content: { approve: true } } },
      requestState: cold.result.requestState
    });
    assert.ok(!done.result.isError, JSON.stringify(done.result));
    const ledgerRow = routerDb.prepare('SELECT adapter, settled_sats, fee_sats, sats, delivered FROM spend_ledger ORDER BY id DESC LIMIT 1').get();
    assert.equal(ledgerRow.adapter, 'breez-spark');
    assert.equal(ledgerRow.settled_sats, 1);
    assert.equal(ledgerRow.fee_sats, 3);
    assert.equal(ledgerRow.sats, 4);
    assert.equal(ledgerRow.delivered, 1);
  });
});

describe('5. Admin Lightning routes (/admin/lightning/balance and /admin/lightning/invoice)', () => {
  async function startAdminApp(t, envOverrides = {}, appOverrides = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'breez-admin-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cfg = loadConfig({
      ROUTER_STATE_KEY: STATE_KEY,
      ROUTER_DATA_DIR: dir,
      ...envOverrides
    });
    const router = createRouterApp(cfg, appOverrides);
    const server = await new Promise((resolve) => {
      const s = router.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(async () => {
      await router.shutdown();
      await new Promise((resolve) => server.close(resolve));
    });
    return { baseUrl: `http://127.0.0.1:${server.address().port}`, ...router };
  }

  test('enforces 503 (admin unset) -> 401 (bad/missing bearer) -> unconfigured/mock (no WASM) ordering', async (t) => {
    // 1. Admin secret unset -> 503 on both routes with Cache-Control: no-store
    const noAdmin = await startAdminApp(t, { ROUTER_ADMIN_SECRET: '' });
    const r1 = await fetch(`${noAdmin.baseUrl}/admin/lightning/balance`);
    assert.equal(r1.status, 503);
    assert.equal(r1.headers.get('cache-control'), 'no-store');
    const r2 = await fetch(`${noAdmin.baseUrl}/admin/lightning/invoice`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount_sats: 1000 })
    });
    assert.equal(r2.status, 503);
    assert.equal(r2.headers.get('cache-control'), 'no-store');

    // 2. Admin secret set, Breez unconfigured -> 401 bad/missing bearer; 200/503 when authed without loading WASM
    const unconf = await startAdminApp(t, { ROUTER_ADMIN_SECRET: 'test-admin-secret-123' });
    const unauthBal = await fetch(`${unconf.baseUrl}/admin/lightning/balance`);
    assert.equal(unauthBal.status, 401);
    assert.equal(unauthBal.headers.get('cache-control'), 'no-store');
    const badBearer = await fetch(`${unconf.baseUrl}/admin/lightning/invoice`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
      body: JSON.stringify({ amount_sats: 1000 })
    });
    assert.equal(badBearer.status, 401);

    const okBal = await fetch(`${unconf.baseUrl}/admin/lightning/balance`, {
      headers: { authorization: 'Bearer test-admin-secret-123' }
    });
    assert.equal(okBal.status, 200);
    assert.equal(okBal.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await okBal.json(), {
      ok: true,
      configured: false,
      adapter: 'breez-spark',
      balance_sats: null
    });

    const unconfInv = await fetch(`${unconf.baseUrl}/admin/lightning/invoice`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-admin-secret-123', 'content-type': 'application/json' },
      body: JSON.stringify({ amount_sats: 1000 })
    });
    assert.equal(unconfInv.status, 503);
    assert.deepEqual(await unconfInv.json(), { ok: false, error: 'LIGHTNING_NOT_CONFIGURED' });

    // 3. SETTLEMENT_ADAPTER=mock with Breez env set -> treated as unconfigured without loading WASM
    const mockMode = await startAdminApp(t, {
      ROUTER_ADMIN_SECRET: 'test-admin-secret-123',
      SETTLEMENT_ADAPTER: 'mock',
      BREEZ_API_KEY: TEST_API_KEY,
      BREEZ_MNEMONIC: TEST_MNEMONIC
    });
    const mockBal = await fetch(`${mockMode.baseUrl}/admin/lightning/balance`, {
      headers: { authorization: 'Bearer test-admin-secret-123' }
    });
    assert.equal(mockBal.status, 200);
    assert.deepEqual(await mockBal.json(), {
      ok: true,
      configured: false,
      adapter: 'breez-spark',
      balance_sats: null
    });
    const mockInv = await fetch(`${mockMode.baseUrl}/admin/lightning/invoice`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-admin-secret-123', 'content-type': 'application/json' },
      body: JSON.stringify({ amount_sats: 1000 })
    });
    assert.equal(mockInv.status, 503);
    assert.deepEqual(await mockInv.json(), { ok: false, error: 'LIGHTNING_NOT_CONFIGURED' });
  });

  test('validates POST /admin/lightning/invoice body, serializes bigint balance, and redacts secrets on SDK errors', async (t) => {
    let failGetInfo = false;
    const { mod, calls } = makeMockSdkModule({
      getInfo: async () => {
        if (failGetInfo) throw new Error(`boom api=${TEST_API_KEY} mnemonic=${TEST_MNEMONIC}`);
        return { identityPubkey: '02' + 'bb'.repeat(32), balanceSats: 123456n, tokenBalances: new Map(), recoverableFundsSats: 0 };
      }
    });
    const dir = mkdtempSync(join(tmpdir(), 'breez-admin-ok-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const breezSpark = createBreezSparkSettlement({
      apiKey: TEST_API_KEY,
      mnemonic: TEST_MNEMONIC,
      storageDir: join(dir, 'breez'),
      nowMs: () => BASE_NOW_MS,
      sdkLoader: async () => mod
    });

    const { baseUrl } = await startAdminApp(
      t,
      {
        ROUTER_ADMIN_SECRET: 'test-admin-secret-ok',
        BREEZ_API_KEY: TEST_API_KEY,
        BREEZ_MNEMONIC: TEST_MNEMONIC
      },
      { breezSpark }
    );
    const headers = { authorization: 'Bearer test-admin-secret-ok', 'content-type': 'application/json' };

    // Valid balance (bigint -> safe integer JSON number)
    const balRes = await fetch(`${baseUrl}/admin/lightning/balance`, { headers });
    assert.equal(balRes.status, 200);
    assert.equal(balRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await balRes.json(), {
      ok: true,
      configured: true,
      adapter: 'breez-spark',
      balance_sats: 123456
    });

    // Invalid invoice payloads -> 400
    for (const badBody of [
      { amount_sats: 0 },
      { amount_sats: -5 },
      { amount_sats: 5_000_001 },
      { amount_sats: 10.5 },
      { amount_sats: '100' },
      { amount_sats: 100, description: 'a'.repeat(201) },
      { amount_sats: 100, description: 'bad\ncontrol' },
      { amount_sats: 100, description: 'bad\u007fdel' }
    ]) {
      const badRes = await fetch(`${baseUrl}/admin/lightning/invoice`, {
        method: 'POST',
        headers,
        body: JSON.stringify(badBody)
      });
      assert.equal(badRes.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
      assert.equal(badRes.headers.get('cache-control'), 'no-store');
    }

    // Valid invoice creation
    const invRes = await fetch(`${baseUrl}/admin/lightning/invoice`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ amount_sats: 2500, description: 'top-up #1' })
    });
    assert.equal(invRes.status, 200);
    assert.equal(invRes.headers.get('cache-control'), 'no-store');
    const invJson = await invRes.json();
    assert.equal(invJson.ok, true);
    assert.equal(invJson.adapter, 'breez-spark');
    assert.equal(invJson.amount_sats, 2500);
    assert.match(invJson.invoice, /^lnbc/);
    assert.deepEqual(calls.receive[0].paymentMethod, {
      type: 'bolt11Invoice',
      description: { type: 'memo', memo: 'top-up #1' },
      amountSats: 2500
    });

    // SDK error sanitizes secrets
    failGetInfo = true;
    const errRes = await fetch(`${baseUrl}/admin/lightning/balance`, { headers });
    assert.equal(errRes.status, 500);
    const errBody = await errRes.json();
    assert.equal(errBody.ok, false);
    assert.equal(errBody.error.includes(TEST_API_KEY), false);
    assert.equal(errBody.error.includes(TEST_MNEMONIC), false);
  });

  test('Issue #696: shouldDegradeOnFeeQuoteError classifies destination/invoice faults vs local wallet faults in unit, live invoke, skipDegrade, and failover', async (t) => {
    // 1. Unit matrix: destination routing & invoice faults -> true
    for (const err of [
      new SettlementError('PAY_FAILED', 'breez-spark prepareSendPayment failed: NO_PATH_FOUND'),
      new SettlementError('PAY_FAILED', 'breez-spark prepareSendPayment failed: no path to destination'),
      new SettlementError('PAY_FAILED', 'breez-spark prepareSendPayment failed: no route available'),
      new SettlementError('PAY_FAILED', 'route not found for destination'),
      new SettlementError('PAY_FAILED', 'destination is unroutable'),
      new SettlementError('PAY_FAILED', 'unable to find a route to payee'),
      new SettlementError('PAY_FAILED', 'unable to find path'),
      new SettlementError('PAY_FAILED', 'path not found'),
      new SettlementError('PAY_FAILED', 'breez-spark prepareSendPayment failed: INVALID_INVOICE'),
      new SettlementError('PAY_FAILED', 'invalid invoice format'),
      new SettlementError('PAY_FAILED', 'invoice expired'),
      new SettlementError('PAY_FAILED', 'bolt11 invoice is expired'),
      new SettlementError('PAY_FAILED', 'bolt11 invoice could not be decoded'),
      new SettlementError('PAY_FAILED', 'bolt11 invoice missing positive amount'),
      new SettlementError('PAY_FAILED', 'bolt11 amount (20 sats) does not match payment request amount (10 sats)'),
      new SettlementError('PAY_FAILED', 'breez-spark unexpected paymentMethod type: sparkAddress')
    ]) {
      assert.equal(
        shouldDegradeOnFeeQuoteError(err),
        true,
        `expected true for: ${err.message}`
      );
    }

    // 2. Unit matrix: non-PAY_FAILED SettlementError & router-local/wallet/network faults -> false
    for (const err of [
      new SettlementError('OVER_MAX', 'breez-spark lightning fee 99 sats exceeds cap 15 sats'),
      new SettlementError('BELOW_MIN', 'invoice of 0 sats is under the minimum of 1'),
      new SettlementError('RAIL_UNAVAILABLE', 'breez-spark unavailable'),
      new SettlementError('SETTLEMENT_UNCERTAIN', 'timeout after dispatch'),
      new SettlementError('PREIMAGE_UNAVAILABLE', 'missing preimage'),
      new SettlementError('PAY_FAILED', 'breez-spark connect timed out after 10000ms'),
      new SettlementError('PAY_FAILED', 'breez-spark connect failed: ECONNREFUSED'),
      new SettlementError('PAY_FAILED', 'breez-spark disconnected during connect'),
      new SettlementError('PAY_FAILED', 'breez-spark prepareSendPayment timed out after 10000ms'),
      new SettlementError('PAY_FAILED', 'breez-spark prepareSendPayment failed: No route to host'),
      new SettlementError('PAY_FAILED', 'breez-spark prepareSendPayment failed: insufficient balance'),
      new SettlementError('PAY_FAILED', 'breez-spark prepareSendPayment failed: not enough funds'),
      new SettlementError('PAY_FAILED', `sdk failed with key=${TEST_API_KEY}`)
    ]) {
      assert.equal(
        shouldDegradeOnFeeQuoteError(err),
        false,
        `expected false for: ${err.message}`
      );
    }

    // 3. Live invoke, skipDegrade: true, and failover DB integration
    const dir = mkdtempSync(join(tmpdir(), 'breez-fee-degrade-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const db = openRouterDb(dir);
    t.after(() => db.close());

    const preimageA = 'aa'.repeat(32);
    const invA = makeBolt11({ amountSats: 10, preimageHex: preimageA });
    const preimageB = 'bb'.repeat(32);
    const invB = makeBolt11({ amountSats: 5, preimageHex: preimageB });

    const cfg = loadConfig({
      ROUTER_STATE_KEY: STATE_KEY,
      ROUTER_DATA_DIR: dir,
      ROUTER_ROUTE_ORDER: 'direct-l402',
      ROUTER_SPREAD_BPS: '500',
      ROUTER_MAX_SATS_PER_JOB: '100',
      ROUTER_MAX_FAILOVER_LOSS_USD: '5',
      BREEZ_API_KEY: TEST_API_KEY
    });
    const billingLedger = createBillingLedger(db, { trialDailyCogsCapMicros: 25_000_000 });
    billingLedger.creditAccount({
      accountId: 'acct-fee-deg',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 10_000_000,
      refId: 'seed:fee-deg-1'
    });
    const tokenHash = 'cc'.repeat(32);
    db.prepare('INSERT INTO tokens (token_hash, principal) VALUES (?, ?)').run(tokenHash, 'acct-fee-deg');
    const auth = {
      principal: 'acct-fee-deg',
      tokenHash,
      maxSatsPerJob: 100,
      maxTotalSats: 5000,
      vkId: null,
      maxUsdPerRun: null,
      maxUsdDaily: null,
      allowedCapabilities: null,
      allowedTiers: null,
      privacyTier: null,
      expiresAtMs: null
    };

    let feeQuoteBehavior = () => 2;
    let primaryPayShouldUncertain = false;
    const adapter = {
      name: 'breez-spark',
      rails: ['l402'],
      networks: ['lightning'],
      minSats: 1,
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'l402' && req.network === 'lightning' && req.amountSats !== null,
      async quoteFeeSats(req) {
        return feeQuoteBehavior(req);
      },
      async pay(req) {
        if (primaryPayShouldUncertain && req.amountSats === 10) {
          throw new SettlementError('SETTLEMENT_UNCERTAIN', 'primary timeout');
        }
        return {
          proof: preimageA,
          proofKind: 'preimage',
          preimage: preimageA,
          paidSats: req.amountSats,
          paidAmount: String(req.amountSats),
          feeSats: 2,
          durationMs: 3
        };
      },
      payInvoice: async () => { throw new Error('unused'); }
    };

    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('primary-deg.example')) {
        return new Response('pay', { status: 402, headers: { 'www-authenticate': `L402 macaroon="M1=", invoice="${invA}"` } });
      }
      if (u.includes('fallback-deg.example')) {
        return new Response('pay', { status: 402, headers: { 'www-authenticate': `L402 macaroon="M2=", invoice="${invB}"` } });
      }
      throw new Error(`unexpected url ${u}`);
    };

    const registry = createAdapterRegistry();
    registry.register(adapter);
    const deps = {
      config: cfg,
      routerDb: db,
      guards: createGuards(db, { maxSatsPerJob: cfg.maxSatsPerJob, maxTotalSats: cfg.maxTotalSats }),
      registry,
      routes: [createDirectL402Route({ resolveDns: PUBLIC_DNS })],
      ledger: createLedger(db),
      credentials: createCredentials(db),
      fetchImpl,
      btcUsd: async () => 100_000,
      nowMs: () => BASE_NOW_MS,
      billingLedger,
      resolveDns: PUBLIC_DNS
    };

    const fallbackCand = {
      id: 'svc-fallback-fee-deg',
      name: 'Fallback Fee Deg',
      url: 'https://fallback-deg.example/v1',
      priceSats: 5,
      latencyMs: 50,
      httpMethod: 'GET',
      score: 0.9,
      fallback: true,
      degradedRoutes: [],
      belowCatalogFloor: false,
      protocol: 'L402',
      rails: ['l402'],
      capabilities: ['ping'],
      supplyTier: 'tier1_curated',
      privacyTier: 'green'
    };
    const primaryCand = {
      id: 'svc-primary-fee-deg',
      name: 'Primary Fee Deg',
      url: 'https://primary-deg.example/v1',
      priceSats: 10,
      latencyMs: 50,
      httpMethod: 'GET',
      score: 1,
      fallback: false,
      degradedRoutes: [],
      belowCatalogFloor: false,
      protocol: 'L402',
      rails: ['l402'],
      capabilities: ['ping'],
      supplyTier: 'tier1_curated',
      privacyTier: 'green',
      fallbacks: [fallbackCand]
    };

    // 3a. Degrading errors on live invoke record sanitized degraded_candidates, while skipDegrade:true writes 0 rows
    for (const [label, err] of [
      ['NO_PATH_FOUND', new SettlementError('PAY_FAILED', `breez-spark prepareSendPayment failed: NO_PATH_FOUND key=${TEST_API_KEY}`)],
      ['expired invoice', new SettlementError('PAY_FAILED', 'bolt11 invoice is expired')],
      ['INVALID_INVOICE', new SettlementError('PAY_FAILED', 'breez-spark prepareSendPayment failed: INVALID_INVOICE')]
    ]) {
      db.prepare('DELETE FROM degraded_candidates').run();
      feeQuoteBehavior = () => { throw err; };

      // Read-only quote (skipDegrade: true) must NOT degrade
      const qRes = await quoteDirectCandidates(deps, {
        capability: 'ping',
        input: 'hi',
        maxPriceUsd: 1.0,
        auth,
        candidatesOverride: [primaryCand],
        skipDegrade: true
      });
      assert.equal(qRes.ok, false);
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM degraded_candidates WHERE service_id = ?').get(primaryCand.id).n,
        0,
        `${label}: skipDegrade:true must not write degraded_candidates`
      );

      // Live invoke MUST record degraded_candidates with sanitized reason
      const invRes = await executeDirectLedgerCall(deps, {
        capability: 'ping',
        input: 'hi',
        maxPriceUsd: 1.0,
        auth,
        candidatesOverride: [primaryCand]
      });
      assert.equal(invRes.ok, false);
      const rows = db.prepare('SELECT route, reason FROM degraded_candidates WHERE service_id = ?').all(primaryCand.id);
      assert.equal(rows.length, 1, `${label}: live invoke must degrade candidate`);
      assert.equal(rows[0].route, 'direct-l402');
      assert.equal(rows[0].reason.includes(TEST_API_KEY), false, `${label}: reason must be sanitized`);
    }

    // 3b. Non-degrading errors on live invoke write 0 degraded_candidates rows
    for (const [label, err] of [
      ['connect timeout', new SettlementError('PAY_FAILED', 'breez-spark connect timed out after 10000ms')],
      ['prepareSendPayment timeout', new SettlementError('PAY_FAILED', 'breez-spark prepareSendPayment timed out after 10000ms')],
      ['No route to host', new SettlementError('PAY_FAILED', 'breez-spark prepareSendPayment failed: No route to host')],
      ['insufficient balance', new SettlementError('PAY_FAILED', 'breez-spark prepareSendPayment failed: insufficient balance')],
      ['OVER_MAX', new SettlementError('OVER_MAX', 'breez-spark lightning fee 50 sats exceeds cap 15 sats')],
      ['generic SDK error', new SettlementError('PAY_FAILED', 'breez-spark prepareSendPayment failed: internal sdk glitch')]
    ]) {
      db.prepare('DELETE FROM degraded_candidates').run();
      feeQuoteBehavior = () => { throw err; };
      const invRes = await executeDirectLedgerCall(deps, {
        capability: 'ping',
        input: 'hi',
        maxPriceUsd: 1.0,
        auth,
        candidatesOverride: [primaryCand]
      });
      assert.equal(invRes.ok, false);
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM degraded_candidates WHERE service_id = ?').get(primaryCand.id).n,
        0,
        `${label}: live invoke must NOT degrade candidate`
      );
    }

    // 3c. Failover hop: NO_PATH_FOUND degrades fallback with sanitized reason; No route to host / OVER_MAX do NOT degrade fallback
    primaryPayShouldUncertain = true;
    for (const [label, err, shouldDegrade] of [
      ['failover NO_PATH_FOUND', new SettlementError('PAY_FAILED', `NO_PATH_FOUND leak=${TEST_API_KEY}`), true],
      ['failover No route to host', new SettlementError('PAY_FAILED', 'breez-spark prepareSendPayment failed: No route to host'), false],
      ['failover OVER_MAX', new SettlementError('OVER_MAX', 'breez-spark lightning fee 50 sats exceeds cap 15 sats'), false]
    ]) {
      db.prepare('DELETE FROM degraded_candidates').run();
      feeQuoteBehavior = (req) => {
        if (req.amountSats === 5) throw err;
        return 2;
      };
      const invRes = await executeDirectLedgerCall(deps, {
        capability: 'ping',
        input: 'hi',
        maxPriceUsd: 1.0,
        auth,
        candidatesOverride: [primaryCand]
      });
      assert.equal(invRes.ok, false);
      const fbRows = db.prepare('SELECT route, reason FROM degraded_candidates WHERE service_id = ?').all(fallbackCand.id);
      assert.equal(
        fbRows.length,
        shouldDegrade ? 1 : 0,
        `${label}: expected ${shouldDegrade ? 1 : 0} degraded_candidates rows for fallback`
      );
      if (shouldDegrade) {
        assert.equal(fbRows[0].route, 'direct-l402');
        assert.equal(fbRows[0].reason.includes(TEST_API_KEY), false);
      }
    }
  });
});
