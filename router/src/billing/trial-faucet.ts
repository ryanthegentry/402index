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

export interface AccountEligibilityRow {
  account_id: string;
  github_id: string | null;
  github_created_at_ms: number | null;
  github_public_repos: number | null;
  github_public_gists: number | null;
  github_has_public_events: number | null;
  github_account_type: string | null;
  trial_granted_at_ms: number | null;
  trial_grant_method: string | null;
  waitlist_status: string | null;
  waitlisted_at_ms: number | null;
}

export type GithubEligibilityResult =
  | { eligible: true }
  | { eligible: false; code: string; reason: string };

export function evaluateGithubEligibility(
  account: Pick<
    AccountEligibilityRow,
    | 'github_id'
    | 'github_created_at_ms'
    | 'github_public_repos'
    | 'github_public_gists'
    | 'github_has_public_events'
    | 'github_account_type'
  >,
  nowMs: number
): GithubEligibilityResult {
  if (!account.github_id || account.github_id.trim().length === 0) {
    return {
      eligible: false,
      code: 'GITHUB_NOT_LINKED',
      reason: 'Sign in with an eligible GitHub account (30+ days old with public activity) to claim the $1.00 free trial.'
    };
  }
  if (account.github_account_type !== 'User') {
    return {
      eligible: false,
      code: 'GITHUB_ACCOUNT_TYPE_INELIGIBLE',
      reason: 'Only personal GitHub User accounts are eligible for the automatic free trial.'
    };
  }
  if (
    typeof account.github_created_at_ms !== 'number' ||
    !Number.isSafeInteger(account.github_created_at_ms) ||
    account.github_created_at_ms <= 0 ||
    account.github_created_at_ms > nowMs
  ) {
    return {
      eligible: false,
      code: 'GITHUB_CREATED_AT_INVALID',
      reason: 'GitHub account creation timestamp is missing or invalid.'
    };
  }
  if (nowMs - account.github_created_at_ms < GITHUB_MIN_ACCOUNT_AGE_MS) {
    return {
      eligible: false,
      code: 'GITHUB_ACCOUNT_TOO_NEW',
      reason: 'GitHub account must be at least 30 days old to claim the automatic free trial.'
    };
  }
  const hasRepos = typeof account.github_public_repos === 'number' && account.github_public_repos > 0;
  const hasGists = typeof account.github_public_gists === 'number' && account.github_public_gists > 0;
  const hasEvents = account.github_has_public_events === 1;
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
  grant_method: 'github' | 'stripe_setup_intent';
  github_id: string | null;
  card_fingerprint: string | null;
  paid_trial_micros: number;
  zero_cogs_trial_micros: number;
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
  eligible_for_github_trial: boolean;
  ineligible_code: string | null;
  ineligible_reason: string | null;
  waitlist_status: string | null;
  waitlisted_at_ms: number | null;
  paid_trial_grant_micros: number;
  zero_cogs_trial_grant_micros: number;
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
  nowMs?: () => number;
}

export function createTrialFaucet(db: Database, opts: TrialFaucetOptions) {
  const currentNowMs = () => (opts.nowMs ? opts.nowMs() : Date.now());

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
    `SELECT account_id, github_id, github_created_at_ms, github_public_repos, github_public_gists,
            github_has_public_events, github_account_type, trial_granted_at_ms, trial_grant_method,
            waitlist_status, waitlisted_at_ms
     FROM accounts
     WHERE account_id = ?`
  );
  const stmtFindGrantByAccount = db.prepare('SELECT * FROM trial_grants WHERE account_id = ?');
  const stmtFindGrantByGithub = db.prepare('SELECT * FROM trial_grants WHERE github_id = ?');
  const stmtFindGrantByCard = db.prepare('SELECT * FROM trial_grants WHERE card_fingerprint = ?');
  const stmtInsertGrant = db.prepare(
    `INSERT INTO trial_grants
      (account_id, grant_method, github_id, card_fingerprint, paid_trial_micros, zero_cogs_trial_micros, ref_id, granted_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const stmtMarkAccountTrial = db.prepare(
    `UPDATE accounts
     SET trial_granted_at_ms = ?, trial_grant_method = ?, updated_at_ms = ?
     WHERE account_id = ?`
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
    'SELECT account_id, paid_micros, trial_paid_micros, trial_zero_cogs_micros FROM account_balances WHERE account_id = ?'
  );
  const stmtInsertLedgerEntry = db.prepare(
    `INSERT INTO billing_ledger_entries (account_id, kind, bucket, amount_micros, ref_id, created_at_ms)
     VALUES (?, 'trial_grant', ?, ?, ?, ?)`
  );

  function serializeBalRow(accountId: string) {
    const row = stmtGetBalanceRow.get(accountId) as
      | { account_id: string; paid_micros: number; trial_paid_micros: number; trial_zero_cogs_micros: number }
      | undefined;
    if (!row) {
      return {
        account_id: accountId,
        paid_micros: 0,
        trial_paid_micros: 0,
        trial_zero_cogs_micros: 0,
        total_micros: 0
      };
    }
    return {
      account_id: row.account_id,
      paid_micros: row.paid_micros,
      trial_paid_micros: row.trial_paid_micros,
      trial_zero_cogs_micros: row.trial_zero_cogs_micros,
      total_micros: row.paid_micros + row.trial_paid_micros + row.trial_zero_cogs_micros
    };
  }

  const grantSplitTrialTxn = db.transaction(
    (
      accountId: string,
      method: 'github' | 'stripe_setup_intent',
      cardFingerprint: string | null,
      nowMs: number
    ): TrialClaimResult => {
      const account = stmtGetAccount.get(accountId) as AccountEligibilityRow | undefined;
      if (!account) {
        return { ok: false, status: 404, code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' };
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

      let grantGithubId: string | null = null;
      let grantCardFp: string | null = null;

      if (method === 'github') {
        const elig = evaluateGithubEligibility(account, nowMs);
        if (!elig.eligible) {
          return { ok: false, status: 403, code: elig.code, error: elig.reason };
        }
        grantGithubId = account.github_id!;
        const existingGh = stmtFindGrantByGithub.get(grantGithubId) as TrialGrantRecord | undefined;
        if (existingGh) {
          return {
            ok: false,
            status: 409,
            code: 'TRIAL_ALREADY_CLAIMED_GITHUB',
            error: 'A free trial has already been claimed with this GitHub account'
          };
        }
      } else {
        if (!cardFingerprint || cardFingerprint.trim().length === 0) {
          return {
            ok: false,
            status: 400,
            code: 'CARD_FINGERPRINT_MISSING',
            error: 'Card fingerprint unavailable on payment method'
          };
        }
        grantCardFp = cardFingerprint.trim();
        const existingCard = stmtFindGrantByCard.get(grantCardFp) as TrialGrantRecord | undefined;
        if (existingCard) {
          return {
            ok: false,
            status: 409,
            code: 'TRIAL_ALREADY_CLAIMED_CARD',
            error: 'A free trial has already been claimed with this payment card'
          };
        }
      }

      const refId = `trial_grant:${accountId}`;
      stmtInsertGrant.run(
        accountId,
        method,
        grantGithubId,
        grantCardFp,
        TRIAL_PAID_GRANT_MICROS,
        TRIAL_ZERO_COGS_GRANT_MICROS,
        refId,
        nowMs
      );
      stmtMarkAccountTrial.run(nowMs, method, nowMs, accountId);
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

  function tryGrantGithubTrial(accountId: string, nowMs?: number): TrialClaimResult {
    const resolvedNow = nowMs ?? currentNowMs();
    return grantSplitTrialTxn.immediate(accountId, 'github', null, resolvedNow);
  }

  async function claimStripeSetupIntentTrial(
    accountId: string,
    setupIntentId: unknown,
    nowMs?: number
  ): Promise<TrialClaimResult> {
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

    const resolvedNow = nowMs ?? currentNowMs();
    return grantSplitTrialTxn.immediate(accountId, 'stripe_setup_intent', fingerprint, resolvedNow);
  }

  async function claimTrial(
    accountId: string,
    input: { method?: unknown; setup_intent_id?: unknown } = {},
    nowMs?: number
  ): Promise<TrialClaimResult> {
    const hasSetupIntent = input.setup_intent_id !== undefined && input.setup_intent_id !== null && String(input.setup_intent_id).trim().length > 0;
    if (input.method === 'stripe_setup_intent' || hasSetupIntent) {
      return claimStripeSetupIntentTrial(accountId, input.setup_intent_id, nowMs);
    }
    if (input.method !== undefined && input.method !== null && input.method !== 'github') {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_TRIAL_METHOD',
        error: 'Unsupported trial claim method'
      };
    }
    return tryGrantGithubTrial(accountId, nowMs);
  }

  function getAccountTrialStatus(accountId: string, nowMs?: number): AccountTrialStatus | null {
    const resolvedNow = nowMs ?? currentNowMs();
    const account = stmtGetAccount.get(accountId) as AccountEligibilityRow | undefined;
    if (!account) return null;

    const granted = account.trial_granted_at_ms !== null;
    const elig = granted ? null : evaluateGithubEligibility(account, resolvedNow);
    const capStatus = opts.billingLedger.getDailyPaidTrialCogsStatus({ nowMs: resolvedNow });

    return {
      granted,
      granted_at_ms: account.trial_granted_at_ms,
      grant_method: account.trial_grant_method,
      eligible_for_github_trial: !granted && Boolean(elig?.eligible),
      ineligible_code: !granted && elig && !elig.eligible ? elig.code : null,
      ineligible_reason: !granted && elig && !elig.eligible ? elig.reason : null,
      waitlist_status: account.waitlist_status,
      waitlisted_at_ms: account.waitlisted_at_ms,
      paid_trial_grant_micros: TRIAL_PAID_GRANT_MICROS,
      zero_cogs_trial_grant_micros: TRIAL_ZERO_COGS_GRANT_MICROS,
      paid_trial_max_price_micros: TRIAL_PAID_MAX_PRICE_MICROS,
      daily_cogs_cap_reached: capStatus.capReached,
      daily_cogs_cap_usd: opts.trialDailyCogsCapUsd
    };
  }

  return {
    tryGrantGithubTrial,
    claimStripeSetupIntentTrial,
    claimTrial,
    getAccountTrialStatus
  };
}

export type TrialFaucet = ReturnType<typeof createTrialFaucet>;
