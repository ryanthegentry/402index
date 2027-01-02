import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

import { openRouterDb } from '../dist/db.js';
import { loadConfig } from '../dist/config.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../dist/backup.js';
import { createLedger } from '../dist/ledger.js';
import { createCredentials, retryUnredeemed } from '../dist/credentials.js';
import { buildRoutes } from '../dist/routes/index.js';
import { issueToken, issueVerificationKey } from '../dist/auth.js';
import { createRouterApp } from '../dist/index.js';
import { createAdapterRegistry } from '../dist/settlement/index.js';
import { fakeBilling, UPSTREAM_TEXT } from './helpers/invoke-harness.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fx402 = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'l402space-402.json'), 'utf8'));

const STATE_KEY = 'ab'.repeat(32);
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

const MIN_ENV = {
  ROUTER_STATE_KEY: STATE_KEY,
  SETTLEMENT_ADAPTER: 'mock',
  ROUTER_ROUTE_ORDER: 'l402space',
  ROUTER_MAX_SATS_PER_JOB: '2000',
  ROUTER_MAX_TOTAL_SATS: '20000'
};

function makeEd25519Keypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    privateKeyDerB64: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString()
  };
}

function freshDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'receipts-db-'));
  const db = openRouterDb(dir);
  t.after(() => {
    if (db.open) db.close();
  });
  return { db, dir };
}

function makeSettlement(overrides = {}) {
  return {
    principal: 'alice-secret-principal',
    vkId: 'vk_buyer_001',
    serviceId: 'svc-llm-1',
    upstream: 'https://api.example.com/v1/chat?prompt=secret-query#frag',
    rail: 'l402',
    network: 'lightning',
    route: 'direct-l402',
    adapter: 'golem-http',
    quotedSats: 580,
    settledSats: 580,
    feeSats: 4,
    chargedUsd: 0.5,
    btcUsd: 80000,
    paymentIntent: 'pi_secret_999',
    jobNonce: 'nonce_secret_123',
    upstreamPaymentProof: createHash('sha256').update(Buffer.from('aa'.repeat(32), 'hex')).digest('hex'),
    toolSchemaHash: '11'.repeat(32),
    ...overrides
  };
}

function makeV2Route(overrides = {}) {
  return {
    id: overrides.id ?? 'svc-v2-receipt-1',
    name: overrides.name ?? 'Receipt Test LLM',
    description: overrides.description ?? 'Receipt test LLM',
    url: overrides.url ?? 'https://llm402.ai/v1/chat/completions',
    protocol: overrides.protocol ?? 'L402',
    rails: overrides.rails ?? ['L402'],
    category: overrides.category ?? 'ai/llm',
    capabilities: 'capabilities' in overrides ? overrides.capabilities : ['ai-llm', 'chat'],
    supply_tier: 'supply_tier' in overrides ? overrides.supply_tier : 'verified',
    health_status: overrides.health_status ?? 'healthy',
    http_method: overrides.http_method ?? 'POST',
    price_usd: 'price_usd' in overrides ? overrides.price_usd : null,
    price_sats: 'price_sats' in overrides ? overrides.price_sats : 580,
    latency_p50_ms: 120,
    lnget_compatible: true,
    authority_score: 0.9,
    delivery_verified: true,
    delivery_rate: 1.0,
    fallbacks: []
  };
}

function makeV2Fetch({ routes = [makeV2Route()], redeemStatus = 200, redeemError = null } = {}) {
  return async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/api/v1/capabilities/') && u.includes('/routes')) {
      return new Response(JSON.stringify({ routes }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (u.includes('/api/v2/discover')) {
      return new Response(JSON.stringify({ candidates: routes }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (u.includes('/api/v1/services')) {
      return new Response(JSON.stringify({ services: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (u.startsWith('https://l402.space/l402/')) {
      const auth = init.headers?.Authorization ?? init.headers?.authorization;
      if (!auth) {
        return new Response(JSON.stringify(fx402.body), {
          status: 402,
          headers: { 'www-authenticate': fx402.wwwAuthenticate, 'content-type': 'application/json' }
        });
      }
      if (redeemError) {
        throw redeemError;
      }
      if (redeemStatus !== 200) {
        return new Response('upstream exploded', { status: redeemStatus });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: UPSTREAM_TEXT } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    throw new Error(`makeV2Fetch: unexpected URL ${u}`);
  };
}

let rpcSeq = 9000;
async function callMcp(baseUrl, args, { token, inputResponses, requestState, clientName = 'receipt-client' } = {}) {
  rpcSeq += 1;
  const params = {
    name: 'invoke',
    arguments: args,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
      'io.modelcontextprotocol/clientInfo': { name: clientName, version: '1.0.0' }
    }
  };
  if (inputResponses) params.inputResponses = inputResponses;
  if (requestState) params.requestState = requestState;
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/call',
      'mcp-name': 'invoke',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcSeq, method: 'tools/call', params })
  });
  const rawText = await res.text();
  const ctype = res.headers.get('content-type') ?? '';
  let body;
  if (ctype.includes('text/event-stream')) {
    const dataLines = rawText.split('\n').filter((l) => l.startsWith('data:'));
    body = JSON.parse(dataLines[dataLines.length - 1].slice(5));
  } else {
    body = JSON.parse(rawText);
  }
  return { status: res.status, body };
}

function rawHttpGet({ port, path, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path, method: 'GET', headers },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          let body = data;
          try { body = JSON.parse(data); } catch { /* raw string */ }
          resolve({ status: res.statusCode, headers: res.headers, body });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

// =========================================================================
// 1. Config & Boot-Guard Matrix
// =========================================================================
describe('1. Receipts config & boot-guard matrix', () => {
  test('defaults to receiptsEnabled: false when both env vars are unset (even in NODE_ENV=production)', () => {
    const devCfg = loadConfig({ ...MIN_ENV });
    assert.equal(devCfg.receiptsEnabled, false);
    assert.equal(devCfg.receiptSigningKey, '');

    const prodCfg = loadConfig({ ...MIN_ENV, NODE_ENV: 'production' });
    assert.equal(prodCfg.receiptsEnabled, false);
    assert.equal(prodCfg.receiptSigningKey, '');
  });

  test('explicit ROUTER_RECEIPTS_ENABLED=false overrides a set signing key', () => {
    const kp = makeEd25519Keypair();
    const cfg = loadConfig({
      ...MIN_ENV,
      NODE_ENV: 'production',
      ROUTER_RECEIPTS_ENABLED: 'false',
      ROUTER_RECEIPT_SIGNING_KEY: kp.privateKeyPem
    });
    assert.equal(cfg.receiptsEnabled, false);
  });

  test('rejects invalid ROUTER_RECEIPTS_ENABLED values', () => {
    for (const bad of ['1', '0', 'yes', 'no', 'TRUE', 'on']) {
      assert.throws(
        () => loadConfig({ ...MIN_ENV, ROUTER_RECEIPTS_ENABLED: bad }),
        /ROUTER_RECEIPTS_ENABLED must be "true" or "false"/
      );
    }
  });

  test('refuses to boot in NODE_ENV=production when enabled without ROUTER_RECEIPT_SIGNING_KEY', () => {
    assert.throws(
      () =>
        loadConfig({
          ...MIN_ENV,
          NODE_ENV: 'production',
          ROUTER_RECEIPTS_ENABLED: 'true'
        }),
      /ROUTER_RECEIPT_SIGNING_KEY/
    );

    // Non-production allows ephemeral key when enabled without signing key,
    // even if global process.env.NODE_ENV were 'production' (must inspect env arg)
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const devEnabled = loadConfig({
        ...MIN_ENV,
        NODE_ENV: 'development',
        ROUTER_RECEIPTS_ENABLED: 'true'
      });
      assert.equal(devEnabled.receiptsEnabled, true);
      assert.equal(devEnabled.receiptSigningKey, '');
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }
  });

  test('rejects malformed or non-Ed25519 keys in BOTH dev and prod without echoing key material', () => {
    const rsaPem = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const ecPem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const edPubPem = makeEd25519Keypair().publicKeyPem;
    const garbage = 'not-a-valid-key-secret-marker-xyz123';

    for (const nodeEnv of ['development', 'production']) {
      for (const badKey of [rsaPem, ecPem, edPubPem, garbage]) {
        const bodySnippet = badKey
          .split('\n')
          .find((l) => l.trim().length > 10 && !l.startsWith('-----'))
          ?.trim()
          .slice(0, 16);
        assert.throws(
          () =>
            loadConfig({
              ...MIN_ENV,
              NODE_ENV: nodeEnv,
              ROUTER_RECEIPTS_ENABLED: 'true',
              ROUTER_RECEIPT_SIGNING_KEY: badKey
            }),
          (err) => {
            assert.ok(err instanceof Error);
            assert.equal(err.message.includes(badKey), false, 'must not echo full key');
            if (bodySnippet) {
              assert.equal(err.message.includes(bodySnippet), false, 'must not echo key body fragment');
            }
            return true;
          }
        );
      }
    }
  });

  test('accepts real-newline PEM, \\n-escaped PEM, and base64 PKCS8 DER', async () => {
    const { parseEd25519PrivateKey } = await import('../dist/receipts.js');
    const kp = makeEd25519Keypair();
    const escapedPem = kp.privateKeyPem.replace(/\n/g, '\\n');

    for (const keyFormat of [kp.privateKeyPem, escapedPem, kp.privateKeyDerB64]) {
      const cfg = loadConfig({
        ...MIN_ENV,
        NODE_ENV: 'production',
        ROUTER_RECEIPT_SIGNING_KEY: keyFormat
      });
      assert.equal(cfg.receiptsEnabled, true);
      const parsed = parseEd25519PrivateKey(cfg.receiptSigningKey);
      assert.equal(parsed.type, 'private');
      assert.equal(parsed.asymmetricKeyType, 'ed25519');
    }
  });
});

// =========================================================================
// 2. Backup Redaction of ROUTER_RECEIPT_SIGNING_KEY
// =========================================================================
describe('2. backup.ts redacts ROUTER_RECEIPT_SIGNING_KEY', () => {
  test('sanitizeBackupText redacts raw PEM, \\n-escaped PEM, and PEM body lines', () => {
    const kp = makeEd25519Keypair();
    const escapedPem = kp.privateKeyPem.replace(/\n/g, '\\n');
    const bodyLine = kp.privateKeyPem
      .split('\n')
      .find((l) => l.trim().length > 10 && !l.startsWith('-----'))
      .trim();

    const cfgFromEscaped = loadConfig({
      ...MIN_ENV,
      ROUTER_RECEIPT_SIGNING_KEY: escapedPem
    });
    const envFromEscaped = secretEnvFromConfig(cfgFromEscaped);
    assert.equal(envFromEscaped.ROUTER_RECEIPT_SIGNING_KEY, escapedPem);

    const logWithEscaped = sanitizeBackupText(`err key=${escapedPem} end`, envFromEscaped);
    assert.equal(logWithEscaped.includes(bodyLine), false);
    assert.ok(logWithEscaped.includes('[REDACTED]'));

    const logWithRaw = sanitizeBackupText(`err key=${kp.privateKeyPem} end`, envFromEscaped);
    assert.equal(logWithRaw.includes(bodyLine), false);
    assert.ok(logWithRaw.includes('[REDACTED]'));

    const logWithBodyLine = sanitizeBackupText(`leaked fragment ${bodyLine} oops`, envFromEscaped);
    assert.equal(logWithBodyLine.includes(bodyLine), false);
    assert.ok(logWithBodyLine.includes('[REDACTED]'));

    const cfgFromRaw = loadConfig({
      ...MIN_ENV,
      ROUTER_RECEIPT_SIGNING_KEY: kp.privateKeyPem
    });
    const envFromRaw = secretEnvFromConfig(cfgFromRaw);
    const logEscapedAgainstRawCfg = sanitizeBackupText(`err key=${escapedPem} end`, envFromRaw);
    assert.equal(logEscapedAgainstRawCfg.includes(bodyLine), false);
    assert.ok(logEscapedAgainstRawCfg.includes('[REDACTED]'));
  });
});

// =========================================================================
// 3. Schema, RFC 6962 Merkle Tree & Offline Verification across 1, 2, 3, 7, 16
// =========================================================================
describe('3. SQLite schema & RFC 6962 O(log N) Merkle proofs', () => {
  test('openRouterDb creates merkle_receipts, merkle_nodes, receipt_signing_keys, and migrates columns idempotently with 0 triggers', (t) => {
    const { db, dir } = freshDb(t);
    assert.equal(db.pragma('journal_mode', { simple: true }), 'delete');
    assert.equal(db.pragma('busy_timeout', { simple: true }), 5000);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'trigger'").get().c, 0);

    const ledgerCols = new Set(db.prepare('PRAGMA table_info(spend_ledger)').all().map((c) => c.name));
    assert.ok(ledgerCols.has('upstream_payment_proof'));
    assert.ok(ledgerCols.has('tool_schema_hash'));

    const pendingCols = new Set(db.prepare('PRAGMA table_info(pending_jobs)').all().map((c) => c.name));
    assert.ok(pendingCols.has('tool_schema_hash'));

    const receiptCols = new Set(db.prepare('PRAGMA table_info(merkle_receipts)').all().map((c) => c.name));
    for (const col of [
      'seq',
      'ledger_id',
      'buyer_vk_id',
      'service_id',
      'leaf_hash',
      'tree_root',
      'signature',
      'public_key_id',
      'payload_json',
      'created_at'
    ]) {
      assert.ok(receiptCols.has(col), `merkle_receipts missing ${col}`);
    }

    const nodeCols = new Set(db.prepare('PRAGMA table_info(merkle_nodes)').all().map((c) => c.name));
    for (const col of ['level', 'node_index', 'hash']) {
      assert.ok(nodeCols.has(col), `merkle_nodes missing ${col}`);
    }

    const keyCols = new Set(db.prepare('PRAGMA table_info(receipt_signing_keys)').all().map((c) => c.name));
    for (const col of ['public_key_id', 'public_key_pem', 'first_seen_at']) {
      assert.ok(keyCols.has(col), `receipt_signing_keys missing ${col}`);
    }

    // Reopen idempotently
    const db2 = openRouterDb(dir);
    db2.close();
  });

  test('every leaf 1..N verifies offline across real SQLite trees of sizes 1, 2, 3, 7, and 16', async (t) => {
    const { createReceiptStore, verifyReceiptProof } = await import('../dist/receipts.js');
    const kp = makeEd25519Keypair();

    for (const N of [1, 2, 3, 7, 16]) {
      const { db } = freshDb(t);
      const store = createReceiptStore(db, { signingKey: kp.privateKeyPem });
      const ledger = createLedger(db, { receiptStore: store });

      let latestSummary = null;
      for (let i = 1; i <= N; i++) {
        const lid = ledger.recordSettlement(
          makeSettlement({
            serviceId: `svc-${i}`,
            vkId: i % 2 === 0 ? `vk_${i}` : null,
            chargedUsd: 0.5 + i * 0.01
          })
        );
        latestSummary = ledger.recordDelivery(lid, { delivered: true, latencyMs: 100 + i });
        assert.equal(latestSummary.receipt_seq, i);

        // Verify spend_ledger.resolved_at === payload.resolved_at
        const ledgerRow = db.prepare('SELECT resolved_at FROM spend_ledger WHERE id = ?').get(lid);
        const receiptRow = db.prepare('SELECT payload_json FROM merkle_receipts WHERE seq = ?').get(i);
        const payload = JSON.parse(receiptRow.payload_json);
        assert.equal(payload.resolved_at, ledgerRow.resolved_at);
      }

      // Check O(log N) merkle_nodes population:
      // Number of complete binary subtrees in a tree of size N is sum_{k=0..} floor(N / 2^k)
      let expectedNodes = 0;
      for (let size = 1; size <= N; size *= 2) {
        expectedNodes += Math.floor(N / size);
      }
      const actualNodes = db.prepare('SELECT COUNT(*) AS c FROM merkle_nodes').get().c;
      assert.equal(actualNodes, expectedNodes, `merkle_nodes count mismatch for N=${N}`);

      let sawLeft = false;
      let sawRight = false;
      for (let seq = 1; seq <= N; seq++) {
        const proofObj = store.getProof(seq);
        assert.ok(proofObj, `proof missing for seq=${seq} in N=${N}`);
        assert.equal(proofObj.seq, seq);
        assert.equal(proofObj.tree_size, N);
        assert.equal(proofObj.tree_root, latestSummary.tree_root);
        for (const step of proofObj.proof) {
          if (step.position === 'left') sawLeft = true;
          if (step.position === 'right') sawRight = true;
        }
        const check = verifyReceiptProof(proofObj);
        assert.equal(check.valid, true, `N=${N} seq=${seq} failed offline verification: ${check.reason}`);
      }
      if (N >= 2) {
        assert.ok(sawLeft && sawRight, `N=${N} must exercise both left and right proof siblings`);
      }
    }
  });

  test('RFC 6962 exact domain separation (0x00 leaf, 0x01 raw 32-byte internal, no odd-leaf duplication) and scrubber helpers', async (t) => {
    const {
      canonicalJson,
      createReceiptStore,
      deriveUpstreamPaymentProof,
      normalizeReceiptUpstream,
      normalizeRefundReason
    } = await import('../dist/receipts.js');

    // canonicalJson edge cases
    assert.equal(canonicalJson({ b: -0, a: [1, -0, true, null, 'x'] }), '{"a":[1,0,true,null,"x"],"b":0}');
    assert.throws(() => canonicalJson(undefined));
    assert.throws(() => canonicalJson({ a: undefined }));
    assert.throws(() => canonicalJson(NaN));
    assert.throws(() => canonicalJson(Infinity));

    // deriveUpstreamPaymentProof edge cases
    const hexPreimage = 'ab'.repeat(32);
    assert.equal(
      deriveUpstreamPaymentProof({ proof: hexPreimage, proofKind: 'preimage' }),
      createHash('sha256').update(Buffer.from(hexPreimage, 'hex')).digest('hex')
    );
    assert.equal(
      deriveUpstreamPaymentProof({ proof: 'synthetic-mock-preimage', proofKind: 'preimage' }),
      createHash('sha256').update(Buffer.from('synthetic-mock-preimage', 'utf8')).digest('hex')
    );
    const validTx = '0x' + '12'.repeat(32);
    assert.equal(deriveUpstreamPaymentProof({ proof: validTx, proofKind: 'txhash' }), validTx);
    assert.equal(deriveUpstreamPaymentProof({ proof: 'mpp_rcpt_001.abc', proofKind: 'mpp' }), 'mpp_rcpt_001.abc');
    const invoiceRef = 'lnbc-test-invoice';
    assert.equal(
      deriveUpstreamPaymentProof({ proof: invoiceRef, proofKind: 'txhash' }),
      createHash('sha256').update(Buffer.from(invoiceRef, 'utf8')).digest('hex')
    );

    // normalizeReceiptUpstream & normalizeRefundReason
    assert.equal(normalizeReceiptUpstream('https://u:p@host.io:8443/v1/x?prompt=hi#h'), 'https://host.io:8443/v1/x');
    assert.equal(normalizeReceiptUpstream('not-a-url'), null);
    assert.equal(normalizeRefundReason(true, 'upstream returned 500'), null);
    assert.equal(normalizeRefundReason(false, 'upstream returned 502'), 'upstream_http_502');
    assert.equal(normalizeRefundReason(false, 'upstream unreachable: The operation was aborted'), 'upstream_timeout');
    assert.equal(
      normalizeRefundReason(false, 'upstream unreachable: https://api.example.com/v1?prompt=timeout-500'),
      'upstream_unreachable'
    );
    assert.equal(normalizeRefundReason(false, 'custom_reason_code'), 'custom_reason_code');
    assert.equal(normalizeRefundReason(false, 'Weird raw error with private text'), 'upstream_failed');

    // Exact RFC 6962 root check for N = 3:
    // MTH({d0, d1, d2}) = SHA256(0x01 || SHA256(0x01 || L0 || L1) || L2)
    const { db } = freshDb(t);
    const store = createReceiptStore(db, { signingKey: makeEd25519Keypair().privateKeyPem });
    const ledger = createLedger(db, { receiptStore: store });
    for (let i = 1; i <= 3; i++) {
      const lid = ledger.recordSettlement(makeSettlement({ serviceId: `rfc-${i}` }));
      ledger.recordDelivery(lid, { delivered: true, latencyMs: i * 10 });
    }
    const rows = db.prepare('SELECT seq, leaf_hash, tree_root, payload_json FROM merkle_receipts ORDER BY seq ASC').all();
    const l0 = createHash('sha256').update(Buffer.from([0x00])).update(Buffer.from(rows[0].payload_json, 'utf8')).digest();
    const l1 = createHash('sha256').update(Buffer.from([0x00])).update(Buffer.from(rows[1].payload_json, 'utf8')).digest();
    const l2 = createHash('sha256').update(Buffer.from([0x00])).update(Buffer.from(rows[2].payload_json, 'utf8')).digest();
    assert.equal(rows[0].leaf_hash, l0.toString('hex'));
    assert.equal(rows[1].leaf_hash, l1.toString('hex'));
    assert.equal(rows[2].leaf_hash, l2.toString('hex'));

    const h01 = createHash('sha256').update(Buffer.from([0x01])).update(l0).update(l1).digest();
    const expectedRoot3 = createHash('sha256').update(Buffer.from([0x01])).update(h01).update(l2).digest('hex');
    assert.equal(rows[1].tree_root, h01.toString('hex'));
    assert.equal(rows[2].tree_root, expectedRoot3);
  });
});

// =========================================================================
// 4. Tamper Rejection
// =========================================================================
describe('4. Offline verification tamper rejection', () => {
  test('rejects 1-byte tamper to every payload field, leaf_hash, tree_root, signature, seq, tree_size, proof hash/dir, and public_key_id substitution', async (t) => {
    const { createReceiptStore, verifyReceiptProof } = await import('../dist/receipts.js');
    const kpA = makeEd25519Keypair();
    const kpB = makeEd25519Keypair();
    const { db } = freshDb(t);
    const store = createReceiptStore(db, { signingKey: kpA.privateKeyPem });
    const ledger = createLedger(db, { receiptStore: store });

    for (let i = 1; i <= 5; i++) {
      const lid = ledger.recordSettlement(makeSettlement({ serviceId: `svc-${i}` }));
      ledger.recordDelivery(lid, { delivered: i !== 3, latencyMs: 50 * i, failureReason: i === 3 ? 'upstream returned 502' : undefined });
    }

    const base = store.getProof(3);
    assert.equal(verifyReceiptProof(base).valid, true);

    const flipHexChar = (hex) => (hex[0] === 'a' ? 'b' : 'a') + hex.slice(1);

    // Every single one of the 14 L402 payload fields
    const payloadMutations = [
      { buyer_commitment: flipHexChar(base.payload.buyer_commitment) },
      { charged_usd: base.payload.charged_usd + 0.01 },
      { delivered: !base.payload.delivered },
      { fee_sats: base.payload.fee_sats + 1 },
      { latency_ms: (base.payload.latency_ms ?? 0) + 1 },
      { ledger_id: base.payload.ledger_id + 1 },
      { loss_sats: base.payload.loss_sats + 1 },
      { rail: 'x402' },
      { refund_reason: 'upstream_timeout' },
      { resolved_at: '2099-01-01 00:00:00' },
      { service_id: 'svc-evil' },
      { tool_schema_hash: flipHexChar(base.payload.tool_schema_hash) },
      { upstream: 'https://evil.example.com/v1' },
      { upstream_payment_proof: flipHexChar(base.payload.upstream_payment_proof) }
    ];
    assert.equal(Object.keys(base.payload).length, 14, 'exact 14-field L402 payload');
    for (const patch of payloadMutations) {
      const tampered = { ...base, payload: { ...base.payload, ...patch } };
      assert.equal(
        verifyReceiptProof(tampered).valid,
        false,
        `tampering payload ${Object.keys(patch).join(',')} must fail`
      );
    }

    // leaf_hash, tree_root, seq, tree_size
    assert.equal(verifyReceiptProof({ ...base, leaf_hash: flipHexChar(base.leaf_hash) }).valid, false);
    assert.equal(verifyReceiptProof({ ...base, tree_root: flipHexChar(base.tree_root) }).valid, false);
    assert.equal(verifyReceiptProof({ ...base, seq: base.seq + 1 }).valid, false);
    assert.equal(verifyReceiptProof({ ...base, tree_size: base.tree_size + 1 }).valid, false);

    // signature tamper (flip 1 byte)
    const sigBytes = Buffer.from(base.signature, 'base64');
    sigBytes[0] ^= 0x01;
    assert.equal(verifyReceiptProof({ ...base, signature: sigBytes.toString('base64') }).valid, false);

    // proof sibling hash tamper
    assert.ok(base.proof.length > 0);
    const tamperedHashProof = base.proof.map((s, idx) => (idx === 0 ? { ...s, hash: flipHexChar(s.hash) } : s));
    assert.equal(verifyReceiptProof({ ...base, proof: tamperedHashProof }).valid, false);

    // proof sibling direction tamper
    const tamperedDirProof = base.proof.map((s, idx) =>
      idx === 0 ? { ...s, position: s.position === 'left' ? 'right' : 'left' } : s
    );
    assert.equal(verifyReceiptProof({ ...base, proof: tamperedDirProof }).valid, false);

    // public_key_id substitution against a different public_key_pem
    assert.equal(verifyReceiptProof({ ...base, public_key_pem: kpB.publicKeyPem }).valid, false);
    assert.equal(verifyReceiptProof({ ...base, public_key_id: flipHexChar(base.public_key_id) }).valid, false);

    // Malformed / non-object inputs never throw
    for (const bad of [null, undefined, 'str', 123, {}, { ...base, payload: { a: NaN } }]) {
      const res = verifyReceiptProof(bad);
      assert.equal(res.valid, false);
    }
  });
});

// =========================================================================
// 5. Credential Recovery (retryUnredeemed) & PII Scrubbing
// =========================================================================
describe('5. Credential recovery preserves single immutable receipt per ledger_id & scrubs PII', () => {
  test('retryUnredeemed repairs spend_ledger without duplicating merkle_receipts for same ledger_id and signs crash-orphaned rows', async (t) => {
    const { createReceiptStore, verifyReceiptProof } = await import('../dist/receipts.js');
    const kp = makeEd25519Keypair();
    const { db } = freshDb(t);
    const store = createReceiptStore(db, { signingKey: kp.privateKeyPem });
    const ledger = createLedger(db, { receiptStore: store });
    const creds = createCredentials(db);

    const ledgerId = ledger.recordSettlement(
      makeSettlement({
        upstream: 'https://user:pass@api.example.com/v1?prompt=secret-user-input#frag',
        settledSats: 1024,
        feeSats: 2
      })
    );
    const r1 = ledger.recordDelivery(ledgerId, {
      delivered: false,
      latencyMs: 3200,
      failureReason: 'upstream unreachable: https://api.example.com/v1?prompt=secret-user-input'
    });
    assert.equal(r1.receipt_seq, 1);

    const row1 = db.prepare('SELECT payload_json FROM merkle_receipts WHERE seq = 1').get();
    const p1 = JSON.parse(row1.payload_json);
    assert.equal(p1.delivered, false);
    assert.equal(p1.loss_sats, 1026);
    assert.equal(p1.refund_reason, 'upstream_unreachable');
    assert.equal(p1.upstream, 'https://api.example.com/v1');
    assert.equal(row1.payload_json.includes('secret-user-input'), false);
    assert.equal(row1.payload_json.includes('user:pass'), false);

    creds.record({
      ledgerId,
      serviceId: 'svc-llm-1',
      upstream: 'https://api.example.com/v1',
      route: 'direct-l402',
      redeemUrl: 'https://api.example.com/v1',
      httpMethod: 'POST',
      body: '{"messages":[]}',
      credential: 'MDAxOWxvY2F0aW9uFAKEMACAROON',
      proof: 'ab'.repeat(32),
      settledSats: 1026
    });

    const results = await retryUnredeemed({
      db,
      ledger,
      creds,
      routes: buildRoutes(['direct-l402'], { resolveDns: PUBLIC_DNS }),
      fetchImpl: async () => new Response('recovered ok', { status: 200 }),
      timeoutMs: 5000
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].delivered, true);

    // spend_ledger repaired and original latency_ms preserved via COALESCE
    const ledgerRow = db.prepare('SELECT delivered, loss_sats, latency_ms FROM spend_ledger WHERE id = ?').get(ledgerId);
    assert.equal(ledgerRow.delivered, 1);
    assert.equal(ledgerRow.loss_sats, 0);
    assert.equal(ledgerRow.latency_ms, 3200);

    // merkle_receipts retains single immutable seq=1 for same ledger_id (no duplicate row)
    const allReceipts = db.prepare('SELECT seq, ledger_id, payload_json FROM merkle_receipts ORDER BY seq ASC').all();
    assert.equal(allReceipts.length, 1);
    assert.equal(allReceipts[0].seq, 1);
    assert.equal(allReceipts[0].ledger_id, ledgerId);

    const proof1 = store.getProof(1);
    assert.equal(proof1.tree_size, 1);
    assert.equal(verifyReceiptProof(proof1).valid, true);

    // Crash-orphaned delivered IS NULL row gets 1 signed receipt on recovery (seq=2)
    const orphanLedgerId = ledger.recordSettlement(makeSettlement({ serviceId: 'svc-orphan', settledSats: 500, feeSats: 0 }));
    creds.record({
      ledgerId: orphanLedgerId,
      serviceId: 'svc-orphan',
      upstream: 'https://api.example.com/v1',
      route: 'direct-l402',
      redeemUrl: 'https://api.example.com/v1',
      httpMethod: 'GET',
      body: null,
      credential: 'MDAxOWxvY2F0aW9uFAKEMACAROON2',
      proof: 'cd'.repeat(32),
      settledSats: 500
    });
    const orphanRes = await retryUnredeemed({
      db,
      ledger,
      creds,
      routes: buildRoutes(['direct-l402'], { resolveDns: PUBLIC_DNS }),
      fetchImpl: async () => new Response('orphan recovered', { status: 200 }),
      timeoutMs: 5000
    });
    assert.equal(orphanRes.length, 1);
    assert.equal(orphanRes[0].delivered, true);
    const proof2 = store.getProof(2);
    assert.equal(proof2.tree_size, 2);
    assert.equal(verifyReceiptProof(proof2).valid, true);
  });
});

// =========================================================================
// 6. Key Rotation
// =========================================================================
describe('6. Key rotation via receipt_signing_keys', () => {
  test('rotating from Key A to Key B keeps both latest STH proofs and historical Key A lookup verifiable offline', async (t) => {
    const { createReceiptStore, verifyReceiptProof } = await import('../dist/receipts.js');
    const kpA = makeEd25519Keypair();
    const kpB = makeEd25519Keypair();
    const { db } = freshDb(t);

    const storeA = createReceiptStore(db, { signingKey: kpA.privateKeyPem });
    const ledgerA = createLedger(db, { receiptStore: storeA });
    const lid1 = ledgerA.recordSettlement(makeSettlement({ serviceId: 'svc-rot-1' }));
    ledgerA.recordDelivery(lid1, { delivered: true, latencyMs: 100 });
    const historicalProof1 = storeA.getProof(1);
    assert.equal(verifyReceiptProof(historicalProof1).valid, true);

    // Rotate to Key B on the same DB — verify historical leaf 1 works BEFORE Key B appends anything
    const storeB = createReceiptStore(db, { signingKey: kpB.privateKeyPem });
    const preAppendProof1 = storeB.getProof(1);
    assert.equal(preAppendProof1.public_key_id, storeA.publicKeyId);
    assert.equal(verifyReceiptProof(preAppendProof1).valid, true);

    const ledgerB = createLedger(db, { receiptStore: storeB });
    const lid2 = ledgerB.recordSettlement(makeSettlement({ serviceId: 'svc-rot-2' }));
    ledgerB.recordDelivery(lid2, { delivered: true, latencyMs: 110 });

    // Proof for leaf 1 under latest STH (signed by Key B) verifies cleanly
    const rotatedProof1 = storeB.getProof(1);
    assert.equal(rotatedProof1.tree_size, 2);
    assert.equal(rotatedProof1.public_key_id, storeB.publicKeyId);
    assert.equal(verifyReceiptProof(rotatedProof1).valid, true);

    // Historical Key A is still persisted in receipt_signing_keys and verifies the historical seq=1 STH
    const keyRowA = db
      .prepare('SELECT public_key_pem FROM receipt_signing_keys WHERE public_key_id = ?')
      .get(storeA.publicKeyId);
    assert.ok(keyRowA);
    assert.equal(
      verifyReceiptProof({ ...historicalProof1, public_key_pem: keyRowA.public_key_pem }).valid,
      true
    );
  });
});

// =========================================================================
// 7. End-to-End invoke (real-funds adapter, mandated vs consent, vk vs 402r, failure)
// =========================================================================
describe('7. End-to-end invoke bilateral Merkle receipts', () => {
  test('mandated vs consent flows produce identical tool_schema_hash, hashed preimage, vk vs null buyer_vk_id, and failure _meta', async (t) => {
    const { verifyReceiptProof } = await import('../dist/receipts.js');
    const kp = makeEd25519Keypair();
    const rawPreimage = 'de'.repeat(32);
    const expectedPaymentHash = createHash('sha256').update(Buffer.from(rawPreimage, 'hex')).digest('hex');

    const realAdapter = {
      name: 'fake-golem-real',
      minSats: 333,
      movesRealFunds: true,
      payInvoice: async () => ({
        proof: rawPreimage,
        proofKind: 'preimage',
        preimage: rawPreimage,
        paidSats: 580,
        paidAmount: '580',
        feeSats: 2,
        durationMs: 5
      })
    };

    const dataDir = mkdtempSync(join(tmpdir(), 'receipts-e2e-'));
    const config = loadConfig({
      ...MIN_ENV,
      ROUTER_DATA_DIR: dataDir,
      ROUTER_AUTH_MODE: 'required',
      ROUTER_RECEIPTS_ENABLED: 'true',
      ROUTER_RECEIPT_SIGNING_KEY: kp.privateKeyPem
    });

    let redeemStatus = 200;
    const baseFetch = makeV2Fetch();
    const dynamicFetch = async (url, init) => {
      const u = String(url);
      if (u.startsWith('https://l402.space/l402/') && (init?.headers?.Authorization || init?.headers?.authorization)) {
        if (redeemStatus !== 200) return new Response('upstream exploded', { status: redeemStatus });
      }
      return baseFetch(url, init);
    };

    const { app, shutdown, routerDb, receiptStore, billingLedger } = createRouterApp(config, {
      fetchImpl: dynamicFetch,
      resolveDns: PUBLIC_DNS,
      adapter: realAdapter,
      btcUsd: async () => 50000
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });

    // Seed ledger balances for both principals
    const aliceAcct = 'acct_' + 'a1'.repeat(16);
    const nowMs = Date.now();
    routerDb
      .prepare(
        'INSERT INTO accounts (account_id, account_token_hash, stripe_customer_id, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?, ?)'
      )
      .run(aliceAcct, 'cus_failover_test', nowMs, nowMs);
    billingLedger.creditAccount({
      accountId: aliceAcct,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 100_000_000,
      refId: 'seed:alice'
    });
    billingLedger.creditAccount({
      accountId: 'bob-legacy',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 100_000_000,
      refId: 'seed:bob'
    });

    // Issue vk_macaroon for alice-delegated (1-RT account-backed) and legacy 402r_ for bob-legacy (2-RT consent)
    const { vkId, token: vkToken } = issueVerificationKey(routerDb, aliceAcct, {
      encryptionKeyHex: STATE_KEY
    });
    const legacyToken = issueToken(routerDb, 'bob-legacy');

    const invokeArgs = { capability: 'ai-llm', input: 'hello secret prompt', max_price_usd: 1.0 };

    // A) Legacy 402r_ caller — two-round-trip consent flow
    const bobFirst = await callMcp(baseUrl, invokeArgs, { token: legacyToken });
    assert.ok(bobFirst.body.result.requestState, 'expected consent elicitation for legacy 402r_ caller');
    const bobRes = await callMcp(baseUrl, invokeArgs, {
      token: legacyToken,
      requestState: bobFirst.body.result.requestState,
      inputResponses: { consent: { action: 'accept', content: { approve: true } } }
    });
    assert.ok(!bobRes.body.result.isError, JSON.stringify(bobRes.body));
    const bobStruct = bobRes.body.result.structuredContent;
    const bobMeta = bobRes.body.result._meta['io.402index/receipt'];
    assert.equal(Object.hasOwn(bobStruct, 'data'), true, 'structuredContent retains data');
    assert.equal(Object.hasOwn(bobMeta, 'data'), false, '_meta receipt omits data');
    const { data: _bobData, ...bobStructWithoutData } = bobStruct;
    assert.deepEqual(bobMeta, bobStructWithoutData, 'T11a parity: _meta receipt === structuredContent minus data');
    assert.ok(bobStruct.receipt, 'receipt summary present');
    assert.equal(bobStruct.receipt.receipt_seq, 1);
    assert.equal(bobStruct.receipt.buyer_vk_id, null, 'legacy 402r_ caller MUST have buyer_vk_id: null (never principal)');
    assert.match(bobStruct.receipt.tool_schema_hash, /^[0-9a-f]{64}$/);

    // B) Delegated vk_macaroon caller — single-round-trip ledger flow
    const aliceSecond = await callMcp(baseUrl, invokeArgs, { token: vkToken });
    assert.ok(!aliceSecond.body.result.isError, JSON.stringify(aliceSecond.body));
    const aliceStruct = aliceSecond.body.result.structuredContent;
    const aliceMeta = aliceSecond.body.result._meta['io.402index/receipt'];
    assert.equal(Object.hasOwn(aliceStruct, 'data'), true, 'structuredContent retains data');
    assert.equal(Object.hasOwn(aliceMeta, 'data'), false, '_meta receipt omits data');
    const { data: _aliceData, ...aliceStructWithoutData } = aliceStruct;
    assert.deepEqual(aliceMeta, aliceStructWithoutData);
    assert.equal(aliceStruct.receipt.receipt_seq, 2);
    assert.equal(aliceStruct.receipt.buyer_vk_id, vkId);
    assert.equal(
      aliceStruct.receipt.tool_schema_hash,
      bobStruct.receipt.tool_schema_hash,
      'tool_schema_hash must match across direct-ledger and consent flows'
    );

    // C) Post-settlement UPSTREAM_FAILED — isError: true, NO structuredContent, _meta carries receipt summary
    redeemStatus = 502;
    const failRes = await callMcp(baseUrl, invokeArgs, { token: vkToken });
    assert.equal(failRes.body.result.isError, true);
    assert.equal(failRes.body.result.structuredContent, undefined, 'failed invoke MUST omit structuredContent');
    assert.ok(failRes.body.result._meta?.['io.402index/receipt']?.receipt, 'failed invoke attaches receipt in _meta');
    assert.equal(failRes.body.result._meta['io.402index/receipt'].receipt.receipt_seq, 3);
    const failedReceipt = failRes.body.result._meta['io.402index/receipt'].receipt;
    assert.match(failRes.body.result.content[0].text, /^UPSTREAM_FAILED\b/);
    assert.ok(
      failRes.body.result.content[0].text.includes(`(receipt #3, leaf ${failedReceipt.leaf_hash})`),
      `expected failed invoke text to include receipt reference, got: ${failRes.body.result.content[0].text}`
    );

    // Root public GET /receipts/:seq/proof is removed (404); verify all 3 receipts via receiptStore
    // and check zero raw preimage/principal/prompt leakage
    for (const seq of [1, 2, 3]) {
      const removedRes = await fetch(`${baseUrl}/receipts/${seq}/proof`);
      assert.equal(removedRes.status, 404);
      const proofBody = receiptStore.getProof(seq);
      assert.ok(proofBody, `expected proof for seq=${seq}`);
      assert.equal(verifyReceiptProof(proofBody).valid, true);
      assert.equal(proofBody.payload.upstream_payment_proof, expectedPaymentHash);
      const serialized = JSON.stringify(proofBody);
      assert.equal(serialized.includes(rawPreimage), false, 'raw preimage must NEVER appear');
      assert.equal(serialized.includes(aliceAcct), false, 'principal must NEVER appear');
      assert.equal(serialized.includes('bob-legacy'), false, 'principal must NEVER appear');
      assert.equal(serialized.includes('hello secret prompt'), false, 'buyer input must NEVER appear');
    }
  });

  test('failover preserves primary non-null failedReceiptSummary when secondary hop fails without recording a receipt', async (t) => {
    const kp = makeEd25519Keypair();
    const rawPreimage = 'cd'.repeat(32);
    const x402Challenge = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepts: [
          {
            scheme: 'exact',
            network: 'eip155:8453',
            asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            amount: '10000',
            payTo: '0x1111111111111111111111111111111111111111',
            maxTimeoutSeconds: 60
          }
        ]
      }),
      'utf8'
    ).toString('base64');

    const registry = createAdapterRegistry();
    registry.register({
      name: 'fake-golem-real',
      minSats: 333,
      rails: ['l402'],
      networks: ['*'],
      movesRealFunds: true,
      canSettle: (req) => req.rail === 'l402',
      payInvoice: async () => ({
        proof: rawPreimage,
        proofKind: 'preimage',
        preimage: rawPreimage,
        paidSats: 580,
        paidAmount: '580',
        feeSats: 2,
        durationMs: 5
      }),
      pay: async () => ({
        proof: rawPreimage,
        proofKind: 'preimage',
        preimage: rawPreimage,
        paidSats: 580,
        paidAmount: '580',
        feeSats: 2,
        durationMs: 5
      })
    });
    registry.register({
      name: 'mock',
      minSats: 0,
      rails: ['x402'],
      networks: ['*'],
      movesRealFunds: false,
      canSettle: (req) => req.rail === 'x402',
      payInvoice: async () => {
        throw new Error('not l402');
      },
      pay: async (req) => ({
        proof: Buffer.from(JSON.stringify({ x402Version: 2, payload: { sig: '0xmock' } }), 'utf8').toString('base64'),
        proofKind: 'x402_payload',
        paidSats: 0,
        paidAmount: req.amount,
        feeSats: 0,
        durationMs: 2
      })
    });

    const primaryRoute = {
      ...makeV2Route({
        id: 'svc-primary-real-fail',
        name: 'Primary Real L402',
        url: 'https://primary-l402.example/v1/chat/completions',
        protocol: 'L402',
        rails: ['L402'],
        price_sats: 580
      }),
      privacy_tier: 'green',
      fallbacks: [
        {
          id: 'svc-fallback-mock-fail',
          name: 'Fallback Mock X402',
          url: 'https://fallback-x402.example/v1/chat/completions',
          protocol: 'x402',
          rails: ['x402'],
          http_method: 'POST',
          capabilities: ['ai-llm', 'chat'],
          supply_tier: 'verified',
          privacy_tier: 'green',
          health_status: 'healthy',
          price_usd: 0.01,
          hops: 1,
          priority: 1
        }
      ]
    };

    let fallbackProbeCount = 0;
    let fallbackRedeemCount = 0;
    const failoverFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/capabilities/') && u.includes('/routes')) {
        return new Response(JSON.stringify({ routes: [primaryRoute] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v2/discover')) {
        return new Response(JSON.stringify({ candidates: [primaryRoute] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u.includes('/api/v1/services')) {
        return new Response(JSON.stringify({ services: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (u === 'https://primary-l402.example/v1/chat/completions') {
        const hdrs = new Headers(init.headers);
        if (!hdrs.get('authorization')) {
          return new Response(JSON.stringify(fx402.body), {
            status: 402,
            headers: { 'www-authenticate': fx402.wwwAuthenticate, 'content-type': 'application/json' }
          });
        }
        return new Response('primary upstream exploded', { status: 502 });
      }
      if (u === 'https://fallback-x402.example/v1/chat/completions') {
        const hdrs = new Headers(init.headers);
        if (!hdrs.get('payment-signature')) {
          fallbackProbeCount += 1;
          return new Response(JSON.stringify({ error: 'payment required' }), {
            status: 402,
            headers: { 'payment-required': x402Challenge, 'content-type': 'application/json' }
          });
        }
        fallbackRedeemCount += 1;
        return new Response('fallback upstream exploded', { status: 503 });
      }
      throw new Error(`failoverFetch: unexpected URL ${u}`);
    };

    const dataDir = mkdtempSync(join(tmpdir(), 'receipts-failover-'));
    const config = loadConfig({
      ...MIN_ENV,
      ROUTER_DATA_DIR: dataDir,
      ROUTER_AUTH_MODE: 'required',
      ROUTER_ROUTE_ORDER: 'direct-l402,direct-x402',
      ROUTER_RECEIPTS_ENABLED: 'true',
      ROUTER_RECEIPT_SIGNING_KEY: kp.privateKeyPem
    });

    const { app, shutdown, routerDb, billingLedger } = createRouterApp(config, {
      fetchImpl: failoverFetch,
      resolveDns: PUBLIC_DNS,
      registry,
      btcUsd: async () => 50000
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });

    const aliceAcct = 'acct_' + 'b2'.repeat(16);
    const nowMs = Date.now();
    routerDb
      .prepare(
        'INSERT INTO accounts (account_id, account_token_hash, stripe_customer_id, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?, ?)'
      )
      .run(aliceAcct, 'cus_failover_test', nowMs, nowMs);
    billingLedger.creditAccount({
      accountId: aliceAcct,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 100_000_000,
      refId: 'seed:alice-failover'
    });
    const { token: vkToken } = issueVerificationKey(routerDb, aliceAcct, {
      encryptionKeyHex: STATE_KEY
    });

    const failRes = await callMcp(
      baseUrl,
      { capability: 'ai-llm', input: 'hello failover test', max_price_usd: 1.0 },
      { token: vkToken }
    );

    assert.equal(fallbackProbeCount, 1, 'secondary fallback hop must be probed');
    assert.equal(fallbackRedeemCount, 1, 'secondary fallback hop must settle and fail on redeem');
    const dbReceipts = routerDb.prepare('SELECT seq, service_id, leaf_hash FROM merkle_receipts ORDER BY seq ASC').all();
    assert.equal(dbReceipts.length, 1, 'only primary real-funds hop should record a merkle receipt');
    assert.equal(dbReceipts[0].service_id, 'svc-primary-real-fail');

    assert.equal(failRes.body.result.isError, true);
    assert.equal(failRes.body.result.structuredContent, undefined);
    const preservedReceipt = failRes.body.result._meta?.['io.402index/receipt']?.receipt;
    assert.ok(preservedReceipt, 'primary failed receipt summary must not be clobbered by null secondary hop');
    assert.equal(preservedReceipt.receipt_seq, 1);
    assert.equal(preservedReceipt.leaf_hash, dbReceipts[0].leaf_hash);
    assert.match(failRes.body.result.content[0].text, /^UPSTREAM_FAILED\b/);
    assert.ok(
      failRes.body.result.content[0].text.includes(`(receipt #1, leaf ${dbReceipts[0].leaf_hash})`),
      `expected failed failover text to preserve primary receipt reference, got: ${failRes.body.result.content[0].text}`
    );
  });
});

// =========================================================================
// 8. HTTP Endpoints: GET /receipts/:seq/proof & GET /internal/receipts/root
// =========================================================================
describe('8. HTTP endpoints (removed root proof + internal root)', () => {
  test('disabled mode returns 404 on removed /receipts/:seq/proof and 200 { ok: true, enabled: false } on /internal/receipts/root', async (t) => {
    const internalSecret = 'test-receipts-internal-secret';
    const dataDir = mkdtempSync(join(tmpdir(), 'receipts-http-disabled-'));
    const config = loadConfig({
      ...MIN_ENV,
      ROUTER_DATA_DIR: dataDir,
      ROUTER_INTERNAL_SECRET: internalSecret
    });
    const { app, shutdown } = createRouterApp(config);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });

    const proofRes = await fetch(`${baseUrl}/receipts/1/proof`);
    assert.equal(proofRes.status, 404);

    // /internal/receipts/root fails closed on missing/wrong auth
    const noAuth = await fetch(`${baseUrl}/internal/receipts/root`);
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.headers.get('cache-control'), 'no-store');

    const rootRes = await fetch(`${baseUrl}/internal/receipts/root`, {
      headers: { Authorization: `Bearer ${internalSecret}` }
    });
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await rootRes.json(), {
      ok: true,
      enabled: false,
      count: 0,
      latest_seq: null,
      tree_root: null,
      public_key_id: null,
      recent_receipts: []
    });
  });

  test('/internal/receipts/root returns 503 when neither admin nor internal secret is configured', async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'receipts-http-nosecret-'));
    const config = loadConfig({ ...MIN_ENV, ROUTER_DATA_DIR: dataDir });
    const { app, shutdown } = createRouterApp(config);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });

    const res = await fetch(`http://127.0.0.1:${port}/internal/receipts/root`);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });

  test('enabled mode removes public /receipts/:seq/proof (404), produces offline-verifiable proofs, and serves non-PII internal root', async (t) => {
    const { verifyReceiptProof } = await import('../dist/receipts.js');
    const kp = makeEd25519Keypair();
    const internalSecret = 'test-receipts-internal-secret-enabled';
    const dataDir = mkdtempSync(join(tmpdir(), 'receipts-http-enabled-'));
    const config = loadConfig({
      ...MIN_ENV,
      ROUTER_DATA_DIR: dataDir,
      ROUTER_INTERNAL_SECRET: internalSecret,
      ROUTER_RECEIPTS_ENABLED: 'true',
      ROUTER_RECEIPT_SIGNING_KEY: kp.privateKeyPem
    });

    const { app, shutdown, routerDb, receiptStore } = createRouterApp(config);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });

    // Seed 2 receipts using ledger wired to the same receiptStore
    const ledger = createLedger(routerDb, { receiptStore });
    const lid1 = ledger.recordSettlement(makeSettlement({ serviceId: 'svc-http-1', principal: 'secret-principal-name' }));
    ledger.recordDelivery(lid1, { delivered: true, latencyMs: 80 });
    const lid2 = ledger.recordSettlement(makeSettlement({ serviceId: 'svc-http-2', principal: 'secret-principal-name' }));
    ledger.recordDelivery(lid2, { delivered: false, latencyMs: 200, failureReason: 'upstream returned 503' });

    // Unauthenticated root /receipts/:seq/proof is removed (404)
    const removedProof = await rawHttpGet({
      port,
      path: '/receipts/1/proof',
      headers: { 'X-Forwarded-For': '198.51.100.60' }
    });
    assert.equal(removedProof.status, 404);

    // Offline proof verification via receiptStore
    const proof1 = receiptStore.getProof(1);
    assert.ok(proof1);
    assert.equal(verifyReceiptProof(proof1).valid, true);

    // /internal/receipts/root returns non-PII summary matching proof's tree_root
    const badQuery = await fetch(`${baseUrl}/internal/receipts/root?foo[bar]=1`, {
      headers: { Authorization: `Bearer ${internalSecret}` }
    });
    assert.equal(badQuery.status, 400);

    const rootRes = await fetch(`${baseUrl}/internal/receipts/root`, {
      headers: { Authorization: `Bearer ${internalSecret}` }
    });
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers.get('cache-control'), 'no-store');
    const rootBody = await rootRes.json();
    assert.equal(rootBody.ok, true);
    assert.equal(rootBody.enabled, true);
    assert.equal(rootBody.count, 2);
    assert.equal(rootBody.latest_seq, 2);
    assert.equal(rootBody.tree_root, proof1.tree_root);
    assert.equal(rootBody.public_key_id, proof1.public_key_id);
    assert.equal(rootBody.recent_receipts.length, 2);
    assert.equal(rootBody.recent_receipts[0].seq, 2);
    assert.equal(rootBody.recent_receipts[0].delivered, false);
    assert.equal(rootBody.recent_receipts[0].refund_reason, 'upstream_http_503');
    assert.equal(rootBody.recent_receipts[1].seq, 1);
    assert.equal(rootBody.recent_receipts[1].delivered, true);
    assert.equal(JSON.stringify(rootBody).includes('secret-principal-name'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(rootBody.recent_receipts[0], 'principal'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(rootBody.recent_receipts[0], 'payment_intent'), false);
  });

  test('ROUTER_ALLOWED_HOSTS protects mcpApp while /internal/receipts/root bypasses it', async (t) => {
    const kp = makeEd25519Keypair();
    const internalSecret = 'test-receipts-host-secret';
    const dataDir = mkdtempSync(join(tmpdir(), 'receipts-http-hosts-'));
    const config = loadConfig({
      ...MIN_ENV,
      ROUTER_DATA_DIR: dataDir,
      ROUTER_INTERNAL_SECRET: internalSecret,
      ROUTER_ALLOWED_HOSTS: 'router.402index.io',
      ROUTER_AUTH_MODE: 'required',
      ROUTER_RECEIPTS_ENABLED: 'true',
      ROUTER_RECEIPT_SIGNING_KEY: kp.privateKeyPem
    });

    const { app, shutdown } = createRouterApp(config);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });

    // Disallowed Host -> /receipts/1/proof rejected (403), /internal/receipts/root allowed (200)
    const blockedProof = await rawHttpGet({ port, path: '/receipts/1/proof', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(blockedProof.status, 403);

    const internalRoot = await rawHttpGet({
      port,
      path: '/internal/receipts/root',
      headers: { Host: `router.railway.internal:${port}`, Authorization: `Bearer ${internalSecret}` }
    });
    assert.equal(internalRoot.status, 200);
    assert.equal(internalRoot.body.enabled, true);

    // Allowed Host -> removed route returns 404
    const r = await rawHttpGet({
      port,
      path: '/receipts/1/proof',
      headers: { Host: 'router.402index.io', 'X-Forwarded-For': '198.51.100.1' }
    });
    assert.equal(r.status, 404);
  });
});

// =========================================================================
// 9. Zero-Trust Receipt Verification: v2 buyer_commitment, verification spec,
//    mixed v1+v2 trees, independent offline verifier & /.well-known/402index-receipt-keys.json
// =========================================================================
describe('9. Zero-trust receipt verification (v2 privacy, verification metadata, /.well-known keys)', () => {
  test('mixed v1+v2 real-SQLite tree: v2 buyer_commitment privacy, verification spec, and signed_message tamper rejection', async (t) => {
    const {
      canonicalJson,
      computeBuyerCommitment,
      createReceiptStore,
      hashLeaf,
      verifyReceiptProof
    } = await import('../dist/receipts.js');
    const { createPrivateKey, sign } = await import('node:crypto');

    // Deterministic computeBuyerCommitment validation
    const fixedSalt = Buffer.alloc(32, 0x42);
    const expectedCommit = createHash('sha256')
      .update('402index-buyer-commitment-v2:', 'utf8')
      .update(fixedSalt)
      .update(':', 'utf8')
      .update('vk_alice_1', 'utf8')
      .digest('hex');
    assert.equal(computeBuyerCommitment('vk_alice_1', fixedSalt), expectedCommit);
    assert.match(expectedCommit, /^[0-9a-f]{64}$/);
    assert.throws(() => computeBuyerCommitment(''), /buyerVkId/);
    assert.throws(() => computeBuyerCommitment('   '), /buyerVkId/);
    assert.throws(() => computeBuyerCommitment('vk_alice_1', Buffer.alloc(16)), /32-byte/);

    const kp = makeEd25519Keypair();
    const privKeyObj = createPrivateKey(kp.privateKeyPem);
    const { db } = freshDb(t);
    const customKeysUrl = 'https://console.example.test/.well-known/402index-receipt-keys.json';
    const store = createReceiptStore(db, { signingKey: kp.privateKeyPem, keysUrl: customKeysUrl });

    // Seed a historical 13-key v1 row (seq=1) directly into merkle_receipts + merkle_nodes
    const v1Payload = {
      buyer_vk_id: 'vk_legacy_v1_buyer',
      charged_usd: 0.25,
      delivered: true,
      latency_ms: 95,
      ledger_id: 101,
      loss_sats: 0,
      rail: 'l402',
      refund_reason: null,
      resolved_at: '2026-12-01 00:00:00',
      service_id: 'svc-v1-legacy',
      tool_schema_hash: 'aa'.repeat(32),
      upstream: 'https://v1.example.com/api',
      upstream_payment_proof: 'bb'.repeat(32)
    };
    assert.equal(Object.keys(v1Payload).length, 13);
    const v1PayloadJson = canonicalJson(v1Payload);
    const v1LeafHex = hashLeaf(v1PayloadJson).toString('hex');
    const v1SthJson = canonicalJson({
      public_key_id: store.publicKeyId,
      tree_root: v1LeafHex,
      tree_size: 1
    });
    const v1Sig = sign(null, Buffer.from(v1SthJson, 'utf8'), privKeyObj).toString('base64');
    db.prepare('INSERT INTO merkle_nodes (level, node_index, hash) VALUES (0, 0, ?)').run(v1LeafHex);
    db.prepare(`
      INSERT INTO merkle_receipts
        (seq, ledger_id, buyer_vk_id, service_id, leaf_hash, tree_root, signature, public_key_id, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      1,
      101,
      'vk_legacy_v1_buyer',
      'svc-v1-legacy',
      v1LeafHex,
      v1LeafHex,
      v1Sig,
      store.publicKeyId,
      v1PayloadJson,
      v1Payload.resolved_at
    );

    // Append keyed v2 (seq=2), second keyed v2 for same buyer (seq=3), and non-keyed v2 (seq=4)
    const buyerVk = 'vk_privacy_buyer_999';
    const r2 = store.append({
      buyer_vk_id: buyerVk,
      charged_usd: 0.05,
      delivered: true,
      latency_ms: 40,
      ledger_id: 102,
      loss_sats: 0,
      rail: 'x402',
      refund_reason: null,
      resolved_at: '2026-12-30 12:00:00',
      service_id: 'svc-v2-a',
      tool_schema_hash: 'cc'.repeat(32),
      upstream: 'https://v2.example.com/a',
      upstream_payment_proof: 'dd'.repeat(32)
    });
    const r3 = store.append({
      buyer_vk_id: buyerVk,
      charged_usd: 0.06,
      delivered: true,
      latency_ms: 45,
      ledger_id: 103,
      loss_sats: 0,
      rail: 'x402',
      refund_reason: null,
      resolved_at: '2026-12-30 12:01:00',
      service_id: 'svc-v2-b',
      tool_schema_hash: 'cc'.repeat(32),
      upstream: 'https://v2.example.com/b',
      upstream_payment_proof: 'ee'.repeat(32)
    });
    const r4 = store.append({
      buyer_vk_id: null,
      charged_usd: 0.07,
      delivered: true,
      latency_ms: 50,
      ledger_id: 104,
      loss_sats: 0,
      rail: 'l402',
      refund_reason: null,
      resolved_at: '2026-12-30 12:02:00',
      service_id: 'svc-v2-null-vk',
      tool_schema_hash: 'ff'.repeat(32),
      upstream: 'https://v2.example.com/c',
      upstream_payment_proof: '11'.repeat(32)
    });

    assert.equal(r2.buyer_vk_id, buyerVk);
    assert.equal(r3.buyer_vk_id, buyerVk);
    assert.equal(r4.buyer_vk_id, null);

    // Check merkle_receipts.buyer_vk_id column still retains raw buyer_vk_id for tenant auth
    const row2Col = db.prepare('SELECT buyer_vk_id FROM merkle_receipts WHERE seq = 2').get();
    assert.equal(row2Col.buyer_vk_id, buyerVk);

    const p1Owner = store.getProofWithOwner(1);
    const p2Owner = store.getProofWithOwner(2);
    const p3Owner = store.getProofWithOwner(3);
    const p4Owner = store.getProofWithOwner(4);
    assert.equal(p1Owner.buyerVkId, 'vk_legacy_v1_buyer');
    assert.equal(p2Owner.buyerVkId, buyerVk);
    assert.equal(p3Owner.buyerVkId, buyerVk);
    assert.equal(p4Owner.buyerVkId, null);

    const p1 = p1Owner.proof;
    const p2 = p2Owner.proof;
    const p3 = p3Owner.proof;
    const p4 = p4Owner.proof;

    // Verification metadata assertions
    assert.equal(p1.verification.spec, '402index-merkle-receipt-v1');
    assert.equal(p2.verification.spec, '402index-merkle-receipt-v2');
    assert.equal(p3.verification.spec, '402index-merkle-receipt-v2');
    assert.equal(p4.verification.spec, '402index-merkle-receipt-v2', 'non-keyed v2 must still report v2 spec');

    for (const p of [p1, p2, p3, p4]) {
      assert.equal(p.verification.hash_alg, 'sha256');
      assert.equal(p.verification.merkle_scheme, 'rfc6962');
      assert.equal(p.verification.leaf_prefix_hex, '00');
      assert.equal(p.verification.node_prefix_hex, '01');
      assert.equal(p.verification.canonicalization, 'sorted-keys-compact-json');
      assert.equal(p.verification.signature_alg, 'ed25519');
      assert.deepEqual(p.verification.sth_fields, ['public_key_id', 'tree_root', 'tree_size']);
      assert.equal(
        p.verification.signed_message,
        canonicalJson({
          public_key_id: p.public_key_id,
          tree_root: p.tree_root,
          tree_size: p.tree_size
        })
      );
      assert.equal(p.verification.public_key_id_alg, 'sha256-spki-der');
      assert.equal(p.verification.keys_url, customKeysUrl);
      assert.equal(verifyReceiptProof(p).valid, true);
    }

    // Privacy assertions for v2
    assert.equal(Object.hasOwn(p2.payload, 'buyer_vk_id'), false);
    assert.equal(Object.hasOwn(p2.payload, 'buyer_commitment'), true);
    assert.match(p2.payload.buyer_commitment, /^[0-9a-f]{64}$/);
    assert.match(p3.payload.buyer_commitment, /^[0-9a-f]{64}$/);
    assert.notEqual(
      p2.payload.buyer_commitment,
      p3.payload.buyer_commitment,
      'two receipts for the same buyer_vk_id must have distinct salted buyer_commitment values'
    );
    assert.equal(p4.payload.buyer_commitment, null);
    assert.equal(JSON.stringify(p2).includes(buyerVk), false, 'v2 proof must never leak raw buyer_vk_id');
    assert.equal(JSON.stringify(p3).includes(buyerVk), false, 'v2 proof must never leak raw buyer_vk_id');

    // Proof without verification remains valid
    const withoutVerif = { ...p2 };
    delete withoutVerif.verification;
    assert.equal(verifyReceiptProof(withoutVerif).valid, true);

    // Tampered verification.signed_message or malformed verification must fail even with valid Ed25519 signature
    assert.equal(
      verifyReceiptProof({
        ...p2,
        verification: { ...p2.verification, signed_message: '{"tampered":true}' }
      }).valid,
      false
    );
    assert.equal(
      verifyReceiptProof({
        ...p2,
        verification: { ...p2.verification, signed_message: null }
      }).valid,
      false
    );
    for (const badVerif of [null, [], 'invalid', 123]) {
      assert.equal(verifyReceiptProof({ ...p2, verification: badVerif }).valid, false);
    }
  });

  test('independent zero-trust offline verifier verifies a v2 receipt using ONLY node:crypto, proof, proof.verification, and /.well-known/402index-receipt-keys.json', async (t) => {
    const crypto = await import('node:crypto');
    const kp = makeEd25519Keypair();
    const dataDir = mkdtempSync(join(tmpdir(), 'receipts-zero-trust-'));
    const config = loadConfig({
      ...MIN_ENV,
      ROUTER_DATA_DIR: dataDir,
      ROUTER_RECEIPTS_ENABLED: 'true',
      ROUTER_RECEIPT_SIGNING_KEY: kp.privateKeyPem,
      CONSOLE_PUBLIC_URL: 'https://402index.io'
    });
    const { app, shutdown, routerDb, receiptStore } = createRouterApp(config);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    t.after(async () => {
      await shutdown();
      await new Promise((resolve) => server.close(resolve));
    });

    const buyerVk = 'vk_zero_trust_independent_42';
    const ledger = createLedger(routerDb, { receiptStore });
    for (let i = 1; i <= 3; i++) {
      const lid = ledger.recordSettlement(makeSettlement({ vkId: buyerVk, serviceId: `svc-zt-${i}` }));
      ledger.recordDelivery(lid, { delivered: true, latencyMs: 25 * i });
    }

    const proof = receiptStore.getProof(2);
    assert.ok(proof);
    assert.equal(JSON.stringify(proof).includes(buyerVk), false, 'raw buyer_vk_id must not appear in proof JSON');

    const keysRes = await fetch(`${baseUrl}/.well-known/402index-receipt-keys.json`);
    assert.equal(keysRes.status, 200);
    const keysDoc = await keysRes.json();

    // Standalone canonical JSON using ONLY spec description (no router imports!)
    function standaloneCanonicalJson(val) {
      if (val === null) return 'null';
      if (typeof val === 'boolean') return val ? 'true' : 'false';
      if (typeof val === 'string') return JSON.stringify(val);
      if (typeof val === 'number') return JSON.stringify(Object.is(val, -0) ? 0 : val);
      if (Array.isArray(val)) return `[${val.map(standaloneCanonicalJson).join(',')}]`;
      const keys = Object.keys(val).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${standaloneCanonicalJson(val[k])}`).join(',')}}`;
    }

    const v = proof.verification;
    assert.equal(v.spec, '402index-merkle-receipt-v2');
    assert.equal(v.keys_url, 'https://402index.io/.well-known/402index-receipt-keys.json');

    // 1. Locate signing key in public /.well-known/402index-receipt-keys.json
    const keyEntry = keysDoc.keys.find((k) => k.public_key_id === proof.public_key_id);
    assert.ok(keyEntry, 'public_key_id must be published in /.well-known/402index-receipt-keys.json');
    assert.equal(keyEntry.algorithm, 'Ed25519');
    assert.equal(keyEntry.status, 'active');

    // 2. Verify SPKI-DER SHA-256 fingerprint
    const pubKey = crypto.createPublicKey(keyEntry.public_key_pem);
    const computedKeyId = crypto
      .createHash(v.hash_alg)
      .update(pubKey.export({ type: 'spki', format: 'der' }))
      .digest('hex');
    assert.equal(computedKeyId, proof.public_key_id);

    // 3. Recompute leaf hash using leaf_prefix_hex
    const leafPrefix = Buffer.from(v.leaf_prefix_hex, 'hex');
    const nodePrefix = Buffer.from(v.node_prefix_hex, 'hex');
    const recomputedLeaf = crypto
      .createHash(v.hash_alg)
      .update(leafPrefix)
      .update(Buffer.from(standaloneCanonicalJson(proof.payload), 'utf8'))
      .digest();
    assert.equal(recomputedLeaf.toString('hex'), proof.leaf_hash);

    // 4. Walk Merkle proof using node_prefix_hex
    let cur = recomputedLeaf;
    for (const step of proof.proof) {
      const sib = Buffer.from(step.hash, 'hex');
      cur = crypto
        .createHash(v.hash_alg)
        .update(nodePrefix)
        .update(step.position === 'left' ? sib : cur)
        .update(step.position === 'left' ? cur : sib)
        .digest();
    }
    assert.equal(cur.toString('hex'), proof.tree_root);

    // 5. Recompute signed STH message from sth_fields and check strict equality with verification.signed_message
    const sthObj = {};
    for (const field of v.sth_fields) {
      sthObj[field] = proof[field];
    }
    const recomputedSthMessage = standaloneCanonicalJson(sthObj);
    assert.equal(recomputedSthMessage, v.signed_message);

    // 6. Verify Ed25519 signature over recomputed STH message
    const verified = crypto.verify(
      null,
      Buffer.from(recomputedSthMessage, 'utf8'),
      pubKey,
      Buffer.from(proof.signature, 'base64')
    );
    assert.equal(verified, true);
  });

  test('GET/HEAD/OPTIONS/POST /.well-known/402index-receipt-keys.json: empty tree, receipts, disabled, key rotation, rate-limit, mesh host rewrite, and sanitized 500', async (t) => {
    const { verify, createPublicKey } = await import('node:crypto');
    const { canonicalJson } = await import('../dist/receipts.js');
    const kpA = makeEd25519Keypair();
    const kpB = makeEd25519Keypair();
    const internalSecret = 'test-wk-mesh-secret-999';
    const dataDir = mkdtempSync(join(tmpdir(), 'receipts-wk-router-'));

    // A) Enabled with 0 rows -> latest_sth: null, active key present
    const cfgA = loadConfig({
      ...MIN_ENV,
      ROUTER_DATA_DIR: dataDir,
      ROUTER_INTERNAL_SECRET: internalSecret,
      ROUTER_ALLOWED_HOSTS: 'router.402index.io',
      ROUTER_RECEIPTS_ENABLED: 'true',
      ROUTER_RECEIPT_SIGNING_KEY: kpA.privateKeyPem
    });
    const rA = createRouterApp(cfgA, {
      receiptKeysRateLimit: { maxRequests: 20, windowMs: 60_000 }
    });
    const srvA = await new Promise((resolve) => {
      const s = rA.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const portA = srvA.address().port;

    const meshHeaders = {
      Host: `router.railway.internal:${portA}`,
      'X-402-Internal-Proxy-Secret': internalSecret
    };

    try {
      // Exact path mesh host rewrite succeeds even under ROUTER_ALLOWED_HOSTS
      const emptyRes = await rawHttpGet({
        port: portA,
        path: '/.well-known/402index-receipt-keys.json',
        headers: meshHeaders
      });
      assert.equal(emptyRes.status, 200);
      assert.equal(emptyRes.headers['access-control-allow-origin'], '*');
      assert.equal(emptyRes.headers['cross-origin-resource-policy'], 'cross-origin');
      assert.equal(emptyRes.headers['access-control-allow-methods'], 'GET, HEAD, OPTIONS');
      assert.equal(emptyRes.headers['cache-control'], 'public, max-age=60, stale-while-revalidate=300');
      assert.equal(emptyRes.body.latest_sth, null);
      assert.equal(emptyRes.body.keys.length, 1);
      assert.equal(emptyRes.body.keys[0].public_key_id, rA.receiptStore.publicKeyId);
      assert.equal(emptyRes.body.keys[0].algorithm, 'Ed25519');
      assert.equal(emptyRes.body.keys[0].status, 'active');

      // Non-exact path does NOT get mesh host rewrite under ROUTER_ALLOWED_HOSTS (403)
      const otherMesh = await rawHttpGet({
        port: portA,
        path: '/.well-known/other',
        headers: meshHeaders
      });
      assert.equal(otherMesh.status, 403);

      // Trailing slash, casing mismatch, and subpath with allowed Host -> 404
      for (const badPath of [
        '/.well-known/402index-receipt-keys.json/',
        '/.well-known/402INDEX-RECEIPT-KEYS.JSON',
        '/.well-known/402index-receipt-keys.json/extra'
      ]) {
        const res404 = await rawHttpGet({
          port: portA,
          path: badPath,
          headers: { Host: 'router.402index.io' }
        });
        assert.equal(res404.status, 404, `expected 404 for ${badPath}`);
      }

      // HEAD, OPTIONS, POST on allowed Host
      const headRes = await fetch(`http://127.0.0.1:${portA}/.well-known/402index-receipt-keys.json`, {
        method: 'HEAD',
        headers: { Host: 'router.402index.io', 'X-402-Internal-Proxy-Secret': internalSecret }
      });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('cache-control'), 'public, max-age=60, stale-while-revalidate=300');
      assert.equal(await headRes.text(), '');

      const optRes = await fetch(`http://127.0.0.1:${portA}/.well-known/402index-receipt-keys.json`, {
        method: 'OPTIONS',
        headers: { 'X-402-Internal-Proxy-Secret': internalSecret }
      });
      assert.equal(optRes.status, 204);
      assert.equal(optRes.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS');
      assert.equal(optRes.headers.get('access-control-max-age'), '86400');
      assert.equal(optRes.headers.get('cache-control'), 'no-store');

      const postRes = await fetch(`http://127.0.0.1:${portA}/.well-known/402index-receipt-keys.json`, {
        method: 'POST',
        headers: { 'X-402-Internal-Proxy-Secret': internalSecret }
      });
      assert.equal(postRes.status, 405);
      assert.equal(postRes.headers.get('allow'), 'GET, HEAD, OPTIONS');
      assert.equal(postRes.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await postRes.json(), { ok: false, error: 'Method Not Allowed' });

      // Append a receipt with Key A and check latest_sth
      const ledgerA = createLedger(rA.routerDb, { receiptStore: rA.receiptStore });
      const lid1 = ledgerA.recordSettlement(makeSettlement({ serviceId: 'svc-wk-1' }));
      ledgerA.recordDelivery(lid1, { delivered: true, latencyMs: 50 });

      const withSth = await rawHttpGet({
        port: portA,
        path: '/.well-known/402index-receipt-keys.json',
        headers: meshHeaders
      });
      assert.equal(withSth.status, 200);
      assert.equal(withSth.body.latest_sth.tree_size, 1);
      assert.equal(withSth.body.latest_sth.public_key_id, rA.receiptStore.publicKeyId);
    } finally {
      await rA.shutdown();
      await new Promise((resolve) => srvA.close(resolve));
    }

    // B) Rotate to Key B on the same dataDir — check BEFORE and AFTER Key B appends
    const cfgB = loadConfig({
      ...MIN_ENV,
      ROUTER_DATA_DIR: dataDir,
      ROUTER_INTERNAL_SECRET: internalSecret,
      ROUTER_RECEIPTS_ENABLED: 'true',
      ROUTER_RECEIPT_SIGNING_KEY: kpB.privateKeyPem
    });
    const rB = createRouterApp(cfgB, {
      receiptKeysRateLimit: { maxRequests: 2, windowMs: 60_000 }
    });
    const srvB = await new Promise((resolve) => {
      const s = rB.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const portB = srvB.address().port;
    t.after(async () => {
      await rB.shutdown();
      await new Promise((resolve) => srvB.close(resolve));
    });

    // Before Key B appends: Key B is active (first), Key A is retired (second), latest_sth signed by Key A verifies via retired key!
    const preRotRes = await rawHttpGet({
      port: portB,
      path: '/.well-known/402index-receipt-keys.json',
      headers: { 'X-Forwarded-For': '198.51.100.10' }
    });
    assert.equal(preRotRes.status, 200);
    assert.equal(preRotRes.body.keys.length, 2);
    assert.equal(preRotRes.body.keys[0].status, 'active');
    assert.equal(preRotRes.body.keys[0].public_key_id, rB.receiptStore.publicKeyId);
    assert.equal(preRotRes.body.keys[1].status, 'retired');
    const preSth = preRotRes.body.latest_sth;
    assert.equal(preSth.tree_size, 1);
    assert.equal(preSth.public_key_id, preRotRes.body.keys[1].public_key_id);
    const preMsg = canonicalJson({
      public_key_id: preSth.public_key_id,
      tree_root: preSth.tree_root,
      tree_size: preSth.tree_size
    });
    assert.equal(
      verify(null, Buffer.from(preMsg, 'utf8'), createPublicKey(preRotRes.body.keys[1].public_key_pem), Buffer.from(preSth.signature, 'base64')),
      true
    );

    // Append with Key B, then verify latest_sth verifies with Key B (active)
    const ledgerB = createLedger(rB.routerDb, { receiptStore: rB.receiptStore });
    const lid2 = ledgerB.recordSettlement(makeSettlement({ serviceId: 'svc-wk-2' }));
    ledgerB.recordDelivery(lid2, { delivered: true, latencyMs: 60 });

    const postRotRes = await rawHttpGet({
      port: portB,
      path: '/.well-known/402index-receipt-keys.json',
      headers: { 'X-Forwarded-For': '198.51.100.10' }
    });
    assert.equal(postRotRes.status, 200);
    assert.equal(postRotRes.body.keys.length, 2);
    assert.equal(postRotRes.body.keys[0].status, 'active');
    assert.equal(postRotRes.body.keys[1].status, 'retired');
    const postSth = postRotRes.body.latest_sth;
    assert.equal(postSth.tree_size, 2);
    assert.equal(postSth.public_key_id, rB.receiptStore.publicKeyId);
    const postMsg = canonicalJson({
      public_key_id: postSth.public_key_id,
      tree_root: postSth.tree_root,
      tree_size: postSth.tree_size
    });
    assert.equal(
      verify(null, Buffer.from(postMsg, 'utf8'), createPublicKey(postRotRes.body.keys[0].public_key_pem), Buffer.from(postSth.signature, 'base64')),
      true
    );

    // 3rd request from same IP hits rate limit (maxRequests: 2)
    const rlRes = await rawHttpGet({
      port: portB,
      path: '/.well-known/402index-receipt-keys.json',
      headers: { 'X-Forwarded-For': '198.51.100.10' }
    });
    assert.equal(rlRes.status, 429);
    assert.ok(Number(rlRes.headers['retry-after']) >= 1);
    assert.equal(rlRes.headers['cache-control'], 'no-store');

    // Sanitized 500 on unexpected DB error (zero secret leakage)
    rB.receiptStore.getKeysDocument = () => {
      throw new Error(`db exploded with secret=${internalSecret}`);
    };
    const errRes = await rawHttpGet({
      port: portB,
      path: '/.well-known/402index-receipt-keys.json',
      headers: { 'X-Forwarded-For': '198.51.100.99' }
    });
    assert.equal(errRes.status, 500);
    assert.equal(errRes.headers['cache-control'], 'no-store');
    assert.equal(errRes.body.ok, false);
    assert.equal(String(errRes.body.error).includes(internalSecret), false, '500 error must sanitize secrets');

    // C) Disabled receipts mode returns 200 { keys: [], latest_sth: null }
    const disabledDir = mkdtempSync(join(tmpdir(), 'receipts-wk-disabled-'));
    const cfgDisabled = loadConfig({
      ...MIN_ENV,
      ROUTER_DATA_DIR: disabledDir,
      ROUTER_RECEIPTS_ENABLED: 'false'
    });
    const rDisabled = createRouterApp(cfgDisabled);
    const srvDisabled = await new Promise((resolve) => {
      const s = rDisabled.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(async () => {
      await rDisabled.shutdown();
      await new Promise((resolve) => srvDisabled.close(resolve));
    });
    const disabledRes = await rawHttpGet({
      port: srvDisabled.address().port,
      path: '/.well-known/402index-receipt-keys.json'
    });
    assert.equal(disabledRes.status, 200);
    assert.deepEqual(disabledRes.body, { keys: [], latest_sth: null });
  });

  test('Issue #664: denormalizes spend_ledger.receipt_seq, backfills idempotently with 0 repeat writes, syncs in appendInTx, keeps 0 triggers, and avoids SCAN / TEMP B-TREE', async (t) => {
    const { backfillSpendLedgerReceiptSeq } = await import('../dist/db.js');
    const { createReceiptStore } = await import('../dist/receipts.js');
    assert.equal(typeof backfillSpendLedgerReceiptSeq, 'function', 'backfillSpendLedgerReceiptSeq must be exported from db.ts');

    // 1. Fresh DB has receipt_seq column, composite index, and 0 triggers
    const { db, dir } = freshDb(t);
    const cols = new Set(db.prepare('PRAGMA table_info(spend_ledger)').all().map((c) => c.name));
    assert.equal(cols.has('receipt_seq'), true, 'spend_ledger must have receipt_seq column');

    const idx = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_spend_ledger_principal_receipt_seq_id'")
      .get();
    assert.ok(idx?.sql, 'idx_spend_ledger_principal_receipt_seq_id must exist');

    const triggerCount = db
      .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'trigger'")
      .get().c;
    assert.equal(triggerCount, 0, 'router.db must retain 0 triggers');

    // 2. appendInTx updates spend_ledger.receipt_seq atomically when spend_ledger.receipt_seq exists
    const store = createReceiptStore(db);
    const lid1 = db
      .prepare('INSERT INTO spend_ledger (sats, principal, upstream) VALUES (10, ?, ?)')
      .run('acct_backfill_test_1', 'https://a.example/v1').lastInsertRowid;
    const lid2 = db
      .prepare('INSERT INTO spend_ledger (sats, principal, upstream) VALUES (20, ?, ?)')
      .run('acct_backfill_test_1', 'https://b.example/v1').lastInsertRowid;
    const lidUnreceipted = db
      .prepare('INSERT INTO spend_ledger (sats, principal, upstream) VALUES (30, ?, ?)')
      .run('acct_backfill_test_1', 'https://c.example/v1').lastInsertRowid;

    // Append in inverted order: lid2 -> seq 1, lid1 -> seq 2
    const r1 = store.append({
      ledger_id: Number(lid2),
      buyer_vk_id: 'vk_bf_1',
      delivered: true,
      resolved_at: '2026-12-30 10:00:00'
    });
    const r2 = store.append({
      ledger_id: Number(lid1),
      buyer_vk_id: 'vk_bf_1',
      delivered: true,
      resolved_at: '2026-12-30 10:01:00'
    });
    assert.equal(r1.receipt_seq, 1);
    assert.equal(r2.receipt_seq, 2);

    assert.equal(db.prepare('SELECT receipt_seq FROM spend_ledger WHERE id = ?').get(lid2).receipt_seq, 1);
    assert.equal(db.prepare('SELECT receipt_seq FROM spend_ledger WHERE id = ?').get(lid1).receipt_seq, 2);
    assert.equal(db.prepare('SELECT receipt_seq FROM spend_ledger WHERE id = ?').get(lidUnreceipted).receipt_seq, null);

    // 3. Simulate legacy DB (receipt_seq NULL on rows with existing merkle_receipts), reopen -> idempotent backfill
    db.prepare('UPDATE spend_ledger SET receipt_seq = NULL').run();
    db.close();

    const reopened1 = openRouterDb(dir);
    try {
      assert.equal(reopened1.prepare('SELECT receipt_seq FROM spend_ledger WHERE id = ?').get(lid2).receipt_seq, 1);
      assert.equal(reopened1.prepare('SELECT receipt_seq FROM spend_ledger WHERE id = ?').get(lid1).receipt_seq, 2);
      assert.equal(reopened1.prepare('SELECT receipt_seq FROM spend_ledger WHERE id = ?').get(lidUnreceipted).receipt_seq, null);

      // Second backfill call must execute 0 writes
      const changesBefore = reopened1.prepare('SELECT total_changes() AS c').get().c;
      backfillSpendLedgerReceiptSeq(reopened1);
      const changesAfter = reopened1.prepare('SELECT total_changes() AS c').get().c;
      assert.equal(changesAfter - changesBefore, 0, 'idempotent backfill must execute 0 writes when already backfilled');
    } finally {
      reopened1.close();
    }

    // Reopening a second time also preserves values and keeps 0 triggers
    const reopened2 = openRouterDb(dir);
    t.after(() => { if (reopened2.open) reopened2.close(); });
    assert.equal(reopened2.prepare('SELECT receipt_seq FROM spend_ledger WHERE id = ?').get(lid1).receipt_seq, 2);
    assert.equal(reopened2.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'trigger'").get().c, 0);

    // 4. EXPLAIN QUERY PLAN without ANALYZE: zero SCAN, zero USE TEMP B-TREE FOR ORDER BY
    const planInitial = reopened2.prepare(`
      EXPLAIN QUERY PLAN
      SELECT sl.id, mr.seq
      FROM spend_ledger sl
      LEFT JOIN merkle_receipts mr ON mr.seq = sl.receipt_seq
      WHERE sl.principal = ?
      ORDER BY sl.receipt_seq DESC, sl.id DESC
      LIMIT ?
    `).all('acct_backfill_test_1', 10).map((r) => r.detail).join('\n');
    assert.match(planInitial, /idx_spend_ledger_principal_receipt_seq_id/);
    assert.doesNotMatch(planInitial, /\bSCAN\b/);
    assert.doesNotMatch(planInitial, /USE TEMP B-TREE FOR ORDER BY/);

    const planBeforeSeq = reopened2.prepare(`
      EXPLAIN QUERY PLAN
      SELECT sl.id, mr.seq
      FROM spend_ledger sl
      LEFT JOIN merkle_receipts mr ON mr.seq = sl.receipt_seq
      WHERE sl.principal = ? AND sl.receipt_seq IS NOT NULL AND sl.receipt_seq < ?
      ORDER BY sl.receipt_seq DESC, sl.id DESC
      LIMIT ?
    `).all('acct_backfill_test_1', 2, 10).map((r) => r.detail).join('\n');
    assert.match(planBeforeSeq, /idx_spend_ledger_principal_receipt_seq_id/);
    assert.doesNotMatch(planBeforeSeq, /\bSCAN\b/);
    assert.doesNotMatch(planBeforeSeq, /USE TEMP B-TREE FOR ORDER BY/);
  });

  test('Issue #697: L402 fee_sats persisted in v2 Merkle receipts, non-L402 stays 13-field, and historical v1/v2 coexist cleanly', async (t) => {
    const { createPrivateKey, sign } = await import('node:crypto');
    const {
      buildBilateralReceiptPayload,
      canonicalJson,
      createReceiptStore,
      hashInternal,
      hashLeaf,
      verifyReceiptProof
    } = await import('../dist/receipts.js');

    // 1. Unit checks on buildBilateralReceiptPayload normalization & strict omission
    const baseInput = {
      buyer_vk_id: 'vk_fee_unit_1',
      charged_usd: 0.25,
      delivered: true,
      latency_ms: 42,
      ledger_id: 10,
      loss_sats: 0,
      rail: ' l402 ',
      refund_reason: null,
      resolved_at: '2026-12-30 12:00:00',
      service_id: 'svc-l402-unit',
      tool_schema_hash: 'aa'.repeat(32),
      upstream: 'https://api.example.com/v1',
      upstream_payment_proof: 'bb'.repeat(32)
    };

    const negZeroPayload = buildBilateralReceiptPayload({ ...baseInput, fee_sats: -0 });
    assert.equal(negZeroPayload.rail, 'l402');
    assert.equal(Object.hasOwn(negZeroPayload, 'fee_sats'), true);
    assert.equal(Object.is(negZeroPayload.fee_sats, 0), true, '-0 must normalize to +0');
    assert.equal(Object.keys(negZeroPayload).length, 14);
    assert.ok(canonicalJson(negZeroPayload).includes('"fee_sats":0'));

    for (const invalidFee of [1.5, -1, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, null, undefined]) {
      const p = buildBilateralReceiptPayload({ ...baseInput, fee_sats: invalidFee });
      assert.equal(Object.hasOwn(p, 'fee_sats'), false, `fee_sats=${String(invalidFee)} must be omitted`);
      assert.equal(Object.keys(p).length, 13);
      assert.doesNotThrow(() => canonicalJson(p));
    }

    for (const nonL402Rail of ['x402', 'mpp', 'reseller']) {
      const p = buildBilateralReceiptPayload({ ...baseInput, rail: nonL402Rail, fee_sats: 4 });
      assert.equal(Object.hasOwn(p, 'fee_sats'), false, `non-L402 rail ${nonL402Rail} must omit fee_sats`);
      assert.equal(Object.keys(p).length, 13);
      assert.doesNotThrow(() => canonicalJson(p));
    }

    // 2. Real SQLite: L402 fee_sats > 0, fee_sats === 0, SQL NULL fee_sats, and non-L402 invariance
    const kp = makeEd25519Keypair();
    const { db } = freshDb(t);
    const store = createReceiptStore(db, { signingKey: kp.privateKeyPem });
    const ledger = createLedger(db, { receiptStore: store });

    const lidFee4 = ledger.recordSettlement(makeSettlement({ serviceId: 'svc-fee-4', rail: 'l402', feeSats: 4 }));
    const rFee4 = ledger.recordDelivery(lidFee4, { delivered: true, latencyMs: 110 });
    const pFee4 = store.getProof(rFee4.receipt_seq);
    assert.equal(pFee4.payload.fee_sats, 4);
    assert.equal(Object.keys(pFee4.payload).length, 14);
    assert.equal(verifyReceiptProof(pFee4).valid, true);
    const rowFee4 = db.prepare('SELECT payload_json FROM merkle_receipts WHERE seq = ?').get(rFee4.receipt_seq);
    assert.ok(rowFee4.payload_json.includes('"fee_sats":4'));

    const lidFee0 = ledger.recordSettlement(makeSettlement({ serviceId: 'svc-fee-0', rail: 'l402', feeSats: 0 }));
    const rFee0 = ledger.recordDelivery(lidFee0, { delivered: true, latencyMs: 95 });
    const pFee0 = store.getProof(rFee0.receipt_seq);
    assert.equal(pFee0.payload.fee_sats, 0);
    assert.equal(Object.keys(pFee0.payload).length, 14);
    assert.equal(verifyReceiptProof(pFee0).valid, true);
    const rowFee0 = db.prepare('SELECT payload_json FROM merkle_receipts WHERE seq = ?').get(rFee0.receipt_seq);
    assert.ok(rowFee0.payload_json.includes('"fee_sats":0'));

    const lidFeeNull = ledger.recordSettlement(makeSettlement({ serviceId: 'svc-fee-null', rail: 'l402', feeSats: 5 }));
    db.prepare('UPDATE spend_ledger SET fee_sats = NULL WHERE id = ?').run(lidFeeNull);
    const rFeeNull = ledger.recordDelivery(lidFeeNull, { delivered: true, latencyMs: 80 });
    const pFeeNull = store.getProof(rFeeNull.receipt_seq);
    assert.equal(Object.hasOwn(pFeeNull.payload, 'fee_sats'), false, 'SQL NULL fee_sats must omit fee_sats key');
    assert.equal(Object.keys(pFeeNull.payload).length, 13);
    assert.equal(verifyReceiptProof(pFeeNull).valid, true);

    for (const rail of ['x402', 'mpp', 'reseller']) {
      const lidNonL402 = ledger.recordSettlement(
        makeSettlement({
          serviceId: `svc-non-l402-${rail}`,
          rail,
          network: rail === 'x402' ? 'eip155:8453' : rail === 'mpp' ? 'eip155:4217' : 'saas',
          route: rail === 'reseller' ? 'saas-reseller' : `direct-${rail}`,
          feeSats: 7
        })
      );
      const rNonL402 = ledger.recordDelivery(lidNonL402, { delivered: true, latencyMs: 60 });
      const pNonL402 = store.getProof(rNonL402.receipt_seq);
      assert.equal(Object.hasOwn(pNonL402.payload, 'fee_sats'), false, `${rail} receipt must omit fee_sats`);
      assert.equal(Object.keys(pNonL402.payload).length, 13, `${rail} receipt must remain exact 13-field`);
      assert.equal(verifyReceiptProof(pNonL402).valid, true);
    }

    // 3. Mixed SQLite Merkle tree: historical 13-field v1 + historical 13-field v2 (no fee_sats) + new 14-field L402 v2
    const { db: mixedDb } = freshDb(t);
    const privKeyObj = createPrivateKey(kp.privateKeyPem);
    const mixedStore = createReceiptStore(mixedDb, { signingKey: kp.privateKeyPem });
    const mixedLedger = createLedger(mixedDb, { receiptStore: mixedStore });

    const histV1Payload = {
      buyer_vk_id: 'vk_hist_v1',
      charged_usd: 0.1,
      delivered: true,
      latency_ms: 50,
      ledger_id: 901,
      loss_sats: 0,
      rail: 'l402',
      refund_reason: null,
      resolved_at: '2026-11-01 00:00:00',
      service_id: 'svc-hist-v1',
      tool_schema_hash: '11'.repeat(32),
      upstream: 'https://hist-v1.example.com/api',
      upstream_payment_proof: '22'.repeat(32)
    };
    const histV2Payload = {
      buyer_commitment: '33'.repeat(32),
      charged_usd: 0.2,
      delivered: true,
      latency_ms: 60,
      ledger_id: 902,
      loss_sats: 0,
      rail: 'l402',
      refund_reason: null,
      resolved_at: '2026-12-01 00:00:00',
      service_id: 'svc-hist-v2',
      tool_schema_hash: '44'.repeat(32),
      upstream: 'https://hist-v2.example.com/api',
      upstream_payment_proof: '55'.repeat(32)
    };
    assert.equal(Object.keys(histV1Payload).length, 13);
    assert.equal(Object.keys(histV2Payload).length, 13);

    const histV1Json = canonicalJson(histV1Payload);
    const histV1Leaf = hashLeaf(histV1Json);
    const histV1LeafHex = histV1Leaf.toString('hex');
    const histV1Sth = canonicalJson({
      public_key_id: mixedStore.publicKeyId,
      tree_root: histV1LeafHex,
      tree_size: 1
    });
    const histV1Sig = sign(null, Buffer.from(histV1Sth, 'utf8'), privKeyObj).toString('base64');

    const histV2Json = canonicalJson(histV2Payload);
    const histV2Leaf = hashLeaf(histV2Json);
    const histV2LeafHex = histV2Leaf.toString('hex');
    const root2Hex = hashInternal(histV1Leaf, histV2Leaf).toString('hex');
    const histV2Sth = canonicalJson({
      public_key_id: mixedStore.publicKeyId,
      tree_root: root2Hex,
      tree_size: 2
    });
    const histV2Sig = sign(null, Buffer.from(histV2Sth, 'utf8'), privKeyObj).toString('base64');

    mixedDb.prepare('INSERT INTO merkle_nodes (level, node_index, hash) VALUES (0, 0, ?)').run(histV1LeafHex);
    mixedDb.prepare('INSERT INTO merkle_nodes (level, node_index, hash) VALUES (0, 1, ?)').run(histV2LeafHex);
    mixedDb.prepare('INSERT INTO merkle_nodes (level, node_index, hash) VALUES (1, 0, ?)').run(root2Hex);
    const seedReceipt = mixedDb.prepare(`
      INSERT INTO merkle_receipts
        (seq, ledger_id, buyer_vk_id, service_id, leaf_hash, tree_root, signature, public_key_id, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    seedReceipt.run(1, 901, 'vk_hist_v1', 'svc-hist-v1', histV1LeafHex, histV1LeafHex, histV1Sig, mixedStore.publicKeyId, histV1Json, histV1Payload.resolved_at);
    seedReceipt.run(2, 902, 'vk_hist_v2', 'svc-hist-v2', histV2LeafHex, root2Hex, histV2Sig, mixedStore.publicKeyId, histV2Json, histV2Payload.resolved_at);

    // Append new 14-field L402 v2 receipts (seq=3 with fee_sats: 4, seq=4 with fee_sats: 0)
    const lidNew1 = mixedLedger.recordSettlement(makeSettlement({ serviceId: 'svc-new-l402-1', rail: 'l402', feeSats: 4 }));
    mixedLedger.recordDelivery(lidNew1, { delivered: true, latencyMs: 70 });
    const lidNew2 = mixedLedger.recordSettlement(makeSettlement({ serviceId: 'svc-new-l402-2', rail: 'l402', feeSats: 0 }));
    mixedLedger.recordDelivery(lidNew2, { delivered: true, latencyMs: 75 });

    const mp1 = mixedStore.getProof(1);
    const mp2 = mixedStore.getProof(2);
    const mp3 = mixedStore.getProof(3);
    const mp4 = mixedStore.getProof(4);

    assert.equal(mp1.verification.spec, '402index-merkle-receipt-v1');
    assert.equal(Object.keys(mp1.payload).length, 13);
    assert.equal(mp2.verification.spec, '402index-merkle-receipt-v2');
    assert.equal(Object.keys(mp2.payload).length, 13);
    assert.equal(Object.hasOwn(mp2.payload, 'fee_sats'), false);
    assert.equal(mp3.verification.spec, '402index-merkle-receipt-v2');
    assert.equal(Object.keys(mp3.payload).length, 14);
    assert.equal(mp3.payload.fee_sats, 4);
    assert.equal(mp4.verification.spec, '402index-merkle-receipt-v2');
    assert.equal(Object.keys(mp4.payload).length, 14);
    assert.equal(mp4.payload.fee_sats, 0);

    for (const p of [mp1, mp2, mp3, mp4]) {
      assert.equal(p.tree_size, 4);
      assert.equal(verifyReceiptProof(p).valid, true, `mixed tree seq=${p.seq} must verify cleanly`);
    }
  });
});
