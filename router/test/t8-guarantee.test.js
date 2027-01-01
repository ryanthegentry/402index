import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startInvokeRouter, callInvoke } from './helpers/invoke-harness.js';

const ARGS = { capability: 'llm-completion claude-fable', input: 'Reply with exactly: pong', max_price_usd: 1.0 };
const SEEDED_MICROS = 100_000_000;

test('T8a: upstream 5xx → ledger reservation released, $0 charged', async (t) => {
  const r = await startInvokeRouter({ behavior: { redeemStatus: 500 } });
  t.after(r.close);

  const first = await callInvoke(r.baseUrl, ARGS);
  assert.equal(first.result.resultType, 'input_required', JSON.stringify(first).slice(0, 300));

  const res = await callInvoke(r.baseUrl, ARGS, {
    inputResponses: { consent: { action: 'accept', content: { approve: true } } },
    requestState: first.result.requestState
  });
  assert.ok(res.result.isError, JSON.stringify(res).slice(0, 300));
  assert.match(res.result.content[0].text, /charged \$0/i);
  assert.equal(r.routerDb.prepare("SELECT COUNT(*) AS n FROM billing_reservations WHERE status = 'released'").get().n, 1);
  assert.equal(r.billingLedger.getBalance('wire-test-agent').paidMicros, SEEDED_MICROS);
});

test('T8b: upstream timeout → ledger reservation released, candidate degraded', async (t) => {
  const r = await startInvokeRouter({ behavior: { redeemHang: true }, redeemTimeoutMs: 500 });
  t.after(r.close);
  const first = await callInvoke(r.baseUrl, ARGS);
  const res = await callInvoke(r.baseUrl, ARGS, {
    inputResponses: { consent: { action: 'accept', content: { approve: true } } },
    requestState: first.result.requestState
  });
  assert.ok(res.result.isError);
  assert.match(res.result.content[0].text, /UPSTREAM_FAILED/);
  assert.match(res.result.content[0].text, /charged \$0/i);
  assert.equal(r.routerDb.prepare("SELECT COUNT(*) AS n FROM billing_reservations WHERE status = 'released'").get().n, 1);
  assert.equal(r.billingLedger.getBalance('wire-test-agent').paidMicros, SEEDED_MICROS);
  const degraded = r.routerDb.prepare('SELECT service_id FROM degraded_candidates').all();
  assert.equal(degraded.length, 1, 'timed-out candidate marked degraded');
});
