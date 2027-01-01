import { describe, it, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'

describe('@402index/mcp-server tool handlers (InMemoryTransport)', () => {
  let client
  let server
  let originalFetch

  before(async () => {
    originalFetch = globalThis.fetch
    const mod = await import('../dist/index.js')
    server = mod.server
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
    client = new Client({ name: 'handlers-test-client', version: '1.0.0' })
    await server.connect(serverTransport)
    await client.connect(clientTransport)
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  after(async () => {
    globalThis.fetch = originalFetch
    await client.close()
    await server.close()
  })

  function spyFetch(payload, status = 200) {
    const calls = []
    globalThis.fetch = async (url, init) => {
      calls.push({ url: new URL(String(url)), init })
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => payload,
        text: async () => JSON.stringify(payload),
      }
    }
    return calls
  }

  it('lists discover_services alongside existing tools', async () => {
    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name)
    for (const expected of [
      'search_services',
      'discover_services',
      'get_service_detail',
      'list_categories',
      'get_directory_stats',
    ]) {
      assert.ok(names.includes(expected), `missing tool ${expected}`)
    }
  })

  it('search_services forwards new params including explicit false booleans, empty cursor, reliability/registered_at sort, and new sources', async () => {
    const calls = spyFetch({
      services: [
        {
          id: '550e8400-e29b-41d4-a716-446655440000',
          name: 'Test API',
          url: 'https://api.example.test/v1',
          protocol: 'MPP',
          price_sats: 10,
          price_usd: 0.01,
          health_status: 'healthy',
          related_protocols: ['L402'],
          description: 'omitted by default',
        },
      ],
      total: 1,
    })

    const res1 = await client.callTool({
      name: 'search_services',
      arguments: {
        sort: 'reliability',
        payment_asset: 'USDC',
        lnget_compatible: false,
        exclude_templates: false,
        source: 'curated',
        limit: 5,
      },
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url.pathname, '/api/v1/services')
    assert.equal(calls[0].url.searchParams.get('sort'), 'reliability')
    assert.equal(calls[0].url.searchParams.get('payment_asset'), 'USDC')
    assert.equal(calls[0].url.searchParams.get('lnget_compatible'), 'false')
    assert.equal(calls[0].url.searchParams.get('exclude_templates'), 'false')
    assert.equal(calls[0].url.searchParams.get('source'), 'curated')

    const parsed1 = JSON.parse(res1.content[0].text)
    assert.equal(parsed1.services[0].id, '550e8400-e29b-41d4-a716-446655440000')
    assert.equal(parsed1.services[0].price_usd, 0.01)
    assert.deepStrictEqual(parsed1.services[0].related_protocols, ['L402'])
    assert.equal('description' in parsed1.services[0], false)

    // Test cursor="" and registered_at + additional new sources
    const calls2 = spyFetch({ services: [], next_cursor: 'tok-2' })
    await client.callTool({
      name: 'search_services',
      arguments: {
        cursor: '',
        source: 'mppscan',
      },
    })
    assert.equal(calls2.length, 1)
    assert.equal(calls2[0].url.searchParams.has('cursor'), true)
    assert.equal(calls2[0].url.searchParams.get('cursor'), '')
    assert.equal(calls2[0].url.searchParams.get('source'), 'mppscan')

    const calls3 = spyFetch({ services: [] })
    await client.callTool({
      name: 'search_services',
      arguments: {
        sort: 'registered_at',
        source: 'well-known',
      },
    })
    assert.equal(calls3[0].url.searchParams.get('sort'), 'registered_at')
    assert.equal(calls3[0].url.searchParams.get('source'), 'well-known')
  })

  it('discover_services wraps GET /api/v2/discover and forwards all parameters including include_templates: false', async () => {
    const calls = spyFetch({
      candidates: [
        {
          id: '550e8400-e29b-41d4-a716-446655440000',
          name: 'Weather API',
          url: 'https://weather.example.test',
          protocol: 'MPP',
        },
      ],
      total: 1,
      limit: 5,
      source: 'graph',
      degraded_reason: null,
    })

    const res = await client.callTool({
      name: 'discover_services',
      arguments: {
        q: 'weather',
        capability: 'data-weather',
        protocol: 'both',
        max_price_usd: 0.05,
        min_reliability: 85,
        include_templates: false,
        limit: 5,
      },
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url.pathname, '/api/v2/discover')
    assert.equal(calls[0].url.searchParams.get('q'), 'weather')
    assert.equal(calls[0].url.searchParams.get('capability'), 'data-weather')
    assert.equal(calls[0].url.searchParams.get('protocol'), 'both')
    assert.equal(calls[0].url.searchParams.get('max_price_usd'), '0.05')
    assert.equal(calls[0].url.searchParams.get('min_reliability'), '85')
    assert.equal(calls[0].url.searchParams.get('include_templates'), 'false')
    assert.equal(calls[0].url.searchParams.get('limit'), '5')

    const parsed = JSON.parse(res.content[0].text)
    assert.equal(parsed.total, 1)
    assert.equal(parsed.candidates[0].name, 'Weather API')
  })

  it('list_categories sorts by total DESC (ASCII name ASC tiebreak), bounds both summary:true and summary:false, and passes through computing/error unchanged', async () => {
    // Build 35 unsorted categories
    const rawCategories = {}
    rawCategories['zeta'] = { total: 5, L402: 5, x402: 0, MPP: 0, subcategories: {} }
    rawCategories['beta'] = { total: 100, L402: 10, x402: 90, MPP: 0, subcategories: {} }
    rawCategories['alpha'] = { total: 100, L402: 20, x402: 80, MPP: 0, subcategories: {} }
    for (let i = 1; i <= 32; i++) {
      rawCategories[`cat-${String(i).padStart(2, '0')}`] = { total: i, L402: i, x402: 0, MPP: 0, subcategories: {} }
    }

    spyFetch({ categories: rawCategories })

    // Default summary=true, limit=30
    const resDefault = await client.callTool({ name: 'list_categories', arguments: {} })
    const bodyDefault = JSON.parse(resDefault.content[0].text)
    assert.equal(bodyDefault.total_categories, 35)
    assert.equal(bodyDefault.returned, 30)
    assert.equal(bodyDefault.truncated, true)
    assert.equal(bodyDefault.categories.length, 30)
    assert.deepStrictEqual(bodyDefault.categories[0], { name: 'alpha', count: 100 })
    assert.deepStrictEqual(bodyDefault.categories[1], { name: 'beta', count: 100 })
    assert.deepStrictEqual(bodyDefault.categories[2], { name: 'cat-32', count: 32 })

    // summary=false with min_count=10 and limit=3
    const resFull = await client.callTool({
      name: 'list_categories',
      arguments: { summary: false, min_count: 10, limit: 3 },
    })
    const bodyFull = JSON.parse(resFull.content[0].text)
    assert.equal(bodyFull.total_categories, 35)
    assert.equal(bodyFull.returned, 3)
    assert.equal(bodyFull.truncated, true)
    assert.deepStrictEqual(Object.keys(bodyFull.categories), ['alpha', 'beta', 'cat-32'])
    assert.equal(bodyFull.categories.alpha.L402, 20)

    // computing: true passthrough unchanged
    spyFetch({ categories: {}, computing: true })
    const resComputing = await client.callTool({ name: 'list_categories', arguments: {} })
    assert.deepStrictEqual(JSON.parse(resComputing.content[0].text), { categories: {}, computing: true })

    // error: true passthrough unchanged
    spyFetch({ error: 'Upstream unavailable' }, 400)
    const resErr = await client.callTool({ name: 'list_categories', arguments: {} })
    assert.deepStrictEqual(JSON.parse(resErr.content[0].text), {
      error: true,
      status: 400,
      message: 'API returned 400: Upstream unavailable',
    })
  })

  it('get_service_detail rejects empty or non-UUID id without calling fetch and accepts trimmed valid UUID', async () => {
    const calls = spyFetch({ id: '550e8400-e29b-41d4-a716-446655440000', name: 'Valid' })

    for (const badId of ['', '   ', '42', 'not-a-uuid']) {
      let rejected = false
      try {
        const r = await client.callTool({
          name: 'get_service_detail',
          arguments: { id: badId },
        })
        if (r.isError) rejected = true
      } catch {
        rejected = true
      }
      assert.equal(rejected, true, `expected rejection for id=${JSON.stringify(badId)}`)
    }
    assert.equal(calls.length, 0, 'invalid IDs must not trigger fetch')

    const okRes = await client.callTool({
      name: 'get_service_detail',
      arguments: { id: '  550e8400-e29b-41d4-a716-446655440000  ' },
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url.pathname, '/api/v1/services/550e8400-e29b-41d4-a716-446655440000')
    assert.equal(JSON.parse(okRes.content[0].text).name, 'Valid')
  })
})
