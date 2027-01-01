import { createHmac } from 'node:crypto';
import Stripe from 'stripe';
import type { Database } from 'better-sqlite3';
import type { PaymentRequest } from '../settlement/index.js';
import { toCapabilitySlug } from '../quote.js';
import type { BillingLedger } from './ledger.js';
import { isLiveStripeKey } from './stripe-plans.js';

export const TRIAL_PAID_GRANT_MICROS = 250_000; // $0.25
export const TRIAL_ZERO_COGS_GRANT_MICROS = 750_000; // $0.75
export const TRIAL_PAID_MAX_PRICE_MICROS = 50_000; // $0.05/call
export const GITHUB_MIN_ACCOUNT_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export const PAID_TRIAL_ALLOWED_CAPABILITIES = new Set<string>([
  'web-search',
  'web-scraping',
  'financial-filings',
  'onchain-data',
  'enrichment',
  'doc-parse',
  'compliance-kyb',
  'finance-pricing',
  'data-api',
  'utilities',
  'weather-geo',
  'protocol-tooling',
  'token-security',
  'compliance-payments',
  'domain-intel',
  'fact-verification',
  'web-seo-audit',
  'ai-security',
  'compliance-sanctions',
  'social-news',
  'web-monitoring',
  'text-nlp',
  'prediction-markets'
]);

export const PAID_TRIAL_EXCLUDED_CAPABILITIES = new Set<string>([
  'ai-inference',
  'media-gen',
  'voice-speech',
  'sms-phone',
  'agent-email',
  'cloud-browser',
  'code-sandbox'
]);

export const PAID_TRIAL_EXCLUDED_HOST_LABELS = new Set<string>([
  'anthropic',
  'openai',
  'openrouter',
  'mistral',
  'deepseek',
  'grok',
  'groq',
  'perplexity',
  'sats4ai',
  'fal',
  'replicate',
  'suno',
  'heygen',
  'elevenlabs',
  'stability-ai',
  'stablestudio',
  'fish-audio',
  'microsoft-ai',
  'assemblyai'
]);

const EXCLUDED_PATH_SEGMENT_RE =
  /(?:^|\/)(?:chat\/completions|chat|completions|responses|messages|answers|ask_heurist|images\/generations|videos\/generations)(?:\/|$)/i;
const EXCLUDED_GENERATE_PATH_RE = /\/generate-/i;
const SETUP_INTENT_ID_RE = /^seti_[A-Za-z0-9_]{1,120}$/;

export interface PaidTrialCandidateInput {
  url: string;
  capabilities?: string[] | null;
  supplyTier?: string | null;
  resaleTier?: string | null;
}

export interface PaidTrialPolicyDecision {
  allowed: boolean;
  reason: string | null;
}

export function isPaidTrialCandidateAllowed(candidate: PaidTrialCandidateInput): PaidTrialPolicyDecision {
  const resaleTier = typeof candidate.resaleTier === 'string' ? candidate.resaleTier.trim().toLowerCase() : null;
  const supplyTier = typeof candidate.supplyTier === 'string' ? candidate.supplyTier.trim().toLowerCase() : null;

  if (resaleTier === 'zero_cogs_public') {
    return { allowed: false, reason: 'zero_cogs_public endpoints use the zero_cogs_trial bucket' };
  }
  if (supplyTier !== 'tier1_curated' && resaleTier !== 'commercial_wholesale') {
    return { allowed: false, reason: 'paid trial is limited to curated tier1_curated or commercial_wholesale endpoints' };
  }

  const rawCaps = Array.isArray(candidate.capabilities) ? candidate.capabilities : [];
  const normalizedCaps = rawCaps
    .filter((c): c is string => typeof c === 'string')
    .map((c) => toCapabilitySlug(c))
    .filter((c) => c.length > 0);
  if (normalizedCaps.length === 0) {
    return { allowed: false, reason: 'candidate has no declared capabilities' };
  }
  for (const cap of normalizedCaps) {
    if (PAID_TRIAL_EXCLUDED_CAPABILITIES.has(cap)) {
      return { allowed: false, reason: `capability "${cap}" is excluded from paid trial` };
    }
  }
  if (!normalizedCaps.some((cap) => PAID_TRIAL_ALLOWED_CAPABILITIES.has(cap))) {
    return { allowed: false, reason: 'candidate capabilities are not in the paid-trial allowlist' };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(candidate.url);
  } catch {
    return { allowed: false, reason: 'candidate URL is invalid' };
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return { allowed: false, reason: 'candidate URL scheme must be http or https' };
  }

  const hostname = parsedUrl.hostname.toLowerCase();
  const labels = hostname.split('.').filter(Boolean);
  for (const label of labels) {
    if (PAID_TRIAL_EXCLUDED_HOST_LABELS.has(label)) {
      return { allowed: false, reason: `host "${hostname}" is excluded from paid trial` };
    }
  }

  const pathname = parsedUrl.pathname.toLowerCase();
  if (hostname === 'api.messari.io' && (pathname === '/ai' || pathname.startsWith('/ai/'))) {
    return { allowed: false, reason: 'Messari AI chat endpoint is excluded from paid trial' };
  }
  if (EXCLUDED_PATH_SEGMENT_RE.test(pathname) || EXCLUDED_GENERATE_PATH_RE.test(pathname)) {
    return { allowed: false, reason: `path "${parsedUrl.pathname}" is excluded from paid trial` };
  }

  return { allowed: true, reason: null };
}

export function evaluatePaidTrialEndpoint(params: {
  candidate: PaidTrialCandidateInput;
  paymentRequest?: PaymentRequest;
  buyerPriceMicros: number;
  cogsMicros: number;
}): PaidTrialPolicyDecision {
  if (
    params.paymentRequest &&
    params.paymentRequest.rail === 'reseller' &&
    params.paymentRequest.network === 'zero-cogs'
  ) {
    return { allowed: false, reason: 'zero-cogs reseller quote uses zero_cogs_trial bucket' };
  }

  const staticCheck = isPaidTrialCandidateAllowed(params.candidate);
  if (!staticCheck.allowed) return staticCheck;

  if (
    typeof params.buyerPriceMicros !== 'number' ||
    !Number.isSafeInteger(params.buyerPriceMicros) ||
    params.buyerPriceMicros <= 0 ||
    params.buyerPriceMicros > TRIAL_PAID_MAX_PRICE_MICROS
  ) {
    return {
      allowed: false,
      reason: `firm quote price exceeds the $${(TRIAL_PAID_MAX_PRICE_MICROS / 1_000_000).toFixed(2)} paid-trial per-call cap`
    };
  }
  if (
    typeof params.cogsMicros !== 'number' ||
    !Number.isSafeInteger(params.cogsMicros) ||
    params.cogsMicros < 0 ||
    params.cogsMicros > TRIAL_PAID_MAX_PRICE_MICROS
  ) {
    return {
      allowed: false,
      reason: `wholesale COGS exceeds the $${(TRIAL_PAID_MAX_PRICE_MICROS / 1_000_000).toFixed(2)} paid-trial per-call cap`
    };
  }

  return { allowed: true, reason: null };
}

export interface ParsedGithubProfile {
  createdAtMs: number | null;
  publicRepos: number | null;
  publicGists: number | null;
  hasPublicEvents: number | null; // 0 | 1 | null
  accountType: string | null;
}

export function parseGithubProfile(raw: unknown): ParsedGithubProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  let createdAtMs: number | null = null;
  if (typeof obj.created_at === 'string' && obj.created_at.trim().length > 0) {
    const parsed = Date.parse(obj.created_at.trim());
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      createdAtMs = parsed;
    }
  } else if (typeof obj.created_at_ms === 'number' && Number.isSafeInteger(obj.created_at_ms) && obj.created_at_ms > 0) {
    createdAtMs = obj.created_at_ms;
  }

  const publicRepos =
    typeof obj.public_repos === 'number' && Number.isSafeInteger(obj.public_repos) && obj.public_repos >= 0
      ? obj.public_repos
      : null;

  const publicGists =
    typeof obj.public_gists === 'number' && Number.isSafeInteger(obj.public_gists) && obj.public_gists >= 0
      ? obj.public_gists
      : null;

  const hasPublicEvents =
    typeof obj.has_public_events === 'boolean' ? (obj.has_public_events ? 1 : 0) : null;

  const accountType =
    typeof obj.type === 'string' && obj.type.trim().length > 0
      ? obj.type.trim().slice(0, 64)
      : null;

  return {
    createdAtMs,
    publicRepos,
    publicGists,
    hasPublicEvents,
    accountType
  };
}

export function computeTrialDedupHmac(
  pepper: string,
  method: 'github' | 'stripe_setup_intent' | 'beta_invite' | 'provider_domain',
  subject: string
): string {
  const cleanPepper = typeof pepper === 'string' ? pepper.trim() : '';
  if (cleanPepper.length === 0) {
    throw new Error('TRIAL_DEDUP_PEPPER is not configured');
  }
  const cleanSubject = typeof subject === 'string' ? subject.trim() : '';
  if (cleanSubject.length === 0) {
    throw new Error('Trial dedup subject must be non-empty');
  }
  return createHmac('sha256', cleanPepper)
    .update(`${method}:${cleanSubject}`, 'utf8')
    .digest('hex');
}

export type GithubEligibilityResult =
  | { eligible: true }
  | { eligible: false; code: string; reason: string };

export function evaluateGithubProfileInRam(
  githubId: string,
  profile: ParsedGithubProfile | null,
  nowMs: number
): GithubEligibilityResult {
  if (!githubId || githubId.trim().length === 0) {
    return {
      eligible: false,
      code: 'GITHUB_NOT_LINKED',
      reason: 'Sign in with an eligible GitHub account (30+ days old with public activity) to claim the $1.00 free trial.'
    };
  }
  if (!profile || profile.accountType !== 'User') {
    return {
      eligible: false,
      code: 'GITHUB_ACCOUNT_TYPE_INELIGIBLE',
      reason: 'Only personal GitHub User accounts are eligible for the automatic free trial.'
    };
  }
  if (
    typeof profile.createdAtMs !== 'number' ||
    !Number.isSafeInteger(profile.createdAtMs) ||
    profile.createdAtMs <= 0 ||
    profile.createdAtMs > nowMs
  ) {
    return {
      eligible: false,
      code: 'GITHUB_CREATED_AT_INVALID',
      reason: 'GitHub account creation timestamp is missing or invalid.'
    };
  }
  if (nowMs - profile.createdAtMs < GITHUB_MIN_ACCOUNT_AGE_MS) {
    return {
      eligible: false,
      code: 'GITHUB_ACCOUNT_TOO_NEW',
      reason: 'GitHub account must be at least 30 days old to claim the automatic free trial.'
    };
  }
  const hasRepos = typeof profile.publicRepos === 'number' && profile.publicRepos > 0;
  const hasGists = typeof profile.publicGists === 'number' && profile.publicGists > 0;
  const hasEvents = profile.hasPublicEvents === 1;
  if (!hasRepos && !hasGists && !hasEvents) {
    return {
      eligible: false,
      code: 'GITHUB_NO_PUBLIC_ACTIVITY',
      reason: 'GitHub account must have at least one public repository, public gist, or recent public activity.'
    };
  }
  return { eligible: true };
}

export interface TrialSetupIntentStripeLike {
  setupIntents: {
    retrieve(
      id: string,
      params?: { expand?: string[] }
    ): Promise<{
      id: string;
      livemode?: boolean;
      status?: string;
      metadata?: Record<string, string> | null;
      payment_method?:
        | string
        | {
            id?: string;
            type?: string;
            card?: { fingerprint?: string | null } | null;
          }
        | null;
    }>;
  };
  paymentMethods?: {
    retrieve(id: string): Promise<{
      id: string;
      type?: string;
      card?: { fingerprint?: string | null } | null;
    }>;
  };
}

export interface TrialGrantRecord {
  grant_id: number;
  account_id: string;
  grant_method: 'github' | 'stripe_setup_intent' | 'beta_invite' | 'provider_domain';
  dedup_hmac: string | null;
  paid_trial_micros: number;
  zero_cogs_trial_micros: number;
  beta_paid_micros: number;
  max_price_micros: number | null;
  excluded_host: string | null;
  ref_id: string;
  granted_at_ms: number;
}

export type TrialClaimResult =
  | {
      ok: true;
      granted: boolean;
      idempotent: boolean;
      grant: TrialGrantRecord;
      balance: {
        account_id: string;
        paid_micros: number;
        beta_paid_micros: number;
        trial_paid_micros: number;
        trial_zero_cogs_micros: number;
        total_micros: number;
      };
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
    };

export interface AccountTrialStatus {
  granted: boolean;
  granted_at_ms: number | null;
  grant_method: string | null;
  paid_trial_grant_micros: number;
  zero_cogs_trial_grant_micros: number;
  beta_paid_micros: number;
  max_price_micros: number | null;
  excluded_host: string | null;
  paid_trial_max_price_micros: number;
  daily_cogs_cap_reached: boolean;
  daily_cogs_cap_usd: number | null;
}

export interface TrialFaucetOptions {
  billingLedger: BillingLedger;
  stripeLiveBillingEnabled: boolean;
  stripeSecretKey: string;
  stripeImpl?: TrialSetupIntentStripeLike;
  trialDailyCogsCapUsd: number;
  trialDedupPepper: string;
  nowMs?: () => number;
}

interface AccountRowMinimal {
  account_id: string;
  frozen_at_ms: number | null;
  frozen_reason: string | null;
}

export function createTrialFaucet(db: Database, opts: TrialFaucetOptions) {
  const currentNowMs = () => (opts.nowMs ? opts.nowMs() : Date.now());
  const dedupPepper = typeof opts.trialDedupPepper === 'string' ? opts.trialDedupPepper.trim() : '';

  let cachedStripe: TrialSetupIntentStripeLike | null = opts.stripeImpl ?? null;
  function getLiveStripeClient(): TrialSetupIntentStripeLike | null {
    if (opts.stripeLiveBillingEnabled !== true) return null;
    const key = typeof opts.stripeSecretKey === 'string' ? opts.stripeSecretKey.trim() : '';
    if (!isLiveStripeKey(key)) return null;
    if (cachedStripe) return cachedStripe;
    cachedStripe = new Stripe(key) as unknown as TrialSetupIntentStripeLike;
    return cachedStripe;
  }

  const stmtGetAccount = db.prepare(
    'SELECT account_id, frozen_at_ms, frozen_reason FROM accounts WHERE account_id = ?'
  );
  const stmtFindGrantByAccount = db.prepare('SELECT * FROM trial_grants WHERE account_id = ?');
  const stmtFindGrantByDedupHmac = db.prepare('SELECT * FROM trial_grants WHERE dedup_hmac = ?');
  const stmtInsertGrant = db.prepare(
    `INSERT INTO trial_grants
      (account_id, grant_method, dedup_hmac, paid_trial_micros, zero_cogs_trial_micros,
       beta_paid_micros, max_price_micros, excluded_host, ref_id, granted_at_ms)
     VALUES (?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?)`
  );
  const stmtEnsureBalance = db.prepare(
    `INSERT INTO account_balances (account_id, paid_micros, trial_paid_micros, trial_zero_cogs_micros)
     VALUES (?, 0, 0, 0)
     ON CONFLICT(account_id) DO NOTHING`
  );
  const stmtCreditTrialBuckets = db.prepare(
    `UPDATE account_balances
     SET trial_paid_micros = trial_paid_micros + ?,
         trial_zero_cogs_micros = trial_zero_cogs_micros + ?,
         updated_at = datetime('now')
     WHERE account_id = ?`
  );
  const stmtGetBalanceRow = db.prepare(
    'SELECT account_id, paid_micros, beta_paid_micros, trial_paid_micros, trial_zero_cogs_micros FROM account_balances WHERE account_id = ?'
  );
  const stmtInsertLedgerEntry = db.prepare(
    `INSERT INTO billing_ledger_entries (account_id, kind, bucket, amount_micros, ref_id, created_at_ms)
     VALUES (?, 'trial_grant', ?, ?, ?, ?)`
  );

  function serializeBalRow(accountId: string) {
    const row = stmtGetBalanceRow.get(accountId) as
      | { account_id: string; paid_micros: number; beta_paid_micros: number; trial_paid_micros: number; trial_zero_cogs_micros: number }
      | undefined;
    if (!row) {
      return {
        account_id: accountId,
        paid_micros: 0,
        beta_paid_micros: 0,
        trial_paid_micros: 0,
        trial_zero_cogs_micros: 0,
        total_micros: 0
      };
    }
    return {
      account_id: row.account_id,
      paid_micros: row.paid_micros,
      beta_paid_micros: row.beta_paid_micros,
      trial_paid_micros: row.trial_paid_micros,
      trial_zero_cogs_micros: row.trial_zero_cogs_micros,
      total_micros: row.paid_micros + row.beta_paid_micros + row.trial_paid_micros + row.trial_zero_cogs_micros
    };
  }

  const grantStripeSetupIntentTrialTxn = db.transaction(
    (accountId: string, dedupHmac: string, nowMs: number): TrialClaimResult => {
      const account = stmtGetAccount.get(accountId) as AccountRowMinimal | undefined;
      if (!account) {
        return { ok: false, status: 404, code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' };
      }
      if (account.frozen_at_ms !== null) {
        return { ok: false, status: 403, code: 'ACCOUNT_FROZEN', error: 'Account is frozen' };
      }

      const existingForAccount = stmtFindGrantByAccount.get(accountId) as TrialGrantRecord | undefined;
      if (existingForAccount) {
        return {
          ok: true,
          granted: false,
          idempotent: true,
          grant: existingForAccount,
          balance: serializeBalRow(accountId)
        };
      }

      const existingCard = stmtFindGrantByDedupHmac.get(dedupHmac) as TrialGrantRecord | undefined;
      if (existingCard) {
        return {
          ok: false,
          status: 409,
          code: 'TRIAL_ALREADY_CLAIMED_CARD',
          error: 'A free trial has already been claimed with this payment card'
        };
      }

      const refId = `trial_grant:${accountId}`;
      stmtInsertGrant.run(
        accountId,
        'stripe_setup_intent',
        dedupHmac,
        TRIAL_PAID_GRANT_MICROS,
        TRIAL_ZERO_COGS_GRANT_MICROS,
        refId,
        nowMs
      );
      stmtEnsureBalance.run(accountId);
      stmtInsertLedgerEntry.run(accountId, 'paid_trial', TRIAL_PAID_GRANT_MICROS, refId, nowMs);
      stmtInsertLedgerEntry.run(accountId, 'zero_cogs_trial', TRIAL_ZERO_COGS_GRANT_MICROS, refId, nowMs);
      stmtCreditTrialBuckets.run(TRIAL_PAID_GRANT_MICROS, TRIAL_ZERO_COGS_GRANT_MICROS, accountId);

      const grant = stmtFindGrantByAccount.get(accountId) as TrialGrantRecord;
      return {
        ok: true,
        granted: true,
        idempotent: false,
        grant,
        balance: serializeBalRow(accountId)
      };
    }
  );

  async function claimStripeSetupIntentTrial(
    accountId: string,
    setupIntentId: unknown,
    nowMs?: number
  ): Promise<TrialClaimResult> {
    if (dedupPepper.length === 0) {
      return {
        ok: false,
        status: 503,
        code: 'TRIAL_DEDUP_NOT_CONFIGURED',
        error: 'Trial deduplication pepper is not configured'
      };
    }
    const stripe = getLiveStripeClient();
    if (!stripe) {
      return {
        ok: false,
        status: 403,
        code: 'STRIPE_LIVE_BILLING_DISABLED',
        error: 'Live Stripe card verification is disabled'
      };
    }
    if (typeof setupIntentId !== 'string' || !SETUP_INTENT_ID_RE.test(setupIntentId.trim())) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_SETUP_INTENT',
        error: 'setup_intent_id must be a valid Stripe SetupIntent ID'
      };
    }
    const cleanId = setupIntentId.trim();

    // Perform all Stripe network I/O strictly OUTSIDE any SQLite transaction
    let si;
    try {
      si = await stripe.setupIntents.retrieve(cleanId, { expand: ['payment_method'] });
    } catch {
      return {
        ok: false,
        status: 400,
        code: 'SETUP_INTENT_RETRIEVE_FAILED',
        error: 'Could not retrieve Stripe SetupIntent'
      };
    }

    if (si.livemode !== true) {
      return {
        ok: false,
        status: 403,
        code: 'STRIPE_TEST_MODE_REJECTED',
        error: 'Test-mode SetupIntents cannot be used to claim a free trial'
      };
    }
    if (si.status !== 'succeeded') {
      return {
        ok: false,
        status: 400,
        code: 'SETUP_INTENT_NOT_SUCCEEDED',
        error: 'SetupIntent has not succeeded'
      };
    }
    if (si.metadata?.account_id !== accountId) {
      return {
        ok: false,
        status: 403,
        code: 'SETUP_INTENT_ACCOUNT_MISMATCH',
        error: 'SetupIntent does not belong to this account'
      };
    }

    let pmObj: { type?: string; card?: { fingerprint?: string | null } | null } | null = null;
    if (typeof si.payment_method === 'string') {
      if (!stripe.paymentMethods?.retrieve) {
        return {
          ok: false,
          status: 400,
          code: 'CARD_FINGERPRINT_MISSING',
          error: 'Could not expand card payment method for SetupIntent'
        };
      }
      try {
        pmObj = await stripe.paymentMethods.retrieve(si.payment_method);
      } catch {
        return {
          ok: false,
          status: 400,
          code: 'CARD_FINGERPRINT_MISSING',
          error: 'Could not retrieve card payment method for SetupIntent'
        };
      }
    } else if (si.payment_method && typeof si.payment_method === 'object') {
      pmObj = si.payment_method;
    }

    const fingerprint =
      pmObj && pmObj.type === 'card' && typeof pmObj.card?.fingerprint === 'string'
        ? pmObj.card.fingerprint.trim()
        : '';
    if (!fingerprint) {
      return {
        ok: false,
        status: 400,
        code: 'CARD_FINGERPRINT_MISSING',
        error: 'Payment method must be a card with a valid fingerprint'
      };
    }

    const dedupHmac = computeTrialDedupHmac(dedupPepper, 'stripe_setup_intent', fingerprint);
    const resolvedNow = nowMs ?? currentNowMs();
    return grantStripeSetupIntentTrialTxn.immediate(accountId, dedupHmac, resolvedNow);
  }

  async function claimTrial(
    accountId: string,
    input: { method?: unknown; setup_intent_id?: unknown } = {},
    nowMs?: number
  ): Promise<TrialClaimResult> {
    if (dedupPepper.length === 0) {
      return {
        ok: false,
        status: 503,
        code: 'TRIAL_DEDUP_NOT_CONFIGURED',
        error: 'Trial deduplication pepper is not configured'
      };
    }
    const hasSetupIntent =
      input.setup_intent_id !== undefined &&
      input.setup_intent_id !== null &&
      String(input.setup_intent_id).trim().length > 0;
    if (input.method === 'stripe_setup_intent' || hasSetupIntent) {
      return claimStripeSetupIntentTrial(accountId, input.setup_intent_id, nowMs);
    }
    return {
      ok: false,
      status: 400,
      code: 'INVALID_TRIAL_METHOD',
      error: 'Unsupported trial claim method; use stripe_setup_intent or POST /internal/accounts/trial/github'
    };
  }

  function getAccountTrialStatus(accountId: string, nowMs?: number): AccountTrialStatus | null {
    const resolvedNow = nowMs ?? currentNowMs();
    const account = stmtGetAccount.get(accountId) as AccountRowMinimal | undefined;
    if (!account) return null;

    const grant = stmtFindGrantByAccount.get(accountId) as TrialGrantRecord | undefined;
    const capStatus = opts.billingLedger.getDailyPaidTrialCogsStatus({ nowMs: resolvedNow });

    return {
      granted: Boolean(grant),
      granted_at_ms: grant?.granted_at_ms ?? null,
      grant_method: grant?.grant_method ?? null,
      paid_trial_grant_micros: TRIAL_PAID_GRANT_MICROS,
      zero_cogs_trial_grant_micros: TRIAL_ZERO_COGS_GRANT_MICROS,
      beta_paid_micros: grant?.beta_paid_micros ?? 0,
      max_price_micros: grant?.max_price_micros ?? null,
      excluded_host: grant?.excluded_host ?? null,
      paid_trial_max_price_micros: TRIAL_PAID_MAX_PRICE_MICROS,
      daily_cogs_cap_reached: capStatus.capReached,
      daily_cogs_cap_usd: opts.trialDailyCogsCapUsd
    };
  }

  return {
    claimStripeSetupIntentTrial,
    claimTrial,
    getAccountTrialStatus
  };
}

export type TrialFaucet = ReturnType<typeof createTrialFaucet>;
