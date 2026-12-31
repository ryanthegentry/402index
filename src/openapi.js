// OpenAPI 3.1 spec for the 402 Index API — served at GET /api/v1/openapi.json

import { VALID_SOURCE, SORT_COLUMNS } from './queries/service-params.js'

export const openapiSpec = {
  openapi: '3.1.0',
  info: {
    title: '402 Index API',
    description: 'Public API for the 402 Index — a protocol-agnostic directory of paid APIs (L402, x402, MPP) for AI agents.',
    version: '1.0.0',
    contact: { email: 'hello@402index.io' },
  },
  servers: [
    { url: 'https://402index.io', description: 'Production' },
  ],
  paths: {
    '/api/v1/services': {
      get: {
        summary: 'Search and filter paid API services',
        operationId: 'listServices',
        tags: ['Services'],
        parameters: [
          { name: 'protocol', in: 'query', schema: { type: 'string', enum: ['L402', 'x402', 'MPP'] }, description: 'Filter by payment protocol' },
          { name: 'category', in: 'query', schema: { type: 'string' }, description: 'Filter by category (prefix match — "crypto" matches "crypto/nft")' },
          { name: 'health', in: 'query', schema: { type: 'string', enum: ['healthy', 'degraded', 'down', 'unknown'] }, description: 'Filter by health status (alias: health_status)' },
          { name: 'health_status', in: 'query', schema: { type: 'string', enum: ['healthy', 'degraded', 'down', 'unknown'] }, description: 'Alias for health (health takes precedence when both are provided)' },
          { name: 'source', in: 'query', schema: { type: 'string', enum: [...VALID_SOURCE].sort() }, description: 'Filter by data source (matches standalone and merged multi-source rows)' },
          { name: 'probe_status', in: 'query', schema: { type: 'string', enum: ['probeable', 'unprobeable'] }, description: 'Filter by probe status (probeable or unprobeable)' },
          { name: 'q', in: 'query', schema: { type: 'string' }, description: 'Hybrid semantic + LIKE search (alias: search). When q is present and no explicit sort is specified, results are re-ranked using a 5-tier composite: (A) exact name match, (B) LIKE name, (C) LIKE description, (D) cosine similarity from embeddings, (E) default order. Semantic search requires embeddings to be backfilled. Falls back to LIKE-only if the embedding service is unavailable.' },
          { name: 'search', in: 'query', schema: { type: 'string' }, description: 'Alias for q (q takes precedence when both are provided)' },
          { name: 'featured', in: 'query', schema: { type: 'boolean' }, description: 'Only return featured services' },
          { name: 'max_price_usd', in: 'query', schema: { type: 'number', minimum: 0 }, description: 'Maximum price in USD' },
          { name: 'payment_asset', in: 'query', schema: { type: 'string' }, description: 'Filter by payment asset (e.g. BTC, USDC)' },
          { name: 'sort', in: 'query', schema: { type: 'string', enum: Object.keys(SORT_COLUMNS) }, description: 'Sort field' },
          { name: 'order', in: 'query', schema: { type: 'string', enum: ['asc', 'desc'] }, description: 'Sort order' },
          { name: 'payment_valid', in: 'query', schema: { type: 'boolean' }, description: 'Filter by verified paywall validity across protocols (x402: x402_payment_valid=1; L402 and MPP: health_status=healthy)' },
          { name: 'verified', in: 'query', schema: { type: 'boolean' }, description: 'Only services whose 402 challenge parsed (x402: valid payment headers, L402/MPP: healthy). This is not proof a payment settles. Domain-verified services ranked first. Recommended for agents making payment decisions.' },
          { name: 'l402_compliant', in: 'query', schema: { type: 'boolean' }, description: 'Filter L402 endpoints by spec-compliant macaroon format (true: v2_tlv/v1_binary; false: v0_text/json/unknown)' },
          { name: 'l402_format', in: 'query', schema: { type: 'string', enum: ['v2_tlv', 'v1_binary', 'v0_text', 'json', 'unknown'] }, description: 'Filter L402 endpoints by macaroon token format' },
          { name: 'lnget_compatible', in: 'query', schema: { type: 'boolean' }, description: 'Filter L402 endpoints by lnget client compatibility' },
          { name: 'exclude_templates', in: 'query', schema: { type: 'boolean' }, description: 'Exclude template, demo, and template-cluster endpoints from results' },
          { name: 'quarantined', in: 'query', schema: { type: 'boolean' }, description: 'Include services on quarantined hosts when true' },
          { name: 'l402', in: 'query', schema: { type: 'string', enum: ['require'] }, description: 'Set to "require" to immediately request an L402 payment challenge instead of using the free tier' },
          { name: 'cursor', in: 'query', schema: { type: 'string' }, description: 'Opaque keyset pagination cursor (ordered by id ASC). Pass ?cursor= to start page 1 and follow next_cursor. Cannot be combined with offset > 0, text search (q/search), or explicit sort/order.' },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 }, description: 'Results per page' },
          { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 10000 }, description: 'Pagination offset (max 10000; max 1000 for hybrid ?q=/?search= without explicit ?sort=). For deep catalog traversal, use ?cursor= (following next_cursor) or /api/v1/catalog.jsonl.gz.' },
        ],
        responses: {
          '200': {
            description: 'Paginated list of services. On /api/v1/services and /api/v1/services/{id}, the 7 boolean-like flag fields (featured, domain_verified, x402_payment_valid, x402_asset_known, x402_facilitator_reachable, l402_compliant, lnget_compatible) use SQLite integer 0/1/null encoding (unlike JSON booleans on /api/v2/discover and /api/v1/capabilities/{slug}/routes). l402_compliant is derived from l402_format (1=binary v2_tlv/v1_binary, 0=legacy/non-binary v0_text/json/unknown, null=non-L402 or unprobed) and reflects macaroon format only — payment-hash mismatches degrade health_status and populate l402_degrade_reason. x402_facilitator_reachable is only measured when an x402 challenge explicitly declares a facilitator URL; null means no facilitator URL was declared (unmeasured, not unreachable).',
            headers: {
              'X-402index-Search-Degraded': {
                description: 'Present when semantic search was attempted but failed. Indicates the reason the response was served from LIKE-only fallback.',
                schema: { type: 'string', enum: ['no-api-key', 'embed-timeout', 'embed-error', 'circuit-open', 'vec-deadline', 'vec-unavailable', 'vec-slow-circuit', 'vec-warming', 'vec-worker-unavailable'] },
              },
              'X-402index-Semantic-Cap': {
                description: "'true' when semantic neighbors were truncated at the top-K boundary. Consumers should treat pagination beyond this window as unreliable. Always present on every /api/v1/services response.",
                schema: { type: 'string', enum: ['true', 'false'] },
              },
            },
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                services: { type: 'array', items: { $ref: '#/components/schemas/Service' } },
                total: { type: ['integer', 'null'], description: 'Total matching services, or null in keyset cursor mode (?cursor=). In offset mode, cached per filter set for up to 60 s (up to ~90 s at origin when layered with the 30 s response cache).' },
                limit: { type: 'integer' },
                offset: { type: 'integer' },
                next_cursor: { type: ['string', 'null'], description: 'Present only in cursor mode (?cursor=). Opaque cursor for the next page, or null on the final page.' },
              },
            } } },
          },
          '400': {
            description: 'Invalid query parameters — unsupported parameter(s), offset above cap (max 10000; max 1000 for hybrid ?q=/?search=), or invalid/incompatible ?cursor= combination',
            content: { 'application/json': { schema: {
              type: 'object',
              required: ['error'],
              properties: {
                error: { type: 'string' },
                unsupported_params: { type: 'array', items: { type: 'string' } },
                supported_params: { type: 'array', items: { type: 'string' } },
              },
            } } },
          },
          '402': {
            description: 'L402 payment required (rate limit exceeded). The WWW-Authenticate header contains a Lightning invoice.',
            headers: {
              'WWW-Authenticate': { schema: { type: 'string' }, description: 'L402 macaroon="<macaroon>", invoice="<bolt11>"' },
            },
          },
        },
      },
    },

    '/api/v1/services/{id}': {
      get: {
        summary: 'Get full details for a single service',
        operationId: 'getService',
        tags: ['Services'],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Full service UUID (prefixes are not supported)' },
        ],
        responses: {
          '200': {
            description: 'Service with health check history. On /api/v1/services and /api/v1/services/{id}, boolean-like flag fields (featured, domain_verified, x402_payment_valid, x402_asset_known, x402_facilitator_reachable, l402_compliant, lnget_compatible) use SQLite integer 0/1/null encoding; l402_compliant reflects binary macaroon format only (derived from l402_format; payment-hash mismatches degrade health_status and populate l402_degrade_reason); x402_facilitator_reachable: null means no facilitator URL was declared (unmeasured, not unreachable).',
            content: { 'application/json': { schema: {
              allOf: [
                { $ref: '#/components/schemas/Service' },
                { type: 'object', properties: {
                  health_checks: { type: 'array', items: { $ref: '#/components/schemas/HealthCheck' } },
                  related_services: { type: 'array', items: { type: 'object', properties: {
                    id: { type: 'string' },
                    protocol: { type: 'string', enum: ['L402', 'x402', 'MPP'] },
                    health_status: { type: ['string', 'null'] },
                    price_sats: { type: ['integer', 'null'] },
                    price_usd: { type: ['number', 'null'] },
                    payment_asset: { type: ['string', 'null'] },
                    payment_network: { type: ['string', 'null'] },
                    reliability_score: { type: ['number', 'null'] },
                    uptime_30d: { type: ['number', 'null'] },
                    latency_p50_ms: { type: ['integer', 'null'] },
                  } }, description: 'Other protocol listings for the same URL (same endpoint, different payment protocol)' },
                } },
              ],
            } } },
          },
          '404': { description: 'Service not found' },
        },
      },
      patch: {
        summary: 'Edit a listing by verified domain owner',
        operationId: 'editService',
        tags: ['Domain Verification'],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Full service UUID (prefixes are not supported)' },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['domain', 'verification_token'],
            properties: {
              domain: { type: 'string', description: 'Verified domain' },
              verification_token: { type: 'string', description: 'Token from domain claim (ongoing credential)' },
              name: { type: 'string' },
              description: { type: 'string' },
              category: { type: 'string' },
              price_usd: { type: 'number' },
              price_sats: { type: 'integer' },
              payment_asset: { type: 'string' },
              payment_network: { type: 'string' },
              http_method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'DELETE'], description: 'HTTP method that triggers the paywall' },
            },
          } } },
        },
        responses: {
          '200': {
            description: 'Service updated',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Service' } } },
          },
          '400': { description: 'Missing domain/token, no valid fields, field exceeds max length, or invalid price/http_method' },
          '403': { description: 'Invalid token, unverified domain, or domain mismatch' },
          '404': { description: 'Service not found' },
        },
      },
      delete: {
        summary: 'Soft-delete a listing by verified domain owner',
        operationId: 'deleteService',
        tags: ['Domain Verification'],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Full service UUID (prefixes are not supported)' },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['domain', 'verification_token'],
            properties: {
              domain: { type: 'string', description: 'Verified domain' },
              verification_token: { type: 'string', description: 'Token from domain claim (ongoing credential)' },
            },
          } } },
        },
        responses: {
          '200': {
            description: 'Service soft-deleted (or already deleted)',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                message: { type: 'string' },
                id: { type: 'integer' },
              },
            } } },
          },
          '400': { description: 'Missing domain or verification_token' },
          '403': { description: 'Invalid token, unverified domain, or domain mismatch' },
          '404': { description: 'Service not found' },
        },
      },
    },

    '/api/v1/services/{id}/fallbacks': {
      get: {
        summary: 'Get cross-host and cross-rail fallback endpoints for a service',
        operationId: 'getServiceFallbacks',
        tags: ['Services'],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Service ID' },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50, default: 10 }, description: 'Maximum fallback candidates to return' },
        ],
        responses: {
          '200': {
            description: 'Ranked deduplicated fallback candidates',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                service_id: { type: 'string' },
                fallbacks: { type: 'array', items: { $ref: '#/components/schemas/FallbackCandidate' } },
                total: { type: 'integer' },
                source: { type: 'string', enum: ['graph', 'sqlite-fallback'] },
                degraded_reason: { type: ['string', 'null'], enum: ['graph-disabled', 'graph-unavailable', 'graph-rebuilding', 'graph-error', null] },
              },
            } } },
          },
          '404': { description: 'Service not found' },
        },
      },
    },

    '/api/v1/capabilities/{slug}/routes': {
      get: {
        summary: 'Get ranked non-template routes and fallbacks for a capability',
        operationId: 'getCapabilityRoutes',
        tags: ['Discovery'],
        parameters: [
          { name: 'slug', in: 'path', required: true, schema: { type: 'string' }, description: 'Capability slug (e.g. finance-pricing)' },
          { name: 'protocol', in: 'query', schema: { type: 'string', enum: ['L402', 'x402', 'MPP', 'both'] }, description: 'Filter by payment protocol / rail' },
          { name: 'max_price_usd', in: 'query', schema: { type: 'number', minimum: 0 }, description: 'Maximum price in USD' },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 }, description: 'Maximum routes to return' },
        ],
        responses: {
          '200': {
            description: 'Ranked capability routes with attached fallback alternatives',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                capability: { type: 'string' },
                routes: { type: 'array', items: { $ref: '#/components/schemas/CapabilityRoute' } },
                total: { type: 'integer' },
                source: { type: 'string', enum: ['graph', 'sqlite-fallback'] },
                degraded_reason: { type: ['string', 'null'], enum: ['graph-disabled', 'graph-unavailable', 'graph-rebuilding', 'graph-error', null] },
              },
            } } },
          },
        },
      },
    },

    '/api/v2/discover': {
      get: {
        summary: 'Strict graph-backed multi-rail endpoint discovery for agents',
        operationId: 'discoverServicesV2',
        tags: ['Discovery'],
        parameters: [
          { name: 'q', in: 'query', schema: { type: 'string' }, description: 'Case-insensitive text search across name, description, and URL (alias: search)' },
          { name: 'capability', in: 'query', schema: { type: 'string' }, description: 'Capability slug or category name' },
          { name: 'protocol', in: 'query', schema: { type: 'string', enum: ['L402', 'x402', 'MPP', 'both'] }, description: 'Filter by payment protocol / rail' },
          { name: 'max_price_usd', in: 'query', schema: { type: 'number', minimum: 0 }, description: 'Maximum price in USD' },
          { name: 'min_reliability', in: 'query', schema: { type: 'number', minimum: 0, maximum: 100 }, description: 'Minimum reliability score (0-100)' },
          { name: 'include_templates', in: 'query', schema: { type: 'boolean', default: false }, description: 'Include template, demo, and template-cluster endpoints' },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 }, description: 'Maximum candidates to return' },
        ],
        responses: {
          '200': {
            description: 'Ranked non-template discovery candidates',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                candidates: { type: 'array', items: { $ref: '#/components/schemas/DiscoveryCandidate' } },
                total: { type: 'integer' },
                limit: { type: 'integer' },
                source: { type: 'string', enum: ['graph', 'sqlite-fallback'] },
                degraded_reason: { type: ['string', 'null'], enum: ['graph-disabled', 'graph-unavailable', 'graph-rebuilding', 'graph-error', null] },
              },
            } } },
          },
        },
      },
    },

    '/api/v1/services/bulk-delete': {
      post: {
        summary: 'Bulk soft-delete listings by verified domain owner',
        operationId: 'bulkDeleteServices',
        tags: ['Domain Verification'],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['domain', 'verification_token'],
            anyOf: [
              { required: ['service_ids'] },
              { required: ['ids'] },
            ],
            properties: {
              service_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 25, description: 'Service UUIDs to delete (max 25; primary field)' },
              ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 25, description: 'Accepted alias for service_ids (service_ids takes precedence when both are provided)' },
              domain: { type: 'string', description: 'Verified domain' },
              verification_token: { type: 'string', description: 'Token from domain claim' },
            },
          } } },
        },
        responses: {
          '200': {
            description: 'Bulk delete results',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                deleted: { type: 'array', items: { type: 'string' }, description: 'Service IDs successfully deleted' },
                skipped: { type: 'array', items: { type: 'string' }, description: 'Service IDs skipped (wrong domain, not found, malformed URL)' },
                reasons: { type: 'object', additionalProperties: { type: 'string' }, description: 'Reason each skipped ID was skipped' },
              },
            } } },
          },
          '400': { description: 'Missing fields, service_ids/ids not a non-empty array of non-empty strings, or exceeds 25 limit' },
          '403': { description: 'Invalid token or unverified domain' },
        },
      },
    },

    '/api/v1/health': {
      get: {
        summary: 'System health and sync status',
        operationId: 'getHealth',
        tags: ['System'],
        responses: {
          '200': {
            description: 'Health status with endpoint counts, protocol breakdown, and sync timestamps',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                status: { type: 'string', enum: ['ok'] },
                total_endpoints: { type: ['integer', 'null'] },
                distinct_services: { type: ['integer', 'null'] },
                distinct_providers_raw: { type: ['integer', 'null'] },
                distinct_providers: { type: ['integer', 'null'] },
                excluded_templates: { type: ['integer', 'null'] },
                excluded_demos: { type: ['integer', 'null'] },
                excluded_quarantined: { type: ['integer', 'null'] },
                excluded_retired: { type: ['integer', 'null'] },
                bazaar: {
                  type: 'object',
                  properties: {
                    upstream_total: { type: ['integer', 'null'] },
                    upstream_missing: { type: ['integer', 'null'] },
                    last_complete_pass: { type: ['integer', 'null'] },
                    last_complete_pass_at: { type: ['string', 'null'] },
                  },
                },
                by_protocol: { type: 'object', additionalProperties: {
                  type: 'object',
                  properties: {
                    endpoints: { type: 'integer' },
                    services: { type: 'integer' },
                    providers_raw: { type: 'integer' },
                    providers: { type: 'integer' },
                  },
                } },
                by_health: { type: 'object', additionalProperties: { type: 'integer' } },
                by_source: { type: 'object', additionalProperties: { type: 'integer' } },
                last_bazaar_sync: { type: ['string', 'null'] },
                last_satring_sync: { type: ['string', 'null'] },
                last_l402apps_sync: { type: ['string', 'null'] },
                last_mpp_sync: { type: ['string', 'null'] },
                last_health_check_run: { type: ['string', 'null'] },
                vec_available: { type: 'boolean' },
                vec_embeddings: { type: ['integer', 'null'] },
                vec_indexed: { type: ['integer', 'null'] },
                stats_computed_at: { type: ['string', 'null'], format: 'date-time' },
                embedding_queue_depth: { type: 'integer' },
                embedding_circuit: { type: 'string', enum: ['closed', 'open', 'half-open'] },
                embedding_circuit_failures: { type: 'integer' },
                embedding_circuit_opened_at: { type: ['string', 'null'], format: 'date-time' },
                embedding_half_open_trial: { type: 'boolean' },
                query_embedding_cache: {
                  type: 'object',
                  properties: {
                    size: { type: 'integer' },
                    hits: { type: 'integer' },
                    misses: { type: 'integer' },
                  },
                },
                vec_circuit: {
                  type: 'object',
                  properties: {
                    state: { type: 'string', enum: ['closed', 'open'] },
                    opened_at: { type: ['string', 'null'], format: 'date-time' },
                    cooldown_until: { type: ['string', 'null'], format: 'date-time' },
                    last_slow_ms: { type: ['integer', 'null'] },
                    trips: { type: 'integer' },
                    trip_ms: { type: 'integer' },
                    cooldown_ms: { type: 'integer' },
                  },
                },
                vec_knn_cache: {
                  type: 'object',
                  properties: {
                    size: { type: 'integer' },
                    hits: { type: 'integer' },
                    misses: { type: 'integer' },
                  },
                },
                vec_worker: {
                  type: 'object',
                  properties: {
                    enabled: { type: 'boolean' },
                    ready: { type: 'boolean' },
                    warming: { type: 'boolean' },
                    count: { type: 'integer' },
                    engine: { type: ['string', 'null'], enum: ['wasm-simd', 'js', null] },
                  },
                },
                backup: {
                  type: 'object',
                  properties: {
                    enabled: { type: 'boolean' },
                    in_progress: { type: 'boolean' },
                    last_success_at: { type: ['string', 'null'], format: 'date-time' },
                    age_hours: { type: ['number', 'null'] },
                    stale: { type: 'boolean' },
                    last_lock_ms: { type: ['integer', 'null'] },
                    last_bytes: { type: ['integer', 'null'] },
                    last_snapshot_id: { type: ['string', 'null'] },
                    last_error: { type: ['string', 'null'] },
                    consecutive_failures: { type: 'integer' },
                    last_verify_at: { type: ['string', 'null'], format: 'date-time' },
                    last_verify_ok: { type: ['boolean', 'null'] },
                  },
                },
                graph: {
                  type: 'object',
                  properties: {
                    available: { type: 'boolean' },
                    enabled: { type: 'boolean' },
                    ready: { type: 'boolean' },
                    syncing: { type: 'boolean' },
                    last_sync_at: { type: ['string', 'null'], format: 'date-time' },
                    last_sync_duration_ms: { type: ['integer', 'null'] },
                    last_error: { type: ['string', 'null'] },
                    endpoints: { type: ['integer', 'null'] },
                    capabilities: { type: ['integer', 'null'] },
                    hosts: { type: ['integer', 'null'] },
                    outcomes: { type: ['integer', 'null'] },
                    fallback_edges: { type: ['integer', 'null'] },
                  },
                },
              },
            } } },
          },
        },
      },
    },

    '/api/v1/categories': {
      get: {
        summary: 'List all categories with per-protocol endpoint counts',
        operationId: 'listCategories',
        tags: ['Discovery'],
        responses: {
          '200': {
            description: 'Category tree with L402/x402/MPP breakdown',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                categories: { type: 'object', additionalProperties: { $ref: '#/components/schemas/Category' } },
              },
            } } },
          },
        },
      },
    },

    '/api/v1/catalog.jsonl.gz': {
      get: {
        summary: 'Download pre-built gzipped NDJSON bulk catalog snapshot',
        operationId: 'getCatalogSnapshot',
        tags: ['Services'],
        parameters: [
          {
            name: 'If-None-Match',
            in: 'header',
            schema: { type: 'string' },
            description: 'ETag from a prior response for conditional 304 checks (supports strong ETags, W/ weak prefixes, comma-separated lists, and *)',
          },
        ],
        responses: {
          '200': {
            description: 'Raw gzipped NDJSON stream of all listed services (API_COLUMNS only, no Content-Encoding header). Rebuilt hourly in the background.',
            headers: {
              ETag: { schema: { type: 'string' }, description: 'Strong SHA-256 ETag of the compressed snapshot bytes' },
              'Last-Modified': { schema: { type: 'string' }, description: 'UTC timestamp when the snapshot was built' },
              'Content-Disposition': { schema: { type: 'string' }, description: 'attachment; filename="catalog.jsonl.gz"' },
              'Cache-Control': { schema: { type: 'string' }, description: 'public, max-age=1800, stale-while-revalidate=3600' },
            },
            content: {
              'application/gzip': {
                schema: { type: 'string', format: 'binary' },
              },
            },
          },
          '304': {
            description: 'Not Modified — client If-None-Match matches the current snapshot ETag',
            headers: {
              ETag: { schema: { type: 'string' } },
              'Last-Modified': { schema: { type: 'string' } },
              'Cache-Control': { schema: { type: 'string' } },
            },
          },
          '503': {
            description: 'Catalog snapshot is warming up after boot; retry shortly',
            headers: {
              'Retry-After': { schema: { type: 'string' }, description: 'Seconds to wait before retrying (60)' },
              'Cache-Control': { schema: { type: 'string' }, description: 'no-store' },
            },
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    error: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },

    '/api/v1/export.csv': {
      get: {
        summary: 'Export full directory as CSV (L402 payment required)',
        operationId: 'exportCsv',
        tags: ['Services'],
        responses: {
          '200': {
            description: 'CSV file download',
            content: { 'text/csv': { schema: { type: 'string' } } },
          },
          '402': {
            description: 'L402 payment required (500 sats). Pay the Lightning invoice to download.',
            headers: {
              'WWW-Authenticate': { schema: { type: 'string' }, description: 'L402 macaroon="<macaroon>", invoice="<bolt11>"' },
            },
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                error: { type: 'string' },
                message: { type: 'string' },
                invoice: { type: 'string' },
                macaroon: { type: 'string' },
                payment_hash: { type: 'string' },
                price_sats: { type: 'integer' },
                duration_hours: { type: 'integer' },
              },
            } } },
          },
          '503': {
            description: 'L402 payment gateway unavailable. The upstream Lightning payment rail cannot issue an invoice.',
            headers: {
              'Retry-After': { schema: { type: 'string' }, description: 'Seconds to wait before retrying (default 3600)' },
            },
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                error: { type: 'string' },
                reason: { type: 'string', enum: ['l402_gateway_unavailable'] },
                message: { type: 'string' },
                retry_after: { type: 'integer' },
              },
            } } },
          },
        },
      },
    },

    '/api/v1/stats/snapshots': {
      get: {
        summary: 'Historical daily snapshots of directory statistics',
        operationId: 'getSnapshots',
        tags: ['System'],
        parameters: [
          { name: 'days', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 365, default: 30 }, description: 'Number of days of history' },
        ],
        responses: {
          '200': {
            description: 'Array of daily snapshots',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                snapshots: { type: 'array', items: { $ref: '#/components/schemas/DailySnapshot' } },
                count: { type: 'integer' },
              },
            } } },
          },
        },
      },
    },

    '/api/v1/register': {
      post: {
        summary: 'Register a paid API endpoint (L402, x402, or MPP)',
        operationId: 'registerService',
        tags: ['Registration'],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['url', 'name', 'protocol'],
            properties: {
              url: { type: 'string', description: 'The endpoint URL to register' },
              name: { type: 'string', description: 'Display name for the service' },
              protocol: { type: 'string', enum: ['L402', 'x402', 'MPP'], description: 'Payment protocol (case-insensitive)' },
              description: { type: 'string' },
              category: { type: 'string' },
              contact_email: { type: 'string', format: 'email' },
              http_method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'DELETE'], default: 'GET' },
              probe_body: { type: 'string', description: 'JSON body for health check probes' },
              price_sats: { type: 'integer' },
              price_usd: { type: 'number' },
              payment_asset: { type: 'string' },
              payment_network: { type: 'string' },
              provider: { type: 'string' },
            },
          } } },
        },
        responses: {
          '201': {
            description: 'Service registered (pending review)',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                message: { type: 'string' },
                service: { $ref: '#/components/schemas/Service' },
                also_registered: { type: 'array', items: { $ref: '#/components/schemas/Service' }, description: 'Additional protocol listings auto-created when dual-protocol support is detected' },
                verification: { type: 'object', properties: {
                  protocol: { type: 'string', enum: ['L402', 'x402', 'MPP'] },
                  httpStatus: { type: 'integer' },
                  scheme: { type: 'string', description: 'L402 only' },
                  hasMacaroon: { type: 'boolean', description: 'L402 only' },
                  hasInvoice: { type: 'boolean', description: 'L402 only' },
                  accepts: { type: 'array', description: 'x402 only — payment requirements' },
                  assetKnown: { type: 'boolean', description: 'x402 only' },
                  version: { type: 'integer', description: 'x402 only (1 or 2)' },
                  method: { type: 'string', description: 'MPP only — payment method (e.g. tempo, stripe)' },
                  intent: { type: 'string', description: 'MPP only — payment intent' },
                  id: { type: 'string', description: 'MPP only — challenge ID' },
                  realm: { type: 'string', description: 'MPP only — realm' },
                } },
              },
            } } },
          },
          '400': { description: 'Missing required fields or invalid input' },
          '422': {
            description: 'Verification failed — endpoint did not return a valid protocol challenge',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                error: { type: 'string' },
                detail: { type: 'string' },
                probe: { type: 'object', properties: {
                  httpStatus: { type: 'integer', description: 'HTTP status code received from the endpoint' },
                  headersPresent: { type: 'object', properties: {
                    'WWW-Authenticate': { type: 'boolean' },
                    'PAYMENT-REQUIRED': { type: 'boolean' },
                  }, description: 'Which payment-related headers were present' },
                  bodySnippet: { type: ['string', 'null'], description: 'First bytes of response body' },
                  detectedProtocols: { type: 'array', items: { type: 'object', properties: {
                    protocol: { type: 'string' },
                    valid: { type: 'boolean' },
                  } }, description: 'All protocols detected regardless of which was requested' },
                } },
                suggestedProtocol: { type: 'string', description: 'Present only when a different protocol was detected than what was requested' },
              },
            } } },
          },
          '429': { description: 'Rate limited (10 registrations per hour per IP)' },
        },
      },
    },

    '/api/v1/opportunities': {
      get: {
        summary: 'Ecosystem gap analysis',
        operationId: 'listOpportunities',
        tags: ['Discovery'],
        parameters: [
          { name: 'protocol', in: 'query', schema: { type: 'string', enum: ['L402', 'x402', 'MPP'] }, description: 'Filter opportunities by protocol' },
        ],
        responses: {
          '200': {
            description: 'Identified gaps in protocol and category coverage',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                opportunities: { type: 'array', items: { $ref: '#/components/schemas/Opportunity' } },
                total: { type: 'integer' },
              },
            } } },
          },
          '503': {
            description: 'Opportunities cache is warming up; retry shortly.',
            headers: {
              'Retry-After': { schema: { type: 'string' }, description: 'Seconds to wait before retrying (30)' },
            },
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                error: { type: 'string' },
              },
            } } },
          },
        },
      },
    },

    '/feed.xml': {
      get: {
        summary: 'RSS 2.0 feed of indexed services',
        operationId: 'getRssFeed',
        tags: ['Distribution'],
        parameters: [
          { name: 'protocol', in: 'query', schema: { type: 'string', enum: ['L402', 'x402', 'MPP'] }, description: 'Filter by protocol' },
          { name: 'health', in: 'query', schema: { type: 'string', enum: ['healthy', 'degraded', 'down'] }, description: 'Filter by health status' },
          { name: 'type', in: 'query', schema: { type: 'string', enum: ['new'] }, description: '"new" for services added in the last 7 days' },
        ],
        responses: {
          '200': {
            description: 'RSS/XML feed with l402:service namespace extensions',
            content: { 'application/rss+xml': { schema: { type: 'string' } } },
          },
        },
      },
    },

    '/api/v1/webhooks': {
      post: {
        summary: 'Register a webhook for real-time notifications',
        operationId: 'createWebhook',
        tags: ['Webhooks'],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['url', 'secret'],
            properties: {
              url: { type: 'string', description: 'HTTPS callback URL' },
              secret: { type: 'string', description: 'Shared secret for HMAC-SHA256 signing (min 16 chars)' },
              events: { type: 'string', description: 'Comma-separated: service.new, service.health_changed, service.down' },
              protocol_filter: { type: 'string', enum: ['L402', 'x402', 'MPP'] },
            },
          } } },
        },
        responses: {
          '201': {
            description: 'Webhook registered',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                secret: { type: 'string' },
              },
            } } },
          },
        },
      },
    },

    '/api/v1/webhooks/{id}': {
      get: {
        summary: 'Check webhook status',
        operationId: 'getWebhook',
        tags: ['Webhooks'],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'X-Webhook-Secret', in: 'header', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Webhook details' },
          '401': { description: 'Missing or invalid X-Webhook-Secret' },
          '404': { description: 'Webhook not found' },
        },
      },
      delete: {
        summary: 'Delete a webhook',
        operationId: 'deleteWebhook',
        tags: ['Webhooks'],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'X-Webhook-Secret', in: 'header', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Webhook deleted' },
          '401': { description: 'Missing or invalid X-Webhook-Secret' },
          '404': { description: 'Webhook not found' },
        },
      },
    },

    '/api/v1/claim': {
      post: {
        summary: 'Initiate a domain claim for provider listing edits',
        operationId: 'claimDomain',
        tags: ['Domain Verification'],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['domain'],
            properties: {
              domain: { type: 'string', description: 'Hostname to claim (e.g. "api.example.com"). No protocol, path, or port.' },
              contact_email: { type: 'string', format: 'email', description: 'Optional contact email for the provider' },
            },
          } } },
        },
        responses: {
          '201': {
            description: 'New domain claim created',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                domain: { type: 'string' },
                verification_token: { type: 'string', description: '64-char hex token (256 bits of entropy)' },
                verification_url: { type: 'string', description: 'URL where the token file must be placed' },
                instructions: { type: 'string' },
              },
            } } },
          },
          '200': { description: 'Existing pending claim updated with new token' },
          '400': { description: 'Invalid domain format' },
          '409': { description: 'Domain already verified by another provider' },
          '429': { description: 'Rate limited (10 claims per hour per IP)' },
        },
      },
    },

    '/api/v1/claim/revoke': {
      post: {
        summary: 'Revoke a verified domain claim',
        operationId: 'revokeDomainClaim',
        tags: ['Domain Verification'],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['domain', 'verification_token'],
            properties: {
              domain: { type: 'string', description: 'Verified domain to revoke' },
              verification_token: { type: 'string', description: 'Current token (proves ownership)' },
            },
          } } },
        },
        responses: {
          '200': {
            description: 'Claim revoked',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                domain: { type: 'string' },
                status: { type: 'string', enum: ['revoked'] },
                message: { type: 'string' },
              },
            } } },
          },
          '400': { description: 'Missing domain or verification_token' },
          '403': { description: 'Invalid token or no verified claim for this domain' },
          '404': { description: 'No claim found for this domain' },
        },
      },
    },

    '/api/v1/admin/domains/{domain}/reset': {
      post: {
        summary: 'Reset a domain verification token (admin only)',
        operationId: 'adminResetDomain',
        tags: ['Admin'],
        parameters: [
          { name: 'domain', in: 'path', required: true, schema: { type: 'string' }, description: 'Domain to reset (e.g. api.example.com)' },
        ],
        security: [{ bearerAuth: [] }],
        responses: {
          '200': {
            description: 'Domain reset. Returns new token, hash, and instructions.',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                reset: { type: 'boolean' },
                domain: { type: 'string' },
                new_status: { type: 'string', enum: ['pending'] },
                expires_at: { type: 'string', description: 'New 72-hour expiry (SQLite datetime format)' },
                verification_token: { type: 'string', description: '64-char hex token (256 bits)' },
                verification_hash: { type: 'string', description: 'SHA-256 of the token (place at .well-known)' },
                verification_url: { type: 'string' },
                instructions: { type: 'string' },
              },
            } } },
          },
          '401': { description: 'Missing or invalid admin authorization' },
          '404': { description: 'No claim found for this domain' },
        },
      },
    },

    '/api/v1/admin/backup/status': {
      get: {
        summary: 'Get sanitized restic backup status (admin only)',
        operationId: 'adminGetBackupStatus',
        tags: ['Admin'],
        security: [{ bearerAuth: [] }],
        responses: {
          '200': {
            description: 'Current backup telemetry summary',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                backup: { $ref: '#/components/schemas/PublicBackupStatus' },
              },
            } } },
          },
          '401': { description: 'Missing or invalid admin authorization' },
          '503': { description: 'Admin auth not configured' },
        },
      },
    },

    '/api/v1/admin/loss-ledger': {
      get: {
        summary: 'Get mirrored router_outcomes loss ledger aggregates and signed Merkle receipt root (admin only)',
        operationId: 'adminGetLossLedger',
        tags: ['Admin'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'days', in: 'query', schema: { type: 'string' }, description: 'Lookback window in days (1..365) or "all" (default: all-time)' },
        ],
        responses: {
          '200': {
            description: 'Aggregated loss ledger and Merkle receipt status',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                window_days: { type: ['integer', 'null'] },
                summary: { $ref: '#/components/schemas/LossLedgerSummary' },
                sync: { $ref: '#/components/schemas/LossLedgerSync' },
                by_route: { type: 'array', items: { $ref: '#/components/schemas/LossLedgerRouteRow' } },
                by_service: { type: 'array', items: { $ref: '#/components/schemas/LossLedgerServiceRow' } },
                receipts: { $ref: '#/components/schemas/MerkleReceiptsSummary' },
              },
            } } },
          },
          '400': { description: 'Invalid days parameter' },
          '401': { description: 'Missing or invalid admin authorization' },
          '503': { description: 'Admin auth not configured' },
        },
      },
    },

    '/api/v1/admin/kill-switch': {
      get: {
        summary: 'List instant router kill switches via private mesh (admin only)',
        operationId: 'adminListKillSwitches',
        tags: ['Admin'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'include_inactive', in: 'query', schema: { type: 'string', enum: ['true', 'false'] }, description: 'Include inactive kill switch records' },
        ],
        responses: {
          '200': {
            description: 'Kill switches currently recorded by router',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                kill_switches: { type: 'array', items: { $ref: '#/components/schemas/KillSwitchRecord' } },
              },
            } } },
          },
          '400': { description: 'Invalid include_inactive query parameter' },
          '401': { description: 'Missing or invalid admin authorization' },
          '502': { description: 'Upstream router error or invalid response' },
          '503': { description: 'Admin auth or router internal mesh not configured' },
          '504': { description: 'Router request timed out' },
        },
      },
      post: {
        summary: 'Activate or deactivate an instant router kill switch (admin only)',
        operationId: 'adminSetKillSwitch',
        tags: ['Admin'],
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['scope', 'active'],
            properties: {
              scope: { type: 'string', description: 'Kill switch scope: "*", "principal:<p>", or "vk:<id>"' },
              active: { type: 'boolean', description: 'Whether the kill switch is active' },
              reason: { type: ['string', 'null'], maxLength: 500, description: 'Optional operator reason (<= 500 chars)' },
            },
          } } },
        },
        responses: {
          '200': {
            description: 'Kill switch state updated',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                kill_switch: { $ref: '#/components/schemas/KillSwitchRecord' },
              },
            } } },
          },
          '400': { description: 'Invalid kill switch payload' },
          '401': { description: 'Missing or invalid admin authorization' },
          '502': { description: 'Upstream router error or invalid response' },
          '503': { description: 'Admin auth or router internal mesh not configured' },
          '504': { description: 'Router request timed out' },
        },
      },
    },

    '/api/v1/admin/janitor/batches': {
      get: {
        summary: 'List read-only janitor undo log batch metadata summaries (admin only)',
        operationId: 'adminListJanitorBatches',
        tags: ['Admin'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 }, description: 'Maximum batches to return (clamped to [1, 200])' },
        ],
        responses: {
          '200': {
            description: 'Recent janitor undo batch metadata summaries',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                batches: { type: 'array', items: { $ref: '#/components/schemas/JanitorUndoBatch' } },
                total: { type: 'integer' },
                limit: { type: 'integer' },
              },
            } } },
          },
          '400': { description: 'Invalid limit parameter or symlinked undo directory' },
          '401': { description: 'Missing or invalid admin authorization' },
          '500': { description: 'Failed to inspect undo log directory' },
          '503': { description: 'Admin auth not configured' },
        },
      },
    },

    '/api/v1/admin/backup': {
      post: {
        summary: 'Trigger an immediate SQLite restic backup (admin only)',
        operationId: 'adminRunBackup',
        tags: ['Admin'],
        security: [{ bearerAuth: [] }],
        responses: {
          '200': {
            description: 'Backup completed successfully',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                snapshot_id: { type: ['string', 'null'] },
                bytes: { type: ['integer', 'null'] },
                lock_ms: { type: ['integer', 'null'] },
                duration_ms: { type: ['integer', 'null'] },
                backup: { type: 'object' },
              },
            } } },
          },
          '401': { description: 'Missing or invalid admin authorization' },
          '409': { description: 'Backup or verification job already in progress' },
          '500': { description: 'Backup failed (sanitized error)' },
          '503': { description: 'Admin auth not configured, or backups disabled/misconfigured' },
        },
      },
    },

    '/api/v1/admin/backup/verify': {
      post: {
        summary: 'Trigger an immediate restic backup verification (admin only)',
        operationId: 'adminVerifyBackup',
        tags: ['Admin'],
        security: [{ bearerAuth: [] }],
        responses: {
          '200': {
            description: 'Backup verification completed successfully',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                snapshot_count: { type: ['integer', 'null'] },
                duration_ms: { type: ['integer', 'null'] },
                backup: { type: 'object' },
              },
            } } },
          },
          '401': { description: 'Missing or invalid admin authorization' },
          '409': { description: 'Backup or verification job already in progress' },
          '500': { description: 'Backup verification failed (sanitized error)' },
          '503': { description: 'Admin auth not configured, or backups disabled/misconfigured' },
        },
      },
    },

    '/api/v1/admin/janitor/rollback/{batchId}': {
      post: {
        summary: 'Roll back a committed janitor batch using its applied.json undo log (admin only)',
        operationId: 'adminJanitorRollback',
        tags: ['Admin'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'batchId', in: 'path', required: true, schema: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' }, description: 'Committed janitor batch ID' },
        ],
        responses: {
          '200': {
            description: 'Batch rolled back successfully',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                batch_id: { type: 'string' },
                restored: {
                  type: 'object',
                  properties: {
                    services: { type: 'integer' },
                    endpoint_capabilities: { type: 'integer' },
                    fallback_edges: { type: 'integer' },
                  },
                },
                skipped_protected: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      table: { type: 'string' },
                      service_id: { type: 'string' },
                      reason: { type: 'string' },
                    },
                  },
                },
              },
            } } },
          },
          '400': { description: 'Invalid batchId format' },
          '401': { description: 'Missing or invalid admin authorization' },
          '404': { description: 'Undo log not found for batch' },
          '409': { description: 'Janitor job in progress, batch not committed, or batch already rolled back' },
          '503': { description: 'Admin auth not configured' },
        },
      },
    },

    '/api/v1/admin/janitor/proposals': {
      get: {
        summary: 'List janitor proposals for operator review (admin only)',
        operationId: 'adminListJanitorProposals',
        tags: ['Admin'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'status', in: 'query', schema: { type: 'string', enum: ['pending', 'approved', 'rejected', 'all'], default: 'pending' }, description: 'Filter proposals by status' },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 }, description: 'Maximum proposals to return (clamped to [1, 200])' },
          { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 }, description: 'Pagination offset (clamped >= 0)' },
        ],
        responses: {
          '200': {
            description: 'Paginated janitor proposals',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                proposals: { type: 'array', items: { $ref: '#/components/schemas/JanitorProposal' } },
                total: { type: 'integer' },
                limit: { type: 'integer' },
                offset: { type: 'integer' },
              },
            } } },
          },
          '400': { description: 'Invalid status filter' },
          '401': { description: 'Missing or invalid admin authorization' },
          '503': { description: 'Admin auth not configured' },
        },
      },
    },

    '/api/v1/admin/janitor/proposals/{id}/approve': {
      post: {
        summary: 'Approve and apply a pending janitor proposal with an atomic undo log (admin only)',
        operationId: 'adminApproveJanitorProposal',
        tags: ['Admin'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Proposal ID' },
        ],
        responses: {
          '200': {
            description: 'Proposal approved and applied',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                id: { type: 'string' },
                batch_id: { type: 'string' },
                action: { type: 'string', enum: ['set_capabilities', 'approve_service', 'reject_service', 'flag_template', 'add_fallback_edge'] },
                service_id: { type: 'string' },
                status: { type: 'string', enum: ['approved'] },
              },
            } } },
          },
          '400': { description: 'Invalid proposal action or payload_json schema' },
          '401': { description: 'Missing or invalid admin authorization' },
          '404': { description: 'Proposal not found' },
          '409': { description: 'Janitor job in progress, proposal not pending, or target service is protected/deleted' },
          '503': { description: 'Admin auth not configured' },
        },
      },
    },

    '/api/v1/admin/janitor/proposals/{id}/reject': {
      post: {
        summary: 'Reject a pending janitor proposal without mutating the target service (admin only)',
        operationId: 'adminRejectJanitorProposal',
        tags: ['Admin'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Proposal ID' },
        ],
        responses: {
          '200': {
            description: 'Proposal rejected',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                id: { type: 'string' },
                status: { type: 'string', enum: ['rejected'] },
              },
            } } },
          },
          '401': { description: 'Missing or invalid admin authorization' },
          '404': { description: 'Proposal not found' },
          '409': { description: 'Proposal is not pending' },
          '503': { description: 'Admin auth not configured' },
        },
      },
    },

    '/api/v1/digest': {
      get: {
        summary: 'Operational daily digest of directory health, traffic, backups, and aggregators',
        operationId: 'getDigest',
        tags: ['System'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'fresh', in: 'query', schema: { type: 'string', enum: ['1'] }, description: 'Set to 1 to bypass the digest stats cache' },
        ],
        responses: {
          '200': {
            description: 'Operational digest payload',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                generated_at: { type: 'string', format: 'date-time' },
                health_runs: {
                  type: 'object',
                  properties: {
                    skipped_24h: { type: 'integer' },
                    skip_reasons: { type: 'object', additionalProperties: { type: 'integer' } },
                    completed_24h: { type: 'integer' },
                    last_completed_at: { type: ['string', 'null'] },
                    last_completed: { type: ['string', 'null'] },
                    aborted_24h: { type: 'integer' },
                    last_aborted_at: { type: ['string', 'null'] },
                    last_aborted: { type: ['string', 'null'] },
                  },
                },
                quarantine: { type: 'object' },
                bazaar: { type: 'object' },
                totals: { type: 'object' },
                registrations: { type: 'object' },
                traffic: { type: 'object' },
                search_intelligence: { type: 'object' },
                health_changes: { type: 'object' },
                payments: { type: 'object' },
                backup: { type: 'object' },
                aggregators: { $ref: '#/components/schemas/AggregatorHealthSummary' },
              },
            } } },
          },
          '401': { description: 'Missing or invalid digest bearer token' },
          '429': { description: 'Rate limited (10 requests per hour per IP)' },
          '503': { description: 'Digest API not configured or digest stats unavailable' },
        },
      },
    },

    '/api/v1/claim/verify': {
      post: {
        summary: 'Verify a pending domain claim',
        operationId: 'verifyDomainClaim',
        tags: ['Domain Verification'],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['domain'],
            properties: {
              domain: { type: 'string', description: 'Domain to verify' },
            },
          } } },
        },
        responses: {
          '200': {
            description: 'Domain verified successfully',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                domain: { type: 'string' },
                status: { type: 'string', enum: ['verified'] },
                services_count: { type: 'integer', description: 'Number of services under this domain' },
              },
            } } },
          },
          '400': { description: 'Invalid domain format' },
          '404': { description: 'No pending claim found for this domain' },
          '409': { description: 'Domain already verified' },
          '410': { description: 'Claim expired (72-hour window). Initiate a new claim.' },
          '422': { description: 'Verification failed (token mismatch, redirect, unreachable, SSRF blocked, or response too large)' },
        },
      },
    },

    '/api/v1/claim/rotate': {
      post: {
        summary: 'Start zero-downtime token rotation for a verified domain',
        operationId: 'rotateDomainClaimToken',
        tags: ['Domain Verification'],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['domain'],
            properties: {
              domain: { type: 'string', description: 'Verified hostname to rotate (e.g. "api.example.com").' },
            },
          } } },
        },
        responses: {
          '200': {
            description: 'Pending rotation created. Existing token stays active until confirmed via /claim/rotate/verify.',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                domain: { type: 'string' },
                verification_token: { type: 'string', description: 'New 64-char hex token (256 bits)' },
                verification_hash: { type: 'string', description: 'SHA-256 of the new token to place at /.well-known/402index-verify.txt' },
                verification_url: { type: 'string' },
                expires_at: { type: 'string', description: '72-hour expiry (SQLite datetime format)' },
                instructions: { type: 'string' },
              },
            } } },
          },
          '400': { description: 'Invalid domain format' },
          '404': { description: 'No claim found for this domain' },
          '409': { description: 'Domain is not verified' },
          '429': { description: 'Rate limited (10 requests per hour per IP)' },
        },
      },
    },

    '/api/v1/claim/rotate/verify': {
      post: {
        summary: 'Confirm a pending domain token rotation via .well-known',
        operationId: 'verifyDomainClaimRotation',
        tags: ['Domain Verification'],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['domain'],
            properties: {
              domain: { type: 'string', description: 'Domain with a pending token rotation' },
            },
          } } },
        },
        responses: {
          '200': {
            description: 'Token rotated; old token invalidated and new token active',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                domain: { type: 'string' },
                status: { type: 'string', enum: ['verified'] },
                rotated: { type: 'boolean' },
                services_count: { type: 'integer', description: 'Number of active services under this domain' },
              },
            } } },
          },
          '400': { description: 'Invalid domain format' },
          '404': { description: 'No verified claim or no pending rotation for this domain' },
          '410': { description: 'Rotation request expired (72-hour window). Call POST /api/v1/claim/rotate again.' },
          '422': { description: 'Verification failed (hash mismatch, redirect, unreachable, SSRF blocked, or response too large)' },
          '429': { description: 'Rate limited (10 requests per hour per IP)' },
        },
      },
    },

    '/v1/invoke': {
      post: {
        summary: 'Execute any capability or $0-COGS wrapper in a single round-trip via prepaid ledger billing',
        operationId: 'v1Invoke',
        tags: ['Execution Gateway'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', maxLength: 128 }, description: 'Optional 24h idempotency key for safe retries' },
          { name: 'X-402-Referer', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional origin/path attribution URL (http/https, query & fragment stripped)' },
          { name: 'X-402-Title', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional application title for attribution analytics' },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['capability'],
            properties: {
              capability: { type: 'string', description: 'Canonical capability slug or $0-COGS wrapper slug' },
              input: { type: 'string', description: 'Optional plain-text input (mutually exclusive with params)' },
              params: { type: 'object', additionalProperties: true, description: 'Optional structured parameters (mutually exclusive with input)' },
              max_price_usd: { type: 'number', minimum: 0, maximum: 1000, default: 1.0, description: 'Maximum USD budget for this invocation' },
            },
          } } },
        },
        responses: {
          '200': {
            description: 'Invocation delivered and settled',
            headers: {
              'Cache-Control': { schema: { type: 'string', enum: ['no-store'] } },
              'Idempotency-Replayed': { schema: { type: 'string', enum: ['true'] }, description: 'Present when response was replayed from cached idempotency record' },
            },
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                capability: { type: 'string' },
                provider: { $ref: '#/components/schemas/V1ProviderMeta' },
                data: { description: 'Parsed JSON response body or raw text' },
                raw_text: { type: 'string' },
                billing: { $ref: '#/components/schemas/V1BillingSummary' },
                receipt: { $ref: '#/components/schemas/V1MerkleReceiptSummary' },
              },
            } } },
          },
          '400': { description: 'Invalid JSON body or validation error' },
          '401': { description: 'Missing or invalid Bearer <vk>.<macaroon> token' },
          '402': { description: 'Insufficient balance or trial exhausted' },
          '403': { description: 'Account frozen, killed, spend cap exceeded, or caveat denied' },
          '409': { description: 'Idempotency key conflict or request in flight' },
          '429': { description: 'Rate limit exceeded' },
          '502': { description: 'Upstream provider failed (buyer charged $0)' },
          '503': { description: 'No healthy payable provider available' },
        },
      },
    },

    '/v1/route/web-search': {
      post: {
        summary: 'Normalized web search across Exa, Parallel, Brave Search, and compatible web-search fallbacks',
        operationId: 'v1RouteWebSearch',
        tags: ['Canonical Routes'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', maxLength: 128 }, description: 'Optional 24h idempotency key for safe retries' },
          { name: 'X-402-Referer', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional origin/path attribution URL' },
          { name: 'X-402-Title', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional application title for attribution' },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['query'],
            properties: {
              query: { type: 'string', minLength: 1, maxLength: 500 },
              num_results: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
              freshness: { type: 'string', enum: ['day', 'week', 'month', 'year'] },
              max_price_usd: { type: 'number', minimum: 0, maximum: 1000 },
            },
          } } },
        },
        responses: {
          '200': {
            description: 'Normalized web search results',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                route: { type: 'string', enum: ['web-search'] },
                provider: { $ref: '#/components/schemas/V1ProviderMeta' },
                data: { $ref: '#/components/schemas/WebSearchData' },
                billing: { $ref: '#/components/schemas/V1BillingSummary' },
                receipt: { $ref: '#/components/schemas/V1MerkleReceiptSummary' },
              },
            } } },
          },
          '400': { description: 'Validation error' },
          '401': { description: 'Unauthorized' },
          '402': { description: 'Insufficient balance' },
          '403': { description: 'Forbidden (frozen, killed, or caveat denied)' },
          '409': { description: 'Idempotency conflict' },
          '429': { description: 'Rate limited' },
          '502': { description: 'All providers failed ($0 charged)' },
        },
      },
    },

    '/v1/route/web-scrape': {
      post: {
        summary: 'Normalized webpage scraping to markdown/text/html across Firecrawl, Apify, and compatible fallbacks',
        operationId: 'v1RouteWebScrape',
        tags: ['Canonical Routes'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', maxLength: 128 }, description: 'Optional 24h idempotency key for safe retries' },
          { name: 'X-402-Referer', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional origin/path attribution URL' },
          { name: 'X-402-Title', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional application title for attribution' },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['url'],
            properties: {
              url: { type: 'string', format: 'uri', description: 'Target http/https URL to scrape' },
              format: { type: 'string', enum: ['markdown', 'text', 'html'], default: 'markdown' },
              max_price_usd: { type: 'number', minimum: 0, maximum: 1000 },
            },
          } } },
        },
        responses: {
          '200': {
            description: 'Normalized webpage scrape output',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                route: { type: 'string', enum: ['web-scrape'] },
                provider: { $ref: '#/components/schemas/V1ProviderMeta' },
                data: { $ref: '#/components/schemas/WebScrapeData' },
                billing: { $ref: '#/components/schemas/V1BillingSummary' },
                receipt: { $ref: '#/components/schemas/V1MerkleReceiptSummary' },
              },
            } } },
          },
          '400': { description: 'Validation error' },
          '401': { description: 'Unauthorized' },
          '402': { description: 'Insufficient balance' },
          '403': { description: 'Forbidden (frozen, killed, or caveat denied)' },
          '409': { description: 'Idempotency conflict' },
          '429': { description: 'Rate limited' },
          '502': { description: 'All providers failed ($0 charged)' },
        },
      },
    },

    '/v1/route/company-filings': {
      post: {
        summary: 'Normalized company filings and legal entity records across SEC EDGAR, GLEIF LEI, and France Annuaire des Entreprises',
        operationId: 'v1RouteCompanyFilings',
        tags: ['Canonical Routes'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', maxLength: 128 }, description: 'Optional 24h idempotency key for safe retries' },
          { name: 'X-402-Referer', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional origin/path attribution URL' },
          { name: 'X-402-Title', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional application title for attribution' },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['ticker_or_lei'],
            properties: {
              ticker_or_lei: { type: 'string', minLength: 1, maxLength: 200, description: 'SEC CIK (1-10 digits), 20-char LEI, ticker, or company name' },
              filing_type: { type: 'string', description: 'Optional SEC form filter (e.g. 10-K, 10-Q)' },
              limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
              max_price_usd: { type: 'number', minimum: 0, maximum: 1000 },
            },
          } } },
        },
        responses: {
          '200': {
            description: 'Normalized company filings and entity metadata',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                route: { type: 'string', enum: ['company-filings'] },
                provider: { $ref: '#/components/schemas/V1ProviderMeta' },
                data: { $ref: '#/components/schemas/CompanyFilingsData' },
                billing: { $ref: '#/components/schemas/V1BillingSummary' },
                receipt: { $ref: '#/components/schemas/V1MerkleReceiptSummary' },
              },
            } } },
          },
          '400': { description: 'Validation error' },
          '401': { description: 'Unauthorized' },
          '402': { description: 'Insufficient balance' },
          '403': { description: 'Forbidden (frozen, killed, or caveat denied)' },
          '409': { description: 'Idempotency conflict' },
          '429': { description: 'Rate limited' },
          '502': { description: 'All providers failed ($0 charged)' },
        },
      },
    },

    '/v1/route/compliance-check': {
      post: {
        summary: 'Normalized sanctions screening, EU/XI VIES VAT validation, and CISA KEV vulnerability lookup',
        operationId: 'v1RouteComplianceCheck',
        tags: ['Canonical Routes'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', maxLength: 128 }, description: 'Optional 24h idempotency key for safe retries' },
          { name: 'X-402-Referer', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional origin/path attribution URL' },
          { name: 'X-402-Title', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional application title for attribution' },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['entity_name_or_vat'],
            properties: {
              entity_name_or_vat: { type: 'string', minLength: 2, maxLength: 200 },
              jurisdiction: { type: 'string', description: 'Optional 2-letter country/VIES prefix' },
              check_type: { type: 'string', enum: ['auto', 'sanctions', 'vat', 'kev'], default: 'auto' },
              max_price_usd: { type: 'number', minimum: 0, maximum: 1000 },
            },
          } } },
        },
        responses: {
          '200': {
            description: 'Normalized compliance check result',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                route: { type: 'string', enum: ['compliance-check'] },
                provider: { $ref: '#/components/schemas/V1ProviderMeta' },
                data: { $ref: '#/components/schemas/ComplianceCheckData' },
                billing: { $ref: '#/components/schemas/V1BillingSummary' },
                receipt: { $ref: '#/components/schemas/V1MerkleReceiptSummary' },
              },
            } } },
          },
          '400': { description: 'Validation error (including invalid VAT format for check_type=vat)' },
          '401': { description: 'Unauthorized' },
          '402': { description: 'Insufficient balance' },
          '403': { description: 'Forbidden (frozen, killed, or caveat denied)' },
          '409': { description: 'Idempotency conflict' },
          '429': { description: 'Rate limited' },
          '502': { description: 'All providers failed ($0 charged)' },
        },
      },
    },

    '/v1/route/crypto-market': {
      post: {
        summary: 'Normalized crypto prices, perp funding/OI, OHLCV candles, Bitcoin mempool fees, and BTC/EVM address balances',
        operationId: 'v1RouteCryptoMarket',
        tags: ['Canonical Routes'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', maxLength: 128 }, description: 'Optional 24h idempotency key for safe retries' },
          { name: 'X-402-Referer', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional origin/path attribution URL' },
          { name: 'X-402-Title', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional application title for attribution' },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['symbol'],
            properties: {
              symbol: { type: 'string', minLength: 1, maxLength: 128, description: 'Hyperliquid coin symbol (e.g. BTC), 0x EVM address, or Bitcoin address' },
              metric: { type: 'string', enum: ['price', 'perp', 'candles', 'fees', 'address'], default: 'price' },
              chain: { type: 'string', enum: ['ethereum', 'base', 'optimism', 'arbitrum', 'polygon'] },
              interval: { type: 'string', enum: ['1m', '5m', '15m', '1h', '4h', '1d'] },
              start_time_ms: { type: 'integer' },
              end_time_ms: { type: 'integer' },
              max_price_usd: { type: 'number', minimum: 0, maximum: 1000 },
            },
          } } },
        },
        responses: {
          '200': {
            description: 'Normalized crypto market or on-chain result',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                route: { type: 'string', enum: ['crypto-market'] },
                provider: { $ref: '#/components/schemas/V1ProviderMeta' },
                data: { $ref: '#/components/schemas/CryptoMarketData' },
                billing: { $ref: '#/components/schemas/V1BillingSummary' },
                receipt: { $ref: '#/components/schemas/V1MerkleReceiptSummary' },
              },
            } } },
          },
          '400': { description: 'Validation error or incompatible input shape' },
          '401': { description: 'Unauthorized' },
          '402': { description: 'Insufficient balance' },
          '403': { description: 'Forbidden (frozen, killed, or caveat denied)' },
          '409': { description: 'Idempotency conflict' },
          '429': { description: 'Rate limited' },
          '502': { description: 'All providers failed ($0 charged)' },
        },
      },
    },

    '/v1/discover': {
      get: {
        summary: 'Discover canonical routes, $0-COGS wrappers, and directory services filtered by caller caveats',
        operationId: 'v1Discover',
        tags: ['Execution Gateway'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'q', in: 'query', schema: { type: 'string', maxLength: 200 }, description: 'Search query' },
          { name: 'capability', in: 'query', schema: { type: 'string', maxLength: 64 }, description: 'Canonical capability filter' },
          { name: 'protocol', in: 'query', schema: { type: 'string', enum: ['L402', 'x402', 'MPP', 'reseller'] }, description: 'Protocol filter' },
          { name: 'max_price_usd', in: 'query', schema: { type: 'number', minimum: 0 }, description: 'Maximum price in USD' },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 }, description: 'Max service results' },
          { name: 'X-402-Referer', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional origin/path attribution URL' },
          { name: 'X-402-Title', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional application title' },
        ],
        responses: {
          '200': {
            description: 'Merged caveat-filtered discovery catalog',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                canonical_routes: { type: 'array', items: { type: 'object' } },
                services: { type: 'array', items: { type: 'object' } },
                total: { type: 'integer' },
                degraded: { type: 'boolean' },
              },
            } } },
          },
          '400': { description: 'Invalid or disallowed query parameter' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Account frozen or killed' },
          '429': { description: 'Rate limited' },
        },
      },
    },

    '/v1/quote': {
      post: {
        summary: 'Probe a firm price quote for a canonical route, capability, or wrapper without reserving or settling funds',
        operationId: 'v1Quote',
        tags: ['Execution Gateway'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'X-402-Referer', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional origin/path attribution URL' },
          { name: 'X-402-Title', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional application title' },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: {
            type: 'object',
            required: ['capability'],
            properties: {
              capability: { type: 'string', description: 'Canonical route slug, capability slug, or $0-COGS wrapper slug' },
              input: { type: 'string' },
              params: { type: 'object', additionalProperties: true },
              max_price_usd: { type: 'number', minimum: 0, maximum: 1000, default: 1.0 },
            },
          } } },
        },
        responses: {
          '200': {
            description: 'Firm quote returned with zero reservations or charges',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                capability: { type: 'string' },
                service_id: { type: 'string' },
                upstream: { type: 'string' },
                rail: { type: 'string' },
                route: { type: 'string' },
                quoted_usd: { type: 'number' },
                quoted_micros: { type: 'integer' },
                cogs_usd: { type: 'number' },
                expires_at: { type: ['integer', 'null'] },
                candidates_considered: { type: 'integer' },
              },
            } } },
          },
          '400': { description: 'Validation error' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Account frozen, killed, or caveat denied' },
          '429': { description: 'Rate limited' },
          '502': { description: 'Upstream quote failed' },
          '503': { description: 'No healthy payable provider available' },
        },
      },
    },

    '/v1/account/balance': {
      get: {
        summary: 'Read prepaid USD/micros balance buckets and active key caveat bounds for the authenticated account',
        operationId: 'v1AccountBalance',
        tags: ['Execution Gateway'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'X-402-Referer', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional origin/path attribution URL' },
          { name: 'X-402-Title', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional application title' },
        ],
        responses: {
          '200': {
            description: 'Account balances and key caveat summary (Cache-Control: no-store)',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                account_id: { type: 'string' },
                balance: {
                  type: 'object',
                  properties: {
                    paid_usd: { type: 'number' },
                    trial_paid_usd: { type: 'number' },
                    trial_zero_cogs_usd: { type: 'number' },
                    total_usd: { type: 'number' },
                    paid_micros: { type: 'integer' },
                    trial_paid_micros: { type: 'integer' },
                    trial_zero_cogs_micros: { type: 'integer' },
                    total_micros: { type: 'integer' },
                  },
                },
                key: {
                  type: 'object',
                  properties: {
                    vk_id: { type: 'string' },
                    max_usd_per_run: { type: ['number', 'null'] },
                    max_usd_daily: { type: ['number', 'null'] },
                    expires_at: { type: ['string', 'null'] },
                    allowed_capabilities: { type: ['array', 'null'], items: { type: 'string' } },
                    allowed_tiers: { type: ['array', 'null'], items: { type: 'string' } },
                  },
                },
              },
            } } },
          },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Account frozen or killed' },
          '429': { description: 'Rate limited' },
        },
      },
    },

    '/v1/receipts/{seq}/proof': {
      get: {
        summary: 'Fetch tenant-scoped RFC 6962 Merkle inclusion proof and Ed25519 Signed Tree Head for a delivery receipt',
        operationId: 'v1ReceiptProof',
        tags: ['Execution Gateway'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'seq', in: 'path', required: true, schema: { type: 'integer', minimum: 1 }, description: 'Monotonic receipt sequence number' },
          { name: 'X-402-Referer', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional origin/path attribution URL' },
          { name: 'X-402-Title', in: 'header', required: false, schema: { type: 'string', maxLength: 256 }, description: 'Optional application title' },
        ],
        responses: {
          '200': {
            description: 'Signed bilateral receipt Merkle inclusion proof',
            content: { 'application/json': { schema: {
              type: 'object',
              properties: {
                seq: { type: 'integer' },
                tree_size: { type: 'integer' },
                payload: { type: 'object' },
                leaf_hash: { type: 'string' },
                tree_root: { type: 'string' },
                proof: { type: 'array', items: { type: 'object' } },
                signature: { type: 'string' },
                public_key_id: { type: 'string' },
                public_key_pem: { type: 'string' },
              },
            } } },
          },
          '400': { description: 'Invalid receipt sequence number' },
          '401': { description: 'Unauthorized' },
          '403': { description: 'Account frozen or killed' },
          '404': { description: 'Receipt not found or owned by another tenant' },
          '429': { description: 'Rate limited' },
          '503': { description: 'Merkle receipts are disabled' },
        },
      },
    },

  },

  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
      },
    },
    schemas: {
      Service: {
        type: 'object',
        required: ['id', 'name', 'url', 'protocol'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          description: { type: ['string', 'null'] },
          url: { type: 'string', format: 'uri' },
          protocol: { type: 'string', enum: ['L402', 'x402', 'MPP'] },
          price_sats: { type: ['integer', 'null'] },
          price_usd: { type: ['number', 'null'] },
          payment_asset: { type: ['string', 'null'] },
          payment_network: { type: ['string', 'null'] },
          category: { type: ['string', 'null'] },
          capabilities: { type: 'array', items: { type: 'string' } },
          supply_tier: { type: ['string', 'null'] },
          provider: { type: ['string', 'null'] },
          source: { type: 'string' },
          featured: { type: ['integer', 'null'], enum: [0, 1, null], description: 'SQLite 0/1 integer flag on /api/v1/services and /api/v1/services/{id} (1=featured listing, 0=standard, null=unset).' },
          health_status: { type: ['string', 'null'], enum: ['healthy', 'degraded', 'down', 'unknown', null] },
          probe_status: { type: ['string', 'null'], enum: ['probeable', 'unprobeable', null], description: 'Whether generic health probes can elicit an HTTP 402 payment challenge (probeable or unprobeable).' },
          uptime_30d: { type: ['number', 'null'] },
          latency_p50_ms: { type: ['integer', 'null'] },
          last_checked: { type: ['string', 'null'], format: 'date-time' },
          registered_at: { type: ['string', 'null'], format: 'date-time' },
          http_method: { type: ['string', 'null'] },
          reliability_score: { type: ['number', 'null'] },
          x402_payment_valid: { type: ['integer', 'null'], enum: [0, 1, null], description: 'SQLite 0/1 integer flag on /api/v1/services and /api/v1/services/{id} (1=valid x402 payment requirements parsed, 0=invalid or missing 402 challenge, null=non-x402 or unprobed).' },
          domain_verified: { type: ['integer', 'null'], enum: [0, 1, null], description: 'SQLite 0/1 integer flag on /api/v1/services and /api/v1/services/{id} (1=provider proved domain ownership via .well-known DNS challenge, 0=not verified, null=unset).' },
          x402_facilitator_reachable: { type: ['integer', 'null'], enum: [0, 1, null], description: 'SQLite 0/1 integer flag on /api/v1/services and /api/v1/services/{id} (1=declared facilitator URL responded <500, 0=declared facilitator URL unreachable). Only measured when an x402 challenge explicitly declares a facilitator URL; null means no facilitator URL was declared (unmeasured, NOT unreachable).' },
          x402_asset_known: { type: ['integer', 'null'], enum: [0, 1, null], description: 'SQLite 0/1 integer flag on /api/v1/services and /api/v1/services/{id} (1=recognized payment asset such as USDC or known native asset, 0=unrecognized asset, null=non-x402 or unmeasured).' },
          l402_compliant: { type: ['integer', 'null'], enum: [0, 1, null], description: 'SQLite 0/1 integer flag on /api/v1/services and /api/v1/services/{id} derived from l402_format (1=binary v2_tlv/v1_binary, 0=legacy/non-binary v0_text/json/unknown, null=non-L402 or unprobed). Reflects binary macaroon format only — payment-hash mismatches degrade health_status and populate l402_degrade_reason. Consumers should prefer l402_format and lnget_compatible.' },
          l402_degrade_reason: { type: ['string', 'null'], description: 'Reason an L402 endpoint was degraded during challenge validation (for example, payment-hash mismatch between macaroon and invoice); null when not degraded for an L402 validation error.' },
          l402_format: { type: ['string', 'null'], enum: ['v2_tlv', 'v1_binary', 'v0_text', 'json', 'unknown', null], description: 'L402 macaroon token format. See github.com/lightninglabs/L402/blob/master/macaroon-spec.md' },
          lnget_compatible: { type: ['integer', 'null'], enum: [0, 1, null], description: 'SQLite 0/1 integer flag on /api/v1/services and /api/v1/services/{id} indicating whether this endpoint works with Lightning Labs lnget client (1=v2_tlv compatible, 0=non-v2_tlv L402, null=non-L402 or unprobed).' },
          related_protocols: { type: 'array', items: { type: 'string' }, description: 'Other payment protocols this URL is also registered under (e.g. if an L402 service also has an x402 listing)' },
        },
      },
      HealthCheck: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          checked_at: { type: 'string', format: 'date-time' },
          status: { type: 'string' },
          response_time_ms: { type: ['integer', 'null'] },
          http_status: { type: ['integer', 'null'] },
          error_message: { type: ['string', 'null'] },
        },
      },
      DailySnapshot: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          snapshot_date: { type: 'string', format: 'date' },
          total_endpoints: { type: 'integer' },
          verified_endpoints: { type: 'integer' },
          total_providers: { type: 'integer' },
          verified_providers: { type: 'integer' },
          healthy_endpoints: { type: 'integer' },
          degraded_endpoints: { type: 'integer' },
          down_endpoints: { type: 'integer' },
          l402_endpoints: { type: 'integer' },
          l402_verified: { type: 'integer' },
          l402_healthy: { type: 'integer' },
          l402_providers: { type: 'integer' },
          x402_endpoints: { type: 'integer' },
          x402_verified: { type: 'integer' },
          x402_healthy: { type: 'integer' },
          x402_providers: { type: 'integer' },
          mpp_endpoints: { type: 'integer' },
          mpp_verified: { type: 'integer' },
          mpp_healthy: { type: 'integer' },
          mpp_providers: { type: 'integer' },
          avg_reliability_score: { type: ['number', 'null'] },
          median_latency_ms: { type: ['integer', 'null'] },
          p90_latency_ms: { type: ['integer', 'null'] },
          categories_json: { type: ['string', 'null'], description: 'JSON-encoded object mapping category names to per-protocol healthy endpoint counts' },
          top_providers_json: { type: ['string', 'null'], description: 'JSON-encoded array of top providers ranked by average reliability' },
          created_at: { type: 'string' },
        },
      },
      Category: {
        type: 'object',
        properties: {
          L402: { type: 'integer' },
          x402: { type: 'integer' },
          MPP: { type: 'integer' },
          total: { type: 'integer' },
          subcategories: { type: 'object', additionalProperties: {
            type: 'object',
            properties: {
              L402: { type: 'integer' },
              x402: { type: 'integer' },
              MPP: { type: 'integer' },
              total: { type: 'integer' },
            },
          } },
        },
      },
      Opportunity: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['gap', 'protocol_gap', 'single_provider', 'failing'] },
          category: { type: 'string' },
          total_endpoints: { type: 'integer' },
          healthy_endpoints: { type: 'integer' },
          protocol_coverage: {
            type: 'object',
            properties: {
              L402: { type: 'integer' },
              x402: { type: 'integer' },
              MPP: { type: 'integer' },
            },
          },
          provider_count: { type: 'integer' },
          providers: { type: 'array', items: { type: 'string' } },
          suggestion: { type: 'string' },
        },
      },
      DiscoveryCandidate: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          description: { type: ['string', 'null'] },
          url: { type: 'string' },
          protocol: { type: 'string' },
          rails: { type: 'array', items: { type: 'string' } },
          category: { type: ['string', 'null'] },
          capabilities: { type: 'array', items: { type: 'string' } },
          supply_tier: { type: 'string' },
          resale_tier: { type: ['string', 'null'] },
          provider: { type: ['string', 'null'] },
          source: { type: ['string', 'null'] },
          health_status: { type: 'string' },
          http_method: { type: ['string', 'null'] },
          input_schema: { type: ['object', 'null'] },
          price_usd: { type: ['number', 'null'] },
          price_sats: { type: ['integer', 'null'] },
          payment_asset: { type: ['string', 'null'] },
          payment_network: { type: ['string', 'null'] },
          latency_p50_ms: { type: ['integer', 'null'] },
          reliability_score: { type: ['number', 'null'] },
          featured: { type: 'boolean' },
          domain_verified: { type: 'boolean' },
          verified: { type: 'boolean' },
          x402_payment_valid: { type: ['boolean', 'null'] },
          lnget_compatible: { type: ['boolean', 'null'] },
          authority_score: { type: 'number' },
          delivery_verified: { type: 'boolean' },
          delivery_rate: { type: ['number', 'null'] },
          outcomes_count: { type: 'integer' },
          loss_sats: { type: 'integer' },
        },
      },
      FallbackCandidate: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          url: { type: 'string' },
          protocol: { type: 'string' },
          rails: { type: 'array', items: { type: 'string' } },
          category: { type: ['string', 'null'] },
          capabilities: { type: 'array', items: { type: 'string' } },
          supply_tier: { type: 'string' },
          resale_tier: { type: ['string', 'null'] },
          provider: { type: ['string', 'null'] },
          health_status: { type: 'string' },
          http_method: { type: ['string', 'null'] },
          input_schema: { type: ['object', 'null'] },
          price_usd: { type: ['number', 'null'] },
          price_sats: { type: ['integer', 'null'] },
          payment_asset: { type: ['string', 'null'] },
          payment_network: { type: ['string', 'null'] },
          latency_p50_ms: { type: ['integer', 'null'] },
          reliability_score: { type: ['number', 'null'] },
          lnget_compatible: { type: ['boolean', 'null'] },
          authority_score: { type: 'number' },
          delivery_verified: { type: 'boolean' },
          delivery_rate: { type: ['number', 'null'] },
          outcomes_count: { type: 'integer' },
          loss_sats: { type: 'integer' },
          hops: { type: 'integer' },
          priority: { type: 'integer' },
          fallback_source: { type: 'string' },
        },
      },
      CapabilityRoute: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          description: { type: ['string', 'null'] },
          url: { type: 'string' },
          protocol: { type: 'string' },
          rails: { type: 'array', items: { type: 'string' } },
          category: { type: ['string', 'null'] },
          capabilities: { type: 'array', items: { type: 'string' } },
          supply_tier: { type: 'string' },
          resale_tier: { type: ['string', 'null'] },
          provider: { type: ['string', 'null'] },
          source: { type: ['string', 'null'] },
          health_status: { type: 'string' },
          http_method: { type: ['string', 'null'] },
          input_schema: { type: ['object', 'null'] },
          price_usd: { type: ['number', 'null'] },
          price_sats: { type: ['integer', 'null'] },
          payment_asset: { type: ['string', 'null'] },
          payment_network: { type: ['string', 'null'] },
          latency_p50_ms: { type: ['integer', 'null'] },
          reliability_score: { type: ['number', 'null'] },
          featured: { type: 'boolean' },
          domain_verified: { type: 'boolean' },
          verified: { type: 'boolean' },
          x402_payment_valid: { type: ['boolean', 'null'] },
          lnget_compatible: { type: ['boolean', 'null'] },
          authority_score: { type: 'number' },
          delivery_verified: { type: 'boolean' },
          delivery_rate: { type: ['number', 'null'] },
          outcomes_count: { type: 'integer' },
          loss_sats: { type: 'integer' },
          fallbacks: { type: 'array', items: { $ref: '#/components/schemas/FallbackCandidate' } },
        },
      },
      AggregatorHealth: {
        type: 'object',
        properties: {
          source: { type: 'string' },
          status: { type: 'string', enum: ['disabled', 'backed_off', 'failing', 'ok', 'unknown'] },
          last_run_at: { type: ['string', 'null'], format: 'date-time' },
          last_success_at: { type: ['string', 'null'], format: 'date-time' },
          last_error: { type: ['string', 'null'] },
          last_http_status: { type: ['integer', 'null'] },
          consecutive_failures: { type: 'integer' },
          backoff_until: { type: ['string', 'null'], format: 'date-time' },
          in_backoff: { type: 'boolean' },
          last_api_count: { type: ['integer', 'null'] },
          last_db_count: { type: ['integer', 'null'] },
          last_drift_pct: { type: ['number', 'null'] },
          updated_at: { type: ['string', 'null'], format: 'date-time' },
        },
      },
      AggregatorHealthSummary: {
        type: 'object',
        properties: {
          total: { type: 'integer' },
          ok: { type: 'integer' },
          failing: { type: 'integer' },
          backed_off: { type: 'integer' },
          sources: { type: 'array', items: { $ref: '#/components/schemas/AggregatorHealth' } },
          error: { type: ['string', 'null'] },
        },
      },
      PublicBackupStatus: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' },
          in_progress: { type: 'boolean' },
          last_success_at: { type: ['string', 'null'], format: 'date-time' },
          age_hours: { type: ['number', 'null'] },
          stale: { type: 'boolean' },
          last_lock_ms: { type: ['integer', 'null'] },
          last_bytes: { type: ['integer', 'null'] },
          last_snapshot_id: { type: ['string', 'null'] },
          last_error: { type: ['string', 'null'] },
          consecutive_failures: { type: 'integer' },
          last_verify_at: { type: ['string', 'null'], format: 'date-time' },
          last_verify_ok: { type: ['boolean', 'null'] },
        },
      },
      LossLedgerSummary: {
        type: 'object',
        properties: {
          total_outcomes: { type: 'integer' },
          delivered_count: { type: 'integer' },
          failed_count: { type: 'integer' },
          settled_usd: { type: 'number' },
          settled_sats: { type: 'integer' },
          absorbed_loss_sats: { type: 'integer' },
          loss_rate: { type: 'number' },
        },
      },
      LossLedgerSync: {
        type: 'object',
        properties: {
          since_seq: { type: 'integer' },
          last_synced_at: { type: ['string', 'null'] },
        },
      },
      LossLedgerRouteRow: {
        type: 'object',
        properties: {
          route: { type: 'string' },
          total: { type: 'integer' },
          delivered: { type: 'integer' },
          failed: { type: 'integer' },
          loss_sats: { type: 'integer' },
          settled_sats: { type: 'integer' },
          settled_usd: { type: 'number' },
        },
      },
      LossLedgerServiceRow: {
        type: 'object',
        properties: {
          service_id: { type: 'string' },
          service_name: { type: ['string', 'null'] },
          total: { type: 'integer' },
          delivered: { type: 'integer' },
          failed: { type: 'integer' },
          loss_sats: { type: 'integer' },
          settled_sats: { type: 'integer' },
          settled_usd: { type: 'number' },
        },
      },
      MerkleReceiptsSummary: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['active', 'disabled', 'unconfigured', 'degraded'] },
          enabled: { type: 'boolean' },
          degraded: { type: 'boolean' },
          error: { type: ['string', 'null'] },
          count: { type: 'integer' },
          latest_seq: { type: ['integer', 'null'] },
          tree_root: { type: ['string', 'null'] },
          public_key_id: { type: ['string', 'null'] },
          recent_receipts: { type: 'array', items: { type: 'object' } },
        },
      },
      KillSwitchRecord: {
        type: 'object',
        properties: {
          scope: { type: 'string' },
          active: { type: 'boolean' },
          reason: { type: ['string', 'null'] },
          actor: { type: ['string', 'null'] },
          updated_at_ms: { type: 'integer' },
        },
      },
      JanitorUndoBatch: {
        type: 'object',
        properties: {
          batch_id: { type: 'string' },
          state: { type: 'string' },
          kind: { type: ['string', 'null'] },
          mode: { type: ['string', 'null'] },
          created_at: { type: ['string', 'null'] },
          committed_at: { type: ['string', 'null'] },
          rolled_back_at: { type: ['string', 'null'] },
          aborted_at: { type: ['string', 'null'] },
          abort_reason: { type: ['string', 'null'] },
          mutation_counts: {
            type: 'object',
            properties: {
              services: { type: 'integer' },
              endpoint_capabilities: { type: 'integer' },
              fallback_edges: { type: 'integer' },
            },
          },
        },
      },
      JanitorProposal: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          batch_id: { type: 'string' },
          service_id: { type: 'string' },
          action: { type: 'string', enum: ['set_capabilities', 'approve_service', 'reject_service', 'flag_template', 'add_fallback_edge'] },
          payload_json: { type: 'string' },
          confidence: { type: 'number' },
          reason: { type: ['string', 'null'] },
          status: { type: 'string', enum: ['pending', 'approved', 'rejected'] },
          created_at: { type: 'string' },
          reviewed_at: { type: ['string', 'null'] },
        },
      },
      V1ProviderMeta: {
        type: 'object',
        properties: {
          service_id: { type: 'string' },
          upstream: { type: 'string' },
          rail: { type: 'string' },
          route: { type: 'string' },
        },
      },
      V1BillingSummary: {
        type: 'object',
        properties: {
          charged_usd: { type: 'number' },
          charged_micros: { type: 'integer' },
          paid_sats: { type: 'integer' },
          latency_ms: { type: 'integer' },
        },
      },
      V1MerkleReceiptSummary: {
        type: 'object',
        properties: {
          receipt_seq: { type: 'integer' },
          buyer_vk_id: { type: ['string', 'null'] },
          tool_schema_hash: { type: ['string', 'null'] },
          leaf_hash: { type: 'string' },
          tree_root: { type: 'string' },
          signature: { type: 'string' },
          public_key_id: { type: 'string' },
        },
      },
      WebSearchData: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          results: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                url: { type: 'string' },
                snippet: { type: 'string' },
                published_at: { type: ['string', 'null'] },
              },
            },
          },
        },
      },
      WebScrapeData: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          markdown: { type: 'string' },
          metadata: {
            type: 'object',
            properties: {
              title: { type: ['string', 'null'] },
              description: { type: ['string', 'null'] },
              source_url: { type: ['string', 'null'] },
            },
          },
          status: { type: 'integer' },
        },
      },
      CompanyFilingsData: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          provider_slug: { type: 'string' },
          entity: {
            type: 'object',
            properties: {
              name: { type: ['string', 'null'] },
              identifier: { type: ['string', 'null'] },
              identifier_type: { type: 'string', enum: ['cik', 'lei', 'siren', 'ticker', 'query'] },
              jurisdiction: { type: ['string', 'null'] },
              status: { type: ['string', 'null'] },
            },
          },
          filings: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                form: { type: ['string', 'null'] },
                filed_at: { type: ['string', 'null'] },
                accession_number: { type: ['string', 'null'] },
                description: { type: ['string', 'null'] },
                entity_name: { type: ['string', 'null'] },
              },
            },
          },
        },
      },
      ComplianceCheckData: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          check_type: { type: 'string', enum: ['sanctions', 'vat', 'kev'] },
          provider_slug: { type: 'string' },
          matched: { type: 'boolean' },
          valid: { type: ['boolean', 'null'] },
          matches: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: ['string', 'null'] },
                name: { type: ['string', 'null'] },
                category: { type: ['string', 'null'] },
                status: { type: ['string', 'null'] },
                details: { type: 'object', additionalProperties: true },
              },
            },
          },
        },
      },
      CryptoMarketData: {
        type: 'object',
        properties: {
          symbol: { type: 'string' },
          metric: { type: 'string' },
          provider_slug: { type: 'string' },
          price_usd: { type: ['number', 'null'] },
          funding_rate: { type: ['number', 'null'] },
          open_interest: { type: ['number', 'null'] },
          fee_rates_sat_vb: { type: ['object', 'null'], additionalProperties: { type: ['number', 'null'] } },
          balance: {
            type: ['object', 'null'],
            properties: {
              confirmed: { type: ['string', 'null'] },
              unit: { type: ['string', 'null'] },
              chain: { type: ['string', 'null'] },
            },
          },
          candles: { type: ['array', 'null'], items: { type: 'object', additionalProperties: true } },
          raw: { type: 'object', additionalProperties: true },
        },
      },
    },
  },
}

// Generate markdown documentation from the OpenAPI spec
export function generateMarkdownDocs(spec) {
  const lines = []
  lines.push(`# ${spec.info.title}`)
  lines.push('')
  lines.push(spec.info.description)
  lines.push('')
  lines.push(`Base URL: ${spec.servers[0].url}`)
  lines.push('')

  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      lines.push('---')
      lines.push('')
      lines.push(`## ${method.toUpperCase()} ${path}`)
      lines.push('')
      lines.push(op.summary || '')
      lines.push('')

      // Parameters
      if (op.parameters?.length) {
        lines.push('**Parameters:**')
        lines.push('')
        lines.push('| Name | In | Type | Required | Description |')
        lines.push('|------|----|------|----------|-------------|')
        for (const p of op.parameters) {
          const type = p.schema?.enum ? `enum: ${p.schema.enum.join(', ')}` : (p.schema?.type || 'string')
          lines.push(`| ${p.name} | ${p.in} | ${type} | ${p.required ? 'Yes' : 'No'} | ${p.description || ''} |`)
        }
        lines.push('')
      }

      // Request body
      if (op.requestBody) {
        const schema = op.requestBody.content?.['application/json']?.schema
        if (schema?.properties) {
          lines.push('**Request Body:**')
          lines.push('')
          lines.push('| Name | Type | Required | Description |')
          lines.push('|------|------|----------|-------------|')
          const required = schema.required || []
          for (const [name, prop] of Object.entries(schema.properties)) {
            const type = prop.enum ? `enum: ${prop.enum.join(', ')}` : (prop.type || 'string')
            lines.push(`| ${name} | ${type} | ${required.includes(name) ? 'Yes' : 'No'} | ${prop.description || ''} |`)
          }
          lines.push('')
        }
      }

      // Responses
      lines.push('**Responses:**')
      lines.push('')
      for (const [code, resp] of Object.entries(op.responses)) {
        lines.push(`- **${code}**: ${resp.description}`)
      }
      lines.push('')
    }
  }

  return lines.join('\n')
}
