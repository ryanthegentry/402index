import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'

import { DEFAULT_BASE_URL, apiRequest, redactSecrets, validateBaseUrl } from './api.mjs'
import {
  assertNotSymlink,
  atomicWriteFile,
  mergeJsonConfig,
  mergeJsoncConfig,
  mergeTomlMcpServer,
  mergeYamlMcpServer,
  saveCredentials,
  writeBackupAndAtomic,
} from './config-merge.mjs'
import { runDeviceAuth } from './device-auth.mjs'

function pathExistsOrSymlink(filePath) {
  try {
    lstatSync(filePath)
    return true
  } catch (err) {
    if (err && err.code === 'ENOENT') return false
    throw err
  }
}

export const SUPPORTED_CLIENTS = ['claude', 'cursor', 'codex', 'hermes', 'opencode', 'openclaw']
const SUPPORTED_CLIENT_SET = new Set(SUPPORTED_CLIENTS)

export function readBundledSkill() {
  const skillUrl = new URL('../SKILL.md', import.meta.url)
  return readFileSync(skillUrl, 'utf8')
}

export function getClientSpec(clientName, homeDir) {
  switch (clientName) {
    case 'claude':
      return {
        name: 'claude',
        format: 'json',
        topKey: 'mcpServers',
        configPath: join(homeDir, '.claude.json'),
        skillPath: join(homeDir, '.claude', 'skills', '402index', 'SKILL.md'),
        detectPaths: [join(homeDir, '.claude'), join(homeDir, '.claude.json')],
        buildEntry: (mcpUrl, authHeader) => ({
          type: 'http',
          url: mcpUrl,
          headers: { Authorization: authHeader },
        }),
      }
    case 'cursor':
      return {
        name: 'cursor',
        format: 'json',
        topKey: 'mcpServers',
        configPath: join(homeDir, '.cursor', 'mcp.json'),
        skillPath: join(homeDir, '.cursor', 'skills', '402index', 'SKILL.md'),
        detectPaths: [join(homeDir, '.cursor')],
        buildEntry: (mcpUrl, authHeader) => ({
          url: mcpUrl,
          headers: { Authorization: authHeader },
        }),
      }
    case 'codex':
      return {
        name: 'codex',
        format: 'toml',
        topKey: 'mcp_servers',
        configPath: join(homeDir, '.codex', 'config.toml'),
        skillPath: join(homeDir, '.codex', 'skills', '402index', 'SKILL.md'),
        detectPaths: [join(homeDir, '.codex')],
        buildEntry: (mcpUrl, authHeader) => ({
          url: mcpUrl,
          headers: { Authorization: authHeader },
        }),
      }
    case 'hermes':
      return {
        name: 'hermes',
        format: 'yaml',
        topKey: 'mcp_servers',
        configPath: join(homeDir, '.hermes', 'config.yaml'),
        skillPath: join(homeDir, '.hermes', 'skills', '402index', 'SKILL.md'),
        detectPaths: [join(homeDir, '.hermes')],
        buildEntry: (mcpUrl, authHeader) => ({
          url: mcpUrl,
          headers: { Authorization: authHeader },
        }),
      }
    case 'opencode': {
      const jsoncPath = join(homeDir, '.config', 'opencode', 'opencode.jsonc')
      const jsonPath = join(homeDir, '.config', 'opencode', 'opencode.json')
      return {
        name: 'opencode',
        format: 'jsonc',
        topKey: 'mcp',
        configPath: pathExistsOrSymlink(jsoncPath) ? jsoncPath : jsonPath,
        skillPath: join(homeDir, '.config', 'opencode', 'skills', '402index', 'SKILL.md'),
        detectPaths: [join(homeDir, '.config', 'opencode')],
        buildEntry: (mcpUrl, authHeader) => ({
          type: 'remote',
          url: mcpUrl,
          headers: { Authorization: authHeader },
          enabled: true,
        }),
      }
    }
    case 'openclaw':
      return {
        name: 'openclaw',
        format: 'jsonc',
        topKey: 'mcpServers',
        configPath: join(homeDir, '.openclaw', 'openclaw.json'),
        skillPath: join(homeDir, '.openclaw', 'skills', '402index', 'SKILL.md'),
        detectPaths: [join(homeDir, '.openclaw')],
        buildEntry: (mcpUrl, authHeader) => ({
          url: mcpUrl,
          headers: { Authorization: authHeader },
        }),
      }
    default:
      throw new Error(
        `Unknown client "${clientName}". Supported clients: ${SUPPORTED_CLIENTS.join(', ')}, all`
      )
  }
}

export function detectInstalledClients(homeDir = homedir()) {
  const detected = []
  for (const name of SUPPORTED_CLIENTS) {
    const spec = getClientSpec(name, homeDir)
    if (spec.detectPaths.some((p) => existsSync(p))) {
      detected.push(name)
    }
  }
  return detected
}

export function parseClientSelection(rawClients) {
  if (!rawClients || rawClients.length === 0) return null
  const chosen = []
  const seen = new Set()
  for (const item of rawClients) {
    const parts = String(item)
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
    for (const part of parts) {
      if (part === 'all') {
        for (const c of SUPPORTED_CLIENTS) {
          if (!seen.has(c)) {
            seen.add(c)
            chosen.push(c)
          }
        }
        continue
      }
      if (!SUPPORTED_CLIENT_SET.has(part)) {
        throw new Error(
          `Unknown client "${part}". Supported clients: ${SUPPORTED_CLIENTS.join(', ')}, all`
        )
      }
      if (!seen.has(part)) {
        seen.add(part)
        chosen.push(part)
      }
    }
  }
  return chosen
}

function validateApiKey(rawKey) {
  const trimmed = typeof rawKey === 'string' ? rawKey.trim() : ''
  if (!trimmed) {
    throw new Error('API key must be a non-empty string')
  }
  if (/[\s\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new Error('API key must not contain whitespace or control characters')
  }
  return trimmed
}

export function configureClient({ clientName, homeDir, mcpUrl, token, skillContent }) {
  const spec = getClientSpec(clientName, homeDir)
  const authHeader = `Bearer ${token}`
  const entry = spec.buildEntry(mcpUrl, authHeader)

  let existingText = ''
  const existingStat = assertNotSymlink(spec.configPath)
  if (existingStat !== null) {
    if (!existingStat.isFile()) {
      throw new Error(`Refusing to read or write non-regular config file: ${spec.configPath}`)
    }
    existingText = readFileSync(spec.configPath, 'utf8')
  }

  let mergedText
  if (spec.format === 'json') {
    mergedText = mergeJsonConfig(existingText, spec.topKey, '402index', entry)
  } else if (spec.format === 'jsonc') {
    mergedText = mergeJsoncConfig(existingText, spec.topKey, '402index', entry)
  } else if (spec.format === 'toml') {
    mergedText = mergeTomlMcpServer(existingText, '402index', entry)
  } else if (spec.format === 'yaml') {
    mergedText = mergeYamlMcpServer(existingText, spec.topKey, '402index', entry)
  } else {
    throw new Error(`Unsupported config format: ${spec.format}`)
  }

  const writeResult = writeBackupAndAtomic(spec.configPath, mergedText, { mode: 0o600 })
  atomicWriteFile(spec.skillPath, skillContent, { mode: 0o644, rejectSymlink: true })

  return {
    client: clientName,
    config_path: spec.configPath,
    backup_created: writeResult.backupCreated,
    skill_path: spec.skillPath,
  }
}

async function promptForClients({ detected, stdin, stderr }) {
  const defaultList = detected.length > 0 ? detected : ['claude']
  const rl = createInterface({ input: stdin, output: stderr })
  try {
    const answer = await rl.question(
      `Configure MCP & SKILL.md for clients [${defaultList.join(',')}] (or "all", "none", or comma-separated): `
    )
    const trimmed = answer.trim().toLowerCase()
    if (!trimmed) return defaultList
    if (trimmed === 'none' || trimmed === 'n') return []
    return parseClientSelection([trimmed])
  } finally {
    rl.close()
  }
}

function validateInviteCode(rawCode) {
  const trimmed = typeof rawCode === 'string' ? rawCode.trim() : ''
  if (!trimmed) {
    throw new Error('Invite code must be a non-empty string')
  }
  if (/[\s\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new Error('Invite code must not contain whitespace or control characters')
  }
  return trimmed
}

export async function runInit({
  clients: rawClients = [],
  yes = false,
  apiKey,
  invite,
  noBrowser = false,
  baseUrl = DEFAULT_BASE_URL,
  homeDir = homedir(),
  env = process.env,
  stdin = process.stdin,
  stderr = process.stderr,
  isTty = Boolean(process.stdin.isTTY && process.stderr.isTTY),
  fetchImpl = globalThis.fetch,
  sleepImpl,
  nowMs,
  openBrowserImpl,
} = {}) {
  const normalizedBase = validateBaseUrl(baseUrl)
  const mcpUrl = `${normalizedBase}/mcp`

  const hasApiKey = apiKey !== undefined && apiKey !== null && String(apiKey).trim() !== ''
  const hasInvite = invite !== undefined && invite !== null && String(invite).trim() !== ''
  if (hasApiKey && hasInvite) {
    throw new Error('Cannot use --invite and --api-key together; pass only one')
  }

  // 1. Validate client selection up front before starting auth
  let selectedClients = parseClientSelection(rawClients)
  if (selectedClients === null) {
    const detected = detectInstalledClients(homeDir)
    if (yes || !isTty) {
      selectedClients = detected
    } else {
      selectedClients = await promptForClients({ detected, stdin, stderr })
    }
  }

  // 2. Obtain credential (--invite > --api-key > INDEX402_API_KEY env > RFC 8628 device flow)
  let token = null
  let oneTimeAccountToken = null
  let authMeta = { vk_id: null, account_id: null, method: 'api_key' }
  const envKey = typeof env?.INDEX402_API_KEY === 'string' ? env.INDEX402_API_KEY.trim() : ''

  if (hasInvite) {
    const inviteCode = validateInviteCode(invite)
    const redeemRes = await apiRequest({
      baseUrl: normalizedBase,
      method: 'POST',
      path: '/v1/beta/redeem',
      body: { code: inviteCode },
      token: null,
      requireAuth: false,
      fetchImpl,
      env,
      homeDir,
    })
    const redeemedKey = redeemRes?.api_key || redeemRes?.key?.token
    const redeemedAccountToken = redeemRes?.account_token
    if (
      typeof redeemedKey !== 'string' ||
      !redeemedKey.trim() ||
      redeemedKey.trim().startsWith('402a_')
    ) {
      throw new Error('Invite redemption did not return a valid <vk>.<macaroon> API key')
    }
    token = validateApiKey(redeemedKey)
    if (typeof redeemedAccountToken === 'string' && redeemedAccountToken.trim().startsWith('402a_')) {
      oneTimeAccountToken = redeemedAccountToken.trim()
    }
    authMeta = {
      vk_id: redeemRes?.vk_id || redeemRes?.key?.vk_id || null,
      account_id: redeemRes?.account_id || redeemRes?.account?.account_id || null,
      method: 'beta_invite',
    }
  } else if (hasApiKey) {
    token = validateApiKey(apiKey)
  } else if (envKey) {
    token = validateApiKey(envKey)
    authMeta.method = 'env'
  } else {
    const deviceRes = await runDeviceAuth({
      baseUrl: normalizedBase,
      fetchImpl,
      sleepImpl,
      nowMs,
      stderr,
      noBrowser,
      isTty,
      env,
      openBrowserImpl,
    })
    token = validateApiKey(deviceRes.access_token)
    authMeta = {
      vk_id: deviceRes.vk_id,
      account_id: deviceRes.account_id,
      method: 'device_auth',
    }
  }

  // 3. Persist ONLY <vk>.<macaroon> credentials under ~/.402index/credentials.json (0700 dir, 0600 file)
  const credPath = saveCredentials(homeDir, {
    api_key: token,
    base_url: normalizedBase,
    vk_id: authMeta.vk_id,
    account_id: authMeta.account_id,
    saved_at: new Date().toISOString(),
  })
  stderr.write(`Saved credentials to ${credPath} (0600)\n`)

  if (oneTimeAccountToken) {
    stderr.write(
      '\nOne-time Account Token (402a_, shown ONCE — save it now; lost unpaid tokens are non-recoverable):\n' +
        `  ${oneTimeAccountToken}\n\n`
    )
  }

  // 4. Load bundled SKILL.md (offline, from package directory)
  const skillContent = readBundledSkill()

  // 5. Merge client configs + install SKILL.md
  const configured = []
  const errors = []

  for (const clientName of selectedClients) {
    try {
      const info = configureClient({
        clientName,
        homeDir,
        mcpUrl,
        token,
        skillContent,
      })
      configured.push(info)
      stderr.write(`Configured ${clientName}: ${info.config_path} + ${info.skill_path}\n`)
    } catch (err) {
      const safeMsg = redactSecrets(err?.message || String(err), token)
      errors.push({ client: clientName, error: safeMsg })
      stderr.write(`Failed to configure ${clientName}: ${safeMsg}\n`)
    }
  }

  if (selectedClients.length === 0) {
    stderr.write(
      'No agent clients detected or selected. Re-run with `--client claude|cursor|codex|hermes|opencode|openclaw|all` to configure MCP & SKILL.md.\n'
    )
  }

  const summary = {
    ok: errors.length === 0,
    base_url: normalizedBase,
    mcp_url: mcpUrl,
    auth_method: authMeta.method,
    ...(authMeta.account_id ? { account_id: authMeta.account_id } : {}),
    ...(authMeta.vk_id ? { vk_id: authMeta.vk_id } : {}),
    credentials_path: credPath,
    clients: configured,
    ...(errors.length > 0 ? { errors } : {}),
  }

  if (errors.length > 0) {
    const err = new Error(`Failed to configure ${errors.length} client(s): ${errors.map((e) => e.client).join(', ')}`)
    err.summary = summary
    throw err
  }

  return summary
}
