import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'dns'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import Database from 'better-sqlite3'
import { emit } from '../src/services/events.js'
import { createWebhooksTable, registerWebhook } from '../src/services/webhooks.js'
import { resetNotifyState } from '../src/services/notify.js'

function createTestDb() {
  const db = new Database(':memory:')
  createWebhooksTable(db)
  return db
}

describe('emit', () => {
  let db
  let originalPrivKey
  let originalRelays
  let originalResendKey

  beforeEach(() => {
    db = createTestDb()
    originalPrivKey = process.env.NOSTR_PRIVATE_KEY
    originalRelays = process.env.NOSTR_RELAY_URLS
    originalResendKey = process.env.RESEND_API_KEY
    // Disable all external calls
    delete process.env.NOSTR_PRIVATE_KEY
    delete process.env.NOSTR_RELAY_URLS
    delete process.env.RESEND_API_KEY
  })

  afterEach(() => {
    if (originalPrivKey !== undefined) process.env.NOSTR_PRIVATE_KEY = originalPrivKey
    else delete process.env.NOSTR_PRIVATE_KEY
    if (originalRelays !== undefined) process.env.NOSTR_RELAY_URLS = originalRelays
    else delete process.env.NOSTR_RELAY_URLS
    if (originalResendKey !== undefined) process.env.RESEND_API_KEY = originalResendKey
    else delete process.env.RESEND_API_KEY
  })

  it('does not throw on any event type', async () => {
    const service = { id: 'abc', name: 'Test', url: 'https://example.com', protocol: 'L402' }
    await emit('service.new', service, db)
    await emit('service.health_changed', service, db)
    await emit('service.down', service, db)
  })

  it('does not throw when db has no webhooks', async () => {
    const service = { id: 'abc', name: 'Test', url: 'https://example.com', protocol: 'L402' }
    await emit('service.new', service, db)
  })

  it('does not throw when handlers reject', async () => {
    // Even with invalid db, should not throw
    const fakeDb = { prepare: () => { throw new Error('db error') } }
    const service = { id: 'abc', name: 'Test' }
    await emit('service.new', service, fakeDb)
  })

  it('does not throw with null service', async () => {
    await emit('service.new', null, db)
  })

  it('does not throw with unknown event type', async () => {
    const service = { id: 'abc', name: 'Test' }
    await emit('unknown.event', service, db)
  })
})

describe('emit service.new webhook sanitization vs internal notify (#631)', () => {
  let db
  let originalPrivKey
  let originalRelays
  let originalResendKey
  let originalNotifyEnabled
  let originalFetch
  let lookupMock
  let httpsReqMock

  beforeEach(() => {
    db = createTestDb()
    originalPrivKey = process.env.NOSTR_PRIVATE_KEY
    originalRelays = process.env.NOSTR_RELAY_URLS
    originalResendKey = process.env.RESEND_API_KEY
    originalNotifyEnabled = process.env.NOTIFY_REGISTRATIONS_ENABLED
    originalFetch = globalThis.fetch
    lookupMock = mock.method(dns.promises, 'lookup', async () => [
      { address: '93.184.216.34', family: 4 },
    ])
    httpsReqMock = null

    delete process.env.NOSTR_PRIVATE_KEY
    delete process.env.NOSTR_RELAY_URLS
    process.env.RESEND_API_KEY = 'test-resend-api-key'
    delete process.env.NOTIFY_REGISTRATIONS_ENABLED
    resetNotifyState()
  })

  afterEach(() => {
    httpsReqMock?.mock.restore()
    lookupMock?.mock.restore()
    globalThis.fetch = originalFetch
    resetNotifyState()
    if (originalPrivKey !== undefined) process.env.NOSTR_PRIVATE_KEY = originalPrivKey
    else delete process.env.NOSTR_PRIVATE_KEY
    if (originalRelays !== undefined) process.env.NOSTR_RELAY_URLS = originalRelays
    else delete process.env.NOSTR_RELAY_URLS
    if (originalResendKey !== undefined) process.env.RESEND_API_KEY = originalResendKey
    else delete process.env.RESEND_API_KEY
    if (originalNotifyEnabled !== undefined) process.env.NOTIFY_REGISTRATIONS_ENABLED = originalNotifyEnabled
    else delete process.env.NOTIFY_REGISTRATIONS_ENABLED
    db.close()
  })

  it('delivers sanitized JSON to webhook subscribers while sending contact_email to Resend and leaving service unmutated', async () => {
    const webhookUrl = 'https://subscriber.example.com/webhook'
    registerWebhook(db, {
      url: webhookUrl,
      secret: 'test-subscriber-secret',
      events: 'service.new',
    })

    const webhookBodies = []
    const resendBodies = []

    httpsReqMock = mock.method(https, 'request', (opts, cb) => {
      const target = `https://${opts.hostname}${opts.path}`
      if (target !== webhookUrl) {
        throw new Error(`Unexpected https.request URL: ${target}`)
      }
      const chunks = []
      const req = new EventEmitter()
      req.write = (c) => {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, 'utf8'))
        return true
      }
      req.destroy = () => {}
      req.end = (c) => {
        if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, 'utf8'))
        webhookBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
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

    globalThis.fetch = async (url, init) => {
      const target = String(url)
      if (target === 'https://api.resend.com/emails') {
        resendBodies.push(JSON.parse(init.body))
        return { ok: true, status: 200, text: async () => '{}' }
      }
      throw new Error(`Unexpected fetch URL: ${target}`)
    }

    const service = {
      id: 'svc-emit-631',
      name: 'Emit Test API',
      description: 'Public description',
      url: 'https://emit-631.example.com/v1/run',
      protocol: 'L402',
      price_sats: 250,
      price_usd: 0.1,
      payment_asset: 'BTC',
      payment_network: 'Lightning',
      category: 'ai/tools',
      provider: 'EmitProvider',
      source: 'self-registered',
      health_status: 'unknown',
      domain_verified: 1,
      status: 'active',
      // Internal & PII fields:
      contact_email: 'owner@emit-631-private.example.com',
      hostname: 'emit-631.example.com',
      approval_reason: 'domain-verified',
      provider_deleted: 0,
      deleted_at: null,
      janitor_flagged_template: 0,
      probe_body: '{"internal":true}',
      source_id: 'internal-123',
      upstream_missing_since: null,
      bazaar_seen_pass: null,
      is_template: 0,
      is_demo: 0,
      consecutive_failures: 0,
      consecutive_latency_spikes: 0,
      last_seen_healthy: null,
      retired_at: null,
      retired_batch: null,
      updated_at: '2026-01-01 00:00:00',
    }

    await emit('service.new', service, db)

    assert.equal(webhookBodies.length, 1, 'webhook subscriber should receive one POST')
    const whSvc = webhookBodies[0].service
    assert.equal(whSvc.id, 'svc-emit-631')
    assert.equal(whSvc.name, 'Emit Test API')
    assert.equal(whSvc.status, 'active')
    for (const internalKey of [
      'contact_email',
      'hostname',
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
      'retired_at',
      'retired_batch',
      'updated_at',
    ]) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(whSvc, internalKey),
        false,
        `webhook payload must exclude ${internalKey}`
      )
    }

    assert.equal(resendBodies.length, 1, 'Resend notification should receive one POST')
    assert.ok(
      resendBodies[0].html.includes('owner@emit-631-private.example.com'),
      'Resend notification HTML must still include contact_email'
    )

    // Caller's service object must remain unmutated
    assert.equal(service.contact_email, 'owner@emit-631-private.example.com')
    assert.equal(service.hostname, 'emit-631.example.com')
    assert.equal(service.approval_reason, 'domain-verified')
  })
})
