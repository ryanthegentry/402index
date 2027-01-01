import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startInvokeRouter, UPSTREAM_TEXT } from './helpers/invoke-harness.js';

// Group A — bearer auth and per-principal caps (hosted-settlement-router PRD,
// D3/D9). Identity comes from the token, never from clientInfo; revocation is
// by value and takes effect without a restart; per-principal spend caps hold
// beside the global ones.

const ARGS = { capability: 'llm-completion claude-fable', input: 'Reply with exactly: pong', max_price_usd: 1.0 };
const MIN_ENV = { ROUTER_STATE_KEY: 'ab'.repeat(32) };

async function startAuthRouter(extraEnv = {}, overrides = {}) {
  const applied = { ROUTER_AUTH_MODE: 'required', ...extraEnv };
  const saved = {};
  for (const [k, v] of Object.entries(applied)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const r = await startInvokeRouter(overrides);
    return { ...r, close: async () => { restore(); await r.close(); } };
  } catch (err) {
    restore();
    throw err;
  }
}

let rpcId = 9000;
async function callAuthed(baseUrl, args, { token, clientName = 'wire-test-agent', inputResponses, requestState } = {}) {
  rpcId += 1;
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
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params })
  });
  const ctype = res.headers.get('content-type') ?? '';
  let body;
  if (ctype.includes('text/event-stream')) {
    const text = await res.text();
    const dataLines = text.split('\n').filter((l) => l.startsWith('data:'));
    body = JSON.parse(dataLines[dataLines.length - 1].slice(5));
  } else {
    body = await res.json();
  }
  return { status: res.status, body };
}

const settledOk = {
  name: 'fake-golem',
  minSats: 333,
  movesRealFunds: true,
  payInvoice: async () => ({
    proof: 'aa'.repeat(32), proofKind: 'preimage', preimage: 'aa'.repeat(32),
    paidSats: 580, paidAmount: '580', feeSats: 0, durationMs: 5
  })
};

function fundPrincipal(r, principal, amountMicros = 100_000_000) {
  r.billingLedger.creditAccount({
    accountId: principal,
    kind: 'credit_pack',
    bucket: 'paid',
    amountMicros,
    refId: `seed:${principal}:${Math.random()}`
  });
}

test('T10a: config refuses a non-loopback bind without auth required', async () => {
  const { loadConfig } = await import('../dist/config.js');
  assert.throws(
    () => loadConfig({ ...MIN_ENV, ROUTER_BIND_HOST: '0.0.0.0' }),
    /ROUTER_AUTH_MODE/,
    'open port without bearer auth must refuse to configure'
  );
  const cfg = loadConfig({ ...MIN_ENV, ROUTER_BIND_HOST: '0.0.0.0', ROUTER_AUTH_MODE: 'required' });
  assert.equal(cfg.authMode, 'required');
  assert.equal(cfg.bindHost, '0.0.0.0');
  const local = loadConfig(MIN_ENV);
  assert.equal(local.authMode, 'off');
  assert.equal(local.bindHost, '127.0.0.1');
  assert.equal(loadConfig({ ...MIN_ENV, PORT: '8080' }).port, 8080);
  assert.equal(loadConfig({ ...MIN_ENV, PORT: '8080', ROUTER_PORT: '4402' }).port, 4402);
});

test('T10b: unauthenticated and garbage-token requests to /mcp get HTTP 401 and never reach billing', async (t) => {
  const r = await startAuthRouter();
  t.after(r.close);
  const bare = await callAuthed(r.baseUrl, ARGS, {});
  assert.equal(bare.status, 401, JSON.stringify(bare.body).slice(0, 200));
  const garbage = await callAuthed(r.baseUrl, ARGS, { token: '402r_' + 'ff'.repeat(24) });
  assert.equal(garbage.status, 401);
  assert.equal(r.routerDb.prepare('SELECT COUNT(*) AS n FROM billing_reservations').get().n, 0);
});

test('T10c: the token names the principal; clientInfo cannot impersonate', async (t) => {
  const r = await startAuthRouter();
  t.after(r.close);
  const { issueToken } = await import('../dist/auth.js');
  const aliceToken = issueToken(r.routerDb, 'alice');
  fundPrincipal(r, 'alice');
  const res = await callAuthed(r.baseUrl, ARGS, { token: aliceToken, clientName: 'mallory' });
  assert.equal(res.status, 200);
  assert.equal(res.body.result.resultType, 'input_required', JSON.stringify(res.body).slice(0, 300));
  assert.ok(res.body.result.inputRequests.consent, 'consent flow for the token principal');
});

test('T10d: revocation by value takes effect without a restart', async (t) => {
  const r = await startAuthRouter();
  t.after(r.close);
  const { issueToken, revokeToken } = await import('../dist/auth.js');
  const token = issueToken(r.routerDb, 'alice');
  fundPrincipal(r, 'alice');
  const before = await callAuthed(r.baseUrl, ARGS, { token });
  assert.equal(before.status, 200, 'token works before revocation');
  assert.equal(revokeToken(r.routerDb, token), true);
  const after = await callAuthed(r.baseUrl, ARGS, { token });
  assert.equal(after.status, 401, 'revoked token is refused on the very next request');
});

test('T10e: another principal\'s token cannot spend against alice\'s ledger balance', async (t) => {
  const r = await startAuthRouter({}, { adapter: settledOk });
  t.after(r.close);
  const { issueToken } = await import('../dist/auth.js');
  fundPrincipal(r, 'alice', 50_000_000);
  const bobToken = issueToken(r.routerDb, 'bob');
  const res = await callAuthed(r.baseUrl, ARGS, { token: bobToken, clientName: 'alice' });
  assert.equal(res.status, 200);
  assert.equal(res.body.result.isError, true, 'bob has no funded ledger account');
  assert.equal(r.billingLedger.getBalance('alice').paidMicros, 50_000_000, 'alice\'s balance is untouched');
});

test('T10f: a token-scoped per-job cap rejects the job before any money moves', async (t) => {
  const r = await startAuthRouter();
  t.after(r.close);
  const { issueToken } = await import('../dist/auth.js');
  const token = issueToken(r.routerDb, 'alice', { maxSatsPerJob: 100 });
  fundPrincipal(r, 'alice');
  const res = await callAuthed(r.baseUrl, ARGS, { token });
  assert.equal(res.status, 200);
  assert.ok(res.body.result.isError, JSON.stringify(res.body).slice(0, 300));
  assert.match(res.body.result.content[0].text, /PRINCIPAL_JOB_CAP/, 'the 580-sat quote exceeds the 100-sat token cap');
});

test('T10g: the per-principal total cap counts only that principal\'s ledger rows', async (t) => {
  const r = await startAuthRouter({ ROUTER_PRINCIPAL_MAX_TOTAL_SATS: '1000' });
  t.after(r.close);
  const { issueToken } = await import('../dist/auth.js');
  const aliceToken = issueToken(r.routerDb, 'alice');
  const bobToken = issueToken(r.routerDb, 'bob');
  fundPrincipal(r, 'alice');
  fundPrincipal(r, 'bob');
  r.routerDb.prepare('INSERT INTO spend_ledger (sats, upstream, principal) VALUES (600, ?, ?)').run('https://example.com', 'alice');
  const aliceRes = await callAuthed(r.baseUrl, ARGS, { token: aliceToken });
  assert.ok(aliceRes.body.result.isError, JSON.stringify(aliceRes.body).slice(0, 300));
  assert.match(aliceRes.body.result.content[0].text, /PRINCIPAL_TOTAL_CAP/);
  const bobRes = await callAuthed(r.baseUrl, ARGS, { token: bobToken });
  assert.equal(bobRes.body.result.resultType, 'input_required', JSON.stringify(bobRes.body).slice(0, 300));
});

test('T10i: a host allow-list refuses requests for unlisted hosts before auth runs', async (t) => {
  const r = await startAuthRouter({ ROUTER_ALLOWED_HOSTS: 'router.402index.io' });
  t.after(r.close);
  const { issueToken } = await import('../dist/auth.js');
  const token = issueToken(r.routerDb, 'alice');
  const res = await callAuthed(r.baseUrl, ARGS, { token });
  assert.equal(res.status, 403, JSON.stringify(res.body).slice(0, 200));
  const health = await fetch(`${r.baseUrl}/health`);
  assert.equal(health.status, 403, 'app-wide, not just /mcp');
});

test('T10h: a direct ledger settlement records the token principal on the ledger row', async (t) => {
  const r = await startAuthRouter({}, { adapter: settledOk });
  t.after(r.close);
  const { issueVerificationKey } = await import('../dist/auth.js');
  const accountId = 'acct_' + '11'.repeat(16);
  const nowMs = Date.now();
  r.routerDb
    .prepare('INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)')
    .run(accountId, nowMs, nowMs);
  fundPrincipal(r, accountId);
  const { token } = issueVerificationKey(r.routerDb, accountId, { encryptionKeyHex: 'ab'.repeat(32) });
  const res = await callAuthed(r.baseUrl, ARGS, { token });
  assert.equal(res.status, 200);
  assert.ok(!res.body.result.isError, JSON.stringify(res.body).slice(0, 400));
  assert.match(res.body.result.content[0].text, new RegExp(UPSTREAM_TEXT.slice(0, 10)));
  const row = r.routerDb.prepare('SELECT principal, sats FROM spend_ledger ORDER BY id DESC LIMIT 1').get();
  assert.equal(row.principal, accountId, 'spend is attributed to the token principal');
  assert.equal(row.sats, 580);
});
