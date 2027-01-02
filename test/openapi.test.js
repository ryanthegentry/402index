import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import { readFileSync } from 'fs'

const __dirname = dirname(fileURLToPath(import.meta.url))

// ─── OpenAPI Spec Tests ─────────────────────────────────────────────────────

describe('OpenAPI spec — structure', async () => {
  const { openapiSpec } = await import('../src/openapi.js')

  it('has openapi field with value "3.1.0"', () => {
    assert.equal(openapiSpec.openapi, '3.1.0')
  })

  it('has info.title = "402 Index API"', () => {
    assert.equal(openapiSpec.info.title, '402 Index API')
  })

  it('has info.version', () => {
    assert.ok(openapiSpec.info.version)
  })

  it('has info.contact.email', () => {
    assert.equal(openapiSpec.info.contact.email, 'hello@402index.io')
  })

  it('has servers array with production URL', () => {
    assert.ok(Array.isArray(openapiSpec.servers))
    assert.ok(openapiSpec.servers.some(s => s.url === 'https://402index.io'))
  })

  it('has paths object with at least 8 paths', () => {
    const pathCount = Object.keys(openapiSpec.paths).length
    assert.ok(pathCount >= 8, `Expected at least 8 paths, got ${pathCount}`)
  })
})

describe('OpenAPI spec — /api/v1/services', async () => {
  const { openapiSpec } = await import('../src/openapi.js')
  const servicesPath = openapiSpec.paths['/api/v1/services']

  it('has GET method', () => {
    assert.ok(servicesPath.get)
  })

  it('has parameters array', () => {
    assert.ok(Array.isArray(servicesPath.get.parameters))
  })

  it('parameters include protocol, category, health, q, sort, limit', () => {
    const paramNames = servicesPath.get.parameters.map(p => p.name)
    for (const name of ['protocol', 'category', 'health', 'q', 'sort', 'limit']) {
      assert.ok(paramNames.includes(name), `Missing parameter: ${name}`)
    }
  })

  it('protocol parameter enum includes L402, x402, MPP', () => {
    const protocolParam = servicesPath.get.parameters.find(p => p.name === 'protocol')
    assert.ok(protocolParam.schema.enum)
    for (const proto of ['L402', 'x402', 'MPP']) {
      assert.ok(protocolParam.schema.enum.includes(proto), `Missing protocol enum value: ${proto}`)
    }
  })

  it('has 200 response', () => {
    assert.ok(servicesPath.get.responses['200'])
  })

  it('has 402 response documenting L402 payment', () => {
    assert.ok(servicesPath.get.responses['402'])
  })
})

describe('OpenAPI spec — /api/v1/register', async () => {
  const { openapiSpec } = await import('../src/openapi.js')
  const registerPath = openapiSpec.paths['/api/v1/register']

  it('has POST method', () => {
    assert.ok(registerPath.post)
  })

  it('has request body', () => {
    assert.ok(registerPath.post.requestBody)
  })

  it('has 201, 422, and 429 responses', () => {
    for (const code of ['201', '422', '429']) {
      assert.ok(registerPath.post.responses[code], `Missing response code: ${code}`)
    }
  })
})

describe('OpenAPI spec — other endpoints', async () => {
  const { openapiSpec } = await import('../src/openapi.js')

  it('has /api/v1/services/{id} with GET', () => {
    const path = openapiSpec.paths['/api/v1/services/{id}']
    assert.ok(path?.get)
  })

  it('documents http_method on PATCH /api/v1/services/{id}', () => {
    const props = openapiSpec.paths['/api/v1/services/{id}']?.patch?.requestBody?.content?.['application/json']?.schema?.properties
    assert.ok(props?.http_method, 'PATCH /api/v1/services/{id} should document http_method')
    assert.deepEqual(props.http_method.enum, ['GET', 'POST', 'PUT', 'DELETE'])
  })

  it('has /api/v1/health with GET', () => {
    assert.ok(openapiSpec.paths['/api/v1/health']?.get)
  })

  it('has /api/v1/categories with GET', () => {
    assert.ok(openapiSpec.paths['/api/v1/categories']?.get)
  })

  it('has /api/v1/export.csv with GET and 402 response', () => {
    const path = openapiSpec.paths['/api/v1/export.csv']
    assert.ok(path?.get)
    assert.ok(path.get.responses['402'])
  })

  it('has /api/v1/stats/snapshots with GET', () => {
    assert.ok(openapiSpec.paths['/api/v1/stats/snapshots']?.get)
  })

  it('has /api/v1/opportunities with GET', () => {
    assert.ok(openapiSpec.paths['/api/v1/opportunities']?.get)
  })

  it('has /feed.xml with GET', () => {
    assert.ok(openapiSpec.paths['/feed.xml']?.get)
  })

  it('has /api/v1/webhooks with POST', () => {
    assert.ok(openapiSpec.paths['/api/v1/webhooks']?.post)
  })

  it('has /api/v1/webhooks/{id} with GET and DELETE', () => {
    const path = openapiSpec.paths['/api/v1/webhooks/{id}']
    assert.ok(path?.get)
    assert.ok(path?.delete)
  })

  it('has /api/v1/claim/rotate and /api/v1/claim/rotate/verify with POST', () => {
    const rotate = openapiSpec.paths['/api/v1/claim/rotate']
    const verify = openapiSpec.paths['/api/v1/claim/rotate/verify']
    assert.ok(rotate?.post)
    assert.ok(rotate.post.responses['200'])
    assert.ok(verify?.post)
    assert.ok(verify.post.responses['200'])
  })
})

describe('OpenAPI spec — schemas', async () => {
  const { openapiSpec } = await import('../src/openapi.js')
  const schemas = openapiSpec.components?.schemas

  it('has components.schemas', () => {
    assert.ok(schemas)
  })

  it('contains Service schema', () => {
    assert.ok(schemas.Service)
  })

  it('Service schema has required fields: id, name, url, protocol', () => {
    assert.ok(Array.isArray(schemas.Service.required))
    for (const field of ['id', 'name', 'url', 'protocol']) {
      assert.ok(schemas.Service.required.includes(field), `Missing required field: ${field}`)
    }
  })

  it('contains HealthCheck schema', () => {
    assert.ok(schemas.HealthCheck)
  })

  it('contains DailySnapshot schema', () => {
    assert.ok(schemas.DailySnapshot)
  })

  it('contains Category schema', () => {
    assert.ok(schemas.Category)
  })
})

// ─── Markdown Docs Tests ────────────────────────────────────────────────────

describe('Markdown docs generator', async () => {
  const { openapiSpec, generateMarkdownDocs } = await import('../src/openapi.js')
  const md = generateMarkdownDocs(openapiSpec)

  it('returns a string', () => {
    assert.equal(typeof md, 'string')
  })

  it('starts with "# 402 Index API"', () => {
    assert.ok(md.startsWith('# 402 Index API'), `Starts with: ${md.substring(0, 50)}`)
  })

  it('contains GET /api/v1/services', () => {
    assert.ok(md.includes('GET /api/v1/services'))
  })

  it('contains POST /api/v1/register', () => {
    assert.ok(md.includes('POST /api/v1/register'))
  })

  it('contains parameter table formatting', () => {
    assert.ok(md.includes('| Name'), 'Missing table header')
    assert.ok(md.includes('|---'), 'Missing table separator')
  })

  it('contains response codes', () => {
    assert.ok(md.includes('200'))
    assert.ok(md.includes('402'))
  })
})

// ─── Integration: API docs page links ───────────────────────────────────────

describe('API docs page — machine-readable links', async () => {
  const { apiDocsPage } = await import('../src/views/api-docs.js')
  const html = apiDocsPage()

  it('contains link to /api/v1/openapi.json', () => {
    assert.ok(html.includes('/api/v1/openapi.json'))
  })

  it('contains link to /api/v1/docs.md', () => {
    assert.ok(html.includes('/api/v1/docs.md'))
  })

  it('mentions OpenAPI 3.1', () => {
    assert.ok(html.includes('OpenAPI'))
  })
})

// ─── Integration: llms.txt links ────────────────────────────────────────────

describe('llms.txt content', async () => {
  // We can't easily test the route handler in isolation (it uses db),
  // but we can verify the template by checking the source file.
  const pagesSource = readFileSync(join(__dirname, '../src/routes/pages.js'), 'utf-8')

  it('llms.txt route contains API_SPEC line with openapi.json URL', () => {
    assert.ok(pagesSource.includes('API_SPEC:'), 'Missing API_SPEC line in llms.txt route')
    assert.ok(pagesSource.includes('openapi.json'), 'Missing openapi.json reference in llms.txt route')
  })

  it('llms.txt route contains API_DOCS_MD line with docs.md URL', () => {
    assert.ok(pagesSource.includes('API_DOCS_MD:'), 'Missing API_DOCS_MD line in llms.txt route')
    assert.ok(pagesSource.includes('docs.md'), 'Missing docs.md reference in llms.txt route')
  })
})

// ─── Verified param + domain_verified field — OpenAPI spec (#125) ────────────

describe('OpenAPI spec — verified param and domain_verified field', async () => {
  const { openapiSpec } = await import('../src/openapi.js')
  const servicesPath = openapiSpec.paths['/api/v1/services']
  const schemas = openapiSpec.components?.schemas

  it('parameters include verified', () => {
    const paramNames = servicesPath.get.parameters.map(p => p.name)
    assert.ok(paramNames.includes('verified'), 'Missing parameter: verified')
  })

  it('Service schema includes domain_verified as integer', () => {
    const prop = schemas.Service.properties.domain_verified
    assert.ok(prop, 'domain_verified missing from Service schema')
  })
})

// ─── Dual-protocol fields — OpenAPI spec (#90) ─────────────────────────────

describe('OpenAPI spec — dual-protocol fields', async () => {
  const { openapiSpec } = await import('../src/openapi.js')
  const schemas = openapiSpec.components.schemas
  const detailPath = openapiSpec.paths['/api/v1/services/{id}']
  const registerPath = openapiSpec.paths['/api/v1/register']

  it('Service schema has related_protocols as array of string', () => {
    const prop = schemas.Service.properties.related_protocols
    assert.ok(prop, 'related_protocols property missing from Service schema')
    assert.equal(prop.type, 'array')
    assert.equal(prop.items.type, 'string')
  })

  it('detail endpoint 200 response includes related_services', () => {
    const schema200 = detailPath.get.responses['200'].content['application/json'].schema
    // related_services should be in the allOf block alongside health_checks
    const extraProps = schema200.allOf[1].properties
    assert.ok(extraProps.related_services, 'related_services missing from detail 200 response')
    assert.equal(extraProps.related_services.type, 'array')
    const itemProps = extraProps.related_services.items.properties
    assert.ok(itemProps.id, 'related_services items missing id')
    assert.ok(itemProps.protocol, 'related_services items missing protocol')
    assert.ok(itemProps.health_status, 'related_services items missing health_status')
    assert.ok(itemProps.reliability_score, 'related_services items missing reliability_score')
  })

  it('registration 201 response includes also_registered', () => {
    const schema201 = registerPath.post.responses['201'].content['application/json'].schema
    const prop = schema201.properties.also_registered
    assert.ok(prop, 'also_registered missing from 201 response')
    assert.equal(prop.type, 'array')
    assert.ok(prop.items.$ref, 'also_registered items should use $ref to Service schema')
  })

  it('registration 422 response has structured content/schema with probe object', () => {
    const resp422 = registerPath.post.responses['422']
    assert.ok(resp422.content, '422 response missing content block')
    const schema = resp422.content['application/json'].schema
    assert.ok(schema.properties.probe, '422 schema missing probe property')
    const probeProps = schema.properties.probe.properties
    assert.ok(probeProps.httpStatus, 'probe missing httpStatus')
    assert.ok(probeProps.headersPresent, 'probe missing headersPresent')
    assert.ok(probeProps.bodySnippet, 'probe missing bodySnippet')
    assert.ok(probeProps.detectedProtocols, 'probe missing detectedProtocols')
    // suggestedProtocol is a top-level optional field
    assert.ok(schema.properties.suggestedProtocol, '422 schema missing suggestedProtocol')
  })
})

// ─── Dual-protocol fields — api-docs page (#90) ────────────────────────────

describe('API docs page — dual-protocol fields', async () => {
  const { apiDocsPage } = await import('../src/views/api-docs.js')
  const html = apiDocsPage()

  it('mentions related_protocols in response example', () => {
    assert.ok(html.includes('related_protocols'), 'api-docs page missing related_protocols')
  })

  it('mentions related_services for detail endpoint', () => {
    assert.ok(html.includes('related_services'), 'api-docs page missing related_services')
  })

  it('mentions also_registered for registration', () => {
    assert.ok(html.includes('also_registered'), 'api-docs page missing also_registered')
  })

  it('mentions probe diagnostics for 422 response', () => {
    assert.ok(html.includes('probe'), 'api-docs page missing probe diagnostics mention')
  })
})

// ─── Cache-Control test ─────────────────────────────────────────────────────

describe('OpenAPI route — cache headers', async () => {
  // Verify the route source sets Cache-Control
  const docsRouteSource = readFileSync(join(__dirname, '../src/routes/api/docs.js'), 'utf-8')

  it('openapi.json and docs.md routes set Cache-Control public max-age=300 stale-while-revalidate=3600', () => {
    assert.ok(docsRouteSource.includes('openapi.json'), 'Missing openapi.json route')
    assert.ok(docsRouteSource.includes('public, max-age=300, stale-while-revalidate=3600'), 'Expected 5m SWR Cache-Control on docs routes')
    assert.ok(!docsRouteSource.includes('86400'), 'Must not retain 24h max-age=86400 on docs routes')
  })
})

// ─── Issue #587: Public OpenAPI hygiene, detail 39-key schema, sort & 50/hr docs ─

describe('OpenAPI & api-docs hygiene, 39-key detail schema, sort defaults, and 50/hr register limit (#587)', async () => {
  const { openapiSpec, generateMarkdownDocs } = await import('../src/openapi.js')
  const { apiDocsPage } = await import('../src/views/api-docs.js')

  const REMOVED_ADMIN_SCHEMAS = [
    'PublicBackupStatus',
    'LossLedgerSummary',
    'LossLedgerSync',
    'LossLedgerRouteRow',
    'LossLedgerServiceRow',
    'MerkleReceiptsSummary',
    'KillSwitchRecord',
    'JanitorUndoBatch',
    'JanitorProposal',
  ]

  it('contains zero /api/v1/admin/* paths in openapiSpec and docs.md', () => {
    const adminPaths = Object.keys(openapiSpec.paths).filter(p => p.startsWith('/api/v1/admin'))
    assert.deepEqual(adminPaths, [], `Public OpenAPI must not expose admin paths: ${adminPaths.join(', ')}`)
    const md = generateMarkdownDocs(openapiSpec)
    assert.equal(md.includes('/api/v1/admin/'), false, 'docs.md must not expose /api/v1/admin/ paths')
  })

  it('contains zero orphaned admin-only schemas in components.schemas', () => {
    const schemas = openapiSpec.components.schemas
    for (const name of REMOVED_ADMIN_SCHEMAS) {
      assert.equal(Object.prototype.hasOwnProperty.call(schemas, name), false, `Admin schema ${name} must be removed`)
    }
  })

  it('documents 50 registrations per hour per IP in OpenAPI and /api-docs', () => {
    const desc429 = openapiSpec.paths['/api/v1/register'].post.responses['429'].description
    assert.match(desc429, /50 registrations per hour per IP/)
    assert.doesNotMatch(desc429, /10 registrations per hour per IP/)

    const html = apiDocsPage()
    assert.match(html, /50 registrations per hour per IP/)
    assert.doesNotMatch(html, /10 registrations per hour per IP/)
  })

  it('documents per-column sort default directions and NULLS LAST in OpenAPI and /api-docs', () => {
    const params = openapiSpec.paths['/api/v1/services'].get.parameters
    const sortDesc = params.find(p => p.name === 'sort').description
    const orderDesc = params.find(p => p.name === 'order').description
    const combined = `${sortDesc} ${orderDesc}`
    assert.match(combined, /reliability.*desc|desc.*reliability/i)
    assert.match(combined, /NULL/i)

    const html = apiDocsPage()
    const servicesSection = html.slice(html.indexOf('/api/v1/services</span>'), html.indexOf('/api/v1/services/:id</span>'))
    assert.match(servicesSection, /NULL/i)
    assert.match(servicesSection, /reliability/i)
  })

  it('GET /api/v1/services/{id} 200 schema declares exact 41 public keys via allOf', () => {
    const schema200 = openapiSpec.paths['/api/v1/services/{id}'].get.responses['200'].content['application/json'].schema
    assert.equal(schema200.allOf.length, 2)
    assert.equal(schema200.allOf[0].$ref, '#/components/schemas/Service')
    const baseKeys = Object.keys(openapiSpec.components.schemas.Service.properties)
    const extraKeys = Object.keys(schema200.allOf[1].properties)
    const combined = new Set([...baseKeys, ...extraKeys])
    assert.equal(combined.size, 41, `Expected 41 detail keys, got ${combined.size}`)
    for (const k of ['input_schema', 'output_schema', 'agent_spec_url', 'verified', 'resale_tier', 'mpp_intent', 'health_checks', 'related_services']) {
      assert.ok(extraKeys.includes(k), `Detail schema missing ${k}`)
    }
    assert.deepEqual(openapiSpec.components.schemas.Service.properties.privacy_tier, {
      type: ['string', 'null'],
      enum: ['green', 'yellow', 'red', null],
    })
  })

  it('Service, DiscoveryCandidate, FallbackCandidate, and CapabilityRoute declare privacy_tier enum (#613)', () => {
    const { DiscoveryCandidate, FallbackCandidate, CapabilityRoute, Service } = openapiSpec.components.schemas
    assert.deepEqual(
      Service.properties.privacy_tier,
      { type: ['string', 'null'], enum: ['green', 'yellow', 'red', null] },
      'Service schema must declare privacy_tier enum (33 keys)'
    )
    for (const [name, schema] of [
      ['DiscoveryCandidate', DiscoveryCandidate],
      ['FallbackCandidate', FallbackCandidate],
      ['CapabilityRoute', CapabilityRoute],
    ]) {
      assert.deepEqual(
        schema.properties.privacy_tier,
        { type: ['string', 'null'], enum: ['green', 'yellow', 'red', null] },
        `${name} must declare privacy_tier enum`
      )
    }
  })
})

// ─── Issue #336: Services query validation, source enum, UUID docs parity ───

describe('OpenAPI & api-docs parity for GET /api/v1/services and UUID IDs (#336)', async () => {
  const { openapiSpec } = await import('../src/openapi.js')
  const { apiDocsPage } = await import('../src/views/api-docs.js')
  const { SUPPORTED_SERVICE_QUERY_PARAMS, VALID_SOURCE } = await import('../src/queries/service-params.js')

  it('GET /api/v1/services documents exactly all 24 supported query params', () => {
    const paramNames = openapiSpec.paths['/api/v1/services'].get.parameters.map(p => p.name).sort()
    assert.deepEqual(paramNames, [...SUPPORTED_SERVICE_QUERY_PARAMS].sort())
  })

  it('GET /api/v1/services source enum equals VALID_SOURCE and sort enum includes registered_at', () => {
    const params = openapiSpec.paths['/api/v1/services'].get.parameters
    const sourceParam = params.find(p => p.name === 'source')
    assert.deepEqual(sourceParam.schema.enum, [...VALID_SOURCE].sort())

    const sortParam = params.find(p => p.name === 'sort')
    assert.ok(sortParam.schema.enum.includes('registered_at'), 'sort enum must include registered_at')
  })

  it('GET /api/v1/services documents structured 400 response', () => {
    const resp400 = openapiSpec.paths['/api/v1/services'].get.responses['400']
    assert.ok(resp400, 'GET /api/v1/services must document 400 response')
    const props = resp400.content?.['application/json']?.schema?.properties
    assert.deepEqual(Object.keys(props || {}).sort(), ['error', 'supported_params', 'unsupported_params'])
  })

  it('/api/v1/services/{id} (get, patch, delete) documents full UUID requirement', () => {
    const pathSpec = openapiSpec.paths['/api/v1/services/{id}']
    for (const method of ['get', 'patch', 'delete']) {
      const idParam = pathSpec[method].parameters.find(p => p.name === 'id' && p.in === 'path')
      assert.ok(idParam, `Missing id path param on ${method.toUpperCase()} /api/v1/services/{id}`)
      assert.match(idParam.description, /uuid/i, `${method.toUpperCase()} /api/v1/services/{id} id description should mention full UUID`)
    }
  })

  it('apiDocsPage documents 400, all 13 VALID_SOURCE values, MPP, and full UUID examples', () => {
    const html = apiDocsPage()
    const servicesStart = html.indexOf('/api/v1/services</span>')
    const detailStart = html.indexOf('/api/v1/services/:id</span>')
    assert.ok(servicesStart !== -1 && detailStart !== -1, 'Expected services and services/:id sections in api-docs')

    const servicesSection = html.slice(servicesStart, detailStart)
    assert.ok(servicesSection.includes('MPP'), 'services section should mention MPP protocol')
    assert.ok(servicesSection.includes('<code>400</code>'), 'services section should document 400 response code')
    assert.ok(servicesSection.includes('registered_at'), 'services section should document registered_at sort')
    for (const src of VALID_SOURCE) {
      assert.ok(servicesSection.includes(`<code>${src}</code>`), `services section missing source: ${src}`)
    }
    for (const param of ['l402_compliant', 'exclude_templates', 'quarantined', 'l402', 'search', 'health_status']) {
      assert.ok(servicesSection.includes(param), `services section missing param: ${param}`)
    }

    const categoriesStart = html.indexOf('/api/v1/categories</span>', detailStart)
    const detailSection = html.slice(detailStart, categoriesStart)
    assert.match(detailSection, /uuid/i, 'services/:id section should document full UUID requirement')
    assert.ok(!html.includes('GET /api/v1/services/1'), 'api-docs must not use integer ID example GET /api/v1/services/1')
    assert.ok(!html.includes('&quot;id&quot;: 1,'), 'api-docs response sample must not use integer id: 1')
  })
})

// ─── Issue #335: Service schema 32-key parity, SQLite 0/1 flags, null semantics ─

describe('OpenAPI & api-docs parity for Service schema and flag/null semantics (#335)', async () => {
  const { openapiSpec, generateMarkdownDocs } = await import('../src/openapi.js')
  const { apiDocsPage } = await import('../src/views/api-docs.js')

  const SQLITE_FLAGS = [
    'featured',
    'domain_verified',
    'x402_payment_valid',
    'x402_asset_known',
    'x402_facilitator_reachable',
    'l402_compliant',
    'lnget_compatible',
  ]

  it('Service schema declares 33 properties including privacy_tier, l402_compliant, probe_status, and l402_degrade_reason', () => {
    const props = openapiSpec.components.schemas.Service.properties
    assert.equal(Object.keys(props).length, 33, `Expected 33 Service properties, got ${Object.keys(props).length}`)

    assert.ok(props.l402_compliant, 'Service schema missing l402_compliant')
    assert.ok(props.probe_status, 'Service schema missing probe_status')
    assert.deepEqual(props.probe_status.type, ['string', 'null'])
    assert.deepEqual(props.probe_status.enum, ['probeable', 'unprobeable', null])

    assert.ok(props.l402_degrade_reason, 'Service schema missing l402_degrade_reason')
    assert.deepEqual(props.l402_degrade_reason.type, ['string', 'null'])
  })

  it('all 7 SQLite integer flags on Service use type ["integer", "null"], enum [0, 1, null], and accurate descriptions', () => {
    const props = openapiSpec.components.schemas.Service.properties
    for (const flag of SQLITE_FLAGS) {
      const prop = props[flag]
      assert.ok(prop, `Service schema missing flag: ${flag}`)
      assert.deepEqual(prop.type, ['integer', 'null'], `${flag} must have type ['integer', 'null']`)
      assert.deepEqual(prop.enum, [0, 1, null], `${flag} must have enum [0, 1, null]`)
      assert.equal(typeof prop.description, 'string', `${flag} must have a description`)
      assert.match(prop.description, /0\/1|SQLite/i, `${flag} description should note SQLite 0/1 encoding`)
    }

    assert.match(props.l402_compliant.description, /l402_format/, 'l402_compliant must mention derivation from l402_format')
    assert.match(props.l402_compliant.description, /lnget_compatible/, 'l402_compliant should advise preferring l402_format and lnget_compatible')
    assert.match(props.l402_compliant.description, /l402_degrade_reason|payment[- ]hash/i, 'l402_compliant must clarify format-only vs payment-hash mismatch')

    assert.match(props.x402_facilitator_reachable.description, /facilitator URL/i, 'x402_facilitator_reachable must mention declared facilitator URL')
    assert.match(props.x402_facilitator_reachable.description, /unmeasured|not unreachable/i, 'x402_facilitator_reachable must explain null means unmeasured, not unreachable')
  })

  it('DiscoveryCandidate, FallbackCandidate, and CapabilityRoute preserve boolean schemas', () => {
    const { DiscoveryCandidate, FallbackCandidate, CapabilityRoute } = openapiSpec.components.schemas
    for (const [name, schema, boolFields] of [
      ['DiscoveryCandidate', DiscoveryCandidate, ['featured', 'domain_verified', 'verified', 'x402_payment_valid', 'lnget_compatible']],
      ['FallbackCandidate', FallbackCandidate, ['lnget_compatible', 'delivery_verified']],
      ['CapabilityRoute', CapabilityRoute, ['featured', 'domain_verified', 'verified', 'x402_payment_valid', 'lnget_compatible']],
    ]) {
      for (const field of boolFields) {
        const type = schema.properties[field].type
        const isBool = type === 'boolean' || (Array.isArray(type) && type.includes('boolean'))
        assert.ok(isBool, `${name}.${field} must remain boolean, got ${JSON.stringify(type)}`)
      }
    }
  })

  it('/api/v1/docs.md markdown output documents SQLite 0/1 flag encoding, l402_compliant, and x402_facilitator_reachable null semantics', () => {
    const md = generateMarkdownDocs(openapiSpec)
    assert.match(md, /SQLite.*0\/1|0\/1.*SQLite/i, 'docs.md must mention SQLite 0/1 flag encoding')
    assert.match(md, /l402_compliant/, 'docs.md must mention l402_compliant')
    assert.match(md, /x402_facilitator_reachable/, 'docs.md must mention x402_facilitator_reachable')
    assert.match(md, /unmeasured.*not unreachable|no facilitator URL/i, 'docs.md must explain x402_facilitator_reachable null semantics')
  })

  it('apiDocsPage response sample includes all 32 keys and documents SQLite 0/1 flags and null semantics', () => {
    const html = apiDocsPage()
    const serviceKeys = Object.keys(openapiSpec.components.schemas.Service.properties)
    for (const key of serviceKeys) {
      assert.ok(html.includes(`&quot;${key}&quot;`), `api-docs response sample missing key: ${key}`)
    }
    assert.match(html, /0\/1/, 'api-docs must document SQLite 0/1 flag encoding')
    assert.match(html, /\/api\/v2\/discover/, 'api-docs must contrast v1 integer flags with /api/v2/discover booleans')
    assert.match(html, /\/api\/v1\/capabilities\/:slug\/routes/, 'api-docs must contrast v1 integer flags with /api/v1/capabilities/:slug/routes booleans')
    assert.match(html, /x402_facilitator_reachable/, 'api-docs must document x402_facilitator_reachable')
    assert.match(html, /unmeasured|not unreachable/i, 'api-docs must explain x402_facilitator_reachable null means unmeasured, not unreachable')
  })
})

// ─── Issue #516: bulk-delete OpenAPI, api-docs, and verify page parity ──────

describe('OpenAPI, api-docs, and verify page parity for POST /api/v1/services/bulk-delete (#516)', async () => {
  const { openapiSpec } = await import('../src/openapi.js')
  const { apiDocsPage } = await import('../src/views/api-docs.js')
  const { verifyPage } = await import('../src/views/verify.js')

  it('OpenAPI schema uses anyOf (service_ids/ids) and string items on request and response', () => {
    const op = openapiSpec.paths['/api/v1/services/bulk-delete']?.post
    assert.ok(op, 'POST /api/v1/services/bulk-delete missing from OpenAPI spec')
    const reqSchema = op.requestBody.content['application/json'].schema
    assert.deepEqual([...reqSchema.required].sort(), ['domain', 'verification_token'])
    assert.deepEqual(reqSchema.anyOf, [{ required: ['service_ids'] }, { required: ['ids'] }])
    assert.equal(reqSchema.properties.service_ids?.items?.type, 'string')
    assert.equal(reqSchema.properties.ids?.items?.type, 'string')

    const resProps = op.responses['200'].content['application/json'].schema.properties
    assert.equal(resProps.deleted?.items?.type, 'string')
    assert.equal(resProps.skipped?.items?.type, 'string')
  })

  it('apiDocsPage and verifyPage document service_ids primary, ids alias, and string UUIDs (not integer IDs)', () => {
    const docsHtml = apiDocsPage()
    const bulkStart = docsHtml.indexOf('/api/v1/services/bulk-delete')
    assert.ok(bulkStart !== -1, 'bulk-delete section missing from api-docs')
    const bulkSection = docsHtml.slice(bulkStart, bulkStart + 2500)
    assert.ok(bulkSection.includes('service_ids'), 'api-docs bulk-delete must document service_ids')
    assert.ok(bulkSection.includes('ids'), 'api-docs bulk-delete must document ids alias')
    assert.ok(!bulkSection.includes('[101, 102, 103]'), 'api-docs bulk-delete must not use integer ID example')

    const verifyHtml = verifyPage()
    const vStart = verifyHtml.indexOf('/api/v1/services/bulk-delete')
    assert.ok(vStart !== -1, 'bulk-delete section missing from verify page')
    const vSection = verifyHtml.slice(vStart, vStart + 1200)
    assert.ok(vSection.includes('service_ids'), 'verify page bulk-delete must document service_ids')
    assert.ok(vSection.includes('ids'), 'verify page bulk-delete must document ids alias')
    assert.ok(!vSection.includes('[101, 102, 103]'), 'verify page bulk-delete must not use integer ID example')
  })
})

// ─── Issue #535: WS5-1 REST Execution Gateway /v1/* OpenAPI 3.1 parity ──────

describe('OpenAPI spec — WS5-1 /v1/* execution gateway routes (#535)', async () => {
  const { openapiSpec } = await import('../src/openapi.js')

  const expectedPaths = [
    ['/v1/invoke', 'post'],
    ['/v1/route/web-search', 'post'],
    ['/v1/route/web-scrape', 'post'],
    ['/v1/route/company-filings', 'post'],
    ['/v1/route/compliance-check', 'post'],
    ['/v1/route/crypto-market', 'post'],
    ['/v1/discover', 'get'],
    ['/v1/quote', 'post'],
    ['/v1/account/balance', 'get'],
    ['/v1/receipts/{seq}/proof', 'get'],
  ]

  it('documents all 10 /v1/* execution gateway paths with bearerAuth security', () => {
    assert.ok(openapiSpec.components?.securitySchemes?.bearerAuth)
    for (const [pathKey, method] of expectedPaths) {
      const op = openapiSpec.paths[pathKey]?.[method]
      assert.ok(op, `Missing OpenAPI operation ${method.toUpperCase()} ${pathKey}`)
      assert.deepEqual(op.security, [{ bearerAuth: [] }], `${method.toUpperCase()} ${pathKey} must require bearerAuth`)
      assert.ok(op.responses['200'], `${pathKey} must document 200`)
      assert.ok(op.responses['401'], `${pathKey} must document 401`)
      assert.ok(op.responses['403'], `${pathKey} must document 403`)
      assert.ok(op.responses['429'], `${pathKey} must document 429`)
    }
  })

  it('documents optional attribution and Idempotency-Key headers on execution routes', () => {
    for (const pathKey of ['/v1/invoke', '/v1/route/web-search', '/v1/route/company-filings']) {
      const params = openapiSpec.paths[pathKey].post.parameters || []
      const names = params.map(p => p.name)
      assert.ok(names.includes('Idempotency-Key'), `${pathKey} must document Idempotency-Key header`)
      assert.ok(names.includes('X-402-Referer'), `${pathKey} must document X-402-Referer header`)
      assert.ok(names.includes('X-402-Title'), `${pathKey} must document X-402-Title header`)
    }
  })

  it('does not falsely claim UK Companies House or $0-COGS Financial Datasets', () => {
    const raw = JSON.stringify(openapiSpec)
    assert.equal(/UK Companies House/i.test(raw), false, 'OpenAPI must not claim UK Companies House')
    assert.equal(/Financial Datasets/i.test(raw), false, 'OpenAPI must not claim Financial Datasets')
  })

  it('Issue #663: /v1/invoke and /v1/quote document service_id, oneOf exclusivity, array params, 404 responses, and keep 200 properties clean of payload_redacted', () => {
    for (const pathKey of ['/v1/invoke', '/v1/quote']) {
      const op = openapiSpec.paths[pathKey].post
      const reqSchema = op.requestBody.content['application/json'].schema
      assert.equal(reqSchema.required, undefined, `${pathKey} must use oneOf instead of required: ['capability']`)
      assert.deepEqual(reqSchema.oneOf, [{ required: ['capability'] }, { required: ['service_id'] }])
      assert.ok(reqSchema.properties.service_id, `${pathKey} must declare service_id property`)
      assert.deepEqual(reqSchema.properties.params.type, ['object', 'array'])
      assert.ok(op.responses['404'], `${pathKey} must document 404 response`)
    }
    for (const pathKey of [
      '/v1/invoke',
      '/v1/route/web-search',
      '/v1/route/web-scrape',
      '/v1/route/company-filings',
      '/v1/route/compliance-check',
      '/v1/route/crypto-market',
      '/v1/route/doc-parse',
    ]) {
      const props200 = openapiSpec.paths[pathKey].post.responses['200'].content['application/json'].schema.properties
      assert.equal(
        Object.prototype.hasOwnProperty.call(props200, 'payload_redacted'),
        false,
        `${pathKey} 200 properties must NOT include payload_redacted`
      )
    }
  })
})
