import { PrivyClient, type AuthorizationContext } from '@privy-io/node';
import { createViemAccount, type CreateViemAccountInput } from '@privy-io/node/viem';
import { getAddress as checksumAddress, isAddress, keccak256, parseSignature } from 'viem';
import type { LocalAccount } from 'viem/accounts';
import { Transaction as ViemTempoTransaction } from 'viem/tempo';
import { sanitizeBackupText } from '../backup.js';
import {
  DEFAULT_PRIVY_SIGNER_TIMEOUT_MS,
  MAX_PRIVY_SIGNER_TIMEOUT_MS,
  type PrivyConfig
} from '../config.js';
import {
  SignerError,
  type SignerProvider,
  type SignerRail,
  type SignerTypedDataParams
} from './signer.js';

export interface PrivyWalletRecord {
  id?: string;
  address?: unknown;
  chain_type?: unknown;
}

export interface PrivyWalletsLike {
  get(walletId: string): Promise<PrivyWalletRecord>;
}

export interface PrivyClientLike {
  wallets(): PrivyWalletsLike;
}

export type CreateViemAccountFn = (
  client: PrivyClient,
  input: CreateViemAccountInput
) => LocalAccount | Promise<LocalAccount>;

export interface PrivySignerDeps {
  client?: PrivyClientLike;
  createViemAccountImpl?: CreateViemAccountFn;
}

const EVM_ADDRESS_HEX_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * Normalizes PRIVY_AUTHORIZATION_KEY for `@privy-io/node`'s `AuthorizationContext`.
 * - Returns `undefined` for empty or whitespace-only inputs so callers omit `authorizationContext`.
 * - Converts literal `\r\n` / `\n` escapes and CRLF to LF and trims surrounding whitespace.
 * - If PEM framing (`-----BEGIN ...-----`) is present, strips framing lines and whitespace
 *   to yield the canonical PKCS#8 base64 body required by `@privy-io/node`.
 */
export function normalizePrivyAuthorizationKey(raw: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!normalized) return undefined;

  if (/-----BEGIN [^-]+-----/.test(normalized)) {
    const body = normalized
      .replace(/^(?:wallet-auth|wallet-api):/i, '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('-----'))
      .join('');
    return body.length > 0 ? body : undefined;
  }

  return normalized;
}

function resolveTimeoutMs(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_PRIVY_SIGNER_TIMEOUT_MS;
  }
  return Math.min(Math.trunc(raw), MAX_PRIVY_SIGNER_TIMEOUT_MS);
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name?: unknown }).name) : '';
  return name === 'APIConnectionTimeoutError' || name === 'TimeoutError' || name === 'AbortError';
}

export function createPrivySignerProvider(
  config: PrivyConfig,
  deps: PrivySignerDeps = {}
): SignerProvider {
  const appId = (config.appId ?? '').trim();
  const appSecret = (config.appSecret ?? '').trim();
  const walletIds: Record<SignerRail, string> = {
    base: (config.baseWalletId ?? '').trim(),
    tempo: (config.tempoWalletId ?? '').trim()
  };
  const normalizedAuthKey = normalizePrivyAuthorizationKey(config.authorizationKey ?? '');
  const timeoutMs = resolveTimeoutMs(config.timeoutMs);
  const createAccountImpl: CreateViemAccountFn = deps.createViemAccountImpl ?? createViemAccount;

  const secretEnv: Record<string, string | undefined> = {
    PRIVY_APP_ID: appId,
    PRIVY_APP_SECRET: appSecret,
    PRIVY_AUTHORIZATION_KEY: config.authorizationKey
  };

  let clientInstance: PrivyClientLike | null = deps.client ?? null;
  const addressCache = new Map<SignerRail, `0x${string}`>();
  const addressInFlight = new Map<SignerRail, Promise<`0x${string}`>>();
  const accountCache = new Map<SignerRail, LocalAccount>();
  const accountInFlight = new Map<SignerRail, Promise<LocalAccount>>();

  function sanitizeErrorText(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err ?? 'unknown error');
    return sanitizeBackupText(raw, secretEnv);
  }

  function mapError(err: unknown, context: string): SignerError {
    if (err instanceof SignerError) {
      return new SignerError(err.code, sanitizeBackupText(err.message, secretEnv));
    }
    if (isAbortOrTimeoutError(err)) {
      return new SignerError('SIGNER_TIMEOUT', `${context} timed out after ${timeoutMs}ms`);
    }
    const detail = sanitizeErrorText(err);
    return new SignerError('SIGNER_FAILED', `${context} failed: ${detail || 'upstream error'}`);
  }

  async function withTimeout<T>(fn: () => Promise<T>, context: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const workPromise = Promise.resolve().then(fn);
      // Prevent unhandled rejection if the underlying promise rejects after timeout wins
      workPromise.catch(() => {});
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new SignerError('SIGNER_TIMEOUT', `${context} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      });
      return await Promise.race([workPromise, timeoutPromise]);
    } catch (err) {
      throw mapError(err, context);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  function isConfigured(rail: SignerRail): boolean {
    return appId.length > 0 && appSecret.length > 0 && walletIds[rail].length > 0;
  }

  function requireWalletId(rail: SignerRail): string {
    if (!isConfigured(rail)) {
      throw new SignerError(
        'SIGNER_UNCONFIGURED',
        `Privy signer is not configured for rail "${rail}"`
      );
    }
    return walletIds[rail];
  }

  function getClient(): PrivyClientLike {
    if (!clientInstance) {
      clientInstance = new PrivyClient({
        appId,
        appSecret,
        timeout: timeoutMs,
        maxRetries: 0
      });
    }
    return clientInstance;
  }

  function validateWalletRecord(rail: SignerRail, wallet: PrivyWalletRecord | null | undefined): `0x${string}` {
    if (!wallet || typeof wallet !== 'object') {
      throw new SignerError('INVALID_WALLET', `Privy returned empty wallet metadata for rail "${rail}"`);
    }
    if (wallet.chain_type !== undefined && wallet.chain_type !== null && wallet.chain_type !== 'ethereum') {
      throw new SignerError(
        'INVALID_WALLET',
        `Privy wallet for rail "${rail}" has unsupported chain_type "${String(wallet.chain_type)}" (expected "ethereum")`
      );
    }
    const rawAddr = typeof wallet.address === 'string' ? wallet.address.trim() : '';
    if (!EVM_ADDRESS_HEX_RE.test(rawAddr) || !isAddress(rawAddr, { strict: false })) {
      throw new SignerError(
        'INVALID_WALLET',
        `Privy wallet for rail "${rail}" has invalid EVM address`
      );
    }
    return checksumAddress(rawAddr);
  }

  async function getAddress(rail: SignerRail): Promise<`0x${string}`> {
    const walletId = requireWalletId(rail);
    const cached = addressCache.get(rail);
    if (cached) return cached;

    const existing = addressInFlight.get(rail);
    if (existing) return existing;

    const lookup = (async (): Promise<`0x${string}`> => {
      const wallet = await withTimeout(
        () => getClient().wallets().get(walletId),
        `Privy wallet lookup (${rail})`
      );
      const checked = validateWalletRecord(rail, wallet);
      addressCache.set(rail, checked);
      return checked;
    })();

    addressInFlight.set(rail, lookup);
    try {
      return await lookup;
    } finally {
      addressInFlight.delete(rail);
    }
  }

  function wrapViemAccount(rail: SignerRail, baseAccount: LocalAccount): LocalAccount {
    const wrapped: LocalAccount = {
      ...baseAccount,
      signMessage: (params) =>
        withTimeout(() => baseAccount.signMessage(params), `Privy signMessage (${rail})`),
      signTransaction: ((transaction, options) => {
        const serializer = options?.serializer;
        const shouldBridgeTempo =
          typeof serializer === 'function' &&
          typeof baseAccount.sign === 'function' &&
          (rail === 'tempo' ||
            ViemTempoTransaction.isTempo(
              transaction as Parameters<typeof ViemTempoTransaction.isTempo>[0]
            ));

        if (shouldBridgeTempo) {
          return withTimeout(async () => {
            const signable = {
              ...(transaction as Record<string, unknown>),
              r: undefined,
              s: undefined,
              v: undefined,
              yParity: undefined
            };
            const unsignedSerialized = await serializer(
              signable as Parameters<typeof serializer>[0]
            );
            const hash = keccak256(unsignedSerialized);
            const sigHex = await baseAccount.sign!({ hash });
            const parsedSig = parseSignature(sigHex);
            return await serializer(transaction, parsedSig);
          }, `Privy signTransaction (${rail})`);
        }

        return withTimeout(
          () => baseAccount.signTransaction(transaction, options),
          `Privy signTransaction (${rail})`
        );
      }) as LocalAccount['signTransaction'],
      signTypedData: ((params) =>
        withTimeout(
          () => baseAccount.signTypedData(params),
          `Privy signTypedData (${rail})`
        )) as LocalAccount['signTypedData']
    };

    if (typeof baseAccount.sign === 'function') {
      const origSign = baseAccount.sign.bind(baseAccount);
      wrapped.sign = (params) => withTimeout(() => origSign(params), `Privy sign (${rail})`);
    }
    if (typeof baseAccount.signAuthorization === 'function') {
      const origSignAuth = baseAccount.signAuthorization.bind(baseAccount);
      wrapped.signAuthorization = (params) =>
        withTimeout(() => origSignAuth(params), `Privy signAuthorization (${rail})`);
    }

    return wrapped;
  }

  async function getViemAccount(rail: SignerRail): Promise<LocalAccount> {
    const walletId = requireWalletId(rail);
    const cached = accountCache.get(rail);
    if (cached) return cached;

    const existing = accountInFlight.get(rail);
    if (existing) return existing;

    const build = (async (): Promise<LocalAccount> => {
      const address = await getAddress(rail);
      const authorizationContext: AuthorizationContext | undefined = normalizedAuthKey
        ? { authorization_private_keys: [normalizedAuthKey] }
        : undefined;
      const input: CreateViemAccountInput = authorizationContext
        ? { walletId, address, authorizationContext }
        : { walletId, address };

      let rawAccount: LocalAccount;
      try {
        rawAccount = await Promise.resolve(createAccountImpl(getClient() as PrivyClient, input));
      } catch (err) {
        throw mapError(err, `Privy createViemAccount (${rail})`);
      }

      const wrapped = wrapViemAccount(rail, rawAccount);
      accountCache.set(rail, wrapped);
      return wrapped;
    })();

    accountInFlight.set(rail, build);
    try {
      return await build;
    } finally {
      accountInFlight.delete(rail);
    }
  }

  async function signTypedData(
    rail: SignerRail,
    params: SignerTypedDataParams
  ): Promise<`0x${string}`> {
    const account = await getViemAccount(rail);
    return account.signTypedData(params as Parameters<LocalAccount['signTypedData']>[0]);
  }

  return {
    name: 'privy',
    isConfigured,
    getAddress,
    getViemAccount,
    signTypedData
  };
}
