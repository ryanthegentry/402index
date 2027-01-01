import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import {
  openRouterDb,
  formatSqliteUtc,
  DEGRADED_BACKOFF_MS,
  recordDegradedCandidate,
  clearDegradedCandidate
} from '../dist/db.js';
import { fetchCandidates } from '../dist/quote.js';
import { loadConfig } from '../dist/config.js';
import { createRouterApp } from '../dist/index.js';
import { issueVerificationKey } from '../dist/auth.js';
import { createLedger } from '../dist/ledger.js';
import { createCredentials, retryUnredeemed } from '../dist/credentials.js';
import { buildRoutes } from '../dist/routes/index.js';
import { fakeBilling } from './helpers/invoke-harness.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fxDirect = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'direct-l402-token.json'), 'utf8'));
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

function v2FetchFor(serviceId = 'svc-ttl-1') {
  return async (url) => {
    const u = String(url);
    if (u.includes('/api/v1/capabilities/')) {
      return new Response(
        JSON.stringify({
          routes: [
            {
              id: serviceId,
              name: 'TTL Service',
              url: 'https://ttl.example.com/v1/run',
              protocol: 'L402',
              rails: ['L402'],
              health_status: 'healthy',
              http_method: 'GET',
              price_sats: 500,
              lnget_compatible: true,
              fallbacks: []
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ services: [] }), { status: 200 });
  };
}

describe('1. degraded_candidates migration & backfill', () => {
  test('migrates v1 service-keyed table and backfills expires_at to degraded_at + 5 minutes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deg-v1-'));
    const raw = new Database(join(dir, 'router.db'));
    raw.exec(`
      CREATE TABLE degraded_candidates (
        service_id TEXT PRIMARY KEY,
        reason TEXT,
        degraded_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO degraded_candidates (service_id, reason, degraded_at)
      VALUES ('svc-v1', 'old failure', '2026-01-01 12:00:00');
    `);
    raw.close();

    const db = openRouterDb(dir);
    try {
      const row = db
        .prepare('SELECT service_id, route, reason, degraded_at, failure_count, expires_at FROM degraded_candidates')
        .get();
      assert.equal(row.service_id, 'svc-v1');
      assert.equal(row.route, '*');
      assert.equal(row.failure_count, 1);
      assert.equal(row.expires_at, '2026-01-01 12:05:00');
    } finally {
      db.close();
    }
  });

  test('migrates v2 table lacking failure_count/expires_at and backfills pre-existing rows idempotently', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deg-v2-'));
    const raw = new Database(join(dir, 'router.db'));
    raw.exec(`
      CREATE TABLE degraded_candidates (
        service_id TEXT NOT NULL,
        route TEXT NOT NULL DEFAULT '*',
        reason TEXT,
        degraded_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (service_id, route)
      );
      INSERT INTO degraded_candidates (service_id, route, reason, degraded_at)
      VALUES ('svc-v2', 'direct-l402', '502', '2026-01-01 10:00:00');
    `);
    raw.close();

    const db = openRouterDb(dir);
    const row = db.prepare('SELECT failure_count, expires_at FROM degraded_candidates WHERE service_id = ?').get('svc-v2');
    assert.equal(row.failure_count, 1);
    assert.equal(row.expires_at, '2026-01-01 10:05:00');
    db.close();

    // Reopen idempotently
    const db2 = openRouterDb(dir);
    const row2 = db2.prepare('SELECT failure_count, expires_at FROM degraded_candidates WHERE service_id = ?').get('svc-v2');
    assert.equal(row2.failure_count, 1);
    assert.equal(row2.expires_at, '2026-01-01 10:05:00');
    db2.close();
  });

  test('manual legacy inserts without expires_at are active for 5 minutes and expire at +5m without being deleted', async () => {
    const db = openRouterDb(mkdtempSync(join(tmpdir(), 'deg-legacy-ins-')));
    try {
      const t0 = Date.UTC(2026, 5, 1, 12, 0, 0);
      db.prepare('INSERT INTO degraded_candidates (service_id, route, reason, degraded_at) VALUES (?, ?, ?, ?)')
        .run('svc-ttl-1', 'direct-l402', 'manual', formatSqliteUtc(t0));

      const beforeExpiry = await fetchCandidates(db, {
        capability: 'web-search',
        maxPriceUsd: 1,
        minSats: 0,
        btcUsd: 50000,
        routeNames: ['direct-l402'],
        nowMs: t0 + 4 * MIN + 59_000,
        fetchImpl: v2FetchFor('svc-ttl-1')
      });
      assert.equal(beforeExpiry.length, 0, 'active before +5m');

      const afterExpiry = await fetchCandidates(db, {
        capability: 'web-search',
        maxPriceUsd: 1,
        minSats: 0,
        btcUsd: 50000,
        routeNames: ['direct-l402'],
        nowMs: t0 + 5 * MIN + 1_000,
        fetchImpl: v2FetchFor('svc-ttl-1')
      });
      assert.equal(afterExpiry.length, 1, 'expired after +5m');
      assert.equal(
        db.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c,
        1,
        'loadDegradedByService MUST NOT delete expired rows'
      );
    } finally {
      db.close();
    }
  });
});

describe('2. Exponential backoff ladder (5m -> 15m -> 60m -> 6h -> 6h) & reset on recovery', () => {
  test('escalates across injected nowMs ticks without losing failure_count on expiry and resets on clear/recovery', async () => {
    assert.deepEqual([...DEGRADED_BACKOFF_MS], [5 * MIN, 15 * MIN, 60 * MIN, 6 * HOUR]);

    const db = openRouterDb(mkdtempSync(join(tmpdir(), 'deg-ladder-')));
    try {
      let clock = Date.UTC(2026, 6, 1, 0, 0, 0);
      const expectedTtls = [5 * MIN, 15 * MIN, 60 * MIN, 6 * HOUR, 6 * HOUR];

      for (let i = 0; i < expectedTtls.length; i++) {
        const expectedCount = i + 1;
        const expectedTtl = expectedTtls[i];
        const rec = recordDegradedCandidate(db, {
          serviceId: 'svc-ttl-1',
          route: 'direct-l402',
          reason: `fail_${expectedCount}`,
          nowMs: clock
        });
        assert.equal(rec.failureCount, expectedCount);
        assert.equal(rec.degradedAt, formatSqliteUtc(clock));
        assert.equal(rec.expiresAt, formatSqliteUtc(clock + expectedTtl));
        assert.match(rec.expiresAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, 'canonical SQLite UTC format');

        // Still blocked 1s before expiry
        const blocked = await fetchCandidates(db, {
          capability: 'web-search',
          maxPriceUsd: 1,
          minSats: 0,
          btcUsd: 50000,
          routeNames: ['direct-l402'],
          nowMs: clock + expectedTtl - 1000,
          fetchImpl: v2FetchFor('svc-ttl-1')
        });
        assert.equal(blocked.length, 0, `must be degraded before expiry on step ${expectedCount}`);

        // Eligible 1s after expiry, while row stays in DB with failure_count intact
        clock += expectedTtl + 1000;
        const eligible = await fetchCandidates(db, {
          capability: 'web-search',
          maxPriceUsd: 1,
          minSats: 0,
          btcUsd: 50000,
          routeNames: ['direct-l402'],
          nowMs: clock,
          fetchImpl: v2FetchFor('svc-ttl-1')
        });
        assert.equal(eligible.length, 1, `must auto-expire after TTL on step ${expectedCount}`);
        const persisted = db
          .prepare('SELECT failure_count FROM degraded_candidates WHERE service_id = ? AND route = ?')
          .get('svc-ttl-1', 'direct-l402');
        assert.equal(persisted.failure_count, expectedCount, 'failure_count preserved across expiry');
      }

      // Clearing resets ladder back to 5m
      clearDegradedCandidate(db, 'svc-ttl-1', 'direct-l402');
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c, 0);
      const reset = recordDegradedCandidate(db, {
        serviceId: 'svc-ttl-1',
        route: 'direct-l402',
        reason: 'fresh_fail',
        nowMs: clock
      });
      assert.equal(reset.failureCount, 1);
      assert.equal(reset.expiresAt, formatSqliteUtc(clock + 5 * MIN));

      // 24h + 1s staleness past expires_at resets failure_count back to 1 (5m),
      // and clearDegradedCandidate clears legacy route='*' rows as well
      const escalated = recordDegradedCandidate(db, {
        serviceId: 'svc-ttl-1',
        route: 'direct-l402',
        reason: 'step2',
        nowMs: clock + 5 * MIN + 1000
      });
      assert.equal(escalated.failureCount, 2);
      const afterStale = clock + 5 * MIN + 1000 + 15 * MIN + 24 * HOUR + 1000;
      const staleReset = recordDegradedCandidate(db, {
        serviceId: 'svc-ttl-1',
        route: 'direct-l402',
        reason: 'after_stale',
        nowMs: afterStale
      });
      assert.equal(staleReset.failureCount, 1);
      assert.equal(staleReset.expiresAt, formatSqliteUtc(afterStale + 5 * MIN));

      db.prepare('INSERT INTO degraded_candidates (service_id, route, reason, degraded_at, failure_count, expires_at) VALUES (?, ?, ?, ?, 1, ?)').run(
        'svc-ttl-1',
        '*',
        'legacy_star',
        formatSqliteUtc(afterStale),
        formatSqliteUtc(afterStale + 5 * MIN)
      );
      clearDegradedCandidate(db, 'svc-ttl-1', 'direct-l402');
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM degraded_candidates WHERE service_id = 'svc-ttl-1'").get().c, 0);
    } finally {
      db.close();
    }
  });

  test('successful invoke after TTL expiry deletes degraded row and resets backoff to 5m; retryUnredeemed also clears it', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'deg-e2e-'));
    let now = Date.UTC(2026, 7, 1, 10, 0, 0);
    let redeemOk = false;

    const config = loadConfig({
      ROUTER_DATA_DIR: dir,
      ROUTER_STATE_KEY: 'ab'.repeat(32),
      ROUTER_AUTH_MODE: 'off',
      ROUTER_ROUTE_ORDER: 'direct-l402',
      SETTLEMENT_ADAPTER: 'mock',
      ROUTER_MAX_SATS_PER_JOB: '2000',
      ROUTER_MAX_TOTAL_SATS: '20000'
    });

    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/')) {
        return new Response(
          JSON.stringify({
            routes: [
              {
                id: 'svc-recover',
                name: 'Recoverable API',
                url: 'https://recover.example.com/v1/ping',
                protocol: 'L402',
                rails: ['L402'],
                health_status: 'healthy',
                http_method: 'GET',
                price_sats: 500,
                lnget_compatible: true,
                fallbacks: []
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.startsWith('https://recover.example.com/')) {
        const auth = init.headers?.Authorization ?? init.headers?.authorization;
        if (!auth) {
          return new Response(JSON.stringify(fxDirect.body), {
            status: 402,
            headers: { 'www-authenticate': fxDirect.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
        if (!redeemOk) return new Response('boom', { status: 502 });
        return new Response(JSON.stringify({ ok: true, answer: 'alive' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ services: [] }), { status: 200 });
    };

    const { app, shutdown, routerDb, billingLedger } = createRouterApp(config, {
      fetchImpl,
      btcUsd: async () => 50000,
      nowMs: () => now,
      resolveDns: PUBLIC_DNS
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const accountId = 'acct_' + 'aa'.repeat(16);
    routerDb
      .prepare('INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)')
      .run(accountId, now, now);
    billingLedger.creditAccount({
      accountId,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 50_000_000,
      refId: 'seed:agent-ttl',
      nowMs: now
    });
    const { token } = issueVerificationKey(routerDb, accountId, { encryptionKeyHex: config.stateKeyHex });

    const call = () =>
      fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-method': 'tools/call',
          'mcp-name': 'invoke'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: Math.floor(Math.random() * 10000),
          method: 'tools/call',
          params: {
            name: 'invoke',
            arguments: { capability: 'web-search', params: {}, max_price_usd: 1.0 },
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
              'io.modelcontextprotocol/clientInfo': { name: 'agent-ttl', version: '1.0.0' }
            }
          }
        })
      }).then((r) => r.json());

    // Failure #1 -> 5m TTL
    const f1 = await call();
    assert.equal(f1.result.isError, true);
    assert.equal(routerDb.prepare('SELECT failure_count FROM degraded_candidates').get().failure_count, 1);

    // Advance past 5m -> Failure #2 -> 15m TTL
    now += 5 * MIN + 1000;
    const f2 = await call();
    assert.equal(f2.result.isError, true);
    assert.equal(routerDb.prepare('SELECT failure_count FROM degraded_candidates').get().failure_count, 2);

    // Advance past 15m -> Success -> deletes degraded row
    now += 15 * MIN + 1000;
    redeemOk = true;
    const ok = await call();
    assert.ok(!ok.result.isError, JSON.stringify(ok.result));
    assert.equal(routerDb.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c, 0);

    // Verify retryUnredeemed also clears degraded_candidates
    recordDegradedCandidate(routerDb, {
      serviceId: 'svc-recover',
      route: 'direct-l402',
      reason: 'upstream_http_502',
      nowMs: now
    });
    const creds = createCredentials(routerDb);
    const ledger = createLedger(routerDb);
    const routes = buildRoutes(['direct-l402'], { resolveDns: PUBLIC_DNS });
    const retried = await retryUnredeemed({ db: routerDb, ledger, creds, routes, fetchImpl, timeoutMs: 5000 });
    assert.ok(retried.some((r) => r.delivered));
    assert.equal(routerDb.prepare('SELECT COUNT(*) AS c FROM degraded_candidates').get().c, 0);
  });
});
