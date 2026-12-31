import http from 'node:http'
import https from 'node:https'
import { redactSecrets } from '../services/outcomes-sync.js'

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024 // 1 MiB
const DEFAULT_UPSTREAM_TIMEOUT_MS = 120_000
const DEFAULT_RATE_LIMIT_MAX = 120
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000
const MAX_RATE_BUCKETS = 10_000

const UNSAFE_PATH_RE = /\.\.|%2e|\\|%5c|%00|\0|\/\//i
const CONTROL_CHAR_RE = /[\r\n\u0000-\u001F\u007F]/

const ALLOWED_REQUEST_HEADERS = new Set([
  'authorization',
  'accept',
  'accept-language',
  'content-type',
  'content-length',
  'payment-signature',
  'x-payment',
  'payment-authorization',
  'mcp-session-id',
  'mcp-protocol-version',
  'mcp-method',
  'mcp-name',
  'last-event-id',
  'idempotency-key',
  'x-402-referer',
  'x-402-title',
  'user-agent',
  'x-request-id',
])

const ALLOWED_RESPONSE_HEADERS = new Set([
  'content-type',
  'content-length',
  'cache-control',
  'retry-after',
  'allow',
  'www-authenticate',
  'payment-required',
  'payment-response',
  'mcp-session-id',
  'mcp-protocol-version',
  'idempotency-replayed',
  'etag',
  'x-request-id',
  'x-content-type-options',
  'location',
])

function createBoundedIpLimiter({ maxRequests, windowMs, maxBuckets = MAX_RATE_BUCKETS }) {
  const buckets = new Map()
  return {
    check(key, nowMs = Date.now()) {
      let bucket = buckets.get(key)
      if (!bucket || nowMs >= bucket.resetAt) {
        if (!bucket && buckets.size >= maxBuckets) {
          for (const [k, b] of buckets) {
            if (nowMs >= b.resetAt) buckets.delete(k)
          }
          if (buckets.size >= maxBuckets) {
            const oldest = buckets.keys().next().value
            if (oldest !== undefined) buckets.delete(oldest)
          }
        }
        bucket = { count: 1, resetAt: nowMs + windowMs }
        buckets.set(key, bucket)
        return { allowed: true, retryAfterSec: 0 }
      }
      if (bucket.count >= maxRequests) {
        const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000))
        return { allowed: false, retryAfterSec }
      }
      bucket.count += 1
      return { allowed: true, retryAfterSec: 0 }
    },
    reset() {
      buckets.clear()
    },
  }
}

function parseRouterTarget(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (!parsed.hostname) return null
  return parsed
}

function validateProxyPath(originalUrl) {
  if (typeof originalUrl !== 'string' || originalUrl.length === 0) return null
  const qIdx = originalUrl.indexOf('?')
  const rawPath = qIdx === -1 ? originalUrl : originalUrl.slice(0, qIdx)
  const rawQuery = qIdx === -1 ? '' : originalUrl.slice(qIdx)

  if (UNSAFE_PATH_RE.test(rawPath) || CONTROL_CHAR_RE.test(originalUrl)) {
    return null
  }
  let decoded
  try {
    decoded = decodeURIComponent(rawPath)
  } catch {
    return null
  }
  if (UNSAFE_PATH_RE.test(decoded) || CONTROL_CHAR_RE.test(decoded)) {
    return null
  }

  const allowed =
    rawPath === '/v1' ||
    rawPath.startsWith('/v1/') ||
    rawPath === '/mcp' ||
    rawPath.startsWith('/mcp/')
  if (!allowed) return null

  return { rawPath, rawQuery }
}

function sendJsonError(res, status, error) {
  if (res.headersSent || res.writableEnded) return
  res.setHeader('Cache-Control', 'no-store')
  res.status(status).json({ ok: false, error })
}

/**
 * Streaming HTTP + SSE reverse proxy for /v1/* and /mcp -> ROUTER_INTERNAL_URL.
 * Mount WITHOUT express.json() ahead of it and strictly AFTER /v1/auth/device.
 */
export function createRouterProxy(options = {}) {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS
  const envSource = options.env || null
  const nowFn = options.nowMs || (() => Date.now())

  const rlMax = options.rateLimit?.maxRequests ?? DEFAULT_RATE_LIMIT_MAX
  const rlWindow = options.rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS
  const limiter = createBoundedIpLimiter({
    maxRequests: rlMax,
    windowMs: rlWindow,
    maxBuckets: options.rateLimit?.maxBuckets ?? MAX_RATE_BUCKETS,
  })

  const middleware = (req, res) => {
    const env = envSource || process.env
    const clientIp = String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 128)

    // 1. Bounded per-IP rate limit
    const rl = limiter.check(clientIp, nowFn())
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSec))
      sendJsonError(res, 429, 'Too many requests')
      return
    }

    // 2. Strict path traversal & allowed surface validation (/v1/* and /mcp/* only)
    const validatedPath = validateProxyPath(req.originalUrl)
    if (!validatedPath) {
      sendJsonError(res, 400, 'Invalid request path')
      return
    }

    // 3. Validate ROUTER_INTERNAL_URL
    const target = parseRouterTarget(env.ROUTER_INTERNAL_URL)
    if (!target) {
      sendJsonError(res, 503, 'Router proxy unavailable')
      return
    }

    // 4. Upfront Content-Length cap (1 MiB)
    const rawContentLength = req.headers['content-length']
    if (rawContentLength !== undefined) {
      const declared = Number(rawContentLength)
      if (!Number.isFinite(declared) || declared < 0 || declared > maxBodyBytes) {
        sendJsonError(res, 413, 'Request body too large')
        return
      }
    }

    const internalSecret =
      typeof env.ROUTER_INTERNAL_SECRET === 'string' ? env.ROUTER_INTERNAL_SECRET.trim() : ''

    // 5. Build allowlisted outbound headers (strips Cookie, hop-by-hop, client Host & spoofed secret)
    const outboundHeaders = {}
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase()
      if (!ALLOWED_REQUEST_HEADERS.has(lower)) continue
      if (v === undefined) continue
      outboundHeaders[lower] = v
    }
    outboundHeaders.host = target.host
    outboundHeaders['x-forwarded-for'] = clientIp
    outboundHeaders['x-forwarded-proto'] = req.protocol || 'http'
    if (internalSecret.length > 0) {
      outboundHeaders['x-402-internal-proxy-secret'] = internalSecret
    }

    const basePath = target.pathname.replace(/\/+$/, '')
    const upstreamPath = `${basePath}${validatedPath.rawPath}${validatedPath.rawQuery}`
    const transport = target.protocol === 'https:' ? https : http
    const defaultPort = target.protocol === 'https:' ? 443 : 80
    const port = target.port ? Number(target.port) : defaultPort

    let bodyTooLarge = false
    let timedOut = false
    let clientClosed = false

    const proxyReq = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port,
        method: req.method,
        path: upstreamPath,
        headers: outboundHeaders,
        timeout: timeoutMs,
      },
      (proxyRes) => {
        if (bodyTooLarge || clientClosed) {
          proxyRes.resume()
          return
        }

        const outHeaders = {}
        for (const [k, v] of Object.entries(proxyRes.headers)) {
          const lower = k.toLowerCase()
          if (!ALLOWED_RESPONSE_HEADERS.has(lower)) continue
          if (v === undefined) continue
          outHeaders[lower] = v
        }

        const contentType = String(proxyRes.headers['content-type'] || '').toLowerCase()
        const isSse = contentType.includes('text/event-stream')
        if (isSse) {
          proxyReq.setTimeout(0)
          if (!outHeaders['cache-control']) {
            outHeaders['cache-control'] = 'no-cache, no-transform'
          }
          outHeaders['x-accel-buffering'] = 'no'
        }

        res.writeHead(proxyRes.statusCode || 502, outHeaders)
        if (isSse && typeof res.flushHeaders === 'function') {
          res.flushHeaders()
        }

        proxyRes.on('error', (err) => {
          const safeMsg = redactSecrets(err, internalSecret)
          console.error(`[router-proxy] Upstream response stream error: ${safeMsg}`)
          if (!res.writableEnded) res.end()
        })

        proxyRes.pipe(res)
      }
    )

    proxyReq.on('timeout', () => {
      timedOut = true
      proxyReq.destroy(new Error('Upstream router request timed out'))
    })

    proxyReq.on('error', (err) => {
      if (bodyTooLarge || clientClosed) return
      const safeMsg = redactSecrets(err, internalSecret)
      console.error(`[router-proxy] ${req.method} ${validatedPath.rawPath} failed: ${safeMsg}`)
      sendJsonError(res, timedOut ? 504 : 502, timedOut ? 'Upstream router timeout' : 'Upstream router error')
    })

    // Abort upstream request immediately when client disconnects (important for SSE!)
    res.on('close', () => {
      if (!res.writableEnded) {
        clientClosed = true
        proxyReq.destroy()
      }
    })

    // Stream request body with strict 1 MiB cap and backpressure
    let receivedBytes = 0
    if (req.method === 'GET' || req.method === 'HEAD') {
      proxyReq.end()
      return
    }
    if (req.readableEnded) {
      proxyReq.end()
      return
    }

    req.on('data', (chunk) => {
      if (bodyTooLarge || clientClosed) return
      receivedBytes += chunk.length
      if (receivedBytes > maxBodyBytes) {
        bodyTooLarge = true
        req.pause()
        proxyReq.destroy()
        sendJsonError(res, 413, 'Request body too large')
        return
      }
      if (!proxyReq.write(chunk)) {
        req.pause()
        proxyReq.once('drain', () => {
          if (!bodyTooLarge && !clientClosed) req.resume()
        })
      }
    })

    req.on('end', () => {
      if (!bodyTooLarge && !clientClosed) {
        proxyReq.end()
      }
    })

    req.on('error', () => {
      clientClosed = true
      proxyReq.destroy()
    })
  }

  middleware.resetRateLimits = () => limiter.reset()
  return middleware
}
