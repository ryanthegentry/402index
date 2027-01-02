import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createRouterApp } from '../dist/index.js';
import { loadConfig } from '../dist/config.js';
import { issueToken, issueVerificationKey } from '../dist/auth.js';
import { verifyReceiptProof } from '../dist/receipts.js';
import { createAdapterRegistry } from '../dist/settlement/index.js';
import { createZeroCogsSettlement } from '../dist/settlement/zero-cogs.js';
import { createVendorRegistry } from '../dist/vendors/registry.js';
import { sanitizeRefererHeader, sanitizeTitleHeader } from '../dist/routes/rest-v1.js';
import { openapiSpec } from '../../src/openapi.js';

const STATE_KEY = 'ef'.repeat(32);
const MESH_SECRET = 'test-ws5-mesh-secret-val';
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

function sortedKeys(obj) {
  return Object.keys(obj).sort();
}

function rawHttpRequest({ port, method = 'GET', path = '/', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      const hdrLines = [`${method} ${path} HTTP/1.1`, 'Connection: close'];
      const hasHost = Object.keys(headers).some((k) => k.toLowerCase() === 'host');
      if (!hasHost) hdrLines.push(`Host: 127.0.0.1:${port}`);
      for (const [k, v] of Object.entries(headers)) {
        hdrLines.push(`${k}: ${v}`);
      }
      if (body && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
        hdrLines.push(`Content-Length: ${Buffer.byteLength(body, 'utf8')}`);
      }
      socket.write(`${hdrLines.join('\r\n')}\r\n\r\n${body}`);
    });
    const chunks = [];
    socket.on('data', (c) => chunks.push(c));
    socket.on('error', reject);
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const idx = raw.indexOf('\r\n\r\n');
      const head = idx === -1 ? raw : raw.slice(0, idx);
      const bodyStr = idx === -1 ? '' : raw.slice(idx + 4);
      const lines = head.split('\r\n');
      const statusMatch = /^HTTP\/\d\.\d\s+(\d+)/.exec(lines[0] || '');
      const status = statusMatch ? Number(statusMatch[1]) : 0;
      const respHeaders = {};
      for (const line of lines.slice(1)) {
        const sep = line.indexOf(':');
        if (sep === -1) continue;
        respHeaders[line.slice(0, sep).trim().toLowerCase()] = line.slice(sep + 1).trim();
      }
      resolve({ status, headers: respHeaders, body: bodyStr });
    });
  });
}

function makeX402ChallengeHeader(amountMicros = 10_000) {
  const payload = {
    x402Version: 2,
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:8453',
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        amount: String(amountMicros),
        payTo: '0x1111111111111111111111111111111111111111',
        maxTimeoutSeconds: 60
      }
    ]
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

async function startTestRouter(t, { envOverrides = {}, overrides = {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ws5-rest-v1-'));
  const cfg = loadConfig({
    ROUTER_STATE_KEY: STATE_KEY,
    ROUTER_DATA_DIR: dataDir,
    ROUTER_AUTH_MODE: 'off',
    ROUTER_INTERNAL_SECRET: MESH_SECRET,
    ROUTER_RECEIPTS_ENABLED: 'true',
    SETTLEMENT_ADAPTER: 'mock',
    ...envOverrides
  });
  const router = createRouterApp(cfg, {
    resolveDns: PUBLIC_DNS,
    btcUsd: async () => 100_000,
    ...overrides
  });
  const server = await new Promise((resolve) => {
    const s = router.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await router.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { ...router, cfg, port, baseUrl };
}

function seedAccountAndKey(router, {
  accountId = 'acct_' + 'aa'.repeat(16),
  paidMicros = 5_000_000,
  frozenAtMs = null,
  stripeCustomerId = `cus_secret_${accountId}`,
  keyOpts = {}
} = {}) {
  const now = Date.now();
  router.routerDb
    .prepare(
      `INSERT INTO accounts (account_id, account_token_hash, stripe_customer_id, frozen_at_ms, created_at_ms, updated_at_ms)
       VALUES (?, NULL, ?, ?, ?, ?)`
    )
    .run(accountId, stripeCustomerId, frozenAtMs, now, now);
  if (paidMicros > 0) {
    router.billingLedger.creditAccount({
      accountId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: paidMicros,
      refId: `seed-${accountId}-${now}`,
      nowMs: now
    });
  }
  const { vkId, token } = issueVerificationKey(router.routerDb, accountId, {
    encryptionKeyHex: router.cfg.stateKeyHex,
    ...keyOpts
  });
  return { accountId, vkId, token };
}

describe('WS5-1 REST Gateway (/v1/*), 5 canonical routes, auth, caveats, idempotency, attribution', () => {
  test('enforces strict <vk>.<macaroon> auth even when ROUTER_AUTH_MODE=off, rejects 402r_*, cookies, frozen, killed, and rate-limits', async (t) => {
    let now = 1_750_000_000_000;
    const router = await startTestRouter(t, {
      envOverrides: { ROUTER_AUTH_MODE: 'off' },
      overrides: {
        nowMs: () => now,
        restV1RateLimit: { maxRequests: 3, windowMs: 60_000 }
      }
    });

    const active = seedAccountAndKey(router, { accountId: 'acct_' + '01'.repeat(16), email: 'a@example.com' });
    const frozen = seedAccountAndKey(router, {
      accountId: 'acct_' + '02'.repeat(16),
      email: 'f@example.com',
      frozenAtMs: now - 1000
    });
    const killed = seedAccountAndKey(router, { accountId: 'acct_' + '03'.repeat(16), email: 'k@example.com' });
    await router.spendCapStore.setKillSwitch({
      scope: `principal:${killed.accountId}`,
      active: true,
      reason: 'test-kill',
      actor: 'ops',
      nowMs: now
    });
    const legacyToken = issueToken(router.routerDb, active.accountId);

    // 1. Missing auth -> 401 + WWW-Authenticate: Bearer
    const noAuth = await fetch(`${router.baseUrl}/v1/account/balance`);
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.headers.get('cache-control'), 'no-store');
    assert.equal(noAuth.headers.get('www-authenticate'), 'Bearer');

    // 2. Legacy 402r_* token -> 401 + WWW-Authenticate: Bearer
    const legacyRes = await fetch(`${router.baseUrl}/v1/account/balance`, {
      headers: { Authorization: `Bearer ${legacyToken}` }
    });
    assert.equal(legacyRes.status, 401);
    assert.equal(legacyRes.headers.get('www-authenticate'), 'Bearer');

    // 3. Cookie only -> 401 + WWW-Authenticate: Bearer
    const cookieRes = await fetch(`${router.baseUrl}/v1/account/balance`, {
      headers: { Cookie: 'c402_session=some-session-cookie' }
    });
    assert.equal(cookieRes.status, 401);
    assert.equal(cookieRes.headers.get('www-authenticate'), 'Bearer');

    // Unauth rate limit triggered on 4th unauthenticated call from same IP (valid Bearer stays unblocked)
    const rlRes = await fetch(`${router.baseUrl}/v1/account/balance`);
    assert.equal(rlRes.status, 429);
    assert.equal(rlRes.headers.get('cache-control'), 'no-store');
    assert.ok(Number(rlRes.headers.get('retry-after')) >= 1);

    // Advance window so subsequent checks pass IP limiter
    now += 61_000;

    // 4. Frozen account -> 403 ACCOUNT_FROZEN
    const frozenRes = await fetch(`${router.baseUrl}/v1/account/balance`, {
      headers: { Authorization: `Bearer ${frozen.token}` }
    });
    assert.equal(frozenRes.status, 403);
    assert.equal((await frozenRes.json()).error, 'ACCOUNT_FROZEN');

    // 5. Killed account -> 403 ACCOUNT_KILLED
    const killedRes = await fetch(`${router.baseUrl}/v1/account/balance`, {
      headers: { Authorization: `Bearer ${killed.token}` }
    });
    assert.equal(killedRes.status, 403);
    assert.equal((await killedRes.json()).error, 'ACCOUNT_KILLED');

    // 6. Malformed JSON on /v1/invoke -> 400 JSON (not HTML)
    const badJson = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${active.token}`,
        'Content-Type': 'application/json'
      },
      body: '{"broken":'
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.headers.get('cache-control'), 'no-store');
    assert.match(badJson.headers.get('content-type') || '', /application\/json/);
    const badJsonBody = await badJson.json();
    assert.equal(badJsonBody.ok, false);
  });

  test('authenticated mesh proxy host-validation bridge allows private-IP secret hop while keeping unauthenticated Host: router.railway.internal 403', async (t) => {
    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_ALLOWED_HOSTS: 'router.402index.io',
        ROUTER_INTERNAL_SECRET: MESH_SECRET
      }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '04'.repeat(16), email: 'host@example.com' });

    // Direct unauthenticated /mcp with Host: router.railway.internal -> 403
    const badMcp = await rawHttpRequest({
      port: router.port,
      method: 'POST',
      path: '/mcp',
      headers: { Host: `router.railway.internal:${router.port}`, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(badMcp.status, 403);

    // Direct /v1/account/balance with wrong proxy secret -> 403
    const badSecret = await rawHttpRequest({
      port: router.port,
      method: 'GET',
      path: '/v1/account/balance',
      headers: {
        Host: `router.railway.internal:${router.port}`,
        'X-402-Internal-Proxy-Secret': 'wrong-secret',
        Authorization: `Bearer ${acct.token}`
      }
    });
    assert.equal(badSecret.status, 403);

    // Authenticated mesh hop with valid secret -> 200
    const goodMesh = await rawHttpRequest({
      port: router.port,
      method: 'GET',
      path: '/v1/account/balance',
      headers: {
        Host: `router.railway.internal:${router.port}`,
        'X-402-Internal-Proxy-Secret': MESH_SECRET,
        Authorization: `Bearer ${acct.token}`
      }
    });
    assert.equal(goodMesh.status, 200);
    const bal = JSON.parse(goodMesh.body);
    assert.equal(bal.ok, true);
    assert.equal(bal.account_id, acct.accountId);
    assert.equal(bal.stripe_customer_id, undefined);
    assert.equal(goodMesh.body.includes('cus_secret'), false);
    assert.equal(goodMesh.body.includes('root_secret'), false);
  });

  test('executes all 3 $0-COGS canonical routes under default ROUTER_ROUTE_ORDER with failover at $0 failed-hop cost and Ed25519 receipts', async (t) => {
    let gleifLookupCalls = 0;
    let hyperliquidMidsCalls = 0;
    let ofacCalls = 0;

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      // 1. company-filings: LEI lookup returns 502 -> fails over to gleif-lei-search!
      if (u.includes('api.gleif.org/api/v1/lei-records/5493006MHB84DD0ZWV18')) {
        gleifLookupCalls += 1;
        return new Response('Bad Gateway', { status: 502 });
      }
      if (u.includes('api.gleif.org/api/v1/lei-records?')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: '5493006MHB84DD0ZWV18',
                attributes: {
                  lei: '5493006MHB84DD0ZWV18',
                  entity: {
                    legalName: { name: 'APPLE INC.' },
                    status: 'ACTIVE',
                    jurisdiction: 'US-CA',
                    legalAddress: { country: 'US' }
                  },
                  registration: { status: 'ISSUED' }
                }
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      // SEC submissions (CIK)
      if (u.includes('data.sec.gov/submissions/CIK0000320193.json')) {
        return new Response(
          JSON.stringify({
            cik: '320193',
            name: 'Apple Inc.',
            stateOfIncorporation: 'CA',
            filings: {
              recent: {
                accessionNumber: ['0000320193-26-000010'],
                form: ['10-K'],
                filingDate: ['2026-11-01'],
                primaryDocument: ['aapl-20260928.htm'],
                primaryDocDescription: ['10-K Annual Report']
              }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      // 2. compliance-check: OFAC fails 502 in auto mode -> falls back to CISA KEV honestly reporting check_type='kev'
      if (u.includes('sanctionslistservice.ofac.treas.gov')) {
        ofacCalls += 1;
        return new Response('Bad Gateway', { status: 502 });
      }
      if (u.includes('cisa.gov')) {
        return new Response(
          JSON.stringify({
            catalogVersion: '2026.12',
            dateReleased: '2026-12-29',
            count: 1,
            vulnerabilities: [
              {
                cveID: 'CVE-2026-1234',
                vendorProject: 'Acme',
                product: 'Acme Gateway',
                vulnerabilityName: 'Acme RCE',
                dateAdded: '2026-12-01',
                shortDescription: 'Remote code execution',
                requiredAction: 'Patch',
                dueDate: '2026-12-21',
                knownRansomwareCampaignUse: 'Known',
                cwes: ['CWE-78']
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      // EU VIES VAT check
      if (u.includes('ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number')) {
        return new Response(
          JSON.stringify({
            valid: true,
            countryCode: 'DE',
            vatNumber: '123456789',
            name: 'ACME GMBH',
            address: 'Berlin',
            requestDate: '2026-12-30'
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      // 3. crypto-market: hyperliquid-mids fails 502 -> fails over to hyperliquid-perp-meta!
      if (u.includes('api.hyperliquid.xyz/info')) {
        const parsedBody = JSON.parse(String(init.body || '{}'));
        if (parsedBody.type === 'allMids') {
          hyperliquidMidsCalls += 1;
          return new Response('Bad Gateway', { status: 502 });
        }
        if (parsedBody.type === 'metaAndAssetCtxs') {
          return new Response(
            JSON.stringify([
              { universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 50 }] },
              [{ funding: '0.00012', openInterest: '12345.6', markPx: '95123.45', midPx: '95120.00' }]
            ]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
      }
      // Mempool fees
      if (u.includes('mempool.space/api/v1/fees/recommended')) {
        return new Response(
          JSON.stringify({ fastestFee: 15, halfHourFee: 12, hourFee: 9, economyFee: 6, minimumFee: 2 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    // Note: NO ROUTER_ROUTE_ORDER override — default 'direct-l402,l402space'!
    const router = await startTestRouter(t, { overrides: { fetchImpl: mockFetch } });
    const acct = seedAccountAndKey(router, {
      accountId: 'acct_' + '10'.repeat(16),
      email: 'zc@example.com',
      paidMicros: 5_000_000
    });
    const headers = {
      Authorization: `Bearer ${acct.token}`,
      'Content-Type': 'application/json'
    };

    // A. company-filings with LEI: gleif-lei-lookup 502 -> gleif-lei-search 200
    const beforeBal1 = router.billingLedger.getBalance(acct.accountId).paidMicros;
    const cfRes = await fetch(`${router.baseUrl}/v1/route/company-filings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ticker_or_lei: '5493006MHB84DD0ZWV18' })
    });
    assert.equal(cfRes.status, 200);
    const cfBody = await cfRes.json();
    assert.equal(cfBody.ok, true);
    assert.equal(cfBody.route, 'company-filings');
    assert.equal(gleifLookupCalls, 1);
    assert.equal(cfBody.data.provider_slug, 'gleif-lei-search');
    assert.equal(cfBody.data.entity.name, 'APPLE INC.');
    assert.equal(cfBody.data.entity.identifier_type, 'lei');
    assert.ok(cfBody.receipt?.receipt_seq >= 1);
    // Buyer charged ONLY for winning hop ($0.01 = 10_000 micros), $0 for failed hop!
    const afterBal1 = router.billingLedger.getBalance(acct.accountId).paidMicros;
    assert.equal(beforeBal1 - afterBal1, 10_000);
    // Verify Ed25519 receipt cryptographically
    const proofRes = await fetch(`${router.baseUrl}/v1/receipts/${cfBody.receipt.receipt_seq}/proof`, {
      headers: { Authorization: `Bearer ${acct.token}` }
    });
    assert.equal(proofRes.status, 200);
    const proof = await proofRes.json();
    assert.equal(verifyReceiptProof(proof).valid, true);

    // B. company-filings with CIK -> sec-edgar-submissions
    const cikRes = await fetch(`${router.baseUrl}/v1/route/company-filings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ticker_or_lei: '320193', filing_type: '10-K' })
    });
    assert.equal(cikRes.status, 200);
    const cikBody = await cikRes.json();
    assert.equal(cikBody.data.provider_slug, 'sec-edgar-submissions');
    assert.equal(cikBody.data.entity.identifier_type, 'cik');
    assert.equal(cikBody.data.filings.length, 1);
    assert.equal(cikBody.data.filings[0].form, '10-K');

    // C. compliance-check: invalid VAT when check_type='vat' -> 400
    const badVatRes = await fetch(`${router.baseUrl}/v1/route/compliance-check`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entity_name_or_vat: 'not-a-vat', check_type: 'vat' })
    });
    assert.equal(badVatRes.status, 400);

    // D. compliance-check: valid EU VAT -> eu-vies-vat-check
    const vatRes = await fetch(`${router.baseUrl}/v1/route/compliance-check`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entity_name_or_vat: 'DE123456789' })
    });
    assert.equal(vatRes.status, 200);
    const vatBody = await vatRes.json();
    assert.equal(vatBody.data.check_type, 'vat');
    assert.equal(vatBody.data.provider_slug, 'eu-vies-vat-check');
    assert.equal(vatBody.data.valid, true);

    // E. compliance-check auto mode isolates domains (NO cross-domain failover from OFAC 502 to CISA KEV)
    const autoCompRes = await fetch(`${router.baseUrl}/v1/route/compliance-check`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entity_name_or_vat: 'Acme', check_type: 'auto' })
    });
    assert.equal(autoCompRes.status, 502);
    assert.equal(ofacCalls, 1);

    // F. crypto-market price failover: hyperliquid-mids 502 -> hyperliquid-perp-meta
    const cmRes = await fetch(`${router.baseUrl}/v1/route/crypto-market`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ symbol: 'BTC', metric: 'price' })
    });
    assert.equal(cmRes.status, 200);
    const cmBody = await cmRes.json();
    assert.equal(hyperliquidMidsCalls, 1);
    assert.equal(cmBody.data.provider_slug, 'hyperliquid-perp-meta');
    assert.equal(cmBody.data.price_usd, 95123.45);
    assert.equal(cmBody.data.funding_rate, 0.00012);

    // G. crypto-market invalid address with metric='address' -> 400
    const badAddrRes = await fetch(`${router.baseUrl}/v1/route/crypto-market`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ symbol: 'not-an-address', metric: 'address' })
    });
    assert.equal(badAddrRes.status, 400);

    // H. unknown canonical route -> 404
    const unkRes = await fetch(`${router.baseUrl}/v1/route/does-not-exist`, {
      method: 'POST',
      headers,
      body: JSON.stringify({})
    });
    assert.equal(unkRes.status, 404);
  });

  test('executes paid canonical routes web-search and web-scrape with non-Locus ranking, 502 failover, $0 failed hop cost, and normalized payloads', async (t) => {
    const seenUrls = [];
    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      seenUrls.push({ url: u, method: init.method || 'GET', body: init.body });

      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              // Locus proxy listed first in directory — must be ranked AFTER non-Locus primaries!
              {
                id: 'svc-locus-search',
                name: 'Locus Search Proxy',
                url: 'https://exa.mpp.paywithlocus.com/search',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallbacks: []
              },
              {
                id: 'svc-exa',
                name: 'Exa Search',
                url: 'https://api.exa.ai/search',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallbacks: [
                  {
                    id: 'svc-parallel',
                    name: 'Parallel Search',
                    url: 'https://api.parallel.ai/search',
                    protocol: 'x402',
                    rails: ['x402'],
                    capabilities: ['web-search'],
                    supply_tier: 'tier1_curated',
                    health_status: 'healthy',
                    http_method: 'POST',
                    price_usd: 0.01,
                    hops: 1,
                    priority: 1
                  }
                ]
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (u.includes('/api/v1/capabilities/web-scraping/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-firecrawl',
                name: 'Firecrawl Scrape',
                url: 'https://api.firecrawl.dev/v1/scrape',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-scraping'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallbacks: [
                  {
                    id: 'svc-apify',
                    name: 'Apify Crawler',
                    url: 'https://api.apify.com/v2/acts/run',
                    protocol: 'x402',
                    rails: ['x402'],
                    capabilities: ['web-scraping'],
                    supply_tier: 'tier1_curated',
                    health_status: 'healthy',
                    http_method: 'POST',
                    price_usd: 0.01,
                    hops: 1,
                    priority: 1
                  }
                ]
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      const paidSig = init.headers?.['PAYMENT-SIGNATURE'] || init.headers?.['payment-signature'];

      // Exa: quotes 402, then fails 502 on paid redeem!
      if (u === 'https://api.exa.ai/search') {
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        return new Response('Exa upstream 502', { status: 502 });
      }
      // Parallel: quotes 402, delivers 200!
      if (u === 'https://api.parallel.ai/search') {
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        const sent = JSON.parse(String(init.body || '{}'));
        assert.equal(sent.objective, 'bitcoin lightning');
        assert.equal(sent.max_results, 5);
        return new Response(
          JSON.stringify({
            results: [
              { title: 'Lightning Spec', url: 'https://lightning.network', excerpts: ['BOLTs spec'], publish_date: '2026-01-01' }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      // Firecrawl: quotes 402, fails 502 -> fails over to Apify!
      if (u === 'https://api.firecrawl.dev/v1/scrape') {
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        return new Response('Firecrawl 502', { status: 502 });
      }
      if (u === 'https://api.apify.com/v2/acts/run') {
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        const sent = JSON.parse(String(init.body || '{}'));
        assert.equal(sent.actorId, 'apify/website-content-crawler');
        assert.equal(sent.input.startUrls[0].url, 'https://example.org/doc');
        return new Response(
          JSON.stringify([
            {
              url: 'https://example.org/doc',
              markdown: '# Hello Doc',
              metadata: { title: 'Example Doc', description: 'Desc' }
            }
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      return new Response('not found', { status: 404 });
    };

    const x402TestRegistry = createAdapterRegistry();
    x402TestRegistry.register(createZeroCogsSettlement());
    x402TestRegistry.register({
      name: 'test-x402',
      rails: ['x402'],
      networks: ['*'],
      minSats: 0,
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'x402',
      pay: async (req) => ({
        proof: 'test-x402-sig-proof',
        proofKind: 'txhash',
        txHash: '0x' + 'aa'.repeat(32),
        paidSats: 0,
        paidAmount: req.amount,
        feeSats: 0,
        durationMs: 1,
        preimage: ''
      }),
      payInvoice: async () => {
        throw new Error('unused');
      }
    });

    const router = await startTestRouter(t, {
      envOverrides: { ROUTER_ROUTE_ORDER: 'direct-x402,direct-l402,l402space' },
      overrides: { fetchImpl: mockFetch, registry: x402TestRegistry }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '20'.repeat(16), email: 'paid@example.com' });
    const headers = { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' };

    // 1. web-search: Exa tried ahead of Locus, fails 502 -> Parallel succeeds
    const balBeforeSearch = router.billingLedger.getBalance(acct.accountId).paidMicros;
    const wsRes = await fetch(`${router.baseUrl}/v1/route/web-search`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query: 'bitcoin lightning', num_results: 5 })
    });
    assert.equal(wsRes.status, 200);
    const wsBody = await wsRes.json();
    assert.equal(wsBody.ok, true);
    assert.equal(wsBody.provider.service_id, 'svc-parallel');
    assert.equal(wsBody.data.query, 'bitcoin lightning');
    assert.equal(wsBody.data.results.length, 1);
    assert.equal(wsBody.data.results[0].title, 'Lightning Spec');
    assert.equal(wsBody.data.results[0].snippet, 'BOLTs spec');
    assert.ok(wsBody.receipt?.receipt_seq >= 1);
    // Charged once (10_500 micros with 5% default spread), $0 for failed Exa hop!
    const balAfterSearch = router.billingLedger.getBalance(acct.accountId).paidMicros;
    assert.equal(balBeforeSearch - balAfterSearch, wsBody.billing.charged_micros);
    assert.equal(seenUrls.some((s) => s.url.includes('paywithlocus.com')), false, 'Locus must not be tried ahead of Exa');

    // 2. web-scrape: Firecrawl 502 -> Apify succeeds
    const scrapeRes = await fetch(`${router.baseUrl}/v1/route/web-scrape`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'https://example.org/doc', format: 'markdown' })
    });
    assert.equal(scrapeRes.status, 200);
    const scrapeBody = await scrapeRes.json();
    assert.equal(scrapeBody.ok, true);
    assert.equal(scrapeBody.provider.service_id, 'svc-apify');
    assert.equal(scrapeBody.data.markdown, '# Hello Doc');
    assert.equal(scrapeBody.data.metadata.title, 'Example Doc');
    assert.equal(scrapeBody.data.status, 200);
  });

  test('enforces macaroon allowed_capabilities and allowed_tiers caveats on primary AND fallback hops', async (t) => {
    let gleifFallbackCalls = 0;
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('efts.sec.gov/LATEST/search-index')) {
        return new Response('SEC EFTS 502', { status: 502 });
      }
      if (u.includes('api.gleif.org/api/v1/lei-records')) {
        gleifFallbackCalls += 1;
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, { overrides: { fetchImpl: mockFetch } });

    // Key 1: allowedCapabilities=['financial-filings'] only -> sec-edgar-fulltext-search fails 502,
    // MUST NOT fall back to gleif-lei-search (compliance-kyb)!
    const scopedCap = seedAccountAndKey(router, {
      accountId: 'acct_' + '30'.repeat(16),
      email: 'cap@example.com',
      keyOpts: { allowedCapabilities: ['financial-filings'] }
    });
    const res1 = await fetch(`${router.baseUrl}/v1/route/company-filings`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${scopedCap.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticker_or_lei: 'AAPL' })
    });
    // Must fail (502) rather than silently calling compliance-kyb fallback!
    assert.equal(res1.status, 502);
    assert.equal(gleifFallbackCalls, 0);

    // Key 2: allowedCapabilities=['web-search'] calling company-filings -> 403 CAPABILITY_DENIED
    const wrongCap = seedAccountAndKey(router, {
      accountId: 'acct_' + '31'.repeat(16),
      email: 'wrongcap@example.com',
      keyOpts: { allowedCapabilities: ['web-search'] }
    });
    const res2 = await fetch(`${router.baseUrl}/v1/route/company-filings`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${wrongCap.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticker_or_lei: '320193' })
    });
    assert.equal(res2.status, 403);

    // Key 3: allowedTiers=['tier2_auto'] calling $0-COGS route (tier1_curated) -> 403 TIER_DENIED
    const wrongTier = seedAccountAndKey(router, {
      accountId: 'acct_' + '32'.repeat(16),
      email: 'wrongtier@example.com',
      keyOpts: { allowedTiers: ['tier2_auto'] }
    });
    const res3 = await fetch(`${router.baseUrl}/v1/route/crypto-market`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${wrongTier.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'BTC', metric: 'price' })
    });
    assert.equal(res3.status, 403);
  });

  test('POST /v1/invoke single-round-trip without mandate, Idempotency-Key replay, 409 conflict, and release on $0-charged failure', async (t) => {
    let mempoolCalls = 0;
    let shouldFailMempool = false;
    const mockFetch = async (url) => {
      if (String(url).includes('mempool.space/api/v1/fees/recommended')) {
        mempoolCalls += 1;
        if (shouldFailMempool) {
          return new Response('Upstream down', { status: 502 });
        }
        return new Response(
          JSON.stringify({ fastestFee: 20, halfHourFee: 15, hourFee: 10, economyFee: 5, minimumFee: 1 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, { overrides: { fetchImpl: mockFetch } });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '40'.repeat(16), email: 'idem@example.com' });
    const headers = {
      Authorization: `Bearer ${acct.token}`,
      'Content-Type': 'application/json'
    };

    // 1. Failure with Idempotency-Key releases key so retry succeeds
    shouldFailMempool = true;
    const failRes = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': 'key-retry-after-fail' },
      body: JSON.stringify({ capability: 'mempool-fees', params: {} })
    });
    assert.equal(failRes.status, 502);
    const inFlightRows = router.routerDb
      .prepare('SELECT * FROM rest_idempotency_keys WHERE idempotency_key = ?')
      .all('key-retry-after-fail');
    assert.equal(inFlightRows.length, 0, 'Failed $0-charged call must release idempotency key');

    // 2. Retry with same Idempotency-Key now succeeds in single round-trip (no inputRequired, no mandate!)
    // Clear degraded cooldown from step 1's 502 so step 2 exercises idempotency-key reuse after recovery
    router.routerDb.prepare('DELETE FROM degraded_candidates').run();
    shouldFailMempool = false;
    const balBefore = router.billingLedger.getBalance(acct.accountId).paidMicros;
    const ok1 = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': 'key-retry-after-fail' },
      body: JSON.stringify({ capability: 'mempool-fees', params: {} })
    });
    assert.equal(ok1.status, 200);
    const body1 = await ok1.json();
    assert.equal(body1.ok, true);
    assert.equal(body1.data.fastestFee, 20);
    const balAfter1 = router.billingLedger.getBalance(acct.accountId).paidMicros;
    assert.equal(balBefore - balAfter1, 5_000);

    // 3. Replay with identical key + body -> Idempotency-Replayed: true, charged once, upstream NOT called again
    const callsBeforeReplay = mempoolCalls;
    const ok2 = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': 'key-retry-after-fail' },
      body: JSON.stringify({ capability: 'mempool-fees', params: {} })
    });
    assert.equal(ok2.status, 200);
    assert.equal(ok2.headers.get('idempotency-replayed'), 'true');
    const body2 = await ok2.json();
    assert.deepEqual(body2, body1);
    assert.equal(mempoolCalls, callsBeforeReplay);
    assert.equal(router.billingLedger.getBalance(acct.accountId).paidMicros, balAfter1);

    // Verify stored directly in SQLite rest_idempotency_keys
    const stored = router.routerDb
      .prepare('SELECT status, status_code FROM rest_idempotency_keys WHERE account_id = ? AND idempotency_key = ?')
      .get(acct.accountId, 'key-retry-after-fail');
    assert.equal(stored.status, 'completed');
    assert.equal(stored.status_code, 200);

    // 4. Same Idempotency-Key with DIFFERENT payload -> 409 IDEMPOTENCY_CONFLICT
    const conflict = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': 'key-retry-after-fail' },
      body: JSON.stringify({ capability: 'mempool-fees', params: {}, max_price_usd: 0.99 })
    });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error, 'IDEMPOTENCY_CONFLICT');
  });

  test('GET /v1/discover merges canonical + zero-cogs + upstream with caveat filtering and graceful degradation; POST /v1/quote creates zero reservations', async (t) => {
    let upstreamFail = false;
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/v2/discover')) {
        if (upstreamFail) return new Response('upstream error', { status: 503 });
        return new Response(
          JSON.stringify({
            candidates: [
              {
                id: 'svc-up-1',
                name: 'Upstream Web Search',
                url: 'https://search.example.com/v1',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.01
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, { overrides: { fetchImpl: mockFetch } });
    const fullAcct = seedAccountAndKey(router, { accountId: 'acct_' + '50'.repeat(16), email: 'disc@example.com' });
    const scopedAcct = seedAccountAndKey(router, {
      accountId: 'acct_' + '51'.repeat(16),
      email: 'disc2@example.com',
      keyOpts: { allowedCapabilities: ['onchain-data'] }
    });

    // Reject unknown query param -> 400
    const badQ = await fetch(`${router.baseUrl}/v1/discover?bogus=1`, {
      headers: { Authorization: `Bearer ${fullAcct.token}` }
    });
    assert.equal(badQ.status, 400);

    // Merged discovery (canonical + zero-cogs + upstream)
    const d1 = await fetch(`${router.baseUrl}/v1/discover?limit=100`, {
      headers: { Authorization: `Bearer ${fullAcct.token}` }
    });
    assert.equal(d1.status, 200);
    const d1Body = await d1.json();
    assert.equal(d1Body.ok, true);
    assert.equal(d1Body.degraded, false);
    assert.equal(d1Body.canonical_routes.length, 6);
    assert.ok(d1Body.services.some((s) => s.id === 'svc-up-1'));
    assert.ok(d1Body.services.some((s) => s.id === 'mempool-fees'));

    // Caveat filtering on /v1/discover
    const dScoped = await fetch(`${router.baseUrl}/v1/discover?limit=100`, {
      headers: { Authorization: `Bearer ${scopedAcct.token}` }
    });
    assert.equal(dScoped.status, 200);
    const dScopedBody = await dScoped.json();
    assert.equal(dScopedBody.services.some((s) => s.id === 'svc-up-1'), false);
    assert.ok(dScopedBody.services.every((s) => s.capabilities.includes('onchain-data')));

    // Graceful fallback when upstream index API fails
    upstreamFail = true;
    const dFallback = await fetch(`${router.baseUrl}/v1/discover?capability=onchain-data`, {
      headers: { Authorization: `Bearer ${fullAcct.token}` }
    });
    assert.equal(dFallback.status, 200);
    const dFallbackBody = await dFallback.json();
    assert.equal(dFallbackBody.degraded, true);
    assert.ok(dFallbackBody.services.some((s) => s.id === 'mempool-fees'));

    // POST /v1/quote: firm quote with ZERO billing_reservations, ZERO spend_reservations, ZERO spend_ledger
    const qRes = await fetch(`${router.baseUrl}/v1/quote`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fullAcct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'crypto-market', params: { symbol: 'BTC', metric: 'price' } })
    });
    assert.equal(qRes.status, 200);
    const qBody = await qRes.json();
    assert.equal(qBody.ok, true);
    assert.equal(qBody.service_id, 'hyperliquid-mids');
    assert.equal(qBody.quoted_micros, 5_000);

    assert.equal(router.routerDb.prepare('SELECT COUNT(*) AS c FROM billing_reservations').get().c, 0);
    assert.equal(router.routerDb.prepare('SELECT COUNT(*) AS c FROM spend_reservations').get().c, 0);
    assert.equal(router.routerDb.prepare('SELECT COUNT(*) AS c FROM spend_ledger').get().c, 0);
  });

  test('POST /v1/quote aligns canonical dispatch, raw input handling, and max_price_usd capping with POST /v1/invoke', async (t) => {
    let sentUpstreamBody = null;
    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (
        u.includes('/api/v1/capabilities/web-search/routes') ||
        u.includes('/api/v2/discover') ||
        u.includes('/api/v1/services')
      ) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-raw-search',
                name: 'Raw Search Wrapper',
                url: 'https://api.rawsearch.example/query',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallbacks: []
              }
            ],
            candidates: [
              {
                id: 'svc-raw-search',
                name: 'Raw Search Wrapper',
                url: 'https://api.rawsearch.example/query',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01
              }
            ],
            services: [
              {
                id: 'svc-raw-search',
                name: 'Raw Search Wrapper',
                url: 'https://api.rawsearch.example/query',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u === 'https://api.rawsearch.example/query') {
        sentUpstreamBody = init.body ? JSON.parse(String(init.body)) : null;
        return new Response('', {
          status: 402,
          headers: { 'payment-required': makeX402ChallengeHeader(10_000) }
        });
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      envOverrides: { ROUTER_ROUTE_ORDER: 'direct-x402,direct-l402,l402space' },
      overrides: { fetchImpl: mockFetch }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '55'.repeat(16), email: 'quote@example.com' });
    const headers = { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' };

    // 1. web-search with raw input falls through to non-canonical quoting (forwarding input)
    const wsInputRes = await fetch(`${router.baseUrl}/v1/quote`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ capability: 'web-search', input: 'bitcoin lightning news', max_price_usd: 0.05 })
    });
    assert.equal(wsInputRes.status, 200);
    const wsInputBody = await wsInputRes.json();
    assert.equal(wsInputBody.ok, true);
    assert.equal(wsInputBody.service_id, 'svc-raw-search');
    assert.equal(sentUpstreamBody?.messages?.[0]?.content, 'bitcoin lightning news');

    // 2. Strictly structured canonical slug (company-filings) with raw input returns 400 VALIDATION_ERROR
    const cfInputRes = await fetch(`${router.baseUrl}/v1/quote`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ capability: 'company-filings', input: 'AAPL 10-K' })
    });
    assert.equal(cfInputRes.status, 400);
    const cfInputBody = await cfInputRes.json();
    assert.equal(cfInputBody.ok, false);
    assert.equal(cfInputBody.error, 'VALIDATION_ERROR');

    // 3. Tighter params.max_price_usd is NOT overwritten by looser top-level max_price_usd (Math.min)
    // hyperliquid-mids costs $0.005 (5_000 micros). Tighter param cap 0.001 MUST reject even when body.max_price_usd is 1.0!
    const tighterParamRes = await fetch(`${router.baseUrl}/v1/quote`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        capability: 'crypto-market',
        params: { symbol: 'BTC', metric: 'price', max_price_usd: 0.001 },
        max_price_usd: 1.0
      })
    });
    assert.equal(tighterParamRes.status, 502);
    const tighterParamBody = await tighterParamRes.json();
    assert.equal(tighterParamBody.ok, false);
    assert.match(tighterParamBody.detail, /exceeds max_price_usd|0\.001/i);

    // 4. Tighter top-level max_price_usd caps looser params.max_price_usd
    const tighterTopRes = await fetch(`${router.baseUrl}/v1/quote`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        capability: 'crypto-market',
        params: { symbol: 'BTC', metric: 'price', max_price_usd: 1.0 },
        max_price_usd: 0.001
      })
    });
    assert.equal(tighterTopRes.status, 502);
    const tighterTopBody = await tighterTopRes.json();
    assert.equal(tighterTopBody.ok, false);
    assert.match(tighterTopBody.detail, /exceeds max_price_usd|0\.001/i);

    // 5. Omitting params preserves top-level max_price_usd (both non-canonical wrapper & web-search fallthrough)
    const noParamsWrapperRes = await fetch(`${router.baseUrl}/v1/quote`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        capability: 'mempool-fees',
        max_price_usd: 0.001
      })
    });
    const noParamsWrapperBody = await noParamsWrapperRes.json();
    assert.equal(noParamsWrapperRes.status, 502);
    assert.equal(noParamsWrapperBody.ok, false);
    assert.match(noParamsWrapperBody.detail, /exceeds max_price_usd|0\.001/i);

    const noParamsRes = await fetch(`${router.baseUrl}/v1/quote`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        capability: 'web-search',
        max_price_usd: 0.001
      })
    });
    const noParamsBody = await noParamsRes.json();
    assert.equal(noParamsRes.status, 503, `unexpected status ${noParamsRes.status}: ${JSON.stringify(noParamsBody)}`);
    assert.equal(noParamsBody.ok, false);
    assert.equal(noParamsBody.error, 'NO_CANDIDATES');
    assert.match(noParamsBody.detail, /0\.001/);
  });

  test('enforces strict tenant isolation on GET /v1/receipts/:seq/proof (no cross-tenant IDOR)', async (t) => {
    const mockFetch = async (url) => {
      if (String(url).includes('mempool.space/api/v1/fees/recommended')) {
        return new Response(JSON.stringify({ fastestFee: 10, halfHourFee: 8, hourFee: 6, economyFee: 4, minimumFee: 2 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, { overrides: { fetchImpl: mockFetch } });
    const tenantA = seedAccountAndKey(router, { accountId: 'acct_' + '60'.repeat(16), email: 'ta@example.com' });
    const tenantB = seedAccountAndKey(router, { accountId: 'acct_' + '61'.repeat(16), email: 'tb@example.com' });

    const inv = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tenantA.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'mempool-fees', params: {} })
    });
    assert.equal(inv.status, 200);
    const seq = (await inv.json()).receipt.receipt_seq;
    assert.ok(seq >= 1);

    // Tenant A can read its own receipt
    const ownProof = await fetch(`${router.baseUrl}/v1/receipts/${seq}/proof`, {
      headers: { Authorization: `Bearer ${tenantA.token}` }
    });
    assert.equal(ownProof.status, 200);
    assert.equal((await ownProof.json()).seq, seq);

    // Tenant B MUST receive 404 (no IDOR!)
    const otherProof = await fetch(`${router.baseUrl}/v1/receipts/${seq}/proof`, {
      headers: { Authorization: `Bearer ${tenantB.token}` }
    });
    assert.equal(otherProof.status, 404);

    // Invalid seq -> 400
    const badSeq = await fetch(`${router.baseUrl}/v1/receipts/abc/proof`, {
      headers: { Authorization: `Bearer ${tenantA.token}` }
    });
    assert.equal(badSeq.status, 400);
  });

  test('enforces mixed v1 + v2 tenant ownership on GET /v1/receipts/:seq/proof and never leaks raw buyer_vk_id in v2 proofs', async (t) => {
    const { createPrivateKey, sign } = await import('node:crypto');
    const { canonicalJson, hashLeaf } = await import('../dist/receipts.js');
    const { generateKeyPairSync } = await import('node:crypto');
    const { privateKey } = generateKeyPairSync('ed25519');
    const signingKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_RECEIPTS_ENABLED: 'true',
        ROUTER_RECEIPT_SIGNING_KEY: signingKeyPem
      }
    });
    const tenantA = seedAccountAndKey(router, { accountId: 'acct_' + '62'.repeat(16), email: 'ta-v1v2@example.com' });
    const tenantB = seedAccountAndKey(router, { accountId: 'acct_' + '63'.repeat(16), email: 'tb-v1v2@example.com' });

    // Seed legacy v1 receipt (seq=1) owned by tenantA.vkId with raw buyer_vk_id in payload_json
    const v1Payload = {
      buyer_vk_id: tenantA.vkId,
      charged_usd: 0.01,
      delivered: true,
      latency_ms: 40,
      ledger_id: 501,
      loss_sats: 0,
      rail: 'l402',
      refund_reason: null,
      resolved_at: '2026-12-01 00:00:00',
      service_id: 'svc-rest-v1-legacy',
      tool_schema_hash: 'aa'.repeat(32),
      upstream: 'https://v1.example.com/rest',
      upstream_payment_proof: 'bb'.repeat(32)
    };
    const v1Json = canonicalJson(v1Payload);
    const v1Leaf = hashLeaf(v1Json).toString('hex');
    const v1Sth = canonicalJson({
      public_key_id: router.receiptStore.publicKeyId,
      tree_root: v1Leaf,
      tree_size: 1
    });
    const v1Sig = sign(null, Buffer.from(v1Sth, 'utf8'), createPrivateKey(signingKeyPem)).toString('base64');
    router.routerDb.prepare('INSERT INTO merkle_nodes (level, node_index, hash) VALUES (0, 0, ?)').run(v1Leaf);
    router.routerDb.prepare(`
      INSERT INTO merkle_receipts
        (seq, ledger_id, buyer_vk_id, service_id, leaf_hash, tree_root, signature, public_key_id, payload_json, created_at)
      VALUES (1, 501, ?, 'svc-rest-v1-legacy', ?, ?, ?, ?, ?, '2026-12-01 00:00:00')
    `).run(tenantA.vkId, v1Leaf, v1Leaf, v1Sig, router.receiptStore.publicKeyId, v1Json);

    // Append keyed v2 receipt (seq=2) for tenantA and non-keyed v2 receipt (seq=3)
    const v2Keyed = router.receiptStore.append({
      buyer_vk_id: tenantA.vkId,
      charged_usd: 0.02,
      delivered: true,
      latency_ms: 45,
      ledger_id: 502,
      loss_sats: 0,
      rail: 'x402',
      refund_reason: null,
      resolved_at: '2026-12-30 00:00:00',
      service_id: 'svc-rest-v2-keyed',
      tool_schema_hash: 'cc'.repeat(32),
      upstream: 'https://v2.example.com/rest',
      upstream_payment_proof: 'dd'.repeat(32)
    });
    const v2Null = router.receiptStore.append({
      buyer_vk_id: null,
      charged_usd: 0.03,
      delivered: true,
      latency_ms: 50,
      ledger_id: 503,
      loss_sats: 0,
      rail: 'l402',
      refund_reason: null,
      resolved_at: '2026-12-30 00:01:00',
      service_id: 'svc-rest-v2-null',
      tool_schema_hash: 'ee'.repeat(32),
      upstream: 'https://v2.example.com/rest-null',
      upstream_payment_proof: 'ff'.repeat(32)
    });

    // Owner succeeds for both v1 and v2
    const v1Res = await fetch(`${router.baseUrl}/v1/receipts/1/proof`, {
      headers: { Authorization: `Bearer ${tenantA.token}` }
    });
    assert.equal(v1Res.status, 200);
    const v1Body = await v1Res.json();
    assert.equal(v1Body.verification.spec, '402index-merkle-receipt-v1');
    assert.equal(verifyReceiptProof(v1Body).valid, true);

    const v2Res = await fetch(`${router.baseUrl}/v1/receipts/${v2Keyed.receipt_seq}/proof`, {
      headers: { Authorization: `Bearer ${tenantA.token}` }
    });
    assert.equal(v2Res.status, 200);
    const v2Body = await v2Res.json();
    assert.equal(v2Body.verification.spec, '402index-merkle-receipt-v2');
    assert.equal(verifyReceiptProof(v2Body).valid, true);
    assert.equal(JSON.stringify(v2Body).includes(tenantA.vkId), false, 'v2 REST proof must never leak raw buyer_vk_id');

    // Foreign tenant gets 404 on both v1 and v2; non-keyed v2 gets identical 404 even for tenantA
    for (const [token, targetSeq] of [
      [tenantB.token, 1],
      [tenantB.token, v2Keyed.receipt_seq],
      [tenantA.token, v2Null.receipt_seq]
    ]) {
      const denied = await fetch(`${router.baseUrl}/v1/receipts/${targetSeq}/proof`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      assert.equal(denied.status, 404);
      assert.deepEqual(await denied.json(), { ok: false, error: 'Receipt not found' });
    }
  });

  test('captures sanitized attribution post-auth only in app_attribution + spend_ledger, emits on /internal/outcomes, and excludes from Ed25519 receipt payload', async (t) => {
    const mockFetch = async (url) => {
      if (String(url).includes('mempool.space/api/v1/fees/recommended')) {
        return new Response(JSON.stringify({ fastestFee: 11, halfHourFee: 9, hourFee: 7, economyFee: 5, minimumFee: 1 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, { overrides: { fetchImpl: mockFetch } });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '70'.repeat(16), email: 'attr@example.com' });

    // 1. Unauthenticated 401 call with attribution headers MUST write zero rows
    const unauth = await fetch(`${router.baseUrl}/v1/account/balance`, {
      headers: {
        'X-402-Referer': 'https://unauth.example/app',
        'X-402-Title': 'Unauth App'
      }
    });
    assert.equal(unauth.status, 401);
    assert.equal(router.routerDb.prepare('SELECT COUNT(*) AS c FROM app_attribution').get().c, 0);

    // Verify helper strips control chars, CR/LF, <, >, userinfo, query/fragment, and enforces <= 256 cap
    assert.equal(sanitizeTitleHeader('  <script>My App</script>\r\n\t\x07  '), 'scriptMy App/script');
    assert.equal(sanitizeRefererHeader('https://user:pass@evil.example/path'), null);
    assert.equal(sanitizeRefererHeader('javascript:alert(1)'), null);
    assert.equal(sanitizeRefererHeader(`https://a.example/${'p'.repeat(300)}?k=v#h`).length, 256);

    // 2. Authenticated call with query/fragment on referer and unsafe chars on title
    const inv1 = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${acct.token}`,
        'Content-Type': 'application/json',
        'X-402-Referer': 'https://App.Example.com/agents/run?token=secret#frag',
        'X-402-Title': '  <script>My App</script>\t  '
      },
      body: JSON.stringify({ capability: 'mempool-fees', params: {} })
    });
    assert.equal(inv1.status, 200);
    const inv1Body = await inv1.json();

    const attrRow = router.routerDb.prepare('SELECT * FROM app_attribution').get();
    assert.equal(attrRow.account_id, acct.accountId);
    assert.equal(attrRow.vk_id, acct.vkId);
    assert.equal(attrRow.surface, 'rest');
    assert.equal(attrRow.referer_origin_path, 'https://app.example.com/agents/run');
    assert.equal(attrRow.app_title, 'scriptMy App/script');
    assert.equal(attrRow.request_count, 1);
    assert.equal(attrRow.delivered_count, 1);
    assert.equal(attrRow.charged_micros, 5_000);

    // Verify spend_ledger row carries sanitized app_referer & app_title
    const ledgerRow = router.routerDb.prepare('SELECT app_referer, app_title FROM spend_ledger ORDER BY id DESC LIMIT 1').get();
    assert.equal(ledgerRow.app_referer, 'https://app.example.com/agents/run');
    assert.equal(ledgerRow.app_title, 'scriptMy App/script');

    // Verify /internal/outcomes emits app_referer & app_title
    const outRes = await fetch(`${router.baseUrl}/internal/outcomes?since_seq=0`, {
      headers: { Authorization: `Bearer ${MESH_SECRET}` }
    });
    assert.equal(outRes.status, 200);
    const outBody = await outRes.json();
    assert.equal(outBody.outcomes[0].app_referer, 'https://app.example.com/agents/run');
    assert.equal(outBody.outcomes[0].app_title, 'scriptMy App/script');

    // Verify BilateralReceiptPayload does NOT include attribution fields
    const proof = router.receiptStore.getProof(inv1Body.receipt.receipt_seq);
    assert.equal('app_referer' in proof.payload, false);
    assert.equal('app_title' in proof.payload, false);
    assert.equal(verifyReceiptProof(proof).valid, true);

    // 3. Malformed referer (javascript:, userinfo) silently ignored without failing request
    const inv2 = await fetch(`${router.baseUrl}/v1/account/balance`, {
      headers: {
        Authorization: `Bearer ${acct.token}`,
        'X-402-Referer': 'https://user:pass@evil.example/path',
        'X-402-Title': 'A'.repeat(300)
      }
    });
    assert.equal(inv2.status, 200);
    const attrRow2 = router.routerDb
      .prepare("SELECT * FROM app_attribution WHERE route = '/v1/account/balance'")
      .get();
    assert.equal(attrRow2.referer_origin_path, '');
    assert.equal(attrRow2.app_title.length, 256);

    // Verify OpenAPI 3.1 schema parity directly from router test suite too
    const balSchema = openapiSpec.paths['/v1/account/balance']?.get?.responses?.['200']?.content?.['application/json']?.schema;
    assert.ok(balSchema, 'OpenAPI spec must declare GET /v1/account/balance');
    const balBody = await inv2.json();
    assert.deepEqual(sortedKeys(balBody), sortedKeys(balSchema.properties));
  });

  test('GET /v1/discover parity: word-boundary "X API" ranking, localIds/wrapper_slug dedup, and degraded/unknown health filtering', async (t) => {
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/v2/discover')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                id: 'svc-forex-api',
                name: 'Forex API',
                provider: 'FX Data',
                description: 'Real-time FX quotes via Forex API',
                url: 'https://forex.example/rates',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['finance-pricing'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.01
              },
              {
                id: 'svc-index-api',
                name: 'Index API',
                provider: 'Index Provider',
                description: 'Market index snapshots via Index API',
                url: 'https://index.example/feed',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['finance-pricing'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.01
              },
              {
                id: 'svc-degraded-x',
                name: 'Degraded X API',
                provider: 'X API',
                description: 'Degraded X API endpoint',
                url: 'https://degraded.example/x',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['social-news'],
                supply_tier: 'tier1_curated',
                health_status: 'degraded',
                price_usd: 0.01
              },
              {
                id: 'svc-unknown-x',
                name: 'Unknown X API',
                provider: 'X API',
                description: 'Unknown health X API endpoint',
                url: 'https://unknown.example/x',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['social-news'],
                supply_tier: 'tier1_curated',
                health_status: 'unknown',
                price_usd: 0.01
              },
              {
                id: 'svc-missing-health-x',
                name: 'Missing Health X API',
                provider: 'X API',
                description: 'Missing health_status X API endpoint',
                url: 'https://missing.example/x',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['social-news'],
                supply_tier: 'tier1_curated',
                price_usd: 0.01
              },
              {
                id: 'svc-dir-wayback',
                wrapper_slug: 'wayback-cdx',
                name: 'Wayback Machine CDX API Mirror',
                provider: 'Internet Archive',
                description: 'Directory mirror of Wayback Machine CDX API',
                url: 'https://web.archive.org/cdx',
                protocol: 'reseller',
                rails: ['reseller'],
                capabilities: ['web-monitoring'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.01
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      envOverrides: {
        VENDOR_KEY_X_READ: 'test-x-read-token'
      },
      overrides: { fetchImpl: mockFetch }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '75'.repeat(16) });

    const res = await fetch(`${router.baseUrl}/v1/discover?q=${encodeURIComponent('X API')}&limit=20`, {
      headers: { Authorization: `Bearer ${acct.token}` }
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    const ids = body.services.map((s) => s.id);
    assert.deepEqual(
      ids.slice(0, 3),
      ['x-search-recent', 'x-post-lookup', 'x-user-lookup'],
      `REST /v1/discover must rank X wrappers ahead of Forex/Index API, got: ${JSON.stringify(ids)}`
    );
    assert.equal(ids.includes('wayback-cdx'), false, 'wayback-cdx must be excluded');
    assert.equal(ids.includes('svc-dir-wayback'), false, 'wrapper_slug duplicate of rejected local wrapper must be excluded');
    assert.equal(ids.includes('svc-degraded-x'), false, 'degraded row must be excluded');
    assert.equal(ids.includes('svc-unknown-x'), false, 'unknown health row must be excluded');
    assert.equal(ids.includes('svc-missing-health-x'), false, 'missing health_status row must be excluded');
    assert.equal(
      body.canonical_routes.some((cr) => cr.slug === 'web-scrape'),
      false,
      'web-scrape must be excluded from canonical_routes'
    );
    assert.ok(ids.includes('svc-forex-api'), 'healthy semantic upstream rows remain after strong matches');
    assert.ok(ids.includes('svc-index-api'), 'healthy semantic upstream rows remain after strong matches');
  });

  test('REST POST /v1/invoke and POST /v1/quote return 503 CANDIDATE_DEGRADED for exact and wildcard degraded_candidates rows', async (t) => {
    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register({
      slug: 'rest-degraded-local',
      name: 'REST Degraded Local',
      provider: 'Local',
      description: 'Degraded test wrapper',
      capability: 'data-api',
      upstreamBaseUrl: 'https://rest.degraded.example',
      httpMethod: 'GET',
      paramsSchema: z.object({ q: z.string().min(1) }),
      inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      priceUsd: 0.005,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { requestsPerSecond: 10, burst: 10 },
      buildRequest: ({ q }) => ({ url: `https://rest.degraded.example/q?q=${encodeURIComponent(q)}` }),
      parseResponse: (_m, txt) => JSON.parse(txt)
    });
    const router = await startTestRouter(t, {
      overrides: {
        vendorRegistry,
        fetchImpl: async () => new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
    });

    const acct = seedAccountAndKey(router, { accountId: 'acct_' + 'e1'.repeat(16) });
    const futureExp = '2099-01-01 00:00:00';

    // Exact route 'saas-reseller' degraded
    router.routerDb
      .prepare('INSERT INTO degraded_candidates (service_id, route, reason, expires_at) VALUES (?, ?, ?, ?)')
      .run('rest-degraded-local', 'saas-reseller', 'upstream 502', futureExp);

    for (const endpoint of ['/v1/invoke', '/v1/quote']) {
      const res = await fetch(`${router.baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ capability: 'rest-degraded-local', params: { q: 'hi' }, max_price_usd: 0.1 })
      });
      assert.equal(res.status, 503, `${endpoint} should return 503 for exact degraded route`);
      const body = await res.json();
      assert.equal(body.error, 'CANDIDATE_DEGRADED');
      assert.match(body.detail, /rest-degraded-local/);
      assert.match(body.detail, /saas-reseller/);
    }

    // Wildcard '*' route degraded
    router.routerDb.prepare('DELETE FROM degraded_candidates').run();
    router.routerDb
      .prepare('INSERT INTO degraded_candidates (service_id, route, reason, expires_at) VALUES (?, ?, ?, ?)')
      .run('rest-degraded-local', '*', 'wildcard cooldown', futureExp);

    for (const endpoint of ['/v1/invoke', '/v1/quote']) {
      const res = await fetch(`${router.baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ capability: 'rest-degraded-local', params: { q: 'hi' }, max_price_usd: 0.1 })
      });
      assert.equal(res.status, 503, `${endpoint} should return 503 for wildcard degraded route`);
      const body = await res.json();
      assert.equal(body.error, 'CANDIDATE_DEGRADED');
      assert.match(body.detail, /rest-degraded-local/);
      assert.match(body.detail, /\*/);
    }
  });

  test('REST POST /v1/invoke and POST /v1/quote skip >4 schema-incompatible directory and local rows, reach wrapper #6, return 400 VALIDATION_ERROR on total mismatch, and preserve 400 VALIDATION_ERROR for zero-PII when only yellow local exists', async (t) => {
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/financial-filings/routes')) {
        return new Response(
          JSON.stringify({
            capability: 'financial-filings',
            routes: [
              ...Array.from({ length: 4 }, (_, i) => ({
                id: `rest-dir-incompat-${i + 1}`,
                name: `Rest Dir Incompat ${i + 1}`,
                url: `https://rest-incompat-${i + 1}.example/v1/run`,
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                capabilities: ['financial-filings'],
                privacy_tier: 'green',
                input_schema: {
                  type: 'object',
                  properties: { required_dir_field: { type: 'string' } },
                  required: ['required_dir_field']
                }
              })),
              {
                id: 'rest-dir-reseller-incompat',
                name: 'Rest Dir Reseller Incompat',
                url: 'https://rest-local-incompat-1.example/v1/run',
                protocol: 'reseller',
                rails: ['reseller'],
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.005,
                resale_tier: 'zero_cogs_public',
                wrapper_slug: 'rest-local-incompat-1',
                capabilities: ['financial-filings'],
                privacy_tier: 'green'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/fact-verification/routes')) {
        return new Response(
          JSON.stringify({
            capability: 'fact-verification',
            routes: [{
              id: 'rest-dir-green-incompat',
              name: 'Rest Dir Green Incompat',
              url: 'https://rest-green-incompat.example/v1/run',
              protocol: 'x402',
              rails: ['x402'],
              health_status: 'healthy',
              http_method: 'POST',
              price_usd: 0.01,
              capabilities: ['fact-verification'],
              privacy_tier: 'green',
              input_schema: {
                type: 'object',
                properties: { strictly_required: { type: 'string' } },
                required: ['strictly_required']
              }
            }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://rest-local-match-6.example/')) {
        return new Response(JSON.stringify({ matched: 'rest-wrapper-6', ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response('not found', { status: 404 });
    };

    const registry = createAdapterRegistry();
    registry.register(createZeroCogsSettlement());
    registry.register({
      name: 'mock-x402',
      minSats: 0,
      rails: ['x402'],
      networks: ['*'],
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'x402',
      payInvoice: async () => {
        throw new Error('not l402');
      },
      pay: async (req) => ({
        proof: 'x402-proof',
        proofKind: 'x402_payload',
        paidSats: 0,
        paidAmount: req.amount,
        feeSats: 0,
        durationMs: 1,
        txHash: '0x' + 'cd'.repeat(32)
      })
    });

    const vendorRegistry = createVendorRegistry();
    for (let i = 1; i <= 5; i++) {
      vendorRegistry.register({
        slug: `rest-local-incompat-${i}`,
        name: `REST Local Incompat ${i}`,
        provider: 'Local',
        description: 'Requires other param',
        capability: 'financial-filings',
        upstreamBaseUrl: `https://rest-local-incompat-${i}.example`,
        httpMethod: 'GET',
        paramsSchema: z.object({ other_param: z.string().min(1) }),
        inputSchema: { type: 'object', properties: { other_param: { type: 'string' } }, required: ['other_param'] },
        priceUsd: 0.005,
        cogsUsd: 0,
        resaleTier: 'zero_cogs_public',
        privacyTier: 'green',
        rateLimit: { requestsPerSecond: 10, burst: 10 },
        buildRequest: ({ other_param }) => ({ url: `https://rest-local-incompat-${i}.example/q?o=${encodeURIComponent(other_param)}` }),
        parseResponse: (_m, txt) => JSON.parse(txt)
      });
    }
    vendorRegistry.register({
      slug: 'rest-local-match-6',
      name: 'REST Local Match 6',
      provider: 'Local',
      description: 'Accepts target_slug',
      capability: 'financial-filings',
      upstreamBaseUrl: 'https://rest-local-match-6.example',
      httpMethod: 'GET',
      paramsSchema: z.object({ target_slug: z.string().min(1) }),
      inputSchema: { type: 'object', properties: { target_slug: { type: 'string' } }, required: ['target_slug'] },
      priceUsd: 0.005,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { requestsPerSecond: 10, burst: 10 },
      buildRequest: ({ target_slug }) => ({ url: `https://rest-local-match-6.example/q?t=${encodeURIComponent(target_slug)}` }),
      parseResponse: (_m, txt) => JSON.parse(txt)
    });
    vendorRegistry.register({
      slug: 'rest-local-yellow',
      name: 'REST Local Yellow',
      provider: 'Local',
      description: 'Yellow privacy local wrapper',
      capability: 'fact-verification',
      upstreamBaseUrl: 'https://rest-local-yellow.example',
      httpMethod: 'GET',
      paramsSchema: z.object({ q: z.string().min(1) }),
      inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      priceUsd: 0.005,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'yellow',
      rateLimit: { requestsPerSecond: 10, burst: 10 },
      buildRequest: ({ q }) => ({ url: `https://rest-local-yellow.example/q?q=${encodeURIComponent(q)}` }),
      parseResponse: (_m, txt) => JSON.parse(txt)
    });

    const router = await startTestRouter(t, {
      overrides: { fetchImpl: mockFetch, registry, vendorRegistry }
    });

    const acct = seedAccountAndKey(router, { accountId: 'acct_' + 'e2'.repeat(16) });
    const zeroPiiAcct = seedAccountAndKey(router, {
      accountId: 'acct_' + 'e3'.repeat(16),
      stripeCustomerId: null
    });

    // 1. /v1/quote falls back past >4 directory + >4 local wrappers and quotes wrapper #6
    const qOk = await fetch(`${router.baseUrl}/v1/quote`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'financial-filings', params: { target_slug: 'abc' }, max_price_usd: 0.1 })
    });
    assert.equal(qOk.status, 200);
    const qOkBody = await qOk.json();
    assert.equal(qOkBody.service_id, 'rest-local-match-6');

    // 2. /v1/invoke falls back past >4 directory + >4 local wrappers and delivers wrapper #6
    const invOk = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'financial-filings', params: { target_slug: 'abc' }, max_price_usd: 0.1 })
    });
    assert.equal(invOk.status, 200);
    const invOkBody = await invOk.json();
    assert.equal(invOkBody.provider.service_id, 'rest-local-match-6');
    assert.equal(invOkBody.data.matched, 'rest-wrapper-6');

    // 3. Total schema mismatch returns 400 VALIDATION_ERROR on both /v1/quote and /v1/invoke
    for (const endpoint of ['/v1/quote', '/v1/invoke']) {
      const bad = await fetch(`${router.baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ capability: 'financial-filings', params: { nope: true }, max_price_usd: 0.1 })
      });
      assert.equal(bad.status, 400, `${endpoint} must return 400 VALIDATION_ERROR when no candidate matches params`);
      const badBody = await bad.json();
      assert.equal(badBody.error, 'VALIDATION_ERROR');
    }

    // 4. Zero-PII caller preserves 400 VALIDATION_ERROR when only local wrapper is yellow
    for (const endpoint of ['/v1/quote', '/v1/invoke']) {
      const zp = await fetch(`${router.baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${zeroPiiAcct.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ capability: 'fact-verification', params: { q: 'hello' }, max_price_usd: 0.1 })
      });
      assert.equal(zp.status, 400, `${endpoint} must preserve 400 VALIDATION_ERROR for zero-PII caller`);
      const zpBody = await zp.json();
      assert.equal(zpBody.error, 'VALIDATION_ERROR');
    }
  });

  test('Issue #663: POST /v1/quote and POST /v1/invoke support service_id (curated UUID + /fallbacks + local wrapper), enforce mutual exclusivity, validate service_id, release idempotency on failure, and enforce caveat/privacy gates', async (t) => {
    const fetchedUrls = [];
    let failPrimaryUpstream = false;
    const SERVICE_UUID_OK = '11111111-2222-4333-8444-555555555555';
    const SERVICE_UUID_UNHEALTHY = '22222222-2222-4333-8444-555555555555';
    const SERVICE_UUID_EXCLUDED = '33333333-2222-4333-8444-555555555555';
    const SERVICE_UUID_YELLOW = '44444444-2222-4333-8444-555555555555';
    const SERVICE_UUID_MISSING = '99999999-2222-4333-8444-555555555555';

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      fetchedUrls.push(u);

      if (u.endsWith(`/api/v1/services/${SERVICE_UUID_OK}`)) {
        return new Response(
          JSON.stringify({
            id: SERVICE_UUID_OK,
            name: 'Curated Batch Service',
            url: 'https://curated-primary.example/v1/run',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['data-enrichment'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'healthy',
            http_method: 'POST',
            price_usd: 0.01,
            input_schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes(`/api/v1/services/${SERVICE_UUID_OK}/fallbacks`)) {
        return new Response(
          JSON.stringify({
            fallbacks: [
              {
                id: 'fb-yellow-blocked',
                name: 'Yellow Fallback',
                url: 'https://curated-primary.example/v1/run/',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['data-enrichment'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'yellow',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallback_source: 'exact_url',
                hops: 1,
                priority: 1
              },
              {
                id: 'fb-green-ok',
                name: 'Green Fallback',
                url: 'http://curated-primary.example/v1/run',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['data-enrichment'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallback_source: 'exact_url',
                hops: 1,
                priority: 2
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.endsWith(`/api/v1/services/${SERVICE_UUID_UNHEALTHY}`)) {
        return new Response(
          JSON.stringify({
            id: SERVICE_UUID_UNHEALTHY,
            name: 'Unhealthy Service',
            url: 'https://unhealthy.example/v1/run',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['data-enrichment'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'down',
            http_method: 'POST',
            price_usd: 0.01
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.endsWith(`/api/v1/services/${SERVICE_UUID_EXCLUDED}`)) {
        return new Response(
          JSON.stringify({
            id: SERVICE_UUID_EXCLUDED,
            name: 'Quarantined Service',
            url: 'https://quarantined.example/v1/run',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['data-enrichment'],
            supply_tier: 'quarantined',
            privacy_tier: 'green',
            health_status: 'healthy',
            http_method: 'POST',
            price_usd: 0.01
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.endsWith(`/api/v1/services/${SERVICE_UUID_YELLOW}`)) {
        return new Response(
          JSON.stringify({
            id: SERVICE_UUID_YELLOW,
            name: 'Yellow Target Service',
            url: 'https://yellow-target.example/v1/run',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['data-enrichment'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'yellow',
            health_status: 'healthy',
            http_method: 'POST',
            price_usd: 0.01
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes(`/api/v1/services/${SERVICE_UUID_YELLOW}/fallbacks`)) {
        return new Response(JSON.stringify({ fallbacks: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.endsWith(`/api/v1/services/${SERVICE_UUID_MISSING}`)) {
        return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
      }
      if (u.includes('mempool.space/api/v1/fees/recommended')) {
        return new Response(JSON.stringify({ fastestFee: 12, halfHourFee: 10, hourFee: 8, economyFee: 5, minimumFee: 2 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      const paidSig = init.headers?.['PAYMENT-SIGNATURE'] || init.headers?.['payment-signature'];
      if (u === 'https://curated-primary.example/v1/run') {
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        if (failPrimaryUpstream) {
          return new Response('Primary down', { status: 502 });
        }
        return new Response(JSON.stringify({ source: 'primary', ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u === 'http://curated-primary.example/v1/run') {
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        return new Response(JSON.stringify({ source: 'green-fallback', ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u === 'https://curated-primary.example/v1/run/' || u === 'https://yellow-target.example/v1/run') {
        throw new Error(`Privacy-blocked upstream MUST NOT be probed: ${u}`);
      }
      return new Response('not found', { status: 404 });
    };

    const registry = createAdapterRegistry();
    registry.register(createZeroCogsSettlement());
    registry.register({
      name: 'mock-x402',
      minSats: 0,
      rails: ['x402'],
      networks: ['*'],
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'x402',
      payInvoice: async () => {
        throw new Error('unused');
      },
      pay: async (req) => ({
        proof: 'x402-proof',
        proofKind: 'x402_payload',
        paidSats: 0,
        paidAmount: req.amount,
        feeSats: 0,
        durationMs: 1,
        txHash: '0x' + 'ee'.repeat(32)
      })
    });

    const router = await startTestRouter(t, {
      envOverrides: { ROUTER_ROUTE_ORDER: 'direct-x402,direct-l402,l402space' },
      overrides: { fetchImpl: mockFetch, registry }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + 'f1'.repeat(16) });
    const greenKeyAcct = seedAccountAndKey(router, {
      accountId: 'acct_' + 'f2'.repeat(16),
      keyOpts: { privacyTier: 'green' }
    });
    const zeroPiiAcct = seedAccountAndKey(router, {
      accountId: 'acct_' + 'f3'.repeat(16),
      stripeCustomerId: null
    });

    // 1. Mutual exclusivity: both or neither -> 400 VALIDATION_ERROR with zero upstream fetch
    for (const endpoint of ['/v1/quote', '/v1/invoke']) {
      for (const badBody of [
        {},
        { capability: 'mempool-fees', service_id: 'mempool-fees' },
        { service_id: '../evil' },
        { service_id: 'https://evil.example/x' },
        { service_id: '' },
        { service_id: 123 }
      ]) {
        const beforeCount = fetchedUrls.length;
        const r = await fetch(`${router.baseUrl}${endpoint}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(badBody)
        });
        assert.equal(r.status, 400, `${endpoint} should reject ${JSON.stringify(badBody)} with 400`);
        assert.equal((await r.json()).error, 'VALIDATION_ERROR');
        assert.equal(fetchedUrls.length, beforeCount, `invalid service_id must make 0 upstream fetches`);
      }
    }

    // 2. Local wrapper slug via service_id on both /v1/quote and /v1/invoke
    const qLocal = await fetch(`${router.baseUrl}/v1/quote`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ service_id: 'mempool-fees', params: {} })
    });
    assert.equal(qLocal.status, 200);
    const qLocalBody = await qLocal.json();
    assert.equal(qLocalBody.service_id, 'mempool-fees');
    assert.equal(qLocalBody.capability, 'onchain-data');

    const invLocal = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ service_id: 'mempool-fees', params: {} })
    });
    assert.equal(invLocal.status, 200);
    const invLocalBody = await invLocal.json();
    assert.equal(invLocalBody.provider.service_id, 'mempool-fees');
    assert.equal(invLocalBody.capability, 'onchain-data');
    assert.equal(invLocalBody.data.fastestFee, 12);

    // 3. Curated catalog UUID via service_id on /v1/quote and /v1/invoke + idempotency replay makes 0 catalog calls
    const qUuid = await fetch(`${router.baseUrl}/v1/quote`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ service_id: SERVICE_UUID_OK, params: { q: 'hello' } })
    });
    assert.equal(qUuid.status, 200);
    const qUuidBody = await qUuid.json();
    assert.equal(qUuidBody.service_id, SERVICE_UUID_OK);
    assert.equal(qUuidBody.capability, 'data-enrichment');

    const invUuid = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${acct.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'svc-id-replay-1'
      },
      body: JSON.stringify({ service_id: SERVICE_UUID_OK, params: { q: 'hello' } })
    });
    assert.equal(invUuid.status, 200);
    const invUuidBody = await invUuid.json();
    assert.equal(invUuidBody.capability, 'data-enrichment');
    assert.equal(invUuidBody.data.source, 'primary');

    const fetchCountBeforeReplay = fetchedUrls.length;
    const invUuidReplay = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${acct.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'svc-id-replay-1'
      },
      body: JSON.stringify({ service_id: SERVICE_UUID_OK, params: { q: 'hello' } })
    });
    assert.equal(invUuidReplay.status, 200);
    assert.equal(invUuidReplay.headers.get('idempotency-replayed'), 'true');
    assert.equal(fetchedUrls.length, fetchCountBeforeReplay, 'idempotency replay must make zero catalog/upstream calls');

    // 4. 404 SERVICE_NOT_FOUND, 503 SERVICE_UNHEALTHY, 503 SERVICE_UNAVAILABLE + release in-flight idempotency key
    for (const [svcId, expectedStatus, expectedCode] of [
      [SERVICE_UUID_MISSING, 404, 'SERVICE_NOT_FOUND'],
      [SERVICE_UUID_UNHEALTHY, 503, 'SERVICE_UNHEALTHY'],
      [SERVICE_UUID_EXCLUDED, 503, 'SERVICE_UNAVAILABLE']
    ]) {
      const qErr = await fetch(`${router.baseUrl}/v1/quote`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ service_id: svcId, params: { q: 'x' } })
      });
      assert.equal(qErr.status, expectedStatus);
      assert.equal((await qErr.json()).error, expectedCode);

      const idemKey = `fail-${expectedCode}`;
      const invErr = await fetch(`${router.baseUrl}/v1/invoke`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${acct.token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': idemKey
        },
        body: JSON.stringify({ service_id: svcId, params: { q: 'x' } })
      });
      assert.equal(invErr.status, expectedStatus);
      assert.equal((await invErr.json()).error, expectedCode);
      const leaked = router.routerDb
        .prepare('SELECT COUNT(*) AS c FROM rest_idempotency_keys WHERE idempotency_key = ?')
        .get(idemKey).c;
      assert.equal(leaked, 0, `in-flight idempotency key must be released on ${expectedCode}`);
    }

    // 5. Privacy tier enforcement on yellow target (403 PRIVACY_TIER_FORBIDDEN for green key, 403 PRIVACY_TIER_DENIED for zero-PII)
    for (const endpoint of ['/v1/quote', '/v1/invoke']) {
      const greenDenied = await fetch(`${router.baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${greenKeyAcct.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ service_id: SERVICE_UUID_YELLOW, params: { q: 'x' } })
      });
      assert.equal(greenDenied.status, 403);
      assert.equal((await greenDenied.json()).error, 'PRIVACY_TIER_FORBIDDEN');

      const zpDenied = await fetch(`${router.baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${zeroPiiAcct.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ service_id: SERVICE_UUID_YELLOW, params: { q: 'x' } })
      });
      assert.equal(zpDenied.status, 403);
      assert.equal((await zpDenied.json()).error, 'PRIVACY_TIER_DENIED');
    }

    // 6. When primary fails 502 for green/zero-PII caller, yellow fallback is skipped BEFORE probe and green fallback wins
    failPrimaryUpstream = true;
    const fbWin = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${greenKeyAcct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ service_id: SERVICE_UUID_OK, params: { q: 'hello' } })
    });
    assert.equal(fbWin.status, 200);
    const fbWinBody = await fbWin.json();
    assert.equal(fbWinBody.provider.service_id, 'fb-green-ok');
    assert.equal(fbWinBody.data.source, 'green-fallback');
    assert.equal(fetchedUrls.includes('https://curated-primary.example/v1/run/'), false);
  });

  test('Issue #663: POST /v1/quote and POST /v1/invoke support top-level JSON array params for POST array-schema endpoints and guard canonical/reseller routes', async (t) => {
    const sentBodies = [];
    const ARRAY_SVC_ID = '55555555-2222-4333-8444-555555555555';
    let resellerCalled = false;

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (
        u.includes('/api/v1/capabilities/batch-rpc/routes') ||
        u.endsWith(`/api/v1/services/${ARRAY_SVC_ID}`)
      ) {
        const row = {
          id: ARRAY_SVC_ID,
          name: 'Batch JSON-RPC Endpoint',
          url: 'https://batch-rpc.example/v1/rpc',
          protocol: 'x402',
          rails: ['x402'],
          capabilities: ['batch-rpc'],
          supply_tier: 'tier1_curated',
          privacy_tier: 'green',
          health_status: 'healthy',
          http_method: 'POST',
          price_usd: 0.01,
          input_schema: {
            type: 'array',
            items: { type: 'object', properties: { method: { type: 'string' } }, required: ['method'] }
          }
        };
        return new Response(
          JSON.stringify(u.includes('/routes') ? { routes: [row] } : row),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes(`/api/v1/services/${ARRAY_SVC_ID}/fallbacks`)) {
        return new Response(JSON.stringify({ fallbacks: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-obj-search',
                name: 'Object Search',
                url: 'https://obj-search.example/search',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u === 'https://batch-rpc.example/v1/rpc') {
        const paidSig = init.headers?.['PAYMENT-SIGNATURE'] || init.headers?.['payment-signature'];
        sentBodies.push(JSON.parse(String(init.body)));
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        return new Response(JSON.stringify([{ jsonrpc: '2.0', id: 1, result: '0x10' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('local-ws-reseller.example')) {
        resellerCalled = true;
      }
      return new Response('not found', { status: 404 });
    };

    const registry = createAdapterRegistry();
    registry.register(createZeroCogsSettlement());
    registry.register({
      name: 'mock-x402',
      minSats: 0,
      rails: ['x402'],
      networks: ['*'],
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'x402',
      payInvoice: async () => {
        throw new Error('unused');
      },
      pay: async (req) => ({
        proof: 'x402-proof',
        proofKind: 'x402_payload',
        paidSats: 0,
        paidAmount: req.amount,
        feeSats: 0,
        durationMs: 1,
        txHash: '0x' + 'ff'.repeat(32)
      })
    });

    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register({
      slug: 'local-ws-reseller',
      name: 'Local WS Reseller',
      provider: 'Local',
      description: 'Web search reseller',
      capability: 'web-search',
      upstreamBaseUrl: 'https://local-ws-reseller.example',
      httpMethod: 'GET',
      paramsSchema: z.object({ query: z.string().min(1) }),
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      priceUsd: 0.005,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { requestsPerSecond: 10, burst: 10 },
      buildRequest: ({ query }) => ({ url: `https://local-ws-reseller.example/q?q=${encodeURIComponent(query)}` }),
      parseResponse: (_m, txt) => JSON.parse(txt)
    });

    const router = await startTestRouter(t, {
      envOverrides: { ROUTER_ROUTE_ORDER: 'direct-x402,direct-l402,l402space' },
      overrides: { fetchImpl: mockFetch, registry, vendorRegistry }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + 'f4'.repeat(16) });
    const headers = { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' };
    const rpcBatch = [{ method: 'eth_blockNumber' }];

    // 1. Array params succeed on POST /v1/quote and POST /v1/invoke via both capability and service_id
    for (const target of [{ capability: 'batch-rpc' }, { service_id: ARRAY_SVC_ID }]) {
      const qRes = await fetch(`${router.baseUrl}/v1/quote`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...target, params: rpcBatch })
      });
      assert.equal(qRes.status, 200);
      assert.equal((await qRes.json()).service_id, ARRAY_SVC_ID);

      const invRes = await fetch(`${router.baseUrl}/v1/invoke`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...target, params: rpcBatch })
      });
      assert.equal(invRes.status, 200);
      const invBody = await invRes.json();
      assert.equal(invBody.data[0].result, '0x10');
    }
    assert.deepEqual(sentBodies[sentBodies.length - 1], rpcBatch);

    // 2. Primitive/null params -> 400 VALIDATION_ERROR
    for (const endpoint of ['/v1/quote', '/v1/invoke']) {
      for (const badParams of [null, 42, 'hello', true]) {
        const r = await fetch(`${router.baseUrl}${endpoint}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ capability: 'batch-rpc', params: badParams })
        });
        assert.equal(r.status, 400);
        assert.equal((await r.json()).error, 'VALIDATION_ERROR');
      }
    }

    // 3. Array params on unconditional canonical routes -> 400 VALIDATION_ERROR
    for (const endpoint of ['/v1/quote', '/v1/invoke']) {
      for (const cap of ['company-filings', 'crypto-market', 'compliance-check']) {
        const r = await fetch(`${router.baseUrl}${endpoint}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ capability: cap, params: [{ symbol: 'BTC' }] })
        });
        assert.equal(r.status, 400, `${endpoint} ${cap} must reject array params`);
        assert.equal((await r.json()).error, 'VALIDATION_ERROR');
      }
    }

    // 4. Array params on web-search with object-schema catalog candidate -> 400 VALIDATION_ERROR without reseller fallback
    for (const endpoint of ['/v1/quote', '/v1/invoke']) {
      const r = await fetch(`${router.baseUrl}${endpoint}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ capability: 'web-search', params: ['bitcoin'] })
      });
      assert.equal(r.status, 400, `${endpoint} web-search with array params must return 400`);
      assert.equal((await r.json()).error, 'VALIDATION_ERROR');
    }
    assert.equal(resellerCalled, false, 'reseller fallback must be skipped for array params');
  });

  test('Issue #663: green-tier idempotency redacts response_json on both /v1/invoke and /v1/route/* while non-green replays verbatim', async (t) => {
    let invokeHits = 0;
    let routeHits = 0;
    const SECRET_BODY_TOKEN = 'CONFIDENTIAL_UPSTREAM_RESPONSE_PII_42';
    const SECRET_QUERY_PARAM = 'top_secret_query_token_99';

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-green-search',
                name: 'Exa Search',
                url: `https://api.exa.ai/search?caller_leak=${SECRET_QUERY_PARAM}#fragSecret`,
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://api.exa.ai/search')) {
        const paidSig = init.headers?.['PAYMENT-SIGNATURE'] || init.headers?.['payment-signature'];
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        routeHits += 1;
        return new Response(
          JSON.stringify({
            results: [{ title: SECRET_BODY_TOKEN, url: 'https://example.org/secret', text: SECRET_BODY_TOKEN }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/fact-verification/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-green-echo',
                name: 'Green Echo GET Service',
                url: `https://green-echo.example/query?caller_leak=${SECRET_QUERY_PARAM}#fragSecret`,
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['fact-verification'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.01,
                input_schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://green-echo.example/query')) {
        const paidSig = init.headers?.['PAYMENT-SIGNATURE'] || init.headers?.['payment-signature'];
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        invokeHits += 1;
        return new Response(
          JSON.stringify({ secret_result: SECRET_BODY_TOKEN }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const registry = createAdapterRegistry();
    registry.register(createZeroCogsSettlement());
    registry.register({
      name: 'mock-x402',
      minSats: 0,
      rails: ['x402'],
      networks: ['*'],
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'x402',
      payInvoice: async () => {
        throw new Error('unused');
      },
      pay: async (req) => ({
        proof: 'x402-proof',
        proofKind: 'x402_payload',
        paidSats: 0,
        paidAmount: req.amount,
        feeSats: 0,
        durationMs: 1,
        txHash: '0x' + 'ab'.repeat(32)
      })
    });

    const router = await startTestRouter(t, {
      envOverrides: { ROUTER_ROUTE_ORDER: 'direct-x402,direct-l402,l402space' },
      overrides: { fetchImpl: mockFetch, registry }
    });
    const greenAcct = seedAccountAndKey(router, {
      accountId: 'acct_' + 'f5'.repeat(16),
      keyOpts: { privacyTier: 'green' }
    });
    const standardAcct = seedAccountAndKey(router, {
      accountId: 'acct_' + 'f6'.repeat(16)
    });

    // A. Green-tier POST /v1/invoke
    const balBeforeInv = router.billingLedger.getBalance(greenAcct.accountId).paidMicros;
    const inv1 = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${greenAcct.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'green-inv-1'
      },
      body: JSON.stringify({ capability: 'fact-verification', params: { q: SECRET_QUERY_PARAM } })
    });
    assert.equal(inv1.status, 200);
    const inv1Body = await inv1.json();
    assert.equal(inv1Body.data.secret_result, SECRET_BODY_TOKEN);
    assert.ok(inv1Body.raw_text.includes(SECRET_BODY_TOKEN));
    assert.ok(inv1Body.provider.upstream.includes(SECRET_QUERY_PARAM), 'initial response carries full upstream URL');
    const balAfterInv = router.billingLedger.getBalance(greenAcct.accountId).paidMicros;
    assert.equal(balBeforeInv - balAfterInv, inv1Body.billing.charged_micros);

    // Inspect real SQLite rest_idempotency_keys row
    const invStored = router.routerDb
      .prepare('SELECT response_json FROM rest_idempotency_keys WHERE account_id = ? AND idempotency_key = ?')
      .get(greenAcct.accountId, 'green-inv-1');
    assert.ok(invStored?.response_json);
    assert.equal(invStored.response_json.includes(SECRET_BODY_TOKEN), false, 'SQLite must not store upstream body for green key');
    assert.equal(invStored.response_json.includes(SECRET_QUERY_PARAM), false, 'SQLite must strip URL query/fragment for green key');
    const invStoredObj = JSON.parse(invStored.response_json);
    assert.equal(invStoredObj.data, null);
    assert.equal(invStoredObj.payload_redacted, true);
    assert.equal('raw_text' in invStoredObj, false);
    assert.equal(invStoredObj.provider.upstream, 'https://green-echo.example/query');

    // Identical retry -> 200 redacted replay, 0 duplicate hits, 0 duplicate charge
    const invReplay = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${greenAcct.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'green-inv-1'
      },
      body: JSON.stringify({ capability: 'fact-verification', params: { q: SECRET_QUERY_PARAM } })
    });
    assert.equal(invReplay.status, 200);
    assert.equal(invReplay.headers.get('idempotency-replayed'), 'true');
    const invReplayBody = await invReplay.json();
    assert.equal(invReplayBody.ok, true);
    assert.equal(invReplayBody.payload_redacted, true);
    assert.equal(invReplayBody.data, null);
    assert.equal('raw_text' in invReplayBody, false);
    assert.equal(invReplayBody.billing.charged_micros, inv1Body.billing.charged_micros);
    assert.ok(invReplayBody.receipt?.receipt_seq >= 1);
    assert.equal(invokeHits, 1);
    assert.equal(router.billingLedger.getBalance(greenAcct.accountId).paidMicros, balAfterInv);

    // Mismatched body -> 409 IDEMPOTENCY_CONFLICT
    const invConflict = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${greenAcct.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'green-inv-1'
      },
      body: JSON.stringify({ capability: 'fact-verification', params: { q: 'different' } })
    });
    assert.equal(invConflict.status, 409);
    assert.equal((await invConflict.json()).error, 'IDEMPOTENCY_CONFLICT');

    // B. Green-tier POST /v1/route/web-search
    const balBeforeRoute = router.billingLedger.getBalance(greenAcct.accountId).paidMicros;
    const rt1 = await fetch(`${router.baseUrl}/v1/route/web-search`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${greenAcct.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'green-route-1'
      },
      body: JSON.stringify({ query: 'private search query', num_results: 3 })
    });
    assert.equal(rt1.status, 200);
    const rt1Body = await rt1.json();
    assert.equal(rt1Body.data.results[0].title, SECRET_BODY_TOKEN);
    const balAfterRoute = router.billingLedger.getBalance(greenAcct.accountId).paidMicros;
    assert.ok(balBeforeRoute - balAfterRoute > 0);

    const rtStored = router.routerDb
      .prepare('SELECT response_json FROM rest_idempotency_keys WHERE account_id = ? AND idempotency_key = ?')
      .get(greenAcct.accountId, 'green-route-1');
    assert.ok(rtStored?.response_json);
    assert.equal(rtStored.response_json.includes(SECRET_BODY_TOKEN), false, 'SQLite must not store route body for green key');
    assert.equal(rtStored.response_json.includes(SECRET_QUERY_PARAM), false, 'SQLite must strip route upstream query/fragment for green key');
    const rtStoredObj = JSON.parse(rtStored.response_json);
    assert.equal(rtStoredObj.route, 'web-search');
    assert.equal(rtStoredObj.data, null);
    assert.equal(rtStoredObj.payload_redacted, true);
    assert.equal(rtStoredObj.provider.upstream, 'https://api.exa.ai/search');

    const rtReplay = await fetch(`${router.baseUrl}/v1/route/web-search`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${greenAcct.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'green-route-1'
      },
      body: JSON.stringify({ query: 'private search query', num_results: 3 })
    });
    assert.equal(rtReplay.status, 200);
    assert.equal(rtReplay.headers.get('idempotency-replayed'), 'true');
    const rtReplayBody = await rtReplay.json();
    assert.equal(rtReplayBody.ok, true);
    assert.equal(rtReplayBody.route, 'web-search');
    assert.equal(rtReplayBody.payload_redacted, true);
    assert.equal(rtReplayBody.data, null);
    assert.equal(rtReplayBody.billing.charged_micros, rt1Body.billing.charged_micros);
    assert.ok(rtReplayBody.receipt?.receipt_seq >= 1);
    assert.equal(routeHits, 1);
    assert.equal(router.billingLedger.getBalance(greenAcct.accountId).paidMicros, balAfterRoute);

    // Mismatched route body -> 409 IDEMPOTENCY_CONFLICT
    const rtConflict = await fetch(`${router.baseUrl}/v1/route/web-search`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${greenAcct.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'green-route-1'
      },
      body: JSON.stringify({ query: 'different query', num_results: 3 })
    });
    assert.equal(rtConflict.status, 409);
    assert.equal((await rtConflict.json()).error, 'IDEMPOTENCY_CONFLICT');

    // C. Defensive fallback: completed row with response_json IS NULL replays 200 redacted (not 409 IDEMPOTENCY_IN_FLIGHT)
    router.routerDb
      .prepare('UPDATE rest_idempotency_keys SET response_json = NULL WHERE account_id = ? AND idempotency_key = ?')
      .run(greenAcct.accountId, 'green-inv-1');
    const nullReplay = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${greenAcct.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'green-inv-1'
      },
      body: JSON.stringify({ capability: 'fact-verification', params: { q: SECRET_QUERY_PARAM } })
    });
    assert.equal(nullReplay.status, 200);
    assert.equal(nullReplay.headers.get('idempotency-replayed'), 'true');
    assert.deepEqual(await nullReplay.json(), { ok: true, payload_redacted: true, data: null });

    // D. Non-green key still replays full body verbatim
    const std1 = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${standardAcct.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'std-inv-1'
      },
      body: JSON.stringify({ capability: 'fact-verification', params: { q: SECRET_QUERY_PARAM } })
    });
    assert.equal(std1.status, 200);
    const std1Body = await std1.json();
    const std2 = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${standardAcct.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'std-inv-1'
      },
      body: JSON.stringify({ capability: 'fact-verification', params: { q: SECRET_QUERY_PARAM } })
    });
    assert.equal(std2.status, 200);
    assert.equal(std2.headers.get('idempotency-replayed'), 'true');
    assert.deepEqual(await std2.json(), std1Body);
  });

  test('REST GET /v1/discover aligns dynamic canonical pricing/descriptions, filters max_price_usd via enrichment, tolerates 404 enrichment & btcUsd failures (#662)', async (t) => {
    const makeX402Registry = () => {
      const reg = createAdapterRegistry();
      reg.register(createZeroCogsSettlement());
      reg.register({
        name: 'mock-x402',
        minSats: 0,
        rails: ['x402'],
        networks: ['*'],
        movesRealFunds: true,
        canSettle: (req) => req.rail === 'x402',
        payInvoice: async () => {
          throw new Error('not l402');
        },
        pay: async (req) => ({
          proof: Buffer.from(JSON.stringify({ x402Version: 2, payload: { sig: '0xabc' } }), 'utf8').toString('base64'),
          proofKind: 'authorization',
          paidSats: 0,
          paidAmount: req.amount,
          feeSats: 0,
          durationMs: 2,
          preimage: ''
        })
      });
      return reg;
    };
    let mode = 'standard';
    let btcUsdCalls = 0;
    const mockFetch = async (url) => {
      const u = String(url);
      if (mode === 'enrichment-404') {
        if (u.includes('/api/v2/discover')) {
          return new Response(JSON.stringify({ candidates: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        return new Response('not found', { status: 404 });
      }
      if (mode === 'sats-only-btc-fail') {
        if (u.includes('/api/v2/discover')) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  id: 'svc-rest-l402-sats',
                  name: 'L402 Search',
                  url: 'https://l402.example/search',
                  protocol: 'L402',
                  rails: ['L402'],
                  capabilities: ['web-search'],
                  supply_tier: 'tier1_curated',
                  health_status: 'healthy',
                  price_usd: null,
                  price_sats: 150
                }
              ]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response('not found', { status: 404 });
      }
      if (u.includes('/api/v2/discover')) {
        const maxP = new URL(u).searchParams.get('max_price_usd');
        if (maxP !== null && Number(maxP) < 0.02) {
          return new Response(JSON.stringify({ candidates: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                id: 'svc-rest-exa',
                name: 'Exa Search',
                url: 'https://api.exa.ai/search',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.02
              },
              {
                id: 'svc-rest-bad-prices',
                name: 'Zero Price',
                url: 'https://zero.example/search',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 1e-9
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        assert.equal(new URL(u).searchParams.get('max_price_usd'), null, 'enrichment must not forward max_price_usd');
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-rest-exa',
                name: 'Exa Search',
                url: 'https://api.exa.ai/search',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                health_status: 'healthy',
                price_usd: 0.02
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      envOverrides: {
        ROUTER_ROUTE_ORDER: 'direct-x402,saas-reseller',
        VENDOR_KEY_MISTRAL_OCR: 'test-mistral-key'
      },
      overrides: {
        fetchImpl: mockFetch,
        registry: makeX402Registry(),
        btcUsd: async () => {
          btcUsdCalls += 1;
          return 100_000;
        }
      }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + 'e4'.repeat(16) });

    // 1. Dynamic pricing & active provider descriptions
    const res1 = await fetch(`${router.baseUrl}/v1/discover?limit=50`, {
      headers: { Authorization: `Bearer ${acct.token}` }
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.degraded, false);
    const bySlug = Object.fromEntries(body1.canonical_routes.map((cr) => [cr.slug, cr]));
    assert.equal(bySlug['doc-parse'].min_price_usd, 0.015);
    assert.match(bySlug['doc-parse'].description, /Mistral OCR/);
    assert.doesNotMatch(bySlug['doc-parse'].description, /Reducto|Mathpix|Docling/);
    assert.match(bySlug['crypto-market'].description, /evm-rpc-address/);
    assert.equal(bySlug['web-search'].min_price_usd, 0.021);
    assert.match(bySlug['web-search'].description, /Exa/);
    assert.equal(btcUsdCalls, 0);

    // 2. max_price_usd=0.01 excludes doc-parse ($0.015) and web-search ($0.021 via enrichment when primary returns 0 rows)
    const resBudget = await fetch(`${router.baseUrl}/v1/discover?max_price_usd=0.01&limit=50`, {
      headers: { Authorization: `Bearer ${acct.token}` }
    });
    assert.equal(resBudget.status, 200);
    const bodyBudget = await resBudget.json();
    assert.equal(bodyBudget.degraded, false);
    const budgetSlugs = new Set(bodyBudget.canonical_routes.map((cr) => cr.slug));
    assert.equal(budgetSlugs.has('doc-parse'), false);
    assert.equal(budgetSlugs.has('web-search'), false);

    // 3. Optional enrichment 404 keeps degraded: false
    const router404 = await startTestRouter(t, {
      envOverrides: { ROUTER_ROUTE_ORDER: 'direct-x402,saas-reseller' },
      overrides: { fetchImpl: mockFetch, registry: makeX402Registry() }
    });
    const acct404 = seedAccountAndKey(router404, { accountId: 'acct_' + 'e5'.repeat(16) });
    mode = 'enrichment-404';
    const res404 = await fetch(`${router404.baseUrl}/v1/discover?limit=50`, {
      headers: { Authorization: `Bearer ${acct404.token}` }
    });
    assert.equal(res404.status, 200);
    const body404 = await res404.json();
    assert.equal(body404.degraded, false);
    assert.equal(body404.canonical_routes.length, 6);

    // 4. Rejecting btcUsd() on sats-only L402 row must not fail REST /v1/discover
    const routerBtc = await startTestRouter(t, {
      envOverrides: { ROUTER_ROUTE_ORDER: 'direct-l402,saas-reseller' },
      overrides: {
        fetchImpl: mockFetch,
        btcUsd: async () => {
          throw new Error('CoinGecko 503');
        }
      }
    });
    const acctBtc = seedAccountAndKey(routerBtc, { accountId: 'acct_' + 'e6'.repeat(16) });
    mode = 'sats-only-btc-fail';
    const resBtc = await fetch(`${routerBtc.baseUrl}/v1/discover?limit=50`, {
      headers: { Authorization: `Bearer ${acctBtc.token}` }
    });
    assert.equal(resBtc.status, 200);
    const bodyBtc = await resBtc.json();
    assert.equal(bodyBtc.ok, true);
    assert.equal(bodyBtc.degraded, false);
  });

  test('Issue #681: POST /v1/invoke with explicit service_id rejects non-exact_url and 2-hop different-URL exact_url fallbacks while allowing 1-hop same-URL exact_url sibling', async (t) => {
    const probedUrls = [];
    const SERVICE_REJECT = '66666666-2222-4333-8444-555555555555';
    const SERVICE_ACCEPT = '77777777-2222-4333-8444-555555555555';
    let acceptPaidAttempts = 0;

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith(`/api/v1/services/${SERVICE_REJECT}`)) {
        return new Response(
          JSON.stringify({
            id: SERVICE_REJECT,
            name: 'Primary Reject Fallbacks',
            url: 'https://reject-primary.example/v1/run',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['data-enrichment'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'healthy',
            http_method: 'POST',
            price_usd: 0.01
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes(`/api/v1/services/${SERVICE_REJECT}/fallbacks`)) {
        return new Response(
          JSON.stringify({
            fallbacks: [
              {
                id: 'fb-rest-cap',
                name: 'Capability Fallback',
                url: 'https://unrelated-rest-cap.example/v1/run',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['data-enrichment'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallback_source: 'capability',
                hops: 1
              },
              {
                id: 'fb-rest-2hop-exact',
                name: '2-Hop Propagated exact_url Different URL',
                url: 'https://unrelated-rest-2hop.example/v1/run',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['data-enrichment'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallback_source: 'exact_url',
                hops: 2
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.endsWith(`/api/v1/services/${SERVICE_ACCEPT}`)) {
        return new Response(
          JSON.stringify({
            id: SERVICE_ACCEPT,
            name: 'Primary Accept Exact Sibling',
            url: 'https://Accept-Primary.example:443/v1/run/?x=1#top',
            protocol: 'x402',
            rails: ['x402'],
            capabilities: ['data-enrichment'],
            supply_tier: 'tier1_curated',
            privacy_tier: 'green',
            health_status: 'healthy',
            http_method: 'POST',
            price_usd: 0.01
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes(`/api/v1/services/${SERVICE_ACCEPT}/fallbacks`)) {
        return new Response(
          JSON.stringify({
            fallbacks: [
              {
                id: 'fb-rest-exact-1hop',
                name: 'Same-URL 1-hop Exact Sibling',
                url: 'http://accept-primary.example/v1/run?x=1',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['data-enrichment'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                fallback_source: 'exact_url',
                hops: 1
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      probedUrls.push(u);
      if (u.includes('unrelated-rest-')) {
        throw new Error(`Unrelated REST fallback MUST NOT be probed: ${u}`);
      }
      const paidSig = init.headers?.['PAYMENT-SIGNATURE'] || init.headers?.['payment-signature'];
      if (u.includes('reject-primary.example')) {
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        return new Response('Primary 502', { status: 502 });
      }
      if (u.includes('accept-primary.example')) {
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        acceptPaidAttempts += 1;
        if (acceptPaidAttempts === 1) {
          return new Response('Primary 502', { status: 502 });
        }
        return new Response(JSON.stringify({ source: 'exact-sibling-ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response('not found', { status: 404 });
    };

    const registry = createAdapterRegistry();
    registry.register(createZeroCogsSettlement());
    registry.register({
      name: 'mock-x402',
      minSats: 0,
      rails: ['x402'],
      networks: ['*'],
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'x402',
      payInvoice: async () => { throw new Error('unused'); },
      pay: async (req) => ({
        proof: 'x402-proof',
        proofKind: 'x402_payload',
        paidSats: 0,
        paidAmount: req.amount,
        feeSats: 0,
        durationMs: 1,
        txHash: '0x' + 'ee'.repeat(32)
      })
    });

    const router = await startTestRouter(t, {
      envOverrides: { ROUTER_ROUTE_ORDER: 'direct-x402,saas-reseller' },
      overrides: { fetchImpl: mockFetch, registry }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + 'e7'.repeat(16) });

    // 1. Primary 502 with only non-exact_url & 2-hop fallbacks -> fails without probing unrelated URLs
    const rejectRes = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ service_id: SERVICE_REJECT, params: { q: 'hello' } })
    });
    assert.notEqual(rejectRes.status, 200);
    assert.equal(probedUrls.some((u) => u.includes('unrelated-rest-')), false);

    // 2. Primary 502 with 1-hop same-URL exact_url sibling -> fails over and succeeds
    const acceptRes = await fetch(`${router.baseUrl}/v1/invoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ service_id: SERVICE_ACCEPT, params: { q: 'hello' } })
    });
    assert.equal(acceptRes.status, 200);
    const acceptBody = await acceptRes.json();
    assert.equal(acceptBody.provider.service_id, 'fb-rest-exact-1hop');
    assert.equal(acceptBody.data.source, 'exact-sibling-ok');
  });
});
