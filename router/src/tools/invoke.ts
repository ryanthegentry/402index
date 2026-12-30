import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { inputRequired, type McpServer } from '@modelcontextprotocol/server';
import type { Database } from 'better-sqlite3';
import type { RouterConfig } from '../config.js';
import { canonicalArgsDigest, mintState, verifyState, StateError, type StatePayload } from '../state.js';
import { fetchCandidates, toCapabilitySlug, type Candidate } from '../quote.js';
import { GuardError, type createGuards, type PrincipalLimits } from '../guards.js';
import { authContext, isCredentialRevoked, type AuthPrincipal } from '../auth.js';
import { SqliteSpendCapStore, type SpendCapStore } from '../spend-caps.js';
import { SettlementError, type AdapterRegistry, type PaymentRequest, type Settlement } from '../settlement/index.js';
import type { Route, RouteQuote, UpstreamRequest } from '../routes/index.js';
import { probeDirect402, type DirectProbeResult } from '../routes/safe-direct-fetch.js';
import { extractX402SettlementTxHash } from '../challenge-x402.js';
import { extractMppReceiptTxHash } from '../challenge.js';
import type { Ledger } from '../ledger.js';
import type { Credentials } from '../credentials.js';
import type { Registration } from '../registration.js';
import { clearDegradedCandidate, recordDegradedCandidate } from '../db.js';
import {
  computeToolSchemaHash,
  deriveUpstreamPaymentProof,
  type AppendedReceiptSummary
} from '../receipts.js';
import { buildUpstreamRequest, RequestBuildError } from '../request-builder.js';
import { readAndValidateResponse } from '../response-validator.js';
import { VendorError, type ResolveDnsFn } from '../vendors/safe-fetch.js';

// The MRTR state machine, multirail edition. Cold call: pick a candidate from
// the live index, quote it over the configured routes (direct first — cheaper,
// and the delivery record stays ours), authorize the card hold, ask consent —
// or skip consent entirely under a standing budget the agent granted earlier.
// Execution settles over the selected adapter, redeems patiently, captures,
// and writes the loss ledger twice: at settlement (the cap counts in-flight
// money) and at resolution. Every failure after authorization voids the hold.

const MIN_CHARGE_USD = 0.5; // Stripe's PaymentIntent floor; the binding inbound constraint
const MAX_DEAD_CANDIDATES = 3;
const DEFAULT_REDEEM_TIMEOUT_MS = 300_000; // an impatient redeem burns the credit (see NOTES.md)

interface BillingLike {
  authorize(quotedUsd: number, opts?: { paymentMethod?: string; customer?: string }): Promise<{ paymentIntentId: string; chargedUsd: number }>;
  capture(paymentIntentId: string): Promise<{ status: string }>;
  void(paymentIntentId: string): Promise<{ status: string }>;
}

export interface InvokeDeps {
  config: RouterConfig;
  routerDb: Database;
  guards: ReturnType<typeof createGuards>;
  billing: BillingLike;
  registry: AdapterRegistry;
  routes: Route[];
  ledger: Ledger;
  credentials: Credentials;
  fetchImpl: typeof fetch;
  btcUsd: () => Promise<number>;
  redeemTimeoutMs?: number;
  registration?: Registration;
  nowMs?: () => number;
  spendCapStore?: SpendCapStore;
  resolveDns?: ResolveDnsFn;
}

type EffectiveInvokeDeps = InvokeDeps & { spendCapStore: SpendCapStore };

interface McpReqSurface {
  requestState?: <T>() => T | undefined;
  inputResponses?: Record<string, unknown>;
  envelope?: Record<string, unknown>;
}

const invokeArgs = z.object({
  capability: z.string(),
  input: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  max_price_usd: z.number().positive()
});
type InvokeArgs = z.infer<typeof invokeArgs>;

// The receipt is the product's trust surface and it ships on three surfaces
// (D4): structuredContent against this schema, one authored content line the
// model reads on every era, and _meta for harnesses. SEP-2106's TextContent
// auto-append fires only for non-object structuredContent, so the text line
// is authored deliberately. The SDK owns the era projection — nothing here
// branches on protocol revision.
const merkleReceiptSummarySchema = z.object({
  receipt_seq: z.number(),
  buyer_vk_id: z.string().nullable(),
  tool_schema_hash: z.string().nullable(),
  leaf_hash: z.string(),
  tree_root: z.string(),
  signature: z.string(),
  public_key_id: z.string()
});

const receiptSchema = z.object({
  upstream: z.string(),
  rail: z.string(),
  route: z.string(),
  paid_sats: z.number(),
  charged_usd: z.number(),
  payment_intent: z.string(),
  latency_ms: z.number(),
  candidates_considered: z.number(),
  mandated: z.boolean(),
  stage_timings: z.record(z.string(), z.number()),
  receipt: merkleReceiptSummarySchema.optional()
});

interface JobMaterial {
  runId: string;
  serviceId: string;
  upstream: string;
  route: string;
  rail: string;
  network: string;
  asset: string;
  amount: string;
  amountSats: number | null;
  amountUsd: number | null;
  payTo: string | null;
  expiresAt: number | null;
  maxUsd: number;
  quotedSats: number;
  chargedUsd: number;
  btcUsd: number;
  invoiceRaw: string;
  credential: string;
  redeemUrl: string;
  httpMethod: string;
  body: string | null;
  headers: Record<string, string> | null;
  wrapperParams?: Record<string, unknown> | null;
  candidatesConsidered: number;
  paymentIntentId: string;
  stageTimings: Record<string, number>;
  candidateCapabilities?: string[];
  candidateSupplyTier?: string | null;
  toolSchemaHash: string;
}

function errResult(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}

async function safeVoid(billing: BillingLike, paymentIntentId: string): Promise<void> {
  try {
    await billing.void(paymentIntentId);
  } catch (err) {
    console.warn(`[invoke] billing.void(${paymentIntentId}) failed: ${(err as Error)?.message ?? String(err)}`);
  }
}

function killSwitchMessage(ks: { scope: string | null; reason: string | null }): string {
  const detail = ks.reason ? `${ks.scope ?? 'active'} (${ks.reason})` : (ks.scope ?? 'active');
  return `KILL_SWITCH_ACTIVE: spend blocked by kill switch ${detail}`;
}

function currentNowMs(deps: InvokeDeps): number {
  return deps.nowMs ? deps.nowMs() : Date.now();
}

function isTokenExpired(auth: AuthPrincipal | undefined, nowMs: number): boolean {
  return auth?.expiresAtMs !== null && auth?.expiresAtMs !== undefined && nowMs >= auth.expiresAtMs;
}

function checkCandidateCaveats(
  auth: AuthPrincipal | undefined,
  candidateCapabilities: string[] | undefined,
  candidateSupplyTier: string | null | undefined
): { ok: true } | { ok: false; code: 'CAPABILITY_DENIED' | 'TIER_DENIED'; message: string } {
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

function shouldDegradeOnRedeemError(err: unknown): boolean {
  if (!(err instanceof VendorError)) return true;
  if (err.code === 'VALIDATION_ERROR' || err.code === 'RATE_LIMITED') {
    return false;
  }
  if (
    err.code === 'UPSTREAM_HTTP_ERROR' &&
    typeof err.status === 'number' &&
    err.status >= 400 &&
    err.status < 500 &&
    err.status !== 429
  ) {
    return false;
  }
  return true;
}
// clientInfo-derived identity is a dev-mode convenience only. It is
// self-asserted, so it never names a principal when auth is required (D3) —
// there the bearer token decides and this function is not consulted.
function principalOf(mcpReq: McpReqSurface): string {
  const env = mcpReq.envelope ?? {};
  const info = (env['io.modelcontextprotocol/clientInfo'] ?? env['clientInfo']) as
    | { name?: string }
    | undefined;
  return info?.name ?? 'unknown-client';
}

function getMandate(db: Database, principal: string): { budgetUsd: number; spentUsd: number } | null {
  const row = db
    .prepare("SELECT budget_usd, spent_usd FROM mandates WHERE principal = ? AND expires_at > datetime('now')")
    .get(principal) as { budget_usd: number; spent_usd: number } | undefined;
  return row ? { budgetUsd: row.budget_usd, spentUsd: row.spent_usd } : null;
}

export function registerInvokeTool(server: McpServer, deps: InvokeDeps): void {
  const spendCapStore: SpendCapStore =
    deps.spendCapStore ??
    new SqliteSpendCapStore(deps.routerDb, {
      maxDailyRefundCount: deps.config.maxDailyRefundCount,
      maxDailyRefundUsd: deps.config.maxDailyRefundUsd,
      reservationTtlMs: deps.config.reservationTtlMs
    });
  const effectiveDeps: EffectiveInvokeDeps = { ...deps, spendCapStore };

  server.registerTool(
    'invoke',
    {
      description:
        'Acquire a capability by outcome: 402index finds a paid endpoint, quotes a firm USD price, ' +
        'asks your consent (or spends under a standing budget you granted), then pays the provider ' +
        'on its own rail and returns the result. You are charged only when the result is delivered.',
      inputSchema: invokeArgs,
      outputSchema: receiptSchema
    },
    async (args: InvokeArgs, ctx: unknown) => {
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
  );
}

// Candidate → route ladder → quote + card hold. Returns everything execution
// needs; consent (or a mandate) decides whether execution happens in this
// round trip or the next.
async function prepareJob(
  deps: EffectiveInvokeDeps,
  args: InvokeArgs,
  limits: PrincipalLimits,
  card: { payment_method: string; customer?: string | null },
  auth?: AuthPrincipal
): Promise<{ ok: true; material: Omit<JobMaterial, 'runId' | 'paymentIntentId' | 'chargedUsd'> & { quoteUsd: number; chargedUsd: number; candidateCapabilities: string[]; candidateSupplyTier: string | null } } | { ok: false; error: string }> {
  if (auth?.allowedCapabilities !== null && auth?.allowedCapabilities !== undefined && auth.allowedCapabilities.length === 0) {
    return { ok: false, error: 'CAPABILITY_DENIED: delegated token allows no capabilities' };
  }
  if (auth?.allowedTiers !== null && auth?.allowedTiers !== undefined && auth.allowedTiers.length === 0) {
    return { ok: false, error: 'TIER_DENIED: delegated token allows no supply tiers' };
  }

  const stages: Record<string, number> = {};
  let t = Date.now();
  const btcUsd = await deps.btcUsd();
  const realFloors = deps.registry
    .all()
    .filter((a) => a.movesRealFunds && a.rails.includes('l402'))
    .map((a) => a.minSats);
  const directOnly = deps.routes.length > 0 && deps.routes.every((r) => r.name === 'direct-l402');
  const effectiveMaxPriceUsd =
    limits.maxUsdPerRun !== null && limits.maxUsdPerRun !== undefined
      ? Math.min(args.max_price_usd, limits.maxUsdPerRun)
      : args.max_price_usd;
  const rawCandidates = await fetchCandidates(deps.routerDb, {
    capability: args.capability,
    maxPriceUsd: effectiveMaxPriceUsd,
    minSats: realFloors.length > 0 ? Math.min(...realFloors) : 0,
    btcUsd,
    fetchImpl: deps.fetchImpl,
    apiBase: deps.config.indexApiBase,
    provenFallbacks: deps.config.provenFallbacks,
    routeNames: deps.routes.map((r) => r.name),
    nowMs: currentNowMs(deps),
    ...(directOnly ? { protocols: ['L402'] } : {})
  });
  stages.candidates_ms = Date.now() - t;
  if (rawCandidates.length === 0) {
    return { ok: false, error: `NO_CANDIDATES: no healthy, payable endpoint matches "${args.capability}" under $${effectiveMaxPriceUsd}` };
  }

  const candidates: Candidate[] = [];
  let firstCaveatDenial: { code: 'CAPABILITY_DENIED' | 'TIER_DENIED'; message: string } | null = null;
  for (const candidate of rawCandidates) {
    const check = checkCandidateCaveats(auth, candidate.capabilities, candidate.supplyTier);
    if (check.ok) {
      candidates.push(candidate);
    } else if (!firstCaveatDenial) {
      firstCaveatDenial = check;
    }
  }
  if (candidates.length === 0 && firstCaveatDenial) {
    return { ok: false, error: `${firstCaveatDenial.code}: ${firstCaveatDenial.message}` };
  }

  const failures: string[] = [];
  const isStructuredParamsMode = args.input === undefined;
  const routableCandidates = candidates.filter((candidate) =>
    deps.routes.some((r) => r.supports(candidate) && !candidate.degradedRoutes.includes(r.name))
  );
  if (routableCandidates.length === 0) {
    return {
      ok: false,
      error: `ALL_CANDIDATES_FAILED after 0: no configured route supports any matching candidate`
    };
  }
  for (const candidate of routableCandidates.slice(0, MAX_DEAD_CANDIDATES)) {
    let upstream: UpstreamRequest;
    const isZeroCogs = candidate.resaleTier?.toLowerCase() === 'zero_cogs_public';
    if (isZeroCogs) {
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
          failures.push(`${candidate.url}: ${err.code}: ${err.message}`);
          continue;
        }
        throw err;
      }
    }
    // Single-probe memoization per (candidate, upstream) so dual-protocol direct
    // routes (direct-x402, direct-mpp, direct-l402) never double-probe POST upstreams.
    let directProbePromise: Promise<DirectProbeResult> | null = null;
    const directProbe = (): Promise<DirectProbeResult> => {
      if (!directProbePromise) {
        directProbePromise = probeDirect402(upstream, {
          fetchImpl: deps.fetchImpl,
          resolveDns: deps.resolveDns
        });
      }
      return directProbePromise;
    };
    for (const route of deps.routes.filter(
      (r) => r.supports(candidate) && !candidate.degradedRoutes.includes(r.name)
    )) {
      let quote: RouteQuote;
      t = Date.now();
      try {
        quote = await route.quote(candidate, upstream, {
          fetchImpl: deps.fetchImpl,
          directProbe,
          nowMs: () => currentNowMs(deps)
        });
      } catch (err) {
        failures.push(`${candidate.url} via ${route.name}: ${(err as Error).message}`);
        continue; // a dead or drifted route is stale data, not a bug — next route
      }
      stages.quote_ms = (stages.quote_ms ?? 0) + (Date.now() - t);

      const pr = quote.paymentRequest;
      const adapter = deps.registry.select(pr);
      if (!adapter) {
        failures.push(
          pr.amountSats !== null
            ? `${candidate.url} via ${route.name}: firm quote ${pr.amountSats} sats is under the settlement floor (no adapter can settle it)`
            : `${candidate.url} via ${route.name}: no funded settlement adapter configured for rail ${pr.rail}`
        );
        continue;
      }
      if (!adapter.movesRealFunds && pr.rail !== 'reseller' && adapter.name !== 'mock') {
        failures.push(`${candidate.url} via ${route.name}: rail ${pr.rail} is designed but unfunded`);
        continue;
      }
      const quoteUsd =
        typeof pr.amountUsd === 'number' && Number.isFinite(pr.amountUsd)
          ? pr.amountUsd
          : pr.amountSats !== null
            ? Math.round((pr.amountSats / 1e8) * btcUsd * 100) / 100
            : NaN;
      const chargedUsd = Math.max(quoteUsd, MIN_CHARGE_USD);
      if (!(chargedUsd <= args.max_price_usd)) {
        failures.push(`${candidate.url} via ${route.name}: firm quote $${chargedUsd} exceeds budget $${args.max_price_usd}`);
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
        deps.guards.checkJob(pr.amountSats ?? 0, limits);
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
        requestShape: !isZeroCogs && isStructuredParamsMode ? 'schema_params_v1' : undefined
      });
      return {
        ok: true,
        material: {
          serviceId: candidate.id,
          upstream: candidate.url,
          route: quote.route,
          rail: pr.rail,
          network: pr.network,
          asset: pr.asset,
          amount: pr.amount,
          amountSats: pr.amountSats,
          amountUsd: pr.amountUsd ?? null,
          payTo: pr.payTo ?? null,
          expiresAt: pr.expiresAt ?? null,
          maxUsd: effectiveMaxPriceUsd,
          quotedSats: pr.amountSats ?? 0,
          quoteUsd,
          chargedUsd,
          btcUsd,
          invoiceRaw: pr.raw,
          credential: pr.credential,
          redeemUrl: quote.redeemUrl,
          httpMethod: quote.httpMethod,
          body: quote.body ?? null,
          headers: quote.headers ?? null,
          wrapperParams: quote.wrapperParams ?? quote.params ?? null,
          candidatesConsidered: candidates.length,
          stageTimings: stages,
          candidateCapabilities: candidate.capabilities ?? [],
          candidateSupplyTier: candidate.supplyTier ?? null,
          toolSchemaHash
        }
      };
    }
  }
  return { ok: false, error: `ALL_CANDIDATES_FAILED after ${failures.length}: ${failures.join(' | ')}` };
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

  console.log(`[invoke] cold call from "${principal}": ${args.capability} (max $${args.max_price_usd})`);
  const cardStmt = deps.routerDb.prepare('SELECT payment_method, customer FROM cards WHERE principal = ?');
  let card = cardStmt.get(principal) as { payment_method: string; customer?: string | null } | undefined;
  if (!card && deps.registration) {
    // the agent may be retrying after the human finished the hosted Checkout
    try {
      if (await deps.registration.completeIfRegistered(principal)) {
        card = cardStmt.get(principal) as { payment_method: string; customer?: string | null } | undefined;
      }
    } catch (err) {
      return errResult(`REGISTRATION_CHECK_FAILED: ${(err as Error).message}`);
    }
  }
  if (!card) {
    if (!deps.registration) {
      return errResult('REGISTRATION_UNAVAILABLE: no card on file and no registration flow configured');
    }
    let url: string;
    try {
      url = await deps.registration.checkoutUrlFor(principal);
    } catch (err) {
      return errResult(`REGISTRATION_UNAVAILABLE: ${(err as Error).message}`);
    }
    return inputRequired({
      inputRequests: {
        register: inputRequired.elicitUrl({
          message:
            'No card on file for this agent. Register a card once at this Stripe Checkout page, then retry — ' +
            'future invocations can run with zero interruptions under a standing budget.',
          url
        })
      }
    });
  }

  const prepared = await prepareJob(deps, args, limits, card, auth);
  if (!prepared.ok) return errResult(prepared.error);
  const m = prepared.material;

  if (isTokenExpired(auth, currentNowMs(deps))) {
    return errResult('TOKEN_EXPIRED: delegated token expired before authorization');
  }
  if (isCredentialRevoked(deps.routerDb, auth)) {
    return errResult('TOKEN_REVOKED: credential revoked before authorization');
  }

  const mandate = getMandate(deps.routerDb, principal);
  const willMandate = Boolean(mandate && mandate.budgetUsd - mandate.spentUsd >= m.chargedUsd);
  const redeemTimeoutMs = deps.redeemTimeoutMs ?? DEFAULT_REDEEM_TIMEOUT_MS;
  const baseTtlMs = deps.config.reservationTtlMs ?? 300_000;
  const reserveTtlMs = willMandate
    ? Math.max(baseTtlMs, redeemTimeoutMs + 60_000)
    : Math.max(baseTtlMs, deps.config.stateTtlSeconds * 1000);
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
      ttlMs: reserveTtlMs
    });
  } catch (err) {
    if (err instanceof GuardError) return errResult(`${err.code}: ${err.message}`);
    throw err;
  }

  const authStart = Date.now();
  let billingAuth: { paymentIntentId: string; chargedUsd: number };
  try {
    billingAuth = await deps.billing.authorize(m.quoteUsd, {
      paymentMethod: card.payment_method,
      customer: card.customer ?? undefined
    });
  } catch (err) {
    await deps.spendCapStore
      .release({ runId, refundReason: null, refundedUsd: 0, nowMs: currentNowMs(deps) })
      .catch(() => {});
    throw err;
  }
  m.stageTimings.authorize_ms = Date.now() - authStart;

  // A standing budget the agent granted earlier covers this charge: execute
  // in THIS round trip. No interruption — this is the TTFP kill shot.
  if (willMandate) {
    return executeJob(
      deps,
      { ...m, runId, paymentIntentId: billingAuth.paymentIntentId },
      { principal, limits, mandated: true, auth }
    );
  }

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
      quotedUsd: m.chargedUsd,
      paymentIntentId: billingAuth.paymentIntentId,
      issuedAt: Math.floor(currentNowMs(deps) / 1000),
      ttlSeconds: deps.config.stateTtlSeconds,
      nonce,
      vkId: auth?.vkId ?? null,
      candidateCapabilities: m.candidateCapabilities,
      candidateSupplyTier: m.candidateSupplyTier,
      toolSchemaHash: m.toolSchemaHash
    };
    deps.routerDb
      .prepare(
        `INSERT INTO pending_jobs
           (nonce, invoice, token, wrapped_url, http_method, body, candidates_considered,
            route, rail, network, btc_usd, stage_timings,
            vk_id, charged_usd, candidate_capabilities, candidate_supply_tier, tool_schema_hash,
            asset, amount, amount_usd, pay_to, expires_at, headers_json, wrapper_params_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        nonce, m.invoiceRaw, m.credential, m.redeemUrl, m.httpMethod, m.body,
        m.candidatesConsidered, m.route, m.rail, m.network, m.btcUsd,
        JSON.stringify(m.stageTimings),
        auth?.vkId ?? null,
        m.chargedUsd,
        JSON.stringify(m.candidateCapabilities),
        m.candidateSupplyTier,
        m.toolSchemaHash,
        m.asset,
        m.amount,
        m.amountUsd,
        m.payTo,
        m.expiresAt,
        m.headers ? JSON.stringify(m.headers) : null,
        m.wrapperParams ? JSON.stringify(m.wrapperParams) : null
      );
    blob = mintState(deps.config.stateKeyHex, payload);
  } catch (err) {
    try {
      deps.routerDb.prepare('DELETE FROM pending_jobs WHERE nonce = ?').run(nonce);
    } catch {
      // ignore cleanup error
    }
    await safeVoid(deps.billing, billingAuth.paymentIntentId);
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
        message:
          `$${m.chargedUsd.toFixed(2)} — ${host}, ${via}. Approve? ` +
          'Optionally grant a standing budget (standing_budget_usd, standing_budget_days) to skip this question under it.',
        requestedSchema: {
          type: 'object',
          properties: {
            approve: { type: 'boolean' },
            standing_budget_usd: { type: 'number' },
            standing_budget_days: { type: 'number' }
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
    await safeVoid(deps.billing, payload.paymentIntentId);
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
    return abortBeforeExecute(`${killSwitchMessage(retryKs)} — hold voided, you were charged $0.`);
  }
  if (isCredentialRevoked(deps.routerDb, auth)) {
    return abortBeforeExecute('TOKEN_REVOKED: credential has been revoked — hold voided, you were charged $0.');
  }

  const consent = mcpReq.inputResponses?.['consent'] as
    | { action?: string; content?: { approve?: unknown; standing_budget_usd?: unknown; standing_budget_days?: unknown } }
    | undefined;
  const approved = consent?.action === 'accept' && consent.content?.approve === true;
  if (!approved) {
    return abortBeforeExecute('Consent declined — the card hold was voided and you were charged $0.');
  }

  if (auth?.authKind === 'vk_macaroon' && consent?.content?.standing_budget_usd !== undefined) {
    return abortBeforeExecute(
      'MANDATE_DENIED: delegated tokens cannot create or modify standing mandates — hold voided, you were charged $0.'
    );
  }

  const job = deps.routerDb
    .prepare(
      `SELECT invoice, token, wrapped_url, http_method, body, candidates_considered,
              route, rail, network, btc_usd, stage_timings, created_at,
              vk_id, charged_usd, candidate_capabilities, candidate_supply_tier, tool_schema_hash,
              asset, amount, amount_usd, pay_to, expires_at, headers_json, wrapper_params_json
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
        tool_schema_hash: string | null;
        asset: string | null; amount: string | null; amount_usd: number | null;
        pay_to: string | null; expires_at: number | null;
        headers_json: string | null; wrapper_params_json: string | null;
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
  const caveatCheck = checkCandidateCaveats(auth, boundCaps, boundTier);
  if (!caveatCheck.ok) {
    return abortBeforeExecute(`${caveatCheck.code}: ${caveatCheck.message} — hold voided, you were charged $0.`);
  }

  const redeemTimeoutMs = deps.redeemTimeoutMs ?? DEFAULT_REDEEM_TIMEOUT_MS;
  const baseTtlMs = deps.config.reservationTtlMs ?? 300_000;
  try {
    await deps.spendCapStore.extendReservation({
      runId,
      principal,
      vkId: auth?.vkId ?? null,
      amountUsd: payload.quotedUsd,
      maxPerRunUsd: limits.maxUsdPerRun ?? null,
      maxDailyUsd: limits.maxUsdDaily ?? null,
      nowMs: currentNowMs(deps),
      ttlMs: Math.max(baseTtlMs, redeemTimeoutMs + 60_000)
    });
  } catch (err) {
    if (err instanceof GuardError) {
      return abortBeforeExecute(`${err.code}: ${err.message} — hold voided, you were charged $0.`);
    }
    await abortBeforeExecute('SPEND_CAP_ERROR: failed to extend spend reservation — hold voided, you were charged $0.');
    throw err;
  }

  const budgetUsd = Number(consent?.content?.standing_budget_usd);
  if (Number.isFinite(budgetUsd) && budgetUsd > 0) {
    const days = Math.max(1, Number(consent?.content?.standing_budget_days) || 7);
    deps.routerDb
      .prepare(
        `INSERT INTO mandates (principal, budget_usd, spent_usd, expires_at)
         VALUES (?, ?, 0, datetime('now', ?))
         ON CONFLICT(principal) DO UPDATE SET budget_usd = excluded.budget_usd,
           spent_usd = 0, expires_at = excluded.expires_at, created_at = datetime('now')`
      )
      .run(principal, budgetUsd, `+${days} days`);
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

  return executeJob(
    deps,
    {
      runId,
      serviceId: payload.serviceId,
      upstream: payload.upstream,
      route: effectiveRoute,
      rail: effectiveRail,
      network: job.network ?? 'lightning',
      asset: job.asset ?? 'BTC',
      amount: job.amount ?? String(payload.quotedSats),
      amountSats: effectiveRail === 'x402' || effectiveRail === 'mpp' ? null : payload.quotedSats,
      amountUsd: job.amount_usd ?? null,
      payTo: job.pay_to ?? null,
      expiresAt: typeof job.expires_at === 'number' && Number.isFinite(job.expires_at) ? job.expires_at : null,
      maxUsd: effectiveMaxPriceUsd,
      quotedSats: payload.quotedSats,
      chargedUsd: payload.quotedUsd,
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
      toolSchemaHash
    },
    { principal, limits, mandated: false, auth }
  );
}

// Settlement → redemption → capture, with the two-phase ledger write and the
// guarantee: any failure past this point voids the hold and the agent pays $0.
async function executeJob(
  deps: EffectiveInvokeDeps,
  m: JobMaterial,
  opts: { principal: string; limits: PrincipalLimits; mandated: boolean; auth?: AuthPrincipal }
) {
  let reservationFinalized = false;
  const abortBeforeSettlement = async (reasonText: string) => {
    await safeVoid(deps.billing, m.paymentIntentId);
    await deps.spendCapStore
      .release({ runId: m.runId, refundReason: null, refundedUsd: 0, nowMs: currentNowMs(deps) })
      .catch(() => {});
    reservationFinalized = true;
    return errResult(reasonText);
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
      deps.guards.checkJob(m.quotedSats, opts.limits);
    } catch (err) {
      if (err instanceof GuardError) {
        return await abortBeforeSettlement(`${err.code}: ${err.message} — hold voided, you were charged $0.`);
      }
      throw err;
    }

    const pr: PaymentRequest = {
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
    const adapter = deps.registry.select(pr);
    if (!adapter) {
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

    const started = Date.now();
    let settlement: Settlement;
    let t = Date.now();
    try {
      settlement = await adapter.pay(pr, {
        maxSats: deps.config.maxSatsPerJob,
        maxUsd: m.maxUsd,
        nowMs: currentNowMs(deps)
      });
    } catch (err) {
      const detail = err instanceof SettlementError ? `${err.code}: ${err.message}` : (err as Error).message;
      return await abortBeforeSettlement(`SETTLEMENT_FAILED (${detail}) — hold voided, you were charged $0.`);
    }
    m.stageTimings.settle_ms = Date.now() - t;

    // first ledger write: the money has left the wallet (or a zero-COGS reseller
    // delivery is underway and must emit a #439 Merkle receipt), outcome unknown.
    // Never write raw x402/MPP signed authorization credentials into upstream_payment_proof;
    // only validated on-chain tx hashes (push-mode settlement.txHash or post-redeem receipt headers).
    const initialPaymentProof =
      m.rail === 'x402' || m.rail === 'mpp'
        ? settlement.txHash
          ? deriveUpstreamPaymentProof({ proof: settlement.txHash, proofKind: 'txhash' })
          : null
        : deriveUpstreamPaymentProof(settlement);

    let ledgerId: number | null = null;
    if (adapter.movesRealFunds || pr.rail === 'reseller') {
      ledgerId = deps.ledger.recordSettlement({
        principal: opts.principal,
        vkId: opts.limits.vkId ?? null,
        serviceId: m.serviceId,
        upstream: m.upstream,
        rail: m.rail,
        network: m.network,
        route: m.route,
        adapter: adapter.name,
        quotedSats: m.quotedSats,
        settledSats: settlement.paidSats,
        feeSats: settlement.feeSats,
        chargedUsd: m.chargedUsd,
        btcUsd: m.btcUsd,
        paymentIntent: m.paymentIntentId,
        jobNonce: null,
        upstreamPaymentProof: initialPaymentProof,
        toolSchemaHash: m.toolSchemaHash
      });
    }

    // Paid L402 credentials are bearer assets — persist BEFORE redeeming so a
    // failed delivery never destroys an asset we bought. Restrict strictly to
    // m.rail === 'l402' so recovery.ts never replays x402/MPP authorizations or
    // zero-COGS reseller slugs after voiding Stripe holds.
    let credentialId: number | null = null;
    if (m.rail === 'l402') {
      credentialId = deps.credentials.record({
        ledgerId,
        serviceId: m.serviceId,
        upstream: m.upstream,
        route: m.route,
        redeemUrl: m.redeemUrl,
        httpMethod: m.httpMethod,
        body: m.body,
        headers: m.headers,
        credential: m.credential,
        proof: settlement.proof,
        settledSats: settlement.paidSats + settlement.feeSats
      });
    }

    const route = deps.routes.find((r) => r.name === m.route);
    let text: string | undefined;
    let failure: string | undefined;
    let degradeCandidate = true;
    let postRedeemProof: string | null = null;
    t = Date.now();
    if (!route) {
      failure = `route "${m.route}" is not configured`;
    } else {
      try {
        const upstreamRes = await route.redeem(
          {
            redeem_url: m.redeemUrl,
            http_method: m.httpMethod,
            body: m.body,
            credential: m.credential,
            headers: m.headers,
            wrapper_params: m.wrapperParams ?? null
          },
          { proof: settlement.proof },
          { timeoutMs: deps.redeemTimeoutMs ?? DEFAULT_REDEEM_TIMEOUT_MS, fetchImpl: deps.fetchImpl }
        );
        if (m.rail === 'x402') {
          const txHash = extractX402SettlementTxHash(upstreamRes.headers);
          if (txHash) {
            postRedeemProof = deriveUpstreamPaymentProof({ proof: txHash, proofKind: 'txhash' });
          }
        } else if (m.rail === 'mpp') {
          const txHash = extractMppReceiptTxHash(upstreamRes.headers);
          if (txHash) {
            postRedeemProof = deriveUpstreamPaymentProof({ proof: txHash, proofKind: 'txhash' });
          }
        }
        if (!upstreamRes.ok) {
          failure = `upstream returned ${upstreamRes.status}`;
        } else {
          const validated = await readAndValidateResponse(upstreamRes);
          if (!validated.ok) {
            failure = validated.code;
            degradeCandidate = !validated.isClientInputError;
          } else {
            text = validated.text;
          }
        }
      } catch (err) {
        degradeCandidate = shouldDegradeOnRedeemError(err);
        failure = err instanceof VendorError ? err.message : `upstream unreachable: ${(err as Error).message}`;
      }
    }
    m.stageTimings.redeem_ms = Date.now() - t;

    if (failure || text === undefined) {
      await safeVoid(deps.billing, m.paymentIntentId);
      if (degradeCandidate) {
        recordDegradedCandidate(deps.routerDb, {
          serviceId: m.serviceId,
          route: m.route,
          reason: failure ?? 'unknown',
          nowMs: currentNowMs(deps)
        });
      }
      let failedReceiptSummary: AppendedReceiptSummary | null = null;
      if (ledgerId !== null) {
        failedReceiptSummary = deps.ledger.recordDelivery(ledgerId, {
          delivered: false,
          latencyMs: Date.now() - started,
          failureReason: failure,
          stageTimings: m.stageTimings,
          upstreamPaymentProof: postRedeemProof
        });
      }
      if (credentialId !== null) {
        deps.credentials.recordAttempt(credentialId, failure ?? 'unknown');
      }
      await deps.spendCapStore.release({
        runId: m.runId,
        refundReason: failure ?? 'upstream_failed',
        refundedUsd: m.chargedUsd,
        nowMs: currentNowMs(deps)
      });
      reservationFinalized = true;
      const failText =
        `UPSTREAM_FAILED (${failure}) — card hold ${m.paymentIntentId} was voided and you were charged $0.` +
        (degradeCandidate
          ? credentialId !== null
            ? ' The candidate was marked degraded; the paid credential is retained for retry.'
            : ' The candidate was marked degraded.'
          : '');
      return {
        content: [{ type: 'text' as const, text: failText }],
        isError: true,
        ...(failedReceiptSummary ? { _meta: { 'io.402index/receipt': { receipt: failedReceiptSummary } } } : {})
      };
    }

    t = Date.now();
    await deps.billing.capture(m.paymentIntentId);
    m.stageTimings.capture_ms = Date.now() - t;
    await deps.spendCapStore.commit({
      runId: m.runId,
      actualUsd: m.chargedUsd,
      nowMs: currentNowMs(deps)
    });
    reservationFinalized = true;

    m.stageTimings.total_ms = Object.entries(m.stageTimings)
      .filter(([k]) => k !== 'consent_wait_ms' && k !== 'total_ms')
      .reduce((sum, [, v]) => sum + v, 0);

    if (opts.mandated || getMandate(deps.routerDb, opts.principal)) {
      deps.routerDb
        .prepare('UPDATE mandates SET spent_usd = spent_usd + ? WHERE principal = ?')
        .run(m.chargedUsd, opts.principal);
    }
    let receiptSummary: AppendedReceiptSummary | null = null;
    if (ledgerId !== null) {
      receiptSummary = deps.ledger.recordDelivery(ledgerId, {
        delivered: true,
        latencyMs: Date.now() - started,
        stageTimings: m.stageTimings,
        upstreamPaymentProof: postRedeemProof
      });
    }
    if (credentialId !== null) {
      deps.credentials.markRedeemed(credentialId);
    }
    clearDegradedCandidate(deps.routerDb, m.serviceId, m.route);

    const receipt = {
      upstream: m.upstream,
      rail: m.rail,
      route: m.route,
      paid_sats: settlement.paidSats,
      charged_usd: m.chargedUsd,
      payment_intent: m.paymentIntentId,
      latency_ms: Date.now() - started,
      candidates_considered: m.candidatesConsidered,
      mandated: opts.mandated,
      stage_timings: m.stageTimings,
      ...(receiptSummary ? { receipt: receiptSummary } : {})
    };
    const receiptLine =
      `Receipt: charged $${m.chargedUsd.toFixed(2)} for ${settlement.paidSats} sats to ` +
      `${new URL(m.upstream).host} via ${m.route}` +
      `${opts.mandated ? ' under your standing budget' : ''} — delivered in ${(receipt.latency_ms / 1000).toFixed(1)}s.`;
    return {
      content: [
        { type: 'text' as const, text },
        { type: 'text' as const, text: receiptLine }
      ],
      structuredContent: receipt,
      _meta: { 'io.402index/receipt': receipt }
    };
  } finally {
    if (!reservationFinalized) {
      await deps.spendCapStore
        .release({ runId: m.runId, refundReason: null, refundedUsd: 0, nowMs: currentNowMs(deps) })
        .catch(() => {});
    }
  }
}
