import { isIPv4, isIPv6 } from 'node:net';
import { z } from 'zod';
import { type BuiltUpstreamRequest, type VendorRegistry } from '../registry.js';
import { isBlockedHostname, isPrivateIp } from '../safe-fetch.js';

// Wave 1C: 11 $0-COGS public API wrappers covering weather/geo (Open-Meteo),
// domain/DNS intelligence (RDAP, Cloudflare DoH), and security/lifecycle
// (CISA KEV, OSV.dev, endoflife.date, Nager.Date).
// Strictly self-contained inside router/src/ with zero additional dependencies.

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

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

const RFC1123_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOH_OWNER_LABEL_RE = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;
const ALPHA_TLD_RE = /^[a-z]{2,63}$/;
const PUNYCODE_TLD_RE = /^xn--[a-z0-9-]{1,59}[a-z0-9]$/;
const IP_CHARS_RE = /^[0-9a-fA-F:.]+$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const WS_OR_CONTROL_RE = /[\s\u0000-\u001f\u007f]/;
const TIMEZONE_RE = /^(?:auto|UTC|GMT|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){1,2})$/;
const CVE_ID_RE = /^CVE-\d{4}-\d{4,}$/i;
const OSV_VULN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,62}[A-Za-z0-9]$/;
const ENDOFLIFE_PRODUCT_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const COUNTRY_CODE_RE = /^[A-Za-z]{2}$/;

const OPEN_METEO_CURRENT_VARS = [
  'temperature_2m',
  'relative_humidity_2m',
  'apparent_temperature',
  'is_day',
  'precipitation',
  'rain',
  'showers',
  'snowfall',
  'weather_code',
  'cloud_cover',
  'pressure_msl',
  'surface_pressure',
  'wind_speed_10m',
  'wind_direction_10m',
  'wind_gusts_10m'
] as const;

const OPEN_METEO_DEFAULT_CURRENT: readonly (typeof OPEN_METEO_CURRENT_VARS)[number][] = [
  'temperature_2m',
  'relative_humidity_2m',
  'apparent_temperature',
  'precipitation',
  'weather_code',
  'wind_speed_10m'
];

const OPEN_METEO_DAILY_VARS = [
  'weather_code',
  'temperature_2m_max',
  'temperature_2m_min',
  'apparent_temperature_max',
  'apparent_temperature_min',
  'sunrise',
  'sunset',
  'daylight_duration',
  'sunshine_duration',
  'uv_index_max',
  'precipitation_sum',
  'rain_sum',
  'showers_sum',
  'snowfall_sum',
  'precipitation_hours',
  'precipitation_probability_max',
  'wind_speed_10m_max',
  'wind_gusts_10m_max',
  'wind_direction_10m_dominant'
] as const;

const OPEN_METEO_DEFAULT_DAILY: readonly (typeof OPEN_METEO_DAILY_VARS)[number][] = [
  'weather_code',
  'temperature_2m_max',
  'temperature_2m_min',
  'precipitation_sum',
  'precipitation_probability_max',
  'wind_speed_10m_max'
];

const OPEN_METEO_ARCHIVE_DAILY_VARS = [
  'weather_code',
  'temperature_2m_max',
  'temperature_2m_min',
  'temperature_2m_mean',
  'apparent_temperature_max',
  'apparent_temperature_min',
  'apparent_temperature_mean',
  'sunrise',
  'sunset',
  'daylight_duration',
  'sunshine_duration',
  'precipitation_sum',
  'rain_sum',
  'snowfall_sum',
  'precipitation_hours',
  'wind_speed_10m_max',
  'wind_gusts_10m_max',
  'wind_direction_10m_dominant',
  'shortwave_radiation_sum',
  'et0_fao_evapotranspiration'
] as const;

const OPEN_METEO_ARCHIVE_DEFAULT_DAILY: readonly (typeof OPEN_METEO_ARCHIVE_DAILY_VARS)[number][] = [
  'weather_code',
  'temperature_2m_max',
  'temperature_2m_min',
  'temperature_2m_mean',
  'precipitation_sum',
  'wind_speed_10m_max'
];

const DOH_RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SOA', 'CAA', 'SRV'] as const;

const DNS_STATUS_NAMES: Record<number, string> = {
  0: 'NOERROR',
  1: 'FORMERR',
  2: 'SERVFAIL',
  3: 'NXDOMAIN',
  4: 'NOTIMP',
  5: 'REFUSED'
};

const OSV_ECOSYSTEMS = [
  'npm',
  'PyPI',
  'Go',
  'crates.io',
  'Maven',
  'NuGet',
  'Packagist',
  'RubyGems',
  'Pub',
  'Hex',
  'Debian',
  'Alpine',
  'Ubuntu',
  'Red Hat',
  'OSS-Fuzz',
  'Linux',
  'Android',
  'GitHub Actions',
  'CRAN',
  'Hackage',
  'SwiftURL',
  'ConanCenter',
  'Bioconductor',
  'Bitnami',
  'Chainguard',
  'AlmaLinux',
  'Rocky Linux',
  'SUSE',
  'openSUSE',
  'Wolfi',
  'GHC',
  'Kubernetes',
  'Photon OS',
  'Mageia',
  'MinGW',
  'Julia',
  'VSCode'
] as const;

const MAX_OSV_QUERY_RESULTS = 100;
const CISA_KEV_FEED_URL =
  'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';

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

function parseStrictUtcDate(raw: string): number | null {
  const match = ISO_DATE_RE.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1940 || year > 2100) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utcMs = Date.UTC(year, month - 1, day);
  const dt = new Date(utcMs);
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return utcMs;
}

function normalizeAndValidateDomain(raw: string, opts: { allowUnderscoreLabels: boolean }): string | null {
  let domain = raw.trim().toLowerCase();
  if (domain.endsWith('.')) {
    domain = domain.slice(0, -1);
  }
  if (!domain || domain.length > 253) return null;
  if (domain.includes(':') || WS_OR_CONTROL_RE.test(domain)) return null;
  if (isIPv4(domain) || isIPv6(domain) || isBlockedHostname(domain)) return null;

  const labels = domain.split('.');
  if (labels.length < 2) return null;

  const tld = labels[labels.length - 1];
  if (RESERVED_TLDS.has(tld)) return null;
  if (!ALPHA_TLD_RE.test(tld) && !PUNYCODE_TLD_RE.test(tld)) return null;

  const labelRe = opts.allowUnderscoreLabels ? DOH_OWNER_LABEL_RE : RFC1123_LABEL_RE;
  for (let i = 0; i < labels.length - 1; i++) {
    if (!labelRe.test(labels[i])) return null;
  }
  // Reject IP-like all-numeric/hex/octal label sequences as defense in depth
  if (labels.every((lbl) => /^(?:0x[0-9a-f]+|\d+)$/.test(lbl))) return null;

  return domain;
}

function normalizeAndValidatePublicIp(raw: string): string | null {
  const ip = raw.trim();
  if (!ip || !IP_CHARS_RE.test(ip)) return null;
  if (!isIPv4(ip) && !isIPv6(ip)) return null;
  if (isIPv4(ip)) {
    const octets = ip.split('.');
    if (octets.some((o) => o.length > 1 && o.startsWith('0'))) return null;
  }
  if (isPrivateIp(ip)) return null;
  return ip.toLowerCase();
}

function extractPathSegmentAfter(urlStr: string, marker: string): string | null {
  try {
    const pathname = new URL(urlStr).pathname;
    const idx = pathname.indexOf(marker);
    if (idx === -1) return null;
    const tail = pathname.slice(idx + marker.length).replace(/\/+$/, '');
    return tail ? decodeURIComponent(tail) : null;
  } catch {
    return null;
  }
}

function extractVcardFn(entity: Record<string, unknown>): string | null {
  const vcard = entity.vcardArray;
  if (!Array.isArray(vcard) || vcard.length < 2 || !Array.isArray(vcard[1])) return null;
  for (const prop of vcard[1]) {
    if (Array.isArray(prop) && prop.length >= 4 && prop[0] === 'fn' && typeof prop[3] === 'string') {
      return prop[3];
    }
  }
  return null;
}

function normalizeRdapEvents(raw: unknown): Array<{ action: string; date: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ action: string; date: string }> = [];
  for (const ev of raw) {
    if (!isPlainObject(ev)) continue;
    if (typeof ev.eventAction === 'string' && typeof ev.eventDate === 'string') {
      out.push({ action: ev.eventAction, date: ev.eventDate });
    }
  }
  return out;
}

function normalizeRdapEntities(
  raw: unknown
): Array<{ handle: string | null; roles: string[]; name: string | null }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ handle: string | null; roles: string[]; name: string | null }> = [];
  for (const ent of raw.slice(0, 20)) {
    if (!isPlainObject(ent)) continue;
    out.push({
      handle: typeof ent.handle === 'string' ? ent.handle : null,
      roles: Array.isArray(ent.roles) ? ent.roles.filter((r): r is string => typeof r === 'string') : [],
      name: extractVcardFn(ent)
    });
  }
  return out;
}

function summarizeOsvVuln(v: Record<string, unknown>) {
  const rawAffected = Array.isArray(v.affected) ? v.affected : [];
  const affected = rawAffected
    .filter((a): a is Record<string, unknown> => isPlainObject(a))
    .slice(0, 20)
    .map((a) => {
      const pkg = isPlainObject(a.package) ? a.package : null;
      const ranges = Array.isArray(a.ranges)
        ? a.ranges
            .filter((r): r is Record<string, unknown> => isPlainObject(r))
            .slice(0, 10)
            .map((r) => ({
              type: typeof r.type === 'string' ? r.type : null,
              events: Array.isArray(r.events) ? r.events.slice(0, 20) : []
            }))
        : [];
      return {
        ecosystem: typeof pkg?.ecosystem === 'string' ? pkg.ecosystem : null,
        package: typeof pkg?.name === 'string' ? pkg.name : null,
        versions_count: Array.isArray(a.versions) ? a.versions.length : 0,
        ranges
      };
    });

  return {
    id: typeof v.id === 'string' ? v.id : null,
    summary: typeof v.summary === 'string' ? v.summary : null,
    aliases: Array.isArray(v.aliases)
      ? v.aliases.filter((s): s is string => typeof s === 'string').slice(0, 20)
      : [],
    published: typeof v.published === 'string' ? v.published : null,
    modified: typeof v.modified === 'string' ? v.modified : null,
    withdrawn: typeof v.withdrawn === 'string' ? v.withdrawn : null,
    severity: Array.isArray(v.severity)
      ? v.severity
          .filter((s): s is Record<string, unknown> => isPlainObject(s))
          .slice(0, 10)
          .map((s) => ({
            type: typeof s.type === 'string' ? s.type : null,
            score: typeof s.score === 'string' ? s.score : null
          }))
      : [],
    affected_count: rawAffected.length,
    affected
  };
}

function preserveBoolOrString(val: unknown): boolean | string | null {
  if (typeof val === 'boolean' || typeof val === 'string') return val;
  return null;
}

interface CompactKevEntry {
  cve_id: string;
  vendor: string;
  product: string;
  vulnerability_name: string;
  date_added: string | null;
  short_description: string | null;
  required_action: string | null;
  due_date: string | null;
  known_ransomware_campaign_use: boolean;
  known_ransomware_campaign_use_raw: string | null;
  cwes: string[];
}

interface CompactKevCatalog {
  catalog_version: string | null;
  date_released: string | null;
  catalog_count: number;
  vulnerabilities: CompactKevEntry[];
}

export interface WeatherSecurityDomainOptions {
  openMeteoCommercialApiKey?: string;
}

export function registerWeatherSecurityDomainWrappers(
  registry: VendorRegistry,
  opts?: WeatherSecurityDomainOptions
): void {
  const openMeteoKey =
    typeof opts?.openMeteoCommercialApiKey === 'string'
      ? opts.openMeteoCommercialApiKey.trim()
      : '';

  if (openMeteoKey.length > 0) {
    const attachOpenMeteoApiKey = (req: BuiltUpstreamRequest): BuiltUpstreamRequest => {
      const url = new URL(req.url);
      url.searchParams.set('apikey', openMeteoKey);
      return { ...req, url: url.toString() };
    };

    // 1. open-meteo-forecast
    const openMeteoForecastParams = z.object({
      latitude: z.number().finite().min(-90).max(90),
      longitude: z.number().finite().min(-180).max(180),
      current: z.array(z.enum(OPEN_METEO_CURRENT_VARS)).min(1).max(20).optional(),
      daily: z.array(z.enum(OPEN_METEO_DAILY_VARS)).min(1).max(20).optional(),
      temperature_unit: z.enum(['celsius', 'fahrenheit']).optional(),
      forecast_days: z.number().int().min(1).max(16).optional(),
      timezone: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .regex(TIMEZONE_RE, 'timezone must be auto, UTC, GMT, or an IANA timezone name')
        .optional()
    });

    registry.register({
      slug: 'open-meteo-forecast',
      name: 'Open-Meteo Weather Forecast',
      provider: 'Open-Meteo',
      description: 'Current weather conditions and multi-day forecast by latitude and longitude.',
      capability: 'weather-geo',
      upstreamBaseUrl: 'https://customer-api.open-meteo.com',
      httpMethod: 'GET',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      paramsSchema: openMeteoForecastParams,
      inputSchema: {
        type: 'object',
        properties: {
          latitude: { type: 'number', minimum: -90, maximum: 90 },
          longitude: { type: 'number', minimum: -180, maximum: 180 },
          current: { type: 'array', items: { type: 'string', enum: [...OPEN_METEO_CURRENT_VARS] } },
          daily: { type: 'array', items: { type: 'string', enum: [...OPEN_METEO_DAILY_VARS] } },
          temperature_unit: { type: 'string', enum: ['celsius', 'fahrenheit'] },
          forecast_days: { type: 'integer', minimum: 1, maximum: 16 },
          timezone: { type: 'string' }
        },
        required: ['latitude', 'longitude'],
        additionalProperties: false
      },
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { requestsPerSecond: 5, burst: 5, bucketKey: 'open-meteo' },
      cacheTtlMs: 15 * MIN_MS,
      buildRequest(params) {
        const currentVars = [...new Set(params.current ?? OPEN_METEO_DEFAULT_CURRENT)];
        const dailyVars = [...new Set(params.daily ?? OPEN_METEO_DEFAULT_DAILY)];
        const qs = new URLSearchParams({
          latitude: String(params.latitude),
          longitude: String(params.longitude),
          current: currentVars.join(','),
          daily: dailyVars.join(','),
          temperature_unit: params.temperature_unit ?? 'celsius',
          forecast_days: String(params.forecast_days ?? 7),
          timezone: params.timezone ?? 'auto'
        });
        return {
          url: `https://customer-api.open-meteo.com/v1/forecast?${qs.toString()}`,
          headers: { Accept: 'application/json' }
        };
      },
      prepareFetch: attachOpenMeteoApiKey,
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'open-meteo-forecast');
        if (data.error === true) {
          throw new Error(typeof data.reason === 'string' ? data.reason : 'Open-Meteo returned error');
        }
        return {
          latitude: typeof data.latitude === 'number' ? data.latitude : null,
          longitude: typeof data.longitude === 'number' ? data.longitude : null,
          elevation: typeof data.elevation === 'number' ? data.elevation : null,
          timezone: typeof data.timezone === 'string' ? data.timezone : null,
          timezone_abbreviation:
            typeof data.timezone_abbreviation === 'string' ? data.timezone_abbreviation : null,
          utc_offset_seconds:
            typeof data.utc_offset_seconds === 'number' ? data.utc_offset_seconds : null,
          current_units: isPlainObject(data.current_units) ? data.current_units : null,
          current: isPlainObject(data.current) ? data.current : null,
          daily_units: isPlainObject(data.daily_units) ? data.daily_units : null,
          daily: isPlainObject(data.daily) ? data.daily : null
        };
      }
    });

    // 2. open-meteo-geocode
    const openMeteoGeocodeParams = z.object({
      query: z
        .string()
        .trim()
        .min(2)
        .max(100)
        .refine((s) => !CONTROL_CHARS_RE.test(s), 'query must not contain control characters'),
      count: z.number().int().min(1).max(20).optional()
    });

    registry.register({
      slug: 'open-meteo-geocode',
      name: 'Open-Meteo Geocoding',
      provider: 'Open-Meteo',
      description: 'Forward geocode place names to coordinates, country, population, and timezone.',
      capability: 'weather-geo',
      upstreamBaseUrl: 'https://customer-geocoding-api.open-meteo.com',
      httpMethod: 'GET',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      paramsSchema: openMeteoGeocodeParams,
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 2, maxLength: 100 },
          count: { type: 'integer', minimum: 1, maximum: 20 }
        },
        required: ['query'],
        additionalProperties: false
      },
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { requestsPerSecond: 5, burst: 5, bucketKey: 'open-meteo' },
      cacheTtlMs: DAY_MS,
      buildRequest(params) {
        const qs = new URLSearchParams({
          name: params.query,
          count: String(params.count ?? 5),
          language: 'en',
          format: 'json'
        });
        return {
          url: `https://customer-geocoding-api.open-meteo.com/v1/search?${qs.toString()}`,
          headers: { Accept: 'application/json' }
        };
      },
      prepareFetch: attachOpenMeteoApiKey,
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'open-meteo-geocode');
        if (data.error === true) {
          throw new Error(typeof data.reason === 'string' ? data.reason : 'Open-Meteo returned error');
        }
        const rawResults = Array.isArray(data.results) ? data.results : [];
        const results = rawResults
          .filter((r): r is Record<string, unknown> => isPlainObject(r))
          .map((r) => ({
            id: typeof r.id === 'number' ? r.id : null,
            name: typeof r.name === 'string' ? r.name : null,
            latitude: typeof r.latitude === 'number' ? r.latitude : null,
            longitude: typeof r.longitude === 'number' ? r.longitude : null,
            elevation: typeof r.elevation === 'number' ? r.elevation : null,
            feature_code: typeof r.feature_code === 'string' ? r.feature_code : null,
            country_code: typeof r.country_code === 'string' ? r.country_code : null,
            country: typeof r.country === 'string' ? r.country : null,
            admin1: typeof r.admin1 === 'string' ? r.admin1 : null,
            admin2: typeof r.admin2 === 'string' ? r.admin2 : null,
            timezone: typeof r.timezone === 'string' ? r.timezone : null,
            population: typeof r.population === 'number' ? r.population : null
          }));
        return {
          count: results.length,
          results
        };
      }
    });

    // 3. open-meteo-archive
    const openMeteoArchiveParams = z
      .object({
        latitude: z.number().finite().min(-90).max(90),
        longitude: z.number().finite().min(-180).max(180),
        start_date: z.string().trim(),
        end_date: z.string().trim(),
        daily: z.array(z.enum(OPEN_METEO_ARCHIVE_DAILY_VARS)).min(1).max(20).optional(),
        temperature_unit: z.enum(['celsius', 'fahrenheit']).optional()
      })
      .superRefine((val, ctx) => {
        const startMs = parseStrictUtcDate(val.start_date);
        if (startMs === null) {
          ctx.addIssue({
            code: 'custom',
            path: ['start_date'],
            message: 'start_date must be a valid YYYY-MM-DD calendar date in [1940, 2100]'
          });
        }
        const endMs = parseStrictUtcDate(val.end_date);
        if (endMs === null) {
          ctx.addIssue({
            code: 'custom',
            path: ['end_date'],
            message: 'end_date must be a valid YYYY-MM-DD calendar date in [1940, 2100]'
          });
        }
        if (startMs !== null && endMs !== null) {
          if (startMs > endMs) {
            ctx.addIssue({
              code: 'custom',
              path: ['end_date'],
              message: 'end_date must be on or after start_date'
            });
          } else if (Math.round((endMs - startMs) / DAY_MS) > 366) {
            ctx.addIssue({
              code: 'custom',
              path: ['end_date'],
              message: 'date range span must not exceed 366 days'
            });
          }
        }
      });

    registry.register({
      slug: 'open-meteo-archive',
      name: 'Open-Meteo Historical Weather Archive',
      provider: 'Open-Meteo',
      description: 'Historical daily weather observations by coordinates and date range.',
      capability: 'weather-geo',
      upstreamBaseUrl: 'https://customer-archive-api.open-meteo.com',
      httpMethod: 'GET',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      paramsSchema: openMeteoArchiveParams,
      inputSchema: {
        type: 'object',
        properties: {
          latitude: { type: 'number', minimum: -90, maximum: 90 },
          longitude: { type: 'number', minimum: -180, maximum: 180 },
          start_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          end_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          daily: { type: 'array', items: { type: 'string', enum: [...OPEN_METEO_ARCHIVE_DAILY_VARS] } },
          temperature_unit: { type: 'string', enum: ['celsius', 'fahrenheit'] }
        },
        required: ['latitude', 'longitude', 'start_date', 'end_date'],
        additionalProperties: false
      },
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { requestsPerSecond: 5, burst: 5, bucketKey: 'open-meteo' },
      cacheTtlMs: DAY_MS,
      buildRequest(params) {
        const dailyVars = [...new Set(params.daily ?? OPEN_METEO_ARCHIVE_DEFAULT_DAILY)];
        const qs = new URLSearchParams({
          latitude: String(params.latitude),
          longitude: String(params.longitude),
          start_date: params.start_date,
          end_date: params.end_date,
          daily: dailyVars.join(','),
          temperature_unit: params.temperature_unit ?? 'celsius'
        });
        return {
          url: `https://customer-archive-api.open-meteo.com/v1/archive?${qs.toString()}`,
          headers: { Accept: 'application/json' }
        };
      },
      prepareFetch: attachOpenMeteoApiKey,
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'open-meteo-archive');
        if (data.error === true) {
          throw new Error(typeof data.reason === 'string' ? data.reason : 'Open-Meteo returned error');
        }
        return {
          latitude: typeof data.latitude === 'number' ? data.latitude : null,
          longitude: typeof data.longitude === 'number' ? data.longitude : null,
          elevation: typeof data.elevation === 'number' ? data.elevation : null,
          timezone: typeof data.timezone === 'string' ? data.timezone : null,
          timezone_abbreviation:
            typeof data.timezone_abbreviation === 'string' ? data.timezone_abbreviation : null,
          utc_offset_seconds:
            typeof data.utc_offset_seconds === 'number' ? data.utc_offset_seconds : null,
          daily_units: isPlainObject(data.daily_units) ? data.daily_units : null,
          daily: isPlainObject(data.daily) ? data.daily : null
        };
      }
    });
  }

  // 4. rdap-domain
  const rdapDomainParams = z.object({
    domain: z.string().transform((raw, ctx) => {
      const normalized = normalizeAndValidateDomain(raw, { allowUnderscoreLabels: false });
      if (!normalized) {
        ctx.addIssue({
          code: 'custom',
          message: 'domain must be a valid public RFC 1123 domain name'
        });
        return z.NEVER;
      }
      return normalized;
    })
  });

  registry.register({
    slug: 'rdap-domain',
    name: 'RDAP Domain Lookup',
    provider: 'RDAP.org',
    description: 'Authoritative RDAP domain registration record via rdap.org bootstrap.',
    capability: 'domain-intel',
    upstreamBaseUrl: 'https://rdap.org',
    httpMethod: 'GET',
    paramsSchema: rdapDomainParams,
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', minLength: 4, maxLength: 254 }
      },
      required: ['domain'],
      additionalProperties: false
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { requestsPerSecond: 2, burst: 3, bucketKey: 'rdap.org' },
    cacheTtlMs: 15 * MIN_MS,
    allowCrossOriginRedirects: true,
    maxRedirects: 3,
    acceptedStatuses: [404],
    buildRequest({ domain }) {
      return {
        url: `https://rdap.org/domain/${encodeURIComponent(domain)}`,
        headers: { Accept: 'application/rdap+json, application/json' }
      };
    },
    parseResponse(res, bodyText, params) {
      if (res.status === 404) {
        return {
          found: false,
          domain: extractPathSegmentAfter(res.url, '/domain/') ?? params?.domain ?? null,
          status_code: 404
        };
      }
      const data = parseJsonObject(bodyText, 'rdap-domain');
      const events = normalizeRdapEvents(data.events);
      const eventDate = (action: string) =>
        events.find((e) => e.action.toLowerCase() === action)?.date ?? null;

      let registrar: { name: string | null; handle: string | null; iana_id: string | null } | null =
        null;
      if (Array.isArray(data.entities)) {
        for (const ent of data.entities) {
          if (
            isPlainObject(ent) &&
            Array.isArray(ent.roles) &&
            ent.roles.some((r) => typeof r === 'string' && r.toLowerCase() === 'registrar')
          ) {
            let ianaId: string | null = null;
            if (Array.isArray(ent.publicIds)) {
              for (const pid of ent.publicIds) {
                if (
                  isPlainObject(pid) &&
                  typeof pid.identifier === 'string' &&
                  typeof pid.type === 'string' &&
                  pid.type.toLowerCase().includes('iana')
                ) {
                  ianaId = pid.identifier;
                  break;
                }
              }
            }
            registrar = {
              name: extractVcardFn(ent),
              handle: typeof ent.handle === 'string' ? ent.handle : null,
              iana_id: ianaId
            };
            break;
          }
        }
      }

      const nameservers = Array.isArray(data.nameservers)
        ? data.nameservers
            .map((ns) =>
              isPlainObject(ns) && typeof ns.ldhName === 'string' ? ns.ldhName.toLowerCase() : null
            )
            .filter((s): s is string => Boolean(s))
        : [];

      return {
        found: true,
        domain:
          typeof data.ldhName === 'string'
            ? data.ldhName.toLowerCase()
            : typeof data.unicodeName === 'string'
              ? data.unicodeName
              : (extractPathSegmentAfter(res.url, '/domain/') ?? params?.domain ?? null),
        handle: typeof data.handle === 'string' ? data.handle : null,
        status: Array.isArray(data.status)
          ? data.status.filter((s): s is string => typeof s === 'string')
          : [],
        nameservers,
        registrar,
        created: eventDate('registration'),
        updated: eventDate('last changed'),
        expires: eventDate('expiration'),
        events,
        dnssec_signed:
          isPlainObject(data.secureDNS) && typeof data.secureDNS.delegationSigned === 'boolean'
            ? data.secureDNS.delegationSigned
            : null,
        source_url: res.url
      };
    }
  });

  // 5. rdap-ip
  const rdapIpParams = z.object({
    ip: z.string().transform((raw, ctx) => {
      const normalized = normalizeAndValidatePublicIp(raw);
      if (!normalized) {
        ctx.addIssue({
          code: 'custom',
          message: 'ip must be a valid public IPv4 or IPv6 address (no CIDR, brackets, or zone IDs)'
        });
        return z.NEVER;
      }
      return normalized;
    })
  });

  registry.register({
    slug: 'rdap-ip',
    name: 'RDAP IP Network Lookup',
    provider: 'RDAP.org',
    description: 'Authoritative RDAP IPv4/IPv6 network allocation and registry record via rdap.org.',
    capability: 'domain-intel',
    upstreamBaseUrl: 'https://rdap.org',
    httpMethod: 'GET',
    paramsSchema: rdapIpParams,
    inputSchema: {
      type: 'object',
      properties: {
        ip: { type: 'string', minLength: 3, maxLength: 45 }
      },
      required: ['ip'],
      additionalProperties: false
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { requestsPerSecond: 2, burst: 3, bucketKey: 'rdap.org' },
    cacheTtlMs: HOUR_MS,
    allowCrossOriginRedirects: true,
    maxRedirects: 3,
    acceptedStatuses: [404],
    buildRequest({ ip }) {
      // Preserve literal IPv6 colons (ip already validated strictly against /^[0-9a-fA-F:.]+$/)
      return {
        url: `https://rdap.org/ip/${ip}`,
        headers: { Accept: 'application/rdap+json, application/json' }
      };
    },
    parseResponse(res, bodyText, params) {
      if (res.status === 404) {
        return {
          found: false,
          ip: extractPathSegmentAfter(res.url, '/ip/') ?? params?.ip ?? null,
          status_code: 404
        };
      }
      const data = parseJsonObject(bodyText, 'rdap-ip');
      const cidrs: string[] = [];
      if (Array.isArray(data.cidr0_cidrs)) {
        for (const c of data.cidr0_cidrs) {
          if (!isPlainObject(c)) continue;
          const prefix =
            typeof c.v4prefix === 'string'
              ? c.v4prefix
              : typeof c.v6prefix === 'string'
                ? c.v6prefix
                : null;
          if (prefix && typeof c.length === 'number' && Number.isInteger(c.length)) {
            cidrs.push(`${prefix}/${c.length}`);
          }
        }
      }

      return {
        found: true,
        handle: typeof data.handle === 'string' ? data.handle : null,
        name: typeof data.name === 'string' ? data.name : null,
        type: typeof data.type === 'string' ? data.type : null,
        country: typeof data.country === 'string' ? data.country : null,
        ip_version: typeof data.ipVersion === 'string' ? data.ipVersion : null,
        start_address: typeof data.startAddress === 'string' ? data.startAddress : null,
        end_address: typeof data.endAddress === 'string' ? data.endAddress : null,
        cidrs,
        parent_handle: typeof data.parentHandle === 'string' ? data.parentHandle : null,
        status: Array.isArray(data.status)
          ? data.status.filter((s): s is string => typeof s === 'string')
          : [],
        events: normalizeRdapEvents(data.events),
        entities: normalizeRdapEntities(data.entities),
        source_url: res.url
      };
    }
  });

  // 6. cloudflare-doh-lookup
  const cloudflareDohParams = z.object({
    domain: z.string().transform((raw, ctx) => {
      const normalized = normalizeAndValidateDomain(raw, { allowUnderscoreLabels: true });
      if (!normalized) {
        ctx.addIssue({
          code: 'custom',
          message: 'domain must be a valid public DNS owner name'
        });
        return z.NEVER;
      }
      return normalized;
    }),
    type: z
      .string()
      .transform((s) => s.trim().toUpperCase())
      .pipe(z.enum(DOH_RECORD_TYPES))
  });

  registry.register({
    slug: 'cloudflare-doh-lookup',
    name: 'Cloudflare DNS-over-HTTPS Lookup',
    provider: 'Cloudflare DNS',
    description: 'DNS record lookup via Cloudflare DNS-over-HTTPS JSON API.',
    capability: 'domain-intel',
    upstreamBaseUrl: 'https://cloudflare-dns.com',
    httpMethod: 'GET',
    paramsSchema: cloudflareDohParams,
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', minLength: 4, maxLength: 254 },
        type: { type: 'string', enum: [...DOH_RECORD_TYPES] }
      },
      required: ['domain', 'type'],
      additionalProperties: false
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { requestsPerSecond: 10, burst: 10 },
    cacheTtlMs: MIN_MS,
    buildRequest({ domain, type }) {
      const qs = new URLSearchParams({ name: domain, type });
      return {
        url: `https://cloudflare-dns.com/dns-query?${qs.toString()}`,
        headers: { Accept: 'application/dns-json' }
      };
    },
    parseResponse(_res, bodyText) {
      const data = parseJsonObject(bodyText, 'cloudflare-doh-lookup');
      const status = typeof data.Status === 'number' ? data.Status : null;
      const mapRecords = (raw: unknown) =>
        Array.isArray(raw)
          ? raw
              .filter((r): r is Record<string, unknown> => isPlainObject(r))
              .map((r) => ({
                name: typeof r.name === 'string' ? r.name : null,
                type: typeof r.type === 'number' ? r.type : null,
                ttl: typeof r.TTL === 'number' ? r.TTL : null,
                data: typeof r.data === 'string' ? r.data : null
              }))
          : [];
      const firstQuestion =
        Array.isArray(data.Question) && data.Question.length > 0 && isPlainObject(data.Question[0])
          ? {
              name: typeof data.Question[0].name === 'string' ? data.Question[0].name : null,
              type: typeof data.Question[0].type === 'number' ? data.Question[0].type : null
            }
          : null;

      return {
        status,
        status_name: status !== null ? (DNS_STATUS_NAMES[status] ?? `RCODE_${status}`) : null,
        truncated: Boolean(data.TC),
        recursion_desired: Boolean(data.RD),
        recursion_available: Boolean(data.RA),
        authentic_data: Boolean(data.AD),
        checking_disabled: Boolean(data.CD),
        question: firstQuestion,
        answers: mapRecords(data.Answer),
        authority: mapRecords(data.Authority)
      };
    }
  });

  // 7. cisa-kev-search
  const cisaKevParams = z.object({
    cve_id: z
      .string()
      .trim()
      .regex(CVE_ID_RE, 'cve_id must match CVE-YYYY-NNNN+')
      .transform((s) => s.toUpperCase())
      .optional(),
    vendor: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine((s) => !CONTROL_CHARS_RE.test(s), 'vendor must not contain control characters')
      .optional(),
    product: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine((s) => !CONTROL_CHARS_RE.test(s), 'product must not contain control characters')
      .optional(),
    ransomware_only: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional()
  });

  const parseKevDataset = (bodyText: string): Readonly<CompactKevCatalog> => {
    const data = parseJsonObject(bodyText, 'cisa-kev-search');
    if (!Array.isArray(data.vulnerabilities)) {
      throw new Error('CISA KEV feed missing vulnerabilities array');
    }
    const entries: CompactKevEntry[] = data.vulnerabilities
      .filter((v): v is Record<string, unknown> => isPlainObject(v))
      .map((v) =>
        Object.freeze({
          cve_id: typeof v.cveID === 'string' ? v.cveID : '',
          vendor: typeof v.vendorProject === 'string' ? v.vendorProject : '',
          product: typeof v.product === 'string' ? v.product : '',
          vulnerability_name: typeof v.vulnerabilityName === 'string' ? v.vulnerabilityName : '',
          date_added: typeof v.dateAdded === 'string' ? v.dateAdded : null,
          short_description: typeof v.shortDescription === 'string' ? v.shortDescription : null,
          required_action: typeof v.requiredAction === 'string' ? v.requiredAction : null,
          due_date: typeof v.dueDate === 'string' ? v.dueDate : null,
          known_ransomware_campaign_use:
            typeof v.knownRansomwareCampaignUse === 'string' &&
            v.knownRansomwareCampaignUse.trim().toLowerCase() === 'known',
          known_ransomware_campaign_use_raw:
            typeof v.knownRansomwareCampaignUse === 'string' ? v.knownRansomwareCampaignUse : null,
          cwes: Object.freeze(
            Array.isArray(v.cwes) ? v.cwes.filter((c): c is string => typeof c === 'string') : []
          ) as string[]
        })
      );

    return Object.freeze({
      catalog_version: typeof data.catalogVersion === 'string' ? data.catalogVersion : null,
      date_released: typeof data.dateReleased === 'string' ? data.dateReleased : null,
      catalog_count: typeof data.count === 'number' ? data.count : entries.length,
      vulnerabilities: Object.freeze(entries) as CompactKevEntry[]
    });
  };

  const queryKevDataset = (
    dataset: unknown,
    params: z.infer<typeof cisaKevParams>
  ): Record<string, unknown> => {
    const cached = dataset as CompactKevCatalog;
    const safeParams = params ?? {};
    const cveNeedle = safeParams.cve_id?.toUpperCase();
    const vendorNeedle = safeParams.vendor?.toLowerCase();
    const productNeedle = safeParams.product?.toLowerCase();
    const ransomwareOnly = safeParams.ransomware_only === true;
    const limit = safeParams.limit ?? 25;

    const matched = cached.vulnerabilities.filter((entry) => {
      if (cveNeedle && entry.cve_id.toUpperCase() !== cveNeedle) return false;
      if (vendorNeedle && !entry.vendor.toLowerCase().includes(vendorNeedle)) return false;
      if (productNeedle && !entry.product.toLowerCase().includes(productNeedle)) return false;
      if (ransomwareOnly && entry.known_ransomware_campaign_use !== true) return false;
      return true;
    });

    const sliced = matched.slice(0, limit).map((e) => ({ ...e, cwes: [...e.cwes] }));
    return {
      catalog_version: cached.catalog_version,
      date_released: cached.date_released,
      catalog_count: cached.catalog_count,
      total_matches: matched.length,
      returned: sliced.length,
      truncated: matched.length > limit,
      vulnerabilities: sliced
    };
  };

  registry.register<z.infer<typeof cisaKevParams>, Record<string, unknown>>({
    slug: 'cisa-kev-search',
    name: 'CISA Known Exploited Vulnerabilities Search',
    provider: 'CISA',
    description: 'Search the CISA Known Exploited Vulnerabilities (KEV) catalog by CVE ID, vendor, or product with 6h shared feed caching.',
    capability: 'ai-security',
    upstreamBaseUrl: 'https://www.cisa.gov',
    httpMethod: 'GET',
    paramsSchema: cisaKevParams,
    inputSchema: {
      type: 'object',
      properties: {
        cve_id: { type: 'string', pattern: '^CVE-\\d{4}-\\d{4,}$' },
        vendor: { type: 'string', minLength: 1, maxLength: 100 },
        product: { type: 'string', minLength: 1, maxLength: 100 },
        ransomware_only: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 100 }
      },
      additionalProperties: false
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { requestsPerSecond: 1, burst: 2 },
    cacheTtlMs: 6 * HOUR_MS,
    maxBytes: 10 * 1024 * 1024,
    buildRequest() {
      // Static feed URL with zero fabricated query params or internal headers
      return {
        url: CISA_KEV_FEED_URL,
        headers: { Accept: 'application/json' }
      };
    },
    datasetCache: {
      ttlMs: 6 * HOUR_MS,
      parseDataset(_res, bodyText) {
        return parseKevDataset(bodyText);
      },
      queryDataset(dataset, params) {
        return queryKevDataset(dataset, params);
      }
    },
    parseResponse(_res, bodyText, params) {
      return queryKevDataset(parseKevDataset(bodyText), params ?? {});
    }
  });

  // 8. osv-query-package
  const osvQueryPackageParams = z.object({
    ecosystem: z.enum(OSV_ECOSYSTEMS),
    name: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine((s) => !WS_OR_CONTROL_RE.test(s), 'name must not contain whitespace or control characters'),
    version: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine((s) => !WS_OR_CONTROL_RE.test(s), 'version must not contain whitespace or control characters')
      .optional()
  });

  registry.register({
    slug: 'osv-query-package',
    name: 'OSV Package Vulnerability Query',
    provider: 'OSV.dev',
    description: 'Query OSV.dev for known vulnerabilities affecting a package ecosystem, name, and optional version.',
    capability: 'protocol-tooling',
    upstreamBaseUrl: 'https://api.osv.dev',
    httpMethod: 'POST',
    paramsSchema: osvQueryPackageParams,
    inputSchema: {
      type: 'object',
      properties: {
        ecosystem: { type: 'string', enum: [...OSV_ECOSYSTEMS] },
        name: { type: 'string', minLength: 1, maxLength: 256 },
        version: { type: 'string', minLength: 1, maxLength: 128 }
      },
      required: ['ecosystem', 'name'],
      additionalProperties: false
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { requestsPerSecond: 5, burst: 5, bucketKey: 'api.osv.dev' },
    cacheTtlMs: 15 * MIN_MS,
    buildRequest({ ecosystem, name, version }) {
      const bodyPayload: Record<string, unknown> = {
        package: { ecosystem, name }
      };
      if (version !== undefined) {
        bodyPayload.version = version;
      }
      return {
        url: 'https://api.osv.dev/v1/query',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(bodyPayload)
      };
    },
    parseResponse(_res, bodyText) {
      const data = parseJsonObject(bodyText, 'osv-query-package');
      const rawVulns = Array.isArray(data.vulns) ? data.vulns : [];
      const validVulns = rawVulns.filter((v): v is Record<string, unknown> => isPlainObject(v));
      const sliced = validVulns.slice(0, MAX_OSV_QUERY_RESULTS).map(summarizeOsvVuln);
      return {
        total_count: validVulns.length,
        returned: sliced.length,
        truncated: validVulns.length > MAX_OSV_QUERY_RESULTS,
        vulnerabilities: sliced
      };
    }
  });

  // 9. osv-vuln-detail
  const osvVulnDetailParams = z.object({
    id: z
      .string()
      .trim()
      .regex(OSV_VULN_ID_RE, 'id must be 3-64 safe identifier characters without leading/trailing punctuation')
      .refine((s) => !s.includes('..'), 'id must not contain ".."')
  });

  registry.register({
    slug: 'osv-vuln-detail',
    name: 'OSV Vulnerability Detail',
    provider: 'OSV.dev',
    description: 'Fetch detailed vulnerability advisory metadata by OSV/GHSA/CVE identifier.',
    capability: 'protocol-tooling',
    upstreamBaseUrl: 'https://api.osv.dev',
    httpMethod: 'GET',
    paramsSchema: osvVulnDetailParams,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 3, maxLength: 64 }
      },
      required: ['id'],
      additionalProperties: false
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { requestsPerSecond: 5, burst: 5, bucketKey: 'api.osv.dev' },
    cacheTtlMs: HOUR_MS,
    acceptedStatuses: [404],
    buildRequest({ id }) {
      return {
        url: `https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`,
        headers: { Accept: 'application/json' }
      };
    },
    parseResponse(res, bodyText) {
      if (res.status === 404) {
        return {
          found: false,
          id: extractPathSegmentAfter(res.url, '/v1/vulns/'),
          status_code: 404
        };
      }
      const data = parseJsonObject(bodyText, 'osv-vuln-detail');
      return {
        found: true,
        ...summarizeOsvVuln(data),
        details: typeof data.details === 'string' ? data.details : null,
        references: Array.isArray(data.references)
          ? data.references
              .filter((r): r is Record<string, unknown> => isPlainObject(r))
              .slice(0, 50)
              .map((r) => ({
                type: typeof r.type === 'string' ? r.type : null,
                url: typeof r.url === 'string' ? r.url : null
              }))
          : []
      };
    }
  });

  // 10. endoflife-product
  const endoflifeProductParams = z.object({
    product: z
      .string()
      .trim()
      .regex(
        ENDOFLIFE_PRODUCT_RE,
        'product must be 1-64 lowercase alphanumeric characters (internal . _ - allowed, no leading/trailing punctuation)'
      )
      .refine((s) => !s.includes('..'), 'product must not contain ".."')
  });

  registry.register({
    slug: 'endoflife-product',
    name: 'endoflife.date Product Lifecycle',
    provider: 'endoflife.date',
    description: 'Release cycles, LTS flags, support windows, and end-of-life dates for a software product.',
    capability: 'protocol-tooling',
    upstreamBaseUrl: 'https://endoflife.date',
    httpMethod: 'GET',
    paramsSchema: endoflifeProductParams,
    inputSchema: {
      type: 'object',
      properties: {
        product: { type: 'string', minLength: 1, maxLength: 64 }
      },
      required: ['product'],
      additionalProperties: false
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { requestsPerSecond: 3, burst: 5 },
    cacheTtlMs: 6 * HOUR_MS,
    acceptedStatuses: [404],
    buildRequest({ product }) {
      return {
        url: `https://endoflife.date/api/${encodeURIComponent(product)}.json`,
        headers: { Accept: 'application/json' }
      };
    },
    parseResponse(res, bodyText) {
      const rawTail = extractPathSegmentAfter(res.url, '/api/');
      const product = rawTail ? rawTail.replace(/\.json$/i, '') : null;
      if (res.status === 404) {
        return {
          found: false,
          product,
          status_code: 404
        };
      }
      const parsed: unknown = JSON.parse(bodyText);
      if (!Array.isArray(parsed)) {
        throw new Error('endoflife-product response must be a JSON array');
      }
      const cycles = parsed
        .filter((c): c is Record<string, unknown> => isPlainObject(c))
        .map((c) => ({
          cycle:
            typeof c.cycle === 'string' || typeof c.cycle === 'number' ? String(c.cycle) : null,
          release_date: typeof c.releaseDate === 'string' ? c.releaseDate : null,
          eol: preserveBoolOrString(c.eol),
          lts: preserveBoolOrString(c.lts),
          support: preserveBoolOrString(c.support),
          latest: typeof c.latest === 'string' ? c.latest : null,
          latest_release_date:
            typeof c.latestReleaseDate === 'string' ? c.latestReleaseDate : null,
          discontinued: preserveBoolOrString(c.discontinued),
          link: typeof c.link === 'string' ? c.link : null
        }));
      return {
        found: true,
        product,
        cycle_count: cycles.length,
        cycles
      };
    }
  });

  // 11. nager-public-holidays
  const nagerPublicHolidaysParams = z.object({
    year: z.number().int().min(1970).max(2100),
    country_code: z
      .string()
      .trim()
      .regex(COUNTRY_CODE_RE, 'country_code must be a 2-letter ISO 3166-1 alpha-2 code')
      .transform((s) => s.toUpperCase())
  });

  registry.register({
    slug: 'nager-public-holidays',
    name: 'Nager.Date Public Holidays',
    provider: 'Nager.Date',
    description: 'Public holidays for a given year and ISO 3166-1 alpha-2 country code.',
    capability: 'data-api',
    upstreamBaseUrl: 'https://date.nager.at',
    httpMethod: 'GET',
    paramsSchema: nagerPublicHolidaysParams,
    inputSchema: {
      type: 'object',
      properties: {
        year: { type: 'integer', minimum: 1970, maximum: 2100 },
        country_code: { type: 'string', pattern: '^[A-Za-z]{2}$' }
      },
      required: ['year', 'country_code'],
      additionalProperties: false
    },
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { requestsPerSecond: 3, burst: 5 },
    cacheTtlMs: DAY_MS,
    acceptedStatuses: [404],
    buildRequest({ year, country_code }) {
      return {
        url: `https://date.nager.at/api/v3/PublicHolidays/${year}/${encodeURIComponent(country_code)}`,
        headers: { Accept: 'application/json' }
      };
    },
    parseResponse(res, bodyText) {
      let year: number | null = null;
      let countryCode: string | null = null;
      try {
        const match = /\/api\/v3\/PublicHolidays\/(\d{4})\/([A-Za-z]{2})(?:\/|$)/.exec(
          new URL(res.url).pathname
        );
        if (match) {
          year = Number(match[1]);
          countryCode = match[2].toUpperCase();
        }
      } catch {
        // leave null
      }

      if (res.status === 404) {
        return {
          found: false,
          year,
          country_code: countryCode,
          status_code: 404
        };
      }
      if (res.status === 204 || bodyText.trim() === '') {
        return {
          found: true,
          year,
          country_code: countryCode,
          count: 0,
          holidays: []
        };
      }

      const parsed: unknown = JSON.parse(bodyText);
      if (!Array.isArray(parsed)) {
        throw new Error('nager-public-holidays response must be a JSON array');
      }
      const holidays = parsed
        .filter((h): h is Record<string, unknown> => isPlainObject(h))
        .map((h) => ({
          date: typeof h.date === 'string' ? h.date : null,
          local_name: typeof h.localName === 'string' ? h.localName : null,
          name: typeof h.name === 'string' ? h.name : null,
          country_code: typeof h.countryCode === 'string' ? h.countryCode : null,
          fixed: typeof h.fixed === 'boolean' ? h.fixed : null,
          global: typeof h.global === 'boolean' ? h.global : null,
          counties: Array.isArray(h.counties)
            ? h.counties.filter((c): c is string => typeof c === 'string')
            : null,
          launch_year: typeof h.launchYear === 'number' ? h.launchYear : null,
          types: Array.isArray(h.types)
            ? h.types.filter((t): t is string => typeof t === 'string')
            : []
        }));

      return {
        found: true,
        year,
        country_code: countryCode,
        count: holidays.length,
        holidays
      };
    }
  });
}
