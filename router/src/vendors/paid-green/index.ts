import { computeSpreadPriceMicros, DEFAULT_SPREAD_BPS } from '../../billing/pricing.js';
import { microsToUsd, usdToMicros } from '../../spend-caps.js';
import {
  isWholesaleKeyValidForAuth,
  type CanonicalCapability,
  type PrivacyTier,
  type VendorRegistry,
  type VendorWrapperSpec
} from '../registry.js';
import { registerSeoSerpWrappers } from './seo-serp.js';
import { registerDocParseWrappers } from './doc-parse.js';
import { registerCodeSearchSocialReadWrappers } from './code-search-social-read.js';
import { registerGeoAudioSecurityWrappers } from './geo-audio-security.js';

export {
  registerSeoSerpWrappers,
  registerDocParseWrappers,
  registerCodeSearchSocialReadWrappers,
  registerGeoAudioSecurityWrappers
};

export interface PaidGreenRegistrationOptions {
  vendorKeys?: Record<string, string>;
  privacyTenantSalt?: string;
  doclingBaseUrl?: string;
  pollIntervalMs?: number;
}

export interface WholesaleCatalogEntry {
  slug: string;
  name: string;
  provider: string;
  capability: CanonicalCapability;
  description: string;
  price_usd: number;
  resale_tier: 'commercial_wholesale';
  privacy_tier: PrivacyTier | null;
  input_schema: Record<string, unknown>;
}

export interface WholesaleCatalogResponse {
  ok: true;
  count: number;
  capabilities: string[];
  wrappers: WholesaleCatalogEntry[];
}

/**
 * Registers active Wave 3C GREEN-tier commercial wholesale wrappers (plus optional
 * self-hosted `docling-parse`). Every adapter stays completely unregistered when its
 * `VENDOR_KEY_*` (or `DOCLING_BASE_URL` / `PRIVACY_TENANT_SALT`) is absent or malformed.
 */
export function registerPaidGreenWrappers(
  registry: VendorRegistry,
  opts?: PaidGreenRegistrationOptions
): void {
  registerSeoSerpWrappers(registry, opts);
  registerDocParseWrappers(registry, opts);
  registerCodeSearchSocialReadWrappers(registry, opts);
  registerGeoAudioSecurityWrappers(registry, opts);
}

export function isWholesaleSpecConfigured(
  spec: VendorWrapperSpec,
  vendorKeys: Record<string, string> | undefined
): boolean {
  if (spec.resaleTier !== 'commercial_wholesale') return true;
  if (!spec.wholesaleAuth) return false;
  return isWholesaleKeyValidForAuth(spec.wholesaleAuth, vendorKeys?.[spec.wholesaleAuth.envVar]);
}

export function computeWholesaleBuyerPriceMicros(
  spec: VendorWrapperSpec,
  spreadBps: number = DEFAULT_SPREAD_BPS
): number {
  const specPriceMicros = usdToMicros(spec.priceUsd, { allowZero: true });
  if (spec.resaleTier !== 'commercial_wholesale') {
    return specPriceMicros;
  }
  const cogsMicros = usdToMicros(spec.cogsUsd);
  const minResale = computeSpreadPriceMicros(cogsMicros, spreadBps);
  return specPriceMicros > 0 ? Math.max(specPriceMicros, minResale) : minResale;
}

function resolveCatalogProvider(spec: VendorWrapperSpec): string {
  if (typeof spec.provider === 'string' && spec.provider.trim().length > 0) {
    return spec.provider.trim();
  }
  return new URL(spec.upstreamBaseUrl).hostname;
}

/**
 * Serializes active (key-configured) `commercial_wholesale` wrappers for discovery surfaces
 * with spread-adjusted buyer `price_usd`. Never exposes secrets or wholesale auth config.
 */
export function serializeWholesaleCatalog(
  registry: VendorRegistry,
  vendorKeys: Record<string, string> | undefined,
  opts?: { capability?: string; spreadBps?: number }
): WholesaleCatalogResponse {
  const spreadBps = opts?.spreadBps ?? DEFAULT_SPREAD_BPS;
  const specs = (
    typeof opts?.capability === 'string' && opts.capability.length > 0
      ? registry.findByCapability(opts.capability)
      : registry.list()
  ).filter(
    (s) => s.resaleTier === 'commercial_wholesale' && isWholesaleSpecConfigured(s, vendorKeys)
  );

  const wrappers: WholesaleCatalogEntry[] = specs.map((spec) => ({
    slug: spec.slug,
    name: spec.name,
    provider: resolveCatalogProvider(spec),
    capability: spec.capability,
    description: typeof spec.description === 'string' ? spec.description : '',
    price_usd: microsToUsd(computeWholesaleBuyerPriceMicros(spec, spreadBps)),
    resale_tier: 'commercial_wholesale',
    privacy_tier: spec.privacyTier ?? null,
    input_schema: structuredClone(spec.inputSchema)
  }));

  const capabilities = [...new Set(wrappers.map((w) => w.capability))].sort();

  return {
    ok: true,
    count: wrappers.length,
    capabilities,
    wrappers
  };
}
