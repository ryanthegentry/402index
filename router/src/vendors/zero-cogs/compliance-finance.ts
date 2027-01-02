import { z } from 'zod';
import { DEFAULT_USER_AGENT, VendorError } from '../safe-fetch.js';
import type { ParsedUpstreamResponseMeta, VendorRegistry } from '../registry.js';

// =========================================================================
// Shared Validation & Normalization Helpers
// =========================================================================

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SEC_CIK_RE = /^\d{1,10}$/;
const SEC_ACCESSION_RE = /^\d+(?:-\d+)+$/;
const SEC_PRIMARY_DOC_UNSAFE_RE = /[\\?#\x00-\x1f\x7f]/;
const ALL_ZEROS_RE = /^0+$/;
const SEC_FORM_RE = /^[A-Za-z0-9/ -]{1,20}$/;
const SEC_TAXONOMY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SEC_TAG_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const FRED_SERIES_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const CENSUS_DATASET_RE = /^[a-z0-9_-]+(?:\/[a-z0-9_-]+){0,3}$/;
const CENSUS_UNSAFE_RE = /\.\.|%|\\|\?|#/;
const CENSUS_VAR_RE = /^[A-Za-z0-9_]{1,64}$/;
const CENSUS_FOR_RE = /^[a-zA-Z0-9_ ]+:(?:\*|[a-zA-Z0-9_,]+)$/;
const CENSUS_IN_RE =
  /^[a-zA-Z0-9_ ]+:(?:\*|[a-zA-Z0-9_,]+)(?:\s+[a-zA-Z0-9_ ]+:(?:\*|[a-zA-Z0-9_,]+)){0,4}$/;
const LEI_RE = /^[0-9A-Z]{20}$/;
const VAT_NUMBER_RE = /^[0-9A-Z]{2,15}$/;
const IBAN_RE = /^[A-Z]{2}[0-9]{2}[0-9A-Z]{11,30}$/;

const EU_VIES_COUNTRY_CODES = [
  'AT',
  'BE',
  'BG',
  'CY',
  'CZ',
  'DE',
  'DK',
  'EE',
  'EL',
  'ES',
  'FI',
  'FR',
  'HR',
  'HU',
  'IE',
  'IT',
  'LT',
  'LU',
  'LV',
  'MT',
  'NL',
  'PL',
  'PT',
  'RO',
  'SE',
  'SI',
  'SK',
  'XI'
] as const;

const EU_VIES_COUNTRY_SET = new Set<string>(EU_VIES_COUNTRY_CODES);
const SEC_DATE_RANGES = ['all', 'custom', '10y', '5y', '1y', '30d'] as const;
const OFAC_SDN_TYPES = ['individual', 'entity', 'vessel', 'aircraft'] as const;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function asNullableString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isValidCalendarDate(val: string): boolean {
  if (!ISO_DATE_RE.test(val)) return false;
  const [yStr, mStr, dStr] = val.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function optionalDateSchema(fieldName: string) {
  return z.preprocess(
    (val) => (typeof val === 'string' ? val.trim() : val),
    z
      .string()
      .refine((v) => isValidCalendarDate(v), `${fieldName} must be a valid YYYY-MM-DD calendar date`)
      .optional()
  );
}

function intInRangeSchema(min: number, max: number) {
  return z.preprocess((val) => {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (/^\d+$/.test(trimmed)) return Number(trimmed);
    }
    return val;
  }, z.number().int().min(min).max(max));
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

const secCikSchema = z.preprocess(
  (val) => (typeof val === 'string' ? val.trim() : val),
  z
    .string()
    .regex(SEC_CIK_RE, 'cik must be 1-10 numeric digits')
    .refine((v) => !ALL_ZEROS_RE.test(v), 'cik must not be all zeros')
    .transform((v) => v.padStart(10, '0'))
);

const optionalSecFormsSchema = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((val, ctx) => {
    if (val === undefined) return undefined;
    const rawTokens = typeof val === 'string' ? val.split(',') : val;
    const cleaned: string[] = [];
    for (const token of rawTokens) {
      const trimmed = token.trim().toUpperCase();
      if (!trimmed || !SEC_FORM_RE.test(trimmed)) {
        ctx.addIssue({
          code: 'custom',
          message: `Invalid SEC form code "${token}"`
        });
        return z.NEVER;
      }
      cleaned.push(trimmed);
    }
    if (cleaned.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'forms must contain at least one valid form code' });
      return z.NEVER;
    }
    return cleaned;
  });

const censusVarsSchema = z
  .union([z.string(), z.array(z.string())])
  .transform((val, ctx) => {
    const rawTokens = typeof val === 'string' ? val.split(',') : val;
    const cleaned: string[] = [];
    for (const token of rawTokens) {
      const trimmed = token.trim();
      if (!trimmed || !CENSUS_VAR_RE.test(trimmed)) {
        ctx.addIssue({
          code: 'custom',
          message: `Invalid Census variable name "${token}"`
        });
        return z.NEVER;
      }
      cleaned.push(trimmed);
    }
    if (cleaned.length < 1 || cleaned.length > 50) {
      ctx.addIssue({
        code: 'custom',
        message: 'vars must contain between 1 and 50 variable names'
      });
      return z.NEVER;
    }
    return cleaned;
  });

function parseJsonObject(bodyText: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(bodyText);
  if (!isPlainObject(parsed)) {
    throw new Error(`${label} response must be a JSON object`);
  }
  return parsed;
}

function normalizeSecCikValue(raw: unknown, fallback?: string): string {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) {
    return String(raw).padStart(10, '0');
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{1,10}$/.test(trimmed)) {
      return trimmed.padStart(10, '0');
    }
  }
  return fallback ?? '';
}

function buildSecFilingUrls(
  cik: string | null | undefined,
  accessionNumber: string | null,
  primaryDocument: string | null
): { document_url: string | null; index_url: string | null } {
  if (!cik || !SEC_CIK_RE.test(cik)) {
    return { document_url: null, index_url: null };
  }
  const cikInt = Number(cik);
  if (!Number.isSafeInteger(cikInt) || cikInt <= 0) {
    return { document_url: null, index_url: null };
  }
  if (!accessionNumber || !SEC_ACCESSION_RE.test(accessionNumber)) {
    return { document_url: null, index_url: null };
  }

  const accNoDashes = accessionNumber.replace(/-/g, '');
  const baseDir = `https://www.sec.gov/Archives/edgar/data/${cikInt}/${accNoDashes}`;
  const index_url = `${baseDir}/${accessionNumber}-index.htm`;

  if (primaryDocument === null || SEC_PRIMARY_DOC_UNSAFE_RE.test(primaryDocument)) {
    return { document_url: null, index_url };
  }
  const segments = primaryDocument.split('/');
  if (segments.length === 0 || segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return { document_url: null, index_url };
  }
  const encodedPath = segments.map((seg) => encodeURIComponent(seg)).join('/');
  return {
    document_url: `${baseDir}/${encodedPath}`,
    index_url
  };
}

function compactSecUnits(rawUnits: unknown, maxPointsPerUnit: number): Record<string, unknown[]> {
  if (!isPlainObject(rawUnits)) return {};
  const out: Record<string, unknown[]> = {};
  for (const [unitName, points] of Object.entries(rawUnits)) {
    if (!Array.isArray(points)) continue;
    const sorted = [...points].sort((a, b) => {
      const aObj = isPlainObject(a) ? a : {};
      const bObj = isPlainObject(b) ? b : {};
      const aKey = String(aObj.end ?? aObj.filed ?? '');
      const bKey = String(bObj.end ?? bObj.filed ?? '');
      return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
    });
    out[unitName] =
      sorted.length > maxPointsPerUnit ? sorted.slice(sorted.length - maxPointsPerUnit) : sorted;
  }
  return out;
}

function normalizeViesText(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (trimmed.length === 0 || trimmed === '---') return null;
  return trimmed;
}

function extractGleifRecordSummary(record: unknown) {
  if (!isPlainObject(record) || !isPlainObject(record.attributes)) {
    throw new Error('Malformed GLEIF LEI record');
  }
  const attrs = record.attributes;
  const entity = isPlainObject(attrs.entity) ? attrs.entity : {};
  const registration = isPlainObject(attrs.registration) ? attrs.registration : {};
  const legalAddr = isPlainObject(entity.legalAddress) ? entity.legalAddress : null;
  const legalNameObj = isPlainObject(entity.legalName) ? entity.legalName : null;

  return {
    lei: asNullableString(attrs.lei) ?? asNullableString(record.id),
    legalName: asNullableString(legalNameObj?.name) ?? asNullableString(entity.legalName),
    status: asNullableString(entity.status),
    registrationStatus: asNullableString(registration.status),
    jurisdiction: asNullableString(entity.jurisdiction),
    country: asNullableString(legalAddr?.country),
    legalAddress: legalAddr
      ? {
          addressLines: Array.isArray(legalAddr.addressLines)
            ? legalAddr.addressLines.filter((x): x is string => typeof x === 'string')
            : [],
          city: asNullableString(legalAddr.city),
          region: asNullableString(legalAddr.region),
          country: asNullableString(legalAddr.country),
          postalCode: asNullableString(legalAddr.postalCode)
        }
      : null,
    bic: Array.isArray(attrs.bic) ? attrs.bic.filter((x): x is string => typeof x === 'string') : [],
    nextRenewalDate: asNullableString(registration.nextRenewalDate)
  };
}

// =========================================================================
// OFAC SDN RFC-4180 CSV Parser & Deterministic Screening Index
// =========================================================================

const OFAC_IGNORED_TOKENS = new Set<string>([
  // Corporate / legal suffixes
  'inc',
  'incorporated',
  'corp',
  'corporation',
  'llc',
  'llp',
  'ltd',
  'limited',
  'plc',
  'sa',
  'sarl',
  'gmbh',
  'ag',
  'nv',
  'bv',
  'co',
  'company',
  'holdings',
  'group',
  'international',
  'intl',
  'enterprises',
  'services',
  'trading',
  'bank',
  'trust',
  'fz',
  'fze',
  'fzco',
  'pte',
  'ooo',
  'zao',
  'oao',
  'jsc',
  'pjsc',
  'srl',
  'spa',
  'oy',
  'ab',
  'as',
  'kk',
  'cv',
  'lp',
  'pc',
  'pa',
  // Stopwords
  'the',
  'of',
  'and',
  'for',
  'de',
  'la',
  'el',
  'al'
]);

function extractCoreTokens(tokens: readonly string[]): {
  coreTokens: string[];
  usedFallback: boolean;
} {
  const filtered = tokens.filter((tok) => !OFAC_IGNORED_TOKENS.has(tok));
  if (filtered.length > 0) {
    return { coreTokens: filtered, usedFallback: false };
  }
  return { coreTokens: [...tokens], usedFallback: true };
}

interface OfacSdnRecord {
  readonly ent_num: string;
  readonly ent_num_int: number;
  readonly name: string;
  readonly sdn_type: string;
  readonly program: string;
  readonly normName: string;
  readonly sortedTokensStr: string;
  readonly coreNormName: string;
  readonly paddedCoreNorm: string;
  readonly coreSortedTokensStr: string;
  readonly coreTokenSet: ReadonlySet<string>;
  readonly usedFallback: boolean;
}

function normalizeScreeningText(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function parseRfc4180Csv(input: string): string[][] {
  // Strip UTF-8 BOM and trailing Ctrl-Z (\x1a) EOF markers used in OFAC SDN.CSV
  let text = input;
  if (text.startsWith('\uFEFF')) text = text.slice(1);
  text = text.replace(/[\x1a\s]+$/, '');

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (i + 1 < text.length && text[i + 1] === '\n') {
        i += 1;
      }
      row.push(field);
      field = '';
      if (row.some((c) => c.trim().length > 0)) {
        rows.push(row);
      }
      row = [];
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      if (row.some((c) => c.trim().length > 0)) {
        rows.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim().length > 0)) {
      rows.push(row);
    }
  }

  return rows;
}

function parseOfacSdnDataset(
  _response: ParsedUpstreamResponseMeta,
  bodyText: string
): readonly OfacSdnRecord[] {
  const trimmedStart = bodyText.replace(/^\uFEFF/, '').trimStart();
  if (trimmedStart.length === 0 || trimmedStart.startsWith('<')) {
    throw new Error('OFAC SDN payload is empty or HTML');
  }

  const rows = parseRfc4180Csv(bodyText);
  if (rows.length === 0) {
    throw new Error('OFAC SDN CSV contains no rows');
  }

  // SDN.CSV is headerless; skip row 0 only if column 0 is non-numeric (optional header)
  const startIdx = /^\d+$/.test((rows[0][0] ?? '').trim()) ? 0 : 1;
  const records: OfacSdnRecord[] = [];

  for (let i = startIdx; i < rows.length; i++) {
    const cols = rows[i];
    if (cols.length < 4) continue;
    const entNum = (cols[0] ?? '').trim();
    if (!/^\d+$/.test(entNum)) continue;
    const name = (cols[1] ?? '').trim();
    if (!name) continue;

    const rawType = (cols[2] ?? '').trim().toLowerCase();
    const sdnType = rawType === '' || rawType === '-0-' ? 'entity' : rawType;
    const rawProgram = (cols[3] ?? '').trim();
    const program = rawProgram === '-0-' ? '' : rawProgram;

    const normName = normalizeScreeningText(name);
    const tokens = normName ? normName.split(' ') : [];
    const sortedTokensStr = [...tokens].sort().join(' ');
    const { coreTokens, usedFallback } = extractCoreTokens(tokens);
    const coreNormName = coreTokens.join(' ');
    const paddedCoreNorm = ` ${coreNormName} `;
    const coreSortedTokensStr = [...coreTokens].sort().join(' ');
    const coreTokenSet = Object.freeze(new Set(coreTokens));

    records.push(
      Object.freeze({
        ent_num: entNum,
        ent_num_int: Number(entNum),
        name,
        sdn_type: sdnType,
        program,
        normName,
        sortedTokensStr,
        coreNormName,
        paddedCoreNorm,
        coreSortedTokensStr,
        coreTokenSet,
        usedFallback
      })
    );
  }

  if (records.length === 0) {
    throw new Error('OFAC SDN CSV yielded 0 valid records');
  }

  return Object.freeze(records);
}

interface OfacQueryParams {
  name: string;
  type?: (typeof OFAC_SDN_TYPES)[number];
  limit: number;
}

function queryOfacSdnDataset(dataset: unknown, params: OfacQueryParams) {
  const records = dataset as readonly OfacSdnRecord[];
  const normQuery = normalizeScreeningText(params.name);
  if (!normQuery) {
    return {
      query: params.name,
      matched: false,
      match_count: 0,
      matches: [],
      potential_matches: []
    };
  }

  const qTokens = normQuery.split(' ');
  const qSorted = [...qTokens].sort().join(' ');
  const { coreTokens: qCoreTokens, usedFallback: queryUsedFallback } = extractCoreTokens(qTokens);
  const qCoreNorm = qCoreTokens.join(' ');
  const qPaddedCoreNorm = ` ${qCoreNorm} `;
  const qCoreSorted = [...qCoreTokens].sort().join(' ');
  const qCoreTokenSet = new Set(qCoreTokens);

  type ScoredMatch = {
    ent_num: string;
    ent_num_int: number;
    name: string;
    sdn_type: string;
    program: string;
    score: number;
    rankScore: number;
  };

  const confirmedScored: ScoredMatch[] = [];
  const potentialScored: ScoredMatch[] = [];

  for (const rec of records) {
    if (params.type && rec.sdn_type !== params.type) continue;
    if (!rec.normName) continue;

    let score = 0;
    let rankScore: number | undefined;

    if (rec.normName === normQuery) {
      score = 1;
    } else if (rec.sortedTokensStr === qSorted) {
      score = 0.95;
    } else if (!queryUsedFallback && !rec.usedFallback) {
      if (rec.coreNormName === qCoreNorm) {
        score = 1;
      } else if (rec.coreSortedTokensStr === qCoreSorted) {
        score = 0.95;
      } else {
        let overlap = 0;
        for (const tok of qCoreTokenSet) {
          if (rec.coreTokenSet.has(tok)) overlap += 1;
        }
        if (overlap === 0) continue;

        const qInRec = qCoreNorm.length >= 4 && rec.paddedCoreNorm.includes(qPaddedCoreNorm);
        const recInQ = rec.coreNormName.length >= 4 && qPaddedCoreNorm.includes(rec.paddedCoreNorm);
        if (qInRec || recInQ) {
          const ratio =
            Math.min(qCoreNorm.length, rec.coreNormName.length) /
            Math.max(qCoreNorm.length, rec.coreNormName.length);
          score = Math.max(score, 0.65 + 0.27 * ratio);
        }

        const union = qCoreTokenSet.size + rec.coreTokenSet.size - overlap;
        const jaccard = overlap / union;
        const coverage = overlap / qCoreTokenSet.size;
        const tokenScore = Math.min(0.89, 0.5 * jaccard + 0.5 * coverage);
        score = Math.max(score, tokenScore);

        rankScore = score;
        if (overlap < 2 && (qCoreTokenSet.size >= 2 || rec.coreTokenSet.size >= 2) && score > 0.45) {
          score = 0.45 + (score - 0.45) * (0.24 / 0.55);
        }
      }
    }

    const rounded = Math.min(1, Math.max(0, Math.round(score * 10_000) / 10_000));
    if (rounded >= 0.7) {
      confirmedScored.push({
        ent_num: rec.ent_num,
        ent_num_int: rec.ent_num_int,
        name: rec.name,
        sdn_type: rec.sdn_type,
        program: rec.program,
        score: rounded,
        rankScore: rankScore ?? score
      });
    } else if (rounded >= 0.45) {
      potentialScored.push({
        ent_num: rec.ent_num,
        ent_num_int: rec.ent_num_int,
        name: rec.name,
        sdn_type: rec.sdn_type,
        program: rec.program,
        score: rounded,
        rankScore: rankScore ?? score
      });
    }
  }

  const sortScored = (a: ScoredMatch, b: ScoredMatch) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.rankScore !== a.rankScore) return b.rankScore - a.rankScore;
    if (
      Number.isFinite(a.ent_num_int) &&
      Number.isFinite(b.ent_num_int) &&
      a.ent_num_int !== b.ent_num_int
    ) {
      return a.ent_num_int - b.ent_num_int;
    }
    return a.ent_num < b.ent_num ? -1 : a.ent_num > b.ent_num ? 1 : 0;
  };

  confirmedScored.sort(sortScored);
  potentialScored.sort(sortScored);

  const toMatch = (m: ScoredMatch) => ({
    ent_num: m.ent_num,
    name: m.name,
    sdn_type: m.sdn_type,
    program: m.program,
    score: m.score
  });

  const matches = confirmedScored.slice(0, params.limit).map(toMatch);
  const potential_matches = potentialScored.slice(0, params.limit).map(toMatch);

  return {
    query: params.name,
    matched: matches.length > 0,
    match_count: matches.length,
    matches,
    potential_matches
  };
}

// =========================================================================
// Registration Function — 11 Wave 1A Compliance, Finance & Macro Wrappers
// =========================================================================

export function registerComplianceFinanceWrappers(registry: VendorRegistry): void {
  // 1. sec-edgar-submissions
  registry.register({
    slug: 'sec-edgar-submissions',
    name: 'SEC EDGAR Company Submissions',
    provider: 'SEC EDGAR',
    description: 'Fetch SEC EDGAR company metadata and recent filings by CIK.',
    capability: 'financial-filings',
    upstreamBaseUrl: 'https://data.sec.gov',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    cacheTtlMs: 900_000,
    maxBytes: 8 * 1024 * 1024,
    rateLimit: { bucketKey: 'sec.gov', requestsPerSecond: 8, burst: 4, minIntervalMs: 125 },
    paramsSchema: z.object({
      cik: secCikSchema,
      forms: optionalSecFormsSchema,
      limit: optionalIntWithDefault(1, 100, 25)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        cik: { type: 'string', description: 'SEC Central Index Key (1-10 numeric digits)' },
        forms: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Optional SEC form filter (e.g. "10-K,10-Q" or ["10-K"])'
        },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 }
      },
      required: ['cik']
    },
    buildRequest: (params) => ({
      url: `https://data.sec.gov/submissions/CIK${encodeURIComponent(params.cik)}.json`,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        Accept: 'application/json'
      }
    }),
    parseResponse: (_res, bodyText, params) => {
      const data = parseJsonObject(bodyText, 'SEC submissions');
      const filingsObj = isPlainObject(data.filings) ? data.filings : {};
      const recent = isPlainObject(filingsObj.recent) ? filingsObj.recent : {};

      const accessionNumbers = Array.isArray(recent.accessionNumber) ? recent.accessionNumber : [];
      const formsArr = Array.isArray(recent.form) ? recent.form : [];
      const filingDates = Array.isArray(recent.filingDate) ? recent.filingDate : [];
      const reportDates = Array.isArray(recent.reportDate) ? recent.reportDate : [];
      const primaryDocs = Array.isArray(recent.primaryDocument) ? recent.primaryDocument : [];
      const primaryDocDescs = Array.isArray(recent.primaryDocDescription)
        ? recent.primaryDocDescription
        : [];

      const cik = normalizeSecCikValue(data.cik, params?.cik);
      const rowCount = Math.max(accessionNumbers.length, formsArr.length, filingDates.length);
      const allowedForms = params?.forms ? new Set(params.forms.map((f) => f.toUpperCase())) : null;
      const matchedFilings: {
        accessionNumber: string | null;
        form: string | null;
        filingDate: string | null;
        reportDate: string | null;
        primaryDocument: string | null;
        primaryDocDescription: string | null;
        document_url: string | null;
        index_url: string | null;
      }[] = [];

      for (let i = 0; i < rowCount; i++) {
        const form = asNullableString(formsArr[i]);
        if (allowedForms && (!form || !allowedForms.has(form.toUpperCase()))) {
          continue;
        }
        const accessionNumber = asNullableString(accessionNumbers[i]);
        const primaryDocument = asNullableString(primaryDocs[i]);
        const { document_url, index_url } = buildSecFilingUrls(cik, accessionNumber, primaryDocument);
        matchedFilings.push({
          accessionNumber,
          form,
          filingDate: asNullableString(filingDates[i]),
          reportDate: asNullableString(reportDates[i]),
          primaryDocument,
          primaryDocDescription: asNullableString(primaryDocDescs[i]),
          document_url,
          index_url
        });
      }

      const limit = params?.limit ?? 25;
      const recentFilings = matchedFilings.slice(0, limit);

      return {
        cik,
        name: asNullableString(data.name),
        entityType: asNullableString(data.entityType),
        sic: asNullableString(data.sic),
        sicDescription: asNullableString(data.sicDescription),
        tickers: Array.isArray(data.tickers)
          ? data.tickers.filter((x): x is string => typeof x === 'string')
          : [],
        exchanges: Array.isArray(data.exchanges)
          ? data.exchanges.filter((x): x is string => typeof x === 'string')
          : [],
        ein: asNullableString(data.ein),
        fiscalYearEnd: asNullableString(data.fiscalYearEnd),
        stateOfIncorporation: asNullableString(data.stateOfIncorporation),
        totalRecentFilings: matchedFilings.length,
        count: recentFilings.length,
        recentFilings
      };
    }
  });

  // 2. sec-edgar-company-facts
  registry.register({
    slug: 'sec-edgar-company-facts',
    name: 'SEC EDGAR Company XBRL Facts',
    provider: 'SEC EDGAR',
    description: 'Fetch compacted SEC EDGAR XBRL company facts or a single company concept by CIK.',
    capability: 'financial-filings',
    upstreamBaseUrl: 'https://data.sec.gov',
    httpMethod: 'GET',
    priceUsd: 0.02,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    cacheTtlMs: 3_600_000,
    maxBytes: 20 * 1024 * 1024,
    acceptedStatuses: [404],
    rateLimit: { bucketKey: 'sec.gov', requestsPerSecond: 8, burst: 4, minIntervalMs: 125 },
    paramsSchema: z.object({
      cik: secCikSchema,
      taxonomy: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim() : v),
        z.string().regex(SEC_TAXONOMY_RE, 'Invalid SEC taxonomy').optional()
      ),
      tag: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim() : v),
        z.string().regex(SEC_TAG_RE, 'Invalid SEC XBRL tag').optional()
      ),
      limit: optionalIntWithDefault(1, 100, 25)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        cik: { type: 'string', description: 'SEC Central Index Key (1-10 numeric digits)' },
        taxonomy: { type: 'string', description: 'Optional XBRL taxonomy (e.g. us-gaap, dei)' },
        tag: { type: 'string', description: 'Optional XBRL tag (e.g. Revenues)' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 }
      },
      required: ['cik']
    },
    buildRequest: (params) => {
      const url =
        params.taxonomy && params.tag
          ? `https://data.sec.gov/api/xbrl/companyconcept/CIK${encodeURIComponent(params.cik)}/${encodeURIComponent(params.taxonomy)}/${encodeURIComponent(params.tag)}.json`
          : `https://data.sec.gov/api/xbrl/companyfacts/CIK${encodeURIComponent(params.cik)}.json`;
      return {
        url,
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Accept: 'application/json'
        }
      };
    },
    parseResponse: (res, bodyText, params) => {
      if (res.status === 404) {
        if (params?.taxonomy && params?.tag) {
          return {
            found: false,
            cik: normalizeSecCikValue(undefined, params.cik),
            taxonomy: params.taxonomy,
            tag: params.tag,
            message: 'Issuer does not report this taxonomy/tag; omit tag to list available tags.'
          };
        }
        throw new VendorError('UPSTREAM_HTTP_ERROR', 'Upstream returned HTTP 404', { status: 404 });
      }
      const data = parseJsonObject(bodyText, 'SEC company facts');
      const limit = params?.limit ?? 25;
      const cik = normalizeSecCikValue(data.cik, params?.cik);
      const entityName = asNullableString(data.entityName);

      // Single-concept payload (companyconcept endpoint)
      if (isPlainObject(data.units) && !isPlainObject(data.facts)) {
        const taxonomy = asNullableString(data.taxonomy) ?? params?.taxonomy ?? null;
        const tag = asNullableString(data.tag) ?? params?.tag ?? null;
        const fact = {
          taxonomy: taxonomy ?? '',
          tag: tag ?? '',
          label: asNullableString(data.label),
          description: asNullableString(data.description),
          units: compactSecUnits(data.units, limit)
        };
        return {
          cik,
          entityName,
          taxonomy: params?.taxonomy ?? taxonomy,
          tag: params?.tag ?? tag,
          factCount: 1,
          truncated: false,
          facts: [fact]
        };
      }

      if (!isPlainObject(data.facts)) {
        throw new Error('SEC company facts payload missing facts/units object');
      }

      const allFacts: {
        taxonomy: string;
        tag: string;
        label: string | null;
        description: string | null;
        units: Record<string, unknown[]>;
      }[] = [];
      let totalMatching = 0;

      for (const [taxName, taxBody] of Object.entries(data.facts)) {
        if (params?.taxonomy && taxName !== params.taxonomy) continue;
        if (!isPlainObject(taxBody)) continue;
        for (const [tagName, tagBody] of Object.entries(taxBody)) {
          if (params?.tag && tagName !== params.tag) continue;
          if (!isPlainObject(tagBody)) continue;
          totalMatching += 1;
          if (allFacts.length < limit) {
            allFacts.push({
              taxonomy: taxName,
              tag: tagName,
              label: asNullableString(tagBody.label),
              description: asNullableString(tagBody.description),
              units: compactSecUnits(tagBody.units, 20)
            });
          }
        }
      }

      return {
        cik,
        entityName,
        taxonomy: params?.taxonomy ?? null,
        tag: params?.tag ?? null,
        factCount: allFacts.length,
        truncated: totalMatching > limit,
        facts: allFacts
      };
    }
  });

  // 3. sec-edgar-fulltext-search
  registry.register({
    slug: 'sec-edgar-fulltext-search',
    name: 'SEC EDGAR Full-Text Filing Search',
    provider: 'SEC EDGAR',
    description: 'Search SEC EDGAR full-text index (EFTS) across filings.',
    capability: 'financial-filings',
    upstreamBaseUrl: 'https://efts.sec.gov',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    cacheTtlMs: 600_000,
    maxBytes: 4 * 1024 * 1024,
    rateLimit: { bucketKey: 'sec.gov', requestsPerSecond: 8, burst: 4, minIntervalMs: 125 },
    paramsSchema: z
      .object({
        q: z.preprocess(
          (v) => (typeof v === 'string' ? v.trim() : v),
          z.string().min(1, 'q is required').max(300, 'q must be <= 300 chars')
        ),
        forms: optionalSecFormsSchema,
        dateRange: z.enum(SEC_DATE_RANGES).optional(),
        startdt: optionalDateSchema('startdt'),
        enddt: optionalDateSchema('enddt'),
        limit: optionalIntWithDefault(1, 50, 20)
      })
      .superRefine((val, ctx) => {
        if (val.startdt && val.enddt && val.startdt > val.enddt) {
          ctx.addIssue({ code: 'custom', message: 'startdt must not be after enddt' });
        }
      }),
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', minLength: 1, maxLength: 300 },
        forms: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        dateRange: { type: 'string', enum: [...SEC_DATE_RANGES] },
        startdt: { type: 'string', format: 'date' },
        enddt: { type: 'string', format: 'date' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 }
      },
      required: ['q']
    },
    buildRequest: (params) => {
      const url = new URL('/LATEST/search-index', 'https://efts.sec.gov');
      url.searchParams.set('q', params.q);
      if (params.forms && params.forms.length > 0) {
        url.searchParams.set('forms', params.forms.join(','));
      }
      if (params.dateRange) {
        url.searchParams.set('dateRange', params.dateRange);
      }
      if (params.startdt) {
        url.searchParams.set('startdt', params.startdt);
      }
      if (params.enddt) {
        url.searchParams.set('enddt', params.enddt);
      }
      return {
        url: url.toString(),
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Accept: 'application/json'
        }
      };
    },
    parseResponse: (_res, bodyText, params) => {
      const data = parseJsonObject(bodyText, 'SEC EFTS search');
      const hitsWrapper = isPlainObject(data.hits) ? data.hits : null;
      if (!hitsWrapper || !Array.isArray(hitsWrapper.hits)) {
        throw new Error('SEC EFTS search payload missing hits array');
      }

      const rawTotal = hitsWrapper.total;
      const total =
        typeof rawTotal === 'number'
          ? rawTotal
          : isPlainObject(rawTotal) && typeof rawTotal.value === 'number'
            ? rawTotal.value
            : hitsWrapper.hits.length;

      const limit = params?.limit ?? 20;
      const hits = hitsWrapper.hits.slice(0, limit).map((item) => {
        const hit = isPlainObject(item) ? item : {};
        const src = isPlainObject(hit._source) ? hit._source : {};
        const displayNames = Array.isArray(src.display_names) ? src.display_names : [];
        const ciks = Array.isArray(src.ciks) ? src.ciks : [];
        return {
          id: asNullableString(hit._id),
          entityName:
            asNullableString(displayNames[0]) ??
            asNullableString(src.entity_name),
          cik: asNullableString(ciks[0]) ?? asNullableString(src.cik),
          form: asNullableString(src.form),
          filedAt: asNullableString(src.file_date) ?? asNullableString(src.filed_at),
          periodEnding: asNullableString(src.period_ending),
          fileDescription:
            asNullableString(src.file_description) ?? asNullableString(src.file_type)
        };
      });

      return {
        query: params?.q ?? '',
        total,
        count: hits.length,
        hits
      };
    }
  });

  // 4. fred-series-observations
  registry.register({
    slug: 'fred-series-observations',
    name: 'FRED Economic Series Observations',
    provider: 'FRED',
    description: 'Fetch keyless Federal Reserve Economic Data (FRED) time series via fredgraph.csv.',
    capability: 'finance-pricing',
    upstreamBaseUrl: 'https://fred.stlouisfed.org',
    httpMethod: 'GET',
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    cacheTtlMs: 3_600_000,
    maxBytes: 4 * 1024 * 1024,
    rateLimit: { requestsPerSecond: 2, burst: 4, minIntervalMs: 500 },
    paramsSchema: z
      .object({
        series_id: z.preprocess(
          (v) => (typeof v === 'string' ? v.trim() : v),
          z.string().regex(FRED_SERIES_RE, 'series_id must match ^[A-Za-z0-9_.-]{1,64}$')
        ),
        start_date: optionalDateSchema('start_date'),
        end_date: optionalDateSchema('end_date'),
        limit: optionalIntWithDefault(1, 5000, 1000)
      })
      .superRefine((val, ctx) => {
        if (val.start_date && val.end_date && val.start_date > val.end_date) {
          ctx.addIssue({ code: 'custom', message: 'start_date must not be after end_date' });
        }
      }),
    inputSchema: {
      type: 'object',
      properties: {
        series_id: { type: 'string', pattern: '^[A-Za-z0-9_.-]{1,64}$' },
        start_date: { type: 'string', format: 'date' },
        end_date: { type: 'string', format: 'date' },
        limit: { type: 'integer', minimum: 1, maximum: 5000, default: 1000 }
      },
      required: ['series_id']
    },
    buildRequest: (params) => {
      const url = new URL('/graph/fredgraph.csv', 'https://fred.stlouisfed.org');
      url.searchParams.set('id', params.series_id);
      return {
        url: url.toString(),
        headers: { Accept: 'text/csv, text/plain' }
      };
    },
    parseResponse: (_res, bodyText, params) => {
      const cleaned = bodyText.replace(/^\uFEFF/, '');
      const trimmedStart = cleaned.trimStart();
      if (trimmedStart.length === 0 || trimmedStart.startsWith('<')) {
        throw new Error('FRED response is empty or HTML instead of CSV');
      }

      const lines = cleaned
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (lines.length === 0) {
        throw new Error('FRED CSV is empty');
      }

      const headerCols = lines[0].split(',').map((c) => c.trim());
      const dateColHeader = (headerCols[0] ?? '').toLowerCase();
      if (
        headerCols.length < 2 ||
        (dateColHeader !== 'observation_date' && dateColHeader !== 'date')
      ) {
        throw new Error('FRED CSV header must start with observation_date or DATE');
      }

      const allObs: { date: string; value: number }[] = [];
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split(',');
        if (cols.length < 2) continue;
        const date = cols[0].trim();
        const rawVal = cols[1].trim();
        if (!ISO_DATE_RE.test(date)) continue;
        if (rawVal === '' || rawVal === '.') continue;
        const num = Number(rawVal);
        if (!Number.isFinite(num)) continue;
        if (params?.start_date && date < params.start_date) continue;
        if (params?.end_date && date > params.end_date) continue;
        allObs.push({ date, value: num });
      }

      allObs.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      const limit = params?.limit ?? 1000;
      const observations = allObs.length > limit ? allObs.slice(allObs.length - limit) : allObs;

      return {
        series_id: params?.series_id ?? headerCols[1],
        count: observations.length,
        observations
      };
    }
  });

  // 5. us-census-acs-query
  registry.register({
    slug: 'us-census-acs-query',
    name: 'US Census ACS Data Query',
    provider: 'US Census Bureau',
    description: 'Query US Census Bureau American Community Survey (ACS) datasets.',
    capability: 'data-api',
    upstreamBaseUrl: 'https://api.census.gov',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    cacheTtlMs: 86_400_000,
    maxBytes: 4 * 1024 * 1024,
    rateLimit: { requestsPerSecond: 2, burst: 4, minIntervalMs: 500 },
    paramsSchema: z.object({
      year: intInRangeSchema(2009, 2030),
      dataset: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim() : v),
        z
          .string()
          .refine((v) => !CENSUS_UNSAFE_RE.test(v), 'dataset contains disallowed path characters')
          .transform((v) => v.toLowerCase())
          .pipe(
            z
              .string()
              .regex(CENSUS_DATASET_RE, 'dataset must be 1-4 lowercase alphanumeric/dash/underscore path segments')
          )
      ),
      vars: censusVarsSchema,
      for: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim() : v),
        z
          .string()
          .max(128, 'for clause must be <= 128 chars')
          .pipe(z.string().regex(CENSUS_FOR_RE, 'Invalid Census geography for clause'))
      ),
      in: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim() : v),
        z
          .string()
          .max(256, 'in clause must be <= 256 chars')
          .pipe(z.string().regex(CENSUS_IN_RE, 'Invalid Census geography in clause'))
          .optional()
      )
    }),
    inputSchema: {
      type: 'object',
      properties: {
        year: { type: 'integer', minimum: 2009, maximum: 2030 },
        dataset: { type: 'string', description: 'ACS dataset path, e.g. acs/acs5' },
        vars: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        for: { type: 'string', description: 'Geography filter, e.g. state:* or county:*' },
        in: { type: 'string', description: 'Optional parent geography filter, e.g. state:06' }
      },
      required: ['year', 'dataset', 'vars', 'for']
    },
    buildRequest: (params) => {
      const expectedPath = `/data/${params.year}/${params.dataset}`;
      const url = new URL(expectedPath, 'https://api.census.gov');
      if (url.pathname !== expectedPath || !url.pathname.startsWith(`/data/${params.year}/`)) {
        throw new VendorError('VALIDATION_ERROR', 'Constructed Census path failed safety guard');
      }
      url.searchParams.set('get', params.vars.join(','));
      url.searchParams.set('for', params.for);
      if (params.in) {
        url.searchParams.set('in', params.in);
      }
      return {
        url: url.toString(),
        headers: { Accept: 'application/json' }
      };
    },
    prepareFetch: (req) => {
      const apiKey = process.env.CENSUS_API_KEY?.trim();
      if (!apiKey) return req;
      const url = new URL(req.url);
      url.searchParams.set('key', apiKey);
      return { ...req, url: url.toString() };
    },
    parseResponse: (res, bodyText, params) => {
      if (res.status === 204) {
        return {
          year: params?.year ?? null,
          dataset: params?.dataset ?? null,
          variables: params?.vars ?? [],
          count: 0,
          rows: []
        };
      }

      const parsed: unknown = JSON.parse(bodyText);
      if (
        !Array.isArray(parsed) ||
        parsed.length === 0 ||
        !Array.isArray(parsed[0]) ||
        !parsed[0].every((h) => typeof h === 'string')
      ) {
        throw new Error('US Census response must be a 2D JSON array with string header row');
      }

      const header = parsed[0] as string[];
      const rows: Record<string, unknown>[] = [];
      for (let i = 1; i < parsed.length; i++) {
        const rawRow = parsed[i];
        if (!Array.isArray(rawRow)) {
          throw new Error('US Census data row is not an array');
        }
        const obj: Record<string, unknown> = {};
        for (let j = 0; j < header.length; j++) {
          obj[header[j]] = rawRow[j] ?? null;
        }
        rows.push(obj);
      }

      return {
        year: params?.year ?? null,
        dataset: params?.dataset ?? null,
        variables: header,
        count: rows.length,
        rows
      };
    }
  });

  // 6. gleif-lei-lookup
  registry.register({
    slug: 'gleif-lei-lookup',
    name: 'GLEIF LEI Record Lookup',
    provider: 'GLEIF',
    description: 'Look up a Legal Entity Identifier (LEI) record via the public GLEIF API.',
    capability: 'compliance-kyb',
    upstreamBaseUrl: 'https://api.gleif.org',
    httpMethod: 'GET',
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    cacheTtlMs: 21_600_000,
    rateLimit: { bucketKey: 'api.gleif.org', requestsPerSecond: 1, burst: 2, minIntervalMs: 1000 },
    paramsSchema: z.object({
      lei: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, '').toUpperCase() : v),
        z.string().regex(LEI_RE, 'lei must be a 20-character alphanumeric Legal Entity Identifier')
      )
    }),
    inputSchema: {
      type: 'object',
      properties: {
        lei: { type: 'string', pattern: '^[0-9A-Z]{20}$' }
      },
      required: ['lei']
    },
    buildRequest: (params) => ({
      url: `https://api.gleif.org/api/v1/lei-records/${encodeURIComponent(params.lei)}`,
      headers: { Accept: 'application/vnd.api+json' }
    }),
    parseResponse: (_res, bodyText) => {
      const data = parseJsonObject(bodyText, 'GLEIF LEI lookup');
      return extractGleifRecordSummary(data.data);
    }
  });

  // 7. gleif-lei-search
  registry.register({
    slug: 'gleif-lei-search',
    name: 'GLEIF LEI Entity Search',
    provider: 'GLEIF',
    description: 'Search GLEIF Legal Entity Identifier records by entity legal name.',
    capability: 'compliance-kyb',
    upstreamBaseUrl: 'https://api.gleif.org',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    cacheTtlMs: 3_600_000,
    rateLimit: { bucketKey: 'api.gleif.org', requestsPerSecond: 1, burst: 2, minIntervalMs: 1000 },
    paramsSchema: z.object({
      query: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim() : v),
        z.string().min(1, 'query is required').max(200, 'query must be <= 200 chars')
      ),
      limit: optionalIntWithDefault(1, 50, 10)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 200 },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 }
      },
      required: ['query']
    },
    buildRequest: (params) => {
      const url = new URL('/api/v1/lei-records', 'https://api.gleif.org');
      url.searchParams.set('filter[entity.legalName]', params.query);
      url.searchParams.set('page[size]', String(params.limit));
      return {
        url: url.toString(),
        headers: { Accept: 'application/vnd.api+json' }
      };
    },
    parseResponse: (_res, bodyText, params) => {
      const data = parseJsonObject(bodyText, 'GLEIF LEI search');
      if (!Array.isArray(data.data)) {
        throw new Error('GLEIF LEI search payload missing data array');
      }
      const limit = params?.limit ?? 10;
      const records = data.data.slice(0, limit).map((item) => {
        const s = extractGleifRecordSummary(item);
        return {
          lei: s.lei,
          legalName: s.legalName,
          status: s.status,
          registrationStatus: s.registrationStatus,
          jurisdiction: s.jurisdiction,
          country: s.country,
          bic: s.bic
        };
      });
      return {
        query: params?.query ?? '',
        count: records.length,
        records
      };
    }
  });

  // 8. eu-vies-vat-check
  registry.register({
    slug: 'eu-vies-vat-check',
    name: 'EU VIES VAT Number Validation',
    provider: 'European Commission VIES',
    description: 'Validate an EU or Northern Ireland (XI) VAT number via the European Commission VIES REST API.',
    capability: 'compliance-payments',
    upstreamBaseUrl: 'https://ec.europa.eu',
    httpMethod: 'POST',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    cacheTtlMs: 3_600_000,
    rateLimit: { requestsPerSecond: 1, burst: 2, minIntervalMs: 1000 },
    paramsSchema: z.object({
      countryCode: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
        z
          .string()
          .refine(
            (v): v is (typeof EU_VIES_COUNTRY_CODES)[number] => EU_VIES_COUNTRY_SET.has(v),
            'countryCode must be a valid 2-letter EU VIES prefix (including EL and XI)'
          )
      ),
      vatNumber: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim().replace(/[\s.-]+/g, '').toUpperCase() : v),
        z.string().regex(VAT_NUMBER_RE, 'vatNumber must be 2-15 alphanumeric characters')
      )
    }),
    inputSchema: {
      type: 'object',
      properties: {
        countryCode: { type: 'string', enum: [...EU_VIES_COUNTRY_CODES] },
        vatNumber: { type: 'string', pattern: '^[0-9A-Z]{2,15}$' }
      },
      required: ['countryCode', 'vatNumber']
    },
    buildRequest: (params) => ({
      url: 'https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        countryCode: params.countryCode,
        vatNumber: params.vatNumber
      })
    }),
    parseResponse: (_res, bodyText, params) => {
      const data = parseJsonObject(bodyText, 'EU VIES');
      if (data.actionSucceed === false) {
        throw new Error('EU VIES returned actionSucceed=false');
      }
      if (Array.isArray(data.errorWrappers) && data.errorWrappers.length > 0) {
        throw new Error('EU VIES returned errorWrappers');
      }
      if (typeof data.valid !== 'boolean') {
        throw new Error('EU VIES response missing boolean valid field');
      }
      return {
        valid: data.valid,
        countryCode: asNullableString(data.countryCode) ?? params?.countryCode ?? null,
        vatNumber: asNullableString(data.vatNumber) ?? params?.vatNumber ?? null,
        name: normalizeViesText(data.name),
        address: normalizeViesText(data.address),
        requestDate: asNullableString(data.requestDate)
      };
    }
  });

  // 9. openiban-validate
  registry.register({
    slug: 'openiban-validate',
    name: 'OpenIBAN Bank Account Validation',
    provider: 'OpenIBAN',
    description: 'Validate an IBAN and retrieve bank code and BIC metadata via OpenIBAN.',
    capability: 'compliance-payments',
    upstreamBaseUrl: 'https://openiban.com',
    httpMethod: 'GET',
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    cacheTtlMs: 86_400_000,
    rateLimit: { requestsPerSecond: 2, burst: 4, minIntervalMs: 500 },
    paramsSchema: z.object({
      iban: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, '').toUpperCase() : v),
        z.string().regex(IBAN_RE, 'iban must match ^[A-Z]{2}[0-9]{2}[0-9A-Z]{11,30}$')
      )
    }),
    inputSchema: {
      type: 'object',
      properties: {
        iban: { type: 'string', pattern: '^[A-Z]{2}[0-9]{2}[0-9A-Z]{11,30}$' }
      },
      required: ['iban']
    },
    buildRequest: (params) => {
      const url = new URL(`/validate/${encodeURIComponent(params.iban)}`, 'https://openiban.com');
      url.searchParams.set('getBIC', 'true');
      url.searchParams.set('validateBankCode', 'true');
      return {
        url: url.toString(),
        headers: { Accept: 'application/json' }
      };
    },
    parseResponse: (_res, bodyText, params) => {
      const data = parseJsonObject(bodyText, 'OpenIBAN');
      if (typeof data.valid !== 'boolean') {
        throw new Error('OpenIBAN response missing boolean valid field');
      }
      const rawBank = isPlainObject(data.bankData) ? data.bankData : null;
      const bankData =
        rawBank &&
        (asNullableString(rawBank.bankCode) !== null ||
          asNullableString(rawBank.name) !== null ||
          asNullableString(rawBank.zip) !== null ||
          asNullableString(rawBank.city) !== null ||
          asNullableString(rawBank.bic) !== null)
          ? {
              bankCode: asNullableString(rawBank.bankCode),
              name: asNullableString(rawBank.name),
              zip: asNullableString(rawBank.zip),
              city: asNullableString(rawBank.city),
              bic: asNullableString(rawBank.bic)
            }
          : null;
      const messages = Array.isArray(data.messages)
        ? data.messages.filter((m): m is string => typeof m === 'string')
        : [];
      return {
        valid: data.valid,
        iban: asNullableString(data.iban) ?? params?.iban ?? '',
        bankData,
        messages
      };
    }
  });

  // 10. fr-annuaire-entreprises
  registry.register({
    slug: 'fr-annuaire-entreprises',
    name: 'France Annuaire des Entreprises Search',
    provider: 'Annuaire des Entreprises (France)',
    description: 'Search French registered businesses (SIREN/SIRET/NAF) via Annuaire des Entreprises.',
    capability: 'compliance-kyb',
    upstreamBaseUrl: 'https://recherche-entreprises.api.gouv.fr',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    cacheTtlMs: 3_600_000,
    rateLimit: { requestsPerSecond: 5, burst: 5, minIntervalMs: 200 },
    paramsSchema: z.object({
      query: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim() : v),
        z.string().min(1, 'query is required').max(200, 'query must be <= 200 chars')
      ),
      limit: optionalIntWithDefault(1, 25, 10)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 200 },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 }
      },
      required: ['query']
    },
    buildRequest: (params) => {
      const url = new URL('/search', 'https://recherche-entreprises.api.gouv.fr');
      url.searchParams.set('q', params.query);
      url.searchParams.set('per_page', String(params.limit));
      return {
        url: url.toString(),
        headers: { Accept: 'application/json' }
      };
    },
    parseResponse: (_res, bodyText, params) => {
      const data = parseJsonObject(bodyText, 'France Annuaire des Entreprises');
      if (!Array.isArray(data.results)) {
        throw new Error('France Annuaire payload missing results array');
      }
      const limit = params?.limit ?? 10;
      const companies = data.results.slice(0, limit).map((item) => {
        const rec = isPlainObject(item) ? item : {};
        const siege = isPlainObject(rec.siege) ? rec.siege : {};
        return {
          siren: asNullableString(rec.siren),
          siret: asNullableString(siege.siret) ?? asNullableString(rec.siret),
          legalName:
            asNullableString(rec.nom_complet) ?? asNullableString(rec.nom_raison_sociale),
          status: asNullableString(rec.etat_administratif),
          nafCode: asNullableString(rec.activite_principale),
          address: asNullableString(siege.adresse) ?? asNullableString(siege.geo_adresse),
          postalCode: asNullableString(siege.code_postal),
          city: asNullableString(siege.libelle_commune)
        };
      });
      const totalResults =
        typeof data.total_results === 'number' && Number.isFinite(data.total_results)
          ? data.total_results
          : data.results.length;
      return {
        query: params?.query ?? '',
        totalResults,
        count: companies.length,
        companies
      };
    }
  });

  // 11. ofac-sdn-screen
  registry.register({
    slug: 'ofac-sdn-screen',
    name: 'OFAC SDN Sanctions Screening',
    provider: 'US Treasury OFAC',
    description: 'Screen an individual, entity, vessel, or aircraft name against the US Treasury OFAC SDN list.',
    capability: 'compliance-sanctions',
    upstreamBaseUrl: 'https://sanctionslistservice.ofac.treas.gov',
    httpMethod: 'GET',
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    cacheTtlMs: 0,
    maxBytes: 16 * 1024 * 1024,
    maxRedirects: 2,
    allowCrossOriginRedirects: true,
    timeoutMs: 30_000,
    rateLimit: { requestsPerSecond: 0.5, burst: 1, minIntervalMs: 2000 },
    paramsSchema: z.object({
      name: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim() : v),
        z.string().min(2, 'name must be 2-200 chars').max(200, 'name must be 2-200 chars')
      ),
      type: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
        z.enum(OFAC_SDN_TYPES).optional()
      ),
      limit: optionalIntWithDefault(1, 50, 10)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 2, maxLength: 200 },
        type: { type: 'string', enum: [...OFAC_SDN_TYPES] },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 }
      },
      required: ['name']
    },
    buildRequest: () => ({
      url: 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV',
      headers: { Accept: 'text/csv, text/plain' }
    }),
    parseResponse: (response, bodyText, params) => {
      if (!params) {
        throw new Error('ofac-sdn-screen requires validated params');
      }
      const dataset = parseOfacSdnDataset(response, bodyText);
      return queryOfacSdnDataset(dataset, params);
    },
    datasetCache: {
      ttlMs: 6 * 60 * 60 * 1000,
      parseDataset: parseOfacSdnDataset,
      queryDataset: queryOfacSdnDataset
    }
  });
}
