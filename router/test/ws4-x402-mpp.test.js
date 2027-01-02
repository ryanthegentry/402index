import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { createClient, custom, verifyTypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { tempo as tempoChain } from 'viem/tempo/chains';
import { TxEnvelopeTempo } from 'ox/tempo';
import { Credential as MppxCredential } from 'mppx';

import { loadConfig } from '../dist/config.js';
import { openRouterDb } from '../dist/db.js';
import { createLedger } from '../dist/ledger.js';
import { createReceiptStore, verifyReceiptProof } from '../dist/receipts.js';
import { buildUpstreamRequest, RequestBuildError } from '../dist/request-builder.js';
import { fetchCandidates, isLocusProxyHost } from '../dist/quote.js';
import { buildRegistry, SettlementError } from '../dist/settlement/index.js';
import { createMockSignerProvider } from '../dist/settlement/signer.js';
import { createPrivySignerProvider } from '../dist/settlement/privy-signer.js';
import {
  BASE_USDC_ADDRESS,
  createX402Settlement
} from '../dist/settlement/x402.js';
import {
  TEMPO_CHAIN_ID,
  TEMPO_USDC_E_ADDRESS,
  createMppTempoSettlement
} from '../dist/settlement/mpp-tempo.js';
import {
  parseX402Challenge,
  parseX402FromResponse,
  extractX402SettlementTxHash,
  X402ParseError
} from '../dist/challenge-x402.js';
import {
  parseMppChallenges,
  parse402Challenges,
  negotiate402Challenge,
  extractMppReceiptTxHash
} from '../dist/challenge.js';
import {
  buildRoutes,
  mergeQuoteHeaders,
  buildRedeemQuoteHeaders,
  mergeRedeemHeaders
} from '../dist/routes/index.js';
import { createRouterApp } from '../dist/index.js';
import { orderRoutesForCandidate } from '../dist/tools/invoke.js';
import { issueVerificationKey } from '../dist/auth.js';
import { callInvoke } from './helpers/invoke-harness.js';

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const PRIVATE_DNS = async () => [{ address: '10.0.0.42', family: 4 }];
const VALID_PAY_TO = '0x85BdB78Ad4C39565F767da6733a071F86BAEDb6b';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const TX_HASH_BASE = `0x${'a1'.repeat(32)}`;
const TX_HASH_TEMPO = `0x${'b2'.repeat(32)}`;
const FUTURE_ISO = '2099-01-01T00:00:00.000Z';
const PAST_ISO = '2020-01-01T00:00:00.000Z';

function b64Json(obj, { url = false } = {}) {
  const s = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
  return url ? s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : s;
}

function makeX402V2Header(overrides = {}) {
  const acceptsEntry = {
    scheme: overrides.scheme ?? 'exact',
    network: overrides.network ?? 'eip155:8453',
    asset: overrides.asset ?? BASE_USDC_ADDRESS,
    amount: overrides.amount ?? '10000',
    payTo: overrides.payTo ?? VALID_PAY_TO,
    maxTimeoutSeconds: overrides.maxTimeoutSeconds ?? 300,
    extra: overrides.extra ?? { name: 'USD Coin', version: '2' }
  };
  return b64Json(
    {
      x402Version: 2,
      resource: { url: 'https://api.example.com/v1/search' },
      accepts: overrides.accepts ?? [acceptsEntry]
    },
    { url: overrides.urlSafe === true }
  );
}

function makeX402V1Body(overrides = {}) {
  return JSON.stringify({
    x402Version: 1,
    accepts: [
      {
        scheme: overrides.scheme ?? 'exact',
        network: overrides.network ?? 'base',
        asset: overrides.asset ?? BASE_USDC_ADDRESS,
        maxAmountRequired: overrides.maxAmountRequired ?? '25000',
        payTo: overrides.payTo ?? VALID_PAY_TO,
        maxTimeoutSeconds: overrides.maxTimeoutSeconds ?? 300,
        extra: overrides.extra ?? { name: 'USD Coin', version: '2' }
      }
    ]
  });
}

function makeMppHeader(overrides = {}) {
  const reqObj = {
    amount: overrides.amount ?? '15000',
    currency: overrides.currency ?? TEMPO_USDC_E_ADDRESS,
    recipient: overrides.recipient ?? VALID_PAY_TO,
    methodDetails: {
      chainId: overrides.chainId ?? TEMPO_CHAIN_ID,
      ...(overrides.feePayer !== undefined ? { feePayer: overrides.feePayer } : { feePayer: true }),
      ...(overrides.supportedModes ? { supportedModes: overrides.supportedModes } : {})
    }
  };
  const requestB64 = b64Json(reqObj, { url: true });
  const parts = [
    `id="${overrides.id ?? 'chg-tempo-1'}"`,
    `realm="${overrides.realm ?? 'parallelmpp.dev'}"`,
    `method="${overrides.method ?? 'tempo'}"`,
    `intent="${overrides.intent ?? 'charge'}"`,
    `request="${requestB64}"`
  ];
  if (overrides.expires !== null) {
    parts.push(`expires="${overrides.expires ?? FUTURE_ISO}"`);
  }
  if (overrides.opaque !== undefined) {
    parts.push(`opaque="${overrides.opaque}"`);
  }
  if (overrides.header !== undefined) {
    parts.push(`header="${overrides.header}"`);
  }
  return `Payment ${parts.join(', ')}`;
}

// Offline mock Tempo viem client supporting both pull (feePayer) and push (broadcast) modes.
function createOfflineTempoClient({ pushTxHash = TX_HASH_TEMPO } = {}) {
  const rpcCalls = [];
  const client = createClient({
    chain: tempoChain,
    transport: custom({
      async request({ method, params }) {
        rpcCalls.push({ method, params });
        switch (method) {
          case 'eth_chainId':
            return `0x${TEMPO_CHAIN_ID.toString(16)}`;
          case 'eth_blockNumber':
            return '0x100';
          case 'eth_getBlockByNumber':
            return {
              number: '0x100',
              hash: `0x${'11'.repeat(32)}`,
              baseFeePerGas: '0x3b9aca00',
              timestamp: '0x67000000',
              gasLimit: '0x1c9c380',
              transactions: []
            };
          case 'eth_maxPriorityFeePerGas':
            return '0x3b9aca00';
          case 'eth_gasPrice':
            return '0x77359400';
          case 'eth_estimateGas':
            return '0x186a0';
          case 'eth_getTransactionCount':
            return '0x0';
          case 'eth_call':
            // Return 32-byte zero word (e.g. getUserToken -> zero address / no preference)
            return `0x${'00'.repeat(32)}`;
          case 'eth_sendRawTransactionSync':
            return {
              transactionHash: pushTxHash,
              status: '0x1',
              blockNumber: '0x101',
              blockHash: `0x${'22'.repeat(32)}`,
              logs: []
            };
          case 'eth_sendRawTransaction':
            return pushTxHash;
          case 'eth_getTransactionReceipt':
            return {
              transactionHash: pushTxHash,
              status: '0x1',
              blockNumber: '0x101',
              blockHash: `0x${'22'.repeat(32)}`,
              logs: []
            };
          default:
            throw new Error(`Unexpected offline Tempo RPC method: ${method}`);
        }
      }
    })
  });
  return { client, rpcCalls };
}

function makeFakeV2RoutesPayload(candidates) {
  return {
    capability: 'web-search',
    total: candidates.length,
    source: 'sqlite-fallback',
    routes: candidates.map((c, idx) => ({
      id: c.id ?? `svc-${idx + 1}`,
      name: c.name ?? `Service ${idx + 1}`,
      description: 'Search API',
      url: c.url,
      protocol: c.protocol ?? 'x402',
      rails: c.rails ?? (c.protocol === 'both' ? ['x402', 'MPP'] : [c.protocol ?? 'x402']),
      category: 'web-search',
      capabilities: ['web-search'],
      provider: c.provider ?? 'Provider',
      source: 'curated',
      health_status: 'healthy',
      http_method: c.http_method ?? 'POST',
      price_usd: c.price_usd ?? 0.01,
      price_sats: c.price_sats ?? null,
      latency_p50_ms: 100,
      reliability_score: 99,
      lnget_compatible: c.lnget_compatible ?? null,
      authority_score: c.authority_score ?? 0.8,
      delivery_verified: true,
      delivery_rate: 1.0,
      outcomes_count: 10,
      loss_sats: 0,
      input_schema: c.input_schema ?? {
        type: 'object',
        properties: { objective: { type: 'string' } },
        required: ['objective']
      },
      fallbacks: []
    }))
  };
}

async function startWs4Router({
  routeOrder,
  signerProvider,
  tempoClient,
  fetchImpl,
  receiptsEnabled = true,
  settlementAdapter = 'mock',
  mandateBudgetUsd = null,
  maxSatsPerJob = 2000
}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ws4-router-'));
  const stateKeyHex = 'cd'.repeat(32);
  const config = loadConfig({
    ROUTER_DATA_DIR: dataDir,
    ROUTER_STATE_KEY: stateKeyHex,
    SETTLEMENT_ADAPTER: settlementAdapter,
    ROUTER_ROUTE_ORDER: routeOrder,
    ROUTER_MAX_SATS_PER_JOB: String(maxSatsPerJob),
    ROUTER_MAX_TOTAL_SATS: '20000',
    ROUTER_RECEIPTS_ENABLED: receiptsEnabled ? 'true' : 'false'
  });
  const { app, shutdown, routerDb, receiptStore, billingLedger } = createRouterApp(config, {
    fetchImpl,
    resolveDns: PUBLIC_DNS,
    btcUsd: async () => 50_000,
    signerProvider,
    tempoClient
  });
  billingLedger.creditAccount({
    accountId: 'wire-test-agent',
    kind: 'credit_pack',
    bucket: 'paid',
    amountMicros: 100_000_000,
    refId: 'ws4-seed:wire-test-agent'
  });
  let token = null;
  let accountId = 'wire-test-agent';
  if (mandateBudgetUsd !== null) {
    accountId = 'acct_' + '44'.repeat(16);
    const nowMs = Date.now();
    routerDb
      .prepare('INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)')
      .run(accountId, nowMs, nowMs);
    billingLedger.creditAccount({
      accountId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: Math.round(mandateBudgetUsd * 1_000_000),
      refId: `ws4-seed:${accountId}`
    });
    token = issueVerificationKey(routerDb, accountId, { encryptionKeyHex: stateKeyHex }).token;
  }
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    billingLedger,
    accountId,
    token,
    routerDb,
    receiptStore,
    close: async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

// ─── 1. Parsers & validation ──────────────────────────────────────────────────

describe('1. x402 (v1 & v2), MPP per-segment parser, and receipt proof extractors', () => {
  test('parses x402 v2 base64 and base64url headers with amountUsd, expiresAt, and verbatim extra', () => {
    const nowMs = 1_750_000_000_000;
    const hStd = makeX402V2Header({
      amount: '12500',
      maxTimeoutSeconds: 120,
      extra: { name: 'Custom Base Coin', version: '3', customTag: 'keep-me' }
    });
    const parsedStd = parseX402Challenge(hStd, { networks: ['eip155:8453'], nowMs });
    assert.equal(parsedStd.rail, 'x402');
    assert.equal(parsedStd.network, 'eip155:8453');
    assert.equal(parsedStd.asset.toLowerCase(), BASE_USDC_ADDRESS.toLowerCase());
    assert.equal(parsedStd.amount, '12500');
    assert.equal(parsedStd.amountSats, null);
    assert.equal(parsedStd.amountUsd, 0.0125);
    assert.equal(parsedStd.payTo, VALID_PAY_TO);
    assert.equal(parsedStd.credential, 'x402-v2');
    assert.equal(parsedStd.expiresAt, nowMs + 120_000);
    assert.deepEqual(parsedStd.extra, { name: 'Custom Base Coin', version: '3', customTag: 'keep-me' });

    const hUrl = makeX402V2Header({ amount: '50000', urlSafe: true });
    const parsedUrl = parseX402Challenge(hUrl, { networks: ['eip155:8453'], nowMs });
    assert.equal(parsedUrl.amount, '50000');
    assert.equal(parsedUrl.amountUsd, 0.05);
  });

  test('parses x402 v1 402 JSON body with maxAmountRequired and normalizes "base" -> eip155:8453', () => {
    const nowMs = 1_750_000_000_000;
    const parsed = parseX402FromResponse({
      bodyText: makeX402V1Body({ maxAmountRequired: '25000', maxTimeoutSeconds: 90 }),
      networks: ['eip155:8453'],
      nowMs
    });
    assert.equal(parsed.rail, 'x402');
    assert.equal(parsed.network, 'eip155:8453');
    assert.equal(parsed.amount, '25000');
    assert.equal(parsed.amountSats, null);
    assert.equal(parsed.amountUsd, 0.025);
    assert.equal(parsed.credential, 'x402-v1');
    assert.equal(parsed.expiresAt, nowMs + 90_000);
  });

  test('rejects malformed x402 challenges (wrong scheme, wrong asset, zero payTo, non-positive amount)', () => {
    assert.throws(
      () => parseX402Challenge(makeX402V2Header({ scheme: 'upto' }), { networks: ['eip155:8453'] }),
      (e) => e instanceof X402ParseError
    );
    assert.throws(
      () =>
        parseX402Challenge(
          makeX402V2Header({ asset: '0x1111111111111111111111111111111111111111' }),
          { networks: ['eip155:8453'] }
        ),
      (e) => e instanceof X402ParseError
    );
    assert.throws(
      () => parseX402Challenge(makeX402V2Header({ payTo: ZERO_ADDR }), { networks: ['eip155:8453'] }),
      (e) => e instanceof X402ParseError
    );
    assert.throws(
      () => parseX402Challenge(makeX402V2Header({ amount: '0' }), { networks: ['eip155:8453'] }),
      (e) => e instanceof X402ParseError
    );
    assert.throws(
      () => parseX402Challenge(makeX402V2Header({ amount: '-5' }), { networks: ['eip155:8453'] }),
      (e) => e instanceof X402ParseError
    );
  });

  test('parseMppChallenges enforces strict per-segment isolation and preserves opaque/expires verbatim', () => {
    const reqTempo = b64Json(
      {
        amount: '20000',
        currency: TEMPO_USDC_E_ADDRESS,
        recipient: VALID_PAY_TO,
        methodDetails: { chainId: TEMPO_CHAIN_ID, feePayer: true }
      },
      { url: true }
    );
    // Segment 1 has opaque="leak-from-stripe" and expires="2099-05-05T00:00:00Z" (stripe).
    // Segment 2 is incomplete tempo (missing request) — MUST NOT borrow request from segment 3!
    // Segment 3 is complete tempo without opaque — MUST NOT borrow opaque from segment 1!
    const multiHeader = [
      `Payment id="stripe-1", realm="api.example.com", method="stripe", intent="charge", request="${reqTempo}", opaque="leak-from-stripe", expires="2099-05-05T00:00:00Z"`,
      `Payment id="incomplete-tempo", realm="api.example.com", method="tempo", intent="charge"`,
      `Payment id="tempo-clean", realm="api.example.com", method="tempo", intent="charge", request="${reqTempo}", expires="${FUTURE_ISO}"`
    ].join(', ');

    const parsed = parseMppChallenges(multiHeader);
    assert.equal(parsed.length, 1, 'only the complete tempo segment should parse');
    assert.equal(parsed[0].challenge.id, 'tempo-clean');
    assert.equal(parsed[0].challenge.opaque, undefined, 'must NOT leak opaque across segments');
    assert.equal(parsed[0].challenge.expires, FUTURE_ISO);
    assert.equal(parsed[0].expiresAt, Date.parse(FUTURE_ISO));
    assert.equal(parsed[0].amountUsd, 0.02);
    assert.equal(parsed[0].amountSats, null);

    // Verbatim opaque preservation on its own segment
    const opaqueVal = 'eyJjb3JyZWxhdGlvbiI6ImFiYzEyMyJ9';
    const withOpaque = parseMppChallenges(makeMppHeader({ opaque: opaqueVal, expires: FUTURE_ISO }));
    assert.equal(withOpaque.length, 1);
    assert.equal(withOpaque[0].challenge.opaque, opaqueVal);
    assert.equal(withOpaque[0].challenge.expires, FUTURE_ISO);

    // Reject wrong chainId, wrong currency, zero recipient
    assert.equal(parseMppChallenges(makeMppHeader({ chainId: 1 })).length, 0);
    assert.equal(
      parseMppChallenges(makeMppHeader({ currency: '0x1111111111111111111111111111111111111111' })).length,
      0
    );
    assert.equal(parseMppChallenges(makeMppHeader({ recipient: ZERO_ADDR })).length, 0);
  });

  test('parse402Challenges and negotiate402Challenge deterministically pick first settleable rail', () => {
    const headers = new Headers({
      'payment-required': makeX402V2Header({ amount: '10000' }),
      'www-authenticate': makeMppHeader({ amount: '15000' })
    });
    const parsed = parse402Challenges({ headers, bodyText: '' });
    assert.ok(parsed.x402);
    assert.ok(parsed.mpp);

    const pickX402 = negotiate402Challenge(parsed, ['x402', 'mpp']);
    assert.equal(pickX402?.rail, 'x402');

    const pickMpp = negotiate402Challenge(parsed, ['mpp', 'x402']);
    assert.equal(pickMpp?.rail, 'mpp');

    const pickOnlyFunded = negotiate402Challenge(parsed, ['x402', 'mpp'], (req) => req.rail === 'mpp');
    assert.equal(pickOnlyFunded?.rail, 'mpp');
  });

  test('extractX402SettlementTxHash and extractMppReceiptTxHash validate tx hashes and reject failures/oversized', () => {
    // Valid x402 PAYMENT-RESPONSE
    assert.equal(
      extractX402SettlementTxHash(
        new Headers({ 'payment-response': b64Json({ success: true, transaction: TX_HASH_BASE }) })
      ),
      TX_HASH_BASE
    );
    // Valid x402 v1 X-PAYMENT-RESPONSE
    assert.equal(
      extractX402SettlementTxHash(
        new Headers({ 'x-payment-response': b64Json({ success: true, txHash: TX_HASH_BASE }) })
      ),
      TX_HASH_BASE
    );
    // Reject success: false or status: failed
    assert.equal(
      extractX402SettlementTxHash(
        new Headers({ 'payment-response': b64Json({ success: false, transaction: TX_HASH_BASE }) })
      ),
      null
    );
    assert.equal(
      extractX402SettlementTxHash(
        new Headers({ 'payment-response': b64Json({ status: 'failed', transaction: TX_HASH_BASE }) })
      ),
      null
    );
    // Reject oversized (> 16 KiB)
    assert.equal(
      extractX402SettlementTxHash(new Headers({ 'payment-response': 'A'.repeat(17 * 1024) })),
      null
    );

    // Valid MPP Payment-Receipt
    assert.equal(
      extractMppReceiptTxHash(
        new Headers({
          'payment-receipt': b64Json(
            { method: 'tempo', status: 'success', timestamp: FUTURE_ISO, reference: TX_HASH_TEMPO },
            { url: true }
          )
        })
      ),
      TX_HASH_TEMPO
    );
    // Reject failed MPP receipt and non-txhash reference
    assert.equal(
      extractMppReceiptTxHash(
        new Headers({
          'payment-receipt': b64Json(
            { method: 'tempo', status: 'failed', timestamp: FUTURE_ISO, reference: TX_HASH_TEMPO },
            { url: true }
          )
        })
      ),
      null
    );
    assert.equal(
      extractMppReceiptTxHash(
        new Headers({
          'payment-receipt': b64Json(
            { method: 'tempo', status: 'success', timestamp: FUTURE_ISO, reference: 'not-a-tx-hash' },
            { url: true }
          )
        })
      ),
      null
    );
  });
});

// ─── 2. Settlement adapters, Privy Tempo 0x76 bridge, and pre-sign guards ─────

describe('2. Settlement adapters (Base x402, Tempo MPP, real Privy viem bridge) & pre-sign fail-closed guards', () => {
  test('Base x402 signs verifiable EIP-3009 TransferWithAuthorization for v2 and v1 with dynamic extra domain', async () => {
    const signer = createMockSignerProvider({ seed: 'x402-verify-test' });
    const fromAddr = await signer.getAddress('base');
    const adapter = createX402Settlement({ signer });
    assert.equal(adapter.name, 'x402-base');
    assert.equal(adapter.movesRealFunds, true);
    assert.equal(adapter.minSats, 0);

    // v2 with custom EIP-712 domain name/version
    const nowMs = 1_750_000_000_000;
    const reqV2 = parseX402Challenge(
      makeX402V2Header({
        amount: '10000',
        extra: { name: 'Custom Base USDC', version: '7' }
      }),
      { networks: ['eip155:8453'], nowMs }
    );
    const settledV2 = await adapter.pay(reqV2, { maxSats: 0, maxUsd: 0.05, nowMs });
    assert.equal(settledV2.proofKind, 'authorization');
    assert.equal(settledV2.paidSats, 0);
    assert.equal(settledV2.paidAmount, '10000');

    const decodedV2 = JSON.parse(Buffer.from(settledV2.proof, 'base64').toString('utf8'));
    assert.equal(decodedV2.x402Version, 2);
    assert.equal(decodedV2.payload.authorization.from, fromAddr);
    assert.equal(decodedV2.payload.authorization.to, VALID_PAY_TO);
    assert.equal(decodedV2.payload.authorization.value, '10000');

    const validV2 = await verifyTypedData({
      address: fromAddr,
      domain: {
        name: 'Custom Base USDC',
        version: '7',
        chainId: 8453,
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
        from: decodedV2.payload.authorization.from,
        to: decodedV2.payload.authorization.to,
        value: BigInt(decodedV2.payload.authorization.value),
        validAfter: BigInt(decodedV2.payload.authorization.validAfter),
        validBefore: BigInt(decodedV2.payload.authorization.validBefore),
        nonce: decodedV2.payload.authorization.nonce
      },
      signature: decodedV2.payload.signature
    });
    assert.equal(validV2, true, 'v2 EIP-3009 signature must verify with dynamic domain');

    // v1
    const reqV1 = parseX402FromResponse({
      bodyText: makeX402V1Body({ maxAmountRequired: '25000' }),
      networks: ['eip155:8453'],
      nowMs
    });
    const settledV1 = await adapter.pay(reqV1, { maxSats: 0, maxUsd: 0.05, nowMs });
    const decodedV1 = JSON.parse(Buffer.from(settledV1.proof, 'base64').toString('utf8'));
    assert.equal(decodedV1.x402Version, 1);
    assert.equal(decodedV1.network, 'base');
    assert.equal(decodedV1.payload.authorization.value, '25000');
  });

  test('Tempo MPP settles pull (feePayer) and push (broadcast) modes offline and echoes opaque/expires verbatim', async () => {
    const signer = createMockSignerProvider({ seed: 'mpp-tempo-offline' });
    const { client: tempoClient } = createOfflineTempoClient({ pushTxHash: TX_HASH_TEMPO });
    const adapter = createMppTempoSettlement({ signer, tempoClient });
    assert.equal(adapter.name, 'mpp-tempo');
    assert.equal(adapter.movesRealFunds, true);
    assert.equal(adapter.minSats, 0);

    // Pull mode (feePayer: true)
    const opaqueVal = 'eyJzZXNzaW9uIjoidGVtcG8tcHVsbCJ9';
    const [pullReq] = parseMppChallenges(
      makeMppHeader({ amount: '15000', feePayer: true, opaque: opaqueVal, expires: FUTURE_ISO })
    );
    const pullSettled = await adapter.pay(pullReq, { maxSats: 0, maxUsd: 0.1 });
    assert.equal(pullSettled.proofKind, 'authorization');
    assert.equal(pullSettled.txHash, undefined);
    assert.ok(pullSettled.proof.startsWith('Payment '));

    const pullCred = MppxCredential.deserialize(pullSettled.proof);
    assert.equal(pullCred.challenge.opaque, opaqueVal, 'opaque echoed verbatim');
    assert.equal(pullCred.challenge.expires, FUTURE_ISO, 'expires echoed verbatim');
    assert.equal(pullCred.payload.type, 'transaction');
    assert.match(pullCred.payload.signature, /^0x(76|78)[0-9a-f]+$/i);

    // Push mode (feePayer: false, supportedModes: ['push'])
    const [pushReq] = parseMppChallenges(
      makeMppHeader({
        amount: '12000',
        feePayer: false,
        supportedModes: ['push'],
        opaque: 'eyJtb2RlIjoicHVzaCJ9',
        expires: FUTURE_ISO
      })
    );
    const pushSettled = await adapter.pay(pushReq, { maxSats: 0, maxUsd: 0.1 });
    assert.equal(pushSettled.proofKind, 'authorization');
    assert.equal(pushSettled.txHash, TX_HASH_TEMPO);
    const pushCred = MppxCredential.deserialize(pushSettled.proof);
    assert.equal(pushCred.payload.type, 'hash');
    assert.equal(pushCred.payload.hash, TX_HASH_TEMPO);
    assert.equal(pushCred.challenge.opaque, 'eyJtb2RlIjoicHVzaCJ9');
  });

  test('REAL @privy-io/node/viem createViemAccount bridges Tempo 0x76/0x78 signing via signSecp256k1 with authorizationContext', async () => {
    const localKeyAccount = privateKeyToAccount(`0x${'33'.repeat(32)}`);
    const privyCalls = { get: 0, signSecp256k1: [], signTransaction: 0 };

    const fakePrivyClient = {
      wallets() {
        return {
          async get(walletId) {
            privyCalls.get += 1;
            assert.equal(walletId, 'wallet-tempo-real-viem');
            return { id: walletId, address: localKeyAccount.address, chain_type: 'ethereum' };
          },
          ethereum() {
            return {
              async signSecp256k1(walletId, body) {
                privyCalls.signSecp256k1.push({ walletId, body });
                const signature = await localKeyAccount.sign({ hash: body.params.hash });
                return { signature };
              },
              async signTransaction() {
                privyCalls.signTransaction += 1;
                throw new Error('Privy signTransaction must NOT be used when Tempo 0x76 serializer bridge runs');
              }
            };
          }
        };
      }
    };

    const privySigner = createPrivySignerProvider(
      {
        appId: 'test-privy-app-id',
        appSecret: 'test-privy-app-secret',
        authorizationKey: 'wallet-auth:test-synthetic-auth-key',
        baseWalletId: '',
        tempoWalletId: 'wallet-tempo-real-viem',
        timeoutMs: 10_000
      },
      { client: fakePrivyClient }
    );

    const { client: tempoClient } = createOfflineTempoClient();
    const adapter = createMppTempoSettlement({ signer: privySigner, tempoClient });
    const [pullReq] = parseMppChallenges(
      makeMppHeader({ amount: '10000', feePayer: true, opaque: 'eyJwcml2eSI6dHJ1ZX0', expires: FUTURE_ISO })
    );
    const settled = await adapter.pay(pullReq, { maxSats: 0, maxUsd: 0.1 });
    assert.equal(privyCalls.signSecp256k1.length, 1, 'must sign Tempo 0x76 hash via Privy signSecp256k1');
    assert.equal(privyCalls.signTransaction, 0);
    assert.deepEqual(privyCalls.signSecp256k1[0].body.authorization_context, {
      authorization_private_keys: ['wallet-auth:test-synthetic-auth-key']
    });

    const cred = MppxCredential.deserialize(settled.proof);
    assert.equal(cred.payload.type, 'transaction');
    assert.match(cred.payload.signature, /^0x(76|78)[0-9a-f]+$/i);
    // Verify the serialized Tempo envelope deserializes cleanly with a valid signature
    const deserializedTx = TxEnvelopeTempo.deserialize(cred.payload.signature);
    assert.ok(deserializedTx.signature, 'deserialized Tempo envelope must carry sender signature');
  });

  test('pre-sign fail-closed guards assert ZERO SignerProvider calls on invalid/over-cap/expired/unconfigured inputs', async () => {
    let signerCalls = 0;
    const spyingSigner = {
      name: 'spy',
      isConfigured: (rail) => rail === 'base' || rail === 'tempo',
      async getAddress() {
        signerCalls += 1;
        throw new Error('signer must not be called');
      },
      async getViemAccount() {
        signerCalls += 1;
        throw new Error('signer must not be called');
      },
      async signTypedData() {
        signerCalls += 1;
        throw new Error('signer must not be called');
      }
    };
    const unconfiguredSigner = {
      ...spyingSigner,
      isConfigured: () => false
    };

    const nowMs = 1_750_000_000_000;
    const validX402 = parseX402Challenge(makeX402V2Header({ amount: '10000' }), {
      networks: ['eip155:8453'],
      nowMs
    });
    const [validMpp] = parseMppChallenges(makeMppHeader({ amount: '10000', expires: FUTURE_ISO }));

    // Unconfigured rails -> RAIL_UNAVAILABLE
    await assert.rejects(
      () => createX402Settlement({ signer: unconfiguredSigner }).pay(validX402, { maxSats: 0, maxUsd: 1, nowMs }),
      (e) => e instanceof SettlementError && e.code === 'RAIL_UNAVAILABLE'
    );
    await assert.rejects(
      () => createMppTempoSettlement({ signer: unconfiguredSigner }).pay(validMpp, { maxSats: 0, maxUsd: 1, nowMs }),
      (e) => e instanceof SettlementError && e.code === 'RAIL_UNAVAILABLE'
    );

    const x402Adapter = createX402Settlement({ signer: spyingSigner });
    const mppAdapter = createMppTempoSettlement({ signer: spyingSigner });

    // Wrong asset, wrong network, zero payTo, expired, OVER_MAX, sub-micro truncation (no rounding up)
    const badX402Cases = [
      [{ ...validX402, network: 'eip155:1' }, { maxSats: 0, maxUsd: 1, nowMs }, 'PAY_FAILED'],
      [{ ...validX402, asset: '0x1111111111111111111111111111111111111111' }, { maxSats: 0, maxUsd: 1, nowMs }, 'PAY_FAILED'],
      [{ ...validX402, payTo: ZERO_ADDR }, { maxSats: 0, maxUsd: 1, nowMs }, 'PAY_FAILED'],
      [{ ...validX402, expiresAt: nowMs - 1000 }, { maxSats: 0, maxUsd: 1, nowMs }, 'PAY_FAILED'],
      [validX402, { maxSats: 0, maxUsd: 0.005, nowMs }, 'OVER_MAX'],
      [validX402, { maxSats: 0, maxUsd: undefined, nowMs }, 'OVER_MAX'],
      // Exact decimal truncation: maxUsd = 0.0099999 -> 9999 micros < 10000 -> OVER_MAX (must NOT round up to 10000)
      [validX402, { maxSats: 0, maxUsd: 0.0099999, nowMs }, 'OVER_MAX']
    ];
    for (const [req, opts, code] of badX402Cases) {
      await assert.rejects(
        () => x402Adapter.pay(req, opts),
        (e) => e instanceof SettlementError && e.code === code
      );
    }

    const [expiredMpp] = parseMppChallenges(makeMppHeader({ amount: '10000', expires: PAST_ISO }));
    const badMppCases = [
      [{ ...validMpp, network: 'eip155:1' }, { maxSats: 0, maxUsd: 1, nowMs }, 'PAY_FAILED'],
      [{ ...validMpp, asset: '0x1111111111111111111111111111111111111111' }, { maxSats: 0, maxUsd: 1, nowMs }, 'PAY_FAILED'],
      [{ ...validMpp, payTo: ZERO_ADDR }, { maxSats: 0, maxUsd: 1, nowMs }, 'PAY_FAILED'],
      [expiredMpp, { maxSats: 0, maxUsd: 1, nowMs }, 'PAY_FAILED'],
      [validMpp, { maxSats: 0, maxUsd: 0.0099999, nowMs }, 'OVER_MAX']
    ];
    for (const [req, opts, code] of badMppCases) {
      await assert.rejects(
        () => mppAdapter.pay(req, opts),
        (e) => e instanceof SettlementError && e.code === code
      );
    }

    assert.equal(signerCalls, 0, 'ZERO SignerProvider calls may happen when pre-sign guards reject');
  });
});

// ─── 3. Config, Registry, and SQLite migration ────────────────────────────────

describe('3. Config (TEMPO_RPC_URL), Registry rail selection, and SQLite pending_jobs migration', () => {
  test('loadConfig defaults TEMPO_RPC_URL and routeOrder, validates http(s) scheme', () => {
    const baseEnv = { ROUTER_STATE_KEY: 'ab'.repeat(32) };
    const cfg = loadConfig(baseEnv);
    assert.equal(cfg.tempoRpcUrl, 'https://rpc.tempo.xyz');
    assert.deepEqual(cfg.routeOrder, ['saas-reseller', 'direct-x402', 'direct-mpp', 'direct-l402']);

    const customCfg = loadConfig({ ...baseEnv, TEMPO_RPC_URL: 'https://custom-tempo.example.com/rpc/' });
    assert.equal(customCfg.tempoRpcUrl, 'https://custom-tempo.example.com/rpc');

    assert.throws(
      () => loadConfig({ ...baseEnv, TEMPO_RPC_URL: 'file:///etc/passwd' }),
      /TEMPO_RPC_URL/
    );
  });

  test('buildRegistry respects configured rails and prevents mock from shadowing SignerProvider-backed rails', () => {
    const x402Req = parseX402Challenge(makeX402V2Header(), { networks: ['eip155:8453'] });
    const [mppReq] = parseMppChallenges(makeMppHeader());

    // Unconfigured: x402-stub, mpp -> null
    const regUnconf = buildRegistry({ settlementAdapter: 'breez-spark' });
    assert.equal(regUnconf.select(x402Req)?.name, 'x402-stub');
    assert.equal(regUnconf.select(mppReq), null);

    // Configured Base + Tempo even with SETTLEMENT_ADAPTER=mock: must select x402-base and mpp-tempo, NOT mock!
    const bothSigner = createMockSignerProvider({ configuredRails: ['base', 'tempo'] });
    const regBothMock = buildRegistry({
      settlementAdapter: 'mock',
      signerProvider: bothSigner
    });
    assert.equal(regBothMock.select(x402Req)?.name, 'x402-base');
    assert.equal(regBothMock.select(mppReq)?.name, 'mpp-tempo');

    // Configured breez-spark alongside Base + Tempo: L402 realFloors is [1]
    const regAll = buildRegistry({
      settlementAdapter: 'breez-spark',
      breez: {
        apiKey: 'test-key',
        mnemonic: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
        storageDir: '/tmp/unused-ws4-breez',
        maxFeeSats: 15,
        maxFeeBps: 500,
        configured: true
      },
      signerProvider: bothSigner
    });
    const l402RealFloors = regAll
      .all()
      .filter((a) => a.movesRealFunds && a.rails.includes('l402'))
      .map((a) => a.minSats);
    assert.deepEqual(l402RealFloors, [1]);
  });

  test('openRouterDb migrates pre-existing pending_jobs lacking pay_to/expires_at and ledger updates proof before Merkle append', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ws4-migrate-'));
    // Create a legacy DB lacking pay_to and expires_at on pending_jobs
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
      VALUES ('legacy-nonce', 'lnbc1', 'tok', 'https://example.com', 'GET');
    `);
    rawDb.close();

    const db = openRouterDb(dir);
    try {
      const cols = db.prepare('PRAGMA table_info(pending_jobs)').all().map((c) => c.name);
      assert.ok(cols.includes('pay_to'), 'pending_jobs must have pay_to');
      assert.ok(cols.includes('expires_at'), 'pending_jobs must have expires_at');
      const legacy = db.prepare('SELECT nonce, pay_to, expires_at FROM pending_jobs WHERE nonce = ?').get('legacy-nonce');
      assert.equal(legacy.nonce, 'legacy-nonce');
      assert.equal(legacy.pay_to, null);
      assert.equal(legacy.expires_at, null);

      // Verify ledger.recordDelivery updates upstream_payment_proof atomically before receiptStore.appendInTx()
      const receiptStore = createReceiptStore(db, { signingKey: '' });
      const ledger = createLedger(db, { receiptStore });
      const ledgerId = ledger.recordSettlement({
        principal: 'agent-1',
        serviceId: 'svc-x402',
        upstream: 'https://api.example.com/search',
        rail: 'x402',
        network: 'eip155:8453',
        route: 'direct-x402',
        adapter: 'x402-base',
        quotedSats: 0,
        settledSats: 0,
        feeSats: 0,
        chargedUsd: 0.5,
        btcUsd: 50000,
        paymentIntent: 'pi_1',
        jobNonce: null,
        upstreamPaymentProof: null
      });
      const summary = ledger.recordDelivery(ledgerId, {
        delivered: true,
        latencyMs: 42,
        upstreamPaymentProof: TX_HASH_BASE
      });
      assert.ok(summary);
      const proof = receiptStore.getProof(summary.receipt_seq);
      assert.equal(proof.payload.upstream_payment_proof, TX_HASH_BASE);
      assert.equal(verifyReceiptProof(proof).valid, true);
    } finally {
      db.close();
    }
  });
});

// ─── 4. End-to-end invoke, dual-protocol single-probe, Merkle receipts ────────

describe('4. End-to-end invoke (Base x402, Tempo MPP, dual-protocol single-probe, Merkle receipts, zero paid_credentials)', () => {
  test('Base x402 consent-retry round trip persists payTo/expiresAt, records PAYMENT-RESPONSE tx hash in Merkle receipt, writes 0 paid_credentials', async (t) => {
    const signer = createMockSignerProvider({ seed: 'e2e-x402', configuredRails: ['base'] });
    const receivedRedeemHeaders = [];
    const routesPayload = makeFakeV2RoutesPayload([
      { id: 'svc-base-x402', url: 'https://search.example.com/v1/query', protocol: 'x402', rails: ['x402'] }
    ]);

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/capabilities/web-search/routes')) {
        return new Response(JSON.stringify(routesPayload), { status: 200 });
      }
      if (u === 'https://search.example.com/v1/query') {
        const paySig = init.headers?.['PAYMENT-SIGNATURE'] ?? init.headers?.['payment-signature'];
        if (!paySig) {
          return new Response(JSON.stringify({ error: 'payment required' }), {
            status: 402,
            headers: { 'payment-required': makeX402V2Header({ amount: '10000' }) }
          });
        }
        receivedRedeemHeaders.push({ paySig, idempotencyKey: init.headers?.['Idempotency-Key'] });
        return new Response(JSON.stringify({ results: [{ title: 'Bitcoin' }] }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'payment-response': b64Json({ success: true, transaction: TX_HASH_BASE })
          }
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const r = await startWs4Router({
      routeOrder: 'direct-x402,direct-l402',
      signerProvider: signer,
      fetchImpl
    });
    t.after(r.close);

    const args = { capability: 'web-search', params: { objective: 'bitcoin' }, max_price_usd: 1.0 };
    const first = await callInvoke(r.baseUrl, args);
    assert.equal(first.result.resultType, 'input_required');

    // Inspect pending_jobs row in real SQLite BEFORE consent retry
    const pj = r.routerDb.prepare('SELECT rail, pay_to, expires_at, amount_usd FROM pending_jobs').get();
    assert.equal(pj.rail, 'x402');
    assert.equal(pj.pay_to, VALID_PAY_TO);
    assert.equal(typeof pj.expires_at, 'number');
    assert.ok(pj.expires_at > Date.now());
    assert.equal(pj.amount_usd, 0.01);

    const second = await callInvoke(r.baseUrl, args, {
      inputResponses: { consent: { action: 'accept', content: { approve: true } } },
      requestState: first.result.requestState
    });
    assert.ok(!second.result.isError, JSON.stringify(second.result));
    assert.equal(receivedRedeemHeaders.length, 1);

    const receiptMeta = second.result._meta['io.402index/receipt'];
    assert.equal(receiptMeta.rail, 'x402');
    assert.equal(receiptMeta.route, 'direct-x402');
    assert.ok(receiptMeta.receipt?.receipt_seq >= 1);

    const proof = r.receiptStore.getProof(receiptMeta.receipt.receipt_seq);
    assert.equal(proof.payload.upstream_payment_proof, TX_HASH_BASE);
    assert.equal(verifyReceiptProof(proof).valid, true);

    const ledgerRow = r.routerDb.prepare('SELECT upstream_payment_proof, delivered FROM spend_ledger').get();
    assert.equal(ledgerRow.upstream_payment_proof, TX_HASH_BASE);
    assert.equal(ledgerRow.delivered, 1);

    const paidCredCount = r.routerDb.prepare('SELECT COUNT(*) AS n FROM paid_credentials').get().n;
    assert.equal(paidCredCount, 0, 'x402 must NEVER insert into paid_credentials');
  });

  test('Tempo MPP mandated invoke settles offline, records Payment-Receipt tx hash, rejects success:false receipts, writes 0 paid_credentials on failure too', async (t) => {
    const signer = createMockSignerProvider({ seed: 'e2e-mpp', configuredRails: ['tempo'] });
    const { client: tempoClient } = createOfflineTempoClient();
    const routesPayload = makeFakeV2RoutesPayload([
      { id: 'svc-parallel', url: 'https://parallelmpp.dev/v1beta/search', protocol: 'MPP', rails: ['MPP'] }
    ]);

    let mode = 'ok';
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/capabilities/web-search/routes')) {
        return new Response(JSON.stringify(routesPayload), { status: 200 });
      }
      if (u === 'https://parallelmpp.dev/v1beta/search') {
        const auth = init.headers?.Authorization ?? init.headers?.authorization;
        if (!auth) {
          return new Response('', {
            status: 402,
            headers: { 'www-authenticate': makeMppHeader({ amount: '15000', opaque: 'eyJwYXJhbGxlbCI6MX0' }) }
          });
        }
        assert.ok(auth.startsWith('Payment '), 'redeem must send Authorization: Payment ...');
        if (mode === 'bad_receipt') {
          return new Response(JSON.stringify({ results: ['ok-but-failed-receipt'] }), {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'payment-receipt': b64Json({ method: 'tempo', status: 'failed', reference: TX_HASH_TEMPO }, { url: true })
            }
          });
        }
        if (mode === 'fail_500') {
          return new Response('upstream boom', { status: 500 });
        }
        return new Response(JSON.stringify({ results: ['tempo-delivered'] }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'payment-receipt': b64Json(
              { method: 'tempo', status: 'success', timestamp: FUTURE_ISO, reference: TX_HASH_TEMPO },
              { url: true }
            )
          }
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const r = await startWs4Router({
      routeOrder: 'direct-mpp,direct-l402',
      signerProvider: signer,
      tempoClient,
      fetchImpl,
      mandateBudgetUsd: 5.0
    });
    t.after(r.close);

    const args = { capability: 'web-search', params: { objective: 'tempo' }, max_price_usd: 1.0 };

    // 1. Success with valid Payment-Receipt
    const res1 = await callInvoke(r.baseUrl, args, { token: r.token });
    assert.ok(!res1.result.isError, JSON.stringify(res1.result));
    const seq1 = res1.result._meta['io.402index/receipt'].receipt.receipt_seq;
    const proof1 = r.receiptStore.getProof(seq1);
    assert.equal(proof1.payload.upstream_payment_proof, TX_HASH_TEMPO);
    assert.equal(verifyReceiptProof(proof1).valid, true);

    // 2. Success body with status: 'failed' Payment-Receipt -> proof MUST be null (never raw credential or failed hash)
    mode = 'bad_receipt';
    const res2 = await callInvoke(r.baseUrl, args, { token: r.token });
    assert.ok(!res2.result.isError, JSON.stringify(res2.result));
    const seq2 = res2.result._meta['io.402index/receipt'].receipt.receipt_seq;
    const proof2 = r.receiptStore.getProof(seq2);
    assert.equal(proof2.payload.upstream_payment_proof, null, 'failed Payment-Receipt must not record tx hash');

    // 3. Upstream 500 failure -> ledger reservation released, 0 paid_credentials
    const balBeforeFail = r.billingLedger.getBalance(r.accountId).paidMicros;
    mode = 'fail_500';
    const res3 = await callInvoke(r.baseUrl, args, { token: r.token });
    assert.equal(res3.result.isError, true);
    assert.equal(r.billingLedger.getBalance(r.accountId).paidMicros, balBeforeFail);
    assert.equal(r.routerDb.prepare("SELECT COUNT(*) AS n FROM billing_reservations WHERE status = 'pending'").get().n, 0);

    const paidCredCount = r.routerDb.prepare('SELECT COUNT(*) AS n FROM paid_credentials').get().n;
    assert.equal(paidCredCount, 0, 'MPP must write 0 rows to paid_credentials on both success and failure');
  });

  test('Dual-protocol POST 402 probes upstream ONCE, picks by ROUTER_ROUTE_ORDER, falls back without re-probing, and fails closed on 402 during redeem', async (t) => {
    const routesPayload = makeFakeV2RoutesPayload([
      { id: 'svc-dual', url: 'https://dual.example.com/v1/search', protocol: 'both', rails: ['x402', 'MPP'] }
    ]);

    function makeDualServer({ redeemReturns402 = false } = {}) {
      let probeCount = 0;
      let redeemCount = 0;
      const fetchImpl = async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/capabilities/web-search/routes')) {
          return new Response(JSON.stringify(routesPayload), { status: 200 });
        }
        if (u === 'https://dual.example.com/v1/search') {
          const paySig = init.headers?.['PAYMENT-SIGNATURE'] ?? init.headers?.['X-PAYMENT'];
          const auth = init.headers?.Authorization;
          if (!paySig && !auth) {
            probeCount += 1;
            return new Response('', {
              status: 402,
              headers: {
                'payment-required': makeX402V2Header({ amount: '10000' }),
                'www-authenticate': makeMppHeader({ amount: '15000' })
              }
            });
          }
          redeemCount += 1;
          if (redeemReturns402) {
            return new Response('', {
              status: 402,
              headers: { 'payment-required': makeX402V2Header({ amount: '10000' }) }
            });
          }
          return new Response(JSON.stringify({ ok: true, used: paySig ? 'x402' : 'mpp' }), {
            status: 200,
            headers: {
              'content-type': 'application/json',
              ...(paySig
                ? { 'payment-response': b64Json({ success: true, transaction: TX_HASH_BASE }) }
                : {
                    'payment-receipt': b64Json(
                      { method: 'tempo', status: 'success', timestamp: FUTURE_ISO, reference: TX_HASH_TEMPO },
                      { url: true }
                    )
                  })
            }
          });
        }
        throw new Error(`Unexpected URL: ${u}`);
      };
      return { fetchImpl, getCounts: () => ({ probeCount, redeemCount }) };
    }

    const args = { capability: 'web-search', params: { objective: 'dual' }, max_price_usd: 1.0 };

    // A) Both configured, routeOrder = direct-x402,direct-mpp -> picks x402 with 1 probe
    {
      const srv = makeDualServer();
      const { client: tempoClient } = createOfflineTempoClient();
      const r = await startWs4Router({
        routeOrder: 'direct-x402,direct-mpp',
        signerProvider: createMockSignerProvider({ configuredRails: ['base', 'tempo'] }),
        tempoClient,
        fetchImpl: srv.fetchImpl,
        mandateBudgetUsd: 5.0
      });
      t.after(r.close);
      const res = await callInvoke(r.baseUrl, args, { token: r.token });
      assert.ok(!res.result.isError, JSON.stringify(res.result));
      assert.equal(res.result._meta['io.402index/receipt'].rail, 'x402');
      assert.equal(srv.getCounts().probeCount, 1, 'must probe dual-protocol POST upstream exactly once');
      assert.equal(srv.getCounts().redeemCount, 1);
    }

    // B) Only Tempo configured, routeOrder = direct-x402,direct-mpp -> skips unfunded x402, falls back to MPP with STILL ONLY 1 probe!
    {
      const srv = makeDualServer();
      const { client: tempoClient } = createOfflineTempoClient();
      const r = await startWs4Router({
        routeOrder: 'direct-x402,direct-mpp',
        signerProvider: createMockSignerProvider({ configuredRails: ['tempo'] }),
        tempoClient,
        fetchImpl: srv.fetchImpl,
        mandateBudgetUsd: 5.0
      });
      t.after(r.close);
      const res = await callInvoke(r.baseUrl, args, { token: r.token });
      assert.ok(!res.result.isError, JSON.stringify(res.result));
      assert.equal(res.result._meta['io.402index/receipt'].rail, 'mpp');
      assert.equal(srv.getCounts().probeCount, 1, 'fallback from unfunded x402 to MPP MUST NOT re-probe');
      assert.equal(srv.getCounts().redeemCount, 1);
    }

    // C) Both configured, routeOrder = direct-mpp,direct-x402 -> deterministically picks MPP with 1 probe
    {
      const srv = makeDualServer();
      const { client: tempoClient } = createOfflineTempoClient();
      const r = await startWs4Router({
        routeOrder: 'direct-mpp,direct-x402',
        signerProvider: createMockSignerProvider({ configuredRails: ['base', 'tempo'] }),
        tempoClient,
        fetchImpl: srv.fetchImpl,
        mandateBudgetUsd: 5.0
      });
      t.after(r.close);
      const res = await callInvoke(r.baseUrl, args, { token: r.token });
      assert.ok(!res.result.isError, JSON.stringify(res.result));
      assert.equal(res.result._meta['io.402index/receipt'].rail, 'mpp');
      assert.equal(srv.getCounts().probeCount, 1, 'must probe dual-protocol POST upstream exactly once');
      assert.equal(srv.getCounts().redeemCount, 1);
    }

    // D) Only Base configured, routeOrder = direct-mpp,direct-x402 -> falls back from unconfigured MPP to x402 with 1 probe
    {
      const srv = makeDualServer();
      const r = await startWs4Router({
        routeOrder: 'direct-mpp,direct-x402',
        signerProvider: createMockSignerProvider({ configuredRails: ['base'] }),
        fetchImpl: srv.fetchImpl,
        mandateBudgetUsd: 5.0
      });
      t.after(r.close);
      const res = await callInvoke(r.baseUrl, args, { token: r.token });
      assert.ok(!res.result.isError, JSON.stringify(res.result));
      assert.equal(res.result._meta['io.402index/receipt'].rail, 'x402');
      assert.equal(srv.getCounts().probeCount, 1, 'fallback from unconfigured MPP to x402 MUST NOT re-probe');
      assert.equal(srv.getCounts().redeemCount, 1);
    }

    // E) 402 during redeem() -> fails closed (1 sign call, 1 redeem attempt, never double-paid)
    {
      const srv = makeDualServer({ redeemReturns402: true });
      const baseSigner = createMockSignerProvider({ configuredRails: ['base'] });
      let signCalls = 0;
      const countingSigner = {
        ...baseSigner,
        async signTypedData(rail, params) {
          signCalls += 1;
          return baseSigner.signTypedData(rail, params);
        }
      };
      const r = await startWs4Router({
        routeOrder: 'direct-x402,direct-mpp',
        signerProvider: countingSigner,
        fetchImpl: srv.fetchImpl,
        mandateBudgetUsd: 5.0
      });
      t.after(r.close);
      const res = await callInvoke(r.baseUrl, args, { token: r.token });
      assert.equal(res.result.isError, true);
      assert.equal(signCalls, 1, 'must NEVER re-sign on 402 during redeem');
      assert.equal(srv.getCounts().redeemCount, 1);
      assert.equal(r.billingLedger.getBalance(r.accountId).paidMicros, 5_000_000);
      assert.equal(r.routerDb.prepare("SELECT COUNT(*) AS n FROM billing_reservations WHERE status = 'pending'").get().n, 0);
    }
  });

  test('Base x402 v1 (JSON body + X-PAYMENT), Tempo MPP push-mode consent-retry, and MAX_DEAD_CANDIDATES unsupported-route filtering', async (t) => {
    // 1. x402 v1 E2E with 3 unsupported L402-only candidates ahead of the x402 v1 candidate
    {
      const signer = createMockSignerProvider({ seed: 'e2e-x402-v1', configuredRails: ['base'] });
      const routesPayload = makeFakeV2RoutesPayload([
        { id: 'l402-1', url: 'https://l402-1.example.com/q', protocol: 'L402', rails: ['L402'], lnget_compatible: true },
        { id: 'l402-2', url: 'https://l402-2.example.com/q', protocol: 'L402', rails: ['L402'], lnget_compatible: true },
        { id: 'l402-3', url: 'https://l402-3.example.com/q', protocol: 'L402', rails: ['L402'], lnget_compatible: true },
        { id: 'x402-v1', url: 'https://v1.example.com/q', protocol: 'x402', rails: ['x402'] }
      ]);
      const received = [];
      const fetchImpl = async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/capabilities/web-search/routes')) {
          return new Response(JSON.stringify(routesPayload), { status: 200 });
        }
        if (u === 'https://v1.example.com/q') {
          const xPay = init.headers?.['X-PAYMENT'] ?? init.headers?.['x-payment'];
          if (!xPay) {
            return new Response(makeX402V1Body({ maxAmountRequired: '25000' }), {
              status: 402,
              headers: { 'content-type': 'application/json' }
            });
          }
          received.push(xPay);
          return new Response(JSON.stringify({ ok: true, v: 1 }), {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'x-payment-response': b64Json({ success: true, transaction: TX_HASH_BASE })
            }
          });
        }
        throw new Error(`Unexpected URL (unsupported L402 candidates must be filtered before MAX_DEAD_CANDIDATES): ${u}`);
      };

      const r = await startWs4Router({
        routeOrder: 'direct-x402',
        signerProvider: signer,
        fetchImpl,
        mandateBudgetUsd: 5.0
      });
      t.after(r.close);

      const res = await callInvoke(r.baseUrl, {
        capability: 'web-search',
        params: { objective: 'v1-check' },
        max_price_usd: 1.0
      }, { token: r.token });
      assert.ok(!res.result.isError, JSON.stringify(res.result));
      assert.equal(received.length, 1, 'must send X-PAYMENT header for x402 v1');
      const seq = res.result._meta['io.402index/receipt'].receipt.receipt_seq;
      const proof = r.receiptStore.getProof(seq);
      assert.equal(proof.payload.upstream_payment_proof, TX_HASH_BASE);
      assert.equal(verifyReceiptProof(proof).valid, true);
    }

    // 2. Tempo MPP push-mode consent-retry round trip (persists payTo/expiresAt, records settlement.txHash even without Payment-Receipt)
    {
      const signer = createMockSignerProvider({ seed: 'e2e-mpp-push', configuredRails: ['tempo'] });
      const { client: tempoClient } = createOfflineTempoClient({ pushTxHash: TX_HASH_TEMPO });
      const routesPayload = makeFakeV2RoutesPayload([
        { id: 'mpp-push', url: 'https://push.example.com/search', protocol: 'MPP', rails: ['MPP'] }
      ]);
      const fetchImpl = async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/capabilities/web-search/routes')) {
          return new Response(JSON.stringify(routesPayload), { status: 200 });
        }
        if (u === 'https://push.example.com/search') {
          const auth = init.headers?.Authorization;
          if (!auth) {
            return new Response('', {
              status: 402,
              headers: {
                'www-authenticate': makeMppHeader({
                  amount: '12000',
                  feePayer: false,
                  supportedModes: ['push'],
                  expires: FUTURE_ISO
                })
              }
            });
          }
          return new Response(JSON.stringify({ ok: true, mode: 'push' }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        throw new Error(`Unexpected URL: ${u}`);
      };

      const r = await startWs4Router({
        routeOrder: 'direct-mpp',
        signerProvider: signer,
        tempoClient,
        fetchImpl
      });
      t.after(r.close);

      const args = { capability: 'web-search', params: { objective: 'push' }, max_price_usd: 1.0 };
      const first = await callInvoke(r.baseUrl, args);
      assert.equal(first.result.resultType, 'input_required');
      const pj = r.routerDb.prepare('SELECT rail, pay_to, expires_at FROM pending_jobs').get();
      assert.equal(pj.rail, 'mpp');
      assert.equal(pj.pay_to, VALID_PAY_TO);
      assert.equal(pj.expires_at, Date.parse(FUTURE_ISO));

      const second = await callInvoke(r.baseUrl, args, {
        inputResponses: { consent: { action: 'accept', content: { approve: true } } },
        requestState: first.result.requestState
      });
      assert.ok(!second.result.isError, JSON.stringify(second.result));
      const seq = second.result._meta['io.402index/receipt'].receipt.receipt_seq;
      const proof = r.receiptStore.getProof(seq);
      assert.equal(proof.payload.upstream_payment_proof, TX_HASH_TEMPO);
      assert.equal(verifyReceiptProof(proof).valid, true);
    }
  });
});

// ─── 5. SSRF, header sanitization, 64 KiB cap, floors, and Locus ranking ─────

describe('5. SSRF lockdown, header sanitization, 64 KiB 402 body cap, floors, and Locus proxy ranking', () => {
  test('forbids payment-signature and x-payment injection in buildUpstreamRequest and route header helpers', async () => {
    for (const forbidden of ['payment-signature', 'X-Payment', 'PAYMENT-SIGNATURE']) {
      await assert.rejects(
        () =>
          buildUpstreamRequest(
            {
              url: 'https://api.example.com/search',
              httpMethod: 'POST',
              inputSchema: {
                type: 'object',
                properties: {
                  sig: { type: 'string', in: 'header', headerName: forbidden }
                }
              }
            },
            { params: { sig: 'forged' } },
            { resolveDns: PUBLIC_DNS }
          ),
        (e) => e instanceof RequestBuildError && e.code === 'VALIDATION_ERROR'
      );
    }

    const qh = mergeQuoteHeaders({ 'Payment-Signature': 'x', 'x-payment': 'y', 'X-Safe': 'ok' }, false);
    assert.deepEqual(qh, { 'X-Safe': 'ok' });

    const rqh = buildRedeemQuoteHeaders({ 'payment-signature': 'x', 'X-Payment': 'y', 'X-Safe': 'ok' }, undefined);
    assert.deepEqual(rqh, { 'X-Safe': 'ok' });

    const rh = mergeRedeemHeaders({ 'payment-signature': 'x', 'X-Payment': 'y', 'X-Safe': 'ok' }, 'cred', 'proof', false);
    assert.equal(rh['payment-signature'], undefined);
    assert.equal(rh['X-Payment'], undefined);
    assert.equal(rh['X-Safe'], 'ok');
  });

  test('direct-x402 and direct-mpp block private IPs, https->http downgrade, cross-origin redeem redirects, and > 64 KiB 402 bodies', async () => {
    const [x402Route, mppRoute] = buildRoutes(['direct-x402', 'direct-mpp'], { resolveDns: PUBLIC_DNS });
    const [x402Private] = buildRoutes(['direct-x402'], { resolveDns: PRIVATE_DNS });
    const candidate = {
      id: 'svc-1',
      name: 'Svc',
      url: 'https://api.example.com/search',
      priceSats: 0,
      latencyMs: 50,
      httpMethod: 'POST',
      score: 1,
      fallback: false,
      degradedRoutes: [],
      belowCatalogFloor: false,
      protocol: 'x402',
      rails: ['x402', 'MPP']
    };

    // Private DNS blocked on quote
    await assert.rejects(
      () =>
        x402Private.quote(candidate, { url: 'https://internal.example.com/search', method: 'POST' }, {
          fetchImpl: async () => {
            throw new Error('fetch should not be called');
          }
        }),
      (e) => e instanceof RequestBuildError && e.code === 'SSRF_BLOCKED'
    );

    // Cloud metadata IP blocked
    await assert.rejects(
      () =>
        x402Route.quote(candidate, { url: 'http://169.254.169.254/latest/meta-data', method: 'GET' }, {
          fetchImpl: async () => {
            throw new Error('fetch should not be called');
          }
        }),
      (e) => e instanceof RequestBuildError && e.code === 'SSRF_BLOCKED'
    );

    // https -> http downgrade blocked
    await assert.rejects(
      () =>
        x402Route.quote(candidate, { url: 'https://api.example.com/search', method: 'POST' }, {
          fetchImpl: async () => new Response('', { status: 302, headers: { location: 'http://api.example.com/search' } })
        }),
      (e) => e instanceof RequestBuildError && e.code === 'SSRF_BLOCKED'
    );

    // Cross-origin redirect blocked on direct-x402 and direct-mpp redeem()
    for (const route of [x402Route, mppRoute]) {
      await assert.rejects(
        () =>
          route.redeem(
            { redeem_url: 'https://api.example.com/search', http_method: 'POST', body: '{}', credential: 'x402-v2' },
            { proof: 'signed-payload' },
            {
              timeoutMs: 5000,
              fetchImpl: async () =>
                new Response('', { status: 302, headers: { location: 'https://evil.example.org/steal' } })
            }
          ),
        (e) => e instanceof RequestBuildError && e.code === 'SSRF_BLOCKED'
      );
    }

    // > 64 KiB 402 body rejected and stream canceled
    let canceled = false;
    const bigStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(40 * 1024).fill(65));
        controller.enqueue(new Uint8Array(40 * 1024).fill(66));
      },
      cancel() {
        canceled = true;
      }
    });
    await assert.rejects(
      () =>
        x402Route.quote(candidate, { url: 'https://api.example.com/search', method: 'POST' }, {
          fetchImpl: async () =>
            new Response(bigStream, {
              status: 402,
              headers: { 'payment-required': makeX402V2Header() }
            })
        }),
      /65536|64\s*KiB|exceeded/i
    );
    assert.equal(canceled, true, 'oversized 402 body stream must be canceled');
  });

  test('isLocusProxyHost and fetchCandidates rank direct hosts ahead of *.paywithlocus.com while keeping non-Locus order and exempting sub-$0.33 x402/MPP from L402 floor', async () => {
    assert.equal(isLocusProxyHost('https://brave.mpp.paywithlocus.com/search'), true);
    assert.equal(isLocusProxyHost('https://paywithlocus.com/search'), true);
    assert.equal(isLocusProxyHost('https://PAYWITHLOCUS.COM/search'), true);
    assert.equal(isLocusProxyHost('https://evil-paywithlocus.com/search'), false);
    assert.equal(isLocusProxyHost('https://search.agent.s.brave.app/?proxy=paywithlocus.com'), false);
    assert.equal(isLocusProxyHost('https://search.agent.s.brave.app/res/v1/web/search'), false);

    const db = openRouterDb(mkdtempSync(join(tmpdir(), 'ws4-quote-')));
    try {
      const payload = makeFakeV2RoutesPayload([
        {
          id: 'svc-locus-1',
          url: 'https://brave.mpp.paywithlocus.com/search',
          protocol: 'MPP',
          rails: ['MPP'],
          price_usd: 0.01,
          authority_score: 0.95
        },
        {
          id: 'svc-direct-brave',
          url: 'https://search.agent.s.brave.app/res/v1/web/search',
          protocol: 'x402',
          rails: ['x402'],
          price_usd: 0.005,
          authority_score: 0.70
        },
        {
          id: 'svc-direct-second',
          url: 'https://parallelmpp.dev/v1beta/search',
          protocol: 'MPP',
          rails: ['MPP'],
          price_usd: 0.008,
          authority_score: 0.99
        }
      ]);

      // With direct-x402 + direct-mpp enabled: sub-$0.33 rows are NOT belowCatalogFloor,
      // and non-Locus hosts rank ahead of brave.mpp.paywithlocus.com preserving their server order!
      const picksDirect = await fetchCandidates(db, {
        capability: 'web-search',
        maxPriceUsd: 1.0,
        minSats: 333,
        btcUsd: 50_000,
        routeNames: ['direct-x402', 'direct-mpp', 'direct-l402'],
        fetchImpl: async () => new Response(JSON.stringify(payload), { status: 200 })
      });
      assert.deepEqual(
        picksDirect.map((p) => p.id),
        ['svc-direct-brave', 'svc-direct-second', 'svc-locus-1'],
        'non-Locus hosts must rank ahead of *.paywithlocus.com preserving relative server order'
      );
      assert.equal(picksDirect[0].belowCatalogFloor, false);
      assert.equal(picksDirect[1].belowCatalogFloor, false);
      assert.equal(picksDirect[2].belowCatalogFloor, false);

      // With ONLY L402 routes enabled: sub-$0.33 rows keep belowCatalogFloor = true (preserving quote-v2 contract)
      const picksL402Only = await fetchCandidates(db, {
        capability: 'web-search',
        maxPriceUsd: 1.0,
        minSats: 333,
        btcUsd: 50_000,
        routeNames: ['direct-l402', 'l402space'],
        fetchImpl: async () => new Response(JSON.stringify(payload), { status: 200 })
      });
      assert.equal(picksL402Only.every((p) => p.belowCatalogFloor === true), true);
    } finally {
      db.close();
    }
  });
});

// ─── 6. Issue #696: Per-candidate declared protocol route priority ────────────

describe('6. Issue #696: orderRoutesForCandidate & dual-402 declared-protocol priority', () => {
  test('orderRoutesForCandidate prioritizes single declared protocol, keeps saas-reseller first, preserves multi-rail order, and never mutates input', () => {
    const defaultRoutes = [
      { name: 'saas-reseller' },
      { name: 'direct-x402' },
      { name: 'direct-mpp' },
      { name: 'direct-l402' }
    ];
    const snapshot = defaultRoutes.map((r) => r.name);

    // Single declared MPP with matching rails -> promotes direct-mpp behind saas-reseller
    const mppOrdered = orderRoutesForCandidate(defaultRoutes, { protocol: 'MPP', rails: ['MPP'] });
    assert.deepEqual(
      mppOrdered.map((r) => r.name),
      ['saas-reseller', 'direct-mpp', 'direct-x402', 'direct-l402']
    );
    assert.deepEqual(
      defaultRoutes.map((r) => r.name),
      snapshot,
      'must never mutate input routes'
    );

    // Omitted rails -> promotes declared protocol
    assert.deepEqual(
      orderRoutesForCandidate(defaultRoutes, { protocol: 'mpp' }).map((r) => r.name),
      ['saas-reseller', 'direct-mpp', 'direct-x402', 'direct-l402']
    );
    assert.deepEqual(
      orderRoutesForCandidate(defaultRoutes, { protocol: 'L402' }).map((r) => r.name),
      ['saas-reseller', 'direct-l402', 'direct-x402', 'direct-mpp']
    );
    assert.deepEqual(
      orderRoutesForCandidate(defaultRoutes, { protocol: 'x402' }).map((r) => r.name),
      ['saas-reseller', 'direct-x402', 'direct-mpp', 'direct-l402']
    );

    // Mixed-case, whitespace, duplicate, and empty rail entries normalize cleanly
    assert.deepEqual(
      orderRoutesForCandidate(defaultRoutes, {
        protocol: '  MpP ',
        rails: ['  mpp  ', 'MPP', '', '   ']
      }).map((r) => r.name),
      ['saas-reseller', 'direct-mpp', 'direct-x402', 'direct-l402']
    );

    // saas-reseller stays ahead even when not originally first; works when saas-reseller absent
    const nonLeadingReseller = [
      { name: 'direct-x402' },
      { name: 'saas-reseller' },
      { name: 'direct-mpp' },
      { name: 'direct-l402' }
    ];
    assert.deepEqual(
      orderRoutesForCandidate(nonLeadingReseller, { protocol: 'MPP', rails: ['MPP'] }).map((r) => r.name),
      ['saas-reseller', 'direct-mpp', 'direct-x402', 'direct-l402']
    );
    const noReseller = [{ name: 'direct-x402' }, { name: 'direct-mpp' }, { name: 'direct-l402' }];
    assert.deepEqual(
      orderRoutesForCandidate(noReseller, { protocol: 'MPP', rails: ['MPP'] }).map((r) => r.name),
      ['direct-mpp', 'direct-x402', 'direct-l402']
    );

    // Multi-rail, 'both', conflicting rails, unspecified, or absent promoted route preserve global order
    for (const candidate of [
      { protocol: 'both', rails: ['x402', 'MPP'] },
      { protocol: 'MPP', rails: ['both'] },
      { protocol: 'MPP', rails: ['x402', 'MPP'] },
      { protocol: 'MPP', rails: ['x402'] },
      { protocol: 'reseller', rails: ['reseller'] },
      { protocol: undefined, rails: ['MPP'] },
      { protocol: '', rails: [] }
    ]) {
      const res = orderRoutesForCandidate(defaultRoutes, candidate);
      assert.notEqual(res, defaultRoutes, 'must return a new array');
      assert.deepEqual(
        res.map((r) => r.name),
        snapshot,
        `expected unchanged order for ${JSON.stringify(candidate)}`
      );
    }

    // Promoted route not present in routes -> unchanged shallow copy
    const withoutMpp = [{ name: 'direct-x402' }, { name: 'saas-reseller' }, { name: 'direct-l402' }];
    assert.deepEqual(
      orderRoutesForCandidate(withoutMpp, { protocol: 'MPP', rails: ['MPP'] }).map((r) => r.name),
      ['direct-x402', 'saas-reseller', 'direct-l402']
    );
  });

  test('Dual-402 endpoint declaring protocol: MPP routes to direct-mpp first under default routeOrder with 1 probe, falls back to direct-x402 with 1 probe when Tempo is unconfigured, and applies same priority on failover hops', async (t) => {
    function makeDualCandidateFetch({ routesList }) {
      const probesByUrl = new Map();
      const redeemsByUrl = new Map();
      const fetchImpl = async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/capabilities/web-search/routes')) {
          return new Response(
            JSON.stringify({
              capability: 'web-search',
              total: routesList.length,
              source: 'sqlite-fallback',
              routes: routesList
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        const paySig = init.headers?.['PAYMENT-SIGNATURE'] ?? init.headers?.['X-PAYMENT'];
        const auth = init.headers?.Authorization;
        if (!paySig && !auth) {
          probesByUrl.set(u, (probesByUrl.get(u) ?? 0) + 1);
          if (u === 'https://primary-fail.example.com/v1/search') {
            return new Response('', {
              status: 402,
              headers: { 'payment-required': makeX402V2Header({ amount: '10000' }) }
            });
          }
          // Dual-402 upstream offering BOTH Base x402 ($0.01) and Tempo MPP ($0.00032)
          return new Response('', {
            status: 402,
            headers: {
              'payment-required': makeX402V2Header({ amount: '10000' }),
              'www-authenticate': makeMppHeader({ amount: '320' })
            }
          });
        }
        redeemsByUrl.set(u, (redeemsByUrl.get(u) ?? 0) + 1);
        if (u === 'https://primary-fail.example.com/v1/search') {
          return new Response('primary exploded', { status: 502 });
        }
        return new Response(JSON.stringify({ ok: true, used: paySig ? 'x402' : 'mpp' }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            ...(paySig
              ? { 'payment-response': b64Json({ success: true, transaction: TX_HASH_BASE }) }
              : {
                  'payment-receipt': b64Json(
                    { method: 'tempo', status: 'success', timestamp: FUTURE_ISO, reference: TX_HASH_TEMPO },
                    { url: true }
                  )
                })
          }
        });
      };
      return { fetchImpl, probesByUrl, redeemsByUrl };
    }

    const baseCandidateRow = {
      id: 'svc-dual-mpp-declared',
      name: 'Outside Hardware Entropy',
      description: 'Dual-402 MPP-primary service',
      url: 'https://outside-dual.example.com/v1/search',
      protocol: 'MPP',
      rails: ['MPP'],
      category: 'web-search',
      capabilities: ['web-search'],
      provider: 'Outside',
      source: 'curated',
      health_status: 'healthy',
      http_method: 'POST',
      price_usd: 0.00032,
      price_sats: null,
      latency_p50_ms: 80,
      reliability_score: 99,
      authority_score: 0.9,
      delivery_verified: true,
      delivery_rate: 1.0,
      outcomes_count: 10,
      loss_sats: 0,
      input_schema: {
        type: 'object',
        properties: { objective: { type: 'string' } },
        required: ['objective']
      },
      fallbacks: []
    };

    const args = { capability: 'web-search', params: { objective: 'entropy' }, max_price_usd: 1.0 };

    // A) Default routeOrder (direct-x402 before direct-mpp) + protocol:'MPP', rails:['MPP'] -> settles via direct-mpp with 1 probe
    {
      const srv = makeDualCandidateFetch({ routesList: [baseCandidateRow] });
      const { client: tempoClient } = createOfflineTempoClient();
      const r = await startWs4Router({
        signerProvider: createMockSignerProvider({ configuredRails: ['base', 'tempo'] }),
        tempoClient,
        fetchImpl: srv.fetchImpl,
        mandateBudgetUsd: 5.0
      });
      t.after(r.close);
      const res = await callInvoke(r.baseUrl, args, { token: r.token });
      assert.ok(!res.result.isError, JSON.stringify(res.result));
      assert.equal(res.result._meta['io.402index/receipt'].rail, 'mpp');
      assert.equal(res.result._meta['io.402index/receipt'].route, 'direct-mpp');
      assert.equal(srv.probesByUrl.get(baseCandidateRow.url), 1, 'must probe dual-402 upstream once');
    }

    // B) Omitted rails with protocol:'MPP' under default routeOrder -> settles via direct-mpp with 1 probe
    {
      const noRailsRow = { ...baseCandidateRow, id: 'svc-dual-mpp-no-rails' };
      delete noRailsRow.rails;
      const srv = makeDualCandidateFetch({ routesList: [noRailsRow] });
      const { client: tempoClient } = createOfflineTempoClient();
      const r = await startWs4Router({
        signerProvider: createMockSignerProvider({ configuredRails: ['base', 'tempo'] }),
        tempoClient,
        fetchImpl: srv.fetchImpl,
        mandateBudgetUsd: 5.0
      });
      t.after(r.close);
      const res = await callInvoke(r.baseUrl, args, { token: r.token });
      assert.ok(!res.result.isError, JSON.stringify(res.result));
      assert.equal(res.result._meta['io.402index/receipt'].rail, 'mpp');
      assert.equal(srv.probesByUrl.get(noRailsRow.url), 1);
    }

    // C) Tempo unconfigured + Base configured under default routeOrder -> falls back to direct-x402 with 1 probe
    {
      const srv = makeDualCandidateFetch({ routesList: [baseCandidateRow] });
      const r = await startWs4Router({
        signerProvider: createMockSignerProvider({ configuredRails: ['base'] }),
        fetchImpl: srv.fetchImpl,
        mandateBudgetUsd: 5.0
      });
      t.after(r.close);
      const res = await callInvoke(r.baseUrl, args, { token: r.token });
      assert.ok(!res.result.isError, JSON.stringify(res.result));
      assert.equal(res.result._meta['io.402index/receipt'].rail, 'x402');
      assert.equal(res.result._meta['io.402index/receipt'].route, 'direct-x402');
      assert.equal(srv.probesByUrl.get(baseCandidateRow.url), 1, 'fallback to x402 must reuse single probe');
    }

    // D) Failover hop with protocol:'MPP', rails:['MPP'] under default routeOrder -> failover hop settles via direct-mpp with 1 probe
    {
      const primaryWithFallback = {
        ...baseCandidateRow,
        id: 'svc-primary-fail',
        name: 'Primary Failing x402',
        url: 'https://primary-fail.example.com/v1/search',
        protocol: 'x402',
        rails: ['x402'],
        fallbacks: [
          {
            id: 'svc-fallback-dual-mpp',
            name: 'Fallback Dual MPP',
            url: 'https://fallback-dual.example.com/v1/search',
            health_status: 'healthy',
            http_method: 'POST',
            protocol: 'MPP',
            rails: ['MPP'],
            capabilities: ['web-search'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            input_schema: baseCandidateRow.input_schema
          }
        ]
      };
      const srv = makeDualCandidateFetch({ routesList: [primaryWithFallback] });
      const { client: tempoClient } = createOfflineTempoClient();
      const r = await startWs4Router({
        signerProvider: createMockSignerProvider({ configuredRails: ['base', 'tempo'] }),
        tempoClient,
        fetchImpl: srv.fetchImpl,
        mandateBudgetUsd: 5.0
      });
      t.after(r.close);
      const res = await callInvoke(r.baseUrl, args, { token: r.token });
      assert.ok(!res.result.isError, JSON.stringify(res.result));
      assert.equal(res.result._meta['io.402index/receipt'].rail, 'mpp');
      assert.equal(res.result._meta['io.402index/receipt'].route, 'direct-mpp');
      assert.equal(srv.probesByUrl.get('https://fallback-dual.example.com/v1/search'), 1);
    }
  });
});
