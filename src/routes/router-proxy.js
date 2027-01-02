import http from 'node:http'
import https from 'node:https'
import { redactSecrets } from '../services/outcomes-sync.js'

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024 // 1 MiB
const ZAPRITE_WEBHOOK_MAX_BODY_BYTES = 64 * 1024 // 64 KiB
const ZAPRITE_WEBHOOK_PATH_RE = /^\/webhooks\/zaprite\/[A-Za-z0-9_-]{16,128}$/
const DEFAULT_UPSTREAM_TIMEOUT_MS = 330_000
const DEFAULT_RECEIPT_KEYS_TIMEOUT_MS = 10_000
const RECEIPT_KEYS_PATH = '/.well-known/402index-receipt-keys.json'
const RECEIPT_KEYS_RESPONSE_HEADERS = new Set([
  'content-type',
  'content-length',
  'cache-control',
  'retry-after',
  'allow',
  'etag',
  'x-request-id',
  'access-control-allow-methods',
])
const MIN_UPSTREAM_TIMEOUT_MS = 1_000
const MAX_UPSTREAM_TIMEOUT_MS = 600_000
const DEFAULT_RATE_LIMIT_MAX = 120
const DEFAULT_AUTH_RATE_LIMIT_MAX = 1_200
const MIN_AUTH_RATE_LIMIT_MAX = 1
const MAX_AUTH_RATE_LIMIT_MAX = 100_000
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
  'origin',
  'access-control-request-method',
  'access-control-request-headers',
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
  'x-zaprite-signature',
  'x-signature',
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
  'access-control-allow-origin',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-expose-headers',
  'access-control-max-age',
  'vary',
])

function parseBoundedPositiveInt(raw, { min, max, fallback }) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return fallback
  if (typeof raw === 'string' && raw.trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) return fallback
  return Math.min(max, Math.max(min, n))
}

export function resolveRouterProxyTimeoutMs(env = process.env) {
  return parseBoundedPositiveInt(env?.ROUTER_PROXY_TIMEOUT_MS, {
    min: MIN_UPSTREAM_TIMEOUT_MS,
    max: MAX_UPSTREAM_TIMEOUT_MS,
    fallback: DEFAULT_UPSTREAM_TIMEOUT_MS,
  })
}

export function resolveRouterProxyAuthRateLimitMax(env = process.env) {
  return parseBoundedPositiveInt(env?.ROUTER_PROXY_AUTH_RATE_LIMIT_MAX, {
    min: MIN_AUTH_RATE_LIMIT_MAX,
    max: MAX_AUTH_RATE_LIMIT_MAX,
    fallback: DEFAULT_AUTH_RATE_LIMIT_MAX,
  })
}

function hasBearerAuthorization(authHeader) {
  return typeof authHeader === 'string' && /^Bearer\s+\S+/i.test(authHeader.trim())
}

function createBoundedIpLimiter({ maxRequests, windowMs, maxBuckets = MAX_RATE_BUCKETS }) {
  const buckets = new Map()
  return {
    check(key, nowMs = Date.now(), effectiveMax = maxRequests) {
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
      if (bucket.count >= effectiveMax) {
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
    rawPath.startsWith('/mcp/') ||
    ZAPRITE_WEBHOOK_PATH_RE.test(rawPath)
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
  const explicitTimeoutMs = options.timeoutMs
  const envSource = options.env || null
  const nowFn = options.nowMs || (() => Date.now())

  const rlMax = options.rateLimit?.maxRequests ?? DEFAULT_RATE_LIMIT_MAX
  const rlWindow = options.rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS
  const limiter = createBoundedIpLimiter({
    maxRequests: rlMax,
    windowMs: rlWindow,
    maxBuckets: options.rateLimit?.maxBuckets ?? MAX_RATE_BUCKETS,
  })

  const explicitAuthMax = typeof options.authRateLimit === 'number'
    ? parseBoundedPositiveInt(options.authRateLimit, {
        min: MIN_AUTH_RATE_LIMIT_MAX,
        max: MAX_AUTH_RATE_LIMIT_MAX,
        fallback: DEFAULT_AUTH_RATE_LIMIT_MAX,
      })
    : (options.authRateLimit?.maxRequests !== undefined
        ? parseBoundedPositiveInt(options.authRateLimit.maxRequests, {
            min: MIN_AUTH_RATE_LIMIT_MAX,
            max: MAX_AUTH_RATE_LIMIT_MAX,
            fallback: DEFAULT_AUTH_RATE_LIMIT_MAX,
          })
        : null)
  const authRlWindow = (typeof options.authRateLimit === 'object' && options.authRateLimit?.windowMs)
    || rlWindow
  const authRlMaxBuckets = (typeof options.authRateLimit === 'object' && options.authRateLimit?.maxBuckets)
    || MAX_RATE_BUCKETS
  const authLimiter = createBoundedIpLimiter({
    maxRequests: explicitAuthMax ?? DEFAULT_AUTH_RATE_LIMIT_MAX,
    windowMs: authRlWindow,
    maxBuckets: authRlMaxBuckets,
  })

  const middleware = (req, res) => {
    const env = envSource || process.env
    const clientIp = String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 128)

    // Override helmet's global same-origin CORP on proxied /v1 & /mcp responses (including errors)
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')

    const rawPathOnly = typeof req.originalUrl === 'string' ? req.originalUrl.split('?')[0] : ''
    const isZapriteWebhookPath =
      rawPathOnly === '/webhooks/zaprite' || rawPathOnly.startsWith('/webhooks/zaprite/')

    // Reject non-POST on /webhooks/zaprite* immediately with 405 + Allow: POST
    if (isZapriteWebhookPath && req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      sendJsonError(res, 405, 'Method Not Allowed')
      return
    }

    // 1. Bounded per-IP rate limit (separate higher bounded ceiling for Bearer auth only;
    // never promote /webhooks/zaprite/* to authLimiter even if Authorization: Bearer is supplied)
    const isBearer = !isZapriteWebhookPath && hasBearerAuthorization(req.headers.authorization)
    const rl = isBearer
      ? authLimiter.check(
          clientIp,
          nowFn(),
          explicitAuthMax ?? resolveRouterProxyAuthRateLimitMax(env),
        )
      : limiter.check(clientIp, nowFn())
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSec))
      sendJsonError(res, 429, 'Too many requests')
      return
    }

    // 2. Strict path traversal & allowed surface validation (/v1/*, /mcp/*, /webhooks/zaprite/:token)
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

    // 4. Upfront Content-Length cap (64 KiB for Zaprite webhooks, 1 MiB otherwise)
    const effectiveMaxBodyBytes = isZapriteWebhookPath
      ? Math.min(maxBodyBytes, ZAPRITE_WEBHOOK_MAX_BODY_BYTES)
      : maxBodyBytes
    const rawContentLength = req.headers['content-length']
    if (rawContentLength !== undefined) {
      const declared = Number(rawContentLength)
      if (!Number.isFinite(declared) || declared < 0 || declared > effectiveMaxBodyBytes) {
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
    const timeoutMs = explicitTimeoutMs !== undefined
      ? explicitTimeoutMs
      : resolveRouterProxyTimeoutMs(env)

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
      const safePath = redactSecrets(validatedPath.rawPath, internalSecret)
      console.error(`[router-proxy] ${req.method} ${safePath} failed: ${safeMsg}`)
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
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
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
      if (receivedBytes > effectiveMaxBodyBytes) {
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

  middleware.resetRateLimits = () => {
    limiter.reset()
    authLimiter.reset()
  }
  return middleware
}

/**
 * Exact-path public trust-anchor proxy for /.well-known/402index-receipt-keys.json -> ROUTER_INTERNAL_URL.
 * Allows only GET/HEAD/OPTIONS, strips credentials/cookies/bodies, never promotes Bearer rate limits,
 * and fails closed with 502/503/504 + Cache-Control: no-store on upstream outage.
 */
export function createReceiptKeysProxy(options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RECEIPT_KEYS_TIMEOUT_MS
  const envSource = options.env || null
  const nowFn = options.nowMs || (() => Date.now())

  const limiter = createBoundedIpLimiter({
    maxRequests: options.rateLimit?.maxRequests ?? DEFAULT_RATE_LIMIT_MAX,
    windowMs: options.rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS,
    maxBuckets: options.rateLimit?.maxBuckets ?? MAX_RATE_BUCKETS,
  })

  const middleware = (req, res, next) => {
    const originalUrl = typeof req.originalUrl === 'string' ? req.originalUrl : ''
    const qIdx = originalUrl.indexOf('?')
    const rawPath = qIdx === -1 ? originalUrl : originalUrl.slice(0, qIdx)
    if (rawPath !== RECEIPT_KEYS_PATH) {
      next()
      return
    }

    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
      res.setHeader('Access-Control-Max-Age', '86400')
      res.setHeader('Cache-Control', 'no-store')
      res.status(204).end()
      return
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD, OPTIONS')
      sendJsonError(res, 405, 'Method Not Allowed')
      return
    }

    const env = envSource || process.env
    const clientIp = String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 128)
    const rl = limiter.check(clientIp, nowFn())
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSec))
      sendJsonError(res, 429, 'Too many requests')
      return
    }

    const target = parseRouterTarget(env.ROUTER_INTERNAL_URL)
    if (!target) {
      sendJsonError(res, 503, 'Router proxy unavailable')
      return
    }

    const internalSecret =
      typeof env.ROUTER_INTERNAL_SECRET === 'string' ? env.ROUTER_INTERNAL_SECRET.trim() : ''
    const rawUserAgent = req.headers['user-agent']
    const userAgent =
      typeof rawUserAgent === 'string' && rawUserAgent.length > 0 && !CONTROL_CHAR_RE.test(rawUserAgent)
        ? rawUserAgent
        : ''
    const rawReqId = req.headers['x-request-id']
    const reqId =
      typeof rawReqId === 'string' && rawReqId.length > 0 && !CONTROL_CHAR_RE.test(rawReqId)
        ? rawReqId
        : ''

    const outboundHeaders = {
      host: target.host,
      accept: 'application/json',
      'x-forwarded-for': clientIp,
      'x-forwarded-proto': req.protocol || 'http',
      ...(userAgent ? { 'user-agent': userAgent } : {}),
      ...(reqId ? { 'x-request-id': reqId } : {}),
      ...(internalSecret ? { 'x-402-internal-proxy-secret': internalSecret } : {}),
    }

    const basePath = target.pathname.replace(/\/+$/, '')
    const upstreamPath = `${basePath}${RECEIPT_KEYS_PATH}`
    const transport = target.protocol === 'https:' ? https : http
    const defaultPort = target.protocol === 'https:' ? 443 : 80
    const port = target.port ? Number(target.port) : defaultPort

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
        if (clientClosed) {
          proxyRes.resume()
          return
        }

        const statusCode = proxyRes.statusCode || 502
        const outHeaders = {}
        for (const [k, v] of Object.entries(proxyRes.headers)) {
          const lower = k.toLowerCase()
          if (!RECEIPT_KEYS_RESPONSE_HEADERS.has(lower)) continue
          if (v === undefined) continue
          outHeaders[lower] = v
        }
        outHeaders['access-control-allow-origin'] = '*'
        outHeaders['cross-origin-resource-policy'] = 'cross-origin'
        if (statusCode >= 400) {
          outHeaders['cache-control'] = 'no-store'
        }

        res.writeHead(statusCode, outHeaders)
        proxyRes.on('error', (err) => {
          const safeMsg = redactSecrets(err, internalSecret)
          console.error(`[router-proxy] Upstream receipt-keys stream error: ${safeMsg}`)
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
      if (clientClosed) return
      const safeMsg = redactSecrets(err, internalSecret)
      console.error(`[router-proxy] ${req.method} ${RECEIPT_KEYS_PATH} failed: ${safeMsg}`)
      sendJsonError(res, timedOut ? 504 : 502, timedOut ? 'Upstream router timeout' : 'Upstream router error')
    })

    res.on('close', () => {
      if (!res.writableEnded) {
        clientClosed = true
        proxyReq.destroy()
      }
    })

    proxyReq.end()
  }

  middleware.resetRateLimits = () => {
    limiter.reset()
  }
  return middleware
}
