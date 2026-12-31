import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  apiRequest,
  invokeCapability,
  quoteCapability,
  redactSecrets,
  routeCanonical,
  searchServices,
  validateBaseUrl,
} from '../src/api.mjs'
import {
  openBrowser,
  runDeviceAuth,
  validateVerificationUri,
} from '../src/device-auth.mjs'

const FAKE_TOKEN = 'vk_a1b2c3d4e5f6.syntheticmacaroontokenvalue12345'

async function startLocalServer(t, handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const addr = server.address()
  return `http://127.0.0.1:${addr.port}`
}

describe('api.mjs security & request contracts', () => {
  it('enforces HTTPS except loopback and rejects embedded credentials', () => {
    assert.equal(validateBaseUrl('https://402index.io/'), 'https://402index.io')
    assert.equal(validateBaseUrl('http://127.0.0.1:3000'), 'http://127.0.0.1:3000')
    assert.equal(validateBaseUrl('http://localhost:8080/'), 'http://localhost:8080')
    assert.equal(validateBaseUrl('http://[::1]:4000'), 'http://[::1]:4000')

    assert.throws(() => validateBaseUrl('http://402index.io'), /https/i)
    assert.throws(() => validateBaseUrl('http://example.com'), /https/i)
    assert.throws(() => validateBaseUrl('ftp://402index.io'), /https/i)
    assert.throws(() => validateBaseUrl('https://user:pass@402index.io'), /credentials/i)
    assert.throws(() => validateBaseUrl('https://user@402index.io'), /credentials/i)
  })

  it('rejects 302 redirects via redirect: "error" on authenticated requests', async (t) => {
    const baseUrl = await startLocalServer(t, (_req, res) => {
      res.writeHead(302, { Location: 'https://evil.example/steal' })
      res.end()
    })

    await assert.rejects(
      () => apiRequest({
        baseUrl,
        method: 'GET',
        path: '/v1/account/balance',
        token: FAKE_TOKEN,
      }),
      (err) => {
        assert.ok(!err.message.includes(FAKE_TOKEN), 'error must never leak raw token')
        return true
      }
    )
  })

  it('redacts Bearer tokens from error messages and upstream error payloads', async (t) => {
    const baseUrl = await startLocalServer(t, (req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: false,
        error: 'UNAUTHORIZED',
        detail: `Rejected Authorization: ${req.headers.authorization} and raw ${FAKE_TOKEN}`,
      }))
    })

    await assert.rejects(
      () => apiRequest({
        baseUrl,
        method: 'GET',
        path: '/v1/account/balance',
        token: FAKE_TOKEN,
      }),
      (err) => {
        assert.ok(!err.message.includes(FAKE_TOKEN), 'error message must redact token')
        assert.ok(!JSON.stringify(err.body || '').includes(FAKE_TOKEN), 'error body must redact token')
        return true
      }
    )

    assert.ok(!redactSecrets(`Bearer ${FAKE_TOKEN}`).includes(FAKE_TOKEN))
  })

  it('search fails closed when unauthenticated', async (t) => {
    const emptyHome = mkdtempSync(join(tmpdir(), 'cli-noauth-'))
    t.after(() => rmSync(emptyHome, { recursive: true, force: true }))
    await assert.rejects(
      () => searchServices({
        baseUrl: 'http://127.0.0.1:1',
        query: 'web search',
        homeDir: emptyHome,
        env: {},
      }),
      /init|INDEX402_API_KEY|auth/i
    )
  })

  it('route sends flat JSON body with max_price_usd merged and Idempotency-Key header', async (t) => {
    let captured = null
    const baseUrl = await startLocalServer(t, (req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        captured = {
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: JSON.parse(body),
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, route: 'web-search', data: { results: [] } }))
      })
    })

    const result = await routeCanonical({
      baseUrl,
      token: FAKE_TOKEN,
      slug: 'web-search',
      params: { query: 'bitcoin lightning', num_results: 5 },
      maxUsd: 0.05,
      idempotencyKey: 'idem-key-123',
    })

    assert.equal(result.ok, true)
    assert.equal(captured.method, 'POST')
    assert.equal(captured.url, '/v1/route/web-search')
    assert.equal(captured.headers['idempotency-key'], 'idem-key-123')
    assert.deepEqual(captured.body, {
      query: 'bitcoin lightning',
      num_results: 5,
      max_price_usd: 0.05,
    })
    assert.equal('params' in captured.body, false, 'route body must be flat, never nested under params')
  })

  it('invoke and quote reject passing both --params and --input together', async () => {
    await assert.rejects(
      () => invokeCapability({
        baseUrl: 'https://402index.io',
        token: FAKE_TOKEN,
        capability: 'web-search',
        params: { query: 'hi' },
        input: 'hi',
      }),
      /both.*params.*input|either.*params.*input/i
    )

    await assert.rejects(
      () => quoteCapability({
        baseUrl: 'https://402index.io',
        token: FAKE_TOKEN,
        capability: 'web-search',
        params: { query: 'hi' },
        input: 'hi',
      }),
      /both.*params.*input|either.*params.*input/i
    )
  })
})

describe('device-auth RFC 8628 state machine', () => {
  it('validates verification_uri_complete origin and /console/device path', () => {
    assert.equal(
      validateVerificationUri('https://402index.io/console/device?user_code=ABCD-EFGH', 'https://402index.io'),
      'https://402index.io/console/device?user_code=ABCD-EFGH'
    )
    assert.throws(
      () => validateVerificationUri('https://evil.example/console/device?user_code=ABCD-EFGH', 'https://402index.io'),
      /origin/i
    )
    assert.throws(
      () => validateVerificationUri('https://402index.io/phish?user_code=ABCD-EFGH', 'https://402index.io'),
      /console\/device/i
    )
  })

  it('handles authorization_pending, slow_down monotonic +5s backoff, and 429 Retry-After', async () => {
    let now = 1_700_000_000_000
    const sleeps = []
    let pollCount = 0

    const fetchImpl = async (url, init) => {
      assert.equal(init.redirect, 'error', 'device-auth requests must set redirect: error')
      if (String(url).endsWith('/v1/auth/device/start')) {
        return new Response(JSON.stringify({
          device_code: 'dev-code-123',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://402index.io/console/device',
          verification_uri_complete: 'https://402index.io/console/device?user_code=ABCD-EFGH',
          expires_in: 600,
          interval: 5,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (String(url).endsWith('/v1/auth/device/poll')) {
        pollCount += 1
        if (pollCount === 1) {
          return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 400 })
        }
        if (pollCount === 2) {
          // Server returns old interval=5 on slow_down; client MUST still increase +5 to 10!
          return new Response(JSON.stringify({ error: 'slow_down', interval: 5 }), { status: 400 })
        }
        if (pollCount === 3) {
          return new Response(JSON.stringify({ error: 'too_many_requests' }), {
            status: 429,
            headers: { 'Retry-After': '15' },
          })
        }
        return new Response(JSON.stringify({
          access_token: FAKE_TOKEN,
          token_type: 'Bearer',
          vk_id: 'vk_a1b2c3d4e5f6',
          account_id: 'acct_0123456789abcdef0123456789abcdef',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }

    const stderrChunks = []
    const res = await runDeviceAuth({
      baseUrl: 'https://402index.io',
      fetchImpl,
      nowMs: () => now,
      sleepImpl: async (ms) => {
        sleeps.push(ms)
        now += ms
      },
      jitterMs: () => 250,
      noBrowser: true,
      isTty: false,
      stderr: { write: (s) => stderrChunks.push(s) },
    })

    assert.equal(res.access_token, FAKE_TOKEN)
    assert.equal(res.vk_id, 'vk_a1b2c3d4e5f6')
    assert.equal(pollCount, 4)
    // Poll 1 wait: 5s + 250ms = 5250
    // Poll 2 wait (after pending): 5s + 250ms = 5250
    // Poll 3 wait (after slow_down): 10s + 250ms = 10250
    // Poll 4 wait (after 429 Retry-After: 15): >= 15000
    assert.equal(sleeps.length, 4)
    assert.equal(sleeps[0], 5250)
    assert.equal(sleeps[1], 5250)
    assert.equal(sleeps[2], 10250, 'slow_down must increase interval by +5s to 10s (+jitter)')
    assert.ok(sleeps[3] >= 15000, `429 Retry-After: 15 must wait >= 15000ms, got ${sleeps[3]}`)

    const stderrText = stderrChunks.join('')
    assert.ok(!stderrText.includes(FAKE_TOKEN), 'device-auth must NEVER print raw access_token')
  })

  it('fails fast on 503 with actionable --api-key / INDEX402_API_KEY instructions', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({
      error: 'service_unavailable',
      error_description: 'Device authorization is not configured',
    }), { status: 503 })

    await assert.rejects(
      () => runDeviceAuth({
        baseUrl: 'https://402index.io',
        fetchImpl,
        noBrowser: true,
        isTty: false,
        stderr: { write: () => {} },
      }),
      (err) => {
        assert.match(err.message, /--api-key/)
        assert.match(err.message, /INDEX402_API_KEY/)
        return true
      }
    )
  })

  it('aborts immediately on access_denied, expired_token, and verification_uri origin mismatch', async () => {
    // 1. Origin mismatch on start response
    const badOriginFetch = async () => new Response(JSON.stringify({
      device_code: 'dev-1',
      user_code: 'ABCD-1234',
      verification_uri: 'https://evil.example/console/device',
      verification_uri_complete: 'https://evil.example/console/device?user_code=ABCD-1234',
      expires_in: 600,
      interval: 5,
    }), { status: 200 })

    await assert.rejects(
      () => runDeviceAuth({
        baseUrl: 'https://402index.io',
        fetchImpl: badOriginFetch,
        noBrowser: true,
        isTty: false,
        stderr: { write: () => {} },
      }),
      /origin/i
    )

    // 2. access_denied & expired_token
    for (const termErr of ['access_denied', 'expired_token']) {
      let polls = 0
      const fetchImpl = async (url) => {
        if (String(url).endsWith('/start')) {
          return new Response(JSON.stringify({
            device_code: 'dev-2',
            user_code: 'ABCD-5678',
            verification_uri: 'https://402index.io/console/device',
            verification_uri_complete: 'https://402index.io/console/device?user_code=ABCD-5678',
            expires_in: 600,
            interval: 5,
          }), { status: 200 })
        }
        polls += 1
        return new Response(JSON.stringify({ error: termErr, error_description: termErr }), { status: 400 })
      }

      await assert.rejects(
        () => runDeviceAuth({
          baseUrl: 'https://402index.io',
          fetchImpl,
          sleepImpl: async () => {},
          noBrowser: true,
          isTty: false,
          stderr: { write: () => {} },
        }),
        new RegExp(termErr, 'i')
      )
      assert.equal(polls, 1, `must abort immediately on ${termErr}`)
    }
  })

  it('openBrowser enforces shell: false and skips under --no-browser, non-TTY, or CI', () => {
    const calls = []
    const spawnImpl = (cmd, args, opts) => {
      calls.push({ cmd, args, opts })
      return { on: () => {}, unref: () => {} }
    }

    assert.equal(openBrowser('https://402index.io/console/device', { spawnImpl, isTty: false, noBrowser: false, env: {} }), false)
    assert.equal(openBrowser('https://402index.io/console/device', { spawnImpl, isTty: true, noBrowser: true, env: {} }), false)
    assert.equal(openBrowser('https://402index.io/console/device', { spawnImpl, isTty: true, noBrowser: false, env: { CI: 'true' } }), false)
    assert.equal(calls.length, 0)

    assert.equal(openBrowser('https://402index.io/console/device', {
      platform: 'darwin',
      spawnImpl,
      isTty: true,
      noBrowser: false,
      env: {},
    }), true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].cmd, 'open')
    assert.deepEqual(calls[0].args, ['https://402index.io/console/device'])
    assert.equal(calls[0].opts.shell, false)
  })

  it('enforces bounded response size limit in apiRequest', async (t) => {
    const baseUrl = await startLocalServer(t, (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: 'x'.repeat(2048) }))
    })

    await assert.rejects(
      () => apiRequest({
        baseUrl,
        method: 'GET',
        path: '/v1/account/balance',
        token: FAKE_TOKEN,
        maxBytes: 256,
      }),
      /maximum size limit/i
    )
  })
})
