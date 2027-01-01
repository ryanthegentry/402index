import { z } from 'zod';
import { DEFAULT_USER_AGENT } from '../safe-fetch.js';
import type { BuiltUpstreamRequest, VendorRegistry } from '../registry.js';
import type { ZeroCogsApiKeys } from './index.js';

// Wave 3B Module 4: Science, U.S. Weather & Reference wrappers (11 total: 10 keyless + 1 keyed).
// All optional keys and UNPAYWALL_EMAIL flow exclusively through typed opts.

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

const DEFAULT_UNPAYWALL_EMAIL = 'hello@402index.io';
const CONTROL_CHAR_RE = /[\r\n\u0000-\u001f\u007f]/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_OR_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const NOAA_OFFICE_RE = /^[A-Z]{3}$/;
const US_STATE_RE = /^[A-Z]{2}$/;
const NOAA_STATION_RE = /^[A-Z0-9]{3,8}$/;
const NCT_ID_RE = /^NCT\d{8}$/i;
const DOI_RE = /^10\.\d{4,9}\/[^\s\u0000-\u001f\u007f\\?#%]+$/;
const USGS_SITE_RE = /^\d{8,15}$/;
const USGS_PARAM_RE = /^\d{5}$/;
const USGS_PERIOD_RE = /^P(?:\d{1,3}D|\d{1,3}H)$/;
const EONET_CATEGORY_RE = /^[A-Za-z0-9_-]{1,40}$/;
const WIKIDATA_ID_RE = /^[QP]\d{1,12}$/i;
const ISBN_RE = /^(?:\d{9}[\dX]|\d{13})$/;

const JSON_ACCEPT_HEADERS = Object.freeze({ Accept: 'application/json' });

const WIKIPEDIA_LANGS = ['en', 'es', 'fr', 'de', 'ja', 'pt'] as const;
const WIKIPEDIA_BASE_URLS: Record<(typeof WIKIPEDIA_LANGS)[number], string> = Object.freeze({
  en: 'https://en.wikipedia.org',
  es: 'https://es.wikipedia.org',
  fr: 'https://fr.wikipedia.org',
  de: 'https://de.wikipedia.org',
  ja: 'https://ja.wikipedia.org',
  pt: 'https://pt.wikipedia.org'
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

function parseStrictIsoDateMs(raw: string): number | null {
  if (!ISO_DATE_RE.test(raw)) return null;
  const [y, m, d] = raw.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const ms = Date.UTC(y, m - 1, d);
  const dt = new Date(ms);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return ms;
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

function validateDoi(raw: string): string | null {
  if (CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || !DOI_RE.test(trimmed)) return null;
  if (trimmed.includes('..') || trimmed.includes('//') || trimmed.endsWith('/')) return null;
  const segs = trimmed.split('/');
  if (segs.length < 2 || segs.some((s) => s.length === 0 || s === '.' || s === '..')) return null;
  return trimmed;
}

function normalizeClinicalStudy(study: Record<string, unknown>) {
  const proto = isPlainObject(study.protocolSection) ? study.protocolSection : {};
  const idMod = isPlainObject(proto.identificationModule) ? proto.identificationModule : {};
  const statusMod = isPlainObject(proto.statusModule) ? proto.statusModule : {};
  const designMod = isPlainObject(proto.designModule) ? proto.designModule : {};
  const condMod = isPlainObject(proto.conditionsModule) ? proto.conditionsModule : {};
  const sponsorMod = isPlainObject(proto.sponsorCollaboratorsModule) ? proto.sponsorCollaboratorsModule : {};
  const leadSponsor = isPlainObject(sponsorMod.leadSponsor) ? sponsorMod.leadSponsor : null;
  const enrollment = isPlainObject(designMod.enrollmentInfo) ? designMod.enrollmentInfo : null;
  const startDate = isPlainObject(statusMod.startDateStruct) ? statusMod.startDateStruct : null;
  const compDate = isPlainObject(statusMod.completionDateStruct) ? statusMod.completionDateStruct : null;

  return {
    nct_id: asNullableString(idMod.nctId),
    brief_title: asNullableString(idMod.briefTitle),
    official_title: asNullableString(idMod.officialTitle),
    overall_status: asNullableString(statusMod.overallStatus),
    study_type: asNullableString(designMod.studyType),
    phases: Array.isArray(designMod.phases)
      ? designMod.phases.filter((x): x is string => typeof x === 'string')
      : [],
    conditions: Array.isArray(condMod.conditions)
      ? condMod.conditions.filter((x): x is string => typeof x === 'string').slice(0, 20)
      : [],
    lead_sponsor: leadSponsor ? asNullableString(leadSponsor.name) : null,
    start_date: startDate ? asNullableString(startDate.date) : null,
    completion_date: compDate ? asNullableString(compDate.date) : null,
    enrollment: enrollment ? asOptionalNumber(enrollment.count) : null
  };
}

export function registerScienceWeatherReferenceWrappers(
  registry: VendorRegistry,
  opts?: ZeroCogsApiKeys
): void {
  const dataGovKey = trimKey(opts?.dataGovApiKey);
  const unpaywallEmail = trimKey(opts?.unpaywallEmail) || DEFAULT_UNPAYWALL_EMAIL;

  // 1. noaa-weather (single-fetch 5-mode U.S. NWS API)
  registry.register({
    slug: 'noaa-weather',
    name: 'NOAA National Weather Service (U.S.)',
    provider: 'NOAA National Weather Service',
    description: 'Single-fetch U.S. NWS grid points, forecasts, hourly forecasts, active weather alerts, and station observations.',
    capability: 'weather-geo',
    upstreamBaseUrl: 'https://api.weather.gov',
    httpMethod: 'GET',
    maxRedirects: 0,
    acceptedStatuses: [404],
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'api.weather.gov', requestsPerSecond: 2, burst: 4, minIntervalMs: 500 },
    cacheTtlMs: 10 * MIN_MS,
    paramsSchema: z
      .object({
        mode: z.enum(['points', 'grid_forecast', 'grid_hourly', 'alerts', 'observations']),
        latitude: z.number().finite().min(-90).max(90).optional(),
        longitude: z.number().finite().min(-180).max(180).optional(),
        office: z.string().trim().toUpperCase().regex(NOAA_OFFICE_RE, 'office must be 3 uppercase letters (e.g. EWX)').optional(),
        grid_x: z.number().int().min(0).max(500).optional(),
        grid_y: z.number().int().min(0).max(500).optional(),
        area: z.string().trim().toUpperCase().regex(US_STATE_RE, 'area must be a 2-letter U.S. state/territory code').optional(),
        station_id: z.string().trim().toUpperCase().regex(NOAA_STATION_RE, 'station_id must be 3-8 alphanumeric chars').optional()
      })
      .superRefine((val, ctx) => {
        if (val.mode === 'points' && (val.latitude === undefined || val.longitude === undefined)) {
          ctx.addIssue({ code: 'custom', message: 'latitude and longitude are required when mode is "points"' });
        }
        if (
          (val.mode === 'grid_forecast' || val.mode === 'grid_hourly') &&
          (!val.office || val.grid_x === undefined || val.grid_y === undefined)
        ) {
          ctx.addIssue({ code: 'custom', message: 'office, grid_x, and grid_y are required for grid forecasts' });
        }
        if (val.mode === 'observations' && !val.station_id) {
          ctx.addIssue({ code: 'custom', path: ['station_id'], message: 'station_id is required when mode is "observations"' });
        }
      }),
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['points', 'grid_forecast', 'grid_hourly', 'alerts', 'observations'] },
        latitude: { type: 'number', minimum: -90, maximum: 90 },
        longitude: { type: 'number', minimum: -180, maximum: 180 },
        office: { type: 'string', pattern: '^[A-Z]{3}$' },
        grid_x: { type: 'integer', minimum: 0, maximum: 500 },
        grid_y: { type: 'integer', minimum: 0, maximum: 500 },
        area: { type: 'string', pattern: '^[A-Z]{2}$' },
        station_id: { type: 'string', pattern: '^[A-Z0-9]{3,8}$' }
      },
      required: ['mode']
    },
    buildRequest(params) {
      const headers = {
        'User-Agent': DEFAULT_USER_AGENT,
        Accept: 'application/geo+json, application/json'
      };
      if (params.mode === 'points') {
        return {
          url: `https://api.weather.gov/points/${params.latitude!.toFixed(4)},${params.longitude!.toFixed(4)}`,
          headers
        };
      }
      if (params.mode === 'grid_forecast') {
        return {
          url: `https://api.weather.gov/gridpoints/${params.office}/${params.grid_x},${params.grid_y}/forecast`,
          headers
        };
      }
      if (params.mode === 'grid_hourly') {
        return {
          url: `https://api.weather.gov/gridpoints/${params.office}/${params.grid_x},${params.grid_y}/forecast/hourly`,
          headers
        };
      }
      if (params.mode === 'observations') {
        return {
          url: `https://api.weather.gov/stations/${encodeURIComponent(params.station_id!)}/observations/latest`,
          headers
        };
      }
      const url = new URL('/alerts/active', 'https://api.weather.gov');
      if (params.area) {
        url.searchParams.set('area', params.area);
      } else if (params.latitude !== undefined && params.longitude !== undefined) {
        url.searchParams.set('point', `${params.latitude.toFixed(4)},${params.longitude.toFixed(4)}`);
      }
      return { url: url.toString(), headers };
    },
    parseResponse(res, bodyText, params) {
      if (res.status === 404) {
        return { found: false, mode: params?.mode ?? null, status_code: 404 };
      }
      const data = parseJsonObject(bodyText, 'noaa-weather');
      const props = isPlainObject(data.properties) ? data.properties : {};

      if (params?.mode === 'points') {
        return {
          found: true,
          mode: 'points',
          office: asNullableString(props.cwa) ?? asNullableString(props.gridId),
          grid_x: asOptionalNumber(props.gridX),
          grid_y: asOptionalNumber(props.gridY),
          forecast_url: asNullableString(props.forecast),
          forecast_hourly_url: asNullableString(props.forecastHourly),
          time_zone: asNullableString(props.timeZone)
        };
      }
      if (params?.mode === 'grid_forecast' || params?.mode === 'grid_hourly') {
        const rawPeriods = Array.isArray(props.periods) ? props.periods.filter(isPlainObject) : [];
        const periods = rawPeriods.slice(0, 24).map((p) => ({
          name: asNullableString(p.name),
          start_time: asNullableString(p.startTime),
          end_time: asNullableString(p.endTime),
          temperature: asOptionalNumber(p.temperature),
          temperature_unit: asNullableString(p.temperatureUnit),
          wind_speed: asNullableString(p.windSpeed),
          wind_direction: asNullableString(p.windDirection),
          short_forecast: asNullableString(p.shortForecast)
        }));
        return {
          found: true,
          mode: params.mode,
          updated: asNullableString(props.updated),
          count: periods.length,
          periods
        };
      }
      if (params?.mode === 'alerts') {
        const features = Array.isArray(data.features) ? data.features.filter(isPlainObject) : [];
        const alerts = features.slice(0, 50).map((f) => {
          const ap = isPlainObject(f.properties) ? f.properties : {};
          return {
            id: asNullableString(f.id) ?? asNullableString(ap.id),
            event: asNullableString(ap.event),
            severity: asNullableString(ap.severity),
            certainty: asNullableString(ap.certainty),
            urgency: asNullableString(ap.urgency),
            headline: asNullableString(ap.headline),
            area_desc: asNullableString(ap.areaDesc),
            effective: asNullableString(ap.effective),
            expires: asNullableString(ap.expires)
          };
        });
        return { found: true, mode: 'alerts', count: alerts.length, alerts };
      }
      const tempObj = isPlainObject(props.temperature) ? props.temperature : null;
      const windObj = isPlainObject(props.windSpeed) ? props.windSpeed : null;
      const humidObj = isPlainObject(props.relativeHumidity) ? props.relativeHumidity : null;
      return {
        found: true,
        mode: 'observations',
        station_id: params?.station_id ?? null,
        timestamp: asNullableString(props.timestamp),
        text_description: asNullableString(props.textDescription),
        temperature_c: tempObj ? asOptionalNumber(tempObj.value) : null,
        wind_speed_kmh: windObj ? asOptionalNumber(windObj.value) : null,
        relative_humidity_pct: humidObj ? asOptionalNumber(humidObj.value) : null
      };
    }
  });

  // 2. clinical-trials
  registry.register({
    slug: 'clinical-trials',
    name: 'ClinicalTrials.gov Studies',
    provider: 'ClinicalTrials.gov',
    description: 'Look up a clinical trial by NCT ID or search clinical studies via ClinicalTrials.gov API v2.',
    capability: 'fact-verification',
    upstreamBaseUrl: 'https://clinicaltrials.gov',
    httpMethod: 'GET',
    maxRedirects: 0,
    acceptedStatuses: [404],
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'clinicaltrials.gov', requestsPerSecond: 3, burst: 5, minIntervalMs: 350 },
    cacheTtlMs: HOUR_MS,
    paramsSchema: z
      .object({
        nct_id: z
          .string()
          .trim()
          .regex(NCT_ID_RE, 'nct_id must match NCT########')
          .transform((s) => s.toUpperCase())
          .optional(),
        condition: safeStringSchema(1, 200, 'condition').optional(),
        term: safeStringSchema(1, 200, 'term').optional(),
        intervention: safeStringSchema(1, 200, 'intervention').optional(),
        page_size: optionalIntWithDefault(1, 50, 10)
      })
      .superRefine((val, ctx) => {
        if (!val.nct_id && !val.condition && !val.term && !val.intervention) {
          ctx.addIssue({
            code: 'custom',
            message: 'Provide nct_id, condition, term, or intervention'
          });
        }
      }),
    inputSchema: {
      type: 'object',
      properties: {
        nct_id: { type: 'string', pattern: '^NCT\\d{8}$' },
        condition: { type: 'string', minLength: 1, maxLength: 200 },
        term: { type: 'string', minLength: 1, maxLength: 200 },
        intervention: { type: 'string', minLength: 1, maxLength: 200 },
        page_size: { type: 'integer', minimum: 1, maximum: 50, default: 10 }
      }
    },
    buildRequest(params) {
      if (params.nct_id) {
        return {
          url: `https://clinicaltrials.gov/api/v2/studies/${encodeURIComponent(params.nct_id)}`,
          headers: { ...JSON_ACCEPT_HEADERS }
        };
      }
      const url = new URL('/api/v2/studies', 'https://clinicaltrials.gov');
      if (params.condition) url.searchParams.set('query.cond', params.condition);
      if (params.term) url.searchParams.set('query.term', params.term);
      if (params.intervention) url.searchParams.set('query.intr', params.intervention);
      url.searchParams.set('pageSize', String(params.page_size));
      return { url: url.toString(), headers: { ...JSON_ACCEPT_HEADERS } };
    },
    parseResponse(res, bodyText, params) {
      if (res.status === 404) {
        return { found: false, nct_id: params?.nct_id ?? null, status_code: 404 };
      }
      const data = parseJsonObject(bodyText, 'clinical-trials');
      if (params?.nct_id) {
        return { found: true, study: normalizeClinicalStudy(data) };
      }
      const rawStudies = Array.isArray(data.studies) ? data.studies.filter(isPlainObject) : [];
      const studies = rawStudies.slice(0, params?.page_size ?? 10).map(normalizeClinicalStudy);
      return {
        found: studies.length > 0,
        count: studies.length,
        next_page_token: asNullableString(data.nextPageToken),
        studies
      };
    }
  });

  // 3. europe-pmc
  registry.register({
    slug: 'europe-pmc',
    name: 'Europe PMC Biomedical Literature Search',
    provider: 'Europe PMC (EMBL-EBI)',
    description: 'Search open biomedical and life sciences publications via the Europe PMC REST API.',
    capability: 'fact-verification',
    upstreamBaseUrl: 'https://www.ebi.ac.uk',
    httpMethod: 'GET',
    maxRedirects: 0,
    priceUsd: 0.01,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'www.ebi.ac.uk', requestsPerSecond: 3, burst: 5, minIntervalMs: 350 },
    cacheTtlMs: 30 * MIN_MS,
    paramsSchema: z.object({
      query: safeStringSchema(1, 300, 'query'),
      page_size: optionalIntWithDefault(1, 50, 10),
      result_type: z.enum(['lite', 'core']).optional().default('lite')
    }),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 300 },
        page_size: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
        result_type: { type: 'string', enum: ['lite', 'core'], default: 'lite' }
      },
      required: ['query']
    },
    buildRequest(params) {
      const url = new URL('/europepmc/webservices/rest/search', 'https://www.ebi.ac.uk');
      url.searchParams.set('query', params.query);
      url.searchParams.set('format', 'json');
      url.searchParams.set('pageSize', String(params.page_size));
      url.searchParams.set('resultType', params.result_type);
      return { url: url.toString(), headers: { ...JSON_ACCEPT_HEADERS } };
    },
    parseResponse(_res, bodyText, params) {
      const data = parseJsonObject(bodyText, 'europe-pmc');
      const resultList = isPlainObject(data.resultList) ? data.resultList : {};
      const rawResults = Array.isArray(resultList.result) ? resultList.result.filter(isPlainObject) : [];
      const results = rawResults.slice(0, params?.page_size ?? 10).map((r) => ({
        id: asNullableString(r.id),
        source: asNullableString(r.source),
        pmid: asNullableString(r.pmid),
        pmcid: asNullableString(r.pmcid),
        doi: asNullableString(r.doi),
        title: asNullableString(r.title),
        author_string: asNullableString(r.authorString),
        journal_title: asNullableString(r.journalTitle),
        pub_year: asNullableString(r.pubYear),
        is_open_access: r.isOpenAccess === 'Y' || r.isOpenAccess === true,
        cited_by_count: asOptionalNumber(r.citedByCount)
      }));
      return {
        hit_count: asOptionalNumber(data.hitCount) ?? results.length,
        returned: results.length,
        results
      };
    }
  });

  // 4. unpaywall-doi (uses non-secret UNPAYWALL_EMAIL or hello@402index.io)
  registry.register({
    slug: 'unpaywall-doi',
    name: 'Unpaywall Open-Access DOI Lookup',
    provider: 'Unpaywall',
    description: 'Check open-access availability, license, and full-text PDF location for a scholarly DOI via Unpaywall.',
    capability: 'fact-verification',
    upstreamBaseUrl: 'https://api.unpaywall.org',
    httpMethod: 'GET',
    maxRedirects: 0,
    acceptedStatuses: [404],
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'api.unpaywall.org', requestsPerSecond: 3, burst: 5, minIntervalMs: 350 },
    cacheTtlMs: HOUR_MS,
    paramsSchema: z.object({
      doi: z.string().transform((raw, ctx) => {
        const valid = validateDoi(raw);
        if (!valid) {
          ctx.addIssue({ code: 'custom', message: 'doi must be a valid DOI (10.<registrant>/<suffix>)' });
          return z.NEVER;
        }
        return valid;
      })
    }),
    inputSchema: {
      type: 'object',
      properties: {
        doi: { type: 'string', maxLength: 256 }
      },
      required: ['doi']
    },
    buildRequest({ doi }) {
      const url = new URL(`/v2/${encodeURIComponent(doi)}`, 'https://api.unpaywall.org');
      url.searchParams.set('email', unpaywallEmail);
      return { url: url.toString(), headers: { ...JSON_ACCEPT_HEADERS } };
    },
    parseResponse(res, bodyText, params) {
      if (res.status === 404) {
        return { found: false, doi: params?.doi ?? null, status_code: 404 };
      }
      const data = parseJsonObject(bodyText, 'unpaywall-doi');
      const best = isPlainObject(data.best_oa_location) ? data.best_oa_location : null;
      return {
        found: true,
        doi: asNullableString(data.doi) ?? params?.doi ?? null,
        title: asNullableString(data.title),
        year: asOptionalNumber(data.year),
        journal_name: asNullableString(data.journal_name),
        publisher: asNullableString(data.publisher),
        is_oa: Boolean(data.is_oa ?? false),
        oa_status: asNullableString(data.oa_status),
        best_oa_location: best
          ? {
              url: asNullableString(best.url),
              url_for_pdf: asNullableString(best.url_for_pdf),
              license: asNullableString(best.license),
              version: asNullableString(best.version),
              host_type: asNullableString(best.host_type)
            }
          : null
      };
    }
  });

  // 5. usgs-earthquakes
  registry.register({
    slug: 'usgs-earthquakes',
    name: 'USGS Earthquake Hazards Catalog',
    provider: 'USGS Earthquake Hazards Program',
    description: 'Query global seismic events by time window, magnitude, and radius via the USGS FDSNWS GeoJSON API.',
    capability: 'weather-geo',
    upstreamBaseUrl: 'https://earthquake.usgs.gov',
    httpMethod: 'GET',
    maxRedirects: 0,
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'earthquake.usgs.gov', requestsPerSecond: 2, burst: 4, minIntervalMs: 500 },
    cacheTtlMs: 5 * MIN_MS,
    paramsSchema: z
      .object({
        start_time: z.string().trim().regex(ISO_DATETIME_OR_DATE_RE, 'start_time must be ISO date/datetime').optional(),
        end_time: z.string().trim().regex(ISO_DATETIME_OR_DATE_RE, 'end_time must be ISO date/datetime').optional(),
        min_magnitude: z.number().finite().min(-2).max(10).optional(),
        max_magnitude: z.number().finite().min(-2).max(10).optional(),
        latitude: z.number().finite().min(-90).max(90).optional(),
        longitude: z.number().finite().min(-180).max(180).optional(),
        max_radius_km: z.number().finite().min(1).max(20_000).optional(),
        order_by: z.enum(['time', 'time-asc', 'magnitude', 'magnitude-asc']).optional().default('time'),
        limit: optionalIntWithDefault(1, 100, 20)
      })
      .superRefine((val, ctx) => {
        if (val.max_radius_km !== undefined && (val.latitude === undefined || val.longitude === undefined)) {
          ctx.addIssue({
            code: 'custom',
            message: 'latitude and longitude are required when max_radius_km is specified'
          });
        }
      }),
    inputSchema: {
      type: 'object',
      properties: {
        start_time: { type: 'string' },
        end_time: { type: 'string' },
        min_magnitude: { type: 'number', minimum: -2, maximum: 10 },
        max_magnitude: { type: 'number', minimum: -2, maximum: 10 },
        latitude: { type: 'number', minimum: -90, maximum: 90 },
        longitude: { type: 'number', minimum: -180, maximum: 180 },
        max_radius_km: { type: 'number', minimum: 1, maximum: 20000 },
        order_by: { type: 'string', enum: ['time', 'time-asc', 'magnitude', 'magnitude-asc'], default: 'time' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
      }
    },
    buildRequest(params) {
      const url = new URL('/fdsnws/event/1/query', 'https://earthquake.usgs.gov');
      url.searchParams.set('format', 'geojson');
      url.searchParams.set('orderby', params.order_by);
      url.searchParams.set('limit', String(params.limit));
      if (params.start_time) url.searchParams.set('starttime', params.start_time);
      if (params.end_time) url.searchParams.set('endtime', params.end_time);
      if (params.min_magnitude !== undefined) url.searchParams.set('minmagnitude', String(params.min_magnitude));
      if (params.max_magnitude !== undefined) url.searchParams.set('maxmagnitude', String(params.max_magnitude));
      if (params.latitude !== undefined) url.searchParams.set('latitude', String(params.latitude));
      if (params.longitude !== undefined) url.searchParams.set('longitude', String(params.longitude));
      if (params.max_radius_km !== undefined) url.searchParams.set('maxradiuskm', String(params.max_radius_km));
      return { url: url.toString(), headers: { ...JSON_ACCEPT_HEADERS } };
    },
    parseResponse(_res, bodyText, params) {
      const data = parseJsonObject(bodyText, 'usgs-earthquakes');
      const meta = isPlainObject(data.metadata) ? data.metadata : {};
      const features = Array.isArray(data.features) ? data.features.filter(isPlainObject) : [];
      const earthquakes = features.slice(0, params?.limit ?? 20).map((f) => {
        const p = isPlainObject(f.properties) ? f.properties : {};
        const g = isPlainObject(f.geometry) && Array.isArray(f.geometry.coordinates) ? f.geometry.coordinates : [];
        return {
          id: asNullableString(f.id),
          magnitude: asOptionalNumber(p.mag),
          place: asNullableString(p.place),
          time_ms: asOptionalNumber(p.time),
          url: asNullableString(p.url),
          alert: asNullableString(p.alert),
          tsunami: p.tsunami === 1 || p.tsunami === true,
          status: asNullableString(p.status),
          longitude: asOptionalNumber(g[0]),
          latitude: asOptionalNumber(g[1]),
          depth_km: asOptionalNumber(g[2])
        };
      });
      return {
        count: asOptionalNumber(meta.count) ?? earthquakes.length,
        earthquakes
      };
    }
  });

  // 6. usgs-water (multi-origin: waterservices.usgs.gov + epqs.nationalmap.gov)
  registry.register({
    slug: 'usgs-water',
    name: 'USGS Water Services & Elevation',
    provider: 'USGS Water Services & National Map',
    description: 'Fetch real-time U.S. stream gage instantaneous observations or National Map point elevation.',
    capability: 'weather-geo',
    upstreamBaseUrl: 'https://waterservices.usgs.gov',
    allowedBaseUrls: ['https://epqs.nationalmap.gov'],
    httpMethod: 'GET',
    maxRedirects: 0,
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { requestsPerSecond: 2, burst: 4, minIntervalMs: 500 },
    cacheTtlMs: 15 * MIN_MS,
    paramsSchema: z
      .object({
        mode: z.enum(['instantaneous', 'elevation']).optional().default('instantaneous'),
        sites: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .transform((val, ctx) => {
            if (val === undefined) return undefined;
            const raw = typeof val === 'string' ? val.split(',') : val;
            const out: string[] = [];
            for (const s of raw) {
              const t = s.trim();
              if (!USGS_SITE_RE.test(t)) {
                ctx.addIssue({ code: 'custom', message: `Invalid USGS site ID "${s}"` });
                return z.NEVER;
              }
              out.push(t);
            }
            if (out.length === 0 || out.length > 10) {
              ctx.addIssue({ code: 'custom', message: 'sites must contain 1 to 10 numeric site IDs' });
              return z.NEVER;
            }
            return out;
          }),
        parameter_cd: z.string().trim().regex(USGS_PARAM_RE, 'parameter_cd must be a 5-digit USGS parameter code').optional(),
        period: z.string().trim().regex(USGS_PERIOD_RE, 'period must be ISO-8601 P<n>D or P<n>H').optional(),
        latitude: z.number().finite().min(-90).max(90).optional(),
        longitude: z.number().finite().min(-180).max(180).optional(),
        units: z.enum(['Meters', 'Feet']).optional().default('Meters')
      })
      .superRefine((val, ctx) => {
        if (val.mode === 'instantaneous' && (!val.sites || val.sites.length === 0)) {
          ctx.addIssue({ code: 'custom', path: ['sites'], message: 'sites is required when mode is "instantaneous"' });
        }
        if (val.mode === 'elevation' && (val.latitude === undefined || val.longitude === undefined)) {
          ctx.addIssue({ code: 'custom', message: 'latitude and longitude are required when mode is "elevation"' });
        }
      }),
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['instantaneous', 'elevation'], default: 'instantaneous' },
        sites: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        parameter_cd: { type: 'string', pattern: '^\\d{5}$' },
        period: { type: 'string', pattern: '^P(?:\\d{1,3}D|\\d{1,3}H)$' },
        latitude: { type: 'number', minimum: -90, maximum: 90 },
        longitude: { type: 'number', minimum: -180, maximum: 180 },
        units: { type: 'string', enum: ['Meters', 'Feet'], default: 'Meters' }
      }
    },
    buildRequest(params) {
      if (params.mode === 'elevation') {
        const url = new URL('/v1/json', 'https://epqs.nationalmap.gov');
        url.searchParams.set('x', String(params.longitude));
        url.searchParams.set('y', String(params.latitude));
        url.searchParams.set('wkid', '4326');
        url.searchParams.set('units', params.units);
        return { url: url.toString(), headers: { ...JSON_ACCEPT_HEADERS } };
      }
      const url = new URL('/nwis/iv/', 'https://waterservices.usgs.gov');
      url.searchParams.set('format', 'json');
      url.searchParams.set('sites', (params.sites ?? []).join(','));
      if (params.parameter_cd) url.searchParams.set('parameterCd', params.parameter_cd);
      if (params.period) url.searchParams.set('period', params.period);
      return { url: url.toString(), headers: { ...JSON_ACCEPT_HEADERS } };
    },
    parseResponse(_res, bodyText, params) {
      const data = parseJsonObject(bodyText, 'usgs-water');
      if (params?.mode === 'elevation') {
        const loc = isPlainObject(data.location) ? data.location : {};
        return {
          mode: 'elevation',
          elevation: asOptionalNumber(data.value),
          units: params.units,
          latitude: asOptionalNumber(loc.y) ?? params.latitude ?? null,
          longitude: asOptionalNumber(loc.x) ?? params.longitude ?? null,
          data_source: asNullableString(data.data_source),
          resolution: asOptionalNumber(data.resolution)
        };
      }
      const valObj = isPlainObject(data.value) ? data.value : {};
      const rawSeries = Array.isArray(valObj.timeSeries) ? valObj.timeSeries.filter(isPlainObject) : [];
      const series = rawSeries.slice(0, 50).map((ts) => {
        const src = isPlainObject(ts.sourceInfo) ? ts.sourceInfo : {};
        const siteCodeArr = Array.isArray(src.siteCode) ? src.siteCode : [];
        const variable = isPlainObject(ts.variable) ? ts.variable : {};
        const varCodeArr = Array.isArray(variable.variableCode) ? variable.variableCode : [];
        const unitObj = isPlainObject(variable.unit) ? variable.unit : {};
        const valuesArr = Array.isArray(ts.values) ? ts.values : [];
        const firstVals =
          isPlainObject(valuesArr[0]) && Array.isArray(valuesArr[0].value) ? valuesArr[0].value : [];
        const latest =
          firstVals.length > 0 && isPlainObject(firstVals[firstVals.length - 1])
            ? firstVals[firstVals.length - 1]
            : null;
        return {
          site_code: isPlainObject(siteCodeArr[0]) ? asNullableString(siteCodeArr[0].value) : null,
          site_name: asNullableString(src.siteName),
          variable_code: isPlainObject(varCodeArr[0]) ? asNullableString(varCodeArr[0].value) : null,
          variable_name: asNullableString(variable.variableName),
          unit: asNullableString(unitObj.unitCode),
          latest_value: latest ? asOptionalNumber(latest.value) : null,
          latest_datetime: latest ? asNullableString(latest.dateTime) : null
        };
      });
      return {
        mode: 'instantaneous',
        count: series.length,
        series
      };
    }
  });

  // 7. nasa-eonet
  registry.register({
    slug: 'nasa-eonet',
    name: 'NASA EONET Natural Events Tracker',
    provider: 'NASA EONET',
    description: 'Track active and recent Earth natural events (wildfires, storms, volcanoes, sea ice) via NASA EONET v3.',
    capability: 'weather-geo',
    upstreamBaseUrl: 'https://eonet.gsfc.nasa.gov',
    httpMethod: 'GET',
    maxRedirects: 0,
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'eonet.gsfc.nasa.gov', requestsPerSecond: 2, burst: 4, minIntervalMs: 500 },
    cacheTtlMs: 15 * MIN_MS,
    paramsSchema: z.object({
      status: z.enum(['open', 'closed', 'all']).optional().default('open'),
      category: z.string().trim().regex(EONET_CATEGORY_RE, 'Invalid EONET category slug').optional(),
      days: optionalIntWithDefault(1, 365, 30).optional(),
      limit: optionalIntWithDefault(1, 50, 20)
    }),
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'closed', 'all'], default: 'open' },
        category: { type: 'string' },
        days: { type: 'integer', minimum: 1, maximum: 365 },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 }
      }
    },
    buildRequest(params) {
      const url = new URL('/api/v3/events', 'https://eonet.gsfc.nasa.gov');
      url.searchParams.set('status', params.status);
      url.searchParams.set('limit', String(params.limit));
      if (params.category) url.searchParams.set('category', params.category);
      if (params.days !== undefined) url.searchParams.set('days', String(params.days));
      return { url: url.toString(), headers: { ...JSON_ACCEPT_HEADERS } };
    },
    parseResponse(_res, bodyText, params) {
      const data = parseJsonObject(bodyText, 'nasa-eonet');
      const rawEvents = Array.isArray(data.events) ? data.events.filter(isPlainObject) : [];
      const events = rawEvents.slice(0, params?.limit ?? 20).map((e) => {
        const cats = Array.isArray(e.categories)
          ? e.categories
              .filter(isPlainObject)
              .map((c) => asNullableString(c.title) ?? asNullableString(c.id))
              .filter((x): x is string => x !== null)
          : [];
        const geom = Array.isArray(e.geometry) ? e.geometry.filter(isPlainObject) : [];
        return {
          id: asNullableString(e.id),
          title: asNullableString(e.title),
          closed: asNullableString(e.closed),
          categories: cats,
          latest_geometry: geom.length > 0 ? geom[geom.length - 1] : null
        };
      });
      return { count: events.length, events };
    }
  });

  // 8. wikidata-entity (CC0 1.0)
  registry.register({
    slug: 'wikidata-entity',
    name: 'Wikidata Structured Entity Lookup & Search',
    provider: 'Wikidata',
    description: 'Fetch structured CC0 entity metadata by Q/P ID or search Wikidata entities.',
    capability: 'fact-verification',
    upstreamBaseUrl: 'https://www.wikidata.org',
    httpMethod: 'GET',
    maxRedirects: 0,
    acceptedStatuses: [404],
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'www.wikidata.org', requestsPerSecond: 2, burst: 4, minIntervalMs: 500 },
    cacheTtlMs: HOUR_MS,
    paramsSchema: z
      .object({
        entity_id: z
          .string()
          .trim()
          .regex(WIKIDATA_ID_RE, 'entity_id must match Q<digits> or P<digits>')
          .transform((s) => s.toUpperCase())
          .optional(),
        search: safeStringSchema(1, 200, 'search').optional(),
        language: z.enum(WIKIPEDIA_LANGS).optional().default('en'),
        limit: optionalIntWithDefault(1, 25, 10)
      })
      .superRefine((val, ctx) => {
        if (!val.entity_id && !val.search) {
          ctx.addIssue({ code: 'custom', message: 'Provide either entity_id or search' });
        }
      }),
    inputSchema: {
      type: 'object',
      properties: {
        entity_id: { type: 'string', pattern: '^[QP]\\d{1,12}$' },
        search: { type: 'string', minLength: 1, maxLength: 200 },
        language: { type: 'string', enum: [...WIKIPEDIA_LANGS], default: 'en' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 }
      }
    },
    buildRequest(params) {
      if (params.entity_id) {
        return {
          url: `https://www.wikidata.org/wiki/Special:EntityData/${encodeURIComponent(params.entity_id)}.json`,
          headers: { 'User-Agent': DEFAULT_USER_AGENT, ...JSON_ACCEPT_HEADERS }
        };
      }
      const url = new URL('/w/api.php', 'https://www.wikidata.org');
      url.searchParams.set('action', 'wbsearchentities');
      url.searchParams.set('format', 'json');
      url.searchParams.set('language', params.language);
      url.searchParams.set('limit', String(params.limit));
      url.searchParams.set('search', params.search ?? '');
      return {
        url: url.toString(),
        headers: { 'User-Agent': DEFAULT_USER_AGENT, ...JSON_ACCEPT_HEADERS }
      };
    },
    parseResponse(res, bodyText, params) {
      if (res.status === 404) {
        return { found: false, license: 'CC0 1.0', entity_id: params?.entity_id ?? null, status_code: 404 };
      }
      const data = parseJsonObject(bodyText, 'wikidata-entity');
      const lang = params?.language ?? 'en';
      if (params?.entity_id) {
        const entities: Record<string, unknown> = isPlainObject(data.entities) ? data.entities : {};
        const rawEnt = entities[params.entity_id];
        const ent: Record<string, unknown> | null = isPlainObject(rawEnt) ? rawEnt : null;
        if (!ent) return { found: false, license: 'CC0 1.0', entity_id: params.entity_id };
        const labels: Record<string, unknown> = isPlainObject(ent.labels) ? ent.labels : {};
        const descs: Record<string, unknown> = isPlainObject(ent.descriptions) ? ent.descriptions : {};
        const aliasesObj: Record<string, unknown> = isPlainObject(ent.aliases) ? ent.aliases : {};
        const langLabelEntry = labels[lang];
        const langDescEntry = descs[lang];
        const langAliasesRaw = aliasesObj[lang];
        const langLabel = isPlainObject(langLabelEntry) ? asNullableString(langLabelEntry.value) : null;
        const langDesc = isPlainObject(langDescEntry) ? asNullableString(langDescEntry.value) : null;
        const langAliases = Array.isArray(langAliasesRaw)
          ? langAliasesRaw
              .filter(isPlainObject)
              .map((a) => asNullableString(a.value))
              .filter((x): x is string => x !== null)
              .slice(0, 20)
          : [];
        return {
          found: true,
          license: 'CC0 1.0',
          entity: {
            id: asNullableString(ent.id) ?? params.entity_id,
            label: langLabel,
            description: langDesc,
            aliases: langAliases
          }
        };
      }
      const rawSearch = Array.isArray(data.search) ? data.search.filter(isPlainObject) : [];
      const results = rawSearch.slice(0, params?.limit ?? 10).map((r) => ({
        id: asNullableString(r.id),
        label: asNullableString(r.label),
        description: asNullableString(r.description),
        concepturi: asNullableString(r.concepturi)
      }));
      return { found: results.length > 0, license: 'CC0 1.0', count: results.length, results };
    }
  });

  // 9. wikipedia-summary (multi-origin strict language enum)
  registry.register({
    slug: 'wikipedia-summary',
    name: 'Wikipedia REST Page Summary',
    provider: 'Wikipedia',
    description: 'Fetch concise Wikipedia REST v1 page summaries across 6 allowlisted language editions (en, es, fr, de, ja, pt).',
    capability: 'fact-verification',
    upstreamBaseUrl: 'https://en.wikipedia.org',
    allowedBaseUrls: [
      'https://es.wikipedia.org',
      'https://fr.wikipedia.org',
      'https://de.wikipedia.org',
      'https://ja.wikipedia.org',
      'https://pt.wikipedia.org'
    ],
    httpMethod: 'GET',
    maxRedirects: 0,
    acceptedStatuses: [404],
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { requestsPerSecond: 3, burst: 5, minIntervalMs: 350 },
    cacheTtlMs: HOUR_MS,
    paramsSchema: z.object({
      title: safeStringSchema(1, 256, 'title').refine((s) => !s.includes('..'), 'title must not contain ".."'),
      language: z.enum(WIKIPEDIA_LANGS).optional().default('en')
    }),
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 256 },
        language: { type: 'string', enum: [...WIKIPEDIA_LANGS], default: 'en' }
      },
      required: ['title']
    },
    buildRequest(params) {
      const base = WIKIPEDIA_BASE_URLS[params.language];
      const slug = encodeURIComponent(params.title.replace(/ /g, '_'));
      return {
        url: `${base}/api/rest_v1/page/summary/${slug}`,
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          ...JSON_ACCEPT_HEADERS
        }
      };
    },
    parseResponse(res, bodyText, params) {
      if (res.status === 404) {
        return { found: false, title: params?.title ?? null, language: params?.language ?? 'en', status_code: 404 };
      }
      const data = parseJsonObject(bodyText, 'wikipedia-summary');
      const contentUrls = isPlainObject(data.content_urls) ? data.content_urls : {};
      const desktop = isPlainObject(contentUrls.desktop) ? contentUrls.desktop : {};
      return {
        found: true,
        title: asNullableString(data.title),
        displaytitle: asNullableString(data.displaytitle),
        description: asNullableString(data.description),
        extract: asNullableString(data.extract),
        type: asNullableString(data.type),
        pageid: asOptionalNumber(data.pageid),
        lang: asNullableString(data.lang) ?? params?.language ?? 'en',
        canonical_url: asNullableString(desktop.page),
        timestamp: asNullableString(data.timestamp),
        coordinates: isPlainObject(data.coordinates) ? data.coordinates : null
      };
    }
  });

  // 10. openlibrary-books
  registry.register({
    slug: 'openlibrary-books',
    name: 'Open Library Books & ISBN Lookup',
    provider: 'Open Library',
    description: 'Look up bibliographic book records by ISBN-10/ISBN-13 or search Open Library catalog.',
    capability: 'fact-verification',
    upstreamBaseUrl: 'https://openlibrary.org',
    httpMethod: 'GET',
    maxRedirects: 0,
    acceptedStatuses: [404],
    priceUsd: 0.005,
    cogsUsd: 0,
    resaleTier: 'zero_cogs_public',
    privacyTier: 'green',
    rateLimit: { bucketKey: 'openlibrary.org', requestsPerSecond: 2, burst: 4, minIntervalMs: 500 },
    cacheTtlMs: HOUR_MS,
    paramsSchema: z
      .object({
        isbn: z
          .string()
          .trim()
          .transform((s) => s.replace(/[-\s]+/g, '').toUpperCase())
          .pipe(z.string().regex(ISBN_RE, 'isbn must be a valid ISBN-10 or ISBN-13'))
          .optional(),
        query: safeStringSchema(1, 200, 'query').optional(),
        limit: optionalIntWithDefault(1, 25, 10)
      })
      .superRefine((val, ctx) => {
        if (!val.isbn && !val.query) {
          ctx.addIssue({ code: 'custom', message: 'Provide either isbn or query' });
        }
      }),
    inputSchema: {
      type: 'object',
      properties: {
        isbn: { type: 'string', description: 'ISBN-10 or ISBN-13' },
        query: { type: 'string', minLength: 1, maxLength: 200 },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 }
      }
    },
    buildRequest(params) {
      if (params.isbn) {
        return {
          url: `https://openlibrary.org/isbn/${encodeURIComponent(params.isbn)}.json`,
          headers: { ...JSON_ACCEPT_HEADERS }
        };
      }
      const url = new URL('/search.json', 'https://openlibrary.org');
      url.searchParams.set('q', params.query ?? '');
      url.searchParams.set('limit', String(params.limit));
      url.searchParams.set('fields', 'key,title,author_name,first_publish_year,isbn,publisher,edition_count');
      return { url: url.toString(), headers: { ...JSON_ACCEPT_HEADERS } };
    },
    parseResponse(res, bodyText, params) {
      if (res.status === 404) {
        return { found: false, isbn: params?.isbn ?? null, status_code: 404 };
      }
      const data = parseJsonObject(bodyText, 'openlibrary-books');
      if (params?.isbn) {
        return {
          found: true,
          isbn: params.isbn,
          book: {
            title: asNullableString(data.title),
            subtitle: asNullableString(data.subtitle),
            publish_date: asNullableString(data.publish_date),
            number_of_pages: asOptionalNumber(data.number_of_pages),
            publishers: Array.isArray(data.publishers)
              ? data.publishers.filter((x): x is string => typeof x === 'string').slice(0, 10)
              : [],
            isbn_10: Array.isArray(data.isbn_10) ? data.isbn_10 : [],
            isbn_13: Array.isArray(data.isbn_13) ? data.isbn_13 : []
          }
        };
      }
      const docs = Array.isArray(data.docs) ? data.docs.filter(isPlainObject) : [];
      const books = docs.slice(0, params?.limit ?? 10).map((d) => ({
        key: asNullableString(d.key),
        title: asNullableString(d.title),
        author_name: Array.isArray(d.author_name)
          ? d.author_name.filter((x): x is string => typeof x === 'string').slice(0, 10)
          : [],
        first_publish_year: asOptionalNumber(d.first_publish_year),
        edition_count: asOptionalNumber(d.edition_count)
      }));
      return {
        found: books.length > 0,
        num_found: asOptionalNumber(data.numFound) ?? books.length,
        count: books.length,
        books
      };
    }
  });

  // 11. nasa-neo (keyed: DATA_GOV_API_KEY via ?api_key= in prepareFetch, <= 7-day window)
  if (dataGovKey.length > 0) {
    registry.register({
      slug: 'nasa-neo',
      name: 'NASA Near Earth Objects Feed (NeoWs)',
      provider: 'NASA Near Earth Object Web Service (NeoWs)',
      description: 'Fetch Near-Earth asteroid close approaches within a <= 7-day date window via NASA NeoWs.',
      capability: 'data-api',
      upstreamBaseUrl: 'https://api.nasa.gov',
      httpMethod: 'GET',
      maxRedirects: 0,
      allowCrossOriginRedirects: false,
      priceUsd: 0.01,
      cogsUsd: 0,
      resaleTier: 'zero_cogs_public',
      privacyTier: 'green',
      rateLimit: { bucketKey: 'api.nasa.gov', requestsPerSecond: 2, burst: 4, minIntervalMs: 500 },
      cacheTtlMs: HOUR_MS,
      paramsSchema: z
        .object({
          start_date: z
            .string()
            .trim()
            .refine((s) => parseStrictIsoDateMs(s) !== null, 'start_date must be a valid YYYY-MM-DD date'),
          end_date: z
            .string()
            .trim()
            .refine((s) => parseStrictIsoDateMs(s) !== null, 'end_date must be a valid YYYY-MM-DD date')
            .optional()
        })
        .superRefine((val, ctx) => {
          const startMs = parseStrictIsoDateMs(val.start_date);
          const endStr = val.end_date ?? val.start_date;
          const endMs = parseStrictIsoDateMs(endStr);
          if (startMs !== null && endMs !== null) {
            if (endMs < startMs) {
              ctx.addIssue({ code: 'custom', path: ['end_date'], message: 'end_date must be >= start_date' });
            } else if ((endMs - startMs) / DAY_MS > 7) {
              ctx.addIssue({
                code: 'custom',
                path: ['end_date'],
                message: 'NASA NeoWs feed date window must not exceed 7 days'
              });
            }
          }
        }),
      inputSchema: {
        type: 'object',
        properties: {
          start_date: { type: 'string', format: 'date' },
          end_date: { type: 'string', format: 'date', description: 'Optional end date (<= 7 days after start_date)' }
        },
        required: ['start_date']
      },
      buildRequest(params) {
        const url = new URL('/neo/rest/v1/feed', 'https://api.nasa.gov');
        url.searchParams.set('start_date', params.start_date);
        url.searchParams.set('end_date', params.end_date ?? params.start_date);
        return { url: url.toString(), headers: { ...JSON_ACCEPT_HEADERS } };
      },
      prepareFetch(req: BuiltUpstreamRequest): BuiltUpstreamRequest {
        const url = new URL(req.url);
        url.searchParams.set('api_key', dataGovKey);
        return { ...req, url: url.toString() };
      },
      parseResponse(_res, bodyText, params) {
        const data = parseJsonObject(bodyText, 'nasa-neo');
        const byDate = isPlainObject(data.near_earth_objects) ? data.near_earth_objects : {};
        const objects: Array<Record<string, unknown>> = [];
        for (const [date, arr] of Object.entries(byDate)) {
          if (!Array.isArray(arr)) continue;
          for (const item of arr) {
            if (!isPlainObject(item) || objects.length >= 100) continue;
            const diam = isPlainObject(item.estimated_diameter) && isPlainObject(item.estimated_diameter.meters)
              ? item.estimated_diameter.meters
              : null;
            const caArr = Array.isArray(item.close_approach_data) ? item.close_approach_data : [];
            const ca = isPlainObject(caArr[0]) ? caArr[0] : null;
            const relVel = ca && isPlainObject(ca.relative_velocity) ? ca.relative_velocity : null;
            const miss = ca && isPlainObject(ca.miss_distance) ? ca.miss_distance : null;
            objects.push({
              id: asNullableString(item.id),
              name: asNullableString(item.name),
              date,
              is_potentially_hazardous: Boolean(item.is_potentially_hazardous_asteroid ?? false),
              estimated_diameter_m_min: diam ? asOptionalNumber(diam.estimated_diameter_min) : null,
              estimated_diameter_m_max: diam ? asOptionalNumber(diam.estimated_diameter_max) : null,
              close_approach_date: ca ? asNullableString(ca.close_approach_date) : null,
              relative_velocity_kph: relVel ? asOptionalNumber(relVel.kilometers_per_hour) : null,
              miss_distance_km: miss ? asOptionalNumber(miss.kilometers) : null
            });
          }
        }
        return {
          start_date: params?.start_date ?? null,
          end_date: params?.end_date ?? params?.start_date ?? null,
          element_count: asOptionalNumber(data.element_count) ?? objects.length,
          returned: objects.length,
          near_earth_objects: objects
        };
      }
    });
  }
}
