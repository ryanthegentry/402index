import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import express from 'express'
import { startServer, stopServer } from './helpers/server.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROUTER_DIST_INDEX = join(__dirname, '..', 'router', 'dist', 'index.js')

function rawHttpRequest({ port, method = 'GET', path = '/', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      const hdrLines = [
        `${method} ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Connection: close',
      ]
      for (const [k, v] of Object.entries(headers)) {
        hdrLines.push(`${k}: ${v}`)
      }
      if (body && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
        hdrLines.push(`Content-Length: ${Buffer.byteLength(body, 'utf8')}`)
      }
      socket.write(`${hdrLines.join('\r\n')}\r\n\r\n${body}`)
    })
    const chunks = []
    socket.on('data', chunk => chunks.push(chunk))
    socket.on('error', reject)
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const idx = raw.indexOf('\r\n\r\n')
      const head = idx === -1 ? raw : raw.slice(0, idx)
      const bodyStr = idx === -1 ? '' : raw.slice(idx + 4)
      const lines = head.split('\r\n')
      const statusMatch = /^HTTP\/\d\.\d\s+(\d+)/.exec(lines[0] || '')
      const status = statusMatch ? Number(statusMatch[1]) : 0
      const respHeaders = {}
      for (const line of lines.slice(1)) {
        const sep = line.indexOf(':')
        if (sep === -1) continue
        respHeaders[line.slice(0, sep).trim().toLowerCase()] = line.slice(sep + 1).trim()
      }
      resolve({ status, headers: respHeaders, body: bodyStr })
    })
  })
}

describe('402index streaming reverse proxy for /v1/* and /mcp', () => {
  let API
  let apiPort
  let originalEnv
  let upstreamServer
  let upstreamUrl
  let upstreamSeen = []
  let sseAborted = false
  let sseFirstChunkSent = null
  let sseFirstChunkPromise = null

  before(async () => {
    originalEnv = { ...process.env }

    upstreamServer = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))

      if (req.url.startsWith('/mcp/sse-stream')) {
        sseAborted = false
        req.on('close', () => {
          if (!res.writableEnded) sseAborted = true
        })
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          'mcp-session-id': 'sess-sse-1',
        })
        res.write('event: ping\ndata: {"seq":1}\n\n')
        if (sseFirstChunkSent) sseFirstChunkSent()
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(timer)
            return
          }
          res.write('event: tick\ndata: {"seq":2}\n\n')
        }, 50)
        res.on('close', () => clearInterval(timer))
        return
      }

      if (req.url.startsWith('/v1/echo-redirect')) {
        res.writeHead(302, { location: 'https://evil.example/steal', 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, redirected: true }))
        return
      }

      req.on('end', () => {
        const bodyStr = Buffer.concat(chunks).toString('utf8')
        upstreamSeen.push({
          method: req.method,
          url: req.url,
          headers: { ...req.headers },
          body: bodyStr,
        })
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'payment-required': 'x402-challenge-val',
          'mcp-session-id': 'sess-123',
          'mcp-protocol-version': '2025-11-25',
          'idempotency-replayed': 'false',
          allow: 'POST, GET, DELETE',
          'set-cookie': 'evil=should-be-stripped',
        })
        res.end(JSON.stringify({
          ok: true,
          echoed_path: req.url,
          echoed_method: req.method,
          echoed_headers: req.headers,
          echoed_body: bodyStr,
        }))
      })
    })

    await new Promise(resolve => {
      upstreamServer.listen(0, '127.0.0.1', () => {
        upstreamUrl = `http://127.0.0.1:${upstreamServer.address().port}`
        resolve()
      })
    })

    API = await startServer()
    apiPort = Number(new URL(API).port)
  })

  after(async () => {
    process.env = originalEnv
    await stopServer()
    await new Promise(r => upstreamServer.close(r))
  })

  beforeEach(() => {
    upstreamSeen = []
    sseAborted = false
    sseFirstChunkPromise = new Promise(r => { sseFirstChunkSent = r })
    process.env.ROUTER_INTERNAL_URL = upstreamUrl
    process.env.ROUTER_INTERNAL_SECRET = 'test-internal-mesh-secret-value'
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('returns 503 JSON with Cache-Control: no-store when ROUTER_INTERNAL_URL is unset or invalid', async () => {
    delete process.env.ROUTER_INTERNAL_URL
    const r1 = await fetch(`${API}/v1/discover`)
    assert.equal(r1.status, 503)
    assert.equal(r1.headers.get('cache-control'), 'no-store')
    assert.match(r1.headers.get('content-type') || '', /application\/json/)
    const b1 = await r1.json()
    assert.equal(b1.ok, false)

    process.env.ROUTER_INTERNAL_URL = 'ftp://router.railway.internal:4402'
    const r2 = await fetch(`${API}/mcp`, { method: 'POST', body: '{}' })
    assert.equal(r2.status, 503)
    assert.equal(r2.headers.get('cache-control'), 'no-store')
    const b2 = await r2.json()
    assert.equal(b2.ok, false)
  })

  it('keeps /v1/auth/device/start routed to deviceAuthRouter instead of reverse proxy', async () => {
    delete process.env.ROUTER_INTERNAL_URL
    const res = await fetch(`${API}/v1/auth/device/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    // deviceAuthRouter handles this (returns 503 from console router unavailable, NOT upstreamSeen)
    assert.equal(upstreamSeen.length, 0)
    const body = await res.json()
    assert.ok(body && typeof body === 'object')
  })

  it('rejects path traversal and double-slash paths with 400 JSON and Cache-Control: no-store', async () => {
    const badPaths = [
      '/v1/../internal/outcomes',
      '/v1/%2e%2e/internal/outcomes',
      '/v1/%2E%2E/internal/outcomes',
      '/v1/foo%5cbar',
      '/v1/foo%00bar',
      '/v1//evil.example',
      '/mcp/../internal/outcomes',
      '/mcp/%2e%2e/internal/outcomes',
    ]

    for (const badPath of badPaths) {
      const res = await rawHttpRequest({ port: apiPort, method: 'GET', path: badPath })
      assert.equal(res.status, 400, `Expected 400 for ${badPath}, got ${res.status}: ${res.body}`)
      assert.equal(res.headers['cache-control'], 'no-store', `Expected no-store for ${badPath}`)
      assert.match(res.headers['content-type'] || '', /application\/json/)
      const parsed = JSON.parse(res.body)
      assert.equal(parsed.ok, false)
    }
    assert.equal(upstreamSeen.length, 0, 'Traversal paths must never reach upstream')
  })

  it('strips Cookie & spoofed proxy secret, overwrites X-Forwarded-For, injects real secret, and forwards allowlisted headers', async () => {
    const res = await fetch(`${API}/v1/invoke?foo=bar`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer vk_abc.macaroonpayload',
        'content-type': 'application/json',
        cookie: 'c402_session=should-not-forward',
        'x-402-internal-proxy-secret': 'spoofed-client-secret',
        'x-forwarded-for': '198.51.100.77',
        'payment-signature': 'sig-abc-123',
        'mcp-session-id': 'client-sess-9',
        'mcp-protocol-version': '2025-11-25',
        'last-event-id': '42',
        'idempotency-key': 'idem-key-1',
        'x-402-referer': 'https://myapp.example/tool',
        'x-402-title': 'My Agent App',
      },
      body: JSON.stringify({ capability: 'mempool-fees' }),
    })

    assert.equal(res.status, 200)
    assert.equal(res.headers.get('payment-required'), 'x402-challenge-val')
    assert.equal(res.headers.get('mcp-session-id'), 'sess-123')
    assert.equal(res.headers.get('mcp-protocol-version'), '2025-11-25')
    assert.equal(res.headers.get('set-cookie'), null, 'Set-Cookie from upstream must be stripped')

    assert.equal(upstreamSeen.length, 1)
    const seen = upstreamSeen[0]
    assert.equal(seen.url, '/v1/invoke?foo=bar')
    assert.equal(seen.headers.cookie, undefined)
    assert.equal(seen.headers['x-402-internal-proxy-secret'], 'test-internal-mesh-secret-value')
    assert.notEqual(seen.headers['x-forwarded-for'], '198.51.100.77')
    assert.match(seen.headers['x-forwarded-for'] || '', /127\.0\.0\.1|::1/)
    assert.equal(seen.headers['payment-signature'], 'sig-abc-123')
    assert.equal(seen.headers['mcp-session-id'], 'client-sess-9')
    assert.equal(seen.headers['mcp-protocol-version'], '2025-11-25')
    assert.equal(seen.headers['last-event-id'], '42')
    assert.equal(seen.headers['idempotency-key'], 'idem-key-1')
    assert.equal(seen.headers['x-402-referer'], 'https://myapp.example/tool')
    assert.equal(seen.headers['x-402-title'], 'My Agent App')
  })

  it('does not follow upstream redirects', async () => {
    const res = await fetch(`${API}/v1/echo-redirect`, { redirect: 'manual' })
    assert.equal(res.status, 302)
  })

  it('streams SSE responses unbuffered and aborts upstream when client disconnects', async () => {
    const controller = new AbortController()
    const res = await fetch(`${API}/mcp/sse-stream`, {
      headers: { accept: 'text/event-stream' },
      signal: controller.signal,
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/)
    assert.equal(res.headers.get('mcp-session-id'), 'sess-sse-1')

    const reader = res.body.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)
    const text = new TextDecoder().decode(first.value)
    assert.ok(text.includes('event: ping'), `Expected streamed SSE chunk, got: ${text}`)

    // Disconnect client and confirm upstream sees close/abort
    await sseFirstChunkPromise
    controller.abort()
    await reader.cancel().catch(() => {})

    await new Promise(r => setTimeout(r, 120))
    assert.equal(sseAborted, true, 'Upstream SSE request must abort on client disconnect')
  })

  it('rejects request bodies exceeding 1 MiB with 413 JSON and Cache-Control: no-store', async () => {
    const bigBody = 'x'.repeat(1024 * 1024 + 64)
    const res = await fetch(`${API}/v1/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: bigBody,
    })
    assert.equal(res.status, 413)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.match(res.headers.get('content-type') || '', /application\/json/)
    const body = await res.json()
    assert.equal(body.ok, false)
    assert.equal(upstreamSeen.length, 0)
  })

  it('enforces per-IP rate limiting returning 429 JSON with Retry-After and Cache-Control: no-store', async () => {
    const { createRouterProxy } = await import('../src/routes/router-proxy.js')
    const isolatedApp = express()
    isolatedApp.use('/v1', createRouterProxy({ rateLimit: { maxRequests: 2, windowMs: 60_000 } }))

    const srv = await new Promise(resolve => {
      const s = isolatedApp.listen(0, '127.0.0.1', () => resolve(s))
    })
    const base = `http://127.0.0.1:${srv.address().port}`
    try {
      const r1 = await fetch(`${base}/v1/discover`)
      assert.equal(r1.status, 200)
      const r2 = await fetch(`${base}/v1/discover`)
      assert.equal(r2.status, 200)
      const r3 = await fetch(`${base}/v1/discover`)
      assert.equal(r3.status, 429)
      assert.equal(r3.headers.get('cache-control'), 'no-store')
      assert.ok(Number(r3.headers.get('retry-after')) >= 1)
      const b3 = await r3.json()
      assert.equal(b3.ok, false)
    } finally {
      await new Promise(r => srv.close(r))
    }
  })

  it('returns JSON with Cache-Control: no-store and redacts ROUTER_INTERNAL_SECRET on /v1 and /mcp errors', async () => {
    const secret = 'test-super-secret-mesh-token-999'
    process.env.ROUTER_INTERNAL_SECRET = secret
    // Point to closed port to trigger upstream connection error
    const deadSrv = http.createServer()
    await new Promise(r => deadSrv.listen(0, '127.0.0.1', r))
    const deadPort = deadSrv.address().port
    await new Promise(r => deadSrv.close(r))

    process.env.ROUTER_INTERNAL_URL = `http://proxyuser:${secret}@127.0.0.1:${deadPort}`
    const logged = []
    const origErr = console.error
    console.error = (...args) => logged.push(args.join(' '))
    try {
      const res = await fetch(`${API}/v1/discover`)
      assert.equal(res.status, 502)
      assert.equal(res.headers.get('cache-control'), 'no-store')
      assert.match(res.headers.get('content-type') || '', /application\/json/)
      const text = await res.text()
      assert.equal(text.includes(secret), false, 'Response must not leak ROUTER_INTERNAL_SECRET')
      assert.equal(logged.join('\n').includes(secret), false, 'Logs must not leak ROUTER_INTERNAL_SECRET')
    } finally {
      console.error = origErr
    }

    // Error handler JSON format on /v1 and /mcp paths
    const { errorHandler } = await import('../src/middleware/error-handler.js')
    const errApp = express()
    errApp.get('/v1/boom', () => { throw new Error(`boom with ${secret}`) })
    errApp.get('/mcp/boom', () => { throw new Error(`mcp boom with ${secret}`) })
    errApp.use(errorHandler)
    const errSrv = await new Promise(resolve => {
      const s = errApp.listen(0, '127.0.0.1', () => resolve(s))
    })
    const errBase = `http://127.0.0.1:${errSrv.address().port}`
    try {
      for (const p of ['/v1/boom', '/mcp/boom']) {
        const r = await fetch(`${errBase}${p}`)
        assert.equal(r.status, 500)
        assert.equal(r.headers.get('cache-control'), 'no-store')
        assert.match(r.headers.get('content-type') || '', /application\/json/)
        const txt = await r.text()
        assert.equal(txt.includes(secret), false)
        assert.equal(txt.includes('<html'), false)
      }
    } finally {
      await new Promise(r => errSrv.close(r))
    }
  })

  it('bridges authenticated mesh proxy hop to real createRouterApp with ROUTER_ALLOWED_HOSTS while direct Host: router.railway.internal stays 403', async (t) => {
    if (!existsSync(ROUTER_DIST_INDEX)) {
      t.skip('router/dist not built in this CI job (covered unconditionally in router/test/ws5-rest-v1.test.js)')
      return
    }
    const { createRouterApp } = await import(pathToFileURL(ROUTER_DIST_INDEX).href)
    const { loadConfig } = await import(pathToFileURL(join(__dirname, '..', 'router', 'dist', 'config.js')).href)
    const { issueVerificationKey } = await import(pathToFileURL(join(__dirname, '..', 'router', 'dist', 'auth.js')).href)
    const dataDir = mkdtempSync(join(tmpdir(), 'proxy-real-router-'))
    const meshSecret = 'test-real-mesh-secret-xyz'

    const cfg = loadConfig({
      ROUTER_STATE_KEY: 'ab'.repeat(32),
      ROUTER_DATA_DIR: dataDir,
      ROUTER_AUTH_MODE: 'required',
      ROUTER_ALLOWED_HOSTS: 'router.402index.io',
      ROUTER_INTERNAL_SECRET: meshSecret,
      ROUTER_RECEIPTS_ENABLED: 'true',
      SETTLEMENT_ADAPTER: 'mock',
    })
    const router = createRouterApp(cfg)
    const routerSrv = await new Promise(resolve => {
      const s = router.app.listen(0, '127.0.0.1', () => resolve(s))
    })
    const routerPort = routerSrv.address().port

    try {
      // Seed account + vk token
      const accountId = 'acct_' + '11'.repeat(16)
      const now = Date.now()
      router.routerDb.prepare(
        'INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)'
      ).run(accountId, now, now)
      const { token } = issueVerificationKey(router.routerDb, accountId, { encryptionKeyHex: cfg.stateKeyHex })

      // 1. Direct unauthenticated Host: router.railway.internal on /mcp -> still 403
      const directMcp = await rawHttpRequest({
        port: routerPort,
        method: 'POST',
        path: '/mcp',
        headers: {
          Host: `router.railway.internal:${routerPort}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      })
      assert.equal(directMcp.status, 403)

      // 2. Proxied through 402index with ROUTER_INTERNAL_SECRET -> succeeds (200)
      process.env.ROUTER_INTERNAL_URL = `http://127.0.0.1:${routerPort}`
      process.env.ROUTER_INTERNAL_SECRET = meshSecret
      const proxied = await fetch(`${API}/v1/account/balance`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      assert.equal(proxied.status, 200)
      const bal = await proxied.json()
      assert.equal(bal.ok, true)
      assert.equal(bal.account_id, accountId)
    } finally {
      await new Promise(r => routerSrv.close(r))
      await router.shutdown()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('returns immediate JSON 404/405 on unmatched /v1/auth/device/* requests without hanging in routerProxy', async () => {
    const unknownPost = await fetch(`${API}/v1/auth/device/unknown`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
      signal: AbortSignal.timeout(2000),
    })
    assert.equal(unknownPost.status, 404)
    assert.equal(unknownPost.headers.get('cache-control'), 'no-store')
    const unknownBody = await unknownPost.json()
    assert.equal(unknownBody.error, 'not_found')

    const rootPost = await fetch(`${API}/v1/auth/device`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(2000),
    })
    assert.equal(rootPost.status, 404)

    const wrongMethod = await fetch(`${API}/v1/auth/device/start`, {
      method: 'GET',
      signal: AbortSignal.timeout(2000),
    })
    assert.equal(wrongMethod.status, 405)
    assert.equal(wrongMethod.headers.get('allow'), 'POST, OPTIONS')
    const wrongMethodBody = await wrongMethod.json()
    assert.equal(wrongMethodBody.error, 'method_not_allowed')
  })

  it('forwards MCP 2026-07-28 mcp-method, mcp-name request headers and allow response header', async () => {
    const res = await fetch(`${API}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-method': 'tools/call',
        'mcp-name': 'discover',
        'mcp-protocol-version': '2026-07-28',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'discover', arguments: {} } }),
    })

    assert.equal(res.status, 200)
    assert.equal(res.headers.get('allow'), 'POST, GET, DELETE')
    assert.equal(upstreamSeen.length, 1)
    assert.equal(upstreamSeen[0].headers['mcp-method'], 'tools/call')
    assert.equal(upstreamSeen[0].headers['mcp-name'], 'discover')
  })

  it('forwards end-to-end MCP 2026-07-28 tools/list and tools/call through createRouterProxy to real createRouterApp', async (t) => {
    if (!existsSync(ROUTER_DIST_INDEX)) {
      t.skip('router/dist not built in this CI job (covered unconditionally in router/test/ws5-mcp-meta.test.js)')
      return
    }
    const { createRouterApp } = await import(pathToFileURL(ROUTER_DIST_INDEX).href)
    const { loadConfig } = await import(pathToFileURL(join(__dirname, '..', 'router', 'dist', 'config.js')).href)
    const { issueVerificationKey } = await import(pathToFileURL(join(__dirname, '..', 'router', 'dist', 'auth.js')).href)
    const dataDir = mkdtempSync(join(tmpdir(), 'proxy-real-mcp-2026-'))
    const meshSecret = 'test-real-mcp-2026-mesh-secret'

    const cfg = loadConfig({
      ROUTER_STATE_KEY: 'cd'.repeat(32),
      ROUTER_DATA_DIR: dataDir,
      ROUTER_AUTH_MODE: 'required',
      ROUTER_ALLOWED_HOSTS: 'router.402index.io',
      ROUTER_INTERNAL_SECRET: meshSecret,
      ROUTER_RECEIPTS_ENABLED: 'true',
      SETTLEMENT_ADAPTER: 'mock',
    })
    const router = createRouterApp(cfg)
    const routerSrv = await new Promise(resolve => {
      const s = router.app.listen(0, '127.0.0.1', () => resolve(s))
    })
    const routerPort = routerSrv.address().port

    try {
      const accountId = 'acct_' + '22'.repeat(16)
      const now = Date.now()
      router.routerDb.prepare(
        'INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)'
      ).run(accountId, now, now)
      const { token } = issueVerificationKey(router.routerDb, accountId, { encryptionKeyHex: cfg.stateKeyHex })

      process.env.ROUTER_INTERNAL_URL = `http://127.0.0.1:${routerPort}`
      process.env.ROUTER_INTERNAL_SECRET = meshSecret

      const listRes = await fetch(`${API}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-method': 'tools/list',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
              'io.modelcontextprotocol/clientInfo': { name: 'proxy-e2e-client', version: '1.0.0' },
            },
          },
        }),
      })
      assert.equal(listRes.status, 200, `Expected 200 for 2026-07-28 tools/list via proxy, got ${listRes.status}`)
      assert.equal(listRes.headers.get('cache-control'), 'no-store')
      const listBody = await listRes.json()
      const toolNames = (listBody.result?.tools || []).map(x => x.name).sort()
      assert.deepEqual(toolNames, ['account_status', 'describe_and_quote', 'discover', 'invoke'])

      const callRes = await fetch(`${API}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-method': 'tools/call',
          'mcp-name': 'account_status',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'account_status',
            arguments: {},
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
              'io.modelcontextprotocol/clientInfo': { name: 'proxy-e2e-client', version: '1.0.0' },
            },
          },
        }),
      })
      assert.equal(callRes.status, 200, `Expected 200 for 2026-07-28 tools/call via proxy, got ${callRes.status}`)
      const callBody = await callRes.json()
      assert.ok(!callBody.result?.isError, JSON.stringify(callBody).slice(0, 300))
      assert.equal(callBody.result?.structuredContent?.account_id, accountId)
    } finally {
      await new Promise(r => routerSrv.close(r))
      await router.shutdown()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('applies separate bounded Bearer rate limit, does NOT exempt/forward X-API-Key, and validates ROUTER_PROXY_AUTH_RATE_LIMIT_MAX (#557)', async () => {
    const { createRouterProxy, resolveRouterProxyAuthRateLimitMax } = await import('../src/routes/router-proxy.js')

    // Validation unit checks: default 1200, clamp [1, 100000], reject 0 / negative / NaN / floats
    assert.equal(resolveRouterProxyAuthRateLimitMax({}), 1_200)
    assert.equal(resolveRouterProxyAuthRateLimitMax({ ROUTER_PROXY_AUTH_RATE_LIMIT_MAX: '0' }), 1_200)
    assert.equal(resolveRouterProxyAuthRateLimitMax({ ROUTER_PROXY_AUTH_RATE_LIMIT_MAX: '-1' }), 1_200)
    assert.equal(resolveRouterProxyAuthRateLimitMax({ ROUTER_PROXY_AUTH_RATE_LIMIT_MAX: 'abc' }), 1_200)
    assert.equal(resolveRouterProxyAuthRateLimitMax({ ROUTER_PROXY_AUTH_RATE_LIMIT_MAX: '12.5' }), 1_200)
    assert.equal(resolveRouterProxyAuthRateLimitMax({ ROUTER_PROXY_AUTH_RATE_LIMIT_MAX: '250000' }), 100_000)
    assert.equal(resolveRouterProxyAuthRateLimitMax({ ROUTER_PROXY_AUTH_RATE_LIMIT_MAX: '450' }), 450)

    const env = {
      ROUTER_INTERNAL_URL: upstreamUrl,
      ROUTER_INTERNAL_SECRET: 'test-internal-mesh-secret-value',
      ROUTER_PROXY_AUTH_RATE_LIMIT_MAX: '4',
    }
    const proxy = createRouterProxy({
      env,
      rateLimit: { maxRequests: 2, windowMs: 60_000 },
    })
    const isolatedApp = express()
    isolatedApp.use('/v1', proxy)
    const srv = await new Promise(resolve => {
      const s = isolatedApp.listen(0, '127.0.0.1', () => resolve(s))
    })
    const base = `http://127.0.0.1:${srv.address().port}`
    try {
      // Unauthenticated requests cap at 2; X-API-Key is NOT exempted and NOT forwarded
      const u1 = await fetch(`${base}/v1/discover`, { headers: { 'x-api-key': 'secret-api-key-val' } })
      assert.equal(u1.status, 200)
      assert.equal(upstreamSeen[upstreamSeen.length - 1].headers['x-api-key'], undefined, 'X-API-Key must not be forwarded')
      const u2 = await fetch(`${base}/v1/discover`, { headers: { 'x-api-key': 'secret-api-key-val' } })
      assert.equal(u2.status, 200)
      const u3 = await fetch(`${base}/v1/discover`, { headers: { 'x-api-key': 'secret-api-key-val' } })
      assert.equal(u3.status, 429, 'X-API-Key must not bypass unauthenticated IP limit')

      // Bearer requests use separate bounded ceiling (4), unaffected by exhausted unauth bucket
      for (let i = 0; i < 4; i++) {
        const b = await fetch(`${base}/v1/discover`, { headers: { authorization: 'Bearer test-vk-token-123' } })
        assert.equal(b.status, 200, `Bearer request ${i + 1} should succeed`)
      }
      const b5 = await fetch(`${base}/v1/discover`, { headers: { authorization: 'Bearer test-vk-token-123' } })
      assert.equal(b5.status, 429, 'Bearer traffic must be capped at bounded auth ceiling')

      // resetRateLimits clears both limiters
      proxy.resetRateLimits()
      const afterResetUnauth = await fetch(`${base}/v1/discover`)
      assert.equal(afterResetUnauth.status, 200)
      const afterResetAuth = await fetch(`${base}/v1/discover`, { headers: { authorization: 'Bearer test-vk-token-123' } })
      assert.equal(afterResetAuth.status, 200)

      // Invalid ROUTER_PROXY_AUTH_RATE_LIMIT_MAX ('0', '-1', 'abc') falls back to 1200 (never locks out or fails open)
      for (const bad of ['0', '-1', 'abc']) {
        env.ROUTER_PROXY_AUTH_RATE_LIMIT_MAX = bad
        proxy.resetRateLimits()
        const ok = await fetch(`${base}/v1/discover`, { headers: { authorization: 'Bearer test-vk-token-123' } })
        assert.equal(ok.status, 200, `Invalid auth limit "${bad}" must fall back to 1200`)
      }
    } finally {
      await new Promise(r => srv.close(r))
    }
  })

  it('forwards safe non-credential CORS headers, strips access-control-allow-credentials, and sets Cross-Origin-Resource-Policy: cross-origin (#557)', async () => {
    const corsUpstream = http.createServer((req, res) => {
      upstreamSeen.push({ method: req.method, url: req.url, headers: { ...req.headers } })
      res.writeHead(200, {
        'content-type': 'application/json',
        'access-control-allow-origin': 'https://agent.example.com',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'Authorization, Content-Type',
        'access-control-expose-headers': 'Payment-Required, X-Request-Id',
        'access-control-max-age': '600',
        'access-control-allow-credentials': 'true',
        'x-402-internal-proxy-secret': 'leaked-upstream-secret',
        vary: 'Origin',
      })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise(resolve => corsUpstream.listen(0, '127.0.0.1', resolve))
    const corsUrl = `http://127.0.0.1:${corsUpstream.address().port}`

    try {
      process.env.ROUTER_INTERNAL_URL = corsUrl

      // Proxied response through real app (with helmet enabled)
      const res = await fetch(`${API}/v1/discover`, {
        method: 'OPTIONS',
        headers: {
          origin: 'https://agent.example.com',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization, content-type',
        },
      })
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin', 'must override helmet same-origin CORP')
      assert.equal(res.headers.get('access-control-allow-origin'), 'https://agent.example.com')
      assert.equal(res.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS')
      assert.equal(res.headers.get('access-control-allow-headers'), 'Authorization, Content-Type')
      assert.equal(res.headers.get('access-control-expose-headers'), 'Payment-Required, X-Request-Id')
      assert.equal(res.headers.get('access-control-max-age'), '600')
      assert.equal(res.headers.get('vary'), 'Origin')
      assert.equal(res.headers.get('access-control-allow-credentials'), null, 'must strip access-control-allow-credentials')
      assert.equal(res.headers.get('x-402-internal-proxy-secret'), null, 'must strip internal proxy secret from responses')

      const seen = upstreamSeen[upstreamSeen.length - 1]
      assert.equal(seen.headers.origin, 'https://agent.example.com')
      assert.equal(seen.headers['access-control-request-method'], 'POST')
      assert.equal(seen.headers['access-control-request-headers'], 'authorization, content-type')

      // Proxy error JSON response (503 when ROUTER_INTERNAL_URL unset) also carries CORP: cross-origin
      delete process.env.ROUTER_INTERNAL_URL
      const errRes = await fetch(`${API}/mcp`, { method: 'POST', body: '{}' })
      assert.equal(errRes.status, 503)
      assert.equal(errRes.headers.get('cross-origin-resource-policy'), 'cross-origin')
    } finally {
      await new Promise(r => corsUpstream.close(r))
    }
  })

  it('defaults ROUTER_PROXY_TIMEOUT_MS to 330_000, validates/clamps [1_000, 600_000], and falls back on 0/-5/abc (#557)', async () => {
    const { resolveRouterProxyTimeoutMs, createRouterProxy } = await import('../src/routes/router-proxy.js')

    assert.equal(resolveRouterProxyTimeoutMs({}), 330_000)
    assert.equal(resolveRouterProxyTimeoutMs({ ROUTER_PROXY_TIMEOUT_MS: '0' }), 330_000)
    assert.equal(resolveRouterProxyTimeoutMs({ ROUTER_PROXY_TIMEOUT_MS: '-5' }), 330_000)
    assert.equal(resolveRouterProxyTimeoutMs({ ROUTER_PROXY_TIMEOUT_MS: 'abc' }), 330_000)
    assert.equal(resolveRouterProxyTimeoutMs({ ROUTER_PROXY_TIMEOUT_MS: '1500.5' }), 330_000)
    assert.equal(resolveRouterProxyTimeoutMs({ ROUTER_PROXY_TIMEOUT_MS: '500' }), 1_000)
    assert.equal(resolveRouterProxyTimeoutMs({ ROUTER_PROXY_TIMEOUT_MS: '999999' }), 600_000)
    assert.equal(resolveRouterProxyTimeoutMs({ ROUTER_PROXY_TIMEOUT_MS: '45000' }), 45_000)

    // Verify env-driven timeout actually triggers 504 on slow upstream when ROUTER_PROXY_TIMEOUT_MS=1000
    const slowServer = http.createServer((_req, res) => {
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200)
          res.end('too late')
        }
      }, 3000)
      t.unref()
      res.on('close', () => clearTimeout(t))
    })
    await new Promise(resolve => slowServer.listen(0, '127.0.0.1', resolve))
    const slowUrl = `http://127.0.0.1:${slowServer.address().port}`
    const proxyApp = express()
    proxyApp.use('/v1', createRouterProxy({
      env: { ROUTER_INTERNAL_URL: slowUrl, ROUTER_PROXY_TIMEOUT_MS: '1000' },
    }))
    const srv = await new Promise(resolve => {
      const s = proxyApp.listen(0, '127.0.0.1', () => resolve(s))
    })
    try {
      const res = await fetch(`http://127.0.0.1:${srv.address().port}/v1/slow`)
      assert.equal(res.status, 504)
      assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin')
      const body = await res.json()
      assert.equal(body.ok, false)
    } finally {
      await new Promise(r => srv.close(r))
      await new Promise(r => slowServer.close(r))
    }
  })

  it('proxies POST /webhooks/zaprite/:token raw body with x-zaprite-signature, rejects non-POST (405) & >64kb (413), never promotes to authLimiter, and redacts tokens across logs/diag/error-handler (#614)', async () => {
    const { createRouterProxy } = await import('../src/routes/router-proxy.js')
    const { httpLabel } = await import('../src/util/diag.js')
    const { errorHandler } = await import('../src/middleware/error-handler.js')
    const { redactSecrets } = await import('../src/services/outcomes-sync.js')

    const secretTok = 'zaprite_webhook_secret_token_9876543210'

    // 1. POST /webhooks/zaprite/:token streams raw body + x-zaprite-signature + x-signature untouched
    const rawPayload = '{"eventType":"order.change","orderId":"ord_1","orgId":"org_1"}'
    const res = await fetch(`${API}/webhooks/zaprite/${secretTok}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-zaprite-signature': 'sha256=' + 'ab'.repeat(32),
        'x-signature': 'cd'.repeat(32),
      },
      body: rawPayload,
    })
    assert.equal(res.status, 200)
    assert.equal(upstreamSeen.length, 1)
    assert.equal(upstreamSeen[0].url, `/webhooks/zaprite/${secretTok}`)
    assert.equal(upstreamSeen[0].body, rawPayload)
    assert.equal(upstreamSeen[0].headers['x-zaprite-signature'], 'sha256=' + 'ab'.repeat(32))
    assert.equal(upstreamSeen[0].headers['x-signature'], 'cd'.repeat(32))

    // 2. Non-POST on /webhooks/zaprite/:token returns 405 JSON with Allow: POST
    const getRes = await fetch(`${API}/webhooks/zaprite/${secretTok}`, { method: 'GET' })
    assert.equal(getRes.status, 405)
    assert.equal(getRes.headers.get('allow'), 'POST')
    assert.equal(getRes.headers.get('cache-control'), 'no-store')

    // 3. >64kb body rejected with 413
    const oversized = 'x'.repeat(65 * 1024)
    const bigRes = await fetch(`${API}/webhooks/zaprite/${secretTok}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: oversized,
    })
    assert.equal(bigRes.status, 413)

    // 4. Authorization: Bearer never promotes /webhooks/zaprite/* to authLimiter
    const isoEnv = {
      ROUTER_INTERNAL_URL: upstreamUrl,
      ROUTER_INTERNAL_SECRET: 'test-internal-mesh-secret-value',
      ROUTER_PROXY_AUTH_RATE_LIMIT_MAX: '50',
    }
    const isoProxy = createRouterProxy({
      env: isoEnv,
      rateLimit: { maxRequests: 2, windowMs: 60_000 },
    })
    const isoApp = express()
    isoApp.use('/webhooks/zaprite', isoProxy)
    const isoSrv = await new Promise(resolve => {
      const s = isoApp.listen(0, '127.0.0.1', () => resolve(s))
    })
    const isoBase = `http://127.0.0.1:${isoSrv.address().port}`
    try {
      for (let i = 0; i < 2; i++) {
        const ok = await fetch(`${isoBase}/webhooks/zaprite/${secretTok}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer forged-token' },
          body: '{}',
        })
        assert.equal(ok.status, 200)
      }
      const blocked = await fetch(`${isoBase}/webhooks/zaprite/${secretTok}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer forged-token' },
        body: '{}',
      })
      assert.equal(blocked.status, 429, 'Authorization: Bearer must NOT promote /webhooks/zaprite/* to authLimiter')
    } finally {
      await new Promise(r => isoSrv.close(r))
    }

    // 5. Redaction in outcomes-sync.js, diag.js (httpLabel), and error-handler.js (5xx log + JSON response)
    const redactedText = redactSecrets(`POST /webhooks/zaprite/${secretTok} https://pay.zaprite.com/order/1#access=myAccessSecret99`)
    assert.ok(!redactedText.includes(secretTok), 'redactSecrets must redact webhook token')
    assert.ok(!redactedText.includes('myAccessSecret99'), 'redactSecrets must redact #access=')
    assert.match(redactedText, /\/webhooks\/zaprite\/\[REDACTED\]/)
    assert.match(redactedText, /#access=\[REDACTED\]/)

    const label = httpLabel({ method: 'POST', originalUrl: `/webhooks/zaprite/${secretTok}?foo=1` })
    assert.ok(!label.includes(secretTok), `httpLabel leaked webhook token: ${label}`)
    assert.match(label, /\/webhooks\/zaprite\/\[REDACTED\]/)

    const capturedErrors = []
    const origErr = console.error
    console.error = (...args) => capturedErrors.push(args.join(' '))
    try {
      let sentStatus = null
      let sentJson = null
      const headersOut = {}
      const fakeRes = {
        set(k, v) { headersOut[k.toLowerCase()] = v },
        status(code) { sentStatus = code; return this },
        json(obj) { sentJson = obj; return this },
        send() { throw new Error('must return JSON, not HTML, for /webhooks/zaprite/*') },
      }
      errorHandler(
        new Error(`boom on /webhooks/zaprite/${secretTok}`),
        { method: 'POST', originalUrl: `/webhooks/zaprite/${secretTok}` },
        fakeRes,
        () => {}
      )
      assert.equal(sentStatus, 500)
      assert.equal(headersOut['cache-control'], 'no-store')
      assert.ok(sentJson && typeof sentJson === 'object')
      assert.ok(!capturedErrors.join('\n').includes(secretTok), 'errorHandler 5xx log must redact webhook token')
    } finally {
      console.error = origErr
    }
  })
})
