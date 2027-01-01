import dns from 'dns'
import { isIPv4, isIPv6 } from 'net'

const TIMEOUT_MS = 5000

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

/**
 * Resolve hostname and check if any resolved record points to a private IP (defeats DNS rebinding).
 * @param {string} urlStr - URL whose hostname will be resolved via DNS
 * @param {{ timeoutMs?: number|null, signal?: AbortSignal|null, lookup?: Function|null }} [opts]
 * @returns {Promise<string|null>} Block reason string if private/unreachable/invalid, or null if safe
 */
export async function resolveAndCheck(urlStr, { timeoutMs = TIMEOUT_MS, signal = null, lookup = null } = {}) {
  if (signal?.aborted) {
    return 'blocked: DNS resolution aborted'
  }
  if (typeof urlStr !== 'string') {
    return 'blocked: invalid URL'
  }

  let parsed
  try {
    parsed = new URL(urlStr)
  } catch {
    return 'blocked: invalid URL'
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '') // Strip brackets from IPv6
  if (!hostname) {
    return 'blocked: invalid URL'
  }

  // If hostname is already an IP literal, check directly
  if (isIPv4(hostname) || isIPv6(hostname)) {
    return isPrivateIp(hostname) ? 'blocked: private/internal IP' : null
  }

  // Block internal/reserved hostnames before invoking DNS
  if (isBlockedHostname(hostname)) {
    return 'blocked: internal or reserved hostname'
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
        reject(Object.assign(new Error('DNS lookup aborted'), { code: 'ABORT_ERR' }))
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
          reject(Object.assign(new Error('DNS lookup aborted'), { code: 'ABORT_ERR' }))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      lookupPromise.then(resolve, reject)
    })
    const records = Array.isArray(resolved)
      ? resolved
      : (resolved && typeof resolved === 'object' && typeof resolved.address === 'string')
        ? [resolved]
        : (typeof resolved === 'string' ? [resolved] : [])
    if (records.length === 0) {
      return `blocked: DNS resolution returned no records for ${hostname}`
    }
    for (const rec of records) {
      const address = typeof rec === 'string' ? rec : rec?.address
      if (!address || isPrivateIp(address)) {
        return `blocked: ${hostname} resolves to private IP ${address}`
      }
    }
    return null
  } catch (err) {
    return `blocked: DNS resolution failed for ${hostname}: ${err.code || err.message}`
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
