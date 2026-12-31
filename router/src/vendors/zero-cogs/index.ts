import {
  createVendorRegistry,
  type CanonicalCapability,
  type VendorRegistry,
  type ZeroCogsWrapperSpec
} from '../registry.js';
import { registerComplianceFinanceWrappers } from './compliance-finance.js';
import { registerCryptoMarketWrappers } from './crypto-markets.js';
import { registerWeatherSecurityDomainWrappers } from './weather-security-domain.js';
import { registerAcademicHealthWrappers } from './academic-health.js';

export {
  registerComplianceFinanceWrappers,
  registerCryptoMarketWrappers,
  registerWeatherSecurityDomainWrappers,
  registerAcademicHealthWrappers
};

export interface ZeroCogsCatalogEntry {
  slug: string;
  name: string;
  provider: string;
  capability: CanonicalCapability;
  description: string;
  price_usd: number;
  resale_tier: 'zero_cogs_public';
  input_schema: Record<string, unknown>;
}

export interface ZeroCogsCatalogResponse {
  ok: true;
  count: number;
  capabilities: string[];
  wrappers: ZeroCogsCatalogEntry[];
}

export interface DefaultZeroCogsRegistryOptions {
  openMeteoCommercialApiKey?: string;
}

/**
 * Creates a fresh VendorRegistry populated with $0-COGS wrappers across
 * Waves 1A (11), 1B (15), 1C (8 default, or 11 when OPEN_METEO_COMMERCIAL_API_KEY
 * is configured), and 1D (10). Performs zero network or filesystem I/O.
 */
export function createDefaultZeroCogsRegistry(
  opts?: DefaultZeroCogsRegistryOptions
): VendorRegistry {
  const registry = createVendorRegistry();
  registerComplianceFinanceWrappers(registry);
  registerCryptoMarketWrappers(registry);
  registerWeatherSecurityDomainWrappers(registry, opts);
  registerAcademicHealthWrappers(registry);
  return registry;
}

function resolveCatalogProvider(spec: ZeroCogsWrapperSpec): string {
  if (typeof spec.provider === 'string' && spec.provider.trim().length > 0) {
    return spec.provider.trim();
  }
  return new URL(spec.upstreamBaseUrl).hostname;
}

function serializeCatalogEntry(spec: ZeroCogsWrapperSpec): ZeroCogsCatalogEntry {
  return {
    slug: spec.slug,
    name: spec.name,
    provider: resolveCatalogProvider(spec),
    capability: spec.capability,
    description: typeof spec.description === 'string' ? spec.description : '',
    price_usd: spec.priceUsd,
    resale_tier: spec.resaleTier,
    input_schema: structuredClone(spec.inputSchema)
  };
}

/**
 * Serializes registered $0-COGS wrappers strictly by allowlisting the 8 public
 * discovery fields (`slug`, `name`, `provider`, `capability`, `description`,
 * `price_usd`, `resale_tier`, `input_schema`).
 */
export function serializeZeroCogsCatalog(
  registry: VendorRegistry,
  opts?: { capability?: string }
): ZeroCogsCatalogResponse {
  const specs = (
    typeof opts?.capability === 'string' && opts.capability.length > 0
      ? registry.findByCapability(opts.capability)
      : registry.list()
  ).filter((s): s is ZeroCogsWrapperSpec => s.resaleTier === 'zero_cogs_public');

  const wrappers = specs.map(serializeCatalogEntry);
  const capabilities = [...new Set(wrappers.map((w) => w.capability))].sort();

  return {
    ok: true,
    count: wrappers.length,
    capabilities,
    wrappers
  };
}
