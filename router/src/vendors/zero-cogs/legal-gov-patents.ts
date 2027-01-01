import { z } from 'zod';
import {
  VendorError,
  type BuiltUpstreamRequest,
  type VendorRegistry
} from '../registry.js';
import type { ZeroCogsApiKeys } from './index.js';

// Wave 3B Module 1: Legal, Government & Patent wrappers (7 total: 1 keyless + 6 keyed).
// All optional keys flow exclusively through typed opts.

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const CONTROL_CHAR_RE = /[\r\n\u0000-\u001f\u007f]/;
const FR_DOC_NUM_RE = /^[A-Za-z0-9._-]{1,64}$/;
const USPTO_APP_NUM_RE = /^[A-Za-z0-9]{4,24}$/;
const EPO_PUB_NUM_RE = /^[A-Za-z]{2}[A-Za-z0-9.]{2,32}$/;
const REG_AGENCY_RE = /^[A-Za-z0-9_-]{1,20}$/;
const REG_DOCKET_RE = /^[A-Za-z0-9._-]{1,64}$/;

const JSON_ACCEPT_HEADERS = Object.freeze({ Accept: 'application/json' });
const JSON_POST_HEADERS = Object.freeze({
  'Content-Type': 'application/json',
  Accept: 'application/json'
});

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function parseJsonObject(bodyText: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(bodyText);
  if (!isPlainObject(parsed)) {
    throw new Error(`${label} response must be a JSON object`);
  }
  return parsed;
}

function asNullableString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asOptionalNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim().length > 0) {
    const n = Number(val.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function trimKey(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function safeQueryString(maxLen: number, fieldName: string) {
  return z
    .string()
    .refine((s) => !CONTROL_CHAR_RE.test(s), `${fieldName} must not contain control characters`)
    .transform((s) => s.trim())
    .pipe(z.string().min(1, `${fieldName} is required`).max(maxLen, `${fieldName} must be <= ${maxLen} chars`));
}

function optionalIntWithDefault(min: number, max: number, defaultVal: number) {
  return z.preprocess((val) => {
    if (val === undefined) return defaultVal;
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) return Number(val.trim());
    return val;
  }, z.number().int().min(min).max(max));
}

function normalizeFederalRegisterDoc(doc: Record<string, unknown>) {
  const agencies = Array.isArray(doc.agencies)
    ? doc.agencies
        .filter(isPlainObject)
        .map((a) => asNullableString(a.name) ?? asNullableString(a.raw_name))
        .filter((x): x is string => x !== null)
        .slice(0, 10)
    : [];
  return {
    document_number: asNullableString(doc.document_number),
    title: asNullableString(doc.title),
    type: asNullableString(doc.type),
    abstract: asNullableString(doc.abstract),
    publication_date: asNullableString(doc.publication_date),
    effective_on: asNullableString(doc.effective_on),
    comments_close_on: asNullableString(doc.comments_close_on),
    citation: asNullableString(doc.citation),
    agencies,
    html_url: asNullableString(doc.html_url),
    pdf_url: asNullableString(doc.pdf_url)
  };
}

export function registerLegalGovPatentWrappers(
  registry: VendorRegistry,
  opts?: ZeroCogsApiKeys
): void {
  const dataGovKey = trimKey(opts?.dataGovApiKey);
  const usptoKey = trimKey(opts?.usptoApiKey);
  const epoKey = trimKey(opts?.epoConsumerKey);
  const epoSecret = trimKey(opts?.epoConsumerSecret);

  // 1. federal-register (keyless)
  registry.register({
    slug: 'federal-register',
    name: 'Federal Register Documents & Rules',
    provider: 'Federal Register',
    description: 'Look up a Federal Register document by number or search U.S. federal rules, proposed rules, and notices.',
    capability: 'fact-verification',
    upstreamBaseUrl: 'https://www.federalregister.gov',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'federalregister.gov', requestsPerSecond: 3, burst: 5, minIntervalMs: 350 },
    cacheTtlMs: 30 * MIN_MS,
    maxRedirects: 0,
    acceptedStatuses: [404],
    paramsSchema: z
      .object({
        document_number: z
          .string()
          .trim()
          .regex(FR_DOC_NUM_RE, 'document_number must be 1-64 safe chars')
          .refine((s) => !s.includes('..'), 'document_number must not contain ".."')
          .optional(),
        query: safeQueryString(300, 'query').optional(),
        agency: z
          .string()
          .trim()
          .regex(/^[a-z0-9-]{2,80}$/, 'agency must be a lowercase Federal Register agency slug')
          .optional(),
        type: z.enum(['RULE', 'PRORULE', 'NOTICE', 'PRESDOCU']).optional(),
        per_page: optionalIntWithDefault(1, 50, 10),
        page: optionalIntWithDefault(1, 100, 1)
      })
      .superRefine((val, ctx) => {
        if (!val.document_number && !val.query && !val.agency) {
          ctx.addIssue({
            code: 'custom',
            message: 'Provide document_number, query, or agency'
          });
        }
      }),
    inputSchema: {
      type: 'object',
      properties: {
        document_number: { type: 'string', description: 'Exact Federal Register document number (e.g. 2026-00001)' },
        query: { type: 'string', minLength: 1, maxLength: 300 },
        agency: { type: 'string', description: 'Federal Register agency slug (e.g. securities-and-exchange-commission)' },
        type: { type: 'string', enum: ['RULE', 'PRORULE', 'NOTICE', 'PRESDOCU'] },
        per_page: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
        page: { type: 'integer', minimum: 1, maximum: 100, default: 1 }
      }
    },
    buildRequest(params) {
      if (params.document_number) {
        return {
          url: `https://www.federalregister.gov/api/v1/documents/${encodeURIComponent(params.document_number)}.json`,
          headers: { ...JSON_ACCEPT_HEADERS }
        };
      }
      const url = new URL('/api/v1/documents.json', 'https://www.federalregister.gov');
      if (params.query) url.searchParams.set('conditions[term]', params.query);
      if (params.agency) url.searchParams.append('conditions[agencies][]', params.agency);
      if (params.type) url.searchParams.append('conditions[type][]', params.type);
      url.searchParams.set('per_page', String(params.per_page));
      url.searchParams.set('page', String(params.page));
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse(res, bodyText, params) {
      if (res.status === 404) {
        return {
          found: false,
          document_number: params?.document_number ?? null,
          status_code: 404
        };
      }
      const data = parseJsonObject(bodyText, 'federal-register');
      if (params?.document_number) {
        return {
          found: true,
          ...normalizeFederalRegisterDoc(data)
        };
      }
      const rawResults = Array.isArray(data.results) ? data.results.filter(isPlainObject) : [];
      const results = rawResults.slice(0, params?.per_page ?? 10).map(normalizeFederalRegisterDoc);
      return {
        count: asOptionalNumber(data.count) ?? results.length,
        returned: results.length,
        total_pages: asOptionalNumber(data.total_pages),
        results
      };
    }
  });

  // 2. uspto-patents (keyed: USPTO_API_KEY, maxConcurrency: 1)
  if (usptoKey.length > 0) {
    registry.register({
      slug: 'uspto-patents',
      name: 'USPTO Patent Applications & File Wrapper',
      provider: 'USPTO Open Data Portal',
      description: 'Search U.S. patent applications or fetch application metadata from the USPTO Open Data Portal.',
      capability: 'fact-verification',
      upstreamBaseUrl: 'https://api.uspto.gov',
      httpMethod: 'GET',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: {
        bucketKey: 'api.uspto.gov',
        requestsPerSecond: 1,
        burst: 1,
        minIntervalMs: 1_000,
        maxConcurrency: 1,
        maxWaitMs: 10_000,
        maxQueueDepth: 8
      },
      cacheTtlMs: HOUR_MS,
      acceptedStatuses: [404],
      paramsSchema: z
        .object({
          mode: z.enum(['search', 'application']).optional().default('search'),
          query: safeQueryString(300, 'query').optional(),
          application_number: z
            .string()
            .trim()
            .regex(USPTO_APP_NUM_RE, 'application_number must be 4-24 alphanumeric characters')
            .optional(),
          limit: optionalIntWithDefault(1, 50, 10),
          offset: optionalIntWithDefault(0, 10_000, 0)
        })
        .superRefine((val, ctx) => {
          if (val.mode === 'search' && !val.query) {
            ctx.addIssue({ code: 'custom', path: ['query'], message: 'query is required when mode is "search"' });
          }
          if (val.mode === 'application' && !val.application_number) {
            ctx.addIssue({
              code: 'custom',
              path: ['application_number'],
              message: 'application_number is required when mode is "application"'
            });
          }
        }),
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['search', 'application'], default: 'search' },
          query: { type: 'string', minLength: 1, maxLength: 300 },
          application_number: { type: 'string', pattern: '^[A-Za-z0-9]{4,24}$' },
          limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
          offset: { type: 'integer', minimum: 0, maximum: 10000, default: 0 }
        }
      },
      buildRequest(params) {
        if (params.mode === 'application' && params.application_number) {
          return {
            url: `https://api.uspto.gov/api/v1/patent/applications/${encodeURIComponent(params.application_number)}`,
            headers: { ...JSON_ACCEPT_HEADERS }
          };
        }
        const url = new URL('/api/v1/patent/applications/search', 'https://api.uspto.gov');
        url.searchParams.set('q', params.query ?? '');
        url.searchParams.set('limit', String(params.limit));
        url.searchParams.set('offset', String(params.offset));
        return {
          url: url.toString(),
          headers: { ...JSON_ACCEPT_HEADERS }
        };
      },
      prepareFetch(req: BuiltUpstreamRequest): BuiltUpstreamRequest {
        return {
          ...req,
          headers: {
            ...(req.headers ?? {}),
            'X-API-KEY': usptoKey
          }
        };
      },
      parseResponse(res, bodyText, params) {
        if (res.status === 404) {
          return {
            found: false,
            application_number: params?.application_number ?? null,
            count: 0,
            results: []
          };
        }
        const data = parseJsonObject(bodyText, 'uspto-patents');
        const bag = Array.isArray(data.patentFileWrapperDataBag)
          ? data.patentFileWrapperDataBag.filter(isPlainObject)
          : [];
        const results = bag.slice(0, params?.limit ?? 50).map((item) => {
          const meta = isPlainObject(item.applicationMetaData) ? item.applicationMetaData : {};
          const applicants = Array.isArray(meta.applicantBag)
            ? meta.applicantBag
                .filter(isPlainObject)
                .map((a) => asNullableString(a.applicantNameText))
                .filter((x): x is string => x !== null)
                .slice(0, 10)
            : [];
          const inventors = Array.isArray(meta.inventorBag)
            ? meta.inventorBag
                .filter(isPlainObject)
                .map((i) => asNullableString(i.inventorNameText))
                .filter((x): x is string => x !== null)
                .slice(0, 10)
            : [];
          const cpc = Array.isArray(meta.cpcClassificationBag)
            ? meta.cpcClassificationBag.filter((x): x is string => typeof x === 'string').slice(0, 20)
            : [];
          return {
            application_number: asNullableString(item.applicationNumberText),
            patent_number: asNullableString(meta.patentNumber),
            title: asNullableString(meta.inventionTitle),
            filing_date: asNullableString(meta.filingDate),
            grant_date: asNullableString(meta.grantDate),
            status_description: asNullableString(meta.applicationStatusDescriptionText),
            applicants,
            inventors,
            cpc_classifications: cpc
          };
        });
        return {
          found: results.length > 0,
          count: asOptionalNumber(data.count) ?? results.length,
          returned: results.length,
          results
        };
      }
    });
  }

  // 3. epo-patents (keyed: EPO_CONSUMER_KEY + EPO_CONSUMER_SECRET via OAuth2 client_credentials)
  if (epoKey.length > 0 && epoSecret.length > 0) {
    registry.register({
      slug: 'epo-patents',
      name: 'EPO Open Patent Services (OPS)',
      provider: 'European Patent Office (EPO OPS)',
      description: 'Search European & global patent publications or retrieve patent families via EPO OPS v3.2.',
      capability: 'fact-verification',
      upstreamBaseUrl: 'https://ops.epo.org',
      httpMethod: 'GET',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      oauth2ClientCredentials: {
        tokenUrl: 'https://ops.epo.org/3.2/auth/accesstoken',
        clientId: epoKey,
        clientSecret: epoSecret,
        safetyMarginMs: 60_000
      },
      priceUsd: 0.02,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: {
        bucketKey: 'ops.epo.org',
        requestsPerSecond: 1,
        burst: 2,
        minIntervalMs: 1_000,
        maxWaitMs: 5_000
      },
      cacheTtlMs: HOUR_MS,
      acceptedStatuses: [404],
      paramsSchema: z
        .object({
          mode: z.enum(['search', 'family']).optional().default('search'),
          query: safeQueryString(300, 'query').optional(),
          publication_number: z
            .string()
            .trim()
            .regex(EPO_PUB_NUM_RE, 'publication_number must match e.g. EP1000000 or EP.1000000.A1')
            .refine((s) => !s.includes('..'), 'publication_number must not contain ".."')
            .optional(),
          range_start: optionalIntWithDefault(1, 500, 1),
          range_end: optionalIntWithDefault(1, 500, 10)
        })
        .superRefine((val, ctx) => {
          if (val.mode === 'search') {
            if (!val.query) {
              ctx.addIssue({ code: 'custom', path: ['query'], message: 'query is required when mode is "search"' });
            }
            if (val.range_end < val.range_start) {
              ctx.addIssue({ code: 'custom', path: ['range_end'], message: 'range_end must be >= range_start' });
            } else if (val.range_end - val.range_start >= 25) {
              ctx.addIssue({ code: 'custom', path: ['range_end'], message: 'Range span must be <= 25 items' });
            }
          }
          if (val.mode === 'family' && !val.publication_number) {
            ctx.addIssue({
              code: 'custom',
              path: ['publication_number'],
              message: 'publication_number is required when mode is "family"'
            });
          }
        }),
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['search', 'family'], default: 'search' },
          query: { type: 'string', minLength: 1, maxLength: 300, description: 'EPO OPS CQL query (e.g. ti=battery)' },
          publication_number: { type: 'string', description: 'Patent publication number (e.g. EP1000000)' },
          range_start: { type: 'integer', minimum: 1, maximum: 500, default: 1 },
          range_end: { type: 'integer', minimum: 1, maximum: 500, default: 10 }
        }
      },
      buildRequest(params) {
        if (params.mode === 'family' && params.publication_number) {
          return {
            url: `https://ops.epo.org/3.2/rest-services/family/publication/docdb/${encodeURIComponent(params.publication_number)}`,
            headers: { ...JSON_ACCEPT_HEADERS }
          };
        }
        const url = new URL('/3.2/rest-services/published-data/search', 'https://ops.epo.org');
        url.searchParams.set('q', params.query ?? '');
        url.searchParams.set('Range', `${params.range_start}-${params.range_end}`);
        return {
          url: url.toString(),
          headers: { ...JSON_ACCEPT_HEADERS }
        };
      },
      parseResponse(res, bodyText, params) {
        if (res.status === 404) {
          return {
            found: false,
            mode: params?.mode ?? 'search',
            status_code: 404
          };
        }
        const data = parseJsonObject(bodyText, 'epo-patents');
        const root = isPlainObject(data['ops:world-patent-data']) ? data['ops:world-patent-data'] : data;

        if (params?.mode === 'family') {
          const fam = isPlainObject(root['ops:patent-family']) ? root['ops:patent-family'] : {};
          const rawMembers = fam['ops:family-member'];
          const memberList = Array.isArray(rawMembers)
            ? rawMembers.filter(isPlainObject)
            : isPlainObject(rawMembers)
              ? [rawMembers]
              : [];
          return {
            found: memberList.length > 0,
            mode: 'family',
            publication_number: params.publication_number ?? null,
            member_count: memberList.length,
            members: memberList.slice(0, 50)
          };
        }

        const biblio = isPlainObject(root['ops:biblio-search']) ? root['ops:biblio-search'] : {};
        const searchResult = isPlainObject(biblio['ops:search-result']) ? biblio['ops:search-result'] : {};
        const rawRefs = searchResult['ops:publication-reference'];
        const refList = Array.isArray(rawRefs)
          ? rawRefs.filter(isPlainObject)
          : isPlainObject(rawRefs)
            ? [rawRefs]
            : [];
        const publications = refList.slice(0, 25).map((r) => {
          const docId = isPlainObject(r['document-id']) ? r['document-id'] : {};
          const readText = (obj: unknown): string | null =>
            isPlainObject(obj) ? asNullableString(obj.$) : asNullableString(obj);
          return {
            country: readText(docId.country),
            doc_number: readText(docId['doc-number']),
            kind: readText(docId.kind),
            family_id: asNullableString(r['@family-id'])
          };
        });

        return {
          found: publications.length > 0,
          mode: 'search',
          total: asOptionalNumber(biblio['@total-result-count']) ?? publications.length,
          returned: publications.length,
          publications
        };
      }
    });
  }

  // 4-7: DATA_GOV_API_KEY wrappers (govinfo-courts, govinfo-laws, congress-bills, regulations-dockets)
  if (dataGovKey.length > 0) {
    const attachDataGovHeader = (req: BuiltUpstreamRequest): BuiltUpstreamRequest => ({
      ...req,
      headers: {
        ...(req.headers ?? {}),
        'X-Api-Key': dataGovKey
      }
    });

    const parseGovInfoSearch = (bodyText: string, label: string, pageSize: number) => {
      const data = parseJsonObject(bodyText, label);
      const rawResults = Array.isArray(data.results) ? data.results.filter(isPlainObject) : [];
      const results = rawResults.slice(0, pageSize).map((item) => ({
        package_id: asNullableString(item.packageId),
        granule_id: asNullableString(item.granuleId),
        title: asNullableString(item.title),
        collection_code: asNullableString(item.collectionCode),
        date_issued: asNullableString(item.dateIssued),
        last_modified: asNullableString(item.lastModified),
        government_author: Array.isArray(item.governmentAuthor)
          ? item.governmentAuthor.filter((x): x is string => typeof x === 'string').slice(0, 10)
          : [],
        result_link: asNullableString(item.resultLink),
        download: isPlainObject(item.download) ? item.download : null
      }));
      return {
        count: asOptionalNumber(data.count) ?? results.length,
        returned: results.length,
        next_page: asNullableString(data.nextPage),
        results
      };
    };

    // 4. govinfo-courts
    registry.register({
      slug: 'govinfo-courts',
      name: 'GovInfo U.S. Federal Court Opinions',
      provider: 'U.S. Government Publishing Office (GovInfo)',
      description: 'Search U.S. federal court opinions (USCOURTS collection) via the GovInfo Search API.',
      capability: 'fact-verification',
      upstreamBaseUrl: 'https://api.govinfo.gov',
      httpMethod: 'POST',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { bucketKey: 'api.govinfo.gov', requestsPerSecond: 2, burst: 3, minIntervalMs: 500 },
      cacheTtlMs: 30 * MIN_MS,
      paramsSchema: z.object({
        query: safeQueryString(300, 'query'),
        page_size: optionalIntWithDefault(1, 50, 10),
        offset_mark: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .refine((s) => !CONTROL_CHAR_RE.test(s), 'offset_mark must not contain control chars')
          .optional()
          .default('*')
      }),
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 300 },
          page_size: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
          offset_mark: { type: 'string', default: '*' }
        },
        required: ['query']
      },
      buildRequest(params) {
        return {
          url: 'https://api.govinfo.gov/search',
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify({
            query: `collection:USCOURTS (${params.query})`,
            pageSize: params.page_size,
            offsetMark: params.offset_mark
          })
        };
      },
      prepareFetch: attachDataGovHeader,
      parseResponse(_res, bodyText, params) {
        return parseGovInfoSearch(bodyText, 'govinfo-courts', params?.page_size ?? 10);
      }
    });

    // 5. govinfo-laws
    registry.register({
      slug: 'govinfo-laws',
      name: 'GovInfo U.S. Statutes, Code & CFR',
      provider: 'U.S. Government Publishing Office (GovInfo)',
      description: 'Search U.S. Code (USCODE), Code of Federal Regulations (CFR), Public Laws (PLAW), and Statutes at Large.',
      capability: 'fact-verification',
      upstreamBaseUrl: 'https://api.govinfo.gov',
      httpMethod: 'POST',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { bucketKey: 'api.govinfo.gov', requestsPerSecond: 2, burst: 3, minIntervalMs: 500 },
      cacheTtlMs: HOUR_MS,
      paramsSchema: z.object({
        query: safeQueryString(300, 'query'),
        collection: z.enum(['USCODE', 'CFR', 'PLAW', 'STATUTE']).optional(),
        page_size: optionalIntWithDefault(1, 50, 10),
        offset_mark: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .refine((s) => !CONTROL_CHAR_RE.test(s), 'offset_mark must not contain control chars')
          .optional()
          .default('*')
      }),
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 300 },
          collection: { type: 'string', enum: ['USCODE', 'CFR', 'PLAW', 'STATUTE'] },
          page_size: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
          offset_mark: { type: 'string', default: '*' }
        },
        required: ['query']
      },
      buildRequest(params) {
        const scope = params.collection
          ? `collection:${params.collection}`
          : 'collection:(USCODE OR CFR OR PLAW OR STATUTE)';
        return {
          url: 'https://api.govinfo.gov/search',
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify({
            query: `${scope} (${params.query})`,
            pageSize: params.page_size,
            offsetMark: params.offset_mark
          })
        };
      },
      prepareFetch: attachDataGovHeader,
      parseResponse(_res, bodyText, params) {
        return {
          collection: params?.collection ?? 'ALL',
          ...parseGovInfoSearch(bodyText, 'govinfo-laws', params?.page_size ?? 10)
        };
      }
    });

    // 6. congress-bills
    registry.register({
      slug: 'congress-bills',
      name: 'Congress.gov Legislation & Bills',
      provider: 'Library of Congress (Congress.gov)',
      description: 'Browse or look up U.S. Congressional bills and legislative status via Congress.gov API v3.',
      capability: 'fact-verification',
      upstreamBaseUrl: 'https://api.congress.gov',
      httpMethod: 'GET',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { bucketKey: 'api.congress.gov', requestsPerSecond: 2, burst: 4, minIntervalMs: 500 },
      cacheTtlMs: 30 * MIN_MS,
      acceptedStatuses: [404],
      paramsSchema: z
        .object({
          congress: z.preprocess(
            (v) => (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v),
            z.number().int().min(93).max(130).optional()
          ),
          bill_type: z
            .enum(['hr', 's', 'hjres', 'sjres', 'hconres', 'sconres', 'hres', 'sres'])
            .optional(),
          bill_number: z.preprocess(
            (v) => (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v),
            z.number().int().min(1).max(999_999).optional()
          ),
          limit: optionalIntWithDefault(1, 50, 20),
          offset: optionalIntWithDefault(0, 10_000, 0)
        })
        .superRefine((val, ctx) => {
          if (val.bill_type && val.congress === undefined) {
            ctx.addIssue({ code: 'custom', path: ['congress'], message: 'congress is required when bill_type is set' });
          }
          if (val.bill_number !== undefined && (val.congress === undefined || !val.bill_type)) {
            ctx.addIssue({
              code: 'custom',
              path: ['bill_number'],
              message: 'congress and bill_type are required when bill_number is set'
            });
          }
        }),
      inputSchema: {
        type: 'object',
        properties: {
          congress: { type: 'integer', minimum: 93, maximum: 130 },
          bill_type: { type: 'string', enum: ['hr', 's', 'hjres', 'sjres', 'hconres', 'sconres', 'hres', 'sres'] },
          bill_number: { type: 'integer', minimum: 1, maximum: 999999 },
          limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
          offset: { type: 'integer', minimum: 0, maximum: 10000, default: 0 }
        }
      },
      buildRequest(params) {
        let path = '/v3/bill';
        if (params.congress !== undefined) {
          path += `/${params.congress}`;
          if (params.bill_type) {
            path += `/${params.bill_type}`;
            if (params.bill_number !== undefined) {
              path += `/${params.bill_number}`;
            }
          }
        }
        const url = new URL(path, 'https://api.congress.gov');
        url.searchParams.set('format', 'json');
        if (params.bill_number === undefined) {
          url.searchParams.set('limit', String(params.limit));
          url.searchParams.set('offset', String(params.offset));
        }
        return {
          url: url.toString(),
          headers: { ...JSON_ACCEPT_HEADERS }
        };
      },
      prepareFetch: attachDataGovHeader,
      parseResponse(res, bodyText, params) {
        if (res.status === 404) {
          return { found: false, count: 0, bills: [] };
        }
        const data = parseJsonObject(bodyText, 'congress-bills');
        if (isPlainObject(data.bill)) {
          const b = data.bill;
          return {
            found: true,
            count: 1,
            bill: {
              congress: asOptionalNumber(b.congress),
              type: asNullableString(b.type),
              number: asNullableString(b.number),
              title: asNullableString(b.title),
              introduced_date: asNullableString(b.introducedDate),
              origin_chamber: asNullableString(b.originChamber),
              update_date: asNullableString(b.updateDate),
              latest_action: isPlainObject(b.latestAction)
                ? {
                    action_date: asNullableString(b.latestAction.actionDate),
                    text: asNullableString(b.latestAction.text)
                  }
                : null
            }
          };
        }
        const rawBills = Array.isArray(data.bills) ? data.bills.filter(isPlainObject) : [];
        const bills = rawBills.slice(0, params?.limit ?? 20).map((b) => ({
          congress: asOptionalNumber(b.congress),
          type: asNullableString(b.type),
          number: asNullableString(b.number),
          title: asNullableString(b.title),
          origin_chamber: asNullableString(b.originChamber),
          update_date: asNullableString(b.updateDate),
          latest_action: isPlainObject(b.latestAction)
            ? {
                action_date: asNullableString(b.latestAction.actionDate),
                text: asNullableString(b.latestAction.text)
              }
            : null,
          url: asNullableString(b.url)
        }));
        return {
          found: bills.length > 0,
          count: bills.length,
          bills
        };
      }
    });

    // 7. regulations-dockets (read-only GET, <= 0.25 req/s)
    registry.register({
      slug: 'regulations-dockets',
      name: 'Regulations.gov Dockets & Documents',
      provider: 'Regulations.gov',
      description: 'Read-only search of federal regulatory dockets and rulemaking documents on Regulations.gov v4.',
      capability: 'fact-verification',
      upstreamBaseUrl: 'https://api.regulations.gov',
      httpMethod: 'GET',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: {
        bucketKey: 'api.regulations.gov',
        requestsPerSecond: 0.25,
        burst: 1,
        minIntervalMs: 4_000,
        maxWaitMs: 8_000
      },
      cacheTtlMs: 30 * MIN_MS,
      paramsSchema: z
        .object({
          resource: z.enum(['dockets', 'documents']).optional().default('dockets'),
          search_term: safeQueryString(200, 'search_term').optional(),
          agency_id: z
            .string()
            .trim()
            .toUpperCase()
            .regex(REG_AGENCY_RE, 'agency_id must be 1-20 alphanumeric/dash/underscore chars')
            .optional(),
          docket_id: z
            .string()
            .trim()
            .regex(REG_DOCKET_RE, 'docket_id must be 1-64 safe chars')
            .refine((s) => !s.includes('..'), 'docket_id must not contain ".."')
            .optional(),
          page_size: optionalIntWithDefault(5, 25, 10),
          page_number: optionalIntWithDefault(1, 20, 1)
        })
        .superRefine((val, ctx) => {
          if (!val.search_term && !val.agency_id && !val.docket_id) {
            ctx.addIssue({
              code: 'custom',
              message: 'Provide at least one of search_term, agency_id, or docket_id'
            });
          }
        }),
      inputSchema: {
        type: 'object',
        properties: {
          resource: { type: 'string', enum: ['dockets', 'documents'], default: 'dockets' },
          search_term: { type: 'string', minLength: 1, maxLength: 200 },
          agency_id: { type: 'string', description: 'Federal agency acronym (e.g. EPA, SEC, FDA)' },
          docket_id: { type: 'string', description: 'Docket identifier (e.g. EPA-HQ-OAR-2023-0001)' },
          page_size: { type: 'integer', minimum: 5, maximum: 25, default: 10 },
          page_number: { type: 'integer', minimum: 1, maximum: 20, default: 1 }
        }
      },
      buildRequest(params) {
        const url = new URL(`/v4/${params.resource}`, 'https://api.regulations.gov');
        if (params.search_term) url.searchParams.set('filter[searchTerm]', params.search_term);
        if (params.agency_id) url.searchParams.set('filter[agencyId]', params.agency_id);
        if (params.docket_id) url.searchParams.set('filter[docketId]', params.docket_id);
        url.searchParams.set('page[size]', String(params.page_size));
        url.searchParams.set('page[number]', String(params.page_number));
        return {
          url: url.toString(),
          headers: { ...JSON_ACCEPT_HEADERS }
        };
      },
      prepareFetch: attachDataGovHeader,
      parseResponse(_res, bodyText, params) {
        const data = parseJsonObject(bodyText, 'regulations-dockets');
        const rawItems = Array.isArray(data.data) ? data.data.filter(isPlainObject) : [];
        const meta = isPlainObject(data.meta) ? data.meta : {};
        const items = rawItems.slice(0, params?.page_size ?? 10).map((item) => {
          const attrs = isPlainObject(item.attributes) ? item.attributes : {};
          return {
            id: asNullableString(item.id),
            type: asNullableString(item.type),
            title: asNullableString(attrs.title),
            agency_id: asNullableString(attrs.agencyId),
            docket_id: asNullableString(attrs.docketId),
            document_type: asNullableString(attrs.documentType) ?? asNullableString(attrs.docketType),
            posted_date: asNullableString(attrs.postedDate),
            last_modified_date: asNullableString(attrs.lastModifiedDate)
          };
        });
        return {
          resource: params?.resource ?? 'dockets',
          total: asOptionalNumber(meta.totalElements) ?? items.length,
          count: items.length,
          items
        };
      }
    });
  }
}

export { VendorError };
