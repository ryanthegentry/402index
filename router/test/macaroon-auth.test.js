import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { openRouterDb } from '../dist/db.js';
import { createGuards, GuardError } from '../dist/guards.js';
import { canonicalArgsDigest, mintState, verifyState, StateError } from '../dist/state.js';
import { fetchCandidates } from '../dist/quote.js';
import { fakeBilling, UPSTREAM_TEXT } from './helpers/invoke-harness.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fx402 = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'l402space-402.json'), 'utf8'));

// Never touch live Stripe keys in tests.
delete process.env.STRIPE_SECRET_KEY;

const STATE_KEY = 'cd'.repeat(32);

function freshDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'macaroon-db-'));
  const db = openRouterDb(dir);
  t.after(() => {
    if (db.open) db.close();
  });
  return { db, dir };
}

function makeV2Route(overrides = {}) {
  return {
    id: overrides.id ?? 'svc-v2-1',
    name: overrides.name ?? 'Test LLM Service',
    description: overrides.description ?? 'Test LLM service',
    url: overrides.url ?? 'https://llm402.ai/v1/chat/completions',
    protocol: overrides.protocol ?? 'L402',
    rails: overrides.rails ?? ['L402'],
    category: overrides.category ?? 'ai/llm',
    capabilities: 'capabilities' in overrides ? overrides.capabilities : ['ai-llm'],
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

function makeV2Fetch({ routes = [makeV2Route()], onQuote, onRedeem, redeemStatus = 200 } = {}) {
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
        if (onQuote) await onQuote();
        return new Response(JSON.stringify(fx402.body), {
          status: 402,
          headers: { 'www-authenticate': fx402.wwwAuthenticate, 'content-type': 'application/json' }
        });
      }
      if (onRedeem) await onRedeem();
      if (redeemStatus !== 200) {
        return new Response('upstream error', { status: redeemStatus });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: UPSTREAM_TEXT } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    throw new Error(`makeV2Fetch: unexpected URL ${u}`);
  };
}

const realFundsMockAdapter = {
  name: 'fake-golem',
  minSats: 333,
  movesRealFunds: true,
  payInvoice: async () => ({
    proof: 'bb'.repeat(32),
    proofKind: 'preimage',
    preimage: 'bb'.repeat(32),
    paidSats: 580,
    paidAmount: '580',
    feeSats: 0,
    durationMs: 5
  })
};

async function startMacaroonRouter(t, overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'macaroon-router-'));
  const { createRouterApp } = await import('../dist/index.js');
  const { loadConfig } = await import('../dist/config.js');
  const config = loadConfig({
    ROUTER_DATA_DIR: dataDir,
    ROUTER_STATE_KEY: STATE_KEY,
    ROUTER_AUTH_MODE: 'required',
    ROUTER_BIND_HOST: '127.0.0.1',
    ROUTER_ROUTE_ORDER: 'l402space',
    SETTLEMENT_ADAPTER: 'mock',
    ROUTER_MAX_SATS_PER_JOB: '2000',
    ROUTER_MAX_TOTAL_SATS: '20000',
    ROUTER_STATE_TTL_SECONDS: '90',
    STRIPE_SECRET_KEY: ''
  });
  const billing = overrides.billing ?? fakeBilling();
  const fetchImpl = overrides.fetchImpl ?? makeV2Fetch();
  const resolveDns = overrides.resolveDns ?? (async () => [{ address: '93.184.216.34', family: 4 }]);
  const { app, shutdown, routerDb } = createRouterApp(config, {
    billing,
    fetchImpl,
    resolveDns,
    adapter: overrides.adapter ?? realFundsMockAdapter,
    btcUsd: overrides.btcUsd ?? (async () => 50000),
    checkoutUrlFactory: overrides.checkoutUrlFactory,
    nowMs: overrides.nowMs
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const close = async () => {
    await shutdown();
    await new Promise((resolve) => server.close(resolve));
  };
  t.after(close);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    billing,
    routerDb,
    config,
    close
  };
}

let rpcSeq = 5000;
async function callMcp(baseUrl, args, { token, inputResponses, requestState, clientName = 'delegated-client' } = {}) {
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
  return { status: res.status, body, rawText };
}

function encodeB64UrlJson(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

// =========================================================================
// 1. Schema & idempotency (real SQLite)
// =========================================================================

test('Schema: openRouterDb creates verification_keys, migrates ledger/pending_jobs, preserves DELETE mode & 0 triggers', (t) => {
  const { db, dir } = freshDb(t);

  assert.equal(db.pragma('journal_mode', { simple: true }), 'delete');
  assert.equal(db.pragma('busy_timeout', { simple: true }), 5000);
  const triggerCount = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'trigger'").get().c;
  assert.equal(triggerCount, 0, 'zero SQLite triggers allowed');

  const vkCols = new Set(db.prepare('PRAGMA table_info(verification_keys)').all().map((c) => c.name));
  for (const col of [
    'vk_id',
    'principal',
    'root_secret',
    'max_usd_per_run',
    'max_usd_daily',
    'expires_at',
    'allowed_capabilities',
    'allowed_tiers',
    'reputation_weight',
    'revoked_at',
    'created_at'
  ]) {
    assert.ok(vkCols.has(col), `verification_keys missing column ${col}`);
  }

  const ledgerCols = new Set(db.prepare('PRAGMA table_info(spend_ledger)').all().map((c) => c.name));
  assert.ok(ledgerCols.has('vk_id'), 'spend_ledger missing vk_id');

  const pendingCols = new Set(db.prepare('PRAGMA table_info(pending_jobs)').all().map((c) => c.name));
  for (const col of ['vk_id', 'charged_usd', 'candidate_capabilities', 'candidate_supply_tier']) {
    assert.ok(pendingCols.has(col), `pending_jobs missing column ${col}`);
  }

  const indexes = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name));
  assert.ok(indexes.has('idx_verification_keys_principal'));
  assert.ok(indexes.has('idx_spend_ledger_vk_id_time'));
  assert.ok(indexes.has('idx_pending_jobs_vk_id'));

  // CHECK (reputation_weight >= 0.0) rejects negative weights
  assert.throws(() => {
    db.prepare(
      'INSERT INTO verification_keys (vk_id, principal, root_secret, reputation_weight) VALUES (?, ?, ?, ?)'
    ).run('vk_neg', 'alice', 'aa'.repeat(32), -0.1);
  });

  // Idempotent reopen preserves rows
  db.prepare(
    'INSERT INTO verification_keys (vk_id, principal, root_secret) VALUES (?, ?, ?)'
  ).run('vk_keep', 'alice', '11'.repeat(32));
  db.close();

  const db2 = openRouterDb(dir);
  t.after(() => {
    if (db2.open) db2.close();
  });
  assert.equal(db2.pragma('journal_mode', { simple: true }), 'delete');
  const row = db2.prepare('SELECT principal, reputation_weight FROM verification_keys WHERE vk_id = ?').get('vk_keep');
  assert.equal(row.principal, 'alice');
  assert.equal(row.reputation_weight, 0);
});

test('Schema: openRouterDb upgrades pre-existing router.db without verification_keys or vk_id columns', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'macaroon-upgrade-'));
  const oldDb = new Database(join(dir, 'router.db'));
  oldDb.exec(`
    CREATE TABLE spend_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, sats INTEGER NOT NULL, upstream TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE pending_jobs (nonce TEXT PRIMARY KEY, invoice TEXT NOT NULL, token TEXT NOT NULL, wrapped_url TEXT NOT NULL, http_method TEXT NOT NULL, body TEXT, candidates_considered INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO spend_ledger (sats, upstream) VALUES (500, 'https://old.example');
  `);
  oldDb.close();

  const migrated = openRouterDb(dir);
  t.after(() => {
    if (migrated.open) migrated.close();
  });
  const ledgerCols = new Set(migrated.prepare('PRAGMA table_info(spend_ledger)').all().map((c) => c.name));
  assert.ok(ledgerCols.has('vk_id'));
  const pendingCols = new Set(migrated.prepare('PRAGMA table_info(pending_jobs)').all().map((c) => c.name));
  assert.ok(pendingCols.has('vk_id'));
  assert.ok(pendingCols.has('charged_usd'));
  assert.ok(pendingCols.has('candidate_capabilities'));
  assert.ok(pendingCols.has('candidate_supply_tier'));
  const existing = migrated.prepare('SELECT sats, vk_id FROM spend_ledger').get();
  assert.equal(existing.sats, 500);
  assert.equal(existing.vk_id, null);
});

// =========================================================================
// 2. Macaroon codec, multi-hop attenuation, & adversarial unit suite
// =========================================================================

test('Macaroon: mint, multi-hop attenuation, and verification enforce effective bounds', async () => {
  const { mintMacaroon, attenuateMacaroon, verifyMacaroon } = await import('../dist/macaroon.js');
  const rootSecretHex = '12'.repeat(32);
  const vkId = 'vk_testroot01';
  const nowMs = Date.parse('2027-01-01T00:00:00Z');
  const rootBounds = {
    vkId,
    rootSecretHex,
    maxUsdPerRun: 10,
    maxUsdDaily: 100,
    expiresAt: '2027-12-31T23:59:59Z',
    allowedCapabilities: ['ai-llm', 'web-search', 'image-gen'],
    allowedTiers: ['verified', 'curated', 'community']
  };

  const rootTok = mintMacaroon({
    vkId,
    rootSecretHex,
    id: 'tok_001',
    caveats: [
      { type: 'max_usd_per_run', value: 5 },
      { type: 'capabilities', value: ['AI/LLM', 'web search'] }
    ]
  });
  const hop1 = attenuateMacaroon(rootTok, [
    { type: 'max_usd_per_run', value: 2.5 },
    { type: 'max_usd_daily', value: 20 },
    { type: 'expires_at', value: '2027-06-01T02:00:00+02:00' },
    { type: 'tiers', value: ['Verified', 'curated'] }
  ]);
  const hop2 = attenuateMacaroon(hop1, [
    { type: 'max_usd_per_run', value: 1.0 },
    { type: 'max_usd_daily', value: 5.0 },
    { type: 'expires_at', value: Date.parse('2027-03-01T00:00:00Z') },
    { type: 'capabilities', value: ['ai-llm'] },
    { type: 'tiers', value: ['verified'] }
  ]);

  const verified = verifyMacaroon(hop2, rootBounds, { nowMs });
  assert.equal(verified.vkId, vkId);
  assert.equal(verified.maxUsdPerRun, 1.0);
  assert.equal(verified.maxUsdDaily, 5.0);
  assert.equal(verified.expiresAtMs, Date.parse('2027-03-01T00:00:00Z'));
  assert.equal(verified.expiresAt, '2027-03-01T00:00:00.000Z');
  assert.deepEqual(verified.allowedCapabilities, ['ai-llm']);
  assert.deepEqual(verified.allowedTiers, ['verified']);

  // Valid leap year accepted
  const leapTok = mintMacaroon({
    vkId,
    rootSecretHex,
    id: 'tok_leap',
    caveats: [{ type: 'expires_at', value: '2028-02-29T12:00:00Z' }]
  });
  const leapVerified = verifyMacaroon(
    leapTok,
    { vkId, rootSecretHex, maxUsdPerRun: null, maxUsdDaily: null, expiresAt: null, allowedCapabilities: null, allowedTiers: null },
    { nowMs }
  );
  assert.equal(leapVerified.expiresAt, '2028-02-29T12:00:00.000Z');

  // Verify exact cryptographic vector: domain-separated root HMAC + raw 32-byte Buffer chaining
  const vecTok = mintMacaroon({
    vkId: 'vk_vec',
    rootSecretHex,
    id: 'id_vec',
    caveats: [{ type: 'max_usd_per_run', value: 2.5 }]
  });
  const vecParsed = JSON.parse(Buffer.from(vecTok.split('.')[1], 'base64url').toString('utf8'));
  const expectedSig0 = createHmac('sha256', Buffer.from(rootSecretHex, 'hex'))
    .update('v1\0vk_vec\0id_vec', 'utf8')
    .digest();
  const expectedSig1 = createHmac('sha256', expectedSig0)
    .update('max_usd_per_run:2.5', 'utf8')
    .digest();
  assert.equal(vecParsed.sig, expectedSig1.toString('base64url'));

  // Domain separation: same root_secret under a different vk_id fails signature verification
  const swappedVkTok = `vk_other.${vecTok.split('.')[1]}`;
  assert.throws(() =>
    verifyMacaroon(
      swappedVkTok,
      { vkId: 'vk_other', rootSecretHex, maxUsdPerRun: null, maxUsdDaily: null, expiresAt: null, allowedCapabilities: null, allowedTiers: null },
      { nowMs }
    )
  );
});

test('Macaroon: offline widening attacks rejected by both attenuateMacaroon and verifyMacaroon', async () => {
  const { mintMacaroon, attenuateMacaroon, verifyMacaroon, encodeCaveatBytes } = await import('../dist/macaroon.js');
  const rootSecretHex = '34'.repeat(32);
  const vkId = 'vk_widen01';
  const nowMs = Date.parse('2027-01-01T00:00:00Z');
  const rootBounds = {
    vkId,
    rootSecretHex,
    maxUsdPerRun: 2.0,
    maxUsdDaily: 10.0,
    expiresAt: '2027-06-01T00:00:00Z',
    allowedCapabilities: ['ai-llm'],
    allowedTiers: ['verified']
  };

  const parent = mintMacaroon({
    vkId,
    rootSecretHex,
    id: 'tok_parent',
    caveats: [
      { type: 'max_usd_per_run', value: 1.0 },
      { type: 'max_usd_daily', value: 5.0 },
      { type: 'expires_at', value: '2027-03-01T00:00:00Z' },
      { type: 'capabilities', value: ['ai-llm'] },
      { type: 'tiers', value: ['verified'] }
    ]
  });

  // Helper to forge a cryptographically valid HMAC-chained widening token offline using parent.sig
  function forgeOfflineChain(baseToken, extraCaveat) {
    const [vk, payloadB64] = baseToken.split('.');
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    const parentSigBuf = Buffer.from(parsed.sig, 'base64url');
    const nextSig = createHmac('sha256', parentSigBuf)
      .update(encodeCaveatBytes(extraCaveat), 'utf8')
      .digest();
    const forgedPayload = {
      v: parsed.v,
      id: parsed.id,
      caveats: [...parsed.caveats, extraCaveat],
      sig: nextSig.toString('base64url')
    };
    return `${vk}.${encodeB64UrlJson(forgedPayload)}`;
  }

  const wideningCases = [
    { name: 'higher max_usd_per_run', caveat: { type: 'max_usd_per_run', value: 1.5 } },
    { name: 'higher max_usd_daily', caveat: { type: 'max_usd_daily', value: 6.0 } },
    { name: 'later expires_at', caveat: { type: 'expires_at', value: Date.parse('2027-04-01T00:00:00Z') } },
    { name: 'non-subset capabilities', caveat: { type: 'capabilities', value: ['ai-llm', 'web-search'] } },
    { name: 'non-subset tiers', caveat: { type: 'tiers', value: ['verified', 'community'] } }
  ];

  for (const tc of wideningCases) {
    assert.throws(
      () => attenuateMacaroon(parent, [tc.caveat]),
      /monoton|widen|exceed|subset|narrow/i,
      `attenuateMacaroon must reject ${tc.name}`
    );
    const forged = forgeOfflineChain(parent, tc.caveat);
    assert.throws(
      () => verifyMacaroon(forged, rootBounds, { nowMs }),
      /monoton|widen|exceed|subset|narrow/i,
      `verifyMacaroon must reject forged ${tc.name}`
    );
  }

  // Also test widening relative to rootKeyBounds even when caveat is the first caveat in the token
  const uncaveated = mintMacaroon({ vkId, rootSecretHex, id: 'tok_root', caveats: [] });
  for (const bad of [
    { type: 'max_usd_per_run', value: 3.0 },
    { type: 'max_usd_daily', value: 20.0 },
    { type: 'expires_at', value: Date.parse('2027-07-01T00:00:00Z') },
    { type: 'capabilities', value: ['web-search'] },
    { type: 'tiers', value: ['community'] }
  ]) {
    const forged = forgeOfflineChain(uncaveated, bad);
    assert.throws(() => verifyMacaroon(forged, rootBounds, { nowMs }));
  }

  // Empty capability/tier sets rejected
  assert.throws(() => attenuateMacaroon(parent, [{ type: 'capabilities', value: [] }]));
  assert.throws(() => attenuateMacaroon(parent, [{ type: 'tiers', value: [] }]));
});

test('Macaroon: malformed, tampered, oversized, prototype-polluted, rollover, and bad-sig tokens deterministically rejected', async () => {
  const { mintMacaroon, verifyMacaroon } = await import('../dist/macaroon.js');
  const rootSecretHex = '56'.repeat(32);
  const vkId = 'vk_adv01';
  const nowMs = Date.parse('2027-01-01T00:00:00Z');
  const rootBounds = {
    vkId,
    rootSecretHex,
    maxUsdPerRun: null,
    maxUsdDaily: null,
    expiresAt: null,
    allowedCapabilities: null,
    allowedTiers: null
  };

  const valid = mintMacaroon({
    vkId,
    rootSecretHex,
    id: 'tok_valid',
    caveats: [{ type: 'max_usd_per_run', value: 2 }]
  });
  const [, validPayloadB64] = valid.split('.');
  const validObj = JSON.parse(Buffer.from(validPayloadB64, 'base64url').toString('utf8'));

  // Tampered caveat
  const tamperedCav = `${vkId}.${encodeB64UrlJson({ ...validObj, caveats: [{ type: 'max_usd_per_run', value: 1 }] })}`;
  assert.throws(() => verifyMacaroon(tamperedCav, rootBounds, { nowMs }));

  // Tampered signature (flip byte)
  const sigBuf = Buffer.from(validObj.sig, 'base64url');
  sigBuf[0] ^= 0xff;
  const tamperedSig = `${vkId}.${encodeB64UrlJson({ ...validObj, sig: sigBuf.toString('base64url') })}`;
  assert.throws(() => verifyMacaroon(tamperedSig, rootBounds, { nowMs }));

  // Truncated and overlong signatures (must never throw RangeError from timingSafeEqual)
  const shortSig = `${vkId}.${encodeB64UrlJson({ ...validObj, sig: Buffer.alloc(16, 1).toString('base64url') })}`;
  const longSig = `${vkId}.${encodeB64UrlJson({ ...validObj, sig: Buffer.alloc(48, 1).toString('base64url') })}`;
  for (const tok of [shortSig, longSig]) {
    assert.throws(
      () => verifyMacaroon(tok, rootBounds, { nowMs }),
      (err) => !(err instanceof RangeError)
    );
  }

  // Oversized > 8192 bytes
  const oversized = `${vkId}.${'A'.repeat(8200)}`;
  assert.throws(() => verifyMacaroon(oversized, rootBounds, { nowMs }));

  // > 64 caveats
  const tooManyCaveats = `${vkId}.${encodeB64UrlJson({
    ...validObj,
    caveats: Array.from({ length: 65 }, () => ({ type: 'max_usd_per_run', value: 1 }))
  })}`;
  assert.throws(() => verifyMacaroon(tooManyCaveats, rootBounds, { nowMs }));

  // Multi-dot, non-base64url chars, 402r_ prefix
  for (const badWire of [
    `${vkId}.${validPayloadB64}.extra`,
    `${vkId}.${validPayloadB64}=`,
    `${vkId}.${validPayloadB64}+/`,
    `${vkId}. ${validPayloadB64}`,
    `402r_abc.${validPayloadB64}`
  ]) {
    assert.throws(() => verifyMacaroon(badWire, rootBounds, { nowMs }));
  }

  // Unknown caveat type and extra keys
  const unknownCaveat = `${vkId}.${encodeB64UrlJson({
    ...validObj,
    caveats: [{ type: 'unknown_op', value: 1 }]
  })}`;
  assert.throws(() => verifyMacaroon(unknownCaveat, rootBounds, { nowMs }));

  const extraTopKey = `${vkId}.${encodeB64UrlJson({ ...validObj, extra: true })}`;
  assert.throws(() => verifyMacaroon(extraTopKey, rootBounds, { nowMs }));

  const extraCaveatKey = `${vkId}.${encodeB64UrlJson({
    ...validObj,
    caveats: [{ type: 'max_usd_per_run', value: 1, extra: 2 }]
  })}`;
  assert.throws(() => verifyMacaroon(extraCaveatKey, rootBounds, { nowMs }));

  // Prototype-pollution keys in raw JSON
  const protoTopRaw = `{"v":1,"id":"tok_p","caveats":[],"sig":"${validObj.sig}","__proto__":{"polluted":true}}`;
  const protoTop = `${vkId}.${Buffer.from(protoTopRaw, 'utf8').toString('base64url')}`;
  assert.throws(() => verifyMacaroon(protoTop, rootBounds, { nowMs }));

  const protoCavRaw = `{"v":1,"id":"tok_p","caveats":[{"type":"max_usd_per_run","value":1,"__proto__":{"polluted":true}}],"sig":"${validObj.sig}"}`;
  const protoCav = `${vkId}.${Buffer.from(protoCavRaw, 'utf8').toString('base64url')}`;
  assert.throws(() => verifyMacaroon(protoCav, rootBounds, { nowMs }));

  // Timezone-less and calendar-rollover expires_at
  for (const badDate of [
    '2027-01-01T00:00:00',
    '2026-02-31T00:00:00Z',
    '2026-02-29T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '2027-01-01T00:00:00+25:00',
    '2027-01-01T00:00:00+00:60'
  ]) {
    assert.throws(
      () => mintMacaroon({ vkId, rootSecretHex, id: 'tok_dt', caveats: [{ type: 'expires_at', value: badDate }] }),
      `must reject invalid expires_at ${badDate}`
    );
  }
});

// =========================================================================
// 3. Auth issuance, revocation, corrupt DB JSON fail-closed, & HTTP 401
// =========================================================================

test('Auth: issueVerificationKey hardcodes reputation_weight=0, never returns root_secret; revoke & corrupt DB fail closed', async (t) => {
  const { db } = freshDb(t);
  const { issueVerificationKey, revokeVerificationKey, resolveToken } = await import('../dist/auth.js');

  const issued = issueVerificationKey(db, 'alice', {
    maxUsdPerRun: 2.0,
    maxUsdDaily: 10.0,
    allowedCapabilities: ['AI/LLM'],
    allowedTiers: ['Verified'],
    encryptionKeyHex: STATE_KEY,
    // Attempting to smuggle reputationWeight must have no effect
    reputationWeight: 999
  });
  assert.ok(issued.vkId.startsWith('vk_'));
  assert.ok(issued.token.startsWith(`${issued.vkId}.`));
  assert.equal('rootSecret' in issued, false, 'rootSecret must never be returned');
  assert.equal('root_secret' in issued, false, 'root_secret must never be returned');

  const row = db.prepare('SELECT reputation_weight, root_secret FROM verification_keys WHERE vk_id = ?').get(issued.vkId);
  assert.equal(row.reputation_weight, 0);
  assert.ok(row.root_secret.startsWith('enc:v1:'), 'root_secret must be encrypted at rest when key is provided');

  // Wrong key fails closed; matching key resolves cleanly
  assert.equal(resolveToken(db, `Bearer ${issued.token}`, { encryptionKeyHex: 'ee'.repeat(32) }), null);
  const resolved = resolveToken(db, `Bearer ${issued.token}`, { encryptionKeyHex: STATE_KEY });
  assert.ok(resolved);
  assert.equal(resolved.authKind, 'vk_macaroon');
  assert.equal(resolved.principal, 'alice');
  assert.equal(resolved.vkId, issued.vkId);
  assert.equal(resolved.maxUsdPerRun, 2.0);
  assert.equal(resolved.maxUsdDaily, 10.0);
  assert.deepEqual(resolved.allowedCapabilities, ['ai-llm']);
  assert.deepEqual(resolved.allowedTiers, ['verified']);
  assert.equal(resolved.reputationWeight, 0);

  // Swapping encrypted root_secret onto another vk_id fails GCM AAD check
  const other = issueVerificationKey(db, 'bob', { encryptionKeyHex: STATE_KEY });
  db.prepare('UPDATE verification_keys SET root_secret = ? WHERE vk_id = ?').run(row.root_secret, other.vkId);
  assert.equal(resolveToken(db, `Bearer ${other.token}`, { encryptionKeyHex: STATE_KEY }), null);

  // Backward-compatible plaintext hex row still verifies when encryptionKeyHex is null
  const legacyPlain = issueVerificationKey(db, 'charlie', { encryptionKeyHex: null });
  const plainRow = db.prepare('SELECT root_secret FROM verification_keys WHERE vk_id = ?').get(legacyPlain.vkId);
  assert.match(plainRow.root_secret, /^[0-9a-f]{64}$/);
  assert.equal(resolveToken(db, `Bearer ${legacyPlain.token}`, { encryptionKeyHex: STATE_KEY })?.principal, 'charlie');

  // Corrupt DB JSON fails closed to null
  db.prepare('UPDATE verification_keys SET allowed_capabilities = ? WHERE vk_id = ?').run('{not-json', issued.vkId);
  assert.equal(resolveToken(db, `Bearer ${issued.token}`, { encryptionKeyHex: STATE_KEY }), null);

  // Non-string entry in DB JSON fails closed
  db.prepare('UPDATE verification_keys SET allowed_capabilities = ? WHERE vk_id = ?').run('[123]', issued.vkId);
  assert.equal(resolveToken(db, `Bearer ${issued.token}`, { encryptionKeyHex: STATE_KEY }), null);

  // Restore valid JSON, then revoke
  db.prepare('UPDATE verification_keys SET allowed_capabilities = ? WHERE vk_id = ?').run('["ai-llm"]', issued.vkId);
  assert.ok(resolveToken(db, `Bearer ${issued.token}`, { encryptionKeyHex: STATE_KEY }));
  assert.equal(revokeVerificationKey(db, issued.vkId), true);
  assert.equal(revokeVerificationKey(db, issued.vkId), false);
  assert.equal(resolveToken(db, `Bearer ${issued.token}`, { encryptionKeyHex: STATE_KEY }), null);
});

// =========================================================================
// 4. Candidate metadata preservation (quote.ts)
// =========================================================================

test('Quote: preserves normalized capabilities and supplyTier from v2 and legacy responses without guessing', async (t) => {
  const { db } = freshDb(t);
  const v2Candidates = await fetchCandidates(db, {
    capability: 'ai-llm',
    maxPriceUsd: 5,
    minSats: 100,
    btcUsd: 50000,
    fetchImpl: makeV2Fetch({
      routes: [
        makeV2Route({ id: 'svc-a', capabilities: ['AI/LLM', 'ai-llm', 'Web Search'], supply_tier: ' Verified ' }),
        makeV2Route({ id: 'svc-b', capabilities: undefined, supply_tier: null })
      ]
    })
  });
  assert.equal(v2Candidates.length, 2);
  assert.deepEqual(v2Candidates[0].capabilities, ['ai-llm', 'web-search']);
  assert.equal(v2Candidates[0].supplyTier, 'verified');
  assert.deepEqual(v2Candidates[1].capabilities, []);
  assert.equal(v2Candidates[1].supplyTier, null);

  // Legacy /api/v1/services fallback preserves explicit capabilities & supply_tier without guessing from category/name
  const legacyCandidates = await fetchCandidates(db, {
    capability: 'ai-llm',
    maxPriceUsd: 5,
    minSats: 100,
    btcUsd: 50000,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/api/v1/services')) {
        return new Response(
          JSON.stringify({
            services: [
              {
                id: 'leg-1',
                name: 'AI LLM Comma',
                url: 'https://leg1.example.com/api',
                price_sats: 500,
                lnget_compatible: 1,
                capabilities: 'AI/LLM, web-search',
                supply_tier: ' Curated '
              },
              {
                id: 'leg-2',
                name: 'AI LLM JSON',
                url: 'https://leg2.example.com/api',
                price_sats: 500,
                lnget_compatible: 1,
                capabilities: '["ai-llm","code-gen"]',
                supply_tier: null
              },
              {
                id: 'leg-3',
                name: 'AI LLM Untagged',
                category: 'ai-llm',
                description: 'ai-llm service without explicit capabilities',
                url: 'https://leg3.example.com/api',
                price_sats: 500,
                lnget_compatible: 1,
                capabilities: null
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    }
  });
  const byId = new Map(legacyCandidates.map((c) => [c.id, c]));
  assert.deepEqual(byId.get('leg-1').capabilities, ['ai-llm', 'web-search']);
  assert.equal(byId.get('leg-1').supplyTier, 'curated');
  assert.deepEqual(byId.get('leg-2').capabilities, ['ai-llm', 'code-gen']);
  assert.equal(byId.get('leg-2').supplyTier, null);
  assert.deepEqual(byId.get('leg-3').capabilities, [], 'must not derive capabilities from category/name/description');
  assert.equal(byId.get('leg-3').supplyTier, null);
});

// =========================================================================
// 5. Real SQLite USD guards (guards.ts) & State binding (state.ts)
// =========================================================================

test('Guards: checkUsdCaps enforces per-run and UTC-day caps across spend_ledger + active pending_jobs isolated by vk_id', (t) => {
  const { db } = freshDb(t);
  const guards = createGuards(db, { maxSatsPerJob: 2000, maxTotalSats: 20000 });

  // Per-run cap
  assert.throws(
    () => guards.checkUsdCaps(0.5, { principal: 'alice', maxSatsPerJob: 2000, maxTotalSats: 20000, vkId: 'vk_1', maxUsdPerRun: 0.4 }),
    (err) => err instanceof GuardError && err.code === 'USD_RUN_CAP'
  );
  // NaN fails closed
  assert.throws(
    () => guards.checkUsdCaps(NaN, { principal: 'alice', maxSatsPerJob: 2000, maxTotalSats: 20000, vkId: 'vk_1', maxUsdPerRun: 5 }),
    (err) => err instanceof GuardError && err.code === 'USD_RUN_CAP'
  );

  // Daily cap across delivered=1, delivered IS NULL, excluding delivered=0, excluding yesterday, excluding other vk_id
  db.prepare(
    `INSERT INTO spend_ledger (sats, upstream, principal, vk_id, charged_usd, delivered, settled_at)
     VALUES (500, 'https://a', 'alice', 'vk_1', 1.0, 1, datetime('now'))`
  ).run();
  db.prepare(
    `INSERT INTO spend_ledger (sats, upstream, principal, vk_id, charged_usd, delivered, settled_at)
     VALUES (500, 'https://b', 'alice', 'vk_1', 0.5, NULL, datetime('now'))`
  ).run();
  // Voided failure (delivered=0) must NOT count
  db.prepare(
    `INSERT INTO spend_ledger (sats, upstream, principal, vk_id, charged_usd, delivered, settled_at)
     VALUES (500, 'https://c', 'alice', 'vk_1', 10.0, 0, datetime('now'))`
  ).run();
  // Yesterday's settlement must NOT count
  db.prepare(
    `INSERT INTO spend_ledger (sats, upstream, principal, vk_id, charged_usd, delivered, settled_at)
     VALUES (500, 'https://d', 'alice', 'vk_1', 10.0, 1, datetime('now', '-2 days'))`
  ).run();
  // Active pending_jobs hold for vk_1 counts
  db.prepare(
    `INSERT INTO pending_jobs (nonce, invoice, token, wrapped_url, http_method, vk_id, charged_usd)
     VALUES ('n1', 'inv', 'tok', 'https://u', 'POST', 'vk_1', 0.5)`
  ).run();
  // Another vk_id under the SAME principal must NOT affect vk_1
  db.prepare(
    `INSERT INTO spend_ledger (sats, upstream, principal, vk_id, charged_usd, delivered, settled_at)
     VALUES (500, 'https://e', 'alice', 'vk_2', 50.0, 1, datetime('now'))`
  ).run();

  // vk_1 total today = 1.0 + 0.5 + 0.5 = 2.0
  const limits1 = { principal: 'alice', maxSatsPerJob: 2000, maxTotalSats: 20000, vkId: 'vk_1', maxUsdDaily: 2.5, stateTtlSeconds: 90 };
  guards.checkUsdCaps(0.5, limits1); // 2.0 + 0.5 = 2.5 <= 2.5 OK
  assert.throws(
    () => guards.checkUsdCaps(0.51, limits1),
    (err) => err instanceof GuardError && err.code === 'USD_DAILY_CAP'
  );
});

test('State: verifyState enforces vkId binding when expect.vkId is provided', (t) => {
  const { db } = freshDb(t);
  const argsDigest = canonicalArgsDigest({ capability: 'ai-llm', input: 'hi', max_price_usd: 1 });
  const payload = {
    principal: 'alice',
    upstream: 'https://llm402.ai/v1/chat/completions',
    serviceId: 'svc-1',
    argsDigest,
    quotedSats: 580,
    quotedUsd: 0.5,
    paymentIntentId: 'pi_1',
    issuedAt: Math.floor(Date.now() / 1000),
    ttlSeconds: 90,
    nonce: 'aa'.repeat(16),
    vkId: 'vk_one',
    candidateCapabilities: ['ai-llm'],
    candidateSupplyTier: 'verified'
  };
  const blob = mintState(STATE_KEY, payload);

  assert.throws(
    () => verifyState(STATE_KEY, db, blob, { principal: 'alice', argsDigest, vkId: 'vk_two' }),
    (err) => err instanceof StateError && err.code === 'PRINCIPAL'
  );
  const ok = verifyState(STATE_KEY, db, blob, { principal: 'alice', argsDigest, vkId: 'vk_one' });
  assert.equal(ok.vkId, 'vk_one');
  assert.deepEqual(ok.candidateCapabilities, ['ai-llm']);
  assert.equal(ok.candidateSupplyTier, 'verified');
});

// =========================================================================
// 6. End-to-end /mcp integration tests
// =========================================================================

test('MCP e2e: max_usd_per_run rejects below $0.50 Stripe floor even when quoteUsd < $0.50 and max_price_usd=100', async (t) => {
  const r = await startMacaroonRouter(t);
  const { issueVerificationKey } = await import('../dist/auth.js');
  r.routerDb.prepare('INSERT INTO cards (principal, payment_method) VALUES (?, ?)').run('alice', 'pm_card_alice');

  // At 50,000 BTC/USD, 580 sats = $0.29 quoteUsd, floored to $0.50 chargedUsd
  const { token: tightTok } = issueVerificationKey(r.routerDb, 'alice', { maxUsdPerRun: 0.4, encryptionKeyHex: STATE_KEY });
  const denied = await callMcp(
    r.baseUrl,
    { capability: 'ai-llm', input: 'ping', max_price_usd: 100 },
    { token: tightTok }
  );
  assert.equal(denied.status, 200);
  assert.equal(denied.body.result.isError, true);
  assert.match(denied.body.result.content[0].text, /RUN_CAP_EXCEEDED/);
  assert.equal(r.billing.calls.authorize.length, 0);

  const { token: okTok } = issueVerificationKey(r.routerDb, 'alice', { maxUsdPerRun: 0.5, encryptionKeyHex: STATE_KEY });
  const allowed = await callMcp(
    r.baseUrl,
    { capability: 'ai-llm', input: 'ping', max_price_usd: 100 },
    { token: okTok }
  );
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.result.resultType, 'input_required');
});

test('MCP e2e: max_usd_daily tracks settlements and active pending_jobs per vk_id (same principal isolated)', async (t) => {
  const r = await startMacaroonRouter(t);
  const { issueVerificationKey } = await import('../dist/auth.js');
  r.routerDb.prepare('INSERT INTO cards (principal, payment_method) VALUES (?, ?)').run('alice', 'pm_card_alice');
  r.routerDb
    .prepare("INSERT INTO mandates (principal, budget_usd, spent_usd, expires_at) VALUES ('alice', 100, 0, datetime('now', '+7 days'))")
    .run();

  const { vkId: vk1, token: tok1 } = issueVerificationKey(r.routerDb, 'alice', { maxUsdDaily: 1.0, encryptionKeyHex: STATE_KEY });
  const { token: tok2 } = issueVerificationKey(r.routerDb, 'alice', { maxUsdDaily: 1.0, encryptionKeyHex: STATE_KEY });

  // First settled call ($0.50) under vk1 succeeds
  const res1 = await callMcp(r.baseUrl, { capability: 'ai-llm', input: '1', max_price_usd: 2 }, { token: tok1 });
  assert.equal(res1.status, 200);
  assert.ok(!res1.body.result.isError, JSON.stringify(res1.body));
  const ledgerRow = r.routerDb.prepare('SELECT vk_id, charged_usd, delivered FROM spend_ledger ORDER BY id DESC LIMIT 1').get();
  assert.equal(ledgerRow.vk_id, vk1);
  assert.equal(ledgerRow.charged_usd, 0.5);
  assert.equal(ledgerRow.delivered, 1);

  // Second settled call ($0.50) under vk1 succeeds (total $1.00)
  const res2 = await callMcp(r.baseUrl, { capability: 'ai-llm', input: '2', max_price_usd: 2 }, { token: tok1 });
  assert.equal(res2.status, 200);
  assert.ok(!res2.body.result.isError, JSON.stringify(res2.body));

  // Third call ($0.50) under vk1 exceeds daily cap ($1.50 > $1.00)
  const res3 = await callMcp(r.baseUrl, { capability: 'ai-llm', input: '3', max_price_usd: 2 }, { token: tok1 });
  assert.equal(res3.status, 200);
  assert.equal(res3.body.result.isError, true);
  assert.match(res3.body.result.content[0].text, /DAILY_CAP_EXCEEDED/);

  // Another vk_id under the SAME principal 'alice' is unaffected
  const resOtherVk = await callMcp(r.baseUrl, { capability: 'ai-llm', input: '4', max_price_usd: 2 }, { token: tok2 });
  assert.equal(resOtherVk.status, 200);
  assert.ok(!resOtherVk.body.result.isError, JSON.stringify(resOtherVk.body));
});

test('MCP e2e: active pending_jobs hold counts against max_usd_daily for same vk_id', async (t) => {
  const r = await startMacaroonRouter(t);
  const { issueVerificationKey } = await import('../dist/auth.js');
  r.routerDb.prepare('INSERT INTO cards (principal, payment_method) VALUES (?, ?)').run('alice', 'pm_card_alice');

  // No mandate -> cold call stops at consent and inserts pending_jobs row with charged_usd=0.50
  const { token: tok } = issueVerificationKey(r.routerDb, 'alice', { maxUsdDaily: 0.5, encryptionKeyHex: STATE_KEY });
  const first = await callMcp(r.baseUrl, { capability: 'ai-llm', input: 'first', max_price_usd: 2 }, { token: tok });
  assert.equal(first.status, 200);
  assert.equal(first.body.result.resultType, 'input_required');

  // Concurrent second cold call before first completes must hit DAILY_CAP_EXCEEDED
  const second = await callMcp(r.baseUrl, { capability: 'ai-llm', input: 'second', max_price_usd: 2 }, { token: tok });
  assert.equal(second.status, 200);
  assert.equal(second.body.result.isError, true);
  assert.match(second.body.result.content[0].text, /DAILY_CAP_EXCEEDED/);

  // Approving the first call still succeeds (does NOT double-count its own pending_jobs row)
  const retry = await callMcp(
    r.baseUrl,
    { capability: 'ai-llm', input: 'first', max_price_usd: 2 },
    {
      token: tok,
      requestState: first.body.result.requestState,
      inputResponses: { consent: { action: 'accept', content: { approve: true } } }
    }
  );
  assert.equal(retry.status, 200);
  assert.ok(!retry.body.result.isError, JSON.stringify(retry.body));
});

test('MCP e2e: capabilities and tiers allowlists succeed on match and fail closed on missing or unmatched metadata', async (t) => {
  const { issueVerificationKey } = await import('../dist/auth.js');

  // 1) Candidate missing capabilities & supply_tier -> fails closed even when args.capability matches
  const rMissing = await startMacaroonRouter(t, {
    fetchImpl: makeV2Fetch({
      routes: [makeV2Route({ capabilities: undefined, supply_tier: null })]
    })
  });
  rMissing.routerDb.prepare('INSERT INTO cards (principal, payment_method) VALUES (?, ?)').run('alice', 'pm_card_alice');

  const { token: capTok } = issueVerificationKey(rMissing.routerDb, 'alice', { allowedCapabilities: ['ai-llm'], encryptionKeyHex: STATE_KEY });
  const resMissingCap = await callMcp(rMissing.baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 }, { token: capTok });
  assert.equal(resMissingCap.body.result.isError, true);
  assert.match(resMissingCap.body.result.content[0].text, /CAPABILITY_DENIED/);

  const { token: tierTok } = issueVerificationKey(rMissing.routerDb, 'alice', { allowedTiers: ['verified'], encryptionKeyHex: STATE_KEY });
  const resMissingTier = await callMcp(rMissing.baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 }, { token: tierTok });
  assert.equal(resMissingTier.body.result.isError, true);
  assert.match(resMissingTier.body.result.content[0].text, /TIER_DENIED/);

  // 2) Candidate with matching capabilities & supply_tier succeeds; unmatched fails closed
  const rTagged = await startMacaroonRouter(t, {
    fetchImpl: makeV2Fetch({
      routes: [makeV2Route({ capabilities: ['ai-llm'], supply_tier: 'verified' })]
    })
  });
  rTagged.routerDb.prepare('INSERT INTO cards (principal, payment_method) VALUES (?, ?)').run('alice', 'pm_card_alice');

  const { token: matchTok } = issueVerificationKey(rTagged.routerDb, 'alice', {
    allowedCapabilities: ['ai-llm'],
    allowedTiers: ['verified'],
    encryptionKeyHex: STATE_KEY
  });
  const ok = await callMcp(rTagged.baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 }, { token: matchTok });
  assert.equal(ok.body.result.resultType, 'input_required');

  const { token: wrongCapTok } = issueVerificationKey(rTagged.routerDb, 'alice', { allowedCapabilities: ['web-search'], encryptionKeyHex: STATE_KEY });
  const badCap = await callMcp(rTagged.baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 }, { token: wrongCapTok });
  assert.equal(badCap.body.result.isError, true);
  assert.match(badCap.body.result.content[0].text, /CAPABILITY_DENIED/);

  const { token: wrongTierTok } = issueVerificationKey(rTagged.routerDb, 'alice', { allowedTiers: ['curated'], encryptionKeyHex: STATE_KEY });
  const badTier = await callMcp(rTagged.baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 }, { token: wrongTierTok });
  assert.equal(badTier.body.result.isError, true);
  assert.match(badTier.body.result.content[0].text, /TIER_DENIED/);
});

test('MCP e2e: expires_at enforced at tool entry, pre-authorize (mid-flight), and pre-pay in executeJob (with hold voided)', async (t) => {
  const { issueVerificationKey } = await import('../dist/auth.js');

  // A) Mid-flight expiry before authorize (clock advances during quote fetch)
  let clockA = Date.parse('2027-01-01T00:00:00Z');
  const rPreAuth = await startMacaroonRouter(t, {
    nowMs: () => clockA,
    fetchImpl: makeV2Fetch({
      onQuote: async () => {
        clockA += 20_000; // jump past 10s expiry before billing.authorize()
      }
    })
  });
  rPreAuth.routerDb.prepare('INSERT INTO cards (principal, payment_method) VALUES (?, ?)').run('alice', 'pm_card_alice');
  const { token: tokA } = issueVerificationKey(rPreAuth.routerDb, 'alice', {
    expiresAt: clockA + 10_000,
    encryptionKeyHex: STATE_KEY
  });
  const resA = await callMcp(rPreAuth.baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 }, { token: tokA });
  assert.equal(resA.status, 200);
  assert.equal(resA.body.result.isError, true);
  assert.match(resA.body.result.content[0].text, /TOKEN_EXPIRED/);
  assert.equal(rPreAuth.billing.calls.authorize.length, 0, 'must not authorize Stripe after expiry');

  // B) Mid-flight expiry before adapter.pay() inside executeJob (mandated flow) -> hold voided!
  let clockB = Date.parse('2027-01-01T00:00:00Z');
  const billingB = fakeBilling();
  const origAuth = billingB.authorize.bind(billingB);
  billingB.authorize = async (q, opts) => {
    const res = await origAuth(q, opts);
    clockB += 20_000; // expires right after authorize, before adapter.pay()
    return res;
  };
  let payCalled = 0;
  const rPrePay = await startMacaroonRouter(t, {
    nowMs: () => clockB,
    billing: billingB,
    adapter: {
      ...realFundsMockAdapter,
      payInvoice: async () => {
        payCalled += 1;
        return realFundsMockAdapter.payInvoice();
      }
    }
  });
  rPrePay.routerDb.prepare('INSERT INTO cards (principal, payment_method) VALUES (?, ?)').run('alice', 'pm_card_alice');
  rPrePay.routerDb
    .prepare("INSERT INTO mandates (principal, budget_usd, spent_usd, expires_at) VALUES ('alice', 100, 0, datetime('now', '+7 days'))")
    .run();
  const { token: tokB } = issueVerificationKey(rPrePay.routerDb, 'alice', {
    expiresAt: clockB + 10_000,
    encryptionKeyHex: STATE_KEY
  });
  const resB = await callMcp(rPrePay.baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 }, { token: tokB });
  assert.equal(resB.status, 200);
  assert.equal(resB.body.result.isError, true);
  assert.match(resB.body.result.content[0].text, /TOKEN_EXPIRED/);
  assert.equal(payCalled, 0, 'must not pay upstream after expiry');
  assert.equal(billingB.calls.authorize.length, 1);
  assert.equal(billingB.calls.void.length, 1, 'hold must be voided when expired before pay');
  assert.equal(billingB.calls.capture.length, 0);

  // C) Tool-entry expiry rejects BEFORE Stripe registration (checkoutUrlFactory never called)
  let entryTicks = 0;
  const baseEntryClock = Date.parse('2027-01-01T00:00:00Z');
  let checkoutCalled = 0;
  const rEntry = await startMacaroonRouter(t, {
    nowMs: () => {
      entryTicks += 1;
      // 1st call is resolveToken() -> valid; 2nd call is tool entry -> expired
      return entryTicks === 1 ? baseEntryClock : baseEntryClock + 20_000;
    },
    checkoutUrlFactory: async () => {
      checkoutCalled += 1;
      return 'https://checkout.stripe.test/should-not-run';
    }
  });
  // No card on file for 'nocard' -> would hit registration if tool-entry expiry did not trigger first
  const { token: tokEntry } = issueVerificationKey(rEntry.routerDb, 'nocard', {
    expiresAt: baseEntryClock + 10_000,
    encryptionKeyHex: STATE_KEY
  });
  const resEntry = await callMcp(rEntry.baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 }, { token: tokEntry });
  assert.equal(resEntry.status, 200);
  assert.equal(resEntry.body.result.isError, true);
  assert.match(resEntry.body.result.content[0].text, /TOKEN_EXPIRED/);
  assert.equal(checkoutCalled, 0, 'expired token must be rejected before Stripe registration');

  // D) Expired token at HTTP /mcp returns 401
  const resExpiredHttp = await callMcp(rPreAuth.baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 }, { token: tokA });
  assert.equal(resExpiredHttp.status, 401);
});

test('MCP e2e: retry security — MANDATE_DENIED, cross-vk replay rejected, and caveat narrowing on retry voids hold', async (t) => {
  const r = await startMacaroonRouter(t);
  const { issueVerificationKey } = await import('../dist/auth.js');
  const { attenuateMacaroon } = await import('../dist/macaroon.js');
  r.routerDb.prepare('INSERT INTO cards (principal, payment_method) VALUES (?, ?)').run('alice', 'pm_card_alice');

  const { token: tok1 } = issueVerificationKey(r.routerDb, 'alice', {
    maxUsdPerRun: 5.0,
    allowedCapabilities: ['ai-llm', 'web-search'],
    allowedTiers: ['verified', 'curated'],
    encryptionKeyHex: STATE_KEY
  });
  const { token: tok2 } = issueVerificationKey(r.routerDb, 'alice', { maxUsdPerRun: 5.0, encryptionKeyHex: STATE_KEY });
  const args = { capability: 'ai-llm', input: 'hello', max_price_usd: 2 };

  // 1) vk_macaroon retry attempting standing_budget_usd -> MANDATE_DENIED, voids hold, mandates untouched
  const cold1 = await callMcp(r.baseUrl, args, { token: tok1 });
  assert.equal(cold1.body.result.resultType, 'input_required');
  const retryMandate = await callMcp(r.baseUrl, args, {
    token: tok1,
    requestState: cold1.body.result.requestState,
    inputResponses: { consent: { action: 'accept', content: { approve: true, standing_budget_usd: 50, standing_budget_days: 30 } } }
  });
  assert.equal(retryMandate.status, 200);
  assert.equal(retryMandate.body.result.isError, true);
  assert.match(retryMandate.body.result.content[0].text, /MANDATE_DENIED/);
  assert.equal(r.billing.calls.void.length, 1, 'hold voided on MANDATE_DENIED');
  assert.equal(r.billing.calls.capture.length, 0);
  assert.equal(r.routerDb.prepare('SELECT COUNT(*) AS c FROM mandates').get().c, 0, 'mandates table untouched');
  assert.equal(r.routerDb.prepare('SELECT COUNT(*) AS c FROM pending_jobs').get().c, 0, 'pending_jobs deleted');

  // 2) Replaying requestState under a different vk_id (same principal) -> PRINCIPAL
  const cold2 = await callMcp(r.baseUrl, args, { token: tok1 });
  const crossVk = await callMcp(r.baseUrl, args, {
    token: tok2,
    requestState: cold2.body.result.requestState,
    inputResponses: { consent: { action: 'accept', content: { approve: true } } }
  });
  assert.equal(crossVk.body.result.isError, true);
  assert.match(crossVk.body.result.content[0].text, /PRINCIPAL/);

  // 3) Retrying with an attenuated token whose narrowed capabilities no longer match -> voids hold!
  const narrowedCapTok = attenuateMacaroon(tok1, [{ type: 'capabilities', value: ['web-search'] }]);
  const retryNarrow = await callMcp(r.baseUrl, args, {
    token: narrowedCapTok,
    requestState: cold2.body.result.requestState,
    inputResponses: { consent: { action: 'accept', content: { approve: true } } }
  });
  assert.equal(retryNarrow.body.result.isError, true);
  assert.match(retryNarrow.body.result.content[0].text, /CAPABILITY_DENIED/);
  assert.equal(r.billing.calls.void.length, 2, 'hold voided on narrowed-capability retry');
  assert.equal(r.billing.calls.capture.length, 0);

  // 4) Retrying with an attenuated token whose max_usd_per_run is below quotedUsd -> voids hold!
  const cold3 = await callMcp(r.baseUrl, args, { token: tok1 });
  const narrowedUsdTok = attenuateMacaroon(tok1, [{ type: 'max_usd_per_run', value: 0.25 }]);
  const retryNarrowUsd = await callMcp(r.baseUrl, args, {
    token: narrowedUsdTok,
    requestState: cold3.body.result.requestState,
    inputResponses: { consent: { action: 'accept', content: { approve: true } } }
  });
  assert.equal(retryNarrowUsd.body.result.isError, true);
  assert.match(retryNarrowUsd.body.result.content[0].text, /RUN_CAP_EXCEEDED/);
  assert.equal(r.billing.calls.void.length, 3, 'hold voided on narrowed-USD retry');

  // 5) Retrying with an attenuated token whose narrowed tiers no longer match -> voids hold!
  const cold4 = await callMcp(r.baseUrl, args, { token: tok1 });
  const narrowedTierTok = attenuateMacaroon(tok1, [{ type: 'tiers', value: ['curated'] }]);
  const retryNarrowTier = await callMcp(r.baseUrl, args, {
    token: narrowedTierTok,
    requestState: cold4.body.result.requestState,
    inputResponses: { consent: { action: 'accept', content: { approve: true } } }
  });
  assert.equal(retryNarrowTier.body.result.isError, true);
  assert.match(retryNarrowTier.body.result.content[0].text, /TIER_DENIED/);
  assert.equal(r.billing.calls.void.length, 4, 'hold voided on narrowed-tier retry');

  // 6) Existing principal mandate cannot be widened/reset by vk_macaroon standing_budget_usd
  r.routerDb
    .prepare("INSERT INTO mandates (principal, budget_usd, spent_usd, expires_at) VALUES ('alice', 0.25, 0.20, datetime('now', '+7 days'))")
    .run();
  const cold5 = await callMcp(r.baseUrl, args, { token: tok1 });
  assert.equal(cold5.body.result.resultType, 'input_required', 'remaining $0.05 < $0.50 so consent is required');
  const retryOverwrite = await callMcp(r.baseUrl, args, {
    token: tok1,
    requestState: cold5.body.result.requestState,
    inputResponses: { consent: { action: 'accept', content: { approve: true, standing_budget_usd: 999 } } }
  });
  assert.equal(retryOverwrite.body.result.isError, true);
  assert.match(retryOverwrite.body.result.content[0].text, /MANDATE_DENIED/);
  const existingMandate = r.routerDb.prepare("SELECT budget_usd, spent_usd FROM mandates WHERE principal = 'alice'").get();
  assert.equal(existingMandate.budget_usd, 0.25, 'existing mandate budget must remain untouched');
  assert.equal(existingMandate.spent_usd, 0.2, 'existing mandate spent_usd must remain untouched');
});

test('MCP e2e: empty allowedCapabilities / allowedTiers arrays act as deny-all in invoke', async (t) => {
  const { authContext } = await import('../dist/auth.js');
  const { buildServer } = await import('../dist/index.js');
  const { loadConfig } = await import('../dist/config.js');
  const { createLedger } = await import('../dist/ledger.js');
  const { createCredentials } = await import('../dist/credentials.js');
  const { buildRoutes } = await import('../dist/routes/index.js');
  const { createAdapterRegistry } = await import('../dist/settlement/index.js');
  const { createMcpHandler } = await import('@modelcontextprotocol/server');
  const { toNodeHandler } = await import('@modelcontextprotocol/node');
  const express = (await import('express')).default;

  const { db, dir } = freshDb(t);
  db.prepare('INSERT INTO cards (principal, payment_method) VALUES (?, ?)').run('alice', 'pm_card_alice');
  const config = loadConfig({
    ROUTER_DATA_DIR: dir,
    ROUTER_STATE_KEY: STATE_KEY,
    ROUTER_AUTH_MODE: 'off',
    ROUTER_ROUTE_ORDER: 'l402space',
    SETTLEMENT_ADAPTER: 'mock',
    STRIPE_SECRET_KEY: ''
  });
  const registry = createAdapterRegistry({ pinned: 'fake-golem' });
  registry.register({
    ...realFundsMockAdapter,
    rails: ['l402'],
    networks: ['*'],
    canSettle: () => true,
    pay: () => realFundsMockAdapter.payInvoice()
  });
  const deps = {
    config,
    routerDb: db,
    guards: createGuards(db, { maxSatsPerJob: 2000, maxTotalSats: 20000 }),
    ledger: createLedger(db),
    credentials: createCredentials(db),
    billing: fakeBilling(),
    registry,
    routes: buildRoutes(['l402space'], { resolveDns: async () => [{ address: '93.184.216.34', family: 4 }] }),
    fetchImpl: makeV2Fetch(),
    resolveDns: async () => [{ address: '93.184.216.34', family: 4 }],
    btcUsd: async () => 50000
  };
  const handler = createMcpHandler(() => buildServer(deps), { legacy: 'reject' });
  const nodeHandler = toNodeHandler(handler);

  let injectedAuth = null;
  const app = express();
  app.use(express.json());
  app.all('/mcp', (req, res) => {
    authContext.run(injectedAuth, () => nodeHandler(req, res, req.body));
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(async () => {
    await handler.close();
    await new Promise((resolve) => server.close(resolve));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const baseAuth = {
    principal: 'alice',
    maxSatsPerJob: null,
    maxTotalSats: null,
    authKind: 'vk_macaroon',
    vkId: 'vk_empty',
    maxUsdPerRun: null,
    maxUsdDaily: null,
    expiresAt: null,
    expiresAtMs: null,
    allowedCapabilities: null,
    allowedTiers: null,
    reputationWeight: 0
  };

  injectedAuth = { ...baseAuth, allowedCapabilities: [] };
  const resCap = await callMcp(baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 });
  assert.equal(resCap.body.result.isError, true);
  assert.match(resCap.body.result.content[0].text, /CAPABILITY_DENIED/);

  injectedAuth = { ...baseAuth, allowedTiers: [] };
  const resTier = await callMcp(baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 });
  assert.equal(resTier.body.result.isError, true);
  assert.match(resTier.body.result.content[0].text, /TIER_DENIED/);
});

test('MCP e2e: malformed tokens & corrupt DB return HTTP 401 (never 500) with zero secret/token leakage; legacy 402r_ parity holds', async (t) => {
  const r = await startMacaroonRouter(t);
  const { issueVerificationKey, issueToken } = await import('../dist/auth.js');
  r.routerDb.prepare('INSERT INTO cards (principal, payment_method) VALUES (?, ?)').run('alice', 'pm_card_alice');

  const { vkId, token } = issueVerificationKey(r.routerDb, 'alice', { encryptionKeyHex: STATE_KEY });
  const rootSecret = r.routerDb.prepare('SELECT root_secret FROM verification_keys WHERE vk_id = ?').get(vkId).root_secret;
  const sig = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).sig;

  const logs = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origErr = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.warn = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  t.after(() => {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origErr;
  });

  // Corrupt DB row -> HTTP 401
  r.routerDb.prepare('UPDATE verification_keys SET allowed_capabilities = ? WHERE vk_id = ?').run('{{corrupt', vkId);
  const args = { capability: 'ai-llm', input: 'hi', max_price_usd: 2 };
  const bad1 = await callMcp(r.baseUrl, args, { token });
  assert.equal(bad1.status, 401);

  // Oversized / malformed / truncated-sig tokens -> HTTP 401 (never 500)
  const badTokens = [
    `${vkId}.${'A'.repeat(8300)}`,
    `${vkId}.not-json-at-all`,
    `${vkId}.${encodeB64UrlJson({ v: 1, id: 'x', caveats: [], sig: 'AA' })}`,
    `${vkId}.a.b`
  ];
  for (const bt of badTokens) {
    const res = await callMcp(r.baseUrl, args, { token: bt });
    assert.equal(res.status, 401, `expected 401 for malformed token, got ${res.status}`);
    assert.equal(res.rawText.includes(rootSecret), false, 'root_secret leaked');
    assert.equal(res.rawText.includes(token), false, 'bearer token leaked');
    assert.equal(res.rawText.includes(sig), false, 'signature leaked');
  }

  const allLogs = logs.join('\n');
  assert.equal(allLogs.includes(rootSecret), false, 'root_secret leaked to logs');
  assert.equal(allLogs.includes(token), false, 'bearer token leaked to logs');
  assert.equal(allLogs.includes(sig), false, 'signature leaked to logs');

  // Legacy 402r_ token still works end-to-end in the same router instance
  const legacyToken = issueToken(r.routerDb, 'alice');
  const legacyCold = await callMcp(r.baseUrl, args, { token: legacyToken });
  assert.equal(legacyCold.status, 200);
  assert.equal(legacyCold.body.result.resultType, 'input_required');
  const legacyRetry = await callMcp(r.baseUrl, args, {
    token: legacyToken,
    requestState: legacyCold.body.result.requestState,
    inputResponses: { consent: { action: 'accept', content: { approve: true, standing_budget_usd: 10 } } }
  });
  assert.equal(legacyRetry.status, 200);
  assert.ok(!legacyRetry.body.result.isError, JSON.stringify(legacyRetry.body));
  assert.equal(r.routerDb.prepare("SELECT budget_usd FROM mandates WHERE principal = 'alice'").get().budget_usd, 10);
});
