import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouterApp } from '../dist/index.js';
import { loadConfig } from '../dist/config.js';
import { openRouterDb } from '../dist/db.js';
import { issueVerificationKey } from '../dist/auth.js';
import { createAdapterRegistry } from '../dist/settlement/index.js';
import { createZeroCogsSettlement } from '../dist/settlement/zero-cogs.js';
import { createDefaultZeroCogsRegistry } from '../dist/vendors/zero-cogs/index.js';
import { matchesProvider, planCanonicalRoute } from '../dist/routes/canonical-routes.js';

const STATE_KEY = 'ef'.repeat(32);
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const FIXED_NOW_MS = Date.UTC(2026, 5, 15, 12, 0, 0); // 2026-06-15T12:00:00.000Z

function makeX402ChallengeHeader(amountMicros) {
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

function makeX402TestRegistry() {
  const registry = createAdapterRegistry();
  registry.register(createZeroCogsSettlement());
  registry.register({
    name: 'test-x402',
    rails: ['x402'],
    networks: ['*'],
    minSats: 0,
    movesRealFunds: true,
    canSettle: (req) => req.rail === 'x402',
    pay: async (req) => ({
      proof: 'test-x402-sig-proof',
      proofKind: 'txhash',
      txHash: '0x' + 'ab'.repeat(32),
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
  return registry;
}

async function startTestRouter(t, { envOverrides = {}, overrides = {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'canonical-fixes-'));
  const cfg = loadConfig({
    ROUTER_STATE_KEY: STATE_KEY,
    ROUTER_DATA_DIR: dataDir,
    ROUTER_AUTH_MODE: 'off',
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

function seedAccountAndKey(router, { accountId = 'acct_' + '11'.repeat(16), paidMicros = 5_000_000 } = {}) {
  const now = FIXED_NOW_MS;
  router.routerDb
    .prepare(
      `INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms)
       VALUES (?, NULL, ?, ?)`
    )
    .run(accountId, now, now);
  router.billingLedger.creditAccount({
    accountId,
    kind: 'credit_pack',
    bucket: 'paid',
    amountMicros: paidMicros,
    refId: `seed-${accountId}-${now}`,
    nowMs: now
  });
  const { token } = issueVerificationKey(router.routerDb, accountId, {
    encryptionKeyHex: router.cfg.stateKeyHex
  });
  return { accountId, token };
}

function makePlanCtx(t, { fetchImpl, nowMs = FIXED_NOW_MS, db: providedDb } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'canonical-plan-'));
  const cfg = loadConfig({
    ROUTER_STATE_KEY: STATE_KEY,
    ROUTER_DATA_DIR: dataDir,
    ROUTER_AUTH_MODE: 'off',
    SETTLEMENT_ADAPTER: 'mock'
  });
  const routerDb = providedDb ?? openRouterDb(join(dataDir, 'router.db'));
  t.after(() => {
    if (!providedDb) routerDb.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const registry = makeX402TestRegistry();
  const vendorRegistry = createDefaultZeroCogsRegistry();
  return {
    deps: {
      config: cfg,
      routerDb,
      registry,
      fetchImpl: fetchImpl ?? (async () => new Response('not found', { status: 404 })),
      btcUsd: async () => 100_000,
      resolveDns: PUBLIC_DNS
    },
    vendorRegistry,
    routeNames: ['direct-x402', 'direct-l402', 'saas-reseller'],
    nowMs
  };
}

function cand(id, name, url, extra = {}) {
  return {
    id,
    name,
    url,
    priceSats: 0,
    priceUsd: 0.01,
    latencyMs: null,
    httpMethod: 'POST',
    score: 1,
    fallback: false,
    degradedRoutes: [],
    belowCatalogFloor: false,
    protocol: 'x402',
    rails: ['x402'],
    capabilities: ['web-scraping'],
    supplyTier: 'tier1_curated',
    privacyTier: 'green',
    ...extra
  };
}

describe('Issue #641: matchesProvider host alias & negative-match invariants', () => {
  test('matches parallelmpp.dev and subdomains for parallel even with UUID id and non-Parallel name', () => {
    assert.equal(
      matchesProvider(
        cand('9a3f1c7e-4b2d-4c11-9e3a-0123456789ab', 'Web Extract Endpoint', 'https://parallelmpp.dev/api/extract'),
        'parallel'
      ),
      true
    );
    assert.equal(
      matchesProvider(
        cand('uuid-sub', 'Extract API', 'https://api.parallelmpp.dev/api/extract'),
        'parallel'
      ),
      true
    );
    assert.equal(
      matchesProvider(
        cand('uuid-dot', 'Extract API', 'https://parallelmpp.dev./api/extract'),
        'parallel'
      ),
      true
    );
  });

  test('preserves negative-match invariants against lookalike/substring hosts', () => {
    assert.equal(matchesProvider(cand('s1', 'Unparalleled', 'https://unparalleled.io/search'), 'parallel'), false);
    assert.equal(matchesProvider(cand('s2', 'Evil Host', 'https://evil-parallelmpp.dev/api/extract'), 'parallel'), false);
    assert.equal(matchesProvider(cand('s3', 'Example', 'https://example.com/search'), 'exa'), false);
    assert.equal(matchesProvider(cand('s4', 'Texas', 'https://texas.gov/search'), 'exa'), false);
    assert.equal(matchesProvider(cand('s5', 'Bravery', 'https://bravery.io/search'), 'brave'), false);
    assert.equal(matchesProvider(cand('s6', 'Firecrawler', 'https://myfirecrawler.io/scrape'), 'firecrawl'), false);
    assert.equal(matchesProvider(cand('s7', 'Rapify', 'https://rapify.io/scrape'), 'apify'), false);
  });
});

describe('Issue #641: web-scrape Exa/Parallel/Tako adapters, schema guards, normalizer, and soft-error failover', () => {
  test('compiles urls:[url] payloads for Exa, Parallel (via parallelmpp.dev), and Tako, and guards every provider branch against incompatible required schemas', async (t) => {
    const fetchImpl = async (url) => {
      if (String(url).includes('/api/v1/capabilities/web-scraping/routes')) {
        return new Response(JSON.stringify({ routes: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response('not found', { status: 404 });
    };

    const ctx = makePlanCtx(t, { fetchImpl });
    const mdPlan = await planCanonicalRoute('web-scrape', { url: 'https://example.org/article', format: 'markdown' }, ctx);
    assert.equal(mdPlan.ok, true);

    const htmlPlan = await planCanonicalRoute('web-scrape', { url: 'https://example.org/article', format: 'html' }, ctx);
    assert.equal(htmlPlan.ok, true);

    const exaCand = cand('exa-contents', 'Exa Contents Extraction', 'https://api.exa.ai/contents', {
      inputSchema: { type: 'object', properties: { urls: { type: 'array' } }, required: ['urls'] }
    });
    const parallelCand = cand('550e8400-e29b-41d4-a716-446655440000', 'Extract Endpoint', 'https://parallelmpp.dev/api/extract', {
      inputSchema: { type: 'object', properties: { urls: { type: 'array' } }, required: ['urls'] }
    });
    const takoCand = cand('tako-contents', 'Tako Contents Extraction', 'https://tako.com/api/mpp/v1/contents', {
      inputSchema: { type: 'object', properties: { urls: { type: 'array' } }, required: ['urls'] }
    });

    const exaMdReq = await mdPlan.resolveCandidateRequest(exaCand);
    assert.equal(exaMdReq?.method, 'POST');
    assert.deepEqual(JSON.parse(exaMdReq.body), { urls: ['https://example.org/article'], text: true });

    const exaHtmlReq = await htmlPlan.resolveCandidateRequest(exaCand);
    assert.deepEqual(JSON.parse(exaHtmlReq.body), {
      urls: ['https://example.org/article'],
      text: { includeHtmlTags: true }
    });

    const parallelReq = await mdPlan.resolveCandidateRequest(parallelCand);
    assert.equal(parallelReq?.method, 'POST');
    assert.deepEqual(JSON.parse(parallelReq.body), { urls: ['https://example.org/article'] });

    const takoReq = await mdPlan.resolveCandidateRequest(takoCand);
    assert.equal(takoReq?.method, 'POST');
    assert.deepEqual(JSON.parse(takoReq.body), { urls: ['https://example.org/article'] });

    // Incompatible required schema guards on every web-scrape provider branch
    const incompatibleBranches = [
      cand('fc-bad', 'Firecrawl', 'https://api.firecrawl.dev/v1/batch', { inputSchema: { required: ['urls'] } }),
      cand('apify-bad', 'Apify', 'https://api.apify.com/v2/other', { inputSchema: { required: ['datasetId'] } }),
      cand('exa-bad', 'Exa', 'https://api.exa.ai/search', { inputSchema: { required: ['query'] } }),
      cand('par-bad', 'Parallel', 'https://parallelmpp.dev/api/responses', { inputSchema: { required: ['input'] } }),
      cand('tako-bad', 'Tako', 'https://tako.com/api/mpp/v1/search', { inputSchema: { required: ['query'] } })
    ];
    for (const c of incompatibleBranches) {
      assert.equal(await mdPlan.resolveCandidateRequest(c), null, `expected null for incompatible ${c.id}`);
    }
  });

  test('normalizeWebScrapeResponse unwraps Exa, Parallel, Tako, empty-string fallthroughs, and empty-results error envelopes', async (t) => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ routes: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    const ctx = makePlanCtx(t, { fetchImpl });
    const plan = await planCanonicalRoute('web-scrape', { url: 'https://example.org/page' }, ctx);
    assert.equal(plan.ok, true);

    // 1. Exa results[0].text
    const exaNorm = plan.normalizeResponse(
      JSON.stringify({
        results: [{ url: 'https://example.org/page', title: 'Exa Title', text: 'Exa body content' }]
      }),
      'exa-contents'
    );
    assert.equal(exaNorm.markdown, 'Exa body content');
    assert.equal(exaNorm.metadata.title, 'Exa Title');
    assert.equal(exaNorm.status, 200);

    // 2. Parallel results[0].full_content
    const parFull = plan.normalizeResponse(
      JSON.stringify({
        results: [{ url: 'https://example.org/page', title: 'Parallel Title', full_content: '# Parallel Doc' }]
      }),
      'parallel-extract'
    );
    assert.equal(parFull.markdown, '# Parallel Doc');
    assert.equal(parFull.metadata.title, 'Parallel Title');

    // 3. Parallel empty-string full_content: "" falls through to excerpts joined by \n\n
    const parExcerpts = plan.normalizeResponse(
      JSON.stringify({
        results: [
          {
            url: 'https://example.org/page',
            full_content: '',
            excerpts: ['  First paragraph  ', '   ', '', 'Second paragraph']
          }
        ]
      }),
      'parallel-extract'
    );
    assert.equal(parExcerpts.markdown, 'First paragraph\n\nSecond paragraph');

    // 4. Empty excerpts: [] falls through to html
    const parHtml = plan.normalizeResponse(
      JSON.stringify({
        results: [{ url: 'https://example.org/page', full_content: '   ', excerpts: [], html: '<p>Fallback HTML</p>' }]
      }),
      'parallel-extract'
    );
    assert.equal(parHtml.markdown, '<p>Fallback HTML</p>');

    // 5. Tako content.text + content.title
    const takoNorm = plan.normalizeResponse(
      JSON.stringify({
        url: 'https://example.org/page',
        content: { title: 'Tako Doc Title', text: 'Cleaned Tako text' }
      }),
      'tako-contents'
    );
    assert.equal(takoNorm.markdown, 'Cleaned Tako text');
    assert.equal(takoNorm.metadata.title, 'Tako Doc Title');

    // 6. Empty results + statuses error envelope does NOT dump raw JSON and propagates httpStatusCode
    const errNorm = plan.normalizeResponse(
      JSON.stringify({
        results: [],
        statuses: [{ id: 'https://example.org/page', status: 'error', error: { tag: 'CRAWL_NOT_FOUND', httpStatusCode: 404 } }]
      }),
      'exa-contents'
    );
    assert.equal(errNorm.markdown, '');
    assert.equal(errNorm.status, 404);
  });

  test('end-to-end paid failover from Exa HTTP 200 soft-error crawl 404 to Parallel Extract bills only Parallel', async (t) => {
    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-scraping/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'exa-contents-x402',
                name: 'Exa Contents Extraction (x402)',
                url: 'https://api.exa.ai/contents',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-scraping'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.01,
                input_schema: { type: 'object', properties: { urls: { type: 'array' } }, required: ['urls'] },
                fallbacks: [
                  {
                    id: '550e8400-e29b-41d4-a716-446655440001',
                    name: 'Web Extract Fallback',
                    url: 'https://parallelmpp.dev/api/extract',
                    protocol: 'x402',
                    rails: ['x402'],
                    capabilities: ['web-scraping'],
                    supply_tier: 'tier1_curated',
                    privacy_tier: 'green',
                    health_status: 'healthy',
                    http_method: 'POST',
                    price_usd: 0.012,
                    input_schema: { type: 'object', properties: { urls: { type: 'array' } }, required: ['urls'] },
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
      if (u === 'https://api.exa.ai/contents') {
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(10_000) } });
        }
        assert.deepEqual(JSON.parse(String(init.body)), { urls: ['https://example.org/target'], text: true });
        return new Response(
          JSON.stringify({
            results: [],
            statuses: [{ id: 'https://example.org/target', status: 'error', error: { tag: 'CRAWL_NOT_FOUND', httpStatusCode: 404 } }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u === 'https://parallelmpp.dev/api/extract') {
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(12_000) } });
        }
        assert.deepEqual(JSON.parse(String(init.body)), { urls: ['https://example.org/target'] });
        return new Response(
          JSON.stringify({
            results: [{ url: 'https://example.org/target', title: 'Parallel Won', full_content: '# Parallel Markdown' }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      envOverrides: { ROUTER_ROUTE_ORDER: 'direct-x402,direct-l402,l402space' },
      overrides: { fetchImpl: mockFetch, registry: makeX402TestRegistry(), nowMs: () => FIXED_NOW_MS }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '21'.repeat(16) });
    const balBefore = router.billingLedger.getBalance(acct.accountId).paidMicros;

    const res = await fetch(`${router.baseUrl}/v1/route/web-scrape`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.org/target', format: 'markdown' })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.provider.service_id, '550e8400-e29b-41d4-a716-446655440001');
    assert.equal(body.data.markdown, '# Parallel Markdown');
    assert.equal(body.data.metadata.title, 'Parallel Won');
    assert.equal(body.data.status, 200);

    // Charged ONLY for Parallel (12_000 * 1.05 = 12_600 micros), $0 for Exa soft-error!
    const balAfter = router.billingLedger.getBalance(acct.accountId).paidMicros;
    assert.equal(body.billing.charged_micros, 12_600);
    assert.equal(balBefore - balAfter, 12_600);
  });
});

describe('Issue #641: company-filings ticker-to-CIK resolution, SEC isolation, LEI validation, and per-DB cache', () => {
  const SAMPLE_TICKERS_JSON = JSON.stringify({
    '0': { cik_str: 1050446, ticker: 'MSTR', title: 'MICROSTRATEGY INC' },
    '1': { cik_str: '1067983', ticker: 'BRK-B', title: 'BERKSHIRE HATHAWAY INC' },
    '2': { cik_str: 9999999, ticker: 'MSTR', title: 'DUPLICATE MUST NOT OVERWRITE' },
    '3': { cik_str: 0, ticker: 'ZERO', title: 'INVALID ZERO CIK' }
  });

  test('resolves numeric & string cik_str for MSTR, mstr, and BRK.B to sec-edgar-submissions first and uses effectiveCik fallback when obj.cik is omitted', async (t) => {
    const seenUrls = [];
    const mockFetch = async (url) => {
      const u = String(url);
      seenUrls.push(u);
      if (u === 'https://www.sec.gov/files/company_tickers.json') {
        return new Response(SAMPLE_TICKERS_JSON, {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u === 'https://data.sec.gov/submissions/CIK0001050446.json') {
        return new Response(
          JSON.stringify({
            name: 'Strategy Inc',
            stateOfIncorporation: 'DE',
            filings: {
              recent: {
                accessionNumber: ['0001050446-26-000001'],
                form: ['10-K'],
                filingDate: ['2026-02-18'],
                primaryDocument: ['mstr-10k.htm'],
                primaryDocDescription: ['Annual Report']
              }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u === 'https://data.sec.gov/submissions/CIK0001067983.json') {
        return new Response(
          JSON.stringify({
            cik: '0001067983',
            name: 'BERKSHIRE HATHAWAY INC',
            stateOfIncorporation: 'DE',
            filings: { recent: { accessionNumber: [], form: [], filingDate: [], primaryDocument: [], primaryDocDescription: [] } }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const ctx = makePlanCtx(t, { fetchImpl: mockFetch });
    const planMstr = await planCanonicalRoute('company-filings', { ticker_or_lei: 'MSTR', filing_type: '10-K' }, ctx);
    assert.equal(planMstr.ok, true);
    assert.deepEqual(
      planMstr.candidatesOverride.map((c) => c.id),
      ['sec-edgar-submissions', 'sec-edgar-fulltext-search']
    );
    const subReq = await planMstr.resolveCandidateRequest(planMstr.candidatesOverride[0]);
    assert.deepEqual(subReq?.params, { cik: '0001050446', forms: '10-K', limit: 10 });

    // normalizeCompanyFilingsResponse emits 0001050446 when obj.cik is omitted (never 000000MSTR)
    const normOmitted = planMstr.normalizeResponse(
      JSON.stringify({ name: 'Strategy Inc', recentFilings: [] }),
      'sec-edgar-submissions'
    );
    assert.equal(normOmitted.entity.identifier, '0001050446');
    assert.equal(normOmitted.entity.identifier_type, 'cik');

    // Lowercase "mstr" hits cache (still only 1 fetch to company_tickers.json)
    const planLower = await planCanonicalRoute('company-filings', { ticker_or_lei: 'mstr' }, ctx);
    assert.equal(planLower.ok, true);
    assert.equal(planLower.candidatesOverride[0].id, 'sec-edgar-submissions');
    assert.equal((await planLower.resolveCandidateRequest(planLower.candidatesOverride[0]))?.params?.cik, '0001050446');

    // Dot-class ticker "BRK.B" normalizes to "BRK-B" -> 0001067983
    const planBrk = await planCanonicalRoute('company-filings', { ticker_or_lei: 'BRK.B' }, ctx);
    assert.equal(planBrk.ok, true);
    assert.deepEqual(
      planBrk.candidatesOverride.map((c) => c.id),
      ['sec-edgar-submissions', 'sec-edgar-fulltext-search']
    );
    assert.equal((await planBrk.resolveCandidateRequest(planBrk.candidatesOverride[0]))?.params?.cik, '0001067983');

    // Invalid zero CIK entry was ignored
    const planZero = await planCanonicalRoute('company-filings', { ticker_or_lei: 'ZERO', filing_type: '10-K' }, ctx);
    assert.equal(planZero.ok, true);
    assert.deepEqual(planZero.candidatesOverride.map((c) => c.id), ['sec-edgar-fulltext-search']);

    assert.equal(
      seenUrls.filter((u) => u === 'https://www.sec.gov/files/company_tickers.json').length,
      1,
      'company_tickers.json should be fetched once within 24h TTL'
    );

    // End-to-end HTTP call via /v1/route/company-filings for MSTR
    const router = await startTestRouter(t, { overrides: { fetchImpl: mockFetch, nowMs: () => FIXED_NOW_MS } });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '31'.repeat(16) });
    const res = await fetch(`${router.baseUrl}/v1/route/company-filings`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticker_or_lei: 'mstr', filing_type: '10-K' })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.data.provider_slug, 'sec-edgar-submissions');
    assert.equal(body.data.entity.identifier, '0001050446');
    assert.equal(body.data.filings.length, 1);
    assert.equal(body.data.filings[0].form, '10-K');
  });

  test('enforces strict SEC isolation on filing_type, CIK, and resolved ticker, rejects LEI + filing_type with 400, and handles 20-letter company names', async (t) => {
    let gleifCalls = 0;
    let frCalls = 0;
    let eftsCalls = 0;

    const mockFetch = async (url) => {
      const u = String(url);
      if (u === 'https://www.sec.gov/files/company_tickers.json') {
        return new Response(SAMPLE_TICKERS_JSON, {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('data.sec.gov/submissions/')) {
        return new Response('SEC submissions 502', { status: 502 });
      }
      if (u.includes('efts.sec.gov/LATEST/search-index')) {
        eftsCalls += 1;
        if (u.includes('MICROSOFT')) {
          return new Response(
            JSON.stringify({
              hits: {
                hits: [
                  {
                    _id: '0000789019-26-000010:msft.htm',
                    _source: {
                      form: '10-K',
                      file_date: '2026-07-30',
                      display_names: ['MICROSOFT CORP (MSFT) (CIK 0000789019)'],
                      ciks: ['0000789019'],
                      file_description: '10-K'
                    }
                  }
                ]
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response('SEC EFTS 502', { status: 502 });
      }
      if (u.includes('api.gleif.org')) {
        gleifCalls += 1;
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('recherche-entreprises.api.gouv.fr')) {
        frCalls += 1;
        return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, { overrides: { fetchImpl: mockFetch, nowMs: () => FIXED_NOW_MS } });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '32'.repeat(16) });
    const headers = { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' };

    // 1. Valid ISO 17442 LEI + filing_type -> 400 VALIDATION_ERROR
    const badLei = await fetch(`${router.baseUrl}/v1/route/company-filings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ticker_or_lei: '5493006MHB84DD0ZWV18', filing_type: '10-Q' })
    });
    assert.equal(badLei.status, 400);
    const badLeiBody = await badLei.json();
    assert.equal(badLeiBody.error, 'VALIDATION_ERROR');
    assert.match(badLeiBody.detail, /filing_type is not supported with a 20-character LEI/);

    // 2. 20-letter company name "MICROSOFT CORPORATION" + filing_type: "10-K" -> NOT 400, routes to sec-edgar-fulltext-search
    const msftRes = await fetch(`${router.baseUrl}/v1/route/company-filings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ticker_or_lei: 'MICROSOFT CORPORATION', filing_type: '10-K' })
    });
    assert.equal(msftRes.status, 200);
    const msftBody = await msftRes.json();
    assert.equal(msftBody.data.provider_slug, 'sec-edgar-fulltext-search');
    assert.equal(msftBody.data.filings[0].form, '10-K');

    // 3. Resolved ticker failing SEC -> MUST NOT call GLEIF or FR
    const failTicker = await fetch(`${router.baseUrl}/v1/route/company-filings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ticker_or_lei: 'MSTR' })
    });
    assert.equal(failTicker.status, 502);

    // 4. CIK failing SEC -> clear degraded state so SEC is tried fresh; MUST NOT call GLEIF or FR
    router.routerDb.prepare('DELETE FROM degraded_candidates').run();
    const failCik = await fetch(`${router.baseUrl}/v1/route/company-filings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ticker_or_lei: '320193' })
    });
    assert.equal(failCik.status, 502);

    // 5. Company name with filing_type failing SEC -> clear degraded state so SEC is tried fresh; MUST NOT call GLEIF or FR
    router.routerDb.prepare('DELETE FROM degraded_candidates').run();
    const failFilingType = await fetch(`${router.baseUrl}/v1/route/company-filings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ticker_or_lei: 'Some Unknown Corp', filing_type: '10-K' })
    });
    assert.equal(failFilingType.status, 502);

    // 6. When SEC is already degraded, filing_type request returns 503 NO_CANDIDATES rather than falling back to GLEIF/FR
    const failDegraded = await fetch(`${router.baseUrl}/v1/route/company-filings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ticker_or_lei: 'Some Unknown Corp', filing_type: '10-K' })
    });
    assert.equal(failDegraded.status, 503);

    assert.equal(gleifCalls, 0, 'GLEIF must never be called for SEC-scoped requests');
    assert.equal(frCalls, 0, 'FR Annuaire must never be called for SEC-scoped requests');
    assert.ok(eftsCalls >= 3);

    // 7. Valid LEI without filing_type isolates strictly to ['gleif-lei-lookup', 'gleif-lei-search'] (never SEC)
    const leiCtx = makePlanCtx(t, { fetchImpl: mockFetch, nowMs: FIXED_NOW_MS });
    const leiPlan = await planCanonicalRoute('company-filings', { ticker_or_lei: '5493006MHB84DD0ZWV18' }, leiCtx);
    assert.equal(leiPlan.ok, true);
    assert.deepEqual(
      leiPlan.candidatesOverride.map((c) => c.id),
      ['gleif-lei-lookup', 'gleif-lei-search']
    );
  });

  test('isolates ticker cache per routerDb, enforces 24h nowMs TTL, deduplicates single-flight, retains stale on refresh error, and backs off 60s on cold failure', async (t) => {
    // 1. Isolation across distinct routerDb instances + 24h TTL + stale-on-refresh-error
    let fetchCountA = 0;
    let modeA = 'ok';
    const fetchA = async (url) => {
      if (String(url) === 'https://www.sec.gov/files/company_tickers.json') {
        fetchCountA += 1;
        if (modeA === '503') return new Response('unavailable', { status: 503 });
        if (modeA === 'throw') throw new Error('ECONNRESET');
        if (modeA === 'empty') return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
        return new Response(SAMPLE_TICKERS_JSON, { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    };

    const ctxA = makePlanCtx(t, { fetchImpl: fetchA, nowMs: FIXED_NOW_MS });
    const ctxB = makePlanCtx(t, {
      fetchImpl: async () => new Response('down', { status: 503 }),
      nowMs: FIXED_NOW_MS
    });

    // Populate DB A
    const pA1 = await planCanonicalRoute('company-filings', { ticker_or_lei: 'MSTR' }, ctxA);
    assert.equal(pA1.ok, true);
    assert.equal(pA1.candidatesOverride[0].id, 'sec-edgar-submissions');
    assert.equal(fetchCountA, 1);

    // DB B must NOT see DB A's cached ticker map
    const pB1 = await planCanonicalRoute('company-filings', { ticker_or_lei: 'MSTR' }, ctxB);
    assert.equal(pB1.ok, true);
    assert.equal(pB1.candidatesOverride[0].id, 'sec-edgar-fulltext-search');

    // Within 24h TTL on DB A -> 0 additional fetches
    const pA2 = await planCanonicalRoute('company-filings', { ticker_or_lei: 'MSTR' }, { ...ctxA, nowMs: FIXED_NOW_MS + 23 * 3_600_000 });
    assert.equal(pA2.ok, true);
    assert.equal(pA2.candidatesOverride[0].id, 'sec-edgar-submissions');
    assert.equal(fetchCountA, 1);

    // After 24h TTL expires and refresh returns 503 -> retains stale map!
    modeA = '503';
    const expiredMs = FIXED_NOW_MS + 24 * 3_600_000;
    const pA3 = await planCanonicalRoute('company-filings', { ticker_or_lei: 'MSTR' }, { ...ctxA, nowMs: expiredMs });
    assert.equal(pA3.ok, true);
    assert.equal(pA3.candidatesOverride[0].id, 'sec-edgar-submissions');
    assert.equal(fetchCountA, 2);

    // Within 60s backoff after stale refresh error -> serves stale without refetching
    const pA4 = await planCanonicalRoute('company-filings', { ticker_or_lei: 'MSTR' }, { ...ctxA, nowMs: expiredMs + 30_000 });
    assert.equal(pA4.ok, true);
    assert.equal(pA4.candidatesOverride[0].id, 'sec-edgar-submissions');
    assert.equal(fetchCountA, 2);

    // After 60s backoff expires and refresh throws network error -> still retains stale map!
    modeA = 'throw';
    const pA5 = await planCanonicalRoute('company-filings', { ticker_or_lei: 'MSTR' }, { ...ctxA, nowMs: expiredMs + 60_000 });
    assert.equal(pA5.ok, true);
    assert.equal(pA5.candidatesOverride[0].id, 'sec-edgar-submissions');
    assert.equal(fetchCountA, 3);

    // After another 60s backoff and refresh returns empty `{}` map -> treated as error, retains stale map!
    modeA = 'empty';
    const pA6 = await planCanonicalRoute('company-filings', { ticker_or_lei: 'MSTR' }, { ...ctxA, nowMs: expiredMs + 120_000 });
    assert.equal(pA6.ok, true);
    assert.equal(pA6.candidatesOverride[0].id, 'sec-edgar-submissions');
    assert.equal(fetchCountA, 4);

    // 2. Single-flight concurrency deduplication (1 fetch for concurrent callers)
    let concurrentFetches = 0;
    let releaseFetch;
    const slowFetch = async (url) => {
      if (String(url) === 'https://www.sec.gov/files/company_tickers.json') {
        concurrentFetches += 1;
        await new Promise((resolve) => {
          releaseFetch = resolve;
        });
        return new Response(SAMPLE_TICKERS_JSON, { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    };
    const ctxSF = makePlanCtx(t, { fetchImpl: slowFetch, nowMs: FIXED_NOW_MS });
    const req1 = planCanonicalRoute('company-filings', { ticker_or_lei: 'MSTR' }, ctxSF);
    const req2 = planCanonicalRoute('company-filings', { ticker_or_lei: 'BRK.B' }, ctxSF);
    // Allow microtasks to enter safeFetch
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(concurrentFetches, 1, 'concurrent callers must share a single in-flight fetch');
    releaseFetch();
    const [res1, res2] = await Promise.all([req1, req2]);
    assert.equal(res1.ok, true);
    assert.equal(res2.ok, true);
    assert.equal(res1.candidatesOverride[0].id, 'sec-edgar-submissions');
    assert.equal(res2.candidatesOverride[0].id, 'sec-edgar-submissions');

    // 3. Cold-failure 60s backoff + fail-open to sec-edgar-fulltext-search
    let coldFetches = 0;
    let coldOk = false;
    const coldFetch = async (url) => {
      if (String(url) === 'https://www.sec.gov/files/company_tickers.json') {
        coldFetches += 1;
        if (!coldOk) return new Response('error', { status: 500 });
        return new Response(SAMPLE_TICKERS_JSON, { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    };
    const ctxCold = makePlanCtx(t, { fetchImpl: coldFetch, nowMs: FIXED_NOW_MS });
    const c1 = await planCanonicalRoute('company-filings', { ticker_or_lei: 'MSTR' }, ctxCold);
    assert.equal(c1.ok, true);
    assert.equal(c1.candidatesOverride[0].id, 'sec-edgar-fulltext-search');
    assert.equal(coldFetches, 1);

    // Within 60s backoff: does not refetch
    const c2 = await planCanonicalRoute('company-filings', { ticker_or_lei: 'MSTR' }, { ...ctxCold, nowMs: FIXED_NOW_MS + 59_999 });
    assert.equal(c2.ok, true);
    assert.equal(c2.candidatesOverride[0].id, 'sec-edgar-fulltext-search');
    assert.equal(coldFetches, 1);

    // At 60s backoff expiry: retries and resolves MSTR
    coldOk = true;
    const c3 = await planCanonicalRoute('company-filings', { ticker_or_lei: 'MSTR' }, { ...ctxCold, nowMs: FIXED_NOW_MS + 60_000 });
    assert.equal(c3.ok, true);
    assert.equal(c3.candidatesOverride[0].id, 'sec-edgar-submissions');
    assert.equal(coldFetches, 2);
  });
});

describe('Issue #641: web-search Exa startPublishedDate, contents.highlights, schema guards, and reserve headroom', () => {
  test('Exa sends deterministic ctx.nowMs startPublishedDate for day/week/month/year + contents.highlights, skips parallel-responses, and formats highlights with ellipsis', async (t) => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ routes: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    const ctx = makePlanCtx(t, { fetchImpl, nowMs: FIXED_NOW_MS });

    const exaCand = cand('exa-search', 'Exa Search', 'https://api.exa.ai/search', {
      capabilities: ['web-search'],
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
    });
    const parallelResponsesCand = cand('parallel-responses', 'Parallel Cited Web Responses', 'https://parallelmpp.dev/api/responses', {
      capabilities: ['web-search'],
      inputSchema: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] }
    });

    const expectedDeltas = {
      day: 1 * 86_400_000,
      week: 7 * 86_400_000,
      month: 30 * 86_400_000,
      year: 365 * 86_400_000
    };

    for (const [freshness, deltaMs] of Object.entries(expectedDeltas)) {
      const plan = await planCanonicalRoute(
        'web-search',
        { query: 'bitcoin l402', num_results: 7, freshness },
        ctx
      );
      assert.equal(plan.ok, true);
      const exaReq = await plan.resolveCandidateRequest(exaCand);
      assert.deepEqual(JSON.parse(exaReq.body), {
        query: 'bitcoin l402',
        numResults: 7,
        startPublishedDate: new Date(FIXED_NOW_MS - deltaMs).toISOString(),
        contents: { highlights: { maxCharacters: 400 } }
      });
      assert.equal(await plan.resolveCandidateRequest(parallelResponsesCand), null);
    }

    // Without freshness: startPublishedDate omitted, contents.highlights still sent
    const noFreshPlan = await planCanonicalRoute('web-search', { query: 'bitcoin', num_results: 5 }, ctx);
    assert.equal(noFreshPlan.ok, true);
    const noFreshBody = JSON.parse((await noFreshPlan.resolveCandidateRequest(exaCand)).body);
    assert.equal('startPublishedDate' in noFreshBody, false);
    assert.deepEqual(noFreshBody.contents, { highlights: { maxCharacters: 400 } });

    // Incompatible schema guard on Exa and Brave branches too
    assert.equal(
      await noFreshPlan.resolveCandidateRequest(
        cand('exa-bad', 'Exa', 'https://api.exa.ai/contents', {
          capabilities: ['web-search'],
          inputSchema: { required: ['urls'] }
        })
      ),
      null
    );
    assert.equal(
      await noFreshPlan.resolveCandidateRequest(
        cand('brave-bad', 'Brave', 'https://api.brave.com/res/v1/other', {
          capabilities: ['web-search'],
          inputSchema: { required: ['query_text'] }
        })
      ),
      null
    );

    // normalizeWebSearchResponse trims/filters blank highlights and joins with ' … '
    const normalized = noFreshPlan.normalizeResponse(
      JSON.stringify({
        results: [
          {
            title: 'Exa Result',
            url: 'https://example.org/post',
            highlights: ['  First highlight.  ', '', '   ', '\tSecond highlight.\n']
          }
        ]
      }),
      'exa-search'
    );
    assert.equal(normalized.results.length, 1);
    assert.equal(normalized.results[0].snippet, 'First highlight. … Second highlight.');
  });

  test('failover from cheaper primary ($0.005) to Exa quoting $0.017 (catalog $0.007, num_results: 10) succeeds via Exa highlights reserve headroom', async (t) => {
    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/web-search/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-cheap-primary',
                name: 'Cheap Search',
                url: 'https://api.cheapsearch.example/search',
                protocol: 'x402',
                rails: ['x402'],
                capabilities: ['web-search'],
                supply_tier: 'tier1_curated',
                privacy_tier: 'green',
                health_status: 'healthy',
                http_method: 'POST',
                price_usd: 0.005,
                fallbacks: [
                  {
                    id: 'exa-x402',
                    name: 'Exa Search',
                    url: 'https://api.exa.ai/search',
                    protocol: 'x402',
                    rails: ['x402'],
                    capabilities: ['web-search'],
                    supply_tier: 'tier1_curated',
                    privacy_tier: 'green',
                    health_status: 'healthy',
                    http_method: 'POST',
                    price_usd: 0.007,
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
      if (u === 'https://api.cheapsearch.example/search') {
        if (!paidSig) {
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(5_000) } });
        }
        return new Response('Primary upstream 502', { status: 502 });
      }
      if (u === 'https://api.exa.ai/search') {
        if (!paidSig) {
          // Exa quotes $0.017 ($0.007 search + 10 * $0.001 highlights)
          return new Response('', { status: 402, headers: { 'payment-required': makeX402ChallengeHeader(17_000) } });
        }
        const sent = JSON.parse(String(init.body));
        assert.equal(sent.numResults, 10);
        assert.deepEqual(sent.contents, { highlights: { maxCharacters: 400 } });
        return new Response(
          JSON.stringify({
            results: [
              {
                title: 'Exa Failover Hit',
                url: 'https://exa.ai/blog',
                highlights: ['  Highlight one  ', ' ', 'Highlight two']
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      envOverrides: { ROUTER_ROUTE_ORDER: 'direct-x402,direct-l402,l402space' },
      overrides: { fetchImpl: mockFetch, registry: makeX402TestRegistry(), nowMs: () => FIXED_NOW_MS }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '41'.repeat(16) });
    const balBefore = router.billingLedger.getBalance(acct.accountId).paidMicros;

    const res = await fetch(`${router.baseUrl}/v1/route/web-search`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'lightning network', num_results: 10, freshness: 'week' })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.provider.service_id, 'exa-x402');
    assert.equal(body.data.results[0].snippet, 'Highlight one … Highlight two');

    const balAfter = router.billingLedger.getBalance(acct.accountId).paidMicros;
    assert.equal(body.billing.charged_micros, 17_850);
    assert.equal(balBefore - balAfter, 17_850);
  });
});

describe('Issue #644: /v1/route/crypto-market evm-rpc-address primary, Blockscout failover, and BTC isolation', () => {
  const EVM_ADDR = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
  const BTC_ADDR = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';

  test('routes EVM address (metric="address" and omitted metric) to evm-rpc-address first with 0 Blockscout calls and valid CryptoMarketData', async (t) => {
    let evmRpcCalls = 0;
    let blockscoutCalls = 0;

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u === 'https://ethereum-rpc.publicnode.com/' || u === 'https://ethereum-rpc.publicnode.com') {
        evmRpcCalls += 1;
        assert.equal(init.method, 'POST');
        return new Response(
          JSON.stringify([
            { jsonrpc: '2.0', id: 1, result: '0xde0b6b3a7640000' },
            { jsonrpc: '2.0', id: 2, result: '0x' }
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u === 'https://mainnet.base.org/' || u === 'https://mainnet.base.org') {
        evmRpcCalls += 1;
        return new Response(
          JSON.stringify([
            { jsonrpc: '2.0', id: 2, result: '0x60806040' },
            { jsonrpc: '2.0', id: 1, result: '0x2a' }
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('blockscout.com')) {
        blockscoutCalls += 1;
        return new Response('cf challenge', { status: 403 });
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      overrides: { fetchImpl: mockFetch, nowMs: () => FIXED_NOW_MS }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '61'.repeat(16) });
    const headers = { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' };

    // 1. Explicit metric: 'address' (defaults chain to ethereum)
    const res1 = await fetch(`${router.baseUrl}/v1/route/crypto-market`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ symbol: EVM_ADDR, metric: 'address' })
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.ok, true);
    assert.equal(body1.provider.service_id, 'evm-rpc-address');
    assert.equal(body1.data.symbol, EVM_ADDR);
    assert.equal(body1.data.metric, 'address');
    assert.equal(body1.data.provider_slug, 'evm-rpc-address');
    assert.equal(body1.data.price_usd, null);
    assert.equal(body1.data.funding_rate, null);
    assert.equal(body1.data.open_interest, null);
    assert.equal(body1.data.fee_rates_sat_vb, null);
    assert.equal(body1.data.candles, null);
    assert.deepEqual(body1.data.balance, {
      confirmed: '1000000000000000000',
      unit: 'wei',
      chain: 'ethereum'
    });
    assert.equal(body1.data.raw.isContract, false);

    // 2. Omitted metric with 0x symbol auto-detects address and respects chain: 'base'
    const res2 = await fetch(`${router.baseUrl}/v1/route/crypto-market`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ symbol: EVM_ADDR, chain: 'base' })
    });
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.ok, true);
    assert.equal(body2.data.metric, 'address');
    assert.equal(body2.data.provider_slug, 'evm-rpc-address');
    assert.equal(body2.data.price_usd, null);
    assert.deepEqual(body2.data.balance, {
      confirmed: '42',
      unit: 'wei',
      chain: 'base'
    });
    assert.equal(body2.data.raw.isContract, true);

    assert.equal(evmRpcCalls, 2);
    assert.equal(blockscoutCalls, 0, 'Blockscout must not be called when evm-rpc-address succeeds');
  });

  test('fails over from evm-rpc-address to blockscout-address on HTTP 503, HTTP 200 batch error, and top-level -32005 rate-limit with $0 failed-hop billing and no degradation on -32005', async (t) => {
    let rpcMode = '503';
    let rpcCalls = 0;
    let blockscoutCalls = 0;

    const mockFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://ethereum-rpc.publicnode.com')) {
        rpcCalls += 1;
        if (rpcMode === '503') {
          return new Response('Service Unavailable', { status: 503 });
        }
        if (rpcMode === 'batch-error') {
          return new Response(
            JSON.stringify([
              { jsonrpc: '2.0', id: 1, result: '0x0' },
              { jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'execution error' } }
            ]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (rpcMode === 'rate-limit') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32005, message: 'limit exceeded' }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
      }
      if (u === `https://eth.blockscout.com/api/v2/addresses/${EVM_ADDR}`) {
        blockscoutCalls += 1;
        return new Response(
          JSON.stringify({
            hash: EVM_ADDR,
            coin_balance: '987654321000000000',
            exchange_rate: '3100.25',
            is_contract: false,
            is_verified: false,
            has_tokens: true,
            has_token_transfers: true
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      overrides: { fetchImpl: mockFetch, nowMs: () => FIXED_NOW_MS }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '62'.repeat(16) });
    const headers = { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' };

    const assertBlockscoutFailover = async (mode, expectedDegraded) => {
      rpcMode = mode;
      router.routerDb.prepare('DELETE FROM degraded_candidates').run();
      const balBefore = router.billingLedger.getBalance(acct.accountId).paidMicros;

      const res = await fetch(`${router.baseUrl}/v1/route/crypto-market`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ symbol: EVM_ADDR, metric: 'address' })
      });
      assert.equal(res.status, 200, `Expected 200 failover for mode=${mode}`);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.provider.service_id, 'blockscout-address');
      assert.equal(body.data.provider_slug, 'blockscout-address');
      assert.equal(body.data.price_usd, 3100.25);
      assert.deepEqual(body.data.balance, {
        confirmed: '987654321000000000',
        unit: 'wei',
        chain: 'ethereum'
      });

      // Only the winning Blockscout hop ($0.01 = 10_000 micros) is billed; failed primary hop is $0
      const balAfter = router.billingLedger.getBalance(acct.accountId).paidMicros;
      assert.equal(body.billing.charged_micros, 10_000);
      assert.equal(balBefore - balAfter, 10_000);

      const degraded = router.routerDb
        .prepare('SELECT service_id FROM degraded_candidates WHERE service_id = ?')
        .all('evm-rpc-address');
      if (expectedDegraded) {
        assert.equal(degraded.length, 1, `Expected evm-rpc-address degraded for mode=${mode}`);
      } else {
        assert.equal(degraded.length, 0, `Expected evm-rpc-address NOT degraded for mode=${mode}`);
      }
    };

    await assertBlockscoutFailover('503', true);
    await assertBlockscoutFailover('batch-error', true);
    await assertBlockscoutFailover('rate-limit', false);

    assert.equal(rpcCalls, 3);
    assert.equal(blockscoutCalls, 1, 'Blockscout response is cached for 15s across immediate failovers');
  });

  test('keeps Bitcoin addresses strictly isolated to mempool-address (never calls evm-rpc-address or blockscout-address)', async (t) => {
    let evmRpcCalls = 0;
    let blockscoutCalls = 0;
    let mempoolCalls = 0;
    let mempoolFail = false;

    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('publicnode.com') || u.includes('mainnet.base.org') || u.includes('arbitrum.io') || u.includes('optimism.io')) {
        evmRpcCalls += 1;
        return new Response('[]', { status: 200 });
      }
      if (u.includes('blockscout.com')) {
        blockscoutCalls += 1;
        return new Response('{}', { status: 200 });
      }
      if (u.startsWith('https://mempool.space/api/address/')) {
        mempoolCalls += 1;
        if (mempoolFail) return new Response('unavailable', { status: 503 });
        return new Response(
          JSON.stringify({
            address: BTC_ADDR,
            chain_stats: { funded_txo_sum: 500000, spent_txo_sum: 100000, funded_txo_count: 1, spent_txo_count: 1, tx_count: 2 },
            mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 0, funded_txo_count: 0, spent_txo_count: 0, tx_count: 0 }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, {
      overrides: { fetchImpl: mockFetch, nowMs: () => FIXED_NOW_MS }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '63'.repeat(16) });
    const headers = { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' };

    const resOk = await fetch(`${router.baseUrl}/v1/route/crypto-market`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ symbol: BTC_ADDR })
    });
    assert.equal(resOk.status, 200);
    const bodyOk = await resOk.json();
    assert.equal(bodyOk.data.provider_slug, 'mempool-address');
    assert.deepEqual(bodyOk.data.balance, {
      confirmed: '400000',
      unit: 'sats',
      chain: 'bitcoin'
    });

    // Even when mempool-address fails, must NOT fall over to evm-rpc-address or blockscout-address
    mempoolFail = true;
    const otherBtc = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
    const resFail = await fetch(`${router.baseUrl}/v1/route/crypto-market`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ symbol: otherBtc, metric: 'address' })
    });
    assert.equal(resFail.status, 502);
    assert.equal(mempoolCalls, 2);
    assert.equal(evmRpcCalls, 0);
    assert.equal(blockscoutCalls, 0);
  });

  test('MCP describe_and_quote for route="crypto-market" lists evm-rpc-address immediately ahead of blockscout-address', async (t) => {
    const router = await startTestRouter(t, {
      overrides: {
        fetchImpl: async () =>
          new Response(JSON.stringify({ routes: [], candidates: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          }),
        nowMs: () => FIXED_NOW_MS
      }
    });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '64'.repeat(16) });
    const mcpRes = await fetch(`${router.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${acct.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'mcp-method': 'tools/call',
        'mcp-name': 'describe_and_quote'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'describe_and_quote',
          arguments: { route: 'crypto-market' },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': { elicitation: {} }
          }
        }
      })
    });
    assert.equal(mcpRes.status, 200);
    const raw = await mcpRes.text();
    const dataLine = raw.split('\n').find((l) => l.startsWith('data:'));
    const payload = JSON.parse(dataLine ? dataLine.slice(5) : raw);
    const fallbackIds = (payload.result?.structuredContent?.fallback_chain ?? []).map((f) => f.id);
    const evmIdx = fallbackIds.indexOf('evm-rpc-address');
    const bsIdx = fallbackIds.indexOf('blockscout-address');
    assert.ok(evmIdx >= 0, `Expected evm-rpc-address in fallbacks: ${JSON.stringify(fallbackIds)}`);
    assert.equal(bsIdx, evmIdx + 1, `Expected blockscout-address immediately after evm-rpc-address: ${JSON.stringify(fallbackIds)}`);
  });
});

describe('Issue #657: company-filings filing URLs and compliance-check potential_matches separation', () => {
  const ISSUE_657_SDN_CSV =
    [
      '101,"CONSTELLO INC.","-0-","IRAN","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '103,"OCEAN INC.","-0-","SDGT","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"',
      '106,"LAZARUS GROUP","-0-","DPRK3","-0-","-0-","-0-","-0-","-0-","-0-","-0-","-0-"'
    ].join('\r\n') + '\r\n\x1a';

  test('/v1/route/company-filings emits primary_document, document_url, index_url and preserves description for sec-edgar-submissions, and emits nulls for sec-edgar-fulltext-search', async (t) => {
    const mockFetch = async (url) => {
      const u = String(url);
      if (u === 'https://data.sec.gov/submissions/CIK0001050446.json') {
        return new Response(
          JSON.stringify({
            cik: '0001050446',
            name: 'Strategy Inc',
            stateOfIncorporation: 'DE',
            filings: {
              recent: {
                accessionNumber: ['0001050446-26-000001', '0001050446-26-000002'],
                form: ['10-K', '4'],
                filingDate: ['2026-02-18', '2026-02-20'],
                primaryDocument: ['mstr-10k.htm', 'xslF345X05/wk-form4_1700000000.xml'],
                primaryDocDescription: ['Annual Report', 'Form 4 XML']
              }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('efts.sec.gov/LATEST/search-index')) {
        return new Response(
          JSON.stringify({
            hits: {
              total: { value: 1 },
              hits: [
                {
                  _id: '0000789019-26-000010:msft.htm',
                  _source: {
                    form: '10-K',
                    file_date: '2026-07-30',
                    display_names: ['MICROSOFT CORP (MSFT) (CIK 0000789019)'],
                    ciks: ['0000789019'],
                    file_description: 'Annual Report'
                  }
                }
              ]
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, { overrides: { fetchImpl: mockFetch, nowMs: () => FIXED_NOW_MS } });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '71'.repeat(16) });
    const headers = { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' };

    // 1. sec-edgar-submissions via CIK
    const subRes = await fetch(`${router.baseUrl}/v1/route/company-filings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ticker_or_lei: '1050446' })
    });
    assert.equal(subRes.status, 200);
    const subBody = await subRes.json();
    assert.equal(subBody.data.provider_slug, 'sec-edgar-submissions');
    assert.deepEqual(subBody.data.filings[0], {
      form: '10-K',
      filed_at: '2026-02-18',
      accession_number: '0001050446-26-000001',
      description: 'Annual Report',
      primary_document: 'mstr-10k.htm',
      document_url: 'https://www.sec.gov/Archives/edgar/data/1050446/000105044626000001/mstr-10k.htm',
      index_url: 'https://www.sec.gov/Archives/edgar/data/1050446/000105044626000001/0001050446-26-000001-index.htm',
      entity_name: 'Strategy Inc'
    });
    assert.equal(subBody.data.filings[1].primary_document, 'xslF345X05/wk-form4_1700000000.xml');
    assert.equal(
      subBody.data.filings[1].document_url,
      'https://www.sec.gov/Archives/edgar/data/1050446/000105044626000002/xslF345X05/wk-form4_1700000000.xml'
    );

    // 2. sec-edgar-fulltext-search emits null primary_document, document_url, index_url
    const eftsRes = await fetch(`${router.baseUrl}/v1/route/company-filings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ticker_or_lei: 'MICROSOFT CORPORATION', filing_type: '10-K' })
    });
    assert.equal(eftsRes.status, 200);
    const eftsBody = await eftsRes.json();
    assert.equal(eftsBody.data.provider_slug, 'sec-edgar-fulltext-search');
    assert.deepEqual(eftsBody.data.filings[0], {
      form: '10-K',
      filed_at: '2026-07-30',
      accession_number: '0000789019-26-000010:msft.htm',
      description: 'Annual Report',
      primary_document: null,
      document_url: null,
      index_url: null,
      entity_name: 'MICROSOFT CORP (MSFT) (CIK 0000789019)'
    });
  });

  test('/v1/route/compliance-check separates matched vs potential_matches on OFAC and emits potential_matches: [] on EU VIES and CISA KEV', async (t) => {
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://sanctionslistservice.ofac.treas.gov/')) {
        return new Response(ISSUE_657_SDN_CSV, { status: 200, headers: { 'content-type': 'text/csv' } });
      }
      if (u === 'https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number') {
        return new Response(
          JSON.stringify({
            valid: true,
            countryCode: 'DE',
            vatNumber: '123456789',
            name: 'Example GmbH',
            address: 'Berlin',
            requestDate: '2026-06-15'
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('known_exploited_vulnerabilities.json')) {
        return new Response(
          JSON.stringify({
            title: 'CISA KEV',
            catalogVersion: '2026.06.15',
            count: 1,
            vulnerabilities: [
              {
                cveID: 'CVE-2024-0001',
                vendorProject: 'Acme',
                product: 'Widget',
                vulnerabilityName: 'Acme Widget RCE',
                dateAdded: '2024-01-01',
                shortDescription: 'Remote code execution',
                requiredAction: 'Patch',
                dueDate: '2024-01-21',
                knownRansomwareCampaignUse: 'Known'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, { overrides: { fetchImpl: mockFetch, nowMs: () => FIXED_NOW_MS } });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '72'.repeat(16) });
    const headers = { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' };

    // 1. "Blue Ocean Capital LLC" -> matched: false, matches: [], normalized potential_matches
    const oceanRes = await fetch(`${router.baseUrl}/v1/route/compliance-check`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entity_name_or_vat: 'Blue Ocean Capital LLC', check_type: 'sanctions' })
    });
    assert.equal(oceanRes.status, 200);
    const oceanBody = await oceanRes.json();
    assert.equal(oceanBody.data.provider_slug, 'ofac-sdn-screen');
    assert.equal(oceanBody.data.matched, false);
    assert.deepEqual(oceanBody.data.matches, []);
    assert.equal(oceanBody.data.potential_matches.length, 1);
    assert.equal(oceanBody.data.potential_matches[0].id, '103');
    assert.equal(oceanBody.data.potential_matches[0].name, 'OCEAN INC.');
    assert.equal(oceanBody.data.potential_matches[0].category, 'entity');
    assert.equal(oceanBody.data.potential_matches[0].status, 'SDGT');
    assert.equal(oceanBody.data.potential_matches[0].details.program, 'SDGT');
    assert.ok(
      oceanBody.data.potential_matches[0].details.score >= 0.45 &&
        oceanBody.data.potential_matches[0].details.score <= 0.69
    );

    // 2. "Strategy Inc" -> matched: false, matches: [], potential_matches: []
    const stratRes = await fetch(`${router.baseUrl}/v1/route/compliance-check`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entity_name_or_vat: 'Strategy Inc', check_type: 'sanctions' })
    });
    assert.equal(stratRes.status, 200);
    const stratBody = await stratRes.json();
    assert.equal(stratBody.data.matched, false);
    assert.deepEqual(stratBody.data.matches, []);
    assert.deepEqual(stratBody.data.potential_matches, []);

    // 3. EU VIES emits potential_matches: []
    const vatRes = await fetch(`${router.baseUrl}/v1/route/compliance-check`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entity_name_or_vat: 'DE123456789', check_type: 'vat' })
    });
    assert.equal(vatRes.status, 200);
    const vatBody = await vatRes.json();
    assert.equal(vatBody.data.provider_slug, 'eu-vies-vat-check');
    assert.equal(vatBody.data.matched, true);
    assert.deepEqual(vatBody.data.potential_matches, []);

    // 4. CISA KEV emits potential_matches: []
    const kevRes = await fetch(`${router.baseUrl}/v1/route/compliance-check`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entity_name_or_vat: 'CVE-2024-0001', check_type: 'kev' })
    });
    assert.equal(kevRes.status, 200);
    const kevBody = await kevRes.json();
    assert.equal(kevBody.data.provider_slug, 'cisa-kev-search');
    assert.equal(kevBody.data.matched, true);
    assert.deepEqual(kevBody.data.potential_matches, []);
  });

  test('Issue #663: HTTP 429 on evm-rpc-address (Polygon) fails over to blockscout-address at $0 failed-hop cost without degrading Base/Ethereum', async (t) => {
    const VALID_ADDR = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
    let polygonRpcCalls = 0;
    let baseRpcCalls = 0;
    let blockscoutCalls = 0;

    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('polygon-bor-rpc.publicnode.com')) {
        polygonRpcCalls += 1;
        return new Response('Too Many Requests', { status: 429 });
      }
      if (u.includes('polygon.blockscout.com/api/v2/addresses/')) {
        blockscoutCalls += 1;
        return new Response(
          JSON.stringify({
            hash: VALID_ADDR,
            coin_balance: '1234500000000000000',
            is_contract: false,
            is_verified: false,
            name: null,
            ens_domain_name: null,
            exchange_rate: '0.5',
            has_tokens: false,
            has_token_transfers: false,
            block_number_balance_updated_at: 50000000
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('mainnet.base.org')) {
        baseRpcCalls += 1;
        return new Response(
          JSON.stringify([
            { jsonrpc: '2.0', id: 1, result: '0xde0b6b3a7640000' },
            { jsonrpc: '2.0', id: 2, result: '0x' }
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('base.blockscout.com')) {
        blockscoutCalls += 1;
        throw new Error('Base call must hit evm-rpc-address first, not Blockscout');
      }
      return new Response('not found', { status: 404 });
    };

    const router = await startTestRouter(t, { overrides: { fetchImpl: mockFetch, nowMs: () => FIXED_NOW_MS } });
    const acct = seedAccountAndKey(router, { accountId: 'acct_' + '73'.repeat(16) });
    const headers = { Authorization: `Bearer ${acct.token}`, 'Content-Type': 'application/json' };

    // 1. Polygon HTTP 429 on evm-rpc-address -> fails over to blockscout-address ($0 failed-hop billing)
    const balBefore = router.billingLedger.getBalance(acct.accountId).paidMicros;
    const polyRes = await fetch(`${router.baseUrl}/v1/route/crypto-market`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ symbol: VALID_ADDR, metric: 'address', chain: 'polygon' })
    });
    assert.equal(polyRes.status, 200);
    const polyBody = await polyRes.json();
    assert.equal(polyBody.provider.service_id, 'blockscout-address');
    assert.equal(polygonRpcCalls, 1);
    assert.equal(blockscoutCalls, 1);
    const balAfterPoly = router.billingLedger.getBalance(acct.accountId).paidMicros;
    assert.equal(balBefore - balAfterPoly, polyBody.billing.charged_micros);

    // degraded_candidates MUST remain empty in SQLite
    assert.equal(router.routerDb.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c, 0);

    // 2. Subsequent Base call still hits evm-rpc-address first with 0 Blockscout calls
    const baseRes = await fetch(`${router.baseUrl}/v1/route/crypto-market`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ symbol: VALID_ADDR, metric: 'address', chain: 'base' })
    });
    assert.equal(baseRes.status, 200);
    const baseBody = await baseRes.json();
    assert.equal(baseBody.provider.service_id, 'evm-rpc-address');
    assert.equal(baseRpcCalls, 1);
    assert.equal(blockscoutCalls, 1);
  });
});

describe('Issue #693: method-aware canonical fallback schemas and top-level combinator gating', () => {
  test('web-search generic fallback gates required keys by normalized GET/POST method, freshness, and rejects PUT/DELETE/PATCH', async (t) => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ routes: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    const ctx = makePlanCtx(t, { fetchImpl });

    const planNoFresh = await planCanonicalRoute('web-search', { query: 'bitcoin', num_results: 5 }, ctx);
    assert.equal(planNoFresh.ok, true);

    const planWithFresh = await planCanonicalRoute(
      'web-search',
      { query: 'bitcoin', num_results: 5, freshness: 'week' },
      ctx
    );
    assert.equal(planWithFresh.ok, true);

    // Generic POST rejects required: ['q'] (including Serper MPP search/news shapes), ['count'], ['limit'], and ['freshness'] when omitted
    const serperSearch = cand('serper-mpp-search', 'Serper Google Web Search (MPP)', 'https://serper.mpp.tempo.xyz/search', {
      capabilities: ['web-search'],
      httpMethod: 'POST',
      inputSchema: { type: 'object', properties: { q: { type: 'string' }, num: { type: 'integer' } }, required: ['q'] }
    });
    const serperNews = cand('serper-mpp-news', 'Serper Google News Search (MPP)', 'https://serper.mpp.tempo.xyz/news', {
      capabilities: ['web-search'],
      httpMethod: 'POST',
      inputSchema: { type: 'object', properties: { q: { type: 'string' }, num: { type: 'integer' } }, required: ['q'] }
    });
    assert.equal(await planNoFresh.resolveCandidateRequest(serperSearch), null);
    assert.equal(await planNoFresh.resolveCandidateRequest(serperNews), null);
    assert.equal(await planWithFresh.resolveCandidateRequest(serperSearch), null);

    for (const reqKey of ['q', 'count', 'limit', 'freshness']) {
      const badPost = cand(`generic-post-${reqKey}`, 'Generic Search', 'https://search.example.com/v1/search', {
        capabilities: ['web-search'],
        httpMethod: 'POST',
        inputSchema: { type: 'object', required: [reqKey] }
      });
      assert.equal(
        await planNoFresh.resolveCandidateRequest(badPost),
        null,
        `web-search POST without freshness must reject required: [${reqKey}]`
      );
    }

    // Generic POST accepts required: ['query'] and required: ['query', 'freshness'] when freshness is provided
    const goodPost = cand('generic-post-ok', 'Generic Search', 'https://search.example.com/v1/search', {
      capabilities: ['web-search'],
      httpMethod: 'POST',
      inputSchema: { type: 'object', required: ['query'] }
    });
    const goodPostReq = await planNoFresh.resolveCandidateRequest(goodPost);
    assert.equal(goodPostReq?.method, 'POST');
    assert.deepEqual(JSON.parse(goodPostReq.body), { query: 'bitcoin', num_results: 5 });

    const freshPost = cand('generic-post-fresh', 'Generic Search', 'https://search.example.com/v1/search', {
      capabilities: ['web-search'],
      httpMethod: 'POST',
      inputSchema: { type: 'object', required: ['query', 'freshness'] }
    });
    assert.equal(await planNoFresh.resolveCandidateRequest(freshPost), null);
    const freshPostReq = await planWithFresh.resolveCandidateRequest(freshPost);
    assert.equal(freshPostReq?.method, 'POST');
    assert.deepEqual(JSON.parse(freshPostReq.body), { query: 'bitcoin', num_results: 5, freshness: 'week' });

    // Generic GET (including untrimmed ' GET ') rejects required: ['query'], ['num_results'], ['limit'], and ['freshness'] when omitted
    for (const reqKey of ['query', 'num_results', 'limit', 'freshness']) {
      const badGet = cand(`generic-get-${reqKey}`, 'Generic Search', 'https://search.example.com/v1/search', {
        capabilities: ['web-search'],
        httpMethod: ' GET ',
        inputSchema: { type: 'object', required: [reqKey] }
      });
      assert.equal(
        await planNoFresh.resolveCandidateRequest(badGet),
        null,
        `web-search GET without freshness must reject required: [${reqKey}]`
      );
    }

    // Generic GET (trimmed ' GET ') accepts required: ['q', 'count'] and required: ['q', 'freshness'] when freshness provided
    const goodGet = cand('generic-get-ok', 'Generic Search', 'https://search.example.com/v1/search', {
      capabilities: ['web-search'],
      httpMethod: ' GET ',
      inputSchema: { type: 'object', required: ['q', 'count'] }
    });
    const goodGetReq = await planNoFresh.resolveCandidateRequest(goodGet);
    assert.equal(goodGetReq?.method, 'GET');
    assert.equal(goodGetReq?.url, 'https://search.example.com/v1/search?q=bitcoin&count=5');

    const freshGet = cand('generic-get-fresh', 'Generic Search', 'https://search.example.com/v1/search', {
      capabilities: ['web-search'],
      httpMethod: 'GET',
      inputSchema: { type: 'object', required: ['q', 'freshness'] }
    });
    assert.equal(await planNoFresh.resolveCandidateRequest(freshGet), null);
    const freshGetReq = await planWithFresh.resolveCandidateRequest(freshGet);
    assert.equal(freshGetReq?.method, 'GET');
    assert.equal(freshGetReq?.url, 'https://search.example.com/v1/search?q=bitcoin&count=5&freshness=week');

    // Non-GET/POST methods return null
    for (const method of ['PUT', 'DELETE', 'PATCH']) {
      const badMethod = cand(`generic-ws-${method}`, 'Generic Search', 'https://search.example.com/v1/search', {
        capabilities: ['web-search'],
        httpMethod: method
      });
      assert.equal(
        await planNoFresh.resolveCandidateRequest(badMethod),
        null,
        `web-search generic fallback must reject httpMethod=${method}`
      );
    }
  });

  test('web-scrape generic fallback rejects required: ["formats"] and PUT/DELETE/PATCH while accepting url/format and trimmed " GET "', async (t) => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ routes: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    const ctx = makePlanCtx(t, { fetchImpl });
    const plan = await planCanonicalRoute('web-scrape', { url: 'https://example.org/doc', format: 'markdown' }, ctx);
    assert.equal(plan.ok, true);

    for (const method of ['GET', ' GET ', 'POST']) {
      const badFormats = cand(`scrape-formats-${method.trim()}`, 'Generic Scraper', 'https://scraper.example.com/v1/scrape', {
        capabilities: ['web-scraping'],
        httpMethod: method,
        inputSchema: { type: 'object', required: ['formats'] }
      });
      assert.equal(
        await plan.resolveCandidateRequest(badFormats),
        null,
        `web-scrape generic ${method} must reject required: ['formats']`
      );
    }

    const okGet = cand('scrape-ok-get', 'Generic Scraper', 'https://scraper.example.com/v1/scrape', {
      capabilities: ['web-scraping'],
      httpMethod: ' GET ',
      inputSchema: { type: 'object', required: ['url', 'format'] }
    });
    const okGetReq = await plan.resolveCandidateRequest(okGet);
    assert.equal(okGetReq?.method, 'GET');
    assert.equal(okGetReq?.url, 'https://scraper.example.com/v1/scrape?url=https%3A%2F%2Fexample.org%2Fdoc&format=markdown');

    const okPost = cand('scrape-ok-post', 'Generic Scraper', 'https://scraper.example.com/v1/scrape', {
      capabilities: ['web-scraping'],
      httpMethod: 'POST',
      inputSchema: { type: 'object', required: ['url', 'format'] }
    });
    const okPostReq = await plan.resolveCandidateRequest(okPost);
    assert.equal(okPostReq?.method, 'POST');
    assert.deepEqual(JSON.parse(okPostReq.body), { url: 'https://example.org/doc', format: 'markdown' });

    for (const method of ['PUT', 'DELETE', 'PATCH']) {
      const badMethod = cand(`scrape-bad-${method}`, 'Generic Scraper', 'https://scraper.example.com/v1/scrape', {
        capabilities: ['web-scraping'],
        httpMethod: method
      });
      assert.equal(
        await plan.resolveCandidateRequest(badMethod),
        null,
        `web-scrape generic fallback must reject httpMethod=${method}`
      );
    }
  });

  test('canonical web-search and web-scrape evaluate top-level minProperties, anyOf, and oneOf against emittedPayload', async (t) => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ routes: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    const ctx = makePlanCtx(t, { fetchImpl });

    const searchPlan = await planCanonicalRoute('web-search', { query: 'bitcoin', num_results: 5 }, ctx);
    assert.equal(searchPlan.ok, true);
    const scrapePlan = await planCanonicalRoute('web-scrape', { url: 'https://example.org/doc', format: 'markdown' }, ctx);
    assert.equal(scrapePlan.ok, true);

    // Unsatisfiable minProperties: 3 on web-scrape (emits only { url, format })
    assert.equal(
      await scrapePlan.resolveCandidateRequest(
        cand('scrape-minprops', 'Generic Scraper', 'https://scraper.example.com/v1/scrape', {
          capabilities: ['web-scraping'],
          httpMethod: 'POST',
          inputSchema: { type: 'object', minProperties: 3 }
        })
      ),
      null
    );

    // Unsatisfiable anyOf on web-search generic POST (emits { query, num_results })
    assert.equal(
      await searchPlan.resolveCandidateRequest(
        cand('search-anyof-fail', 'Generic Search', 'https://search.example.com/v1/search', {
          capabilities: ['web-search'],
          httpMethod: 'POST',
          inputSchema: { type: 'object', anyOf: [{ required: ['q'] }, { required: ['location'] }] }
        })
      ),
      null
    );

    // Ambiguous oneOf (2 matches) on web-search generic POST (emits { query, num_results })
    assert.equal(
      await searchPlan.resolveCandidateRequest(
        cand('search-oneof-two', 'Generic Search', 'https://search.example.com/v1/search', {
          capabilities: ['web-search'],
          httpMethod: 'POST',
          inputSchema: { type: 'object', oneOf: [{ required: ['query'] }, { required: ['num_results'] }] }
        })
      ),
      null
    );

    // Satisfied oneOf (exactly 1 match) on web-search generic POST
    const oneOfOk = await searchPlan.resolveCandidateRequest(
      cand('search-oneof-ok', 'Generic Search', 'https://search.example.com/v1/search', {
        capabilities: ['web-search'],
        httpMethod: 'POST',
        inputSchema: { type: 'object', oneOf: [{ required: ['q'] }, { required: ['query'] }] }
      })
    );
    assert.equal(oneOfOk?.method, 'POST');
    assert.deepEqual(JSON.parse(oneOfOk.body), { query: 'bitcoin', num_results: 5 });
  });
});
