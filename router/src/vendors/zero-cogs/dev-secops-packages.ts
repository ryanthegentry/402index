import { isIPv4, isIPv6 } from 'node:net';
import zlib from 'node:zlib';
import { z } from 'zod';
import { DEFAULT_USER_AGENT, isBlockedHostname, isPrivateIp } from '../safe-fetch.js';
import type {
  BuiltUpstreamRequest,
  ParsedUpstreamResponseMeta,
  VendorRegistry
} from '../registry.js';
import type { ZeroCogsApiKeys } from './index.js';

// Wave 3B Module 3: Dev, SecOps, Package Registry, OTS & Wayback wrappers (12 keyless, 2 with optional key upgrades).
// All optional keys flow exclusively through typed opts.

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;

const CONTROL_CHAR_RE = /[\r\n\u0000-\u001f\u007f]/;
const WS_OR_CONTROL_RE = /[\s\u0000-\u001f\u007f]/;
const CVE_ID_RE = /^CVE-\d{4}-\d{4,}$/i;
const GHSA_ID_RE = /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i;
const RFC1123_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ALPHA_TLD_RE = /^[a-z]{2,63}$/;
const PUNYCODE_TLD_RE = /^xn--[a-z0-9-]{1,59}[a-z0-9]$/;
const NPM_UNSCOPED_RE = /^[a-z0-9][a-z0-9._~-]{0,213}$/;
const NPM_SCOPED_RE = /^@([a-z0-9][a-z0-9._~-]{0,99})\/([a-z0-9][a-z0-9._~-]{0,99})$/;
const PYPI_PKG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;
const PYPI_VER_RE = /^[A-Za-z0-9.+!_-]{1,64}$/;
const CRATE_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const GO_MODULE_RE = /^[A-Za-z0-9._~/-]{3,256}$/;
const GO_VERSION_RE = /^[A-Za-z0-9.+_-]{1,64}$/;
const MAVEN_COORD_RE = /^[A-Za-z0-9._-]{1,128}$/;
const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const WAYBACK_TS_RE = /^\d{4,14}$/;
const CRTSH_TZLESS_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;
const DIGITS_ONLY_RE = /^\d+$/;
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const RESERVED_TLDS = new Set([
  'localhost',
  'local',
  'internal',
  'arpa',
  'invalid',
  'test',
  'lan',
  'localdomain'
]);

const JSON_ACCEPT_HEADERS = Object.freeze({ Accept: 'application/json' });
const NIST_NON_ENDORSEMENT_NOTICE =
  'This product uses the NVD API but is not endorsed or certified by the NVD.';

const OTS_CALENDAR_URLS: Record<'eternitywall' | 'alice' | 'bob', string> = Object.freeze({
  eternitywall: 'https://a.pool.eternitywall.com',
  alice: 'https://alice.btc.calendar.opentimestamps.org',
  bob: 'https://bob.btc.calendar.opentimestamps.org'
});

const OTS_BITCOIN_TAG = Buffer.from([0x05, 0x88, 0x96, 0x0d, 0x73, 0xd7, 0x19, 0x01]);
const OTS_PENDING_TAG = Buffer.from([0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e]);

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

function optionalIntWithDefault(min: number, max: number, defaultVal: number) {
  return z.preprocess((val) => {
    if (val === undefined) return defaultVal;
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) return Number(val.trim());
    return val;
  }, z.number().int().min(min).max(max));
}

function strictOptionalBooleanWithDefault(defaultVal: boolean) {
  return z
    .union([z.boolean(), z.literal('true'), z.literal('false')])
    .transform((v) => (typeof v === 'boolean' ? v : v === 'true'))
    .optional()
    .default(defaultVal);
}

function parseCrtshNotAfterMs(val: string | null): number | null {
  if (!val) return null;
  const normalized = CRTSH_TZLESS_TIMESTAMP_RE.test(val)
    ? `${val.replace(' ', 'T')}Z`
    : val;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

interface CrtshCertificate {
  id: number | null;
  issuer_name: string | null;
  common_name: string | null;
  name_value: string | null;
  not_before: string | null;
  not_after: string | null;
  serial_number: string | null;
}

interface CrtshCertsResponse {
  domain: string | null;
  include_subdomains: boolean;
  include_expired: boolean;
  total: number;
  active_count: number;
  expired_count: number;
  count: number;
  certificates: CrtshCertificate[];
  expired_certs?: CrtshCertificate[];
  note?: string;
  source?: 'certspotter_fallback';
}

function parseCertSpotterId(val: unknown): { id: number | null; rawId: string | null } {
  if (typeof val === 'number') {
    if (Number.isSafeInteger(val)) {
      return { id: val, rawId: String(val) };
    }
    return { id: null, rawId: Number.isFinite(val) ? String(val) : null };
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return { id: null, rawId: null };
    if (DIGITS_ONLY_RE.test(trimmed)) {
      if (BigInt(trimmed) <= MAX_SAFE_INTEGER_BIGINT) {
        return { id: Number(trimmed), rawId: trimmed };
      }
      return { id: null, rawId: trimmed };
    }
    return { id: null, rawId: trimmed };
  }
  return { id: null, rawId: null };
}

function extractCertSpotterIssuerName(issuer: unknown): string | null {
  if (isPlainObject(issuer)) {
    const operator = isPlainObject(issuer.operator) ? issuer.operator : null;
    return (
      asNullableString(issuer.name) ??
      asNullableString(issuer.friendly_name) ??
      (operator ? asNullableString(operator.name) : null)
    );
  }
  return asNullableString(issuer);
}

function mergeCertSpotterFallback(
  primary: CrtshCertsResponse,
  bodyText: string,
  params?: { domain?: string; limit?: number }
): CrtshCertsResponse {
  const parsed: unknown = JSON.parse(bodyText);
  if (!Array.isArray(parsed)) {
    throw new Error('CertSpotter response must be a JSON array');
  }

  const nowMs = Date.now();
  const targetDomainLower =
    typeof params?.domain === 'string' ? params.domain.trim().toLowerCase() : '';

  const rows: Array<{
    cert: CrtshCertificate;
    notAfterMs: number;
    tbsSha256: string | null;
    certSha256: string | null;
    rawId: string | null;
    index: number;
  }> = [];

  for (let index = 0; index < parsed.length; index++) {
    const item = parsed[index];
    if (!isPlainObject(item)) continue;
    if (item.revoked === true) continue;

    const notAfter = asNullableString(item.not_after);
    const notAfterMs = parseCrtshNotAfterMs(notAfter);
    if (notAfterMs === null || notAfterMs <= nowMs) continue;

    const { id, rawId } = parseCertSpotterId(item.id);
    const dnsNames: string[] = [];
    if (Array.isArray(item.dns_names)) {
      for (const rawName of item.dns_names) {
        const cleaned = asNullableString(rawName);
        if (cleaned !== null) dnsNames.push(cleaned);
      }
    }

    const matchedDomain =
      targetDomainLower.length > 0
        ? dnsNames.find((name) => name.toLowerCase() === targetDomainLower)
        : undefined;

    const cert: CrtshCertificate = {
      id,
      issuer_name: extractCertSpotterIssuerName(item.issuer),
      common_name: matchedDomain ?? dnsNames[0] ?? null,
      name_value: dnsNames.length > 0 ? dnsNames.join('\n') : null,
      not_before: asNullableString(item.not_before),
      not_after: notAfter,
      serial_number: null
    };

    rows.push({
      cert,
      notAfterMs,
      tbsSha256: asNullableString(item.tbs_sha256),
      certSha256: asNullableString(item.cert_sha256),
      rawId,
      index
    });
  }

  rows.sort((a, b) => {
    if (a.notAfterMs !== b.notAfterMs) {
      return b.notAfterMs - a.notAfterMs;
    }
    if (a.cert.id !== b.cert.id) {
      if (a.cert.id === null) return 1;
      if (b.cert.id === null) return -1;
      return b.cert.id - a.cert.id;
    }
    return a.index - b.index;
  });

  const seenKeys = new Set<string>();
  const deduped: typeof rows = [];
  for (const row of rows) {
    const key =
      row.tbsSha256 !== null
        ? `tbs:${row.tbsSha256.toLowerCase()}`
        : row.certSha256 !== null
          ? `cert:${row.certSha256.toLowerCase()}`
          : row.rawId !== null
            ? `id:${row.rawId}`
            : `row:${row.index}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    deduped.push(row);
  }

  const activeCount = deduped.length;
  if (activeCount === 0) {
    return primary;
  }

  const limit = params?.limit ?? 50;
  const certificates = deduped.slice(0, limit).map((r) => r.cert);
  const { note: _omittedNote, ...rest } = primary;
  return {
    ...rest,
    total: activeCount + primary.expired_count,
    active_count: activeCount,
    count: certificates.length,
    certificates,
    source: 'certspotter_fallback'
  };
}

function validateStrictPublicDomain(raw: string): string | null {
  if (CONTROL_CHAR_RE.test(raw) || raw.includes('%') || raw.includes('*')) return null;
  let domain = raw.trim().toLowerCase();
  if (domain.endsWith('.')) domain = domain.slice(0, -1);
  if (!domain || domain.length > 253) return null;
  if (domain.includes(':') || WS_OR_CONTROL_RE.test(domain)) return null;
  if (isIPv4(domain) || isIPv6(domain) || isBlockedHostname(domain)) return null;

  const labels = domain.split('.');
  if (labels.length < 2) return null;
  const tld = labels[labels.length - 1];
  if (RESERVED_TLDS.has(tld)) return null;
  if (!ALPHA_TLD_RE.test(tld) && !PUNYCODE_TLD_RE.test(tld)) return null;
  for (let i = 0; i < labels.length - 1; i++) {
    if (!RFC1123_LABEL_RE.test(labels[i])) return null;
  }
  if (labels.every((lbl) => /^(?:0x[0-9a-f]+|\d+)$/.test(lbl))) return null;
  return domain;
}

function encodeGoProxyCase(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const code = ch.charCodeAt(0);
    if (code >= 65 && code <= 90) {
      out += `!${ch.toLowerCase()}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function validateWaybackTargetUrl(raw: string): string | null {
  if (CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed === '*') return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === '*' || host.includes('*') || host.includes('%')) return null;
  if (isBlockedHostname(host)) return null;
  if ((isIPv4(host) || isIPv6(host)) && isPrivateIp(host)) return null;
  const labels = host.split('.');
  if (!isIPv4(host) && !isIPv6(host)) {
    if (labels.length < 2 || RESERVED_TLDS.has(labels[labels.length - 1])) return null;
  }
  return parsed.toString();
}

// =========================================================================
// EPSS Binary Gzip Dataset Parser (Bounded 32 MiB Decompression + indexOf('\n'))
// =========================================================================

interface EpssDataset {
  model_version: string | null;
  score_date: string | null;
  scores: Map<string, readonly [number, number]>;
}

const EPSS_MAX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;

function parseEpssGzipDataset(response: ParsedUpstreamResponseMeta, _bodyText: string): EpssDataset {
  if (!response.bodyBytes || !Buffer.isBuffer(response.bodyBytes) || response.bodyBytes.byteLength === 0) {
    throw new Error('EPSS upstream response missing binary gzip payload');
  }
  const decompressed = zlib.gunzipSync(response.bodyBytes, {
    maxOutputLength: EPSS_MAX_UNCOMPRESSED_BYTES
  });
  const text = decompressed.toString('utf8');
  const scores = new Map<string, readonly [number, number]>();
  let modelVersion: string | null = null;
  let scoreDate: string | null = null;

  let pos = 0;
  const len = text.length;
  while (pos < len) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1) nl = len;
    const rawLine = text.slice(pos, nl);
    pos = nl + 1;

    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1).trim() : rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      const mvMatch = /model_version:([^,\s]+)/.exec(line);
      if (mvMatch) modelVersion = mvMatch[1];
      const sdMatch = /score_date:([^,\s]+)/.exec(line);
      if (sdMatch) scoreDate = sdMatch[1];
      continue;
    }
    const c1 = line.indexOf(',');
    if (c1 === -1) continue;
    const c2 = line.indexOf(',', c1 + 1);
    if (c2 === -1) continue;
    const cve = line.slice(0, c1).trim().toUpperCase();
    if (!cve.startsWith('CVE-')) continue;
    const epss = Number(line.slice(c1 + 1, c2).trim());
    const pct = Number(line.slice(c2 + 1).trim());
    if (Number.isFinite(epss) && Number.isFinite(pct)) {
      scores.set(cve, [epss, pct] as const);
    }
  }

  if (scores.size === 0) {
    throw new Error('EPSS gzip CSV yielded 0 valid CVE entries');
  }
  return {
    model_version: modelVersion,
    score_date: scoreDate,
    scores
  };
}

// =========================================================================
// OpenTimestamps Binary Proof & LEB128 Parser
// =========================================================================

function readUnsignedLeb128(buf: Buffer, startOffset: number): { value: number; nextOffset: number } | null {
  let result = 0;
  let shift = 0;
  let offset = startOffset;
  for (let i = 0; i < 8 && offset < buf.length; i++) {
    const byte = buf[offset++];
    result += (byte & 0x7f) * 2 ** shift;
    if (!Number.isSafeInteger(result)) return null;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: offset };
    }
    shift += 7;
  }
  return null;
}

function parseOtsBinaryProof(buf: Buffer) {
  const bitcoinAttestations: Array<{ block_height: number }> = [];
  const pendingAttestations: Array<{ uri: string }> = [];
  const seenHeights = new Set<number>();
  const seenUris = new Set<string>();

  // Scan for 8-byte OTS BitcoinBlockHeaderAttestation tags
  let searchPos = 0;
  while (searchPos + 8 <= buf.length && bitcoinAttestations.length < 32) {
    const idx = buf.indexOf(OTS_BITCOIN_TAG, searchPos);
    if (idx === -1) break;
    const payloadLenRes = readUnsignedLeb128(buf, idx + 8);
    if (payloadLenRes && payloadLenRes.value > 0 && payloadLenRes.nextOffset + payloadLenRes.value <= buf.length) {
      const heightRes = readUnsignedLeb128(buf, payloadLenRes.nextOffset);
      if (heightRes && heightRes.nextOffset <= payloadLenRes.nextOffset + payloadLenRes.value) {
        if (!seenHeights.has(heightRes.value)) {
          seenHeights.add(heightRes.value);
          bitcoinAttestations.push({ block_height: heightRes.value });
        }
      }
      searchPos = payloadLenRes.nextOffset + payloadLenRes.value;
    } else {
      searchPos = idx + 8;
    }
  }

  // Scan for 8-byte OTS PendingAttestation tags
  searchPos = 0;
  while (searchPos + 8 <= buf.length && pendingAttestations.length < 32) {
    const idx = buf.indexOf(OTS_PENDING_TAG, searchPos);
    if (idx === -1) break;
    const payloadLenRes = readUnsignedLeb128(buf, idx + 8);
    if (payloadLenRes && payloadLenRes.value > 0 && payloadLenRes.nextOffset + payloadLenRes.value <= buf.length) {
      const uriLenRes = readUnsignedLeb128(buf, payloadLenRes.nextOffset);
      if (
        uriLenRes &&
        uriLenRes.value > 0 &&
        uriLenRes.value <= 512 &&
        uriLenRes.nextOffset + uriLenRes.value <= payloadLenRes.nextOffset + payloadLenRes.value
      ) {
        const uri = buf.subarray(uriLenRes.nextOffset, uriLenRes.nextOffset + uriLenRes.value).toString('utf8');
        if (uri && !seenUris.has(uri)) {
          seenUris.add(uri);
          pendingAttestations.push({ uri });
        }
      }
      searchPos = payloadLenRes.nextOffset + payloadLenRes.value;
    } else {
      searchPos = idx + 8;
    }
  }

  const heights = bitcoinAttestations.map((a) => a.block_height).sort((a, b) => a - b);
  return {
    byte_length: buf.byteLength,
    attested_on_bitcoin: heights.length > 0,
    bitcoin_block_heights: heights,
    bitcoin_attestations: bitcoinAttestations,
    pending_attestations: pendingAttestations
  };
}

export function registerDevSecOpsPackageWrappers(
  registry: VendorRegistry,
  opts?: ZeroCogsApiKeys
): void {
  const nvdKey = trimKey(opts?.nvdApiKey);
  const ghToken = trimKey(opts?.githubAdvisoryToken);

  // 1. nvd-cve (keyless default; optional upgrade with NVD_API_KEY)
  registry.register({
    slug: 'nvd-cve',
    name: 'NIST NVD CVE Lookup & Search',
    provider: 'NIST National Vulnerability Database (NVD)',
    description: 'Query NIST NVD CVE 2.0 records with CVSS scores, CWEs, and status.',
    capability: 'ai-security',
    upstreamBaseUrl: 'https://services.nvd.nist.gov',
    httpMethod: 'GET',
    maxRedirects: 0,
    allowCrossOriginRedirects: false,
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit:
      nvdKey.length > 0
        ? {
            bucketKey: 'services.nvd.nist.gov',
            requestsPerSecond: 1.5,
            burst: 5,
            minIntervalMs: 650,
            maxWaitMs: 5_000
          }
        : {
            bucketKey: 'services.nvd.nist.gov',
            requestsPerSecond: 1 / 6,
            burst: 1,
            minIntervalMs: 6_000,
            maxWaitMs: 12_000
          },
    cacheTtlMs: 30 * MIN_MS,
    paramsSchema: z
      .object({
        cve_id: z
          .string()
          .trim()
          .regex(CVE_ID_RE, 'cve_id must match CVE-YYYY-NNNN+')
          .transform((s) => s.toUpperCase())
          .optional(),
        keyword: z
          .string()
          .refine((s) => !CONTROL_CHAR_RE.test(s), 'keyword must not contain control chars')
          .transform((s) => s.trim())
          .pipe(z.string().min(2).max(200))
          .optional(),
        results_per_page: optionalIntWithDefault(1, 50, 10),
        start_index: optionalIntWithDefault(0, 10_000, 0)
      })
      .superRefine((val, ctx) => {
        if (!val.cve_id && !val.keyword) {
          ctx.addIssue({ code: 'custom', message: 'Provide either cve_id or keyword' });
        }
      }),
    inputSchema: {
      type: 'object',
      properties: {
        cve_id: { type: 'string', pattern: '^CVE-\\d{4}-\\d{4,}$' },
        keyword: { type: 'string', minLength: 2, maxLength: 200 },
        results_per_page: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
        start_index: { type: 'integer', minimum: 0, maximum: 10000, default: 0 }
      }
    },
    buildRequest(params) {
      const url = new URL('/rest/json/cves/2.0', 'https://services.nvd.nist.gov');
      if (params.cve_id) {
        url.searchParams.set('cveId', params.cve_id);
      } else if (params.keyword) {
        url.searchParams.set('keywordSearch', params.keyword);
        url.searchParams.set('resultsPerPage', String(params.results_per_page));
        url.searchParams.set('startIndex', String(params.start_index));
      }
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    ...(nvdKey.length > 0
      ? {
          prepareFetch(req: BuiltUpstreamRequest): BuiltUpstreamRequest {
            return {
              ...req,
              headers: {
                ...(req.headers ?? {}),
                apiKey: nvdKey
              }
            };
          }
        }
      : {}),
    parseResponse(_res, bodyText, params) {
      const data = parseJsonObject(bodyText, 'nvd-cve');
      const rawVulns = Array.isArray(data.vulnerabilities) ? data.vulnerabilities.filter(isPlainObject) : [];
      const vulnerabilities = rawVulns.slice(0, params?.results_per_page ?? 10).map((entry) => {
        const cve = isPlainObject(entry.cve) ? entry.cve : {};
        const descs = Array.isArray(cve.descriptions) ? cve.descriptions.filter(isPlainObject) : [];
        const enDesc =
          descs.find((d) => d.lang === 'en') ?? descs[0] ?? null;
        const metrics = isPlainObject(cve.metrics) ? cve.metrics : {};
        const cvss31 =
          Array.isArray(metrics.cvssMetricV31) && isPlainObject(metrics.cvssMetricV31[0])
            ? metrics.cvssMetricV31[0]
            : null;
        const cvss31Data = cvss31 && isPlainObject(cvss31.cvssData) ? cvss31.cvssData : null;
        const cvss40 =
          Array.isArray(metrics.cvssMetricV40) && isPlainObject(metrics.cvssMetricV40[0])
            ? metrics.cvssMetricV40[0]
            : null;
        const cvss40Data = cvss40 && isPlainObject(cvss40.cvssData) ? cvss40.cvssData : null;
        return {
          cve_id: asNullableString(cve.id),
          published: asNullableString(cve.published),
          last_modified: asNullableString(cve.lastModified),
          vuln_status: asNullableString(cve.vulnStatus),
          description: enDesc ? asNullableString(enDesc.value) : null,
          cvss_v31_score: cvss31Data ? asOptionalNumber(cvss31Data.baseScore) : null,
          cvss_v31_severity: cvss31Data ? asNullableString(cvss31Data.baseSeverity) : null,
          cvss_v40_score: cvss40Data ? asOptionalNumber(cvss40Data.baseScore) : null
        };
      });
      return {
        notice: NIST_NON_ENDORSEMENT_NOTICE,
        total_results: asOptionalNumber(data.totalResults) ?? vulnerabilities.length,
        returned: vulnerabilities.length,
        vulnerabilities
      };
    }
  });

  // 2. epss-score (keyless, binary gzip datasetCache 12h TTL)
  const epssParamsSchema = z
    .object({
      cve_id: z
        .string()
        .trim()
        .regex(CVE_ID_RE, 'cve_id must match CVE-YYYY-NNNN+')
        .transform((s) => s.toUpperCase())
        .optional(),
      cve_ids: z
        .array(
          z
            .string()
            .trim()
            .regex(CVE_ID_RE, 'Each cve_id must match CVE-YYYY-NNNN+')
            .transform((s) => s.toUpperCase())
        )
        .min(1)
        .max(50)
        .optional()
    })
    .superRefine((val, ctx) => {
      if (!val.cve_id && (!val.cve_ids || val.cve_ids.length === 0)) {
        ctx.addIssue({ code: 'custom', message: 'Provide cve_id or cve_ids' });
      }
    });

  const queryEpss = (dataset: unknown, params: z.infer<typeof epssParamsSchema>) => {
    const ds = dataset as EpssDataset;
    const requested = params.cve_ids
      ? [...new Set(params.cve_ids)]
      : params.cve_id
        ? [params.cve_id]
        : [];
    const results = requested.map((cve) => {
      const hit = ds.scores.get(cve);
      return hit
        ? { cve_id: cve, found: true, epss: hit[0], percentile: hit[1] }
        : { cve_id: cve, found: false, epss: null, percentile: null };
    });
    if (params.cve_id && !params.cve_ids) {
      const first = results[0];
      return {
        ...first,
        model_version: ds.model_version,
        score_date: ds.score_date,
        results
      };
    }
    return {
      model_version: ds.model_version,
      score_date: ds.score_date,
      count: results.length,
      results
    };
  };

  registry.register<z.infer<typeof epssParamsSchema>, Record<string, unknown>>({
    slug: 'epss-score',
    name: 'FIRST.org EPSS Exploit Prediction Score',
    provider: 'FIRST.org EPSS',
    description: 'Look up Exploit Prediction Scoring System (EPSS) vulnerability exploitation probability and percentile for CVEs from the cached daily gzip feed.',
    capability: 'ai-security',
    upstreamBaseUrl: 'https://epss.empiricalsecurity.com',
    httpMethod: 'GET',
    binaryResponse: true,
    maxBytes: 10 * 1024 * 1024,
    maxRedirects: 2,
    allowCrossOriginRedirects: false,
    timeoutMs: 30_000,
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'epss.empiricalsecurity.com', requestsPerSecond: 1, burst: 2, minIntervalMs: 1_000 },
    paramsSchema: epssParamsSchema,
    inputSchema: {
      type: 'object',
      properties: {
        cve_id: { type: 'string', pattern: '^CVE-\\d{4}-\\d{4,}$' },
        cve_ids: { type: 'array', items: { type: 'string', pattern: '^CVE-\\d{4}-\\d{4,}$' }, minItems: 1, maxItems: 50 }
      }
    },
    buildRequest() {
      return {
        url: 'https://epss.empiricalsecurity.com/epss_scores-current.csv.gz',
        headers: { Accept: 'application/gzip, application/octet-stream' }
      };
    },
    datasetCache: {
      ttlMs: 12 * HOUR_MS,
      parseDataset: parseEpssGzipDataset,
      queryDataset: queryEpss
    },
    parseResponse(res, bodyText, params) {
      const ds = parseEpssGzipDataset(res, bodyText);
      return queryEpss(ds, params ?? {});
    }
  });

  // 3. crtsh-certs
  registry.register({
    slug: 'crtsh-certs',
    name: 'crt.sh Certificate Transparency Lookup',
    provider: 'crt.sh (Sectigo)',
    description:
      'Query TLS certificates from Certificate Transparency logs via crt.sh (returns active certificates by default, with optional subdomain and expired history support).',
    capability: 'domain-intel',
    upstreamBaseUrl: 'https://crt.sh',
    httpMethod: 'GET',
    maxBytes: 4 * 1024 * 1024,
    maxRedirects: 0,
    timeoutMs: 25_000,
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'crt.sh', requestsPerSecond: 0.5, burst: 1, minIntervalMs: 2_000, maxWaitMs: 6_000 },
    cacheTtlMs: HOUR_MS,
    paramsSchema: z.object({
      domain: z.string().transform((raw, ctx) => {
        const valid = validateStrictPublicDomain(raw);
        if (!valid) {
          ctx.addIssue({
            code: 'custom',
            message: 'domain must be a strict RFC 1123 public domain (no wildcards, %, IPs, or reserved TLDs)'
          });
          return z.NEVER;
        }
        return valid;
      }),
      limit: optionalIntWithDefault(1, 100, 50),
      include_subdomains: strictOptionalBooleanWithDefault(false),
      include_expired: strictOptionalBooleanWithDefault(false)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', minLength: 4, maxLength: 253 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        include_subdomains: {
          type: 'boolean',
          default: false,
          description: 'When true, query wildcard subdomains (%.<domain>) in addition to the apex domain.'
        },
        include_expired: {
          type: 'boolean',
          default: false,
          description: 'When true, include expired certificates in the returned certificates array.'
        }
      },
      required: ['domain']
    },
    buildRequest(params) {
      const url = new URL('/', 'https://crt.sh');
      url.searchParams.set('q', params.include_subdomains ? `%.${params.domain}` : params.domain);
      url.searchParams.set('output', 'json');
      url.searchParams.set('deduplicate', 'Y');
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse(_res, bodyText, params): CrtshCertsResponse {
      const parsed: unknown = JSON.parse(bodyText);
      if (!Array.isArray(parsed)) {
        throw new Error('crt.sh response must be a JSON array');
      }
      const limit = params?.limit ?? 50;
      const includeSubdomains = params?.include_subdomains ?? false;
      const includeExpired = params?.include_expired ?? false;

      const rows = parsed.filter(isPlainObject).map((c, index) => {
        const notAfter = asNullableString(c.not_after);
        const cert = {
          id: asOptionalNumber(c.id),
          issuer_name: asNullableString(c.issuer_name),
          common_name: asNullableString(c.common_name),
          name_value: asNullableString(c.name_value),
          not_before: asNullableString(c.not_before),
          not_after: notAfter,
          serial_number: asNullableString(c.serial_number)
        };
        return {
          cert,
          notAfterMs: parseCrtshNotAfterMs(notAfter),
          index
        };
      });

      rows.sort((a, b) => {
        if (a.notAfterMs !== b.notAfterMs) {
          if (a.notAfterMs === null) return 1;
          if (b.notAfterMs === null) return -1;
          return b.notAfterMs - a.notAfterMs;
        }
        if (a.cert.id !== b.cert.id) {
          if (a.cert.id === null) return 1;
          if (b.cert.id === null) return -1;
          return b.cert.id - a.cert.id;
        }
        return a.index - b.index;
      });

      const seenKeys = new Set<string>();
      const deduped: typeof rows = [];
      for (const row of rows) {
        const key =
          row.cert.serial_number !== null
            ? `serial:${row.cert.serial_number.toLowerCase()}`
            : row.cert.id !== null
              ? `id:${row.cert.id}`
              : `row:${row.index}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        deduped.push(row);
      }

      const nowMs = Date.now();
      const activeCerts: Array<(typeof rows)[number]['cert']> = [];
      const expiredCerts: Array<(typeof rows)[number]['cert']> = [];
      for (const row of deduped) {
        if (row.notAfterMs === null || row.notAfterMs > nowMs) {
          activeCerts.push(row.cert);
        } else {
          expiredCerts.push(row.cert);
        }
      }

      const activeCount = activeCerts.length;
      const expiredCount = expiredCerts.length;
      const total = deduped.length;
      const certificates = includeExpired
        ? deduped.slice(0, limit).map((r) => r.cert)
        : activeCerts.slice(0, limit);

      return {
        domain: params?.domain ?? null,
        include_subdomains: includeSubdomains,
        include_expired: includeExpired,
        total,
        active_count: activeCount,
        expired_count: expiredCount,
        count: certificates.length,
        certificates,
        ...(!includeExpired && activeCount === 0 && expiredCount > 0
          ? {
              expired_certs: expiredCerts.slice(0, Math.min(limit, 5)),
              note: 'No active certificates were found in crt.sh (CT log indexing may lag behind live renewals). Recent expired certificates are included in expired_certs; pass include_expired: true for full expired history.'
            }
          : {})
      };
    },
    shouldCache(cached) {
      return cached.total > 0;
    },
    secondaryFallback: {
      allowedBaseUrls: ['https://api.certspotter.com'],
      rateLimit: {
        bucketKey: 'api.certspotter.com',
        requestsPerSecond: 1 / 40,
        burst: 3,
        minIntervalMs: 1_000,
        maxWaitMs: 0,
        maxQueueDepth: 0,
        maxConcurrency: 2
      },
      timeoutMs: 10_000,
      maxBytes: 2 * 1024 * 1024,
      degradedCacheTtlMs: 5 * MIN_MS,
      shouldFallback(primary, params) {
        return (
          primary.active_count === 0 &&
          params?.include_expired === false &&
          params?.include_subdomains === false &&
          typeof params?.domain === 'string' &&
          params.domain.length > 0
        );
      },
      buildRequest(params) {
        const domain = typeof params?.domain === 'string' ? params.domain.trim() : '';
        if (!domain) {
          throw new Error('crtsh-certs CertSpotter fallback requires a validated domain');
        }
        const url = new URL('/v1/issuances', 'https://api.certspotter.com');
        url.searchParams.set('domain', domain);
        url.searchParams.set('include_subdomains', 'false');
        url.searchParams.append('expand', 'dns_names');
        url.searchParams.append('expand', 'issuer');
        return {
          url: url.toString(),
          headers: { ...JSON_ACCEPT_HEADERS }
        };
      },
      mergeResponse(primary, _res, bodyText, params) {
        return mergeCertSpotterFallback(primary, bodyText, params);
      }
    }
  });

  // 4. pkg-npm
  registry.register({
    slug: 'pkg-npm',
    name: 'npm Package Registry Metadata',
    provider: 'npm Registry',
    description: 'Fetch abbreviated npm package metadata, dist-tags, and latest dependencies (supports @scope/pkg).',
    capability: 'protocol-tooling',
    upstreamBaseUrl: 'https://registry.npmjs.org',
    httpMethod: 'GET',
    maxBytes: 4 * 1024 * 1024,
    maxRedirects: 0,
    acceptedStatuses: [404],
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'registry.npmjs.org', requestsPerSecond: 3, burst: 5, minIntervalMs: 350 },
    cacheTtlMs: 15 * MIN_MS,
    paramsSchema: z.object({
      package_name: z
        .string()
        .trim()
        .refine(
          (s) => !s.includes('..') && (NPM_UNSCOPED_RE.test(s) || NPM_SCOPED_RE.test(s)),
          'package_name must be a valid npm package name (e.g. zod or @scope/pkg)'
        )
    }),
    inputSchema: {
      type: 'object',
      properties: {
        package_name: { type: 'string', minLength: 1, maxLength: 214 }
      },
      required: ['package_name']
    },
    buildRequest({ package_name }) {
      const scopedMatch = NPM_SCOPED_RE.exec(package_name);
      const encoded = scopedMatch
        ? `@${encodeURIComponent(scopedMatch[1])}%2F${encodeURIComponent(scopedMatch[2])}`
        : encodeURIComponent(package_name);
      return {
        url: `https://registry.npmjs.org/${encoded}`,
        headers: {
          Accept: 'application/vnd.npm.install-v1+json'
        }
      };
    },
    parseResponse(res, bodyText, params) {
      if (res.status === 404) {
        return { found: false, package_name: params?.package_name ?? null, status_code: 404 };
      }
      const data = parseJsonObject(bodyText, 'pkg-npm');
      const distTags = isPlainObject(data['dist-tags']) ? data['dist-tags'] : {};
      const latestVer = asNullableString(distTags.latest);
      const versions = isPlainObject(data.versions) ? data.versions : {};
      const latestObj = latestVer && isPlainObject(versions[latestVer]) ? versions[latestVer] : null;
      return {
        found: true,
        name: asNullableString(data.name) ?? params?.package_name ?? null,
        modified: asNullableString(data.modified),
        latest_version: latestVer,
        dist_tags: distTags,
        version_count: Object.keys(versions).length,
        latest: latestObj
          ? {
              version: asNullableString(latestObj.version),
              deprecated: asNullableString(latestObj.deprecated),
              dependencies: isPlainObject(latestObj.dependencies) ? latestObj.dependencies : {},
              peer_dependencies: isPlainObject(latestObj.peerDependencies) ? latestObj.peerDependencies : {},
              engines: isPlainObject(latestObj.engines) ? latestObj.engines : null
            }
          : null
      };
    }
  });

  // 5. pkg-pypi
  registry.register({
    slug: 'pkg-pypi',
    name: 'PyPI Python Package Metadata',
    provider: 'PyPI',
    description: 'Fetch Python package version, license, summary, and dependency metadata from PyPI.',
    capability: 'protocol-tooling',
    upstreamBaseUrl: 'https://pypi.org',
    httpMethod: 'GET',
    maxRedirects: 0,
    acceptedStatuses: [404],
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'pypi.org', requestsPerSecond: 3, burst: 5, minIntervalMs: 350 },
    cacheTtlMs: 15 * MIN_MS,
    paramsSchema: z.object({
      package_name: z
        .string()
        .trim()
        .regex(PYPI_PKG_RE, 'package_name must be a valid PyPI package name')
        .refine((s) => !s.includes('..'), 'package_name must not contain ".."'),
      version: z
        .string()
        .trim()
        .regex(PYPI_VER_RE, 'version must be a valid PyPI version')
        .refine((s) => !s.includes('..'), 'version must not contain ".."')
        .optional()
    }),
    inputSchema: {
      type: 'object',
      properties: {
        package_name: { type: 'string', minLength: 1, maxLength: 128 },
        version: { type: 'string', minLength: 1, maxLength: 64 }
      },
      required: ['package_name']
    },
    buildRequest(params) {
      const path = params.version
        ? `/pypi/${encodeURIComponent(params.package_name)}/${encodeURIComponent(params.version)}/json`
        : `/pypi/${encodeURIComponent(params.package_name)}/json`;
      return {
        url: `https://pypi.org${path}`,
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse(res, bodyText, params) {
      if (res.status === 404) {
        return { found: false, package_name: params?.package_name ?? null, status_code: 404 };
      }
      const data = parseJsonObject(bodyText, 'pkg-pypi');
      const info = isPlainObject(data.info) ? data.info : {};
      return {
        found: true,
        name: asNullableString(info.name) ?? params?.package_name ?? null,
        version: asNullableString(info.version),
        summary: asNullableString(info.summary),
        license: asNullableString(info.license),
        author: asNullableString(info.author),
        requires_python: asNullableString(info.requires_python),
        requires_dist: Array.isArray(info.requires_dist)
          ? info.requires_dist.filter((x): x is string => typeof x === 'string').slice(0, 50)
          : [],
        home_page: asNullableString(info.home_page),
        project_urls: isPlainObject(info.project_urls) ? info.project_urls : null,
        yanked: Boolean(info.yanked ?? false)
      };
    }
  });

  // 6. pkg-crates
  registry.register({
    slug: 'pkg-crates',
    name: 'crates.io Rust Crate Metadata',
    provider: 'crates.io',
    description: 'Fetch Rust crate version, download counts, repository, and MSRV metadata from crates.io.',
    capability: 'protocol-tooling',
    upstreamBaseUrl: 'https://crates.io',
    httpMethod: 'GET',
    maxRedirects: 0,
    acceptedStatuses: [404],
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'crates.io', requestsPerSecond: 1, burst: 2, minIntervalMs: 1_000 },
    cacheTtlMs: 15 * MIN_MS,
    paramsSchema: z.object({
      crate_name: z.string().trim().regex(CRATE_NAME_RE, 'crate_name must match ^[A-Za-z][A-Za-z0-9_-]{0,63}$')
    }),
    inputSchema: {
      type: 'object',
      properties: {
        crate_name: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{0,63}$' }
      },
      required: ['crate_name']
    },
    buildRequest({ crate_name }) {
      return {
        url: `https://crates.io/api/v1/crates/${encodeURIComponent(crate_name)}`,
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          ...JSON_ACCEPT_HEADERS
        }
      };
    },
    parseResponse(res, bodyText, params) {
      if (res.status === 404) {
        return { found: false, crate_name: params?.crate_name ?? null, status_code: 404 };
      }
      const data = parseJsonObject(bodyText, 'pkg-crates');
      const crate = isPlainObject(data.crate) ? data.crate : {};
      const versions = Array.isArray(data.versions)
        ? data.versions
            .filter(isPlainObject)
            .slice(0, 10)
            .map((v) => ({
              num: asNullableString(v.num),
              yanked: Boolean(v.yanked ?? false),
              license: asNullableString(v.license),
              rust_version: asNullableString(v.rust_version),
              created_at: asNullableString(v.created_at)
            }))
        : [];
      return {
        found: true,
        name: asNullableString(crate.name) ?? params?.crate_name ?? null,
        max_version: asNullableString(crate.max_version),
        max_stable_version: asNullableString(crate.max_stable_version),
        description: asNullableString(crate.description),
        downloads: asOptionalNumber(crate.downloads),
        recent_downloads: asOptionalNumber(crate.recent_downloads),
        repository: asNullableString(crate.repository),
        documentation: asNullableString(crate.documentation),
        homepage: asNullableString(crate.homepage),
        recent_versions: versions
      };
    }
  });

  // 7. pkg-go
  registry.register({
    slug: 'pkg-go',
    name: 'Go Module Proxy Lookup',
    provider: 'Go Module Proxy',
    description: 'Fetch latest or specific version info for a Go module from proxy.golang.org with !-case encoding.',
    capability: 'protocol-tooling',
    upstreamBaseUrl: 'https://proxy.golang.org',
    httpMethod: 'GET',
    maxRedirects: 0,
    acceptedStatuses: [404, 410],
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'proxy.golang.org', requestsPerSecond: 3, burst: 5, minIntervalMs: 350 },
    cacheTtlMs: 15 * MIN_MS,
    paramsSchema: z.object({
      module_path: z
        .string()
        .trim()
        .refine(
          (s) => {
            if (!GO_MODULE_RE.test(s)) return false;
            if (s.includes('..') || s.includes('%') || s.includes('?') || s.includes('#')) return false;
            if (s.startsWith('/') || s.endsWith('/') || s.includes('//')) return false;
            const segs = s.split('/');
            return segs.length >= 2 && segs[0].includes('.') && segs.every((seg) => seg.length > 0 && seg !== '.');
          },
          'module_path must be a valid Go module path without traversal or reserved URL chars'
        ),
      version: z
        .string()
        .trim()
        .regex(GO_VERSION_RE, 'version must be a valid Go module version')
        .refine((s) => !s.includes('..'), 'version must not contain ".."')
        .optional()
    }),
    inputSchema: {
      type: 'object',
      properties: {
        module_path: { type: 'string', description: 'Go module path (e.g. github.com/Azure/go-autorest)' },
        version: { type: 'string', description: 'Optional version tag (e.g. v1.2.0)' }
      },
      required: ['module_path']
    },
    buildRequest(params) {
      const encodedMod = params.module_path
        .split('/')
        .map((seg) => encodeGoProxyCase(seg))
        .join('/');
      const suffix = params.version ? `/@v/${encodeGoProxyCase(params.version)}.info` : '/@latest';
      return {
        url: `https://proxy.golang.org/${encodedMod}${suffix}`,
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse(res, bodyText, params) {
      if (res.status === 404 || res.status === 410) {
        return { found: false, module_path: params?.module_path ?? null, status_code: res.status };
      }
      const data = parseJsonObject(bodyText, 'pkg-go');
      return {
        found: true,
        module_path: params?.module_path ?? null,
        version: asNullableString(data.Version),
        time: asNullableString(data.Time),
        origin: isPlainObject(data.Origin) ? data.Origin : null
      };
    }
  });

  // 8. pkg-maven
  registry.register({
    slug: 'pkg-maven',
    name: 'Maven Central Artifact Lookup',
    provider: 'Maven Central',
    description: 'Search Maven Central artifacts by strictly validated group_id and artifact_id coordinates.',
    capability: 'protocol-tooling',
    upstreamBaseUrl: 'https://search.maven.org',
    httpMethod: 'GET',
    maxRedirects: 0,
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'search.maven.org', requestsPerSecond: 2, burst: 3, minIntervalMs: 500 },
    cacheTtlMs: 30 * MIN_MS,
    paramsSchema: z.object({
      group_id: z
        .string()
        .trim()
        .regex(MAVEN_COORD_RE, 'group_id must match ^[A-Za-z0-9._-]{1,128}$')
        .refine((s) => !s.includes('..'), 'group_id must not contain ".."'),
      artifact_id: z
        .string()
        .trim()
        .regex(MAVEN_COORD_RE, 'artifact_id must match ^[A-Za-z0-9._-]{1,128}$')
        .refine((s) => !s.includes('..'), 'artifact_id must not contain ".."'),
      rows: optionalIntWithDefault(1, 25, 10)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,128}$' },
        artifact_id: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,128}$' },
        rows: { type: 'integer', minimum: 1, maximum: 25, default: 10 }
      },
      required: ['group_id', 'artifact_id']
    },
    buildRequest(params) {
      const url = new URL('/solrsearch/select', 'https://search.maven.org');
      url.searchParams.set('q', `g:${params.group_id} AND a:${params.artifact_id}`);
      url.searchParams.set('rows', String(params.rows));
      url.searchParams.set('wt', 'json');
      return {
        url: url.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse(_res, bodyText, params) {
      const data = parseJsonObject(bodyText, 'pkg-maven');
      const response = isPlainObject(data.response) ? data.response : {};
      const docs = Array.isArray(response.docs) ? response.docs.filter(isPlainObject) : [];
      const artifacts = docs.slice(0, params?.rows ?? 10).map((d) => ({
        id: asNullableString(d.id),
        group_id: asNullableString(d.g),
        artifact_id: asNullableString(d.a),
        latest_version: asNullableString(d.latestVersion) ?? asNullableString(d.v),
        version_count: asOptionalNumber(d.versionCount),
        timestamp: asOptionalNumber(d.timestamp),
        packaging: asNullableString(d.p)
      }));
      return {
        num_found: asOptionalNumber(response.numFound) ?? artifacts.length,
        count: artifacts.length,
        artifacts
      };
    }
  });

  // 9. deps-dev
  registry.register({
    slug: 'deps-dev',
    name: 'deps.dev Open Source Insights',
    provider: 'deps.dev (Open Source Insights)',
    description: 'Query package versions, licenses, advisories, and SLSA provenance via Google Open Source Insights (deps.dev v3).',
    capability: 'protocol-tooling',
    upstreamBaseUrl: 'https://api.deps.dev',
    httpMethod: 'GET',
    maxRedirects: 0,
    acceptedStatuses: [404],
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'api.deps.dev', requestsPerSecond: 3, burst: 5, minIntervalMs: 350 },
    cacheTtlMs: 30 * MIN_MS,
    paramsSchema: z.object({
      system: z.enum(['npm', 'pypi', 'cargo', 'go', 'maven', 'nuget']),
      package_name: z
        .string()
        .refine((s) => !CONTROL_CHAR_RE.test(s), 'package_name must not contain control chars')
        .transform((s) => s.trim())
        .pipe(z.string().min(1).max(256))
        .refine((s) => !s.includes('..'), 'package_name must not contain ".."'),
      version: z
        .string()
        .refine((s) => !CONTROL_CHAR_RE.test(s), 'version must not contain control chars')
        .transform((s) => s.trim())
        .pipe(z.string().min(1).max(128))
        .refine((s) => !s.includes('..'), 'version must not contain ".."')
        .optional()
    }),
    inputSchema: {
      type: 'object',
      properties: {
        system: { type: 'string', enum: ['npm', 'pypi', 'cargo', 'go', 'maven', 'nuget'] },
        package_name: { type: 'string', minLength: 1, maxLength: 256 },
        version: { type: 'string', minLength: 1, maxLength: 128 }
      },
      required: ['system', 'package_name']
    },
    buildRequest(params) {
      const base = `/v3/systems/${params.system}/packages/${encodeURIComponent(params.package_name)}`;
      const path = params.version ? `${base}/versions/${encodeURIComponent(params.version)}` : base;
      return {
        url: `https://api.deps.dev${path}`,
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse(res, bodyText, params) {
      if (res.status === 404) {
        return { found: false, system: params?.system ?? null, package_name: params?.package_name ?? null, status_code: 404 };
      }
      const data = parseJsonObject(bodyText, 'deps-dev');
      if (params?.version) {
        return {
          found: true,
          system: params.system,
          package_name: params.package_name,
          version: params.version,
          is_default: Boolean(data.isDefault ?? false),
          published_at: asNullableString(data.publishedAt),
          licenses: Array.isArray(data.licenses)
            ? data.licenses.filter((x): x is string => typeof x === 'string')
            : [],
          advisory_keys: Array.isArray(data.advisoryKeys) ? data.advisoryKeys.slice(0, 50) : [],
          links: Array.isArray(data.links) ? data.links.slice(0, 20) : []
        };
      }
      const rawVersions = Array.isArray(data.versions) ? data.versions.filter(isPlainObject) : [];
      const versions = rawVersions.slice(-50).map((v) => ({
        version: isPlainObject(v.versionKey) ? asNullableString(v.versionKey.version) : null,
        is_default: Boolean(v.isDefault ?? false),
        published_at: asNullableString(v.publishedAt)
      }));
      return {
        found: true,
        system: params?.system ?? null,
        package_name: params?.package_name ?? null,
        version_count: rawVersions.length,
        versions
      };
    }
  });

  // 10. github-advisories (keyless default; optional upgrade with GITHUB_ADVISORY_TOKEN)
  registry.register({
    slug: 'github-advisories',
    name: 'GitHub Global Security Advisories',
    provider: 'GitHub Advisory Database',
    description: 'Search or look up GHSA security advisories from the GitHub Advisory Database.',
    capability: 'ai-security',
    upstreamBaseUrl: 'https://api.github.com',
    httpMethod: 'GET',
    maxRedirects: 0,
    allowCrossOriginRedirects: false,
    acceptedStatuses: [404],
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit:
      ghToken.length > 0
        ? {
            bucketKey: 'api.github.com',
            requestsPerSecond: 1,
            burst: 5,
            minIntervalMs: 1_000,
            maxWaitMs: 5_000
          }
        : {
            bucketKey: 'api.github.com',
            requestsPerSecond: 1 / 60,
            burst: 2,
            minIntervalMs: 60_000,
            maxWaitMs: 0,
            maxQueueDepth: 0
          },
    cacheTtlMs: 30 * MIN_MS,
    paramsSchema: z
      .object({
        ghsa_id: z
          .string()
          .trim()
          .regex(GHSA_ID_RE, 'ghsa_id must match GHSA-xxxx-xxxx-xxxx')
          .optional(),
        cve_id: z
          .string()
          .trim()
          .regex(CVE_ID_RE, 'cve_id must match CVE-YYYY-NNNN+')
          .transform((s) => s.toUpperCase())
          .optional(),
        ecosystem: z
          .enum(['npm', 'pip', 'rust', 'go', 'maven', 'nuget', 'rubygems', 'composer', 'actions', 'pub', 'swift', 'erlang'])
          .optional(),
        affects: z
          .string()
          .refine((s) => !CONTROL_CHAR_RE.test(s), 'affects must not contain control chars')
          .transform((s) => s.trim())
          .pipe(z.string().min(1).max(128))
          .optional(),
        severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
        per_page: optionalIntWithDefault(1, 50, 20)
      })
      .superRefine((val, ctx) => {
        if (!val.ghsa_id && !val.cve_id && !val.ecosystem && !val.affects && !val.severity) {
          ctx.addIssue({
            code: 'custom',
            message: 'Provide at least one filter: ghsa_id, cve_id, ecosystem, affects, or severity'
          });
        }
      }),
    inputSchema: {
      type: 'object',
      properties: {
        ghsa_id: { type: 'string', pattern: '^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$' },
        cve_id: { type: 'string', pattern: '^CVE-\\d{4}-\\d{4,}$' },
        ecosystem: { type: 'string', enum: ['npm', 'pip', 'rust', 'go', 'maven', 'nuget', 'rubygems', 'composer', 'actions', 'pub', 'swift', 'erlang'] },
        affects: { type: 'string', minLength: 1, maxLength: 128 },
        severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
        per_page: { type: 'integer', minimum: 1, maximum: 50, default: 20 }
      }
    },
    buildRequest(params) {
      const headers = {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      };
      if (params.ghsa_id) {
        return {
          url: `https://api.github.com/advisories/${encodeURIComponent(params.ghsa_id)}`,
          headers
        };
      }
      const url = new URL('/advisories', 'https://api.github.com');
      if (params.cve_id) url.searchParams.set('cve_id', params.cve_id);
      if (params.ecosystem) url.searchParams.set('ecosystem', params.ecosystem);
      if (params.affects) url.searchParams.set('affects', params.affects);
      if (params.severity) url.searchParams.set('severity', params.severity);
      url.searchParams.set('per_page', String(params.per_page));
      return { url: url.toString(), headers };
    },
    ...(ghToken.length > 0
      ? {
          prepareFetch(req: BuiltUpstreamRequest): BuiltUpstreamRequest {
            return {
              ...req,
              headers: {
                ...(req.headers ?? {}),
                Authorization: `Bearer ${ghToken}`
              }
            };
          }
        }
      : {}),
    parseResponse(res, bodyText, params) {
      if (res.status === 404) {
        return { found: false, ghsa_id: params?.ghsa_id ?? null, advisories: [], status_code: 404 };
      }
      const normalizeAdv = (a: Record<string, unknown>) => ({
        ghsa_id: asNullableString(a.ghsa_id),
        cve_id: asNullableString(a.cve_id),
        summary: asNullableString(a.summary),
        severity: asNullableString(a.severity),
        published_at: asNullableString(a.published_at),
        updated_at: asNullableString(a.updated_at),
        withdrawn_at: asNullableString(a.withdrawn_at),
        html_url: asNullableString(a.html_url),
        cvss: isPlainObject(a.cvss) ? a.cvss : null
      });
      const parsed: unknown = JSON.parse(bodyText);
      if (isPlainObject(parsed)) {
        const adv = normalizeAdv(parsed);
        return { found: true, count: 1, advisory: adv, advisories: [adv] };
      }
      if (!Array.isArray(parsed)) {
        throw new Error('GitHub Advisories response must be JSON array or object');
      }
      const advisories = parsed.filter(isPlainObject).slice(0, params?.per_page ?? 20).map(normalizeAdv);
      return { found: advisories.length > 0, count: advisories.length, advisories };
    }
  });

  // 11. ots-verify (binary OpenTimestamps calendar proof lookup)
  registry.register({
    slug: 'ots-verify',
    name: 'OpenTimestamps Calendar Proof Lookup',
    provider: 'OpenTimestamps Calendar',
    description: 'Fetch and parse binary OpenTimestamps calendar attestations (Bitcoin block height & pending calendar URIs).',
    capability: 'onchain-data',
    upstreamBaseUrl: 'https://a.pool.eternitywall.com',
    allowedBaseUrls: [
      'https://alice.btc.calendar.opentimestamps.org',
      'https://bob.btc.calendar.opentimestamps.org'
    ],
    httpMethod: 'GET',
    binaryResponse: true,
    maxBytes: 256 * 1024,
    maxRedirects: 0,
    acceptedStatuses: [404],
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { requestsPerSecond: 2, burst: 3, minIntervalMs: 500 },
    cacheTtlMs: 5 * MIN_MS,
    paramsSchema: z.object({
      commitment: z
        .string()
        .trim()
        .regex(HEX64_RE, 'commitment must be a 64-character hex SHA-256 commitment')
        .transform((s) => s.toLowerCase()),
      calendar: z.enum(['eternitywall', 'alice', 'bob']).optional().default('eternitywall')
    }),
    inputSchema: {
      type: 'object',
      properties: {
        commitment: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' },
        calendar: { type: 'string', enum: ['eternitywall', 'alice', 'bob'], default: 'eternitywall' }
      },
      required: ['commitment']
    },
    buildRequest(params) {
      const base = OTS_CALENDAR_URLS[params.calendar];
      return {
        url: `${base}/timestamp/${params.commitment}`,
        headers: { Accept: 'application/octet-stream' }
      };
    },
    parseResponse(res, _bodyText, params) {
      if (res.status === 404) {
        return {
          found: false,
          commitment: params?.commitment ?? null,
          calendar: params?.calendar ?? 'eternitywall',
          status: 'not_found',
          attested_on_bitcoin: false,
          bitcoin_block_heights: [],
          bitcoin_attestations: [],
          pending_attestations: []
        };
      }
      if (!res.bodyBytes || !Buffer.isBuffer(res.bodyBytes)) {
        throw new Error('OpenTimestamps response missing binary bodyBytes');
      }
      const parsed = parseOtsBinaryProof(res.bodyBytes);
      return {
        found: true,
        commitment: params?.commitment ?? null,
        calendar: params?.calendar ?? 'eternitywall',
        ...parsed
      };
    }
  });

  // 12. wayback-cdx
  registry.register({
    slug: 'wayback-cdx',
    name: 'Wayback Machine CDX Snapshot Index',
    provider: 'Internet Archive Wayback Machine',
    description: 'Query historical web capture timestamps and archive URLs from the Wayback Machine CDX API.',
    capability: 'web-monitoring',
    upstreamBaseUrl: 'https://web.archive.org',
    httpMethod: 'GET',
    maxBytes: 4 * 1024 * 1024,
    maxRedirects: 0,
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'web.archive.org', requestsPerSecond: 1, burst: 2, minIntervalMs: 1_000 },
    cacheTtlMs: HOUR_MS,
    paramsSchema: z.object({
      url: z.string().transform((raw, ctx) => {
        const valid = validateWaybackTargetUrl(raw);
        if (!valid) {
          ctx.addIssue({
            code: 'custom',
            message: 'url must be a public http(s) URL (no private IPs, blocked hosts, or wildcards)'
          });
          return z.NEVER;
        }
        return valid;
      }),
      from: z.string().trim().regex(WAYBACK_TS_RE, 'from must be 4-14 numeric digits').optional(),
      to: z.string().trim().regex(WAYBACK_TS_RE, 'to must be 4-14 numeric digits').optional(),
      match_type: z.enum(['exact', 'prefix', 'host', 'domain']).optional().default('exact'),
      collapse: z.enum(['digest', 'timestamp:8', 'timestamp:6', 'urlkey']).optional(),
      limit: optionalIntWithDefault(1, 100, 20)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', format: 'uri', maxLength: 2048 },
        from: { type: 'string', pattern: '^\\d{4,14}$' },
        to: { type: 'string', pattern: '^\\d{4,14}$' },
        match_type: { type: 'string', enum: ['exact', 'prefix', 'host', 'domain'], default: 'exact' },
        collapse: { type: 'string', enum: ['digest', 'timestamp:8', 'timestamp:6', 'urlkey'] },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
      },
      required: ['url']
    },
    buildRequest(params) {
      const u = new URL('/cdx/search/cdx', 'https://web.archive.org');
      u.searchParams.set('url', params.url);
      u.searchParams.set('output', 'json');
      u.searchParams.set('fl', 'timestamp,original,mimetype,statuscode,digest,length');
      u.searchParams.set('matchType', params.match_type);
      u.searchParams.set('limit', String(params.limit));
      if (params.from) u.searchParams.set('from', params.from);
      if (params.to) u.searchParams.set('to', params.to);
      if (params.collapse) u.searchParams.set('collapse', params.collapse);
      return {
        url: u.toString(),
        headers: { ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse(_res, bodyText, params) {
      const parsed: unknown = JSON.parse(bodyText);
      if (!Array.isArray(parsed)) {
        throw new Error('Wayback CDX response must be a JSON 2D array');
      }
      if (parsed.length <= 1) {
        return { url: params?.url ?? null, count: 0, snapshots: [] };
      }
      const header = Array.isArray(parsed[0]) ? parsed[0].map(String) : [];
      const limit = params?.limit ?? 20;
      const snapshots = [];
      for (let i = 1; i < parsed.length && snapshots.length < limit; i++) {
        const row = parsed[i];
        if (!Array.isArray(row)) continue;
        const rec: Record<string, string | null> = {};
        for (let j = 0; j < header.length; j++) {
          rec[header[j]] = typeof row[j] === 'string' ? row[j] : row[j] != null ? String(row[j]) : null;
        }
        const ts = rec.timestamp ?? null;
        const orig = rec.original ?? null;
        snapshots.push({
          timestamp: ts,
          original: orig,
          mimetype: rec.mimetype ?? null,
          statuscode: rec.statuscode ?? null,
          digest: rec.digest ?? null,
          length: asOptionalNumber(rec.length),
          archive_url: ts && orig ? `https://web.archive.org/web/${ts}/${orig}` : null
        });
      }
      return {
        url: params?.url ?? null,
        count: snapshots.length,
        snapshots
      };
    }
  });
}
