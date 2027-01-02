import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startInvokeRouter, callInvoke, UPSTREAM_TEXT } from './helpers/invoke-harness.js';
import { issueVerificationKey } from '../dist/auth.js';

// Group B — the receipt ships on three surfaces (PRD D4): structuredContent
// against a declared outputSchema, one authored text line the model can read,
// and the existing _meta record for the harness.

const ARGS = { capability: 'llm-completion claude-fable', input: 'Reply with exactly: pong', max_price_usd: 1.0 };

function createFundedAccountToken(r) {
  const accountId = 'acct_' + '22'.repeat(16);
  const nowMs = Date.now();
  r.routerDb
    .prepare('INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)')
    .run(accountId, nowMs, nowMs);
  r.billingLedger.creditAccount({
    accountId,
    kind: 'credit_pack',
    bucket: 'paid',
    amountMicros: 100_000_000,
    refId: `seed:${accountId}`,
    nowMs
  });
  return issueVerificationKey(r.routerDb, accountId, { encryptionKeyHex: 'ab'.repeat(32) }).token;
}

test('T11a: a delivered job returns the receipt as structuredContent, an authored line, and _meta', async (t) => {
  const r = await startInvokeRouter();
  t.after(r.close);
  const first = await callInvoke(r.baseUrl, ARGS);
  const res = await callInvoke(r.baseUrl, ARGS, {
    inputResponses: { consent: { action: 'accept', content: { approve: true } } },
    requestState: first.result.requestState
  });
  assert.ok(!res.result.isError, JSON.stringify(res).slice(0, 400));

  const receipt = res.result.structuredContent;
  const metaReceipt = res.result._meta['io.402index/receipt'];
  assert.ok(receipt, 'structuredContent carries the receipt');
  assert.equal(receipt.paid_sats, 580);
  assert.equal(receipt.charged_usd, 0.3045);
  assert.equal(receipt.mandated, false);
  assert.equal(Object.hasOwn(receipt, 'data'), true, 'structuredContent carries data');
  assert.equal(Object.hasOwn(metaReceipt, 'data'), false, '_meta receipt omits data');
  const { data: _receiptData, ...receiptWithoutData } = receipt;
  assert.deepEqual(metaReceipt, receiptWithoutData, 'receipt metadata matches on both surfaces without duplicating data');

  assert.match(res.result.content[0].text, new RegExp(UPSTREAM_TEXT.slice(0, 10)), 'upstream body stays first');
  const line = res.result.content.at(-1).text;
  assert.match(line, /\$0\.3045/, 'authored line shows the ledger charge');
  assert.match(line, /580 sats/, 'authored line shows the sats paid');
  assert.match(line, /l402space|direct-l402/, 'authored line names the route');
});

test('T11b: tools/list declares the receipt outputSchema', async (t) => {
  const r = await startInvokeRouter();
  t.after(r.close);
  const res = await fetch(`${r.baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-method': 'tools/list'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
          'io.modelcontextprotocol/clientInfo': { name: 'wire-test-agent', version: '1.0.0' }
        }
      }
    })
  });
  const body = await res.json();
  const tool = body.result.tools.find((x) => x.name === 'invoke');
  assert.ok(tool.outputSchema, 'invoke declares an outputSchema');
  assert.ok(tool.outputSchema.properties.paid_sats, 'schema names paid_sats');
  assert.ok(tool.outputSchema.properties.charged_usd, 'schema names charged_usd');
});

test('T11d: the same direct ledger flow completes under legacy reject — no per-era branching', async (t) => {
  process.env.ROUTER_LEGACY_MODE = 'reject';
  const r = await startInvokeRouter();
  t.after(async () => {
    delete process.env.ROUTER_LEGACY_MODE;
    await r.close();
  });
  const { loadConfig } = await import('../dist/config.js');
  assert.equal(loadConfig({ ROUTER_STATE_KEY: 'ab'.repeat(32) }).legacyMode, 'reject', 'reject is also the default');
  const token = createFundedAccountToken(r);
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
      id: 10,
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
  assert.equal(res.result.structuredContent.paid_sats, 580, 'same handler, same receipt as the stateless era');
});

test('T11c: a 2025-era client sees the receipt line in content', async (t) => {
  process.env.ROUTER_LEGACY_MODE = 'stateless';
  const r = await startInvokeRouter();
  t.after(async () => {
    delete process.env.ROUTER_LEGACY_MODE;
    await r.close();
  });
  const token = createFundedAccountToken(r);
  const res = await fetch(`${r.baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'invoke', arguments: ARGS }
    })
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
  assert.ok(body.result, JSON.stringify(body).slice(0, 400));
  assert.ok(!body.result.isError, JSON.stringify(body.result).slice(0, 400));
  const texts = body.result.content.filter((c) => c.type === 'text').map((c) => c.text);
  assert.ok(texts.some((x) => /\$0\.3045/.test(x) && /580 sats/.test(x)), `receipt line visible to a legacy client: ${JSON.stringify(texts).slice(0, 300)}`);
});

test('T11e: legacy finalizeWin (Path 4) populates service_id and data identically on structuredContent and _meta across JSON, falsy JSON, and plain text', async (t) => {
  const { routingFetch } = await import('./helpers/invoke-harness.js');
  const baseFetch = routingFetch();
  let nextBody = JSON.stringify({ choices: [{ message: { content: UPSTREAM_TEXT } }] });
  let nextContentType = 'application/json';
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const hasAuth = Boolean(init.headers?.Authorization ?? init.headers?.authorization);
    if (u.startsWith('https://l402.space/l402/') && hasAuth) {
      return new Response(nextBody, {
        status: 200,
        headers: { 'content-type': nextContentType }
      });
    }
    return baseFetch(url, init);
  };

  const r = await startInvokeRouter({ fetchImpl });
  t.after(r.close);

  const cases = [
    {
      label: 'json-object',
      body: JSON.stringify({ choices: [{ message: { content: UPSTREAM_TEXT } }] }),
      contentType: 'application/json',
      expected: { choices: [{ message: { content: UPSTREAM_TEXT } }] }
    },
    { label: 'json-null', body: 'null', contentType: 'application/json', expected: null },
    { label: 'json-false', body: 'false', contentType: 'application/json', expected: false },
    { label: 'json-zero', body: '0', contentType: 'application/json', expected: 0 },
    { label: 'json-empty-string', body: '""', contentType: 'application/json', expected: '' },
    { label: 'plain-text', body: 'legacy plain text body', contentType: 'text/plain', expected: 'legacy plain text body' }
  ];

  for (const c of cases) {
    nextBody = c.body;
    nextContentType = c.contentType;
    const first = await callInvoke(r.baseUrl, ARGS);
    const res = await callInvoke(r.baseUrl, ARGS, {
      inputResponses: { consent: { action: 'accept', content: { approve: true } } },
      requestState: first.result.requestState
    });
    assert.ok(!res.result.isError, `Path 4 ${c.label}: ${JSON.stringify(res).slice(0, 400)}`);
    const sc = res.result.structuredContent;
    const metaReceipt = res.result._meta['io.402index/receipt'];
    assert.ok(typeof sc.service_id === 'string' && sc.service_id.length > 0, `Path 4 ${c.label} must include service_id`);
    assert.equal(Object.hasOwn(sc, 'data'), true, `Path 4 ${c.label} must include data`);
    assert.deepEqual(sc.data, c.expected, `Path 4 ${c.label} data mismatch`);
    assert.equal(Object.hasOwn(metaReceipt, 'data'), false, `Path 4 ${c.label} _meta must omit data`);
    const { data: _scData, ...scWithoutData } = sc;
    assert.deepEqual(metaReceipt, scWithoutData, `Path 4 ${c.label} _meta metadata parity`);
    assert.equal(res.result.content[0].text, c.body, `Path 4 ${c.label} content[0].text verbatim`);
  }
});
