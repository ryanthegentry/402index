import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import db from '../src/db.js'

const originalFetch = globalThis.fetch

// Minimal mppscan tRPC fixture matching servers.list response shape
const MPPSCAN_FIXTURE = {
  result: {
    data: {
      json: [
        {
          id: 'srv-alpha',
          name: 'Alpha Service',
          url: 'https://alpha.mppscan.example.com',
          description: 'Alpha AI inference',
          category: 'ai',
          endpoints: [
            {
              method: 'POST',
              path: '/v1/chat',
              description: 'Chat completion',
              price: 0.01,
            },
          ],
        },
        {
          id: 'srv-beta',
          name: 'Beta Service',
          url: 'https://beta.mppscan.example.com',
          description: 'Beta web scraping',
          category: 'web',
          endpoints: [
            {
              method: 'POST',
              path: '/v1/scrape',
              description: 'Scrape URL',
              price: 0.05,
            },
            {
              method: 'GET',
              path: '/v1/status',
              description: 'Status check',
              price: null, // no price — should still be ingested with null price_usd
            },
          ],
        },
      ],
    },
  },
}

function cleanupMppscanServices() {
  db.prepare("DELETE FROM health_checks WHERE service_id IN (SELECT id FROM services WHERE source LIKE '%mppscan%')").run()
  db.prepare("DELETE FROM services WHERE source LIKE '%mppscan%'").run()
}

function seedRow({ url, protocol = 'MPP', source = 'mppscan', provider_deleted = 0, deleted_at = null, name = 'Test' }) {
  const id = crypto.randomUUID()
  db.prepare(`
    INSERT INTO services (id, name, url, protocol, source, source_id, provider_deleted, deleted_at, hostname)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, name, url, protocol, source, `seed:${url}`, provider_deleted, deleted_at, 'test.example.com')
  return id
}

describe('pollMppscan', () => {
  beforeEach(() => {
    cleanupMppscanServices()
    // Also clean any mpp-only rows that might interfere with cross-source tests
    db.prepare("DELETE FROM services WHERE source = 'mpp' AND url LIKE '%mppscan.example.com%'").run()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    cleanupMppscanServices()
    db.prepare("DELETE FROM services WHERE source LIKE '%mpp%' AND url LIKE '%mppscan.example.com%'").run()
  })

  it('unwraps tRPC envelope and ingests services', async () => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => MPPSCAN_FIXTURE,
    })

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const result = await pollMppscan()

    assert.ok(result.new >= 2, 'should ingest at least 2 endpoints from fixture')
    assert.equal(result.errors, 0)
  })

  it('handles malformed tRPC envelope gracefully', async () => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({}),
    })

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const result = await pollMppscan()

    assert.equal(result.new, 0)
    assert.equal(result.updated, 0)
    assert.equal(result.errors, 0)
    assert.equal(result.swept, 0)
  })

  it('ingests rows with null price_usd', async () => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => MPPSCAN_FIXTURE,
    })

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    await pollMppscan()

    // The status endpoint has price: null
    const rows = db.prepare("SELECT price_usd FROM services WHERE source LIKE '%mppscan%' AND url LIKE '%/v1/status'").all()
    assert.ok(rows.length >= 1, 'null-price endpoint should be ingested')
    assert.equal(rows[0].price_usd, null, 'price_usd should be null')
  })

  it('sets payment_asset and payment_network explicitly (no db.js backfill dependency)', async () => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => MPPSCAN_FIXTURE,
    })

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    await pollMppscan()

    const rows = db.prepare("SELECT payment_asset, payment_network FROM services WHERE source LIKE '%mppscan%'").all()
    assert.ok(rows.length >= 1, 'should have mppscan rows')
    for (const row of rows) {
      assert.ok(row.payment_asset, 'payment_asset must be non-null')
      assert.ok(row.payment_network, 'payment_network must be non-null')
    }
  })

  it('sets protocol to MPP and source to mppscan', async () => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => MPPSCAN_FIXTURE,
    })

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    await pollMppscan()

    const rows = db.prepare("SELECT protocol, source FROM services WHERE source LIKE '%mppscan%'").all()
    for (const row of rows) {
      assert.equal(row.protocol, 'MPP')
      assert.ok(row.source.includes('mppscan'))
    }
  })

  it('cross-source merge: appends ,mppscan to mpp-only rows', async () => {
    const url = 'https://alpha.mppscan.example.com/v1/chat'
    seedRow({ url, source: 'mpp' })

    globalThis.fetch = async () => ({
      ok: true,
      json: async () => MPPSCAN_FIXTURE,
    })

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    await pollMppscan()

    const row = db.prepare("SELECT source FROM services WHERE url = ? AND protocol = 'MPP'").get(url)
    assert.ok(row.source.includes('mpp'), 'must retain mpp')
    assert.ok(row.source.includes('mppscan'), 'must include mppscan')
    assert.match(row.source, /mpp,mppscan|mppscan,mpp/, 'source must contain both tokens')
  })

  it('sweeps stale mppscan rows not in API response', async () => {
    seedRow({ url: 'https://stale-scan.example.com/v1/old', source: 'mppscan' })

    globalThis.fetch = async () => ({
      ok: true,
      json: async () => MPPSCAN_FIXTURE,
    })

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const result = await pollMppscan()

    assert.equal(typeof result.swept, 'number', 'result must include swept count')
    assert.ok(result.swept >= 1, 'stale row should be swept')

    const row = db.prepare("SELECT provider_deleted, deleted_at FROM services WHERE url = 'https://stale-scan.example.com/v1/old'").get()
    assert.equal(row.provider_deleted, 1)
    assert.ok(row.deleted_at, 'deleted_at must be set')
  })

  it('does NOT sweep when API returns empty array', async () => {
    seedRow({ url: 'https://keeper-scan.example.com/v1/stay', source: 'mppscan' })

    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ result: { data: { json: [] } } }),
    })

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const result = await pollMppscan()

    assert.equal(result.swept, 0, 'sweep must be skipped on empty response')

    const row = db.prepare("SELECT provider_deleted FROM services WHERE url = 'https://keeper-scan.example.com/v1/stay'").get()
    assert.equal(row.provider_deleted, 0)
  })

  it('sweep is idempotent — second run sweeps 0', async () => {
    seedRow({ url: 'https://orphan-scan.example.com/v1/dead', source: 'mppscan' })

    globalThis.fetch = async () => ({
      ok: true,
      json: async () => MPPSCAN_FIXTURE,
    })

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const first = await pollMppscan()
    assert.ok(first.swept >= 1)

    const second = await pollMppscan()
    assert.equal(second.swept, 0)
  })

  it('skips sweep when most normalizations fail (amplification guard)', async () => {
    // Seed rows that would be swept if guard fails
    for (let i = 0; i < 20; i++) {
      seedRow({ url: `https://real-mppscan-${i}.example.com/v1/api`, source: 'mppscan' })
    }

    // 100 servers but all with broken URLs that normalize to null
    const brokenServers = []
    for (let i = 0; i < 100; i++) {
      brokenServers.push({
        id: `broken-${i}`,
        name: `Broken ${i}`,
        // missing url — normalizeMppscanEndpoint returns null
        description: 'Broken service',
        category: 'ai',
        endpoints: [{ method: 'GET', path: '/v1/data', description: 'Data', price: 0.01 }],
      })
    }

    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ result: { data: { json: brokenServers } } }),
    })

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const result = await pollMppscan()

    assert.equal(result.swept, 0, 'sweep must be skipped when most normalizations fail')

    // Verify existing rows were NOT swept
    const alive = db.prepare("SELECT COUNT(*) as c FROM services WHERE source = 'mppscan' AND provider_deleted = 0").get()
    assert.ok(alive.c >= 20, 'existing rows must survive normalization-failure scenario')
  })

  it('handles fetch error without throwing', async () => {
    globalThis.fetch = async () => {
      throw new Error('ECONNREFUSED')
    }

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const result = await pollMppscan()

    assert.equal(result.new, 0)
    assert.equal(result.updated, 0)
    assert.equal(result.errors, 0)
    assert.equal(result.swept, 0)
  })

  it('handles HTTP error without throwing', async () => {
    globalThis.fetch = async () => ({
      ok: false,
      status: 500,
    })

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const result = await pollMppscan()

    assert.equal(result.new, 0)
    assert.equal(result.swept, 0)
  })

  it('issues GET with encoded tRPC input query param and Accept header', async () => {
    const calls = []
    globalThis.fetch = async (url, opts) => {
      calls.push({ url, method: opts?.method, headers: opts?.headers, signal: opts?.signal })
      return {
        ok: true,
        json: async () => MPPSCAN_FIXTURE,
      }
    }

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    await pollMppscan()

    assert.equal(calls.length, 1)
    assert.equal(calls[0].method, 'GET')
    assert.equal(
      calls[0].url,
      'https://mppscan.com/api/trpc/servers.list?input=%7B%22json%22%3A%7B%7D%7D',
    )
    assert.equal(calls[0].headers?.Accept, 'application/json')
    assert.ok(calls[0].signal instanceof AbortSignal)
  })

  it('parses { origins, total } single-page response and sweeps stale rows when complete', async () => {
    seedRow({ url: 'https://stale-paginated.example.com/v1/old', source: 'mppscan' })

    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        result: {
          data: {
            json: {
              origins: [
                {
                  id: 'orig-1',
                  name: 'Origin One',
                  origin: 'https://orig1.mppscan.example.com',
                  description: 'First paginated origin',
                  category: 'ai',
                  endpoints: [{ method: 'get', path: '/v1/run', description: 'Run', price: 0.02 }],
                },
                {
                  id: 'orig-2',
                  name: 'Origin Two',
                  url: 'https://orig2.mppscan.example.com/',
                  description: 'Second paginated origin',
                  category: 'data',
                  endpoints: [{ method: 'post', path: '/v1/query', description: 'Query', price: 0.03 }],
                },
              ],
              total: 2,
            },
          },
        },
      }),
    })

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const result = await pollMppscan()

    assert.equal(result.new, 2)
    assert.equal(result.errors, 0)
    assert.equal(result.swept, 1)

    const stale = db.prepare("SELECT provider_deleted FROM services WHERE url = 'https://stale-paginated.example.com/v1/old'").get()
    assert.equal(stale.provider_deleted, 1)

    const orig2 = db.prepare("SELECT url, http_method, probe_body FROM services WHERE url = 'https://orig2.mppscan.example.com/v1/query'").get()
    assert.ok(orig2, 'trailing slash baseUrl + leading slash path must normalize cleanly')
    assert.equal(orig2.http_method, 'POST')
    assert.equal(orig2.probe_body, '{}')
  })

  it('paginates multi-page { origins, total } responses and sweeps once all origins are collected', async () => {
    seedRow({ url: 'https://stale-multi.example.com/v1/old', source: 'mppscan' })
    const fetchedUrls = []
    let heartbeats = 0

    globalThis.fetch = async (url) => {
      fetchedUrls.push(url)
      if (fetchedUrls.length === 1) {
        return {
          ok: true,
          json: async () => ({
            result: {
              data: {
                json: {
                  origins: [
                    {
                      id: 'mp-1',
                      name: 'Page1 Origin',
                      url: 'https://p1.mppscan.example.com',
                      endpoints: [{ method: 'GET', path: '/v1/a', price: 0.01 }],
                    },
                  ],
                  total: 2,
                },
              },
            },
          }),
        }
      }
      return {
        ok: true,
        json: async () => ({
          result: {
            data: {
              json: {
                origins: [
                  {
                    id: 'mp-2',
                    name: 'Page2 Origin',
                    url: 'https://p2.mppscan.example.com',
                    endpoints: [{ method: 'POST', path: '/v1/b', price: 0.02 }],
                  },
                ],
                total: 2,
              },
            },
          },
        }),
      }
    }

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const result = await pollMppscan({ heartbeat: () => { heartbeats++ } })

    assert.equal(fetchedUrls.length, 2)
    assert.equal(fetchedUrls[0], 'https://mppscan.com/api/trpc/servers.list?input=%7B%22json%22%3A%7B%7D%7D')
    assert.equal(
      fetchedUrls[1],
      `https://mppscan.com/api/trpc/servers.list?input=${encodeURIComponent(JSON.stringify({ json: { page: 2, limit: 1 } }))}`,
    )
    assert.ok(heartbeats >= 1, 'should call ctx.heartbeat between pages')
    assert.equal(result.new, 2)
    assert.equal(result.swept, 1)
  })

  it('supports cursor pagination when nextCursor is present', async () => {
    const fetchedUrls = []
    globalThis.fetch = async (url) => {
      fetchedUrls.push(url)
      if (fetchedUrls.length === 1) {
        return {
          ok: true,
          json: async () => ({
            result: {
              data: {
                json: {
                  origins: [
                    { id: 'cur-1', name: 'Cur1', url: 'https://cur1.mppscan.example.com', endpoints: [{ method: 'GET', path: '/a', price: 0.01 }] },
                  ],
                  total: 2,
                  nextCursor: 'tok-2',
                },
              },
            },
          }),
        }
      }
      return {
        ok: true,
        json: async () => ({
          result: {
            data: {
              json: {
                origins: [
                  { id: 'cur-2', name: 'Cur2', url: 'https://cur2.mppscan.example.com', endpoints: [{ method: 'GET', path: '/b', price: 0.01 }] },
                ],
                total: 2,
                nextCursor: null,
              },
            },
          },
        }),
      }
    }

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const result = await pollMppscan()

    assert.equal(fetchedUrls.length, 2)
    assert.equal(
      fetchedUrls[1],
      `https://mppscan.com/api/trpc/servers.list?input=${encodeURIComponent(JSON.stringify({ json: { cursor: 'tok-2' } }))}`,
    )
    assert.equal(result.new, 2)
  })

  it('suppresses sweep when page 2 fails but still upserts page 1 origins', async () => {
    seedRow({ url: 'https://must-survive-err.example.com/v1/keep', source: 'mppscan' })
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      if (calls === 1) {
        return {
          ok: true,
          json: async () => ({
            result: {
              data: {
                json: {
                  origins: [
                    { id: 'p1-ok', name: 'P1 OK', url: 'https://p1ok.mppscan.example.com', endpoints: [{ method: 'GET', path: '/a', price: 0.01 }] },
                  ],
                  total: 5,
                },
              },
            },
          }),
        }
      }
      return { ok: false, status: 500 }
    }

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const result = await pollMppscan()

    assert.equal(result.new, 1)
    assert.equal(result.swept, 0, 'must skip sweep when page 2 fails')
    const keeper = db.prepare("SELECT provider_deleted FROM services WHERE url = 'https://must-survive-err.example.com/v1/keep'").get()
    assert.equal(keeper.provider_deleted, 0)
  })

  it('stops immediately on duplicate page (0 unseen origins) and suppresses sweep', async () => {
    seedRow({ url: 'https://must-survive-dup.example.com/v1/keep', source: 'mppscan' })
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return {
        ok: true,
        json: async () => ({
          result: {
            data: {
              json: {
                origins: [
                  { id: 'dup-1', name: 'Dup Origin', url: 'https://dup.mppscan.example.com', endpoints: [{ method: 'GET', path: '/a', price: 0.01 }] },
                ],
                total: 20,
              },
            },
          },
        }),
      }
    }

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const result = await pollMppscan()

    assert.equal(calls, 2, 'must stop immediately after detecting duplicate page 2')
    assert.equal(result.new, 1)
    assert.equal(result.swept, 0, 'must skip sweep after duplicate-page stop')
    const keeper = db.prepare("SELECT provider_deleted FROM services WHERE url = 'https://must-survive-dup.example.com/v1/keep'").get()
    assert.equal(keeper.provider_deleted, 0)
  })

  it('suppresses sweep when { origins } response omits total or has fewer origins than total', async () => {
    seedRow({ url: 'https://must-survive-nototal.example.com/v1/keep', source: 'mppscan' })

    // Missing total
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        result: {
          data: {
            json: {
              origins: [
                { id: 'nt-1', name: 'NoTotal', url: 'https://nototal.mppscan.example.com', endpoints: [{ method: 'GET', path: '/a', price: 0.01 }] },
              ],
            },
          },
        },
      }),
    })

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const res1 = await pollMppscan()
    assert.equal(res1.new, 1)
    assert.equal(res1.swept, 0, 'must skip sweep when total is missing')

    // Page 2 returns empty array while seen < total
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return {
        ok: true,
        json: async () => ({
          result: {
            data: {
              json: {
                origins: calls === 1
                  ? [{ id: 'sh-1', name: 'Short', url: 'https://short.mppscan.example.com', endpoints: [{ method: 'GET', path: '/a', price: 0.01 }] }]
                  : [],
                total: 10,
              },
            },
          },
        }),
      }
    }

    const res2 = await pollMppscan()
    assert.equal(res2.swept, 0, 'must skip sweep when origins.length < total')
    const keeper = db.prepare("SELECT provider_deleted FROM services WHERE url = 'https://must-survive-nototal.example.com/v1/keep'").get()
    assert.equal(keeper.provider_deleted, 0)
  })

  it('caps pagination at MAX_PAGES=50 and suppresses sweep on truncation', async () => {
    seedRow({ url: 'https://must-survive-cap.example.com/v1/keep', source: 'mppscan' })
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return {
        ok: true,
        json: async () => ({
          result: {
            data: {
              json: {
                origins: [
                  {
                    id: `cap-${calls}`,
                    name: `Cap Origin ${calls}`,
                    url: `https://cap-${calls}.mppscan.example.com`,
                    endpoints: [{ method: 'GET', path: '/v1/run', price: 0.01 }],
                  },
                ],
                total: 60,
              },
            },
          },
        }),
      }
    }

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const res = await pollMppscan()

    assert.equal(calls, 50, 'must cap pagination at MAX_PAGES=50')
    assert.equal(res.new, 50)
    assert.equal(res.swept, 0, 'must skip sweep when truncated at MAX_PAGES')
    const keeper = db.prepare("SELECT provider_deleted FROM services WHERE url = 'https://must-survive-cap.example.com/v1/keep'").get()
    assert.equal(keeper.provider_deleted, 0)
  })

  it('handles malformed origin/endpoint fields safely without throwing or corrupting SQLite binds', async () => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        result: {
          data: {
            json: {
              origins: [
                {
                  // missing name & id, non-array endpoints, trailing-slash origin
                  origin: 'https://nonarray.mppscan.example.com/',
                  endpoints: 'not-an-array',
                  category: 123,
                },
                {
                  id: 'malformed-ep',
                  // missing name
                  url: 'https://malformed.mppscan.example.com/',
                  endpoints: [
                    { method: 'post', path: '/v1/weird', description: 'Weird price', price: { usd: 0.05 } },
                    { method: 'GET', path: '/v1/neg', description: 'Neg price', price: -1 },
                  ],
                },
              ],
              total: 2,
            },
          },
        },
      }),
    })

    const { pollMppscan } = await import('../src/aggregators/mppscan.js')
    const result = await pollMppscan()

    assert.equal(result.errors, 0)
    assert.equal(result.new, 3)

    const nonArrayRow = db.prepare("SELECT name, provider, http_method, probe_body, price_usd FROM services WHERE url = 'https://nonarray.mppscan.example.com/'").get()
    assert.ok(nonArrayRow)
    assert.equal(nonArrayRow.name, 'nonarray.mppscan.example.com')
    assert.equal(nonArrayRow.provider, 'nonarray.mppscan.example.com')
    assert.equal(nonArrayRow.http_method, 'GET')
    assert.equal(nonArrayRow.probe_body, null)

    const weirdRow = db.prepare("SELECT name, provider, http_method, probe_body, price_usd FROM services WHERE url = 'https://malformed.mppscan.example.com/v1/weird'").get()
    assert.ok(weirdRow)
    assert.equal(weirdRow.http_method, 'POST')
    assert.equal(weirdRow.probe_body, '{}')
    assert.equal(weirdRow.price_usd, null)
    assert.ok(weirdRow.name.includes('malformed.mppscan.example.com'))

    const negRow = db.prepare("SELECT price_usd FROM services WHERE url = 'https://malformed.mppscan.example.com/v1/neg'").get()
    assert.ok(negRow)
    assert.equal(negRow.price_usd, null)
  })

  it('MPPSCAN_ENABLED=false skips fetch and leaves aggregator_health untouched', async () => {
    const prev = process.env.MPPSCAN_ENABLED
    db.prepare("DELETE FROM aggregator_health WHERE source = 'mppscan'").run()
    let fetchCalled = false
    globalThis.fetch = async () => {
      fetchCalled = true
      throw new Error('fetch must not be called when MPPSCAN_ENABLED=false')
    }

    try {
      process.env.MPPSCAN_ENABLED = 'false'
      const { pollMppscan } = await import('../src/aggregators/mppscan.js')
      const res = await pollMppscan()
      assert.deepEqual(res, { new: 0, updated: 0, errors: 0, swept: 0, skipped: true })
      assert.equal(fetchCalled, false)
      const healthRow = db.prepare("SELECT * FROM aggregator_health WHERE source = 'mppscan'").get()
      assert.equal(healthRow, undefined, 'disabled mppscan must not write to aggregator_health')
    } finally {
      if (prev === undefined) delete process.env.MPPSCAN_ENABLED
      else process.env.MPPSCAN_ENABLED = prev
    }
  })

  it('sweeps cleanly when pagination ends on an empty final page with >=80% (75/85) of reported total, drops temp table before vec delete, and cancels non-2xx bodies (#558)', async () => {
    const staleId = seedRow({ url: 'https://stale-75of85.example.com/v1/old', source: 'mppscan' })
    const { pollMppscan, MPPSCAN_MIN_SWEEP_SHARE } = await import('../src/aggregators/mppscan.js')
    assert.equal(MPPSCAN_MIN_SWEEP_SHARE, 0.8)

    // 75 origins across 3 pages of 25, then page 4 returns empty origins with nextCursor: null, total: 85 (88.2% >= 80%)
    let pageCalls = 0
    globalThis.fetch = async () => {
      pageCalls++
      if (pageCalls <= 3) {
        const start = (pageCalls - 1) * 25
        const origins = Array.from({ length: 25 }, (_, i) => ({
          id: `o75-${start + i}`,
          name: `Origin ${start + i}`,
          url: `https://o75-${start + i}.mppscan.example.com`,
          endpoints: [{ method: 'GET', path: '/v1/run', price: 0.01 }],
        }))
        return {
          ok: true,
          json: async () => ({ result: { data: { json: { origins, total: 85 } } } }),
        }
      }
      return {
        ok: true,
        json: async () => ({ result: { data: { json: { origins: [], total: 85, nextCursor: null } } } }),
      }
    }

    const res = await pollMppscan()
    assert.equal(pageCalls, 4)
    assert.equal(res.new, 75)
    assert.equal(res.swept, 1, '75/85 (88.2% >= 80%) on empty final page must sweep stale rows')
    const staleRow = db.prepare('SELECT provider_deleted FROM services WHERE id = ?').get(staleId)
    assert.equal(staleRow.provider_deleted, 1)

    // Temp table must be dropped
    const tmpTable = db.prepare("SELECT name FROM sqlite_temp_master WHERE type = 'table' AND name = 'mppscan_seen_urls'").get()
    assert.equal(tmpTable, undefined, 'mppscan_seen_urls temp table must be dropped')

    // Non-2xx response cancels unread body
    let bodyCancelled = false
    globalThis.fetch = async () => ({
      ok: false,
      status: 503,
      body: { cancel: async () => { bodyCancelled = true } },
    })
    await pollMppscan()
    assert.equal(bodyCancelled, true, 'mppscan must cancel unread body on non-2xx response')
  })
})
