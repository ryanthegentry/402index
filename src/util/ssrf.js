import dns from 'dns'
import http from 'node:http'
import https from 'node:https'
import zlib from 'node:zlib'
import { isIPv4, isIPv6 } from 'net'

const TIMEOUT_MS = 5000
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const SENSITIVE_CROSS_ORIGIN_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization'])
const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const PROTOCOL_RELATIVE_RE = /^[/\\]{2}/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

/**
 * Parse an IPv6 literal into 8 uint16 segments (handling %zone, :: compression,
 * and trailing dotted-quad IPv4 notation). Returns null if malformed.
 * @param {string} raw
 * @returns {number[]|null}
 */
function parseIpv6Segments(raw) {
  if (typeof raw !== 'string') return null
  const stripped = raw.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase()
  if (!stripped) return null

  const doubleColonParts = stripped.split('::')
  if (doubleColonParts.length > 2) return null

  const expandSide = (side) => {
    if (!side) return []
    const tokens = side.split(':')
    const out = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (tok.includes('.')) {
        // Dotted-quad IPv4 is only valid as the final token
        if (i !== tokens.length - 1) return null
        const octets = tok.split('.')
        if (octets.length !== 4) return null
        const nums = []
        for (const o of octets) {
          if (!/^\d{1,3}$/.test(o)) return null
          const n = Number(o)
          if (n < 0 || n > 255) return null
          nums.push(n)
        }
        out.push((nums[0] << 8) | nums[1])
        out.push((nums[2] << 8) | nums[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
        out.push(parseInt(tok, 16))
      }
    }
    return out
  }

  if (doubleColonParts.length === 1) {
    const segs = expandSide(doubleColonParts[0])
    return segs && segs.length === 8 ? segs : null
  }

  const left = expandSide(doubleColonParts[0])
  const right = expandSide(doubleColonParts[1])
  if (!left || !right) return null
  if (doubleColonParts[0].includes('.') && doubleColonParts[1].length > 0) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...new Array(missing).fill(0), ...right]
}

/**
 * Check if a resolved IP address is private/reserved.
 * @param {string|null} ip - IPv4 or IPv6 address to check
 * @returns {boolean} True if the IP is private, reserved, or malformed
 */
export function isPrivateIp(ip) {
  if (!ip || typeof ip !== 'string') return true
  const cleaned = ip.trim().replace(/^\[|\]$/g, '')
  if (!cleaned) return true

  // IPv6 checks
  if (isIPv6(cleaned) || cleaned.includes(':')) {
    const segs = parseIpv6Segments(cleaned)
    if (!segs) return true // Malformed IPv6 = fail closed

    const [s0, s1, s2, s3, s4, s5, s6, s7] = segs

    // IPv4-mapped IPv6 (::ffff:0:0/96) — delegate to IPv4 private checks
    if (s0 === 0 && s1 === 0 && s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0xffff) {
      const v4 = `${(s6 >> 8) & 0xff}.${s6 & 0xff}.${(s7 >> 8) & 0xff}.${s7 & 0xff}`
      return isPrivateIp(v4)
    }

    // IPv4-translated IPv6 (::ffff:0:0:0/96)
    if (s0 === 0 && s1 === 0 && s2 === 0 && s3 === 0 && s4 === 0xffff && s5 === 0) return true

    // Unspecified (::), loopback (::1), and deprecated IPv4-compatible (::/96)
    if (s0 === 0 && s1 === 0 && s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0) return true

    // NAT64 well-known prefix (64:ff9b::/96) and local-use (64:ff9b:1::/48)
    if (s0 === 0x0064 && s1 === 0xff9b && (
      (s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0) || s2 === 0x0001
    )) return true

    // ULA fc00::/7 (fc00:: - fdff::)
    if ((s0 & 0xfe00) === 0xfc00) return true

    // Link-local fe80::/10 (fe80:: - febf::)
    if ((s0 & 0xffc0) === 0xfe80) return true

    // Site-local fec0::/10 (fec0:: - feff::)
    if ((s0 & 0xffc0) === 0xfec0) return true

    // Multicast ff00::/8
    if ((s0 & 0xff00) === 0xff00) return true

    // Documentation 2001:db8::/32
    if (s0 === 0x2001 && s1 === 0x0db8) return true

    return false
  }

  // IPv4 checks — parse octets
  const parts = cleaned.split('.')
  if (parts.length !== 4) return true // Malformed
  const octets = []
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return true
    const n = Number(p)
    if (n < 0 || n > 255) return true
    octets.push(n)
  }

  const [a, b] = octets
  if (a === 10) return true                           // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true    // 172.16.0.0/12
  if (a === 192 && b === 168) return true             // 192.168.0.0/16
  if (a === 127) return true                          // 127.0.0.0/8
  if (a === 169 && b === 254) return true             // 169.254.0.0/16 (link-local)
  if (a === 0) return true                            // 0.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true   // 100.64.0.0/10 (CGNAT)
  if (a >= 224) return true                           // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)

  return false
}

/**
 * Validate URL scheme only (hostname checked separately).
 * @param {string} urlStr
 * @returns {boolean} True if scheme is blocked or URL is malformed
 */
export function isBlockedScheme(urlStr) {
  if (typeof urlStr !== 'string') return true
  try {
    const parsed = new URL(urlStr)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return true
    return false
  } catch {
    return true // Malformed URL = blocked
  }
}

/**
 * Check if a hostname or IP literal targets an internal, private, or reserved destination.
 * Evaluates IP literals before single-label checks so public IPv6 literals are allowed
 * while private/malformed IP literals and single-label DNS hostnames are blocked.
 * @param {string} hostname
 * @returns {boolean} True if blocked
 */
export function isBlockedHostname(hostname) {
  if (typeof hostname !== 'string') return true
  const cleaned = hostname.trim().replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '')
  if (!cleaned) return true

  // Evaluate IP literals first (allows public IPv6 literals, blocks private/malformed IPs)
  if (isIPv4(cleaned) || isIPv6(cleaned) || cleaned.includes(':')) {
    return isPrivateIp(cleaned)
  }

  // Reject single-label DNS hostnames (localhost, router, internal mesh names)
  if (!cleaned.includes('.')) return true

  if (cleaned === 'localhost' || cleaned.endsWith('.localhost')) return true
  if (cleaned.endsWith('.local')) return true
  if (cleaned.endsWith('.internal')) return true
  if (cleaned === 'metadata.goog' || cleaned.endsWith('.metadata.goog')) return true

  return false
}

function normalizeAddressRecord(rec) {
  const raw = typeof rec === 'string' ? rec : rec?.address
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replace(/^\[|\]$/g, '')
  if (!cleaned) return null
  if (isIPv4(cleaned)) {
    if (isPrivateIp(cleaned)) return null
    return { address: cleaned, family: 4 }
  }
  if (isIPv6(cleaned)) {
    if (isPrivateIp(cleaned)) return null
    return { address: cleaned, family: 6 }
  }
  return null
}

function abortCodeFor(signal) {
  const r = signal?.reason
  if (r && (r.code === 'ETIMEDOUT' || r.name === 'TimeoutError')) return 'ETIMEDOUT'
  return 'ABORT_ERR'
}

function createSsrfError(message) {
  const err = new Error(message)
  err.code = 'SSRF_BLOCKED'
  return err
}

function createAbortError(message = 'Request aborted') {
  const err = new Error(message)
  err.name = 'AbortError'
  err.code = 'ABORT_ERR'
  return err
}

function createTimeoutError(timeoutMs) {
  const err = new Error(`Request timed out after ${timeoutMs}ms`)
  err.name = 'TimeoutError'
  err.code = 'ETIMEDOUT'
  return err
}

function extractRawAuthority(rawUrl) {
  if (EXPLICIT_SCHEME_RE.test(rawUrl)) {
    const rest = rawUrl.slice(rawUrl.indexOf(':') + 1)
    return rest.replace(/^[/\\]+/, '').split(/[/?#\\]/, 1)[0]
  }
  if (PROTOCOL_RELATIVE_RE.test(rawUrl)) {
    return rawUrl.replace(/^[/\\]+/, '').split(/[/?#\\]/, 1)[0]
  }
  return null
}

function hasEmbeddedCredentials(rawUrl, parsedUrl) {
  if (parsedUrl.username || parsedUrl.password) return true
  const rawAuth = extractRawAuthority(rawUrl)
  if (rawAuth !== null && rawAuth.includes('@')) return true
  return false
}

function getHeaderCaseInsensitive(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined
  const target = name.toLowerCase()
  if (Object.prototype.hasOwnProperty.call(headers, target)) return headers[target]
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v
  }
  return undefined
}

/**
 * Look up an HTTP header value case-insensitively on either a Fetch Headers-like
 * object (`.get()`) or a plain Node header object (`Record<string, string|string[]>`).
 * Joins `string[]` values with `', '` and returns `null` when absent.
 *
 * @param {Headers|Record<string, string|string[]|undefined>|null|undefined} headers
 * @param {string} name
 * @returns {string|null}
 */
export function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object' || typeof name !== 'string' || !name) return null
  if (typeof headers.get === 'function') {
    let val = headers.get(name)
    if (val === undefined || val === null) {
      val = headers.get(name.toLowerCase())
    }
    if (val === undefined || val === null) return null
    return Array.isArray(val) ? val.join(', ') : String(val)
  }
  const raw = getHeaderCaseInsensitive(headers, name)
  if (raw === undefined || raw === null) return null
  if (Array.isArray(raw)) return raw.join(', ')
  return String(raw)
}

function createPinnedLookup(addresses) {
  return function pinnedLookup(hostname, options, callback) {
    let opts = options
    let cb = callback
    if (typeof opts === 'function') {
      cb = opts
      opts = {}
    } else if (typeof opts === 'number') {
      opts = { family: opts }
    } else if (!opts || typeof opts !== 'object') {
      opts = {}
    }

    const reqFamily = opts.family === 4 || opts.family === 6 ? opts.family : 0
    const matching = reqFamily
      ? addresses.filter((a) => a.family === reqFamily)
      : addresses

    if (matching.length === 0) {
      const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`)
      err.code = 'ENOTFOUND'
      err.hostname = hostname
      process.nextTick(() => cb(err))
      return
    }

    if (opts.all) {
      const copies = matching.map((a) => ({ address: a.address, family: a.family }))
      process.nextTick(() => cb(null, copies))
      return
    }

    const first = matching[0]
    process.nextTick(() => cb(null, first.address, first.family))
  }
}

function encodeBody(body) {
  if (body === null || body === undefined) return null
  if (Buffer.isBuffer(body)) return body
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  return Buffer.from(String(body), 'utf8')
}

function createDecompressStream(encoding) {
  const opts = { chunkSize: 16 * 1024 }
  if (encoding === 'gzip' || encoding === 'x-gzip') return zlib.createGunzip(opts)
  if (encoding === 'deflate') return zlib.createInflate(opts)
  if (encoding === 'br') return zlib.createBrotliDecompress(opts)
  return null
}

function executeHop(
  transport,
  reqOptions,
  bodyBuf,
  effectiveSignal,
  getAbortError,
  { maxBodyBytes = 0, readBodyWhen = null, maxHops = 0, parsedUrl = null, redirectCount = 0 } = {}
) {
  return new Promise((resolve, reject) => {
    if (effectiveSignal?.aborted) {
      reject(getAbortError())
      return
    }

    let settled = false
    let responseHandled = false
    let intentionalTeardown = false
    let req = null
    let activeRes = null
    let activeDecompress = null
    let onAbort = null

    const destroyActive = () => {
      activeDecompress?.destroy?.()
      activeRes?.destroy?.()
      req?.destroy?.()
    }

    const cleanup = () => {
      if (effectiveSignal && onAbort) {
        effectiveSignal.removeEventListener('abort', onAbort)
        onAbort = null
      }
    }

    const settleResolve = (val) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(val)
    }

    const settleReject = (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    const handleResponse = (res) => {
      if (responseHandled) return
      responseHandled = true
      activeRes = res

      // Persistent no-op error listener on res for its full lifecycle (never removed)
      res?.on?.('error', () => {})

      const status = res?.statusCode ?? 0
      const headers = res?.headers || {}

      if (effectiveSignal?.aborted) {
        intentionalTeardown = true
        destroyActive()
        settleReject(getAbortError())
        return
      }

      const isFollowedRedirect = maxHops > 0 && REDIRECT_STATUSES.has(status)
      let shouldRead = (
        maxBodyBytes > 0 &&
        reqOptions.method !== 'HEAD' &&
        status !== 204 &&
        status !== 304 &&
        !isFollowedRedirect
      )

      if (shouldRead && typeof readBodyWhen === 'function') {
        try {
          shouldRead = Boolean(readBodyWhen(status, headers))
        } catch (err) {
          intentionalTeardown = true
          destroyActive()
          settleReject(err)
          return
        }
      }

      if (!shouldRead) {
        // Immediately destroy unread response stream (never resume-to-end)
        intentionalTeardown = true
        res?.destroy?.()
        settleResolve({ status, headers, bodyText: null, bodyTooLarge: false })
        return
      }

      const makeBodyReadError = (message, cause = null) => {
        const err = new Error(message)
        err.code = 'BODY_READ_ERROR'
        if (cause) err.cause = cause
        err.response = {
          status,
          ok: status >= 200 && status < 300,
          headers,
          url: parsedUrl?.href || '',
          redirectCount,
        }
        return err
      }

      const failBodyRead = (err) => {
        if (settled || intentionalTeardown) return
        intentionalTeardown = true
        destroyActive()
        settleReject(err)
      }

      // Pre-check Content-Length strictly against /^\d+$/
      const rawCl = getHeader(headers, 'content-length')
      const trimmedCl = rawCl !== null ? rawCl.trim() : null
      if (trimmedCl !== null && /^\d+$/.test(trimmedCl) && Number(trimmedCl) > maxBodyBytes) {
        intentionalTeardown = true
        destroyActive()
        settleResolve({ status, headers, bodyText: null, bodyTooLarge: true })
        return
      }

      // Parse Content-Encoding
      const ceRaw = getHeader(headers, 'content-encoding')
      const encodings = ceRaw
        ? ceRaw.split(',').map((s) => s.trim().toLowerCase()).filter((s) => s && s !== 'identity')
        : []

      if (encodings.length > 1) {
        failBodyRead(makeBodyReadError(`Unsupported stacked Content-Encoding: ${ceRaw}`))
        return
      }

      if (encodings.length === 0) {
        // Raw identity stream
        let totalBytes = 0
        const chunks = []
        let resEnded = false

        res?.on?.('error', (err) => {
          if (settled || intentionalTeardown) return
          if (effectiveSignal?.aborted) {
            intentionalTeardown = true
            destroyActive()
            settleReject(getAbortError())
            return
          }
          failBodyRead(makeBodyReadError(`Response stream error: ${err?.message || err}`, err))
        })

        res?.on?.('data', (chunk) => {
          if (settled || intentionalTeardown) return
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          if (totalBytes + buf.byteLength > maxBodyBytes) {
            intentionalTeardown = true
            destroyActive()
            settleResolve({ status, headers, bodyText: null, bodyTooLarge: true })
            return
          }
          totalBytes += buf.byteLength
          chunks.push(buf)
        })

        res?.on?.('end', () => {
          resEnded = true
          if (settled || intentionalTeardown) return
          if (effectiveSignal?.aborted) {
            intentionalTeardown = true
            destroyActive()
            settleReject(getAbortError())
            return
          }
          if (res.complete === false) {
            failBodyRead(makeBodyReadError('Incomplete HTTP response body'))
            return
          }
          settleResolve({
            status,
            headers,
            bodyText: Buffer.concat(chunks).toString('utf8'),
            bodyTooLarge: false,
          })
        })

        res?.on?.('close', () => {
          if (settled || intentionalTeardown) return
          if (effectiveSignal?.aborted) {
            intentionalTeardown = true
            destroyActive()
            settleReject(getAbortError())
            return
          }
          if (!resEnded) {
            failBodyRead(makeBodyReadError('Response stream closed prematurely'))
          }
        })
        return
      }

      // Single Content-Encoding layer
      const encoding = encodings[0]
      const decompressStream = createDecompressStream(encoding)
      if (!decompressStream) {
        failBodyRead(makeBodyReadError(`Unsupported Content-Encoding: ${ceRaw}`))
        return
      }

      activeDecompress = decompressStream
      // Persistent no-op error listener on decompressStream for its full lifecycle
      decompressStream.on('error', () => {})

      let compressedBytes = 0
      let decompressedBytes = 0
      const chunks = []
      let resEnded = false
      let decompressEnded = false

      res?.on?.('error', (err) => {
        if (settled || intentionalTeardown) return
        if (effectiveSignal?.aborted) {
          intentionalTeardown = true
          destroyActive()
          settleReject(getAbortError())
          return
        }
        failBodyRead(makeBodyReadError(`Response stream error: ${err?.message || err}`, err))
      })

      decompressStream.on('error', (err) => {
        if (settled || intentionalTeardown) return
        if (effectiveSignal?.aborted) {
          intentionalTeardown = true
          destroyActive()
          settleReject(getAbortError())
          return
        }
        failBodyRead(makeBodyReadError(`Decompression error (${encoding}): ${err?.message || err}`, err))
      })

      res?.on?.('data', (chunk) => {
        if (settled || intentionalTeardown) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (compressedBytes + buf.byteLength > maxBodyBytes) {
          intentionalTeardown = true
          destroyActive()
          settleResolve({ status, headers, bodyText: null, bodyTooLarge: true })
          return
        }
        compressedBytes += buf.byteLength
        if (!decompressStream.write(buf)) {
          res?.pause?.()
        }
      })

      decompressStream.on('drain', () => {
        if (!settled && !intentionalTeardown && !resEnded) {
          res?.resume?.()
        }
      })

      decompressStream.on('data', (chunk) => {
        if (settled || intentionalTeardown) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (decompressedBytes + buf.byteLength > maxBodyBytes) {
          intentionalTeardown = true
          destroyActive()
          settleResolve({ status, headers, bodyText: null, bodyTooLarge: true })
          return
        }
        decompressedBytes += buf.byteLength
        chunks.push(buf)
      })

      res?.on?.('end', () => {
        resEnded = true
        if (settled || intentionalTeardown) return
        if (effectiveSignal?.aborted) {
          intentionalTeardown = true
          destroyActive()
          settleReject(getAbortError())
          return
        }
        if (res.complete === false) {
          failBodyRead(makeBodyReadError('Incomplete HTTP response body'))
          return
        }
        decompressStream.end()
      })

      res?.on?.('close', () => {
        if (settled || intentionalTeardown) return
        if (effectiveSignal?.aborted) {
          intentionalTeardown = true
          destroyActive()
          settleReject(getAbortError())
          return
        }
        if (!resEnded) {
          failBodyRead(makeBodyReadError('Response stream closed prematurely'))
        }
      })

      decompressStream.on('end', () => {
        decompressEnded = true
        if (settled || intentionalTeardown) return
        if (effectiveSignal?.aborted) {
          intentionalTeardown = true
          destroyActive()
          settleReject(getAbortError())
          return
        }
        if (res.complete === false) {
          failBodyRead(makeBodyReadError('Incomplete HTTP response body'))
          return
        }
        settleResolve({
          status,
          headers,
          bodyText: Buffer.concat(chunks).toString('utf8'),
          bodyTooLarge: false,
        })
      })

      decompressStream.on('close', () => {
        if (settled || intentionalTeardown) return
        if (effectiveSignal?.aborted) {
          intentionalTeardown = true
          destroyActive()
          settleReject(getAbortError())
          return
        }
        if (!decompressEnded) {
          failBodyRead(makeBodyReadError('Decompression stream closed prematurely'))
        }
      })
    }

    try {
      req = transport.request(reqOptions, handleResponse)
    } catch (err) {
      settleReject(err)
      return
    }

    // Persistent error listener on req for its full lifecycle (never removed)
    req?.on?.('error', (err) => {
      if (responseHandled || settled || intentionalTeardown) return
      if (effectiveSignal?.aborted) {
        settleReject(getAbortError())
      } else {
        settleReject(err)
      }
    })

    req?.on?.('response', handleResponse)

    if (effectiveSignal && !settled) {
      onAbort = () => {
        intentionalTeardown = true
        const abortErr = getAbortError()
        destroyActive()
        settleReject(abortErr)
      }
      effectiveSignal.addEventListener('abort', onAbort, { once: true })
    }

    if (bodyBuf !== null && bodyBuf.byteLength > 0) {
      req?.write?.(bodyBuf)
    }
    req?.end?.()
  })
}

/**
 * Resolve hostname, validate scheme/hostname/IPs against SSRF rules, and return normalized
 * validated IP records suitable for IP-pinned outbound transport.
 *
 * @param {string} urlStr
 * @param {{ timeoutMs?: number|null, signal?: AbortSignal|null, lookup?: Function|null, allowedSchemes?: string[]|null }} [opts]
 * @returns {Promise<{ ok: true, url: URL, hostname: string, addresses: Array<{ address: string, family: 4|6 }> } | { ok: false, reason: string, code: 'ABORT_ERR'|'ETIMEDOUT'|'SSRF_BLOCKED' }>}
 */
export async function resolveAndPin(
  urlStr,
  { timeoutMs = TIMEOUT_MS, signal = null, lookup = null, allowedSchemes = ['http:', 'https:'] } = {}
) {
  if (signal?.aborted) {
    const code = abortCodeFor(signal)
    return {
      ok: false,
      reason: code === 'ETIMEDOUT' ? 'blocked: DNS resolution timed out (ETIMEDOUT)' : 'blocked: DNS resolution aborted',
      code,
    }
  }
  if (typeof urlStr !== 'string') {
    return { ok: false, reason: 'blocked: invalid URL', code: 'SSRF_BLOCKED' }
  }

  let parsed
  try {
    parsed = new URL(urlStr)
  } catch {
    return { ok: false, reason: 'blocked: invalid URL', code: 'SSRF_BLOCKED' }
  }

  if (allowedSchemes !== null) {
    const schemes = Array.isArray(allowedSchemes) ? allowedSchemes : [allowedSchemes]
    if (!schemes.includes(parsed.protocol)) {
      return { ok: false, reason: `blocked: disallowed scheme ${parsed.protocol}`, code: 'SSRF_BLOCKED' }
    }
  }

  const hostname = parsed.hostname.trim().replace(/^\[|\]$/g, '')
  if (!hostname) {
    return { ok: false, reason: 'blocked: invalid URL', code: 'SSRF_BLOCKED' }
  }

  // If hostname is already an IP literal, validate and normalize directly
  if (isIPv4(hostname) || isIPv6(hostname)) {
    const normalized = normalizeAddressRecord(hostname)
    if (!normalized) {
      return { ok: false, reason: 'blocked: private/internal IP', code: 'SSRF_BLOCKED' }
    }
    return { ok: true, url: parsed, hostname, addresses: [normalized] }
  }

  // Block internal/reserved hostnames before invoking DNS
  if (isBlockedHostname(hostname)) {
    return { ok: false, reason: 'blocked: internal or reserved hostname', code: 'SSRF_BLOCKED' }
  }

  const useInternalTimer = !(timeoutMs === null && signal != null)
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : TIMEOUT_MS
  const lookupFn = lookup || ((h, o) => dns.promises.lookup(h, o))
  const lookupPromise = Promise.resolve().then(() => lookupFn(hostname, { all: true }))
  // Prevent unhandledRejection if timeout or abort settles before a failing DNS lookup resolves
  lookupPromise.catch(() => {})

  let timer = null
  let onAbort = null
  try {
    const resolved = await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const code = abortCodeFor(signal)
        reject(Object.assign(new Error(code === 'ETIMEDOUT' ? 'DNS lookup timed out' : 'DNS lookup aborted'), { code }))
        return
      }
      if (useInternalTimer) {
        timer = setTimeout(() => {
          timer = null
          reject(Object.assign(new Error(`DNS lookup timed out after ${effectiveTimeoutMs}ms`), { code: 'ETIMEDOUT' }))
        }, effectiveTimeoutMs)
        timer.unref?.()
      }

      if (signal) {
        onAbort = () => {
          const code = abortCodeFor(signal)
          reject(Object.assign(new Error(code === 'ETIMEDOUT' ? 'DNS lookup timed out' : 'DNS lookup aborted'), { code }))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      lookupPromise.then(resolve, reject)
    })

    if (signal?.aborted) {
      const code = abortCodeFor(signal)
      return {
        ok: false,
        reason: code === 'ETIMEDOUT' ? 'blocked: DNS resolution timed out (ETIMEDOUT)' : 'blocked: DNS resolution aborted',
        code,
      }
    }

    const records = Array.isArray(resolved)
      ? resolved
      : (resolved && typeof resolved === 'object' && typeof resolved.address === 'string')
        ? [resolved]
        : (typeof resolved === 'string' ? [resolved] : [])
    if (records.length === 0) {
      return { ok: false, reason: `blocked: DNS resolution returned no records for ${hostname}`, code: 'SSRF_BLOCKED' }
    }

    const addresses = []
    for (const rec of records) {
      const rawAddress = typeof rec === 'string' ? rec : rec?.address
      const normalized = normalizeAddressRecord(rec)
      if (!normalized) {
        return { ok: false, reason: `blocked: ${hostname} resolves to private IP ${rawAddress}`, code: 'SSRF_BLOCKED' }
      }
      addresses.push(normalized)
    }

    return { ok: true, url: parsed, hostname, addresses }
  } catch (err) {
    const code = err?.code === 'ABORT_ERR' || err?.name === 'AbortError'
      ? 'ABORT_ERR'
      : err?.code === 'ETIMEDOUT' || err?.name === 'TimeoutError'
        ? 'ETIMEDOUT'
        : 'SSRF_BLOCKED'
    return {
      ok: false,
      reason: `blocked: DNS resolution failed for ${hostname}: ${err?.code || err?.message}`,
      code,
    }
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

/**
 * Resolve hostname and check if any resolved record points to a private IP (defeats DNS rebinding).
 * @param {string} urlStr - URL whose hostname will be resolved via DNS
 * @param {{ timeoutMs?: number|null, signal?: AbortSignal|null, lookup?: Function|null }} [opts]
 * @returns {Promise<string|null>} Block reason string if private/unreachable/invalid, or null if safe
 */
export async function resolveAndCheck(urlStr, { timeoutMs = TIMEOUT_MS, signal = null, lookup = null } = {}) {
  const res = await resolveAndPin(urlStr, { timeoutMs, signal, lookup, allowedSchemes: null })
  return res.ok ? null : res.reason
}

/**
 * Perform an IP-pinned, SSRF-safe outbound HTTP/HTTPS request using node:http / node:https.
 * Pins socket connections strictly to validated addresses from resolveAndPin() (defeating DNS
 * rebinding TOCTOU) and validates every redirect hop manually when maxRedirects > 0.
 *
 * @param {string} urlStr
 * @param {{
 *   method?: string,
 *   headers?: Record<string, string>,
 *   body?: string|Buffer|Uint8Array|null,
 *   signal?: AbortSignal|null,
 *   timeoutMs?: number|null,
 *   maxRedirects?: number,
 *   allowedSchemes?: string[],
 *   lookup?: Function|null,
 *   maxBodyBytes?: number,
 *   readBodyWhen?: ((status: number, headers: Record<string, string|string[]|undefined>) => boolean)|null,
 * }} [opts]
 * @returns {Promise<{ status: number, ok: boolean, headers: Record<string, string|string[]|undefined>, url: string, redirectCount: number, bodyText: string|null, bodyTooLarge: boolean }>}
 */
export async function pinnedRequest(
  urlStr,
  {
    method = 'GET',
    headers = {},
    body = null,
    signal = null,
    timeoutMs = TIMEOUT_MS,
    maxRedirects = 0,
    allowedSchemes = ['http:', 'https:'],
    lookup = null,
    maxBodyBytes = 0,
    readBodyWhen = null,
  } = {}
) {
  const effectiveMaxBodyBytes = Number.isFinite(maxBodyBytes) && maxBodyBytes > 0 ? Math.floor(maxBodyBytes) : 0
  const useInternalTimer = !(timeoutMs === null && signal != null)
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : TIMEOUT_MS

  let timedOut = false
  let timer = null
  let onCallerAbort = null
  let effectiveSignal = signal

  const getAbortError = () => {
    if (timedOut) return createTimeoutError(effectiveTimeoutMs)
    const reason = effectiveSignal?.reason
    if (reason && (reason.code === 'ETIMEDOUT' || reason.name === 'TimeoutError')) {
      return createTimeoutError(effectiveTimeoutMs)
    }
    return createAbortError()
  }

  // Guard pre-aborted caller signal before allocating any timer or doing DNS/socket work
  if (signal?.aborted) {
    throw getAbortError()
  }

  if (useInternalTimer) {
    const controller = new AbortController()
    effectiveSignal = controller.signal
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(createTimeoutError(effectiveTimeoutMs))
    }, effectiveTimeoutMs)
    timer.unref?.()

    if (signal) {
      onCallerAbort = () => {
        controller.abort(signal.reason || createAbortError())
      }
      signal.addEventListener('abort', onCallerAbort, { once: true })
    }
  }

  try {
    if (effectiveSignal?.aborted) {
      throw getAbortError()
    }

    if (typeof urlStr !== 'string' || !urlStr || CONTROL_CHAR_RE.test(urlStr)) {
      throw createSsrfError('blocked: invalid URL')
    }

    let initialParsed
    try {
      initialParsed = new URL(urlStr)
    } catch {
      throw createSsrfError('blocked: invalid URL')
    }

    if (hasEmbeddedCredentials(urlStr, initialParsed)) {
      throw createSsrfError('blocked: URL must not contain credentials')
    }

    const maxHops = Number.isInteger(maxRedirects) && maxRedirects > 0 ? maxRedirects : 0
    let currentUrl = urlStr
    let currentMethod = String(method || 'GET').toUpperCase()
    let currentHeaders = headers && typeof headers === 'object' ? { ...headers } : {}
    let currentBody = encodeBody(body)
    let redirectCount = 0

    while (true) {
      if (effectiveSignal?.aborted) {
        throw getAbortError()
      }

      const pinned = await resolveAndPin(currentUrl, {
        timeoutMs: null,
        signal: effectiveSignal,
        lookup,
        allowedSchemes,
      })
      if (!pinned.ok) {
        if (pinned.code === 'ETIMEDOUT') throw createTimeoutError(effectiveTimeoutMs)
        if (pinned.code === 'ABORT_ERR') throw createAbortError(pinned.reason)
        throw createSsrfError(pinned.reason)
      }

      if (effectiveSignal?.aborted) {
        throw getAbortError()
      }

      const parsedUrl = pinned.url
      const hostname = pinned.hostname
      const isHttps = parsedUrl.protocol === 'https:'
      const transport = isHttps ? https : http

      const hopHeaders = {}
      let hasAcceptEncoding = false
      for (const [k, v] of Object.entries(currentHeaders)) {
        if (v === undefined) continue
        const lower = k.toLowerCase()
        if (currentBody !== null && lower === 'content-length') continue
        if (lower === 'accept-encoding') hasAcceptEncoding = true
        hopHeaders[k] = v
      }
      if (effectiveMaxBodyBytes > 0 && !hasAcceptEncoding) {
        hopHeaders['Accept-Encoding'] = 'identity'
      }
      if (currentBody !== null) {
        hopHeaders['Content-Length'] = String(currentBody.byteLength)
      }

      const reqOptions = {
        protocol: parsedUrl.protocol,
        hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : (isHttps ? 443 : 80),
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: currentMethod,
        headers: hopHeaders,
        agent: false,
        lookup: createPinnedLookup(pinned.addresses),
      }
      if (isHttps && !isIPv4(hostname) && !isIPv6(hostname)) {
        reqOptions.servername = hostname
      }

      const { status, headers: resHeaders, bodyText, bodyTooLarge } = await executeHop(
        transport,
        reqOptions,
        currentBody,
        effectiveSignal,
        getAbortError,
        {
          maxBodyBytes: effectiveMaxBodyBytes,
          readBodyWhen,
          maxHops,
          parsedUrl,
          redirectCount,
        }
      )

      if (maxHops === 0 || !REDIRECT_STATUSES.has(status)) {
        return {
          status,
          ok: status >= 200 && status < 300,
          headers: resHeaders,
          url: parsedUrl.href,
          redirectCount,
          bodyText,
          bodyTooLarge,
        }
      }

      if (redirectCount >= maxHops) {
        throw createSsrfError(`blocked: too many redirects (max ${maxHops})`)
      }

      const rawLocation = getHeaderCaseInsensitive(resHeaders, 'location')
      if (typeof rawLocation !== 'string' || !rawLocation.trim() || CONTROL_CHAR_RE.test(rawLocation)) {
        throw createSsrfError('blocked: redirect missing or invalid Location header')
      }
      const trimmedLocation = rawLocation.trim()

      const rawLocAuth = extractRawAuthority(trimmedLocation)
      if (rawLocAuth !== null && rawLocAuth.includes('@')) {
        throw createSsrfError('blocked: redirect Location must not contain credentials')
      }

      let nextUrl
      try {
        nextUrl = new URL(trimmedLocation, parsedUrl)
      } catch {
        throw createSsrfError('blocked: invalid redirect Location URL')
      }

      if (nextUrl.username || nextUrl.password) {
        throw createSsrfError('blocked: redirect Location must not contain credentials')
      }

      const isCrossOrigin = nextUrl.origin !== parsedUrl.origin
      const dropBodyHeaders = (
        ((status === 301 || status === 302) && currentMethod === 'POST') ||
        (status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD')
      )
      if (dropBodyHeaders) {
        currentMethod = 'GET'
        currentBody = null
      }

      const nextHeaders = {}
      for (const [k, v] of Object.entries(currentHeaders)) {
        const lower = k.toLowerCase()
        if (lower === 'host') continue
        if (isCrossOrigin && SENSITIVE_CROSS_ORIGIN_HEADERS.has(lower)) continue
        if (dropBodyHeaders && (lower === 'content-length' || lower === 'content-type')) continue
        nextHeaders[k] = v
      }

      currentHeaders = nextHeaders
      currentUrl = nextUrl.href
      redirectCount++
    }
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (signal && onCallerAbort) {
      signal.removeEventListener('abort', onCallerAbort)
    }
  }
}
