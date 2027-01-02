import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { readCredentials } from './config-merge.mjs'

function readCliVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.1.0'
  } catch {
    return '0.1.0'
  }
}

export const CLI_VERSION = readCliVersion()
export const CLI_USER_AGENT = `402index-cli/${CLI_VERSION}`
export const DEFAULT_BASE_URL = 'https://402index.io'
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024 // 5 MiB

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

export function validateBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Base URL must be a non-empty string')
  }
  let parsed
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new Error(`Invalid base URL: ${rawUrl}`)
  }

  if (parsed.username || parsed.password) {
    throw new Error('Base URL must not contain embedded credentials')
  }

  if (parsed.protocol === 'https:') {
    // allowed
  } else if (parsed.protocol === 'http:') {
    const host = parsed.hostname.toLowerCase()
    if (!LOOPBACK_HOSTS.has(host)) {
      throw new Error(`Insecure non-HTTPS base URL rejected (only loopback HTTP is allowed): ${parsed.origin}`)
    }
  } else {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}" (expected https:)`)
  }

  const normalized = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
  return normalized
}

export function redactSecrets(text, extraSecret) {
  if (typeof text !== 'string') return text
  let out = text
  if (typeof extraSecret === 'string' && extraSecret.length > 0) {
    out = out.split(extraSecret).join('[REDACTED]')
  }
  // Redact 402a_* master account tokens, 402r_* legacy tokens, beta_* invite codes, and vk_<id>.<macaroon> tokens
  out = out.replace(/\b402a_[A-Za-z0-9_-]+/g, '[REDACTED_ACCOUNT_TOKEN]')
  out = out.replace(/\b402r_[A-Za-z0-9_-]+/g, '[REDACTED_TOKEN]')
  out = out.replace(/\bbeta_[A-Za-z0-9_-]+/g, '[REDACTED_INVITE_CODE]')
  out = out.replace(/\bvk_[A-Za-z0-9_-]+\.[A-Za-z0-9_+/=-]+/g, '[REDACTED_TOKEN]')
  // Redact Authorization Bearer values
  out = out.replace(/(Bearer\s+)[^\s"',;}\]]+/gi, '$1[REDACTED]')
  // Redact Zaprite webhook path tokens and checkout #access= fragments
  out = out.replace(/\/webhooks\/zaprite\/[^/\s?"'#]+/gi, '/webhooks/zaprite/[REDACTED]')
  out = out.replace(/#access=[^&\s"'<>]+/gi, '#access=[REDACTED]')
  return out
}

function redactDeep(value, extraSecret) {
  if (typeof value === 'string') return redactSecrets(value, extraSecret)
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, extraSecret))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactDeep(v, extraSecret)
    }
    return out
  }
  return value
}

export function resolveCredential({ apiKey, env = process.env, homeDir = homedir() } = {}) {
  if (typeof apiKey === 'string' && apiKey.trim()) {
    return apiKey.trim()
  }
  if (typeof env?.INDEX402_API_KEY === 'string' && env.INDEX402_API_KEY.trim()) {
    return env.INDEX402_API_KEY.trim()
  }
  const stored = readCredentials(homeDir)
  if (stored && typeof stored.api_key === 'string' && stored.api_key.trim()) {
    return stored.api_key.trim()
  }
  return null
}

export async function readBoundedText(response, maxBytes = DEFAULT_MAX_BYTES) {
  const cl = response.headers?.get?.('content-length')
  if (cl !== null && cl !== undefined && cl !== '') {
    const expected = Number(cl)
    if (Number.isFinite(expected) && expected > maxBytes) {
      await response.body?.cancel?.().catch(() => {})
      throw new Error(`Response exceeded maximum size limit (${maxBytes} bytes)`)
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = value instanceof Uint8Array ? value : Buffer.from(value)
        total += chunk.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error(`Response exceeded maximum size limit (${maxBytes} bytes)`)
        }
        chunks.push(chunk)
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // ignore
      }
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`Response exceeded maximum size limit (${maxBytes} bytes)`)
  }
  return text
}

function resolveAuthAndBaseUrl({
  baseUrl,
  token,
  env = process.env,
  homeDir = homedir(),
  requireAuth = true,
} = {}) {
  const hasExplicitBaseUrl = baseUrl !== undefined

  // 1. Explicit token passed by caller (never inherits stored.base_url)
  if (token !== undefined) {
    const resolvedToken = typeof token === 'string' && token.trim() ? token.trim() : null
    if (requireAuth && !resolvedToken) {
      throw new Error(
        'Not authenticated. Run `npx 402index init` to authenticate, or set INDEX402_API_KEY.'
      )
    }
    return {
      token: resolvedToken,
      baseUrl: validateBaseUrl(hasExplicitBaseUrl ? baseUrl : DEFAULT_BASE_URL),
    }
  }

  // 2. Environment INDEX402_API_KEY (never inherits stored.base_url)
  if (typeof env?.INDEX402_API_KEY === 'string' && env.INDEX402_API_KEY.trim()) {
    return {
      token: env.INDEX402_API_KEY.trim(),
      baseUrl: validateBaseUrl(hasExplicitBaseUrl ? baseUrl : DEFAULT_BASE_URL),
    }
  }

  // 3. Unauthenticated request (never reads credentials.json)
  if (!requireAuth) {
    return {
      token: null,
      baseUrl: validateBaseUrl(hasExplicitBaseUrl ? baseUrl : DEFAULT_BASE_URL),
    }
  }

  // 4. Stored ~/.402index/credentials.json auth (coupled with stored.base_url)
  const stored = readCredentials(homeDir)
  const resolvedToken =
    stored && typeof stored.api_key === 'string' && stored.api_key.trim()
      ? stored.api_key.trim()
      : null
  if (!resolvedToken) {
    throw new Error(
      'Not authenticated. Run `npx 402index init` to authenticate, or set INDEX402_API_KEY.'
    )
  }

  const storedBase =
    stored.base_url !== undefined && stored.base_url !== null
      ? validateBaseUrl(stored.base_url)
      : DEFAULT_BASE_URL

  if (!hasExplicitBaseUrl) {
    return {
      token: resolvedToken,
      baseUrl: storedBase,
    }
  }

  const overrideBase = validateBaseUrl(baseUrl)
  const storedOrigin = new URL(storedBase).origin
  const overrideOrigin = new URL(overrideBase).origin
  if (overrideOrigin !== storedOrigin) {
    throw new Error(
      `Refusing to send stored credentials for ${storedOrigin} to different origin ${overrideOrigin}. Set INDEX402_API_KEY or re-run \`402index init --base-url ${overrideBase}\`.`
    )
  }

  return {
    token: resolvedToken,
    baseUrl: overrideBase,
  }
}

export async function apiRequest({
  baseUrl,
  method = 'GET',
  path,
  query,
  body,
  headers = {},
  token,
  env = process.env,
  homeDir = homedir(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  fetchImpl = globalThis.fetch,
  requireAuth = true,
}) {
  const { token: resolvedToken, baseUrl: normalizedBase } = resolveAuthAndBaseUrl({
    baseUrl,
    token,
    env,
    homeDir,
    requireAuth,
  })

  const url = new URL(`${normalizedBase}${path}`)
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v))
      }
    }
  }

  const reqHeaders = {
    Accept: 'application/json',
    'User-Agent': CLI_USER_AGENT,
    ...headers,
  }
  if (resolvedToken) {
    reqHeaders.Authorization = `Bearer ${resolvedToken}`
  }
  let serializedBody
  if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json'
    serializedBody = JSON.stringify(body)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()

  let response
  try {
    response = await fetchImpl(url.toString(), {
      method,
      headers: reqHeaders,
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      redirect: 'error',
      signal: controller.signal,
    })
  } catch (err) {
    const safeMsg = redactSecrets(err?.message || String(err), resolvedToken)
    const wrapped = new Error(`Request failed (${method} ${path}): ${safeMsg}`)
    wrapped.code = err?.name === 'AbortError' ? 'ETIMEDOUT' : 'NETWORK_ERROR'
    throw wrapped
  } finally {
    clearTimeout(timer)
  }

  let rawText
  try {
    rawText = await readBoundedText(response, maxBytes)
  } catch (err) {
    throw new Error(redactSecrets(err?.message || String(err), resolvedToken))
  }

  let parsed = null
  if (rawText.trim()) {
    try {
      parsed = JSON.parse(rawText)
    } catch {
      parsed = null
    }
  }

  if (!response.ok) {
    const safeBody = parsed !== null ? redactDeep(parsed, resolvedToken) : redactSecrets(rawText, resolvedToken)
    const detail =
      safeBody && typeof safeBody === 'object'
        ? safeBody.detail || safeBody.error_description || safeBody.error || `HTTP ${response.status}`
        : safeBody || `HTTP ${response.status}`
    const err = new Error(redactSecrets(`API error ${response.status}: ${detail}`, resolvedToken))
    err.status = response.status
    err.body = safeBody
    throw err
  }

  if (parsed === null) {
    throw new Error(`Expected JSON response from ${method} ${path}`)
  }
  return parsed
}

export async function searchServices({
  baseUrl,
  query,
  capability,
  protocol,
  privacyTier,
  maxUsd,
  limit,
  token,
  env,
  homeDir,
  fetchImpl,
  timeoutMs,
}) {
  return apiRequest({
    baseUrl,
    method: 'GET',
    path: '/v1/discover',
    query: {
      q: query,
      capability,
      protocol,
      privacy_tier: privacyTier,
      max_price_usd: maxUsd,
      limit,
    },
    token,
    env,
    homeDir,
    fetchImpl,
    timeoutMs,
    requireAuth: true,
  })
}

export async function quoteCapability({
  baseUrl,
  capability,
  serviceId,
  params,
  input,
  maxUsd,
  token,
  env,
  homeDir,
  fetchImpl,
  timeoutMs,
}) {
  const hasCapability = capability !== undefined
  const hasServiceId = serviceId !== undefined
  if (hasCapability === hasServiceId) {
    throw new Error('quote requires either a capability/slug or --service-id, not both')
  }
  if (hasCapability && (typeof capability !== 'string' || !capability.trim())) {
    throw new Error('quote requires a non-empty capability or slug')
  }
  if (hasServiceId && (typeof serviceId !== 'string' || !serviceId.trim())) {
    throw new Error('quote requires a non-empty --service-id')
  }
  if (params !== undefined && input !== undefined) {
    throw new Error('Provide either --params or --input, not both')
  }
  if (params !== undefined && (params === null || typeof params !== 'object')) {
    throw new Error('--params must be a JSON object or array')
  }

  const body = hasServiceId ? { service_id: serviceId.trim() } : { capability: capability.trim() }
  if (params !== undefined) body.params = params
  if (input !== undefined) body.input = input
  if (maxUsd !== undefined) body.max_price_usd = maxUsd

  return apiRequest({
    baseUrl,
    method: 'POST',
    path: '/v1/quote',
    body,
    token,
    env,
    homeDir,
    fetchImpl,
    timeoutMs,
    requireAuth: true,
  })
}

export async function routeCanonical({
  baseUrl,
  slug,
  params,
  maxUsd,
  idempotencyKey,
  token,
  env,
  homeDir,
  fetchImpl,
  timeoutMs,
}) {
  if (!slug || typeof slug !== 'string') {
    throw new Error('route requires a canonical route slug')
  }
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new Error('route requires --params as a JSON object')
  }

  // Send --params FLAT at top level, merging max_price_usd when provided
  const body = { ...params }
  if (maxUsd !== undefined) {
    body.max_price_usd = maxUsd
  }

  const headers = {}
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey
  }

  return apiRequest({
    baseUrl,
    method: 'POST',
    path: `/v1/route/${encodeURIComponent(slug)}`,
    body,
    headers,
    token,
    env,
    homeDir,
    fetchImpl,
    timeoutMs,
    requireAuth: true,
  })
}

export async function invokeCapability({
  baseUrl,
  capability,
  serviceId,
  params,
  input,
  maxUsd,
  idempotencyKey,
  token,
  env,
  homeDir,
  fetchImpl,
  timeoutMs,
}) {
  const hasCapability = capability !== undefined
  const hasServiceId = serviceId !== undefined
  if (hasCapability === hasServiceId) {
    throw new Error('invoke requires either a capability/slug or --service-id, not both')
  }
  if (hasCapability && (typeof capability !== 'string' || !capability.trim())) {
    throw new Error('invoke requires a non-empty capability or slug')
  }
  if (hasServiceId && (typeof serviceId !== 'string' || !serviceId.trim())) {
    throw new Error('invoke requires a non-empty --service-id')
  }
  if (params !== undefined && input !== undefined) {
    throw new Error('Provide either --params or --input, not both')
  }
  if (params !== undefined && (params === null || typeof params !== 'object')) {
    throw new Error('--params must be a JSON object or array')
  }

  const body = hasServiceId ? { service_id: serviceId.trim() } : { capability: capability.trim() }
  if (params !== undefined) body.params = params
  if (input !== undefined) body.input = input
  if (maxUsd !== undefined) body.max_price_usd = maxUsd

  const headers = {}
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey
  }

  return apiRequest({
    baseUrl,
    method: 'POST',
    path: '/v1/invoke',
    body,
    headers,
    token,
    env,
    homeDir,
    fetchImpl,
    timeoutMs,
    requireAuth: true,
  })
}

export async function getBalance({
  baseUrl,
  token,
  env,
  homeDir,
  fetchImpl,
  timeoutMs,
}) {
  return apiRequest({
    baseUrl,
    method: 'GET',
    path: '/v1/account/balance',
    token,
    env,
    homeDir,
    fetchImpl,
    timeoutMs,
    requireAuth: true,
  })
}

export async function getReceiptProof({
  baseUrl,
  seq,
  token,
  env,
  homeDir,
  fetchImpl,
  timeoutMs,
}) {
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new Error('Receipt sequence number must be a positive integer')
  }
  return apiRequest({
    baseUrl,
    method: 'GET',
    path: `/v1/receipts/${encodeURIComponent(String(seq))}/proof`,
    token,
    env,
    homeDir,
    fetchImpl,
    timeoutMs,
    requireAuth: true,
  })
}

export async function createZapriteTopup({
  baseUrl,
  packId,
  amountUsd,
  paymentMethod,
  includeQuote,
  idempotencyKey,
  token,
  env,
  homeDir,
  fetchImpl,
  timeoutMs,
}) {
  const hasPack = packId !== undefined && packId !== null
  const hasUsd = amountUsd !== undefined && amountUsd !== null
  if (hasPack === hasUsd) {
    throw new Error('Provide either --pack <pack_id> or --usd <int>, not both')
  }

  const body = {}
  if (hasPack) body.pack_id = packId
  if (hasUsd) body.amount_usd = amountUsd
  if (paymentMethod !== undefined) body.payment_method = paymentMethod
  if (includeQuote !== undefined) body.include_quote = Boolean(includeQuote)

  const headers = {}
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey
  }

  return apiRequest({
    baseUrl,
    method: 'POST',
    path: '/v1/billing/topup/zaprite',
    body,
    headers,
    token,
    env,
    homeDir,
    fetchImpl,
    timeoutMs,
    requireAuth: true,
  })
}

export async function getZapriteTopupStatus({
  baseUrl,
  orderId,
  token,
  env,
  homeDir,
  fetchImpl,
  timeoutMs,
}) {
  if (!orderId || typeof orderId !== 'string' || !orderId.trim()) {
    throw new Error('topup status requires an <order-id>')
  }
  return apiRequest({
    baseUrl,
    method: 'GET',
    path: `/v1/billing/topup/zaprite/${encodeURIComponent(orderId.trim())}`,
    token,
    env,
    homeDir,
    fetchImpl,
    timeoutMs,
    requireAuth: true,
  })
}
