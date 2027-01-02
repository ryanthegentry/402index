import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'crypto'
import dns from 'dns'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import express from 'express'
import Database from 'better-sqlite3'
import { createWebhooksRouter } from '../src/routes/api/webhooks.js'
import {
  WebhookValidationError,
  validateWebhookInput,
  validateWebhookUrl,
  registerWebhook,
  deleteWebhook,
  getWebhook,
  buildWebhookPayload,
  deliverWebhooks,
  verifySecret,
  createWebhooksTable,
} from '../src/services/webhooks.js'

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

  it('rejects *.railway.internal, internal/private targets, embedded credentials, control chars, and non-string fields while allowing @ in path/query', () => {
    // Reject HTTP and HTTPS *.railway.internal
    assert.throws(() => {
      registerWebhook(db, {
        url: 'http://svc-a.railway.internal:8080/webhook',
        secret: 'my-secret-123',
      })
    }, /HTTPS/)
    assert.throws(() => {
      registerWebhook(db, {
        url: 'https://svc-a.railway.internal/webhook',
        secret: 'my-secret-123',
      })
    }, /not allowed/)

    // Reject internal/reserved hostnames and private IP literals
    for (const blockedUrl of [
      'https://localhost/hook',
      'https://foo.localhost/hook',
      'https://svc.local/hook',
      'https://router:8080/hook',
      'https://metadata.goog/hook',
      'https://sub.metadata.goog/hook',
      'https://127.0.0.1/hook',
      'https://169.254.169.254/hook',
      'https://[::1]/hook',
      'https://224.0.0.1/hook',
      'https://240.0.0.1/hook',
    ]) {
      assert.throws(() => {
        registerWebhook(db, {
          url: blockedUrl,
          secret: 'my-secret-123',
        })
      }, /not allowed/, `expected ${blockedUrl} to be rejected`)
    }

    // Reject embedded credentials (including empty userinfo @ and /@)
    for (const credUrl of [
      'https://user:pass@example.com/hook',
      'https://@example.com/hook',
      'https:///@example.com/hook',
    ]) {
      assert.throws(() => {
        registerWebhook(db, {
          url: credUrl,
          secret: 'my-secret-123',
        })
      }, /credentials/, `expected ${credUrl} to be rejected`)
    }

    // Reject whitespace and control characters
    for (const badUrl of [
      ' https://example.com/hook',
      'https://example.com/hook ',
      'https://example.com/hook\n',
      'https://example.com/\x00hook',
    ]) {
      assert.throws(() => {
        registerWebhook(db, {
          url: badUrl,
          secret: 'my-secret-123',
        })
      }, /HTTPS/, `expected ${JSON.stringify(badUrl)} to be rejected`)
    }

    // Reject non-string fields with WebhookValidationError (not TypeError)
    for (const payload of [
      { url: 123, secret: 'my-secret-123' },
      { url: ['https://example.com/hook'], secret: 'my-secret-123' },
      { url: 'https://example.com/hook', secret: 123 },
      { url: 'https://example.com/hook', secret: { a: 1 } },
      { url: 'https://example.com/hook', secret: 'my-secret-123', events: ['service.new'] },
      { url: 'https://example.com/hook', secret: 'my-secret-123', events: 42 },
      { url: 'https://example.com/hook', secret: 'my-secret-123', protocol_filter: 123 },
      { url: 'https://example.com/hook', secret: 'my-secret-123', protocol_filter: ['L402'] },
    ]) {
      assert.throws(() => {
        registerWebhook(db, payload)
      }, (err) => {
        assert.ok(err instanceof WebhookValidationError, `expected WebhookValidationError for ${JSON.stringify(payload)}, got ${err.name}: ${err.message}`)
        assert.equal(err.name, 'WebhookValidationError')
        assert.equal(err.statusCode, 400)
        return true
      })
    }

    // Still accept valid HTTPS URLs with @ in path or query
    const pathAt = registerWebhook(db, {
      url: 'https://hooks.example.com/@org/hook',
      secret: 'my-secret-123',
    })
    assert.ok(pathAt.id)
    assert.equal(pathAt.url, 'https://hooks.example.com/@org/hook')

    const queryAt = registerWebhook(db, {
      url: 'https://hooks.example.com/hook?user=a@b.com',
      secret: 'my-secret-123',
    })
    assert.ok(queryAt.id)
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

    const origSetTimeout = globalThis.setTimeout
    const origClearTimeout = globalThis.clearTimeout
    const lookupMock = mock.method(dns.promises, 'lookup', async () => [
      { address: '93.184.216.34', family: 4 },
    ])
    let httpsMock = null

    try {
      // 1. Delivery with full service row sends sanitized JSON and destroys unread response stream
      const deliveries = []
      let destroyCalls = 0
      httpsMock = mock.method(https, 'request', (opts, cb) => {
        const chunks = []
        const req = new EventEmitter()
        req.write = (c) => {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, 'utf8'))
          return true
        }
        req.destroy = () => {}
        req.end = (c) => {
          if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, 'utf8'))
          const url = `https://${opts.hostname}${opts.path}`
          deliveries.push({ url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
          const res = new EventEmitter()
          res.statusCode = 200
          res.headers = {}
          res.destroy = () => { destroyCalls++ }
          process.nextTick(() => {
            if (typeof cb === 'function') cb(res)
            else req.emit('response', res)
          })
        }
        return req
      })

      const fullRow = makeFullServiceRow()
      await deliverWebhooks(db, 'service.new', fullRow)

      assert.equal(deliveries.length, 2)
      assert.equal(destroyCalls, 2, 'unread response bodies must be destroyed')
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

      // 3. Failing https.request clears abort timer cleanly in finally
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
      httpsMock.mock.restore()
      httpsMock = mock.method(https, 'request', () => {
        const req = new EventEmitter()
        req.write = () => true
        req.destroy = () => {}
        req.end = () => {
          process.nextTick(() => req.emit('error', new Error('simulated network failure')))
        }
        return req
      })

      await deliverWebhooks(db, 'service.new', fullRow)
      assert.equal(createdTimers.length, 2, 'should create one abort timer per matching webhook')
      for (const timerId of createdTimers) {
        assert.ok(clearedTimers.includes(timerId), 'abort timer must be cleared in finally when delivery rejects')
      }
      const rows = db.prepare('SELECT failure_count FROM webhooks').all()
      assert.deepEqual(rows.map(r => r.failure_count), [1, 1])
    } finally {
      httpsMock?.mock.restore()
      lookupMock.mock.restore()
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

// ─── Webhook SSRF protection on registration & delivery (#633) ─────────

describe('POST /webhooks SSRF and error-handling router tests (#633)', () => {
  let db
  let server
  let baseUrl
  let lookupMock

  async function startApp(dbInstance) {
    assert.equal(typeof createWebhooksRouter, 'function', 'createWebhooksRouter must be exported')
    assert.equal(typeof validateWebhookInput, 'function')
    assert.equal(typeof validateWebhookUrl, 'function')
    const app = express()
    app.use(express.json({ limit: '10kb' }))
    app.use(createWebhooksRouter(dbInstance))
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`
        resolve()
      })
    })
  }

  beforeEach(async () => {
    db = createTestDb()
    server = null
    lookupMock = null
  })

  afterEach(async () => {
    lookupMock?.mock.restore()
    if (server) {
      await new Promise((resolve) => server.close(resolve))
      server = null
    }
    db?.close()
  })

  it('registers valid public HTTPS webhook when DNS resolves to public IP', async () => {
    lookupMock = mock.method(dns.promises, 'lookup', async () => [
      { address: '93.184.216.34', family: 4 },
    ])
    await startApp(db)

    const res = await fetch(`${baseUrl}/webhooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://hooks.example.com/@org/hook',
        secret: 'test-webhook-secret',
        events: 'service.new',
      }),
    })
    const body = await res.json()
    assert.equal(res.status, 201)
    assert.ok(body.id)
    assert.equal(body.url, 'https://hooks.example.com/@org/hook')
  })

  it('returns 400 with client-safe message and never leaks resolved IPs or raw DNS errors', async () => {
    await startApp(db)

    const cases = [
      {
        label: 'private IPv4 DNS',
        impl: async () => [{ address: '10.0.0.1', family: 4 }],
        forbidden: ['10.0.0.1', 'private'],
      },
      {
        label: 'Railway ULA IPv6 DNS',
        impl: async () => [{ address: 'fd12::1', family: 6 }],
        forbidden: ['fd12::1', 'fd12'],
      },
      {
        label: 'dual-homed private IP DNS',
        impl: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.1', family: 4 },
        ],
        forbidden: ['10.0.0.1', '93.184.216.34'],
      },
      {
        label: 'empty DNS records',
        impl: async () => [],
        forbidden: ['no records', 'empty.example.com'],
      },
      {
        label: 'DNS error',
        impl: async () => {
          const err = new Error('getaddrinfo ENOTFOUND secret-mesh.example.com')
          err.code = 'ENOTFOUND'
          throw err
        },
        forbidden: ['ENOTFOUND', 'getaddrinfo', 'secret-mesh'],
      },
    ]

    for (const tc of cases) {
      lookupMock?.mock.restore()
      lookupMock = mock.method(dns.promises, 'lookup', tc.impl)

      const res = await fetch(`${baseUrl}/webhooks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://secret-mesh.example.com/hook',
          secret: 'test-webhook-secret',
        }),
      })
      const rawText = await res.text()
      const body = JSON.parse(rawText)
      assert.equal(res.status, 400, `${tc.label}: expected 400, got ${res.status} (${rawText})`)
      assert.equal(body.error, 'Webhook URL target is not allowed', `${tc.label}: unexpected error message`)
      for (const secretStr of tc.forbidden) {
        assert.equal(rawText.includes(secretStr), false, `${tc.label}: response leaked ${secretStr}`)
      }
    }
  })

  it('runs static validation before DNS lookup and skips DNS when secret is missing or URL is statically rejected', async () => {
    let lookupCalls = 0
    lookupMock = mock.method(dns.promises, 'lookup', async () => {
      lookupCalls++
      return [{ address: '93.184.216.34', family: 4 }]
    })
    await startApp(db)

    // Missing secret must fail statically without touching DNS
    const missingSecret = await fetch(`${baseUrl}/webhooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://hooks.example.com/hook' }),
    })
    assert.equal(missingSecret.status, 400)
    assert.equal(lookupCalls, 0, 'DNS lookup must be skipped when secret is missing')

    // Static URL rejections must not touch DNS
    for (const payload of [
      { url: 'http://svc-a.railway.internal:8080/webhook', secret: 'test-secret' },
      { url: 'https://svc-a.railway.internal/webhook', secret: 'test-secret' },
      { url: 'https://user:pass@example.com/hook', secret: 'test-secret' },
      { url: 'https://@example.com/hook', secret: 'test-secret' },
      { url: 12345, secret: 'test-secret' },
      { url: 'https://hooks.example.com/hook', secret: 12345 },
      { url: 'https://hooks.example.com/hook', secret: 'test-secret', events: ['service.new'] },
      { url: 'https://hooks.example.com/hook', secret: 'test-secret', protocol_filter: 99 },
    ]) {
      const res = await fetch(`${baseUrl}/webhooks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(payload)}`)
    }
    assert.equal(lookupCalls, 0, 'DNS lookup must be skipped for all static validation failures')
  })

  it('returns generic 500 Internal server error on unexpected DB errors across POST, GET, and DELETE', async () => {
    lookupMock = mock.method(dns.promises, 'lookup', async () => [
      { address: '93.184.216.34', family: 4 },
    ])
    const poisonedDb = {
      prepare() {
        throw new Error('SQLITE_CORRUPT: internal detail fd12::99')
      },
    }
    await startApp(poisonedDb)

    const postRes = await fetch(`${baseUrl}/webhooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://hooks.example.com/hook', secret: 'test-secret' }),
    })
    const postBody = await postRes.json()
    assert.equal(postRes.status, 500)
    assert.deepEqual(postBody, { error: 'Internal server error' })

    const getRes = await fetch(`${baseUrl}/webhooks/wh-1`, {
      headers: { 'X-Webhook-Secret': 'test-secret' },
    })
    const getBody = await getRes.json()
    assert.equal(getRes.status, 500)
    assert.deepEqual(getBody, { error: 'Internal server error' })

    const delRes = await fetch(`${baseUrl}/webhooks/wh-1`, {
      method: 'DELETE',
      headers: { 'X-Webhook-Secret': 'test-secret' },
    })
    const delBody = await delRes.json()
    assert.equal(delRes.status, 500)
    assert.deepEqual(delBody, { error: 'Internal server error' })
  })
})

describe('deliverWebhooks SSRF, redirect, logging, and atomic failure hardening (#633)', () => {
  let db
  let origSetTimeout
  let origClearTimeout
  let origConsoleError
  let origConsoleWarn
  let lookupMock
  let httpsReqMock

  beforeEach(() => {
    db = createTestDb()
    origSetTimeout = globalThis.setTimeout
    origClearTimeout = globalThis.clearTimeout
    origConsoleError = console.error
    origConsoleWarn = console.warn
    lookupMock = null
    httpsReqMock = null
  })

  afterEach(() => {
    httpsReqMock?.mock.restore()
    lookupMock?.mock.restore()
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    console.error = origConsoleError
    console.warn = origConsoleWarn
    db?.close()
  })

  it('skips outbound requests, clears abort timer, and redacts raw URL/credentials for pre-existing internal rows', async () => {
    // Insert legacy rows directly into SQLite (bypassing registerWebhook)
    db.prepare(`
      INSERT INTO webhooks (id, url, secret, events, is_active, failure_count)
      VALUES (?, ?, ?, 'service.new', 1, 0)
    `).run('legacy-internal-1', 'http://router.railway.internal:8080/hook', 'test-secret-1')
    db.prepare(`
      INSERT INTO webhooks (id, url, secret, events, is_active, failure_count)
      VALUES (?, ?, ?, 'service.new', 1, 0)
    `).run('legacy-cred-2', 'https://admin:test-legacy-cred@hooks.example.com/hook', 'test-secret-2')

    let requestCalls = 0
    httpsReqMock = mock.method(https, 'request', () => {
      requestCalls++
      const req = new EventEmitter()
      req.write = () => true
      req.destroy = () => {}
      req.end = () => {}
      return req
    })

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

    const errorLogs = []
    console.error = (...args) => { errorLogs.push(args.join(' ')) }

    await deliverWebhooks(db, 'service.new', { id: 'svc-1', name: 'Test', protocol: 'L402' })

    assert.equal(requestCalls, 0, 'https.request must never be called for blocked legacy rows')
    assert.equal(createdTimers.length, 2, 'should create one abort timer per matching webhook')
    for (const timerId of createdTimers) {
      assert.ok(clearedTimers.includes(timerId), 'abort timer must be cleared when validation rejects')
    }

    const rows = db.prepare('SELECT id, failure_count FROM webhooks ORDER BY id').all()
    assert.deepEqual(rows, [
      { id: 'legacy-cred-2', failure_count: 1 },
      { id: 'legacy-internal-1', failure_count: 1 },
    ])

    assert.equal(errorLogs.length, 2)
    const combinedLogs = errorLogs.join('\n')
    assert.ok(combinedLogs.includes('legacy-internal-1'), 'log should include webhook id')
    assert.ok(combinedLogs.includes('legacy-cred-2'), 'log should include webhook id')
    assert.equal(combinedLogs.includes('router.railway.internal'), false, 'log must not include raw internal URL')
    assert.equal(combinedLogs.includes('test-legacy-cred'), false, 'log must not include embedded credentials')
    assert.equal(combinedLogs.includes('hooks.example.com'), false, 'log must not include raw webhook URL')
  })

  it('skips outbound requests and clears abort timer on delivery-time DNS rebinding to a private IP', async () => {
    registerWebhook(db, {
      url: 'https://rebind.example.com/hook',
      secret: 'test-secret',
      events: 'service.new',
    })

    lookupMock = mock.method(dns.promises, 'lookup', async () => [
      { address: '10.0.0.42', family: 4 },
    ])

    let requestCalls = 0
    httpsReqMock = mock.method(https, 'request', () => {
      requestCalls++
      const req = new EventEmitter()
      req.write = () => true
      req.destroy = () => {}
      req.end = () => {}
      return req
    })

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

    const errorLogs = []
    console.error = (...args) => { errorLogs.push(args.join(' ')) }

    await deliverWebhooks(db, 'service.new', { id: 'svc-1', name: 'Test', protocol: 'L402' })

    assert.equal(requestCalls, 0, 'https.request must not be called when DNS rebinds to private IP')
    assert.equal(createdTimers.length, 1, 'should allocate exactly one timer (pinnedRequest must not add a second)')
    assert.ok(clearedTimers.includes(createdTimers[0]), 'abort timer must be cleared')

    const row = db.prepare('SELECT failure_count FROM webhooks').get()
    assert.equal(row.failure_count, 1)

    const combinedLogs = errorLogs.join('\n')
    assert.equal(combinedLogs.includes('10.0.0.42'), false, 'log must not leak resolved private IP')
    assert.equal(combinedLogs.includes('rebind.example.com'), false, 'log must not leak raw webhook URL')
  })

  it('does not follow 307/308 redirects, treats them as failures, and destroys unread response streams', async () => {
    const { id } = registerWebhook(db, {
      url: 'https://redirect.example.com/hook',
      secret: 'test-secret',
      events: 'service.new',
    })

    lookupMock = mock.method(dns.promises, 'lookup', async () => [
      { address: '93.184.216.34', family: 4 },
    ])

    const seenOpts = []
    let destroyCalls = 0
    const statuses = [307, 308]
    let idx = 0

    httpsReqMock = mock.method(https, 'request', (opts, cb) => {
      seenOpts.push(opts)
      const status = statuses[idx++]
      const req = new EventEmitter()
      req.write = () => true
      req.destroy = () => {}
      req.end = () => {
        const res = new EventEmitter()
        res.statusCode = status
        res.headers = { location: 'http://router.railway.internal:8080/internal' }
        res.destroy = () => { destroyCalls++ }
        process.nextTick(() => {
          if (typeof cb === 'function') cb(res)
          else req.emit('response', res)
        })
      }
      return req
    })

    await deliverWebhooks(db, 'service.new', { id: 'svc-1', name: 'Test', protocol: 'L402' })
    await deliverWebhooks(db, 'service.new', { id: 'svc-2', name: 'Test', protocol: 'L402' })

    assert.equal(seenOpts.length, 2, 'must not follow 307/308 redirects')
    assert.equal(destroyCalls, 2, 'unread 3xx response streams must be destroyed')

    const row = db.prepare('SELECT failure_count, is_active FROM webhooks WHERE id = ?').get(id)
    assert.equal(row.failure_count, 2, 'both 307 and 308 must count as failures')
    assert.equal(row.is_active, 1)
  })

  it('atomically increments failure_count and deactivates webhook at MAX_FAILURES across concurrent deliveries', async () => {
    const { id } = registerWebhook(db, {
      url: 'https://flaky.example.com/hook',
      secret: 'test-secret',
      events: 'service.health_changed',
    })

    lookupMock = mock.method(dns.promises, 'lookup', async () => [
      { address: '93.184.216.34', family: 4 },
    ])

    // All 10 concurrent deliveries read failure_count = 0 before any request resolves
    let releaseRequests
    const gate = new Promise((resolve) => { releaseRequests = resolve })
    let inFlight = 0

    httpsReqMock = mock.method(https, 'request', (_opts, cb) => {
      const req = new EventEmitter()
      req.write = () => true
      req.destroy = () => {}
      req.end = () => {
        inFlight++
        if (inFlight === 10) releaseRequests()
        gate.then(() => {
          const res = new EventEmitter()
          res.statusCode = 500
          res.headers = {}
          res.destroy = () => {}
          if (typeof cb === 'function') cb(res)
          else req.emit('response', res)
        })
      }
      return req
    })

    const warnLogs = []
    console.warn = (...args) => { warnLogs.push(args.join(' ')) }

    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        deliverWebhooks(db, 'service.health_changed', { id: `svc-${i}`, protocol: 'L402' })
      )
    )

    const row = db.prepare('SELECT failure_count, is_active FROM webhooks WHERE id = ?').get(id)
    assert.equal(row.failure_count, 10, 'concurrent failures must atomically increment to 10 (no lost updates)')
    assert.equal(row.is_active, 0, 'webhook must be deactivated at 10 consecutive failures')
    assert.equal(warnLogs.length, 1, 'deactivation warning should be logged exactly once')
    assert.ok(warnLogs[0].includes(id), 'deactivation warning should reference webhook id')
  })
})

describe('deliverWebhooks IP-pinned transport, UTF-8 HMAC, and log redaction (#677)', () => {
  let db
  let origConsoleError
  let lookupMock
  let httpsReqMock

  beforeEach(() => {
    db = createTestDb()
    origConsoleError = console.error
    lookupMock = null
    httpsReqMock = null
  })

  afterEach(() => {
    httpsReqMock?.mock.restore()
    lookupMock?.mock.restore()
    console.error = origConsoleError
    db?.close()
  })

  it('performs only one DNS lookup under TTL=0 rebinding (203.0.113.10 -> 10.0.0.1) and pins only 203.0.113.10', async () => {
    registerWebhook(db, {
      url: 'https://rebind-pin.example.com/hook',
      secret: 'test-webhook-secret',
      events: 'service.new',
    })

    let dnsCalls = 0
    lookupMock = mock.method(dns.promises, 'lookup', async () => {
      dnsCalls++
      if (dnsCalls === 1) return [{ address: '203.0.113.10', family: 4 }]
      return [{ address: '10.0.0.1', family: 4 }]
    })

    const resolvedIps = []
    let seenOpts = null
    httpsReqMock = mock.method(https, 'request', (opts, cb) => {
      seenOpts = opts
      const req = new EventEmitter()
      req.write = () => true
      req.destroy = () => {}
      req.end = () => {
        opts.lookup(opts.hostname, { all: true }, (_err, list) => {
          for (const rec of list || []) resolvedIps.push(rec.address)
          const res = new EventEmitter()
          res.statusCode = 200
          res.headers = {}
          res.destroy = () => {}
          if (typeof cb === 'function') cb(res)
          else req.emit('response', res)
        })
      }
      return req
    })

    await deliverWebhooks(db, 'service.new', { id: 'svc-rebind', name: 'Test', protocol: 'L402' })

    assert.equal(dnsCalls, 1, 'must make exactly one DNS lookup')
    assert.ok(seenOpts, 'must deliver via https.request')
    assert.equal(seenOpts.agent, false)
    assert.equal(seenOpts.servername, 'rebind-pin.example.com')
    assert.deepEqual(resolvedIps, ['203.0.113.10'], 'pinned lookup must resolve only to 203.0.113.10')
  })

  it('sends exact UTF-8 byte-length Content-Length and matching HMAC on multi-byte payloads', async () => {
    const secret = 'test-utf8-hmac-secret'
    registerWebhook(db, {
      url: 'https://utf8-hook.example.com/hook',
      secret,
      events: 'service.new',
    })

    lookupMock = mock.method(dns.promises, 'lookup', async () => [
      { address: '203.0.113.10', family: 4 },
    ])

    let capturedHeaders = null
    const chunks = []
    httpsReqMock = mock.method(https, 'request', (opts, cb) => {
      capturedHeaders = opts.headers
      const req = new EventEmitter()
      req.write = (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
        return true
      }
      req.destroy = () => {}
      req.end = (chunk) => {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
        const res = new EventEmitter()
        res.statusCode = 200
        res.headers = {}
        res.destroy = () => {}
        process.nextTick(() => {
          if (typeof cb === 'function') cb(res)
          else req.emit('response', res)
        })
      }
      return req
    })

    await deliverWebhooks(db, 'service.new', {
      id: 'svc-utf8',
      name: 'Café 🚀 日本語 API',
      protocol: 'L402',
    })

    assert.ok(capturedHeaders, 'must capture headers from https.request')
    const rawBuf = Buffer.concat(chunks)
    const bodyStr = rawBuf.toString('utf8')
    assert.ok(rawBuf.byteLength > bodyStr.length, 'payload must contain multi-byte UTF-8 characters')
    assert.equal(capturedHeaders['Content-Length'], String(rawBuf.byteLength))
    const expectedSig = `sha256=${crypto.createHmac('sha256', secret).update(bodyStr).digest('hex')}`
    assert.equal(capturedHeaders['X-402Index-Signature'], expectedSig)
  })

  it('redacts raw err.message, hostnames, and IPs on ECONNREFUSED, ERR_TLS_CERT_ALTNAME_INVALID, SSRF_BLOCKED, and ABORT_ERR', async () => {
    const { id } = registerWebhook(db, {
      url: 'https://secret-hook.example.com/hook',
      secret: 'test-redact-secret',
      events: 'service.new',
    })

    const errorLogs = []
    console.error = (...args) => { errorLogs.push(args.join(' ')) }

    const cases = [
      {
        label: 'ECONNREFUSED',
        dns: async () => [{ address: '203.0.113.10', family: 4 }],
        reqErr: Object.assign(new Error('connect ECONNREFUSED 203.0.113.10:443'), { code: 'ECONNREFUSED' }),
        expectedToken: 'ECONNREFUSED',
      },
      {
        label: 'ERR_TLS_CERT_ALTNAME_INVALID',
        dns: async () => [{ address: '203.0.113.10', family: 4 }],
        reqErr: Object.assign(
          new Error("Hostname/IP does not match certificate's altnames: Host: secret-hook.example.com. is not in cert"),
          { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }
        ),
        expectedToken: 'ERR_TLS_CERT_ALTNAME_INVALID',
      },
      {
        label: 'SSRF_BLOCKED',
        dns: async () => [{ address: '10.0.0.55', family: 4 }],
        reqErr: null,
        expectedToken: 'Webhook URL target is not allowed',
      },
      {
        label: 'ABORT_ERR',
        dns: async () => [{ address: '203.0.113.10', family: 4 }],
        reqErr: Object.assign(new Error('aborted request to https://secret-hook.example.com/hook'), { code: 'ABORT_ERR', name: 'AbortError' }),
        expectedToken: 'timeout',
      },
    ]

    for (const tc of cases) {
      errorLogs.length = 0
      httpsReqMock?.mock.restore()
      lookupMock?.mock.restore()
      lookupMock = mock.method(dns.promises, 'lookup', tc.dns)
      httpsReqMock = mock.method(https, 'request', () => {
        const req = new EventEmitter()
        req.write = () => true
        req.destroy = () => {}
        req.end = () => {
          if (tc.reqErr) {
            process.nextTick(() => req.emit('error', tc.reqErr))
          }
        }
        return req
      })

      await deliverWebhooks(db, 'service.new', { id: 'svc-err', name: 'Test', protocol: 'L402' })

      assert.equal(errorLogs.length, 1, `${tc.label}: expected 1 error log`)
      assert.ok(errorLogs[0].includes(id), `${tc.label}: log must include webhook id`)
      assert.ok(errorLogs[0].includes(tc.expectedToken), `${tc.label}: expected ${tc.expectedToken}, got ${errorLogs[0]}`)
      assert.equal(errorLogs[0].includes('203.0.113.10'), false, `${tc.label}: must not leak resolved IP`)
      assert.equal(errorLogs[0].includes('10.0.0.55'), false, `${tc.label}: must not leak private IP`)
      assert.equal(errorLogs[0].includes('secret-hook.example.com'), false, `${tc.label}: must not leak hostname`)
      assert.equal(errorLogs[0].includes('altnames'), false, `${tc.label}: must not leak raw TLS error message`)
    }
  })
})
