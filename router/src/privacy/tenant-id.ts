import { createHmac } from 'node:crypto';

export interface DeriveOpaqueVendorTenantIdOptions {
  salt: string;
  vendorSlug?: string;
  rotationEpoch?: string | number;
}

/**
 * Derives a domain-separated, cross-vendor-unlinkable opaque tenant identifier
 * formatted as `t_<32hex>` via:
 *   HMAC-SHA256(salt, "v1:" + (vendorSlug || "default") + ":" + (rotationEpoch || "0") + ":" + accountId)
 */
export function deriveOpaqueVendorTenantId(
  accountId: string,
  opts: DeriveOpaqueVendorTenantIdOptions
): string {
  if (typeof accountId !== 'string' || accountId.trim().length === 0) {
    throw new Error('accountId must be a non-empty string');
  }
  if (!opts || typeof opts.salt !== 'string' || opts.salt.trim().length === 0) {
    throw new Error('salt must be a non-empty string');
  }
  const salt = opts.salt.trim();
  const vendorSlug =
    typeof opts.vendorSlug === 'string' && opts.vendorSlug.trim().length > 0
      ? opts.vendorSlug.trim()
      : 'default';
  const rawEpoch = opts.rotationEpoch;
  const rotationEpoch =
    rawEpoch !== undefined && rawEpoch !== null && String(rawEpoch).trim().length > 0
      ? String(rawEpoch).trim()
      : '0';

  const digest = createHmac('sha256', salt)
    .update(`v1:${vendorSlug}:${rotationEpoch}:${accountId.trim()}`, 'utf8')
    .digest('hex')
    .slice(0, 32);

  return `t_${digest}`;
}
