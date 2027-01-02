import { z } from 'zod';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { inputRequired, type McpServer } from '@modelcontextprotocol/server';
import type { Database } from 'better-sqlite3';
import type { RouterConfig } from '../config.js';
import { canonicalArgsDigest, mintState, verifyState, StateError, type StatePayload } from '../state.js';
import { fetchCandidates, QuoteError, toCapabilitySlug, type Candidate } from '../quote.js';
import { GuardError, type createGuards, type PrincipalLimits } from '../guards.js';
import { authContext, isCredentialRevoked, type AuthPrincipal } from '../auth.js';
import { microsToUsd, SqliteSpendCapStore, usdToMicros, type SpendCapStore } from '../spend-caps.js';
import {
  createBillingLedger,
  LedgerError,
  type BillingLedger,
  type LedgerReservation
} from '../billing/ledger.js';
import { formatChargedUsd, priceQuoteMicros, type PricedQuote } from '../billing/pricing.js';
import { evaluatePaidTrialEndpoint, isPaidTrialCandidateAllowed } from '../billing/trial-faucet.js';
import type { StripePlansService } from '../billing/stripe-plans.js';
import {
  filterSettleableRoutes,
  SettlementError,
  type AdapterRegistry,
  type PaymentRequest,
  type Settlement
} from '../settlement/index.js';
import type { Route, RouteQuote, StructuredParams, UpstreamRequest } from '../routes/index.js';
import {
  isUrlExcluded,
  normalizeHost,
  probeDirect402,
  type DirectProbeResult
} from '../routes/safe-direct-fetch.js';
import { extractX402SettlementTxHash, X402ParseError } from '../challenge-x402.js';
import { ChallengeError, extractMppReceiptTxHash } from '../challenge.js';
import type { Ledger } from '../ledger.js';
import type { Credentials } from '../credentials.js';
import { clearDegradedCandidate, loadActiveDegradedRoutes, recordDegradedCandidate } from '../db.js';
import { secretEnvFromConfig } from '../backup.js';
import {
  clearRequestTelemetryError,
  recordRequestTelemetry
} from '../access-log.js';
import { PRIVACY_TIER_RANK } from '../macaroon.js';
import { sanitizePrivacyErrorText, stripUrlQueryAndFragment } from '../privacy/headers.js';
import {
  computeToolSchemaHash,
  deriveUpstreamPaymentProof,
  type AppendedReceiptSummary,
  type ReceiptStore
} from '../receipts.js';
import { buildUpstreamRequest, RequestBuildError } from '../request-builder.js';
import { readAndValidateResponse } from '../response-validator.js';
import { VendorError, type ResolveDnsFn } from '../vendors/safe-fetch.js';
import {
  isPrivacyTierAllowed,
  normalizePrivacyTier,
  type PrivacyTier,
  type VendorRegistry
} from '../vendors/registry.js';

// The MRTR state machine, multirail edition. Cold call: pick a candidate from
// the live index, quote it over the configured routes (direct first — cheaper,
// and the delivery record stays ours), authorize the card hold, ask consent —
// or skip consent entirely under a standing budget the agent granted earlier.
// Execution settles over the selected adapter, redeems patiently, fails over
// across server-persisted LadybugDB FALLBACK_FOR chains when paid hops fail,
// captures once, and writes the loss ledger twice. Every unrecovered failure
// after authorization voids the hold and charges the agent $0.

export interface AttributionInfo {
  appReferer: string | null;
  appTitle: string | null;
}

export const attributionContext = new AsyncLocalStorage<AttributionInfo>();

export type CandidateRequestResolver = (
  candidate: Candidate
) => Promise<UpstreamRequest | null> | UpstreamRequest | null;

export interface PrepareJobOverrides {
  candidatesOverride?: Candidate[];
  resolveCandidateRequest?: CandidateRequestResolver;
  extraRoutes?: Route[];
  skipDegrade?: boolean;
}

export interface DirectLedgerCallOptions {
  capability: string;
  input?: string;
  params?: StructuredParams;
  maxPriceUsd: number;
  auth: AuthPrincipal;
  candidatesOverride?: Candidate[];
  resolveCandidateRequest?: CandidateRequestResolver;
  extraRoutes?: Route[];
  attribution?: AttributionInfo;
  reserveFloorMicros?: number;
  maxFailoverHops?: number;
  skipDegrade?: boolean;
}

export interface DirectLedgerSuccess {
  ok: true;
  text: string;
  serviceId: string;
  upstream: string;
  rail: string;
  route: string;
  paidSats: number;
  feeSats?: number;
  chargedUsd: number;
  chargedMicros: number;
  paymentIntent: string;
  latencyMs: number;
  candidatesConsidered: number;
  stageTimings: Record<string, number>;
  receipt?: AppendedReceiptSummary;
}

export interface DirectLedgerFailure {
  ok: false;
  code: string;
  status: number;
  error: string;
  details?: Record<string, unknown>;
  receipt?: AppendedReceiptSummary;
}

export type DirectLedgerResult = DirectLedgerSuccess | DirectLedgerFailure;

export interface DirectQuoteSuccess {
  ok: true;
  capability: string;
  serviceId: string;
  upstream: string;
  rail: string;
  route: string;
  quotedUsd: number;
  quotedMicros: number;
  cogsUsd: number;
  expiresAt: number | null;
  candidatesConsidered: number;
  quotedSats?: number;
  quotedFeeSats?: number;
}

export type DirectQuoteResult = DirectQuoteSuccess | DirectLedgerFailure;

const MAX_DEAD_CANDIDATES = 3;
const MAX_SCANNED_CANDIDATES = 30;
const MAX_FAILOVER_HOPS = 2; // up to 2 fallback hops => at most 3 total attempts
const MAX_STORED_FAILOVER_CANDIDATES = 5;
const DEFAULT_REDEEM_TIMEOUT_MS = 300_000; // an impatient redeem burns the credit (see NOTES.md)
const MAX_PAY_TIMEOUT_MS = 120_000; // upper bound for push/swap settlement payment wait
const DEFAULT_BETA_MAX_PRICE_MICROS = 250_000; // $0.25/call fallback if grant_method is beta_*
const URL_SHAPED_CAPABILITY_RE = /(?:^[a-z][a-z0-9+.-]*:\/\/)|:\/\//i;

/**
 * Returns true if the account has no Stripe customer linked (zero-PII `402a_` account).
 * Fail-closed: missing account rows or empty `stripe_customer_id` are treated as zero-PII.
 */
export function isZeroPiiAccount(db: Database, accountId: string | null | undefined): boolean {
  if (typeof accountId !== 'string' || accountId.trim().length === 0) return true;
  const row = db
    .prepare('SELECT stripe_customer_id FROM accounts WHERE account_id = ?')
    .get(accountId.trim()) as { stripe_customer_id: string | null } | undefined;
  return !row || typeof row.stripe_customer_id !== 'string' || row.stripe_customer_id.trim().length === 0;
}

interface AccountBetaPolicy {
  maxPriceMicros: number | null;
  excludedHost: string | null;
}

function loadAccountBetaPolicy(db: Database, accountId: string): AccountBetaPolicy {
  const row = db
    .prepare('SELECT grant_method, max_price_micros, excluded_host FROM trial_grants WHERE account_id = ?')
    .get(accountId) as
    | { grant_method: string; max_price_micros: number | null; excluded_host: string | null }
    | undefined;
  if (!row) return { maxPriceMicros: null, excludedHost: null };
  const isBetaGrant = row.grant_method === 'beta_invite' || row.grant_method === 'provider_domain';
  const maxPriceMicros =
    typeof row.max_price_micros === 'number' &&
    Number.isSafeInteger(row.max_price_micros) &&
    row.max_price_micros > 0
      ? row.max_price_micros
      : isBetaGrant
        ? DEFAULT_BETA_MAX_PRICE_MICROS
        : null;
  const excludedHost =
    typeof row.excluded_host === 'string' && row.excluded_host.trim().length > 0
      ? normalizeHost(row.excluded_host)
      : null;
  return { maxPriceMicros, excludedHost };
}

export function computeExecTtlMs(deps: {
  config: { reservationTtlMs?: number };
  redeemTimeoutMs?: number;
  failoverBudgetMs?: number;
}): number {
  const redeemTimeoutMs = deps.redeemTimeoutMs ?? DEFAULT_REDEEM_TIMEOUT_MS;
  const failoverBudgetMs = deps.failoverBudgetMs ?? redeemTimeoutMs;
  const baseTtlMs = deps.config.reservationTtlMs ?? 300_000;
  return Math.max(baseTtlMs, MAX_PAY_TIMEOUT_MS + Math.max(redeemTimeoutMs, failoverBudgetMs) + 60_000);
}

export interface InvokeDeps {
  config: RouterConfig;
  routerDb: Database;
  guards: ReturnType<typeof createGuards>;
  registry: AdapterRegistry;
  routes: Route[];
  ledger: Ledger;
  credentials: Credentials;
  fetchImpl: typeof fetch;
  btcUsd: () => Promise<number>;
  redeemTimeoutMs?: number;
  failoverBudgetMs?: number;
  nowMs?: () => number;
  spendCapStore?: SpendCapStore;
  billingLedger?: BillingLedger;
  stripePlans?: StripePlansService;
  resolveDns?: ResolveDnsFn;
  vendorRegistry?: VendorRegistry;
  saasResellerRoute?: Route;
  receiptStore?: ReceiptStore | null;
  mcpDiscoverTimeoutMs?: number;
}

type EffectiveInvokeDeps = InvokeDeps & { spendCapStore: SpendCapStore; billingLedger: BillingLedger };

export interface McpReqSurface {
  requestState?: <T>() => T | undefined;
  inputResponses?: Record<string, unknown>;
  envelope?: Record<string, unknown>;
}

const invokeArgs = z
  .object({
    capability: z.string(),
    input: z.string().optional(),
    params: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional(),
    max_price_usd: z.number().positive()
  })
  .strict();
type InvokeArgs = z.infer<typeof invokeArgs>;

// The receipt is the product's trust surface and it ships on three surfaces
// (D4): structuredContent against this schema, one authored content line the
// model reads on every era, and _meta for harnesses. SEP-2106's TextContent
// auto-append fires only for non-object structuredContent, so the text line
// is authored deliberately. The SDK owns the era projection — nothing here
// branches on protocol revision.
export const merkleReceiptSummarySchema = z.object({
  receipt_seq: z.number(),
  buyer_vk_id: z.string().nullable(),
  tool_schema_hash: z.string().nullable(),
  leaf_hash: z.string(),
  tree_root: z.string(),
  signature: z.string(),
  public_key_id: z.string()
});

export const receiptSchema = z.object({
  upstream: z.string(),
  rail: z.string(),
  route: z.string(),
  paid_sats: z.number(),
  fee_sats: z.number().int().min(0).optional(),
  charged_usd: z.number(),
  payment_intent: z.string(),
  latency_ms: z.number(),
  candidates_considered: z.number(),
  mandated: z.boolean(),
  stage_timings: z.record(z.string(), z.number()),
  receipt: merkleReceiptSummarySchema.optional(),
  service_id: z.string().optional(),
  canonical_route: z.string().optional(),
  data: z.unknown().optional()
});

interface FailoverCandidateDescriptor {
  id: string;
  name: string;
  url: string;
  httpMethod: string;
  protocol?: string;
  rails?: string[];
  capabilities?: string[];
  supplyTier?: string | null;
  resaleTier?: string | null;
  privacyTier?: PrivacyTier | null;
  wrapperSlug?: string | null;
  inputSchema?: Record<string, unknown> | null;
}

interface JobMaterial {
  runId: string;
  billingMode: 'ledger';
  serviceId: string;
  upstream: string;
  route: string;
  rail: string;
  network: string;
  asset: string;
  amount: string;
  amountSats: number | null;
  amountUsd: number | null;
  cogsUsd: number;
  payTo: string | null;
  expiresAt: number | null;
  maxUsd: number;
  quotedSats: number;
  quotedFeeSats: number;
  chargedMicros: number;
  reservedMicros: number;
  overageAuthorizedMicros: number;
  chargedUsd: number;
  usedZeroCogsTrial: boolean;
  usedPaidTrial: boolean;
  usedBetaPaid: boolean;
  btcUsd: number;
  invoiceRaw: string;
  credential: string;
  redeemUrl: string;
  httpMethod: string;
  body: string | null;
  headers: Record<string, string> | null;
  wrapperParams?: Record<string, unknown> | null;
  candidatesConsidered: number;
  initialCandidateIds?: string[];
  paymentIntentId: string;
  stageTimings: Record<string, number>;
  candidateCapabilities?: string[];
  candidateSupplyTier?: string | null;
  candidatePrivacyTier?: PrivacyTier | null;
  toolSchemaHash: string;
  failoverCandidates?: FailoverCandidateDescriptor[];
  args: InvokeArgs;
}

export function parseResponseData(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function canonicalRailForRouteName(routeName: string): string | null {
  switch (routeName) {
    case 'saas-reseller':
      return 'reseller';
    case 'direct-x402':
      return 'x402';
    case 'direct-mpp':
      return 'mpp';
    case 'direct-l402':
    case 'l402space':
      return 'l402';
    default:
      return null;
  }
}

export function errResult(text: string, meta?: Record<string, unknown>) {
  recordRequestTelemetry({
    isInvokeError: true,
    errorCode: parseErrorCodeAndStatus(text).code,
    errorSummary: text
  });
  return {
    content: [{ type: 'text' as const, text }],
    isError: true,
    ...(meta ? { _meta: meta } : {})
  };
}

function safeReleaseLedger(billingLedger: BillingLedger, refId: string, nowMs: number): void {
  try {
    billingLedger.releaseReservation({ refId, nowMs });
  } catch (err) {
    console.warn(
      `[invoke] billingLedger.releaseReservation(${refId}) failed: ${(err as Error)?.message ?? String(err)}`
    );
  }
}

export function killSwitchMessage(ks: { scope: string | null; reason: string | null }): string {
  const detail = ks.reason ? `${ks.scope ?? 'active'} (${ks.reason})` : (ks.scope ?? 'active');
  return `KILL_SWITCH_ACTIVE: spend blocked by kill switch ${detail}`;
}

function currentNowMs(deps: InvokeDeps): number {
  return deps.nowMs ? deps.nowMs() : Date.now();
}

export function isTokenExpired(auth: AuthPrincipal | undefined, nowMs: number): boolean {
  return auth?.expiresAtMs !== null && auth?.expiresAtMs !== undefined && nowMs >= auth.expiresAtMs;
}

export function checkCandidateCaveats(
  auth: AuthPrincipal | undefined,
  candidateCapabilities: string[] | undefined,
  candidateSupplyTier: string | null | undefined,
  candidatePrivacyTier?: PrivacyTier | string | null | undefined
): { ok: true } | { ok: false; code: 'PRIVACY_TIER_FORBIDDEN' | 'CAPABILITY_DENIED' | 'TIER_DENIED'; message: string } {
  if (auth?.privacyTier !== null && auth?.privacyTier !== undefined) {
    const normalizedCandidate = normalizePrivacyTier(candidatePrivacyTier);
    if (
      normalizedCandidate === null ||
      PRIVACY_TIER_RANK[normalizedCandidate] > PRIVACY_TIER_RANK[auth.privacyTier]
    ) {
      return {
        ok: false,
        code: 'PRIVACY_TIER_FORBIDDEN',
        message: 'candidate does not satisfy key privacy_tier policy'
      };
    }
  }

  if (auth?.allowedCapabilities !== null && auth?.allowedCapabilities !== undefined) {
    const allowedCaps = new Set(auth.allowedCapabilities.map(toCapabilitySlug).filter(Boolean));
    if (allowedCaps.size === 0) {
      return { ok: false, code: 'CAPABILITY_DENIED', message: 'delegated token allows no capabilities' };
    }
    const candidateCaps = Array.isArray(candidateCapabilities)
      ? candidateCapabilities.map(toCapabilitySlug).filter(Boolean)
      : [];
    if (candidateCaps.length === 0 || !candidateCaps.some((cap) => allowedCaps.has(cap))) {
      return {
        ok: false,
        code: 'CAPABILITY_DENIED',
        message: 'candidate does not satisfy delegated capability allowlist'
      };
    }
  }

  if (auth?.allowedTiers !== null && auth?.allowedTiers !== undefined) {
    const allowedTiers = new Set(
      auth.allowedTiers
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean)
    );
    if (allowedTiers.size === 0) {
      return { ok: false, code: 'TIER_DENIED', message: 'delegated token allows no supply tiers' };
    }
    const tier =
      typeof candidateSupplyTier === 'string' && candidateSupplyTier.trim().length > 0
        ? candidateSupplyTier.trim().toLowerCase()
        : null;
    if (tier === null || !allowedTiers.has(tier)) {
      return {
        ok: false,
        code: 'TIER_DENIED',
        message: 'candidate does not satisfy delegated supply tier allowlist'
      };
    }
  }

  return { ok: true };
}

function parseStoredCapabilities(raw: string | null | undefined): string[] | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
      return parsed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parseStoredHeaders(raw: string | null | undefined): Record<string, string> | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') out[k] = v;
      }
      return Object.keys(out).length > 0 ? out : null;
    }
  } catch {
    return null;
  }
  return null;
}

function parseStoredWrapperParams(raw: string | null | undefined): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function isResellerCandidate(candidate: { resaleTier?: string | null }): boolean {
  const tier = candidate.resaleTier?.toLowerCase();
  return tier === 'zero_cogs_public' || tier === 'commercial_wholesale';
}

function areAllCandidatesResellerOnly(candidates: Candidate[] | undefined): boolean {
  if (!Array.isArray(candidates) || candidates.length === 0) return false;
  const visited = new Set<string>();
  const check = (list: Candidate[]): boolean => {
    for (const c of list) {
      if (visited.has(c.id)) continue;
      visited.add(c.id);
      if (!isResellerCandidate(c)) return false;
      if (Array.isArray(c.fallbacks) && c.fallbacks.length > 0 && !check(c.fallbacks)) {
        return false;
      }
    }
    return true;
  };
  return check(candidates);
}

interface OverageReserveSuccess {
  ok: true;
  ledgerRes: LedgerReservation | null;
  reservedMicros: number;
  overageAuthorizedMicros: number;
}

interface OverageReserveFailure {
  ok: false;
  error: unknown;
}

function reserveLedgerWithOverageFallback(
  deps: EffectiveInvokeDeps,
  params: {
    accountId: string;
    refId: string;
    amountMicros: number;
    primaryAmountMicros?: number;
    allowZeroCogsTrial: boolean;
    allowPaidTrial: boolean;
    allowBetaPaid: boolean;
    ttlMs: number;
    nowMs: number;
  }
): OverageReserveSuccess | OverageReserveFailure {
  try {
    const ledgerRes = deps.billingLedger.reserveFunds({
      accountId: params.accountId,
      amountMicros: params.amountMicros,
      refId: params.refId,
      allowZeroCogsTrial: params.allowZeroCogsTrial,
      allowPaidTrial: params.allowPaidTrial,
      allowBetaPaid: params.allowBetaPaid,
      ttlMs: params.ttlMs,
      nowMs: params.nowMs
    });
    return {
      ok: true,
      ledgerRes,
      reservedMicros: params.amountMicros,
      overageAuthorizedMicros: 0
    };
  } catch (err) {
    if (
      err instanceof LedgerError &&
      (err.code === 'INSUFFICIENT_BALANCE' || err.code === 'TRIAL_DAILY_COGS_CAP_REACHED')
    ) {
      const activeSub = deps.stripePlans?.getActiveSubscription(params.accountId) ?? null;
      if (activeSub) {
        const upTo = deps.billingLedger.reserveFundsUpTo({
          accountId: params.accountId,
          amountMicros: params.amountMicros,
          refId: params.refId,
          allowZeroCogsTrial: params.allowZeroCogsTrial,
          allowPaidTrial: params.allowPaidTrial,
          allowBetaPaid: params.allowBetaPaid,
          ttlMs: params.ttlMs,
          nowMs: currentNowMs(deps)
        });
        return {
          ok: true,
          ledgerRes: upTo.reservation,
          reservedMicros: upTo.reservedMicros,
          overageAuthorizedMicros: upTo.shortfallMicros
        };
      }
      if (
        err.code === 'INSUFFICIENT_BALANCE' &&
        params.primaryAmountMicros !== undefined &&
        params.amountMicros > params.primaryAmountMicros
      ) {
        try {
          const ledgerRes = deps.billingLedger.reserveFunds({
            accountId: params.accountId,
            amountMicros: params.primaryAmountMicros,
            refId: params.refId,
            allowZeroCogsTrial: params.allowZeroCogsTrial,
            allowPaidTrial: params.allowPaidTrial,
            allowBetaPaid: params.allowBetaPaid,
            ttlMs: params.ttlMs,
            nowMs: params.nowMs
          });
          return {
            ok: true,
            ledgerRes,
            reservedMicros: params.primaryAmountMicros,
            overageAuthorizedMicros: 0
          };
        } catch (fallbackErr) {
          return { ok: false, error: fallbackErr };
        }
      }
    }
    return { ok: false, error: err };
  }
}

function toFailoverDescriptors(primaryId: string, fallbacks: Candidate[] | undefined): FailoverCandidateDescriptor[] {
  if (!Array.isArray(fallbacks) || fallbacks.length === 0) return [];
  const seen = new Set<string>([primaryId]);
  const out: FailoverCandidateDescriptor[] = [];
  for (const fb of fallbacks) {
    if (out.length >= MAX_STORED_FAILOVER_CANDIDATES) break;
    if (!fb || typeof fb.id !== 'string' || !fb.id || typeof fb.url !== 'string' || !fb.url) continue;
    if (seen.has(fb.id)) continue;
    seen.add(fb.id);
    out.push({
      id: fb.id,
      name: fb.name ?? fb.url,
      url: fb.url,
      httpMethod: fb.httpMethod || 'GET',
      ...(fb.protocol ? { protocol: fb.protocol } : {}),
      ...(Array.isArray(fb.rails) && fb.rails.length > 0 ? { rails: fb.rails } : {}),
      ...(Array.isArray(fb.capabilities) && fb.capabilities.length > 0 ? { capabilities: fb.capabilities } : {}),
      ...(fb.supplyTier !== undefined ? { supplyTier: fb.supplyTier } : {}),
      ...(fb.resaleTier !== undefined ? { resaleTier: fb.resaleTier } : {}),
      ...(fb.privacyTier !== undefined ? { privacyTier: normalizePrivacyTier(fb.privacyTier) } : {}),
      ...(fb.wrapperSlug !== undefined ? { wrapperSlug: fb.wrapperSlug } : {}),
      ...(fb.inputSchema !== undefined ? { inputSchema: fb.inputSchema } : {})
    });
  }
  return out;
}

function parseStoredFailoverChain(raw: string | null | undefined): FailoverCandidateDescriptor[] {
  if (typeof raw !== 'string' || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: FailoverCandidateDescriptor[] = [];
    for (const item of parsed) {
      if (out.length >= MAX_STORED_FAILOVER_CANDIDATES) break;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const d = item as Record<string, unknown>;
      if (typeof d.id !== 'string' || !d.id || typeof d.url !== 'string' || !d.url) continue;
      out.push({
        id: d.id,
        name: typeof d.name === 'string' && d.name ? d.name : d.url,
        url: d.url,
        httpMethod: typeof d.httpMethod === 'string' && d.httpMethod ? d.httpMethod : 'GET',
        ...(typeof d.protocol === 'string' ? { protocol: d.protocol } : {}),
        ...(Array.isArray(d.rails) && d.rails.every((r) => typeof r === 'string') ? { rails: d.rails as string[] } : {}),
        ...(Array.isArray(d.capabilities) && d.capabilities.every((c) => typeof c === 'string')
          ? { capabilities: d.capabilities as string[] }
          : {}),
        ...(typeof d.supplyTier === 'string' || d.supplyTier === null ? { supplyTier: d.supplyTier as string | null } : {}),
        ...(typeof d.resaleTier === 'string' || d.resaleTier === null ? { resaleTier: d.resaleTier as string | null } : {}),
        ...(d.privacyTier !== undefined ? { privacyTier: normalizePrivacyTier(d.privacyTier) } : {}),
        ...(typeof d.wrapperSlug === 'string' || d.wrapperSlug === null ? { wrapperSlug: d.wrapperSlug as string | null } : {}),
        ...(d.inputSchema && typeof d.inputSchema === 'object' && !Array.isArray(d.inputSchema)
          ? { inputSchema: d.inputSchema as Record<string, unknown> }
          : {})
      });
    }
    return out;
  } catch {
    return [];
  }
}

function isRouteDegradedForCandidate(candidate: Candidate, routeName: string): boolean {
  return candidate.degradedRoutes.includes('*') || candidate.degradedRoutes.includes(routeName);
}

const SINGLE_PROTOCOL_ROUTE_NAME: Record<string, string> = {
  mpp: 'direct-mpp',
  x402: 'direct-x402',
  l402: 'direct-l402'
};

export function orderRoutesForCandidate<T extends { name: string }>(
  routes: readonly T[],
  candidate: Pick<Candidate, 'protocol' | 'rails'>
): T[] {
  const protocol = typeof candidate.protocol === 'string' ? candidate.protocol.trim().toLowerCase() : '';
  const promotedName = SINGLE_PROTOCOL_ROUTE_NAME[protocol];
  if (!promotedName) {
    return [...routes];
  }
  const normalizedRails = new Set<string>();
  if (Array.isArray(candidate.rails)) {
    for (const r of candidate.rails) {
      if (typeof r !== 'string') continue;
      const norm = r.trim().toLowerCase();
      if (norm.length > 0) normalizedRails.add(norm);
    }
  }
  if (normalizedRails.size > 0 && (normalizedRails.size !== 1 || !normalizedRails.has(protocol))) {
    return [...routes];
  }
  const promoted = routes.find((r) => r.name === promotedName);
  if (!promoted) {
    return [...routes];
  }
  const out: T[] = [];
  const reseller = routes.find((r) => r.name === 'saas-reseller');
  if (reseller) {
    out.push(reseller);
  }
  out.push(promoted);
  for (const r of routes) {
    if (r !== reseller && r !== promoted) {
      out.push(r);
    }
  }
  return out;
}

const FEE_QUOTE_LOCAL_FAULT_RE =
  /\b(?:connect\s+(?:timed?\s*out|failed)|disconnected\s+during\s+connect|prepareSendPayment\s+timed?\s*out|no\s+route\s+to\s+host|insufficient\s+(?:balance|funds)|not\s+enough\s+(?:balance|funds))\b/i;
const FEE_QUOTE_ROUTING_FAULT_RE =
  /\b(?:no_path_found|no\s+path|no\s+route|route\s+not\s+found|unroutable|unable\s+to\s+find\s+(?:a\s+)?(?:route|path)|path\s+not\s+found)\b/i;
const FEE_QUOTE_INVOICE_FAULT_RE =
  /\b(?:invalid_invoice|invalid\s+invoice|invoice\s+(?:is\s+)?expired|bolt11\s+invoice\s+(?:is\s+expired|could\s+not\s+be\s+decoded|missing\s+positive\s+amount|amount\s+must\s+be\s+positive|amount\s+exceeds\s+safe\s+integer\s+range|missing\s+valid\s+64-hex\s+payment\s+hash)|bolt11\s+amount\b.*\bdoes\s+not\s+match|unexpected\s+paymentMethod\s+type)\b/i;

export function shouldDegradeOnFeeQuoteError(err: unknown): boolean {
  if (err instanceof SettlementError && err.code !== 'PAY_FAILED') {
    return false;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (FEE_QUOTE_LOCAL_FAULT_RE.test(msg)) {
    return false;
  }
  return FEE_QUOTE_ROUTING_FAULT_RE.test(msg) || FEE_QUOTE_INVOICE_FAULT_RE.test(msg);
}

function shouldDegradeOnQuoteError(err: unknown): boolean {
  if (err instanceof RequestBuildError) return false;
  if (err instanceof VendorError) {
    if (
      err.code === 'VALIDATION_ERROR' ||
      err.code === 'RATE_LIMITED' ||
      err.code === 'UNKNOWN_WRAPPER' ||
      err.code === 'SSRF_BLOCKED'
    ) {
      return false;
    }
    if (err.code === 'UPSTREAM_HTTP_ERROR') {
      return typeof err.status === 'number' && err.status >= 500;
    }
    return true; // UPSTREAM_TIMEOUT, PARSE_ERROR, RESPONSE_TOO_LARGE
  }
  if (err instanceof ChallengeError) {
    return err.code !== 'BAD_SCHEME';
  }
  if (err instanceof X402ParseError) {
    if (err.code === 'NO_SETTLEABLE_NETWORK') return false;
    if (/no x402 Payment-Required header/i.test(err.message)) return false;
    return true;
  }
  if (err instanceof QuoteError) {
    if (err.code === 'INVALID_CHALLENGE') return true;
    const statusMatch = /\bgot\s+(\d{3})\b/i.exec(err.message);
    if (statusMatch) return Number(statusMatch[1]) >= 500;
    return false;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : '';
  if (/no valid Tempo mainnet USDC\.e MPP charge challenge/i.test(msg)) return false;
  const answeredMatch = /\b(?:upstream answered|got)\s+(\d{3})\b/i.exec(msg);
  if (answeredMatch) {
    return Number(answeredMatch[1]) >= 500;
  }
  if (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    /\b(?:timeout|timed?\s*out|abort(?:ed)?|fetch\s+failed|econnrefused|econnreset|enotfound|ehostunreach|eai_again|etimedout|socket)\b/i.test(
      msg
    )
  ) {
    return true;
  }
  return false;
}

function isCallerInputRedeemError(err: unknown): boolean {
  if (err instanceof RequestBuildError && (err.code === 'VALIDATION_ERROR' || err.code === 'SELF_ROUTING_BLOCKED')) {
    return true;
  }
  if (err instanceof VendorError) {
    if (err.code === 'VALIDATION_ERROR') return true;
    if (
      err.code === 'UPSTREAM_HTTP_ERROR' &&
      typeof err.status === 'number' &&
      err.status >= 400 &&
      err.status < 500 &&
      err.status !== 401 &&
      err.status !== 402 &&
      err.status !== 403 &&
      err.status !== 429
    ) {
      return true;
    }
  }
  return false;
}

function computeHopCogsUsd(params: {
  rail: string;
  cogsUsd?: number | null;
  amountUsd?: number | null;
  settledSats: number;
  feeSats: number;
  btcUsd: number;
}): number {
  if (params.rail === 'reseller') {
    return typeof params.cogsUsd === 'number' && Number.isFinite(params.cogsUsd) && params.cogsUsd >= 0
      ? params.cogsUsd
      : 0;
  }
  if (params.rail === 'x402' || params.rail === 'mpp') {
    if (typeof params.amountUsd === 'number' && Number.isFinite(params.amountUsd) && params.amountUsd >= 0) {
      return params.amountUsd;
    }
    return typeof params.cogsUsd === 'number' && Number.isFinite(params.cogsUsd) && params.cogsUsd >= 0
      ? params.cogsUsd
      : 0;
  }
  if (params.rail === 'l402') {
    const totalSats = Math.max(0, (params.settledSats || 0) + (params.feeSats || 0));
    return params.btcUsd > 0 ? Math.round(((totalSats / 1e8) * params.btcUsd) * 1_000_000) / 1_000_000 : 0;
  }
  return 0;
}

function shouldDegradeOnRedeemError(err: unknown): boolean {
  if (err instanceof RequestBuildError && err.code === 'SELF_ROUTING_BLOCKED') {
    return false;
  }
  if (!(err instanceof VendorError)) return true;
  if (err.code === 'VALIDATION_ERROR' || err.code === 'RATE_LIMITED' || err.code === 'SSRF_BLOCKED') {
    return false;
  }
  if (
    err.code === 'UPSTREAM_HTTP_ERROR' &&
    typeof err.status === 'number' &&
    err.status >= 400 &&
    err.status < 500 &&
    err.status !== 401 &&
    err.status !== 402 &&
    err.status !== 403
  ) {
    return false;
  }
  return true;
}
// clientInfo-derived identity is a dev-mode convenience only. It is
// self-asserted, so it never names a principal when auth is required (D3) —
// there the bearer token decides and this function is not consulted.
export function principalOf(mcpReq: McpReqSurface): string {
  const env = mcpReq.envelope ?? {};
  const info = (env['io.modelcontextprotocol/clientInfo'] ?? env['clientInfo']) as
    | { name?: string }
    | undefined;
  return info?.name ?? 'unknown-client';
}

export async function executeLegacyInvoke(
  deps: InvokeDeps,
  args: InvokeArgs,
  ctx: unknown
) {
  const effectiveDeps = makeEffectiveDeps(deps);
  const mcpReq = (ctx as { mcpReq?: McpReqSurface }).mcpReq ?? {};
  const auth = authContext.getStore();
  const principal = auth?.principal ?? principalOf(mcpReq);
  const limits: PrincipalLimits = {
    principal,
    maxSatsPerJob: auth?.maxSatsPerJob ?? effectiveDeps.config.principalMaxSatsPerJob,
    maxTotalSats: auth?.maxTotalSats ?? effectiveDeps.config.principalMaxTotalSats,
    vkId: auth?.vkId ?? null,
    maxUsdPerRun: auth?.maxUsdPerRun ?? null,
    maxUsdDaily: auth?.maxUsdDaily ?? null,
    stateTtlSeconds: effectiveDeps.config.stateTtlSeconds
  };
  if (isTokenExpired(auth, currentNowMs(effectiveDeps))) {
    return errResult('TOKEN_EXPIRED: delegated token has expired');
  }
  if (URL_SHAPED_CAPABILITY_RE.test(args.capability)) {
    return errResult('VALIDATION_ERROR: capability must be a capability slug, not a URL');
  }
  if (args.input !== undefined && args.params !== undefined) {
    return errResult('VALIDATION_ERROR: provide either "input" or "params", not both');
  }
  const argsDigest = canonicalArgsDigest(args);
  const rawState = mcpReq.requestState?.<string>();
  if (typeof rawState === 'string') {
    return handleRetry(effectiveDeps, mcpReq, args, principal, limits, argsDigest, rawState, auth);
  }
  return handleColdCall(effectiveDeps, args, principal, limits, argsDigest, auth);
}

export function registerInvokeTool(server: McpServer, deps: InvokeDeps): void {
  server.registerTool(
    'invoke',
    {
      description:
        'Acquire a capability by outcome: 402index finds a paid endpoint, quotes a firm USD price, ' +
        'asks your consent (or spends under a standing budget you granted), then pays the provider ' +
        'on its own rail and returns the result. You are charged only when the result is delivered.',
      inputSchema: invokeArgs,
      outputSchema: receiptSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true
      }
    },
    async (args: InvokeArgs, ctx: unknown) => executeLegacyInvoke(deps, args, ctx)
  );
}

// Candidate → route ladder → firm ledger quote. Returns everything execution
// needs; consent decides whether execution happens in this round trip or the next.
async function prepareJob(
  deps: EffectiveInvokeDeps,
  args: InvokeArgs,
  limits: PrincipalLimits,
  auth?: AuthPrincipal,
  overrides?: PrepareJobOverrides
): Promise<
  | {
      ok: true;
      material: Omit<
        JobMaterial,
        | 'runId'
        | 'paymentIntentId'
        | 'chargedUsd'
        | 'reservedMicros'
        | 'overageAuthorizedMicros'
        | 'usedZeroCogsTrial'
        | 'usedPaidTrial'
        | 'usedBetaPaid'
        | 'args'
      > & {
        quoteUsd: number;
        chargedUsd: number;
        allowZeroCogsTrial: boolean;
        allowPaidTrial: boolean;
        allowBetaPaid: boolean;
        candidateCapabilities: string[];
        candidateSupplyTier: string | null;
        candidatePrivacyTier: PrivacyTier | null;
      };
    }
  | { ok: false; error: string; meta?: Record<string, unknown> }
> {
  if (auth?.allowedCapabilities !== null && auth?.allowedCapabilities !== undefined && auth.allowedCapabilities.length === 0) {
    return { ok: false, error: 'CAPABILITY_DENIED: delegated token allows no capabilities' };
  }
  if (auth?.allowedTiers !== null && auth?.allowedTiers !== undefined && auth.allowedTiers.length === 0) {
    return { ok: false, error: 'TIER_DENIED: delegated token allows no supply tiers' };
  }

  const secretEnv = secretEnvFromConfig(deps.config);
  const stages: Record<string, number> = {};
  let t = Date.now();
  const isResellerOnlyOverride = areAllCandidatesResellerOnly(overrides?.candidatesOverride);
  const btcUsd = isResellerOnlyOverride ? 0 : await deps.btcUsd();
  const realFloors = deps.registry
    .all()
    .filter((a) => a.movesRealFunds && a.rails.includes('l402'))
    .map((a) => a.minSats);
  const rawEffectiveRoutes =
    overrides?.extraRoutes && overrides.extraRoutes.length > 0
      ? [
          ...deps.routes,
          ...overrides.extraRoutes.filter((er) => !deps.routes.some((r) => r.name === er.name))
        ]
      : deps.routes;
  const effectiveRoutes = filterSettleableRoutes(rawEffectiveRoutes, deps.registry);
  const nonResellerRoutes = effectiveRoutes.filter((r) => r.name !== 'saas-reseller');
  const directOnly = nonResellerRoutes.length > 0 && nonResellerRoutes.every((r) => r.name === 'direct-l402');
  const effectiveMaxPriceUsd =
    limits.maxUsdPerRun !== null && limits.maxUsdPerRun !== undefined
      ? Math.min(args.max_price_usd, limits.maxUsdPerRun)
      : args.max_price_usd;
  let rawCandidates: Candidate[];
  if (overrides?.candidatesOverride) {
    rawCandidates = overrides.candidatesOverride;
  } else {
    try {
      rawCandidates = await fetchCandidates(deps.routerDb, {
        capability: args.capability,
        maxPriceUsd: effectiveMaxPriceUsd,
        minSats: realFloors.length > 0 ? Math.min(...realFloors) : 0,
        btcUsd,
        fetchImpl: deps.fetchImpl,
        apiBase: deps.config.indexApiBase,
        provenFallbacks: deps.config.provenFallbacks,
        routeNames: effectiveRoutes.map((r) => r.name),
        nowMs: currentNowMs(deps),
        privacyTier: auth?.privacyTier ?? null,
        ...(directOnly ? { protocols: ['L402'] } : {})
      });
    } catch (err) {
      if (err instanceof QuoteError) {
        rawCandidates = [];
      } else {
        throw err;
      }
    }
  }
  stages.candidates_ms = Date.now() - t;
  if (rawCandidates.length === 0) {
    if (!overrides?.candidatesOverride && auth?.privacyTier) {
      let unfilteredCheck: Candidate[] = [];
      try {
        unfilteredCheck = await fetchCandidates(deps.routerDb, {
          capability: args.capability,
          maxPriceUsd: effectiveMaxPriceUsd,
          minSats: realFloors.length > 0 ? Math.min(...realFloors) : 0,
          btcUsd,
          fetchImpl: deps.fetchImpl,
          apiBase: deps.config.indexApiBase,
          provenFallbacks: deps.config.provenFallbacks,
          routeNames: effectiveRoutes.map((r) => r.name),
          nowMs: currentNowMs(deps),
          privacyTier: null,
          limit: 1,
          ...(directOnly ? { protocols: ['L402'] } : {})
        });
      } catch (err) {
        if (!(err instanceof QuoteError)) throw err;
      }
      if (unfilteredCheck.length > 0) {
        return {
          ok: false,
          error: 'PRIVACY_TIER_FORBIDDEN: candidate does not satisfy key privacy_tier policy'
        };
      }
    }
    return { ok: false, error: `NO_CANDIDATES: no healthy, payable endpoint matches "${args.capability}" under $${effectiveMaxPriceUsd}` };
  }

  const zeroPii = isZeroPiiAccount(deps.routerDb, limits.principal);
  const candidates: Candidate[] = [];
  let firstCaveatDenial: {
    code: 'PRIVACY_TIER_FORBIDDEN' | 'CAPABILITY_DENIED' | 'TIER_DENIED';
    message: string;
  } | null = null;
  let firstPrivacyDenial: { code: 'PRIVACY_TIER_DENIED'; message: string } | null = null;
  for (const candidate of rawCandidates) {
    const check = checkCandidateCaveats(
      auth,
      candidate.capabilities,
      candidate.supplyTier,
      candidate.privacyTier
    );
    if (!check.ok) {
      if (!firstCaveatDenial) firstCaveatDenial = check;
      continue;
    }
    if (!isPrivacyTierAllowed(zeroPii, candidate.privacyTier)) {
      if (!firstPrivacyDenial) {
        firstPrivacyDenial = {
          code: 'PRIVACY_TIER_DENIED',
          message: `candidate "${candidate.id}" privacy_tier "${candidate.privacyTier}" is blocked for zero-PII accounts`
        };
      }
      continue;
    }
    candidates.push(candidate);
  }
  if (candidates.length === 0) {
    if (firstCaveatDenial) {
      return { ok: false, error: `${firstCaveatDenial.code}: ${firstCaveatDenial.message}` };
    }
    if (firstPrivacyDenial) {
      return { ok: false, error: `${firstPrivacyDenial.code}: ${firstPrivacyDenial.message}` };
    }
  }

  const nonValidationFailures: string[] = [];
  const validationFailures: string[] = [];
  const allFailures: string[] = [];
  const trialPolicyRejections: string[] = [];
  const betaPriceCapRejections: string[] = [];
  let selfRoutingBlockedReason: string | null = null;
  const isStructuredParamsMode = args.input === undefined;
  const routableCandidates: Candidate[] = [];
  const degradedMatches: { serviceId: string; routes: string[] }[] = [];
  for (const candidate of candidates) {
    const supporting = effectiveRoutes.filter((r) => r.supports(candidate));
    if (supporting.length === 0) continue;
    const activeSupporting = supporting.filter((r) => !isRouteDegradedForCandidate(candidate, r.name));
    if (activeSupporting.length > 0) {
      routableCandidates.push(candidate);
    } else {
      const routes = candidate.degradedRoutes.includes('*')
        ? ['*', ...supporting.map((r) => r.name)]
        : supporting.map((r) => r.name);
      degradedMatches.push({ serviceId: candidate.id, routes });
    }
  }
  if (routableCandidates.length === 0) {
    if (degradedMatches.length > 0) {
      const summary = degradedMatches
        .slice(0, 5)
        .map((m) => `${m.serviceId} (${m.routes.join(', ')})`)
        .join('; ');
      return {
        ok: false,
        error: `CANDIDATE_DEGRADED: all matching routes are currently in degraded cooldown: ${summary}`
      };
    }
    return {
      ok: false,
      error: `ALL_CANDIDATES_FAILED after 0: no configured route supports any matching candidate`
    };
  }

  const betaPolicy = loadAccountBetaPolicy(deps.routerDb, limits.principal);
  let hostAllowedCandidates = routableCandidates;
  if (betaPolicy.excludedHost) {
    const filtered: Candidate[] = [];
    for (const c of routableCandidates) {
      if (isUrlExcluded(c.url, betaPolicy.excludedHost)) {
        if (!selfRoutingBlockedReason) {
          selfRoutingBlockedReason = `candidate host matches excluded_host "${betaPolicy.excludedHost}"`;
        }
        continue;
      }
      filtered.push(c);
    }
    if (filtered.length === 0 && selfRoutingBlockedReason) {
      return {
        ok: false,
        error: `SELF_ROUTING_BLOCKED: ${selfRoutingBlockedReason}`,
        meta: {
          'io.402index/error': {
            code: 'SELF_ROUTING_BLOCKED',
            excluded_host: betaPolicy.excludedHost
          }
        }
      };
    }
    hostAllowedCandidates = filtered;
  }

  let hasPaidTrialOnly = false;
  let hasBetaPaidOnly = false;
  let hasTrialPaid = false;
  let hasTrialZero = false;
  let orderedCandidates = hostAllowedCandidates;
  {
    const principalBalance = deps.billingLedger.getBalance(limits.principal, { nowMs: currentNowMs(deps) });
    const hasActiveSub = Boolean(deps.stripePlans?.getActiveSubscription(limits.principal));
    const hasPaid = Boolean((principalBalance && principalBalance.paidMicros > 0) || hasActiveSub);
    const hasBetaPaid = Boolean(principalBalance && principalBalance.betaPaidMicros > 0);
    hasTrialPaid = Boolean(principalBalance && principalBalance.trialPaidMicros > 0);
    hasTrialZero = Boolean(principalBalance && principalBalance.trialZeroCogsMicros > 0);
    hasPaidTrialOnly = !hasPaid && !hasBetaPaid && hasTrialPaid;
    hasBetaPaidOnly = !hasPaid && hasBetaPaid;

    if (!hasPaid && !hasBetaPaid && (hasTrialPaid || hasTrialZero)) {
      const staticEligible: Candidate[] = [];
      for (const c of hostAllowedCandidates) {
        const isZeroCogs = c.resaleTier?.toLowerCase() === 'zero_cogs_public';
        if (isZeroCogs) {
          if (hasTrialZero) staticEligible.push(c);
          continue;
        }
        if (hasTrialPaid) {
          const paidCheck = isPaidTrialCandidateAllowed({
            url: c.url,
            capabilities: c.capabilities,
            supplyTier: c.supplyTier ?? null,
            resaleTier: c.resaleTier ?? null
          });
          if (paidCheck.allowed) {
            staticEligible.push(c);
          } else if (paidCheck.reason) {
            trialPolicyRejections.push(`${c.url}: ${paidCheck.reason}`);
          }
        }
      }
      if (staticEligible.length > 0) {
        orderedCandidates = staticEligible;
      } else if (hasPaidTrialOnly && trialPolicyRejections.length > 0) {
        const reason = trialPolicyRejections[0];
        return {
          ok: false,
          error: `TRIAL_ENDPOINT_NOT_ALLOWED: ${reason}`,
          meta: {
            'io.402index/error': {
              code: 'TRIAL_ENDPOINT_NOT_ALLOWED',
              reason
            }
          }
        };
      }
    }
  }

  let scannedCandidates = 0;
  let deadCandidateCount = 0;
  let budgetRejectedCandidateCount = 0;

  for (const candidate of orderedCandidates) {
    if (scannedCandidates >= MAX_SCANNED_CANDIDATES || deadCandidateCount >= MAX_DEAD_CANDIDATES) {
      break;
    }
    scannedCandidates += 1;
    let candidateHadNonValidationFailure = false;
    let candidateHadBudgetRejection = false;
    recordRequestTelemetry({ routeOrService: candidate.id });
    let upstream: UpstreamRequest;
    const isReseller = isResellerCandidate(candidate);
    if (overrides?.resolveCandidateRequest) {
      const resolved = await overrides.resolveCandidateRequest(candidate);
      if (!resolved) {
        const msg = `${candidate.url}: INCOMPATIBLE_INPUT: candidate does not accept supplied input shape`;
        allFailures.push(msg);
        nonValidationFailures.push(msg);
        deadCandidateCount += 1;
        continue;
      }
      upstream = resolved;
    } else if (isReseller) {
      upstream = {
        url: candidate.url,
        method: (candidate.httpMethod || 'GET').toUpperCase(),
        ...(args.input !== undefined ? { rawInput: args.input } : {}),
        ...(args.params !== undefined
          ? { params: args.params }
          : args.input === undefined
            ? { params: {} }
            : {})
      };
    } else {
      try {
        upstream = await buildUpstreamRequest(
          candidate,
          args.input !== undefined ? { input: args.input } : { params: args.params ?? {} },
          { resolveDns: deps.resolveDns }
        );
      } catch (err) {
        if (err instanceof RequestBuildError) {
          const msg = `${stripUrlQueryAndFragment(candidate.url)}: ${err.code}: ${sanitizePrivacyErrorText(err.message, secretEnv)}`;
          allFailures.push(msg);
          if (err.code === 'VALIDATION_ERROR') {
            validationFailures.push(msg);
          } else {
            nonValidationFailures.push(msg);
            deadCandidateCount += 1;
          }
          continue;
        }
        throw err;
      }
    }
    if (betaPolicy.excludedHost && isUrlExcluded(upstream.url, betaPolicy.excludedHost)) {
      if (!selfRoutingBlockedReason) {
        selfRoutingBlockedReason = `upstream host matches excluded_host "${betaPolicy.excludedHost}"`;
      }
      deadCandidateCount += 1;
      continue;
    }
    // Single-probe memoization per (candidate, upstream) so dual-protocol direct
    // routes (direct-x402, direct-mpp, direct-l402) never double-probe POST upstreams.
    let directProbePromise: Promise<DirectProbeResult> | null = null;
    const directProbe = (): Promise<DirectProbeResult> => {
      if (!directProbePromise) {
        directProbePromise = probeDirect402(upstream, {
          fetchImpl: deps.fetchImpl,
          resolveDns: deps.resolveDns,
          excludedHost: betaPolicy.excludedHost
        });
      }
      return directProbePromise;
    };
    for (const route of orderRoutesForCandidate(
      effectiveRoutes.filter(
        (r) => r.supports(candidate) && !isRouteDegradedForCandidate(candidate, r.name)
      ),
      candidate
    )) {
      recordRequestTelemetry({
        routeOrService: candidate.id,
        rail: canonicalRailForRouteName(route.name)
      });
      let quote: RouteQuote;
      t = Date.now();
      try {
        quote = await route.quote(candidate, upstream, {
          fetchImpl: deps.fetchImpl,
          directProbe,
          nowMs: () => currentNowMs(deps),
          excludedHost: betaPolicy.excludedHost
        });
      } catch (err) {
        const safeMsg = sanitizePrivacyErrorText((err as Error)?.message ?? String(err), secretEnv);
        if (err instanceof RequestBuildError && err.code === 'SELF_ROUTING_BLOCKED') {
          if (!selfRoutingBlockedReason) selfRoutingBlockedReason = safeMsg;
          candidateHadNonValidationFailure = true;
          break;
        }
        if (overrides?.skipDegrade !== true && shouldDegradeOnQuoteError(err)) {
          recordDegradedCandidate(deps.routerDb, {
            serviceId: candidate.id,
            route: route.name,
            reason: safeMsg,
            nowMs: currentNowMs(deps)
          });
        }
        const failMsg = `${stripUrlQueryAndFragment(candidate.url)} via ${route.name}: ${safeMsg}`;
        allFailures.push(failMsg);
        if (err instanceof VendorError && err.code === 'VALIDATION_ERROR') {
          validationFailures.push(failMsg);
        } else {
          nonValidationFailures.push(failMsg);
          candidateHadNonValidationFailure = true;
        }
        continue; // a dead or drifted route is stale data, not a bug — next route
      }
      stages.quote_ms = (stages.quote_ms ?? 0) + (Date.now() - t);

      if (betaPolicy.excludedHost && isUrlExcluded(quote.redeemUrl, betaPolicy.excludedHost)) {
        if (!selfRoutingBlockedReason) {
          selfRoutingBlockedReason = `redeemUrl host matches excluded_host "${betaPolicy.excludedHost}"`;
        }
        candidateHadNonValidationFailure = true;
        break;
      }

      const pr = quote.paymentRequest;
      const adapter = deps.registry.select(pr);
      if (!adapter) {
        const msg =
          pr.amountSats !== null
            ? `${candidate.url} via ${route.name}: firm quote ${pr.amountSats} sats is under the settlement floor (no adapter can settle it)`
            : `${candidate.url} via ${route.name}: no funded settlement adapter configured for rail ${pr.rail}`;
        allFailures.push(msg);
        nonValidationFailures.push(msg);
        candidateHadNonValidationFailure = true;
        continue;
      }
      if (!adapter.movesRealFunds && pr.rail !== 'reseller' && adapter.name !== 'mock') {
        const msg = `${candidate.url} via ${route.name}: rail ${pr.rail} is designed but unfunded`;
        allFailures.push(msg);
        nonValidationFailures.push(msg);
        candidateHadNonValidationFailure = true;
        continue;
      }
      let quotedFeeSats = 0;
      if (pr.rail === 'l402' && typeof adapter.quoteFeeSats === 'function') {
        try {
          quotedFeeSats = await adapter.quoteFeeSats(pr, { nowMs: currentNowMs(deps) });
        } catch (err) {
          const safeMsg = sanitizePrivacyErrorText((err as Error)?.message ?? String(err), secretEnv);
          if (overrides?.skipDegrade !== true && shouldDegradeOnFeeQuoteError(err)) {
            recordDegradedCandidate(deps.routerDb, {
              serviceId: candidate.id,
              route: route.name,
              reason: safeMsg,
              nowMs: currentNowMs(deps)
            });
          }
          const msg = `${stripUrlQueryAndFragment(candidate.url)} via ${route.name}: fee quote failed (${safeMsg})`;
          allFailures.push(msg);
          nonValidationFailures.push(msg);
          candidateHadNonValidationFailure = true;
          continue;
        }
      }
      let priced: PricedQuote;
      try {
        priced = priceQuoteMicros({
          paymentRequest: pr,
          cogsUsd: quote.cogsUsd,
          btcUsd,
          ...(pr.rail === 'l402' ? { feeSats: quotedFeeSats } : {}),
          spreadBps: deps.config.spreadBps,
          zeroCogsFeeMicros: deps.config.zeroCogsFeeMicros
        });
      } catch (err) {
        const msg = `${candidate.url} via ${route.name}: pricing failed (${(err as Error).message})`;
        allFailures.push(msg);
        nonValidationFailures.push(msg);
        candidateHadNonValidationFailure = true;
        continue;
      }
      const effectiveMaxPriceMicros = usdToMicros(effectiveMaxPriceUsd);
      if (priced.buyerPriceMicros > effectiveMaxPriceMicros) {
        const msg = `${candidate.url} via ${route.name}: firm quote ${formatChargedUsd(priced.buyerPriceMicros)} exceeds budget ${formatChargedUsd(effectiveMaxPriceMicros)}`;
        allFailures.push(msg);
        nonValidationFailures.push(msg);
        candidateHadNonValidationFailure = true;
        candidateHadBudgetRejection = true;
        continue;
      }
      const chargedMicros = priced.buyerPriceMicros;
      const chargedUsd = microsToUsd(chargedMicros);
      const quoteUsd = chargedUsd;
      const cogsUsd = microsToUsd(priced.cogsMicros);
      const allowZeroCogsTrial =
        priced.allowZeroCogsTrial &&
        pr.rail === 'reseller' &&
        pr.network === 'zero-cogs' &&
        priced.cogsMicros === 0 &&
        candidate.resaleTier?.toLowerCase() === 'zero_cogs_public';

      let allowPaidTrial = false;
      if (!allowZeroCogsTrial) {
        const paidTrialCheck = evaluatePaidTrialEndpoint({
          candidate: {
            url: candidate.url,
            capabilities: candidate.capabilities,
            supplyTier: candidate.supplyTier ?? null,
            resaleTier: candidate.resaleTier ?? null
          },
          paymentRequest: pr,
          buyerPriceMicros: priced.buyerPriceMicros,
          cogsMicros: priced.cogsMicros
        });
        allowPaidTrial = paidTrialCheck.allowed;
        if (!allowPaidTrial && hasPaidTrialOnly) {
          trialPolicyRejections.push(
            `${candidate.url} via ${route.name}: ${paidTrialCheck.reason ?? 'endpoint not allowed on paid trial'}`
          );
          candidateHadNonValidationFailure = true;
          continue;
        }
      }
      const betaMaxPriceMicros = betaPolicy.maxPriceMicros;
      const allowBetaPaid =
        betaMaxPriceMicros === null ||
        (priced.buyerPriceMicros <= betaMaxPriceMicros && priced.cogsMicros <= betaMaxPriceMicros);
      if (
        !allowBetaPaid &&
        hasBetaPaidOnly &&
        !(allowZeroCogsTrial && hasTrialZero) &&
        !(allowPaidTrial && hasTrialPaid)
      ) {
        betaPriceCapRejections.push(
          `${candidate.url} via ${route.name}: quote ${formatChargedUsd(priced.buyerPriceMicros)} exceeds closed-beta per-call cap ${formatChargedUsd(betaMaxPriceMicros!)}`
        );
        candidateHadNonValidationFailure = true;
        continue;
      }
      try {
        await deps.spendCapStore.preflight({
          principal: limits.principal,
          vkId: limits.vkId ?? null,
          amountUsd: chargedUsd,
          maxPerRunUsd: limits.maxUsdPerRun ?? null,
          maxDailyUsd: limits.maxUsdDaily ?? null,
          nowMs: currentNowMs(deps)
        });
        deps.guards.checkJob((pr.amountSats ?? 0) + quotedFeeSats, limits);
      } catch (err) {
        if (err instanceof GuardError) return { ok: false, error: `${err.code}: ${err.message}` };
        throw err;
      }
      const toolSchemaHash = computeToolSchemaHash({
        serviceId: candidate.id,
        upstream: candidate.url,
        httpMethod: quote.httpMethod,
        route: quote.route,
        capabilities: candidate.capabilities ?? [],
        supplyTier: candidate.supplyTier ?? null,
        inputSchema: quote.inputSchema ?? candidate.inputSchema ?? null,
        requestShape: !isReseller && isStructuredParamsMode ? 'schema_params_v1' : undefined
      });
      const allowedFallbacks = (candidate.fallbacks ?? []).filter(
        (fb) =>
          checkCandidateCaveats(auth, fb.capabilities, fb.supplyTier, fb.privacyTier).ok &&
          isPrivacyTierAllowed(zeroPii, fb.privacyTier)
      );
      const failoverCandidates = toFailoverDescriptors(candidate.id, allowedFallbacks);
      return {
        ok: true,
        material: {
          billingMode: 'ledger',
          serviceId: candidate.id,
          upstream: candidate.url,
          route: quote.route,
          rail: pr.rail,
          network: pr.network,
          asset: pr.asset,
          amount: pr.amount,
          amountSats: pr.amountSats,
          amountUsd: pr.amountUsd ?? null,
          cogsUsd,
          payTo: pr.payTo ?? null,
          expiresAt: pr.expiresAt ?? null,
          maxUsd: effectiveMaxPriceUsd,
          quotedSats: pr.amountSats ?? 0,
          quotedFeeSats,
          chargedMicros,
          quoteUsd,
          chargedUsd,
          allowZeroCogsTrial,
          allowPaidTrial,
          allowBetaPaid,
          btcUsd,
          invoiceRaw: pr.raw,
          credential: pr.credential,
          redeemUrl: quote.redeemUrl,
          httpMethod: quote.httpMethod,
          body: quote.body ?? null,
          headers: quote.headers ?? null,
          wrapperParams: quote.wrapperParams ?? quote.params ?? null,
          candidatesConsidered: candidates.length,
          initialCandidateIds: candidates.map((c) => c.id),
          stageTimings: stages,
          candidateCapabilities: candidate.capabilities ?? [],
          candidateSupplyTier: candidate.supplyTier ?? null,
          candidatePrivacyTier: normalizePrivacyTier(candidate.privacyTier),
          toolSchemaHash,
          ...(failoverCandidates.length > 0 ? { failoverCandidates } : {})
        }
      };
    }
    if (candidateHadBudgetRejection) {
      budgetRejectedCandidateCount += 1;
    }
    if (candidateHadNonValidationFailure) {
      deadCandidateCount += 1;
    }
  }
  if (selfRoutingBlockedReason) {
    return {
      ok: false,
      error: `SELF_ROUTING_BLOCKED: ${selfRoutingBlockedReason}`,
      meta: {
        'io.402index/error': {
          code: 'SELF_ROUTING_BLOCKED',
          excluded_host: betaPolicy.excludedHost
        }
      }
    };
  }
  if (hasBetaPaidOnly && betaPriceCapRejections.length > 0) {
    const reason = betaPriceCapRejections[0];
    return {
      ok: false,
      error: `BETA_PRICE_CAP_EXCEEDED: ${reason}`,
      meta: {
        'io.402index/error': {
          code: 'BETA_PRICE_CAP_EXCEEDED',
          max_price_micros: betaPolicy.maxPriceMicros,
          reason
        }
      }
    };
  }
  if (
    hasPaidTrialOnly &&
    nonValidationFailures.length === 0 &&
    validationFailures.length === 0 &&
    trialPolicyRejections.length > 0
  ) {
    const reason = trialPolicyRejections[0];
    return {
      ok: false,
      error: `TRIAL_ENDPOINT_NOT_ALLOWED: ${reason}`,
      meta: {
        'io.402index/error': {
          code: 'TRIAL_ENDPOINT_NOT_ALLOWED',
          reason
        }
      }
    };
  }
  if (
    validationFailures.length > 0 &&
    nonValidationFailures.length === 0 &&
    trialPolicyRejections.length === 0 &&
    betaPriceCapRejections.length === 0
  ) {
    return {
      ok: false,
      error: `VALIDATION_ERROR: no matching candidate accepts the supplied parameters (${validationFailures.slice(0, 5).join(' | ')})`
    };
  }
  return {
    ok: false,
    error: `ALL_CANDIDATES_FAILED after ${allFailures.length}: ${allFailures.join(' | ')}`,
    ...(budgetRejectedCandidateCount > 0 && budgetRejectedCandidateCount === scannedCandidates
      ? {
          meta: {
            'io.402index/error': {
              code: 'ALL_CANDIDATES_FAILED',
              reason: 'budget_exceeded'
            }
          }
        }
      : {})
  };
}

async function handleColdCall(
  deps: EffectiveInvokeDeps,
  args: InvokeArgs,
  principal: string,
  limits: PrincipalLimits,
  argsDigest: string,
  auth?: AuthPrincipal
) {
  const entryKs = await deps.spendCapStore.isKilled({ principal, vkId: auth?.vkId ?? null });
  if (entryKs.killed) {
    return errResult(killSwitchMessage(entryKs));
  }
  const entryAbuse = await deps.spendCapStore.checkRefundAbuse({
    principal,
    vkId: auth?.vkId ?? null,
    nowMs: currentNowMs(deps)
  });
  if (entryAbuse.blocked) {
    return errResult(
      `REFUND_ABUSE_CAP_EXCEEDED: principal "${principal}" reached rolling 24h refund cap ` +
        `(${entryAbuse.count24h}/${entryAbuse.limitCount} refunds, $${entryAbuse.usd24h.toFixed(2)}/$${entryAbuse.limitUsd.toFixed(2)})`
    );
  }

  const prepared = await prepareJob(deps, args, limits, auth);
  if (!prepared.ok) return errResult(prepared.error, prepared.meta);
  const m = prepared.material;

  if (isTokenExpired(auth, currentNowMs(deps))) {
    return errResult('TOKEN_EXPIRED: delegated token expired before authorization');
  }
  if (isCredentialRevoked(deps.routerDb, auth)) {
    return errResult('TOKEN_REVOKED: credential revoked before authorization');
  }

  const baseTtlMs = deps.config.reservationTtlMs ?? 300_000;
  const spendCapReserveTtlMs = Math.max(baseTtlMs, deps.config.stateTtlSeconds * 1000);
  const ledgerReserveTtlMs = Math.max(1_000, deps.config.stateTtlSeconds * 1000);
  const runId = randomBytes(16).toString('hex');

  try {
    await deps.spendCapStore.reserve({
      principal,
      vkId: auth?.vkId ?? null,
      runId,
      amountUsd: m.chargedUsd,
      maxPerRunUsd: limits.maxUsdPerRun ?? null,
      maxDailyUsd: limits.maxUsdDaily ?? null,
      nowMs: currentNowMs(deps),
      ttlMs: spendCapReserveTtlMs
    });
  } catch (err) {
    if (err instanceof GuardError) return errResult(`${err.code}: ${err.message}`);
    throw err;
  }

  const authStart = Date.now();
  const reserveNowMs = currentNowMs(deps);
  const ledgerAttempt = reserveLedgerWithOverageFallback(deps, {
    accountId: principal,
    refId: runId,
    amountMicros: m.chargedMicros,
    allowZeroCogsTrial: m.allowZeroCogsTrial,
    allowPaidTrial: m.allowPaidTrial,
    allowBetaPaid: m.allowBetaPaid,
    ttlMs: ledgerReserveTtlMs,
    nowMs: reserveNowMs
  });

  if (!ledgerAttempt.ok) {
    const err = ledgerAttempt.error;
    const errNowMs = currentNowMs(deps);
    await deps.spendCapStore
      .release({ runId, refundReason: null, refundedUsd: 0, nowMs: errNowMs })
      .catch(() => {});
    if (err instanceof LedgerError) {
      if (err.code === 'TRIAL_DAILY_COGS_CAP_REACHED') {
        return errResult(`TRIAL_DAILY_COGS_CAP_REACHED: ${err.message}`, {
          'io.402index/error': {
            code: 'TRIAL_DAILY_COGS_CAP_REACHED',
            daily_cogs_cap_usd: deps.config.trialDailyCogsCapUsd
          }
        });
      }
      if (err.code === 'INSUFFICIENT_BALANCE') {
        const bal = deps.billingLedger.getBalance(principal, { nowMs: errNowMs });
        if (!m.allowBetaPaid && bal && bal.paidMicros === 0 && bal.betaPaidMicros > 0) {
          return errResult(
            'BETA_PRICE_CAP_EXCEEDED: call exceeds the closed-beta per-call cap; add paid balance to invoke higher-priced endpoints.',
            {
              'io.402index/error': {
                code: 'BETA_PRICE_CAP_EXCEEDED'
              }
            }
          );
        }
        if (!m.allowZeroCogsTrial && !m.allowPaidTrial) {
          if (bal && bal.paidMicros === 0 && bal.trialPaidMicros > 0) {
            return errResult(
              'TRIAL_ENDPOINT_NOT_ALLOWED: endpoint is not eligible for free trial credits; add paid balance to invoke it.',
              {
                'io.402index/error': {
                  code: 'TRIAL_ENDPOINT_NOT_ALLOWED'
                }
              }
            );
          }
        }
      }
      return errResult(`${err.code}: ${err.message}`);
    }
    throw err;
  }

  const reservedMicros = ledgerAttempt.reservedMicros;
  const overageAuthorizedMicros = ledgerAttempt.overageAuthorizedMicros;
  const paymentIntentId = `ledger:${runId}`;
  const usedZeroCogsTrial = ledgerAttempt.ledgerRes?.usedZeroCogsTrial ?? false;
  const usedPaidTrial = ledgerAttempt.ledgerRes?.usedPaidTrial ?? false;
  const usedBetaPaid = ledgerAttempt.ledgerRes?.usedBetaPaid ?? false;
  m.stageTimings.authorize_ms = Date.now() - authStart;

  m.stageTimings.consent_start = Date.now(); // epoch marker; replaced by consent_wait_ms on retry
  const nonce = runId;
  let blob: string;
  try {
    const payload: StatePayload = {
      principal,
      upstream: m.upstream,
      serviceId: m.serviceId,
      argsDigest,
      quotedSats: m.quotedSats,
      quotedFeeSats: m.quotedFeeSats,
      quotedUsd: m.chargedUsd,
      paymentIntentId,
      issuedAt: Math.floor(currentNowMs(deps) / 1000),
      ttlSeconds: deps.config.stateTtlSeconds,
      nonce,
      vkId: auth?.vkId ?? null,
      candidateCapabilities: m.candidateCapabilities,
      candidateSupplyTier: m.candidateSupplyTier,
      candidatePrivacyTier: m.candidatePrivacyTier,
      toolSchemaHash: m.toolSchemaHash,
      billingMode: 'ledger',
      reservedMicros,
      overageAuthorizedMicros,
      usedZeroCogsTrial,
      usedPaidTrial,
      usedBetaPaid
    };
    deps.routerDb
      .prepare(
        `INSERT INTO pending_jobs
           (nonce, invoice, token, wrapped_url, http_method, body, candidates_considered,
            route, rail, network, btc_usd, stage_timings,
            vk_id, charged_usd, candidate_capabilities, candidate_supply_tier, candidate_privacy_tier, tool_schema_hash,
            asset, amount, amount_usd, pay_to, expires_at, headers_json, wrapper_params_json,
            cogs_usd, failover_chain_json, billing_mode, reserved_micros, used_zero_cogs_trial, used_paid_trial,
            used_beta_paid, overage_authorized_micros, quoted_fee_sats)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        nonce, m.invoiceRaw, m.credential, m.redeemUrl, m.httpMethod, m.body,
        m.candidatesConsidered, m.route, m.rail, m.network, m.btcUsd,
        JSON.stringify(m.stageTimings),
        auth?.vkId ?? null,
        m.chargedUsd,
        JSON.stringify(m.candidateCapabilities),
        m.candidateSupplyTier,
        m.candidatePrivacyTier ?? null,
        m.toolSchemaHash,
        m.asset,
        m.amount,
        m.amountUsd,
        m.payTo,
        m.expiresAt,
        m.headers ? JSON.stringify(m.headers) : null,
        m.wrapperParams ? JSON.stringify(m.wrapperParams) : null,
        m.cogsUsd,
        m.failoverCandidates && m.failoverCandidates.length > 0 ? JSON.stringify(m.failoverCandidates) : null,
        'ledger',
        reservedMicros,
        usedZeroCogsTrial ? 1 : 0,
        usedPaidTrial ? 1 : 0,
        usedBetaPaid ? 1 : 0,
        overageAuthorizedMicros,
        m.quotedFeeSats
      );
    blob = mintState(deps.config.stateKeyHex, payload);
  } catch (err) {
    try {
      deps.routerDb.prepare('DELETE FROM pending_jobs WHERE nonce = ?').run(nonce);
    } catch {
      // ignore cleanup error
    }
    if (reservedMicros > 0) safeReleaseLedger(deps.billingLedger, runId, currentNowMs(deps));
    await deps.spendCapStore
      .release({ runId, refundReason: null, refundedUsd: 0, nowMs: currentNowMs(deps) })
      .catch(() => {});
    throw err;
  }

  const host = new URL(m.upstream).host;
  const via = m.route === 'l402space' ? 'quoted firm by l402.space' : 'quoted directly by the provider';
  return inputRequired({
    inputRequests: {
      consent: inputRequired.elicit({
        message: `${formatChargedUsd(m.chargedMicros)} — ${host}, ${via}. Approve?`,
        requestedSchema: {
          type: 'object',
          properties: {
            approve: { type: 'boolean' }
          },
          required: ['approve']
        }
      })
    },
    requestState: blob
  });
}

async function handleRetry(
  deps: EffectiveInvokeDeps,
  mcpReq: McpReqSurface,
  args: InvokeArgs,
  principal: string,
  limits: PrincipalLimits,
  argsDigest: string,
  rawState: string,
  auth?: AuthPrincipal
) {
  let payload: StatePayload;
  try {
    payload = verifyState(deps.config.stateKeyHex, deps.routerDb, rawState, {
      principal,
      argsDigest,
      vkId: auth?.vkId ?? null,
      now: Math.floor(currentNowMs(deps) / 1000)
    });
  } catch (err) {
    if (err instanceof StateError) {
      const ks = await deps.spendCapStore.isKilled({ principal, vkId: auth?.vkId ?? null });
      if (ks.killed) {
        return errResult(killSwitchMessage(ks));
      }
      if (isCredentialRevoked(deps.routerDb, auth)) {
        return errResult('TOKEN_REVOKED: credential has been revoked');
      }
      return errResult(`${err.code}: requestState rejected (${err.message}). You were charged $0.`);
    }
    throw err;
  }

  const runId = payload.nonce;
  const abortBeforeExecute = async (reasonText: string) => {
    deps.routerDb.prepare('DELETE FROM pending_jobs WHERE nonce = ?').run(payload.nonce);
    if (payload.reservedMicros === undefined || payload.reservedMicros > 0) {
      safeReleaseLedger(deps.billingLedger, runId, currentNowMs(deps));
    }
    await deps.spendCapStore
      .release({
        runId,
        refundReason: null,
        refundedUsd: 0,
        nowMs: currentNowMs(deps)
      })
      .catch(() => {});
    return errResult(reasonText);
  };

  const retryKs = await deps.spendCapStore.isKilled({ principal, vkId: auth?.vkId ?? null });
  if (retryKs.killed) {
    return abortBeforeExecute(`${killSwitchMessage(retryKs)} — reservation released, you were charged $0.`);
  }
  if (isCredentialRevoked(deps.routerDb, auth)) {
    return abortBeforeExecute('TOKEN_REVOKED: credential has been revoked — reservation released, you were charged $0.');
  }

  const consent = mcpReq.inputResponses?.['consent'] as
    | { action?: string; content?: { approve?: unknown } }
    | undefined;
  const approved = consent?.action === 'accept' && consent.content?.approve === true;
  if (!approved) {
    return abortBeforeExecute('Consent declined — reservation released and you were charged $0.');
  }

  const job = deps.routerDb
    .prepare(
      `SELECT invoice, token, wrapped_url, http_method, body, candidates_considered,
              route, rail, network, btc_usd, stage_timings, created_at,
              vk_id, charged_usd, candidate_capabilities, candidate_supply_tier, candidate_privacy_tier, tool_schema_hash,
              asset, amount, amount_usd, pay_to, expires_at, headers_json, wrapper_params_json,
              cogs_usd, failover_chain_json, billing_mode, reserved_micros, used_zero_cogs_trial, used_paid_trial,
              used_beta_paid, overage_authorized_micros, quoted_fee_sats
       FROM pending_jobs WHERE nonce = ?`
    )
    .get(payload.nonce) as
    | {
        invoice: string; token: string; wrapped_url: string; http_method: string;
        body: string | null; candidates_considered: number; route: string | null;
        rail: string | null; network: string | null; btc_usd: number | null;
        stage_timings: string | null; created_at: string;
        vk_id: string | null; charged_usd: number | null;
        candidate_capabilities: string | null; candidate_supply_tier: string | null;
        candidate_privacy_tier: string | null;
        tool_schema_hash: string | null;
        asset: string | null; amount: string | null; amount_usd: number | null;
        pay_to: string | null; expires_at: number | null;
        headers_json: string | null; wrapper_params_json: string | null;
        cogs_usd: number | null; failover_chain_json: string | null;
        billing_mode: string | null; reserved_micros: number | null;
        used_zero_cogs_trial: number | null; used_paid_trial: number | null;
        used_beta_paid: number | null;
        overage_authorized_micros: number | null;
        quoted_fee_sats: number | null;
      }
    | undefined;
  deps.routerDb.prepare('DELETE FROM pending_jobs WHERE nonce = ?').run(payload.nonce);
  if (!job) {
    return abortBeforeExecute(
      'JOB_LOST: redemption material is gone (router restarted?) — hold voided, you were charged $0. Invoke again.'
    );
  }

  if (isTokenExpired(auth, currentNowMs(deps))) {
    return abortBeforeExecute('TOKEN_EXPIRED: delegated token has expired — hold voided, you were charged $0.');
  }

  const boundCaps = payload.candidateCapabilities ?? parseStoredCapabilities(job.candidate_capabilities);
  const boundTier =
    payload.candidateSupplyTier !== undefined ? payload.candidateSupplyTier : (job.candidate_supply_tier ?? null);
  const boundPrivacyTier =
    payload.candidatePrivacyTier !== undefined
      ? payload.candidatePrivacyTier
      : normalizePrivacyTier(job.candidate_privacy_tier);
  const caveatCheck = checkCandidateCaveats(auth, boundCaps, boundTier, boundPrivacyTier);
  if (!caveatCheck.ok) {
    return abortBeforeExecute(`${caveatCheck.code}: ${caveatCheck.message} — hold voided, you were charged $0.`);
  }

  const extendTtlMs = computeExecTtlMs(deps);
  try {
    await deps.spendCapStore.extendReservation({
      runId,
      principal,
      vkId: auth?.vkId ?? null,
      amountUsd: payload.quotedUsd,
      maxPerRunUsd: limits.maxUsdPerRun ?? null,
      maxDailyUsd: limits.maxUsdDaily ?? null,
      nowMs: currentNowMs(deps),
      ttlMs: extendTtlMs
    });
  } catch (err) {
    if (err instanceof GuardError) {
      return abortBeforeExecute(`${err.code}: ${err.message} — hold voided, you were charged $0.`);
    }
    await abortBeforeExecute('SPEND_CAP_ERROR: failed to extend spend reservation — hold voided, you were charged $0.');
    throw err;
  }

  const overageAuthorizedMicros =
    typeof payload.overageAuthorizedMicros === 'number' &&
    Number.isSafeInteger(payload.overageAuthorizedMicros) &&
    payload.overageAuthorizedMicros >= 0
      ? payload.overageAuthorizedMicros
      : typeof job.overage_authorized_micros === 'number' &&
          Number.isSafeInteger(job.overage_authorized_micros) &&
          job.overage_authorized_micros >= 0
        ? job.overage_authorized_micros
        : 0;
  const reservedMicros =
    typeof payload.reservedMicros === 'number' &&
    Number.isSafeInteger(payload.reservedMicros) &&
    payload.reservedMicros >= 0
      ? payload.reservedMicros
      : typeof job.reserved_micros === 'number' &&
          Number.isSafeInteger(job.reserved_micros) &&
          job.reserved_micros >= 0
        ? job.reserved_micros
        : Math.max(0, usdToMicros(payload.quotedUsd) - overageAuthorizedMicros);
  const totalAuthorizedMicros = reservedMicros + overageAuthorizedMicros;

  if (overageAuthorizedMicros > 0) {
    if (!deps.stripePlans?.getActiveSubscription(principal)) {
      return abortBeforeExecute(
        'ACCOUNT_FROZEN: active non-frozen subscription required for metered overage — reservation released, you were charged $0.'
      );
    }
  }

  if (reservedMicros > 0) {
    try {
      deps.billingLedger.extendReservation({
        refId: runId,
        accountId: principal,
        ttlMs: extendTtlMs,
        nowMs: currentNowMs(deps)
      });
    } catch (err) {
      if (err instanceof LedgerError) {
        return abortBeforeExecute(`${err.code}: ${err.message} — reservation released, you were charged $0.`);
      }
      await abortBeforeExecute('LEDGER_ERROR: failed to extend ledger reservation — reservation released, you were charged $0.');
      throw err;
    }
  }

  const stages: Record<string, number> = job.stage_timings ? JSON.parse(job.stage_timings) : {};
  if (typeof stages.consent_start === 'number') {
    stages.consent_wait_ms = Math.max(0, Date.now() - stages.consent_start);
    delete stages.consent_start;
  }

  const effectiveRoute = job.route ?? 'l402space';
  const toolSchemaHash =
    payload.toolSchemaHash ??
    job.tool_schema_hash ??
    computeToolSchemaHash({
      serviceId: payload.serviceId,
      upstream: payload.upstream,
      httpMethod: job.http_method,
      route: effectiveRoute,
      capabilities: boundCaps ?? [],
      supplyTier: boundTier ?? null
    });

  const effectiveRail = job.rail ?? 'l402';
  const effectiveMaxPriceUsd =
    limits.maxUsdPerRun !== null && limits.maxUsdPerRun !== undefined
      ? Math.min(args.max_price_usd, limits.maxUsdPerRun)
      : args.max_price_usd;

  const failoverCandidates = parseStoredFailoverChain(job.failover_chain_json);
  const usedZeroCogsTrial = payload.usedZeroCogsTrial ?? job.used_zero_cogs_trial === 1;
  const usedPaidTrial = payload.usedPaidTrial ?? job.used_paid_trial === 1;
  const usedBetaPaid = payload.usedBetaPaid ?? job.used_beta_paid === 1;
  const primaryChargedUsd =
    typeof job.charged_usd === 'number' && Number.isFinite(job.charged_usd) && job.charged_usd > 0
      ? job.charged_usd
      : payload.quotedUsd;
  const primaryChargedMicros = Math.min(
    totalAuthorizedMicros > 0 ? totalAuthorizedMicros : usdToMicros(primaryChargedUsd),
    usdToMicros(primaryChargedUsd)
  );
  const quotedFeeSats =
    typeof payload.quotedFeeSats === 'number' &&
    Number.isSafeInteger(payload.quotedFeeSats) &&
    payload.quotedFeeSats >= 0
      ? payload.quotedFeeSats
      : typeof job.quoted_fee_sats === 'number' &&
          Number.isSafeInteger(job.quoted_fee_sats) &&
          job.quoted_fee_sats >= 0
        ? job.quoted_fee_sats
        : 0;

  return executeJob(
    deps,
    {
      runId,
      billingMode: 'ledger',
      serviceId: payload.serviceId,
      upstream: payload.upstream,
      route: effectiveRoute,
      rail: effectiveRail,
      network: job.network ?? 'lightning',
      asset: job.asset ?? 'BTC',
      amount: job.amount ?? String(payload.quotedSats),
      amountSats: effectiveRail === 'x402' || effectiveRail === 'mpp' ? null : payload.quotedSats,
      amountUsd: job.amount_usd ?? null,
      cogsUsd: typeof job.cogs_usd === 'number' && Number.isFinite(job.cogs_usd) ? job.cogs_usd : 0,
      payTo: job.pay_to ?? null,
      expiresAt: typeof job.expires_at === 'number' && Number.isFinite(job.expires_at) ? job.expires_at : null,
      maxUsd: effectiveMaxPriceUsd,
      quotedSats: payload.quotedSats,
      quotedFeeSats,
      chargedMicros: primaryChargedMicros,
      reservedMicros,
      overageAuthorizedMicros,
      chargedUsd: microsToUsd(primaryChargedMicros),
      usedZeroCogsTrial,
      usedPaidTrial,
      usedBetaPaid,
      btcUsd: job.btc_usd ?? 0,
      invoiceRaw: job.invoice,
      credential: job.token,
      redeemUrl: job.wrapped_url,
      httpMethod: job.http_method,
      body: job.body,
      headers: parseStoredHeaders(job.headers_json),
      wrapperParams: parseStoredWrapperParams(job.wrapper_params_json),
      candidatesConsidered: job.candidates_considered,
      paymentIntentId: payload.paymentIntentId,
      stageTimings: stages,
      candidateCapabilities: boundCaps,
      candidateSupplyTier: boundTier,
      candidatePrivacyTier: boundPrivacyTier,
      toolSchemaHash,
      ...(failoverCandidates.length > 0 ? { failoverCandidates } : {}),
      args
    },
    { principal, limits, mandated: false, auth }
  );
}

interface HopExecutionTarget {
  serviceId: string;
  upstream: string;
  route: string;
  rail: string;
  network: string;
  asset: string;
  amount: string;
  amountSats: number | null;
  amountUsd: number | null;
  cogsUsd: number;
  payTo: string | null;
  expiresAt: number | null;
  quotedSats: number;
  quotedFeeSats: number;
  chargedMicros: number;
  chargedUsd: number;
  invoiceRaw: string;
  credential: string;
  redeemUrl: string;
  httpMethod: string;
  body: string | null;
  headers: Record<string, string> | null;
  wrapperParams?: Record<string, unknown> | null;
  toolSchemaHash: string;
}

interface HopRedeemOutcome {
  ok: boolean;
  text?: string;
  failure?: string;
  degradeCandidate: boolean;
  isCallerInputError: boolean;
  selfRoutingBlocked: boolean;
  preBillingResellerError: boolean;
  postRedeemProof: string | null;
  redeemMs: number;
}

async function redeemAndValidateHop(
  deps: EffectiveInvokeDeps,
  hop: HopExecutionTarget,
  settlement: Settlement,
  timeoutMs: number,
  secretEnv: Record<string, string | undefined>,
  excludedHost: string | null,
  principal: string
): Promise<HopRedeemOutcome> {
  const route = deps.routes.find((r) => r.name === hop.route);
  let text: string | undefined;
  let failure: string | undefined;
  let degradeCandidate = true;
  let isCallerInputError = false;
  let selfRoutingBlocked = false;
  let preBillingResellerError = false;
  let postRedeemProof: string | null = null;
  const t = Date.now();

  if (!route) {
    failure = `route "${hop.route}" is not configured`;
    preBillingResellerError = hop.rail === 'reseller';
  } else if (timeoutMs <= 0) {
    failure = 'upstream_timeout';
    preBillingResellerError = hop.rail === 'reseller';
  } else {
    try {
      const upstreamRes = await route.redeem(
        {
          redeem_url: hop.redeemUrl,
          http_method: hop.httpMethod,
          body: hop.body,
          credential: hop.credential,
          headers: hop.headers,
          wrapper_params: hop.wrapperParams ?? null,
          principal
        },
        { proof: settlement.proof },
        { timeoutMs, fetchImpl: deps.fetchImpl, excludedHost }
      );
      if (hop.rail === 'x402') {
        const txHash = extractX402SettlementTxHash(upstreamRes.headers);
        if (txHash) {
          postRedeemProof = deriveUpstreamPaymentProof({ proof: txHash, proofKind: 'txhash' });
        }
      } else if (hop.rail === 'mpp') {
        const txHash = extractMppReceiptTxHash(upstreamRes.headers);
        if (txHash) {
          postRedeemProof = deriveUpstreamPaymentProof({ proof: txHash, proofKind: 'txhash' });
        }
      }
      if (!upstreamRes.ok) {
        failure = `upstream returned ${upstreamRes.status}`;
        if (hop.rail === 'reseller' && upstreamRes.status >= 400 && upstreamRes.status < 500) {
          preBillingResellerError = true;
        }
        if (
          upstreamRes.status >= 400 &&
          upstreamRes.status < 500 &&
          upstreamRes.status !== 402 &&
          upstreamRes.status !== 429
        ) {
          isCallerInputError = true;
          degradeCandidate = false;
        } else if (upstreamRes.status === 429) {
          degradeCandidate = false;
        }
      } else {
        const validated = await readAndValidateResponse(upstreamRes, {
          skipSoftErrorCheck: hop.route === 'saas-reseller'
        });
        if (!validated.ok) {
          failure = validated.code;
          isCallerInputError = validated.isClientInputError;
          degradeCandidate = !validated.isClientInputError;
        } else {
          text = validated.text;
        }
      }
    } catch (err) {
      if (err instanceof RequestBuildError && err.code === 'SELF_ROUTING_BLOCKED') {
        selfRoutingBlocked = true;
        isCallerInputError = true;
        degradeCandidate = false;
        preBillingResellerError = hop.rail === 'reseller';
        failure = sanitizePrivacyErrorText(err.message, secretEnv);
      } else {
        if (hop.rail === 'reseller') {
          if (err instanceof RequestBuildError && err.code === 'VALIDATION_ERROR') {
            preBillingResellerError = true;
          } else if (err instanceof VendorError) {
            if (
              err.code === 'VALIDATION_ERROR' ||
              err.code === 'UNKNOWN_WRAPPER' ||
              err.code === 'SSRF_BLOCKED' ||
              err.code === 'RATE_LIMITED' ||
              (err.code === 'UPSTREAM_HTTP_ERROR' &&
                typeof err.status === 'number' &&
                err.status >= 400 &&
                err.status < 500)
            ) {
              preBillingResellerError = true;
            }
          }
        }
        isCallerInputError = isCallerInputRedeemError(err);
        degradeCandidate = !isCallerInputError && shouldDegradeOnRedeemError(err);
        const rawMsg = err instanceof VendorError ? err.message : `upstream unreachable: ${(err as Error).message}`;
        failure = sanitizePrivacyErrorText(rawMsg, secretEnv);
      }
    }
  }

  return {
    ok: !failure && text !== undefined,
    text,
    failure: failure ? sanitizePrivacyErrorText(failure, secretEnv) : undefined,
    degradeCandidate,
    isCallerInputError,
    selfRoutingBlocked,
    preBillingResellerError,
    postRedeemProof,
    redeemMs: Date.now() - t
  };
}

// Settlement → redemption → optional bounded failover → capture, with two-phase
// ledger writes and the guarantee: any unrecovered failure past authorization
// voids the hold once, releases 100% of the reservation once, and charges $0.
async function executeJob(
  deps: EffectiveInvokeDeps,
  m: JobMaterial,
  opts: {
    principal: string;
    limits: PrincipalLimits;
    mandated: boolean;
    auth?: AuthPrincipal;
    resolveCandidateRequest?: CandidateRequestResolver;
    attribution?: AttributionInfo;
    maxFailoverHops?: number;
    includeReceiptData?: boolean;
  }
) {
  const secretEnv = secretEnvFromConfig(deps.config);
  const betaPolicy = loadAccountBetaPolicy(deps.routerDb, opts.principal);
  const totalAuthorizedMicros = m.reservedMicros + m.overageAuthorizedMicros;
  const reservedCeilingUsd = totalAuthorizedMicros > 0 ? microsToUsd(totalAuthorizedMicros) : m.chargedUsd;
  const effectiveMaxPriceUsd = m.maxUsd;
  const effectiveMaxPriceMicros = usdToMicros(effectiveMaxPriceUsd);
  const maxFailoverLossMicros = usdToMicros(deps.config.maxFailoverLossUsd ?? 1.0, { allowZero: true });
  const perHopTimeoutMs = deps.redeemTimeoutMs ?? DEFAULT_REDEEM_TIMEOUT_MS;
  const failoverBudgetMs = deps.failoverBudgetMs ?? perHopTimeoutMs;
  const runStartMs = currentNowMs(deps);
  const deadlineMs = runStartMs + failoverBudgetMs;
  const overallStartedWall = Date.now();
  let effectiveBtcUsd = typeof m.btcUsd === 'number' && Number.isFinite(m.btcUsd) && m.btcUsd > 0 ? m.btcUsd : 0;

  const ensureBtcUsdForL402 = async (): Promise<number | null> => {
    if (effectiveBtcUsd > 0 && Number.isFinite(effectiveBtcUsd)) {
      return effectiveBtcUsd;
    }
    try {
      const fetched = await deps.btcUsd();
      if (typeof fetched === 'number' && Number.isFinite(fetched) && fetched > 0) {
        effectiveBtcUsd = fetched;
        return effectiveBtcUsd;
      }
    } catch {
      // fail closed
    }
    return null;
  };

  let billingFinalized = false;
  let reservationFinalized = false;
  const initialCandidateIdSet = new Set<string>(
    m.initialCandidateIds && m.initialCandidateIds.length > 0 ? m.initialCandidateIds : [m.serviceId]
  );
  const extraConsideredIds = new Set<string>();

  const abortBeforeSettlement = async (reasonText: string) => {
    const safeReason = sanitizePrivacyErrorText(reasonText, secretEnv);
    if (!billingFinalized) {
      if (m.reservedMicros > 0) safeReleaseLedger(deps.billingLedger, m.runId, currentNowMs(deps));
      billingFinalized = true;
    }
    if (!reservationFinalized) {
      await deps.spendCapStore
        .release({ runId: m.runId, refundReason: null, refundedUsd: 0, nowMs: currentNowMs(deps) })
        .catch(() => {});
      reservationFinalized = true;
    }
    return errResult(safeReason);
  };

  try {
    if (isTokenExpired(opts.auth, currentNowMs(deps))) {
      return await abortBeforeSettlement('TOKEN_EXPIRED: delegated token has expired — hold voided, you were charged $0.');
    }
    if (isCredentialRevoked(deps.routerDb, opts.auth)) {
      return await abortBeforeSettlement('TOKEN_REVOKED: credential has been revoked — hold voided, you were charged $0.');
    }
    const prePayKs = await deps.spendCapStore.isKilled({
      principal: opts.principal,
      vkId: opts.auth?.vkId ?? null
    });
    if (prePayKs.killed) {
      return await abortBeforeSettlement(`${killSwitchMessage(prePayKs)} — hold voided, you were charged $0.`);
    }

    try {
      deps.guards.checkJob(m.quotedSats + m.quotedFeeSats, opts.limits);
    } catch (err) {
      if (err instanceof GuardError) {
        return await abortBeforeSettlement(`${err.code}: ${err.message} — hold voided, you were charged $0.`);
      }
      throw err;
    }

    const primaryPr: PaymentRequest = {
      rail: m.rail as PaymentRequest['rail'],
      network: m.network,
      asset: m.asset || 'BTC',
      amount: m.amount || String(m.quotedSats),
      amountSats: m.amountSats,
      amountUsd: m.amountUsd ?? null,
      payTo: m.payTo,
      credential: m.credential,
      raw: m.invoiceRaw,
      expiresAt: m.expiresAt
    };
    const primaryAdapter = deps.registry.select(primaryPr);
    if (!primaryAdapter) {
      return await abortBeforeSettlement(
        'NO_ADAPTER: no settlement adapter can pay this job — hold voided, you were charged $0.'
      );
    }

    if (isTokenExpired(opts.auth, currentNowMs(deps))) {
      return await abortBeforeSettlement('TOKEN_EXPIRED: delegated token has expired — hold voided, you were charged $0.');
    }
    if (isCredentialRevoked(deps.routerDb, opts.auth)) {
      return await abortBeforeSettlement('TOKEN_REVOKED: credential has been revoked — hold voided, you were charged $0.');
    }
    const immediateKs = await deps.spendCapStore.isKilled({
      principal: opts.principal,
      vkId: opts.auth?.vkId ?? null
    });
    if (immediateKs.killed) {
      return await abortBeforeSettlement(`${killSwitchMessage(immediateKs)} — hold voided, you were charged $0.`);
    }

    const finalizeWin = async (win: {
      hop: HopExecutionTarget;
      settlement: Settlement;
      text: string;
      ledgerId: number | null;
      credentialId: number | null;
      priorL402CredentialIds: number[];
      postRedeemProof: string | null;
      hopStartedWall: number;
    }) => {
      const capStart = Date.now();
      {
        const nowCommitMs = currentNowMs(deps);
        const actualCovered = Math.min(m.reservedMicros, win.hop.chargedMicros);
        const actualOverage = Math.max(0, win.hop.chargedMicros - actualCovered);
        if (m.reservedMicros > 0) {
          deps.billingLedger.commitReservation({
            refId: m.runId,
            actualMicros: actualCovered,
            nowMs: nowCommitMs
          });
          billingFinalized = true;
        }
        if (actualOverage > 0 && deps.stripePlans) {
          const resolveCustomerId = (): string => {
            const activeSub = deps.stripePlans!.getActiveSubscription(opts.principal);
            const acctCustRow = deps.routerDb
              .prepare('SELECT stripe_customer_id FROM accounts WHERE account_id = ?')
              .get(opts.principal) as { stripe_customer_id: string | null } | undefined;
            return activeSub?.stripe_customer_id ?? acctCustRow?.stripe_customer_id ?? '';
          };
          if (m.reservedMicros > 0) {
            try {
              const stripeCustomerId = resolveCustomerId();
              if (stripeCustomerId) {
                deps.stripePlans.recordOveragePending({
                  runId: m.runId,
                  accountId: opts.principal,
                  stripeCustomerId,
                  amountMicros: actualOverage,
                  nowMs: nowCommitMs
                });
                try {
                  await deps.stripePlans.reportOverageEvent(m.runId, currentNowMs(deps));
                } catch (repErr) {
                  console.warn(
                    `[invoke] reportOverageEvent(${m.runId}) failed after commit: ${sanitizePrivacyErrorText((repErr as Error)?.message ?? String(repErr), secretEnv)}`
                  );
                }
              }
            } catch (ovgErr) {
              console.warn(
                `[invoke] recordOveragePending(${m.runId}) failed after commit: ${sanitizePrivacyErrorText((ovgErr as Error)?.message ?? String(ovgErr), secretEnv)}`
              );
            }
          } else {
            const stripeCustomerId = resolveCustomerId();
            if (stripeCustomerId) {
              deps.stripePlans.recordOveragePending({
                runId: m.runId,
                accountId: opts.principal,
                stripeCustomerId,
                amountMicros: actualOverage,
                nowMs: nowCommitMs
              });
              billingFinalized = true;
              try {
                await deps.stripePlans.reportOverageEvent(m.runId, currentNowMs(deps));
              } catch (repErr) {
                console.warn(
                  `[invoke] reportOverageEvent(${m.runId}) failed after overage record: ${sanitizePrivacyErrorText((repErr as Error)?.message ?? String(repErr), secretEnv)}`
                );
              }
            } else {
              billingFinalized = true;
            }
          }
        } else if (!billingFinalized) {
          billingFinalized = true;
        }
      }
      m.stageTimings.capture_ms = Date.now() - capStart;

      try {
        await deps.spendCapStore.commit({
          runId: m.runId,
          actualUsd: win.hop.chargedUsd,
          nowMs: currentNowMs(deps)
        });
        reservationFinalized = true;
      } catch (err) {
        console.warn(
          `[invoke] spendCapStore.commit(${m.runId}) failed after charge: ${sanitizePrivacyErrorText((err as Error)?.message ?? String(err), secretEnv)}`
        );
      }

      m.stageTimings.total_ms = Object.entries(m.stageTimings)
        .filter(([k]) => k !== 'consent_wait_ms' && k !== 'total_ms')
        .reduce((sum, [, v]) => sum + v, 0);

      let receiptSummary: AppendedReceiptSummary | null = null;
      if (win.ledgerId !== null) {
        try {
          receiptSummary = deps.ledger.recordDelivery(win.ledgerId, {
            delivered: true,
            chargedUsd: win.hop.chargedUsd,
            latencyMs: Date.now() - win.hopStartedWall,
            stageTimings: m.stageTimings,
            upstreamPaymentProof: win.postRedeemProof
          });
        } catch (err) {
          console.warn(
            `[invoke] ledger.recordDelivery(${win.ledgerId}) failed after charge: ${sanitizePrivacyErrorText((err as Error)?.message ?? String(err), secretEnv)}`
          );
        }
      }
      if (win.credentialId !== null) {
        try {
          deps.credentials.markRedeemed(win.credentialId);
        } catch (err) {
          console.warn(
            `[invoke] credentials.markRedeemed(${win.credentialId}) failed after charge: ${sanitizePrivacyErrorText((err as Error)?.message ?? String(err), secretEnv)}`
          );
        }
      }
      for (const prevCredId of win.priorL402CredentialIds) {
        try {
          deps.credentials.markSuperseded(prevCredId);
        } catch (err) {
          console.warn(
            `[invoke] credentials.markSuperseded(${prevCredId}) failed after charge: ${sanitizePrivacyErrorText((err as Error)?.message ?? String(err), secretEnv)}`
          );
        }
      }
      try {
        clearDegradedCandidate(deps.routerDb, win.hop.serviceId, win.hop.route);
      } catch (err) {
        console.warn(
          `[invoke] clearDegradedCandidate(${win.hop.serviceId}) failed after charge: ${sanitizePrivacyErrorText((err as Error)?.message ?? String(err), secretEnv)}`
        );
      }

      const totalLatencyMs = Date.now() - overallStartedWall;
      const l402FeeSats =
        win.hop.rail === 'l402' &&
        typeof win.settlement.feeSats === 'number' &&
        Number.isSafeInteger(win.settlement.feeSats) &&
        win.settlement.feeSats >= 0
          ? win.settlement.feeSats
          : undefined;
      const receiptMeta = {
        upstream: win.hop.upstream,
        rail: win.hop.rail,
        route: win.hop.route,
        paid_sats: win.settlement.paidSats,
        ...(l402FeeSats !== undefined ? { fee_sats: l402FeeSats } : {}),
        charged_usd: win.hop.chargedUsd,
        payment_intent: m.paymentIntentId,
        latency_ms: totalLatencyMs,
        candidates_considered: m.candidatesConsidered + extraConsideredIds.size,
        mandated: opts.mandated,
        stage_timings: m.stageTimings,
        ...(receiptSummary ? { receipt: receiptSummary } : {}),
        service_id: win.hop.serviceId
      };
      const receipt = {
        ...receiptMeta,
        ...(opts.includeReceiptData !== false ? { data: parseResponseData(win.text) } : {})
      };
      const receiptLine =
        `Receipt: charged ${formatChargedUsd(win.hop.chargedMicros)} for ${win.settlement.paidSats} sats to ` +
        `${new URL(win.hop.upstream).host} via ${win.hop.route}` +
        `${opts.mandated ? ' under your standing budget' : ''} — delivered in ${(receipt.latency_ms / 1000).toFixed(1)}s.`;
      return {
        content: [
          { type: 'text' as const, text: win.text },
          { type: 'text' as const, text: receiptLine }
        ],
        structuredContent: receipt,
        _meta: {
          'io.402index/receipt': receiptMeta,
          'io.402index/serviceId': win.hop.serviceId,
          'io.402index/chargedMicros': win.hop.chargedMicros
        }
      };
    };

    const executeSingleSettledHop = async (
      hop: HopExecutionTarget,
      pr: PaymentRequest,
      adapter: NonNullable<ReturnType<AdapterRegistry['select']>>,
      payMaxUsd: number
    ): Promise<
      | { settled: false; error: string }
      | {
          settled: true;
          ok: true;
          settlement: Settlement;
          text: string;
          ledgerId: number | null;
          credentialId: number | null;
          postRedeemProof: string | null;
          hopStartedWall: number;
        }
      | {
          settled: true;
          ok: false;
          uncertain?: boolean;
          lostCogsUsd: number;
          countsTowardRefundAbuse: boolean;
          failure: string;
          degradeCandidate: boolean;
          isCallerInputError: boolean;
          selfRoutingBlocked: boolean;
          failedReceiptSummary: AppendedReceiptSummary | null;
          credentialId: number | null;
        }
    > => {
      const hopStartedWall = Date.now();

      if (m.reservedMicros > 0) {
        try {
          deps.billingLedger.extendReservation({
            refId: m.runId,
            accountId: opts.principal,
            ttlMs: MAX_PAY_TIMEOUT_MS + perHopTimeoutMs + 60_000,
            nowMs: currentNowMs(deps)
          });
        } catch (err) {
          const rawDetail = err instanceof LedgerError ? `${err.code}: ${err.message}` : (err as Error).message;
          return { settled: false, error: sanitizePrivacyErrorText(rawDetail, secretEnv) };
        }
      }

      let settlement: Settlement;
      const settleStart = Date.now();
      let payMaxSats = Math.min(deps.config.maxSatsPerJob, opts.limits.maxSatsPerJob);
      if (pr.rail === 'l402' && typeof adapter.quoteFeeSats === 'function') {
        payMaxSats = Math.min(payMaxSats, hop.quotedSats + hop.quotedFeeSats);
      }
      try {
        settlement = await adapter.pay(pr, {
          maxSats: payMaxSats,
          maxUsd: payMaxUsd,
          nowMs: currentNowMs(deps)
        });
      } catch (err) {
        const rawDetail = err instanceof SettlementError ? `${err.code}: ${err.message}` : (err as Error).message;
        const safeDetail = sanitizePrivacyErrorText(rawDetail, secretEnv);
        if (
          err instanceof SettlementError &&
          (err.code === 'SETTLEMENT_UNCERTAIN' || err.code === 'PREIMAGE_UNAVAILABLE')
        ) {
          m.stageTimings.settle_ms = (m.stageTimings.settle_ms ?? 0) + (Date.now() - settleStart);
          const uncertainFeeSats = hop.rail === 'l402' ? hop.quotedFeeSats : 0;
          const uncertainCogsUsd = computeHopCogsUsd({
            rail: hop.rail,
            cogsUsd: hop.cogsUsd,
            amountUsd: hop.amountUsd,
            settledSats: hop.amountSats ?? 0,
            feeSats: uncertainFeeSats,
            btcUsd: effectiveBtcUsd
          });
          let uncertainLedgerId: number | null = null;
          if (adapter.movesRealFunds || pr.rail === 'reseller') {
            const isGreenPrivacy = opts.auth?.privacyTier === 'green';
            const attr = isGreenPrivacy ? undefined : (opts.attribution ?? attributionContext.getStore());
            uncertainLedgerId = deps.ledger.recordSettlement({
              principal: opts.principal,
              vkId: opts.limits.vkId ?? null,
              serviceId: hop.serviceId,
              upstream: stripUrlQueryAndFragment(hop.upstream),
              rail: hop.rail,
              network: hop.network,
              route: hop.route,
              adapter: adapter.name,
              quotedSats: hop.quotedSats,
              settledSats: hop.amountSats ?? 0,
              feeSats: uncertainFeeSats,
              chargedUsd: hop.chargedUsd,
              cogsUsd: uncertainCogsUsd,
              btcUsd: effectiveBtcUsd,
              paymentIntent: m.paymentIntentId,
              jobNonce: null,
              upstreamPaymentProof: null,
              toolSchemaHash: hop.toolSchemaHash,
              appReferer: isGreenPrivacy ? null : (attr?.appReferer ?? null),
              appTitle: isGreenPrivacy ? null : (attr?.appTitle ?? null)
            });
          }
          if ((m.usedPaidTrial || m.usedBetaPaid) && uncertainCogsUsd > 0) {
            const uncertainCogsMicros = usdToMicros(uncertainCogsUsd, { allowZero: true });
            if (uncertainCogsMicros > 0) {
              deps.billingLedger.recordPaidTrialCogsLoss({
                refId: m.runId,
                accountId: opts.principal,
                cogsMicros: uncertainCogsMicros,
                nowMs: currentNowMs(deps)
              });
            }
          }
          recordDegradedCandidate(deps.routerDb, {
            serviceId: hop.serviceId,
            route: hop.route,
            reason: safeDetail,
            nowMs: currentNowMs(deps)
          });
          let failedReceiptSummary: AppendedReceiptSummary | null = null;
          if (uncertainLedgerId !== null) {
            failedReceiptSummary = deps.ledger.recordDelivery(uncertainLedgerId, {
              delivered: false,
              latencyMs: Date.now() - hopStartedWall,
              failureReason: safeDetail,
              stageTimings: m.stageTimings,
              upstreamPaymentProof: null
            });
          }
          return {
            settled: true,
            ok: false,
            uncertain: true,
            lostCogsUsd: uncertainCogsUsd,
            countsTowardRefundAbuse: hop.rail !== 'reseller' || uncertainCogsUsd > 0,
            failure: safeDetail,
            degradeCandidate: true,
            isCallerInputError: false,
            selfRoutingBlocked: false,
            failedReceiptSummary,
            credentialId: null
          };
        }
        return { settled: false, error: safeDetail };
      }
      m.stageTimings.settle_ms = (m.stageTimings.settle_ms ?? 0) + (Date.now() - settleStart);

      const initialPaymentProof =
        hop.rail === 'x402' || hop.rail === 'mpp'
          ? settlement.txHash
            ? deriveUpstreamPaymentProof({ proof: settlement.txHash, proofKind: 'txhash' })
            : null
          : deriveUpstreamPaymentProof(settlement);

      const hopCogsUsd = computeHopCogsUsd({
        rail: hop.rail,
        cogsUsd: hop.cogsUsd,
        amountUsd: hop.amountUsd,
        settledSats: settlement.paidSats,
        feeSats: settlement.feeSats,
        btcUsd: effectiveBtcUsd
      });

      let ledgerId: number | null = null;
      const isGreenPrivacy = opts.auth?.privacyTier === 'green';
      if (adapter.movesRealFunds || pr.rail === 'reseller') {
        const attr = isGreenPrivacy ? undefined : (opts.attribution ?? attributionContext.getStore());
        ledgerId = deps.ledger.recordSettlement({
          principal: opts.principal,
          vkId: opts.limits.vkId ?? null,
          serviceId: hop.serviceId,
          upstream: stripUrlQueryAndFragment(hop.upstream),
          rail: hop.rail,
          network: hop.network,
          route: hop.route,
          adapter: adapter.name,
          quotedSats: hop.quotedSats,
          settledSats: settlement.paidSats,
          feeSats: settlement.feeSats,
          chargedUsd: hop.chargedUsd,
          cogsUsd: hopCogsUsd,
          btcUsd: effectiveBtcUsd,
          paymentIntent: m.paymentIntentId,
          jobNonce: null,
          upstreamPaymentProof: initialPaymentProof,
          toolSchemaHash: hop.toolSchemaHash,
          appReferer: isGreenPrivacy ? null : (attr?.appReferer ?? null),
          appTitle: isGreenPrivacy ? null : (attr?.appTitle ?? null)
        });
      }

      let credentialId: number | null = null;
      if (hop.rail === 'l402' && !isGreenPrivacy) {
        credentialId = deps.credentials.record({
          ledgerId,
          serviceId: hop.serviceId,
          upstream: hop.upstream,
          route: hop.route,
          redeemUrl: hop.redeemUrl,
          httpMethod: hop.httpMethod,
          body: hop.body,
          headers: hop.headers,
          credential: hop.credential,
          proof: settlement.proof,
          settledSats: settlement.paidSats + settlement.feeSats
        });
      }

      if (m.reservedMicros > 0) {
        try {
          deps.billingLedger.extendReservation({
            refId: m.runId,
            accountId: opts.principal,
            ttlMs: perHopTimeoutMs + 60_000,
            nowMs: currentNowMs(deps)
          });
        } catch (err) {
          console.warn(
            `[invoke] post-pay billingLedger.extendReservation(${m.runId}) failed: ${sanitizePrivacyErrorText((err as Error)?.message ?? String(err), secretEnv)}`
          );
        }
      }

      const remainingMs = deadlineMs - currentNowMs(deps);
      const hopTimeoutMs = remainingMs > 0 ? Math.min(remainingMs, perHopTimeoutMs) : 0;
      const redeemOut = await redeemAndValidateHop(
        deps,
        hop,
        settlement,
        hopTimeoutMs,
        secretEnv,
        betaPolicy.excludedHost,
        opts.principal
      );
      m.stageTimings.redeem_ms = (m.stageTimings.redeem_ms ?? 0) + redeemOut.redeemMs;

      if (redeemOut.ok && redeemOut.text !== undefined) {
        return {
          settled: true,
          ok: true,
          settlement,
          text: redeemOut.text,
          ledgerId,
          credentialId,
          postRedeemProof: redeemOut.postRedeemProof,
          hopStartedWall
        };
      }

      const safeFailure = redeemOut.failure ?? 'unknown';
      const realizedLostCogsUsd =
        hop.rail === 'reseller'
          ? hopCogsUsd <= 0 || redeemOut.preBillingResellerError
            ? 0
            : hopCogsUsd
          : hopCogsUsd;
      const countsTowardRefundAbuse = hop.rail !== 'reseller' || realizedLostCogsUsd > 0;
      if ((m.usedPaidTrial || m.usedBetaPaid) && realizedLostCogsUsd > 0) {
        const hopCogsMicros = usdToMicros(realizedLostCogsUsd, { allowZero: true });
        if (hopCogsMicros > 0) {
          deps.billingLedger.recordPaidTrialCogsLoss({
            refId: m.runId,
            accountId: opts.principal,
            cogsMicros: hopCogsMicros,
            nowMs: currentNowMs(deps)
          });
        }
      }
      if (redeemOut.degradeCandidate) {
        recordDegradedCandidate(deps.routerDb, {
          serviceId: hop.serviceId,
          route: hop.route,
          reason: safeFailure,
          nowMs: currentNowMs(deps)
        });
      }
      let failedReceiptSummary: AppendedReceiptSummary | null = null;
      if (ledgerId !== null) {
        failedReceiptSummary = deps.ledger.recordDelivery(ledgerId, {
          delivered: false,
          latencyMs: Date.now() - hopStartedWall,
          failureReason: safeFailure,
          stageTimings: m.stageTimings,
          upstreamPaymentProof: redeemOut.postRedeemProof
        });
      }
      if (credentialId !== null) {
        deps.credentials.recordAttempt(credentialId, safeFailure);
      }

      return {
        settled: true,
        ok: false,
        lostCogsUsd: realizedLostCogsUsd,
        countsTowardRefundAbuse,
        failure: safeFailure,
        degradeCandidate: redeemOut.degradeCandidate,
        isCallerInputError: redeemOut.isCallerInputError,
        selfRoutingBlocked: redeemOut.selfRoutingBlocked,
        failedReceiptSummary,
        credentialId
      };
    };

    // Pre-settlement account-level excluded_host check on primary upstream & redeemUrl
    if (
      betaPolicy.excludedHost &&
      (isUrlExcluded(m.upstream, betaPolicy.excludedHost) || isUrlExcluded(m.redeemUrl, betaPolicy.excludedHost))
    ) {
      return await abortBeforeSettlement(
        `SELF_ROUTING_BLOCKED: target host matches excluded_host "${betaPolicy.excludedHost}" — hold voided, you were charged $0.`
      );
    }

    if (primaryPr.rail === 'l402') {
      const resolvedBtc = await ensureBtcUsdForL402();
      if (resolvedBtc === null) {
        return await abortBeforeSettlement(
          'BTC_PRICE_UNAVAILABLE: failed to resolve BTC/USD rate for L402 settlement — hold voided, you were charged $0.'
        );
      }
    }

    // Hop 0: Primary candidate
    const primaryHop: HopExecutionTarget = {
      serviceId: m.serviceId,
      upstream: m.upstream,
      route: m.route,
      rail: m.rail,
      network: m.network,
      asset: m.asset,
      amount: m.amount,
      amountSats: m.amountSats,
      amountUsd: m.amountUsd,
      cogsUsd: m.cogsUsd,
      payTo: m.payTo,
      expiresAt: m.expiresAt,
      quotedSats: m.quotedSats,
      quotedFeeSats: m.quotedFeeSats,
      chargedMicros: m.chargedMicros,
      chargedUsd: m.chargedUsd,
      invoiceRaw: m.invoiceRaw,
      credential: m.credential,
      redeemUrl: m.redeemUrl,
      httpMethod: m.httpMethod,
      body: m.body,
      headers: m.headers,
      wrapperParams: m.wrapperParams,
      toolSchemaHash: m.toolSchemaHash
    };

    let maxAttemptedChargedUsd = 0;
    let absorbedLossMicros = 0;
    let hadRealCogsOrIrreversibleSettlement = false;

    const primaryRes = await executeSingleSettledHop(primaryHop, primaryPr, primaryAdapter, effectiveMaxPriceUsd);
    if (!primaryRes.settled) {
      return await abortBeforeSettlement(`SETTLEMENT_FAILED (${primaryRes.error}) — hold voided, you were charged $0.`);
    }
    maxAttemptedChargedUsd = Math.max(maxAttemptedChargedUsd, primaryHop.chargedUsd);
    if (primaryRes.ok) {
      return await finalizeWin({
        hop: primaryHop,
        settlement: primaryRes.settlement,
        text: primaryRes.text,
        ledgerId: primaryRes.ledgerId,
        credentialId: primaryRes.credentialId,
        priorL402CredentialIds: [],
        postRedeemProof: primaryRes.postRedeemProof,
        hopStartedWall: primaryRes.hopStartedWall
      });
    }

    absorbedLossMicros += usdToMicros(primaryRes.lostCogsUsd, { allowZero: true });
    hadRealCogsOrIrreversibleSettlement =
      hadRealCogsOrIrreversibleSettlement || primaryRes.countsTowardRefundAbuse;

    // Primary paid hop failed: record absorbed loss and attempt bounded LadybugDB failover
    const visitedServiceIds = new Set<string>([m.serviceId]);
    const priorL402CredentialIds: number[] = [];
    if (primaryRes.credentialId !== null) priorL402CredentialIds.push(primaryRes.credentialId);

    let lastFailure = primaryRes.failure;
    let lastFailedReceiptSummary = primaryRes.failedReceiptSummary;
    let lastDegradeCandidate = primaryRes.degradeCandidate;
    let lastSelfRoutingBlocked = primaryRes.selfRoutingBlocked;
    let hadSelfRoutingBlockedFailover = false;
    let lastCredentialId = primaryRes.credentialId;
    let lastAttemptedServiceId = m.serviceId;
    let lastAttemptedRail = m.rail;

    const failoverChain = m.failoverCandidates ?? [];
    const zeroPii = isZeroPiiAccount(deps.routerDb, opts.principal);
    const maxFailoverHops =
      typeof opts.maxFailoverHops === 'number' && Number.isInteger(opts.maxFailoverHops)
        ? Math.max(0, Math.min(3, opts.maxFailoverHops))
        : MAX_FAILOVER_HOPS;
    let fallbackAttempts = 0;
    const isStructuredParamsMode = m.args.input === undefined;

    if (!primaryRes.isCallerInputError && failoverChain.length > 0) {
      for (const fb of failoverChain) {
        if (fallbackAttempts >= maxFailoverHops) break;
        if (absorbedLossMicros > 0 && absorbedLossMicros >= maxFailoverLossMicros) break;
        const remainingBeforeFb = deadlineMs - currentNowMs(deps);
        if (remainingBeforeFb <= 0) break;
        if (visitedServiceIds.has(fb.id)) continue;

        if (isTokenExpired(opts.auth, currentNowMs(deps))) {
          lastFailure = 'TOKEN_EXPIRED';
          break;
        }
        if (isCredentialRevoked(deps.routerDb, opts.auth)) {
          lastFailure = 'TOKEN_REVOKED';
          break;
        }
        const fbKs = await deps.spendCapStore.isKilled({
          principal: opts.principal,
          vkId: opts.auth?.vkId ?? null
        });
        if (fbKs.killed) {
          lastFailure = killSwitchMessage(fbKs);
          break;
        }

        if (betaPolicy.excludedHost && isUrlExcluded(fb.url, betaPolicy.excludedHost)) {
          hadSelfRoutingBlockedFailover = true;
          lastFailure = `failover host matches excluded_host "${betaPolicy.excludedHost}"`;
          continue;
        }
        const fbCaveat = checkCandidateCaveats(opts.auth, fb.capabilities, fb.supplyTier, fb.privacyTier);
        if (!fbCaveat.ok) continue;
        if (!isPrivacyTierAllowed(zeroPii, fb.privacyTier)) continue;

        if (m.usedZeroCogsTrial && fb.resaleTier?.toLowerCase() !== 'zero_cogs_public') {
          continue;
        }
        if (m.usedPaidTrial) {
          const fbStaticAllowed = isPaidTrialCandidateAllowed({
            url: fb.url,
            capabilities: fb.capabilities,
            supplyTier: fb.supplyTier ?? null,
            resaleTier: fb.resaleTier ?? null
          });
          if (!fbStaticAllowed.allowed) continue;
        }

        const activeDegraded = new Set(loadActiveDegradedRoutes(deps.routerDb, fb.id, currentNowMs(deps)));
        if (activeDegraded.has('*')) continue;

        const fbCandidate: Candidate = {
          id: fb.id,
          name: fb.name,
          url: fb.url,
          priceSats: 0,
          latencyMs: null,
          httpMethod: fb.httpMethod || 'GET',
          score: 0,
          fallback: true,
          degradedRoutes: [...activeDegraded],
          belowCatalogFloor: false,
          protocol: fb.protocol,
          rails: fb.rails,
          capabilities: fb.capabilities,
          supplyTier: fb.supplyTier ?? null,
          resaleTier: fb.resaleTier ?? null,
          privacyTier: fb.privacyTier ?? null,
          wrapperSlug: fb.wrapperSlug ?? null,
          inputSchema: fb.inputSchema ?? null
        };

        const settleableFailoverRoutes = filterSettleableRoutes(deps.routes, deps.registry);
        const supportingRoutes = orderRoutesForCandidate(
          settleableFailoverRoutes.filter(
            (r) => r.supports(fbCandidate) && !activeDegraded.has(r.name)
          ),
          fbCandidate
        );
        if (supportingRoutes.length === 0) continue;

        if (!initialCandidateIdSet.has(fb.id)) {
          extraConsideredIds.add(fb.id);
        }

        let quotedHop: {
          hop: HopExecutionTarget;
          pr: PaymentRequest;
          adapter: NonNullable<ReturnType<AdapterRegistry['select']>>;
        } | null = null;
        const fbQuoteStart = Date.now();
        try {
          const fbIsReseller = isResellerCandidate(fbCandidate);
          let fbUpstream: UpstreamRequest;
          if (opts.resolveCandidateRequest) {
            const resolvedFb = await opts.resolveCandidateRequest(fbCandidate);
            if (!resolvedFb) continue;
            fbUpstream = resolvedFb;
          } else if (fbIsReseller) {
            fbUpstream = {
              url: fbCandidate.url,
              method: (fbCandidate.httpMethod || 'GET').toUpperCase(),
              ...(m.args.input !== undefined ? { rawInput: m.args.input } : {}),
              ...(m.args.params !== undefined
                ? { params: m.args.params }
                : m.args.input === undefined
                  ? { params: {} }
                  : {})
            };
          } else {
            try {
              fbUpstream = await buildUpstreamRequest(
                fbCandidate,
                m.args.input !== undefined ? { input: m.args.input } : { params: m.args.params ?? {} },
                { resolveDns: deps.resolveDns }
              );
            } catch (err) {
              if (err instanceof RequestBuildError) continue;
              throw err;
            }
          }

          if (betaPolicy.excludedHost && isUrlExcluded(fbUpstream.url, betaPolicy.excludedHost)) {
            hadSelfRoutingBlockedFailover = true;
            lastFailure = `failover upstream matches excluded_host "${betaPolicy.excludedHost}"`;
            continue;
          }

          let fbDirectProbePromise: Promise<DirectProbeResult> | null = null;
          const fbDirectProbe = (): Promise<DirectProbeResult> => {
            if (!fbDirectProbePromise) {
              const rem = deadlineMs - currentNowMs(deps);
              fbDirectProbePromise = probeDirect402(fbUpstream, {
                fetchImpl: deps.fetchImpl,
                resolveDns: deps.resolveDns,
                timeoutMs: Math.max(1, Math.min(rem, perHopTimeoutMs)),
                excludedHost: betaPolicy.excludedHost
              });
            }
            return fbDirectProbePromise;
          };

          for (const route of supportingRoutes) {
            const remForQuote = deadlineMs - currentNowMs(deps);
            if (remForQuote <= 0) break;
            let fbQuote: RouteQuote;
            try {
              fbQuote = await route.quote(fbCandidate, fbUpstream, {
                fetchImpl: deps.fetchImpl,
                directProbe: fbDirectProbe,
                nowMs: () => currentNowMs(deps),
                timeoutMs: Math.min(remForQuote, perHopTimeoutMs),
                excludedHost: betaPolicy.excludedHost
              });
            } catch (err) {
              if (err instanceof RequestBuildError && err.code === 'SELF_ROUTING_BLOCKED') {
                hadSelfRoutingBlockedFailover = true;
                lastFailure = sanitizePrivacyErrorText(err.message, secretEnv);
                continue;
              }
              if (shouldDegradeOnQuoteError(err)) {
                recordDegradedCandidate(deps.routerDb, {
                  serviceId: fbCandidate.id,
                  route: route.name,
                  reason: sanitizePrivacyErrorText((err as Error)?.message ?? String(err), secretEnv),
                  nowMs: currentNowMs(deps)
                });
              }
              continue;
            }

            if (betaPolicy.excludedHost && isUrlExcluded(fbQuote.redeemUrl, betaPolicy.excludedHost)) {
              hadSelfRoutingBlockedFailover = true;
              lastFailure = `failover redeemUrl matches excluded_host "${betaPolicy.excludedHost}"`;
              continue;
            }

            const fbPr = fbQuote.paymentRequest;
            const fbAdapter = deps.registry.select(fbPr);
            if (!fbAdapter) continue;
            if (!fbAdapter.movesRealFunds && fbPr.rail !== 'reseller' && fbAdapter.name !== 'mock') continue;
            if (fbPr.rail === 'l402') {
              const hopBtcUsd = await ensureBtcUsdForL402();
              if (hopBtcUsd === null) continue;
            }

            let fbQuotedFeeSats = 0;
            if (fbPr.rail === 'l402' && typeof fbAdapter.quoteFeeSats === 'function') {
              try {
                fbQuotedFeeSats = await fbAdapter.quoteFeeSats(fbPr, { nowMs: currentNowMs(deps) });
              } catch (err) {
                const safeMsg = sanitizePrivacyErrorText((err as Error)?.message ?? String(err), secretEnv);
                if (shouldDegradeOnFeeQuoteError(err)) {
                  recordDegradedCandidate(deps.routerDb, {
                    serviceId: fbCandidate.id,
                    route: route.name,
                    reason: safeMsg,
                    nowMs: currentNowMs(deps)
                  });
                }
                lastFailure = `fee quote failed (${safeMsg})`;
                continue;
              }
            }

            let fbPriced: PricedQuote;
            try {
              fbPriced = priceQuoteMicros({
                paymentRequest: fbPr,
                cogsUsd: fbQuote.cogsUsd,
                btcUsd: effectiveBtcUsd,
                ...(fbPr.rail === 'l402' ? { feeSats: fbQuotedFeeSats } : {}),
                spreadBps: deps.config.spreadBps,
                zeroCogsFeeMicros: deps.config.zeroCogsFeeMicros
              });
            } catch {
              continue;
            }
            if (
              m.usedZeroCogsTrial &&
              (fbPr.rail !== 'reseller' ||
                fbPr.network !== 'zero-cogs' ||
                fbPriced.cogsMicros > 0 ||
                !fbPriced.allowZeroCogsTrial)
            ) {
              continue;
            }
            if (m.usedPaidTrial) {
              const fbPaidCheck = evaluatePaidTrialEndpoint({
                candidate: {
                  url: fbCandidate.url,
                  capabilities: fbCandidate.capabilities,
                  supplyTier: fbCandidate.supplyTier ?? null,
                  resaleTier: fbCandidate.resaleTier ?? null
                },
                paymentRequest: fbPr,
                buyerPriceMicros: fbPriced.buyerPriceMicros,
                cogsMicros: fbPriced.cogsMicros
              });
              if (!fbPaidCheck.allowed) continue;
            }
            if (
              m.usedBetaPaid &&
              betaPolicy.maxPriceMicros !== null &&
              (fbPriced.buyerPriceMicros > betaPolicy.maxPriceMicros ||
                fbPriced.cogsMicros > betaPolicy.maxPriceMicros)
            ) {
              continue;
            }
            if (!(fbPriced.buyerPriceMicros <= totalAuthorizedMicros && fbPriced.buyerPriceMicros <= effectiveMaxPriceMicros)) {
              continue;
            }
            const fbChargedMicros = fbPriced.buyerPriceMicros;
            const fbChargedUsd = microsToUsd(fbChargedMicros);
            const fbCogsUsd = microsToUsd(fbPriced.cogsMicros);

            const nextHopCogsUsd = computeHopCogsUsd({
              rail: fbPr.rail,
              cogsUsd: fbCogsUsd,
              amountUsd: fbPr.amountUsd ?? null,
              settledSats: fbPr.amountSats ?? 0,
              feeSats: fbPr.rail === 'l402' ? fbQuotedFeeSats : 0,
              btcUsd: effectiveBtcUsd
            });
            const nextHopCogsMicros = usdToMicros(nextHopCogsUsd, { allowZero: true });
            if (absorbedLossMicros + nextHopCogsMicros > maxFailoverLossMicros) {
              continue;
            }

            try {
              deps.guards.checkJob((fbPr.amountSats ?? 0) + fbQuotedFeeSats, opts.limits);
            } catch (err) {
              if (err instanceof GuardError) continue;
              throw err;
            }

            const fbToolSchemaHash = computeToolSchemaHash({
              serviceId: fbCandidate.id,
              upstream: fbCandidate.url,
              httpMethod: fbQuote.httpMethod,
              route: fbQuote.route,
              capabilities: fbCandidate.capabilities ?? [],
              supplyTier: fbCandidate.supplyTier ?? null,
              inputSchema: fbQuote.inputSchema ?? fbCandidate.inputSchema ?? null,
              requestShape: !fbIsReseller && isStructuredParamsMode ? 'schema_params_v1' : undefined
            });

            quotedHop = {
              pr: fbPr,
              adapter: fbAdapter,
              hop: {
                serviceId: fbCandidate.id,
                upstream: fbCandidate.url,
                route: fbQuote.route,
                rail: fbPr.rail,
                network: fbPr.network,
                asset: fbPr.asset,
                amount: fbPr.amount,
                amountSats: fbPr.amountSats,
                amountUsd: fbPr.amountUsd ?? null,
                cogsUsd: fbCogsUsd,
                payTo: fbPr.payTo ?? null,
                expiresAt: fbPr.expiresAt ?? null,
                quotedSats: fbPr.amountSats ?? 0,
                quotedFeeSats: fbQuotedFeeSats,
                chargedMicros: fbChargedMicros,
                chargedUsd: fbChargedUsd,
                invoiceRaw: fbPr.raw,
                credential: fbPr.credential,
                redeemUrl: fbQuote.redeemUrl,
                httpMethod: fbQuote.httpMethod,
                body: fbQuote.body ?? null,
                headers: fbQuote.headers ?? null,
                wrapperParams: fbQuote.wrapperParams ?? fbQuote.params ?? null,
                toolSchemaHash: fbToolSchemaHash
              }
            };
            break;
          }
        } finally {
          m.stageTimings.failover_quote_ms =
            (m.stageTimings.failover_quote_ms ?? 0) + (Date.now() - fbQuoteStart);
        }

        if (!quotedHop) continue;

        // Final security + deadline gate immediately before settling fallback hop
        if (deadlineMs - currentNowMs(deps) <= 0) break;
        if (isTokenExpired(opts.auth, currentNowMs(deps))) {
          lastFailure = 'TOKEN_EXPIRED';
          break;
        }
        if (isCredentialRevoked(deps.routerDb, opts.auth)) {
          lastFailure = 'TOKEN_REVOKED';
          break;
        }
        const preFbPayKs = await deps.spendCapStore.isKilled({
          principal: opts.principal,
          vkId: opts.auth?.vkId ?? null
        });
        if (preFbPayKs.killed) {
          lastFailure = killSwitchMessage(preFbPayKs);
          break;
        }
        if (
          (m.usedPaidTrial || m.usedBetaPaid) &&
          deps.billingLedger.isDailyPaidTrialCapExceeded({ nowMs: currentNowMs(deps) })
        ) {
          lastFailure = 'TRIAL_DAILY_COGS_CAP_REACHED';
          break;
        }

        visitedServiceIds.add(fb.id);
        fallbackAttempts += 1;
        lastAttemptedServiceId = quotedHop.hop.serviceId;
        lastAttemptedRail = quotedHop.hop.rail;

        const fbRes = await executeSingleSettledHop(
          quotedHop.hop,
          quotedHop.pr,
          quotedHop.adapter,
          Math.min(reservedCeilingUsd, effectiveMaxPriceUsd)
        );
        if (!fbRes.settled) {
          lastFailure = `SETTLEMENT_FAILED (${fbRes.error})`;
          continue;
        }
        maxAttemptedChargedUsd = Math.max(maxAttemptedChargedUsd, quotedHop.hop.chargedUsd);
        if (fbRes.ok) {
          return await finalizeWin({
            hop: quotedHop.hop,
            settlement: fbRes.settlement,
            text: fbRes.text,
            ledgerId: fbRes.ledgerId,
            credentialId: fbRes.credentialId,
            priorL402CredentialIds,
            postRedeemProof: fbRes.postRedeemProof,
            hopStartedWall: fbRes.hopStartedWall
          });
        }

        absorbedLossMicros += usdToMicros(fbRes.lostCogsUsd, { allowZero: true });
        hadRealCogsOrIrreversibleSettlement =
          hadRealCogsOrIrreversibleSettlement || fbRes.countsTowardRefundAbuse;
        lastFailure = fbRes.failure;
        if (fbRes.failedReceiptSummary) {
          lastFailedReceiptSummary = fbRes.failedReceiptSummary;
        }
        lastDegradeCandidate = fbRes.degradeCandidate;
        lastSelfRoutingBlocked = lastSelfRoutingBlocked || fbRes.selfRoutingBlocked;
        lastCredentialId = fbRes.credentialId;
        if (fbRes.credentialId !== null) priorL402CredentialIds.push(fbRes.credentialId);
        if (fbRes.isCallerInputError) break;
        if (absorbedLossMicros > 0 && absorbedLossMicros >= maxFailoverLossMicros) break;
      }
    }

    // All hops failed (or failover aborted): release once and release 100% of spend cap reservation once
    if (m.reservedMicros > 0) safeReleaseLedger(deps.billingLedger, m.runId, currentNowMs(deps));
    billingFinalized = true;
    await deps.spendCapStore.release({
      runId: m.runId,
      refundReason: hadRealCogsOrIrreversibleSettlement ? (lastFailure || 'upstream_failed') : null,
      refundedUsd: hadRealCogsOrIrreversibleSettlement ? Math.min(reservedCeilingUsd, maxAttemptedChargedUsd) : 0,
      nowMs: currentNowMs(deps)
    });
    reservationFinalized = true;

    const releasePhrase = `reservation ${m.paymentIntentId} was released and you were charged $0.`;
    const receiptSuffix = lastFailedReceiptSummary
      ? ` (receipt #${lastFailedReceiptSummary.receipt_seq}, leaf ${lastFailedReceiptSummary.leaf_hash})`
      : '';
    const failText =
      (lastSelfRoutingBlocked || hadSelfRoutingBlockedFailover
        ? `SELF_ROUTING_BLOCKED: ${sanitizePrivacyErrorText(lastFailure, secretEnv)} — ${releasePhrase}`
        : `UPSTREAM_FAILED (${sanitizePrivacyErrorText(lastFailure, secretEnv)}) — ${releasePhrase}` +
          (lastDegradeCandidate
            ? lastCredentialId !== null
              ? ' The candidate was marked degraded; the paid credential is retained for retry.'
              : ' The candidate was marked degraded.'
            : '')) + receiptSuffix;
    recordRequestTelemetry({
      routeOrService: lastAttemptedServiceId,
      rail: lastAttemptedRail,
      isInvokeError: true,
      errorCode: parseErrorCodeAndStatus(failText).code,
      errorSummary: failText
    });
    return {
      content: [{ type: 'text' as const, text: failText }],
      isError: true,
      ...(lastFailedReceiptSummary ? { _meta: { 'io.402index/receipt': { receipt: lastFailedReceiptSummary } } } : {})
    };
  } finally {
    const wasBillingFinalized = billingFinalized;
    if (!billingFinalized) {
      if (m.reservedMicros > 0) safeReleaseLedger(deps.billingLedger, m.runId, currentNowMs(deps));
      billingFinalized = true;
    }
    if (!reservationFinalized && !wasBillingFinalized) {
      await deps.spendCapStore
        .release({ runId: m.runId, refundReason: null, refundedUsd: 0, nowMs: currentNowMs(deps) })
        .catch(() => {});
      reservationFinalized = true;
    }
  }
}

export function parseErrorCodeAndStatus(rawError: string): { code: string; status: number } {
  const match = /^([A-Z0-9_]+)\b/.exec(rawError.trim());
  const code = match ? match[1] : 'UPSTREAM_FAILED';
  switch (code) {
    case 'VALIDATION_ERROR':
      return { code, status: 400 };
    case 'TOKEN_EXPIRED':
    case 'TOKEN_REVOKED':
      return { code, status: 401 };
    case 'INSUFFICIENT_BALANCE':
    case 'TRIAL_EXHAUSTED_WAITLIST':
    case 'TRIAL_DAILY_COGS_CAP_REACHED':
      return { code, status: 402 };
    case 'KILL_SWITCH_ACTIVE':
    case 'CAPABILITY_DENIED':
    case 'TIER_DENIED':
    case 'PRIVACY_TIER_FORBIDDEN':
    case 'PRIVACY_TIER_DENIED':
    case 'TRIAL_ENDPOINT_NOT_ALLOWED':
    case 'BETA_PRICE_CAP_EXCEEDED':
    case 'SELF_ROUTING_BLOCKED':
    case 'ACCOUNT_FROZEN':
    case 'SPEND_CAP_EXCEEDED':
    case 'PER_RUN_CAP_EXCEEDED':
    case 'DAILY_CAP_EXCEEDED':
    case 'MAX_SATS_EXCEEDED':
    case 'PRINCIPAL_CAP_EXCEEDED':
      return { code, status: 403 };
    case 'SERVICE_NOT_FOUND':
      return { code, status: 404 };
    case 'REFUND_ABUSE_CAP_EXCEEDED':
      return { code, status: 429 };
    case 'NO_CANDIDATES':
    case 'NO_ADAPTER':
    case 'CANDIDATE_DEGRADED':
    case 'SERVICE_UNAVAILABLE':
    case 'SERVICE_UNHEALTHY':
      return { code, status: 503 };
    default:
      return { code, status: 502 };
  }
}

function makeEffectiveDeps(deps: InvokeDeps, extraRoutes?: Route[]): EffectiveInvokeDeps {
  const spendCapStore: SpendCapStore =
    deps.spendCapStore ??
    new SqliteSpendCapStore(deps.routerDb, {
      maxDailyRefundCount: deps.config.maxDailyRefundCount,
      maxDailyRefundUsd: deps.config.maxDailyRefundUsd,
      reservationTtlMs: deps.config.reservationTtlMs
    });
  const billingLedger: BillingLedger =
    deps.billingLedger ??
    createBillingLedger(deps.routerDb, {
      trialDailyCogsCapMicros: deps.config.trialDailyCogsCapMicros
    });
  const routes = [...deps.routes];
  const combinedExtra: Route[] = [
    ...(deps.saasResellerRoute ? [deps.saasResellerRoute] : []),
    ...(extraRoutes ?? [])
  ];
  for (const er of combinedExtra) {
    if (!routes.some((r) => r.name === er.name)) {
      routes.push(er);
    }
  }
  return { ...deps, routes, spendCapStore, billingLedger };
}

function buildPrincipalLimits(deps: InvokeDeps, auth: AuthPrincipal): PrincipalLimits {
  return {
    principal: auth.principal,
    maxSatsPerJob: auth.maxSatsPerJob ?? deps.config.principalMaxSatsPerJob,
    maxTotalSats: auth.maxTotalSats ?? deps.config.principalMaxTotalSats,
    vkId: auth.vkId ?? null,
    maxUsdPerRun: auth.maxUsdPerRun ?? null,
    maxUsdDaily: auth.maxUsdDaily ?? null,
    stateTtlSeconds: deps.config.stateTtlSeconds
  };
}

/**
 * Firm quote probe for REST POST /v1/quote.
 * Enforces caveats and SSRF protection; NEVER reserves billing/spend caps or settles funds.
 */
export async function quoteDirectCandidates(
  deps: InvokeDeps,
  options: DirectLedgerCallOptions
): Promise<DirectQuoteResult> {
  const result = await quoteDirectCandidatesInner(deps, options);
  if (result.ok) {
    clearRequestTelemetryError();
    recordRequestTelemetry({
      routeOrService: result.serviceId,
      rail: result.rail
    });
  } else {
    recordRequestTelemetry({
      errorCode: result.code,
      errorSummary: result.error
    });
  }
  return result;
}

async function quoteDirectCandidatesInner(
  deps: InvokeDeps,
  options: DirectLedgerCallOptions
): Promise<DirectQuoteResult> {
  const effectiveDeps = makeEffectiveDeps(deps, options.extraRoutes);
  const { auth } = options;
  const principal = auth.principal;
  const limits = buildPrincipalLimits(effectiveDeps, auth);

  if (isTokenExpired(auth, currentNowMs(effectiveDeps))) {
    return { ok: false, code: 'TOKEN_EXPIRED', status: 401, error: 'TOKEN_EXPIRED: delegated token has expired' };
  }
  if (isCredentialRevoked(effectiveDeps.routerDb, auth)) {
    return { ok: false, code: 'TOKEN_REVOKED', status: 401, error: 'TOKEN_REVOKED: credential has been revoked' };
  }
  if (URL_SHAPED_CAPABILITY_RE.test(options.capability)) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      status: 400,
      error: 'VALIDATION_ERROR: capability must be a capability slug, not a URL'
    };
  }
  if (options.input !== undefined && options.params !== undefined) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      status: 400,
      error: 'VALIDATION_ERROR: provide either "input" or "params", not both'
    };
  }

  const entryKs = await effectiveDeps.spendCapStore.isKilled({ principal, vkId: auth.vkId ?? null });
  if (entryKs.killed) {
    return { ok: false, code: 'KILL_SWITCH_ACTIVE', status: 403, error: killSwitchMessage(entryKs) };
  }

  const args: InvokeArgs = {
    capability: options.capability,
    ...(options.input !== undefined ? { input: options.input } : {}),
    ...(options.params !== undefined ? { params: options.params } : {}),
    max_price_usd: options.maxPriceUsd
  };

  const prepared = await prepareJob(effectiveDeps, args, limits, auth, {
    candidatesOverride: options.candidatesOverride,
    resolveCandidateRequest: options.resolveCandidateRequest,
    skipDegrade: options.skipDegrade ?? true
  });
  if (!prepared.ok) {
    const { code, status } = parseErrorCodeAndStatus(prepared.error);
    return {
      ok: false,
      code,
      status,
      error: prepared.error,
      ...(prepared.meta ? { details: prepared.meta } : {})
    };
  }

  const m = prepared.material;
  return {
    ok: true,
    capability: options.capability,
    serviceId: m.serviceId,
    upstream: m.upstream,
    rail: m.rail,
    route: m.route,
    quotedUsd: m.chargedUsd,
    quotedMicros: m.chargedMicros,
    cogsUsd: m.cogsUsd,
    expiresAt: m.expiresAt,
    candidatesConsidered: m.candidatesConsidered,
    ...(m.rail === 'l402'
      ? {
          quotedSats: m.quotedSats,
          quotedFeeSats: m.quotedFeeSats
        }
      : {})
  };
}

/**
 * Shared single-round-trip ledger-only execution engine for REST /v1/invoke and /v1/route/*.
 * Reuses prepareJob + executeJob (billing reservations, spend-cap reservations, kill switches,
 * refund-abuse caps, degraded_candidates backoff, multi-hop failover at $0 failed-hop buyer cost,
 * and #439 Ed25519 receipt signing). NEVER returns inputRequired and NEVER touches legacy cards.
 */
export async function executeDirectLedgerCall(
  deps: InvokeDeps,
  options: DirectLedgerCallOptions
): Promise<DirectLedgerResult> {
  let preparedServiceId: string | undefined;
  let preparedRail: string | undefined;
  let enteredExecuteJob = false;
  const result = await executeDirectLedgerCallInner(deps, options, {
    onPrepared: (serviceId, rail) => {
      preparedServiceId = serviceId;
      preparedRail = rail;
    },
    onEnterExecuteJob: () => {
      enteredExecuteJob = true;
    }
  });
  if (result.ok) {
    clearRequestTelemetryError();
    recordRequestTelemetry({
      routeOrService: result.serviceId,
      rail: result.rail
    });
  } else {
    recordRequestTelemetry({
      isInvokeError: true,
      errorCode: result.code,
      errorSummary: result.error,
      ...(!enteredExecuteJob && preparedServiceId ? { routeOrService: preparedServiceId } : {}),
      ...(!enteredExecuteJob && preparedRail ? { rail: preparedRail } : {})
    });
  }
  return result;
}

async function executeDirectLedgerCallInner(
  deps: InvokeDeps,
  options: DirectLedgerCallOptions,
  hooks: {
    onPrepared: (serviceId: string, rail: string) => void;
    onEnterExecuteJob: () => void;
  }
): Promise<DirectLedgerResult> {
  const effectiveDeps = makeEffectiveDeps(deps, options.extraRoutes);
  const { auth } = options;
  const principal = auth.principal;
  const limits = buildPrincipalLimits(effectiveDeps, auth);

  if (isTokenExpired(auth, currentNowMs(effectiveDeps))) {
    return { ok: false, code: 'TOKEN_EXPIRED', status: 401, error: 'TOKEN_EXPIRED: delegated token has expired' };
  }
  if (isCredentialRevoked(effectiveDeps.routerDb, auth)) {
    return { ok: false, code: 'TOKEN_REVOKED', status: 401, error: 'TOKEN_REVOKED: credential has been revoked' };
  }
  if (URL_SHAPED_CAPABILITY_RE.test(options.capability)) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      status: 400,
      error: 'VALIDATION_ERROR: capability must be a capability slug, not a URL'
    };
  }
  if (options.input !== undefined && options.params !== undefined) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      status: 400,
      error: 'VALIDATION_ERROR: provide either "input" or "params", not both'
    };
  }

  const entryKs = await effectiveDeps.spendCapStore.isKilled({ principal, vkId: auth.vkId ?? null });
  if (entryKs.killed) {
    return { ok: false, code: 'KILL_SWITCH_ACTIVE', status: 403, error: killSwitchMessage(entryKs) };
  }
  const entryAbuse = await effectiveDeps.spendCapStore.checkRefundAbuse({
    principal,
    vkId: auth.vkId ?? null,
    nowMs: currentNowMs(effectiveDeps)
  });
  if (entryAbuse.blocked) {
    return {
      ok: false,
      code: 'REFUND_ABUSE_CAP_EXCEEDED',
      status: 429,
      error:
        `REFUND_ABUSE_CAP_EXCEEDED: principal "${principal}" reached rolling 24h refund cap ` +
        `(${entryAbuse.count24h}/${entryAbuse.limitCount} refunds, $${entryAbuse.usd24h.toFixed(2)}/$${entryAbuse.limitUsd.toFixed(2)})`
    };
  }

  const args: InvokeArgs = {
    capability: options.capability,
    ...(options.input !== undefined ? { input: options.input } : {}),
    ...(options.params !== undefined ? { params: options.params } : {}),
    max_price_usd: options.maxPriceUsd
  };

  const prepared = await prepareJob(effectiveDeps, args, limits, auth, {
    candidatesOverride: options.candidatesOverride,
    resolveCandidateRequest: options.resolveCandidateRequest,
    skipDegrade: options.skipDegrade ?? false
  });
  if (!prepared.ok) {
    const { code, status } = parseErrorCodeAndStatus(prepared.error);
    return {
      ok: false,
      code,
      status,
      error: prepared.error,
      ...(prepared.meta ? { details: prepared.meta } : {})
    };
  }
  const m = prepared.material;
  hooks.onPrepared(m.serviceId, m.rail);

  if (isTokenExpired(auth, currentNowMs(effectiveDeps))) {
    return { ok: false, code: 'TOKEN_EXPIRED', status: 401, error: 'TOKEN_EXPIRED: delegated token expired before authorization' };
  }
  if (isCredentialRevoked(effectiveDeps.routerDb, auth)) {
    return { ok: false, code: 'TOKEN_REVOKED', status: 401, error: 'TOKEN_REVOKED: credential revoked before authorization' };
  }

  const effectiveMaxPriceMicros = usdToMicros(m.maxUsd);
  const desiredReserveMicros =
    typeof options.reserveFloorMicros === 'number' &&
    Number.isSafeInteger(options.reserveFloorMicros) &&
    options.reserveFloorMicros > m.chargedMicros
      ? Math.min(options.reserveFloorMicros, effectiveMaxPriceMicros)
      : m.chargedMicros;

  const execTtlMs = computeExecTtlMs(effectiveDeps);
  const runId = randomBytes(16).toString('hex');

  // Try reserving with failover headroom first (when fallback price > primary price);
  // fall back to primary-only reservation if spend caps/balance only cover the primary hop.
  let targetReserveMicros = desiredReserveMicros;
  let spendCapReserved = false;
  for (const candidateMicros of desiredReserveMicros > m.chargedMicros
    ? [desiredReserveMicros, m.chargedMicros]
    : [m.chargedMicros]) {
    try {
      await effectiveDeps.spendCapStore.reserve({
        principal,
        vkId: auth.vkId ?? null,
        runId,
        amountUsd: microsToUsd(candidateMicros),
        maxPerRunUsd: limits.maxUsdPerRun ?? null,
        maxDailyUsd: limits.maxUsdDaily ?? null,
        nowMs: currentNowMs(effectiveDeps),
        ttlMs: execTtlMs
      });
      targetReserveMicros = candidateMicros;
      spendCapReserved = true;
      break;
    } catch (err) {
      if (err instanceof GuardError) {
        if (candidateMicros > m.chargedMicros) continue;
        const { code, status } = parseErrorCodeAndStatus(`${err.code}: ${err.message}`);
        return { ok: false, code, status, error: `${err.code}: ${err.message}` };
      }
      throw err;
    }
  }
  if (!spendCapReserved) {
    return { ok: false, code: 'SPEND_CAP_EXCEEDED', status: 403, error: 'SPEND_CAP_EXCEEDED' };
  }

  const authStart = Date.now();
  const reserveNowMs = currentNowMs(effectiveDeps);
  const ledgerAttempt = reserveLedgerWithOverageFallback(effectiveDeps, {
    accountId: principal,
    refId: runId,
    amountMicros: targetReserveMicros,
    primaryAmountMicros: m.chargedMicros,
    allowZeroCogsTrial: m.allowZeroCogsTrial,
    allowPaidTrial: m.allowPaidTrial,
    allowBetaPaid: m.allowBetaPaid,
    ttlMs: execTtlMs,
    nowMs: reserveNowMs
  });

  if (!ledgerAttempt.ok) {
    const finalErr = ledgerAttempt.error;
    const errNowMs = currentNowMs(effectiveDeps);
    await effectiveDeps.spendCapStore
      .release({ runId, refundReason: null, refundedUsd: 0, nowMs: errNowMs })
      .catch(() => {});
    if (finalErr instanceof LedgerError) {
      if (finalErr.code === 'TRIAL_DAILY_COGS_CAP_REACHED') {
        return {
          ok: false,
          code: 'TRIAL_DAILY_COGS_CAP_REACHED',
          status: 402,
          error: `TRIAL_DAILY_COGS_CAP_REACHED: ${finalErr.message}`,
          details: {
            'io.402index/error': {
              code: 'TRIAL_DAILY_COGS_CAP_REACHED',
              daily_cogs_cap_usd: effectiveDeps.config.trialDailyCogsCapUsd
            }
          }
        };
      }
      if (finalErr.code === 'INSUFFICIENT_BALANCE') {
        const bal = effectiveDeps.billingLedger.getBalance(principal, { nowMs: errNowMs });
        if (!m.allowBetaPaid && bal && bal.paidMicros === 0 && bal.betaPaidMicros > 0) {
          return {
            ok: false,
            code: 'BETA_PRICE_CAP_EXCEEDED',
            status: 403,
            error:
              'BETA_PRICE_CAP_EXCEEDED: call exceeds the closed-beta per-call cap; add paid balance to invoke higher-priced endpoints.',
            details: {
              'io.402index/error': {
                code: 'BETA_PRICE_CAP_EXCEEDED'
              }
            }
          };
        }
        if (!m.allowZeroCogsTrial && !m.allowPaidTrial) {
          if (bal && bal.paidMicros === 0 && bal.trialPaidMicros > 0) {
            return {
              ok: false,
              code: 'TRIAL_ENDPOINT_NOT_ALLOWED',
              status: 403,
              error:
                'TRIAL_ENDPOINT_NOT_ALLOWED: endpoint is not eligible for free trial credits; add paid balance to invoke it.',
              details: {
                'io.402index/error': {
                  code: 'TRIAL_ENDPOINT_NOT_ALLOWED'
                }
              }
            };
          }
        }
      }
      const { code, status } = parseErrorCodeAndStatus(`${finalErr.code}: ${finalErr.message}`);
      return { ok: false, code, status, error: `${finalErr.code}: ${finalErr.message}` };
    }
    throw finalErr;
  }

  const ledgerRes = ledgerAttempt.ledgerRes;
  const reservedMicros = ledgerAttempt.reservedMicros;
  const overageAuthorizedMicros = ledgerAttempt.overageAuthorizedMicros;
  let usedZeroCogsTrial = false;
  let usedPaidTrial = false;
  let usedBetaPaid = false;

  const finalTotalAuthorizedMicros = reservedMicros + overageAuthorizedMicros;
  if (finalTotalAuthorizedMicros < targetReserveMicros) {
    try {
      await effectiveDeps.spendCapStore.extendReservation({
        runId,
        principal,
        vkId: auth.vkId ?? null,
        amountUsd: microsToUsd(finalTotalAuthorizedMicros),
        maxPerRunUsd: limits.maxUsdPerRun ?? null,
        maxDailyUsd: limits.maxUsdDaily ?? null,
        nowMs: currentNowMs(effectiveDeps),
        ttlMs: execTtlMs
      });
    } catch (shrinkErr) {
      const cleanupNowMs = currentNowMs(effectiveDeps);
      if (reservedMicros > 0) safeReleaseLedger(effectiveDeps.billingLedger, runId, cleanupNowMs);
      await effectiveDeps.spendCapStore
        .release({ runId, refundReason: null, refundedUsd: 0, nowMs: cleanupNowMs })
        .catch(() => {});
      if (shrinkErr instanceof GuardError) {
        const { code, status } = parseErrorCodeAndStatus(`${shrinkErr.code}: ${shrinkErr.message}`);
        return { ok: false, code, status, error: `${shrinkErr.code}: ${shrinkErr.message}` };
      }
      throw shrinkErr;
    }
  }

  const paymentIntentId = `ledger:${runId}`;
  usedZeroCogsTrial = ledgerRes?.usedZeroCogsTrial ?? false;
  usedPaidTrial = ledgerRes?.usedPaidTrial ?? false;
  usedBetaPaid = ledgerRes?.usedBetaPaid ?? false;
  m.stageTimings.authorize_ms = Date.now() - authStart;

  hooks.onEnterExecuteJob();
  const execRes = await executeJob(
    effectiveDeps,
    {
      ...m,
      runId,
      billingMode: 'ledger',
      reservedMicros,
      overageAuthorizedMicros,
      usedZeroCogsTrial,
      usedPaidTrial,
      usedBetaPaid,
      paymentIntentId,
      args
    },
    {
      principal,
      limits,
      mandated: false,
      auth,
      resolveCandidateRequest: options.resolveCandidateRequest,
      attribution: options.attribution,
      maxFailoverHops: options.maxFailoverHops,
      includeReceiptData: false
    }
  );

  if (!('structuredContent' in execRes)) {
    const text = execRes.content?.[0]?.text ?? 'UPSTREAM_FAILED';
    const { code, status } = parseErrorCodeAndStatus(text);
    const failedReceipt = (execRes._meta?.['io.402index/receipt'] as { receipt?: AppendedReceiptSummary } | undefined)
      ?.receipt;
    return {
      ok: false,
      code,
      status,
      error: text,
      ...(failedReceipt ? { receipt: failedReceipt } : {})
    };
  }

  const receipt = execRes.structuredContent;
  const meta = execRes._meta as Record<string, unknown> | undefined;
  const winningServiceId =
    typeof meta?.['io.402index/serviceId'] === 'string'
      ? (meta['io.402index/serviceId'] as string)
      : m.serviceId;
  const winningChargedMicros =
    typeof meta?.['io.402index/chargedMicros'] === 'number'
      ? (meta['io.402index/chargedMicros'] as number)
      : usdToMicros(receipt.charged_usd, { allowZero: true });

  return {
    ok: true,
    text: execRes.content[0].text,
    serviceId: winningServiceId,
    upstream: receipt.upstream,
    rail: receipt.rail,
    route: receipt.route,
    paidSats: receipt.paid_sats,
    ...(typeof receipt.fee_sats === 'number' ? { feeSats: receipt.fee_sats } : {}),
    chargedUsd: receipt.charged_usd,
    chargedMicros: winningChargedMicros,
    paymentIntent: receipt.payment_intent,
    latencyMs: receipt.latency_ms,
    candidatesConsidered: receipt.candidates_considered,
    stageTimings: receipt.stage_timings,
    ...(receipt.receipt ? { receipt: receipt.receipt } : {})
  };
}
