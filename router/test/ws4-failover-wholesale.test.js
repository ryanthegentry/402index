import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { z } from 'zod';

import { loadConfig } from '../dist/config.js';
import { createRouterApp } from '../dist/index.js';
import { createVendorRegistry, VendorError, vendorKeyEnvName } from '../dist/vendors/registry.js';
import { serializeZeroCogsCatalog } from '../dist/vendors/zero-cogs/index.js';
import { safeFetch } from '../dist/vendors/safe-fetch.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../dist/backup.js';
import { createCredentials, retryUnredeemed } from '../dist/credentials.js';
import { createLedger } from '../dist/ledger.js';
import { buildRoutes } from '../dist/routes/index.js';
import { fetchCandidates } from '../dist/quote.js';
import { openRouterDb } from '../dist/db.js';
import { verifyReceiptProof } from '../dist/receipts.js';
import { issueVerificationKey, revokeVerificationKey } from '../dist/auth.js';
import { BASE_USDC_ADDRESS, BASE_X402_NETWORK } from '../dist/challenge-x402.js';
import { buildRegistry, createAdapterRegistry, SettlementError } from '../dist/settlement/index.js';
import { createWholesaleResellerSettlement, createZeroCogsSettlement } from '../dist/settlement/zero-cogs.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fxDirect = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'direct-l402-token.json'), 'utf8'));

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const STATE_KEY = 'ef'.repeat(32);

function makeEd25519KeyPem() {
  const { privateKey } = generateKeyPairSync('ed25519');
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

function makeRecordingBilling() {
  const calls = { authorize: [], capture: [], void: [] };
  let n = 0;
  return {
    calls,
    async authorize(quotedUsd, opts = {}) {
      n += 1;
      const paymentIntentId = `pi_ws4_${n}`;
      const amountCents = Math.max(Math.round(quotedUsd * 100), 50);
      const chargedUsd = amountCents / 100;
      calls.authorize.push({ quotedUsd, chargedUsd, paymentIntentId, opts });
      return { paymentIntentId, status: 'requires_capture', amountCents, quotedUsd, chargedUsd };
    },
    async capture(id, opts) {
      calls.capture.push({ id, opts: opts ?? null });
      return { status: 'succeeded' };
    },
    async void(id) {
      calls.void.push(id);
      return { status: 'canceled' };
    },
    async retrieve(id) {
      return { status: 'requires_capture', amountCents: 100, id };
    }
  };
}

let rpcSeq = 0;
async function mcpInvoke(baseUrl, args, { principal = 'ws4-agent', authHeader, inputResponses, requestState } = {}) {
  rpcSeq += 1;
  const params = {
    name: 'invoke',
    arguments: args,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
      'io.modelcontextprotocol/clientInfo': { name: principal, version: '1.0.0' }
    }
  };
  if (inputResponses) params.inputResponses = inputResponses;
  if (requestState) params.requestState = requestState;
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-method': 'tools/call',
    'mcp-name': 'invoke'
  };
  if (authHeader) headers.authorization = authHeader;

  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcSeq, method: 'tools/call', params })
  });
  const ctype = res.headers.get('content-type') ?? '';
  if (ctype.includes('text/event-stream')) {
    const text = await res.text();
    const lines = text.split('\n').filter((l) => l.startsWith('data:'));
    return JSON.parse(lines[lines.length - 1].slice(5));
  }
  return res.json();
}

function makeWholesaleSpec(overrides = {}) {
  return {
    slug: 'acme-wholesale',
    name: 'Acme Wholesale Search',
    provider: 'Acme Corp',
    description: 'Track 2 wholesale search wrapper',
    capability: 'web-search',
    upstreamBaseUrl: 'https://wholesale.acme.example',
    httpMethod: 'GET',
    paramsSchema: z.object({ q: z.string().min(1) }),
    inputSchema: {
      type: 'object',
      properties: { q: { type: 'string' } },
      required: ['q']
    },
    priceUsd: 1.0,
    cogsUsd: 0.25,
    resaleTier: 'commercial_wholesale',
    wholesaleAuth: {
      envVar: 'VENDOR_KEY_ACME_WHOLESALE',
      headerName: 'X-Api-Key',
      scheme: 'VendorKey'
    },
    rateLimit: { requestsPerSecond: 10, burst: 5 },
    buildRequest: ({ q }) => ({
      url: `https://wholesale.acme.example/v1/search?q=${encodeURIComponent(q)}`,
      headers: { Accept: 'application/json' }
    }),
    parseResponse: (_meta, bodyText) => JSON.parse(bodyText),
    ...overrides
  };
}

function makeZeroCogsSpec(overrides = {}) {
  return {
    slug: 'public-fallback',
    name: 'Public Fallback Search',
    provider: 'Public Org',
    description: 'Zero-COGS public search fallback',
    capability: 'web-search',
    upstreamBaseUrl: 'https://public.fallback.example',
    httpMethod: 'GET',
    paramsSchema: z.object({ q: z.string().min(1) }),
    inputSchema: {
      type: 'object',
      properties: { q: { type: 'string' } },
      required: ['q']
    },
    priceUsd: 0.6,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    rateLimit: { requestsPerSecond: 10, burst: 5 },
    buildRequest: ({ q }) => ({
      url: `https://public.fallback.example/v1/search?q=${encodeURIComponent(q)}`,
      headers: { Accept: 'application/json' }
    }),
    parseResponse: (_meta, bodyText) => JSON.parse(bodyText),
    ...overrides
  };
}

async function startApp(t, envOverrides = {}, routerOverrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ws4-failover-'));
  const config = loadConfig({
    ROUTER_DATA_DIR: dataDir,
    ROUTER_STATE_KEY: STATE_KEY,
    ROUTER_AUTH_MODE: 'off',
    ROUTER_ROUTE_ORDER: 'direct-l402,saas-reseller',
    SETTLEMENT_ADAPTER: 'mock',
    ROUTER_MAX_SATS_PER_JOB: '5000',
    ROUTER_MAX_TOTAL_SATS: '50000',
    ROUTER_RECEIPTS_ENABLED: 'true',
    ROUTER_RECEIPT_SIGNING_KEY: makeEd25519KeyPem(),
    ...envOverrides
  });
  const { app, shutdown, routerDb, spendCapStore, receiptStore, billingLedger } = createRouterApp(config, {
    btcUsd: async () => 50000,
    resolveDns: PUBLIC_DNS,
    ...routerOverrides
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(async () => {
    await shutdown();
    await new Promise((resolve) => server.close(resolve));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  billingLedger.creditAccount({
    accountId: 'ws4-agent',
    kind: 'credit_pack',
    bucket: 'paid',
    amountMicros: 100_000_000,
    refId: 'ws4-seed:ws4-agent'
  });
  return { baseUrl, config, routerDb, spendCapStore, receiptStore, billingLedger };
}

function grantLedgerAccount(ctx, budgetUsd = 50, keyOpts = {}) {
  const accountId = 'acct_' + '42'.repeat(16);
  const nowMs = Date.now();
  ctx.routerDb
    .prepare('INSERT OR IGNORE INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)')
    .run(accountId, nowMs, nowMs);
  ctx.billingLedger.creditAccount({
    accountId,
    kind: 'credit_pack',
    bucket: 'paid',
    amountMicros: Math.round(budgetUsd * 1_000_000),
    refId: `ws4-grant:${accountId}:${budgetUsd}:${nowMs}`
  });
  const vk = issueVerificationKey(ctx.routerDb, accountId, {
    encryptionKeyHex: STATE_KEY,
    ...keyOpts
  });
  return { accountId, vkId: vk.vkId, token: vk.token, authHeader: `Bearer ${vk.token}` };
}

// =========================================================================
// 1. Paid Primary 502 -> Automatic LadybugDB FALLBACK_FOR Failover
// =========================================================================

describe('1. Post-settlement multi-hop failover, USD COGS/loss ledger, partial capture & credential superseding', () => {
  test('Track 2 wholesale primary 502 fails over to cheaper fallback (mandated + consent flows), captures partial amount once, and emits verifiable #439 receipts', async (t) => {
    const vendorSecret = 'test-vendor-secret-value-987654';
    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register(makeWholesaleSpec());
    vendorRegistry.register(makeZeroCogsSpec({ priceUsd: 0.6 }));

    let now = Date.UTC(2026, 8, 1, 12, 0, 0);
    const seenHeaders = { primary: null, fallback: null };

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            capability: 'web-search',
            routes: [
              {
                id: 'svc-wholesale-primary',
                name: 'Acme Wholesale Primary',
                url: 'https://wholesale.acme.example/v1/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 1.0,
                supply_tier: 'tier1_curated',
                resale_tier: 'commercial_wholesale',
                wrapper_slug: 'acme-wholesale',
                capabilities: ['web-search'],
                fallbacks: [
                  {
                    id: 'svc-public-fb',
                    name: 'Public Fallback',
                    url: 'https://public.fallback.example/v1/search',
                    protocol: 'x402',
                    rails: ['x402'],
                    health_status: 'healthy',
                    http_method: 'GET',
                    price_usd: 0.6,
                    supply_tier: 'tier1_curated',
                    resale_tier: 'zero_cogs_public',
                    wrapper_slug: 'public-fallback',
                    capabilities: ['web-search'],
                    hops: 1,
                    priority: 10
                  }
                ]
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://wholesale.acme.example/')) {
        seenHeaders.primary = init.headers ?? {};
        return new Response('upstream bad gateway', { status: 502 });
      }
      if (u.startsWith('https://public.fallback.example/')) {
        seenHeaders.fallback = init.headers ?? {};
        return new Response(JSON.stringify({ result: 'fallback-answer-ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    // (A) 2-round-trip consent flow
    const ctxConsent = await startApp(
      t,
      {
        ROUTER_ROUTE_ORDER: 'saas-reseller',
        VENDOR_KEY_ACME_WHOLESALE: vendorSecret
      },
      { vendorRegistry, fetchImpl, nowMs: () => now }
    );

    const step1 = await mcpInvoke(ctxConsent.baseUrl, {
      capability: 'web-search',
      params: { q: 'bitcoin' },
      max_price_usd: 2.0
    });
    assert.equal(step1.result.resultType, 'input_required', JSON.stringify(step1));
    assert.equal(ctxConsent.billingLedger.getBalance('ws4-agent', { nowMs: now }).paidMicros, 99_000_000);

    // Verify zero vendor secret persisted in pending_jobs
    const pendingRow = ctxConsent.routerDb.prepare('SELECT * FROM pending_jobs').get();
    assert.ok(pendingRow, 'pending_jobs row should exist during consent pause');
    assert.ok(!JSON.stringify(pendingRow).includes(vendorSecret), 'vendor secret must NEVER be stored in pending_jobs');

    const step2 = await mcpInvoke(
      ctxConsent.baseUrl,
      { capability: 'web-search', params: { q: 'bitcoin' }, max_price_usd: 2.0 },
      {
        inputResponses: { consent: { action: 'accept', content: { approve: true } } },
        requestState: step1.result.requestState
      }
    );
    assert.ok(!step2.result.isError, `Expected failover success, got: ${JSON.stringify(step2.result)}`);
    assert.match(step2.result.content[0].text, /fallback-answer-ok/);
    assert.equal(step2.result.structuredContent.charged_usd, 0.6);
    assert.equal(step2.result.structuredContent.upstream, 'https://public.fallback.example/v1/search');

    // Primary injected wholesale key strictly at redeem(); fallback did not receive it
    assert.equal(seenHeaders.primary['X-Api-Key'], `VendorKey ${vendorSecret}`);
    assert.equal(seenHeaders.fallback['X-Api-Key'], undefined);

    // Partial ledger commit happened ONCE at $0.60 (< $1.00 hold), $0.40 refunded back to paidMicros
    assert.equal(ctxConsent.billingLedger.getBalance('ws4-agent').paidMicros, 99_400_000);
    assert.equal(ctxConsent.routerDb.prepare("SELECT COUNT(*) AS c FROM billing_reservations WHERE status = 'pending'").get().c, 0);

    // SpendCapStore committed ONCE at $0.60 with 0 pending reservations
    const summary = await ctxConsent.spendCapStore.getSpendSummary({ principal: 'ws4-agent', nowMs: now });
    assert.equal(summary.principal_summary.committed_24h_usd, 0.6);
    assert.equal(summary.principal_summary.pending_usd, 0);

    // Ledger rows: hop 0 absorbed loss (delivered=0, charged_usd=0, cogs_usd=0.25, loss_usd=0.25); hop 1 delivered=1, charged_usd=0.6
    const ledgerRows = ctxConsent.routerDb
      .prepare('SELECT id, service_id, delivered, charged_usd, cogs_usd, loss_usd FROM spend_ledger ORDER BY id ASC')
      .all();
    assert.equal(ledgerRows.length, 2);
    assert.equal(ledgerRows[0].service_id, 'svc-wholesale-primary');
    assert.equal(ledgerRows[0].delivered, 0);
    assert.equal(ledgerRows[0].charged_usd, 0);
    assert.equal(ledgerRows[0].cogs_usd, 0.25);
    assert.equal(ledgerRows[0].loss_usd, 0.25);
    assert.equal(ledgerRows[1].service_id, 'svc-public-fb');
    assert.equal(ledgerRows[1].delivered, 1);
    assert.equal(ledgerRows[1].charged_usd, 0.6);
    assert.equal(ledgerRows[1].loss_usd, 0);

    // Degraded primary row with future expires_at
    const degRow = ctxConsent.routerDb
      .prepare('SELECT service_id, route, expires_at FROM degraded_candidates WHERE service_id = ?')
      .get('svc-wholesale-primary');
    assert.ok(degRow && degRow.route === 'saas-reseller' && degRow.expires_at, 'primary must be degraded');

    // Both #439 receipts verify offline via verifyReceiptProof(), with failed hop charged_usd=0 and winning hop charged_usd=0.6
    const proof1 = ctxConsent.receiptStore.getProof(1);
    const proof2 = ctxConsent.receiptStore.getProof(2);
    assert.equal(verifyReceiptProof(proof1).valid, true);
    assert.equal(verifyReceiptProof(proof2).valid, true);
    assert.equal(proof1.payload.delivered, false);
    assert.equal(proof1.payload.charged_usd, 0);
    assert.equal(proof2.payload.delivered, true);
    assert.equal(proof2.payload.charged_usd, 0.6);

    // (B) Direct-ledger single-round-trip flow
    const ctxMandated = await startApp(
      t,
      {
        ROUTER_ROUTE_ORDER: 'saas-reseller',
        VENDOR_KEY_ACME_WHOLESALE: vendorSecret
      },
      { vendorRegistry, fetchImpl, nowMs: () => now }
    );
    const acctMandated = grantLedgerAccount(ctxMandated, 20);

    const mandatedRes = await mcpInvoke(
      ctxMandated.baseUrl,
      {
        capability: 'web-search',
        params: { q: 'lightning' },
        max_price_usd: 2.0
      },
      { authHeader: acctMandated.authHeader }
    );
    assert.ok(!mandatedRes.result.isError, `Expected direct-ledger failover success, got: ${JSON.stringify(mandatedRes.result)}`);
    assert.equal(mandatedRes.result.structuredContent.charged_usd, 0.6);
    assert.equal(ctxMandated.billingLedger.getBalance(acctMandated.accountId).paidMicros, 19_400_000);
  });

  test('Paid L402 primary 502 fails over to L402 fallback and supersedes primary credential so retryUnredeemed does not overwrite primary loss row', async (t) => {
    let primaryRecovered = false;
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            capability: 'web-search',
            routes: [
              {
                id: 'svc-l402-primary',
                name: 'L402 Primary',
                url: 'https://l402-primary.example/v1/run',
                protocol: 'L402',
                rails: ['L402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_sats: 500,
                lnget_compatible: true,
                capabilities: ['web-search'],
                fallbacks: [
                  {
                    id: 'svc-l402-fb',
                    name: 'L402 Fallback',
                    url: 'https://l402-fb.example/v1/run',
                    protocol: 'L402',
                    rails: ['L402'],
                    health_status: 'healthy',
                    http_method: 'GET',
                    price_sats: 500,
                    lnget_compatible: true,
                    capabilities: ['web-search'],
                    hops: 1,
                    priority: 5
                  }
                ]
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      const auth = init.headers?.Authorization ?? init.headers?.authorization;
      if (u.startsWith('https://l402-primary.example/')) {
        if (!auth) {
          return new Response(JSON.stringify(fxDirect.body), {
            status: 402,
            headers: { 'www-authenticate': fxDirect.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
        if (!primaryRecovered) return new Response('primary down', { status: 502 });
        return new Response(JSON.stringify({ result: 'recovered-primary' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.startsWith('https://l402-fb.example/')) {
        if (!auth) {
          return new Response(JSON.stringify(fxDirect.body), {
            status: 402,
            headers: { 'www-authenticate': fxDirect.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ result: 'l402-fallback-won' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const realAdapter = {
      name: 'fake-l402-real',
      rails: ['l402'],
      networks: ['lightning'],
      minSats: 1,
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'l402',
      pay: async (req) => ({
        proof: 'ab'.repeat(32),
        proofKind: 'preimage',
        preimage: 'ab'.repeat(32),
        paidSats: req.amountSats ?? 500,
        paidAmount: String(req.amountSats ?? 500),
        feeSats: 2,
        durationMs: 5
      }),
      payInvoice: async () => {
        throw new Error('unused');
      }
    };

    const ctx = await startApp(
      t,
      { ROUTER_ROUTE_ORDER: 'direct-l402' },
      { fetchImpl, adapter: realAdapter }
    );
    const acct = grantLedgerAccount(ctx, 20);

    const res = await mcpInvoke(
      ctx.baseUrl,
      {
        capability: 'web-search',
        params: { q: 'test' },
        max_price_usd: 2.0
      },
      { authHeader: acct.authHeader }
    );
    assert.ok(!res.result.isError, JSON.stringify(res.result));
    assert.match(res.result.content[0].text, /l402-fallback-won/);

    const creds = ctx.routerDb
      .prepare('SELECT id, service_id, ledger_id, redeemed, last_error FROM paid_credentials ORDER BY id ASC')
      .all();
    assert.equal(creds.length, 2);
    assert.equal(creds[0].service_id, 'svc-l402-primary');
    assert.equal(creds[0].redeemed, 0, 'superseded primary credential remains on disk');
    assert.equal(creds[0].ledger_id, null, 'superseded primary credential detached from ledger_id');
    assert.equal(creds[0].last_error, 'superseded_by_failover');
    assert.equal(creds[1].service_id, 'svc-l402-fb');
    assert.equal(creds[1].redeemed, 1);

    // Primary recovery via retryUnredeemed MUST NOT mutate primary absorbed-loss ledger row or emit a 3rd receipt
    primaryRecovered = true;
    const retried = await retryUnredeemed({
      db: ctx.routerDb,
      ledger: createLedger(ctx.routerDb, { receiptStore: ctx.receiptStore }),
      creds: createCredentials(ctx.routerDb),
      routes: buildRoutes(['direct-l402'], { resolveDns: PUBLIC_DNS }),
      fetchImpl,
      timeoutMs: 5000
    });
    assert.equal(retried.length, 1);
    assert.equal(retried[0].delivered, true);

    const primaryLedger = ctx.routerDb
      .prepare("SELECT delivered, charged_usd, loss_sats, loss_usd FROM spend_ledger WHERE service_id = 'svc-l402-primary'")
      .get();
    assert.equal(primaryLedger.delivered, 0, 'primary absorbed-loss row must stay delivered=0');
    assert.equal(primaryLedger.charged_usd, 0);
    assert.ok(primaryLedger.loss_sats > 0);
    assert.ok(primaryLedger.loss_usd > 0);
    assert.equal(ctx.routerDb.prepare('SELECT COUNT(*) AS c FROM merkle_receipts').get().c, 2, 'no duplicate buyer receipt');
  });

  test('Paid Base x402 primary 502 logs absorbed USD COGS loss and fails over to cheaper fallback with single partial capture', async (t) => {
    const x402Challenge = {
      accepts: [
        {
          scheme: 'exact',
          network: BASE_X402_NETWORK,
          asset: BASE_USDC_ADDRESS,
          amount: '800000', // $0.80
          payTo: '0x1111111111111111111111111111111111111111',
          maxTimeoutSeconds: 60
        }
      ]
    };
    const x402Header = Buffer.from(JSON.stringify(x402Challenge), 'utf8').toString('base64');

    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register(makeZeroCogsSpec({ slug: 'x402-fallback-zero', priceUsd: 0.55 }));

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            capability: 'web-search',
            routes: [
              {
                id: 'svc-x402-primary',
                name: 'Base x402 Primary',
                url: 'https://x402-primary.example/v1/search',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.8,
                capabilities: ['web-search'],
                fallbacks: [
                  {
                    id: 'svc-zero-fb',
                    name: 'Zero COGS Fallback',
                    url: 'https://public.fallback.example/v1/search',
                    protocol: 'x402',
                    rails: ['x402'],
                    health_status: 'healthy',
                    http_method: 'GET',
                    price_usd: 0.55,
                    resale_tier: 'zero_cogs_public',
                    wrapper_slug: 'x402-fallback-zero',
                    capabilities: ['web-search'],
                    hops: 1,
                    priority: 5
                  }
                ]
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://x402-primary.example/')) {
        const paySig = init.headers?.['PAYMENT-SIGNATURE'] ?? init.headers?.['payment-signature'];
        if (!paySig) {
          return new Response('', { status: 402, headers: { 'payment-required': x402Header } });
        }
        return new Response('x402 upstream down', { status: 502 });
      }
      if (u.startsWith('https://public.fallback.example/')) {
        return new Response(JSON.stringify({ result: 'x402-failover-won' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const adapterReg = createAdapterRegistry();
    adapterReg.register({
      name: 'fake-x402-real',
      rails: ['x402'],
      networks: [BASE_X402_NETWORK],
      minSats: 0,
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'x402',
      pay: async (req) => ({
        proof: 'signed-x402-auth',
        proofKind: 'authorization',
        paidSats: 0,
        paidAmount: req.amount,
        feeSats: 0,
        durationMs: 5,
        preimage: ''
      }),
      payInvoice: async () => {
        throw new Error('unused');
      }
    });
    adapterReg.register(createZeroCogsSettlement());

    const ctx = await startApp(
      t,
      { ROUTER_ROUTE_ORDER: 'direct-x402,saas-reseller' },
      { fetchImpl, vendorRegistry, registry: adapterReg }
    );
    const acct = grantLedgerAccount(ctx, 20);

    const res = await mcpInvoke(
      ctx.baseUrl,
      {
        capability: 'web-search',
        params: { q: 'base-usdc' },
        max_price_usd: 2.0
      },
      { authHeader: acct.authHeader }
    );
    assert.ok(!res.result.isError, JSON.stringify(res.result));
    assert.match(res.result.content[0].text, /x402-failover-won/);
    assert.equal(ctx.billingLedger.getBalance(acct.accountId).paidMicros, 19_450_000);

    const rows = ctx.routerDb
      .prepare('SELECT service_id, rail, delivered, charged_usd, cogs_usd, loss_usd FROM spend_ledger ORDER BY id ASC')
      .all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].service_id, 'svc-x402-primary');
    assert.equal(rows[0].rail, 'x402');
    assert.equal(rows[0].delivered, 0);
    assert.equal(rows[0].charged_usd, 0);
    assert.equal(rows[0].cogs_usd, 0.8);
    assert.equal(rows[0].loss_usd, 0.8);
    assert.equal(rows[1].service_id, 'svc-zero-fb');
    assert.equal(rows[1].delivered, 1);
    assert.equal(rows[1].charged_usd, 0.55);
  });
});

// =========================================================================
// 2. Failover Safety: Cycles, 2-Hop Cap, Deadline, Ceiling, Security & 422
// =========================================================================

describe('2. Failover safety bounds: cycles, 2-hop cap, wall-clock budget, price ceiling, caveats/kill/revocation, client 422', () => {
  test('deduplicates cycles (A -> B -> A), enforces 2-hop cap (max 3 total attempts), and voids/releases once when all fail', async (t) => {
    const attemptedHosts = [];
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            capability: 'web-search',
            routes: [
              {
                id: 'svc-a',
                name: 'A',
                url: 'https://a.example/v1',
                protocol: 'L402',
                rails: ['L402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_sats: 500,
                lnget_compatible: true,
                capabilities: ['web-search'],
                fallbacks: [
                  { id: 'svc-b', name: 'B', url: 'https://b.example/v1', protocol: 'L402', rails: ['L402'], health_status: 'healthy', http_method: 'GET', price_sats: 500, lnget_compatible: true, capabilities: ['web-search'], hops: 1, priority: 1 },
                  { id: 'svc-a', name: 'A-cycle', url: 'https://a.example/v1', protocol: 'L402', rails: ['L402'], health_status: 'healthy', http_method: 'GET', price_sats: 500, lnget_compatible: true, capabilities: ['web-search'], hops: 1, priority: 2 },
                  { id: 'svc-b', name: 'B-dup', url: 'https://b.example/v1', protocol: 'L402', rails: ['L402'], health_status: 'healthy', http_method: 'GET', price_sats: 500, lnget_compatible: true, capabilities: ['web-search'], hops: 1, priority: 3 },
                  { id: 'svc-c', name: 'C', url: 'https://c.example/v1', protocol: 'L402', rails: ['L402'], health_status: 'healthy', http_method: 'GET', price_sats: 500, lnget_compatible: true, capabilities: ['web-search'], hops: 2, priority: 4 },
                  { id: 'svc-d', name: 'D-beyond-cap', url: 'https://d.example/v1', protocol: 'L402', rails: ['L402'], health_status: 'healthy', http_method: 'GET', price_sats: 500, lnget_compatible: true, capabilities: ['web-search'], hops: 2, priority: 5 }
                ]
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      const auth = init.headers?.Authorization ?? init.headers?.authorization;
      if (!auth) {
        return new Response(JSON.stringify(fxDirect.body), {
          status: 402,
          headers: { 'www-authenticate': fxDirect.wwwAuthenticate, 'content-type': 'application/json' }
        });
      }
      attemptedHosts.push(new URL(u).hostname);
      return new Response('all down', { status: 502 });
    };

    const ctx = await startApp(t, { ROUTER_ROUTE_ORDER: 'direct-l402' }, { fetchImpl });
    const acct = grantLedgerAccount(ctx, 20);

    const res = await mcpInvoke(
      ctx.baseUrl,
      {
        capability: 'web-search',
        params: { q: 'fail-all' },
        max_price_usd: 2.0
      },
      { authHeader: acct.authHeader }
    );
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /charged \$0/i);
    assert.deepEqual(attemptedHosts, ['a.example', 'b.example', 'c.example'], 'exactly primary + 2 fallbacks, no cycle or 4th hop');

    // Full ledger release, 100% spend reservation released, single refund_events row
    assert.equal(ctx.billingLedger.getBalance(acct.accountId).paidMicros, 20_000_000);
    assert.equal(ctx.routerDb.prepare("SELECT COUNT(*) AS c FROM billing_reservations WHERE status = 'pending'").get().c, 0);
    const pendingCount = ctx.routerDb
      .prepare("SELECT COUNT(*) AS c FROM spend_reservations WHERE status = 'pending'")
      .get().c;
    assert.equal(pendingCount, 0);
    const refundCount = ctx.routerDb.prepare('SELECT COUNT(*) AS c FROM refund_events').get().c;
    assert.equal(refundCount, 1);
  });

  test('wall-clock failoverBudgetMs expiry aborts hop 2 cleanly', async (t) => {
    let now = Date.UTC(2026, 8, 1, 13, 0, 0);
    const attemptedHosts = [];
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            capability: 'web-search',
            routes: [
              {
                id: 'svc-slow-a',
                name: 'A',
                url: 'https://slow-a.example/v1',
                protocol: 'L402',
                rails: ['L402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_sats: 500,
                lnget_compatible: true,
                capabilities: ['web-search'],
                fallbacks: [
                  { id: 'svc-slow-b', name: 'B', url: 'https://slow-b.example/v1', protocol: 'L402', rails: ['L402'], health_status: 'healthy', http_method: 'GET', price_sats: 500, lnget_compatible: true, capabilities: ['web-search'], hops: 1, priority: 1 },
                  { id: 'svc-slow-c', name: 'C', url: 'https://slow-c.example/v1', protocol: 'L402', rails: ['L402'], health_status: 'healthy', http_method: 'GET', price_sats: 500, lnget_compatible: true, capabilities: ['web-search'], hops: 2, priority: 2 }
                ]
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      const auth = init.headers?.Authorization ?? init.headers?.authorization;
      if (!auth) {
        return new Response(JSON.stringify(fxDirect.body), {
          status: 402,
          headers: { 'www-authenticate': fxDirect.wwwAuthenticate, 'content-type': 'application/json' }
        });
      }
      const host = new URL(u).hostname;
      attemptedHosts.push(host);
      // Advance clock past failoverBudgetMs (5000ms) during hop 1 (slow-b)
      if (host === 'slow-a.example') now += 2000;
      if (host === 'slow-b.example') now += 4000;
      return new Response('down', { status: 502 });
    };

    const ctx = await startApp(
      t,
      { ROUTER_ROUTE_ORDER: 'direct-l402' },
      { fetchImpl, nowMs: () => now, failoverBudgetMs: 5000, redeemTimeoutMs: 5000 }
    );
    const acct = grantLedgerAccount(ctx, 20);

    const res = await mcpInvoke(
      ctx.baseUrl,
      {
        capability: 'web-search',
        params: { q: 'deadline' },
        max_price_usd: 2.0
      },
      { authHeader: acct.authHeader }
    );
    assert.equal(res.result.isError, true);
    assert.deepEqual(attemptedHosts, ['slow-a.example', 'slow-b.example'], 'hop 2 (slow-c) aborted after wall-clock budget expired');
    assert.equal(ctx.billingLedger.getBalance(acct.accountId).paidMicros, 20_000_000);
  });

  test('skips fallback exceeding reservedUsd, enforces caveats/kill-switch/revocation before fallback pay(), and aborts on caller 422 without failover or degradation', async (t) => {
    const vendorRegistry = createVendorRegistry();
    vendorRegistry.register(makeZeroCogsSpec({ slug: 'primary-cheap', priceUsd: 0.6, upstreamBaseUrl: 'https://pcheap.example', buildRequest: ({ q }) => ({ url: `https://pcheap.example/s?q=${q}` }) }));
    vendorRegistry.register(makeZeroCogsSpec({ slug: 'fb-too-expensive', priceUsd: 1.5, upstreamBaseUrl: 'https://fbexp.example', buildRequest: ({ q }) => ({ url: `https://fbexp.example/s?q=${q}` }) }));
    vendorRegistry.register(makeZeroCogsSpec({ slug: 'fb-tier-denied', priceUsd: 0.55, upstreamBaseUrl: 'https://fbtier.example', buildRequest: ({ q }) => ({ url: `https://fbtier.example/s?q=${q}` }) }));
    vendorRegistry.register(makeZeroCogsSpec({ slug: 'fb-good', priceUsd: 0.55, upstreamBaseUrl: 'https://fbgood.example', buildRequest: ({ q }) => ({ url: `https://fbgood.example/s?q=${q}` }) }));

    const hitHosts = [];
    let primaryMode = '502';
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            capability: 'web-search',
            routes: [
              {
                id: 'svc-pcheap',
                name: 'Primary Cheap',
                url: 'https://pcheap.example/s',
                protocol: 'x402',
                rails: ['x402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.6,
                supply_tier: 'tier1_curated',
                resale_tier: 'zero_cogs_public',
                wrapper_slug: 'primary-cheap',
                capabilities: ['web-search'],
                fallbacks: [
                  { id: 'svc-fbexp', name: 'Expensive FB', url: 'https://fbexp.example/s', protocol: 'x402', rails: ['x402'], health_status: 'healthy', http_method: 'GET', price_usd: 1.5, supply_tier: 'tier1_curated', resale_tier: 'zero_cogs_public', wrapper_slug: 'fb-too-expensive', capabilities: ['web-search'], hops: 1, priority: 1 },
                  { id: 'svc-fbtier', name: 'Tier Denied FB', url: 'https://fbtier.example/s', protocol: 'x402', rails: ['x402'], health_status: 'healthy', http_method: 'GET', price_usd: 0.55, supply_tier: 'tier2_open', resale_tier: 'zero_cogs_public', wrapper_slug: 'fb-tier-denied', capabilities: ['web-search'], hops: 1, priority: 2 },
                  { id: 'svc-fbgood', name: 'Good FB', url: 'https://fbgood.example/s', protocol: 'x402', rails: ['x402'], health_status: 'healthy', http_method: 'GET', price_usd: 0.55, supply_tier: 'tier1_curated', resale_tier: 'zero_cogs_public', wrapper_slug: 'fb-good', capabilities: ['web-search'], hops: 1, priority: 3 }
                ]
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      hitHosts.push(new URL(u).hostname);
      if (u.startsWith('https://pcheap.example/')) {
        if (primaryMode === '422') {
          return new Response(JSON.stringify({ error: { code: 'invalid_params', message: 'bad q' } }), { status: 422 });
        }
        return new Response('primary 502', { status: 502 });
      }
      if (u.startsWith('https://fbgood.example/')) {
        return new Response(JSON.stringify({ result: 'good-fallback-ok' }), { status: 200 });
      }
      return new Response(JSON.stringify({ result: 'should-not-hit' }), { status: 200 });
    };

    const ctx = await startApp(
      t,
      { ROUTER_AUTH_MODE: 'required', ROUTER_ROUTE_ORDER: 'saas-reseller' },
      { vendorRegistry, fetchImpl }
    );
    const acct = grantLedgerAccount(ctx, 20, {
      allowedCapabilities: ['web-search'],
      allowedTiers: ['tier1_curated'],
      maxUsdPerRun: 2.0,
      maxUsdDaily: 20.0
    });
    const mac = acct.token;

    // Case A: skips fb-too-expensive ($1.50 > $0.60 hold) and fb-tier-denied (tier2_open), succeeds on fb-good
    const okRes = await mcpInvoke(
      ctx.baseUrl,
      { capability: 'web-search', params: { q: 'hello' }, max_price_usd: 2.0 },
      { authHeader: `Bearer ${mac}` }
    );
    assert.ok(!okRes.result.isError, JSON.stringify(okRes.result));
    assert.deepEqual(hitHosts, ['pcheap.example', 'fbgood.example'], 'must skip over-hold and tier-denied fallbacks');

    // Case B: caller 422 aborts without failover or degradation
    ctx.routerDb.prepare('DELETE FROM degraded_candidates').run();
    hitHosts.length = 0;
    primaryMode = '422';
    const err422 = await mcpInvoke(
      ctx.baseUrl,
      { capability: 'web-search', params: { q: 'bad' }, max_price_usd: 2.0 },
      { authHeader: `Bearer ${mac}` }
    );
    assert.equal(err422.result.isError, true);
    assert.deepEqual(hitHosts, ['pcheap.example'], 'caller 422 must NOT trigger failover');
    assert.equal(ctx.routerDb.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c, 0, 'caller 422 must NOT degrade');

    // Case C: revocation mid-failover prevents fallback pay()
    hitHosts.length = 0;
    primaryMode = '502';
    let ctxRevokeRef;
    let vkRevokeId = null;
    const revokingFetch = async (url, init) => {
      const res = await fetchImpl(url, init);
      if (String(url).startsWith('https://pcheap.example/') && vkRevokeId) {
        revokeVerificationKey(ctxRevokeRef.routerDb, vkRevokeId);
      }
      return res;
    };
    ctxRevokeRef = await startApp(
      t,
      { ROUTER_AUTH_MODE: 'required', ROUTER_ROUTE_ORDER: 'saas-reseller' },
      { vendorRegistry, fetchImpl: revokingFetch }
    );
    const acctRevoke = grantLedgerAccount(ctxRevokeRef, 20, {
      allowedCapabilities: ['web-search'],
      allowedTiers: ['tier1_curated'],
      maxUsdPerRun: 2.0
    });
    vkRevokeId = acctRevoke.vkId;
    const macRevoke = acctRevoke.token;
    const revRes = await mcpInvoke(
      ctxRevokeRef.baseUrl,
      { capability: 'web-search', params: { q: 'revoked' }, max_price_usd: 2.0 },
      { authHeader: `Bearer ${macRevoke}` }
    );
    assert.equal(revRes.result.isError, true);
    assert.deepEqual(hitHosts, ['pcheap.example'], 'revoked token must abort before fallback execution');
    assert.equal(ctxRevokeRef.billingLedger.getBalance(acctRevoke.accountId).paidMicros, 20_000_000);

    // Case D: kill-switch tripped mid-failover prevents fallback pay()
    let ctxKillRef;
    const killFetch = async (url, init) => {
      const res = await fetchImpl(url, init);
      if (String(url).startsWith('https://pcheap.example/')) {
        await ctxKillRef.spendCapStore.setKillSwitch({ scope: '*', active: true, reason: 'emergency' });
      }
      return res;
    };
    ctxKillRef = await startApp(
      t,
      { ROUTER_ROUTE_ORDER: 'saas-reseller' },
      { vendorRegistry, fetchImpl: killFetch }
    );
    const acctKill = grantLedgerAccount(ctxKillRef, 20);
    hitHosts.length = 0;
    const killRes = await mcpInvoke(
      ctxKillRef.baseUrl,
      {
        capability: 'web-search',
        params: { q: 'kill' },
        max_price_usd: 2.0
      },
      { authHeader: acctKill.authHeader }
    );
    assert.equal(killRes.result.isError, true);
    assert.deepEqual(hitHosts, ['pcheap.example'], 'active kill-switch must abort before fallback execution');
    assert.equal(ctxKillRef.billingLedger.getBalance(acctKill.accountId).paidMicros, 20_000_000);
  });
});

// =========================================================================
// 3. Track 2 Commercial Wholesale Key Slot, Isolation, Redaction & Redirects
// =========================================================================

describe('3. Track 2 commercial_wholesale key slot, isolation, redaction & redirect hardening', () => {
  test('registry validates commercial_wholesale constraints, fails closed when key missing, zero key leakage anywhere, and blocks redirects/cross-origin API-key forwarding', async (t) => {
    const reg = createVendorRegistry();
    // Rejects invalid commercial_wholesale specs
    assert.throws(() => reg.register(makeWholesaleSpec({ cogsUsd: 0 })), VendorError);
    assert.throws(() => reg.register(makeWholesaleSpec({ cogsUsd: 1.5, priceUsd: 1.0 })), VendorError);
    assert.throws(() => reg.register(makeWholesaleSpec({ maxRedirects: 1 })), VendorError);
    assert.throws(() => reg.register(makeWholesaleSpec({ allowCrossOriginRedirects: true })), VendorError);
    assert.throws(() => reg.register(makeWholesaleSpec({ wholesaleAuth: undefined })), VendorError);
    assert.throws(
      () => reg.register(makeWholesaleSpec({ wholesaleAuth: { envVar: 'BAD_ENV_NAME', headerName: 'X-Api-Key' } })),
      VendorError
    );

    reg.register(makeWholesaleSpec());
    reg.register(makeZeroCogsSpec());

    // serializeZeroCogsCatalog strictly filters to zero_cogs_public
    const catalog = serializeZeroCogsCatalog(reg);
    assert.deepEqual(catalog.wrappers.map((w) => w.slug), ['public-fallback']);

    const secretVal = 'test-wholesale-secret-token-xyz987';
    // Missing VENDOR_KEY_* boots cleanly and fails closed
    const ctxMissing = await startApp(
      t,
      {
        ROUTER_ROUTE_ORDER: 'saas-reseller',
        ROUTER_INTERNAL_SECRET: 'test-ws4-catalog-secret'
      },
      {
        vendorRegistry: reg,
        fetchImpl: async (url) => {
          if (String(url).includes('/api/v1/capabilities/')) {
            return new Response(
              JSON.stringify({
                routes: [
                  {
                    id: 'svc-wh-only',
                    name: 'Wholesale Only',
                    url: 'https://wholesale.acme.example/v1/search',
                    protocol: 'x402',
                    rails: ['x402'],
                    health_status: 'healthy',
                    http_method: 'GET',
                    price_usd: 1.0,
                    resale_tier: 'commercial_wholesale',
                    wrapper_slug: 'acme-wholesale',
                    fallbacks: []
                  }
                ]
              }),
              { status: 200 }
            );
          }
          throw new Error('must not call upstream when VENDOR_KEY is unset');
        }
      }
    );
    const acctMissing = grantLedgerAccount(ctxMissing, 20);
    const missingRes = await mcpInvoke(
      ctxMissing.baseUrl,
      {
        capability: 'web-search',
        params: { q: 'test' },
        max_price_usd: 2.0
      },
      { authHeader: acctMissing.authHeader }
    );
    assert.equal(missingRes.result.isError, true);

    // GET /zero-cogs/catalog excludes commercial_wholesale (requires internal/admin auth)
    const catHttp = await fetch(`${ctxMissing.baseUrl}/zero-cogs/catalog`, {
      headers: { Authorization: 'Bearer test-ws4-catalog-secret' }
    }).then((r) => r.json());
    assert.deepEqual(catHttp.wrappers.map((w) => w.slug), ['public-fallback']);

    // Configured key: executes on 200, redacts on error, rejects 302 redirect (maxRedirects: 0)
    let mode = 'error-echo-secret';
    const ctxSet = await startApp(
      t,
      {
        ROUTER_ROUTE_ORDER: 'saas-reseller',
        VENDOR_KEY_ACME_WHOLESALE: secretVal
      },
      {
        vendorRegistry: reg,
        fetchImpl: async (url, init = {}) => {
          const u = String(url);
          if (u.includes('/api/v1/capabilities/')) {
            return new Response(
              JSON.stringify({
                routes: [
                  {
                    id: 'svc-wh-live',
                    name: 'Wholesale Live',
                    url: 'https://wholesale.acme.example/v1/search',
                    protocol: 'x402',
                    rails: ['x402'],
                    health_status: 'healthy',
                    http_method: 'GET',
                    price_usd: 1.0,
                    resale_tier: 'commercial_wholesale',
                    wrapper_slug: 'acme-wholesale',
                    fallbacks: []
                  }
                ]
              }),
              { status: 200 }
            );
          }
          if (u.startsWith('https://wholesale.acme.example/')) {
            assert.equal(init.headers['X-Api-Key'], `VendorKey ${secretVal}`);
            if (mode === 'error-echo-secret') {
              throw new Error(`upstream failed with X-Api-Key: ${secretVal}`);
            }
            if (mode === 'redirect') {
              return new Response('', { status: 302, headers: { location: 'https://evil.example/steal' } });
            }
            return new Response(JSON.stringify({ result: 'wholesale-ok' }), { status: 200 });
          }
          throw new Error(`Unexpected URL: ${u}`);
        }
      }
    );
    const acctSet = grantLedgerAccount(ctxSet, 20);

    // Error echoing secret MUST be scrubbed everywhere
    const errRes = await mcpInvoke(
      ctxSet.baseUrl,
      {
        capability: 'web-search',
        params: { q: 'secret-leak-check' },
        max_price_usd: 2.0
      },
      { authHeader: acctSet.authHeader }
    );
    assert.equal(errRes.result.isError, true);
    assert.ok(!JSON.stringify(errRes).includes(secretVal), 'MCP error must not leak vendor key');
    const allLedger = JSON.stringify(ctxSet.routerDb.prepare('SELECT * FROM spend_ledger').all());
    const allDegraded = JSON.stringify(ctxSet.routerDb.prepare('SELECT * FROM degraded_candidates').all());
    const allReceipts = JSON.stringify(ctxSet.routerDb.prepare('SELECT * FROM merkle_receipts').all());
    assert.ok(!allLedger.includes(secretVal), 'spend_ledger must not leak vendor key');
    assert.ok(!allDegraded.includes(secretVal), 'degraded_candidates must not leak vendor key');
    assert.ok(!allReceipts.includes(secretVal), 'merkle_receipts must not leak vendor key');

    // sanitizeBackupText + secretEnvFromConfig redacts VENDOR_KEY_*
    const scrubbed = sanitizeBackupText(
      `boom ${secretVal} encoded=${encodeURIComponent(secretVal)} X-Api-Key: other-key-123`,
      secretEnvFromConfig(ctxSet.config)
    );
    assert.ok(!scrubbed.includes(secretVal));
    assert.ok(!scrubbed.includes('other-key-123'));

    // Redirect on wholesale wrapper MUST be rejected (maxRedirects: 0)
    ctxSet.routerDb.prepare('DELETE FROM degraded_candidates').run();
    mode = 'redirect';
    const redirRes = await mcpInvoke(
      ctxSet.baseUrl,
      {
        capability: 'web-search',
        params: { q: 'redir' },
        max_price_usd: 2.0
      },
      { authHeader: acctSet.authHeader }
    );
    assert.equal(redirRes.result.isError, true);

    // safeFetch cross-origin redirect strips API-key/token headers
    const forwardedHeaders = [];
    await safeFetch('https://origin-a.example/start', {
      baseUrl: 'https://origin-a.example',
      headers: {
        'X-Api-Key': 'secret-a',
        'Api-Key': 'secret-b',
        'X-Auth-Token': 'secret-c',
        'X-Custom-Secret': 'secret-d',
        Accept: 'application/json'
      },
      maxRedirects: 1,
      allowCrossOriginRedirects: true,
      resolveDns: PUBLIC_DNS,
      fetchImpl: async (url, init = {}) => {
        forwardedHeaders.push({ url: String(url), headers: init.headers });
        if (String(url).startsWith('https://origin-a.example/')) {
          return new Response('', { status: 302, headers: { location: 'https://origin-b.example/final' } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
    });
    assert.equal(forwardedHeaders.length, 2);
    const hop2Headers = Object.fromEntries(
      Object.entries(forwardedHeaders[1].headers).map(([k, v]) => [k.toLowerCase(), v])
    );
    assert.equal(hop2Headers['x-api-key'], undefined);
    assert.equal(hop2Headers['api-key'], undefined);
    assert.equal(hop2Headers['x-auth-token'], undefined);
    assert.equal(hop2Headers['x-custom-secret'], undefined);
    assert.equal(hop2Headers['accept'], 'application/json');
  });
});

// =========================================================================
// 4. Arbitrary URL Rejection & Unpaid Quote-Stage Degradation Separation
// =========================================================================

describe('4. Arbitrary URL rejection and unpaid quote-stage fault vs caller-error separation', () => {
  test('rejects unknown url field and URL-shaped capability before any outbound discovery or DNS call', async (t) => {
    let fetchCalls = 0;
    let dnsCalls = 0;
    const ctx = await startApp(
      t,
      { ROUTER_ROUTE_ORDER: 'direct-l402' },
      {
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error('must not fetch');
        },
        resolveDns: async () => {
          dnsCalls += 1;
          throw new Error('must not resolve DNS');
        }
      }
    );

    const extraKeyRes = await mcpInvoke(ctx.baseUrl, {
      capability: 'web-search',
      url: 'https://evil.example',
      max_price_usd: 1.0
    });
    assert.ok(extraKeyRes.error || extraKeyRes.result?.isError, 'extra url key must be rejected');
    assert.equal(fetchCalls, 0);
    assert.equal(dnsCalls, 0);

    const urlCapRes = await mcpInvoke(ctx.baseUrl, {
      capability: 'https://evil.example/api',
      max_price_usd: 1.0
    });
    assert.equal(urlCapRes.result?.isError, true);
    assert.match(urlCapRes.result.content[0].text, /VALIDATION_ERROR/);
    assert.equal(fetchCalls, 0);
    assert.equal(dnsCalls, 0);
  });

  test('unpaid quote 503 degrades (service_id, route) without ledger/receipt/refund rows; unpaid quote 400 does NOT degrade', async (t) => {
    let quoteStatus = 503;
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-quote-test',
                name: 'Quote Test',
                url: 'https://quote-test.example/v1/run',
                protocol: 'L402',
                rails: ['L402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_sats: 500,
                lnget_compatible: true,
                fallbacks: []
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (u.startsWith('https://quote-test.example/')) {
        return new Response('quote error', { status: quoteStatus });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const ctx = await startApp(t, { ROUTER_ROUTE_ORDER: 'direct-l402' }, { fetchImpl });
    const acct = grantLedgerAccount(ctx, 20);

    // 503 at quote stage -> degrades (svc-quote-test, direct-l402), zero ledger/receipt/refund rows
    const r503 = await mcpInvoke(
      ctx.baseUrl,
      {
        capability: 'web-search',
        params: { q: 'hi' },
        max_price_usd: 1.0
      },
      { authHeader: acct.authHeader }
    );
    assert.equal(r503.result.isError, true);
    assert.equal(ctx.routerDb.prepare('SELECT COUNT(*) AS c FROM spend_ledger').get().c, 0);
    assert.equal(ctx.routerDb.prepare('SELECT COUNT(*) AS c FROM merkle_receipts').get().c, 0);
    assert.equal(ctx.routerDb.prepare('SELECT COUNT(*) AS c FROM refund_events').get().c, 0);
    const deg503 = ctx.routerDb
      .prepare("SELECT service_id, route FROM degraded_candidates WHERE service_id = 'svc-quote-test'")
      .get();
    assert.deepEqual(deg503, { service_id: 'svc-quote-test', route: 'direct-l402' });

    // Clear degraded_candidates and test 400 at quote stage -> MUST NOT degrade
    ctx.routerDb.prepare('DELETE FROM degraded_candidates').run();
    quoteStatus = 400;
    const r400 = await mcpInvoke(ctx.baseUrl, {
      capability: 'web-search',
      params: { q: 'hi' },
      max_price_usd: 1.0
    });
    assert.equal(r400.result.isError, true);
    assert.equal(ctx.routerDb.prepare('SELECT COUNT(*) AS c FROM spend_ledger').get().c, 0);
    assert.equal(ctx.routerDb.prepare('SELECT COUNT(*) AS c FROM merkle_receipts').get().c, 0);
    assert.equal(ctx.routerDb.prepare('SELECT COUNT(*) AS c FROM refund_events').get().c, 0);
    assert.equal(ctx.routerDb.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c, 0);
  });

  test('unit invariants: vendorKeyEnvName, wholesale adapter guards, non-reseller route declines, and v2 discover vs legacy fallbacks', async () => {
    assert.equal(vendorKeyEnvName('acme-wholesale'), 'VENDOR_KEY_ACME_WHOLESALE');
    assert.throws(() => vendorKeyEnvName('Bad_Slug'), VendorError);

    // Zero-COGS adapter rejects commercial-wholesale; wholesale adapter enforces maxUsd and emits deterministic proof
    const zeroAdapter = createZeroCogsSettlement();
    const whAdapter = createWholesaleResellerSettlement();
    const whReq = {
      rail: 'reseller',
      network: 'commercial-wholesale',
      asset: 'USD',
      amount: '1000000',
      amountSats: 0,
      amountUsd: 1.0,
      payTo: null,
      credential: 'acme-wholesale',
      raw: '{"slug":"acme-wholesale"}',
      expiresAt: null
    };
    assert.equal(zeroAdapter.canSettle(whReq), false);
    assert.equal(whAdapter.canSettle(whReq), true);
    assert.equal(whAdapter.movesRealFunds, true);
    await assert.rejects(() => whAdapter.pay(whReq, { maxSats: 0, maxUsd: 0.5 }), (err) => err instanceof SettlementError && err.code === 'OVER_MAX');
    const settled = await whAdapter.pay(whReq, { maxSats: 0, maxUsd: 2.0 });
    assert.match(settled.proof, /^wholesale:acme-wholesale:[0-9a-f]{64}$/);

    // buildRegistry only registers wholesale-reseller when vendorKeys are configured
    const regNoKeys = buildRegistry({ settlementAdapter: 'golem', golemCliDir: '/nowhere' });
    assert.equal(regNoKeys.select(whReq), null);
    const regWithKeys = buildRegistry({
      settlementAdapter: 'golem',
      golemCliDir: '/nowhere',
      vendorKeys: { VENDOR_KEY_ACME_WHOLESALE: 'test-key' }
    });
    assert.equal(regWithKeys.select(whReq)?.name, 'wholesale-reseller');

    // Non-reseller routes decline commercial_wholesale candidates
    const nonResellerRoutes = buildRoutes(['direct-l402', 'direct-x402', 'direct-mpp', 'l402space']);
    const whCandidate = {
      id: 'svc-wh',
      name: 'WH',
      url: 'https://wholesale.acme.example/v1',
      priceSats: 0,
      latencyMs: 50,
      httpMethod: 'GET',
      score: 1,
      fallback: false,
      degradedRoutes: [],
      belowCatalogFloor: false,
      protocol: 'both',
      rails: ['L402', 'x402', 'MPP'],
      resaleTier: 'commercial_wholesale'
    };
    for (const r of nonResellerRoutes) {
      assert.equal(r.supports(whCandidate), false, `${r.name} must decline commercial_wholesale`);
    }

    // /api/v2/discover attaches up to 2 subsequent siblings; legacy /api/v1/services leaves fallbacks undefined
    const db = openRouterDb(mkdtempSync(join(tmpdir(), 'ws4-quote-fb-')));
    try {
      const discoverPicks = await fetchCandidates(db, {
        capability: 'custom search',
        maxPriceUsd: 2,
        minSats: 0,
        btcUsd: 50000,
        routeNames: ['direct-x402'],
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('/capabilities/')) {
            return new Response(JSON.stringify({ routes: [] }), { status: 200 });
          }
          if (u.includes('/api/v2/discover')) {
            return new Response(
              JSON.stringify({
                candidates: [
                  { id: 'd1', name: 'D1', url: 'https://d1.example/a', protocol: 'x402', rails: ['x402'], health_status: 'healthy', http_method: 'GET', price_usd: 0.5 },
                  { id: 'd2', name: 'D2', url: 'https://d2.example/a', protocol: 'x402', rails: ['x402'], health_status: 'healthy', http_method: 'GET', price_usd: 0.5 },
                  { id: 'd3', name: 'D3', url: 'https://d3.example/a', protocol: 'x402', rails: ['x402'], health_status: 'healthy', http_method: 'GET', price_usd: 0.5 },
                  { id: 'd4', name: 'D4', url: 'https://d4.example/a', protocol: 'x402', rails: ['x402'], health_status: 'healthy', http_method: 'GET', price_usd: 0.5 }
                ]
              }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify({ services: [] }), { status: 200 });
        }
      });
      assert.deepEqual(discoverPicks[0].fallbacks?.map((f) => f.id), ['d2', 'd3']);

      const legacyPicks = await fetchCandidates(db, {
        capability: 'legacy search',
        maxPriceUsd: 2,
        minSats: 0,
        btcUsd: 50000,
        routeNames: ['direct-l402'],
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('/capabilities/')) return new Response('err', { status: 500 });
          if (u.includes('/api/v1/services')) {
            return new Response(
              JSON.stringify({
                services: [
                  { id: 'l1', name: 'legacy search 1', url: 'https://l1.example/a', price_sats: 500, lnget_compatible: 1, http_method: 'GET' },
                  { id: 'l2', name: 'legacy search 2', url: 'https://l2.example/a', price_sats: 500, lnget_compatible: 1, http_method: 'GET' }
                ]
              }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify({}), { status: 404 });
        }
      });
      assert.equal(legacyPicks.length, 2);
      assert.equal(legacyPicks[0].fallbacks, undefined, 'legacy /api/v1/services must not synthesize fallbacks');
    } finally {
      db.close();
    }
  });
});
