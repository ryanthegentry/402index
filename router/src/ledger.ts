import type { Database } from 'better-sqlite3';
import { sanitizePrivacyErrorText, stripUrlQueryAndFragment } from './privacy/headers.js';
import type { AppendedReceiptSummary, ReceiptStore } from './receipts.js';

// The loss ledger: one row per underwritten job, written twice. The first
// write happens the instant money leaves the wallet — before the delivery
// attempt — so the spend cap counts in-flight jobs. The second write records
// the outcome. `sats` (= settledSats + feeSats) stays the wallet-outflow
// column that guards.totalSpent() sums; loss_sats books what the router
// absorbed when a paid job did not deliver.

export interface SettlementRecord {
  principal: string | null;
  vkId?: string | null;
  serviceId: string;
  upstream: string;
  rail: string;
  network: string;
  route: string;
  adapter: string;
  quotedSats: number;
  settledSats: number;
  feeSats: number;
  chargedUsd: number | null;
  cogsUsd?: number | null;
  btcUsd: number | null;
  paymentIntent: string | null;
  jobNonce: string | null;
  upstreamPaymentProof?: string | null;
  toolSchemaHash?: string | null;
  appReferer?: string | null;
  appTitle?: string | null;
}

export interface DeliveryOutcome {
  delivered: boolean;
  chargedUsd?: number | null;
  latencyMs?: number;
  failureReason?: string;
  stageTimings?: Record<string, number>;
  upstreamPaymentProof?: string | null;
}

export interface LedgerSummary {
  totalSats: number;
  lossSats: number;
  lossRate: number;
  perRoute: { route: string; jobs: number; delivered: number; lost: number; inFlight: number; sats: number; lossSats: number }[];
}

export interface ResolvedOutcome {
  id: number;
  resolution_seq: number;
  service_id: string | null;
  upstream: string | null;
  rail: string | null;
  network: string | null;
  route: string | null;
  delivered: number;
  latency_ms: number | null;
  settled_sats: number | null;
  charged_usd: number | null;
  loss_sats: number;
  failure_reason: string | null;
  resolved_at: string | null;
  app_referer: string | null;
  app_title: string | null;
}

export interface ListResolvedSinceResult {
  outcomes: ResolvedOutcome[];
  next_since_seq: number;
  has_more: boolean;
}

export function createLedger(db: Database, opts?: { receiptStore?: ReceiptStore | null }) {
  const receiptStore = opts?.receiptStore ?? null;
  const insert = db.prepare(`
    INSERT INTO spend_ledger
      (sats, upstream, principal, vk_id, service_id, rail, network, route, adapter,
       quoted_sats, settled_sats, fee_sats, charged_usd, cogs_usd, btc_usd,
       payment_intent, job_nonce, upstream_payment_proof, tool_schema_hash,
       app_referer, app_title, delivered, loss_sats, loss_usd, settled_at)
    VALUES
      (@sats, @upstream, @principal, @vkId, @serviceId, @rail, @network, @route, @adapter,
       @quotedSats, @settledSats, @feeSats, @chargedUsd, @cogsUsd, @btcUsd,
       @paymentIntent, @jobNonce, @upstreamPaymentProof, @toolSchemaHash,
       @appReferer, @appTitle, NULL, 0, 0, datetime('now'))
  `);
  const nowStmt = db.prepare("SELECT datetime('now') AS ts");
  const resolve = db.prepare(`
    UPDATE spend_ledger
    SET delivered = @delivered,
        charged_usd = CASE WHEN @delivered = 1 THEN COALESCE(@chargedUsd, charged_usd) ELSE 0 END,
        loss_sats = CASE WHEN @delivered = 1 THEN 0 ELSE sats END,
        loss_usd = CASE WHEN @delivered = 1 THEN 0 ELSE cogs_usd END,
        failure_reason = @failureReason,
        latency_ms = COALESCE(@latencyMs, latency_ms),
        stage_timings = COALESCE(@stageTimings, stage_timings),
        upstream_payment_proof = COALESCE(@upstreamPaymentProof, upstream_payment_proof),
        resolved_at = @resolvedAt,
        resolution_seq = (SELECT COALESCE(MAX(resolution_seq), 0) + 1 FROM spend_ledger)
    WHERE id = @id
  `);
  const hasReceiptForLedger = db.prepare(
    'SELECT 1 AS present FROM merkle_receipts WHERE ledger_id = ? LIMIT 1'
  );
  const getResolvedRow = db.prepare(`
    SELECT id, vk_id, service_id, upstream, rail, charged_usd, delivered,
           loss_sats, fee_sats, failure_reason, latency_ms, resolved_at,
           upstream_payment_proof, tool_schema_hash
    FROM spend_ledger
    WHERE id = ?
  `);
  const listResolvedStmt = db.prepare(`
    SELECT id, resolution_seq, service_id, upstream, rail, network, route,
           delivered, latency_ms, settled_sats, charged_usd, loss_sats,
           failure_reason, resolved_at, app_referer, app_title
    FROM spend_ledger
    WHERE resolution_seq IS NOT NULL
      AND resolution_seq > @sinceSeq
      AND delivered IN (0, 1)
    ORDER BY resolution_seq ASC
    LIMIT @limitPlusOne
  `);

  const recordDeliveryTx = db.transaction((id: number, outcome: DeliveryOutcome): AppendedReceiptSummary | null => {
    const { ts: resolvedAt } = nowStmt.get() as { ts: string };
    resolve.run({
      id,
      delivered: outcome.delivered ? 1 : 0,
      chargedUsd:
        typeof outcome.chargedUsd === 'number' && Number.isFinite(outcome.chargedUsd)
          ? outcome.chargedUsd
          : null,
      failureReason: outcome.failureReason ? sanitizePrivacyErrorText(outcome.failureReason) : null,
      latencyMs: outcome.latencyMs ?? null,
      stageTimings: outcome.stageTimings ? JSON.stringify(outcome.stageTimings) : null,
      upstreamPaymentProof: outcome.upstreamPaymentProof ?? null,
      resolvedAt
    });
    if (!receiptStore) return null;
    if (hasReceiptForLedger.get(id)) return null;

    const row = getResolvedRow.get(id) as
      | {
          id: number;
          vk_id: string | null;
          service_id: string | null;
          upstream: string | null;
          rail: string | null;
          charged_usd: number | null;
          delivered: number | null;
          loss_sats: number;
          fee_sats: number | null;
          failure_reason: string | null;
          latency_ms: number | null;
          resolved_at: string | null;
          upstream_payment_proof: string | null;
          tool_schema_hash: string | null;
        }
      | undefined;
    if (!row) return null;

    return receiptStore.appendInTx({
      buyer_vk_id: row.vk_id ?? null,
      charged_usd: row.charged_usd ?? null,
      delivered: row.delivered === 1,
      fee_sats: row.rail === 'l402' ? row.fee_sats : undefined,
      latency_ms: row.latency_ms ?? null,
      ledger_id: row.id,
      loss_sats: row.loss_sats ?? 0,
      rail: row.rail ?? null,
      refund_reason: row.failure_reason ?? null,
      resolved_at: resolvedAt,
      service_id: row.service_id ?? null,
      tool_schema_hash: row.tool_schema_hash ?? null,
      upstream: row.upstream ?? null,
      upstream_payment_proof: row.upstream_payment_proof ?? null
    });
  });

  return {
    recordSettlement(rec: SettlementRecord): number {
      const normalizedCogsUsd =
        typeof rec.cogsUsd === 'number' && Number.isFinite(rec.cogsUsd) && rec.cogsUsd >= 0
          ? rec.cogsUsd
          : 0;
      const result = insert.run({
        ...rec,
        upstream: stripUrlQueryAndFragment(rec.upstream),
        vkId: rec.vkId ?? null,
        cogsUsd: normalizedCogsUsd,
        upstreamPaymentProof: rec.upstreamPaymentProof ?? null,
        toolSchemaHash: rec.toolSchemaHash ?? null,
        appReferer: rec.appReferer ?? null,
        appTitle: rec.appTitle ?? null,
        sats: rec.settledSats + rec.feeSats
      });
      return Number(result.lastInsertRowid);
    },

    recordDelivery(id: number, outcome: DeliveryOutcome): AppendedReceiptSummary | null {
      return recordDeliveryTx.immediate(id, outcome);
    },

    unresolved(olderThanMs: number): { id: number; upstream: string; sats: number; settled_at: string }[] {
      return db
        .prepare(
          `SELECT id, upstream, sats, settled_at FROM spend_ledger
           WHERE delivered IS NULL AND settled_at IS NOT NULL
             AND settled_at < datetime('now', ?)
           ORDER BY id`
        )
        .all(`-${Math.floor(olderThanMs / 1000)} seconds`) as {
        id: number; upstream: string; sats: number; settled_at: string;
      }[];
    },

    listResolvedSince(sinceSeq: number, limit = 200): ListResolvedSinceResult {
      const safeSinceSeq = Number.isSafeInteger(sinceSeq) && sinceSeq >= 0 ? sinceSeq : 0;
      const rawLimit = Number.isSafeInteger(limit) ? limit : 200;
      const safeLimit = Math.min(500, Math.max(1, rawLimit));
      const rows = listResolvedStmt.all({
        sinceSeq: safeSinceSeq,
        limitPlusOne: safeLimit + 1
      }) as ResolvedOutcome[];
      const hasMore = rows.length > safeLimit;
      const outcomes = hasMore ? rows.slice(0, safeLimit) : rows;
      const nextSinceSeq = outcomes.length > 0 ? outcomes[outcomes.length - 1].resolution_seq : safeSinceSeq;
      return {
        outcomes,
        next_since_seq: nextSinceSeq,
        has_more: hasMore
      };
    },

    summary(): LedgerSummary {
      const totals = db
        .prepare('SELECT COALESCE(SUM(sats),0) AS total, COALESCE(SUM(loss_sats),0) AS loss FROM spend_ledger')
        .get() as { total: number; loss: number };
      const perRoute = db
        .prepare(
          `SELECT COALESCE(route, 'unknown') AS route,
                  COUNT(*) AS jobs,
                  SUM(CASE WHEN delivered = 1 THEN 1 ELSE 0 END) AS delivered,
                  SUM(CASE WHEN delivered = 0 THEN 1 ELSE 0 END) AS lost,
                  SUM(CASE WHEN delivered IS NULL THEN 1 ELSE 0 END) AS inFlight,
                  COALESCE(SUM(sats),0) AS sats,
                  COALESCE(SUM(loss_sats),0) AS lossSats
           FROM spend_ledger GROUP BY COALESCE(route, 'unknown') ORDER BY route`
        )
        .all() as LedgerSummary['perRoute'];
      return {
        totalSats: totals.total,
        lossSats: totals.loss,
        lossRate: totals.total > 0 ? totals.loss / totals.total : 0,
        perRoute
      };
    }
  };
}

export type Ledger = ReturnType<typeof createLedger>;
