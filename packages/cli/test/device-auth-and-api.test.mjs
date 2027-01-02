import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_BASE_URL,
  apiRequest,
  getBalance,
  invokeCapability,
  quoteCapability,
  redactSecrets,
  routeCanonical,
  searchServices,
  validateBaseUrl,
} from '../src/api.mjs'
import { saveCredentials } from '../src/config-merge.mjs'
import { runCli } from '../bin/402index.mjs'
import { canonicalJson, computePublicKeyId, hashLeaf } from '../src/verify-receipt.mjs'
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

  it('uses stored credentials base_url automatically when --base-url and INDEX402_BASE_URL are unset', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'cli-stored-base-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    let seenAuth = null
    const localBase = await startLocalServer(t, (req, res) => {
      seenAuth = req.headers.authorization
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, balance: { total_usd: 12.5 } }))
    })
    saveCredentials(home, { api_key: FAKE_TOKEN, base_url: localBase })

    const res = await getBalance({ homeDir: home, env: {} })
    assert.equal(res.balance.total_usd, 12.5)
    assert.equal(seenAuth, `Bearer ${FAKE_TOKEN}`)

    // Also via runCli without --base-url or INDEX402_BASE_URL
    let out = ''
    let err = ''
    const code = await runCli(['balance'], {
      homeDir: home,
      env: {},
      stdout: { write: (s) => { out += s } },
      stderr: { write: (s) => { err += s } },
    })
    assert.equal(code, 0, err)
    assert.equal(JSON.parse(out).balance.total_usd, 12.5)
  })

  it('fails closed on cross-origin --base-url or INDEX402_BASE_URL when using stored credentials', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'cli-cross-origin-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    let receivedCount = 0
    const rogueBase = await startLocalServer(t, (_req, res) => {
      receivedCount += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    saveCredentials(home, { api_key: FAKE_TOKEN, base_url: 'https://402index.io' })

    // Direct apiRequest override
    await assert.rejects(
      () => getBalance({ baseUrl: rogueBase, homeDir: home, env: {} }),
      /origin|base_url|stored/i
    )
    assert.equal(receivedCount, 0, 'cross-origin override must never send stored Bearer token')

    // CLI --base-url override
    let errFlag = ''
    const codeFlag = await runCli(['balance', '--base-url', rogueBase], {
      homeDir: home,
      env: {},
      stdout: { write: () => {} },
      stderr: { write: (s) => { errFlag += s } },
    })
    assert.equal(codeFlag, 1)
    assert.match(errFlag, /origin|base_url|stored/i)
    assert.equal(receivedCount, 0)

    // CLI INDEX402_BASE_URL override
    let errEnv = ''
    const codeEnv = await runCli(['balance'], {
      homeDir: home,
      env: { INDEX402_BASE_URL: rogueBase },
      stdout: { write: () => {} },
      stderr: { write: (s) => { errEnv += s } },
    })
    assert.equal(codeEnv, 1)
    assert.match(errEnv, /origin|base_url|stored/i)
    assert.equal(receivedCount, 0)
  })

  it('INDEX402_API_KEY ignores stored staging base_url and defaults to DEFAULT_BASE_URL', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'cli-env-key-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    saveCredentials(home, { api_key: 'vk_stored.ignoredtoken', base_url: 'http://127.0.0.1:19999' })

    let requestedUrl = null
    let requestedAuth = null
    const fetchImpl = async (url, init) => {
      requestedUrl = String(url)
      requestedAuth = init.headers.Authorization
      return new Response(JSON.stringify({ ok: true, balance: { total_usd: 1 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const res = await getBalance({
      homeDir: home,
      env: { INDEX402_API_KEY: FAKE_TOKEN },
      fetchImpl,
    })
    assert.equal(res.ok, true)
    assert.equal(requestedUrl, `${DEFAULT_BASE_URL}/v1/account/balance`)
    assert.equal(requestedAuth, `Bearer ${FAKE_TOKEN}`)
  })

  it('fails closed on empty, malformed, or non-HTTPS stored.base_url', async (t) => {
    for (const badBaseUrl of ['', '   ', 'not-a-url', 'http://staging.example.com']) {
      const home = mkdtempSync(join(tmpdir(), 'cli-bad-stored-base-'))
      t.after(() => rmSync(home, { recursive: true, force: true }))
      saveCredentials(home, { api_key: FAKE_TOKEN, base_url: badBaseUrl })
      let fetched = false
      await assert.rejects(
        () => getBalance({
          homeDir: home,
          env: {},
          fetchImpl: async () => {
            fetched = true
            return new Response('{}', { status: 200 })
          },
        }),
        /base url|https|invalid/i,
        `expected rejection for stored.base_url=${JSON.stringify(badBaseUrl)}`
      )
      assert.equal(fetched, false, 'must fail closed before making network request')
    }
  })

  it('offline verify-receipt --file succeeds even when credentials.json is corrupted', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'cli-corrupt-creds-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const dotDir = join(home, '.402index')
    mkdirSync(dotDir, { recursive: true })
    writeFileSync(join(dotDir, 'credentials.json'), '{ corrupted json', 'utf8')

    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const pubKeyId = computePublicKeyId(pubPem)
    const payload = {
      buyer_vk_id: 'vk_offline1',
      charged_usd: 0.01,
      delivered: true,
      latency_ms: 10,
      ledger_id: 1,
      loss_sats: 0,
      rail: 'l402',
      refund_reason: null,
      resolved_at: '2026-12-30T12:00:00Z',
      service_id: 'svc-1',
      tool_schema_hash: 'aa'.repeat(32),
      upstream: 'https://api.example.com/v1/test',
      upstream_payment_proof: 'bb'.repeat(32),
    }
    const leafHex = hashLeaf(canonicalJson(payload)).toString('hex')
    const sth = canonicalJson({ public_key_id: pubKeyId, tree_root: leafHex, tree_size: 1 })
    const sigB64 = sign(null, Buffer.from(sth, 'utf8'), privateKey).toString('base64')
    const receiptPath = join(home, 'receipt.json')
    writeFileSync(receiptPath, JSON.stringify({
      seq: 1,
      tree_size: 1,
      payload,
      leaf_hash: leafHex,
      tree_root: leafHex,
      proof: [],
      signature: sigB64,
      public_key_id: pubKeyId,
      public_key_pem: pubPem,
    }), 'utf8')

    let out = ''
    let err = ''
    const code = await runCli(['verify-receipt', '--file', receiptPath], {
      homeDir: home,
      env: {},
      stdout: { write: (s) => { out += s } },
      stderr: { write: (s) => { err += s } },
    })
    assert.equal(code, 0, err)
    assert.equal(JSON.parse(out).valid, true)
  })

  it('Issue #663: supports --service-id, array --params on quote/invoke (keeping route object-only), search --privacy-tier, and updated --help', async (t) => {
    const captured = []
    const baseUrl = await startLocalServer(t, (req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        captured.push({
          method: req.method,
          url: req.url,
          body: body ? JSON.parse(body) : null,
        })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, services: [], data: [] }))
      })
    })

    const run = async (args) => {
      let out = ''
      let err = ''
      const code = await runCli(args, {
        env: { INDEX402_API_KEY: FAKE_TOKEN },
        stdout: { write: (s) => { out += s } },
        stderr: { write: (s) => { err += s } },
      })
      return { code, out, err }
    }

    // 1. quote --service-id with top-level array --params
    const qRes = await run([
      'quote',
      '--service-id',
      '11111111-2222-4333-8444-555555555555',
      '--params',
      '[{"method":"eth_blockNumber"}]',
      '--base-url',
      baseUrl,
    ])
    assert.equal(qRes.code, 0, qRes.err)
    assert.equal(captured[0].url, '/v1/quote')
    assert.deepEqual(captured[0].body, {
      service_id: '11111111-2222-4333-8444-555555555555',
      params: [{ method: 'eth_blockNumber' }],
    })

    // 2. invoke --service-id with top-level array --params
    const invRes = await run([
      'invoke',
      '--service-id',
      '11111111-2222-4333-8444-555555555555',
      '--params',
      '[1,2,3]',
      '--base-url',
      baseUrl,
    ])
    assert.equal(invRes.code, 0, invRes.err)
    assert.equal(captured[1].url, '/v1/invoke')
    assert.deepEqual(captured[1].body, {
      service_id: '11111111-2222-4333-8444-555555555555',
      params: [1, 2, 3],
    })

    // 3. Mutual exclusivity on quote & invoke (both or neither -> non-zero)
    for (const cmd of ['quote', 'invoke']) {
      const both = await run([cmd, 'web-search', '--service-id', 'svc-1', '--base-url', baseUrl])
      assert.equal(both.code, 1, `${cmd} must reject both capability and --service-id`)
      const neither = await run([cmd, '--params', '{}', '--base-url', baseUrl])
      assert.equal(neither.code, 1, `${cmd} must reject missing target`)
    }

    // 4. route still rejects array --params
    const badRoute = await run(['route', 'web-search', '--params', '[1,2]', '--base-url', baseUrl])
    assert.equal(badRoute.code, 1)
    assert.match(badRoute.err, /JSON object/i)

    // 5. search --privacy-tier GREEN sends privacy_tier=green, invalid tier fails
    const searchOk = await run(['search', 'crypto', '--privacy-tier', 'GREEN', '--base-url', baseUrl])
    assert.equal(searchOk.code, 0, searchOk.err)
    const searchUrl = new URL(captured[2].url, 'http://localhost')
    assert.equal(searchUrl.pathname, '/v1/discover')
    assert.equal(searchUrl.searchParams.get('privacy_tier'), 'green')

    const searchBad = await run(['search', '--privacy-tier', 'purple', '--base-url', baseUrl])
    assert.equal(searchBad.code, 1)
    assert.match(searchBad.err, /--privacy-tier/)

    // 6. --help includes doc-parse, --service-id, --privacy-tier, and 402a_ top-up guidance
    const help = await run(['--help'])
    assert.equal(help.code, 0)
    assert.match(help.out, /doc-parse/)
    assert.match(help.out, /--service-id/)
    assert.match(help.out, /--privacy-tier/)
    assert.match(help.out, /402a_/)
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
