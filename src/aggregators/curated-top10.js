import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { isIPv4, isIPv6 } from 'node:net'
import { basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import db, {
  ensureCuratedColumnsSchema,
  ensureGraphTablesSchema,
  ensureEndpointVerificationsSchema,
  ensureAggregatorHealthSchema,
} from '../db.js'
import { isPrivateIp } from '../health/checker.js'
import { CANONICAL_CAPABILITIES } from '../ops/decide.js'
import { verifyServiceClaims, persistVerification } from '../services/claim-check.js'
import { runExclusive } from '../services/job-lock.js'
import { normalizeUrl, extractHostname } from '../services/url-normalize.js'
import {
  shouldSkipAggregator,
  recordAggregatorSuccess,
  recordAggregatorFailure,
} from './watchdog.js'
import { ensureBazaarPresenceSchema } from './bazaar-presence.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

export const CURATED_MANIFESTS_DIR = join(__dirname, '..', '..', 'listings', 'curated')
export const CURATED_CLAIM_CHECK_JOB_NAME = 'curated.claim-check'
export const CURATED_WATCHDOG_SOURCE = 'curated_top10'
export const DEFAULT_CURATED_CLAIM_CHECK_INITIAL_DELAY_MS = 120_000
export const DEFAULT_CURATED_CLAIM_CHECK_INTERVAL_MS = 21_600_000 // 6 hours
export const DEFAULT_CURATED_PER_HOST_DELAY_MS = 1000

const MAX_TIMER_MS = 2_147_483_647
const ALLOWED_PROTOCOLS = new Set(['L402', 'x402', 'both', 'MPP'])
const ALLOWED_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE'])
const ALLOWED_RESALE_TIERS = new Set(['open_mpp', 'open_x402', 'open_l402', 'commercial_self_serve', 'zero_cogs_public'])
const ALLOWED_PROBE_STATUSES = new Set(['probeable', 'unprobeable'])
const ALLOWED_MPP_INTENTS = new Set(['charge', 'session'])
const ALLOWED_PRIVACY_TIERS = new Set(['green', 'yellow', 'red'])
const CANONICAL_CAPABILITY_SET = new Set(CANONICAL_CAPABILITIES)
const VALID_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const JSON_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
const BAZAAR_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'])
const CURLY_PATH_PARAM_RE = /(?:\{|%7[Bb])([A-Za-z_][A-Za-z0-9_-]*)(?:\}|%7[Dd])/g
const COLON_SEGMENT_PARAM_RE = /(?:^|\/):([A-Za-z_][A-Za-z0-9_-]*)\+?(?=\/|$)/g

const stmtCache = new WeakMap()

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve))
}

function parseTimerMs(raw, defaultValue, { allowZero = false } = {}) {
  if (raw === undefined || raw === null || raw === '') return defaultValue
  const trimmed = String(raw).trim()
  if (!/^\d+$/.test(trimmed)) return defaultValue
  const n = Number(trimmed)
  if (!Number.isSafeInteger(n) || n >= MAX_TIMER_MS) return defaultValue
  if (allowZero ? n < 0 : n <= 0) return defaultValue
  return n
}

export function readCuratedClaimCheckConfig(env = process.env) {
  const source = env && typeof env === 'object' ? env : {}
  const enabled = String(source.CURATED_CLAIM_CHECK_ENABLED ?? '').trim().toLowerCase() === 'true'
  return {
    enabled,
    initialDelayMs: parseTimerMs(
      source.CURATED_CLAIM_CHECK_INITIAL_DELAY_MS,
      DEFAULT_CURATED_CLAIM_CHECK_INITIAL_DELAY_MS,
      { allowZero: true }
    ),
    intervalMs: parseTimerMs(
      source.CURATED_CLAIM_CHECK_INTERVAL_MS,
      DEFAULT_CURATED_CLAIM_CHECK_INTERVAL_MS,
      { allowZero: false }
    ),
  }
}

// ─── Strict Manifest Validation ──────────────────────────────────────────────

function validateManifestUrl(rawUrl, file) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error(`[curated] ${file}: url must be a non-empty string`)
  }
  let parsed
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new Error(`[curated] ${file}: invalid url "${rawUrl}"`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`[curated] ${file}: url scheme must be http: or https:`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`[curated] ${file}: url must not include userinfo`)
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!hostname) {
    throw new Error(`[curated] ${file}: url hostname is empty`)
  }
  if (isIPv4(hostname) || isIPv6(hostname) || hostname.includes(':')) {
    if (isPrivateIp(hostname)) {
      throw new Error(`[curated] ${file}: url points to private/internal IP "${hostname}"`)
    }
  } else if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new Error(`[curated] ${file}: url hostname "${hostname}" is internal/local`)
  }

  const normalized = normalizeUrl(parsed.toString())
  if (!normalized) {
    throw new Error(`[curated] ${file}: url failed normalization`)
  }
  return { url: normalized, hostname: extractHostname(normalized) || hostname }
}

function validateInputSchema(schema, file) {
  if (schema === undefined || schema === null) return null
  if (!isPlainObject(schema)) {
    throw new Error(`[curated] ${file}: input_schema must be a plain object`)
  }

  const isBazaar = schema.type === 'http' ||
    schema.bodyType !== undefined ||
    schema.queryParams !== undefined ||
    schema.pathParams !== undefined ||
    schema.headerParams !== undefined

  if (isBazaar) {
    if (schema.method !== undefined) {
      if (typeof schema.method !== 'string' || !BAZAAR_HTTP_METHODS.has(schema.method.trim().toUpperCase())) {
        throw new Error(`[curated] ${file}: input_schema.method is invalid`)
      }
    }
    if (schema.bodyType !== undefined && (typeof schema.bodyType !== 'string' || !schema.bodyType.trim())) {
      throw new Error(`[curated] ${file}: input_schema.bodyType must be a non-empty string`)
    }
    for (const key of ['queryParams', 'pathParams', 'headerParams']) {
      if (schema[key] !== undefined && !isPlainObject(schema[key])) {
        throw new Error(`[curated] ${file}: input_schema.${key} must be an object`)
      }
    }
    return JSON.stringify(schema)
  }

  if (schema.type !== undefined) {
    if (typeof schema.type === 'string') {
      if (!JSON_SCHEMA_TYPES.has(schema.type)) {
        throw new Error(`[curated] ${file}: input_schema.type "${schema.type}" is invalid`)
      }
    } else if (Array.isArray(schema.type)) {
      if (schema.type.length === 0 || !schema.type.every(t => typeof t === 'string' && JSON_SCHEMA_TYPES.has(t))) {
        throw new Error(`[curated] ${file}: input_schema.type array contains invalid types`)
      }
    } else {
      throw new Error(`[curated] ${file}: input_schema.type must be a string or array of strings`)
    }
  }

  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties) || !Object.values(schema.properties).every(isPlainObject)) {
      throw new Error(`[curated] ${file}: input_schema.properties must be an object of objects`)
    }
  }

  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || !schema.required.every(r => typeof r === 'string' && r.trim() !== '')) {
      throw new Error(`[curated] ${file}: input_schema.required must be an array of non-empty strings`)
    }
  }

  return JSON.stringify(schema)
}

function validateManifestDoc(rawDoc, file) {
  if (!isPlainObject(rawDoc)) {
    throw new Error(`[curated] ${file}: manifest must be a YAML mapping object`)
  }

  const fileStem = basename(file, extname(file))
  const slug = rawDoc.slug !== undefined ? String(rawDoc.slug).trim() : fileStem
  if (!slug || slug.length > 64 || !VALID_SLUG_PATTERN.test(slug)) {
    throw new Error(`[curated] ${file}: invalid slug "${slug}"`)
  }

  if (typeof rawDoc.name !== 'string' || !rawDoc.name.trim() || rawDoc.name.trim().length > 200) {
    throw new Error(`[curated] ${file}: name must be a non-empty string <= 200 chars`)
  }

  if (typeof rawDoc.provider !== 'string' || !rawDoc.provider.trim() || rawDoc.provider.trim().length > 200) {
    throw new Error(`[curated] ${file}: provider must be a non-empty string <= 200 chars`)
  }

  let description = null
  if (rawDoc.description !== undefined && rawDoc.description !== null) {
    if (typeof rawDoc.description !== 'string' || rawDoc.description.length > 2000) {
      throw new Error(`[curated] ${file}: description must be a string <= 2000 chars`)
    }
    description = rawDoc.description.trim() || null
  }

  const { url, hostname } = validateManifestUrl(rawDoc.url, file)

  if (typeof rawDoc.protocol !== 'string' || !ALLOWED_PROTOCOLS.has(rawDoc.protocol)) {
    throw new Error(`[curated] ${file}: invalid protocol "${rawDoc.protocol}"`)
  }

  if (typeof rawDoc.http_method !== 'string' || !ALLOWED_HTTP_METHODS.has(rawDoc.http_method)) {
    throw new Error(`[curated] ${file}: invalid http_method "${rawDoc.http_method}"`)
  }

  if (rawDoc.supply_tier !== 'tier1_curated') {
    throw new Error(`[curated] ${file}: supply_tier must be "tier1_curated"`)
  }

  if (typeof rawDoc.resale_tier !== 'string' || !ALLOWED_RESALE_TIERS.has(rawDoc.resale_tier)) {
    throw new Error(`[curated] ${file}: invalid resale_tier "${rawDoc.resale_tier}"`)
  }

  const probeStatus = rawDoc.probe_status !== undefined ? rawDoc.probe_status : 'probeable'
  if (typeof probeStatus !== 'string' || !ALLOWED_PROBE_STATUSES.has(probeStatus)) {
    throw new Error(`[curated] ${file}: invalid probe_status "${probeStatus}"`)
  }

  if (!Array.isArray(rawDoc.capabilities) || rawDoc.capabilities.length === 0) {
    throw new Error(`[curated] ${file}: capabilities must be a non-empty array`)
  }
  const capabilities = []
  const seenCaps = new Set()
  for (const cap of rawDoc.capabilities) {
    if (typeof cap !== 'string' || !CANONICAL_CAPABILITY_SET.has(cap)) {
      throw new Error(`[curated] ${file}: capability "${String(cap)}" is not in CANONICAL_CAPABILITIES`)
    }
    if (seenCaps.has(cap)) {
      throw new Error(`[curated] ${file}: duplicate capability "${cap}"`)
    }
    seenCaps.add(cap)
    capabilities.push(cap)
  }

  let category = capabilities[0]
  if (rawDoc.category !== undefined && rawDoc.category !== null) {
    if (typeof rawDoc.category !== 'string' || !rawDoc.category.trim() || rawDoc.category.trim().length > 100) {
      throw new Error(`[curated] ${file}: category must be a non-empty string <= 100 chars`)
    }
    category = rawDoc.category.trim()
  }

  let priceUsd = null
  if (rawDoc.price_usd !== undefined && rawDoc.price_usd !== null) {
    if (typeof rawDoc.price_usd !== 'number' || !Number.isFinite(rawDoc.price_usd) || rawDoc.price_usd < 0) {
      throw new Error(`[curated] ${file}: price_usd must be a non-negative finite number`)
    }
    priceUsd = rawDoc.price_usd
  }

  let priceSats = null
  if (rawDoc.price_sats !== undefined && rawDoc.price_sats !== null) {
    if (typeof rawDoc.price_sats !== 'number' || !Number.isSafeInteger(rawDoc.price_sats) || rawDoc.price_sats < 0) {
      throw new Error(`[curated] ${file}: price_sats must be a non-negative integer`)
    }
    priceSats = rawDoc.price_sats
  }

  let paymentAsset = null
  if (rawDoc.payment_asset !== undefined && rawDoc.payment_asset !== null) {
    if (typeof rawDoc.payment_asset !== 'string' || !rawDoc.payment_asset.trim() || rawDoc.payment_asset.trim().length > 50) {
      throw new Error(`[curated] ${file}: payment_asset must be a non-empty string <= 50 chars`)
    }
    paymentAsset = rawDoc.payment_asset.trim()
  }

  let paymentNetwork = null
  if (rawDoc.payment_network !== undefined && rawDoc.payment_network !== null) {
    if (typeof rawDoc.payment_network !== 'string' || !rawDoc.payment_network.trim() || rawDoc.payment_network.trim().length > 50) {
      throw new Error(`[curated] ${file}: payment_network must be a non-empty string <= 50 chars`)
    }
    paymentNetwork = rawDoc.payment_network.trim()
  }

  let mppIntent = null
  if (rawDoc.mpp_intent !== undefined && rawDoc.mpp_intent !== null) {
    if (typeof rawDoc.mpp_intent !== 'string' || !ALLOWED_MPP_INTENTS.has(rawDoc.mpp_intent.trim())) {
      throw new Error(`[curated] ${file}: invalid mpp_intent "${rawDoc.mpp_intent}"`)
    }
    if (rawDoc.protocol !== 'MPP') {
      throw new Error(`[curated] ${file}: mpp_intent is only allowed when protocol is "MPP"`)
    }
    mppIntent = rawDoc.mpp_intent.trim()
  }

  let privacyTier = null
  if (rawDoc.privacy_tier !== undefined && rawDoc.privacy_tier !== null) {
    if (typeof rawDoc.privacy_tier !== 'string' || !ALLOWED_PRIVACY_TIERS.has(rawDoc.privacy_tier.trim())) {
      throw new Error(`[curated] ${file}: invalid privacy_tier "${rawDoc.privacy_tier}"`)
    }
    privacyTier = rawDoc.privacy_tier.trim()
  }

  let probeBody = null
  if (rawDoc.probe_body !== undefined && rawDoc.probe_body !== null) {
    if (typeof rawDoc.probe_body === 'string') {
      probeBody = rawDoc.probe_body
    } else if (isPlainObject(rawDoc.probe_body)) {
      probeBody = JSON.stringify(rawDoc.probe_body)
    } else {
      throw new Error(`[curated] ${file}: probe_body must be a string or object`)
    }
  }

  const inputSchema = validateInputSchema(rawDoc.input_schema, file)

  // Reject unresolved pathname template tokens on probeable manifests unless
  // every referenced parameter has a valid scalar value in input_schema.pathParams.
  if (probeStatus === 'probeable') {
    const pathname = new URL(url).pathname
    const templateParams = new Set()
    for (const re of [CURLY_PATH_PARAM_RE, COLON_SEGMENT_PARAM_RE]) {
      re.lastIndex = 0
      let match
      while ((match = re.exec(pathname)) !== null) {
        templateParams.add(match[1])
      }
    }
    if (templateParams.size > 0) {
      const pathParams = isPlainObject(rawDoc.input_schema?.pathParams)
        ? rawDoc.input_schema.pathParams
        : null
      for (const paramName of templateParams) {
        const val = pathParams ? pathParams[paramName] : undefined
        const hasValidScalar = (typeof val === 'string' && val.trim() !== '') ||
          (typeof val === 'number' && Number.isFinite(val))
        if (!hasValidScalar) {
          throw new Error(
            `[curated] ${file}: probeable url pathname has unresolved template parameter "${paramName}" without scalar input_schema.pathParams.${paramName}`
          )
        }
      }
    }
  }

  let outputSchema = null
  if (rawDoc.output_schema !== undefined && rawDoc.output_schema !== null) {
    if (!isPlainObject(rawDoc.output_schema)) {
      throw new Error(`[curated] ${file}: output_schema must be a plain object`)
    }
    outputSchema = JSON.stringify(rawDoc.output_schema)
  }

  const fallbackFor = []
  if (rawDoc.fallback_for !== undefined && rawDoc.fallback_for !== null) {
    if (!Array.isArray(rawDoc.fallback_for)) {
      throw new Error(`[curated] ${file}: fallback_for must be an array`)
    }
    const seenTargets = new Set()
    for (const entry of rawDoc.fallback_for) {
      if (!isPlainObject(entry)) {
        throw new Error(`[curated] ${file}: each fallback_for entry must be an object`)
      }
      if (typeof entry.target !== 'string' || !entry.target.trim()) {
        throw new Error(`[curated] ${file}: fallback_for.target must be a non-empty string`)
      }
      const target = entry.target.trim()
      if (target === slug) {
        throw new Error(`[curated] ${file}: fallback_for cannot reference itself ("${slug}")`)
      }
      if (typeof entry.capability !== 'string' || !CANONICAL_CAPABILITY_SET.has(entry.capability)) {
        throw new Error(`[curated] ${file}: fallback_for.capability "${String(entry.capability)}" is not in CANONICAL_CAPABILITIES`)
      }
      if (typeof entry.priority !== 'number' || !Number.isInteger(entry.priority) || entry.priority < 1 || entry.priority > 1000) {
        throw new Error(`[curated] ${file}: fallback_for.priority must be an integer in [1, 1000]`)
      }
      const edgeKey = `${target}\0${entry.capability}`
      if (seenTargets.has(edgeKey)) {
        throw new Error(`[curated] ${file}: duplicate fallback_for (${target}, ${entry.capability})`)
      }
      seenTargets.add(edgeKey)
      fallbackFor.push({ target, capability: entry.capability, priority: entry.priority })
    }
  }

  return {
    slug,
    file,
    name: rawDoc.name.trim(),
    description,
    url,
    hostname,
    protocol: rawDoc.protocol,
    http_method: rawDoc.http_method,
    provider: rawDoc.provider.trim(),
    supply_tier: 'tier1_curated',
    resale_tier: rawDoc.resale_tier,
    probe_status: probeStatus,
    category,
    capabilities,
    price_usd: priceUsd,
    price_sats: priceSats,
    payment_asset: paymentAsset,
    payment_network: paymentNetwork,
    mpp_intent: mppIntent,
    privacy_tier: privacyTier,
    probe_body: probeBody,
    input_schema: inputSchema,
    output_schema: outputSchema,
    fallback_for: fallbackFor,
  }
}

/**
 * Load and strictly validate all curated YAML manifests under `manifestsDir`.
 * Uses js-yaml JSON_SCHEMA (rejecting custom tags) and validates cross-manifest
 * uniqueness and fallback_for target integrity.
 */
export function loadCuratedManifests(manifestsDir = CURATED_MANIFESTS_DIR) {
  const files = readdirSync(manifestsDir)
    .filter(f => f.endsWith('.yaml') || f.endsWith('.yml'))
    .sort()

  const manifests = []
  const bySlug = new Map()
  const byUrlProtocol = new Map()

  for (const file of files) {
    const fullPath = join(manifestsDir, file)
    const content = readFileSync(fullPath, 'utf8')
    let rawDoc
    try {
      rawDoc = yaml.load(content, { schema: yaml.JSON_SCHEMA })
    } catch (err) {
      throw new Error(`[curated] ${file}: YAML parse failed: ${err.message}`)
    }
    const manifest = validateManifestDoc(rawDoc, file)

    if (bySlug.has(manifest.slug)) {
      throw new Error(`[curated] ${file}: duplicate manifest slug "${manifest.slug}"`)
    }
    bySlug.set(manifest.slug, manifest)

    const urlProtoKey = `${manifest.url}\0${manifest.protocol}`
    if (byUrlProtocol.has(urlProtoKey)) {
      throw new Error(
        `[curated] ${file}: duplicate (url, protocol) "${manifest.url}" (${manifest.protocol}) with ${byUrlProtocol.get(urlProtoKey)}`
      )
    }
    byUrlProtocol.set(urlProtoKey, file)

    manifests.push(manifest)
  }

  // Cross-manifest fallback_for target and bidirectional capability alignment validation
  for (const manifest of manifests) {
    const ownCaps = new Set(manifest.capabilities)
    for (const fb of manifest.fallback_for) {
      if (fb.target === manifest.slug) {
        throw new Error(`[curated] ${manifest.file}: self-edge fallback_for "${fb.target}"`)
      }
      const targetManifest = bySlug.get(fb.target)
      if (!targetManifest) {
        throw new Error(`[curated] ${manifest.file}: dangling fallback_for target "${fb.target}"`)
      }
      if (!ownCaps.has(fb.capability)) {
        throw new Error(
          `[curated] ${manifest.file}: fallback_for capability "${fb.capability}" is not in manifest capabilities [${manifest.capabilities.join(', ')}]`
        )
      }
      if (!targetManifest.capabilities.includes(fb.capability)) {
        throw new Error(
          `[curated] ${manifest.file}: fallback_for capability "${fb.capability}" is not in target "${fb.target}" capabilities [${targetManifest.capabilities.join(', ')}]`
        )
      }
    }
  }

  return manifests
}

// ─── WeakMap-Isolated Prepared Statements ────────────────────────────────────

function getStmts(database) {
  let cached = stmtCache.get(database)
  if (!cached) {
    cached = {
      findByUrlProtocol: database.prepare(
        'SELECT id, provider_deleted, domain_verified, source FROM services WHERE url = ? AND protocol = ?'
      ),
      upsertService: database.prepare(`
        INSERT INTO services (
          id, name, description, url, protocol, price_sats, price_usd,
          payment_asset, payment_network, mpp_intent, privacy_tier, category, input_schema, output_schema,
          provider, source, source_id, http_method, probe_body, probe_status,
          hostname, status, is_template, is_demo, supply_tier, resale_tier
        ) VALUES (
          @id, @name, @description, @url, @protocol, @price_sats, @price_usd,
          @payment_asset, @payment_network, @mpp_intent, @privacy_tier, @category, @input_schema, @output_schema,
          @provider, 'curated', @source_id, @http_method, @probe_body, @probe_status,
          @hostname, 'active', 0, 0, 'tier1_curated', @resale_tier
        )
        ON CONFLICT(url, protocol) DO UPDATE SET
          name = CASE WHEN services.domain_verified = 1 THEN services.name ELSE excluded.name END,
          description = CASE WHEN services.domain_verified = 1 THEN services.description ELSE excluded.description END,
          category = CASE WHEN services.domain_verified = 1 THEN services.category ELSE excluded.category END,
          price_usd = CASE WHEN services.domain_verified = 1 THEN services.price_usd ELSE excluded.price_usd END,
          price_sats = CASE WHEN services.domain_verified = 1 THEN services.price_sats ELSE excluded.price_sats END,
          payment_asset = CASE WHEN services.domain_verified = 1 THEN services.payment_asset ELSE excluded.payment_asset END,
          payment_network = CASE WHEN services.domain_verified = 1 THEN services.payment_network ELSE excluded.payment_network END,
          mpp_intent = excluded.mpp_intent,
          privacy_tier = excluded.privacy_tier,
          http_method = CASE WHEN services.domain_verified = 1 THEN services.http_method ELSE excluded.http_method END,
          provider = CASE WHEN services.domain_verified = 1 THEN services.provider ELSE excluded.provider END,
          input_schema = excluded.input_schema,
          output_schema = excluded.output_schema,
          probe_body = excluded.probe_body,
          probe_status = excluded.probe_status,
          hostname = COALESCE(excluded.hostname, services.hostname),
          source_id = excluded.source_id,
          supply_tier = 'tier1_curated',
          resale_tier = excluded.resale_tier,
          is_template = 0,
          is_demo = 0,
          status = CASE WHEN services.status IS NULL OR services.status IN ('pending', 'retired') THEN 'active' ELSE services.status END,
          retired_batch = CASE WHEN services.status = 'retired' THEN NULL ELSE services.retired_batch END,
          retired_at = CASE WHEN services.status = 'retired' THEN NULL ELSE services.retired_at END,
          upstream_missing_since = NULL,
          source = CASE
            WHEN services.source = 'curated' THEN services.source
            WHEN instr(',' || services.source || ',', ',curated,') > 0 THEN services.source
            WHEN services.source IS NULL OR services.source = '' THEN 'curated'
            ELSE services.source || ',curated'
          END,
          updated_at = datetime('now')
        WHERE (services.provider_deleted = 0 OR services.provider_deleted IS NULL)
          AND (
            (
              services.domain_verified IS NOT 1 AND (
                services.name IS NOT excluded.name
                OR services.description IS NOT excluded.description
                OR services.category IS NOT excluded.category
                OR services.price_usd IS NOT excluded.price_usd
                OR services.price_sats IS NOT excluded.price_sats
                OR services.payment_asset IS NOT excluded.payment_asset
                OR services.payment_network IS NOT excluded.payment_network
                OR services.http_method IS NOT excluded.http_method
                OR services.provider IS NOT excluded.provider
              )
            )
            OR services.mpp_intent IS NOT excluded.mpp_intent
            OR services.privacy_tier IS NOT excluded.privacy_tier
            OR services.input_schema IS NOT excluded.input_schema
            OR services.output_schema IS NOT excluded.output_schema
            OR services.probe_body IS NOT excluded.probe_body
            OR services.probe_status IS NOT excluded.probe_status
            OR services.hostname IS NOT COALESCE(excluded.hostname, services.hostname)
            OR services.source_id IS NOT excluded.source_id
            OR services.supply_tier IS NOT 'tier1_curated'
            OR services.resale_tier IS NOT excluded.resale_tier
            OR services.is_template IS NOT 0
            OR services.is_demo IS NOT 0
            OR services.status IS NULL
            OR services.status IN ('pending', 'retired')
            OR services.upstream_missing_since IS NOT NULL
            OR (services.source IS NULL OR (services.source != 'curated' AND instr(',' || services.source || ',', ',curated,') = 0))
          )
        RETURNING *
      `),
      listCuratedTaggedServices: database.prepare(
        "SELECT id, url, protocol, source, status FROM services WHERE source_id GLOB 'curated/*'"
      ),
      reconcileOrphanedCurated: database.prepare(`
        UPDATE services
        SET supply_tier = NULL,
            resale_tier = NULL,
            mpp_intent = NULL,
            privacy_tier = NULL,
            source_id = NULL,
            source = @source,
            status = @status,
            updated_at = datetime('now')
        WHERE id = @id
      `),
      upsertCapability: database.prepare(`
        INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source, updated_at)
        VALUES (@service_id, @capability_slug, 1.0, 'curated', datetime('now'))
        ON CONFLICT(service_id, capability_slug) DO UPDATE SET
          confidence = 1.0,
          source = 'curated',
          updated_at = datetime('now')
        WHERE endpoint_capabilities.confidence IS NOT 1.0
           OR endpoint_capabilities.source IS NOT 'curated'
      `),
      listCuratedCapabilities: database.prepare(
        "SELECT service_id, capability_slug FROM endpoint_capabilities WHERE source = 'curated'"
      ),
      deleteCuratedCapability: database.prepare(
        "DELETE FROM endpoint_capabilities WHERE service_id = ? AND capability_slug = ? AND source = 'curated'"
      ),
      upsertFallbackEdge: database.prepare(`
        INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source, updated_at)
        VALUES (@from_service_id, @to_service_id, @capability_slug, @priority, 'curated', datetime('now'))
        ON CONFLICT(from_service_id, to_service_id, capability_slug) DO UPDATE SET
          priority = excluded.priority,
          source = 'curated',
          updated_at = datetime('now')
        WHERE fallback_edges.priority IS NOT excluded.priority
           OR fallback_edges.source IS NOT 'curated'
      `),
      listCuratedFallbacks: database.prepare(
        "SELECT from_service_id, to_service_id, capability_slug FROM fallback_edges WHERE source = 'curated'"
      ),
      deleteCuratedFallback: database.prepare(
        "DELETE FROM fallback_edges WHERE from_service_id = ? AND to_service_id = ? AND capability_slug = ? AND source = 'curated'"
      ),
      selectServiceById: database.prepare('SELECT * FROM services WHERE id = ?'),
    }
    stmtCache.set(database, cached)
  }
  return cached
}

// ─── Offline Transactional Syncer ────────────────────────────────────────────

/**
 * Synchronously load and sync all curated manifests into SQLite in a single transaction.
 * Zero network I/O, zero embedding generation, zero SQLite triggers.
 */
export function syncCuratedManifests({
  database = db,
  manifestsDir = CURATED_MANIFESTS_DIR,
} = {}) {
  const manifests = loadCuratedManifests(manifestsDir)

  ensureCuratedColumnsSchema(database)
  ensureGraphTablesSchema(database)
  ensureBazaarPresenceSchema(database)

  const stmts = getStmts(database)

  let created = 0
  let updated = 0
  let skippedTombstones = 0
  let orphansReconciled = 0
  let capabilitiesUpserted = 0
  let capabilitiesPruned = 0
  let fallbacksUpserted = 0
  let fallbacksPruned = 0
  const activeServiceBySlug = new Map()
  const activeServiceIds = []
  const manifestUrlProtocolKeys = new Set(manifests.map(m => `${m.url}\0${m.protocol}`))

  const txn = database.transaction(() => {
    for (const manifest of manifests) {
      const existing = stmts.findByUrlProtocol.get(manifest.url, manifest.protocol)
      if (existing && Number(existing.provider_deleted || 0) === 1) {
        skippedTombstones++
        continue
      }

      const row = stmts.upsertService.get({
        id: existing?.id || randomUUID(),
        name: manifest.name,
        description: manifest.description,
        url: manifest.url,
        protocol: manifest.protocol,
        price_sats: manifest.price_sats,
        price_usd: manifest.price_usd,
        payment_asset: manifest.payment_asset,
        payment_network: manifest.payment_network,
        mpp_intent: manifest.mpp_intent,
        privacy_tier: manifest.privacy_tier,
        category: manifest.category,
        input_schema: manifest.input_schema,
        output_schema: manifest.output_schema,
        provider: manifest.provider,
        source_id: `curated/${manifest.file}`,
        http_method: manifest.http_method,
        probe_body: manifest.probe_body,
        probe_status: manifest.probe_status,
        hostname: manifest.hostname,
        resale_tier: manifest.resale_tier,
      })

      if (!row && !existing) {
        skippedTombstones++
        continue
      }

      const serviceId = row ? row.id : existing.id
      if (existing) {
        if (row) updated++
      } else {
        created++
      }

      activeServiceBySlug.set(manifest.slug, { id: serviceId, manifest, row: row || null })
      activeServiceIds.push(serviceId)
    }

    // Reconcile orphaned curated/* rows whose (url, protocol) is absent from loaded manifests
    const existingCuratedTagged = stmts.listCuratedTaggedServices.all()
    for (const row of existingCuratedTagged) {
      const key = `${row.url}\0${row.protocol}`
      if (manifestUrlProtocolKeys.has(key)) continue
      const remainingTokens = String(row.source || '')
        .split(',')
        .map(t => t.trim())
        .filter(t => t && t !== 'curated')
      const nextSource = remainingTokens.length > 0 ? remainingTokens.join(',') : 'curated'
      const nextStatus = remainingTokens.length > 0
        ? row.status
        : (row.status === 'rejected' ? 'rejected' : 'retired')
      const res = stmts.reconcileOrphanedCurated.run({
        id: row.id,
        source: nextSource,
        status: nextStatus,
      })
      orphansReconciled += res.changes
    }

    // Reconcile endpoint_capabilities (source = 'curated')
    const desiredCapKeys = new Set()
    for (const { id: serviceId, manifest } of activeServiceBySlug.values()) {
      for (const capSlug of manifest.capabilities) {
        const key = `${serviceId}\0${capSlug}`
        desiredCapKeys.add(key)
        const res = stmts.upsertCapability.run({ service_id: serviceId, capability_slug: capSlug })
        capabilitiesUpserted += res.changes
      }
    }

    const existingCuratedCaps = stmts.listCuratedCapabilities.all()
    for (const cap of existingCuratedCaps) {
      const key = `${cap.service_id}\0${cap.capability_slug}`
      if (!desiredCapKeys.has(key)) {
        const res = stmts.deleteCuratedCapability.run(cap.service_id, cap.capability_slug)
        capabilitiesPruned += res.changes
      }
    }

    // Reconcile fallback_edges (source = 'curated')
    // Manifest fallback_for { target, capability, priority } means:
    //   this manifest's endpoint is a fallback FOR target
    //   -> SQLite fallback_edges(from_service_id = target, to_service_id = this)
    //   -> LadybugDB (this)-[:FALLBACK_FOR]->(target)
    const desiredEdgeKeys = new Set()
    for (const { id: fallbackServiceId, manifest } of activeServiceBySlug.values()) {
      for (const fb of manifest.fallback_for) {
        const targetEntry = activeServiceBySlug.get(fb.target)
        if (!targetEntry) continue // target was tombstoned or inactive
        const fromId = targetEntry.id
        const toId = fallbackServiceId
        if (fromId === toId) continue
        const key = `${fromId}\0${toId}\0${fb.capability}`
        desiredEdgeKeys.add(key)
        const res = stmts.upsertFallbackEdge.run({
          from_service_id: fromId,
          to_service_id: toId,
          capability_slug: fb.capability,
          priority: fb.priority,
        })
        fallbacksUpserted += res.changes
      }
    }

    const existingCuratedEdges = stmts.listCuratedFallbacks.all()
    for (const edge of existingCuratedEdges) {
      const key = `${edge.from_service_id}\0${edge.to_service_id}\0${edge.capability_slug}`
      if (!desiredEdgeKeys.has(key)) {
        const res = stmts.deleteCuratedFallback.run(
          edge.from_service_id,
          edge.to_service_id,
          edge.capability_slug
        )
        fallbacksPruned += res.changes
      }
    }
  })

  txn()

  const servicesBySlug = {}
  for (const [slug, entry] of activeServiceBySlug.entries()) {
    servicesBySlug[slug] = entry.id
  }

  return {
    synced: activeServiceBySlug.size,
    created,
    updated,
    skippedTombstones,
    orphansReconciled,
    capabilitiesUpserted,
    capabilitiesPruned,
    fallbacksUpserted,
    fallbacksPruned,
    serviceIds: activeServiceIds,
    servicesBySlug,
  }
}

// ─── Async Unpaid Claim -> Check Runner ──────────────────────────────────────

let shutdownRequested = false
let activeAbortController = null
const activeWaitCancels = new Set()

export function requestCuratedClaimCheckShutdown() {
  shutdownRequested = true
  if (activeAbortController) {
    try {
      activeAbortController.abort(new Error('Curated claim-check shutdown requested'))
    } catch {
      // ignore
    }
  }
  for (const cancel of [...activeWaitCancels]) {
    try {
      cancel()
    } catch {
      // ignore
    }
  }
}

export function resetCuratedClaimCheckShutdown() {
  shutdownRequested = false
}

function waitAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve(false)
  if (signal?.aborted || shutdownRequested) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    let timer = null
    const finish = (wasAborted) => {
      if (settled) return
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort)
      }
      activeWaitCancels.delete(onAbort)
      resolve(wasAborted)
    }
    const onAbort = () => finish(true)
    activeWaitCancels.add(onAbort)
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }
    if (signal?.aborted || shutdownRequested) {
      finish(true)
      return
    }
    timer = setTimeout(() => finish(false), ms)
  })
}

function interleaveByHost(services) {
  const buckets = new Map()
  for (const service of services) {
    const hostKey = (service.hostname || extractHostname(service.url) || service.id).toLowerCase()
    let queue = buckets.get(hostKey)
    if (!queue) {
      queue = []
      buckets.set(hostKey, queue)
    }
    queue.push({ service, hostKey })
  }
  const queues = [...buckets.values()]
  const ordered = []
  let round = 0
  while (true) {
    let pushed = false
    for (const q of queues) {
      if (round < q.length) {
        ordered.push(q[round])
        pushed = true
      }
    }
    if (!pushed) break
    round++
  }
  return ordered
}

/**
 * Sync curated Group A manifests and optionally run unpaid $0 Claim -> Check verification
 * round-robin across hosts with per-host pacing, persisting evidence to endpoint_verifications.
 */
export async function syncCuratedTop10({
  database = db,
  manifestsDir = CURATED_MANIFESTS_DIR,
  runClaimCheck = false,
  verifyFn = verifyServiceClaims,
  probeFn,
  fetchFn,
  resolveFn,
  perHostDelayMs = DEFAULT_CURATED_PER_HOST_DELAY_MS,
  signal,
} = {}) {
  const manifestResult = syncCuratedManifests({ database, manifestsDir })

  if (runClaimCheck !== true) {
    return {
      ...manifestResult,
      claimChecks: {
        ran: false,
        checked: 0,
        passed: 0,
        failed: 0,
        skippedUnprobeable: 0,
        aborted: false,
      },
    }
  }

  ensureEndpointVerificationsSchema(database)
  const stmts = getStmts(database)

  let checked = 0
  let passed = 0
  let failed = 0
  let skippedUnprobeable = 0
  let aborted = false

  const verifyOpts = {}
  if (probeFn !== undefined) verifyOpts.probeFn = probeFn
  if (fetchFn !== undefined) verifyOpts.fetchFn = fetchFn
  if (resolveFn !== undefined) verifyOpts.resolveFn = resolveFn

  const effectivePerHostDelayMs = Number.isFinite(perHostDelayMs) && perHostDelayMs > 0
    ? perHostDelayMs
    : 0

  const probeableServices = []
  for (const id of manifestResult.serviceIds) {
    const service = stmts.selectServiceById.get(id)
    if (!service || Number(service.provider_deleted || 0) === 1) continue
    if (service.probe_status === 'unprobeable') {
      skippedUnprobeable++
      continue
    }
    probeableServices.push(service)
  }

  const ordered = interleaveByHost(probeableServices)
  const hostLastProbedAt = new Map()

  for (let i = 0; i < ordered.length; i++) {
    if (signal?.aborted || shutdownRequested) {
      aborted = true
      break
    }

    const { service, hostKey } = ordered[i]

    if (effectivePerHostDelayMs > 0) {
      const lastAt = hostLastProbedAt.get(hostKey)
      if (lastAt !== undefined) {
        const remaining = effectivePerHostDelayMs - (Date.now() - lastAt)
        if (remaining > 0) {
          const wasAborted = await waitAbortable(remaining, signal)
          if (wasAborted || signal?.aborted || shutdownRequested) {
            aborted = true
            break
          }
        }
      }
    }

    const result = await verifyFn(service, verifyOpts)
    hostLastProbedAt.set(hostKey, Date.now())
    persistVerification(database, result)
    checked++
    if (result && result.error == null && (result.pass_score ?? 0) > 0) {
      passed++
    } else {
      failed++
    }

    if (signal?.aborted || shutdownRequested) {
      aborted = true
      break
    }

    if (i + 1 < ordered.length) {
      await yieldEventLoop()
    }
  }

  return {
    ...manifestResult,
    claimChecks: {
      ran: true,
      checked,
      passed,
      failed,
      skippedUnprobeable,
      aborted,
    },
  }
}

// ─── Opt-In Generation-Guarded Claim-Check Scheduler ─────────────────────────

export async function runCuratedClaimCheckTick({
  database = db,
  env = process.env,
  manifestsDir = CURATED_MANIFESTS_DIR,
  verifyFn = verifyServiceClaims,
  probeFn,
  fetchFn,
  resolveFn,
  now = Date.now,
  graceMs = 60_000,
  runExclusiveFn = runExclusive,
} = {}) {
  const config = readCuratedClaimCheckConfig(env)
  if (!config.enabled) {
    return { ok: true, skipped: true, reason: 'disabled' }
  }
  if (shutdownRequested) {
    return { ok: false, aborted: true, reason: 'shutdown' }
  }

  ensureAggregatorHealthSchema(database)
  if (shouldSkipAggregator(CURATED_WATCHDOG_SOURCE, database, now(), { graceMs })) {
    console.log('[curated-top10] Claim-check tick skipped: in watchdog backoff')
    return { ok: true, skipped: true, reason: 'backoff' }
  }

  const execute = async () => {
    const controller = new AbortController()
    activeAbortController = controller
    if (shutdownRequested) {
      controller.abort(new Error('Curated claim-check shutdown requested'))
    }
    try {
      const result = await syncCuratedTop10({
        database,
        manifestsDir,
        runClaimCheck: true,
        verifyFn,
        probeFn,
        fetchFn,
        resolveFn,
        signal: controller.signal,
      })

      if (!result.claimChecks.aborted) {
        if (result.claimChecks.checked > 0 && result.claimChecks.passed === 0) {
          recordAggregatorFailure(
            CURATED_WATCHDOG_SOURCE,
            { error: `All ${result.claimChecks.checked} curated claim checks failed` },
            database,
            now()
          )
        } else {
          recordAggregatorSuccess(
            CURATED_WATCHDOG_SOURCE,
            { apiCount: result.synced, dbCount: result.claimChecks.passed },
            database,
            now()
          )
        }
      }

      return { ok: true, ...result }
    } catch (err) {
      if (!shutdownRequested && !controller.signal.aborted) {
        recordAggregatorFailure(CURATED_WATCHDOG_SOURCE, { error: err }, database, now())
      }
      console.error('[curated-top10] Claim-check tick failed:', err?.message || err)
      return { ok: false, error: err?.message || String(err) }
    } finally {
      if (activeAbortController === controller) {
        activeAbortController = null
      }
    }
  }

  if (typeof runExclusiveFn === 'function') {
    return runExclusiveFn(CURATED_CLAIM_CHECK_JOB_NAME, execute, { database })
  }
  return execute()
}

let curatedInitialTimer = null
let curatedIntervalTimer = null
let curatedGeneration = 0

export function stopCuratedClaimCheckScheduler() {
  curatedGeneration += 1
  if (curatedInitialTimer) {
    clearTimeout(curatedInitialTimer)
    curatedInitialTimer = null
  }
  if (curatedIntervalTimer) {
    clearInterval(curatedIntervalTimer)
    curatedIntervalTimer = null
  }
}

export function startCuratedClaimCheckScheduler({
  env = process.env,
  database = db,
  manifestsDir = CURATED_MANIFESTS_DIR,
  initialDelayMs,
  tickFn = runCuratedClaimCheckTick,
  runExclusiveFn = runExclusive,
} = {}) {
  stopCuratedClaimCheckScheduler()
  const config = readCuratedClaimCheckConfig(env)
  if (!config.enabled) {
    return { started: false, reason: 'disabled' }
  }

  const delay = initialDelayMs !== undefined
    ? parseTimerMs(initialDelayMs, config.initialDelayMs, { allowZero: true })
    : config.initialDelayMs
  const myGen = curatedGeneration

  const runTick = () => {
    if (myGen !== curatedGeneration || shutdownRequested) return
    Promise.resolve()
      .then(() => tickFn({ env, database, manifestsDir, runExclusiveFn }))
      .catch((err) => console.error('[curated-top10] Scheduled tick failed:', err?.message || err))
  }

  curatedInitialTimer = setTimeout(() => {
    curatedInitialTimer = null
    if (myGen !== curatedGeneration || shutdownRequested) return
    runTick()
    if (myGen !== curatedGeneration || shutdownRequested) return
    curatedIntervalTimer = setInterval(() => {
      if (myGen !== curatedGeneration || shutdownRequested) return
      runTick()
    }, config.intervalMs)
    curatedIntervalTimer.unref?.()
  }, delay)
  curatedInitialTimer.unref?.()

  return {
    started: true,
    initialDelayMs: delay,
    intervalMs: config.intervalMs,
  }
}
