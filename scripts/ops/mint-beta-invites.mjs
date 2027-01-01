#!/usr/bin/env node

import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'

function redactSecret(text, secret) {
  let out = String(text ?? '')
  if (typeof secret === 'string' && secret.trim().length > 0) {
    out = out.split(secret).join('[REDACTED]').split(secret.trim()).join('[REDACTED]')
  }
  out = out.replace(/\bbeta_[A-Za-z0-9_-]+/g, '[REDACTED]')
  out = out.replace(/\b402a_[A-Za-z0-9_-]+/g, '[REDACTED]')
  return out
}

function resolveRouterTarget(env = process.env) {
  const rawUrl = (env.ROUTER_INTERNAL_URL || env.ROUTER_PUBLIC_URL || '').trim().replace(/\/+$/, '')
  if (!rawUrl) {
    throw new Error('Set ROUTER_INTERNAL_URL or ROUTER_PUBLIC_URL to mint closed-beta invites')
  }
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('ROUTER_INTERNAL_URL / ROUTER_PUBLIC_URL is not a valid URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Router URL must use http: or https:')
  }
  const secret = (env.ROUTER_ADMIN_SECRET || env.ROUTER_INTERNAL_SECRET || '').trim()
  if (!secret) {
    throw new Error('Set ROUTER_ADMIN_SECRET or ROUTER_INTERNAL_SECRET to authenticate to /internal/beta/invites')
  }
  return { baseUrl: rawUrl, secret }
}

/**
 * Mint single-use $5 closed-beta invite codes strictly over HTTP via POST /internal/beta/invites.
 * Never opens SQLite directly.
 */
export async function mintBetaInvites({
  count = 1,
  creditMicros,
  maxPriceMicros,
  excludedHost,
  expiresInDays,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const { baseUrl, secret } = resolveRouterTarget(env)
  const payload = { count }
  if (creditMicros !== undefined) payload.credit_micros = creditMicros
  if (maxPriceMicros !== undefined) payload.max_price_micros = maxPriceMicros
  if (excludedHost !== undefined && excludedHost !== null && excludedHost !== '') {
    payload.excluded_host = excludedHost
  }
  if (expiresInDays !== undefined) payload.expires_in_days = expiresInDays

  let res
  let rawText
  try {
    res = await fetchImpl(`${baseUrl}/internal/beta/invites`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    rawText = await res.text()
  } catch (err) {
    throw new Error(`Failed to call /internal/beta/invites: ${redactSecret(err?.message || err, secret)}`)
  }

  let parsed = null
  if (rawText.trim()) {
    try {
      parsed = JSON.parse(rawText)
    } catch {
      parsed = null
    }
  }
  if (!res.ok || !parsed || parsed.ok !== true) {
    const detail = parsed?.error || redactSecret(rawText, secret) || `HTTP ${res.status}`
    throw new Error(`POST /internal/beta/invites failed (${res.status}): ${redactSecret(detail, secret)}`)
  }
  return parsed
}

function parseCliArgs(argv) {
  const opts = { count: 1, json: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') {
      opts.json = true
    } else if (arg === '--count') {
      opts.count = Number(argv[++i])
    } else if (arg === '--credit-micros') {
      opts.creditMicros = Number(argv[++i])
    } else if (arg === '--max-price-micros') {
      opts.maxPriceMicros = Number(argv[++i])
    } else if (arg === '--excluded-host') {
      opts.excludedHost = argv[++i]
    } else if (arg === '--expires-in-days') {
      opts.expiresInDays = Number(argv[++i])
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else {
      throw new Error(`Unknown flag: ${arg}`)
    }
  }
  return opts
}

let isMain = false
try {
  isMain = Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
} catch {
  isMain = false
}

if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2))
    if (opts.help) {
      process.stdout.write(
        'Usage: node scripts/ops/mint-beta-invites.mjs [--count 1..100] [--excluded-host <domain>] [--expires-in-days <n>] [--credit-micros <n>] [--max-price-micros <n>] [--json]\n'
      )
      process.exit(0)
    }
    const result = await mintBetaInvites(opts)
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else {
      for (const code of result.codes) {
        process.stdout.write(`${code}\n`)
      }
    }
  } catch (err) {
    process.stderr.write(`Error: ${err?.message || String(err)}\n`)
    process.exit(1)
  }
}
