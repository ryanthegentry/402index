import { spawn } from 'node:child_process'
import {
  CLI_USER_AGENT,
  DEFAULT_BASE_URL,
  readBoundedText,
  redactSecrets,
  validateBaseUrl,
} from './api.mjs'

const TERMINAL_OAUTH_ERRORS = new Set([
  'access_denied',
  'expired_token',
  'invalid_grant',
  'invalid_request',
])

const DEVICE_MAX_BYTES = 256 * 1024
const DEVICE_TIMEOUT_MS = 15_000

export function validateVerificationUri(rawUri, expectedBaseUrl) {
  if (typeof rawUri !== 'string' || !rawUri.trim()) {
    throw new Error('Device auth response missing verification_uri')
  }
  const normalizedBase = validateBaseUrl(expectedBaseUrl)
  const expected = new URL(normalizedBase)

  let uri
  try {
    uri = new URL(rawUri.trim())
  } catch {
    throw new Error(`Invalid verification URI returned by server: ${rawUri}`)
  }

  if (uri.username || uri.password) {
    throw new Error('Verification URI must not contain embedded credentials')
  }
  if (uri.origin !== expected.origin) {
    throw new Error(
      `Verification URI origin mismatch: expected ${expected.origin}, got ${uri.origin}`
    )
  }
  if (uri.pathname !== '/console/device') {
    throw new Error(
      `Verification URI path mismatch: expected /console/device, got ${uri.pathname}`
    )
  }
  return uri.toString()
}

export function openBrowser(url, {
  platform = process.platform,
  spawnImpl = spawn,
  isTty = Boolean(process.stdin.isTTY && process.stderr.isTTY),
  noBrowser = false,
  env = process.env,
} = {}) {
  const isCi = Boolean(env?.CI && env.CI !== '0' && env.CI !== 'false')
  if (noBrowser || !isTty || isCi) {
    return false
  }

  let cmd
  let args
  if (platform === 'darwin') {
    cmd = 'open'
    args = [url]
  } else if (platform === 'win32') {
    cmd = 'rundll32'
    args = ['url.dll,FileProtocolHandler', url]
  } else {
    cmd = 'xdg-open'
    args = [url]
  }

  try {
    const child = spawnImpl(cmd, args, {
      shell: false,
      detached: true,
      stdio: 'ignore',
    })
    child?.on?.('error', () => {
      // Best-effort browser open; URL is already printed to stderr
    })
    child?.unref?.()
    return true
  } catch {
    return false
  }
}

function parseRetryAfterMs(headerVal, now) {
  if (!headerVal || typeof headerVal !== 'string') return null
  const trimmed = headerVal.trim()
  if (/^\d+$/.test(trimmed)) {
    return Math.min(300_000, Number(trimmed) * 1000)
  }
  const dateMs = Date.parse(trimmed)
  if (Number.isFinite(dateMs)) {
    return Math.min(300_000, Math.max(0, dateMs - now))
  }
  return null
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    t.unref?.()
  })
}

async function postDeviceJson({ url, body, fetchImpl, timeoutMs }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': CLI_USER_AGENT,
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: controller.signal,
    })
    const text = await readBoundedText(res, DEVICE_MAX_BYTES)
    let data = null
    if (text.trim()) {
      try {
        data = JSON.parse(text)
      } catch {
        data = null
      }
    }
    return { status: res.status, headers: res.headers, data, text }
  } catch (err) {
    throw new Error(`Device auth request failed: ${redactSecrets(err?.message || String(err))}`)
  } finally {
    clearTimeout(timer)
  }
}

function format503Error() {
  return new Error(
    'Device authorization is temporarily unavailable (HTTP 503). ' +
      'Provision an API key in the console and re-run with `--api-key <token>` or set `INDEX402_API_KEY`.'
  )
}

export async function runDeviceAuth({
  baseUrl = DEFAULT_BASE_URL,
  fetchImpl = globalThis.fetch,
  sleepImpl = defaultSleep,
  nowMs = () => Date.now(),
  jitterMs = () => 250 + Math.floor(Math.random() * 250),
  stderr = process.stderr,
  noBrowser = false,
  isTty = Boolean(process.stdin.isTTY && process.stderr.isTTY),
  env = process.env,
  openBrowserImpl = openBrowser,
  timeoutMs = DEVICE_TIMEOUT_MS,
} = {}) {
  const normalizedBase = validateBaseUrl(baseUrl)

  // 1. Start device authorization
  const startRes = await postDeviceJson({
    url: `${normalizedBase}/v1/auth/device/start`,
    body: {},
    fetchImpl,
    timeoutMs,
  })

  if (startRes.status === 503) {
    throw format503Error()
  }
  if (startRes.status !== 200 || !startRes.data || typeof startRes.data !== 'object') {
    const detail = startRes.data?.error_description || startRes.data?.error || `HTTP ${startRes.status}`
    throw new Error(`Device authorization start failed (${startRes.status}): ${redactSecrets(String(detail))}`)
  }

  const {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: verificationUri,
    verification_uri_complete: verificationUriComplete,
    expires_in: expiresInRaw,
    interval: intervalRaw,
  } = startRes.data

  if (typeof deviceCode !== 'string' || !deviceCode.trim()) {
    throw new Error('Device authorization start response missing device_code')
  }
  if (typeof userCode !== 'string' || !userCode.trim()) {
    throw new Error('Device authorization start response missing user_code')
  }

  const rawTargetUri = verificationUriComplete || verificationUri
  const verifiedUrl = validateVerificationUri(rawTargetUri, normalizedBase)
  if (verificationUri) {
    validateVerificationUri(verificationUri, normalizedBase)
  }

  const expiresIn = Number.isFinite(Number(expiresInRaw)) && Number(expiresInRaw) > 0
    ? Number(expiresInRaw)
    : 600
  let intervalSec = Number.isFinite(Number(intervalRaw)) && Number(intervalRaw) >= 1
    ? Math.min(60, Math.floor(Number(intervalRaw)))
    : 5

  const deadlineMs = nowMs() + expiresIn * 1000

  stderr.write('\n402 Index Device Authorization\n')
  stderr.write(`  Code: ${userCode}\n`)
  stderr.write(`  URL:  ${verifiedUrl}\n`)

  const opened = openBrowserImpl(verifiedUrl, { isTty, noBrowser, env })
  if (opened) {
    stderr.write('Opened browser for approval. Waiting for confirmation...\n')
  } else {
    stderr.write('Open the URL above in your browser to approve this device. Waiting...\n')
  }

  // 2. Poll until approved, denied, expired, or fatal error
  let nextWaitMs = intervalSec * 1000 + Math.max(250, Number(jitterMs()) || 250)

  while (true) {
    const remaining = deadlineMs - nowMs()
    if (remaining <= 0) {
      throw new Error('Device authorization expired (expired_token). Re-run `npx 402index init`.')
    }

    const waitMs = Math.min(nextWaitMs, remaining)
    await sleepImpl(waitMs)

    if (nowMs() >= deadlineMs) {
      throw new Error('Device authorization expired (expired_token). Re-run `npx 402index init`.')
    }

    const pollRes = await postDeviceJson({
      url: `${normalizedBase}/v1/auth/device/poll`,
      body: { device_code: deviceCode },
      fetchImpl,
      timeoutMs,
    })

    if (pollRes.status === 503) {
      throw format503Error()
    }

    if (pollRes.status === 429) {
      const retryHeader = pollRes.headers?.get?.('retry-after')
      const retryMs = parseRetryAfterMs(retryHeader, nowMs())
      const jitter = Math.max(250, Number(jitterMs()) || 250)
      nextWaitMs = retryMs !== null && retryMs > 0 ? retryMs : intervalSec * 1000 + jitter
      continue
    }

    if (pollRes.status === 200 && pollRes.data && typeof pollRes.data.access_token === 'string' && pollRes.data.access_token.trim()) {
      const token = pollRes.data.access_token.trim()
      return {
        access_token: token,
        token_type: pollRes.data.token_type || 'Bearer',
        vk_id: pollRes.data.vk_id || null,
        account_id: pollRes.data.account_id || null,
      }
    }

    const errCode = typeof pollRes.data?.error === 'string' ? pollRes.data.error : ''
    const errDesc = typeof pollRes.data?.error_description === 'string'
      ? redactSecrets(pollRes.data.error_description)
      : errCode || `HTTP ${pollRes.status}`

    if (pollRes.status === 400 && errCode === 'authorization_pending') {
      const jitter = Math.max(250, Number(jitterMs()) || 250)
      nextWaitMs = intervalSec * 1000 + jitter
      continue
    }

    if (pollRes.status === 400 && errCode === 'slow_down') {
      // RFC 8628 §3.5: strictly increase polling interval by 5 seconds (capped at 60s)
      const serverInterval = Number.isFinite(Number(pollRes.data?.interval))
        ? Number(pollRes.data.interval)
        : intervalSec
      intervalSec = Math.min(60, Math.max(intervalSec, serverInterval) + 5)
      const jitter = Math.max(250, Number(jitterMs()) || 250)
      nextWaitMs = intervalSec * 1000 + jitter
      continue
    }

    if (TERMINAL_OAUTH_ERRORS.has(errCode)) {
      throw new Error(`Device authorization failed (${errCode}): ${errDesc}`)
    }

    throw new Error(`Device authorization poll error (${pollRes.status}): ${errDesc}`)
  }
}
