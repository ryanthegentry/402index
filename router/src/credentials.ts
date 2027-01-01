import type { Database } from 'better-sqlite3';
import type { Route } from './routes/index.js';
import type { Ledger } from './ledger.js';
import { clearDegradedCandidate, stripUrlQueryAndFragment } from './db.js';
import { sanitizePrivacyErrorText } from './privacy/headers.js';
import { readAndValidateResponse } from './response-validator.js';

// A paid L402 credential is a bearer asset, not a receipt. We bought it with
// real sats; it stays valid after a failed delivery and can be redeemed
// again. The router persists it the moment settlement succeeds — before the
// redemption attempt — so a 502 can never destroy something we own.

export interface CredentialRecord {
  ledgerId: number | null;
  serviceId: string;
  upstream: string;
  route: string;
  redeemUrl: string;
  httpMethod: string;
  body: string | null;
  headers?: Record<string, string> | null;
  credential: string;
  proof: string;
  settledSats: number;
}

export interface StoredCredential extends Record<string, unknown> {
  id: number;
  ledger_id: number | null;
  service_id: string | null;
  upstream: string;
  route: string;
  redeem_url: string;
  http_method: string;
  body: string | null;
  headers_json: string | null;
  credential: string;
  proof: string;
  settled_sats: number;
  redeemed: number;
  attempts: number;
  last_error: string | null;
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

export function createCredentials(db: Database) {
  const insert = db.prepare(`
    INSERT INTO paid_credentials
      (ledger_id, service_id, upstream, route, redeem_url, http_method, body, headers_json,
       credential, proof, settled_sats, redeemed, attempts, paid_at)
    VALUES
      (@ledgerId, @serviceId, @upstream, @route, @redeemUrl, @httpMethod, @body, @headersJson,
       @credential, @proof, @settledSats, 0, 0, datetime('now'))
  `);
  const stmtSelectUrls = db.prepare('SELECT upstream, redeem_url FROM paid_credentials WHERE id = ?');
  const stmtMarkRedeemed = db.prepare(
    `UPDATE paid_credentials
     SET redeemed = 1,
         redeemed_at = datetime('now'),
         body = NULL,
         headers_json = NULL,
         upstream = ?,
         redeem_url = ?
     WHERE id = ?`
  );
  const stmtPruneExpiredRedeemed = db.prepare(
    `DELETE FROM paid_credentials
     WHERE id IN (
       SELECT id FROM paid_credentials
       WHERE redeemed = 1
         AND redeemed_at IS NOT NULL
         AND redeemed_at <= datetime('now', '-7 days')
       LIMIT 100
     )`
  );
  const markRedeemedTxn = db.transaction((id: number) => {
    const existing = stmtSelectUrls.get(id) as { upstream: string; redeem_url: string } | undefined;
    if (existing) {
      stmtMarkRedeemed.run(
        stripUrlQueryAndFragment(existing.upstream),
        stripUrlQueryAndFragment(existing.redeem_url),
        id
      );
    }
    stmtPruneExpiredRedeemed.run();
  });
  return {
    record(rec: CredentialRecord): number {
      const headersJson =
        rec.headers && Object.keys(rec.headers).length > 0 ? JSON.stringify(rec.headers) : null;
      return Number(
        insert.run({
          ...rec,
          headersJson
        } as unknown as Record<string, unknown>).lastInsertRowid
      );
    },
    markRedeemed(id: number): void {
      markRedeemedTxn.immediate(id);
    },
    markSuperseded(id: number, reason = 'superseded_by_failover'): void {
      db.prepare(
        "UPDATE paid_credentials SET ledger_id = NULL, last_error = ?, last_attempt_at = datetime('now') WHERE id = ?"
      ).run(sanitizePrivacyErrorText(reason), id);
    },
    recordAttempt(id: number, error: string): void {
      db.prepare(
        "UPDATE paid_credentials SET attempts = attempts + 1, last_error = ?, last_attempt_at = datetime('now') WHERE id = ?"
      ).run(sanitizePrivacyErrorText(error), id);
    },
    unredeemed(): StoredCredential[] {
      return db
        .prepare('SELECT * FROM paid_credentials WHERE redeemed = 0 ORDER BY id')
        .all() as StoredCredential[];
    },
    get(id: number): StoredCredential {
      return db.prepare('SELECT * FROM paid_credentials WHERE id = ?').get(id) as StoredCredential;
    }
  };
}

export type Credentials = ReturnType<typeof createCredentials>;

// Re-attempts every credential we paid for but never redeemed. A recovery
// repairs the ledger row too: the job did deliver, so the absorbed loss goes
// back to zero, and any active degradation on (service_id, route) is cleared.
export async function retryUnredeemed(deps: {
  db: Database;
  ledger: Ledger;
  creds: Credentials;
  routes: Route[];
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<{ id: number; upstream: string; settledSats: number; delivered: boolean; detail: string }[]> {
  const out: { id: number; upstream: string; settledSats: number; delivered: boolean; detail: string }[] = [];
  for (const row of deps.creds.unredeemed()) {
    const route = deps.routes.find((r) => r.name === row.route);
    if (!route) {
      const detail = `route "${row.route}" is not configured; skipping redemption`;
      deps.creds.recordAttempt(row.id, detail);
      out.push({ id: row.id, upstream: row.upstream, settledSats: row.settled_sats, delivered: false, detail });
      continue;
    }
    let delivered = false;
    let detail = '';
    try {
      const headers = parseStoredHeaders(row.headers_json);
      const res = await route.redeem(
        {
          redeem_url: row.redeem_url,
          http_method: row.http_method,
          body: row.body,
          credential: row.credential,
          headers
        },
        { proof: row.proof },
        { timeoutMs: deps.timeoutMs, fetchImpl: deps.fetchImpl }
      );
      if (!res.ok) {
        delivered = false;
        detail = `upstream returned ${res.status}`;
      } else {
        const validated = await readAndValidateResponse(res);
        if (validated.ok) {
          delivered = true;
          detail = validated.text.slice(0, 200);
        } else {
          delivered = false;
          detail = validated.code;
        }
      }
    } catch (err) {
      detail = `upstream unreachable: ${(err as Error).message}`;
    }

    if (delivered) {
      deps.creds.markRedeemed(row.id);
      if (row.ledger_id !== null) {
        deps.ledger.recordDelivery(row.ledger_id, { delivered: true, failureReason: undefined });
      }
      if (row.service_id) {
        clearDegradedCandidate(deps.db, row.service_id, row.route);
      }
    } else {
      deps.creds.recordAttempt(row.id, detail);
    }
    out.push({ id: row.id, upstream: row.upstream, settledSats: row.settled_sats, delivered, detail });
  }
  return out;
}
