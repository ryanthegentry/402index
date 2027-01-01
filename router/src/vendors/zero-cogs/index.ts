import {
  createVendorRegistry,
  type CanonicalCapability,
  type PrivacyTier,
  type VendorRegistry,
  type ZeroCogsWrapperSpec
} from '../registry.js';
import { registerComplianceFinanceWrappers } from './compliance-finance.js';
import { registerCryptoMarketWrappers } from './crypto-markets.js';
import { registerWeatherSecurityDomainWrappers } from './weather-security-domain.js';
import { registerAcademicHealthWrappers } from './academic-health.js';
import { registerLegalGovPatentWrappers } from './legal-gov-patents.js';
import { registerProcurementMacroWrappers } from './procurement-macro.js';
import { registerDevSecOpsPackageWrappers } from './dev-secops-packages.js';
import { registerScienceWeatherReferenceWrappers } from './science-weather-reference.js';

export {
  registerComplianceFinanceWrappers,
  registerCryptoMarketWrappers,
  registerWeatherSecurityDomainWrappers,
  registerAcademicHealthWrappers,
  registerLegalGovPatentWrappers,
  registerProcurementMacroWrappers,
  registerDevSecOpsPackageWrappers,
  registerScienceWeatherReferenceWrappers
};

export interface ZeroCogsApiKeys {
  openMeteoCommercialApiKey?: string;
  dataGovApiKey?: string;
  usptoApiKey?: string;
  epoConsumerKey?: string;
  epoConsumerSecret?: string;
  samGovApiKey?: string;
  ukCompaniesHouseKey?: string;
  nvdApiKey?: string;
  blsApiKey?: string;
  eiaApiKey?: string;
  wtoApiKey?: string;
  githubAdvisoryToken?: string;
  unpaywallEmail?: string;
}

export type DefaultZeroCogsRegistryOptions = ZeroCogsApiKeys;

export interface ZeroCogsCatalogEntry {
  slug: string;
  name: string;
  provider: string;
  capability: CanonicalCapability;
  description: string;
  price_usd: number;
  resale_tier: 'zero_cogs_public';
  privacy_tier: PrivacyTier | null;
  input_schema: Record<string, unknown>;
}

export interface ZeroCogsCatalogResponse {
  ok: true;
  count: number;
  capabilities: string[];
  wrappers: ZeroCogsCatalogEntry[];
}

/**
 * Creates a fresh VendorRegistry populated with $0-COGS wrappers across
 * Waves 1A–1D (44 default / 47 with Open-Meteo commercial key) and Wave 3B
 * (32 keyless default / 45 with all optional keys: 76 default, 79 with
 * Open-Meteo only, 92 max). Performs zero network or filesystem I/O.
 */
export function createDefaultZeroCogsRegistry(
  opts?: DefaultZeroCogsRegistryOptions
): VendorRegistry {
  const registry = createVendorRegistry();
  registerComplianceFinanceWrappers(registry);
  registerCryptoMarketWrappers(registry);
  registerWeatherSecurityDomainWrappers(registry, opts);
  registerAcademicHealthWrappers(registry);
  registerLegalGovPatentWrappers(registry, opts);
  registerProcurementMacroWrappers(registry, opts);
  registerDevSecOpsPackageWrappers(registry, opts);
  registerScienceWeatherReferenceWrappers(registry, opts);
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
    privacy_tier: spec.privacyTier ?? null,
    input_schema: structuredClone(spec.inputSchema)
  };
}

/**
 * Serializes registered $0-COGS wrappers strictly by allowlisting the 9 public
 * discovery fields (`slug`, `name`, `provider`, `capability`, `description`,
 * `price_usd`, `resale_tier`, `privacy_tier`, `input_schema`).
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
