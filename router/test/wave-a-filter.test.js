import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { openRouterDb } from '../dist/db.js';
import { loadConfig } from '../dist/config.js';
import { createRouterApp } from '../dist/index.js';
import { issueVerificationKey } from '../dist/auth.js';
import { fetchCandidates, isWaveASettleableCandidate } from '../dist/quote.js';
import { createDirectMppRoute } from '../dist/routes/direct-mpp.js';
import { createDirectX402Route } from '../dist/routes/direct-x402.js';
import { createL402SpaceRoute } from '../dist/routes/l402space.js';

const STATE_KEY = 'ef'.repeat(32);
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function makeCatalogRow(overrides = {}) {
  return {
    id: overrides.id ?? 'svc-1',
    name: overrides.name ?? 'Service',
    url: overrides.url ?? 'https://api.example.com/v1',
    protocol: overrides.protocol ?? 'x402',
    rails: overrides.rails ?? [overrides.protocol ?? 'x402'],
    capabilities: overrides.capabilities ?? ['web-search'],
    supply_tier: overrides.supply_tier ?? 'tier1_curated',
    resale_tier: overrides.resale_tier ?? 'open_x402',
    health_status: overrides.health_status ?? 'healthy',
    http_method: overrides.http_method ?? 'POST',
    price_usd: overrides.price_usd !== undefined ? overrides.price_usd : 0.01,
    price_sats: overrides.price_sats !== undefined ? overrides.price_sats : null,
    payment_network: overrides.payment_network !== undefined ? overrides.payment_network : 'Base',
    payment_asset: overrides.payment_asset !== undefined ? overrides.payment_asset : 'USDC',
    mpp_intent: overrides.mpp_intent !== undefined ? overrides.mpp_intent : null,
    lnget_compatible: overrides.lnget_compatible !== undefined ? overrides.lnget_compatible : true,
    authority_score: overrides.authority_score ?? 0.8,
    fallbacks: overrides.fallbacks ?? []
  };
}

let rpcSeq = 1;
async function callMcpTool(baseUrl, token, name, args) {
  rpcSeq += 1;
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'mcp-method': 'tools/call',
      'mcp-name': name
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcSeq,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
          'io.modelcontextprotocol/clientInfo': { name: 'wave-a-test-agent', version: '1.0.0' }
        }
      }
    })
  });
  const ctype = res.headers.get('content-type') ?? '';
  if (ctype.includes('text/event-stream')) {
    const text = await res.text();
    const dataLines = text.split('\n').filter((l) => l.startsWith('data:'));
    return JSON.parse(dataLines[dataLines.length - 1].slice(5));
  }
  return res.json();
}

describe('Track 2E (#594): Wave-A settleability filtering across quote, routes, and describe_and_quote', () => {
  test('isWaveASettleableCandidate classifies settleable, unsettleable, unannotated, and reseller candidates accurately', () => {
    // Unsettleable under Wave A
    assert.equal(isWaveASettleableCandidate({ protocol: 'MPP', paymentNetwork: 'Tempo', paymentAsset: 'OUSD' }), false);
    assert.equal(isWaveASettleableCandidate({ protocol: 'MPP', paymentNetwork: 'Stripe', paymentAsset: 'USD' }), false);
    assert.equal(
      isWaveASettleableCandidate({ protocol: 'MPP', paymentNetwork: 'Tempo', paymentAsset: 'USDC', mppIntent: 'session' }),
      false
    );
    assert.equal(isWaveASettleableCandidate({ protocol: 'x402', paymentNetwork: 'Solana', paymentAsset: 'USDC' }), false);

    // Settleable under Wave A
    assert.equal(isWaveASettleableCandidate({ protocol: 'x402', paymentNetwork: 'Base', paymentAsset: 'USDC' }), true);
    assert.equal(isWaveASettleableCandidate({ protocol: 'x402', paymentNetwork: 'base', paymentAsset: 'USD Coin' }), true);
    assert.equal(
      isWaveASettleableCandidate({
        protocol: 'x402',
        paymentNetwork: 'eip155:8453',
        paymentAsset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
      }),
      true
    );
    assert.equal(
      isWaveASettleableCandidate({ protocol: 'MPP', paymentNetwork: 'Tempo', paymentAsset: 'USDC', mppIntent: 'charge' }),
      true
    );
    assert.equal(
      isWaveASettleableCandidate({ protocol: 'MPP', paymentNetwork: 'Tempo', paymentAsset: 'USDC.e', mppIntent: null }),
      true
    );
    assert.equal(
      isWaveASettleableCandidate({
        protocol: 'MPP',
        paymentNetwork: 'eip155:4217',
        paymentAsset: '0x20c000000000000000000000b9537d11c60e8b50'
      }),
      true
    );
    assert.equal(isWaveASettleableCandidate({ protocol: 'L402', paymentNetwork: 'Lightning', paymentAsset: 'BTC' }), true);

    // Unannotated & reseller remain eligible
    assert.equal(isWaveASettleableCandidate({ protocol: 'x402', paymentNetwork: null, paymentAsset: null }), true);
    assert.equal(isWaveASettleableCandidate({ protocol: 'MPP', paymentNetwork: null, paymentAsset: null, mppIntent: null }), true);
    assert.equal(isWaveASettleableCandidate({}), true);
    assert.equal(
      isWaveASettleableCandidate({ resaleTier: 'zero_cogs_public', protocol: 'MPP', paymentNetwork: 'Stripe', paymentAsset: 'USD' }),
      true
    );
    assert.equal(
      isWaveASettleableCandidate({ resaleTier: 'commercial_wholesale', protocol: 'x402', paymentNetwork: 'Solana', paymentAsset: 'USDC' }),
      true
    );
  });

  test('fetchCandidates skips unsettleable primaries and fallbacks while keeping Base USD Coin, Tempo charge USDC, L402, and unannotated candidates', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'wave-a-filter-'));
    const routerDb = openRouterDb(dir);
    t.after(() => {
      if (routerDb.open) routerDb.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const payload = {
      capability: 'web-search',
      routes: [
        makeCatalogRow({ id: 'ousd-primary', protocol: 'MPP', payment_network: 'Tempo', payment_asset: 'OUSD' }),
        makeCatalogRow({ id: 'stripe-primary', protocol: 'MPP', payment_network: 'Stripe', payment_asset: 'USD' }),
        makeCatalogRow({
          id: 'session-primary',
          protocol: 'MPP',
          payment_network: 'Tempo',
          payment_asset: 'USDC',
          mpp_intent: 'session'
        }),
        makeCatalogRow({ id: 'solana-primary', protocol: 'x402', payment_network: 'Solana', payment_asset: 'USDC' }),
        makeCatalogRow({
          id: 'base-usd-coin',
          protocol: 'x402',
          payment_network: 'Base',
          payment_asset: 'USD Coin',
          fallbacks: [
            makeCatalogRow({ id: 'fb-ousd', protocol: 'MPP', payment_network: 'Tempo', payment_asset: 'OUSD', hops: 1, priority: 10 }),
            makeCatalogRow({ id: 'fb-solana', protocol: 'x402', payment_network: 'Solana', payment_asset: 'USDC', hops: 1, priority: 20 }),
            makeCatalogRow({
              id: 'fb-tempo-charge',
              protocol: 'MPP',
              payment_network: 'Tempo',
              payment_asset: 'USDC',
              mpp_intent: 'charge',
              hops: 1,
              priority: 30
            })
          ]
        }),
        makeCatalogRow({
          id: 'unannotated-x402',
          protocol: 'x402',
          payment_network: null,
          payment_asset: null
        }),
        makeCatalogRow({
          id: 'l402-good',
          protocol: 'L402',
          payment_network: 'Lightning',
          payment_asset: 'BTC',
          price_usd: null,
          price_sats: 500
        })
      ]
    };

    const picks = await fetchCandidates(routerDb, {
      capability: 'web-search',
      maxPriceUsd: 1.0,
      minSats: 100,
      btcUsd: 100_000,
      routeNames: ['direct-x402', 'direct-mpp', 'direct-l402', 'l402space'],
      fetchImpl: async () => jsonRes(payload)
    });

    assert.deepEqual(
      picks.map((p) => p.id),
      ['base-usd-coin', 'unannotated-x402', 'l402-good', 'fb-tempo-charge']
    );
    assert.deepEqual(
      picks[0].fallbacks?.map((f) => f.id),
      ['fb-tempo-charge'],
      'per-primary fallbacks must exclude unsettleable rows'
    );
  });

  test('direct-mpp, direct-x402, and l402space supports() reject all Wave-A-unsettleable candidates', () => {
    const directMpp = createDirectMppRoute();
    const directX402 = createDirectX402Route();
    const l402space = createL402SpaceRoute();

    const base = {
      id: 'c1',
      name: 'Cand',
      url: 'https://api.example.com/v1',
      priceSats: 100,
      latencyMs: 50,
      httpMethod: 'POST',
      score: 0.8,
      fallback: false,
      degradedRoutes: [],
      belowCatalogFloor: false
    };

    const unsettleable = [
      { ...base, protocol: 'MPP', rails: ['MPP'], paymentNetwork: 'Tempo', paymentAsset: 'OUSD' },
      { ...base, protocol: 'MPP', rails: ['MPP'], paymentNetwork: 'Stripe', paymentAsset: 'USD' },
      { ...base, protocol: 'MPP', rails: ['MPP'], paymentNetwork: 'Tempo', paymentAsset: 'USDC', mppIntent: 'session' },
      { ...base, protocol: 'x402', rails: ['x402'], paymentNetwork: 'Solana', paymentAsset: 'USDC' }
    ];

    for (const cand of unsettleable) {
      assert.equal(directMpp.supports(cand), false, `direct-mpp must reject ${cand.protocol}|${cand.paymentNetwork}|${cand.paymentAsset}|${cand.mppIntent ?? ''}`);
      assert.equal(directX402.supports(cand), false, `direct-x402 must reject ${cand.protocol}|${cand.paymentNetwork}|${cand.paymentAsset}|${cand.mppIntent ?? ''}`);
      assert.equal(l402space.supports(cand), false, `l402space must reject ${cand.protocol}|${cand.paymentNetwork}|${cand.paymentAsset}|${cand.mppIntent ?? ''}`);
    }

    const settleableMpp = { ...base, protocol: 'MPP', rails: ['MPP'], paymentNetwork: 'Tempo', paymentAsset: 'USDC.e', mppIntent: 'charge' };
    const settleableX402 = { ...base, protocol: 'x402', rails: ['x402'], paymentNetwork: 'Base', paymentAsset: 'USD Coin' };
    const settleableL402 = { ...base, protocol: 'L402', rails: ['L402'], paymentNetwork: 'Lightning', paymentAsset: 'BTC' };

    assert.equal(directMpp.supports(settleableMpp), true);
    assert.equal(directX402.supports(settleableX402), true);
    assert.equal(l402space.supports(settleableL402), true);
    assert.equal(l402space.supports(settleableX402), true);
  });

  test('describe_and_quote skips unsettleable primaries and omits unsettleable fallbacks in Mode B and Mode C', async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'wave-a-mcp-'));
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/services/ousd-svc/fallbacks')) {
        return jsonRes({ fallbacks: [] });
      }
      if (u.includes('/api/v1/services/ousd-svc')) {
        return jsonRes(makeCatalogRow({ id: 'ousd-svc', protocol: 'MPP', payment_network: 'Tempo', payment_asset: 'OUSD' }));
      }
      if (u.includes('/api/v1/services/good-svc/fallbacks')) {
        return jsonRes({
          fallbacks: [
            { ...makeCatalogRow({ id: 'fb-ousd', url: 'https://good-svc.example/api', protocol: 'MPP', payment_network: 'Tempo', payment_asset: 'OUSD' }), fallback_source: 'exact_url', hops: 1, priority: 10 },
            { ...makeCatalogRow({ id: 'fb-session', url: 'https://good-svc.example/api', protocol: 'MPP', payment_network: 'Tempo', payment_asset: 'USDC', mpp_intent: 'session' }), fallback_source: 'exact_url', hops: 1, priority: 20 },
            { ...makeCatalogRow({ id: 'fb-good-x402', url: 'https://good-svc.example/api', protocol: 'x402', payment_network: 'Base', payment_asset: 'USD Coin' }), fallback_source: 'exact_url', hops: 1, priority: 30 }
          ]
        });
      }
      if (u.includes('/api/v1/services/good-svc')) {
        return jsonRes(makeCatalogRow({ id: 'good-svc', url: 'https://good-svc.example/api', protocol: 'x402', payment_network: 'Base', payment_asset: 'USDC' }));
      }
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return jsonRes({
          routes: [
            makeCatalogRow({ id: 'ousd-top', protocol: 'MPP', payment_network: 'Tempo', payment_asset: 'OUSD' }),
            makeCatalogRow({ id: 'session-second', protocol: 'MPP', payment_network: 'Tempo', payment_asset: 'USDC', mpp_intent: 'session' }),
            makeCatalogRow({
              id: 'good-third',
              protocol: 'x402',
              payment_network: 'Base',
              payment_asset: 'USDC',
              fallbacks: [
                makeCatalogRow({ id: 'fb-stripe', protocol: 'MPP', payment_network: 'Stripe', payment_asset: 'USD', hops: 1, priority: 10 }),
                makeCatalogRow({ id: 'fb-tempo-usdc', protocol: 'MPP', payment_network: 'Tempo', payment_asset: 'USDC', mpp_intent: 'charge', hops: 1, priority: 20 })
              ]
            })
          ]
        });
      }
      return jsonRes({ candidates: [], routes: [], services: [] });
    };

    const cfg = loadConfig({
      ROUTER_STATE_KEY: STATE_KEY,
      ROUTER_DATA_DIR: dataDir,
      ROUTER_AUTH_MODE: 'required',
      SETTLEMENT_ADAPTER: 'mock'
    });
    const router = createRouterApp(cfg, {
      fetchImpl,
      resolveDns: PUBLIC_DNS,
      btcUsd: async () => 100_000
    });
    const server = await new Promise((resolve) => {
      const s = router.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    t.after(async () => {
      await new Promise((r) => server.close(r));
      await router.shutdown();
      rmSync(dataDir, { recursive: true, force: true });
    });

    const now = Date.now();
    const accountId = 'acct_' + '55'.repeat(16);
    router.routerDb
      .prepare('INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)')
      .run(accountId, now, now);
    const { token } = issueVerificationKey(router.routerDb, accountId, { encryptionKeyHex: cfg.stateKeyHex });

    // Mode B: unsettleable service_id rejected
    const badSvc = await callMcpTool(baseUrl, token, 'describe_and_quote', { service_id: 'ousd-svc' });
    assert.equal(badSvc.result?.isError, true, 'unsettleable service_id must fail describe_and_quote');

    // Mode B: settleable service_id omits unsettleable rows from fallback_chain
    const goodSvc = await callMcpTool(baseUrl, token, 'describe_and_quote', { service_id: 'good-svc' });
    assert.equal(Boolean(goodSvc.result?.isError), false, JSON.stringify(goodSvc));
    const goodSvcBody = JSON.parse(goodSvc.result.content[0].text);
    assert.deepEqual(goodSvcBody.fallback_chain.map((f) => f.id), ['fb-good-x402']);

    // Mode C: capability skips OUSD & session primaries, selects good-third, omits Stripe fallback
    const capRes = await callMcpTool(baseUrl, token, 'describe_and_quote', { capability: 'web-search' });
    assert.equal(Boolean(capRes.result?.isError), false, JSON.stringify(capRes));
    const capBody = JSON.parse(capRes.result.content[0].text);
    assert.equal(capBody.target.service_id, 'good-third');
    assert.deepEqual(capBody.fallback_chain.map((f) => f.id), ['fb-tempo-usdc']);
  });
});
