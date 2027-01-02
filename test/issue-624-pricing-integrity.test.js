import { describe, it, before, after, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import { createHash } from 'crypto'
import express from 'express'
import Database from 'better-sqlite3'

import db, {
  MPP_PRICE_CLEANUP_VERSION,
  mppPriceCleanupNeeded,
  runMppPriceCleanup,
} from '../src/db.js'
import * as detectProtocolMod from '../src/services/detect-protocol.js'
import registerRouter, { extractBonusPricing } from '../src/routes/api/register.js'
import { editService } from '../src/services/domain-verify.js'
import { parsePriceUsd } from '../src/aggregators/mppscan.js'
import { normalizeItem } from '../src/aggregators/bazaar-utils.js'

const { extractMppPaymentDetails } = detectProtocolMod

const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const ETH_USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const TEMPO_USDC = '0x20c000000000000000000000b9537d11c60e8b50'
const EVM_PAYTO = '0x000000000000000000000000000000000000dEaD'
const NANO_PAYTO = `nano_1${'1'.repeat(59)}`
const XRPL_PAYTO = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh'
const XRPL_RLUSD_HEX = '524C555344000000000000000000000000000000'
const XRPL_RLUSD_ISSUER = 'rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De'
const XRPL_USDC_HEX = '5553444300000000000000000000000000000000'
const XRPL_USDC_ISSUER = 'rGm7WCVp9gb4jZHWTEtGUr4dd74z2XuWhE'
const XRPL_UNVERIFIED_ISSUER = 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe'
const CARDANO_PAYTO = `addr1${'q'.repeat(58)}`
const CARDANO_USDM = 'c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad.0014df105553444d'
const CARDANO_USDCX = '1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34.5553444378'
const NANO_RAW_9_765_XNO = '9765000000000000000000000000000'

function encodeMppReq(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url')
}

function makeMppHeader({ method = 'tempo', intent = 'charge', requestObj }) {
  return `Payment id="mpp_624", realm="api.example.test", method="${method}", intent="${intent}", request="${encodeMppReq(requestObj)}"`
}

function makeX402Header(accepts) {
  return Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString('base64')
}

// ─── 1. MPP detection & fail-closed currency resolution ─────────────────────

describe('detect-protocol.js — fail-closed MPP extraction & constants (#624)', () => {
  it('exports MAX_PRICE_USD = 10_000 and MAX_MPP_DECIMALS = 30', () => {
    assert.equal(detectProtocolMod.MAX_PRICE_USD, 10_000)
    assert.equal(detectProtocolMod.MAX_MPP_DECIMALS, 30)
  })

  it('parses method="nano" with omitted currency and explicit currency="XNO" cleanly via BigInt without float64 noise', () => {
    const omitted = extractMppPaymentDetails({
      method: 'nano',
      intent: 'charge',
      request: encodeMppReq({ amount: NANO_RAW_9_765_XNO }),
    })
    assert.equal(omitted.price_usd, null)
    assert.equal(omitted.payment_asset, 'XNO')
    assert.equal(omitted.payment_network, 'Nano')
    assert.equal(omitted.formattedAmount, '9.765 XNO')
    assert.equal(omitted.usdPegged, false)
    assert.equal(omitted.decimals, 30)
    assert.equal(omitted.rawAmount, 9.765e+30)

    const explicit = extractMppPaymentDetails({
      method: 'nano',
      intent: 'charge',
      request: encodeMppReq({ amount: NANO_RAW_9_765_XNO, currency: 'XNO' }),
    })
    assert.equal(explicit.price_usd, null)
    assert.equal(explicit.payment_asset, 'XNO')
    assert.equal(explicit.payment_network, 'Nano')
    assert.equal(explicit.formattedAmount, '9.765 XNO')
    assert.equal(explicit.usdPegged, false)
    assert.equal(explicit.decimals, 30)
    assert.equal(explicit.rawAmount, 9.765e+30)
  })

  it('fails closed on unknown method with omitted currency and unknown 0x... currency', () => {
    const unknownMethod = extractMppPaymentDetails({
      method: 'foobar',
      intent: 'charge',
      request: encodeMppReq({ amount: '10000' }),
    })
    assert.equal(unknownMethod.price_usd, null)
    assert.equal(unknownMethod.payment_asset, null)
    assert.equal(unknownMethod.usdPegged, false)
    assert.equal(unknownMethod.rawAmount, 10000)

    const unknown0x = extractMppPaymentDetails({
      method: 'tempo',
      intent: 'charge',
      request: encodeMppReq({
        amount: '1000000000000000000',
        currency: '0xdeadbeef00000000000000000000000000000000',
      }),
    })
    assert.equal(unknown0x.price_usd, null)
    assert.equal(unknown0x.payment_asset, null)
    assert.equal(unknown0x.usdPegged, false)
  })

  it('resolves known EVM USDC contracts via isKnownUSDC (e.g. Ethereum USDC)', () => {
    const ethUsdc = extractMppPaymentDetails({
      method: 'ethereum',
      intent: 'charge',
      request: encodeMppReq({ amount: '10000', currency: ETH_USDC }),
    })
    assert.equal(ethUsdc.payment_asset, 'USDC')
    assert.equal(ethUsdc.usdPegged, true)
    assert.equal(ethUsdc.price_usd, 0.01)
    assert.equal(ethUsdc.decimals, 6)
    assert.equal(ethUsdc.formattedAmount, '$0.0100')
  })

  it('rejects negative amounts, bounds untrusted decimals without throwing RangeError, and caps USD challenges at MAX_PRICE_USD', () => {
    const negative = extractMppPaymentDetails({
      method: 'tempo',
      intent: 'charge',
      request: encodeMppReq({ amount: '-1000', currency: TEMPO_USDC }),
    })
    assert.equal(negative.price_usd, null)
    assert.equal(negative.rawAmount, null)

    // Untrusted decimals: 500 must NOT throw RangeError from .toFixed(500)
    const hugeDecNonUsd = extractMppPaymentDetails({
      method: 'kaspa',
      intent: 'charge',
      request: encodeMppReq({ amount: '60000000', currency: 'KAS', decimals: 500 }),
    })
    assert.equal(hugeDecNonUsd.price_usd, null)
    assert.equal(hugeDecNonUsd.decimals, 8)
    assert.equal(hugeDecNonUsd.formattedAmount, '0.6 KAS')

    const hugeDecUnknown = extractMppPaymentDetails({
      method: 'foobar',
      intent: 'charge',
      request: encodeMppReq({ amount: '1e20', currency: 'FOO', decimals: 500 }),
    })
    assert.equal(hugeDecUnknown.price_usd, null)
    assert.equal(hugeDecUnknown.decimals, null)

    const overCapUsd = extractMppPaymentDetails({
      method: 'tempo',
      intent: 'charge',
      request: encodeMppReq({ amount: '20000000000', currency: TEMPO_USDC }), // $20,000
    })
    assert.equal(overCapUsd.usdPegged, true)
    assert.equal(overCapUsd.price_usd, null)
    assert.equal(overCapUsd.formattedAmount, null)
    assert.equal(overCapUsd.rawAmount, 20_000_000_000)

    const empty = extractMppPaymentDetails(null)
    assert.equal(empty.usdPegged, false)
    assert.equal(empty.rawAmount, null)
  })

  it('resolves Solana mainnet USDC in MPP challenges only on Solana mainnet context and guards prototype keys (#699)', () => {
    const SOLANA_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

    const solCaip2 = extractMppPaymentDetails({
      method: 'solana',
      intent: 'charge',
      request: encodeMppReq({
        amount: '50000',
        currency: SOLANA_USDC,
        methodDetails: { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' },
      }),
    })
    assert.equal(solCaip2.payment_asset, 'USDC')
    assert.equal(solCaip2.usdPegged, true)
    assert.equal(solCaip2.price_usd, 0.05)
    assert.equal(solCaip2.decimals, 6)

    const solMethodOnly = extractMppPaymentDetails({
      method: 'solana',
      intent: 'charge',
      request: encodeMppReq({
        amount: '50000',
        currency: SOLANA_USDC,
      }),
    })
    assert.equal(solMethodOnly.payment_asset, 'USDC')
    assert.equal(solMethodOnly.usdPegged, true)
    assert.equal(solMethodOnly.price_usd, 0.05)

    const solDevnet = extractMppPaymentDetails({
      method: 'solana',
      intent: 'charge',
      request: encodeMppReq({
        amount: '50000',
        currency: SOLANA_USDC,
        methodDetails: { network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1' },
      }),
    })
    assert.equal(solDevnet.usdPegged, false)
    assert.equal(solDevnet.price_usd, null)

    const nonSolMethod = extractMppPaymentDetails({
      method: 'tempo',
      intent: 'charge',
      request: encodeMppReq({
        amount: '50000',
        currency: SOLANA_USDC,
      }),
    })
    assert.equal(nonSolMethod.usdPegged, false)
    assert.equal(nonSolMethod.price_usd, null)

    const protoKey = extractMppPaymentDetails({
      method: 'tempo',
      intent: 'charge',
      request: encodeMppReq({
        amount: '50000',
        currency: 'constructor',
      }),
    })
    assert.equal(protoKey.usdPegged, false)
    assert.equal(protoKey.price_usd, null)
  })
})

// ─── 2. x402 extractBonusPricing() ──────────────────────────────────────────

describe('extractBonusPricing() — x402 fail-closed classification & normalization (#624)', () => {
  it('normalizes Base USDC (eip155:8453) to USDC / Base / $0.01', () => {
    const p = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [{
          scheme: 'exact',
          network: 'eip155:8453',
          asset: BASE_USDC,
          amount: '10000',
          payTo: EVM_PAYTO,
        }],
      },
    })
    assert.equal(p.price_usd, 0.01)
    assert.equal(p.payment_asset, 'USDC')
    assert.equal(p.payment_network, 'Base')
    assert.equal(p.decimals, 6)
    assert.equal(p.usdPegged, true)
    assert.equal(p.rawAmount, 10000)
  })

  it('handles empty-string maxAmountRequired="" alongside non-empty amount', () => {
    const p = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [{
          scheme: 'exact',
          network: 'eip155:8453',
          asset: BASE_USDC,
          maxAmountRequired: '',
          amount: '10000',
          payTo: EVM_PAYTO,
        }],
      },
    })
    assert.equal(p.price_usd, 0.01)
    assert.equal(p.usdPegged, true)
  })

  it('skips structurally invalid accepts[0] and selects valid USDC accepts[1]', () => {
    const p = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [
          {
            scheme: 'exact',
            network: 'eip155:8453',
            asset: BASE_USDC,
            amount: '999999',
            payTo: 'not-a-valid-address',
          },
          {
            scheme: 'exact',
            network: 'eip155:8453',
            asset: BASE_USDC,
            amount: '10000',
            payTo: EVM_PAYTO,
          },
        ],
      },
    })
    assert.equal(p.price_usd, 0.01)
    assert.equal(p.payment_asset, 'USDC')
    assert.equal(p.payment_network, 'Base')
  })

  it('classifies XRPL verified RLUSD/USDC vs native XRP vs unverified XRPL issuer', () => {
    const rlusd = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [{
          network: 'xrpl:0',
          asset: XRPL_RLUSD_HEX,
          amount: '250000',
          payTo: XRPL_PAYTO,
          extra: { issuer: XRPL_RLUSD_ISSUER, decimals: 6 },
        }],
      },
    })
    assert.equal(rlusd.price_usd, 0.25)
    assert.equal(rlusd.payment_asset, 'RLUSD')
    assert.equal(rlusd.payment_network, 'XRPL')
    assert.equal(rlusd.decimals, 6)
    assert.equal(rlusd.usdPegged, true)

    const xrp = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [{
          network: 'xrpl:0',
          asset: 'XRP',
          amount: '1000000',
          payTo: XRPL_PAYTO,
        }],
      },
    })
    assert.equal(xrp.price_usd, null)
    assert.equal(xrp.payment_asset, 'XRP')
    assert.equal(xrp.payment_network, 'XRPL')
    assert.equal(xrp.usdPegged, false)
    assert.equal(xrp.rawAmount, 1000000)

    const unverified = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [{
          network: 'xrpl:0',
          asset: 'USD',
          amount: '1000000',
          payTo: XRPL_PAYTO,
          extra: { issuer: XRPL_UNVERIFIED_ISSUER },
        }],
      },
    })
    assert.equal(unverified.payment_asset, null)
    assert.equal(unverified.price_usd, null)
    assert.equal(unverified.usdPegged, false)
  })

  it('classifies Cardano verified USDM/USDCx vs native lovelace vs unknown Cardano policy ID', () => {
    const usdm = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [{
          network: 'cardano:mainnet',
          asset: CARDANO_USDM,
          amount: '500000',
          payTo: CARDANO_PAYTO,
        }],
      },
    })
    assert.equal(usdm.price_usd, 0.5)
    assert.equal(usdm.payment_asset, 'USDM')
    assert.equal(usdm.payment_network, 'Cardano')
    assert.equal(usdm.usdPegged, true)

    const usdcx = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [{
          network: 'cardano:mainnet',
          asset: CARDANO_USDCX,
          amount: '2000000',
          payTo: CARDANO_PAYTO,
        }],
      },
    })
    assert.equal(usdcx.price_usd, 2)
    assert.equal(usdcx.payment_asset, 'USDCx')
    assert.equal(usdcx.payment_network, 'Cardano')
    assert.equal(usdcx.usdPegged, true)

    const lovelace = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [{
          network: 'cardano:mainnet',
          asset: 'lovelace',
          amount: '2000000',
          payTo: CARDANO_PAYTO,
        }],
      },
    })
    assert.equal(lovelace.price_usd, null)
    assert.equal(lovelace.payment_asset, 'ADA')
    assert.equal(lovelace.payment_network, 'Cardano')
    assert.equal(lovelace.usdPegged, false)

    const unknownToken = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [{
          network: 'cardano:mainnet',
          asset: `${'a'.repeat(56)}.deadbeef`,
          amount: '1000000',
          payTo: CARDANO_PAYTO,
        }],
      },
    })
    assert.equal(unknownToken.payment_asset, null)
    assert.equal(unknownToken.price_usd, null)
    assert.equal(unknownToken.usdPegged, false)
  })

  it('handles Nano XNO, unknown 18-decimal ERC-20, probed USDC > MAX_PRICE_USD, and prefers usdPegged entry', () => {
    const nano = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [{
          network: 'nano:mainnet',
          asset: 'XNO',
          amount: NANO_RAW_9_765_XNO,
          payTo: NANO_PAYTO,
        }],
      },
    })
    assert.equal(nano.price_usd, null)
    assert.equal(nano.payment_asset, 'XNO')
    assert.equal(nano.payment_network, 'Nano')
    assert.equal(nano.decimals, 30)
    assert.equal(nano.usdPegged, false)
    assert.equal(nano.rawAmount, 9.765e+30)

    const unknownErc20 = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [{
          network: 'eip155:1',
          asset: '0xdeadbeef00000000000000000000000000000000',
          decimals: 18,
          amount: '1000000000000000000',
          payTo: EVM_PAYTO,
        }],
      },
    })
    assert.equal(unknownErc20.price_usd, null)
    assert.equal(unknownErc20.payment_asset, null)
    assert.equal(unknownErc20.payment_network, 'Ethereum')
    assert.equal(unknownErc20.usdPegged, false)

    const overCap = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [{
          network: 'eip155:8453',
          asset: BASE_USDC,
          amount: '20000000000', // $20,000
          payTo: EVM_PAYTO,
        }],
      },
    })
    assert.equal(overCap.price_usd, null)
    assert.equal(overCap.payment_asset, 'USDC')
    assert.equal(overCap.usdPegged, true)

    // Prefer usdPegged entry over earlier non-USD entry
    const multi = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [
          { network: 'nano:mainnet', asset: 'XNO', amount: NANO_RAW_9_765_XNO, payTo: NANO_PAYTO },
          { network: 'eip155:8453', asset: BASE_USDC, amount: '50000', payTo: EVM_PAYTO },
        ],
      },
    })
    assert.equal(multi.price_usd, 0.05)
    assert.equal(multi.payment_asset, 'USDC')
    assert.equal(multi.payment_network, 'Base')
    assert.equal(multi.usdPegged, true)
  })

  it('classifies Circle Solana mainnet USDC in multi-accepts, v1, non-USD SPL, and rejects cross-chain spoofs (#699)', () => {
    const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
    const SOLANA_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
    const CUSTOM_SPL = 'Cv6bw86A111111111111111111111111111111111111'
    const SOLANA_PAYTO = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'

    const nonUsdSplEntry = {
      scheme: 'exact',
      network: SOLANA_MAINNET,
      asset: CUSTOM_SPL,
      amount: '50000',
      payTo: SOLANA_PAYTO,
    }
    const solUsdcEntry = {
      scheme: 'exact',
      network: SOLANA_MAINNET,
      asset: SOLANA_USDC,
      amount: '50000',
      payTo: SOLANA_PAYTO,
    }

    // [non-USD SPL, Solana USDC]
    const splThenUsdc = extractBonusPricing({
      protocol: 'x402',
      details: { accepts: [nonUsdSplEntry, solUsdcEntry] },
    })
    assert.equal(splThenUsdc.price_usd, 0.05)
    assert.equal(splThenUsdc.payment_asset, 'USDC')
    assert.equal(splThenUsdc.payment_network, 'Solana')
    assert.equal(splThenUsdc.usdPegged, true)

    // [Solana USDC, non-USD SPL]
    const usdcThenSpl = extractBonusPricing({
      protocol: 'x402',
      details: { accepts: [solUsdcEntry, nonUsdSplEntry] },
    })
    assert.equal(usdcThenSpl.price_usd, 0.05)
    assert.equal(usdcThenSpl.payment_asset, 'USDC')
    assert.equal(usdcThenSpl.payment_network, 'Solana')
    assert.equal(usdcThenSpl.usdPegged, true)

    // [non-USD SPL] alone fails closed
    const splOnly = extractBonusPricing({
      protocol: 'x402',
      details: { accepts: [nonUsdSplEntry] },
    })
    assert.equal(splOnly.price_usd, null)
    assert.equal(splOnly.payment_asset, null)
    assert.equal(splOnly.payment_network, 'Solana')
    assert.equal(splOnly.usdPegged, false)

    // x402 v1 network: 'solana'
    const v1Sol = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [{
          scheme: 'exact',
          network: 'solana',
          asset: SOLANA_USDC,
          maxAmountRequired: '50000',
          payTo: SOLANA_PAYTO,
        }],
      },
    })
    assert.equal(v1Sol.price_usd, 0.05)
    assert.equal(v1Sol.payment_asset, 'USDC')
    assert.equal(v1Sol.payment_network, 'Solana')
    assert.equal(v1Sol.usdPegged, true)

    // Cross-chain spoof: eip155:8453 + Solana USDC mint
    const evmNetSolMint = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [{
          scheme: 'exact',
          network: 'eip155:8453',
          asset: SOLANA_USDC,
          amount: '50000',
          payTo: EVM_PAYTO,
        }],
      },
    })
    assert.equal(evmNetSolMint.price_usd, null)
    assert.equal(evmNetSolMint.payment_asset, null)
    assert.equal(evmNetSolMint.usdPegged, false)

    // Cross-chain spoof: Solana network + EVM payTo
    const solNetEvmPayTo = extractBonusPricing({
      protocol: 'x402',
      details: {
        accepts: [{
          scheme: 'exact',
          network: SOLANA_MAINNET,
          asset: SOLANA_USDC,
          amount: '50000',
          payTo: EVM_PAYTO,
        }],
      },
    })
    assert.equal(solNetEvmPayTo.price_usd, null)
    assert.equal(solNetEvmPayTo.payment_asset, null)
    assert.equal(solNetEvmPayTo.payment_network, null)
    assert.equal(solNetEvmPayTo.usdPegged, false)
  })
})

// ─── 3. POST /api/v1/register integration ───────────────────────────────────

describe('POST /api/v1/register — x402 micro-USDC normalization, non-USD guards, cap, and re-registration repair (#624)', () => {
  const originalFetch = globalThis.fetch
  let dnsMock
  let server
  let port
  const createdUrls = []

  before(async () => {
    const app = express()
    app.use(express.json())
    app.use('/api/v1', registerRouter)
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    port = server.address().port
  })

  after(async () => {
    await new Promise((resolve) => server.close(resolve))
    for (const u of createdUrls) {
      try { db.prepare('DELETE FROM services WHERE url = ?').run(u) } catch {}
    }
  })

  beforeEach(() => {
    dnsMock = mock.method(dns.promises, 'lookup', async () => ({ address: '93.184.216.34', family: 4 }))
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    dnsMock.mock.restore()
  })

  function mockProbeHeaders(headersObj) {
    globalThis.fetch = async (targetUrl, opts) => {
      if (String(targetUrl).startsWith(`http://127.0.0.1:${port}`)) {
        return originalFetch(targetUrl, opts)
      }
      return {
        status: 402,
        ok: false,
        headers: {
          get(name) {
            return headersObj[name.toLowerCase()] ?? null
          },
        },
        text: async () => '',
      }
    }
  }

  async function postRegister(payload) {
    const res = await originalFetch(`http://127.0.0.1:${port}/api/v1/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    return { status: res.status, body: await res.json() }
  }

  it('normalizes x402 micro-USDC (50000 -> 0.05) and >=100x while preserving legitimate 2x override', async () => {
    // 50000 micro-USDC for $0.05 -> 201 with 0.05
    mockProbeHeaders({
      'payment-required': makeX402Header([{
        scheme: 'exact',
        network: 'eip155:8453',
        asset: BASE_USDC,
        amount: '50000',
        payTo: EVM_PAYTO,
      }]),
    })
    const uMicro = `https://reg-x402-micro-624.example.com/a-${Date.now()}`
    createdUrls.push(uMicro)
    const rMicro = await postRegister({ url: uMicro, name: 'x402 Micro', protocol: 'x402', price_usd: 50000 })
    assert.equal(rMicro.status, 201, JSON.stringify(rMicro.body))
    assert.equal(rMicro.body.service.price_usd, 0.05)
    assert.equal(rMicro.body.service.payment_asset, 'USDC')
    assert.equal(rMicro.body.service.payment_network, 'Base')

    // >= 100x for $0.01 (submitted 1.5 -> 0.01)
    mockProbeHeaders({
      'payment-required': makeX402Header([{
        scheme: 'exact',
        network: 'eip155:8453',
        asset: BASE_USDC,
        amount: '10000',
        payTo: EVM_PAYTO,
      }]),
    })
    const u100x = `https://reg-x402-100x-624.example.com/b-${Date.now()}`
    createdUrls.push(u100x)
    const r100x = await postRegister({ url: u100x, name: 'x402 100x', protocol: 'x402', price_usd: 1.5 })
    assert.equal(r100x.status, 201)
    assert.equal(r100x.body.service.price_usd, 0.01)

    // Legitimate 2x override preserved (probed 0.01, submitted 0.02 -> 0.02)
    const u2x = `https://reg-x402-2x-624.example.com/c-${Date.now()}`
    createdUrls.push(u2x)
    const r2x = await postRegister({ url: u2x, name: 'x402 2x', protocol: 'x402', price_usd: 0.02 })
    assert.equal(r2x.status, 201)
    assert.equal(r2x.body.service.price_usd, 0.02)
  })

  it('handles x402 Nano registration, overrides conflicting USD asset on MPP Nano, and clears raw atomic non-USD price_usd', async () => {
    // 1. x402 Nano with omitted price_usd
    mockProbeHeaders({
      'payment-required': makeX402Header([{
        network: 'nano:mainnet',
        asset: 'XNO',
        amount: NANO_RAW_9_765_XNO,
        payTo: NANO_PAYTO,
      }]),
    })
    const uX402Nano = `https://reg-x402-nano-624.example.com/a-${Date.now()}`
    createdUrls.push(uX402Nano)
    const rX402Nano = await postRegister({ url: uX402Nano, name: 'x402 Nano', protocol: 'x402' })
    assert.equal(rX402Nano.status, 201, JSON.stringify(rX402Nano.body))
    assert.equal(rX402Nano.body.service.price_usd, null)
    assert.equal(rX402Nano.body.service.payment_asset, 'XNO')
    assert.equal(rX402Nano.body.service.payment_network, 'Nano')

    // 2. MPP Nano with caller payment_asset: 'USDC' -> overridden to 'XNO'
    mockProbeHeaders({
      'www-authenticate': makeMppHeader({
        method: 'nano',
        requestObj: { amount: NANO_RAW_9_765_XNO },
      }),
    })
    const uMppNano = `https://reg-mpp-nano-624.example.com/a-${Date.now()}`
    createdUrls.push(uMppNano)
    const rMppNano = await postRegister({
      url: uMppNano,
      name: 'MPP Nano',
      protocol: 'MPP',
      payment_asset: 'USDC',
    })
    assert.equal(rMppNano.status, 201, JSON.stringify(rMppNano.body))
    assert.equal(rMppNano.body.service.price_usd, null)
    assert.equal(rMppNano.body.service.payment_asset, 'XNO')
    assert.equal(rMppNano.body.service.payment_network, 'Nano')

    // 3. MPP Kaspa with raw atomic sompi submitted as price_usd -> cleared to null; small estimate 0.02 preserved
    mockProbeHeaders({
      'www-authenticate': makeMppHeader({
        method: 'kaspa',
        requestObj: {
          amount: '60000000',
          currency: 'KAS',
          methodDetails: { network: 'kaspa:mainnet' },
        },
      }),
    })
    const uKasAtomic = `https://reg-kas-atomic-624.example.com/a-${Date.now()}`
    createdUrls.push(uKasAtomic)
    const rKasAtomic = await postRegister({
      url: uKasAtomic,
      name: 'Kaspa Atomic',
      protocol: 'MPP',
      price_usd: 60000000,
    })
    assert.equal(rKasAtomic.status, 201, JSON.stringify(rKasAtomic.body))
    assert.equal(rKasAtomic.body.service.price_usd, null)

    const uKasEst = `https://reg-kas-est-624.example.com/b-${Date.now()}`
    createdUrls.push(uKasEst)
    const rKasEst = await postRegister({
      url: uKasEst,
      name: 'Kaspa Estimate',
      protocol: 'MPP',
      price_usd: 0.02,
    })
    assert.equal(rKasEst.status, 201)
    assert.equal(rKasEst.body.service.price_usd, 0.02)

    // 4. x402 XRPL native XRP with raw drops submitted as price_usd -> cleared to null
    mockProbeHeaders({
      'payment-required': makeX402Header([{
        network: 'xrpl:0',
        asset: 'XRP',
        amount: '1000000',
        payTo: XRPL_PAYTO,
      }]),
    })
    const uXrplAtomic = `https://reg-xrpl-atomic-624.example.com/a-${Date.now()}`
    createdUrls.push(uXrplAtomic)
    const rXrplAtomic = await postRegister({
      url: uXrplAtomic,
      name: 'XRPL Atomic',
      protocol: 'x402',
      price_usd: 1000000,
    })
    assert.equal(rXrplAtomic.status, 201, JSON.stringify(rXrplAtomic.body))
    assert.equal(rXrplAtomic.body.service.price_usd, null)
    assert.equal(rXrplAtomic.body.service.payment_asset, 'XRP')
    assert.equal(rXrplAtomic.body.service.payment_network, 'XRPL')
  })

  it('rejects un-normalizable caller price_usd > MAX_PRICE_USD with 400 on dynamic MPP and Nano MPP', async () => {
    // Dynamic MPP
    mockProbeHeaders({
      'www-authenticate': makeMppHeader({
        method: 'tempo',
        requestObj: { amount: '1000', currency: TEMPO_USDC, dynamic: true },
      }),
    })
    const rDyn = await postRegister({
      url: `https://reg-dyn-cap-624.example.com/a-${Date.now()}`,
      name: 'Dynamic Huge',
      protocol: 'MPP',
      price_usd: 9.765e+24,
    })
    assert.equal(rDyn.status, 400, JSON.stringify(rDyn.body))
    assert.match(rDyn.body.error, /10000/)

    // Nano MPP with caller submitting 9.765e+24 (divided by 1e6 instead of 1e30, does not match rawAmount 9.765e+30)
    mockProbeHeaders({
      'www-authenticate': makeMppHeader({
        method: 'nano',
        requestObj: { amount: NANO_RAW_9_765_XNO },
      }),
    })
    const rNano = await postRegister({
      url: `https://reg-nano-cap-624.example.com/a-${Date.now()}`,
      name: 'Nano Huge',
      protocol: 'MPP',
      price_usd: 9.765e+24,
    })
    assert.equal(rNano.status, 400, JSON.stringify(rNano.body))
    assert.match(rNano.body.error, /10000/)
  })

  it('clears pre-existing corrupt price_usd (9.765e+24) on re-registration via registerUpsert()', async () => {
    const url = `https://reg-rereg-corrupt-624.example.com/e-${Date.now()}`
    createdUrls.push(url)

    db.prepare(`
      INSERT INTO services (id, name, url, hostname, protocol, price_usd, payment_asset, payment_network, source, status)
      VALUES (?, 'Corrupt Nano', ?, 'reg-rereg-corrupt-624.example.com', 'MPP', ?, 'USDC', 'nano', 'self-registered', 'active')
    `).run(`corrupt-624-${Date.now()}`, url, 9.765e+24)

    mockProbeHeaders({
      'www-authenticate': makeMppHeader({
        method: 'nano',
        requestObj: { amount: NANO_RAW_9_765_XNO },
      }),
    })

    const r = await postRegister({
      url,
      name: 'Repaired Nano',
      protocol: 'MPP',
    })
    assert.equal(r.status, 201, JSON.stringify(r.body))
    assert.equal(r.body.service.price_usd, null)
    assert.equal(r.body.service.payment_asset, 'XNO')
    assert.equal(r.body.service.payment_network, 'Nano')
  })
})

// ─── 4. Adjacent write paths ────────────────────────────────────────────────

describe('Adjacent write paths — editService, parsePriceUsd, bazaar normalizeItem (#624)', () => {
  const createdIds = []
  const createdDomains = []

  after(() => {
    for (const id of createdIds) {
      try { db.prepare('DELETE FROM services WHERE id = ?').run(id) } catch {}
    }
    for (const dom of createdDomains) {
      try { db.prepare('DELETE FROM domain_claims WHERE domain = ?').run(dom) } catch {}
    }
  })

  it('editService() rejects price_usd > MAX_PRICE_USD with status 400', () => {
    const domain = `edit-cap-624-${Date.now()}.example.com`
    const svcId = `edit-cap-624-${Date.now()}`
    const rawToken = 'test-token-edit-cap-624'
    const tokenHash = createHash('sha256').update(rawToken).digest('hex')
    createdIds.push(svcId)
    createdDomains.push(domain)

    db.prepare(`
      INSERT INTO domain_claims (id, domain, verification_token, status, expires_at)
      VALUES (?, ?, ?, 'verified', datetime('now', '+1 day'))
    `).run(`claim-${svcId}`, domain, tokenHash)

    db.prepare(`
      INSERT INTO services (id, name, url, hostname, protocol, source, status)
      VALUES (?, 'Edit Cap Test', ?, ?, 'MPP', 'self-registered', 'active')
    `).run(svcId, `https://${domain}/api`, domain)

    const bad = editService(svcId, {
      domain,
      verification_token: rawToken,
      price_usd: 9.765e+24,
    })
    assert.equal(bad.status, 400)
    assert.match(bad.error, /10000/)

    const ok = editService(svcId, {
      domain,
      verification_token: rawToken,
      price_usd: 10000,
    })
    assert.equal(ok.status, 200)
    assert.equal(ok.data.price_usd, 10000)
  })

  it('mppscan parsePriceUsd() returns null for values exceeding MAX_PRICE_USD', () => {
    assert.equal(parsePriceUsd(9.765e+24), null)
    assert.equal(parsePriceUsd('9.765e+24'), null)
    assert.equal(parsePriceUsd(1e11), null)
    assert.equal(parsePriceUsd('10000.01'), null)
    assert.equal(parsePriceUsd('10000.00'), 10000)
  })

  it('bazaar-utils normalizeItem() returns price_usd: null for non-USD native rails and astronomical/negative amounts', () => {
    const nano = normalizeItem({
      resource: 'https://nano-bazaar-624.example.com/api',
      accepts: [{
        network: 'nano:mainnet',
        asset: 'XNO',
        amount: NANO_RAW_9_765_XNO,
        payTo: NANO_PAYTO,
      }],
    })
    assert.equal(nano.price_usd, null)
    assert.equal(nano.payment_network, 'Nano')

    const xrp = normalizeItem({
      resource: 'https://xrp-bazaar-624.example.com/api',
      accepts: [{
        network: 'xrpl:0',
        asset: 'XRP',
        amount: '1000000',
        payTo: XRPL_PAYTO,
      }],
    })
    assert.equal(xrp.price_usd, null)

    const ada = normalizeItem({
      resource: 'https://ada-bazaar-624.example.com/api',
      accepts: [{
        network: 'cardano:mainnet',
        asset: 'lovelace',
        amount: '2000000',
        payTo: CARDANO_PAYTO,
      }],
    })
    assert.equal(ada.price_usd, null)

    const huge = normalizeItem({
      resource: 'https://huge-bazaar-624.example.com/api',
      accepts: [{
        network: 'eip155:8453',
        asset: BASE_USDC,
        amount: '9765000000000000000000000000000',
        payTo: EVM_PAYTO,
      }],
    })
    assert.equal(huge.price_usd, null)

    const neg = normalizeItem({
      resource: 'https://neg-bazaar-624.example.com/api',
      accepts: [{
        network: 'eip155:8453',
        asset: BASE_USDC,
        amount: '-1000',
        payTo: EVM_PAYTO,
      }],
    })
    assert.equal(neg.price_usd, null)
  })
})

// ─── 5. Real :memory: SQLite runMppPriceCleanup() v2 ────────────────────────

describe('runMppPriceCleanup() v2 on real :memory: SQLite (#624)', () => {
  function createV2Db() {
    const mem = new Database(':memory:')
    mem.exec(`
      CREATE TABLE services (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        protocol TEXT NOT NULL,
        source TEXT,
        price_usd REAL,
        payment_asset TEXT,
        payment_network TEXT,
        supply_tier TEXT,
        status TEXT DEFAULT 'active',
        updated_at TEXT NOT NULL DEFAULT '2026-01-01 00:00:00'
      );
      CREATE INDEX idx_services_protocol ON services(protocol);
      CREATE INDEX idx_services_source ON services(source);
      CREATE TABLE sync_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `)
    return mem
  }

  it('upgrades marker 1 -> 2 without re-dividing v1-repaired $100 rows, repairs live-incident Nano/astronomical/negative/x402 rows, and excludes tier1_curated', async () => {
    const mem = createV2Db()
    try {
      assert.equal(MPP_PRICE_CLEANUP_VERSION, '2')

      // Simulate existing production DB already at marker '1'
      mem.prepare("INSERT INTO sync_state (key, value) VALUES ('mpp_price_cleanup_version', '1')").run()
      assert.equal(mppPriceCleanupNeeded(mem), true)

      const ins = mem.prepare(`
        INSERT INTO services (id, name, url, protocol, source, price_usd, payment_asset, payment_network, supply_tier, updated_at)
        VALUES (@id, @id, 'https://' || @id || '.example/api', @protocol, @source, @price_usd, @payment_asset, @payment_network, @supply_tier, '2026-01-01 00:00:00')
      `)

      // Must NOT be double-divided on 1 -> 2 upgrade:
      ins.run({ id: 'v1-repaired-100', protocol: 'MPP', source: 'mppscan', price_usd: 100, payment_asset: 'USDC', payment_network: 'Tempo', supply_tier: null })
      // Live-incident Nano row (counted once!):
      ins.run({ id: 'live-nano', protocol: 'MPP', source: 'self-registered', price_usd: 9.765e+24, payment_asset: 'USDC', payment_network: 'nano', supply_tier: null })
      // 'Nano' and 'nano:mainnet' variants:
      ins.run({ id: 'nano-cap', protocol: 'MPP', source: 'self-registered', price_usd: 0.05, payment_asset: 'USDT', payment_network: 'Nano', supply_tier: null })
      ins.run({ id: 'nano-mainnet', protocol: 'MPP', source: 'self-registered', price_usd: 1.25, payment_asset: 'XNO', payment_network: 'nano:mainnet', supply_tier: null })
      // Astronomical Tempo MPP row:
      ins.run({ id: 'tempo-huge', protocol: 'MPP', source: 'mppscan', price_usd: 9.765e+24, payment_asset: 'USDC', payment_network: 'Tempo', supply_tier: null })
      // Negative row:
      ins.run({ id: 'mpp-neg', protocol: 'MPP', source: 'self-registered', price_usd: -5, payment_asset: 'USDC', payment_network: 'Tempo', supply_tier: null })
      // +Infinity row (inserted via SQL 9e999):
      mem.exec(`
        INSERT INTO services (id, name, url, protocol, source, price_usd, payment_asset, payment_network, supply_tier, updated_at)
        VALUES ('mpp-inf', 'mpp-inf', 'https://mpp-inf.example/api', 'MPP', 'self-registered', 9e999, 'USDC', 'Tempo', NULL, '2026-01-01 00:00:00')
      `)
      // Text-typed price_usd = 'bogus' (must be ignored via typeof):
      mem.exec(`
        INSERT INTO services (id, name, url, protocol, source, price_usd, payment_asset, payment_network, supply_tier, updated_at)
        VALUES ('mpp-text', 'mpp-text', 'https://mpp-text.example/api', 'MPP', 'self-registered', 'bogus', 'USDC', 'Tempo', NULL, '2026-01-01 00:00:00')
      `)
      // Kaspa small estimate 0.02 (preserved):
      ins.run({ id: 'kaspa-small', protocol: 'MPP', source: 'self-registered', price_usd: 0.02, payment_asset: 'KAS', payment_network: 'kaspa:mainnet', supply_tier: null })
      // Self-registered x402 astronomical & Nano vs valid 10000:
      ins.run({ id: 'x402-huge', protocol: 'x402', source: 'self-registered', price_usd: 9.765e+24, payment_asset: 'USDC', payment_network: 'Base', supply_tier: null })
      ins.run({ id: 'x402-nano', protocol: 'x402', source: 'self-registered', price_usd: 0.05, payment_asset: 'USDC', payment_network: 'nano:mainnet', supply_tier: null })
      ins.run({ id: 'x402-10000', protocol: 'x402', source: 'self-registered', price_usd: 10000, payment_asset: 'USDC', payment_network: 'Base', supply_tier: null })
      // tier1_curated excluded:
      ins.run({ id: 'tier1-huge', protocol: 'MPP', source: 'self-registered', price_usd: 9.765e+24, payment_asset: 'USDC', payment_network: 'nano', supply_tier: 'tier1_curated' })

      const res = await runMppPriceCleanup(mem, { chunkRows: 2 })
      assert.equal(res.aborted, false)
      assert.equal(res.skipped, false)
      // 8 rows repaired: live-nano, nano-cap, nano-mainnet, tempo-huge, mpp-neg, mpp-inf, x402-huge, x402-nano (each counted ONCE)
      assert.equal(res.updated, 8)

      const get = (id) => mem.prepare('SELECT price_usd, payment_asset, updated_at FROM services WHERE id = ?').get(id)

      // v1-repaired $100 stays 100, untouched
      assert.equal(get('v1-repaired-100').price_usd, 100)
      assert.equal(get('v1-repaired-100').updated_at, '2026-01-01 00:00:00')

      // Live-incident Nano row
      assert.equal(get('live-nano').price_usd, null)
      assert.equal(get('live-nano').payment_asset, 'XNO')
      assert.notEqual(get('live-nano').updated_at, '2026-01-01 00:00:00')

      // Nano variants
      assert.equal(get('nano-cap').price_usd, null)
      assert.equal(get('nano-cap').payment_asset, 'XNO')
      assert.equal(get('nano-mainnet').price_usd, null)
      assert.equal(get('nano-mainnet').payment_asset, 'XNO')

      // Astronomical, negative, +Inf
      assert.equal(get('tempo-huge').price_usd, null)
      assert.equal(get('mpp-neg').price_usd, null)
      assert.equal(get('mpp-inf').price_usd, null)

      // Text-typed ignored
      assert.equal(get('mpp-text').price_usd, 'bogus')
      assert.equal(get('mpp-text').updated_at, '2026-01-01 00:00:00')

      // Kaspa small estimate preserved
      assert.equal(get('kaspa-small').price_usd, 0.02)
      assert.equal(get('kaspa-small').updated_at, '2026-01-01 00:00:00')

      // x402 rows
      assert.equal(get('x402-huge').price_usd, null)
      assert.equal(get('x402-nano').price_usd, null)
      assert.equal(get('x402-nano').payment_asset, 'XNO')
      assert.equal(get('x402-10000').price_usd, 10000)
      assert.equal(get('x402-10000').updated_at, '2026-01-01 00:00:00')

      // tier1_curated untouched
      assert.equal(get('tier1-huge').price_usd, 9.765e+24)
      assert.equal(get('tier1-huge').payment_asset, 'USDC')
      assert.equal(get('tier1-huge').updated_at, '2026-01-01 00:00:00')

      // Marker bumped to '2'
      assert.equal(
        mem.prepare("SELECT value FROM sync_state WHERE key = 'mpp_price_cleanup_version'").get()?.value,
        '2'
      )
      assert.equal(mppPriceCleanupNeeded(mem), false)
    } finally {
      mem.close()
    }
  })

  it('fresh pre-v1 DB runs v1 -> checkpoint 1 -> v2 -> 2, excludes pre-v1 Nano from v1 division, and survives mid-v2 abort safely', async () => {
    const mem = createV2Db()
    try {
      const ins = mem.prepare(`
        INSERT INTO services (id, name, url, protocol, source, price_usd, payment_asset, payment_network, supply_tier, updated_at)
        VALUES (@id, @id, 'https://' || @id || '.example/api', @protocol, @source, @price_usd, @payment_asset, @payment_network, NULL, '2026-01-01 00:00:00')
      `)
      // v1 row that normalizes to exact integer 100 (must NOT be re-divided after mid-v2 abort!)
      ins.run({ id: 'v1-100', protocol: 'MPP', source: 'mppscan', price_usd: 100_000_000, payment_asset: 'USDC', payment_network: 'Tempo' })
      // Pre-v1 Nano row with USDC + 50000 (excluded from v1, cleaned by v2 -> NULL + XNO)
      ins.run({ id: 'pre-v1-nano', protocol: 'MPP', source: 'self-registered', price_usd: 50000, payment_asset: 'USDC', payment_network: 'nano' })
      // Extra v2 rows to force multiple chunks
      ins.run({ id: 'v2-huge-1', protocol: 'MPP', source: 'self-registered', price_usd: 9.765e+24, payment_asset: 'USDC', payment_network: 'Tempo' })
      ins.run({ id: 'v2-huge-2', protocol: 'x402', source: 'self-registered', price_usd: 9.765e+24, payment_asset: 'USDC', payment_network: 'Base' })

      // Abort right after v1 writes checkpoint '1' (on the first pause after v1 completes)
      let abortNow = false
      const firstRun = await runMppPriceCleanup(mem, {
        chunkRows: 2,
        pause: async () => {
          const cur = mem.prepare("SELECT value FROM sync_state WHERE key = 'mpp_price_cleanup_version'").get()?.value
          if (cur === '1') abortNow = true
        },
        shouldAbort: () => abortNow,
      })

      assert.equal(firstRun.aborted, true)
      assert.equal(
        mem.prepare("SELECT value FROM sync_state WHERE key = 'mpp_price_cleanup_version'").get()?.value,
        '1',
        'mid-v2 abort must preserve checkpoint marker 1'
      )
      assert.equal(mem.prepare("SELECT price_usd FROM services WHERE id = 'v1-100'").get().price_usd, 100)
      assert.equal(mppPriceCleanupNeeded(mem), true)

      // Resume: completes v2 without re-running v1
      const secondRun = await runMppPriceCleanup(mem, { chunkRows: 2 })
      assert.equal(secondRun.aborted, false)
      assert.equal(
        mem.prepare("SELECT value FROM sync_state WHERE key = 'mpp_price_cleanup_version'").get()?.value,
        '2'
      )
      // v1-100 MUST still be 100 (never double-divided to 0.0001)
      assert.equal(mem.prepare("SELECT price_usd FROM services WHERE id = 'v1-100'").get().price_usd, 100)
      // pre-v1 Nano row cleaned to NULL + XNO
      const nanoRow = mem.prepare("SELECT price_usd, payment_asset FROM services WHERE id = 'pre-v1-nano'").get()
      assert.equal(nanoRow.price_usd, null)
      assert.equal(nanoRow.payment_asset, 'XNO')
      assert.equal(mem.prepare("SELECT price_usd FROM services WHERE id = 'v2-huge-1'").get().price_usd, null)
      assert.equal(mem.prepare("SELECT price_usd FROM services WHERE id = 'v2-huge-2'").get().price_usd, null)
    } finally {
      mem.close()
    }
  })

  it('EXPLAIN QUERY PLAN verifies both v2 scans use index range seeks with zero SCAN services and zero TEMP B-TREE', () => {
    const mem = createV2Db()
    try {
      const mppPlan = mem.prepare(`
        EXPLAIN QUERY PLAN
        SELECT rowid, id, price_usd, payment_asset, payment_network, supply_tier
        FROM services
        WHERE protocol = 'MPP' AND rowid > ?
        ORDER BY rowid
        LIMIT ?
      `).all(0, 500).map(r => r.detail).join(' | ')

      assert.ok(mppPlan.includes('idx_services_protocol'), `Expected idx_services_protocol in plan: ${mppPlan}`)
      assert.ok(!/SCAN services\b/.test(mppPlan), `Must not full-scan services: ${mppPlan}`)
      assert.ok(!/TEMP B-TREE/.test(mppPlan), `Must not use TEMP B-TREE: ${mppPlan}`)

      const selfRegPlan = mem.prepare(`
        EXPLAIN QUERY PLAN
        SELECT rowid, id, protocol, price_usd, payment_asset, payment_network, supply_tier
        FROM services
        WHERE source = 'self-registered' AND rowid > ?
        ORDER BY rowid
        LIMIT ?
      `).all(0, 500).map(r => r.detail).join(' | ')

      assert.ok(selfRegPlan.includes('idx_services_source'), `Expected idx_services_source in plan: ${selfRegPlan}`)
      assert.ok(!/SCAN services\b/.test(selfRegPlan), `Must not full-scan services: ${selfRegPlan}`)
      assert.ok(!/TEMP B-TREE/.test(selfRegPlan), `Must not use TEMP B-TREE: ${selfRegPlan}`)
    } finally {
      mem.close()
    }
  })
})
