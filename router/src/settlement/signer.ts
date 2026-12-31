import { createHash } from 'node:crypto';
import type { TypedData, TypedDataDomain } from 'viem';
import { privateKeyToAccount, type LocalAccount } from 'viem/accounts';

export type SignerRail = 'base' | 'tempo';

export type SignerErrorCode =
  | 'SIGNER_UNCONFIGURED'
  | 'SIGNER_TIMEOUT'
  | 'SIGNER_FAILED'
  | 'INVALID_WALLET';

export class SignerError extends Error {
  readonly code: SignerErrorCode;

  constructor(code: SignerErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SignerError';
    this.code = code;
  }
}

export interface SignerTypedDataParams {
  domain?: TypedDataDomain | Record<string, unknown>;
  types: TypedData | Record<string, readonly { readonly name: string; readonly type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

export interface SignerProvider {
  readonly name: string;
  isConfigured(rail: SignerRail): boolean;
  getAddress(rail: SignerRail): Promise<`0x${string}`>;
  getViemAccount(rail: SignerRail): Promise<LocalAccount>;
  signTypedData(rail: SignerRail, params: SignerTypedDataParams): Promise<`0x${string}`>;
}

export interface MockSignerOptions {
  seed?: string;
  configuredRails?: SignerRail[];
}

// Explicit opt-in test double for contract tests. Never wired as a fallback
// for production signers; derives deterministic per-rail keys at runtime via
// SHA-256 so no private key material is ever hardcoded in source or fixtures.
export function createMockSignerProvider(opts: MockSignerOptions = {}): SignerProvider {
  const seed = opts.seed ?? 'default';
  const configured = new Set<SignerRail>(opts.configuredRails ?? ['base', 'tempo']);
  const accounts = new Map<SignerRail, LocalAccount>();

  function getOrDeriveAccount(rail: SignerRail): LocalAccount {
    if (!configured.has(rail)) {
      throw new SignerError('SIGNER_UNCONFIGURED', `Mock signer rail "${rail}" is not configured`);
    }
    const existing = accounts.get(rail);
    if (existing) return existing;
    const digest = createHash('sha256')
      .update(`402index-mock-signer:${seed}:${rail}`, 'utf8')
      .digest('hex');
    const account = privateKeyToAccount(`0x${digest}` as `0x${string}`);
    accounts.set(rail, account);
    return account;
  }

  return {
    name: 'mock',
    isConfigured(rail: SignerRail): boolean {
      return configured.has(rail);
    },
    async getAddress(rail: SignerRail): Promise<`0x${string}`> {
      return getOrDeriveAccount(rail).address;
    },
    async getViemAccount(rail: SignerRail): Promise<LocalAccount> {
      return getOrDeriveAccount(rail);
    },
    async signTypedData(rail: SignerRail, params: SignerTypedDataParams): Promise<`0x${string}`> {
      const account = getOrDeriveAccount(rail);
      return account.signTypedData(params as Parameters<LocalAccount['signTypedData']>[0]);
    }
  };
}
