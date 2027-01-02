#!/usr/bin/env node

import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_BASE_URL,
  createZapriteTopup,
  getBalance,
  getReceiptProof,
  getZapriteTopupStatus,
  invokeCapability,
  quoteCapability,
  redactSecrets,
  routeCanonical,
  searchServices,
} from '../src/api.mjs'
import { runInit } from '../src/init.mjs'
import { verifyReceiptProof } from '../src/verify-receipt.mjs'

const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return pkg.version || '0.1.0'
  } catch {
    return '0.1.0'
  }
})()

const HELP_TEXT = `402index v${PKG_VERSION} — CLI for 402 Index (https://402index.io)

Usage:
  402index init [options]
      Authenticate via RFC 8628 device flow (or --api-key / INDEX402_API_KEY),
      save credentials to ~/.402index/credentials.json (0600), and merge
      https://402index.io/mcp + SKILL.md into user-home agent configs.
      Options:
        --client <name|all>   claude|cursor|codex|hermes|opencode|openclaw|all (repeatable/comma-separated)
        --yes                 Non-interactive confirmation
        --api-key <token>     Provision credential directly without browser device flow
        --invite <code>       Redeem a single-use closed-beta invite code (beta_...)
        --no-browser          Print verification URL instead of opening browser
        --base-url <url>      Override API base URL (default: https://402index.io)

  402index search [<query>] [--capability <slug>] [--protocol l402|x402|mpp|reseller] [--privacy-tier green|yellow|red] [--max-usd <n>] [--limit <n>]
      Search /v1/discover for canonical routes, wrappers, and paid APIs.

  402index quote (<capability-or-slug> | --service-id <id>) [--params '<json>' | --input '<text>'] [--max-usd <n>]
      Request a firm price quote from POST /v1/quote without settling payment.

  402index route <canonical-slug> --params '<json>' [--max-usd <n>] [--idempotency-key <key>]
      Invoke a canonical failover route (POST /v1/route/<slug>) with flat JSON params.
      Slugs: web-search, web-scrape, company-filings, compliance-check, crypto-market, doc-parse

  402index invoke (<capability-or-slug> | --service-id <id>) [--params '<json>' | --input '<text>'] [--max-usd <n>] [--idempotency-key <key>]
      Invoke a capability, wrapper slug, or direct service_id via POST /v1/invoke.

  402index balance
      Fetch account balance and key spend caps from GET /v1/account/balance.

  402index topup [--pack <pack_id> | --usd <int>] [--method lightning|bitcoin] [--wait] [--timeout <sec>] [--idempotency-key <key>] [--base-url <url>]
      Create a zero-PII Zaprite Bitcoin/Lightning/Stablecoin top-up order (and optionally wait for credit).
      Requires a master account token (402a_*, e.g. INDEX402_API_KEY="402a_..."); delegated vk_ keys are not permitted.

  402index topup status <order-id> [--base-url <url>]
      Check and reconcile the status of a Zaprite top-up order (requires master account token 402a_*).

  402index verify-receipt [<seq>] [--file <path|->] [--public-key-id <hex64>] [--pubkey <pem-path>]
      Verify an RFC 6962 Merkle + Ed25519 STH delivery receipt locally.
`

function parseArgs(argv, { valueFlags = new Set(), boolFlags = new Set(), repeatableFlags = new Set() } = {}) {
  const positionals = []
  const flags = {}
  let i = 0
  while (i < argv.length) {
    const arg = argv[i]
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=')
      const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg
      const inlineVal = eqIdx !== -1 ? arg.slice(eqIdx + 1) : null

      if (boolFlags.has(flagName)) {
        if (inlineVal !== null) {
          throw new Error(`Flag ${flagName} does not accept a value`)
        }
        flags[flagName] = true
        i += 1
        continue
      }
      if (valueFlags.has(flagName) || repeatableFlags.has(flagName)) {
        let val = inlineVal
        if (val === null) {
          if (i + 1 >= argv.length) {
            throw new Error(`Missing value for flag ${flagName}`)
          }
          val = argv[i + 1]
          i += 2
        } else {
          i += 1
        }
        if (repeatableFlags.has(flagName)) {
          if (!flags[flagName]) flags[flagName] = []
          flags[flagName].push(val)
        } else {
          flags[flagName] = val
        }
        continue
      }
      throw new Error(`Unknown flag: ${flagName}`)
    }
    if (arg === '-h' || arg === '-v') {
      flags[arg] = true
      i += 1
      continue
    }
    if (arg.startsWith('-') && arg !== '-') {
      throw new Error(`Unknown flag: ${arg}`)
    }
    positionals.push(arg)
    i += 1
  }
  return { positionals, flags }
}

function parseJsonObjectFlag(raw, flagName) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`Invalid JSON for ${flagName}: ${err.message}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${flagName} must be a JSON object`)
  }
  return parsed
}

function parseJsonObjectOrArrayFlag(raw, flagName) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`Invalid JSON for ${flagName}: ${err.message}`)
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`${flagName} must be a JSON object or array`)
  }
  return parsed
}

function parsePositiveNumberFlag(raw, flagName) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${flagName} must be a positive number`)
  }
  return n
}

function parsePositiveIntFlag(raw, flagName) {
  if (!/^[1-9]\d*$/.test(String(raw))) {
    throw new Error(`${flagName} must be a positive integer`)
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n)) {
    throw new Error(`${flagName} must be a safe positive integer`)
  }
  return n
}

async function readStdinText(stdin) {
  const chunks = []
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout
  const stderr = io.stderr || process.stderr
  const stdin = io.stdin || process.stdin
  const env = io.env || process.env
  const homeDir = io.homeDir || env.HOME || homedir()
  const fetchImpl = io.fetchImpl || globalThis.fetch

  const cmd = argv[0]
  const rest = argv.slice(1)

  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    stdout.write(HELP_TEXT)
    return 0
  }
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
    stdout.write(`${PKG_VERSION}\n`)
    return 0
  }

  const envBaseUrl = typeof env.INDEX402_BASE_URL === 'string' && env.INDEX402_BASE_URL.length > 0
    ? env.INDEX402_BASE_URL
    : undefined
  const resolveExplicitBaseUrl = (flags) => (
    flags['--base-url'] !== undefined ? flags['--base-url'] : envBaseUrl
  )

  try {
    if (cmd === 'init') {
      const { flags } = parseArgs(rest, {
        valueFlags: new Set(['--api-key', '--invite', '--base-url']),
        boolFlags: new Set(['--yes', '--no-browser', '--help']),
        repeatableFlags: new Set(['--client']),
      })
      if (flags['--help'] || flags['-h']) {
        stdout.write(HELP_TEXT)
        return 0
      }
      const summary = await runInit({
        clients: flags['--client'] || [],
        yes: Boolean(flags['--yes']),
        apiKey: flags['--api-key'],
        invite: flags['--invite'],
        noBrowser: Boolean(flags['--no-browser']),
        baseUrl: resolveExplicitBaseUrl(flags) ?? DEFAULT_BASE_URL,
        homeDir,
        env,
        stdin,
        stderr,
        fetchImpl,
      })
      stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
      return 0
    }

    if (cmd === 'search') {
      const { positionals, flags } = parseArgs(rest, {
        valueFlags: new Set(['--capability', '--protocol', '--privacy-tier', '--max-usd', '--limit', '--base-url']),
        boolFlags: new Set(['--help']),
      })
      if (flags['--help'] || flags['-h']) {
        stdout.write(HELP_TEXT)
        return 0
      }
      const protocol = flags['--protocol'] ? flags['--protocol'].toLowerCase() : undefined
      if (protocol && !['l402', 'x402', 'mpp', 'reseller'].includes(protocol)) {
        throw new Error('--protocol must be one of: l402, x402, mpp, reseller')
      }
      const privacyTier = flags['--privacy-tier'] !== undefined
        ? flags['--privacy-tier'].trim().toLowerCase()
        : undefined
      if (privacyTier !== undefined && !['green', 'yellow', 'red'].includes(privacyTier)) {
        throw new Error('--privacy-tier must be one of: green, yellow, red')
      }
      const maxUsd = flags['--max-usd'] !== undefined
        ? parsePositiveNumberFlag(flags['--max-usd'], '--max-usd')
        : undefined
      const limit = flags['--limit'] !== undefined
        ? parsePositiveIntFlag(flags['--limit'], '--limit')
        : undefined
      const query = positionals.length > 0 ? positionals.join(' ') : undefined

      const data = await searchServices({
        baseUrl: resolveExplicitBaseUrl(flags),
        query,
        capability: flags['--capability'],
        protocol,
        privacyTier,
        maxUsd,
        limit,
        env,
        homeDir,
        fetchImpl,
      })
      stdout.write(`${JSON.stringify(data, null, 2)}\n`)
      return 0
    }

    if (cmd === 'quote') {
      const { positionals, flags } = parseArgs(rest, {
        valueFlags: new Set(['--service-id', '--params', '--input', '--max-usd', '--base-url']),
        boolFlags: new Set(['--help']),
      })
      if (flags['--help'] || flags['-h']) {
        stdout.write(HELP_TEXT)
        return 0
      }
      const capability = positionals[0]
      const serviceId = flags['--service-id']
      if ((capability !== undefined) === (serviceId !== undefined)) {
        throw new Error('Usage: 402index quote (<capability-or-slug> | --service-id <id>) [--params \'<json>\' | --input \'<text>\'] [--max-usd <n>]')
      }
      if (flags['--params'] !== undefined && flags['--input'] !== undefined) {
        throw new Error('Provide either --params or --input, not both')
      }
      const params = flags['--params'] !== undefined
        ? parseJsonObjectOrArrayFlag(flags['--params'], '--params')
        : undefined
      const maxUsd = flags['--max-usd'] !== undefined
        ? parsePositiveNumberFlag(flags['--max-usd'], '--max-usd')
        : undefined

      const data = await quoteCapability({
        baseUrl: resolveExplicitBaseUrl(flags),
        capability,
        serviceId,
        params,
        input: flags['--input'],
        maxUsd,
        env,
        homeDir,
        fetchImpl,
      })
      stdout.write(`${JSON.stringify(data, null, 2)}\n`)
      return 0
    }

    if (cmd === 'route') {
      const { positionals, flags } = parseArgs(rest, {
        valueFlags: new Set(['--params', '--max-usd', '--idempotency-key', '--base-url']),
        boolFlags: new Set(['--help']),
      })
      if (flags['--help'] || flags['-h']) {
        stdout.write(HELP_TEXT)
        return 0
      }
      const slug = positionals[0]
      if (!slug || flags['--params'] === undefined) {
        throw new Error('Usage: 402index route <canonical-slug> --params \'<json>\' [--max-usd <n>] [--idempotency-key <key>]')
      }
      const params = parseJsonObjectFlag(flags['--params'], '--params')
      const maxUsd = flags['--max-usd'] !== undefined
        ? parsePositiveNumberFlag(flags['--max-usd'], '--max-usd')
        : undefined

      const data = await routeCanonical({
        baseUrl: resolveExplicitBaseUrl(flags),
        slug,
        params,
        maxUsd,
        idempotencyKey: flags['--idempotency-key'],
        env,
        homeDir,
        fetchImpl,
      })
      stdout.write(`${JSON.stringify(data, null, 2)}\n`)
      return 0
    }

    if (cmd === 'invoke') {
      const { positionals, flags } = parseArgs(rest, {
        valueFlags: new Set(['--service-id', '--params', '--input', '--max-usd', '--idempotency-key', '--base-url']),
        boolFlags: new Set(['--help']),
      })
      if (flags['--help'] || flags['-h']) {
        stdout.write(HELP_TEXT)
        return 0
      }
      const capability = positionals[0]
      const serviceId = flags['--service-id']
      if ((capability !== undefined) === (serviceId !== undefined)) {
        throw new Error('Usage: 402index invoke (<capability-or-slug> | --service-id <id>) [--params \'<json>\' | --input \'<text>\'] [--max-usd <n>] [--idempotency-key <key>]')
      }
      if (flags['--params'] !== undefined && flags['--input'] !== undefined) {
        throw new Error('Provide either --params or --input, not both')
      }
      const params = flags['--params'] !== undefined
        ? parseJsonObjectOrArrayFlag(flags['--params'], '--params')
        : undefined
      const maxUsd = flags['--max-usd'] !== undefined
        ? parsePositiveNumberFlag(flags['--max-usd'], '--max-usd')
        : undefined

      const data = await invokeCapability({
        baseUrl: resolveExplicitBaseUrl(flags),
        capability,
        serviceId,
        params,
        input: flags['--input'],
        maxUsd,
        idempotencyKey: flags['--idempotency-key'],
        env,
        homeDir,
        fetchImpl,
      })
      stdout.write(`${JSON.stringify(data, null, 2)}\n`)
      return 0
    }

    if (cmd === 'balance') {
      const { flags } = parseArgs(rest, {
        valueFlags: new Set(['--base-url']),
        boolFlags: new Set(['--help']),
      })
      if (flags['--help'] || flags['-h']) {
        stdout.write(HELP_TEXT)
        return 0
      }
      const data = await getBalance({
        baseUrl: resolveExplicitBaseUrl(flags),
        env,
        homeDir,
        fetchImpl,
      })
      stdout.write(`${JSON.stringify(data, null, 2)}\n`)
      return 0
    }

    if (cmd === 'topup') {
      if (rest[0] === 'status') {
        const { positionals, flags } = parseArgs(rest.slice(1), {
          valueFlags: new Set(['--base-url']),
          boolFlags: new Set(['--help']),
        })
        if (flags['--help'] || flags['-h']) {
          stdout.write(HELP_TEXT)
          return 0
        }
        const orderId = positionals[0]
        if (!orderId) {
          throw new Error('Usage: 402index topup status <order-id> [--base-url <url>]')
        }
        const data = await getZapriteTopupStatus({
          baseUrl: resolveExplicitBaseUrl(flags),
          orderId,
          env,
          homeDir,
          fetchImpl,
        })
        stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        return 0
      }

      const { flags } = parseArgs(rest, {
        valueFlags: new Set(['--pack', '--usd', '--method', '--timeout', '--idempotency-key', '--base-url']),
        boolFlags: new Set(['--wait', '--help']),
      })
      if (flags['--help'] || flags['-h']) {
        stdout.write(HELP_TEXT)
        return 0
      }
      const packId = flags['--pack']
      const amountUsd = flags['--usd'] !== undefined
        ? parsePositiveIntFlag(flags['--usd'], '--usd')
        : undefined
      if ((packId !== undefined) === (amountUsd !== undefined)) {
        throw new Error('Usage: 402index topup [--pack <pack_id> | --usd <int>] [--method lightning|bitcoin] [--wait] [--timeout <sec>] [--idempotency-key <key>]')
      }
      const paymentMethod = flags['--method'] ? flags['--method'].toLowerCase() : undefined
      if (paymentMethod && paymentMethod !== 'lightning' && paymentMethod !== 'bitcoin') {
        throw new Error('--method must be "lightning" or "bitcoin"')
      }
      const timeoutSec = flags['--timeout'] !== undefined
        ? parsePositiveIntFlag(flags['--timeout'], '--timeout')
        : 1800

      const baseUrl = resolveExplicitBaseUrl(flags)
      const order = await createZapriteTopup({
        baseUrl,
        packId,
        amountUsd,
        paymentMethod,
        idempotencyKey: flags['--idempotency-key'],
        env,
        homeDir,
        fetchImpl,
      })

      if (!flags['--wait']) {
        stdout.write(`${JSON.stringify(order, null, 2)}\n`)
        return 0
      }

      // Emit checkout_url (and quote.payment_url if present) to stderr BEFORE polling so stdout stays a single JSON doc
      if (order.checkout_url) {
        stderr.write(`Checkout URL: ${order.checkout_url}\n`)
      }
      if (order.quote?.payment_url) {
        stderr.write(`Payment URL (${order.quote.method || 'quote'}): ${order.quote.payment_url}\n`)
      }

      const terminalNonCredit = new Set(['expired', 'failed', 'over_cap_review', 'frozen_review'])
      if (order.status === 'credited') {
        stdout.write(`${JSON.stringify(order, null, 2)}\n`)
        return 0
      }
      if (terminalNonCredit.has(order.status)) {
        stdout.write(`${JSON.stringify(order, null, 2)}\n`)
        return 1
      }

      const orderId = order.reservation_id || order.zaprite_order_id
      const nowFn = typeof io.nowMs === 'function' ? io.nowMs : () => Date.now()
      const sleepFn = typeof io.sleep === 'function'
        ? io.sleep
        : (ms) => new Promise((resolve) => setTimeout(resolve, ms))
      const pollIntervalMs = Math.max(
        5_000,
        typeof io.pollIntervalMs === 'number' && Number.isFinite(io.pollIntervalMs)
          ? io.pollIntervalMs
          : 5_000
      )
      const deadlineMs = nowFn() + timeoutSec * 1000
      let latest = order

      while (nowFn() < deadlineMs) {
        await sleepFn(pollIntervalMs)
        latest = await getZapriteTopupStatus({
          baseUrl,
          orderId,
          env,
          homeDir,
          fetchImpl,
        })
        if (latest.status === 'credited') {
          stdout.write(`${JSON.stringify(latest, null, 2)}\n`)
          return 0
        }
        if (terminalNonCredit.has(latest.status)) {
          stdout.write(`${JSON.stringify(latest, null, 2)}\n`)
          return 1
        }
      }

      stderr.write(`Timed out waiting for top-up order ${orderId} after ${timeoutSec}s\n`)
      stdout.write(`${JSON.stringify({ ...latest, timed_out: true }, null, 2)}\n`)
      return 1
    }

    if (cmd === 'verify-receipt') {
      const { positionals, flags } = parseArgs(rest, {
        valueFlags: new Set(['--file', '--public-key-id', '--pubkey', '--base-url']),
        boolFlags: new Set(['--help']),
      })
      if (flags['--help'] || flags['-h']) {
        stdout.write(HELP_TEXT)
        return 0
      }

      const seqArg = positionals[0]
      const fileArg = flags['--file']
      if ((seqArg && fileArg) || (!seqArg && !fileArg)) {
        throw new Error('Usage: 402index verify-receipt [<seq> | --file <path|->] [--public-key-id <hex64>] [--pubkey <pem-path>]')
      }

      let proofObj
      if (fileArg) {
        const rawJson = fileArg === '-' ? await readStdinText(stdin) : readFileSync(fileArg, 'utf8')
        try {
          proofObj = JSON.parse(rawJson)
        } catch (err) {
          throw new Error(`Invalid receipt proof JSON: ${err.message}`)
        }
      } else {
        const seq = parsePositiveIntFlag(seqArg, 'seq')
        proofObj = await getReceiptProof({
          baseUrl: resolveExplicitBaseUrl(flags),
          seq,
          env,
          homeDir,
          fetchImpl,
        })
      }

      let publicKeyPem
      if (flags['--pubkey']) {
        publicKeyPem = readFileSync(flags['--pubkey'], 'utf8')
      }

      const result = verifyReceiptProof(proofObj, {
        publicKeyId: flags['--public-key-id'],
        publicKeyPem,
      })
      stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return result.valid ? 0 : 1
    }

    throw new Error(`Unknown command "${cmd}". Run \`402index --help\` for usage.`)
  } catch (err) {
    const safeMsg = redactSecrets(err?.message || String(err))
    stderr.write(`Error: ${safeMsg}\n`)
    if (cmd === 'topup' && err?.status === 403 && err?.body?.error === 'FORBIDDEN') {
      stderr.write('Hint: Zaprite top-up requires a master account token (402a_*). Set INDEX402_API_KEY="402a_..." and retry.\n')
    }
    return 1
  }
}

// Detect CLI invocation, resolving symlinks on both sides so that
// npm bin entries (npx, global installs, node_modules/.bin) work correctly.
let isCLI = false
try {
  isCLI =
    Boolean(process.argv[1]) &&
    realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
} catch {
  isCLI = false
}

if (isCLI) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      process.stderr.write(`Error: ${redactSecrets(err?.message || String(err))}\n`)
      process.exitCode = 1
    })
}
