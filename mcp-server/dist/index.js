#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
const INDEX_URL = process.env.INDEX_URL || 'https://402index.io';
export const USER_AGENT = '402index-mcp/0.3.0';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ERROR_BODY_CHARS = 16_384;
const MAX_ERROR_DETAIL_CHARS = 500;
const VALID_SOURCES = [
    'bazaar',
    'curated',
    'discovery',
    'exclusive',
    'l402apps',
    'l402directory',
    'mpp',
    'mppscan',
    'protocol-change',
    'satring',
    'self-registered',
    'sponge',
    'well-known',
];
/**
 * Fetch JSON from the 402 Index API with retry on 5xx.
 *
 * @internal Exported for test access only. Not part of the public library API.
 * Consumers should use the MCP tool handlers (`search_services`, `discover_services`,
 * `get_service_detail`, `list_categories`, `get_directory_stats`) which wrap this function.
 *
 * Retry behavior is controlled by the `FETCH_RETRIES` env var:
 * - unset (default): 2 attempts with 500ms backoff between
 * - `0` or `''`: 1 attempt, fail-fast (no retries)
 * - positive integer: that many attempts
 * - invalid (NaN, negative, non-finite): falls back to default 2
 *
 * 4xx responses are NEVER retried. Only 5xx triggers retry.
 * Returns `{error: true, status, message}` on final failure — does not throw.
 */
export async function fetchJson(path, params) {
    const url = new URL(path, INDEX_URL);
    if (params) {
        for (const [k, v] of Object.entries(params)) {
            if (v !== undefined && (v !== '' || k === 'cursor'))
                url.searchParams.set(k, v);
        }
    }
    const raw = Number(process.env.FETCH_RETRIES);
    const maxAttempts = Number.isFinite(raw) && raw >= 0 ? Math.max(1, raw) : 2;
    let lastRes;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        lastRes = await fetch(url.toString(), { headers: { 'User-Agent': USER_AGENT } });
        if (lastRes.ok)
            return await lastRes.json();
        if (lastRes.status < 500)
            break;
        if (attempt < maxAttempts - 1)
            await new Promise((r) => setTimeout(r, 500));
    }
    let detail = '';
    try {
        let parsed = null;
        if (typeof lastRes.text === 'function') {
            const rawText = await lastRes.text();
            if (typeof rawText === 'string' && rawText.trim() && rawText.length <= MAX_ERROR_BODY_CHARS) {
                parsed = JSON.parse(rawText);
            }
        }
        else if (typeof lastRes.json === 'function') {
            parsed = await lastRes.json();
        }
        const candidate = typeof parsed?.error === 'string'
            ? parsed.error
            : typeof parsed?.message === 'string'
                ? parsed.message
                : '';
        if (candidate.trim()) {
            detail = candidate.trim().slice(0, MAX_ERROR_DETAIL_CHARS);
        }
    }
    catch {
        // Fallback to bare status message when body is empty or non-JSON
    }
    const message = detail ? `API returned ${lastRes.status}: ${detail}` : `API returned ${lastRes.status}`;
    return { error: true, status: lastRes.status, message };
}
export const DEFAULT_FIELDS = [
    'id',
    'name',
    'url',
    'protocol',
    'price_sats',
    'price_usd',
    'health_status',
    'related_protocols',
];
export function filterFields(services, fields) {
    if (fields === '*' || fields === 'all')
        return services;
    const keys = fields ? fields.split(',').map((f) => f.trim()) : DEFAULT_FIELDS;
    return services.map((svc) => {
        const filtered = {};
        for (const key of keys) {
            if (key in svc)
                filtered[key] = svc[key];
        }
        return filtered;
    });
}
export function toCsv(services) {
    if (services.length === 0)
        return '';
    const headers = Object.keys(services[0]);
    const rows = services.map((svc) => headers
        .map((h) => {
        const val = svc[h];
        if (val === null || val === undefined)
            return '';
        const str = String(val);
        if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
            return `"${str.replace(/"/g, '""')}"`;
        }
        return str;
    })
        .join(','));
    return [headers.join(','), ...rows].join('\n');
}
const server = new McpServer({
    name: '402index',
    version: '0.3.0',
});
// Tool 1: Search services
server.tool('search_services', 'Search and filter paid API services in the 402 Index directory. Returns services with health status, pricing, and protocol info. Includes `related_protocols` array showing other payment rails for the same URL.', {
    protocol: z.enum(['L402', 'x402', 'MPP']).optional().describe('Filter by payment protocol'),
    category: z.string().optional().describe('Filter by category (prefix match — "crypto" matches "crypto/nft")'),
    health: z.enum(['healthy', 'degraded', 'down', 'unknown']).optional().describe('Filter by health status'),
    source: z.enum(VALID_SOURCES).optional().describe('Filter by source'),
    featured: z.boolean().optional().describe('Only featured services'),
    verified: z.boolean().optional().describe('Only payment-verified services (x402: valid payment headers, L402/MPP: healthy). Domain-verified ranked first. Recommended for agents making payment decisions.'),
    payment_asset: z.string().optional().describe('Filter by payment asset (e.g. BTC, USDC)'),
    lnget_compatible: z.boolean().optional().describe('Filter by lnget compatibility (true or false)'),
    exclude_templates: z.boolean().optional().describe('Exclude template/demo endpoints (true or false)'),
    q: z.string().optional().describe('Search by name, description, or URL'),
    max_price_usd: z.number().optional().describe('Maximum price in USD'),
    sort: z
        .enum(['name', 'price', 'latency', 'uptime', 'reliability', 'registered_at'])
        .optional()
        .describe('Sort field'),
    order: z.enum(['asc', 'desc']).optional().describe('Sort order'),
    limit: z.number().min(1).max(200).optional().describe('Results per page (default 10, max 200)'),
    offset: z
        .number()
        .min(0)
        .optional()
        .describe('Pagination offset (max 10000; max 1000 for hybrid q search without explicit sort). Use cursor for deep traversal.'),
    cursor: z
        .string()
        .optional()
        .describe('Keyset pagination cursor (pass "" for page 1, then follow next_cursor). Incompatible with offset > 0, q, sort, or order.'),
    fields: z
        .string()
        .optional()
        .describe('Comma-separated fields (default: id,name,url,protocol,price_sats,price_usd,health_status,related_protocols). Use * for all fields.'),
    format: z
        .enum(['json', 'csv'])
        .optional()
        .describe('Response format (default: json). CSV reduces token usage by ~29% for tabular data.'),
}, async (params) => {
    try {
        const queryParams = {};
        if (params.protocol)
            queryParams.protocol = params.protocol;
        if (params.category)
            queryParams.category = params.category;
        if (params.health)
            queryParams.health = params.health;
        if (params.source)
            queryParams.source = params.source;
        if (params.featured)
            queryParams.featured = 'true';
        if (params.verified)
            queryParams.verified = 'true';
        if (params.payment_asset)
            queryParams.payment_asset = params.payment_asset;
        if (params.lnget_compatible !== undefined)
            queryParams.lnget_compatible = String(params.lnget_compatible);
        if (params.exclude_templates !== undefined)
            queryParams.exclude_templates = String(params.exclude_templates);
        if (params.q)
            queryParams.q = params.q;
        if (params.max_price_usd !== undefined)
            queryParams.max_price_usd = String(params.max_price_usd);
        if (params.sort)
            queryParams.sort = params.sort;
        if (params.order)
            queryParams.order = params.order;
        queryParams.limit = String(params.limit ?? 10);
        if (params.offset !== undefined)
            queryParams.offset = String(params.offset);
        if (params.cursor !== undefined)
            queryParams.cursor = params.cursor;
        const data = await fetchJson('/api/v1/services', queryParams);
        if (data.services && Array.isArray(data.services)) {
            data.services = filterFields(data.services, params.fields);
        }
        if (params.format === 'csv' && data.services && Array.isArray(data.services)) {
            return { content: [{ type: 'text', text: toCsv(data.services) }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
    catch (err) {
        return {
            content: [
                { type: 'text', text: JSON.stringify({ error: true, message: err.message, tool: 'search_services' }) },
            ],
        };
    }
});
// Tool 2: Discover services (v2 graph-backed multi-rail discovery)
server.tool('discover_services', 'Discover ranked, non-template paid API candidates across L402, x402, and MPP via GET /api/v2/discover.', {
    q: z.string().optional().describe('Case-insensitive text search across name, description, and URL'),
    capability: z.string().optional().describe('Capability slug or category name (e.g. finance-pricing, ai)'),
    protocol: z.enum(['L402', 'x402', 'MPP', 'both']).optional().describe('Filter by payment protocol / rail'),
    max_price_usd: z.number().min(0).optional().describe('Maximum price per request in USD'),
    min_reliability: z.number().min(0).max(100).optional().describe('Minimum reliability score (0-100)'),
    include_templates: z.boolean().optional().describe('Include template/demo endpoints (default: false)'),
    limit: z.number().int().min(1).max(100).optional().describe('Maximum candidates to return (1-100, default 20)'),
}, async (params) => {
    try {
        const queryParams = {};
        if (params.q)
            queryParams.q = params.q;
        if (params.capability)
            queryParams.capability = params.capability;
        if (params.protocol)
            queryParams.protocol = params.protocol;
        if (params.max_price_usd !== undefined)
            queryParams.max_price_usd = String(params.max_price_usd);
        if (params.min_reliability !== undefined)
            queryParams.min_reliability = String(params.min_reliability);
        if (params.include_templates !== undefined)
            queryParams.include_templates = String(params.include_templates);
        if (params.limit !== undefined)
            queryParams.limit = String(params.limit);
        const data = await fetchJson('/api/v2/discover', queryParams);
        return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
    catch (err) {
        return {
            content: [
                { type: 'text', text: JSON.stringify({ error: true, message: err.message, tool: 'discover_services' }) },
            ],
        };
    }
});
// Tool 3: Get service detail
server.tool('get_service_detail', 'Get full details for a single service including health check history, pricing, and schema information. Includes `related_services` array with sibling payment rail details.', {
    id: z
        .string()
        .trim()
        .regex(UUID_RE, 'Service ID must be a valid UUID')
        .describe('Service UUID (from search_services or discover_services)'),
}, async (params) => {
    try {
        const data = await fetchJson(`/api/v1/services/${encodeURIComponent(params.id)}`);
        return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
    catch (err) {
        return {
            content: [
                {
                    type: 'text',
                    text: JSON.stringify({ error: true, message: err.message, tool: 'get_service_detail' }),
                },
            ],
        };
    }
});
// Tool 4: List categories
server.tool('list_categories', 'List service categories sorted by service count descending. Example: "What categories of paid APIs are available?"', {
    summary: z
        .boolean()
        .optional()
        .describe('Return only category names and total counts (default: true). Set false for full protocol breakdown with subcategories.'),
    min_count: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Minimum total service count per category (default: 0)'),
    limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe('Maximum number of categories to return (default: 30, max: 1000)'),
}, async (params) => {
    try {
        const data = await fetchJson('/api/v1/categories');
        if (data?.error === true || data?.computing === true) {
            return { content: [{ type: 'text', text: JSON.stringify(data) }] };
        }
        if (data?.categories && typeof data.categories === 'object' && !Array.isArray(data.categories)) {
            const entries = Object.entries(data.categories);
            const totalCategories = entries.length;
            const minCount = params.min_count ?? 0;
            const limit = params.limit ?? 30;
            const sorted = entries
                .map(([name, val]) => ({
                name,
                val,
                count: Number(val?.total ?? val?.count ?? 0),
            }))
                .sort((a, b) => (b.count - a.count) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
            const filtered = sorted.filter((entry) => entry.count >= minCount);
            const sliced = filtered.slice(0, limit);
            const returned = sliced.length;
            const truncated = filtered.length > returned;
            if (params.summary !== false) {
                const compact = sliced.map(({ name, count }) => ({ name, count }));
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                categories: compact,
                                total_categories: totalCategories,
                                returned,
                                truncated,
                            }),
                        },
                    ],
                };
            }
            const boundedCategories = {};
            for (const { name, val } of sliced) {
                boundedCategories[name] = val;
            }
            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify({
                            ...data,
                            categories: boundedCategories,
                            total_categories: totalCategories,
                            returned,
                            truncated,
                        }),
                    },
                ],
            };
        }
        return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
    catch (err) {
        return {
            content: [
                { type: 'text', text: JSON.stringify({ error: true, message: err.message, tool: 'list_categories' }) },
            ],
        };
    }
});
// Tool 5: Get directory stats
server.tool('get_directory_stats', 'Get overall directory health and stats: total services, breakdown by protocol/health/source, and sync timestamps. Example: "How many services are in the directory?"', {}, async () => {
    try {
        const data = await fetchJson('/api/v1/health');
        return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
    catch (err) {
        return {
            content: [
                {
                    type: 'text',
                    text: JSON.stringify({ error: true, message: err.message, tool: 'get_directory_stats' }),
                },
            ],
        };
    }
});
export { server };
async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error(`[402index-mcp] Server running, connected to ${INDEX_URL}`);
}
// Detect CLI invocation, resolving symlinks on both sides so that
// npm bin entries (npx, global installs, node_modules/.bin) work correctly.
let isCLI = false;
try {
    isCLI = !!process.argv[1] &&
        realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
}
catch {
    // realpathSync throws if a path doesn't exist — treat as non-CLI invocation
    isCLI = false;
}
if (isCLI) {
    main().catch((err) => {
        console.error('[402index-mcp] Fatal error:', err);
        process.exit(1);
    });
}
