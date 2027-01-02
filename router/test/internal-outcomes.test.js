import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';

const MIN_ENV = {
  ROUTER_STATE_KEY: 'ab'.repeat(32),
  SETTLEMENT_ADAPTER: 'mock',
  ROUTER_ROUTE_ORDER: 'l402space',
  ROUTER_MAX_SATS_PER_JOB: '2000',
  ROUTER_MAX_TOTAL_SATS: '20000'
};

async function startTestRouter(extraEnv = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'internal-outcomes-test-'));
  const { loadConfig } = await import('../dist/config.js');
  const { createRouterApp } = await import('../dist/index.js');
  const config = loadConfig({
    ...MIN_ENV,
    ROUTER_DATA_DIR: dataDir,
    ...extraEnv
  });
  const { app, shutdown, routerDb } = createRouterApp(config);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    dataDir,
    config,
    routerDb,
    close: async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

function rawHttpGet({ port, path, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          let body = data;
          try { body = JSON.parse(data); } catch { /* leave as string */ }
          resolve({ status: res.statusCode, headers: res.headers, body });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function makeSettlement(overrides = {}) {
  return {
    principal: 'alice-secret-principal',
    serviceId: 'svc-1',
    upstream: 'https://api.example.com/v1/chat',
    rail: 'l402',
    network: 'lightning',
    route: 'direct-l402',
    adapter: 'mock',
    quotedSats: 500,
    settledSats: 500,
    feeSats: 5,
    chargedUsd: 0.5,
    btcUsd: 100000,
    paymentIntent: 'pi_secret_12345',
    jobNonce: 'nonce_secret_abcde',
    ...overrides
  };
}

describe('GET /internal/outcomes', () => {
  test('fails closed with 503 and Cache-Control: no-store when ROUTER_INTERNAL_SECRET is unset or whitespace', async (t) => {
    for (const secretVal of ['', '   \t\n  ']) {
      const r = await startTestRouter({ ROUTER_INTERNAL_SECRET: secretVal });
      t.after(r.close);

      // Even without Authorization header, 503 must run BEFORE 401
      const resNoAuth = await fetch(`${r.baseUrl}/internal/outcomes`);
      assert.equal(resNoAuth.status, 503);
      assert.equal(resNoAuth.headers.get('cache-control'), 'no-store');
      const bodyNoAuth = await resNoAuth.json();
      assert.equal(bodyNoAuth.ok, false);

      // Even with a Bearer header, still 503
      const resWithAuth = await fetch(`${r.baseUrl}/internal/outcomes`, {
        headers: { Authorization: 'Bearer anything' }
      });
      assert.equal(resWithAuth.status, 503);
      assert.equal(resWithAuth.headers.get('cache-control'), 'no-store');
      await resWithAuth.body?.cancel();
    }
  });

  test('returns 401 on missing or wrong bearer token and 200 on valid bearer token', async (t) => {
    const secret = 'test-internal-outcomes-secret';
    const r = await startTestRouter({ ROUTER_INTERNAL_SECRET: secret });
    t.after(r.close);

    const noAuth = await fetch(`${r.baseUrl}/internal/outcomes`);
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.headers.get('cache-control'), 'no-store');
    await noAuth.body?.cancel();

    const wrongScheme = await fetch(`${r.baseUrl}/internal/outcomes`, {
      headers: { Authorization: `Basic ${secret}` }
    });
    assert.equal(wrongScheme.status, 401);
    assert.equal(wrongScheme.headers.get('cache-control'), 'no-store');
    await wrongScheme.body?.cancel();

    const wrongToken = await fetch(`${r.baseUrl}/internal/outcomes`, {
      headers: { Authorization: 'Bearer wrong-secret-value' }
    });
    assert.equal(wrongToken.status, 401);
    assert.equal(wrongToken.headers.get('cache-control'), 'no-store');
    await wrongToken.body?.cancel();

    const ok = await fetch(`${r.baseUrl}/internal/outcomes`, {
      headers: { Authorization: `Bearer ${secret}` }
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    const body = await ok.json();
    assert.deepEqual(body, { outcomes: [], next_since_seq: 0, has_more: false });
  });

  test('bypasses ROUTER_ALLOWED_HOSTS for /internal/outcomes while keeping /mcp and /health at 403', async (t) => {
    const secret = 'test-internal-host-bypass-secret';
    const r = await startTestRouter({
      ROUTER_INTERNAL_SECRET: secret,
      ROUTER_ALLOWED_HOSTS: 'router.402index.io',
      ROUTER_AUTH_MODE: 'required'
    });
    t.after(r.close);

    // 127.0.0.1 Host header succeeds on /internal/outcomes
    const resLocal = await fetch(`${r.baseUrl}/internal/outcomes`, {
      headers: { Authorization: `Bearer ${secret}` }
    });
    assert.equal(resLocal.status, 200);
    await resLocal.body?.cancel();

    // Railway private-network Host header succeeds on /internal/outcomes
    const resInternal = await rawHttpGet({
      port: r.port,
      path: '/internal/outcomes',
      headers: {
        Host: `router.railway.internal:${r.port}`,
        Authorization: `Bearer ${secret}`
      }
    });
    assert.equal(resInternal.status, 200);

    // /health and /mcp remain protected by ROUTER_ALLOWED_HOSTS (403)
    const health = await fetch(`${r.baseUrl}/health`);
    assert.equal(health.status, 403);
    await health.body?.cancel();

    const mcp = await fetch(`${r.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    });
    assert.equal(mcp.status, 403);
    await mcp.body?.cancel();
  });

  test('strictly validates since_seq and limit query parameters and clamps limit to 500', async (t) => {
    const secret = 'test-internal-validation-secret';
    const r = await startTestRouter({ ROUTER_INTERNAL_SECRET: secret });
    t.after(r.close);

    const authHeaders = { Authorization: `Bearer ${secret}` };

    const badQueries = [
      '?since_seq=1&since_seq=2',
      '?since_seq[a]=1',
      '?since_seq=',
      '?since_seq=-1',
      '?since_seq=1.5',
      '?since_seq=10foo',
      '?since_seq=abc',
      '?since_seq=1e3',
      '?since_seq=9007199254740992',
      '?limit=1&limit=2',
      '?limit[a]=1',
      '?limit=',
      '?limit=-1',
      '?limit=0',
      '?limit=1.5',
      '?limit=10foo',
      '?limit=abc',
      '?limit=1e3'
    ];

    for (const qs of badQueries) {
      const res = await fetch(`${r.baseUrl}/internal/outcomes${qs}`, { headers: authHeaders });
      assert.equal(res.status, 400, `expected 400 for ${qs}, got ${res.status}`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      await res.body?.cancel();
    }

    // Seed 505 resolved rows in a single transaction (avoids 1,010 unbatched DELETE-mode
    // fsyncs blocking the event loop past Node's 5s keepAliveTimeout before the next fetch)
    const { createLedger } = await import('../dist/ledger.js');
    const ledger = createLedger(r.routerDb);
    const seedRows = r.routerDb.transaction(() => {
      for (let i = 0; i < 505; i++) {
        const id = ledger.recordSettlement(makeSettlement({ serviceId: `svc-${i}` }));
        ledger.recordDelivery(id, { delivered: true, latencyMs: 42 });
      }
    });
    seedRows();

    const clamped = await fetch(`${r.baseUrl}/internal/outcomes?limit=999`, { headers: authHeaders });
    assert.equal(clamped.status, 200);
    const clampedBody = await clamped.json();
    assert.equal(clampedBody.outcomes.length, 500);
    assert.equal(clampedBody.has_more, true);
    assert.equal(clampedBody.next_since_seq, clampedBody.outcomes[499].resolution_seq);
  });

  test('orders by resolution_seq ASC, excludes unresolved/non-0/1 rows, handles out-of-order & recovery, and strips PII', async (t) => {
    const secret = 'test-internal-cursor-secret';
    const r = await startTestRouter({ ROUTER_INTERNAL_SECRET: secret });
    t.after(r.close);

    const { createLedger } = await import('../dist/ledger.js');
    const ledger = createLedger(r.routerDb);
    const authHeaders = { Authorization: `Bearer ${secret}` };

    // Job 1 settles first, stays in-flight
    const id1 = ledger.recordSettlement(makeSettlement({ serviceId: 'svc-1', settledSats: 400, feeSats: 10 }));
    // Job 2 settles second and resolves first
    const id2 = ledger.recordSettlement(makeSettlement({ serviceId: 'svc-2', settledSats: 600, feeSats: 0 }));
    // Job 3 stays permanently unresolved (crashed in-flight)
    ledger.recordSettlement(makeSettlement({ serviceId: 'svc-3' }));
    // Insert a corrupted delivered=2 row with a resolution_seq to verify delivered IN (0,1) filter
    r.routerDb.prepare(
      'INSERT INTO spend_ledger (sats, upstream, service_id, delivered, loss_sats, resolution_seq) VALUES (100, ?, ?, 2, 0, 9999)'
    ).run('https://bad.example.com', 'svc-bad');

    ledger.recordDelivery(id2, {
      delivered: true,
      latencyMs: 120,
      stageTimings: { quoteMs: 10, payMs: 50 }
    });

    // Poll 1: returns only Job 2 (Job 1 still NULL, Job 3 NULL, corrupted row excluded)
    const p1 = await (await fetch(`${r.baseUrl}/internal/outcomes?since_seq=0`, { headers: authHeaders })).json();
    assert.equal(p1.outcomes.length, 1);
    assert.equal(p1.outcomes[0].id, id2);
    assert.equal(p1.outcomes[0].delivered, 1);
    assert.equal(p1.outcomes[0].loss_sats, 0);
    assert.equal(p1.has_more, false);
    const seqAfterP1 = p1.next_since_seq;
    assert.ok(seqAfterP1 >= 1);

    // Strictly check absence of PII/secret keys
    const forbiddenKeys = [
      'principal',
      'payment_intent',
      'job_nonce',
      'token',
      'stage_timings',
      'payment_method',
      'customer'
    ];
    for (const key of forbiddenKeys) {
      assert.equal(Object.prototype.hasOwnProperty.call(p1.outcomes[0], key), false, `must not expose ${key}`);
    }

    // Now Job 1 (older id!) resolves later as failed
    ledger.recordDelivery(id1, {
      delivered: false,
      latencyMs: 3000,
      failureReason: 'upstream 502'
    });

    // Poll 2 from seqAfterP1: must return Job 1 (not dropped despite id1 < id2!)
    const p2 = await (await fetch(`${r.baseUrl}/internal/outcomes?since_seq=${seqAfterP1}`, { headers: authHeaders })).json();
    assert.equal(p2.outcomes.length, 1);
    assert.equal(p2.outcomes[0].id, id1);
    assert.equal(p2.outcomes[0].delivered, 0);
    assert.equal(p2.outcomes[0].loss_sats, 410);
    assert.equal(p2.outcomes[0].failure_reason, 'upstream 502');
    assert.ok(p2.outcomes[0].resolution_seq > seqAfterP1);
    const seqAfterP2 = p2.next_since_seq;

    // Now credential recovery repairs Job 1 in-place
    ledger.recordDelivery(id1, {
      delivered: true,
      latencyMs: 250
    });

    // Poll 3 from seqAfterP2: must re-emit Job 1 with delivered=1, loss_sats=0, and higher resolution_seq
    const p3 = await (await fetch(`${r.baseUrl}/internal/outcomes?since_seq=${seqAfterP2}`, { headers: authHeaders })).json();
    assert.equal(p3.outcomes.length, 1);
    assert.equal(p3.outcomes[0].id, id1);
    assert.equal(p3.outcomes[0].delivered, 1);
    assert.equal(p3.outcomes[0].loss_sats, 0);
    assert.ok(p3.outcomes[0].resolution_seq > seqAfterP2);

    // Poll 4 from p3.next_since_seq: empty
    const p4 = await (await fetch(`${r.baseUrl}/internal/outcomes?since_seq=${p3.next_since_seq}`, { headers: authHeaders })).json();
    assert.deepEqual(p4, { outcomes: [], next_since_seq: p3.next_since_seq, has_more: false });
  });

  test('migration backfills pre-existing resolved rows idempotently and backfillJuly29 assigns resolution_seq', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'router-migration-seq-'));
    const dbPath = join(dataDir, 'router.db');

    // Create a legacy router.db without resolution_seq
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE spend_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sats INTEGER NOT NULL,
        upstream TEXT,
        delivered INTEGER,
        loss_sats INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO spend_ledger (sats, upstream, delivered, loss_sats) VALUES (100, 'https://a.example', 1, 0);
      INSERT INTO spend_ledger (sats, upstream, delivered, loss_sats) VALUES (200, 'https://b.example', NULL, 0);
      INSERT INTO spend_ledger (sats, upstream, delivered, loss_sats) VALUES (300, 'https://c.example', 0, 300);
    `);
    legacy.close();

    const { openRouterDb } = await import('../dist/db.js');
    const { backfillJuly29 } = await import('../dist/backfill.js');
    const { createLedger } = await import('../dist/ledger.js');

    const db1 = openRouterDb(dataDir);
    const rows1 = db1.prepare('SELECT id, delivered, resolution_seq FROM spend_ledger ORDER BY id ASC').all();
    assert.deepEqual(rows1, [
      { id: 1, delivered: 1, resolution_seq: 1 },
      { id: 2, delivered: null, resolution_seq: null },
      { id: 3, delivered: 0, resolution_seq: 2 }
    ]);
    db1.close();

    // Idempotent reopen preserves exact sequence numbers
    const db2 = openRouterDb(dataDir);
    const rows2 = db2.prepare('SELECT id, delivered, resolution_seq FROM spend_ledger ORDER BY id ASC').all();
    assert.deepEqual(rows2, rows1);

    // backfillJuly29 inserts T0 rows and makes them visible to listResolvedSince
    backfillJuly29(db2);
    const ledger = createLedger(db2);
    const res = ledger.listResolvedSince(0, 50);
    assert.ok(res.outcomes.length >= 4, 'pre-existing 2 + T0 inserted 2 must be visible');
    for (let i = 1; i < res.outcomes.length; i++) {
      assert.ok(res.outcomes[i].resolution_seq > res.outcomes[i - 1].resolution_seq);
    }
    db2.close();
  });

  test('sanitizeBackupText redacts ROUTER_INTERNAL_SECRET via secretEnvFromConfig', async () => {
    const { loadConfig } = await import('../dist/config.js');
    const { sanitizeBackupText, secretEnvFromConfig } = await import('../dist/backup.js');

    const secret = 'test-internal-secret-for-redaction-check';
    const config = loadConfig({
      ...MIN_ENV,
      ROUTER_INTERNAL_SECRET: secret
    });
    const env = secretEnvFromConfig(config);
    assert.equal(env.ROUTER_INTERNAL_SECRET, secret);

    const sanitized = sanitizeBackupText(`failed auth with ${secret} on /internal/outcomes`, env);
    assert.equal(sanitized.includes(secret), false);
    assert.ok(sanitized.includes('[REDACTED]'));
  });
});
