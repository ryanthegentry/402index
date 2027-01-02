import { z } from 'zod';
import {
  VendorError,
  isWholesaleKeyValidForAuth,
  type VendorRegistry
} from '../registry.js';

// Wave 3C Module 4: Geo, Image, Audio & Token/Phone Security wrappers (8 total)
// - mapbox-geocode (VENDOR_KEY_MAPBOX, query_param access_token)
// - google-places-search (VENDOR_KEY_GOOGLE_PLACES, X-Goog-Api-Key, pinned Basic/Pro X-Goog-FieldMask)
// - photoroom-remove-bg (VENDOR_KEY_PHOTOROOM, binaryResponse: true, maxBytes: 1_400_000)
// - deepgram-transcribe (VENDOR_KEY_DEEPGRAM, Token auth, allowlisted params)
// - assemblyai-transcribe (VENDOR_KEY_ASSEMBLYAI, asyncPoll, pinned speech_model: 'universal', audio_end_at <= 300_000)
// - twilio-lookup (VENDOR_KEY_TWILIO_LOOKUP, strict GET-only lookups.twilio.com, Fields=line_type_intelligence)
// - goplus-token-security & goplus-address-security (VENDOR_KEY_GOPLUS, goplus_token exchange)
// All keys flow strictly through opts.vendorKeys.

const MIN_MS = 60_000;
const CONTROL_CHAR_RE = /[\r\n\u0000-\u001F\u007F]/;
const E164_RE = /^\+[1-9]\d{6,14}$/;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const CHAIN_ID_RE = /^\d{1,10}$/;
const TRANSCRIPT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const LANG_RE = /^[a-z]{2}(?:-[A-Z]{2})?$/;
const AAI_LANG_RE = /^[a-z]{2}(?:_[a-z]{2})?$/;

const GOOGLE_PLACES_FIELD_MASK =
  'places.id,places.displayName,places.formattedAddress,places.location,places.types,places.businessStatus,places.googleMapsUri';

const JSON_ACCEPT_HEADERS = Object.freeze({ Accept: 'application/json' });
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

function safeNonEmptyString(maxLen: number, field: string) {
  return z
    .string()
    .refine((s) => !CONTROL_CHAR_RE.test(s), `${field} must not contain control characters`)
    .transform((s) => s.trim())
    .pipe(z.string().min(1, `${field} is required`).max(maxLen, `${field} must be <= ${maxLen} chars`));
}

function httpsUrlString(field: string) {
  return safeNonEmptyString(2048, field).refine((s) => {
    try {
      const u = new URL(s);
      return u.protocol === 'https:' && !u.username && !u.password;
    } catch {
      return false;
    }
  }, `${field} must be a valid https: URL without userinfo`);
}

export function registerGeoAudioSecurityWrappers(
  registry: VendorRegistry,
  opts?: { vendorKeys?: Record<string, string>; pollIntervalMs?: number }
): void {
  const vendorKeys = opts?.vendorKeys ?? {};
  const pollIntervalMs =
    typeof opts?.pollIntervalMs === 'number' &&
    Number.isFinite(opts.pollIntervalMs) &&
    opts.pollIntervalMs >= 1 &&
    opts.pollIntervalMs <= 10_000
      ? Math.floor(opts.pollIntervalMs)
      : 1_500;

  // 1. mapbox-geocode
  const mapboxAuth = {
    mode: 'query_param' as const,
    envVar: 'VENDOR_KEY_MAPBOX',
    paramName: 'access_token'
  };
  if (isWholesaleKeyValidForAuth(mapboxAuth, vendorKeys[mapboxAuth.envVar])) {
    registry.register({
      slug: 'mapbox-geocode',
      name: 'Mapbox Forward Geocoding v6',
      provider: 'Mapbox',
      description: 'Forward address and place geocoding via Mapbox Geocoding API v6.',
      capability: 'weather-geo',
      upstreamBaseUrl: 'https://api.mapbox.com',
      httpMethod: 'GET',
      priceUsd: 0.002,
      cogsUsd: 0.0008,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: mapboxAuth,
      rateLimit: { bucketKey: 'api.mapbox.com', requestsPerSecond: 10, burst: 20, minIntervalMs: 100 },
      cacheTtlMs: 60 * MIN_MS,
      maxRedirects: 0,
      timeoutMs: 15_000,
      paramsSchema: z
        .object({
          q: safeNonEmptyString(256, 'q'),
          limit: z.number().int().min(1).max(10).optional().default(5),
          country: z
            .string()
            .trim()
            .regex(/^[A-Za-z]{2}(?:,[A-Za-z]{2}){0,4}$/, 'country must be comma-separated 2-letter ISO codes')
            .optional()
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['q'],
        properties: {
          q: { type: 'string', minLength: 1, maxLength: 256 },
          limit: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
          country: { type: 'string', description: 'Optional ISO-3166 alpha-2 country code(s)' }
        }
      },
      buildRequest(params) {
        const u = new URL('/search/geocode/v6/forward', 'https://api.mapbox.com');
        u.searchParams.set('q', params.q);
        u.searchParams.set('limit', String(params.limit));
        if (params.country) u.searchParams.set('country', params.country.toUpperCase());
        return {
          url: u.toString(),
          method: 'GET',
          headers: { ...JSON_ACCEPT_HEADERS }
        };
      },
      parseResponse(res, bodyText) {
        const data = parseJsonObject(bodyText, 'mapbox-geocode');
        if (data.error || (typeof data.message === 'string' && !Array.isArray(data.features))) {
          throw new VendorError(
            'UPSTREAM_HTTP_ERROR',
            typeof data.message === 'string' ? data.message : 'Mapbox geocoding error'
          );
        }
        return {
          provider: 'mapbox',
          request_url: res.url,
          features: Array.isArray(data.features) ? data.features.slice(0, 10) : []
        };
      }
    });
  }

  // 2. google-places-search
  const gplacesAuth = {
    mode: 'header' as const,
    envVar: 'VENDOR_KEY_GOOGLE_PLACES',
    headerName: 'X-Goog-Api-Key'
  };
  if (isWholesaleKeyValidForAuth(gplacesAuth, vendorKeys[gplacesAuth.envVar])) {
    registry.register({
      slug: 'google-places-search',
      name: 'Google Places Text Search (New)',
      provider: 'Google Maps Platform',
      description: 'Places text search with pinned Basic/Pro field mask and maxResultCount <= 10.',
      capability: 'weather-geo',
      upstreamBaseUrl: 'https://places.googleapis.com',
      httpMethod: 'POST',
      priceUsd: 0.04,
      cogsUsd: 0.032,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: gplacesAuth,
      rateLimit: { bucketKey: 'places.googleapis.com', requestsPerSecond: 10, burst: 20, minIntervalMs: 100 },
      cacheTtlMs: 30 * MIN_MS,
      maxRedirects: 0,
      timeoutMs: 15_000,
      paramsSchema: z
        .object({
          textQuery: safeNonEmptyString(300, 'textQuery'),
          maxResultCount: z.number().int().min(1).max(10).optional().default(5),
          languageCode: z.string().trim().regex(LANG_RE, 'invalid languageCode').optional(),
          regionCode: z.string().trim().regex(/^[A-Z]{2}$/, 'regionCode must be 2 uppercase letters').optional()
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['textQuery'],
        properties: {
          textQuery: { type: 'string', minLength: 1, maxLength: 300 },
          maxResultCount: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
          languageCode: { type: 'string' },
          regionCode: { type: 'string', pattern: '^[A-Z]{2}$' }
        }
      },
      buildRequest(params) {
        return {
          url: 'https://places.googleapis.com/v1/places:searchText',
          method: 'POST',
          headers: {
            ...JSON_POST_HEADERS,
            'X-Goog-FieldMask': GOOGLE_PLACES_FIELD_MASK
          },
          body: JSON.stringify({
            textQuery: params.textQuery,
            maxResultCount: params.maxResultCount,
            ...(params.languageCode ? { languageCode: params.languageCode } : {}),
            ...(params.regionCode ? { regionCode: params.regionCode } : {})
          })
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'google-places-search');
        if (data.error) {
          const msg =
            isPlainObject(data.error) && typeof data.error.message === 'string'
              ? data.error.message
              : 'Google Places returned error';
          throw new VendorError('UPSTREAM_HTTP_ERROR', msg);
        }
        return {
          provider: 'google-places',
          places: Array.isArray(data.places) ? data.places.slice(0, 10) : []
        };
      }
    });
  }

  // 3. photoroom-remove-bg
  const photoroomAuth = {
    mode: 'header' as const,
    envVar: 'VENDOR_KEY_PHOTOROOM',
    headerName: 'x-api-key'
  };
  if (isWholesaleKeyValidForAuth(photoroomAuth, vendorKeys[photoroomAuth.envVar])) {
    registry.register({
      slug: 'photoroom-remove-bg',
      name: 'Photoroom Background Removal',
      provider: 'Photoroom',
      description: 'Remove image background from a public HTTPS image URL and return base64-encoded image (<= 1.4 MiB raw).',
      capability: 'media-gen',
      upstreamBaseUrl: 'https://image-api.photoroom.com',
      httpMethod: 'GET',
      priceUsd: 0.03,
      cogsUsd: 0.02,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      binaryResponse: true,
      maxBytes: 1_400_000,
      wholesaleAuth: photoroomAuth,
      callerUrlFields: ['image_url'],
      rateLimit: { bucketKey: 'image-api.photoroom.com', requestsPerSecond: 5, burst: 10, minIntervalMs: 200 },
      cacheTtlMs: 0,
      maxRedirects: 0,
      timeoutMs: 30_000,
      paramsSchema: z
        .object({
          image_url: httpsUrlString('image_url'),
          format: z.enum(['png', 'webp', 'jpg']).optional().default('png')
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['image_url'],
        properties: {
          image_url: { type: 'string', format: 'uri', minLength: 1, maxLength: 2048 },
          format: { type: 'string', enum: ['png', 'webp', 'jpg'], default: 'png' }
        }
      },
      buildRequest(params) {
        const u = new URL('/v2/edit', 'https://image-api.photoroom.com');
        u.searchParams.set('imageUrl', params.image_url);
        u.searchParams.set('removeBackground', 'true');
        u.searchParams.set('export.format', params.format);
        return {
          url: u.toString(),
          method: 'GET',
          headers: { Accept: 'image/*' }
        };
      },
      parseResponse(res) {
        const rawCt = (res.headers.get('content-type') ?? '').trim().toLowerCase();
        const mediaType = rawCt.split(';')[0].trim();
        if (!mediaType.startsWith('image/')) {
          const decoded = res.bodyBytes ? res.bodyBytes.toString('utf8').slice(0, 300) : '';
          throw new VendorError(
            'UPSTREAM_HTTP_ERROR',
            `Photoroom returned non-image response (${mediaType || 'unknown'}): ${decoded || 'empty body'}`
          );
        }
        if (!res.bodyBytes || res.bodyBytes.byteLength === 0) {
          throw new VendorError('UPSTREAM_HTTP_ERROR', 'Photoroom returned empty image payload');
        }
        return {
          provider: 'photoroom',
          content_type: mediaType,
          byte_length: res.bodyBytes.byteLength,
          image_base64: res.bodyBytes.toString('base64')
        };
      }
    });
  }

  // 4. deepgram-transcribe
  const deepgramAuth = {
    mode: 'header' as const,
    envVar: 'VENDOR_KEY_DEEPGRAM',
    headerName: 'Authorization',
    scheme: 'Token'
  };
  if (isWholesaleKeyValidForAuth(deepgramAuth, vendorKeys[deepgramAuth.envVar])) {
    registry.register({
      slug: 'deepgram-transcribe',
      name: 'Deepgram Pre-Recorded Audio Transcription',
      provider: 'Deepgram',
      description:
        'Transcribe a public HTTPS audio URL with Deepgram Nova-2 or Nova-3 (flat-price cap: <= 5 MiB verified via pre-flight size check).',
      capability: 'voice-speech',
      upstreamBaseUrl: 'https://api.deepgram.com',
      httpMethod: 'POST',
      priceUsd: 0.01,
      cogsUsd: 0.006,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: deepgramAuth,
      callerUrlFields: ['audio_url'],
      callerUrlPreflight: {
        maxBytes: 5 * 1024 * 1024,
        timeoutMs: 5_000,
        maxRedirects: 3,
        allowCrossOriginRedirects: true
      },
      rateLimit: { bucketKey: 'api.deepgram.com', requestsPerSecond: 5, burst: 10, minIntervalMs: 200 },
      cacheTtlMs: 0,
      maxRedirects: 0,
      timeoutMs: 30_000,
      paramsSchema: z
        .object({
          audio_url: httpsUrlString('audio_url'),
          model: z.enum(['nova-2', 'nova-3']).optional().default('nova-3'),
          language: z.string().trim().regex(LANG_RE, 'invalid language').optional(),
          smart_format: z.boolean().optional().default(true),
          punctuate: z.boolean().optional().default(true)
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['audio_url'],
        properties: {
          audio_url: {
            type: 'string',
            format: 'uri',
            minLength: 1,
            maxLength: 2048,
            description: 'Public HTTPS audio URL (max 5 MiB flat-price cap; verified via pre-flight HEAD/Range size check)'
          },
          model: { type: 'string', enum: ['nova-2', 'nova-3'], default: 'nova-3' },
          language: { type: 'string' },
          smart_format: { type: 'boolean', default: true },
          punctuate: { type: 'boolean', default: true }
        }
      },
      buildRequest(params) {
        const u = new URL('/v1/listen', 'https://api.deepgram.com');
        u.searchParams.set('model', params.model);
        u.searchParams.set('smart_format', String(params.smart_format));
        u.searchParams.set('punctuate', String(params.punctuate));
        if (params.language) u.searchParams.set('language', params.language);
        return {
          url: u.toString(),
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify({ url: params.audio_url })
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'deepgram-transcribe');
        if (data.err_code || data.err_msg || data.error || !isPlainObject(data.results)) {
          throw new VendorError(
            'UPSTREAM_HTTP_ERROR',
            typeof data.err_msg === 'string'
              ? data.err_msg
              : typeof data.error === 'string'
                ? data.error
                : 'Deepgram transcription error'
          );
        }
        const channels = Array.isArray(data.results.channels) ? data.results.channels : [];
        const firstChannel = isPlainObject(channels[0]) ? channels[0] : {};
        const alts = Array.isArray(firstChannel.alternatives) ? firstChannel.alternatives : [];
        const best = isPlainObject(alts[0]) ? alts[0] : {};
        return {
          provider: 'deepgram',
          transcript: typeof best.transcript === 'string' ? best.transcript : '',
          confidence: typeof best.confidence === 'number' ? best.confidence : null,
          metadata: isPlainObject(data.metadata) ? data.metadata : null
        };
      }
    });
  }

  // 5. assemblyai-transcribe
  const assemblyAiAuth = {
    mode: 'header' as const,
    envVar: 'VENDOR_KEY_ASSEMBLYAI',
    headerName: 'Authorization'
  };
  if (isWholesaleKeyValidForAuth(assemblyAiAuth, vendorKeys[assemblyAiAuth.envVar])) {
    registry.register({
      slug: 'assemblyai-transcribe',
      name: 'AssemblyAI Async Audio Transcription',
      provider: 'AssemblyAI',
      description:
        'Submit and poll AssemblyAI universal speech transcription (flat-price caps: <= 25 MiB audio file verified via pre-flight size check, audio_end_at <= 300s).',
      capability: 'voice-speech',
      upstreamBaseUrl: 'https://api.assemblyai.com',
      httpMethod: 'POST',
      priceUsd: 0.03,
      cogsUsd: 0.02,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: assemblyAiAuth,
      callerUrlFields: ['audio_url'],
      callerUrlPreflight: {
        maxBytes: 25 * 1024 * 1024,
        timeoutMs: 5_000,
        maxRedirects: 3,
        allowCrossOriginRedirects: true
      },
      rateLimit: {
        bucketKey: 'api.assemblyai.com',
        requestsPerSecond: 5,
        burst: 10,
        minIntervalMs: 100,
        maxConcurrency: 4
      },
      cacheTtlMs: 0,
      maxRedirects: 0,
      timeoutMs: 60_000,
      paramsSchema: z
        .object({
          audio_url: httpsUrlString('audio_url'),
          language_code: z.string().trim().regex(AAI_LANG_RE, 'invalid language_code').optional(),
          audio_end_at: z.number().int().min(1).max(300_000).optional().default(300_000)
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['audio_url'],
        properties: {
          audio_url: {
            type: 'string',
            format: 'uri',
            minLength: 1,
            maxLength: 2048,
            description: 'Public HTTPS audio URL (max 25 MiB flat-price cap; verified via pre-flight HEAD/Range size check)'
          },
          language_code: { type: 'string' },
          audio_end_at: { type: 'integer', minimum: 1, maximum: 300_000, default: 300_000 }
        }
      },
      buildRequest(params) {
        return {
          url: 'https://api.assemblyai.com/v2/transcript',
          method: 'POST',
          headers: { ...JSON_POST_HEADERS },
          body: JSON.stringify({
            audio_url: params.audio_url,
            speech_model: 'universal',
            audio_end_at: params.audio_end_at,
            ...(params.language_code ? { language_code: params.language_code } : {})
          })
        };
      },
      asyncPoll: {
        extractJobId(_res, bodyText) {
          const data = parseJsonObject(bodyText, 'assemblyai-transcribe');
          if (data.status === 'error' || data.error) {
            throw new VendorError(
              'UPSTREAM_HTTP_ERROR',
              typeof data.error === 'string' ? data.error : 'AssemblyAI transcript submission failed'
            );
          }
          const id = data.id;
          if (typeof id !== 'string' || !TRANSCRIPT_ID_RE.test(id)) {
            throw new VendorError('PARSE_ERROR', 'AssemblyAI response missing valid transcript id');
          }
          return id;
        },
        buildPollPath(jobId) {
          return `/v2/transcript/${encodeURIComponent(jobId)}`;
        },
        isComplete(_res, bodyText) {
          const data = parseJsonObject(bodyText, 'assemblyai-transcribe');
          return data.status === 'completed' || data.status === 'error';
        },
        pollIntervalMs,
        maxPolls: 30
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'assemblyai-transcribe');
        if (data.status === 'error' || data.error) {
          throw new VendorError(
            'UPSTREAM_HTTP_ERROR',
            typeof data.error === 'string' ? data.error : 'AssemblyAI transcription failed'
          );
        }
        if (data.status !== 'completed') {
          throw new VendorError('UPSTREAM_HTTP_ERROR', `AssemblyAI unexpected transcript status "${String(data.status)}"`);
        }
        return {
          provider: 'assemblyai',
          id: typeof data.id === 'string' ? data.id : null,
          status: 'completed',
          text: typeof data.text === 'string' ? data.text : '',
          confidence: typeof data.confidence === 'number' ? data.confidence : null,
          audio_duration: typeof data.audio_duration === 'number' ? data.audio_duration : null
        };
      }
    });
  }

  // 6. twilio-lookup (strict GET-only lookups.twilio.com, hardcoded Fields=line_type_intelligence)
  const twilioAuth = { mode: 'basic_pair' as const, envVar: 'VENDOR_KEY_TWILIO_LOOKUP' };
  if (isWholesaleKeyValidForAuth(twilioAuth, vendorKeys[twilioAuth.envVar])) {
    registry.register({
      slug: 'twilio-lookup',
      name: 'Twilio Phone Lookup (Line Type Intelligence)',
      provider: 'Twilio',
      description: 'Read-only E.164 phone number validation and line type intelligence via lookups.twilio.com.',
      capability: 'sms-phone',
      upstreamBaseUrl: 'https://lookups.twilio.com',
      httpMethod: 'GET',
      priceUsd: 0.015,
      cogsUsd: 0.008,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: twilioAuth,
      rateLimit: { bucketKey: 'lookups.twilio.com', requestsPerSecond: 10, burst: 20, minIntervalMs: 100 },
      cacheTtlMs: 30 * MIN_MS,
      maxRedirects: 0,
      timeoutMs: 15_000,
      paramsSchema: z
        .object({
          phone_number: z.string().trim().regex(E164_RE, 'phone_number must be strict E.164 format (+[1-9]...)')
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['phone_number'],
        properties: {
          phone_number: { type: 'string', pattern: '^\\+[1-9]\\d{6,14}$' }
        }
      },
      buildRequest(params) {
        const u = new URL(
          `/v2/PhoneNumbers/${encodeURIComponent(params.phone_number)}`,
          'https://lookups.twilio.com'
        );
        u.searchParams.set('Fields', 'line_type_intelligence');
        return {
          url: u.toString(),
          method: 'GET',
          headers: { ...JSON_ACCEPT_HEADERS },
          body: undefined
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'twilio-lookup');
        if (
          (typeof data.status === 'number' && data.status >= 400) ||
          data.error_code ||
          (typeof data.code === 'number' && data.code >= 20000)
        ) {
          throw new VendorError(
            'UPSTREAM_HTTP_ERROR',
            typeof data.message === 'string' ? data.message : 'Twilio Lookup returned error'
          );
        }
        return {
          provider: 'twilio',
          phone_number: typeof data.phone_number === 'string' ? data.phone_number : null,
          country_code: typeof data.country_code === 'string' ? data.country_code : null,
          valid: typeof data.valid === 'boolean' ? data.valid : null,
          validation_errors: Array.isArray(data.validation_errors) ? data.validation_errors : [],
          line_type_intelligence: isPlainObject(data.line_type_intelligence) ? data.line_type_intelligence : null
        };
      }
    });
  }

  // 7 & 8. GoPlus Security (goplus-token-security, goplus-address-security)
  const goplusAuth = {
    mode: 'goplus_token' as const,
    envVar: 'VENDOR_KEY_GOPLUS',
    tokenUrl: 'https://api.gopluslabs.io/api/v1/token'
  };
  if (isWholesaleKeyValidForAuth(goplusAuth, vendorKeys[goplusAuth.envVar])) {
    const goplusRateLimit = {
      bucketKey: 'api.gopluslabs.io',
      requestsPerSecond: 5,
      burst: 10,
      minIntervalMs: 200
    };

    // 7. goplus-token-security
    registry.register({
      slug: 'goplus-token-security',
      name: 'GoPlus Token Contract Security Audit',
      provider: 'GoPlus Security',
      description: 'Detect honeypots, mintable traps, owner privileges, and buy/sell taxes for an EVM token contract.',
      capability: 'token-security',
      upstreamBaseUrl: 'https://api.gopluslabs.io',
      httpMethod: 'GET',
      priceUsd: 0.005,
      cogsUsd: 0.002,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: goplusAuth,
      rateLimit: goplusRateLimit,
      cacheTtlMs: 5 * MIN_MS,
      maxRedirects: 0,
      timeoutMs: 15_000,
      paramsSchema: z
        .object({
          chain_id: z.string().trim().regex(CHAIN_ID_RE, 'chain_id must be numeric'),
          contract_address: z.string().trim().regex(EVM_ADDRESS_RE, 'contract_address must be a 0x EVM address')
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['chain_id', 'contract_address'],
        properties: {
          chain_id: { type: 'string', pattern: '^\\d{1,10}$' },
          contract_address: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' }
        }
      },
      buildRequest(params) {
        const u = new URL(
          `/api/v1/token_security/${encodeURIComponent(params.chain_id)}`,
          'https://api.gopluslabs.io'
        );
        u.searchParams.set('contract_addresses', params.contract_address.toLowerCase());
        return {
          url: u.toString(),
          method: 'GET',
          headers: { ...JSON_ACCEPT_HEADERS }
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'goplus-token-security');
        if (data.code !== 1) {
          throw new VendorError(
            'UPSTREAM_HTTP_ERROR',
            `GoPlus token_security error code=${String(data.code)}: ${String(data.message ?? '')}`
          );
        }
        return {
          provider: 'goplus',
          code: 1,
          result: isPlainObject(data.result) ? data.result : {}
        };
      }
    });

    // 8. goplus-address-security
    registry.register({
      slug: 'goplus-address-security',
      name: 'GoPlus Malicious Address Security Check',
      provider: 'GoPlus Security',
      description: 'Screen an EVM wallet address for phishing, darkweb, mixer, cybercrime, and sanctions flags via GoPlus.',
      capability: 'token-security',
      upstreamBaseUrl: 'https://api.gopluslabs.io',
      httpMethod: 'GET',
      priceUsd: 0.005,
      cogsUsd: 0.002,
      resaleTier: 'commercial_wholesale',
      privacyTier: 'green',
      wholesaleAuth: goplusAuth,
      rateLimit: goplusRateLimit,
      cacheTtlMs: 5 * MIN_MS,
      maxRedirects: 0,
      timeoutMs: 15_000,
      paramsSchema: z
        .object({
          address: z.string().trim().regex(EVM_ADDRESS_RE, 'address must be a 0x EVM address'),
          chain_id: z.string().trim().regex(CHAIN_ID_RE, 'chain_id must be numeric').optional().default('1')
        })
        .strict(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['address'],
        properties: {
          address: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
          chain_id: { type: 'string', pattern: '^\\d{1,10}$', default: '1' }
        }
      },
      buildRequest(params) {
        const u = new URL(
          `/api/v1/address_security/${encodeURIComponent(params.address.toLowerCase())}`,
          'https://api.gopluslabs.io'
        );
        u.searchParams.set('chain_id', params.chain_id);
        return {
          url: u.toString(),
          method: 'GET',
          headers: { ...JSON_ACCEPT_HEADERS }
        };
      },
      parseResponse(_res, bodyText) {
        const data = parseJsonObject(bodyText, 'goplus-address-security');
        if (data.code !== 1) {
          throw new VendorError(
            'UPSTREAM_HTTP_ERROR',
            `GoPlus address_security error code=${String(data.code)}: ${String(data.message ?? '')}`
          );
        }
        return {
          provider: 'goplus',
          code: 1,
          result: isPlainObject(data.result) ? data.result : {}
        };
      }
    });
  }
}
