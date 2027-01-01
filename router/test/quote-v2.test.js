import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { openRouterDb } from '../dist/db.js';
import { loadConfig } from '../dist/config.js';
import { buildRoutes } from '../dist/routes/index.js';
import { fetchCandidates, toCapabilitySlug, resolveApiBases } from '../dist/quote.js';
import { startInvokeRouter, callInvoke } from './helpers/invoke-harness.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fxCandidates = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'live-candidates.json'), 'utf8'));
const fx402 = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'l402space-402.json'), 'utf8'));
const fxDirect = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'direct-l402-token.json'), 'utf8'));

function freshRouterDb() {
  return openRouterDb(mkdtempSync(join(tmpdir(), 'quote-v2-test-')));
}

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function defaultPaymentForProtocol(protocol) {
  const p = String(protocol ?? 'L402').toLowerCase();
  if (p === 'x402') return { asset: 'USDC', network: 'Base' };
  if (p === 'mpp') return { asset: 'USDC', network: 'Tempo' };
  return { asset: 'BTC', network: 'lightning' };
}

// Exact formatDiscoveryCandidate / CapabilityRoute shape emitted by src/queries/graph-search.js
function makeRoute(overrides = {}) {
  const id = overrides.id ?? 'svc-1';
  const protocol = overrides.protocol ?? 'L402';
  const defaultRails = protocol === 'both' ? ['L402', 'x402'] : [protocol];
  const defaultPayment = defaultPaymentForProtocol(protocol);
  return {
    id,
    name: overrides.name ?? `Service ${id}`,
    description: overrides.description ?? 'Test service',
    url: overrides.url ?? `https://${id}.example.com/api`,
    protocol,
    rails: overrides.rails !== undefined ? overrides.rails : defaultRails,
    category: overrides.category ?? 'ai/llm',
    capabilities: overrides.capabilities ?? ['ai-llm'],
    provider: overrides.provider ?? `Provider ${id}`,
    source: overrides.source ?? 'satring',
    health_status: overrides.health_status ?? 'healthy',
    http_method: overrides.http_method !== undefined ? overrides.http_method : 'POST',
    price_usd: overrides.price_usd !== undefined ? overrides.price_usd : null,
    price_sats: overrides.price_sats !== undefined ? overrides.price_sats : 500,
    payment_asset: overrides.payment_asset !== undefined ? overrides.payment_asset : defaultPayment.asset,
    payment_network: overrides.payment_network !== undefined ? overrides.payment_network : defaultPayment.network,
    latency_p50_ms: overrides.latency_p50_ms !== undefined ? overrides.latency_p50_ms : 120,
    reliability_score: overrides.reliability_score !== undefined ? overrides.reliability_score : 95,
    featured: overrides.featured ?? false,
    domain_verified: overrides.domain_verified ?? false,
    verified: overrides.verified ?? true,
    x402_payment_valid: overrides.x402_payment_valid ?? null,
    lnget_compatible: overrides.lnget_compatible !== undefined ? overrides.lnget_compatible : true,
    authority_score: overrides.authority_score !== undefined ? overrides.authority_score : 0.65,
    delivery_verified: overrides.delivery_verified ?? false,
    delivery_rate: overrides.delivery_rate !== undefined ? overrides.delivery_rate : null,
    outcomes_count: overrides.outcomes_count ?? 0,
    loss_sats: overrides.loss_sats ?? 0,
    fallbacks: overrides.fallbacks ?? []
  };
}

// Exact formatFallbackCandidate shape emitted by src/queries/graph-search.js
function makeFallback(overrides = {}) {
  const id = overrides.id ?? 'fb-1';
  const protocol = overrides.protocol ?? 'L402';
  const defaultRails = protocol === 'both' ? ['L402', 'x402'] : [protocol];
  const defaultPayment = defaultPaymentForProtocol(protocol);
  const base = {
    id,
    name: overrides.name ?? `Fallback ${id}`,
    url: overrides.url ?? `https://${id}.example.com/api`,
    protocol,
    rails: overrides.rails !== undefined ? overrides.rails : defaultRails,
    category: overrides.category ?? 'ai/llm',
    provider: overrides.provider ?? `Provider ${id}`,
    health_status: overrides.health_status ?? 'healthy',
    http_method: overrides.http_method !== undefined ? overrides.http_method : 'POST',
    price_usd: overrides.price_usd !== undefined ? overrides.price_usd : null,
    price_sats: overrides.price_sats !== undefined ? overrides.price_sats : 500,
    payment_asset: overrides.payment_asset !== undefined ? overrides.payment_asset : defaultPayment.asset,
    payment_network: overrides.payment_network !== undefined ? overrides.payment_network : defaultPayment.network,
    latency_p50_ms: overrides.latency_p50_ms !== undefined ? overrides.latency_p50_ms : 140,
    reliability_score: overrides.reliability_score !== undefined ? overrides.reliability_score : 90,
    lnget_compatible: overrides.lnget_compatible !== undefined ? overrides.lnget_compatible : true,
    authority_score: overrides.authority_score !== undefined ? overrides.authority_score : 0.6,
    delivery_verified: overrides.delivery_verified ?? false,
    delivery_rate: overrides.delivery_rate !== undefined ? overrides.delivery_rate : null,
    outcomes_count: overrides.outcomes_count ?? 0,
    loss_sats: overrides.loss_sats ?? 0,
    hops: overrides.hops ?? 1,
    priority: overrides.priority ?? 100,
    fallback_source: overrides.fallback_source ?? 'derived'
  };
  if (overrides.omitHttpMethod) {
    delete base.http_method;
  }
  return base;
}

test('toCapabilitySlug matches src/graph/rank.js:normalizeCapabilitySlug and empty capability short-circuits', async () => {
  assert.equal(toCapabilitySlug('web search'), 'web-search');
  assert.equal(toCapabilitySlug('web_search'), 'web-search');
  assert.equal(toCapabilitySlug('ai/llm'), 'ai-llm');
  assert.equal(toCapabilitySlug('  Finance / Pricing!  '), 'finance-pricing');
  assert.equal(toCapabilitySlug('uncategorized'), '');
  assert.equal(toCapabilitySlug('  Uncategorized  '), '');
  assert.equal(toCapabilitySlug('???'), '');
  assert.equal(toCapabilitySlug(''), '');
  assert.equal(toCapabilitySlug('   '), '');
  const longWithDash = `${'a'.repeat(63)}-tail`;
  assert.equal(toCapabilitySlug(longWithDash), 'a'.repeat(63));
  assert.equal(toCapabilitySlug('x'.repeat(80)), 'x'.repeat(64));

  const routerDb = freshRouterDb();
  let fetchCalled = 0;
  const picks = await fetchCandidates(routerDb, {
    capability: '   ',
    maxPriceUsd: 1.0,
    minSats: 333,
    btcUsd: 50000,
    fetchImpl: async () => {
      fetchCalled += 1;
      throw new Error('must not fetch for empty capability');
    }
  });
  assert.deepEqual(picks, []);
  assert.equal(fetchCalled, 0);
});

test('resolveApiBases normalizes /api/v1, /api/v2, bare origins, trailing slashes, and rejects invalid schemes', () => {
  assert.deepEqual(resolveApiBases('https://402index.io/api/v1'), {
    v1Base: 'https://402index.io/api/v1',
    v2Base: 'https://402index.io/api/v2'
  });
  assert.deepEqual(resolveApiBases('  https://402index.io/api/v1///  '), {
    v1Base: 'https://402index.io/api/v1',
    v2Base: 'https://402index.io/api/v2'
  });
  assert.deepEqual(resolveApiBases('https://402index.io/api/v2/'), {
    v1Base: 'https://402index.io/api/v1',
    v2Base: 'https://402index.io/api/v2'
  });
  assert.deepEqual(resolveApiBases('https://402index.io/'), {
    v1Base: 'https://402index.io/api/v1',
    v2Base: 'https://402index.io/api/v2'
  });
  assert.deepEqual(resolveApiBases('http://127.0.0.1:3402'), {
    v1Base: 'http://127.0.0.1:3402/api/v1',
    v2Base: 'http://127.0.0.1:3402/api/v2'
  });
  assert.throws(() => resolveApiBases('file:///etc/passwd'), /http/i);
  assert.throws(() => resolveApiBases('not-a-url'), /invalid/i);
});

test('v2 /capabilities/:slug/routes primary flow: query params, price/health/lnget/rail/degraded filtering, and server-order preservation', async () => {
  const routerDb = freshRouterDb();
  // Degrade svc-degraded-all on every configured route, svc-degraded-star on '*', and svc-degraded-one on direct-l402 only
  routerDb.prepare('INSERT INTO degraded_candidates (service_id, route, reason) VALUES (?, ?, ?)').run('svc-degraded-star', '*', 'v1');
  routerDb.prepare('INSERT INTO degraded_candidates (service_id, route, reason) VALUES (?, ?, ?)').run('svc-degraded-all', 'direct-l402', 'dead');
  routerDb.prepare('INSERT INTO degraded_candidates (service_id, route, reason) VALUES (?, ?, ?)').run('svc-degraded-all', 'l402space', 'dead');
  routerDb.prepare('INSERT INTO degraded_candidates (service_id, route, reason) VALUES (?, ?, ?)').run('svc-degraded-one', 'direct-l402', 'dead');

  const routesPayload = {
    capability: 'ai-llm',
    total: 12,
    source: 'sqlite-fallback',
    degraded_reason: 'graph-disabled',
    routes: [
      // 1. Delivery-verified L402 with LOWER authority_score (0.45), price_usd: null, price_sats: 500, lnget_compatible: false (allowed via delivery_verified)
      makeRoute({
        id: 'svc-verified-low-auth',
        url: 'https://verified.example.com/llm',
        protocol: 'L402',
        price_usd: null,
        price_sats: 500,
        lnget_compatible: false,
        authority_score: 0.45,
        delivery_verified: true,
        delivery_rate: 1.0,
        outcomes_count: 3
      }),
      // 2. Unverified featured L402 with HIGHER authority_score (0.92), numeric lnget_compatible: 1 — MUST NOT jump ahead of svc-verified-low-auth
      makeRoute({
        id: 'svc-featured-high-auth',
        url: 'https://featured.example.com/llm',
        protocol: 'L402',
        price_usd: null,
        price_sats: 400,
        lnget_compatible: 1,
        authority_score: 0.92,
        featured: true,
        delivery_verified: false,
        delivery_rate: null
      }),
      // 3. x402 with price_sats: null, price_usd: 0.25 (at $50k BTC -> 500 sats >= 333 floor), lnget_compatible: null
      makeRoute({
        id: 'svc-x402-usd',
        url: 'https://x402.example.com/llm',
        protocol: 'x402',
        rails: ['x402'],
        price_sats: null,
        price_usd: 0.25,
        lnget_compatible: null,
        authority_score: 0.70
      }),
      // 4. Dual-rail 'both' with rails omitted (derived from protocol: 'both'), price_sats: null, price_usd: 0.05 (100 sats < 333 floor)
      makeRoute({
        id: 'svc-both-under-floor',
        url: 'https://both.example.com/llm',
        protocol: 'both',
        rails: undefined,
        price_sats: null,
        price_usd: 0.05,
        lnget_compatible: false,
        authority_score: 0.60
      }),
      // 5. Degraded on only one of two routes -> KEPT with degradedRoutes: ['direct-l402']
      makeRoute({
        id: 'svc-degraded-one',
        url: 'https://degone.example.com/llm',
        protocol: 'L402',
        price_usd: null,
        price_sats: 450,
        lnget_compatible: true
      }),
      // 6. Proven fallback with lnget_compatible: 0 -> KEPT but sorted LAST
      makeRoute({
        id: 'svc-proven-fallback',
        url: 'https://proven.example.com/llm',
        protocol: 'L402',
        price_usd: null,
        price_sats: 450,
        lnget_compatible: 0,
        authority_score: 0.99
      }),
      // DROPPED: stale price_usd: 0 with over-budget price_sats (6696 sats = $3.35 > $1.00)
      makeRoute({
        id: 'svc-stale-zero-usd',
        url: 'https://stale.example.com/llm',
        protocol: 'L402',
        price_usd: 0,
        price_sats: 6696,
        lnget_compatible: true
      }),
      // DROPPED: over-budget price_usd with price_sats: null
      makeRoute({
        id: 'svc-expensive-usd',
        url: 'https://expensive.example.com/llm',
        protocol: 'x402',
        price_usd: 1.5,
        price_sats: null,
        lnget_compatible: null
      }),
      // DROPPED: unhealthy rows (down / degraded / unknown)
      makeRoute({ id: 'svc-down', health_status: 'down', lnget_compatible: true }),
      makeRoute({ id: 'svc-degraded-health', health_status: 'degraded', lnget_compatible: true }),
      makeRoute({ id: 'svc-unknown-health', health_status: 'unknown', lnget_compatible: true }),
      // DROPPED: L402-only with lnget_compatible: false, not delivery_verified, not provenFallback
      makeRoute({
        id: 'svc-lnget-false',
        protocol: 'L402',
        lnget_compatible: false,
        delivery_verified: false
      }),
      // DROPPED: degraded on '*' or all routes
      makeRoute({ id: 'svc-degraded-star', lnget_compatible: true }),
      makeRoute({ id: 'svc-degraded-all', lnget_compatible: true })
    ]
  };

  const calls = [];
  const picks = await fetchCandidates(routerDb, {
    capability: 'ai/llm',
    maxPriceUsd: 1.0,
    minSats: 333,
    btcUsd: 50000,
    provenFallbacks: ['https://proven.example.com/llm'],
    routeNames: ['direct-l402', 'l402space'],
    fetchImpl: async (url) => {
      calls.push(String(url));
      return jsonRes(routesPayload);
    }
  });

  // Upstream query constraints: limit=100, NO protocol=L402, NO max_price_usd
  assert.equal(calls.length, 1);
  const reqUrl = new URL(calls[0]);
  assert.equal(reqUrl.pathname, '/api/v1/capabilities/ai-llm/routes');
  assert.equal(reqUrl.searchParams.get('limit'), '100');
  assert.equal(reqUrl.searchParams.get('protocol'), null);
  assert.equal(reqUrl.searchParams.get('max_price_usd'), null);

  // Exact server-preserved order within floor tier: above-floor primaries first,
  // then belowCatalogFloor (< 333 sats) primaries, then provenFallback last.
  assert.deepEqual(
    picks.map((p) => p.id),
    [
      'svc-verified-low-auth',
      'svc-featured-high-auth',
      'svc-x402-usd',
      'svc-degraded-one',
      'svc-both-under-floor',
      'svc-proven-fallback'
    ]
  );

  // Check derived fields
  const verified = picks[0];
  assert.equal(verified.priceSats, 500);
  assert.equal(verified.belowCatalogFloor, false);
  assert.equal(verified.authorityScore, 0.45);
  assert.equal(verified.deliveryVerified, true);
  assert.equal(verified.deliveryRate, 1.0);
  assert.deepEqual(verified.rails, ['L402']);

  const x402 = picks[2];
  assert.equal(x402.priceSats, 500);
  assert.equal(x402.belowCatalogFloor, false);
  assert.deepEqual(x402.rails, ['x402']);

  const degOne = picks[3];
  assert.deepEqual(degOne.degradedRoutes, ['direct-l402']);

  const both = picks[4];
  assert.equal(both.priceSats, 100);
  assert.equal(both.belowCatalogFloor, true);
  assert.deepEqual(both.rails, ['L402', 'x402']);

  const proven = picks[5];
  assert.equal(proven.fallback, true);

  // protocols filter ['L402'] drops x402-only while keeping L402 and both
  const l402Only = await fetchCandidates(routerDb, {
    capability: 'ai/llm',
    maxPriceUsd: 1.0,
    minSats: 333,
    btcUsd: 50000,
    protocols: ['L402'],
    routeNames: ['direct-l402'],
    fetchImpl: async () => jsonRes(routesPayload)
  });
  assert.ok(l402Only.some((p) => p.id === 'svc-verified-low-auth'));
  assert.ok(!l402Only.some((p) => p.id === 'svc-both-under-floor'), 'protocol=both with lnget_compatible=false excluded when protocols=[L402]');
  assert.ok(!l402Only.some((p) => p.id === 'svc-x402-usd'), 'x402 excluded when protocols=[L402]');
  assert.ok(!l402Only.some((p) => p.id === 'svc-degraded-one'), 'degraded on direct-l402 excluded when routeNames=[direct-l402]');

  // Guard btcUsd <= 0: price_sats: null + price_usd > 0 derives priceSats = 0 cleanly (no NaN/Infinity)
  const zeroBtc = await fetchCandidates(routerDb, {
    capability: 'ai/llm',
    maxPriceUsd: 1.0,
    minSats: 333,
    btcUsd: 0,
    fetchImpl: async () =>
      jsonRes({
        capability: 'ai-llm',
        total: 1,
        routes: [makeRoute({ id: 'svc-x402-zero-btc', protocol: 'x402', price_sats: null, price_usd: 0.25, lnget_compatible: null })]
      })
  });
  assert.equal(zeroBtc.length, 1);
  assert.equal(zeroBtc[0].priceSats, 0);
  assert.equal(zeroBtc[0].belowCatalogFloor, true);
});

test('v2 multi-hop fallbacks flatten behind primaries, dedupe by id, sort by hops/priority, and skip entries missing http_method', async () => {
  const routerDb = freshRouterDb();
  const payload = {
    capability: 'finance-pricing',
    total: 2,
    source: 'graph',
    degraded_reason: null,
    routes: [
      makeRoute({
        id: 'primary-1',
        authority_score: 0.80,
        fallbacks: [
          makeFallback({ id: 'fb-hop2', hops: 2, priority: 20, http_method: 'POST' }),
          makeFallback({ id: 'fb-dup', hops: 2, priority: 50, http_method: 'GET' }),
          makeFallback({ id: 'fb-missing-method', hops: 1, priority: 5, omitHttpMethod: true }),
          // Duplicate of primary-2 — must NOT appear again as fallback
          makeFallback({ id: 'primary-2', hops: 1, priority: 10, http_method: 'POST' })
        ]
      }),
      makeRoute({
        id: 'primary-2',
        authority_score: 0.70,
        fallbacks: [
          // Better hop/priority for fb-dup than primary-1's hop2 entry
          makeFallback({ id: 'fb-dup', hops: 1, priority: 20, http_method: 'POST' }),
          makeFallback({ id: 'fb-hop1-p10', hops: 1, priority: 10, http_method: 'GET' }),
          // Explicit http_method: null IS present (post-rollout) -> defaults to GET and is kept
          makeFallback({ id: 'fb-null-method', hops: 1, priority: 30, http_method: null })
        ]
      })
    ]
  };

  const picks = await fetchCandidates(routerDb, {
    capability: 'finance-pricing',
    maxPriceUsd: 1.0,
    minSats: 333,
    btcUsd: 50000,
    fetchImpl: async () => jsonRes(payload)
  });

  assert.deepEqual(
    picks.map((p) => p.id),
    ['primary-1', 'primary-2', 'fb-hop1-p10', 'fb-dup', 'fb-null-method', 'fb-hop2']
  );
  assert.ok(!picks.some((p) => p.id === 'fb-missing-method'), 'pre-rollout fallback missing http_method must be skipped');
  assert.equal(picks.find((p) => p.id === 'fb-dup').httpMethod, 'POST', 'better-hop entry wins deduplication');
  assert.equal(picks.find((p) => p.id === 'fb-null-method').httpMethod, 'GET');
});

test('empty /capabilities/:slug/routes falls through to /api/v2/discover?q=...&limit=100; empty slug skips /capabilities', async () => {
  const routerDb = freshRouterDb();
  const calls1 = [];
  const picks1 = await fetchCandidates(routerDb, {
    capability: 'bitcoin price',
    maxPriceUsd: 1.0,
    minSats: 333,
    btcUsd: 50000,
    fetchImpl: async (url) => {
      const u = String(url);
      calls1.push(u);
      if (u.includes('/capabilities/bitcoin-price/routes')) {
        return jsonRes({ capability: 'bitcoin-price', routes: [], total: 0, source: 'sqlite-fallback', degraded_reason: 'graph-disabled' });
      }
      if (u.includes('/api/v2/discover')) {
        return jsonRes({
          candidates: [makeRoute({ id: 'disc-1', url: 'https://disc.example.com/btc', protocol: 'MPP', rails: ['MPP'], price_sats: null, price_usd: 0.25, lnget_compatible: null })],
          total: 1,
          limit: 100,
          source: 'sqlite-fallback',
          degraded_reason: 'graph-disabled'
        });
      }
      throw new Error(`unexpected call ${u}`);
    }
  });
  assert.equal(calls1.length, 2);
  assert.ok(calls1[0].includes('/api/v1/capabilities/bitcoin-price/routes?limit=100'));
  const discUrl = new URL(calls1[1]);
  assert.equal(discUrl.pathname, '/api/v2/discover');
  assert.equal(discUrl.searchParams.get('q'), 'bitcoin price');
  assert.equal(discUrl.searchParams.get('limit'), '100');
  assert.equal(discUrl.searchParams.get('protocol'), null);
  assert.equal(discUrl.searchParams.get('max_price_usd'), null);
  assert.deepEqual(picks1.map((p) => p.id), ['disc-1']);

  // Empty slug ('???' / 'uncategorized') skips /capabilities/:slug/routes and calls /v2/discover directly
  const calls2 = [];
  const picks2 = await fetchCandidates(routerDb, {
    capability: '???',
    maxPriceUsd: 1.0,
    minSats: 333,
    btcUsd: 50000,
    fetchImpl: async (url) => {
      const u = String(url);
      calls2.push(u);
      if (u.includes('/api/v2/discover')) {
        return jsonRes({
          candidates: [makeRoute({ id: 'disc-qmark', url: 'https://qmark.example.com/api' })],
          total: 1,
          limit: 100,
          source: 'sqlite-fallback',
          degraded_reason: 'graph-disabled'
        });
      }
      throw new Error(`unexpected call ${u}`);
    }
  });
  assert.equal(calls2.length, 1);
  assert.ok(calls2[0].includes('/api/v2/discover?q=%3F%3F%3F&limit=100'));
  assert.deepEqual(picks2.map((p) => p.id), ['disc-qmark']);
});

test('degrades to /api/v1/services?protocol=L402&health=healthy&exclude_templates=true on non-2xx, invalid JSON, malformed shape, network error, timeout, and empty v2', async () => {
  const routerDb = freshRouterDb();
  const legacyPage = (url) => {
    const u = new URL(url);
    assert.equal(u.searchParams.get('protocol'), 'L402');
    assert.equal(u.searchParams.get('health'), 'healthy');
    assert.equal(u.searchParams.get('exclude_templates'), 'true');
    const page = u.searchParams.get('offset') === '0' ? fxCandidates.page0 : fxCandidates.page1;
    return jsonRes(page);
  };

  // Non-2xx statuses on /capabilities/:slug/routes skip /v2/discover and fall back directly to /api/v1/services
  for (const status of [400, 402, 404, 429, 503]) {
    const calls = [];
    const picks = await fetchCandidates(routerDb, {
      capability: 'llm-completion claude-fable',
      maxPriceUsd: 1.0,
      minSats: 333,
      btcUsd: 50000,
      fetchImpl: async (url) => {
        const u = String(url);
        calls.push(u);
        if (u.includes('/capabilities/')) return new Response('err', { status });
        if (u.includes('/api/v1/services')) return legacyPage(u);
        throw new Error(`unexpected URL on status ${status}: ${u}`);
      }
    });
    assert.ok(picks.length > 0, `fallback picks on status ${status}`);
    assert.ok(!calls.some((u) => u.includes('/api/v2/discover')), `must skip /v2/discover after ${status}`);
  }

  // Invalid JSON, schema mismatch (200 { services: [] }), and thrown network error all degrade cleanly
  for (const mode of ['invalid-json', 'schema-mismatch', 'network-error']) {
    const calls = [];
    const picks = await fetchCandidates(routerDb, {
      capability: 'llm-completion claude-fable',
      maxPriceUsd: 1.0,
      minSats: 333,
      btcUsd: 50000,
      fetchImpl: async (url) => {
        const u = String(url);
        calls.push(u);
        if (u.includes('/capabilities/')) {
          if (mode === 'invalid-json') return new Response('<html>not json</html>', { status: 200 });
          if (mode === 'schema-mismatch') return jsonRes({ services: [] });
          throw new Error('ECONNREFUSED');
        }
        if (u.includes('/api/v1/services')) return legacyPage(u);
        throw new Error(`unexpected URL on ${mode}: ${u}`);
      }
    });
    assert.ok(picks.length > 0, `fallback picks on ${mode}`);
    assert.ok(!calls.some((u) => u.includes('/api/v2/discover')), `must skip /v2/discover after ${mode}`);
  }

  // Timeout via v2TimeoutMs aborts stalled v2 fetch and degrades to /api/v1/services
  const timeoutCalls = [];
  const timeoutPicks = await fetchCandidates(routerDb, {
    capability: 'llm-completion claude-fable',
    maxPriceUsd: 1.0,
    minSats: 333,
    btcUsd: 50000,
    v2TimeoutMs: 40,
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      timeoutCalls.push(u);
      if (u.includes('/capabilities/')) {
        return new Promise((_resolve, reject) => {
          const signal = init.signal;
          assert.ok(signal, 'v2 fetch must pass AbortSignal');
          const keepAlive = setTimeout(() => {}, 5000);
          const onAbort = () => {
            clearTimeout(keepAlive);
            reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        });
      }
      if (u.includes('/api/v1/services')) return legacyPage(u);
      throw new Error(`unexpected URL on timeout: ${u}`);
    }
  });
  assert.ok(timeoutPicks.length > 0, 'fallback picks after v2 timeout');
  assert.ok(!timeoutCalls.some((u) => u.includes('/api/v2/discover')));

  // 200 empty on BOTH v2 endpoints (e.g. 'llm-completion claude-fable') degrades to /api/v1/services
  const emptyCalls = [];
  const emptyPicks = await fetchCandidates(routerDb, {
    capability: 'llm-completion claude-fable',
    maxPriceUsd: 1.0,
    minSats: 333,
    btcUsd: 50000,
    fetchImpl: async (url) => {
      const u = String(url);
      emptyCalls.push(u);
      if (u.includes('/capabilities/')) return jsonRes({ capability: 'llm-completion-claude-fable', routes: [], total: 0 });
      if (u.includes('/api/v2/discover')) return jsonRes({ candidates: [], total: 0, limit: 100 });
      if (u.includes('/api/v1/services')) return legacyPage(u);
      throw new Error(`unexpected URL: ${u}`);
    }
  });
  assert.equal(emptyCalls.length, 3);
  assert.ok(emptyCalls[0].includes('/capabilities/llm-completion-claude-fable/routes'));
  assert.ok(emptyCalls[1].includes('/api/v2/discover'));
  assert.ok(emptyCalls[2].includes('/api/v1/services'));
  assert.equal(emptyPicks[0].url, 'https://llm402.ai/v1/chat/completions/claude-fable-5%3Abatch');
});

test('loadConfig validates and normalizes ROUTER_INDEX_API_BASE', () => {
  const baseEnv = { ROUTER_STATE_KEY: 'ab'.repeat(32) };

  const def = loadConfig(baseEnv);
  assert.equal(def.indexApiBase, 'https://402index.io/api/v1');

  const trimmed = loadConfig({ ...baseEnv, ROUTER_INDEX_API_BASE: '  https://staging.402index.io/api/v1///  ' });
  assert.equal(trimmed.indexApiBase, 'https://staging.402index.io/api/v1');

  const bareOrigin = loadConfig({ ...baseEnv, ROUTER_INDEX_API_BASE: 'http://127.0.0.1:3402/' });
  assert.equal(bareOrigin.indexApiBase, 'http://127.0.0.1:3402');

  assert.throws(
    () => loadConfig({ ...baseEnv, ROUTER_INDEX_API_BASE: 'file:///etc/passwd' }),
    /ROUTER_INDEX_API_BASE/
  );
  assert.throws(
    () => loadConfig({ ...baseEnv, ROUTER_INDEX_API_BASE: 'ftp://example.com' }),
    /ROUTER_INDEX_API_BASE/
  );
  assert.throws(
    () => loadConfig({ ...baseEnv, ROUTER_INDEX_API_BASE: 'not a url' }),
    /ROUTER_INDEX_API_BASE/
  );
});

test('createDirectL402Route().supports() is rail-aware and l402space stays universal', () => {
  const [direct, gateway] = buildRoutes(['direct-l402', 'l402space']);
  const base = {
    id: 'c1',
    name: 'Test',
    url: 'https://test.example.com/api',
    priceSats: 500,
    latencyMs: 100,
    httpMethod: 'POST',
    score: 1,
    fallback: false,
    degradedRoutes: [],
    belowCatalogFloor: false
  };

  assert.equal(direct.supports({ ...base, rails: ['L402'], protocol: 'L402' }), true);
  assert.equal(direct.supports({ ...base, rails: ['l402', 'x402'], protocol: 'both' }), true);
  assert.equal(direct.supports({ ...base, protocol: 'L402' }), true);
  assert.equal(direct.supports({ ...base, protocol: 'both' }), true);
  assert.equal(direct.supports({ ...base }), true); // legacy/test compatibility

  assert.equal(direct.supports({ ...base, rails: ['x402'], protocol: 'x402' }), false);
  assert.equal(direct.supports({ ...base, rails: ['MPP'], protocol: 'MPP' }), false);
  assert.equal(direct.supports({ ...base, protocol: 'x402' }), false);
  assert.equal(direct.supports({ ...base, protocol: 'MPP' }), false);

  assert.equal(gateway.supports({ ...base, rails: ['x402'], protocol: 'x402' }), true);
  assert.equal(gateway.supports({ ...base, rails: ['MPP'], protocol: 'MPP' }), true);
});

test('invoke passes config.indexApiBase and derives protocols from configured routes', async (t) => {
  const savedBase = process.env.ROUTER_INDEX_API_BASE;
  t.after(() => {
    if (savedBase === undefined) delete process.env.ROUTER_INDEX_API_BASE;
    else process.env.ROUTER_INDEX_API_BASE = savedBase;
  });

  // Case 1: direct-l402 only -> x402 candidate from v2 is filtered out via protocols:['L402'], custom indexApiBase is used
  process.env.ROUTER_INDEX_API_BASE = 'https://custom-index.example.test/';
  const seenUrlsDirect = [];
  const rDirect = await startInvokeRouter({
    routeOrder: 'direct-l402',
    fetchImpl: async (url) => {
      const u = String(url);
      seenUrlsDirect.push(u);
      if (u.startsWith('https://custom-index.example.test/api/v1/capabilities/ai-llm/routes')) {
        return jsonRes({
          capability: 'ai-llm',
          total: 2,
          source: 'graph',
          degraded_reason: null,
          routes: [
            makeRoute({ id: 'x402-only', url: 'https://x402-only.example.com/chat', protocol: 'x402', rails: ['x402'], price_sats: null, price_usd: 0.25, lnget_compatible: null }),
            makeRoute({ id: 'l402-svc', url: 'https://l402-svc.example.com/chat', protocol: 'L402', rails: ['L402'], price_sats: 500, price_usd: null, lnget_compatible: true })
          ]
        });
      }
      if (u === 'https://l402-svc.example.com/chat') {
        return new Response(JSON.stringify(fxDirect.body), {
          status: 402,
          headers: { 'www-authenticate': fxDirect.wwwAuthenticate, 'content-type': 'application/json' }
        });
      }
      throw new Error(`direct-only test unexpected URL: ${u}`);
    }
  });
  t.after(rDirect.close);

  const resDirect = await callInvoke(rDirect.baseUrl, { capability: 'ai/llm', input: 'hi', max_price_usd: 1.0 });
  assert.equal(resDirect.result.resultType, 'input_required', JSON.stringify(resDirect).slice(0, 300));
  assert.ok(seenUrlsDirect[0].startsWith('https://custom-index.example.test/api/v1/capabilities/ai-llm/routes'));
  assert.ok(!seenUrlsDirect.includes('https://x402-only.example.com/chat'), 'x402 candidate filtered out when direct-l402 only');
  assert.ok(seenUrlsDirect.includes('https://l402-svc.example.com/chat'));

  // Case 2: direct-l402,l402space -> protocols unset so x402 candidate is discoverable, direct-l402 skips it, l402space quotes it
  const seenUrlsMixed = [];
  const rMixed = await startInvokeRouter({
    routeOrder: 'direct-l402,l402space',
    fetchImpl: async (url) => {
      const u = String(url);
      seenUrlsMixed.push(u);
      if (u.startsWith('https://custom-index.example.test/api/v1/capabilities/ai-llm/routes')) {
        return jsonRes({
          capability: 'ai-llm',
          total: 1,
          source: 'graph',
          degraded_reason: null,
          routes: [
            makeRoute({ id: 'x402-only', url: 'https://x402-only.example.com/chat', protocol: 'x402', rails: ['x402'], price_sats: null, price_usd: 0.25, lnget_compatible: null })
          ]
        });
      }
      if (u.startsWith('https://l402.space/l402/')) {
        return new Response(JSON.stringify(fx402.body), {
          status: 402,
          headers: { 'www-authenticate': fx402.wwwAuthenticate, 'content-type': 'application/json' }
        });
      }
      throw new Error(`mixed test unexpected URL: ${u}`);
    }
  });
  t.after(rMixed.close);

  const resMixed = await callInvoke(rMixed.baseUrl, { capability: 'ai/llm', input: 'hi', max_price_usd: 1.0 });
  assert.equal(resMixed.result.resultType, 'input_required', JSON.stringify(resMixed).slice(0, 300));
  assert.ok(!seenUrlsMixed.includes('https://x402-only.example.com/chat'), 'direct-l402.supports() skipped direct quote on x402 candidate');
  assert.ok(seenUrlsMixed.some((u) => u.startsWith('https://l402.space/l402/')), 'l402space quoted the x402 candidate');
});

test('v2 enforces lnget_compatible on protocol=both when protocols restricts to L402-only and logs v2 fallback warnings', async () => {
  const routerDb = freshRouterDb();

  // 1. protocol='both' with lnget_compatible: false dropped when protocols:['L402'] (unless delivery_verified)
  const bothPayload = {
    capability: 'ai-llm',
    total: 2,
    source: 'graph',
    degraded_reason: null,
    routes: [
      makeRoute({
        id: 'both-not-lnget',
        url: 'https://both-bad.example.com/llm',
        protocol: 'both',
        rails: ['L402', 'x402'],
        price_usd: null,
        price_sats: 500,
        lnget_compatible: false,
        delivery_verified: false
      }),
      makeRoute({
        id: 'both-ok-lnget',
        url: 'https://both-ok.example.com/llm',
        protocol: 'both',
        rails: ['L402', 'x402'],
        price_usd: null,
        price_sats: 500,
        lnget_compatible: true,
        delivery_verified: false
      })
    ]
  };

  const directOnlyPicks = await fetchCandidates(routerDb, {
    capability: 'ai/llm',
    maxPriceUsd: 1.0,
    minSats: 333,
    btcUsd: 50000,
    protocols: ['L402'],
    fetchImpl: async () => jsonRes(bothPayload)
  });
  assert.deepEqual(directOnlyPicks.map((p) => p.id), ['both-ok-lnget']);

  const mixedPicks = await fetchCandidates(routerDb, {
    capability: 'ai/llm',
    maxPriceUsd: 1.0,
    minSats: 333,
    btcUsd: 50000,
    fetchImpl: async () => jsonRes(bothPayload)
  });
  assert.deepEqual(mixedPicks.map((p) => p.id), ['both-not-lnget', 'both-ok-lnget']);

  // 2. fetchV2Json emits sanitized warning log on HTTP error before falling back to /services
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    await fetchCandidates(routerDb, {
      capability: 'ai/llm',
      maxPriceUsd: 1.0,
      minSats: 333,
      btcUsd: 50000,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('/capabilities/')) return new Response('rate limited', { status: 429 });
        return jsonRes({ services: [] });
      }
    });
  } finally {
    console.warn = origWarn;
  }
  assert.ok(
    warnings.some((w) => w.includes('[quote] v2 discovery /api/v1/capabilities/ai-llm/routes returned HTTP 429')),
    `expected sanitized HTTP 429 warning, got: ${JSON.stringify(warnings)}`
  );
});
