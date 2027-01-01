import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startInvokeRouter, callInvoke } from './helpers/invoke-harness.js';
import { issueVerificationKey } from '../dist/auth.js';

const ARGS = { capability: 'llm-completion claude-fable', input: 'Reply with exactly: pong', max_price_usd: 1.0 };
const APPROVE = { consent: { action: 'accept', content: { approve: true } } };
const SEEDED_MICROS = 100_000_000;

test('M7a: direct-first order quotes the upstream directly and the receipt says so', async (t) => {
  const r = await startInvokeRouter({ routeOrder: 'direct-l402,l402space' });
  t.after(r.close);
  const first = await callInvoke(r.baseUrl, ARGS);
  assert.equal(first.result.resultType, 'input_required');
  const res = await callInvoke(r.baseUrl, ARGS, { inputResponses: APPROVE, requestState: first.result.requestState });
  const receipt = res.result._meta['io.402index/receipt'];
  assert.equal(receipt.route, 'direct-l402');
  assert.equal(receipt.paid_sats, 500, 'the upstream price — 80 sats under the gateway re-quote');
  assert.ok(receipt.stage_timings, 'stage timings ride the receipt');
  assert.ok(receipt.stage_timings.settle_ms >= 0);
});

test('M7b: a failing direct quote falls through to the gateway and records that route', async (t) => {
  const r = await startInvokeRouter({ routeOrder: 'direct-l402,l402space', behavior: { directQuoteStatus: 403 } });
  t.after(r.close);
  const first = await callInvoke(r.baseUrl, ARGS);
  const res = await callInvoke(r.baseUrl, ARGS, { inputResponses: APPROVE, requestState: first.result.requestState });
  const receipt = res.result._meta['io.402index/receipt'];
  assert.equal(receipt.route, 'l402space');
  assert.equal(receipt.paid_sats, 580);
});

test('M7c: account-backed <vk>.<macaroon> completes in a single round directly against billingLedger', async (t) => {
  const r = await startInvokeRouter({ routeOrder: 'direct-l402,l402space' });
  t.after(r.close);
  const accountId = 'acct_' + '77'.repeat(16);
  const nowMs = Date.now();
  r.routerDb
    .prepare('INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)')
    .run(accountId, nowMs, nowMs);
  r.billingLedger.creditAccount({
    accountId,
    kind: 'credit_pack',
    bucket: 'paid',
    amountMicros: 10_000_000,
    refId: 'seed:m7c',
    nowMs
  });
  const { token } = issueVerificationKey(r.routerDb, accountId, { encryptionKeyHex: 'ab'.repeat(32) });

  const res = await fetch(`${r.baseUrl}/mcp`, {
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
      id: 1,
      method: 'tools/call',
      params: {
        name: 'invoke',
        arguments: ARGS,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
          'io.modelcontextprotocol/clientInfo': { name: 'wire-test-agent', version: '1.0.0' }
        }
      }
    })
  }).then((x) => x.json());
  assert.ok(!res.result.isError, JSON.stringify(res.result).slice(0, 300));
  const receipt = res.result._meta['io.402index/receipt'];
  assert.equal(receipt.route, 'direct-l402');
  assert.equal(r.billingLedger.getBalance(accountId).paidMicros, 10_000_000 - 262_500);
});

test('M7f: a real-funds settlement writes the two-phase ledger row — delivered', async (t) => {
  const fakeReal = {
    name: 'fake-lightning',
    rails: ['l402'],
    networks: ['lightning'],
    minSats: 333,
    movesRealFunds: true,
    canSettle: (req) => req.rail === 'l402' && req.amountSats !== null,
    pay: async (req) => ({ proof: 'cd'.repeat(32), proofKind: 'preimage', preimage: 'cd'.repeat(32), paidSats: req.amountSats, paidAmount: req.amount, feeSats: 1, durationMs: 5 }),
    payInvoice: async () => { throw new Error('unused'); }
  };
  const r = await startInvokeRouter({ routeOrder: 'direct-l402,l402space', adapter: fakeReal });
  t.after(r.close);
  const first = await callInvoke(r.baseUrl, ARGS);
  const res = await callInvoke(r.baseUrl, ARGS, { inputResponses: APPROVE, requestState: first.result.requestState });
  assert.ok(!res.result.isError, JSON.stringify(res.result).slice(0, 300));
  const row = r.routerDb.prepare('SELECT * FROM spend_ledger ORDER BY id DESC LIMIT 1').get();
  assert.equal(row.route, 'direct-l402');
  assert.equal(row.delivered, 1);
  assert.equal(row.loss_sats, 0);
  assert.equal(row.sats, 501);
  assert.ok(JSON.parse(row.stage_timings).redeem_ms >= 0);
});

test('M7g: an upstream failure after real settlement books the loss and releases the ledger reservation', async (t) => {
  const fakeReal = {
    name: 'fake-lightning', rails: ['l402'], networks: ['lightning'], minSats: 333, movesRealFunds: true,
    canSettle: (req) => req.rail === 'l402' && req.amountSats !== null,
    pay: async (req) => ({ proof: 'cd'.repeat(32), proofKind: 'preimage', preimage: 'cd'.repeat(32), paidSats: req.amountSats, paidAmount: req.amount, feeSats: 1, durationMs: 5 }),
    payInvoice: async () => { throw new Error('unused'); }
  };
  const r = await startInvokeRouter({ routeOrder: 'direct-l402,l402space', adapter: fakeReal, behavior: { redeemStatus: 500 } });
  t.after(r.close);
  const first = await callInvoke(r.baseUrl, ARGS);
  const res = await callInvoke(r.baseUrl, ARGS, { inputResponses: APPROVE, requestState: first.result.requestState });
  assert.ok(res.result.isError);
  assert.match(res.result.content[0].text, /charged \$0/i);
  const row = r.routerDb.prepare('SELECT * FROM spend_ledger ORDER BY id DESC LIMIT 1').get();
  assert.equal(row.delivered, 0);
  assert.equal(row.loss_sats, row.sats, 'the whole spend is absorbed loss');
  assert.match(row.failure_reason, /500/);
  assert.equal(r.billingLedger.getBalance('wire-test-agent').paidMicros, SEEDED_MICROS);
});
