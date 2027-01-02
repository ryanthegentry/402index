import { z } from 'zod';
import {
  VendorError,
  isWholesaleKeyValidForAuth,
  type VendorRegistry
} from '../registry.js';
import { validateInternalBaseUrl } from '../safe-fetch.js';

// Wave 3C Module 2: Document OCR & Parsing wrappers (4 total)
// - mistral-ocr (VENDOR_KEY_MISTRAL_OCR, Bearer, pinned mistral-ocr-latest, pages <= 10)
// - reducto-parse (VENDOR_KEY_REDUCTO, Bearer, page_range span <= 10)
// - mathpix-ocr (VENDOR_KEY_MATHPIX, split_headers [app_id, app_key], page_ranges span <= 10)
// - docling-parse (DOCLING_BASE_URL, zero_cogs_public, cogsUsd: 0, allowPrivateBaseUrl: true, page_range span <= 20)
// All keys & URLs flow strictly through opts.

const CONTROL_CHAR_RE = /[\r\n\u0000-\u001F\u007F]/;
const JSON_POST_HEADERS = Object.freeze({
  'Content-Type': 'application/json',
  Accept: 'application/json'
});

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function parseJsonObject(bodyText: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new VendorError('PARSE_ERROR', `${label}: invalid JSON response`);
  }
  if (!isPlainObject(parsed)) {
    throw new VendorError('PARSE_ERROR', `${label}: response must be a JSON object`);
  }
  return parsed;
}

function httpsUrlString(field: string) {
  return z
    .string()
    .refine((s) => !CONTROL_CHAR_RE.test(s), `${field} must not contain control characters`)
    .transform((s) => s.trim())
    .pipe(z.string().min(1, `${field} is required`).max(2048, `${field} must be <= 2048 chars`))
    .refine((s) => {
      try {
        const u = new URL(s);
        return u.protocol === 'https:' && !u.username && !u.password;
      } catch {
        return false;
      }
    }, `${field} must be a valid https: URL without userinfo`);
}

const DEFAULT_MISTRAL_PAGES = Object.freeze([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
const DEFAULT_REDUCTO_PAGE_RANGE = Object.freeze({ start: 1, end: 10 });
const DEFAULT_MATHPIX_PAGE_RANGES = '1-10';

function pageRangeSchema(maxSpan: number, maxSpanMessage?: string) {
  return z
    .object({
      start: z.number().int().min(1).max(10_000),
      end: z.number().int().min(1).max(10_000)
    })
    .strict()
    .refine((r) => r.end >= r.start, 'page_range.end must be >= page_range.start')
    .refine(
      (r) => r.end - r.start + 1 <= maxSpan,
      maxSpanMessage ?? `page_range span must be <= ${maxSpan} pages`
    );
}

function isValidMathpixPageRanges(raw: string, maxPages: number): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return false;
  const parts = trimmed.split(',');
  let total = 0;
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return false;
    const single = /^(\d+)$/.exec(part);
    if (single) {
      const p = Number(single[1]);
      if (!Number.isSafeInteger(p) || p < 1 || p > 10_000) return false;
      total += 1;
    } else {
      const range = /^(\d+)-(\d+)$/.exec(part);
      if (!range) return false;
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > 10_000) {
        return false;
      }
      total += end - start + 1;
    }
    if (total > maxPages) return false;
  }
  return total >= 1 && total <= maxPages;
}

export function registerDocParseWrappers(
  registry: VendorRegistry,
  opts?: { vendorKeys?: Record<string, string>; doclingBaseUrl?: string }
): void {
  const vendorKeys = opts?.vendorKeys ?? {};

  // 1. mistral-ocr
  const mistralAuth = {
    mode: 'header' as const,
    envVar: 'VENDOR_KEY_MISTRAL_OCR',
    headerName: 'Authorization',
    scheme: 'Bearer'
  };
  if (isWholesaleKeyValidForAuth(mistralAuth, vendorKeys[mistralAuth.envVar])) {
    registry.register({
      slug: 'mistral-ocr',
      name: 'Mistral OCR Document Parser',
      provider: 'Mistral AI',
      description:
        'Extract structured markdown, pages, and tables from PDF/image URLs using mistral-ocr-latest (flat-price cap: <= 10 pages; defaults to pages 0-9 when omitted).',
      capability: 'doc-parse',
      upstreamBaseUrl: 'https://api.mistral.ai',
      httpMethod: 'POST',
      priceUsd: 0.015,
      cogsUsd: 0.01,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: mistralAuth,
      callerUrlFields: ['document_url'],
      rateLimit: { bucketKey: 'api.mistral.ai', requestsPerSecond: 5, burst: 10, minIntervalMs: 200 },
      cacheTtlMs: 0,
      maxRedirects: 0,
      timeoutMs: 30_000,
      paramsSchema: z
        .object({
          document_url: httpsUrlString('document_url'),
          pages: z
            .array(z.number().int().min(0).max(9_999))
            .min(1, 'pages must contain at least 1 page index')
            .max(
              10,
              'pages must contain <= 10 pages (flat-price limit; split larger documents into <= 10-page batches)'
            )
            .optional(),
          include_image_base64: z.boolean().optional().default(false),
          include_page_markdown: z.boolean().optional().default(false)
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['document_url'],
        properties: {
          document_url: { type: 'string', format: 'uri', minLength: 1, maxLength: 2048 },
          pages: {
            type: 'array',
            minItems: 1,
            maxItems: 10,
            items: { type: 'integer', minimum: 0 },
            description:
              'Optional 0-indexed page numbers (max 10 pages flat-price limit; defaults to [0..9] when omitted)'
          },
          include_image_base64: { type: 'boolean', default: false },
          include_page_markdown: {
            type: 'boolean',
            default: false,
            description:
              'Include resolved per-page markdown inside pages[] items (omitted by default to avoid duplicating top-level markdown)'
          }
        }
      },
      buildRequest(params) {
        return {
          url: 'https://api.mistral.ai/v1/ocr',
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify({
            model: 'mistral-ocr-latest',
            document: {
              type: 'document_url',
              document_url: params.document_url
            },
            pages: params.pages ?? [...DEFAULT_MISTRAL_PAGES],
            table_format: 'markdown',
            include_image_base64: false
          })
        };
      },
      parseResponse(_res, bodyText, params) {
        const data = parseJsonObject(bodyText, 'mistral-ocr');
        if (data.error || data.object === 'error' || !Array.isArray(data.pages)) {
          const msg =
            typeof data.message === 'string'
              ? data.message
              : isPlainObject(data.error) && typeof data.error.message === 'string'
                ? data.error.message
                : 'Mistral OCR returned error response';
          throw new VendorError('UPSTREAM_HTTP_ERROR', msg);
        }
        const includePageMarkdown = params?.include_page_markdown === true;
        const tables: Record<string, unknown>[] = [];
        const resolvedPageMarkdowns: string[] = [];

        const pages = data.pages.filter(isPlainObject).map((p, idx) => {
          const pageIndex = typeof p.index === 'number' ? p.index : idx;
          let resolvedPageMd = typeof p.markdown === 'string' ? p.markdown : '';
          const rawTables = Array.isArray(p.tables) ? p.tables.filter(isPlainObject) : [];
          const tableIds: string[] = [];

          for (let tIdx = 0; tIdx < rawTables.length; tIdx++) {
            const t = rawTables[tIdx];
            const hasId = typeof t.id === 'string' && t.id.trim().length > 0;
            const tableId = hasId ? (t.id as string) : `table-${pageIndex}-${tIdx}`;
            tableIds.push(tableId);
            tables.push({ ...t, page_index: pageIndex });

            if (hasId && typeof t.content === 'string') {
              const placeholder = `[${t.id}](${t.id})`;
              resolvedPageMd = resolvedPageMd.split(placeholder).join(t.content);
            }
          }

          if (resolvedPageMd) {
            resolvedPageMarkdowns.push(resolvedPageMd);
          }

          return {
            index: pageIndex,
            tables: tableIds,
            ...(isPlainObject(p.dimensions) ? { dimensions: p.dimensions } : {}),
            ...(includePageMarkdown ? { markdown: resolvedPageMd } : {})
          };
        });

        const markdown = resolvedPageMarkdowns.join('\n\n');
        return {
          provider_slug: 'mistral-ocr',
          markdown,
          pages,
          tables,
          page_count: pages.length
        };
      }
    });
  }

  // 2. reducto-parse
  const reductoAuth = {
    mode: 'header' as const,
    envVar: 'VENDOR_KEY_REDUCTO',
    headerName: 'Authorization',
    scheme: 'Bearer'
  };
  if (isWholesaleKeyValidForAuth(reductoAuth, vendorKeys[reductoAuth.envVar])) {
    registry.register({
      slug: 'reducto-parse',
      name: 'Reducto Document Parser',
      provider: 'Reducto',
      description:
        'Layout-aware PDF/document parsing to markdown, chunks, and tables (flat-price cap: <= 10 pages; defaults to pages 1-10 when page_range is omitted).',
      capability: 'doc-parse',
      upstreamBaseUrl: 'https://platform.reducto.ai',
      httpMethod: 'POST',
      priceUsd: 0.02,
      cogsUsd: 0.015,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: reductoAuth,
      callerUrlFields: ['document_url'],
      rateLimit: { bucketKey: 'platform.reducto.ai', requestsPerSecond: 5, burst: 10, minIntervalMs: 200 },
      cacheTtlMs: 0,
      maxRedirects: 0,
      timeoutMs: 30_000,
      paramsSchema: z
        .object({
          document_url: httpsUrlString('document_url'),
          page_range: pageRangeSchema(
            10,
            'page_range span must be <= 10 pages (flat-price limit; split larger documents into <= 10-page batches)'
          ).optional()
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['document_url'],
        properties: {
          document_url: { type: 'string', format: 'uri', minLength: 1, maxLength: 2048 },
          page_range: {
            type: 'object',
            additionalProperties: false,
            required: ['start', 'end'],
            properties: {
              start: { type: 'integer', minimum: 1 },
              end: { type: 'integer', minimum: 1 }
            },
            description:
              'Optional 1-indexed page range (max 10 pages flat-price limit; defaults to { start: 1, end: 10 } when omitted)'
          }
        }
      },
      buildRequest(params) {
        return {
          url: 'https://platform.reducto.ai/parse',
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify({
            document_url: params.document_url,
            options: { page_range: params.page_range ?? { ...DEFAULT_REDUCTO_PAGE_RANGE } }
          })
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'reducto-parse');
        if (
          data.error ||
          data.status === 'error' ||
          data.status === 'failed' ||
          (data.result === undefined && !Array.isArray(data.chunks) && typeof data.markdown !== 'string')
        ) {
          throw new VendorError(
            'UPSTREAM_HTTP_ERROR',
            typeof data.error === 'string' ? data.error : 'Reducto parse returned error response'
          );
        }
        const resObj = isPlainObject(data.result) ? data.result : data;
        const chunks = Array.isArray(resObj.chunks) ? resObj.chunks.filter(isPlainObject) : [];
        const tables: unknown[] = [];
        const pages = chunks.map((chunk, idx) => {
          const blocks = Array.isArray(chunk.blocks) ? chunk.blocks.filter(isPlainObject) : [];
          const chunkTables = blocks.filter((b) => String(b.type ?? '').toLowerCase() === 'table');
          tables.push(...chunkTables);
          const content =
            typeof chunk.content === 'string'
              ? chunk.content
              : typeof chunk.markdown === 'string'
                ? chunk.markdown
                : '';
          return { index: idx, markdown: content, tables: chunkTables };
        });
        const markdown =
          typeof resObj.markdown === 'string'
            ? resObj.markdown
            : pages.map((p) => p.markdown).filter(Boolean).join('\n\n');
        const pageCount =
          isPlainObject(data.usage) && typeof data.usage.num_pages === 'number'
            ? data.usage.num_pages
            : pages.length > 0
              ? pages.length
              : markdown.length > 0
                ? 1
                : 0;
        return {
          provider_slug: 'reducto-parse',
          markdown,
          pages,
          tables,
          page_count: pageCount
        };
      }
    });
  }

  // 3. mathpix-ocr
  const mathpixAuth = {
    mode: 'split_headers' as const,
    envVar: 'VENDOR_KEY_MATHPIX',
    headerNames: ['app_id', 'app_key'] as const
  };
  if (isWholesaleKeyValidForAuth(mathpixAuth, vendorKeys[mathpixAuth.envVar])) {
    registry.register({
      slug: 'mathpix-ocr',
      name: 'Mathpix Scientific & Document OCR',
      provider: 'Mathpix',
      description:
        'OCR for scientific PDFs, equations, tables, and documents (flat-price cap: <= 10 pages; defaults to "1-10" when page_ranges is omitted).',
      capability: 'doc-parse',
      upstreamBaseUrl: 'https://api.mathpix.com',
      httpMethod: 'POST',
      priceUsd: 0.008,
      cogsUsd: 0.005,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: mathpixAuth,
      callerUrlFields: ['document_url'],
      rateLimit: { bucketKey: 'api.mathpix.com', requestsPerSecond: 5, burst: 10, minIntervalMs: 200 },
      cacheTtlMs: 0,
      maxRedirects: 0,
      timeoutMs: 30_000,
      paramsSchema: z
        .object({
          document_url: httpsUrlString('document_url'),
          page_ranges: z
            .string()
            .trim()
            .refine(
              (s) => isValidMathpixPageRanges(s, 10),
              'page_ranges must be valid range(s) spanning <= 10 pages (flat-price limit; split larger documents into <= 10-page batches)'
            )
            .optional()
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['document_url'],
        properties: {
          document_url: { type: 'string', format: 'uri', minLength: 1, maxLength: 2048 },
          page_ranges: {
            type: 'string',
            maxLength: 64,
            description:
              'Optional page range(s) e.g. "1-5" or "1,3,5" (max 10 pages flat-price limit; defaults to "1-10" when omitted)'
          }
        }
      },
      buildRequest(params) {
        return {
          url: 'https://api.mathpix.com/v3/text',
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify({
            src: params.document_url,
            formats: ['text', 'data'],
            page_ranges: params.page_ranges ?? DEFAULT_MATHPIX_PAGE_RANGES
          })
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'mathpix-ocr');
        if (data.error || data.error_info) {
          const msg = typeof data.error === 'string' && data.error.trim() ? data.error : 'Mathpix OCR soft error';
          throw new VendorError('UPSTREAM_HTTP_ERROR', msg);
        }
        const markdown =
          typeof data.text === 'string'
            ? data.text
            : typeof data.latex_styled === 'string'
              ? data.latex_styled
              : '';
        if (!markdown && !Array.isArray(data.data)) {
          throw new VendorError('UPSTREAM_HTTP_ERROR', 'Mathpix OCR returned empty output');
        }
        const tables = Array.isArray(data.data)
          ? data.data.filter((d) => isPlainObject(d) && String(d.type ?? '').toLowerCase() === 'tsv')
          : [];
        const pages = [{ index: 0, markdown, tables }];
        return {
          provider_slug: 'mathpix-ocr',
          markdown,
          pages,
          tables,
          page_count: 1
        };
      }
    });
  }

  // 4. docling-parse (optional self-hosted on Railway private mesh via DOCLING_BASE_URL)
  const rawDoclingUrl = typeof opts?.doclingBaseUrl === 'string' ? opts.doclingBaseUrl.trim().replace(/\/+$/, '') : '';
  if (rawDoclingUrl.length > 0) {
    let validBase: URL;
    try {
      validBase = validateInternalBaseUrl(rawDoclingUrl);
    } catch {
      return;
    }
    const baseOriginUrl = validBase.toString().replace(/\/+$/, '');
    registry.register({
      slug: 'docling-parse',
      name: 'Docling Self-Hosted Document Parser',
      provider: '402index Docling',
      description: 'Self-hosted Docling document parser on private mesh converting PDF/HTML/office URLs to markdown and tables (<= 20 pages).',
      capability: 'doc-parse',
      upstreamBaseUrl: baseOriginUrl,
      allowPrivateBaseUrl: true,
      callerUrlFields: ['document_url'],
      httpMethod: 'POST',
      priceUsd: 0.005,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { bucketKey: 'docling-internal', requestsPerSecond: 5, burst: 10, minIntervalMs: 100 },
      cacheTtlMs: 0,
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      timeoutMs: 30_000,
      paramsSchema: z
        .object({
          document_url: httpsUrlString('document_url'),
          page_range: pageRangeSchema(20).optional()
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['document_url'],
        properties: {
          document_url: { type: 'string', format: 'uri', minLength: 1, maxLength: 2048 },
          page_range: {
            type: 'object',
            additionalProperties: false,
            required: ['start', 'end'],
            properties: {
              start: { type: 'integer', minimum: 1 },
              end: { type: 'integer', minimum: 1 }
            }
          }
        }
      },
      buildRequest(params) {
        return {
          url: `${baseOriginUrl}/v1/convert/source`,
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify({
            sources: [{ kind: 'http', url: params.document_url }],
            options: {
              to_formats: ['md'],
              ...(params.page_range ? { page_range: [params.page_range.start, params.page_range.end] } : {})
            }
          })
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'docling-parse');
        if (
          data.status === 'failure' ||
          data.status === 'error' ||
          data.error ||
          (Array.isArray(data.errors) && data.errors.length > 0 && !isPlainObject(data.document))
        ) {
          throw new VendorError('UPSTREAM_HTTP_ERROR', 'Docling document conversion failed');
        }
        const doc = isPlainObject(data.document) ? data.document : data;
        const markdown =
          typeof doc.md_content === 'string'
            ? doc.md_content
            : typeof doc.markdown === 'string'
              ? doc.markdown
              : '';
        const tables = Array.isArray(doc.tables) ? doc.tables : [];
        const rawPages = Array.isArray(doc.pages) ? doc.pages.filter(isPlainObject) : [];
        const pages =
          rawPages.length > 0
            ? rawPages.map((p, idx) => ({
                index: typeof p.page_no === 'number' ? p.page_no - 1 : typeof p.index === 'number' ? p.index : idx,
                markdown: typeof p.markdown === 'string' ? p.markdown : typeof p.md_content === 'string' ? p.md_content : '',
                tables: Array.isArray(p.tables) ? p.tables : []
              }))
            : markdown.length > 0
              ? [{ index: 0, markdown, tables }]
              : [];
        if (!markdown && pages.length === 0) {
          throw new VendorError('UPSTREAM_HTTP_ERROR', 'Docling returned empty document output');
        }
        return {
          provider_slug: 'docling-parse',
          markdown,
          pages,
          tables,
          page_count: pages.length
        };
      }
    });
  }
}
