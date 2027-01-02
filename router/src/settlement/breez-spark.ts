import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import {
  decodeInvoice,
  paymentRequestFromInvoice,
  SettlementError,
  type PaymentRequest,
  type Settlement,
  type SettlementAdapter,
  type SettlementPayOptions
} from './index.js';

export const BREEZ_SPARK_MIN_SATS = 1;
export const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;
export const DEFAULT_PREPARE_TIMEOUT_MS = 15_000;
export const DEFAULT_SEND_TIMEOUT_MS = 45_000;
export const DEFAULT_INFO_TIMEOUT_MS = 15_000;
export const DEFAULT_COMPLETION_TIMEOUT_SECS = 30;
export const MAX_ADMIN_INVOICE_SATS = 5_000_000;
export const MAX_INVOICE_DESCRIPTION_LEN = 200;

const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

type SatsValue = number | bigint;

export interface BreezSdkConfigLike {
  apiKey?: string;
  network: string;
  preferSparkOverLightning: boolean;
  [key: string]: unknown;
}

export interface BreezSdkPrepareSendPaymentResponseLike {
  paymentMethod?: {
    type?: string;
    lightningFeeSats?: SatsValue;
    [key: string]: unknown;
  };
  amount?: SatsValue;
  [key: string]: unknown;
}

export interface BreezSdkPaymentLike {
  id?: string;
  status?: string;
  amount?: SatsValue;
  fees?: SatsValue;
  details?: {
    type?: string;
    htlcDetails?: {
      paymentHash?: string;
      preimage?: string;
    };
    preimage?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface BreezSdkLike {
  prepareSendPayment(request: {
    paymentRequest: { type: 'input'; input: string };
  }): Promise<BreezSdkPrepareSendPaymentResponseLike>;
  sendPayment(request: {
    prepareResponse: BreezSdkPrepareSendPaymentResponseLike;
    options?: {
      type: 'bolt11Invoice';
      preferSpark: boolean;
      completionTimeoutSecs?: number;
    };
  }): Promise<{ payment?: BreezSdkPaymentLike }>;
  getInfo(request: { ensureSynced?: boolean }): Promise<{
    balanceSats?: SatsValue;
    recoverableFundsSats?: SatsValue;
    [key: string]: unknown;
  }>;
  receivePayment(request: {
    paymentMethod: {
      type: 'bolt11Invoice';
      description: { type: 'memo'; memo: string };
      amountSats?: number;
    };
  }): Promise<{
    paymentRequest?: string;
    fee?: SatsValue;
  }>;
  disconnect(): Promise<void>;
}

export interface BreezSparkModuleLike {
  defaultConfig(network: 'mainnet' | 'regtest' | 'signet'): BreezSdkConfigLike;
  connect(request: {
    config: BreezSdkConfigLike;
    seed: { type: 'mnemonic'; mnemonic: string; passphrase?: string };
    storageDir: string;
  }): Promise<BreezSdkLike>;
}

export interface BreezSparkBalance {
  balanceSats: number;
}

export interface BreezSparkInvoice {
  invoice: string;
  amountSats: number;
  paymentHash: string | null;
  expiresAt: number | null;
  feeSats: number;
}

export interface BreezSparkSettlementAdapter extends SettlementAdapter {
  quoteFeeSats(req: PaymentRequest, opts?: { nowMs?: number }): Promise<number>;
  getBalance(): Promise<BreezSparkBalance>;
  createInvoice(opts: { amountSats: number; description?: string }): Promise<BreezSparkInvoice>;
  disconnect(): Promise<void>;
}

export interface BreezSparkSettlementOptions {
  apiKey: string;
  mnemonic: string;
  storageDir: string;
  maxFeeSats?: number;
  maxFeeBps?: number;
  nowMs?: () => number;
  connectTimeoutMs?: number;
  prepareTimeoutMs?: number;
  sendTimeoutMs?: number;
  infoTimeoutMs?: number;
  sdkLoader?: () => Promise<BreezSparkModuleLike>;
}

export function toSafeSatsNumber(value: unknown, fieldName: string): number {
  if (typeof value === 'bigint') {
    if (value < 0n || value > MAX_SAFE_BIGINT) {
      throw new SettlementError('PAY_FAILED', `invalid ${fieldName}: out of safe satoshi range`);
    }
    return Number(value);
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new SettlementError('PAY_FAILED', `invalid ${fieldName}: must be a non-negative safe integer`);
    }
    return value;
  }
  throw new SettlementError('PAY_FAILED', `invalid ${fieldName}: missing or non-numeric`);
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Error
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(onTimeout()), timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function defaultSdkLoader(): Promise<BreezSparkModuleLike> {
  return import('@breeztech/breez-sdk-spark/nodejs') as unknown as Promise<BreezSparkModuleLike>;
}

export function createBreezSparkSettlement(
  opts: BreezSparkSettlementOptions
): BreezSparkSettlementAdapter {
  const maxFeeSats = opts.maxFeeSats ?? 15;
  const maxFeeBps = opts.maxFeeBps ?? 500;
  const adapterNowMs = opts.nowMs ?? (() => Date.now());
  const connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const prepareTimeoutMs = opts.prepareTimeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS;
  const sendTimeoutMs = opts.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  const infoTimeoutMs = opts.infoTimeoutMs ?? DEFAULT_INFO_TIMEOUT_MS;
  const loadSdk = opts.sdkLoader ?? defaultSdkLoader;

  let connectedSdk: BreezSdkLike | null = null;
  let connectPromise: Promise<BreezSdkLike> | null = null;
  let connectEpoch = 0;

  async function ensureConnected(): Promise<BreezSdkLike> {
    if (connectedSdk) return connectedSdk;
    if (connectPromise) return connectPromise;

    const epoch = connectEpoch;
    let promise: Promise<BreezSdkLike> | null = null;
    promise = (async (): Promise<BreezSdkLike> => {
      try {
        mkdirSync(opts.storageDir, { recursive: true, mode: 0o700 });
        const mod = await loadSdk();
        const sdkConfig = mod.defaultConfig('mainnet');
        sdkConfig.apiKey = opts.apiKey;
        sdkConfig.preferSparkOverLightning = false;

        let connectTimedOut = false;
        const rawConnect = mod.connect({
          config: sdkConfig,
          seed: { type: 'mnemonic', mnemonic: opts.mnemonic },
          storageDir: opts.storageDir
        });
        rawConnect.then(
          (lateSdk) => {
            if (connectTimedOut) {
              void lateSdk.disconnect().catch(() => {});
            }
          },
          () => {}
        );

        const sdk = await withTimeout(rawConnect, connectTimeoutMs, () => {
          connectTimedOut = true;
          return new SettlementError(
            'PAY_FAILED',
            `breez-spark connect timed out after ${connectTimeoutMs}ms`
          );
        });

        if (epoch !== connectEpoch) {
          try {
            await sdk.disconnect();
          } catch {
            // ignore disconnect cleanup error on stale connect
          }
          throw new SettlementError('PAY_FAILED', 'breez-spark disconnected during connect');
        }

        connectedSdk = sdk;
        return sdk;
      } catch (err) {
        if (connectPromise === promise) {
          connectPromise = null;
        }
        if (err instanceof SettlementError) throw err;
        throw new SettlementError(
          'PAY_FAILED',
          `breez-spark connect failed: ${(err as Error)?.message ?? String(err)}`
        );
      }
    })();

    connectPromise = promise;
    return promise;
  }

  async function prepareBolt11(
    req: PaymentRequest,
    prepOpts?: { nowMs?: number; maxSats?: number }
  ): Promise<{
    sdk: BreezSdkLike;
    decoded: { amountSats: number; paymentHash: string; expiresAt: number | null };
    prepareResponse: BreezSdkPrepareSendPaymentResponseLike;
    lightningFeeSats: number;
  }> {
    const decoded = decodeInvoice(req.raw);
    if (decoded.amountSats < BREEZ_SPARK_MIN_SATS) {
      throw new SettlementError(
        'BELOW_MIN',
        `invoice of ${decoded.amountSats} sats is under the minimum of ${BREEZ_SPARK_MIN_SATS}`
      );
    }
    if (req.amountSats !== null && decoded.amountSats !== req.amountSats) {
      throw new SettlementError(
        'PAY_FAILED',
        `bolt11 amount (${decoded.amountSats} sats) does not match payment request amount (${req.amountSats} sats)`
      );
    }
    const now = prepOpts?.nowMs ?? adapterNowMs();
    if (decoded.expiresAt !== null && decoded.expiresAt <= now) {
      throw new SettlementError('PAY_FAILED', 'bolt11 invoice is expired');
    }
    if (prepOpts?.maxSats !== undefined && decoded.amountSats > prepOpts.maxSats) {
      throw new SettlementError(
        'OVER_MAX',
        `invoice of ${decoded.amountSats} sats exceeds maxSats ${prepOpts.maxSats}`
      );
    }

    const sdk = await ensureConnected();
    let prepareResponse: BreezSdkPrepareSendPaymentResponseLike;
    try {
      prepareResponse = await withTimeout(
        sdk.prepareSendPayment({ paymentRequest: { type: 'input', input: req.raw } }),
        prepareTimeoutMs,
        () =>
          new SettlementError(
            'PAY_FAILED',
            `breez-spark prepareSendPayment timed out after ${prepareTimeoutMs}ms`
          )
      );
    } catch (err) {
      if (err instanceof SettlementError) throw err;
      throw new SettlementError(
        'PAY_FAILED',
        `breez-spark prepareSendPayment failed: ${(err as Error)?.message ?? String(err)}`
      );
    }

    if (prepareResponse?.paymentMethod?.type !== 'bolt11Invoice') {
      throw new SettlementError(
        'PAY_FAILED',
        `breez-spark unexpected paymentMethod type: ${String(prepareResponse?.paymentMethod?.type ?? 'missing')}`
      );
    }

    const lightningFeeSats = toSafeSatsNumber(
      prepareResponse.paymentMethod.lightningFeeSats,
      'lightningFeeSats'
    );
    const maxAllowedFeeSats = Math.max(
      maxFeeSats,
      Math.ceil((decoded.amountSats * maxFeeBps) / 10_000)
    );
    if (lightningFeeSats > maxAllowedFeeSats) {
      throw new SettlementError(
        'OVER_MAX',
        `breez-spark lightning fee ${lightningFeeSats} sats exceeds cap ${maxAllowedFeeSats} sats`
      );
    }
    if (
      prepOpts?.maxSats !== undefined &&
      decoded.amountSats + lightningFeeSats > prepOpts.maxSats
    ) {
      throw new SettlementError(
        'OVER_MAX',
        `invoice ${decoded.amountSats} sats + fee ${lightningFeeSats} sats exceeds maxSats ${prepOpts.maxSats}`
      );
    }

    return { sdk, decoded, prepareResponse, lightningFeeSats };
  }

  async function quoteFeeSats(
    req: PaymentRequest,
    quoteOpts?: { nowMs?: number }
  ): Promise<number> {
    const { lightningFeeSats } = await prepareBolt11(req, { nowMs: quoteOpts?.nowMs });
    return lightningFeeSats;
  }

  async function pay(req: PaymentRequest, payOpts: SettlementPayOptions): Promise<Settlement> {
    const started = Date.now();
    const { sdk, decoded, prepareResponse, lightningFeeSats } = await prepareBolt11(req, {
      nowMs: payOpts.nowMs,
      maxSats: payOpts.maxSats
    });

    let sendRes: { payment?: BreezSdkPaymentLike };
    try {
      sendRes = await withTimeout(
        sdk.sendPayment({
          prepareResponse,
          options: {
            type: 'bolt11Invoice',
            preferSpark: false,
            completionTimeoutSecs: DEFAULT_COMPLETION_TIMEOUT_SECS
          }
        }),
        sendTimeoutMs,
        () =>
          new SettlementError(
            'SETTLEMENT_UNCERTAIN',
            `breez-spark sendPayment timed out after ${sendTimeoutMs}ms`
          )
      );
    } catch (err) {
      if (err instanceof SettlementError) throw err;
      throw new SettlementError(
        'SETTLEMENT_UNCERTAIN',
        `breez-spark sendPayment outcome uncertain: ${(err as Error)?.message ?? String(err)}`
      );
    }

    const payment = sendRes?.payment;
    if (!payment) {
      throw new SettlementError(
        'SETTLEMENT_UNCERTAIN',
        'breez-spark sendPayment returned no payment object'
      );
    }
    if (payment.status === 'failed') {
      throw new SettlementError('PAY_FAILED', 'breez-spark payment failed');
    }
    if (payment.status !== 'completed') {
      throw new SettlementError(
        'SETTLEMENT_UNCERTAIN',
        `breez-spark payment status uncertain: ${String(payment.status)}`
      );
    }

    const details = payment.details;
    const rawPreimage =
      details && details.type === 'lightning'
        ? (details.htlcDetails?.preimage ?? details.preimage)
        : undefined;
    if (typeof rawPreimage !== 'string' || !HEX64_RE.test(rawPreimage)) {
      throw new SettlementError(
        'PREIMAGE_UNAVAILABLE',
        'breez-spark completed payment missing valid 64-hex preimage'
      );
    }
    const preimage = rawPreimage.toLowerCase();
    const actualHash = createHash('sha256')
      .update(Buffer.from(preimage, 'hex'))
      .digest('hex');
    if (actualHash !== decoded.paymentHash) {
      throw new SettlementError(
        'PREIMAGE_UNAVAILABLE',
        'breez-spark preimage does not hash to the invoice payment hash'
      );
    }

    const feeSats =
      payment.fees !== undefined && payment.fees !== null
        ? toSafeSatsNumber(payment.fees, 'payment.fees')
        : lightningFeeSats;

    return {
      proof: preimage,
      proofKind: 'preimage',
      preimage,
      paidSats: decoded.amountSats,
      paidAmount: String(decoded.amountSats),
      feeSats,
      durationMs: Math.max(0, Date.now() - started)
    };
  }

  async function payInvoice(invoice: string, payOpts: { maxSats: number }): Promise<Settlement> {
    return pay(paymentRequestFromInvoice(invoice, ''), payOpts);
  }

  async function getBalance(): Promise<BreezSparkBalance> {
    const sdk = await ensureConnected();
    const info = await withTimeout(
      sdk.getInfo({ ensureSynced: true }),
      infoTimeoutMs,
      () =>
        new SettlementError(
          'PAY_FAILED',
          `breez-spark getInfo timed out after ${infoTimeoutMs}ms`
        )
    );
    return {
      balanceSats: toSafeSatsNumber(info?.balanceSats, 'balanceSats')
    };
  }

  async function createInvoice(invoiceOpts: {
    amountSats: number;
    description?: string;
  }): Promise<BreezSparkInvoice> {
    if (
      typeof invoiceOpts.amountSats !== 'number' ||
      !Number.isSafeInteger(invoiceOpts.amountSats) ||
      invoiceOpts.amountSats < 1 ||
      invoiceOpts.amountSats > MAX_ADMIN_INVOICE_SATS
    ) {
      throw new SettlementError(
        'PAY_FAILED',
        `amountSats must be an integer between 1 and ${MAX_ADMIN_INVOICE_SATS}`
      );
    }
    if (invoiceOpts.description !== undefined) {
      if (
        typeof invoiceOpts.description !== 'string' ||
        invoiceOpts.description.length > MAX_INVOICE_DESCRIPTION_LEN ||
        CONTROL_CHAR_RE.test(invoiceOpts.description)
      ) {
        throw new SettlementError(
          'PAY_FAILED',
          `description must be printable text <= ${MAX_INVOICE_DESCRIPTION_LEN} chars`
        );
      }
    }

    const sdk = await ensureConnected();
    const res = await withTimeout(
      sdk.receivePayment({
        paymentMethod: {
          type: 'bolt11Invoice',
          description: {
            type: 'memo',
            memo: invoiceOpts.description ?? '402index router top-up'
          },
          amountSats: invoiceOpts.amountSats
        }
      }),
      infoTimeoutMs,
      () =>
        new SettlementError(
          'PAY_FAILED',
          `breez-spark receivePayment timed out after ${infoTimeoutMs}ms`
        )
    );

    const invoice = typeof res?.paymentRequest === 'string' ? res.paymentRequest.trim() : '';
    if (!invoice) {
      throw new SettlementError('PAY_FAILED', 'breez-spark receivePayment returned empty invoice');
    }
    const feeSats =
      res.fee !== undefined && res.fee !== null
        ? toSafeSatsNumber(res.fee, 'receivePayment.fee')
        : 0;

    let paymentHash: string | null = null;
    let expiresAt: number | null = null;
    try {
      const decoded = decodeInvoice(invoice);
      paymentHash = decoded.paymentHash;
      expiresAt = decoded.expiresAt;
    } catch {
      // ignore if mock returns non-standard bolt11
    }

    return {
      invoice,
      amountSats: invoiceOpts.amountSats,
      paymentHash,
      expiresAt,
      feeSats
    };
  }

  async function disconnect(): Promise<void> {
    connectEpoch += 1;
    const inflight = connectPromise;
    connectPromise = null;
    const sdk = connectedSdk;
    connectedSdk = null;

    if (sdk) {
      await sdk.disconnect();
      return;
    }
    if (inflight) {
      try {
        await inflight;
      } catch {
        // in-flight connect failed or self-disconnected due to epoch bump
      }
    }
  }

  return {
    name: 'breez-spark',
    rails: ['l402'],
    networks: ['lightning'],
    minSats: BREEZ_SPARK_MIN_SATS,
    movesRealFunds: true,
    canSettle: (req: PaymentRequest) =>
      req.rail === 'l402' && req.network === 'lightning' && req.amountSats !== null,
    quoteFeeSats,
    pay,
    payInvoice,
    getBalance,
    createInvoice,
    disconnect
  };
}
