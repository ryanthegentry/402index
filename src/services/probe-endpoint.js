/**
 * Shared endpoint probe — single entry point for registration, health checks,
 * and live demo probes. Handles SSRF checks, redirect following, timeout,
 * protocol detection, and optional POST fallback.
 */

import { randomUUID } from 'node:crypto'
import net from 'node:net'
import { isBlockedScheme, resolveAndCheck, hostingErrorFor } from '../health/checker.js'
import { detectProtocol } from './detect-protocol.js'

const PROBE_TIMEOUT_MS = 8000
const MAX_BODY_SIZE = 65536

// Node defaults autoSelectFamilyAttemptTimeout (Happy Eyeballs) to 250ms.
// From EU West (no IPv6 egress -> immediate ENETUNREACH), dual-stack origins in
// high-RTT regions (e.g. Australia ~260-300ms TCP RTT) have IPv4 aborted at 250ms
// before falling over to unreachable IPv6 and throwing "fetch failed".
export const DEFAULT_AUTO_SELECT_FAMILY_TIMEOUT_MS = 2000

export function configureAutoSelectFamilyTimeout(
  ms = parseInt(process.env.PROBE_AUTO_SELECT_FAMILY_TIMEOUT_MS, 10) || DEFAULT_AUTO_SELECT_FAMILY_TIMEOUT_MS
) {
  if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function' && Number.isFinite(ms) && ms > 0) {
    net.setDefaultAutoSelectFamilyAttemptTimeout(ms)
    return ms
  }
  return null
}

configureAutoSelectFamilyTimeout()

/**
 * @param {string} url
 * @param {object} options
 * @param {string}  options.protocol     - Expected protocol: 'L402'|'x402'|'MPP'|null
 * @param {string}  options.method       - HTTP method: 'GET'|'POST' (default 'GET')
 * @param {string}  options.body         - Request body for POST (default '{}')
 * @param {number}  options.timeoutMs    - Timeout in ms (default 8000)
 * @param {boolean} options.followRedirects - Follow 3xx redirects with per-hop SSRF (default true)
 * @param {number}  options.maxRedirects - Max redirect hops (default 3)
 * @param {boolean} options.postFallback - Try POST if GET yields 405/400/200 (default false)
 * @param {AbortSignal|null} options.signal - Optional external AbortSignal for cooperative cancellation
 * @returns {Promise<ProbeResult>}
 */
export async function probeEndpoint(url, {
  protocol = null,
  method = 'GET',
  body = '{}',
  timeoutMs = PROBE_TIMEOUT_MS,
  followRedirects = true,
  maxRedirects = 3,
  postFallback = false,
  signal = null,
} = {}) {
  const normalizedMethod = String(method || 'GET').trim().toUpperCase()
  const empty = {
    httpStatus: null,
    responseTimeMs: null,
    errorMessage: null,
    finalUrl: url,
    redirectCount: 0,
    methodUsed: normalizedMethod,
    wwwAuthenticate: null,
    paymentRequired: null,
    responseBody: null,
    detection: [],
    postFallback: null,
  }

  if (signal?.aborted) {
    return { ...empty, errorMessage: 'aborted' }
  }

  // SSRF: block non-http(s) schemes
  if (isBlockedScheme(url)) {
    return { ...empty, errorMessage: 'blocked: non-http(s) scheme' }
  }

  // SSRF: resolve hostname and check against private IP ranges
  const blockReason = await resolveAndCheck(url, { timeoutMs, signal })
  if (signal?.aborted) {
    return { ...empty, errorMessage: 'aborted' }
  }
  if (blockReason) {
    return { ...empty, errorMessage: blockReason }
  }

  // ─── Primary probe ────────────────────────────────────────────────────
  const primaryResult = await fetchWithRedirects(url, normalizedMethod, body, timeoutMs, followRedirects, maxRedirects, signal)
  if (signal?.aborted) {
    return { ...empty, errorMessage: 'aborted' }
  }

  if (primaryResult.errorMessage) {
    return {
      ...empty,
      httpStatus: primaryResult.httpStatus ?? null,
      responseTimeMs: primaryResult.responseTimeMs ?? null,
      finalUrl: primaryResult.finalUrl || url,
      redirectCount: primaryResult.redirectCount || 0,
      errorMessage: primaryResult.errorMessage,
    }
  }

  // Run protocol detection
  const detection = detectProtocol({
    wwwAuthenticate: primaryResult.wwwAuthenticate,
    paymentRequired: primaryResult.paymentRequired,
    responseBody: primaryResult.responseBody,
  })

  const result = {
    httpStatus: primaryResult.httpStatus,
    responseTimeMs: primaryResult.responseTimeMs,
    errorMessage: null,
    finalUrl: primaryResult.finalUrl,
    redirectCount: primaryResult.redirectCount,
    methodUsed: normalizedMethod,
    wwwAuthenticate: primaryResult.wwwAuthenticate,
    paymentRequired: primaryResult.paymentRequired,
    responseBody: primaryResult.responseBody,
    detection,
    postFallback: null,
  }

  // ─── POST fallback ────────────────────────────────────────────────────
  // Only try POST if: postFallback enabled, original method is GET,
  // and status is 405/400/200 (not 402, not 5xx)
  const shouldTryPost = postFallback &&
    normalizedMethod === 'GET' &&
    [405, 400, 200].includes(primaryResult.httpStatus)

  if (shouldTryPost) {
    if (signal?.aborted) {
      return { ...empty, errorMessage: 'aborted' }
    }
    const postResult = await fetchWithRedirects(url, 'POST', body, timeoutMs, followRedirects, maxRedirects, signal)
    if (signal?.aborted) {
      return { ...empty, errorMessage: 'aborted' }
    }

    const postDetection = postResult.errorMessage
      ? []
      : detectProtocol({
          wwwAuthenticate: postResult.wwwAuthenticate,
          paymentRequired: postResult.paymentRequired,
          responseBody: postResult.responseBody,
        })

    result.postFallback = {
      attempted: true,
      httpStatus: postResult.httpStatus,
      detection: postDetection,
    }

    // If POST yielded 402 + valid protocol detection, promote it
    if (postResult.httpStatus === 402 && postDetection.some(d => d.valid)) {
      result.httpStatus = postResult.httpStatus
      result.responseTimeMs = postResult.responseTimeMs
      result.methodUsed = 'POST'
      result.wwwAuthenticate = postResult.wwwAuthenticate
      result.paymentRequired = postResult.paymentRequired
      result.responseBody = postResult.responseBody
      result.detection = postDetection
    }
  }

  return result
}

function makeFetchSignal(timeoutMs, signal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal
}

/**
 * Fetch a URL with optional redirect following, SSRF checks on each hop,
 * and HEAD-then-GET fallback for GET method.
 */
async function fetchWithRedirects(startUrl, method, body, timeoutMs, followRedirects, maxRedirects, signal = null) {
  let currentUrl = startUrl
  let redirectCount = 0

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (signal?.aborted) {
      return { errorMessage: 'aborted', httpStatus: null, responseTimeMs: null, finalUrl: currentUrl, redirectCount, wwwAuthenticate: null, paymentRequired: null, responseBody: null }
    }

    // SSRF check on redirect hops (first hop already checked by caller)
    if (hop > 0) {
      if (isBlockedScheme(currentUrl)) {
        return { errorMessage: 'blocked: redirect to non-http(s) scheme' }
      }
      const blockReason = await resolveAndCheck(currentUrl, { timeoutMs, signal })
      if (signal?.aborted) {
        return { errorMessage: 'aborted', httpStatus: null, responseTimeMs: null, finalUrl: currentUrl, redirectCount, wwwAuthenticate: null, paymentRequired: null, responseBody: null }
      }
      if (blockReason) {
        return { errorMessage: blockReason }
      }
    }

    let result
    try {
      result = await doFetch(currentUrl, method, body, timeoutMs, signal)
    } catch (err) {
      if (signal?.aborted) {
        return { errorMessage: 'aborted', httpStatus: null, responseTimeMs: null, finalUrl: currentUrl, redirectCount, wwwAuthenticate: null, paymentRequired: null, responseBody: null }
      }
      const errorMessage = (err.name === 'TimeoutError' || err.code === 'ABORT_ERR')
        ? 'timeout'
        : err.message
      return { errorMessage, httpStatus: null, responseTimeMs: null, finalUrl: currentUrl, redirectCount, wwwAuthenticate: null, paymentRequired: null, responseBody: null }
    }

    if (signal?.aborted) {
      result.cancel?.()
      return { errorMessage: 'aborted', httpStatus: null, responseTimeMs: null, finalUrl: currentUrl, redirectCount, wwwAuthenticate: null, paymentRequired: null, responseBody: null }
    }

    // Handle redirects
    if (followRedirects && [301, 302, 307, 308].includes(result.httpStatus)) {
      result.cancel?.()
      const location = result.headers.get('location')
      if (!location) {
        return { errorMessage: `Redirect ${result.httpStatus} with no Location header`, httpStatus: result.httpStatus, responseTimeMs: result.responseTimeMs, finalUrl: currentUrl, redirectCount, wwwAuthenticate: null, paymentRequired: null, responseBody: null }
      }
      try {
        currentUrl = new URL(location, currentUrl).href
      } catch {
        return { errorMessage: `Invalid redirect Location: ${location}`, httpStatus: result.httpStatus, responseTimeMs: result.responseTimeMs, finalUrl: currentUrl, redirectCount, wwwAuthenticate: null, paymentRequired: null, responseBody: null }
      }
      redirectCount++

      if (hop === maxRedirects) {
        return { errorMessage: `Too many redirects (>${maxRedirects})`, httpStatus: result.httpStatus, responseTimeMs: result.responseTimeMs, finalUrl: currentUrl, redirectCount, wwwAuthenticate: null, paymentRequired: null, responseBody: null }
      }
      continue
    }

    // Hosting-platform 402 error (e.g. Vercel DEPLOYMENT_DISABLED) is not an active paywall
    const hostingError = hostingErrorFor({ status: result.httpStatus, headers: result.headers })
    if (hostingError) {
      result.cancel?.()
      return {
        httpStatus: result.httpStatus,
        responseTimeMs: result.responseTimeMs,
        errorMessage: hostingError,
        finalUrl: currentUrl,
        redirectCount,
        wwwAuthenticate: null,
        paymentRequired: null,
        responseBody: null,
      }
    }

    // Non-redirect response — extract headers + optional body
    const wwwAuthenticate = result.headers.get('www-authenticate')
    const paymentRequired = result.headers.get('payment-required')

    // Capture response body on HTTP 402 (for x402 V1 fallback when PAYMENT-REQUIRED is absent or non-standard, and for diagnostics)
    let responseBody = null
    if (result.httpStatus === 402 && result.hasBody) {
      try {
        responseBody = await result.text()
        if (responseBody.length > MAX_BODY_SIZE) responseBody = null
      } catch {
        result.cancel?.()
        responseBody = null
      }
      if (signal?.aborted) {
        return { errorMessage: 'aborted', httpStatus: null, responseTimeMs: null, finalUrl: currentUrl, redirectCount, wwwAuthenticate: null, paymentRequired: null, responseBody: null }
      }
    } else {
      result.cancel?.()
    }

    return {
      httpStatus: result.httpStatus,
      responseTimeMs: result.responseTimeMs,
      errorMessage: null,
      finalUrl: currentUrl,
      redirectCount,
      wwwAuthenticate,
      paymentRequired,
      responseBody,
    }
  }

  return { errorMessage: 'Unexpected state in redirect loop' }
}

/**
 * Execute a single HTTP fetch. For GET method, tries HEAD first;
 * falls back to GET if HEAD doesn't return 402.
 */
async function doFetch(url, method, body, timeoutMs, signal = null) {
  const baseHeaders = { 'ngrok-skip-browser-warning': 'true' }
  const upperMethod = String(method || 'GET').trim().toUpperCase()

  if (signal?.aborted) {
    throw Object.assign(new Error('aborted'), { name: 'AbortError' })
  }

  if (upperMethod === 'POST' || upperMethod === 'PUT') {
    const start = Date.now()
    const headers = {
      ...baseHeaders,
      'Content-Type': 'application/json',
    }
    if (upperMethod === 'POST') {
      // Fresh per-attempt idempotency key for unpaid POST probes (required by Stripe-backed
      // MPP endpoints that enforce Idempotency-Key before returning HTTP 402).
      headers['Idempotency-Key'] = `402index-probe-${randomUUID()}`
    }
    const res = await fetch(url, {
      method: upperMethod,
      headers,
      body: body ?? '{}',
      signal: makeFetchSignal(timeoutMs, signal),
      redirect: 'manual',
    })
    return {
      httpStatus: res.status,
      responseTimeMs: Date.now() - start,
      headers: res.headers,
      text: () => res.text(),
      cancel: () => res.body?.cancel?.().catch?.(() => {}),
      hasBody: true,
    }
  }

  if (upperMethod === 'DELETE') {
    const start = Date.now()
    const res = await fetch(url, {
      method: 'DELETE',
      headers: baseHeaders,
      signal: makeFetchSignal(timeoutMs, signal),
      redirect: 'manual',
    })
    return {
      httpStatus: res.status,
      responseTimeMs: Date.now() - start,
      headers: res.headers,
      text: () => res.text(),
      cancel: () => res.body?.cancel?.().catch?.(() => {}),
      hasBody: true,
    }
  }

  // GET method: try HEAD first
  const startHead = Date.now()
  const headRes = await fetch(url, {
    method: 'HEAD',
    headers: baseHeaders,
    signal: makeFetchSignal(timeoutMs, signal),
    redirect: 'manual',
  })

  // If HEAD returns 402 or a redirect, use it directly
  if (headRes.status === 402 || [301, 302, 307, 308].includes(headRes.status)) {
    return {
      httpStatus: headRes.status,
      responseTimeMs: Date.now() - startHead,
      headers: headRes.headers,
      text: () => headRes.text(),
      cancel: () => headRes.body?.cancel?.().catch?.(() => {}),
      hasBody: false, // HEAD responses have no body
    }
  }

  // Discard unread HEAD response body before GET fallback or abort
  headRes.body?.cancel?.().catch?.(() => {})

  if (signal?.aborted) {
    throw Object.assign(new Error('aborted'), { name: 'AbortError' })
  }

  // HEAD didn't return 402 — fallback to GET
  const startGet = Date.now()
  const getRes = await fetch(url, {
    method: 'GET',
    headers: baseHeaders,
    signal: makeFetchSignal(timeoutMs, signal),
    redirect: 'manual',
  })

  return {
    httpStatus: getRes.status,
    responseTimeMs: Date.now() - startGet,
    headers: getRes.headers,
    text: () => getRes.text(),
    cancel: () => getRes.body?.cancel?.().catch?.(() => {}),
    hasBody: true,
  }
}
