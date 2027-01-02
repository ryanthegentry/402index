import type { PaymentRequest } from '../settlement/index.js';
import { usdToMicros } from '../spend-caps.js';

export const MICROS_PER_USD = 1_000_000;
export const DEFAULT_SPREAD_BPS = 500; // 5%
export const MAX_SPREAD_BPS = 10_000;
export const DEFAULT_ZERO_COGS_FEE_MICROS = 2_000; // $0.002
export const MAX_ZERO_COGS_FEE_MICROS = 1_000_000;

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const DIGITS_RE = /^\d+$/;

export interface PriceQuoteParams {
  paymentRequest: PaymentRequest;
  cogsUsd?: number | null;
  btcUsd: number;
  feeSats?: number;
  spreadBps?: number;
  zeroCogsFeeMicros?: number;
}

export interface PricedQuote {
  cogsMicros: number;
  buyerPriceMicros: number;
  allowZeroCogsTrial: boolean;
}

function assertSpreadBps(spreadBps: number): void {
  if (
    typeof spreadBps !== 'number' ||
    !Number.isSafeInteger(spreadBps) ||
    spreadBps < 0 ||
    spreadBps > MAX_SPREAD_BPS
  ) {
    throw new RangeError(`spreadBps must be a safe integer in 0..${MAX_SPREAD_BPS}`);
  }
}

function assertZeroCogsFeeMicros(feeMicros: number): void {
  if (
    typeof feeMicros !== 'number' ||
    !Number.isSafeInteger(feeMicros) ||
    feeMicros < 1 ||
    feeMicros > MAX_ZERO_COGS_FEE_MICROS
  ) {
    throw new RangeError(`zeroCogsFeeMicros must be a safe integer in 1..${MAX_ZERO_COGS_FEE_MICROS}`);
  }
}

function parseNonNegativeMicrosField(amount: string | undefined, amountUsd: number | null | undefined): number {
  if (typeof amount === 'string' && DIGITS_RE.test(amount.trim())) {
    const trimmed = amount.trim();
    const big = BigInt(trimmed);
    if (big > MAX_SAFE_BIGINT) {
      throw new RangeError('amount exceeds MAX_SAFE_INTEGER micros');
    }
    const n = Number(big);
    if (n > 0) return n;
  }
  if (amountUsd !== undefined && amountUsd !== null) {
    return usdToMicros(amountUsd, { allowZero: true });
  }
  return 0;
}

function parsePositiveMicrosFromTokenPayment(paymentRequest: PaymentRequest): number {
  const rawAmount = typeof paymentRequest.amount === 'string' ? paymentRequest.amount.trim() : '';
  if (rawAmount.length > 0 && DIGITS_RE.test(rawAmount)) {
    const big = BigInt(rawAmount);
    if (big <= 0n || big > MAX_SAFE_BIGINT) {
      throw new RangeError('token payment amount must be a positive safe integer in micros');
    }
    return Number(big);
  }
  if (typeof paymentRequest.amountUsd === 'number' && Number.isFinite(paymentRequest.amountUsd)) {
    return usdToMicros(paymentRequest.amountUsd);
  }
  throw new RangeError(`rail "${paymentRequest.rail}" requires a positive micro-USD amount`);
}

export function computeSpreadPriceMicros(
  wholesaleCogsMicros: number,
  spreadBps: number = DEFAULT_SPREAD_BPS
): number {
  if (
    typeof wholesaleCogsMicros !== 'number' ||
    !Number.isSafeInteger(wholesaleCogsMicros) ||
    wholesaleCogsMicros <= 0
  ) {
    throw new RangeError('wholesaleCogsMicros must be a positive safe integer');
  }
  assertSpreadBps(spreadBps);

  const result = (BigInt(wholesaleCogsMicros) * BigInt(10_000 + spreadBps) + 9_999n) / 10_000n;
  if (result <= 0n || result > MAX_SAFE_BIGINT) {
    throw new RangeError('spread price exceeds MAX_SAFE_INTEGER micros');
  }
  return Number(result);
}

export function satsToMicrosCeil(sats: number, btcUsd: number): number {
  if (typeof sats !== 'number' || !Number.isSafeInteger(sats) || sats <= 0) {
    throw new RangeError('sats must be a positive safe integer');
  }
  if (typeof btcUsd !== 'number' || !Number.isFinite(btcUsd) || btcUsd <= 0) {
    throw new RangeError('btcUsd must be a positive finite number');
  }
  const btcUsdMicros = Math.round(btcUsd * MICROS_PER_USD);
  if (!Number.isSafeInteger(btcUsdMicros) || btcUsdMicros <= 0) {
    throw new RangeError('btcUsd out of safe micro-USD range');
  }
  const result = (BigInt(sats) * BigInt(btcUsdMicros) + 99_999_999n) / 100_000_000n;
  if (result <= 0n || result > MAX_SAFE_BIGINT) {
    throw new RangeError('sats conversion exceeds MAX_SAFE_INTEGER micros');
  }
  return Number(result);
}

export function priceQuoteMicros(params: PriceQuoteParams): PricedQuote {
  const spreadBps = params.spreadBps ?? DEFAULT_SPREAD_BPS;
  const zeroCogsFeeMicros = params.zeroCogsFeeMicros ?? DEFAULT_ZERO_COGS_FEE_MICROS;
  assertSpreadBps(spreadBps);
  assertZeroCogsFeeMicros(zeroCogsFeeMicros);

  let feeSats = 0;
  if (params.feeSats !== undefined) {
    if (
      typeof params.feeSats !== 'number' ||
      !Number.isSafeInteger(params.feeSats) ||
      params.feeSats < 0
    ) {
      throw new RangeError('feeSats must be a non-negative safe integer');
    }
    feeSats = params.feeSats;
  }

  const { paymentRequest, cogsUsd, btcUsd } = params;

  if (paymentRequest.rail === 'reseller') {
    if (paymentRequest.network === 'zero-cogs') {
      if (cogsUsd !== undefined && cogsUsd !== null) {
        const parsedCogs = usdToMicros(cogsUsd, { allowZero: true });
        if (parsedCogs > 0) {
          throw new RangeError('zero-cogs reseller quote cannot have positive COGS');
        }
      }
      const specPriceMicros = parseNonNegativeMicrosField(paymentRequest.amount, paymentRequest.amountUsd);
      return {
        cogsMicros: 0,
        buyerPriceMicros: specPriceMicros > 0 ? specPriceMicros : zeroCogsFeeMicros,
        allowZeroCogsTrial: true
      };
    }

    if (paymentRequest.network === 'commercial-wholesale') {
      if (cogsUsd === undefined || cogsUsd === null) {
        throw new RangeError('commercial-wholesale reseller quote requires positive cogsUsd');
      }
      const cogsMicros = usdToMicros(cogsUsd);
      const minResale = computeSpreadPriceMicros(cogsMicros, spreadBps);
      const specPriceMicros = parseNonNegativeMicrosField(paymentRequest.amount, paymentRequest.amountUsd);
      return {
        cogsMicros,
        buyerPriceMicros: specPriceMicros > 0 ? Math.max(specPriceMicros, minResale) : minResale,
        allowZeroCogsTrial: false
      };
    }

    throw new RangeError(`unsupported reseller network "${paymentRequest.network}"`);
  }

  if (paymentRequest.rail === 'x402' || paymentRequest.rail === 'mpp') {
    const cogsMicros = parsePositiveMicrosFromTokenPayment(paymentRequest);
    return {
      cogsMicros,
      buyerPriceMicros: computeSpreadPriceMicros(cogsMicros, spreadBps),
      allowZeroCogsTrial: false
    };
  }

  if (paymentRequest.rail === 'l402') {
    if (
      paymentRequest.amountSats === null ||
      paymentRequest.amountSats === undefined ||
      typeof paymentRequest.amountSats !== 'number' ||
      !Number.isSafeInteger(paymentRequest.amountSats) ||
      paymentRequest.amountSats <= 0
    ) {
      throw new RangeError('l402 quote requires positive amountSats');
    }
    const totalSats = paymentRequest.amountSats + feeSats;
    if (!Number.isSafeInteger(totalSats) || totalSats <= 0) {
      throw new RangeError('l402 total sats exceeds MAX_SAFE_INTEGER');
    }
    const cogsMicros = satsToMicrosCeil(totalSats, btcUsd);
    return {
      cogsMicros,
      buyerPriceMicros: computeSpreadPriceMicros(cogsMicros, spreadBps),
      allowZeroCogsTrial: false
    };
  }

  throw new RangeError(`unsupported payment rail "${String(paymentRequest.rail)}"`);
}

export function formatChargedUsd(micros: number): string {
  if (typeof micros !== 'number' || !Number.isSafeInteger(micros) || micros < 0) {
    throw new RangeError('micros must be a non-negative safe integer');
  }
  if (micros === 0) return '$0.00';

  const whole = Math.floor(micros / MICROS_PER_USD);
  const rem = micros % MICROS_PER_USD;
  if (micros >= 10_000 && rem % 10_000 === 0) {
    const cents = Math.floor(rem / 10_000);
    return `$${whole}.${String(cents).padStart(2, '0')}`;
  }

  const frac = String(rem).padStart(6, '0').replace(/0+$/, '');
  return `$${whole}.${frac}`;
}
