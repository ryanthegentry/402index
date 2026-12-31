import { extractHostname, normalizeUrl } from '../services/url-normalize.js'

const MAX_CAPABILITY_SLUG_LENGTH = 64
const PAGERANK_DAMPING = 0.85
const PAGERANK_ITERATIONS = 10
const MAX_ENDORSEMENT_BONUS = 0.15
const TEMPLATE_CLUSTER_THRESHOLD = 0.65
const VERIFIED_GATEWAY_FANOUT_CAP = 0.35
const NON_TEMPLATE_FLOOR = 0.14
const TEMPLATE_AUTHORITY_CEILING = 0.12
const QUARANTINED_AUTHORITY_CEILING = 0.05

const YIELD_ITEM_STRIDE = 1500
const YIELD_HOST_STRIDE = 1000
const YIELD_PRIMARY_STRIDE = 250
const YIELD_PAGERANK_STRIDE = 2000

const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve))

function runGeneratorSync(gen) {
  let step = gen.next()
  while (!step.done) {
    step = gen.next()
  }
  return step.value
}

async function runGeneratorAsync(gen, { onYield } = {}) {
  let step = gen.next()
  while (!step.done) {
    await yieldEventLoop()
    if (typeof onYield === 'function') {
      onYield()
    }
    step = gen.next()
  }
  return step.value
}

function clamp01(value) {
  if (!Number.isFinite(value)) return 0
  if (value <= 0) return 0
  if (value >= 1) return 1
  return value
}

function getEndpointHostname(ep) {
  if (typeof ep?.hostname === 'string') {
    const trimmed = ep.hostname.trim().toLowerCase()
    if (trimmed) return trimmed
  }
  return extractHostname(ep?.url)
}

function getNonRootPathname(url) {
  if (typeof url !== 'string' || !url.trim()) return null
  try {
    const parsed = new URL(url)
    const pathname = parsed.pathname.replace(/\/+$/, '').toLowerCase()
    if (!pathname || pathname === '/') return null
    return pathname
  } catch {
    return null
  }
}

function normalizeProvider(provider) {
  if (typeof provider !== 'string') return null
  const trimmed = provider.trim().toLowerCase()
  return trimmed || null
}

function normalizeQuarantinedSet(quarantinedSet) {
  const out = new Set()
  if (!quarantinedSet) return out
  for (const host of quarantinedSet) {
    if (typeof host === 'string') {
      const lower = host.trim().toLowerCase()
      if (lower) out.add(lower)
    }
  }
  return out
}

function isTemplateOrDemo(ep) {
  return ep?.is_template === 1 || ep?.is_template === true || ep?.is_demo === 1 || ep?.is_demo === true
}

function isDomainVerified(ep) {
  return ep?.domain_verified === 1 || ep?.domain_verified === true
}

function isFeatured(ep) {
  return ep?.featured === 1 || ep?.featured === true
}

function hasSourceToken(source, token) {
  if (typeof source !== 'string' || !source) return false
  return source.split(',').some((part) => part.trim() === token)
}

function isTier1Curated(ep) {
  return ep?.supply_tier === 'tier1_curated'
}

function isCurated(ep) {
  return isTier1Curated(ep) || isFeatured(ep) || hasSourceToken(ep?.source, 'exclusive')
}

/**
 * Normalize a category string into a canonical capability slug.
 * Returns null for null/undefined/non-string/whitespace/'uncategorized'/punctuation-only.
 */
export function normalizeCapabilitySlug(category) {
  if (typeof category !== 'string') return null
  const trimmed = category.trim().toLowerCase()
  if (!trimmed || trimmed === 'uncategorized') return null

  let slug = trimmed.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (!slug || slug === 'uncategorized') return null

  if (slug.length > MAX_CAPABILITY_SLUG_LENGTH) {
    slug = slug.slice(0, MAX_CAPABILITY_SLUG_LENGTH).replace(/-+$/g, '')
  }
  return slug || null
}

function* computeHostFanoutSteps(endpoints, quarantinedSet = new Set()) {
  const quarantined = normalizeQuarantinedSet(quarantinedSet)
  const hostStats = new Map()
  const pathHosts = new Map()

  let scanned = 0
  for (const ep of endpoints || []) {
    const hostname = getEndpointHostname(ep)
    if (hostname) {
      let entry = hostStats.get(hostname)
      if (!entry) {
        entry = {
          hostname,
          endpoint_count: 0,
          template_count: 0,
          verified_count: 0,
          curated_count: 0,
          nonRootPaths: [],
        }
        hostStats.set(hostname, entry)
      }

      entry.endpoint_count += 1
      if (isTier1Curated(ep)) {
        entry.curated_count += 1
      } else if (isTemplateOrDemo(ep)) {
        entry.template_count += 1
      }
      if (isDomainVerified(ep)) entry.verified_count += 1

      const pathname = getNonRootPathname(ep.url)
      if (pathname) {
        entry.nonRootPaths.push(pathname)
        let hosts = pathHosts.get(pathname)
        if (!hosts) {
          hosts = new Set()
          pathHosts.set(pathname, hosts)
        }
        hosts.add(hostname)
      }
    }

    scanned += 1
    if (scanned % YIELD_ITEM_STRIDE === 0) {
      yield
    }
  }

  const result = new Map()
  const sortedHostnames = [...hostStats.keys()].sort()
  yield

  let hostIdx = 0
  for (const hostname of sortedHostnames) {
    const entry = hostStats.get(hostname)
    const templateRatio = entry.endpoint_count > 0
      ? entry.template_count / entry.endpoint_count
      : 0

    let sharedPathCount = 0
    for (const pathname of entry.nonRootPaths) {
      if ((pathHosts.get(pathname)?.size ?? 0) >= 3) {
        sharedPathCount += 1
      }
    }
    const sharedPathRatio = entry.nonRootPaths.length > 0
      ? sharedPathCount / entry.nonRootPaths.length
      : 0

    const countSignal = Math.min(1, Math.log10(Math.max(1, entry.endpoint_count)) / 3)
    const isQuarantined = quarantined.has(hostname)

    let score = 0.55 * templateRatio + 0.25 * sharedPathRatio + 0.20 * countSignal

    // Protect legitimate domain_verified multi-endpoint gateways and tier1_curated hosts from false template flags
    if ((entry.verified_count > 0 || entry.curated_count > 0) && templateRatio === 0 && !isQuarantined) {
      score = Math.min(score, VERIFIED_GATEWAY_FANOUT_CAP)
    }

    if (templateRatio >= 0.80) {
      score = Math.max(score, 0.70)
    }
    if (isQuarantined) {
      score = Math.max(score, 0.85)
    }

    score = clamp01(score)

    result.set(hostname, {
      hostname,
      endpoint_count: entry.endpoint_count,
      template_count: entry.template_count,
      template_ratio: templateRatio,
      host_fanout_score: score,
      quarantined: isQuarantined,
      is_template_cluster: score >= TEMPLATE_CLUSTER_THRESHOLD,
    })

    hostIdx += 1
    if (hostIdx % YIELD_HOST_STRIDE === 0) {
      yield
    }
  }

  return result
}

/**
 * Compute per-host fan-out and template-cluster metrics (synchronous).
 * Never buckets null/empty hostnames into a shared entry.
 * Protects legitimate domain_verified multi-endpoint gateways from false template flags.
 */
export function computeHostFanout(endpoints, quarantinedSet = new Set()) {
  return runGeneratorSync(computeHostFanoutSteps(endpoints, quarantinedSet))
}

/**
 * Event-loop-yielding async variant of computeHostFanout().
 */
export async function computeHostFanoutAsync(endpoints, quarantinedSet = new Set(), opts = {}) {
  return runGeneratorAsync(computeHostFanoutSteps(endpoints, quarantinedSet), opts)
}

function getCapsForService(capabilitiesByServiceId, serviceId) {
  const raw = capabilitiesByServiceId instanceof Map
    ? capabilitiesByServiceId.get(serviceId)
    : capabilitiesByServiceId?.[serviceId]
  if (!raw) return []
  const slugs = []
  const seen = new Set()
  for (const item of raw) {
    const slug = typeof item === 'string' ? item : item?.capability_slug
    if (slug && !seen.has(slug)) {
      seen.add(slug)
      slugs.push(slug)
    }
  }
  return slugs
}

function getBaseScoreEntry(baseScoresByServiceId, serviceId) {
  const val = baseScoresByServiceId instanceof Map
    ? baseScoresByServiceId.get(serviceId)
    : baseScoresByServiceId?.[serviceId]
  if (typeof val === 'number') {
    return { authority_score: val, is_template_cluster: false }
  }
  return {
    authority_score: Number.isFinite(val?.authority_score) ? val.authority_score : 0,
    is_template_cluster: Boolean(val?.is_template_cluster),
  }
}

function* deriveFallbackEdgesSteps(
  endpoints,
  capabilitiesByServiceId,
  baseScoresByServiceId,
  quarantinedSet = new Set(),
  { maxPerEndpoint = 5 } = {}
) {
  const capLimit = Math.max(0, Math.min(5, Number.isFinite(maxPerEndpoint) ? Math.trunc(maxPerEndpoint) : 5))
  const quarantined = normalizeQuarantinedSet(quarantinedSet)

  const sortedEndpoints = [...(endpoints || [])]
    .filter((ep) => ep && typeof ep.id === 'string' && ep.id.length > 0)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  yield

  const hostById = new Map()
  const quarantinedById = new Map()
  const templateById = new Map()
  const scoreById = new Map()
  const capsById = new Map()

  for (let i = 0; i < sortedEndpoints.length; i++) {
    const ep = sortedEndpoints[i]
    const host = getEndpointHostname(ep)
    hostById.set(ep.id, host)
    quarantinedById.set(ep.id, Boolean(host && quarantined.has(host)))
    const scoreInfo = getBaseScoreEntry(baseScoresByServiceId, ep.id)
    scoreById.set(ep.id, scoreInfo.authority_score)
    templateById.set(ep.id, isTier1Curated(ep) ? false : (isTemplateOrDemo(ep) || scoreInfo.is_template_cluster))
    capsById.set(ep.id, getCapsForService(capabilitiesByServiceId, ep.id))
    if ((i + 1) % YIELD_ITEM_STRIDE === 0) {
      yield
    }
  }

  const exactEmitted = new Set()
  const edges = []

  const addExactEdge = (fromId, toId, capSlug, priority, source) => {
    if (!fromId || !toId || fromId === toId || !capSlug) return
    const key = `${fromId}\0${toId}\0${capSlug}`
    if (exactEmitted.has(key)) return
    exactEmitted.add(key)
    edges.push({
      from_service_id: fromId,
      to_service_id: toId,
      capability_slug: capSlug,
      priority,
      source,
    })
  }

  // 1. Exact-URL cross-protocol siblings (both non-quarantined, bounded per primary to prevent O(N^2) cliques)
  const exactMaxPerPrimary = Math.max(capLimit, 5)
  const byNormalizedUrl = new Map()
  for (let i = 0; i < sortedEndpoints.length; i++) {
    const ep = sortedEndpoints[i]
    if (!quarantinedById.get(ep.id)) {
      const normUrl = normalizeUrl(ep.url)
      if (normUrl && typeof normUrl === 'string') {
        let group = byNormalizedUrl.get(normUrl)
        if (!group) {
          group = []
          byNormalizedUrl.set(normUrl, group)
        }
        group.push(ep)
      }
    }
    if ((i + 1) % YIELD_ITEM_STRIDE === 0) {
      yield
    }
  }

  let urlGroupCount = 0
  for (const group of byNormalizedUrl.values()) {
    if (group.length >= 2) {
      const sortedGroup = group.length > exactMaxPerPrimary + 1
        ? [...group].sort((a, b) => {
          const diff = (scoreById.get(b.id) ?? 0) - (scoreById.get(a.id) ?? 0)
          if (diff !== 0) return diff
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
        })
        : group
      const topFallbacks = sortedGroup.length > exactMaxPerPrimary + 1
        ? sortedGroup.slice(0, exactMaxPerPrimary + 1)
        : sortedGroup

      for (const primary of group) {
        const primaryCaps = capsById.get(primary.id)
        const capSlug = primaryCaps[0] || normalizeCapabilitySlug(primary.category) || 'same-url'
        let added = 0
        for (const fallback of topFallbacks) {
          if (added >= exactMaxPerPrimary) break
          if (primary.id === fallback.id) continue
          addExactEdge(primary.id, fallback.id, capSlug, 10, 'exact_url')
          added += 1
        }
      }
    }
    urlGroupCount += 1
    if (urlGroupCount % YIELD_HOST_STRIDE === 0) {
      yield
    }
  }
  byNormalizedUrl.clear()

  if (capLimit === 0) return edges

  // 2. Bounded same-capability siblings for non-template, non-quarantined endpoints
  const endpointsByCap = new Map()
  for (let i = 0; i < sortedEndpoints.length; i++) {
    const ep = sortedEndpoints[i]
    const caps = capsById.get(ep.id)
    for (const slug of caps) {
      let list = endpointsByCap.get(slug)
      if (!list) {
        list = []
        endpointsByCap.set(slug, list)
      }
      list.push(ep)
    }
    if ((i + 1) % YIELD_ITEM_STRIDE === 0) {
      yield
    }
  }

  const sortedCaps = [...endpointsByCap.keys()].sort()
  let primariesProcessed = 0

  for (const slug of sortedCaps) {
    const members = endpointsByCap.get(slug)
    if (members.length < 2) continue

    const candidates = members
      .filter((ep) => (
        ep.health_status === 'healthy' &&
        !templateById.get(ep.id) &&
        !quarantinedById.get(ep.id) &&
        ep.status !== 'pending'
      ))
      .sort((a, b) => {
        const diff = (scoreById.get(b.id) ?? 0) - (scoreById.get(a.id) ?? 0)
        if (diff !== 0) return diff
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
      })

    if (candidates.length === 0) continue

    // Bounded candidate scan window per endpoint keeps complexity O(N) even for huge capabilities
    const scanWindow = candidates.length > 200 ? candidates.slice(0, 200) : candidates

    for (const primary of members) {
      primariesProcessed += 1
      if (primariesProcessed % YIELD_PRIMARY_STRIDE === 0) {
        yield
      }

      if (templateById.get(primary.id) || quarantinedById.get(primary.id)) continue

      const primaryHost = hostById.get(primary.id)
      const usedHosts = new Set()
      if (primaryHost) usedHosts.add(primaryHost)

      const selected = []
      const selectedIds = new Set()
      const seenRails = new Set()
      let hasCurated = false

      // Pass A: cross-rail / curated diversity first
      for (const cand of scanWindow) {
        if (selected.length >= capLimit) break
        if (cand.id === primary.id || selectedIds.has(cand.id)) continue
        const candHost = hostById.get(cand.id)
        if (candHost && usedHosts.has(candHost)) continue

        const isNewCrossRail = cand.protocol && cand.protocol !== primary.protocol && !seenRails.has(cand.protocol)
        const isFirstCurated = !hasCurated && isCurated(cand)
        if (isNewCrossRail || isFirstCurated) {
          selected.push(cand)
          selectedIds.add(cand.id)
          if (candHost) usedHosts.add(candHost)
          if (cand.protocol) seenRails.add(cand.protocol)
          if (isCurated(cand)) hasCurated = true
        }
      }

      // Pass B: fill remaining slots by highest base score with distinct hosts
      for (const cand of scanWindow) {
        if (selected.length >= capLimit) break
        if (cand.id === primary.id || selectedIds.has(cand.id)) continue
        const candHost = hostById.get(cand.id)
        if (candHost && usedHosts.has(candHost)) continue

        selected.push(cand)
        selectedIds.add(cand.id)
        if (candHost) usedHosts.add(candHost)
      }

      for (let rank = 0; rank < selected.length; rank++) {
        const toId = selected[rank].id
        if (exactEmitted.size > 0 && exactEmitted.has(`${primary.id}\0${toId}\0${slug}`)) continue
        edges.push({
          from_service_id: primary.id,
          to_service_id: toId,
          capability_slug: slug,
          priority: 100 + rank,
          source: 'derived',
        })
      }
    }
  }

  return edges
}

/**
 * Derive bounded, deterministic fallback edges for LadybugDB projection ONLY (synchronous).
 * 1) Exact-URL cross-protocol siblings (priority 10, source 'exact_url').
 * 2) Bounded same-capability distinct-host healthy siblings (<= maxPerEndpoint, priority 100+rank, source 'derived').
 */
export function deriveFallbackEdges(
  endpoints,
  capabilitiesByServiceId,
  baseScoresByServiceId,
  quarantinedSet = new Set(),
  opts = {}
) {
  return runGeneratorSync(
    deriveFallbackEdgesSteps(endpoints, capabilitiesByServiceId, baseScoresByServiceId, quarantinedSet, opts)
  )
}

/**
 * Event-loop-yielding async variant of deriveFallbackEdges().
 */
export async function deriveFallbackEdgesAsync(
  endpoints,
  capabilitiesByServiceId,
  baseScoresByServiceId,
  quarantinedSet = new Set(),
  opts = {}
) {
  return runGeneratorAsync(
    deriveFallbackEdgesSteps(endpoints, capabilitiesByServiceId, baseScoresByServiceId, quarantinedSet, opts),
    opts
  )
}

function getOutcomeAgg(outcomesByServiceId, serviceId) {
  const raw = outcomesByServiceId instanceof Map
    ? outcomesByServiceId.get(serviceId)
    : outcomesByServiceId?.[serviceId]
  if (!raw) return { delivered: 0, failed: 0, loss_sats: 0 }

  if (Array.isArray(raw)) {
    let delivered = 0
    let failed = 0
    let lossSats = 0
    for (const row of raw) {
      if (row?.delivered === 1 || row?.delivered === true) delivered += 1
      else failed += 1
      const loss = Number(row?.loss_sats)
      if (Number.isFinite(loss) && loss > 0) lossSats += loss
    }
    return { delivered, failed, loss_sats: lossSats }
  }

  const delivered = Math.max(0, Number(raw.delivered) || 0)
  const failed = raw.failed !== undefined
    ? Math.max(0, Number(raw.failed) || 0)
    : Math.max(0, (Number(raw.attempts) || 0) - delivered)
  const lossSats = Math.max(0, Number(raw.loss_sats) || 0)
  return { delivered, failed, loss_sats: lossSats }
}

function healthPrior(healthStatus) {
  switch (healthStatus) {
    case 'healthy': return 0.55
    case 'unknown': return 0.44
    case 'degraded': return 0.36
    case 'down': return 0.28
    default: return 0.44
  }
}

function* computeAuthorityScoresSteps(
  endpoints,
  outcomesByServiceId = new Map(),
  hostFanoutMap = new Map(),
  fallbackEdges = []
) {
  const sortedEndpoints = [...(endpoints || [])]
    .filter((ep) => ep && typeof ep.id === 'string' && ep.id.length > 0)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  yield

  const metaById = new Map()
  const baseScoreById = new Map()

  for (let i = 0; i < sortedEndpoints.length; i++) {
    const ep = sortedEndpoints[i]
    const hostname = getEndpointHostname(ep)
    const hostInfo = hostname && hostFanoutMap instanceof Map ? hostFanoutMap.get(hostname) : null
    const hostFanoutScore = clamp01(hostInfo?.host_fanout_score ?? 0)
    const quarantined = Boolean(hostInfo?.quarantined)
    const curated = isTier1Curated(ep)
    const isTemplateCluster = curated
      ? false
      : Boolean(isTemplateOrDemo(ep) || hostFanoutScore >= TEMPLATE_CLUSTER_THRESHOLD)

    let score = healthPrior(ep.health_status)
    if (isDomainVerified(ep)) score += 0.08
    if (isFeatured(ep)) score += 0.05

    const { delivered, failed, loss_sats: lossSats } = getOutcomeAgg(outcomesByServiceId, ep.id)
    const attempts = delivered + failed
    if (attempts > 0) {
      const centered = (delivered + 1) / (attempts + 2) - 0.5
      const weight = clamp01(Math.log1p(attempts) / Math.log1p(20))
      score += centered * weight * 0.25

      if (failed > 0) {
        const failRate = failed / attempts
        const failedPenalty = Math.min(0.18, failRate * 0.14 + Math.min(0.04, Math.log1p(failed) * 0.015))
        score -= failedPenalty
      }
      if (lossSats > 0) {
        const lossPenalty = Math.min(0.18, 0.06 + Math.log10(1 + lossSats) * 0.03)
        score -= lossPenalty
      }
    }

    // Mild host fanout pressure for non-template, non-curated hosts
    if (!isTemplateCluster && !quarantined && !curated && hostFanoutScore > 0.35) {
      score -= (hostFanoutScore - 0.35) * 0.15
    }

    metaById.set(ep.id, {
      id: ep.id,
      hostname,
      provider: normalizeProvider(ep.provider),
      hostFanoutScore,
      quarantined,
      isTemplateCluster,
    })
    baseScoreById.set(ep.id, clamp01(score))

    if ((i + 1) % YIELD_ITEM_STRIDE === 0) {
      yield
    }
  }

  // Damped iterative endorsement (PageRank) over valid fallbackEdges using compact integer indices + Float64Array
  const eligibleIds = []
  const idToIdx = new Map()
  for (let i = 0; i < sortedEndpoints.length; i++) {
    const ep = sortedEndpoints[i]
    const meta = metaById.get(ep.id)
    if (!meta.isTemplateCluster && !meta.quarantined) {
      idToIdx.set(ep.id, eligibleIds.length)
      eligibleIds.push(ep.id)
    }
    if ((i + 1) % YIELD_PAGERANK_STRIDE === 0) {
      yield
    }
  }

  const n = eligibleIds.length
  let bonusByIdx = null

  if (n > 0 && Array.isArray(fallbackEdges) && fallbackEdges.length > 0) {
    const outDeg = new Int32Array(n)
    const inbound = new Array(n)
    const seenPairs = new Set()
    const useNumericKey = n <= 90_000_000

    for (let i = 0; i < fallbackEdges.length; i++) {
      const edge = fallbackEdges[i]
      const fromId = edge?.from_service_id
      const toId = edge?.to_service_id
      if (fromId && toId && fromId !== toId) {
        const fromIdx = idToIdx.get(fromId)
        const toIdx = idToIdx.get(toId)
        if (fromIdx !== undefined && toIdx !== undefined) {
          const fromMeta = metaById.get(fromId)
          const toMeta = metaById.get(toId)
          // Anti-self-endorsement: ignore same-hostname and same non-empty provider edges
          const sameHost = Boolean(fromMeta.hostname && toMeta.hostname && fromMeta.hostname === toMeta.hostname)
          const sameProvider = Boolean(fromMeta.provider && toMeta.provider && fromMeta.provider === toMeta.provider)
          if (!sameHost && !sameProvider) {
            const pairKey = useNumericKey ? (fromIdx * n + toIdx) : `${fromIdx}\0${toIdx}`
            if (!seenPairs.has(pairKey)) {
              seenPairs.add(pairKey)
              outDeg[fromIdx] += 1
              let inList = inbound[toIdx]
              if (!inList) {
                inList = []
                inbound[toIdx] = inList
              }
              inList.push(fromIdx)
            }
          }
        }
      }
      if ((i + 1) % YIELD_PAGERANK_STRIDE === 0) {
        yield
      }
    }

    const edgeCount = seenPairs.size
    seenPairs.clear()

    if (edgeCount > 0) {
      const baseRank = (1 - PAGERANK_DAMPING) / n
      let rank = new Float64Array(n)
      let next = new Float64Array(n)
      rank.fill(1 / n)

      for (let iter = 0; iter < PAGERANK_ITERATIONS; iter++) {
        for (let idx = 0; idx < n; idx++) {
          let sum = 0
          const inList = inbound[idx]
          if (inList) {
            for (let j = 0; j < inList.length; j++) {
              const srcIdx = inList[j]
              sum += rank[srcIdx] / (outDeg[srcIdx] || 1)
            }
          }
          next[idx] = baseRank + PAGERANK_DAMPING * sum
          if ((idx + 1) % YIELD_PAGERANK_STRIDE === 0) {
            yield
          }
        }
        const swap = rank
        rank = next
        next = swap
        yield
      }

      bonusByIdx = new Float64Array(n)
      for (let idx = 0; idx < n; idx++) {
        if (inbound[idx]) {
          const excess = Math.max(0, rank[idx] - baseRank) * n
          if (excess > 0) {
            bonusByIdx[idx] = Math.min(MAX_ENDORSEMENT_BONUS, MAX_ENDORSEMENT_BONUS * (1 - Math.exp(-excess * 0.5)))
          }
        }
        if ((idx + 1) % YIELD_PAGERANK_STRIDE === 0) {
          yield
        }
      }
    }
  }

  const results = new Map()
  for (let i = 0; i < sortedEndpoints.length; i++) {
    const ep = sortedEndpoints[i]
    const meta = metaById.get(ep.id)
    const base = baseScoreById.get(ep.id) ?? 0
    let finalScore

    if (meta.quarantined) {
      finalScore = Math.min(QUARANTINED_AUTHORITY_CEILING, clamp01(base * 0.08))
    } else if (meta.isTemplateCluster) {
      finalScore = Math.min(TEMPLATE_AUTHORITY_CEILING, clamp01(base * 0.18))
    } else {
      const idx = bonusByIdx ? idToIdx.get(ep.id) : undefined
      const bonus = idx !== undefined ? bonusByIdx[idx] : 0
      finalScore = clamp01(Math.max(NON_TEMPLATE_FLOOR, base + bonus))
    }

    results.set(ep.id, {
      authority_score: Number.isFinite(finalScore) ? finalScore : 0,
      host_fanout_score: meta.hostFanoutScore,
      is_template_cluster: meta.isTemplateCluster,
    })

    if ((i + 1) % YIELD_ITEM_STRIDE === 0) {
      yield
    }
  }

  return results
}

/**
 * Compute deterministic authority scores, host fan-out scores, and template-cluster flags (synchronous).
 * Enforces strict ordering:
 *   PROVEN_BY delivered > unverified non-template > failing (no loss) > failing (loss_sats > 0)
 *   > template cluster (<= 0.12) > quarantined (<= 0.05)
 */
export function computeAuthorityScores(
  endpoints,
  outcomesByServiceId = new Map(),
  hostFanoutMap = new Map(),
  fallbackEdges = []
) {
  return runGeneratorSync(
    computeAuthorityScoresSteps(endpoints, outcomesByServiceId, hostFanoutMap, fallbackEdges)
  )
}

/**
 * Event-loop-yielding async variant of computeAuthorityScores().
 */
export async function computeAuthorityScoresAsync(
  endpoints,
  outcomesByServiceId = new Map(),
  hostFanoutMap = new Map(),
  fallbackEdges = [],
  opts = {}
) {
  return runGeneratorAsync(
    computeAuthorityScoresSteps(endpoints, outcomesByServiceId, hostFanoutMap, fallbackEdges),
    opts
  )
}
