import { z } from 'zod';
import { DEFAULT_USER_AGENT } from '../safe-fetch.js';
import type { BuiltUpstreamRequest, VendorRegistry } from '../registry.js';
import type { ZeroCogsApiKeys } from './index.js';

// Wave 3B Module 2: Procurement, SEC XML & Macroeconomic wrappers (15 total: 9 keyless + 6 keyed).
// All optional keys flow exclusively through typed opts.

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

const CONTROL_CHAR_RE = /[\r\n\u0000-\u001f\u007f]/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SEC_CIK_RE = /^\d{1,10}$/;
const ALL_ZEROS_RE = /^0+$/;
const SEC_ACCESSION_RE = /^(?:\d{10}-\d{2}-\d{6}|\d{18})$/;
const SEC_XML_DOC_RE = /^[A-Za-z0-9._-]{1,128}\.xml$/;
const WB_COUNTRY_RE = /^[A-Za-z0-9;]{2,64}$/;
const WB_INDICATOR_RE = /^[A-Za-z0-9._-]{2,64}$/;
const WB_DATE_RE = /^\d{4}(?::\d{4})?$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const BOE_SERIES_RE = /^[A-Za-z0-9]{4,16}$/;
const IMF_INDICATOR_RE = /^[A-Za-z0-9_.-]{2,32}$/;
const IMF_COUNTRY_RE = /^[A-Z0-9]{2,12}$/;
const SAM_UEI_RE = /^[A-Za-z0-9]{12}$/;
const SAM_CAGE_RE = /^[A-Za-z0-9]{5}$/;
const UK_COMPANY_NUM_RE = /^[A-Za-z0-9]{2,12}$/;
const BLS_SERIES_RE = /^[A-Za-z0-9_-]{3,32}$/;
const WTO_INDICATOR_RE = /^[A-Za-z0-9_-]{2,32}$/;
const EIA_ROUTE_RE = /^[a-z0-9-]+(?:\/[a-z0-9-]+){0,4}$/;
const EIA_COL_RE = /^[A-Za-z0-9_-]{1,32}$/;
const EIA_DATE_RE = /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/;

const JSON_ACCEPT_HEADERS = Object.freeze({ Accept: 'application/json' });
const JSON_POST_HEADERS = Object.freeze({
  'Content-Type': 'application/json',
  Accept: 'application/json'
});

const SEC_RATE_LIMIT = Object.freeze({
  bucketKey: 'sec.gov',
  requestsPerSecond: 8,
  burst: 4,
  minIntervalMs: 125
});

const USASPENDING_AWARD_TYPES = [
  'A', 'B', 'C', 'D',
  '02', '03', '04', '05', '06', '07', '08', '09', '10', '11',
  'IDV_A', 'IDV_B', 'IDV_B_A', 'IDV_B_B', 'IDV_B_C', 'IDV_C', 'IDV_D', 'IDV_E'
] as const;

const USASPENDING_FIELDS = Object.freeze([
  'Award ID',
  'Recipient Name',
  'Start Date',
  'End Date',
  'Award Amount',
  'Awarding Agency',
  'Awarding Sub Agency',
  'Description',
  'Award Type'
]);

const EU_TED_FIELDS = Object.freeze([
  'publication-number',
  'notice-title',
  'buyer-name',
  'publication-date',
  'deadline-receipt-tender-date-lot',
  'total-value',
  'total-value-cur',
  'place-of-performance-country-lot'
]);

const TREASURY_DATASET_PATHS: Record<string, string> = Object.freeze({
  debt_to_penny: '/services/api/fiscal_service/v2/accounting/od/debt_to_penny',
  avg_interest_rates: '/services/api/fiscal_service/v2/accounting/od/avg_interest_rates',
  rates_of_exchange: '/services/api/fiscal_service/v1/accounting/od/rates_of_exchange',
  mts_summary: '/services/api/fiscal_service/v1/accounting/mts/mts_table_1',
  treasury_auctions: '/services/api/fiscal_service/v1/accounting/od/auctions_query'
});

const BOE_CURRENCY_SERIES: Record<string, string> = Object.freeze({
  USD: 'XUDLUSS',
  EUR: 'XUDLERS',
  JPY: 'XUDLJYS',
  CHF: 'XUDLCHS',
  CAD: 'XUDLCDS',
  AUD: 'XUDLADS'
});

const MONTHS_BOE = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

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

function parseStrictIsoDateMs(raw: string): number | null {
  if (!ISO_DATE_RE.test(raw)) return null;
  const [y, m, d] = raw.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const ms = Date.UTC(y, m - 1, d);
  const dt = new Date(ms);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return ms;
}

function optionalIsoDateSchema(fieldName: string) {
  return z.preprocess(
    (v) => (typeof v === 'string' ? v.trim() : v),
    z
      .string()
      .refine((s) => parseStrictIsoDateMs(s) !== null, `${fieldName} must be a valid YYYY-MM-DD date`)
      .optional()
  );
}

function safeStringSchema(minLen: number, maxLen: number, fieldName: string) {
  return z
    .string()
    .refine((s) => !CONTROL_CHAR_RE.test(s), `${fieldName} must not contain control characters`)
    .transform((s) => s.trim())
    .pipe(z.string().min(minLen).max(maxLen));
}

function optionalIntWithDefault(min: number, max: number, defaultVal: number) {
  return z.preprocess((val) => {
    if (val === undefined) return defaultVal;
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) return Number(val.trim());
    return val;
  }, z.number().int().min(min).max(max));
}

function isoToMmDdYyyy(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${m}/${d}/${y}`;
}

function isoToBoeDate(iso: string): string {
  const [y, m, d] = iso.split('-');
  const mon = MONTHS_BOE[Number(m) - 1] ?? 'Jan';
  return `${d}/${mon}/${y}`;
}

// =========================================================================
// Strictly Linear O(n) Non-Backtracking XML Helpers (SEC Form 4 / 13F / Form D)
// =========================================================================

function decodeXmlEntities(raw: string): string {
  let idx = raw.indexOf('&');
  if (idx === -1) return raw;
  let out = '';
  let pos = 0;
  while (idx !== -1) {
    out += raw.slice(pos, idx);
    const semi = raw.indexOf(';', idx + 1);
    if (semi === -1 || semi - idx > 12) {
      out += '&';
      pos = idx + 1;
      idx = raw.indexOf('&', pos);
      continue;
    }
    const ent = raw.slice(idx + 1, semi);
    let rep: string | null = null;
    if (ent === 'amp') rep = '&';
    else if (ent === 'lt') rep = '<';
    else if (ent === 'gt') rep = '>';
    else if (ent === 'quot') rep = '"';
    else if (ent === 'apos') rep = "'";
    else if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const hex = ent.slice(2);
      if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
        const cp = parseInt(hex, 16);
        if (cp >= 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) rep = String.fromCodePoint(cp);
      }
    } else if (ent.startsWith('#')) {
      const dec = ent.slice(1);
      if (/^\d{1,7}$/.test(dec)) {
        const cp = parseInt(dec, 10);
        if (cp >= 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) rep = String.fromCodePoint(cp);
      }
    }
    if (rep !== null) {
      out += rep;
      pos = semi + 1;
    } else {
      out += '&';
      pos = idx + 1;
    }
    idx = raw.indexOf('&', pos);
  }
  out += raw.slice(pos);
  return out;
}

function isTagBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isPrefixChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    ch === '_' ||
    ch === '-' ||
    ch === '.'
  );
}

/**
 * Finds the next opening tag matching localName (optionally namespace-prefixed like <ns1:infoTable>)
 * in strict O(n) forward scan without regexes.
 */
function findLocalOpenTag(
  xml: string,
  localName: string,
  fromIndex: number
): { start: number; bodyStart: number; fullName: string; selfClosing: boolean } | null {
  let pos = fromIndex;
  const len = xml.length;
  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt === -1) return null;
    const gt = xml.indexOf('>', lt + 1);
    if (gt === -1) return null;
    const first = xml[lt + 1];
    if (first === '/' || first === '!' || first === '?') {
      pos = gt + 1;
      continue;
    }
    let nameEnd = lt + 1;
    while (nameEnd < gt && !isTagBoundary(xml[nameEnd])) {
      nameEnd += 1;
    }
    const fullName = xml.slice(lt + 1, nameEnd);
    let matched = fullName === localName;
    if (!matched) {
      const colonIdx = fullName.indexOf(':');
      if (colonIdx > 0 && fullName.slice(colonIdx + 1) === localName) {
        let validPrefix = true;
        for (let k = 0; k < colonIdx; k++) {
          if (!isPrefixChar(fullName[k])) {
            validPrefix = false;
            break;
          }
        }
        matched = validPrefix;
      }
    }
    if (matched) {
      const header = xml.slice(nameEnd, gt).trimEnd();
      return {
        start: lt,
        bodyStart: gt + 1,
        fullName,
        selfClosing: header.endsWith('/')
      };
    }
    pos = gt + 1;
  }
  return null;
}

function extractXmlBlocks(xml: string, localName: string, maxBlocks = 1000): string[] {
  const out: string[] = [];
  let pos = 0;
  while (pos < xml.length && out.length < maxBlocks) {
    const open = findLocalOpenTag(xml, localName, pos);
    if (!open) break;
    if (open.selfClosing) {
      out.push('');
      pos = open.bodyStart;
      continue;
    }
    const closeTag = `</${open.fullName}>`;
    const closeIdx = xml.indexOf(closeTag, open.bodyStart);
    if (closeIdx === -1) break;
    out.push(xml.slice(open.bodyStart, closeIdx));
    pos = closeIdx + closeTag.length;
  }
  return out;
}

function extractXmlFirstText(xml: string, localName: string): string | null {
  const open = findLocalOpenTag(xml, localName, 0);
  if (!open || open.selfClosing) return null;
  const closeTag = `</${open.fullName}>`;
  const closeIdx = xml.indexOf(closeTag, open.bodyStart);
  if (closeIdx === -1) return null;
  const inner = xml.slice(open.bodyStart, closeIdx);
  // If nested <value>...</value> wrapper (standard SEC Form 4), unwrap inner value cleanly
  const valOpen = findLocalOpenTag(inner, 'value', 0);
  if (valOpen && !valOpen.selfClosing) {
    const valClose = inner.indexOf(`</${valOpen.fullName}>`, valOpen.bodyStart);
    if (valClose !== -1) {
      const vText = decodeXmlEntities(inner.slice(valOpen.bodyStart, valClose)).replace(/\s+/g, ' ').trim();
      return vText.length > 0 ? vText : null;
    }
  }
  const text = decodeXmlEntities(inner).replace(/\s+/g, ' ').trim();
  return text.length > 0 ? text : null;
}

function parseXmlBool(raw: string | null): boolean | null {
  if (raw === null) return null;
  const lower = raw.toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'y') return true;
  if (lower === '0' || lower === 'false' || lower === 'n') return false;
  return null;
}

const secDocumentParamsSchema = z.object({
  cik: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim() : v),
    z
      .string()
      .regex(SEC_CIK_RE, 'cik must be 1-10 digits')
      .refine((v) => !ALL_ZEROS_RE.test(v), 'cik must not be all zeros')
      .transform((v) => v.padStart(10, '0'))
  ),
  accession_number: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim() : v),
    z.string().regex(SEC_ACCESSION_RE, 'accession_number must be 0000000000-00-000000 or 18 digits')
  ),
  document: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim() : v),
    z
      .string()
      .regex(SEC_XML_DOC_RE, 'document must be a safe .xml filename')
      .refine((s) => !s.includes('..'), 'document must not contain path traversal')
  )
});

function buildSecArchiveXmlUrl(params: { cik: string; accession_number: string; document: string }): string {
  const cikInt = String(Number(params.cik));
  const accNoDashes = params.accession_number.replace(/-/g, '');
  return `https://www.sec.gov/Archives/edgar/data/${cikInt}/${accNoDashes}/${params.document}`;
}

export function registerProcurementMacroWrappers(
  registry: VendorRegistry,
  opts?: ZeroCogsApiKeys
): void {
  const samGovKey = trimKey(opts?.samGovApiKey);
  const ukKey = trimKey(opts?.ukCompaniesHouseKey);
  const blsKey = trimKey(opts?.blsApiKey);
  const wtoKey = trimKey(opts?.wtoApiKey);
  const eiaKey = trimKey(opts?.eiaApiKey);

  // =========================================================================
  // Keyless Wrappers (9)
  // =========================================================================

  // 1. usaspending-awards
  registry.register({
    slug: 'usaspending-awards',
    name: 'USAspending Federal Awards Search',
    provider: 'USAspending.gov',
    description: 'Search U.S. federal contracts, grants, loans, and awards via USAspending API v2.',
    capability: 'data-api',
    upstreamBaseUrl: 'https://api.usaspending.gov',
    httpMethod: 'POST',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'api.usaspending.gov', requestsPerSecond: 2, burst: 3, minIntervalMs: 500 },
    cacheTtlMs: 30 * MIN_MS,
    maxRedirects: 0,
    paramsSchema: z
      .object({
        keywords: z
          .union([safeStringSchema(1, 120, 'keywords'), z.array(safeStringSchema(1, 120, 'keywords')).min(1).max(10)])
          .transform((v) => (Array.isArray(v) ? v : [v]))
          .optional(),
        recipient_search_text: safeStringSchema(1, 150, 'recipient_search_text').optional(),
        award_type_codes: z.array(z.enum(USASPENDING_AWARD_TYPES)).min(1).max(10).optional().default(['A', 'B', 'C', 'D']),
        start_date: optionalIsoDateSchema('start_date'),
        end_date: optionalIsoDateSchema('end_date'),
        limit: optionalIntWithDefault(1, 25, 10),
        page: optionalIntWithDefault(1, 100, 1)
      })
      .superRefine((val, ctx) => {
        if (!val.keywords && !val.recipient_search_text && !val.start_date) {
          ctx.addIssue({
            code: 'custom',
            message: 'Provide at least one of keywords, recipient_search_text, or start_date'
          });
        }
        if (val.start_date && val.end_date && val.start_date > val.end_date) {
          ctx.addIssue({ code: 'custom', path: ['end_date'], message: 'end_date must be >= start_date' });
        }
      }),
    inputSchema: {
      type: 'object',
      properties: {
        keywords: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10 }] },
        recipient_search_text: { type: 'string', minLength: 1, maxLength: 150 },
        award_type_codes: { type: 'array', items: { type: 'string', enum: [...USASPENDING_AWARD_TYPES] } },
        start_date: { type: 'string', format: 'date' },
        end_date: { type: 'string', format: 'date' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 },
        page: { type: 'integer', minimum: 1, maximum: 100, default: 1 }
      }
    },
    buildRequest(params) {
      const filters: Record<string, unknown> = {
        award_type_codes: params.award_type_codes
      };
      if (params.keywords) filters.keywords = params.keywords;
      if (params.recipient_search_text) filters.recipient_search_text = [params.recipient_search_text];
      if (params.start_date || params.end_date) {
        filters.time_period = [
          {
            start_date: params.start_date ?? '2020-01-01',
            end_date: params.end_date ?? '2030-12-31'
          }
        ];
      }
      return {
        url: 'https://api.usaspending.gov/api/v2/search/spending_by_award/',
        method: 'POST',
        headers: { ...JSON_POST_HEADERS },
        body: JSON.stringify({
          fields: [...USASPENDING_FIELDS],
          filters,
          limit: params.limit,
          page: params.page
        })
      };
    },
    parseResponse(_res, bodyText, params) {
      const data = parseJsonObject(bodyText, 'usaspending-awards');
      const rawResults = Array.isArray(data.results) ? data.results.filter(isPlainObject) : [];
      const results = rawResults.slice(0, params?.limit ?? 25).map((r) => ({
        award_id: asNullableString(r['Award ID']),
        recipient_name: asNullableString(r['Recipient Name']),
        start_date: asNullableString(r['Start Date']),
        end_date: asNullableString(r['End Date']),
        award_amount: asOptionalNumber(r['Award Amount']),
        awarding_agency: asNullableString(r['Awarding Agency']),
        awarding_sub_agency: asNullableString(r['Awarding Sub Agency']),
        description: asNullableString(r['Description']),
        award_type: asNullableString(r['Award Type'])
      }));
      return {
        count: results.length,
        page_metadata: isPlainObject(data.page_metadata) ? data.page_metadata : null,
        results
      };
    }
  });

  // 2. eu-ted-tenders
  registry.register({
    slug: 'eu-ted-tenders',
    name: 'EU TED Public Procurement Notices',
    provider: 'EU Tenders Electronic Daily (TED)',
    description: 'Search European Union public procurement notices and tenders via TED API v3.',
    capability: 'data-api',
    upstreamBaseUrl: 'https://api.ted.europa.eu',
    httpMethod: 'POST',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'api.ted.europa.eu', requestsPerSecond: 2, burst: 3, minIntervalMs: 500 },
    cacheTtlMs: 30 * MIN_MS,
    maxRedirects: 0,
    paramsSchema: z.object({
      query: safeStringSchema(1, 300, 'query'),
      limit: optionalIntWithDefault(1, 25, 10),
      page: optionalIntWithDefault(1, 100, 1)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 300, description: 'TED search query' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 },
        page: { type: 'integer', minimum: 1, maximum: 100, default: 1 }
      },
      required: ['query']
    },
    buildRequest(params) {
      return {
        url: 'https://api.ted.europa.eu/v3/notices/search',
        method: 'POST',
        headers: { ...JSON_POST_HEADERS },
        body: JSON.stringify({
          query: params.query,
          fields: [...EU_TED_FIELDS],
          limit: params.limit,
          page: params.page
        })
      };
    },
    parseResponse(_res, bodyText, params) {
      const data = parseJsonObject(bodyText, 'eu-ted-tenders');
      const rawNotices = Array.isArray(data.notices) ? data.notices.filter(isPlainObject) : [];
      const notices = rawNotices.slice(0, params?.limit ?? 25).map((n) => ({
        publication_number: asNullableString(n['publication-number']),
        title: n['notice-title'] ?? null,
        buyer_name: n['buyer-name'] ?? null,
        publication_date: asNullableString(n['publication-date']),
        deadline: n['deadline-receipt-tender-date-lot'] ?? null,
        total_value: n['total-value'] ?? null,
        currency: n['total-value-cur'] ?? null,
        country: n['place-of-performance-country-lot'] ?? null
      }));
      return {
        total: asOptionalNumber(data.totalNoticeCount) ?? notices.length,
        returned: notices.length,
        notices
      };
    }
  });

  // 3. sec-form4
  registry.register({
    slug: 'sec-form4',
    name: 'SEC Form 4 Insider Transactions XML',
    provider: 'SEC EDGAR',
    description: 'Fetch and parse an SEC EDGAR Form 4 insider ownership XML filing by CIK, accession number, and document.',
    capability: 'financial-filings',
    upstreamBaseUrl: 'https://www.sec.gov',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: SEC_RATE_LIMIT,
    cacheTtlMs: HOUR_MS,
    maxBytes: 2 * 1024 * 1024,
    maxRedirects: 0,
    paramsSchema: secDocumentParamsSchema,
    inputSchema: {
      type: 'object',
      properties: {
        cik: { type: 'string', description: 'Issuer SEC CIK (1-10 numeric digits, non-zero)' },
        accession_number: { type: 'string', description: 'SEC accession number (0000000000-00-000000 or 18 digits)' },
        document: { type: 'string', description: 'Form 4 XML filename (must end with .xml)' }
      },
      required: ['cik', 'accession_number', 'document']
    },
    buildRequest(params) {
      return {
        url: buildSecArchiveXmlUrl(params),
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Accept: 'application/xml, text/xml'
        }
      };
    },
    parseResponse(_res, bodyText, params) {
      if (!bodyText.includes('<ownershipDocument')) {
        throw new Error('SEC Form 4 response is not an ownershipDocument XML');
      }
      const issuerBlock = extractXmlBlocks(bodyText, 'issuer', 1)[0] ?? '';
      const ownerBlocks = extractXmlBlocks(bodyText, 'reportingOwner', 20);
      const nonDerivBlocks = extractXmlBlocks(bodyText, 'nonDerivativeTransaction', 200);
      const derivBlocks = extractXmlBlocks(bodyText, 'derivativeTransaction', 200);

      const reportingOwners = ownerBlocks.map((b) => ({
        cik: extractXmlFirstText(b, 'rptOwnerCik'),
        name: extractXmlFirstText(b, 'rptOwnerName'),
        is_director: parseXmlBool(extractXmlFirstText(b, 'isDirector')),
        is_officer: parseXmlBool(extractXmlFirstText(b, 'isOfficer')),
        officer_title: extractXmlFirstText(b, 'officerTitle'),
        is_ten_percent_owner: parseXmlBool(extractXmlFirstText(b, 'isTenPercentOwner'))
      }));

      const parseTx = (b: string) => ({
        security_title: extractXmlFirstText(b, 'securityTitle'),
        transaction_date: extractXmlFirstText(b, 'transactionDate'),
        transaction_code: extractXmlFirstText(b, 'transactionCode'),
        shares: asOptionalNumber(extractXmlFirstText(b, 'transactionShares')),
        price_per_share: asOptionalNumber(extractXmlFirstText(b, 'transactionPricePerShare')),
        acquired_disposed: extractXmlFirstText(b, 'transactionAcquiredDisposedCode'),
        shares_owned_following: asOptionalNumber(extractXmlFirstText(b, 'sharesOwnedFollowingTransaction'))
      });

      return {
        cik: params?.cik ?? null,
        accession_number: params?.accession_number ?? null,
        document: params?.document ?? null,
        issuer: {
          cik: extractXmlFirstText(issuerBlock, 'issuerCik'),
          name: extractXmlFirstText(issuerBlock, 'issuerName'),
          trading_symbol: extractXmlFirstText(issuerBlock, 'issuerTradingSymbol')
        },
        reporting_owners: reportingOwners,
        non_derivative_transactions: nonDerivBlocks.map(parseTx),
        derivative_transactions: derivBlocks.map(parseTx)
      };
    }
  });

  // 4. sec-13f
  registry.register({
    slug: 'sec-13f',
    name: 'SEC Form 13F Institutional Holdings XML',
    provider: 'SEC EDGAR',
    description: 'Fetch and parse an SEC EDGAR Form 13F information table XML filing by CIK, accession number, and document.',
    capability: 'financial-filings',
    upstreamBaseUrl: 'https://www.sec.gov',
    httpMethod: 'GET',
    priceUsd: 0.02,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: SEC_RATE_LIMIT,
    cacheTtlMs: HOUR_MS,
    maxBytes: 8 * 1024 * 1024,
    maxRedirects: 0,
    paramsSchema: secDocumentParamsSchema.extend({
      limit: optionalIntWithDefault(1, 500, 100)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        cik: { type: 'string', description: 'Manager SEC CIK (1-10 numeric digits, non-zero)' },
        accession_number: { type: 'string', description: 'SEC accession number (0000000000-00-000000 or 18 digits)' },
        document: { type: 'string', description: '13F Information Table XML filename (.xml)' },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 }
      },
      required: ['cik', 'accession_number', 'document']
    },
    buildRequest(params) {
      return {
        url: buildSecArchiveXmlUrl(params),
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Accept: 'application/xml, text/xml'
        }
      };
    },
    parseResponse(_res, bodyText, params) {
      const blocks = extractXmlBlocks(bodyText, 'infoTable', 5_000);
      if (blocks.length === 0 && !bodyText.includes('informationTable')) {
        throw new Error('SEC 13F response is not a valid informationTable XML');
      }
      const limit = params?.limit ?? 100;
      let totalValue = 0;
      const holdings = [];
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        const value = asOptionalNumber(extractXmlFirstText(b, 'value'));
        if (value !== null) totalValue += value;
        if (holdings.length < limit) {
          holdings.push({
            name_of_issuer: extractXmlFirstText(b, 'nameOfIssuer'),
            title_of_class: extractXmlFirstText(b, 'titleOfClass'),
            cusip: extractXmlFirstText(b, 'cusip'),
            value,
            shares_or_principal: asOptionalNumber(extractXmlFirstText(b, 'sshPrnamt')),
            sh_or_prn: extractXmlFirstText(b, 'sshPrnamtType'),
            put_call: extractXmlFirstText(b, 'putCall'),
            investment_discretion: extractXmlFirstText(b, 'investmentDiscretion'),
            voting_sole: asOptionalNumber(extractXmlFirstText(b, 'Sole')),
            voting_shared: asOptionalNumber(extractXmlFirstText(b, 'Shared')),
            voting_none: asOptionalNumber(extractXmlFirstText(b, 'None'))
          });
        }
      }
      return {
        cik: params?.cik ?? null,
        accession_number: params?.accession_number ?? null,
        document: params?.document ?? null,
        total_holdings: blocks.length,
        returned: holdings.length,
        total_value: totalValue,
        holdings
      };
    }
  });

  // 5. sec-form-d
  registry.register({
    slug: 'sec-form-d',
    name: 'SEC Form D Private Placement XML',
    provider: 'SEC EDGAR',
    description: 'Fetch and parse an SEC EDGAR Form D private offering XML filing by CIK, accession number, and document.',
    capability: 'financial-filings',
    upstreamBaseUrl: 'https://www.sec.gov',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: SEC_RATE_LIMIT,
    cacheTtlMs: HOUR_MS,
    maxBytes: 2 * 1024 * 1024,
    maxRedirects: 0,
    paramsSchema: secDocumentParamsSchema,
    inputSchema: {
      type: 'object',
      properties: {
        cik: { type: 'string', description: 'Issuer SEC CIK (1-10 numeric digits, non-zero)' },
        accession_number: { type: 'string', description: 'SEC accession number (0000000000-00-000000 or 18 digits)' },
        document: { type: 'string', description: 'Form D XML filename (e.g. primary_doc.xml)' }
      },
      required: ['cik', 'accession_number', 'document']
    },
    buildRequest(params) {
      return {
        url: buildSecArchiveXmlUrl(params),
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Accept: 'application/xml, text/xml'
        }
      };
    },
    parseResponse(_res, bodyText, params) {
      if (!bodyText.includes('<edgarSubmission')) {
        throw new Error('SEC Form D response is not an edgarSubmission XML');
      }
      const issuerBlock = extractXmlBlocks(bodyText, 'primaryIssuer', 1)[0] ?? '';
      const offeringBlock = extractXmlBlocks(bodyText, 'offeringData', 1)[0] ?? '';
      const exemptionsBlock = extractXmlBlocks(offeringBlock, 'federalExemptionsExclusions', 1)[0] ?? '';
      const exemptionItems = extractXmlBlocks(exemptionsBlock, 'item', 20)
        .map((s) => decodeXmlEntities(s).trim())
        .filter(Boolean);

      return {
        cik: params?.cik ?? null,
        accession_number: params?.accession_number ?? null,
        document: params?.document ?? null,
        submission_type: extractXmlFirstText(bodyText, 'submissionType'),
        primary_issuer: {
          cik: extractXmlFirstText(issuerBlock, 'cik'),
          entity_name: extractXmlFirstText(issuerBlock, 'entityName'),
          entity_type: extractXmlFirstText(issuerBlock, 'entityType'),
          jurisdiction_of_inc: extractXmlFirstText(issuerBlock, 'jurisdictionOfInc'),
          year_of_inc: extractXmlFirstText(issuerBlock, 'value')
        },
        offering_data: {
          industry_group_type: extractXmlFirstText(offeringBlock, 'industryGroupType'),
          federal_exemptions: exemptionItems,
          is_amendment: parseXmlBool(extractXmlFirstText(offeringBlock, 'isAmendment')),
          date_of_first_sale: extractXmlFirstText(offeringBlock, 'dateOfFirstSale'),
          total_offering_amount: asOptionalNumber(extractXmlFirstText(offeringBlock, 'totalOfferingAmount')),
          total_amount_sold: asOptionalNumber(extractXmlFirstText(offeringBlock, 'totalAmountSold')),
          total_remaining: asOptionalNumber(extractXmlFirstText(offeringBlock, 'totalRemaining')),
          minimum_investment_accepted: asOptionalNumber(extractXmlFirstText(offeringBlock, 'minimumInvestmentAccepted')),
          total_number_already_invested: asOptionalNumber(extractXmlFirstText(offeringBlock, 'totalNumberAlreadyInvested'))
        }
      };
    }
  });

  // 6. world-bank-indicators
  registry.register({
    slug: 'world-bank-indicators',
    name: 'World Bank Development Indicators',
    provider: 'World Bank Open Data',
    description: 'Fetch World Bank macroeconomic and development indicator time series (CC BY 4.0).',
    capability: 'data-api',
    upstreamBaseUrl: 'https://api.worldbank.org',
    httpMethod: 'GET',
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'api.worldbank.org', requestsPerSecond: 3, burst: 5, minIntervalMs: 350 },
    cacheTtlMs: 6 * HOUR_MS,
    maxRedirects: 0,
    paramsSchema: z.object({
      country: z
        .string()
        .trim()
        .regex(WB_COUNTRY_RE, 'country must be ISO code(s) separated by ";" (e.g. USA or US;GB)')
        .optional()
        .default('WLD'),
      indicator: z
        .string()
        .trim()
        .regex(WB_INDICATOR_RE, 'indicator must match ^[A-Za-z0-9._-]{2,64}$')
        .refine((s) => !s.includes('..'), 'indicator must not contain ".."'),
      date: z
        .string()
        .trim()
        .regex(WB_DATE_RE, 'date must be YYYY or YYYY:YYYY')
        .optional(),
      per_page: optionalIntWithDefault(1, 100, 50)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        country: { type: 'string', default: 'WLD', description: 'ISO-2/ISO-3 country code or semicolon list (e.g. USA)' },
        indicator: { type: 'string', description: 'World Bank indicator code (e.g. NY.GDP.MKTP.CD)' },
        date: { type: 'string', description: 'Year or range (e.g. 2020:2025)' },
        per_page: { type: 'integer', minimum: 1, maximum: 100, default: 50 }
      },
      required: ['indicator']
    },
    buildRequest(params) {
      const url = new URL(
        `/v2/country/${encodeURIComponent(params.country)}/indicator/${encodeURIComponent(params.indicator)}`,
        'https://api.worldbank.org'
      );
      url.searchParams.set('format', 'json');
      url.searchParams.set('per_page', String(params.per_page));
      if (params.date) url.searchParams.set('date', params.date);
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse(_res, bodyText, params) {
      const parsed: unknown = JSON.parse(bodyText);
      if (!Array.isArray(parsed) || parsed.length < 2) {
        throw new Error('World Bank API response must be a [metadata, observations] tuple');
      }
      const meta = isPlainObject(parsed[0]) ? parsed[0] : {};
      const rows = Array.isArray(parsed[1]) ? parsed[1].filter(isPlainObject) : [];
      const observations = rows.slice(0, params?.per_page ?? 50).map((r) => ({
        country_iso3: asNullableString(r.countryiso3code),
        country: isPlainObject(r.country) ? asNullableString(r.country.value) : null,
        date: asNullableString(r.date),
        value: asOptionalNumber(r.value),
        unit: asNullableString(r.unit)
      }));
      return {
        attribution: 'World Bank Open Data (CC BY 4.0)',
        indicator: params?.indicator ?? null,
        total: asOptionalNumber(meta.total) ?? observations.length,
        count: observations.length,
        observations
      };
    }
  });

  // 7. us-treasury-fiscal
  registry.register({
    slug: 'us-treasury-fiscal',
    name: 'U.S. Treasury Fiscal Data',
    provider: 'U.S. Treasury Fiscal Data',
    description: 'Fetch U.S. Treasury debt to the penny, average interest rates, exchange rates, MTS summary, or auctions.',
    capability: 'finance-pricing',
    upstreamBaseUrl: 'https://api.fiscaldata.treasury.gov',
    httpMethod: 'GET',
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'api.fiscaldata.treasury.gov', requestsPerSecond: 3, burst: 5, minIntervalMs: 350 },
    cacheTtlMs: HOUR_MS,
    maxRedirects: 0,
    paramsSchema: z
      .object({
        dataset: z.enum([
          'debt_to_penny',
          'avg_interest_rates',
          'rates_of_exchange',
          'mts_summary',
          'treasury_auctions'
        ]),
        start_date: optionalIsoDateSchema('start_date'),
        end_date: optionalIsoDateSchema('end_date'),
        page_size: optionalIntWithDefault(1, 100, 25)
      })
      .superRefine((val, ctx) => {
        if (val.start_date && val.end_date && val.start_date > val.end_date) {
          ctx.addIssue({ code: 'custom', path: ['end_date'], message: 'end_date must be >= start_date' });
        }
      }),
    inputSchema: {
      type: 'object',
      properties: {
        dataset: {
          type: 'string',
          enum: ['debt_to_penny', 'avg_interest_rates', 'rates_of_exchange', 'mts_summary', 'treasury_auctions']
        },
        start_date: { type: 'string', format: 'date' },
        end_date: { type: 'string', format: 'date' },
        page_size: { type: 'integer', minimum: 1, maximum: 100, default: 25 }
      },
      required: ['dataset']
    },
    buildRequest(params) {
      const path = TREASURY_DATASET_PATHS[params.dataset];
      const url = new URL(path, 'https://api.fiscaldata.treasury.gov');
      url.searchParams.set('sort', '-record_date');
      url.searchParams.set('page[size]', String(params.page_size));
      const filters: string[] = [];
      if (params.start_date) filters.push(`record_date:gte:${params.start_date}`);
      if (params.end_date) filters.push(`record_date:lte:${params.end_date}`);
      if (filters.length > 0) url.searchParams.set('filter', filters.join(','));
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse(_res, bodyText, params) {
      const data = parseJsonObject(bodyText, 'us-treasury-fiscal');
      const rows = Array.isArray(data.data) ? data.data.filter(isPlainObject) : [];
      const meta = isPlainObject(data.meta) ? data.meta : {};
      return {
        dataset: params?.dataset ?? null,
        total_count: asOptionalNumber(meta['total-count']) ?? rows.length,
        count: rows.length,
        records: rows.slice(0, params?.page_size ?? 25)
      };
    }
  });

  // 8. central-bank-fx (multi-origin: ECB SDMX-JSON + Bank of England CSV)
  registry.register({
    slug: 'central-bank-fx',
    name: 'Central Bank FX Reference Rates (ECB & BoE)',
    provider: 'ECB / Bank of England',
    description: 'Official daily foreign exchange reference rates from the European Central Bank (SDMX-JSON) or Bank of England (CSV).',
    capability: 'finance-pricing',
    upstreamBaseUrl: 'https://data-api.ecb.europa.eu',
    allowedBaseUrls: ['https://www.bankofengland.co.uk'],
    httpMethod: 'GET',
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { requestsPerSecond: 2, burst: 3, minIntervalMs: 500 },
    cacheTtlMs: HOUR_MS,
    maxRedirects: 0,
    paramsSchema: z
      .object({
        source: z.enum(['ecb', 'boe']).optional().default('ecb'),
        currency: z
          .string()
          .trim()
          .toUpperCase()
          .regex(CURRENCY_RE, 'currency must be a 3-letter ISO currency code')
          .optional()
          .default('USD'),
        series_code: z
          .string()
          .trim()
          .regex(BOE_SERIES_RE, 'series_code must be 4-16 alphanumeric chars')
          .optional(),
        start_date: optionalIsoDateSchema('start_date'),
        end_date: optionalIsoDateSchema('end_date')
      })
      .superRefine((val, ctx) => {
        if (val.start_date && val.end_date && val.start_date > val.end_date) {
          ctx.addIssue({ code: 'custom', path: ['end_date'], message: 'end_date must be >= start_date' });
        }
        if (val.source === 'boe' && !val.series_code && !BOE_CURRENCY_SERIES[val.currency]) {
          ctx.addIssue({
            code: 'custom',
            path: ['currency'],
            message: 'For source="boe", supply currency in USD/EUR/JPY/CHF/CAD/AUD or an explicit series_code'
          });
        }
      }),
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', enum: ['ecb', 'boe'], default: 'ecb' },
        currency: { type: 'string', pattern: '^[A-Z]{3}$', default: 'USD' },
        series_code: { type: 'string', description: 'Optional Bank of England series code (e.g. XUDLUSS)' },
        start_date: { type: 'string', format: 'date' },
        end_date: { type: 'string', format: 'date' }
      }
    },
    buildRequest(params) {
      if (params.source === 'boe') {
        const seriesCode = params.series_code ?? BOE_CURRENCY_SERIES[params.currency] ?? 'XUDLUSS';
        const url = new URL('/boeapps/database/_iadb-fromshowcolumns.asp', 'https://www.bankofengland.co.uk');
        url.searchParams.set('csv.x', 'yes');
        url.searchParams.set('Datefrom', isoToBoeDate(params.start_date ?? '2025-01-01'));
        url.searchParams.set('Dateto', isoToBoeDate(params.end_date ?? '2026-12-31'));
        url.searchParams.set('SeriesCodes', seriesCode);
        url.searchParams.set('CSVF', 'TN');
        url.searchParams.set('UsingCodes', 'Y');
        url.searchParams.set('VPD', 'Y');
        url.searchParams.set('VFD', 'N');
        return {
          url: url.toString(),
          headers: { Accept: 'text/csv, text/plain' }
        };
      }
      const url = new URL(
        `/service/data/EXR/D.${encodeURIComponent(params.currency)}.EUR.SP00.A`,
        'https://data-api.ecb.europa.eu'
      );
      url.searchParams.set('format', 'jsondata');
      if (params.start_date) url.searchParams.set('startPeriod', params.start_date);
      if (params.end_date) url.searchParams.set('endPeriod', params.end_date);
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse(_res, bodyText, params) {
      if (params?.source === 'boe') {
        const observations: { date: string; rate: number }[] = [];
        let pos = 0;
        let lineIdx = 0;
        while (pos < bodyText.length && observations.length < 1_000) {
          let nl = bodyText.indexOf('\n', pos);
          if (nl === -1) nl = bodyText.length;
          const line = bodyText.slice(pos, nl).replace(/\r$/, '').trim();
          pos = nl + 1;
          if (!line) continue;
          if (lineIdx === 0) {
            lineIdx += 1;
            continue;
          }
          const comma = line.indexOf(',');
          if (comma === -1) continue;
          const date = line.slice(0, comma).trim();
          const val = Number(line.slice(comma + 1).trim());
          if (date && Number.isFinite(val)) {
            observations.push({ date, rate: val });
          }
          lineIdx += 1;
        }
        return {
          source: 'boe',
          base: 'GBP',
          currency: params.currency,
          series_code: params.series_code ?? BOE_CURRENCY_SERIES[params.currency] ?? null,
          count: observations.length,
          observations
        };
      }

      const data = parseJsonObject(bodyText, 'central-bank-fx');
      const dataSets = Array.isArray(data.dataSets) ? data.dataSets : [];
      const firstDs = isPlainObject(dataSets[0]) ? dataSets[0] : {};
      const seriesObj = isPlainObject(firstDs.series) ? firstDs.series : {};
      const firstSeriesKey = Object.keys(seriesObj)[0];
      const firstSeries = firstSeriesKey && isPlainObject(seriesObj[firstSeriesKey]) ? seriesObj[firstSeriesKey] : {};
      const obsMap = isPlainObject(firstSeries.observations) ? firstSeries.observations : {};

      const structure = isPlainObject(data.structure) ? data.structure : {};
      const dims = isPlainObject(structure.dimensions) ? structure.dimensions : {};
      const obsDims = Array.isArray(dims.observation) ? dims.observation : [];
      const timeDim = isPlainObject(obsDims[0]) && Array.isArray(obsDims[0].values) ? obsDims[0].values : [];

      const observations: { date: string; rate: number }[] = [];
      for (const [idxStr, rawVal] of Object.entries(obsMap)) {
        const idx = Number(idxStr);
        const val = Array.isArray(rawVal) ? asOptionalNumber(rawVal[0]) : null;
        const dimEntry = Number.isInteger(idx) && isPlainObject(timeDim[idx]) ? timeDim[idx] : null;
        const date = dimEntry ? asNullableString(dimEntry.id) ?? asNullableString(dimEntry.name) : null;
        if (date && val !== null) {
          observations.push({ date, rate: val });
        }
      }
      observations.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      return {
        source: 'ecb',
        base: 'EUR',
        currency: params?.currency ?? 'USD',
        count: observations.length,
        observations
      };
    }
  });

  // 9. imf-macro
  registry.register({
    slug: 'imf-macro',
    name: 'IMF World Economic Outlook DataMapper',
    provider: 'International Monetary Fund (IMF DataMapper)',
    description: 'Fetch macroeconomic forecasts and historical series from the IMF DataMapper API.',
    capability: 'data-api',
    upstreamBaseUrl: 'https://www.imf.org',
    httpMethod: 'GET',
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'www.imf.org', requestsPerSecond: 2, burst: 3, minIntervalMs: 500 },
    cacheTtlMs: 6 * HOUR_MS,
    maxRedirects: 0,
    paramsSchema: z.object({
      indicator: z
        .string()
        .trim()
        .regex(IMF_INDICATOR_RE, 'indicator must match ^[A-Za-z0-9_.-]{2,32}$')
        .refine((s) => !s.includes('..'), 'indicator must not contain ".."'),
      countries: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .transform((val, ctx) => {
          if (val === undefined) return undefined;
          const raw = typeof val === 'string' ? val.split(',') : val;
          const out: string[] = [];
          for (const item of raw) {
            const c = item.trim().toUpperCase();
            if (!IMF_COUNTRY_RE.test(c)) {
              ctx.addIssue({ code: 'custom', message: `Invalid IMF country/region code "${item}"` });
              return z.NEVER;
            }
            out.push(c);
          }
          if (out.length === 0 || out.length > 20) {
            ctx.addIssue({ code: 'custom', message: 'countries must have 1 to 20 codes' });
            return z.NEVER;
          }
          return out;
        }),
      periods: z
        .union([z.string(), z.array(z.union([z.string(), z.number()]))])
        .optional()
        .transform((val, ctx) => {
          if (val === undefined) return undefined;
          const raw = typeof val === 'string' ? val.split(',') : val.map(String);
          const out: string[] = [];
          for (const item of raw) {
            const y = item.trim();
            if (!/^\d{4}$/.test(y)) {
              ctx.addIssue({ code: 'custom', message: `Invalid IMF period year "${item}"` });
              return z.NEVER;
            }
            out.push(y);
          }
          if (out.length === 0 || out.length > 30) {
            ctx.addIssue({ code: 'custom', message: 'periods must contain 1 to 30 years' });
            return z.NEVER;
          }
          return out;
        })
    }),
    inputSchema: {
      type: 'object',
      properties: {
        indicator: { type: 'string', description: 'IMF DataMapper indicator (e.g. NGDP_RPCH, PCPIPCH)' },
        countries: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        periods: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] }
      },
      required: ['indicator']
    },
    buildRequest(params) {
      const countrySuffix =
        params.countries && params.countries.length > 0
          ? `/${params.countries.map(encodeURIComponent).join('/')}`
          : '';
      const url = new URL(
        `/external/datamapper/api/v1/${encodeURIComponent(params.indicator)}${countrySuffix}`,
        'https://www.imf.org'
      );
      if (params.periods && params.periods.length > 0) {
        url.searchParams.set('periods', params.periods.join(','));
      }
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse(_res, bodyText, params) {
      const data = parseJsonObject(bodyText, 'imf-macro');
      const valuesRoot = isPlainObject(data.values) ? data.values : {};
      const indicatorKey = params?.indicator ?? Object.keys(valuesRoot)[0] ?? '';
      const indicatorValues = isPlainObject(valuesRoot[indicatorKey]) ? valuesRoot[indicatorKey] : {};
      return {
        indicator: indicatorKey,
        country_count: Object.keys(indicatorValues).length,
        values: indicatorValues
      };
    }
  });

  // =========================================================================
  // Keyed Wrappers (6)
  // =========================================================================

  // 10 & 11: SAM.gov (sam-entities, sam-opportunities)
  if (samGovKey.length > 0) {
    const attachSamKey = (req: BuiltUpstreamRequest): BuiltUpstreamRequest => ({
      ...req,
      headers: {
        ...(req.headers ?? {}),
        'X-Api-Key': samGovKey
      }
    });

    // 10. sam-entities
    registry.register({
      slug: 'sam-entities',
      name: 'SAM.gov Federal Entity Registration',
      provider: 'SAM.gov',
      description: 'Look up U.S. federal contractor entity registrations (UEI/CAGE/name) with personal contact fields stripped.',
      capability: 'compliance-kyb',
      upstreamBaseUrl: 'https://api.sam.gov',
      httpMethod: 'GET',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { bucketKey: 'api.sam.gov', requestsPerSecond: 1, burst: 2, minIntervalMs: 1_000 },
      cacheTtlMs: 6 * HOUR_MS,
      paramsSchema: z
        .object({
          uei: z
            .string()
            .trim()
            .toUpperCase()
            .regex(SAM_UEI_RE, 'uei must be a 12-character alphanumeric SAM UEI')
            .optional(),
          cage_code: z
            .string()
            .trim()
            .toUpperCase()
            .regex(SAM_CAGE_RE, 'cage_code must be a 5-character alphanumeric CAGE code')
            .optional(),
          legal_business_name: safeStringSchema(2, 200, 'legal_business_name').optional(),
          registration_status: z.enum(['A', 'E']).optional(),
          limit: optionalIntWithDefault(1, 25, 10)
        })
        .superRefine((val, ctx) => {
          if (!val.uei && !val.cage_code && !val.legal_business_name) {
            ctx.addIssue({
              code: 'custom',
              message: 'Provide at least one of uei, cage_code, or legal_business_name'
            });
          }
        }),
      inputSchema: {
        type: 'object',
        properties: {
          uei: { type: 'string', pattern: '^[A-Za-z0-9]{12}$' },
          cage_code: { type: 'string', pattern: '^[A-Za-z0-9]{5}$' },
          legal_business_name: { type: 'string', minLength: 2, maxLength: 200 },
          registration_status: { type: 'string', enum: ['A', 'E'] },
          limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 }
        }
      },
      buildRequest(params) {
        const url = new URL('/entity-information/v3/entities', 'https://api.sam.gov');
        url.searchParams.set('includeSections', 'entityRegistration,coreData');
        if (params.uei) url.searchParams.set('ueiSAM', params.uei);
        if (params.cage_code) url.searchParams.set('cageCode', params.cage_code);
        if (params.legal_business_name) url.searchParams.set('legalBusinessName', params.legal_business_name);
        if (params.registration_status) url.searchParams.set('registrationStatus', params.registration_status);
        url.searchParams.set('size', String(params.limit));
        return {
          url: url.toString(),
          headers: { ...JSON_ACCEPT_HEADERS }
        };
      },
      prepareFetch: attachSamKey,
      parseResponse(_res, bodyText, params) {
        const data = parseJsonObject(bodyText, 'sam-entities');
        const rawEntities = Array.isArray(data.entityData) ? data.entityData.filter(isPlainObject) : [];
        // Strict corporate-field projection: excludes pointsOfContact and all personal email/phone/contact fields
        const entities = rawEntities.slice(0, params?.limit ?? 10).map((item) => {
          const reg = isPlainObject(item.entityRegistration) ? item.entityRegistration : {};
          const core = isPlainObject(item.coreData) ? item.coreData : {};
          const phys = isPlainObject(core.physicalAddress) ? core.physicalAddress : null;
          const entityInfo = isPlainObject(core.entityInformation) ? core.entityInformation : {};
          const generalInfo = isPlainObject(core.generalInformation) ? core.generalInformation : {};
          return {
            uei_sam: asNullableString(reg.ueiSAM),
            cage_code: asNullableString(reg.cageCode),
            legal_business_name: asNullableString(reg.legalBusinessName),
            dba_name: asNullableString(reg.dbaName),
            registration_status: asNullableString(reg.registrationStatus),
            activation_date: asNullableString(reg.activationDate),
            expiration_date: asNullableString(reg.registrationExpirationDate),
            purpose_of_registration: asNullableString(reg.purposeOfRegistrationDesc),
            entity_structure: asNullableString(generalInfo.entityStructureDesc),
            organization_structure: asNullableString(generalInfo.organizationStructureDesc),
            entity_url: asNullableString(entityInfo.entityURL),
            physical_address: phys
              ? {
                  city: asNullableString(phys.city),
                  state_or_province: asNullableString(phys.stateOrProvinceCode),
                  postal_code: asNullableString(phys.zipCode),
                  country_code: asNullableString(phys.countryCode)
                }
              : null
          };
        });
        return {
          total_records: asOptionalNumber(data.totalRecords) ?? entities.length,
          count: entities.length,
          entities
        };
      }
    });

    // 11. sam-opportunities
    registry.register({
      slug: 'sam-opportunities',
      name: 'SAM.gov Contract Opportunities',
      provider: 'SAM.gov',
      description: 'Search U.S. federal contract opportunities and solicitations with personal contact fields stripped.',
      capability: 'data-api',
      upstreamBaseUrl: 'https://api.sam.gov',
      httpMethod: 'GET',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { bucketKey: 'api.sam.gov', requestsPerSecond: 1, burst: 2, minIntervalMs: 1_000 },
      cacheTtlMs: HOUR_MS,
      paramsSchema: z
        .object({
          posted_from: z
            .string()
            .trim()
            .refine((s) => parseStrictIsoDateMs(s) !== null, 'posted_from must be a valid YYYY-MM-DD date'),
          posted_to: z
            .string()
            .trim()
            .refine((s) => parseStrictIsoDateMs(s) !== null, 'posted_to must be a valid YYYY-MM-DD date'),
          title: safeStringSchema(1, 200, 'title').optional(),
          naics: z.string().trim().regex(/^\d{2,6}$/, 'naics must be 2-6 digits').optional(),
          ptype: z.string().trim().regex(/^[a-zA-Z]$/, 'ptype must be a single letter').optional(),
          limit: optionalIntWithDefault(1, 25, 10),
          offset: optionalIntWithDefault(0, 10_000, 0)
        })
        .superRefine((val, ctx) => {
          const fromMs = parseStrictIsoDateMs(val.posted_from);
          const toMs = parseStrictIsoDateMs(val.posted_to);
          if (fromMs !== null && toMs !== null) {
            if (fromMs > toMs) {
              ctx.addIssue({ code: 'custom', path: ['posted_to'], message: 'posted_to must be >= posted_from' });
            } else if ((toMs - fromMs) / DAY_MS > 366) {
              ctx.addIssue({ code: 'custom', path: ['posted_to'], message: 'Date range must not exceed 366 days' });
            }
          }
        }),
      inputSchema: {
        type: 'object',
        properties: {
          posted_from: { type: 'string', format: 'date' },
          posted_to: { type: 'string', format: 'date' },
          title: { type: 'string', minLength: 1, maxLength: 200 },
          naics: { type: 'string', pattern: '^\\d{2,6}$' },
          ptype: { type: 'string', pattern: '^[a-zA-Z]$' },
          limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 },
          offset: { type: 'integer', minimum: 0, maximum: 10000, default: 0 }
        },
        required: ['posted_from', 'posted_to']
      },
      buildRequest(params) {
        const url = new URL('/opportunities/v2/search', 'https://api.sam.gov');
        url.searchParams.set('postedFrom', isoToMmDdYyyy(params.posted_from));
        url.searchParams.set('postedTo', isoToMmDdYyyy(params.posted_to));
        if (params.title) url.searchParams.set('title', params.title);
        if (params.naics) url.searchParams.set('ncode', params.naics);
        if (params.ptype) url.searchParams.set('ptype', params.ptype);
        url.searchParams.set('limit', String(params.limit));
        url.searchParams.set('offset', String(params.offset));
        return {
          url: url.toString(),
          headers: { ...JSON_ACCEPT_HEADERS }
        };
      },
      prepareFetch: attachSamKey,
      parseResponse(_res, bodyText, params) {
        const data = parseJsonObject(bodyText, 'sam-opportunities');
        const rawOpps = Array.isArray(data.opportunitiesData) ? data.opportunitiesData.filter(isPlainObject) : [];
        // Strict solicitation projection: strips pointOfContact and personal contact fields
        const opportunities = rawOpps.slice(0, params?.limit ?? 10).map((o) => ({
          notice_id: asNullableString(o.noticeId),
          title: asNullableString(o.title),
          solicitation_number: asNullableString(o.solicitationNumber),
          department: asNullableString(o.department),
          sub_tier: asNullableString(o.subTier),
          office: asNullableString(o.office),
          posted_date: asNullableString(o.postedDate),
          type: asNullableString(o.type),
          naics_code: asNullableString(o.naicsCode),
          classification_code: asNullableString(o.classificationCode),
          set_aside: asNullableString(o.typeOfSetAsideDescription) ?? asNullableString(o.typeOfSetAside),
          response_deadline: asNullableString(o.responseDeadLine),
          active: asNullableString(o.active),
          ui_link: asNullableString(o.uiLink)
        }));
        return {
          total_records: asOptionalNumber(data.totalRecords) ?? opportunities.length,
          count: opportunities.length,
          opportunities
        };
      }
    });
  }

  // 12. uk-companies-house (keyed: UK_COMPANIES_HOUSE_KEY via Basic Auth)
  if (ukKey.length > 0) {
    const basicHeader = `Basic ${Buffer.from(`${ukKey}:`, 'utf8').toString('base64')}`;

    registry.register({
      slug: 'uk-companies-house',
      name: 'UK Companies House Registry',
      provider: 'UK Companies House',
      description: 'Look up UK company profiles, officers, PSCs, or search registered UK companies.',
      capability: 'compliance-kyb',
      upstreamBaseUrl: 'https://api.company-information.service.gov.uk',
      httpMethod: 'GET',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: {
        bucketKey: 'api.company-information.service.gov.uk',
        requestsPerSecond: 2,
        burst: 4,
        minIntervalMs: 500
      },
      cacheTtlMs: HOUR_MS,
      acceptedStatuses: [404],
      paramsSchema: z
        .object({
          mode: z.enum(['profile', 'officers', 'pscs', 'search']).optional().default('profile'),
          company_number: z
            .string()
            .trim()
            .toUpperCase()
            .regex(UK_COMPANY_NUM_RE, 'company_number must be 2-12 alphanumeric chars')
            .optional(),
          query: safeStringSchema(1, 200, 'query').optional(),
          items_per_page: optionalIntWithDefault(1, 50, 20),
          start_index: optionalIntWithDefault(0, 1_000, 0)
        })
        .superRefine((val, ctx) => {
          if (val.mode === 'search' && !val.query) {
            ctx.addIssue({ code: 'custom', path: ['query'], message: 'query is required when mode is "search"' });
          }
          if (val.mode !== 'search' && !val.company_number) {
            ctx.addIssue({
              code: 'custom',
              path: ['company_number'],
              message: `company_number is required when mode is "${val.mode}"`
            });
          }
        }),
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['profile', 'officers', 'pscs', 'search'], default: 'profile' },
          company_number: { type: 'string', pattern: '^[A-Za-z0-9]{2,12}$' },
          query: { type: 'string', minLength: 1, maxLength: 200 },
          items_per_page: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
          start_index: { type: 'integer', minimum: 0, maximum: 1000, default: 0 }
        }
      },
      buildRequest(params) {
        if (params.mode === 'search') {
          const url = new URL('/search/companies', 'https://api.company-information.service.gov.uk');
          url.searchParams.set('q', params.query ?? '');
          url.searchParams.set('items_per_page', String(params.items_per_page));
          url.searchParams.set('start_index', String(params.start_index));
          return { url: url.toString(), headers: { ...JSON_ACCEPT_HEADERS } };
        }
        const num = encodeURIComponent(params.company_number ?? '');
        if (params.mode === 'officers') {
          const url = new URL(`/company/${num}/officers`, 'https://api.company-information.service.gov.uk');
          url.searchParams.set('items_per_page', String(params.items_per_page));
          url.searchParams.set('start_index', String(params.start_index));
          return { url: url.toString(), headers: { ...JSON_ACCEPT_HEADERS } };
        }
        if (params.mode === 'pscs') {
          const url = new URL(
            `/company/${num}/persons-with-significant-control`,
            'https://api.company-information.service.gov.uk'
          );
          url.searchParams.set('items_per_page', String(params.items_per_page));
          url.searchParams.set('start_index', String(params.start_index));
          return { url: url.toString(), headers: { ...JSON_ACCEPT_HEADERS } };
        }
        return {
          url: `https://api.company-information.service.gov.uk/company/${num}`,
          headers: { ...JSON_ACCEPT_HEADERS }
        };
      },
      prepareFetch(req: BuiltUpstreamRequest): BuiltUpstreamRequest {
        return {
          ...req,
          headers: {
            ...(req.headers ?? {}),
            Authorization: basicHeader
          }
        };
      },
      parseResponse(res, bodyText, params) {
        if (res.status === 404) {
          return {
            found: false,
            mode: params?.mode ?? 'profile',
            company_number: params?.company_number ?? null,
            status_code: 404
          };
        }
        const data = parseJsonObject(bodyText, 'uk-companies-house');
        if (params?.mode === 'profile' || !params?.mode) {
          return {
            found: true,
            mode: 'profile',
            company_number: asNullableString(data.company_number),
            company_name: asNullableString(data.company_name),
            company_status: asNullableString(data.company_status),
            type: asNullableString(data.type),
            jurisdiction: asNullableString(data.jurisdiction),
            date_of_creation: asNullableString(data.date_of_creation),
            sic_codes: Array.isArray(data.sic_codes)
              ? data.sic_codes.filter((x): x is string => typeof x === 'string')
              : [],
            registered_office_address: isPlainObject(data.registered_office_address)
              ? data.registered_office_address
              : null
          };
        }
        const rawItems = Array.isArray(data.items) ? data.items.filter(isPlainObject) : [];
        return {
          found: rawItems.length > 0,
          mode: params.mode,
          total_results: asOptionalNumber(data.total_results) ?? rawItems.length,
          count: rawItems.length,
          items: rawItems.slice(0, params.items_per_page ?? 20)
        };
      }
    });
  }

  // 13. bls-series (keyed: BLS_API_KEY injected into cloned JSON body in prepareFetch)
  if (blsKey.length > 0) {
    registry.register({
      slug: 'bls-series',
      name: 'Bureau of Labor Statistics Time Series',
      provider: 'U.S. Bureau of Labor Statistics (BLS)',
      description: 'Fetch U.S. CPI, unemployment, payroll, and producer price time series via BLS Public Data API v2.',
      capability: 'data-api',
      upstreamBaseUrl: 'https://api.bls.gov',
      httpMethod: 'POST',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { bucketKey: 'api.bls.gov', requestsPerSecond: 1, burst: 2, minIntervalMs: 1_000 },
      cacheTtlMs: 6 * HOUR_MS,
      paramsSchema: z
        .object({
          series_ids: z
            .union([z.string(), z.array(z.string())])
            .transform((val, ctx) => {
              const raw = typeof val === 'string' ? val.split(',') : val;
              const out: string[] = [];
              for (const item of raw) {
                const s = item.trim();
                if (!BLS_SERIES_RE.test(s)) {
                  ctx.addIssue({ code: 'custom', message: `Invalid BLS series ID "${item}"` });
                  return z.NEVER;
                }
                out.push(s);
              }
              if (out.length < 1 || out.length > 25) {
                ctx.addIssue({ code: 'custom', message: 'series_ids must contain 1 to 25 series IDs' });
                return z.NEVER;
              }
              return out;
            }),
          start_year: z.preprocess(
            (v) => (typeof v === 'string' && /^\d{4}$/.test(v.trim()) ? Number(v.trim()) : v),
            z.number().int().min(1913).max(2100)
          ),
          end_year: z.preprocess(
            (v) => (typeof v === 'string' && /^\d{4}$/.test(v.trim()) ? Number(v.trim()) : v),
            z.number().int().min(1913).max(2100)
          ),
          calculations: z.boolean().optional(),
          annual_average: z.boolean().optional()
        })
        .superRefine((val, ctx) => {
          if (val.end_year < val.start_year) {
            ctx.addIssue({ code: 'custom', path: ['end_year'], message: 'end_year must be >= start_year' });
          } else if (val.end_year - val.start_year > 20) {
            ctx.addIssue({ code: 'custom', path: ['end_year'], message: 'BLS v2 supports at most a 20-year span' });
          }
        }),
      inputSchema: {
        type: 'object',
        properties: {
          series_ids: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 25 }] },
          start_year: { type: 'integer', minimum: 1913, maximum: 2100 },
          end_year: { type: 'integer', minimum: 1913, maximum: 2100 },
          calculations: { type: 'boolean' },
          annual_average: { type: 'boolean' }
        },
        required: ['series_ids', 'start_year', 'end_year']
      },
      buildRequest(params) {
        const bodyObj: Record<string, unknown> = {
          seriesid: params.series_ids,
          startyear: String(params.start_year),
          endyear: String(params.end_year)
        };
        if (params.calculations !== undefined) bodyObj.calculations = params.calculations;
        if (params.annual_average !== undefined) bodyObj.annualaverage = params.annual_average;
        return {
          url: 'https://api.bls.gov/publicAPI/v2/timeseries/data/',
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify(bodyObj)
        };
      },
      prepareFetch(req: BuiltUpstreamRequest): BuiltUpstreamRequest {
        const parsed: unknown = req.body ? JSON.parse(req.body) : {};
        const cloned: Record<string, unknown> = isPlainObject(parsed) ? { ...parsed } : {};
        cloned.registrationkey = blsKey;
        return {
          ...req,
          body: JSON.stringify(cloned)
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'bls-series');
        const status = asNullableString(data.status);
        const results = isPlainObject(data.Results) ? data.Results : {};
        const rawSeries = Array.isArray(results.series) ? results.series.filter(isPlainObject) : [];
        const series = rawSeries.map((s) => {
          const pts = Array.isArray(s.data) ? s.data.filter(isPlainObject) : [];
          return {
            series_id: asNullableString(s.seriesID),
            data: pts.map((p) => ({
              year: asNullableString(p.year),
              period: asNullableString(p.period),
              period_name: asNullableString(p.periodName),
              value: asOptionalNumber(p.value),
              latest: p.latest === 'true' || p.latest === true
            }))
          };
        });
        return {
          status,
          series_count: series.length,
          series
        };
      }
    });
  }

  // 14. wto-trade (keyed: WTO_API_KEY via Ocp-Apim-Subscription-Key)
  if (wtoKey.length > 0) {
    registry.register({
      slug: 'wto-trade',
      name: 'WTO International Trade Statistics',
      provider: 'World Trade Organization (WTO)',
      description: 'Query merchandise, commercial services, and tariff trade time series via the WTO Timeseries API.',
      capability: 'data-api',
      upstreamBaseUrl: 'https://api.wto.org',
      httpMethod: 'GET',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { bucketKey: 'api.wto.org', requestsPerSecond: 2, burst: 3, minIntervalMs: 500 },
      cacheTtlMs: 6 * HOUR_MS,
      paramsSchema: z.object({
        indicator: z.string().trim().regex(WTO_INDICATOR_RE, 'indicator must match ^[A-Za-z0-9_-]{2,32}$'),
        reporting_economy: z.string().trim().regex(/^[A-Za-z0-9,]{1,64}$/).optional(),
        partner_economy: z.string().trim().regex(/^[A-Za-z0-9,]{1,64}$/).optional(),
        period: z.string().trim().regex(/^\d{4}(?:-\d{4}|(?:,\d{4}){1,10})?$/).optional(),
        max_records: optionalIntWithDefault(1, 100, 50)
      }),
      inputSchema: {
        type: 'object',
        properties: {
          indicator: { type: 'string', description: 'WTO indicator code (e.g. ITS_MTV_AM)' },
          reporting_economy: { type: 'string', description: 'Reporting economy code(s)' },
          partner_economy: { type: 'string', description: 'Partner economy code(s)' },
          period: { type: 'string', description: 'Year or year range (e.g. 2020-2025)' },
          max_records: { type: 'integer', minimum: 1, maximum: 100, default: 50 }
        },
        required: ['indicator']
      },
      buildRequest(params) {
        const url = new URL('/timeseries/v1/data', 'https://api.wto.org');
        url.searchParams.set('i', params.indicator);
        if (params.reporting_economy) url.searchParams.set('r', params.reporting_economy);
        if (params.partner_economy) url.searchParams.set('p', params.partner_economy);
        if (params.period) url.searchParams.set('ps', params.period);
        url.searchParams.set('max', String(params.max_records));
        url.searchParams.set('fmt', 'json');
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
            'Ocp-Apim-Subscription-Key': wtoKey
          }
        };
      },
      parseResponse(_res, bodyText, params) {
        const data = parseJsonObject(bodyText, 'wto-trade');
        const rows = Array.isArray(data.Dataset) ? data.Dataset.filter(isPlainObject) : [];
        return {
          indicator: params?.indicator ?? null,
          count: rows.length,
          records: rows.slice(0, params?.max_records ?? 50)
        };
      }
    });
  }

  // 15. eia-energy (keyed: EIA_API_KEY via ?api_key= in prepareFetch)
  if (eiaKey.length > 0) {
    registry.register({
      slug: 'eia-energy',
      name: 'U.S. EIA Energy Data',
      provider: 'U.S. Energy Information Administration (EIA)',
      description: 'Query U.S. electricity, petroleum, natural gas, coal, and renewable energy series via EIA Open Data API v2.',
      capability: 'data-api',
      upstreamBaseUrl: 'https://api.eia.gov',
      httpMethod: 'GET',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { bucketKey: 'api.eia.gov', requestsPerSecond: 2, burst: 4, minIntervalMs: 500 },
      cacheTtlMs: HOUR_MS,
      paramsSchema: z.object({
        route: z
          .string()
          .trim()
          .toLowerCase()
          .regex(EIA_ROUTE_RE, 'route must be 1-5 lowercase hyphenated path segments (e.g. electricity/retail-sales/data)')
          .refine((s) => !s.includes('..'), 'route must not contain ".."'),
        frequency: z.enum(['hourly', 'daily', 'weekly', 'monthly', 'quarterly', 'annual']).optional(),
        start: z.string().trim().regex(EIA_DATE_RE, 'start must be YYYY, YYYY-MM, or YYYY-MM-DD').optional(),
        end: z.string().trim().regex(EIA_DATE_RE, 'end must be YYYY, YYYY-MM, or YYYY-MM-DD').optional(),
        data_columns: z
          .array(z.string().trim().regex(EIA_COL_RE, 'Invalid EIA data column'))
          .min(1)
          .max(10)
          .optional(),
        length: optionalIntWithDefault(1, 100, 25),
        offset: optionalIntWithDefault(0, 10_000, 0)
      }),
      inputSchema: {
        type: 'object',
        properties: {
          route: { type: 'string', description: 'EIA v2 route (e.g. electricity/retail-sales/data)' },
          frequency: { type: 'string', enum: ['hourly', 'daily', 'weekly', 'monthly', 'quarterly', 'annual'] },
          start: { type: 'string' },
          end: { type: 'string' },
          data_columns: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10 },
          length: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
          offset: { type: 'integer', minimum: 0, maximum: 10000, default: 0 }
        },
        required: ['route']
      },
      buildRequest(params) {
        const url = new URL(`/v2/${params.route}`, 'https://api.eia.gov');
        if (params.frequency) url.searchParams.set('frequency', params.frequency);
        if (params.start) url.searchParams.set('start', params.start);
        if (params.end) url.searchParams.set('end', params.end);
        if (params.data_columns) {
          for (const col of params.data_columns) {
            url.searchParams.append('data[]', col);
          }
        }
        url.searchParams.set('length', String(params.length));
        url.searchParams.set('offset', String(params.offset));
        return {
          url: url.toString(),
          headers: { ...JSON_ACCEPT_HEADERS }
        };
      },
      prepareFetch(req: BuiltUpstreamRequest): BuiltUpstreamRequest {
        const url = new URL(req.url);
        url.searchParams.set('api_key', eiaKey);
        return { ...req, url: url.toString() };
      },
      parseResponse(_res, bodyText, params) {
        const data = parseJsonObject(bodyText, 'eia-energy');
        const responseObj = isPlainObject(data.response) ? data.response : {};
        const rows = Array.isArray(responseObj.data) ? responseObj.data.filter(isPlainObject) : [];
        return {
          route: params?.route ?? null,
          total: asOptionalNumber(responseObj.total) ?? rows.length,
          frequency: asNullableString(responseObj.frequency),
          count: rows.length,
          records: rows.slice(0, params?.length ?? 25)
        };
      }
    });
  }
}
