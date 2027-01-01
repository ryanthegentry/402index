/**
 * Pure probe URL and POST body resolution helpers shared by the health checker,
 * quarantine evaluator, claim-check verifier, and live probe runner.
 *
 * Leaf module with zero imports so quarantine.js and checker.js can both use it
 * without introducing a circular dependency.
 */

const CONTROL_CHAR_RE = /[\r\n\u0000-\u001F\u007F]/

function encodeSinglePathParamValue(val) {
  let str
  if (typeof val === 'string') {
    if (CONTROL_CHAR_RE.test(val)) return null
    str = val.trim()
  } else if (typeof val === 'number' && Number.isFinite(val)) {
    str = String(val)
  } else {
    return null
  }
  if (
    str.length === 0 ||
    str === '.' ||
    str === '..' ||
    str.includes('/') ||
    str.includes('\\') ||
    CONTROL_CHAR_RE.test(str)
  ) {
    return null
  }
  return encodeURIComponent(str)
}

function encodeCatchAllPathParamValue(val) {
  let str
  if (typeof val === 'string') {
    if (CONTROL_CHAR_RE.test(val)) return null
    str = val.trim()
  } else if (typeof val === 'number' && Number.isFinite(val)) {
    str = String(val)
  } else {
    return null
  }
  if (
    str.length === 0 ||
    str.startsWith('/') ||
    str.endsWith('/') ||
    str.includes('\\') ||
    CONTROL_CHAR_RE.test(str)
  ) {
    return null
  }
  const parts = str.split('/')
  if (parts.length === 0) return null
  const encoded = []
  for (const part of parts) {
    if (part.length === 0 || part === '.' || part === '..') return null
    encoded.push(encodeURIComponent(part))
  }
  return encoded.join('/')
}

/**
 * Resolve a probe URL by substituting :param, :param+, or {param} path template segments
 * from input_schema.pathParams and appending scalar input_schema.queryParams
 * (string/number/boolean only, ignoring JSON-Schema descriptor objects and
 * preserving any query keys already present on url).
 * Returns the original URL unchanged if nothing was substituted or appended.
 */
export function resolveProbeUrl(url, inputSchema) {
  if (!url || !inputSchema) return url

  let parsedSchema
  try {
    parsedSchema = typeof inputSchema === 'string' ? JSON.parse(inputSchema) : inputSchema
  } catch {
    return url
  }
  if (!parsedSchema || typeof parsedSchema !== 'object') return url

  const pathParams = parsedSchema.pathParams
  const queryParams = parsedSchema.queryParams
  const hasPathParams = Boolean(pathParams && typeof pathParams === 'object' && !Array.isArray(pathParams))
  const hasQueryParams = Boolean(queryParams && typeof queryParams === 'object' && !Array.isArray(queryParams))
  if (!hasPathParams && !hasQueryParams) return url

  try {
    const parsedUrl = new URL(url)
    let changed = false

    if (hasPathParams && (parsedUrl.pathname.includes(':') || parsedUrl.pathname.includes('{') || /%7[Bb]/.test(parsedUrl.pathname))) {
      const replacedPath = parsedUrl.pathname
        .replace(/(^|\/):([A-Za-z_][A-Za-z0-9_-]*)(\+)?(?=\/|$)/g, (match, prefix, name, catchAll) => {
          const encoded = catchAll
            ? encodeCatchAllPathParamValue(pathParams[name])
            : encodeSinglePathParamValue(pathParams[name])
          return encoded !== null ? `${prefix}${encoded}` : match
        })
        .replace(/(?:\{|%7[Bb])([A-Za-z_][A-Za-z0-9_-]*)(?:\}|%7[Dd])/g, (match, name) => {
          const encoded = encodeSinglePathParamValue(pathParams[name])
          return encoded !== null ? encoded : match
        })
      if (replacedPath !== parsedUrl.pathname) {
        parsedUrl.pathname = replacedPath
        changed = true
      }
    }

    if (hasQueryParams) {
      for (const [key, val] of Object.entries(queryParams)) {
        if (!key || parsedUrl.searchParams.has(key)) continue
        if (typeof val === 'string' && val.trim() !== '') {
          parsedUrl.searchParams.set(key, val.trim())
          changed = true
        } else if (typeof val === 'number' && Number.isFinite(val)) {
          parsedUrl.searchParams.set(key, String(val))
          changed = true
        } else if (typeof val === 'boolean') {
          parsedUrl.searchParams.set(key, String(val))
          changed = true
        }
      }
    }

    if (!changed) return url
    return parsedUrl.toString()
  } catch {
    return url
  }
}

/**
 * Resolve the JSON request body for a POST health-check probe.
 * Priority:
 *   1. Explicit `probe_body` stored on the service row (e.g. from self-registration).
 *   2. Example JSON payload from `input_schema.body` (e.g. Bazaar v2 `extensions.bazaar.info.input`),
 *      when `bodyType` is absent or JSON and `body` is a non-empty example (not a JSON Schema).
 *   3. Default `'{}'`.
 *
 * @param {string|null|undefined} probeBody
 * @param {string|object|null|undefined} inputSchema
 * @returns {string}
 */
export function resolveProbeBody(probeBody, inputSchema) {
  if (typeof probeBody === 'string' && probeBody.trim() !== '') {
    return probeBody
  }

  if (inputSchema) {
    let parsed
    try {
      parsed = typeof inputSchema === 'string' ? JSON.parse(inputSchema) : inputSchema
    } catch {
      parsed = null
    }
    if (parsed && typeof parsed === 'object') {
      const bodyType = typeof parsed.bodyType === 'string' ? parsed.bodyType.toLowerCase() : null
      const isJsonBodyType = !bodyType || bodyType === 'json' || bodyType === 'application/json'
      const exampleBody = parsed.body
      if (isJsonBodyType && exampleBody != null) {
        if (typeof exampleBody === 'string') {
          const trimmed = exampleBody.trim()
          if (trimmed !== '') {
            try {
              JSON.parse(trimmed)
              return trimmed
            } catch {
              // Not valid JSON string — fall through to default
            }
          }
        } else if (typeof exampleBody === 'object') {
          const isJsonSchema = !Array.isArray(exampleBody) && (
            '$schema' in exampleBody ||
            (typeof exampleBody.type === 'string' && exampleBody.properties && typeof exampleBody.properties === 'object')
          )
          const isNonEmpty = Array.isArray(exampleBody)
            ? exampleBody.length > 0
            : Object.keys(exampleBody).length > 0
          if (!isJsonSchema && isNonEmpty) {
            return JSON.stringify(exampleBody)
          }
        }
      }
    }
  }

  return '{}'
}
