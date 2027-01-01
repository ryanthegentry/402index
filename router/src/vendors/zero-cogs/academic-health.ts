import { z } from 'zod';
import {
  VendorError,
  type BuiltUpstreamRequest,
  type VendorRegistry,
  type WrapperRateLimitConfig
} from '../registry.js';

// Wave 1D: 10 $0-COGS academic, biomedical, and public-health wrappers:
// PubMed (esearch, esummary), arXiv, OpenAlex (works search, work by DOI),
// Crossref (DOI lookup), OpenFDA (drug events, drug labels), and WHO GHO
// (indicators, indicator data).
// Strictly self-contained inside router/src/ with zero new dependencies.

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;

const MAILTO_EMAIL = 'hello@402index.io';
const OPENALEX_SELECT =
  'id,doi,title,publication_year,publication_date,cited_by_count,authorships,open_access,primary_location,type';

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const PMID_RE = /^[1-9]\d{0,15}$/;
const DOI_RE = /^10\.\d{4,9}\/[^\s\u0000-\u001f\u007f\\?#%]+$/;
const WHO_INDICATOR_CODE_RE = /^[A-Za-z0-9_]{2,64}$/;
const ISO3_COUNTRY_RE = /^[A-Za-z]{3}$/;

// =========================================================================
// Conservative Keyless Per-Host Rate-Limit Configs
// =========================================================================

const NCBI_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  bucketKey: 'eutils.ncbi.nlm.nih.gov',
  requestsPerSecond: 3,
  burst: 3,
  minIntervalMs: 350,
  maxWaitMs: 4_000,
  maxQueueDepth: 8
});

const ARXIV_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  bucketKey: 'export.arxiv.org',
  requestsPerSecond: 1 / 3,
  burst: 1,
  minIntervalMs: 3_000,
  maxWaitMs: 4_000,
  maxQueueDepth: 4
});

const OPENALEX_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  bucketKey: 'api.openalex.org',
  requestsPerSecond: 5,
  burst: 5,
  minIntervalMs: 200,
  maxWaitMs: 4_000,
  maxQueueDepth: 8
});

const CROSSREF_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  bucketKey: 'api.crossref.org',
  requestsPerSecond: 5,
  burst: 5,
  minIntervalMs: 200,
  maxWaitMs: 4_000,
  maxQueueDepth: 8
});

const OPENFDA_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  bucketKey: 'api.fda.gov',
  requestsPerSecond: 0.6,
  burst: 2,
  minIntervalMs: 1_500,
  maxWaitMs: 4_000,
  maxQueueDepth: 8
});

const WHO_GHO_RATE_LIMIT: WrapperRateLimitConfig = Object.freeze({
  bucketKey: 'ghoapi.azureedge.net',
  requestsPerSecond: 2,
  burst: 3,
  minIntervalMs: 500,
  maxWaitMs: 4_000,
  maxQueueDepth: 8
});

const JSON_ACCEPT_HEADERS = Object.freeze({
  Accept: 'application/json'
});

// =========================================================================
// Shared Validation & Normalization Helpers
// =========================================================================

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

function optionalIntWithDefault(min: number, max: number, defaultVal: number) {
  return z.preprocess((val) => {
    if (val === undefined) return defaultVal;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (/^\d+$/.test(trimmed)) return Number(trimmed);
    }
    return val;
  }, z.number().int().min(min).max(max));
}

function safeQueryStringSchema(maxLen: number, fieldName = 'query') {
  return z
    .string()
    .refine((s) => !CONTROL_CHARS_RE.test(s), `${fieldName} must not contain ASCII control characters`)
    .transform((s) => s.trim())
    .pipe(
      z
        .string()
        .min(1, `${fieldName} must be 1..${maxLen} chars`)
        .max(maxLen, `${fieldName} must be 1..${maxLen} chars`)
    );
}

function validateDoi(raw: string): string | null {
  if (CONTROL_CHARS_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return null;
  if (!DOI_RE.test(trimmed)) return null;
  if (trimmed.includes('..') || trimmed.includes('//') || trimmed.endsWith('/')) return null;
  const segments = trimmed.split('/');
  if (segments.length < 2) return null;
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') return null;
  }
  return trimmed;
}

const doiSchema = z.string().transform((raw, ctx) => {
  const valid = validateDoi(raw);
  if (!valid) {
    ctx.addIssue({
      code: 'custom',
      message: 'doi must be a valid DOI (<= 256 chars, matching 10.<registrant>/<suffix> with no traversal or reserved URL chars)'
    });
    return z.NEVER;
  }
  return valid;
});

const pmidsSchema = z.union([z.string(), z.array(z.string())]).transform((val, ctx) => {
  const rawTokens = typeof val === 'string' ? val.split(',') : val;
  if (rawTokens.length === 0) {
    ctx.addIssue({ code: 'custom', message: 'pmids must contain 1 to 50 valid PMIDs' });
    return z.NEVER;
  }
  if (rawTokens.length > 50) {
    ctx.addIssue({ code: 'custom', message: 'pmids must contain at most 50 tokens' });
    return z.NEVER;
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawTokens) {
    if (CONTROL_CHARS_RE.test(raw)) {
      ctx.addIssue({
        code: 'custom',
        message: 'PMID must not contain ASCII control characters'
      });
      return z.NEVER;
    }
    const trimmed = raw.trim();
    if (!trimmed || !PMID_RE.test(trimmed)) {
      ctx.addIssue({
        code: 'custom',
        message: `Invalid PMID "${raw}" (must match ^[1-9]\\d{0,15}$ with no empty tokens or leading zeros)`
      });
      return z.NEVER;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      deduped.push(trimmed);
    }
  }
  if (deduped.length === 0 || deduped.length > 50) {
    ctx.addIssue({ code: 'custom', message: 'pmids must contain 1 to 50 unique PMIDs' });
    return z.NEVER;
  }
  return deduped;
});

function attachNcbiApiKey(req: BuiltUpstreamRequest): BuiltUpstreamRequest {
  const apiKey = process.env.NCBI_API_KEY?.trim();
  if (!apiKey) return req;
  const url = new URL(req.url);
  url.searchParams.set('api_key', apiKey);
  return { ...req, url: url.toString() };
}

function handleOpenFda404(bodyText: string): { total: 0; returned: 0; results: [] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new VendorError('UPSTREAM_HTTP_ERROR', 'OpenFDA returned HTTP 404', { status: 404 });
  }
  if (
    isPlainObject(parsed) &&
    isPlainObject(parsed.error) &&
    typeof parsed.error.code === 'string' &&
    parsed.error.code.trim().toUpperCase() === 'NOT_FOUND'
  ) {
    return { total: 0, returned: 0, results: [] };
  }
  throw new VendorError('UPSTREAM_HTTP_ERROR', 'OpenFDA returned unexpected HTTP 404', {
    status: 404
  });
}

function truncateSplField(raw: unknown, maxChars = 1000): string | null {
  let combined = '';
  if (typeof raw === 'string') {
    combined = raw.trim();
  } else if (Array.isArray(raw)) {
    combined = raw
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim())
      .join('\n')
      .trim();
  }
  if (!combined) return null;
  if (combined.length <= maxChars) return combined;
  return `${combined.slice(0, maxChars - 3)}...`;
}

function stringList(raw: unknown, cap: number): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .slice(0, cap)
    .map((item) => item.trim());
}

function normalizeOpenAlexWork(w: Record<string, unknown>) {
  const authorships = Array.isArray(w.authorships) ? w.authorships : [];
  const authors: string[] = [];
  for (const a of authorships.slice(0, 30)) {
    if (!isPlainObject(a)) continue;
    const authorObj = isPlainObject(a.author) ? a.author : null;
    const name = asNullableString(authorObj?.display_name) ?? asNullableString(a.raw_author_name);
    if (name) authors.push(name);
  }

  const oa = isPlainObject(w.open_access) ? w.open_access : null;
  const primaryLoc = isPlainObject(w.primary_location) ? w.primary_location : null;
  const source = primaryLoc && isPlainObject(primaryLoc.source) ? primaryLoc.source : null;

  return {
    id: asNullableString(w.id),
    doi: asNullableString(w.doi),
    title: asNullableString(w.title),
    type: asNullableString(w.type),
    publication_year: asOptionalNumber(w.publication_year),
    publication_date: asNullableString(w.publication_date),
    cited_by_count: asOptionalNumber(w.cited_by_count),
    authors,
    open_access: oa
      ? {
          is_oa: typeof oa.is_oa === 'boolean' ? oa.is_oa : null,
          oa_status: asNullableString(oa.oa_status),
          oa_url: asNullableString(oa.oa_url)
        }
      : null,
    venue: asNullableString(source?.display_name),
    landing_page_url: asNullableString(primaryLoc?.landing_page_url),
    pdf_url: asNullableString(primaryLoc?.pdf_url)
  };
}

// =========================================================================
// Zero-Dependency Strictly O(n) arXiv Atom XML Parser
// =========================================================================

function isXmlWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isTagNameBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === '>' || ch === '/' || isXmlWhitespace(ch);
}

/**
 * Single-pass O(n) XML entity decoder. Decodes named entities and decimal/hex
 * numeric character references in one forward scan (never double-decodes `&amp;lt;`).
 */
function decodeXmlEntitiesOnce(raw: string): string {
  let firstAmp = raw.indexOf('&');
  if (firstAmp === -1) return raw;

  let out = '';
  let pos = 0;

  while (firstAmp !== -1) {
    out += raw.slice(pos, firstAmp);
    const semi = raw.indexOf(';', firstAmp + 1);
    if (semi === -1 || semi - firstAmp > 12) {
      out += '&';
      pos = firstAmp + 1;
      firstAmp = raw.indexOf('&', pos);
      continue;
    }

    const entity = raw.slice(firstAmp + 1, semi);
    let decoded: string | null = null;

    if (entity === 'amp') decoded = '&';
    else if (entity === 'lt') decoded = '<';
    else if (entity === 'gt') decoded = '>';
    else if (entity === 'quot') decoded = '"';
    else if (entity === 'apos') decoded = "'";
    else if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const hex = entity.slice(2);
      if (hex.length >= 1 && hex.length <= 6 && /^[0-9a-fA-F]+$/.test(hex)) {
        const cp = parseInt(hex, 16);
        if (cp >= 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
          decoded = String.fromCodePoint(cp);
        }
      }
    } else if (entity.startsWith('#')) {
      const dec = entity.slice(1);
      if (dec.length >= 1 && dec.length <= 7 && /^\d+$/.test(dec)) {
        const cp = parseInt(dec, 10);
        if (cp >= 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
          decoded = String.fromCodePoint(cp);
        }
      }
    }

    if (decoded !== null) {
      out += decoded;
      pos = semi + 1;
    } else {
      out += '&';
      pos = firstAmp + 1;
    }
    firstAmp = raw.indexOf('&', pos);
  }

  out += raw.slice(pos);
  return out;
}

/**
 * Linear O(n) CDATA unwrapper + single-pass entity decoder.
 * Content inside `<![CDATA[...]]>` is preserved verbatim; outside is single-pass entity-decoded.
 */
function extractXmlText(raw: string): string {
  const cdataStartMarker = '<![CDATA[';
  const cdataEndMarker = ']]>';
  let pos = 0;
  let out = '';

  while (pos < raw.length) {
    const start = raw.indexOf(cdataStartMarker, pos);
    if (start === -1) {
      out += decodeXmlEntitiesOnce(raw.slice(pos));
      break;
    }
    if (start > pos) {
      out += decodeXmlEntitiesOnce(raw.slice(pos, start));
    }
    const contentStart = start + cdataStartMarker.length;
    const end = raw.indexOf(cdataEndMarker, contentStart);
    if (end === -1) {
      out += raw.slice(contentStart);
      break;
    }
    out += raw.slice(contentStart, end);
    pos = end + cdataEndMarker.length;
  }

  return out;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function findTagCloseIndex(xml: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < xml.length; i++) {
    const ch = xml[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function findOpenTag(xml: string, tagName: string, fromIndex: number): number {
  const prefix = `<${tagName}`;
  let idx = xml.indexOf(prefix, fromIndex);
  while (idx !== -1) {
    const nextChar = xml[idx + prefix.length];
    if (isTagNameBoundary(nextChar)) {
      return idx;
    }
    idx = xml.indexOf(prefix, idx + prefix.length);
  }
  return -1;
}

const MAX_XML_ATTRIBUTES = 64;

export function parseXmlAttributes(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null);
  let i = 0;
  let attrCount = 0;
  const len = attrStr.length;

  while (i < len && attrCount < MAX_XML_ATTRIBUTES) {
    const iterStart = i;
    while (i < len && (isXmlWhitespace(attrStr[i]) || attrStr[i] === '/' || attrStr[i] === '>')) i++;
    if (i >= len) break;

    const nameStart = i;
    while (
      i < len &&
      !isXmlWhitespace(attrStr[i]) &&
      attrStr[i] !== '=' &&
      attrStr[i] !== '/' &&
      attrStr[i] !== '>'
    ) {
      i++;
    }
    const name = attrStr.slice(nameStart, i).toLowerCase();
    while (i < len && isXmlWhitespace(attrStr[i])) i++;
    if (i >= len || attrStr[i] !== '=') {
      if (i < len && (attrStr[i] === '>' || attrStr[i] === '/')) {
        i++;
      }
      if (i <= iterStart) i = iterStart + 1;
      continue;
    }
    i++; // skip '='
    while (i < len && isXmlWhitespace(attrStr[i])) i++;
    if (i >= len) break;

    const quote = attrStr[i];
    if (quote === '"' || quote === "'") {
      i++;
      const valStart = i;
      const valEnd = attrStr.indexOf(quote, valStart);
      if (valEnd === -1) break;
      if (name) {
        attrs[name] = decodeXmlEntitiesOnce(attrStr.slice(valStart, valEnd));
        attrCount++;
      }
      i = valEnd + 1;
    } else {
      const valStart = i;
      while (i < len && !isXmlWhitespace(attrStr[i]) && attrStr[i] !== '>') i++;
      if (name) {
        attrs[name] = decodeXmlEntitiesOnce(attrStr.slice(valStart, i));
        attrCount++;
      }
    }

    if (i <= iterStart) i = iterStart + 1;
  }

  return attrs;
}

/**
 * Strictly O(n) block extractor for paired XML tags.
 * If no closing tag exists after an opening tag, breaks immediately so adversarial
 * payloads with thousands of unclosed opening tags terminate in a single linear pass.
 */
function extractTagBlocks(
  xml: string,
  tagName: string
): Array<{ attrs: Record<string, string>; body: string }> {
  const results: Array<{ attrs: Record<string, string>; body: string }> = [];
  const closeMarker = `</${tagName}>`;
  const openPrefixLen = tagName.length + 1;
  let pos = 0;

  while (pos < xml.length) {
    const openIdx = findOpenTag(xml, tagName, pos);
    if (openIdx === -1) break;

    const tagClose = findTagCloseIndex(xml, openIdx + openPrefixLen);
    if (tagClose === -1) break;

    const rawHeader = xml.slice(openIdx + openPrefixLen, tagClose);
    const selfClosing = rawHeader.trimEnd().endsWith('/');
    const attrs = parseXmlAttributes(rawHeader);

    if (selfClosing) {
      results.push({ attrs, body: '' });
      pos = tagClose + 1;
      continue;
    }

    const bodyStart = tagClose + 1;
    const closeIdx = xml.indexOf(closeMarker, bodyStart);
    if (closeIdx === -1) {
      // No closing tag anywhere left in the document -> stop immediately (strict O(n))
      break;
    }

    results.push({
      attrs,
      body: xml.slice(bodyStart, closeIdx)
    });
    pos = closeIdx + closeMarker.length;
  }

  return results;
}

function extractTagAttributesList(xml: string, tagName: string): Array<Record<string, string>> {
  const results: Array<Record<string, string>> = [];
  const openPrefixLen = tagName.length + 1;
  let pos = 0;

  while (pos < xml.length) {
    const openIdx = findOpenTag(xml, tagName, pos);
    if (openIdx === -1) break;
    const tagClose = findTagCloseIndex(xml, openIdx + openPrefixLen);
    if (tagClose === -1) break;
    results.push(parseXmlAttributes(xml.slice(openIdx + openPrefixLen, tagClose)));
    pos = tagClose + 1;
  }

  return results;
}

function extractFirstTagText(xml: string, tagName: string): string | null {
  const openIdx = findOpenTag(xml, tagName, 0);
  if (openIdx === -1) return null;
  const tagClose = findTagCloseIndex(xml, openIdx + tagName.length + 1);
  if (tagClose === -1) return null;
  const rawHeader = xml.slice(openIdx + tagName.length + 1, tagClose);
  if (rawHeader.trimEnd().endsWith('/')) return null;

  const bodyStart = tagClose + 1;
  const closeIdx = xml.indexOf(`</${tagName}>`, bodyStart);
  if (closeIdx === -1) return null;

  const text = collapseWhitespace(extractXmlText(xml.slice(bodyStart, closeIdx)));
  return text.length > 0 ? text : null;
}

function extractArxivShortId(entryId: string | null): string | null {
  if (!entryId) return null;
  const marker = '/abs/';
  const idx = entryId.indexOf(marker);
  if (idx === -1) return null;
  const tail = entryId.slice(idx + marker.length).trim();
  return tail.length > 0 ? tail : null;
}

function parseArxivAtomFeed(bodyText: string, query: string, defaultOffset: number) {
  const feedOpenIdx = findOpenTag(bodyText, 'feed', 0);
  if (feedOpenIdx === -1) {
    throw new Error('arXiv response is not a valid Atom <feed>');
  }
  const feedTagClose = findTagCloseIndex(bodyText, feedOpenIdx + 5);
  if (feedTagClose === -1) {
    throw new Error('arXiv Atom <feed> tag is malformed');
  }
  const feedBodyStart = feedTagClose + 1;
  const feedEndIdx = bodyText.indexOf('</feed>', feedBodyStart);
  const feedContent =
    feedEndIdx === -1 ? bodyText.slice(feedBodyStart) : bodyText.slice(feedBodyStart, feedEndIdx);

  // Isolate feed-level header metadata from <entry>...</entry> blocks
  const firstEntryIdx = findOpenTag(feedContent, 'entry', 0);
  const feedHeader = firstEntryIdx === -1 ? feedContent : feedContent.slice(0, firstEntryIdx);

  const totalResultsText = extractFirstTagText(feedHeader, 'opensearch:totalResults');
  const startIndexText = extractFirstTagText(feedHeader, 'opensearch:startIndex');
  const total = totalResultsText !== null && /^\d+$/.test(totalResultsText) ? Number(totalResultsText) : null;
  const offset =
    startIndexText !== null && /^\d+$/.test(startIndexText) ? Number(startIndexText) : defaultOffset;

  const entrySlice = firstEntryIdx === -1 ? '' : feedContent.slice(firstEntryIdx);
  const entryBlocks = extractTagBlocks(entrySlice, 'entry');

  const papers = [];
  for (const { body } of entryBlocks) {
    const id = extractFirstTagText(body, 'id');
    const title = extractFirstTagText(body, 'title');
    const summary = extractFirstTagText(body, 'summary');

    if (id) {
      const lowerId = id.toLowerCase();
      if (
        lowerId.startsWith('http://arxiv.org/api/errors#') ||
        lowerId.startsWith('https://arxiv.org/api/errors#')
      ) {
        throw new VendorError(
          'UPSTREAM_HTTP_ERROR',
          `arXiv API returned error entry: ${summary ?? title ?? id}`
        );
      }
    }

    const authorBlocks = extractTagBlocks(body, 'author');
    const authors: string[] = [];
    for (const ab of authorBlocks.slice(0, 50)) {
      const name = extractFirstTagText(ab.body, 'name');
      if (name) authors.push(name);
    }

    const links = extractTagAttributesList(body, 'link');
    let absUrl: string | null = null;
    let pdfUrl: string | null = null;
    for (const attrs of links) {
      const href = asNullableString(attrs.href);
      if (!href) continue;
      const type = (attrs.type ?? '').trim().toLowerCase();
      const titleAttr = (attrs.title ?? '').trim().toLowerCase();
      const rel = (attrs.rel ?? '').trim().toLowerCase();
      if (pdfUrl === null && (type === 'application/pdf' || titleAttr === 'pdf')) {
        pdfUrl = href;
      } else if (absUrl === null && rel === 'alternate') {
        absUrl = href;
      }
    }

    const primaryCatAttrs = extractTagAttributesList(body, 'arxiv:primary_category');
    const primaryCategory =
      primaryCatAttrs.length > 0 ? asNullableString(primaryCatAttrs[0].term) : null;

    const categoryAttrs = extractTagAttributesList(body, 'category');
    const categories: string[] = [];
    const seenCats = new Set<string>();
    for (const attrs of categoryAttrs) {
      const term = asNullableString(attrs.term);
      if (term && !seenCats.has(term)) {
        seenCats.add(term);
        categories.push(term);
      }
    }

    papers.push({
      id,
      arxiv_id: extractArxivShortId(id),
      title,
      summary,
      authors,
      published: extractFirstTagText(body, 'published'),
      updated: extractFirstTagText(body, 'updated'),
      primary_category: primaryCategory ?? categories[0] ?? null,
      categories,
      doi: extractFirstTagText(body, 'arxiv:doi'),
      url: absUrl ?? id,
      pdf_url: pdfUrl
    });
  }

  return {
    query,
    total: total ?? papers.length,
    offset,
    returned: papers.length,
    papers
  };
}

// =========================================================================
// Registration Entry Point — 10 Wave 1D Academic & Biomedical Wrappers
// =========================================================================

export function registerAcademicHealthWrappers(registry: VendorRegistry): void {
  // 1. pubmed-search
  registry.register({
    slug: 'pubmed-search',
    name: 'PubMed Literature Search',
    provider: 'NCBI PubMed',
    description: 'Search PubMed biomedical literature via NCBI E-utilities esearch and return matching PMIDs.',
    capability: 'fact-verification',
    upstreamBaseUrl: 'https://eutils.ncbi.nlm.nih.gov',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: NCBI_RATE_LIMIT,
    cacheTtlMs: 15 * MIN_MS,
    maxRedirects: 0,
    paramsSchema: z.object({
      query: safeQueryStringSchema(500),
      limit: optionalIntWithDefault(1, 100, 20),
      offset: optionalIntWithDefault(0, 10_000, 0),
      sort: z.enum(['relevance', 'pub_date', 'Author', 'JournalName']).optional()
    }),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 500, description: 'PubMed search query' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        offset: { type: 'integer', minimum: 0, maximum: 10000, default: 0 },
        sort: { type: 'string', enum: ['relevance', 'pub_date', 'Author', 'JournalName'] }
      },
      required: ['query']
    },
    buildRequest: (params) => {
      const url = new URL('/entrez/eutils/esearch.fcgi', 'https://eutils.ncbi.nlm.nih.gov');
      url.searchParams.set('db', 'pubmed');
      url.searchParams.set('term', params.query);
      url.searchParams.set('retmax', String(params.limit));
      if (params.offset > 0) {
        url.searchParams.set('retstart', String(params.offset));
      }
      if (params.sort) {
        url.searchParams.set('sort', params.sort);
      }
      url.searchParams.set('retmode', 'json');
      url.searchParams.set('tool', '402index-router');
      url.searchParams.set('email', MAILTO_EMAIL);
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    prepareFetch: attachNcbiApiKey,
    parseResponse: (_res, bodyText, params) => {
      const data = parseJsonObject(bodyText, 'PubMed esearch');
      const er = isPlainObject(data.esearchresult) ? data.esearchresult : null;
      if (!er) {
        throw new Error('PubMed esearch payload missing esearchresult object');
      }
      if (typeof er.ERROR === 'string' && er.ERROR.trim().length > 0) {
        throw new Error('PubMed esearch reported an upstream query error');
      }
      const pmids = Array.isArray(er.idlist)
        ? er.idlist.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        : [];
      return {
        query: params?.query ?? asNullableString(er.querytranslation) ?? '',
        query_translation: asNullableString(er.querytranslation),
        total: asOptionalNumber(er.count) ?? pmids.length,
        offset: asOptionalNumber(er.retstart) ?? params?.offset ?? 0,
        returned: pmids.length,
        pmids
      };
    }
  });

  // 2. pubmed-summary
  registry.register({
    slug: 'pubmed-summary',
    name: 'PubMed Article Summaries',
    provider: 'NCBI PubMed',
    description: 'Fetch PubMed article metadata summaries for 1-50 PMIDs via NCBI E-utilities esummary.',
    capability: 'fact-verification',
    upstreamBaseUrl: 'https://eutils.ncbi.nlm.nih.gov',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: NCBI_RATE_LIMIT,
    cacheTtlMs: HOUR_MS,
    maxRedirects: 0,
    paramsSchema: z.object({
      pmids: pmidsSchema
    }),
    inputSchema: {
      type: 'object',
      properties: {
        pmids: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50 }],
          description: '1 to 50 numeric PubMed IDs (comma-separated string or string array)'
        }
      },
      required: ['pmids']
    },
    buildRequest: ({ pmids }) => {
      const url = new URL('/entrez/eutils/esummary.fcgi', 'https://eutils.ncbi.nlm.nih.gov');
      url.searchParams.set('db', 'pubmed');
      url.searchParams.set('id', pmids.join(','));
      url.searchParams.set('retmode', 'json');
      url.searchParams.set('tool', '402index-router');
      url.searchParams.set('email', MAILTO_EMAIL);
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    prepareFetch: attachNcbiApiKey,
    parseResponse: (_res, bodyText, params) => {
      const data = parseJsonObject(bodyText, 'PubMed esummary');
      const result = isPlainObject(data.result) ? data.result : null;
      if (!result) {
        throw new Error('PubMed esummary payload missing result object');
      }

      const uidList = Array.isArray(result.uids)
        ? result.uids.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        : (params?.pmids ?? Object.keys(result).filter((k) => k !== 'uids'));

      const articles: Array<Record<string, unknown>> = [];
      const errors: Array<{ pmid: string; error: string }> = [];

      for (const uid of uidList) {
        const item = result[uid];
        if (!isPlainObject(item)) {
          errors.push({ pmid: uid, error: 'missing summary record' });
          continue;
        }
        if (typeof item.error === 'string' && item.error.trim().length > 0) {
          errors.push({
            pmid: asNullableString(item.uid) ?? uid,
            error: item.error.trim()
          });
          continue;
        }

        const pmid = asNullableString(item.uid) ?? uid;
        const authors = Array.isArray(item.authors)
          ? item.authors
              .filter(isPlainObject)
              .map((a) => asNullableString(a.name))
              .filter((name): name is string => name !== null)
              .slice(0, 50)
          : [];

        let doi: string | null = null;
        let pmcId: string | null = null;
        if (Array.isArray(item.articleids)) {
          for (const aid of item.articleids) {
            if (!isPlainObject(aid)) continue;
            const idType = typeof aid.idtype === 'string' ? aid.idtype.toLowerCase() : '';
            const val = asNullableString(aid.value);
            if (!val) continue;
            if (idType === 'doi' && doi === null) doi = val;
            else if (idType === 'pmc' && pmcId === null) pmcId = val;
          }
        }

        articles.push({
          pmid,
          title: asNullableString(item.title),
          journal: asNullableString(item.fulljournalname) ?? asNullableString(item.source),
          source: asNullableString(item.source),
          pub_date: asNullableString(item.pubdate),
          epub_date: asNullableString(item.epubdate),
          volume: asNullableString(item.volume),
          issue: asNullableString(item.issue),
          pages: asNullableString(item.pages),
          authors,
          doi,
          pmc_id: pmcId,
          pub_types: stringList(item.pubtype, 20),
          url: `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(pmid)}/`
        });
      }

      return {
        requested_count: params?.pmids.length ?? uidList.length,
        count: articles.length,
        error_count: errors.length,
        articles,
        errors
      };
    }
  });

  // 3. arxiv-search
  registry.register({
    slug: 'arxiv-search',
    name: 'arXiv Paper Search',
    provider: 'arXiv',
    description: 'Search arXiv preprints and scholarly papers via the arXiv Atom API.',
    capability: 'fact-verification',
    upstreamBaseUrl: 'https://export.arxiv.org',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: ARXIV_RATE_LIMIT,
    cacheTtlMs: 15 * MIN_MS,
    maxRedirects: 0,
    paramsSchema: z.object({
      query: safeQueryStringSchema(500),
      limit: optionalIntWithDefault(1, 50, 10),
      offset: optionalIntWithDefault(0, 1_000, 0),
      sort_by: z.enum(['relevance', 'lastUpdatedDate', 'submittedDate']).optional(),
      sort_order: z.enum(['ascending', 'descending']).optional()
    }),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 500, description: 'arXiv search_query expression' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
        offset: { type: 'integer', minimum: 0, maximum: 1000, default: 0 },
        sort_by: { type: 'string', enum: ['relevance', 'lastUpdatedDate', 'submittedDate'] },
        sort_order: { type: 'string', enum: ['ascending', 'descending'] }
      },
      required: ['query']
    },
    buildRequest: (params) => {
      const url = new URL('/api/query', 'https://export.arxiv.org');
      url.searchParams.set('search_query', params.query);
      url.searchParams.set('start', String(params.offset));
      url.searchParams.set('max_results', String(params.limit));
      if (params.sort_by) {
        url.searchParams.set('sortBy', params.sort_by);
      }
      if (params.sort_order) {
        url.searchParams.set('sortOrder', params.sort_order);
      }
      return {
        url: url.toString(),
        headers: { Accept: 'application/atom+xml, application/xml, text/xml' }
      };
    },
    parseResponse: (_res, bodyText, params) =>
      parseArxivAtomFeed(bodyText, params?.query ?? '', params?.offset ?? 0)
  });

  // 4. openalex-works-search
  registry.register({
    slug: 'openalex-works-search',
    name: 'OpenAlex Works Search',
    provider: 'OpenAlex',
    description: 'Search scholarly works in OpenAlex with compact field projection and citation metadata.',
    capability: 'fact-verification',
    upstreamBaseUrl: 'https://api.openalex.org',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: OPENALEX_RATE_LIMIT,
    cacheTtlMs: 15 * MIN_MS,
    maxRedirects: 0,
    paramsSchema: z.object({
      query: safeQueryStringSchema(500),
      limit: optionalIntWithDefault(1, 50, 10),
      page: optionalIntWithDefault(1, 100, 1),
      sort: z
        .enum(['relevance_score:desc', 'cited_by_count:desc', 'publication_date:desc', 'publication_date:asc'])
        .optional()
    }),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 500 },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
        page: { type: 'integer', minimum: 1, maximum: 100, default: 1 },
        sort: {
          type: 'string',
          enum: ['relevance_score:desc', 'cited_by_count:desc', 'publication_date:desc', 'publication_date:asc']
        }
      },
      required: ['query']
    },
    buildRequest: (params) => {
      const url = new URL('/works', 'https://api.openalex.org');
      url.searchParams.set('search', params.query);
      url.searchParams.set('per-page', String(params.limit));
      url.searchParams.set('page', String(params.page));
      if (params.sort) {
        url.searchParams.set('sort', params.sort);
      }
      url.searchParams.set('select', OPENALEX_SELECT);
      url.searchParams.set('mailto', MAILTO_EMAIL);
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse: (_res, bodyText, params) => {
      const data = parseJsonObject(bodyText, 'OpenAlex works search');
      if (!Array.isArray(data.results)) {
        throw new Error('OpenAlex works search payload missing results array');
      }
      const meta = isPlainObject(data.meta) ? data.meta : null;
      const limit = params?.limit ?? 10;
      const works = data.results.filter(isPlainObject).slice(0, limit).map(normalizeOpenAlexWork);
      return {
        query: params?.query ?? '',
        total: asOptionalNumber(meta?.count) ?? works.length,
        page: asOptionalNumber(meta?.page) ?? params?.page ?? 1,
        returned: works.length,
        works
      };
    }
  });

  // 5. openalex-work-by-doi
  registry.register({
    slug: 'openalex-work-by-doi',
    name: 'OpenAlex Work Lookup by DOI',
    provider: 'OpenAlex',
    description: 'Look up a scholarly work in OpenAlex by DOI with compact metadata and citation count.',
    capability: 'fact-verification',
    upstreamBaseUrl: 'https://api.openalex.org',
    httpMethod: 'GET',
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: OPENALEX_RATE_LIMIT,
    cacheTtlMs: HOUR_MS,
    maxRedirects: 0,
    acceptedStatuses: [404],
    paramsSchema: z.object({
      doi: doiSchema
    }),
    inputSchema: {
      type: 'object',
      properties: {
        doi: { type: 'string', maxLength: 256, description: 'DOI starting with 10.<registrant>/<suffix>' }
      },
      required: ['doi']
    },
    buildRequest: ({ doi }) => {
      const encodedDoi = doi.split('/').map(encodeURIComponent).join('/');
      const url = new URL('/works/https://doi.org/' + encodedDoi, 'https://api.openalex.org');
      url.searchParams.set('select', OPENALEX_SELECT);
      url.searchParams.set('mailto', MAILTO_EMAIL);
      if (
        url.origin !== 'https://api.openalex.org' ||
        !url.pathname.startsWith('/works/https://doi.org/10.') ||
        url.pathname.includes('..') ||
        url.hash !== ''
      ) {
        throw new VendorError('VALIDATION_ERROR', 'Constructed OpenAlex DOI URL failed safety guard');
      }
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse: (res, bodyText, params) => {
      if (res.status === 404) {
        return {
          found: false,
          doi: params?.doi ?? null,
          status_code: 404
        };
      }
      const data = parseJsonObject(bodyText, 'OpenAlex work lookup');
      return {
        found: true,
        ...normalizeOpenAlexWork(data)
      };
    }
  });

  // 6. crossref-doi-lookup
  registry.register({
    slug: 'crossref-doi-lookup',
    name: 'Crossref DOI Metadata Lookup',
    provider: 'Crossref',
    description: 'Retrieve authoritative bibliographic metadata for a DOI from the Crossref REST API.',
    capability: 'fact-verification',
    upstreamBaseUrl: 'https://api.crossref.org',
    httpMethod: 'GET',
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: CROSSREF_RATE_LIMIT,
    cacheTtlMs: HOUR_MS,
    maxRedirects: 0,
    acceptedStatuses: [404],
    paramsSchema: z.object({
      doi: doiSchema
    }),
    inputSchema: {
      type: 'object',
      properties: {
        doi: { type: 'string', maxLength: 256, description: 'DOI starting with 10.<registrant>/<suffix>' }
      },
      required: ['doi']
    },
    buildRequest: ({ doi }) => {
      const url = new URL('/works/' + encodeURIComponent(doi), 'https://api.crossref.org');
      url.searchParams.set('mailto', MAILTO_EMAIL);
      if (
        url.origin !== 'https://api.crossref.org' ||
        !url.pathname.startsWith('/works/10.') ||
        url.pathname.includes('..') ||
        url.hash !== ''
      ) {
        throw new VendorError('VALIDATION_ERROR', 'Constructed Crossref DOI URL failed safety guard');
      }
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse: (res, bodyText, params) => {
      if (res.status === 404) {
        return {
          found: false,
          doi: params?.doi ?? null,
          status_code: 404
        };
      }
      const data = parseJsonObject(bodyText, 'Crossref DOI lookup');
      const msg = isPlainObject(data.message) ? data.message : null;
      if (!msg) {
        throw new Error('Crossref response missing message object');
      }

      const firstString = (raw: unknown): string | null => {
        if (!Array.isArray(raw)) return null;
        for (const item of raw) {
          const s = asNullableString(item);
          if (s !== null) return s;
        }
        return null;
      };

      const authors: Array<{
        name: string;
        given: string | null;
        family: string | null;
        is_organization: boolean;
        orcid: string | null;
      }> = [];
      if (Array.isArray(msg.author)) {
        for (const rawAuthor of msg.author.slice(0, 50)) {
          if (!isPlainObject(rawAuthor)) continue;
          const given = asNullableString(rawAuthor.given);
          const family = asNullableString(rawAuthor.family);
          const orgName = asNullableString(rawAuthor.name);
          const isOrg = !given && !family && orgName !== null;
          const displayName = given || family ? [given, family].filter(Boolean).join(' ') : orgName;
          if (!displayName) continue;
          authors.push({
            name: displayName,
            given,
            family,
            is_organization: isOrg,
            orcid: asNullableString(rawAuthor.ORCID)
          });
        }
      }

      let issuedDate: string | null = null;
      let publishedYear: number | null = null;
      const issuedObj = isPlainObject(msg.issued) ? msg.issued : null;
      const dateParts = issuedObj && Array.isArray(issuedObj['date-parts']) ? issuedObj['date-parts'] : null;
      if (dateParts && Array.isArray(dateParts[0])) {
        const firstParts = dateParts[0];
        const y = typeof firstParts[0] === 'number' && Number.isInteger(firstParts[0]) && firstParts[0] > 0 ? firstParts[0] : null;
        const m = typeof firstParts[1] === 'number' && Number.isInteger(firstParts[1]) && firstParts[1] >= 1 && firstParts[1] <= 12 ? firstParts[1] : null;
        const d = typeof firstParts[2] === 'number' && Number.isInteger(firstParts[2]) && firstParts[2] >= 1 && firstParts[2] <= 31 ? firstParts[2] : null;
        if (y !== null) {
          publishedYear = y;
          if (m !== null && d !== null) {
            issuedDate = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
          } else if (m !== null) {
            issuedDate = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`;
          } else {
            issuedDate = String(y).padStart(4, '0');
          }
        }
      }

      return {
        found: true,
        doi: asNullableString(msg.DOI) ?? params?.doi ?? null,
        title: firstString(msg.title),
        subtitle: firstString(msg.subtitle),
        type: asNullableString(msg.type),
        publisher: asNullableString(msg.publisher),
        container_title: firstString(msg['container-title']),
        authors,
        issued_date: issuedDate,
        published_year: publishedYear,
        is_referenced_by_count: asOptionalNumber(msg['is-referenced-by-count']),
        reference_count: asOptionalNumber(msg['reference-count']),
        issn: stringList(msg.ISSN, 10),
        url: asNullableString(msg.URL)
      };
    }
  });

  // 7. openfda-drug-events
  registry.register({
    slug: 'openfda-drug-events',
    name: 'OpenFDA Drug Adverse Events',
    provider: 'OpenFDA',
    description: 'Search FDA FAERS drug adverse event reports via the OpenFDA API.',
    capability: 'data-api',
    upstreamBaseUrl: 'https://api.fda.gov',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: OPENFDA_RATE_LIMIT,
    cacheTtlMs: 15 * MIN_MS,
    maxRedirects: 0,
    acceptedStatuses: [404],
    paramsSchema: z.object({
      query: safeQueryStringSchema(500),
      limit: optionalIntWithDefault(1, 25, 10),
      skip: optionalIntWithDefault(0, 5_000, 0)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 500, description: 'OpenFDA search expression' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 },
        skip: { type: 'integer', minimum: 0, maximum: 5000, default: 0 }
      },
      required: ['query']
    },
    buildRequest: (params) => {
      const url = new URL('/drug/event.json', 'https://api.fda.gov');
      url.searchParams.set('search', params.query);
      url.searchParams.set('limit', String(params.limit));
      if (params.skip > 0) {
        url.searchParams.set('skip', String(params.skip));
      }
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse: (res, bodyText, params) => {
      if (res.status === 404) {
        return handleOpenFda404(bodyText);
      }
      const data = parseJsonObject(bodyText, 'OpenFDA drug events');
      if (!Array.isArray(data.results)) {
        throw new Error('OpenFDA drug events payload missing results array');
      }
      const meta = isPlainObject(data.meta) ? data.meta : null;
      const metaResults = meta && isPlainObject(meta.results) ? meta.results : null;
      const limit = params?.limit ?? 10;

      const results = data.results
        .filter(isPlainObject)
        .slice(0, limit)
        .map((r) => {
          const patient = isPlainObject(r.patient) ? r.patient : null;
          const reactions =
            patient && Array.isArray(patient.reaction)
              ? patient.reaction
                  .filter(isPlainObject)
                  .map((rx) => asNullableString(rx.reactionmeddrapt))
                  .filter((x): x is string => x !== null)
                  .slice(0, 20)
              : [];
          const drugs =
            patient && Array.isArray(patient.drug)
              ? patient.drug
                  .filter(isPlainObject)
                  .slice(0, 20)
                  .map((d) => {
                    const openfda = isPlainObject(d.openfda) ? d.openfda : null;
                    return {
                      medicinalproduct: asNullableString(d.medicinalproduct),
                      drugcharacterization: asNullableString(d.drugcharacterization),
                      brand_names: stringList(openfda?.brand_name, 5),
                      generic_names: stringList(openfda?.generic_name, 5)
                    };
                  })
              : [];

          return {
            safetyreportid: asNullableString(r.safetyreportid),
            receivedate: asNullableString(r.receivedate),
            serious:
              asNullableString(r.serious) ??
              (typeof r.serious === 'number' && Number.isFinite(r.serious) ? String(r.serious) : null),
            seriousnessdeath: r.seriousnessdeath === '1' || r.seriousnessdeath === 1,
            occurcountry: asNullableString(r.occurcountry),
            patient_sex: asNullableString(patient?.patientsex),
            reactions,
            drugs
          };
        });

      return {
        total: asOptionalNumber(metaResults?.total) ?? results.length,
        returned: results.length,
        results
      };
    }
  });

  // 8. openfda-drug-labels
  registry.register({
    slug: 'openfda-drug-labels',
    name: 'OpenFDA Drug Product Labels',
    provider: 'OpenFDA',
    description: 'Search FDA structured product labeling (SPL) for prescription and OTC drugs via OpenFDA.',
    capability: 'data-api',
    upstreamBaseUrl: 'https://api.fda.gov',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: OPENFDA_RATE_LIMIT,
    cacheTtlMs: HOUR_MS,
    maxBytes: 8 * 1024 * 1024,
    maxRedirects: 0,
    acceptedStatuses: [404],
    paramsSchema: z.object({
      query: safeQueryStringSchema(500),
      limit: optionalIntWithDefault(1, 25, 5),
      skip: optionalIntWithDefault(0, 5_000, 0)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 500, description: 'OpenFDA drug label search expression' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 5 },
        skip: { type: 'integer', minimum: 0, maximum: 5000, default: 0 }
      },
      required: ['query']
    },
    buildRequest: (params) => {
      const url = new URL('/drug/label.json', 'https://api.fda.gov');
      url.searchParams.set('search', params.query);
      url.searchParams.set('limit', String(params.limit));
      if (params.skip > 0) {
        url.searchParams.set('skip', String(params.skip));
      }
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse: (res, bodyText, params) => {
      if (res.status === 404) {
        return handleOpenFda404(bodyText);
      }
      const data = parseJsonObject(bodyText, 'OpenFDA drug labels');
      if (!Array.isArray(data.results)) {
        throw new Error('OpenFDA drug labels payload missing results array');
      }
      const meta = isPlainObject(data.meta) ? data.meta : null;
      const metaResults = meta && isPlainObject(meta.results) ? meta.results : null;
      const limit = params?.limit ?? 5;

      const results = data.results
        .filter(isPlainObject)
        .slice(0, limit)
        .map((r) => {
          const openfda = isPlainObject(r.openfda) ? r.openfda : null;
          return {
            id: asNullableString(r.id),
            set_id: asNullableString(r.set_id),
            effective_time: asNullableString(r.effective_time),
            brand_names: stringList(openfda?.brand_name, 10),
            generic_names: stringList(openfda?.generic_name, 10),
            manufacturer_names: stringList(openfda?.manufacturer_name, 5),
            product_types: stringList(openfda?.product_type, 5),
            routes: stringList(openfda?.route, 10),
            boxed_warning: truncateSplField(r.boxed_warning, 1000),
            indications_and_usage: truncateSplField(r.indications_and_usage, 1000),
            dosage_and_administration: truncateSplField(r.dosage_and_administration, 1000),
            contraindications: truncateSplField(r.contraindications, 1000),
            warnings: truncateSplField(r.warnings ?? r.warnings_and_cautions, 1000),
            adverse_reactions: truncateSplField(r.adverse_reactions, 1000),
            active_ingredient: truncateSplField(r.active_ingredient, 500)
          };
        });

      return {
        total: asOptionalNumber(metaResults?.total) ?? results.length,
        returned: results.length,
        results
      };
    }
  });

  // 9. who-gho-indicators
  registry.register({
    slug: 'who-gho-indicators',
    name: 'WHO GHO Health Indicators Search',
    provider: 'WHO GHO',
    description: 'Search World Health Organization Global Health Observatory (GHO) indicator codes and definitions.',
    capability: 'data-api',
    upstreamBaseUrl: 'https://ghoapi.azureedge.net',
    httpMethod: 'GET',
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: WHO_GHO_RATE_LIMIT,
    cacheTtlMs: 6 * HOUR_MS,
    maxRedirects: 0,
    paramsSchema: z.object({
      query: safeQueryStringSchema(200),
      limit: optionalIntWithDefault(1, 100, 25)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 200, description: 'Indicator name substring' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 }
      },
      required: ['query']
    },
    buildRequest: ({ query, limit }) => {
      const escaped = query.replace(/'/g, "''").toLowerCase();
      const url = new URL('/api/Indicator', 'https://ghoapi.azureedge.net');
      url.searchParams.set('$filter', `contains(tolower(IndicatorName),'${escaped}')`);
      url.searchParams.set('$top', String(limit));
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse: (_res, bodyText, params) => {
      const data = parseJsonObject(bodyText, 'WHO GHO indicators');
      if (!Array.isArray(data.value)) {
        throw new Error('WHO GHO indicators payload missing value array');
      }
      const limit = params?.limit ?? 25;
      const indicators = data.value
        .filter(isPlainObject)
        .slice(0, limit)
        .map((item) => ({
          code: asNullableString(item.IndicatorCode),
          name: asNullableString(item.IndicatorName),
          language: asNullableString(item.Language)
        }));
      return {
        query: params?.query ?? '',
        count: indicators.length,
        indicators
      };
    }
  });

  // 10. who-gho-data
  registry.register({
    slug: 'who-gho-data',
    name: 'WHO GHO Indicator Data',
    provider: 'WHO GHO',
    description: 'Retrieve World Health Organization Global Health Observatory (GHO) observations by indicator code.',
    capability: 'data-api',
    upstreamBaseUrl: 'https://ghoapi.azureedge.net',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: WHO_GHO_RATE_LIMIT,
    cacheTtlMs: HOUR_MS,
    maxRedirects: 0,
    acceptedStatuses: [404],
    paramsSchema: z.object({
      indicator_code: z
        .string()
        .refine((s) => !CONTROL_CHARS_RE.test(s), 'indicator_code must not contain ASCII control characters')
        .transform((s) => s.trim())
        .pipe(
          z
            .string()
            .regex(WHO_INDICATOR_CODE_RE, 'indicator_code must match ^[A-Za-z0-9_]{2,64}$')
        ),
      country: z
        .preprocess(
          (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
          z.string().regex(ISO3_COUNTRY_RE, 'country must be a 3-letter ISO-3 country code')
        )
        .optional(),
      year: z.preprocess((val) => {
        if (val === undefined) return undefined;
        if (typeof val === 'string' && /^\d{4}$/.test(val.trim())) return Number(val.trim());
        return val;
      }, z.number().int().min(1900).max(2100).optional()),
      limit: optionalIntWithDefault(1, 100, 50)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        indicator_code: { type: 'string', pattern: '^[A-Za-z0-9_]{2,64}$' },
        country: { type: 'string', pattern: '^[A-Za-z]{3}$', description: 'Optional ISO-3 SpatialDim filter' },
        year: { type: 'integer', minimum: 1900, maximum: 2100 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 }
      },
      required: ['indicator_code']
    },
    buildRequest: (params) => {
      const url = new URL('/api/' + encodeURIComponent(params.indicator_code), 'https://ghoapi.azureedge.net');
      const filters: string[] = [];
      if (params.country) {
        filters.push(`SpatialDim eq '${params.country}'`);
      }
      if (params.year !== undefined) {
        filters.push(`TimeDim eq ${params.year}`);
      }
      if (filters.length > 0) {
        url.searchParams.set('$filter', filters.join(' and '));
      }
      url.searchParams.set('$top', String(params.limit));
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse: (res, bodyText, params) => {
      if (res.status === 404) {
        return {
          found: false,
          indicator_code: params?.indicator_code ?? null,
          status_code: 404
        };
      }
      const data = parseJsonObject(bodyText, 'WHO GHO indicator data');
      if (!Array.isArray(data.value)) {
        throw new Error('WHO GHO indicator data payload missing value array');
      }
      const limit = params?.limit ?? 50;
      const observations = data.value
        .filter(isPlainObject)
        .slice(0, limit)
        .map((row) => ({
          id: asOptionalNumber(row.Id),
          indicator_code: asNullableString(row.IndicatorCode) ?? params?.indicator_code ?? null,
          spatial_dim_type: asNullableString(row.SpatialDimType),
          spatial_dim: asNullableString(row.SpatialDim),
          time_dim_type: asNullableString(row.TimeDimType),
          time_dim:
            typeof row.TimeDim === 'number' && Number.isFinite(row.TimeDim)
              ? row.TimeDim
              : typeof row.TimeDim === 'string' && /^\d{4}$/.test(row.TimeDim.trim())
                ? Number(row.TimeDim.trim())
                : asNullableString(row.TimeDim),
          dim1_type: asNullableString(row.Dim1Type),
          dim1: asNullableString(row.Dim1),
          dim2_type: asNullableString(row.Dim2Type),
          dim2: asNullableString(row.Dim2),
          dim3_type: asNullableString(row.Dim3Type),
          dim3: asNullableString(row.Dim3),
          numeric_value: asOptionalNumber(row.NumericValue),
          value:
            asNullableString(row.Value) ??
            (typeof row.Value === 'number' && Number.isFinite(row.Value) ? String(row.Value) : null),
          low: asOptionalNumber(row.Low),
          high: asOptionalNumber(row.High),
          date: asNullableString(row.Date)
        }));

      return {
        found: true,
        indicator_code: params?.indicator_code ?? null,
        count: observations.length,
        observations
      };
    }
  });
}
