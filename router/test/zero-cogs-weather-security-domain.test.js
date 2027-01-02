import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';

import {
  CANONICAL_CAPABILITIES,
  VendorError,
  createVendorRegistry,
  createVendorCache,
  createUpstreamRateLimiter
} from '../dist/vendors/registry.js';
import { safeFetch } from '../dist/vendors/safe-fetch.js';
import { createSaasResellerRoute } from '../dist/routes/saas-reseller.js';
import { loadConfig } from '../dist/config.js';
import { createRouterApp } from '../dist/index.js';
import { registerWeatherSecurityDomainWrappers } from '../dist/vendors/zero-cogs/weather-security-domain.js';
import { fakeBilling, callInvoke } from './helpers/invoke-harness.js';

const PUBLIC_DNS = async (hostname) => {
  if (hostname === 'private-target.example.com') {
    return [{ address: '10.0.0.5', family: 4 }];
  }
  if (hostname === 'metadata-target.example.com') {
    return [{ address: '169.254.169.254', family: 4 }];
  }
  return [{ address: '93.184.216.34', family: 4 }];
};

const STATE_KEY = 'ef'.repeat(32);

const EXPECTED_SLUGS = [
  'open-meteo-forecast',
  'open-meteo-geocode',
  'open-meteo-archive',
  'rdap-domain',
  'rdap-ip',
  'cloudflare-doh-lookup',
  'cisa-kev-search',
  'osv-query-package',
  'osv-vuln-detail',
  'endoflife-product',
  'nager-public-holidays'
];

function makeCandidate(spec) {
  return {
    id: spec.slug,
    name: spec.name,
    url: spec.upstreamBaseUrl,
    priceSats: 0,
    latencyMs: 50,
    httpMethod: spec.httpMethod,
    score: 1,
    fallback: false,
    degradedRoutes: [],
    belowCatalogFloor: false,
    resaleTier: 'zero_cogs_public',
    wrapperSlug: spec.slug
  };
}

async function quoteAndRedeem(route, registry, slug, params, fetchImpl) {
  const spec = registry.get(slug);
  assert.ok(spec, `Expected wrapper ${slug} to be registered`);
  const quote = await route.quote(
    makeCandidate(spec),
    { url: spec.upstreamBaseUrl, method: spec.httpMethod, params },
    { fetchImpl }
  );
  const res = await route.redeem(
    {
      redeem_url: quote.redeemUrl,
      http_method: quote.httpMethod,
      body: quote.body ?? null,
      credential: quote.paymentRequest.credential,
      headers: quote.headers ?? null,
      params: quote.params ?? null
    },
    { proof: `zero-cogs:${slug}:${'0'.repeat(64)}` },
    { timeoutMs: 5000, fetchImpl }
  );
  return { quote, res, body: await res.json() };
}

// =========================================================================
// 1. Registration & Wrapper Metadata
// =========================================================================

const TEST_OPEN_METEO_COMMERCIAL_KEY = 'test-open-meteo-commercial-key';

describe('1. Wave 1C registration, metadata, and safety defaults', () => {
  test('registers 8 wrappers by default and all 11 with Open-Meteo commercial key, canonical capabilities, $0 COGS, strict redirect lockdown, and unchanged default routeOrder', () => {
    const defaultRegistry = createVendorRegistry();
    registerWeatherSecurityDomainWrappers(defaultRegistry);
    assert.equal(defaultRegistry.list().length, 8);
    assert.equal(defaultRegistry.get('open-meteo-forecast'), undefined);
    assert.equal(defaultRegistry.get('open-meteo-geocode'), undefined);
    assert.equal(defaultRegistry.get('open-meteo-archive'), undefined);

    const registry = createVendorRegistry();
    registerWeatherSecurityDomainWrappers(registry, {
      openMeteoCommercialApiKey: TEST_OPEN_METEO_COMMERCIAL_KEY
    });

    const listed = registry.list();
    assert.equal(listed.length, 11);
    assert.deepEqual(
      listed.map((s) => s.slug).sort(),
      [...EXPECTED_SLUGS].sort()
    );

    const canonicalSet = new Set(CANONICAL_CAPABILITIES);
    for (const spec of listed) {
      assert.equal(spec.cogsUsd, 0, `${spec.slug}: cogsUsd must be 0`);
      assert.equal(spec.priceUsd, 0.01, `${spec.slug}: priceUsd must be 0.01`);
      assert.equal(spec.resaleTier, 'zero_cogs_public', `${spec.slug}: resaleTier`);
      assert.ok(canonicalSet.has(spec.capability), `${spec.slug}: canonical capability`);
      assert.equal(typeof spec.inputSchema, 'object');
      assert.equal(spec.inputSchema.type, 'object');

      if (spec.slug === 'rdap-domain' || spec.slug === 'rdap-ip') {
        assert.equal(spec.allowCrossOriginRedirects, true, `${spec.slug} must enable cross-origin redirects`);
        assert.equal(spec.maxRedirects, 3, `${spec.slug} must allow up to 3 redirects`);
      } else {
        assert.equal(spec.allowCrossOriginRedirects ?? false, false, `${spec.slug} must remain same-origin locked`);
        assert.equal(spec.maxRedirects ?? 0, 0, `${spec.slug} must disallow redirects`);
      }
    }

    // Default routeOrder includes all 4 direct/reseller rails (l402space removed from default)
    const cfg = loadConfig({ ROUTER_STATE_KEY: STATE_KEY });
    assert.deepEqual(cfg.routeOrder, ['saas-reseller', 'direct-x402', 'direct-mpp', 'direct-l402']);

    // Verify shared bucketKeys and TTLs match spec
    assert.equal(registry.get('open-meteo-forecast').rateLimit.bucketKey, 'open-meteo');
    assert.equal(registry.get('open-meteo-geocode').rateLimit.bucketKey, 'open-meteo');
    assert.equal(registry.get('open-meteo-archive').rateLimit.bucketKey, 'open-meteo');
    assert.equal(registry.get('rdap-domain').rateLimit.bucketKey, 'rdap.org');
    assert.equal(registry.get('rdap-ip').rateLimit.bucketKey, 'rdap.org');
    assert.equal(registry.get('osv-query-package').rateLimit.bucketKey, 'api.osv.dev');
    assert.equal(registry.get('osv-vuln-detail').rateLimit.bucketKey, 'api.osv.dev');
    assert.equal(registry.get('cisa-kev-search').maxBytes, 10 * 1024 * 1024);
    assert.equal(registry.get('cisa-kev-search').cacheTtlMs, 21_600_000);
  });

  test('VendorRegistry rejects allowCrossOriginRedirects on non-GET wrappers and invalid acceptedStatuses/postProcess', () => {
    const registry = createVendorRegistry();
    const base = {
      slug: 'bad-cross-origin-post',
      name: 'Bad POST Redirect',
      capability: 'domain-intel',
      upstreamBaseUrl: 'https://example.com',
      httpMethod: 'POST',
      paramsSchema: z.object({}),
      inputSchema: { type: 'object', properties: {} },
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      rateLimit: { requestsPerSecond: 1 },
      allowCrossOriginRedirects: true,
      buildRequest: () => ({ url: 'https://example.com/test' }),
      parseResponse: () => ({ ok: true })
    };

    assert.throws(
      () => registry.register(base),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
    );

    assert.throws(
      () =>
        registry.register({
          ...base,
          slug: 'bad-accepted-status',
          httpMethod: 'GET',
          allowCrossOriginRedirects: false,
          acceptedStatuses: [999]
        }),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
    );

    assert.throws(
      () =>
        registry.register({
          ...base,
          slug: 'bad-post-process',
          httpMethod: 'GET',
          allowCrossOriginRedirects: false,
          postProcess: 'not-a-fn'
        }),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR'
    );
  });
});

// =========================================================================
// 2. Strict Parameter Validation Across All 11 Wrappers
// =========================================================================

describe('2. Strict Zod v4 validation across all 11 wrappers', () => {
  const registry = createVendorRegistry();
  registerWeatherSecurityDomainWrappers(registry, {
    openMeteoCommercialApiKey: TEST_OPEN_METEO_COMMERCIAL_KEY
  });
  const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS });
  const neverFetch = async () => {
    throw new Error('fetch must not be called on validation failure');
  };

  async function expectValidationFail(slug, params, label) {
    const spec = registry.get(slug);
    await assert.rejects(
      () =>
        route.quote(
          makeCandidate(spec),
          { url: spec.upstreamBaseUrl, method: spec.httpMethod, params },
          { fetchImpl: neverFetch }
        ),
      (err) => err instanceof VendorError && err.code === 'VALIDATION_ERROR',
      `Expected VALIDATION_ERROR for ${slug}: ${label}`
    );
  }

  test('open-meteo-forecast rejects out-of-range coords, coerced strings/null/bools, and unknown metrics', async () => {
    await expectValidationFail('open-meteo-forecast', { latitude: 91, longitude: 0 }, 'lat > 90');
    await expectValidationFail('open-meteo-forecast', { latitude: -90.1, longitude: 0 }, 'lat < -90');
    await expectValidationFail('open-meteo-forecast', { latitude: 0, longitude: 181 }, 'lon > 180');
    await expectValidationFail('open-meteo-forecast', { latitude: '40.7', longitude: -74 }, 'string lat coercion');
    await expectValidationFail('open-meteo-forecast', { latitude: null, longitude: -74 }, 'null lat coercion');
    await expectValidationFail('open-meteo-forecast', { latitude: true, longitude: -74 }, 'boolean lat coercion');
    await expectValidationFail(
      'open-meteo-forecast',
      { latitude: 40.7, longitude: -74, current: ['temperature_2m', 'evil_param=1'] },
      'invalid current metric'
    );
    await expectValidationFail(
      'open-meteo-forecast',
      { latitude: 40.7, longitude: -74, daily: ['not_a_real_metric'] },
      'invalid daily metric'
    );
    await expectValidationFail(
      'open-meteo-forecast',
      { latitude: 40.7, longitude: -74, forecast_days: '7' },
      'string forecast_days coercion'
    );
  });

  test('open-meteo-geocode rejects short queries and coerced count', async () => {
    await expectValidationFail('open-meteo-geocode', { query: 'a' }, 'too short');
    await expectValidationFail('open-meteo-geocode', { query: '  x  ' }, 'trimmed too short');
    await expectValidationFail('open-meteo-geocode', { query: 'Austin', count: '5' }, 'string count coercion');
    await expectValidationFail('open-meteo-geocode', { query: 'Austin', count: 25 }, 'count > 20');
  });

  test('open-meteo-archive rejects calendar rollovers, reversed dates, > 366d span, and year bounds', async () => {
    await expectValidationFail(
      'open-meteo-archive',
      { latitude: 30.26, longitude: -97.74, start_date: '2026-02-30', end_date: '2026-03-01' },
      'Feb 30 rollover'
    );
    await expectValidationFail(
      'open-meteo-archive',
      { latitude: 30.26, longitude: -97.74, start_date: '2025-02-29', end_date: '2025-03-01' },
      'non-leap Feb 29'
    );
    await expectValidationFail(
      'open-meteo-archive',
      { latitude: 30.26, longitude: -97.74, start_date: '2025-05-10', end_date: '2025-05-01' },
      'start_date > end_date'
    );
    await expectValidationFail(
      'open-meteo-archive',
      { latitude: 30.26, longitude: -97.74, start_date: '2024-01-01', end_date: '2025-01-02' },
      'span > 366 days'
    );
    await expectValidationFail(
      'open-meteo-archive',
      { latitude: 30.26, longitude: -97.74, start_date: '1939-12-31', end_date: '1940-01-05' },
      'year < 1940'
    );
  });

  test('rdap-domain rejects private/local TLDs, single-label hosts, IPs, underscores, and double dots', async () => {
    for (const bad of [
      'localhost',
      'foo.localhost',
      'printer.local',
      'router.railway.internal',
      '1.0.0.127.in-addr.arpa',
      'site.test',
      'site.invalid',
      'box.lan',
      'host.localdomain',
      'singlelabel',
      '1.1.1.1',
      '2606:4700:4700::1111',
      '_dmarc.example.com',
      'example.com..',
      '../ip/1.1.1.1',
      'a'.repeat(254) + '.com'
    ]) {
      await expectValidationFail('rdap-domain', { domain: bad }, `domain="${bad}"`);
    }
  });

  test('rdap-ip rejects private IPs, IPv6 % zone-ID path traversal, brackets, CIDR, and preserves IPv6 colons', async () => {
    for (const bad of [
      '127.0.0.1',
      '10.0.0.1',
      '169.254.169.254',
      '192.168.1.1',
      '::1',
      'fe80::1',
      'fc00::1',
      '::ffff:127.0.0.1',
      '2606:4700:4700::1111%/../domain/example.com',
      '2606:4700:4700::1111%eth0',
      '[2606:4700:4700::1111]',
      '1.1.1.0/24',
      '0177.0.0.1',
      '1.1.1.1/../../domain/example.com'
    ]) {
      await expectValidationFail('rdap-ip', { ip: bad }, `ip="${bad}"`);
    }

    // Valid public IPv6 preserves literal colons without percent-encoding
    const spec = registry.get('rdap-ip');
    const quote = await route.quote(
      makeCandidate(spec),
      { url: spec.upstreamBaseUrl, method: 'GET', params: { ip: ' 2606:4700:4700::1111 ' } },
      { fetchImpl: neverFetch }
    );
    assert.equal(quote.redeemUrl, 'https://rdap.org/ip/2606:4700:4700::1111');
  });

  test('cloudflare-doh-lookup rejects ANY record type & private TLDs, accepts underscore owner names', async () => {
    await expectValidationFail('cloudflare-doh-lookup', { domain: 'example.com', type: 'ANY' }, 'ANY type');
    await expectValidationFail('cloudflare-doh-lookup', { domain: 'host.local', type: 'A' }, '.local TLD');
    await expectValidationFail('cloudflare-doh-lookup', { domain: '1.1.1.1', type: 'A' }, 'IP literal');

    const spec = registry.get('cloudflare-doh-lookup');
    const quote = await route.quote(
      makeCandidate(spec),
      { url: spec.upstreamBaseUrl, method: 'GET', params: { domain: '_dmarc.example.com.', type: ' txt ' } },
      { fetchImpl: neverFetch }
    );
    assert.equal(quote.redeemUrl, 'https://cloudflare-dns.com/dns-query?name=_dmarc.example.com&type=TXT');
    assert.equal(quote.headers?.Accept, 'application/dns-json');
  });

  test('osv-query-package enforces case-sensitive ecosystem allowlist and accepts scoped package names', async () => {
    await expectValidationFail('osv-query-package', { ecosystem: 'pypi', name: 'requests' }, 'lowercase pypi');
    await expectValidationFail('osv-query-package', { ecosystem: 'NPM', name: 'lodash' }, 'uppercase NPM');
    await expectValidationFail('osv-query-package', { ecosystem: 'npm', name: 'bad name' }, 'whitespace in name');

    const spec = registry.get('osv-query-package');
    const q1 = await route.quote(
      makeCandidate(spec),
      { url: spec.upstreamBaseUrl, method: 'POST', params: { ecosystem: 'PyPI', name: 'requests' } },
      { fetchImpl: neverFetch }
    );
    assert.equal(q1.headers?.['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(q1.body), { package: { ecosystem: 'PyPI', name: 'requests' } });
    assert.equal('version' in JSON.parse(q1.body), false, 'undefined version must be omitted');

    const q2 = await route.quote(
      makeCandidate(spec),
      { url: spec.upstreamBaseUrl, method: 'POST', params: { ecosystem: 'npm', name: '@scope/pkg', version: '1.2.3' } },
      { fetchImpl: neverFetch }
    );
    assert.deepEqual(JSON.parse(q2.body), { package: { ecosystem: 'npm', name: '@scope/pkg' }, version: '1.2.3' });
  });

  test('osv-vuln-detail and endoflife-product reject path traversal, .., leading/trailing dots', async () => {
    for (const badId of ['..', '../foo', 'GHSA-..123', '.CVE-2024-1234', 'CVE-2024-1234.', 'a/b', 'ab']) {
      await expectValidationFail('osv-vuln-detail', { id: badId }, `id="${badId}"`);
    }
    for (const badProd of ['..', '../etc', 'node..js', '.nodejs', 'nodejs.', 'NodeJS', 'node/js']) {
      await expectValidationFail('endoflife-product', { product: badProd }, `product="${badProd}"`);
    }
  });

  test('nager-public-holidays enforces strict year bounds/type and normalizes country_code to uppercase', async () => {
    await expectValidationFail('nager-public-holidays', { year: '2026', country_code: 'US' }, 'string year');
    await expectValidationFail('nager-public-holidays', { year: 1969, country_code: 'US' }, 'year < 1970');
    await expectValidationFail('nager-public-holidays', { year: 2101, country_code: 'US' }, 'year > 2100');
    await expectValidationFail('nager-public-holidays', { year: 2026, country_code: 'USA' }, '3-letter country');
    await expectValidationFail('nager-public-holidays', { year: 2026, country_code: '12' }, 'numeric country');

    const spec = registry.get('nager-public-holidays');
    const quote = await route.quote(
      makeCandidate(spec),
      { url: spec.upstreamBaseUrl, method: 'GET', params: { year: 2026, country_code: 'us' } },
      { fetchImpl: neverFetch }
    );
    assert.equal(quote.redeemUrl, 'https://date.nager.at/api/v3/PublicHolidays/2026/US');
  });
});

// =========================================================================
// 3. Cross-Origin RDAP Redirects & Per-Hop SSRF Lockdown
// =========================================================================

describe('3. Cross-origin RDAP 302 redirects, header stripping, and SSRF lockdown', () => {
  test('rdap-domain follows cross-origin HTTPS 302 redirect and strips Authorization/Cookie/Proxy-Authorization', async () => {
    const registry = createVendorRegistry();
    registerWeatherSecurityDomainWrappers(registry);
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS });

    const seenCalls = [];
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      seenCalls.push({ url: u, headers: { ...(init.headers ?? {}) } });
      if (u === 'https://rdap.org/domain/example.com') {
        return new Response('', {
          status: 302,
          headers: { location: 'https://rdap.verisign.com/com/v1/domain/example.com' }
        });
      }
      if (u === 'https://rdap.verisign.com/com/v1/domain/example.com') {
        return new Response(
          JSON.stringify({
            ldhName: 'EXAMPLE.COM',
            handle: '2336799_DOMAIN_COM-VRSN',
            status: ['client delete prohibited', 'client transfer prohibited'],
            nameservers: [{ ldhName: 'A.IANA-SERVERS.NET' }, { ldhName: 'B.IANA-SERVERS.NET' }],
            events: [
              { eventAction: 'registration', eventDate: '1995-08-14T04:00:00Z' },
              { eventAction: 'expiration', eventDate: '2027-08-13T04:00:00Z' }
            ],
            entities: [
              {
                handle: '376',
                roles: ['registrar'],
                publicIds: [{ type: 'IANA Registrar ID', identifier: '376' }],
                vcardArray: ['vcard', [['version', {}, 'text', '4.0'], ['fn', {}, 'text', 'RESERVED-Internet Assigned Numbers Authority']]]
              }
            ],
            secureDNS: { delegationSigned: true }
          }),
          { status: 200, headers: { 'content-type': 'application/rdap+json' } }
        );
      }
      throw new Error(`unexpected URL ${u}`);
    };

    const { body } = await quoteAndRedeem(route, registry, 'rdap-domain', { domain: 'Example.COM.' }, fetchImpl);
    assert.equal(seenCalls.length, 2);
    assert.equal(body.found, true);
    assert.equal(body.domain, 'example.com');
    assert.equal(
      body.source_url,
      'https://rdap.verisign.com/com/v1/domain/example.com',
      'rdap-domain source_url must reflect post-redirect canonical URL'
    );
    assert.deepEqual(body.nameservers, ['a.iana-servers.net', 'b.iana-servers.net']);
    assert.equal(body.registrar?.name, 'RESERVED-Internet Assigned Numbers Authority');
    assert.equal(body.dnssec_signed, true);

    // rdap-ip post-redirect canonical source_url + non-standard redirect path fallbacks for rdap-domain/rdap-ip
    const ipRedirectFetch = async (url) => {
      const u = String(url);
      if (u === 'https://rdap.org/ip/1.1.1.1') {
        return new Response('', {
          status: 302,
          headers: { location: 'https://rdap.arin.net/registry/ip/1.1.1.1' }
        });
      }
      if (u === 'https://rdap.arin.net/registry/ip/1.1.1.1') {
        return new Response(
          JSON.stringify({ handle: 'NET-1-1-1-0-1', name: 'APNIC-LABS', ipVersion: 'v4' }),
          { status: 200, headers: { 'content-type': 'application/rdap+json' } }
        );
      }
      throw new Error(`unexpected URL ${u}`);
    };
    const ipRes = await quoteAndRedeem(route, registry, 'rdap-ip', { ip: '1.1.1.1' }, ipRedirectFetch);
    assert.equal(ipRes.body.found, true);
    assert.equal(
      ipRes.body.source_url,
      'https://rdap.arin.net/registry/ip/1.1.1.1',
      'rdap-ip source_url must reflect post-redirect canonical URL'
    );

    const nonStandardDomain404 = async (url) => {
      const u = String(url);
      if (u.startsWith('https://rdap.org/')) {
        return new Response('', {
          status: 302,
          headers: { location: 'https://rdap.registry.example/lookup?q=missing.example' }
        });
      }
      return new Response('Not Found', { status: 404 });
    };
    const dom404 = await quoteAndRedeem(route, registry, 'rdap-domain', { domain: 'missing.example' }, nonStandardDomain404);
    assert.equal(dom404.body.found, false);
    assert.equal(dom404.body.domain, 'missing.example');

    const nonStandardDomainNoLdh = async (url) => {
      const u = String(url);
      if (u.startsWith('https://rdap.org/')) {
        return new Response('', {
          status: 302,
          headers: { location: 'https://rdap.registry.example/lookup?q=minimal.example' }
        });
      }
      return new Response(JSON.stringify({ handle: 'MIN-1' }), { status: 200 });
    };
    const domMin = await quoteAndRedeem(route, registry, 'rdap-domain', { domain: 'minimal.example' }, nonStandardDomainNoLdh);
    assert.equal(domMin.body.found, true);
    assert.equal(domMin.body.domain, 'minimal.example');
    assert.equal(domMin.body.source_url, 'https://rdap.registry.example/lookup?q=minimal.example');

    const nonStandardIp404 = async (url) => {
      const u = String(url);
      if (u.startsWith('https://rdap.org/')) {
        return new Response('', {
          status: 302,
          headers: { location: 'https://rdap.registry.example/lookup?q=93.184.216.34' }
        });
      }
      return new Response('Not Found', { status: 404 });
    };
    const ip404 = await quoteAndRedeem(route, registry, 'rdap-ip', { ip: '93.184.216.34' }, nonStandardIp404);
    assert.equal(ip404.body.found, false);
    assert.equal(ip404.body.ip, '93.184.216.34');

    // Direct safeFetch test verifying Authorization, Cookie, and Proxy-Authorization stripping across origins
    const directCalls = [];
    const headerCheckFetch = async (url, init = {}) => {
      const u = String(url);
      directCalls.push({ url: u, headers: { ...(init.headers ?? {}) } });
      if (u.startsWith('https://rdap.org/')) {
        return new Response('', {
          status: 302,
          headers: { location: 'https://rdap.arin.net/registry/ip/1.1.1.1' }
        });
      }
      return new Response('{"ok":true}', { status: 200 });
    };

    const directRes = await safeFetch('https://rdap.org/ip/1.1.1.1', {
      baseUrl: 'https://rdap.org',
      method: 'GET',
      headers: {
        Accept: 'application/rdap+json',
        Authorization: 'Bearer secret-token',
        Cookie: 'session=abc',
        'Proxy-Authorization': 'Basic dXNlcjpwYXNz'
      },
      maxRedirects: 3,
      allowCrossOriginRedirects: true,
      fetchImpl: headerCheckFetch,
      resolveDns: PUBLIC_DNS
    });
    assert.equal(directRes.status, 200);
    assert.equal(directCalls.length, 2);
    // Hop 0 preserves non-L402 Authorization while hard privacy/hop-by-hop blocklist strips Cookie & Proxy-Authorization on all hops
    assert.equal(directCalls[0].headers.Authorization, 'Bearer secret-token');
    assert.equal(directCalls[0].headers.Cookie, undefined);
    assert.equal(directCalls[0].headers['Proxy-Authorization'], undefined);
    // Hop 1 (cross-origin) stripped Authorization too while preserving Accept & User-Agent
    assert.equal(directCalls[1].headers.Authorization, undefined);
    assert.equal(directCalls[1].headers.Cookie, undefined);
    assert.equal(directCalls[1].headers['Proxy-Authorization'], undefined);
    assert.equal(directCalls[1].headers.Accept, 'application/rdap+json');
  });

  test('blocks cross-origin 302 to http://, private IP literal, private-DNS hostname, and non-RDAP redirects', async () => {
    const registry = createVendorRegistry();
    registerWeatherSecurityDomainWrappers(registry);
    const route = createSaasResellerRoute({
      registry,
      resolveDns: PUBLIC_DNS,
      rateLimiter: { acquire: async () => {} }
    });

    const maliciousTargets = [
      ['http downgrade', 'http://rdap.verisign.com/com/v1/domain/example.com'],
      ['private IP literal', 'https://169.254.169.254/latest/meta-data'],
      ['hostname resolving to RFC1918', 'https://private-target.example.com/rdap'],
      ['hostname resolving to metadata IP', 'https://metadata-target.example.com/rdap'],
      ['userinfo in redirect URL', 'https://user:pass@rdap.verisign.com/com/v1/domain/example.com']
    ];

    for (const [label, target] of maliciousTargets) {
      let calledTarget = false;
      const evilFetch = async (url) => {
        if (String(url).startsWith('https://rdap.org/')) {
          return new Response('', { status: 302, headers: { location: target } });
        }
        calledTarget = true;
        return new Response('should never reach target', { status: 200 });
      };

      await assert.rejects(
        () => quoteAndRedeem(route, registry, 'rdap-domain', { domain: 'example.com' }, evilFetch),
        (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED',
        `Expected SSRF_BLOCKED for RDAP redirect (${label})`
      );
      assert.equal(calledTarget, false, `must not fetch blocked redirect target (${label})`);
    }

    // Non-RDAP wrapper still rejects 302 with SSRF_BLOCKED
    const nonRdapRedirectFetch = async () =>
      new Response('', { status: 302, headers: { location: 'https://endoflife.date/api/python.json' } });
    await assert.rejects(
      () => quoteAndRedeem(route, registry, 'endoflife-product', { product: 'nodejs' }, nonRdapRedirectFetch),
      (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED'
    );

    // Direct safeFetch rejects POST cross-origin 307 redirect even if allowCrossOriginRedirects is true
    await assert.rejects(
      () =>
        safeFetch('https://rdap.org/submit', {
          baseUrl: 'https://rdap.org',
          method: 'POST',
          body: '{}',
          maxRedirects: 2,
          allowCrossOriginRedirects: true,
          resolveDns: PUBLIC_DNS,
          fetchImpl: async () =>
            new Response('', { status: 307, headers: { location: 'https://other.example.com/submit' } })
        }),
      (err) => err instanceof VendorError && err.code === 'SSRF_BLOCKED'
    );
  });
});

// =========================================================================
// 4. HTTP 404 Negative Lookups, No Degradation, and 503 Failure Handling
// =========================================================================

describe('4. HTTP 404 negative lookups (uncached, non-degrading) vs 503 failures', () => {
  test('404 on the 5 lookup wrappers returns structured { found: false } and is never cached', async () => {
    const registry = createVendorRegistry();
    registerWeatherSecurityDomainWrappers(registry);
    const cache = createVendorCache();
    const route = createSaasResellerRoute({
      registry,
      resolveDns: PUBLIC_DNS,
      cache,
      rateLimiter: { acquire: async () => {} }
    });

    const cases = [
      ['rdap-domain', { domain: 'nonexistent-domain-xyz.com' }],
      ['rdap-ip', { ip: '93.184.216.34' }],
      ['osv-vuln-detail', { id: 'GHSA-0000-0000-0000' }],
      ['endoflife-product', { product: 'unknown-product' }],
      ['nager-public-holidays', { year: 2026, country_code: 'ZZ' }]
    ];

    for (const [slug, params] of cases) {
      let fetchCalls = 0;
      const fetch404 = async () => {
        fetchCalls += 1;
        return new Response('Not Found', { status: 404 });
      };

      const r1 = await quoteAndRedeem(route, registry, slug, params, fetch404);
      assert.equal(r1.res.status, 200, `${slug} 404 should normalize to 200`);
      assert.equal(r1.body.found, false, `${slug} 404 must return found: false`);
      assert.equal(r1.body.status_code, 404);

      // Call again: must NOT be cached (fetchCalls increments to 2)
      const r2 = await quoteAndRedeem(route, registry, slug, params, fetch404);
      assert.equal(r2.body.found, false);
      assert.equal(fetchCalls, 2, `${slug} 404 response must never be cached`);
    }

    assert.equal(cache.stats().entries, 0, 'no 404 responses should enter cache');
  });

  test('end-to-end 404 on rdap-domain does NOT write degraded_candidates; 503 DOES void hold and degrade', async (t) => {
    const vendorRegistry = createVendorRegistry();
    registerWeatherSecurityDomainWrappers(vendorRegistry);

    let mode = '404';
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/domain-intel/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'rdap-domain',
                name: 'RDAP Domain Lookup',
                url: 'https://rdap.org',
                protocol: 'L402',
                rails: ['reseller'],
                capabilities: ['domain-intel'],
                supply_tier: 'tier1_curated',
                resale_tier: 'zero_cogs_public',
                wrapper_slug: 'rdap-domain',
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.01,
                price_sats: 0,
                latency_p50_ms: 80,
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://rdap.org/domain/')) {
        return mode === '404'
          ? new Response('not found', { status: 404 })
          : new Response('upstream unavailable', { status: 503 });
      }
      throw new Error(`unexpected fetch URL: ${u}`);
    };

    const billing = fakeBilling();
    const cfg = loadConfig({
      ROUTER_DATA_DIR: mkdtempSync(join(tmpdir(), 'wave1c-404-')),
      ROUTER_STATE_KEY: STATE_KEY,
      SETTLEMENT_ADAPTER: 'breez-spark',
      ROUTER_ROUTE_ORDER: 'saas-reseller',
      ROUTER_MAX_SATS_PER_JOB: '2000',
      ROUTER_MAX_TOTAL_SATS: '20000'
    });
    const { app, shutdown, routerDb, billingLedger } = createRouterApp(cfg, {
      fetchImpl,
      btcUsd: async () => 80000,
      vendorRegistry,
      resolveDns: PUBLIC_DNS
    });
    billingLedger.creditAccount({
      accountId: 'wire-test-agent',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 10_000_000,
      refId: 'seed:wave1c-404'
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    // 1. 404 lookup succeeds with { found: false } and leaves degraded_candidates empty
    const args404 = {
      capability: 'domain-intel',
      input: JSON.stringify({ domain: 'missing-example.com' }),
      max_price_usd: 1.0
    };
    const cold1 = await callInvoke(baseUrl, args404);
    const done1 = await callInvoke(baseUrl, args404, {
      inputResponses: { consent: { action: 'accept', content: { approve: true } } },
      requestState: cold1.result.requestState
    });
    assert.ok(!done1.result.isError, JSON.stringify(done1.result));
    const parsed404 = JSON.parse(done1.result.content[0].text);
    assert.equal(parsed404.found, false);
    assert.equal(routerDb.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c, 0);
    assert.equal(billingLedger.getBalance('wire-test-agent').paidMicros, 10_000_000 - 10_000);

    // 2. 503 failure releases reservation and degrades candidate
    mode = '503';
    const args503 = {
      capability: 'domain-intel',
      input: JSON.stringify({ domain: 'outage-example.com' }),
      max_price_usd: 1.0
    };
    const cold2 = await callInvoke(baseUrl, args503);
    const done2 = await callInvoke(baseUrl, args503, {
      inputResponses: { consent: { action: 'accept', content: { approve: true } } },
      requestState: cold2.result.requestState
    });
    assert.equal(done2.result.isError, true);
    assert.equal(billingLedger.getBalance('wire-test-agent').paidMicros, 10_000_000 - 10_000);
    assert.equal(routerDb.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c, 1);
  });
});

// =========================================================================
// 5. Empty, Polymorphic, and Edge-Case Response Normalization
// =========================================================================

describe('5. Empty, polymorphic, and partial payload fixtures', () => {
  test('handles Nager 204 empty body, OSV empty {} & large versions[], Open-Meteo error/empty, DoH NXDOMAIN, endoflife mixed types, and partial RDAP', async () => {
    const registry = createVendorRegistry();
    registerWeatherSecurityDomainWrappers(registry, {
      openMeteoCommercialApiKey: TEST_OPEN_METEO_COMMERCIAL_KEY
    });
    const route = createSaasResellerRoute({
      registry,
      resolveDns: PUBLIC_DNS,
      rateLimiter: { acquire: async () => {} }
    });

    // 1. Nager.Date HTTP 204 empty body -> { found: true, holidays: [] }
    const nager204 = await quoteAndRedeem(
      route,
      registry,
      'nager-public-holidays',
      { year: 2026, country_code: 'us' },
      async () => new Response(null, { status: 204 })
    );
    assert.equal(nager204.body.found, true);
    assert.equal(nager204.body.country_code, 'US');
    assert.deepEqual(nager204.body.holidays, []);

    // 2. OSV empty {} -> vulnerabilities: []
    const osvEmpty = await quoteAndRedeem(
      route,
      registry,
      'osv-query-package',
      { ecosystem: 'npm', name: 'safe-pkg' },
      async (_url, init) => {
        assert.equal(init.method, 'POST');
        assert.equal(init.headers['Content-Type'], 'application/json');
        return new Response('{}', { status: 200 });
      }
    );
    assert.equal(osvEmpty.body.total_count, 0);
    assert.deepEqual(osvEmpty.body.vulnerabilities, []);

    // 3. OSV large affected[].versions[] and > 100 vulns -> bounded summaries without raw versions[]
    const hugeVersions = Array.from({ length: 5000 }, (_, i) => `1.0.${i}`);
    const manyVulns = Array.from({ length: 120 }, (_, i) => ({
      id: `GHSA-test-${i}`,
      summary: `Vuln ${i}`,
      affected: [
        {
          package: { ecosystem: 'npm', name: 'huge-pkg' },
          versions: i === 0 ? hugeVersions : ['1.0.0', '1.0.1']
        }
      ]
    }));
    const osvBounded = await quoteAndRedeem(
      route,
      registry,
      'osv-query-package',
      { ecosystem: 'npm', name: 'huge-pkg' },
      async () => new Response(JSON.stringify({ vulns: manyVulns }), { status: 200 })
    );
    assert.equal(osvBounded.body.total_count, 120);
    assert.equal(osvBounded.body.returned, 100);
    assert.equal(osvBounded.body.truncated, true);
    assert.equal(osvBounded.body.vulnerabilities[0].affected[0].versions_count, 5000);
    assert.equal('versions' in osvBounded.body.vulnerabilities[0].affected[0], false);

    // 4. Open-Meteo Geocode omitted results -> []
    const geoEmpty = await quoteAndRedeem(
      route,
      registry,
      'open-meteo-geocode',
      { query: 'ZzzNoSuchCity' },
      async (url) => {
        const u = new URL(String(url));
        assert.equal(u.searchParams.get('language'), 'en');
        assert.equal(u.searchParams.get('format'), 'json');
        return new Response(JSON.stringify({ generationtime_ms: 0.4 }), { status: 200 });
      }
    );
    assert.equal(geoEmpty.body.count, 0);
    assert.deepEqual(geoEmpty.body.results, []);

    // 5. Open-Meteo { error: true, reason: ... } -> PARSE_ERROR & uncached
    const omCache = createVendorCache();
    const omRoute = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache: omCache });
    await assert.rejects(
      () =>
        quoteAndRedeem(
          omRoute,
          registry,
          'open-meteo-forecast',
          { latitude: 30.26, longitude: -97.74 },
          async () => new Response(JSON.stringify({ error: true, reason: 'Invalid parameter' }), { status: 200 })
        ),
      (err) => err instanceof VendorError && err.code === 'PARSE_ERROR'
    );
    assert.equal(omCache.stats().entries, 0, 'Open-Meteo error:true must not be cached');

    // 6. Open-Meteo Archive normal happy path + deduped daily params
    const archiveOk = await quoteAndRedeem(
      route,
      registry,
      'open-meteo-archive',
      {
        latitude: 30.26,
        longitude: -97.74,
        start_date: '2024-02-28',
        end_date: '2024-02-29',
        daily: ['temperature_2m_max', 'temperature_2m_max', 'precipitation_sum']
      },
      async (url) => {
        const u = new URL(String(url));
        assert.equal(u.searchParams.get('daily'), 'temperature_2m_max,precipitation_sum');
        return new Response(
          JSON.stringify({
            latitude: 30.26,
            longitude: -97.74,
            daily: { time: ['2024-02-28', '2024-02-29'], temperature_2m_max: [25, 22] }
          }),
          { status: 200 }
        );
      }
    );
    assert.deepEqual(archiveOk.body.daily.time, ['2024-02-28', '2024-02-29']);

    // 7. Cloudflare DoH NXDOMAIN (Status: 3, omitted Answer) + Accept: application/dns-json
    const dohNx = await quoteAndRedeem(
      route,
      registry,
      'cloudflare-doh-lookup',
      { domain: '_dmarc.nx-example.com', type: 'TXT' },
      async (_url, init) => {
        assert.equal(init.headers.Accept, 'application/dns-json');
        return new Response(
          JSON.stringify({
            Status: 3,
            TC: false,
            RD: true,
            RA: true,
            AD: false,
            CD: false,
            Question: [{ name: '_dmarc.nx-example.com.', type: 16 }],
            Authority: [{ name: 'nx-example.com.', type: 6, TTL: 300, data: 'ns1.example.com. hostmaster.example.com. 1 2 3 4 5' }]
          }),
          { status: 200 }
        );
      }
    );
    assert.equal(dohNx.body.status, 3);
    assert.equal(dohNx.body.status_name, 'NXDOMAIN');
    assert.deepEqual(dohNx.body.answers, []);
    assert.equal(dohNx.body.authority.length, 1);

    // 8. endoflife.date mixed boolean/string eol & lts fields
    const eolMixed = await quoteAndRedeem(
      route,
      registry,
      'endoflife-product',
      { product: 'nodejs' },
      async () =>
        new Response(
          JSON.stringify([
            { cycle: '22', releaseDate: '2024-04-24', eol: '2027-04-30', lts: '2024-10-29', latest: '22.14.0', support: '2025-10-21' },
            { cycle: '23', releaseDate: '2024-10-16', eol: false, lts: false, latest: '23.9.0', support: true }
          ]),
          { status: 200 }
        )
    );
    assert.equal(eolMixed.body.found, true);
    assert.equal(eolMixed.body.cycles[0].eol, '2027-04-30');
    assert.equal(eolMixed.body.cycles[0].lts, '2024-10-29');
    assert.equal(eolMixed.body.cycles[1].eol, false);
    assert.equal(eolMixed.body.cycles[1].lts, false);
    assert.equal(eolMixed.body.cycles[1].support, true);

    // 9. Partial RDAP IP payload (omitted entities/events/status/vcardArray)
    const partialRdapIp = await quoteAndRedeem(
      route,
      registry,
      'rdap-ip',
      { ip: '1.1.1.1' },
      async () =>
        new Response(
          JSON.stringify({
            handle: 'APNIC-1-1-1-0',
            startAddress: '1.1.1.0',
            endAddress: '1.1.1.255',
            entities: [{ handle: 'ORG-1', roles: ['registrant'], vcardArray: ['vcard', 'malformed'] }]
          }),
          { status: 200 }
        )
    );
    assert.equal(partialRdapIp.body.found, true);
    assert.equal(partialRdapIp.body.handle, 'APNIC-1-1-1-0');
    assert.deepEqual(partialRdapIp.body.status, []);
    assert.deepEqual(partialRdapIp.body.events, []);
    assert.equal(partialRdapIp.body.entities[0].name, null);

    // 10. OSV vuln detail 200 happy path
    const osvDetail = await quoteAndRedeem(
      route,
      registry,
      'osv-vuln-detail',
      { id: 'GHSA-abcd-1234-efgh' },
      async () =>
        new Response(
          JSON.stringify({
            id: 'GHSA-abcd-1234-efgh',
            summary: 'Example advisory',
            details: 'Full detail text',
            aliases: ['CVE-2026-0001'],
            references: [{ type: 'ADVISORY', url: 'https://example.com/advisory' }]
          }),
          { status: 200 }
        )
    );
    assert.equal(osvDetail.body.found, true);
    assert.equal(osvDetail.body.id, 'GHSA-abcd-1234-efgh');
    assert.equal(osvDetail.body.details, 'Full detail text');
  });
});

// =========================================================================
// 6. CISA KEV Shared 6h Cache, > 2 MiB Feed, Post-Cache Filter & SQLite Round-Trip
// =========================================================================

describe('6. CISA KEV shared cache, >2 MiB payload, post-cache filtering, and SQLite pending_jobs persistence', () => {
  const STATIC_KEV_URL = 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';

  function buildKevFeedPayload(extraPaddingBytes = 0) {
    const baseVulns = [
      {
        cveID: 'CVE-2021-44228',
        vendorProject: 'Apache',
        product: 'Log4j2',
        vulnerabilityName: 'Apache Log4j2 Remote Code Execution',
        dateAdded: '2021-12-10',
        shortDescription: 'Log4j2 JNDI RCE',
        requiredAction: 'Apply updates',
        dueDate: '2021-12-24',
        knownRansomwareCampaignUse: 'Known',
        cwes: ['CWE-502']
      },
      {
        cveID: 'CVE-2023-25690',
        vendorProject: 'Apache',
        product: 'HTTP Server',
        vulnerabilityName: 'Apache HTTP Server Request Smuggling',
        dateAdded: '2023-04-10',
        shortDescription: 'mod_proxy smuggling',
        requiredAction: 'Apply updates',
        dueDate: '2023-05-01',
        knownRansomwareCampaignUse: 'Unknown',
        cwes: ['CWE-444']
      },
      {
        cveID: 'CVE-2024-38077',
        vendorProject: 'Microsoft',
        product: 'Windows Remote Desktop Licensing Service',
        vulnerabilityName: 'Microsoft RDL RCE',
        dateAdded: '2024-07-15',
        shortDescription: 'RCE in RDL',
        requiredAction: 'Apply updates',
        dueDate: '2024-08-05',
        knownRansomwareCampaignUse: 'Known',
        cwes: ['CWE-122']
      },
      {
        cveID: 'CVE-2024-21413',
        vendorProject: 'Microsoft',
        product: 'Outlook',
        vulnerabilityName: 'Microsoft Outlook RCE',
        dateAdded: '2024-02-20',
        shortDescription: 'Moniker Link RCE',
        requiredAction: 'Apply updates',
        dueDate: '2024-03-12',
        knownRansomwareCampaignUse: 'Unknown',
        cwes: ['CWE-20']
      }
    ];
    const obj = {
      title: 'CISA Catalog of Known Exploited Vulnerabilities',
      catalogVersion: '2026.12.30',
      dateReleased: '2026-12-30T12:00:00Z',
      count: baseVulns.length,
      vulnerabilities: baseVulns
    };
    if (extraPaddingBytes > 0) {
      // Simulate a > 2 MiB JSON feed (e.g. 2.6 MiB) using extra notes/whitespace
      obj.notes = 'x'.repeat(extraPaddingBytes);
    }
    return JSON.stringify(obj);
  }

  test('fetches static CISA URL once across distinct filter queries (>2 MiB feed), matches Known vs Unknown, and enforces limit', async () => {
    const registry = createVendorRegistry();
    registerWeatherSecurityDomainWrappers(registry);
    const cache = createVendorCache();
    const rateLimiter = createUpstreamRateLimiter();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache, rateLimiter });

    const bigFeedText = buildKevFeedPayload(2.6 * 1024 * 1024); // > 2 MiB DEFAULT_MAX_BYTES, < 10 MiB KEV cap
    assert.ok(Buffer.byteLength(bigFeedText, 'utf8') > 2 * 1024 * 1024);

    const fetchedUrls = [];
    const fetchImpl = async (url) => {
      fetchedUrls.push(String(url));
      return new Response(bigFeedText, { status: 200, headers: { 'content-type': 'application/json' } });
    };

    // Call 1: vendor: 'Apache' (cache MISS)
    const r1 = await quoteAndRedeem(route, registry, 'cisa-kev-search', { vendor: 'Apache' }, fetchImpl);
    assert.equal(r1.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(fetchedUrls.length, 1);
    assert.equal(fetchedUrls[0], STATIC_KEV_URL, 'must fetch exact static CISA URL with zero query params');
    assert.equal(r1.body.total_matches, 2);
    assert.deepEqual(
      r1.body.vulnerabilities.map((v) => v.cve_id),
      ['CVE-2021-44228', 'CVE-2023-25690']
    );
    assert.equal(r1.body.vulnerabilities[0].known_ransomware_campaign_use, true);
    assert.equal(r1.body.vulnerabilities[1].known_ransomware_campaign_use, false);

    // Call 2: vendor: 'Microsoft', ransomware_only: true (cache HIT — zero extra fetches!)
    const r2 = await quoteAndRedeem(
      route,
      registry,
      'cisa-kev-search',
      { vendor: 'Microsoft', ransomware_only: true },
      fetchImpl
    );
    assert.equal(r2.res.headers.get('x-402index-cache'), 'HIT');
    assert.equal(fetchedUrls.length, 1, 'second distinct filter query must reuse cached CISA feed');
    assert.equal(r2.body.total_matches, 1);
    assert.equal(r2.body.vulnerabilities[0].cve_id, 'CVE-2024-38077');
    assert.equal(r2.body.vulnerabilities[0].known_ransomware_campaign_use, true);

    // Call 3: limit enforcement (limit: 1 across all entries)
    const r3 = await quoteAndRedeem(route, registry, 'cisa-kev-search', { limit: 1 }, fetchImpl);
    assert.equal(r3.res.headers.get('x-402index-cache'), 'HIT');
    assert.equal(r3.body.total_matches, 4);
    assert.equal(r3.body.returned, 1);
    assert.equal(r3.body.truncated, true);
    assert.equal(r3.body.vulnerabilities.length, 1);
    assert.equal(fetchedUrls.length, 1);

    // Distinct filter queries produce distinct canonical quote proofs
    assert.notEqual(r1.quote.paymentRequest.raw, r2.quote.paymentRequest.raw);
  });

  test('survives full createRouterApp cold-call -> SQLite pending_jobs (params_json) -> consent retry -> redeem round-trip without cache poisoning', async (t) => {
    const vendorRegistry = createVendorRegistry();
    registerWeatherSecurityDomainWrappers(vendorRegistry);

    const feedJson = buildKevFeedPayload(0);
    let kevFetches = 0;
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/ai-security/routes')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'cisa-kev-search',
                name: 'CISA KEV Search',
                url: 'https://www.cisa.gov',
                protocol: 'L402',
                rails: ['reseller'],
                capabilities: ['ai-security'],
                supply_tier: 'tier1_curated',
                resale_tier: 'zero_cogs_public',
                wrapper_slug: 'cisa-kev-search',
                health_status: 'healthy',
                http_method: 'GET',
                price_usd: 0.01,
                price_sats: 0,
                latency_p50_ms: 80,
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u === STATIC_KEV_URL) {
        kevFetches += 1;
        return new Response(feedJson, { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected fetch URL: ${u}`);
    };

    const billing = fakeBilling();
    const cfg = loadConfig({
      ROUTER_DATA_DIR: mkdtempSync(join(tmpdir(), 'wave1c-kev-e2e-')),
      ROUTER_STATE_KEY: STATE_KEY,
      SETTLEMENT_ADAPTER: 'breez-spark',
      ROUTER_ROUTE_ORDER: 'saas-reseller',
      ROUTER_MAX_SATS_PER_JOB: '2000',
      ROUTER_MAX_TOTAL_SATS: '20000'
    });
    const { app, shutdown, routerDb, billingLedger } = createRouterApp(cfg, {
      fetchImpl,
      btcUsd: async () => 80000,
      vendorRegistry,
      resolveDns: PUBLIC_DNS
    });
    billingLedger.creditAccount({
      accountId: 'wire-test-agent',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 10_000_000,
      refId: 'seed:wave1c-kev'
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    // Query 1: vendor: 'Apache' via consent flow (exercises pending_jobs.wrapper_params_json)
    const args1 = {
      capability: 'ai-security',
      input: JSON.stringify({ vendor: 'Apache' }),
      max_price_usd: 1.0
    };
    const cold1 = await callInvoke(baseUrl, args1);
    assert.equal(cold1.result.resultType, 'input_required');
    const pendingRow = routerDb.prepare('SELECT wrapper_params_json FROM pending_jobs').get();
    assert.deepEqual(JSON.parse(pendingRow.wrapper_params_json), { vendor: 'Apache' });

    const done1 = await callInvoke(baseUrl, args1, {
      inputResponses: { consent: { action: 'accept', content: { approve: true } } },
      requestState: cold1.result.requestState
    });
    assert.ok(!done1.result.isError, JSON.stringify(done1.result));
    const parsed1 = JSON.parse(done1.result.content[0].text);
    assert.equal(parsed1.total_matches, 2);
    assert.deepEqual(
      parsed1.vulnerabilities.map((v) => v.cve_id),
      ['CVE-2021-44228', 'CVE-2023-25690']
    );
    assert.equal(kevFetches, 1);

    // Query 2: vendor: 'Microsoft', ransomware_only: true via consent flow -> reuses cache, no poisoning!
    const args2 = {
      capability: 'ai-security',
      input: JSON.stringify({ vendor: 'Microsoft', ransomware_only: true }),
      max_price_usd: 1.0
    };
    const cold2 = await callInvoke(baseUrl, args2);
    const done2 = await callInvoke(baseUrl, args2, {
      inputResponses: {
        consent: { action: 'accept', content: { approve: true } }
      },
      requestState: cold2.result.requestState
    });
    assert.ok(!done2.result.isError, JSON.stringify(done2.result));
    const parsed2 = JSON.parse(done2.result.content[0].text);
    assert.equal(parsed2.total_matches, 1);
    assert.equal(parsed2.vulnerabilities[0].cve_id, 'CVE-2024-38077');
    assert.equal(kevFetches, 1, 'second distinct query must hit shared CISA cache without re-fetching');

    // Query 3: cve_id filter via consent flow -> also forwards params & hits cache!
    const args3 = {
      capability: 'ai-security',
      input: JSON.stringify({ cve_id: 'cve-2024-21413' }),
      max_price_usd: 1.0
    };
    const cold3 = await callInvoke(baseUrl, args3);
    const done3 = await callInvoke(baseUrl, args3, {
      inputResponses: {
        consent: { action: 'accept', content: { approve: true } }
      },
      requestState: cold3.result.requestState
    });
    assert.ok(!done3.result.isError, JSON.stringify(done3.result));
    const parsed3 = JSON.parse(done3.result.content[0].text);
    assert.equal(parsed3.total_matches, 1);
    assert.equal(parsed3.vulnerabilities[0].cve_id, 'CVE-2024-21413');
    assert.equal(parsed3.vulnerabilities[0].product, 'Outlook');
    assert.equal(parsed3.vulnerabilities[0].known_ransomware_campaign_use, false);
    assert.equal(kevFetches, 1, 'third query must reuse cached CISA feed without re-fetching');
  });
});

// =========================================================================
// 7. Cache Reuse on endoflife-product (6h) and nager-public-holidays (24h)
// =========================================================================

describe('7. Cache reuse verification for endoflife-product and nager-public-holidays', () => {
  test('endoflife-product reuses 6h cache and nager-public-holidays shares 24h cache across us/US', async () => {
    const registry = createVendorRegistry();
    registerWeatherSecurityDomainWrappers(registry);
    const cache = createVendorCache();
    const route = createSaasResellerRoute({ registry, resolveDns: PUBLIC_DNS, cache });

    let eolFetches = 0;
    const eolFetch = async () => {
      eolFetches += 1;
      return new Response(
        JSON.stringify([{ cycle: '3.12', releaseDate: '2023-10-02', eol: '2028-10-31', lts: false, latest: '3.12.9' }]),
        { status: 200 }
      );
    };

    const e1 = await quoteAndRedeem(route, registry, 'endoflife-product', { product: 'python' }, eolFetch);
    const e2 = await quoteAndRedeem(route, registry, 'endoflife-product', { product: 'python' }, eolFetch);
    assert.equal(e1.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(e2.res.headers.get('x-402index-cache'), 'HIT');
    assert.equal(eolFetches, 1);

    let nagerFetches = 0;
    const nagerFetch = async () => {
      nagerFetches += 1;
      return new Response(
        JSON.stringify([
          { date: '2026-01-01', localName: "New Year's Day", name: "New Year's Day", countryCode: 'US', fixed: false, global: true, counties: null, launchYear: null, types: ['Public'] }
        ]),
        { status: 200 }
      );
    };

    const n1 = await quoteAndRedeem(route, registry, 'nager-public-holidays', { year: 2026, country_code: 'us' }, nagerFetch);
    const n2 = await quoteAndRedeem(route, registry, 'nager-public-holidays', { year: 2026, country_code: 'US' }, nagerFetch);
    assert.equal(n1.res.headers.get('x-402index-cache'), 'MISS');
    assert.equal(n2.res.headers.get('x-402index-cache'), 'HIT');
    assert.equal(nagerFetches, 1, 'us and US must share one canonical cache entry');
    assert.equal(n2.body.holidays[0].name, "New Year's Day");
  });
});
