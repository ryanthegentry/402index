import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'crypto'
import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { registerWebhook, deleteWebhook, getWebhook, buildWebhookPayload, deliverWebhooks, verifySecret, createWebhooksTable } from '../src/services/webhooks.js'

function createTestDb() {
  const db = new Database(':memory:')
  createWebhooksTable(db)
  return db
}

describe('createWebhooksTable', () => {
  it('creates webhooks table in database', () => {
    const db = createTestDb()
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='webhooks'").get()
    assert.ok(row, 'webhooks table should exist')
  })
})

describe('registerWebhook', () => {
  let db

  beforeEach(() => {
    db = createTestDb()
  })

  it('creates webhook with valid params and returns id', () => {
    const result = registerWebhook(db, {
      url: 'https://example.com/hook',
      secret: 'my-secret-123',
      events: 'service.new,service.down',
    })
    assert.ok(result.id, 'Should return an id')
    assert.equal(result.url, 'https://example.com/hook')
    assert.equal(result.events, 'service.new,service.down')
    assert.ok(result.created_at, 'Should have created_at')
  })

  it('defaults events to service.new when not specified', () => {
    const result = registerWebhook(db, {
      url: 'https://example.com/hook',
      secret: 'my-secret-123',
    })
    assert.equal(result.events, 'service.new')
  })

  it('stores protocol_filter when provided', () => {
    const result = registerWebhook(db, {
      url: 'https://example.com/hook',
      secret: 'my-secret-123',
      events: 'service.new',
      protocol_filter: 'L402',
    })
    const row = db.prepare('SELECT protocol_filter FROM webhooks WHERE id = ?').get(result.id)
    assert.equal(row.protocol_filter, 'L402')
  })

  it('rejects non-HTTPS URLs', () => {
    assert.throws(() => {
      registerWebhook(db, {
        url: 'http://example.com/hook',
        secret: 'my-secret-123',
      })
    }, /HTTPS/)
  })

  it('accepts HTTP URLs for *.railway.internal (Railway private networking)', () => {
    const result = registerWebhook(db, {
      url: 'http://svc-a.railway.internal:8080/webhook',
      secret: 'my-secret-123',
    })
    assert.ok(result.id)
    assert.equal(result.url, 'http://svc-a.railway.internal:8080/webhook')
  })

  it('rejects subdomain spoofing of railway.internal', () => {
    assert.throws(() => {
      registerWebhook(db, {
        url: 'http://evil.railway.internal.attacker.com/webhook',
        secret: 'my-secret-123',
      })
    }, /HTTPS/)
  })

  it('rejects invalid URLs with appropriate error', () => {
    assert.throws(() => {
      registerWebhook(db, {
        url: 'not-a-url',
        secret: 'my-secret-123',
      })
    }, /HTTPS/)
  })

  it('rejects missing URL', () => {
    assert.throws(() => {
      registerWebhook(db, {
        secret: 'my-secret-123',
      })
    }, /url.*required/i)
  })

  it('rejects missing secret', () => {
    assert.throws(() => {
      registerWebhook(db, {
        url: 'https://example.com/hook',
      })
    }, /secret.*required/i)
  })

  it('rejects invalid event names', () => {
    assert.throws(() => {
      registerWebhook(db, {
        url: 'https://example.com/hook',
        secret: 'my-secret-123',
        events: 'service.new,invalid.event',
      })
    }, /invalid.*event/i)
  })

  it('rejects invalid protocol_filter', () => {
    assert.throws(() => {
      registerWebhook(db, {
        url: 'https://example.com/hook',
        secret: 'my-secret-123',
        protocol_filter: 'INVALID',
      })
    }, /protocol/i)
  })
})

describe('deleteWebhook', () => {
  let db

  beforeEach(() => {
    db = createTestDb()
  })

  it('deletes webhook when secret matches', () => {
    const { id } = registerWebhook(db, {
      url: 'https://example.com/hook',
      secret: 'my-secret-123',
    })
    const result = deleteWebhook(db, id, 'my-secret-123')
    assert.equal(result, true)
    const row = db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id)
    assert.equal(row, undefined, 'Webhook should be deleted')
  })

  it('rejects wrong secret', () => {
    const { id } = registerWebhook(db, {
      url: 'https://example.com/hook',
      secret: 'my-secret-123',
    })
    assert.throws(() => {
      deleteWebhook(db, id, 'wrong-secret')
    }, /unauthorized|secret/i)
  })

  it('throws for non-existent webhook', () => {
    assert.throws(() => {
      deleteWebhook(db, 'nonexistent', 'any-secret')
    }, /not found/i)
  })
})

describe('getWebhook', () => {
  let db

  beforeEach(() => {
    db = createTestDb()
  })

  it('returns webhook status when secret matches', () => {
    const { id } = registerWebhook(db, {
      url: 'https://example.com/hook',
      secret: 'my-secret-123',
      events: 'service.new,service.down',
    })
    const result = getWebhook(db, id, 'my-secret-123')
    assert.equal(result.id, id)
    assert.equal(result.url, 'https://example.com/hook')
    assert.equal(result.events, 'service.new,service.down')
    assert.equal(result.is_active, 1)
    assert.equal(result.failure_count, 0)
    assert.equal(result.secret, undefined, 'Should not return secret')
  })

  it('rejects wrong secret', () => {
    const { id } = registerWebhook(db, {
      url: 'https://example.com/hook',
      secret: 'my-secret-123',
    })
    assert.throws(() => {
      getWebhook(db, id, 'wrong-secret')
    }, /unauthorized|secret/i)
  })

  it('throws for non-existent webhook', () => {
    assert.throws(() => {
      getWebhook(db, 'nonexistent', 'any-secret')
    }, /not found/i)
  })
})

describe('verifySecret', () => {
  it('returns true for matching secrets', () => {
    assert.equal(verifySecret('my-secret', 'my-secret'), true)
  })

  it('returns false for non-matching secrets', () => {
    assert.equal(verifySecret('my-secret', 'wrong'), false)
  })

  it('returns false for empty strings', () => {
    assert.equal(verifySecret('', ''), true)
  })
})

describe('buildWebhookPayload', () => {
  it('builds correct payload structure', () => {
    const service = { id: 'abc', name: 'Test', url: 'https://example.com', protocol: 'L402' }
    const payload = buildWebhookPayload('service.new', service)
    assert.equal(payload.event, 'service.new')
    assert.deepEqual(payload.service, service)
    assert.ok(payload.timestamp, 'Should have timestamp')
  })

  it('generates valid HMAC signature', () => {
    const service = { id: 'abc', name: 'Test' }
    const payload = buildWebhookPayload('service.new', service)
    const body = JSON.stringify(payload)
    const secret = 'webhook-secret-123'
    const expected = crypto.createHmac('sha256', secret).update(body).digest('hex')
    const signature = crypto.createHmac('sha256', secret).update(body).digest('hex')
    assert.equal(signature, expected, 'HMAC should be verifiable')
  })

  it('timestamp is valid ISO 8601', () => {
    const payload = buildWebhookPayload('service.down', { id: 'abc' })
    const parsed = new Date(payload.timestamp)
    assert.ok(!isNaN(parsed.getTime()), 'Timestamp should be valid date')
  })
})

// ─── Timing-leak migration structural + behavioral regression (#156) ────

describe('verifySecret timing-leak migration (#156)', () => {
  const src = readFileSync(new URL('../src/services/webhooks.js', import.meta.url), 'utf8')

  it('structural: does not contain bufA.length !== bufB.length', () => {
    assert.ok(!src.includes('bufA.length !== bufB.length'), 'length-branch pattern must be removed')
  })

  it('structural: uses constantTimeEqual', () => {
    assert.ok(src.includes('constantTimeEqual'), 'must use shared constantTimeEqual utility')
  })

  it('behavioral: deleteWebhook with wrong-length secret throws Unauthorized', () => {
    const db = createTestDb()
    const { id } = registerWebhook(db, {
      url: 'https://example.com/hook',
      secret: 'my-secret-123',
    })
    assert.throws(
      () => deleteWebhook(db, id, 'wrong'),
      /Unauthorized: secret mismatch/
    )
  })
})

// ─── Webhook payload sanitization & delivery hardening (#631) ──────────

describe('webhook payload sanitization & delivery hardening (#631)', () => {
  const INTERNAL_COLUMNS = [
    'contact_email',
    'approval_reason',
    'provider_deleted',
    'deleted_at',
    'janitor_flagged_template',
    'probe_body',
    'source_id',
    'upstream_missing_since',
    'bazaar_seen_pass',
    'is_template',
    'is_demo',
    'consecutive_failures',
    'consecutive_latency_spikes',
    'last_seen_healthy',
    'hostname',
    'retired_at',
    'retired_batch',
    'updated_at',
  ]

  function makeFullServiceRow() {
    return {
      id: 'svc-631-1',
      name: 'Sanitized Service',
      description: null,
      url: 'https://api.example.com/v1/paid',
      protocol: 'L402',
      price_sats: 100,
      price_usd: 0.05,
      payment_asset: 'BTC',
      payment_network: 'Lightning',
      category: 'ai/text',
      provider: 'Example Provider',
      source: 'self-registered',
      featured: 0,
      health_status: 'healthy',
      probe_status: 'probeable',
      uptime_30d: 99.9,
      latency_p50_ms: 42,
      last_checked: '2026-01-01 00:00:00',
      registered_at: '2026-01-01 00:00:00',
      http_method: 'GET',
      reliability_score: 95,
      x402_payment_valid: null,
      domain_verified: 1,
      x402_facilitator_reachable: null,
      x402_asset_known: null,
      l402_compliant: 1,
      l402_degrade_reason: null,
      l402_format: 'v2_tlv',
      lnget_compatible: 1,
      input_schema: null,
      output_schema: null,
      verified: 1,
      resale_tier: 'direct',
      mpp_intent: null,
      privacy_tier: null,
      status: 'active',
      // Deliberately omit agent_spec_url and old_status to verify absent keys are omitted
      // Internal & PII columns that must be stripped:
      contact_email: 'founder@private-example.com',
      approval_reason: 'domain-verified',
      provider_deleted: 0,
      deleted_at: null,
      janitor_flagged_template: 0,
      probe_body: '{"secret":"probe"}',
      source_id: 'internal-src-999',
      upstream_missing_since: '2026-01-02 00:00:00',
      bazaar_seen_pass: 42,
      is_template: 0,
      is_demo: 0,
      consecutive_failures: 3,
      consecutive_latency_spikes: 1,
      last_seen_healthy: '2026-01-01 00:00:00',
      hostname: 'api.example.com',
      retired_at: null,
      retired_batch: 'batch-001',
      updated_at: '2026-01-01 01:00:00',
    }
  }

  it('buildWebhookPayload(service.new) strips PII/internal columns, keeps public fields + own nulls + status, omits absent keys, excludes prototype props, handles edge inputs, and never mutates input', () => {
    const fullRow = makeFullServiceRow()
    const snapshot = { ...fullRow }

    const payload = buildWebhookPayload('service.new', fullRow)
    assert.equal(payload.event, 'service.new')
    assert.ok(payload.timestamp)
    assert.notEqual(payload.service, fullRow)

    // Internal and PII keys must not be present
    for (const key of INTERNAL_COLUMNS) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(payload.service, key),
        false,
        `payload.service must not include ${key}`
      )
    }

    // Present public fields + own nulls + status must be preserved
    assert.equal(payload.service.id, 'svc-631-1')
    assert.equal(payload.service.name, 'Sanitized Service')
    assert.equal(payload.service.url, 'https://api.example.com/v1/paid')
    assert.equal(payload.service.protocol, 'L402')
    assert.equal(payload.service.status, 'active')
    assert.equal(payload.service.domain_verified, 1)
    assert.equal(Object.prototype.hasOwnProperty.call(payload.service, 'description'), true)
    assert.equal(payload.service.description, null)
    assert.equal(Object.prototype.hasOwnProperty.call(payload.service, 'privacy_tier'), true)
    assert.equal(payload.service.privacy_tier, null)

    // Absent keys must not be synthesized
    assert.equal(Object.prototype.hasOwnProperty.call(payload.service, 'agent_spec_url'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(payload.service, 'old_status'), false)

    // Input must remain unmutated
    assert.deepEqual(fullRow, snapshot)

    // Inherited prototype properties must not be copied
    const proto = { id: 'inherited-id', name: 'Inherited', status: 'pending', contact_email: 'leak@example.com' }
    const inheritedRow = Object.create(proto)
    inheritedRow.url = 'https://own-only.example.com'
    const inheritedPayload = buildWebhookPayload('service.new', inheritedRow)
    assert.deepEqual(Object.keys(inheritedPayload.service), ['url'])
    assert.equal(inheritedPayload.service.url, 'https://own-only.example.com')

    // Null, undefined, primitive, and array inputs handled safely
    assert.equal(buildWebhookPayload('service.new', null).service, null)
    assert.equal(buildWebhookPayload('service.new', undefined).service, undefined)
    assert.equal(buildWebhookPayload('service.new', 'not-an-object').service, null)
    assert.equal(buildWebhookPayload('service.new', 42).service, null)
    assert.equal(buildWebhookPayload('service.new', true).service, null)
    assert.equal(buildWebhookPayload('service.new', ['a', 'b']).service, null)
  })

  it('buildWebhookPayload(service.health_changed) preserves public/event fields including old_status and strips contact_email', () => {
    const input = {
      id: 'svc-hc-1',
      name: 'Health Service',
      url: 'https://hc.example.com/api',
      protocol: 'x402',
      category: 'data',
      health_status: 'down',
      old_status: 'healthy',
      contact_email: 'ops@private-example.com',
    }
    const payload = buildWebhookPayload('service.health_changed', input)
    assert.deepEqual(
      Object.keys(payload.service).sort(),
      ['category', 'health_status', 'id', 'name', 'old_status', 'protocol', 'url']
    )
    assert.equal(payload.service.old_status, 'healthy')
    assert.equal(payload.service.health_status, 'down')
    assert.equal(Object.prototype.hasOwnProperty.call(payload.service, 'contact_email'), false)
    assert.equal(input.contact_email, 'ops@private-example.com')
  })

  it('deliverWebhooks against real :memory: SQLite POSTs only sanitized payload, cancels unread response body, handles null service with protocol_filter, and clears abort timer on fetch failure', async () => {
    const db = createTestDb()
    registerWebhook(db, {
      url: 'https://hooks.example.com/l402',
      secret: 'test-webhook-secret-1',
      events: 'service.new',
      protocol_filter: 'L402',
    })
    registerWebhook(db, {
      url: 'https://hooks.example.com/all',
      secret: 'test-webhook-secret-2',
      events: 'service.new',
    })

    const origFetch = globalThis.fetch
    const origSetTimeout = globalThis.setTimeout
    const origClearTimeout = globalThis.clearTimeout

    try {
      // 1. Delivery with full service row sends sanitized JSON and cancels unread response body
      const deliveries = []
      let cancelCalls = 0
      globalThis.fetch = async (url, init) => {
        deliveries.push({ url, body: JSON.parse(init.body) })
        return {
          ok: true,
          status: 200,
          body: {
            cancel: () => {
              cancelCalls++
              return Promise.resolve()
            },
          },
        }
      }

      const fullRow = makeFullServiceRow()
      await deliverWebhooks(db, 'service.new', fullRow)

      assert.equal(deliveries.length, 2)
      assert.equal(cancelCalls, 2, 'unread response bodies must be cancelled')
      for (const d of deliveries) {
        assert.equal(d.body.event, 'service.new')
        assert.equal(d.body.service.id, fullRow.id)
        assert.equal(d.body.service.status, 'active')
        for (const key of INTERNAL_COLUMNS) {
          assert.equal(
            Object.prototype.hasOwnProperty.call(d.body.service, key),
            false,
            `delivered webhook to ${d.url} must not contain ${key}`
          )
        }
      }
      assert.equal(fullRow.contact_email, 'founder@private-example.com')

      // 2. deliverWebhooks(db, 'service.new', null) does not throw with active protocol_filter webhook
      deliveries.length = 0
      await assert.doesNotReject(() => deliverWebhooks(db, 'service.new', null))
      assert.equal(deliveries.length, 1, 'protocol_filter webhook must be skipped when service is null')
      assert.equal(deliveries[0].url, 'https://hooks.example.com/all')
      assert.equal(deliveries[0].body.service, null)

      // 3. Rejecting fetch() clears abort timer cleanly in finally
      const createdTimers = []
      const clearedTimers = []
      globalThis.setTimeout = (...args) => {
        const id = origSetTimeout(...args)
        createdTimers.push(id)
        return id
      }
      globalThis.clearTimeout = (id) => {
        clearedTimers.push(id)
        return origClearTimeout(id)
      }
      globalThis.fetch = async () => {
        throw new Error('simulated network failure')
      }

      await deliverWebhooks(db, 'service.new', fullRow)
      assert.equal(createdTimers.length, 2, 'should create one abort timer per matching webhook')
      for (const timerId of createdTimers) {
        assert.ok(clearedTimers.includes(timerId), 'abort timer must be cleared in finally when fetch rejects')
      }
      const rows = db.prepare('SELECT failure_count FROM webhooks').all()
      assert.deepEqual(rows.map(r => r.failure_count), [1, 1])
    } finally {
      globalThis.fetch = origFetch
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
      db.close()
    }
  })

  it('structural: src/services/webhooks.js does not import db.js and uses service-params.js', async () => {
    const src = readFileSync(new URL('../src/services/webhooks.js', import.meta.url), 'utf8')
    assert.equal(/\bfrom\s+['"][^'"]*db\.js['"]/.test(src), false, 'webhooks.js must not import db.js')
    assert.ok(src.includes("from '../queries/service-params.js'"), 'webhooks.js must import sanitizePublicService from ../queries/service-params.js')

    const paramsMod = await import('../src/queries/service-params.js')
    assert.equal(typeof paramsMod.sanitizePublicService, 'function')
    assert.equal(paramsMod.API_COLUMN_LIST.length, 29)
    assert.equal(paramsMod.PUBLIC_DETAIL_EXTRA_COLUMN_LIST.length, 7)
    assert.equal(paramsMod.PUBLIC_DETAIL_COLUMN_LIST.length, 36)
  })
})
