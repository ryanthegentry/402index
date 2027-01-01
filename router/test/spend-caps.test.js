import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { openRouterDb } from '../dist/db.js';
import { loadConfig } from '../dist/config.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../dist/backup.js';
import { GuardError } from '../dist/guards.js';
import { fakeBilling, UPSTREAM_TEXT } from './helpers/invoke-harness.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fx402 = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'l402space-402.json'), 'utf8'));

delete process.env.STRIPE_SECRET_KEY;

const STATE_KEY = 'ef'.repeat(32);

function freshDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'spend-caps-db-'));
  const db = openRouterDb(dir);
  t.after(() => {
    if (db.open) db.close();
  });
  return { db, dir };
}

function makeV2Route(overrides = {}) {
  return {
    id: overrides.id ?? 'svc-sc-1',
    name: overrides.name ?? 'Test SpendCap LLM',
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

function makeV2Fetch({
  routes = [makeV2Route()],
  onQuote,
  onRedeem,
  redeemStatus = 200,
  redeemBodyError = false
} = {}) {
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
      if (redeemBodyError) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => {
            throw new Error('simulated body stream reset');
          }
        };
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

let rpcSeq = 9000;
async function callMcp(baseUrl, args, { token, inputResponses, requestState, clientName = 'spendcap-client' } = {}) {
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

function rawHttpRequest({ port, method = 'GET', path, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          let parsed = data;
          try {
            parsed = JSON.parse(data);
          } catch {
            // keep string
          }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed, rawText: data });
        });
      }
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function startSpendCapRouter(t, extraEnv = {}, overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'spend-caps-router-'));
  const { createRouterApp } = await import('../dist/index.js');
  const config = loadConfig({
    ROUTER_DATA_DIR: dataDir,
    ROUTER_STATE_KEY: STATE_KEY,
    ROUTER_AUTH_MODE: 'required',
    ROUTER_BIND_HOST: '127.0.0.1',
    ROUTER_ROUTE_ORDER: 'l402space',
    SETTLEMENT_ADAPTER: 'mock',
    ROUTER_MAX_SATS_PER_JOB: '100000',
    ROUTER_MAX_TOTAL_SATS: '10000000',
    ROUTER_PRINCIPAL_MAX_SATS_PER_JOB: '100000',
    ROUTER_PRINCIPAL_MAX_TOTAL_SATS: '10000000',
    ROUTER_STATE_TTL_SECONDS: '90',
    STRIPE_SECRET_KEY: '',
    ...extraEnv
  });
  const billing = overrides.billing ?? fakeBilling();
  const fetchImpl = overrides.fetchImpl ?? makeV2Fetch();
  const resolveDns = overrides.resolveDns ?? (async () => [{ address: '93.184.216.34', family: 4 }]);
  const created = createRouterApp(config, {
    fetchImpl,
    resolveDns,
    adapter: overrides.adapter ?? realFundsMockAdapter,
    btcUsd: overrides.btcUsd ?? (async () => 50000),
    nowMs: overrides.nowMs,
    redeemTimeoutMs: overrides.redeemTimeoutMs,
    spendCapStore: overrides.spendCapStore
  });
  const server = await new Promise((resolve) => {
    const s = created.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const close = async () => {
    await created.shutdown();
    await new Promise((resolve) => server.close(resolve));
  };
  t.after(close);
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    billing,
    billingLedger: created.billingLedger,
    routerDb: created.routerDb,
    spendCapStore: created.spendCapStore,
    config,
    close
  };
}

/**
 * In-memory Redis mock implementing the 9-method RedisClient contract plus
 * accurate simulation of SpendCapStore Lua scripts over shared Hashes, ZSETs, and Sets.
 */
function createInMemoryRedisClient(luaScripts, { failWith = null } = {}) {
  const strings = new Map();
  const hashes = new Map();
  const zsets = new Map();
  const sets = new Map();
  let closed = false;
  let injectedError = failWith;

  const checkErr = () => {
    if (closed) throw new Error('Redis client is closed');
    if (injectedError) throw injectedError;
  };
  const getHash = (k) => {
    let h = hashes.get(k);
    if (!h) {
      h = new Map();
      hashes.set(k, h);
    }
    return h;
  };
  const getZset = (k) => {
    let z = zsets.get(k);
    if (!z) {
      z = new Map();
      zsets.set(k, z);
    }
    return z;
  };
  const getSet = (k) => {
    let s = sets.get(k);
    if (!s) {
      s = new Set();
      sets.set(k, s);
    }
    return s;
  };

  const reapZsetLe = (zKey, hKey, maxScore) => {
    const z = zsets.get(zKey);
    if (!z) return;
    const h = hashes.get(hKey);
    for (const [member, score] of Array.from(z.entries())) {
      if (score <= maxScore) {
        z.delete(member);
        if (h) h.delete(member);
      }
    }
  };

  const sumZsetGt = (zKey, hKey, minExclusive, excludeMember = null) => {
    const z = zsets.get(zKey);
    const h = hashes.get(hKey);
    if (!z || !h) return { count: 0, sum: 0 };
    let count = 0;
    let sum = 0;
    for (const [member, score] of z.entries()) {
      if (score > minExclusive && member !== excludeMember) {
        count += 1;
        sum += Number(h.get(member) ?? 0);
      }
    }
    return { count, sum };
  };

  const checkKill = (ksKey, principal, vkId) => {
    const ks = hashes.get(ksKey);
    if (!ks) return null;
    if (ks.get('*') === '1') return '*';
    if (ks.get(`principal:${principal}`) === '1') return `principal:${principal}`;
    if (vkId && ks.get(`vk:${vkId}`) === '1') return `vk:${vkId}`;
    return null;
  };

  return {
    setError(err) {
      injectedError = err;
    },
    _hashes: hashes,
    async eval(script, keys, args) {
      checkErr();
      if (script === luaScripts.PREFLIGHT_LUA) {
        const [
          ksKey,
          pPendingKey,
          pPendingAmtKey,
          pCommittedKey,
          pCommittedAmtKey,
          pRefundsKey,
          pRefundAmtKey,
          vkPendingKey,
          vkPendingAmtKey,
          vkCommittedKey,
          vkCommittedAmtKey
        ] = keys;
        const [
          principal,
          vkId,
          amountMicrosStr,
          maxPerRunStr,
          principalLimitStr,
          vkLimitStr,
          refundCountLimitStr,
          refundUsdMicrosLimitStr,
          nowMsStr,
          windowMsStr
        ] = args;
        const killedScope = checkKill(ksKey, principal, vkId);
        if (killedScope) return ['ERR', 'KILL_SWITCH_ACTIVE', killedScope];
        const nowMs = Number(nowMsStr);
        const cutoff = nowMs - Number(windowMsStr);
        const amountMicros = Number(amountMicrosStr);
        const maxPerRun = Number(maxPerRunStr);
        const principalLimit = Number(principalLimitStr);
        const vkLimit = Number(vkLimitStr);
        const refundCountLimit = Number(refundCountLimitStr);
        const refundUsdLimit = Number(refundUsdMicrosLimitStr);

        const refunds = sumZsetGt(pRefundsKey, pRefundAmtKey, cutoff);
        if (refunds.count >= refundCountLimit || refunds.sum >= refundUsdLimit) {
          return ['ERR', 'REFUND_ABUSE_CAP_EXCEEDED', `${refunds.count}:${refunds.sum}`];
        }
        if (maxPerRun >= 0 && amountMicros > maxPerRun) {
          return ['ERR', 'RUN_CAP_EXCEEDED', `${amountMicros}:${maxPerRun}`];
        }
        const pPend = sumZsetGt(pPendingKey, pPendingAmtKey, nowMs);
        const pComm = sumZsetGt(pCommittedKey, pCommittedAmtKey, cutoff);
        if (pPend.sum + pComm.sum + amountMicros > principalLimit) {
          return ['ERR', 'DAILY_CAP_EXCEEDED', `principal:${pPend.sum + pComm.sum + amountMicros}:${principalLimit}`];
        }
        if (vkId && vkLimit >= 0) {
          const vPend = sumZsetGt(vkPendingKey, vkPendingAmtKey, nowMs);
          const vComm = sumZsetGt(vkCommittedKey, vkCommittedAmtKey, cutoff);
          if (vPend.sum + vComm.sum + amountMicros > vkLimit) {
            return ['ERR', 'DAILY_CAP_EXCEEDED', `vk:${vPend.sum + vComm.sum + amountMicros}:${vkLimit}`];
          }
        }
        return ['OK'];
      }

      if (script === luaScripts.RESERVE_LUA) {
        const [
          ksKey,
          resKey,
          principalsKey,
          pPendingKey,
          pPendingAmtKey,
          pCommittedKey,
          pCommittedAmtKey,
          pRefundsKey,
          pRefundAmtKey,
          vkPendingKey,
          vkPendingAmtKey,
          vkCommittedKey,
          vkCommittedAmtKey
        ] = keys;
        const [
          runId,
          principal,
          vkId,
          amountMicrosStr,
          maxPerRunStr,
          principalLimitStr,
          vkLimitStr,
          refundCountLimitStr,
          refundUsdMicrosLimitStr,
          nowMsStr,
          expiresAtMsStr,
          windowMsStr
        ] = args;

        const killedScope = checkKill(ksKey, principal, vkId);
        if (killedScope) return ['ERR', 'KILL_SWITCH_ACTIVE', killedScope];

        const nowMs = Number(nowMsStr);
        const expiresAtMs = Number(expiresAtMsStr);
        const cutoff = nowMs - Number(windowMsStr);
        const amountMicros = Number(amountMicrosStr);
        const maxPerRun = Number(maxPerRunStr);
        const principalLimit = Number(principalLimitStr);
        const vkLimit = Number(vkLimitStr);
        const refundCountLimit = Number(refundCountLimitStr);
        const refundUsdLimit = Number(refundUsdMicrosLimitStr);

        reapZsetLe(pRefundsKey, pRefundAmtKey, cutoff);
        const refunds = sumZsetGt(pRefundsKey, pRefundAmtKey, cutoff);
        if (refunds.count >= refundCountLimit || refunds.sum >= refundUsdLimit) {
          return ['ERR', 'REFUND_ABUSE_CAP_EXCEEDED', `${refunds.count}:${refunds.sum}`];
        }

        reapZsetLe(pPendingKey, pPendingAmtKey, nowMs);
        reapZsetLe(pCommittedKey, pCommittedAmtKey, cutoff);
        if (vkId) {
          reapZsetLe(vkPendingKey, vkPendingAmtKey, nowMs);
          reapZsetLe(vkCommittedKey, vkCommittedAmtKey, cutoff);
        }

        if (hashes.has(resKey) && hashes.get(resKey).size > 0) {
          return ['ERR', 'DUPLICATE_RUN_ID', 'reservation already exists'];
        }
        if (maxPerRun >= 0 && amountMicros > maxPerRun) {
          return ['ERR', 'RUN_CAP_EXCEEDED', `${amountMicros}:${maxPerRun}`];
        }

        const pPend = sumZsetGt(pPendingKey, pPendingAmtKey, nowMs);
        const pComm = sumZsetGt(pCommittedKey, pCommittedAmtKey, cutoff);
        if (pPend.sum + pComm.sum + amountMicros > principalLimit) {
          return ['ERR', 'DAILY_CAP_EXCEEDED', `principal:${pPend.sum + pComm.sum + amountMicros}:${principalLimit}`];
        }
        if (vkId && vkLimit >= 0) {
          const vPend = sumZsetGt(vkPendingKey, vkPendingAmtKey, nowMs);
          const vComm = sumZsetGt(vkCommittedKey, vkCommittedAmtKey, cutoff);
          if (vPend.sum + vComm.sum + amountMicros > vkLimit) {
            return ['ERR', 'DAILY_CAP_EXCEEDED', `vk:${vPend.sum + vComm.sum + amountMicros}:${vkLimit}`];
          }
        }

        const resH = getHash(resKey);
        resH.set('principal', principal);
        resH.set('vk_id', vkId);
        resH.set('reserved_micros', String(amountMicros));
        resH.set('status', 'pending');
        resH.set('created_at_ms', String(nowMs));
        resH.set('expires_at_ms', String(expiresAtMs));
        getSet(principalsKey).add(principal);
        getZset(pPendingKey).set(runId, expiresAtMs);
        getHash(pPendingAmtKey).set(runId, String(amountMicros));
        if (vkId) {
          getZset(vkPendingKey).set(runId, expiresAtMs);
          getHash(vkPendingAmtKey).set(runId, String(amountMicros));
        }
        return ['OK', String(expiresAtMs)];
      }

      if (script === luaScripts.EXTEND_LUA) {
        const [
          ksKey,
          resKey,
          pPendingKey,
          pPendingAmtKey,
          pCommittedKey,
          pCommittedAmtKey,
          pRefundsKey,
          pRefundAmtKey,
          vkPendingKey,
          vkPendingAmtKey,
          vkCommittedKey,
          vkCommittedAmtKey
        ] = keys;
        const [
          runId,
          principal,
          vkId,
          amountMicrosStr,
          maxPerRunStr,
          principalLimitStr,
          vkLimitStr,
          refundCountLimitStr,
          refundUsdMicrosLimitStr,
          nowMsStr,
          newExpiresAtMsStr,
          windowMsStr
        ] = args;

        const killedScope = checkKill(ksKey, principal, vkId);
        if (killedScope) return ['ERR', 'KILL_SWITCH_ACTIVE', killedScope];

        const nowMs = Number(nowMsStr);
        const newExpiresAtMs = Number(newExpiresAtMsStr);
        const cutoff = nowMs - Number(windowMsStr);
        const amountMicros = Number(amountMicrosStr);
        const maxPerRun = Number(maxPerRunStr);
        const principalLimit = Number(principalLimitStr);
        const vkLimit = Number(vkLimitStr);
        const refundCountLimit = Number(refundCountLimitStr);
        const refundUsdLimit = Number(refundUsdMicrosLimitStr);

        const resH = hashes.get(resKey);
        if (!resH || resH.get('status') !== 'pending') {
          return ['ERR', 'DAILY_CAP_EXCEEDED', 'reservation missing or not pending'];
        }
        if (resH.get('principal') !== principal || (resH.get('vk_id') ?? '') !== vkId) {
          return ['ERR', 'DAILY_CAP_EXCEEDED', 'reservation principal/vk mismatch'];
        }
        if (Number(resH.get('expires_at_ms')) <= nowMs) {
          resH.set('status', 'expired');
          zsets.get(pPendingKey)?.delete(runId);
          hashes.get(pPendingAmtKey)?.delete(runId);
          if (vkId) {
            zsets.get(vkPendingKey)?.delete(runId);
            hashes.get(vkPendingAmtKey)?.delete(runId);
          }
          return ['ERR', 'DAILY_CAP_EXCEEDED', 'reservation expired'];
        }

        reapZsetLe(pRefundsKey, pRefundAmtKey, cutoff);
        const refunds = sumZsetGt(pRefundsKey, pRefundAmtKey, cutoff);
        if (refunds.count >= refundCountLimit || refunds.sum >= refundUsdLimit) {
          return ['ERR', 'REFUND_ABUSE_CAP_EXCEEDED', `${refunds.count}:${refunds.sum}`];
        }

        reapZsetLe(pPendingKey, pPendingAmtKey, nowMs);
        reapZsetLe(pCommittedKey, pCommittedAmtKey, cutoff);
        if (vkId) {
          reapZsetLe(vkPendingKey, vkPendingAmtKey, nowMs);
          reapZsetLe(vkCommittedKey, vkCommittedAmtKey, cutoff);
        }

        if (maxPerRun >= 0 && amountMicros > maxPerRun) {
          return ['ERR', 'RUN_CAP_EXCEEDED', `${amountMicros}:${maxPerRun}`];
        }

        const pPend = sumZsetGt(pPendingKey, pPendingAmtKey, nowMs, runId);
        const pComm = sumZsetGt(pCommittedKey, pCommittedAmtKey, cutoff);
        if (pPend.sum + pComm.sum + amountMicros > principalLimit) {
          return ['ERR', 'DAILY_CAP_EXCEEDED', `principal:${pPend.sum + pComm.sum + amountMicros}:${principalLimit}`];
        }
        if (vkId && vkLimit >= 0) {
          const vPend = sumZsetGt(vkPendingKey, vkPendingAmtKey, nowMs, runId);
          const vComm = sumZsetGt(vkCommittedKey, vkCommittedAmtKey, cutoff);
          if (vPend.sum + vComm.sum + amountMicros > vkLimit) {
            return ['ERR', 'DAILY_CAP_EXCEEDED', `vk:${vPend.sum + vComm.sum + amountMicros}:${vkLimit}`];
          }
        }

        resH.set('expires_at_ms', String(newExpiresAtMs));
        resH.set('reserved_micros', String(amountMicros));
        getZset(pPendingKey).set(runId, newExpiresAtMs);
        getHash(pPendingAmtKey).set(runId, String(amountMicros));
        if (vkId) {
          getZset(vkPendingKey).set(runId, newExpiresAtMs);
          getHash(vkPendingAmtKey).set(runId, String(amountMicros));
        }
        return ['OK', String(newExpiresAtMs)];
      }

      if (script === luaScripts.COMMIT_LUA) {
        const [
          resKey,
          principalsKey,
          pPendingKey,
          pPendingAmtKey,
          pCommittedKey,
          pCommittedAmtKey,
          vkPendingKey,
          vkPendingAmtKey,
          vkCommittedKey,
          vkCommittedAmtKey
        ] = keys;
        const [runId, actualMicrosStr, nowMsStr] = args;
        const actualMicros = Number(actualMicrosStr);
        const nowMs = Number(nowMsStr);
        const resH = hashes.get(resKey);
        if (!resH || !resH.get('status')) {
          return ['ERR', 'NOT_FOUND', 'reservation not found'];
        }
        const status = resH.get('status');
        if (status === 'released') {
          return ['ERR', 'RELEASED', 'cannot commit released reservation'];
        }
        const reservedMicros = Number(resH.get('reserved_micros'));
        if (status === 'committed') {
          return ['OK', '1', resH.get('actual_micros')];
        }
        if (actualMicros > reservedMicros) {
          return ['ERR', 'ACTUAL_EXCEEDS_RESERVED', `${actualMicros}:${reservedMicros}`];
        }
        const principal = resH.get('principal');
        const vkId = resH.get('vk_id') ?? '';
        zsets.get(pPendingKey)?.delete(runId);
        hashes.get(pPendingAmtKey)?.delete(runId);
        getZset(pCommittedKey).set(runId, nowMs);
        getHash(pCommittedAmtKey).set(runId, String(actualMicros));
        getSet(principalsKey).add(principal);
        if (vkId) {
          zsets.get(vkPendingKey)?.delete(runId);
          hashes.get(vkPendingAmtKey)?.delete(runId);
          getZset(vkCommittedKey).set(runId, nowMs);
          getHash(vkCommittedAmtKey).set(runId, String(actualMicros));
        }
        resH.set('status', 'committed');
        resH.set('actual_micros', String(actualMicros));
        resH.set('committed_at_ms', String(nowMs));
        return ['OK', '0', String(actualMicros)];
      }

      if (script === luaScripts.RELEASE_LUA) {
        const [
          resKey,
          pPendingKey,
          pPendingAmtKey,
          pRefundsKey,
          pRefundAmtKey,
          vkPendingKey,
          vkPendingAmtKey,
          vkRefundsKey,
          vkRefundAmtKey
        ] = keys;
        const [runId, refundReason, refundedMicrosStr, nowMsStr] = args;
        const nowMs = Number(nowMsStr);
        const resH = hashes.get(resKey);
        if (!resH || !resH.get('status')) return ['OK', '0', '0'];
        const status = resH.get('status');
        if (status === 'committed' || status === 'released') return ['OK', '0', '0'];
        const vkId = resH.get('vk_id') ?? '';
        zsets.get(pPendingKey)?.delete(runId);
        hashes.get(pPendingAmtKey)?.delete(runId);
        if (vkId) {
          zsets.get(vkPendingKey)?.delete(runId);
          hashes.get(vkPendingAmtKey)?.delete(runId);
        }
        resH.set('status', 'released');
        resH.set('released_at_ms', String(nowMs));
        if (refundReason) resH.set('refund_reason', refundReason);
        let refundRecorded = '0';
        if (refundReason) {
          const pRefAmt = getHash(pRefundAmtKey);
          if (!pRefAmt.has(runId)) {
            getZset(pRefundsKey).set(runId, nowMs);
            pRefAmt.set(runId, refundedMicrosStr);
            if (vkId) {
              getZset(vkRefundsKey).set(runId, nowMs);
              getHash(vkRefundAmtKey).set(runId, refundedMicrosStr);
            }
            refundRecorded = '1';
          }
        }
        return ['OK', '1', refundRecorded];
      }

      if (script === luaScripts.REFUND_ABUSE_LUA) {
        const [pRefundsKey, pRefundAmtKey] = keys;
        const [nowMsStr, windowMsStr] = args;
        const cutoff = Number(nowMsStr) - Number(windowMsStr);
        const stats = sumZsetGt(pRefundsKey, pRefundAmtKey, cutoff);
        return [String(stats.count), String(stats.sum)];
      }

      if (script === luaScripts.SCOPE_STATS_LUA) {
        const [pendingKey, pendingAmtKey, committedKey, committedAmtKey, refundsKey, refundAmtKey] = keys;
        const [nowMsStr, windowMsStr] = args;
        const nowMs = Number(nowMsStr);
        const cutoff = nowMs - Number(windowMsStr);
        const pend = sumZsetGt(pendingKey, pendingAmtKey, nowMs);
        const comm = sumZsetGt(committedKey, committedAmtKey, cutoff);
        const ref = sumZsetGt(refundsKey, refundAmtKey, cutoff);
        return [String(comm.sum), String(pend.sum), String(ref.count), String(ref.sum)];
      }

      throw new Error('Unknown Lua script in mock RedisClient');
    },
    async get(key) {
      checkErr();
      return strings.has(key) ? strings.get(key) : null;
    },
    async set(key, value) {
      checkErr();
      strings.set(key, value);
      return 'OK';
    },
    async del(...keys) {
      checkErr();
      let deleted = 0;
      for (const k of keys) {
        if (strings.delete(k) || hashes.delete(k) || zsets.delete(k) || sets.delete(k)) deleted += 1;
      }
      return deleted;
    },
    async hgetall(key) {
      checkErr();
      const h = hashes.get(key);
      if (!h) return {};
      const out = {};
      for (const [k, v] of h.entries()) out[k] = v;
      return out;
    },
    async hset(key, field, value) {
      checkErr();
      const h = getHash(key);
      const isNew = !h.has(field);
      h.set(field, value);
      return isNew ? 1 : 0;
    },
    async hdel(key, ...fields) {
      checkErr();
      const h = hashes.get(key);
      if (!h) return 0;
      let removed = 0;
      for (const f of fields) {
        if (h.delete(f)) removed += 1;
      }
      return removed;
    },
    async smembers(key) {
      checkErr();
      const s = sets.get(key);
      return s ? Array.from(s) : [];
    },
    async close() {
      closed = true;
    }
  };
}

// =========================================================================
// 1. Real SQLite Schema & Index Verification
// =========================================================================

describe('1. SQLite Schema & Indexes', () => {
  test('openRouterDb creates spend_reservations, refund_events, kill_switches with all composite indexes, DELETE mode, and 0 triggers', (t) => {
    const { db, dir } = freshDb(t);

    assert.equal(db.pragma('journal_mode', { simple: true }), 'delete');
    assert.equal(db.pragma('busy_timeout', { simple: true }), 5000);
    const triggers = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'trigger'").get().c;
    assert.equal(triggers, 0);

    const resCols = new Set(db.prepare('PRAGMA table_info(spend_reservations)').all().map((c) => c.name));
    for (const col of [
      'run_id',
      'principal',
      'vk_id',
      'reserved_micros',
      'actual_micros',
      'status',
      'created_at_ms',
      'expires_at_ms',
      'committed_at_ms',
      'released_at_ms',
      'refund_reason'
    ]) {
      assert.ok(resCols.has(col), `spend_reservations missing column ${col}`);
    }

    const refCols = new Set(db.prepare('PRAGMA table_info(refund_events)').all().map((c) => c.name));
    for (const col of ['id', 'run_id', 'principal', 'vk_id', 'refunded_micros', 'reason', 'recorded_at_ms']) {
      assert.ok(refCols.has(col), `refund_events missing column ${col}`);
    }

    const ksCols = new Set(db.prepare('PRAGMA table_info(kill_switches)').all().map((c) => c.name));
    for (const col of ['scope', 'active', 'reason', 'actor', 'updated_at_ms']) {
      assert.ok(ksCols.has(col), `kill_switches missing column ${col}`);
    }

    const indexDefs = db
      .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
      .all();
    const indexColsFor = (table) =>
      indexDefs
        .filter((i) => i.tbl_name === table)
        .map((i) =>
          db
            .prepare(`PRAGMA index_info(${JSON.stringify(i.name)})`)
            .all()
            .map((c) => c.name)
            .join(',')
        );

    const resIndexes = new Set(indexColsFor('spend_reservations'));
    for (const expected of [
      'principal,status,expires_at_ms',
      'principal,status,committed_at_ms',
      'vk_id,status,expires_at_ms',
      'vk_id,status,committed_at_ms',
      'status,expires_at_ms'
    ]) {
      assert.ok(resIndexes.has(expected), `spend_reservations missing composite index (${expected})`);
    }

    const refIndexes = new Set(indexColsFor('refund_events'));
    for (const expected of ['principal,recorded_at_ms', 'vk_id,recorded_at_ms']) {
      assert.ok(refIndexes.has(expected), `refund_events missing composite index (${expected})`);
    }

    // CHECK constraints
    assert.throws(() =>
      db
        .prepare(
          `INSERT INTO spend_reservations (run_id, principal, reserved_micros, status, created_at_ms, expires_at_ms)
           VALUES ('r0', 'alice', 0, 'pending', 1000, 2000)`
        )
        .run()
    );
    assert.throws(() =>
      db
        .prepare(
          `INSERT INTO spend_reservations (run_id, principal, reserved_micros, actual_micros, status, created_at_ms, expires_at_ms)
           VALUES ('r1', 'alice', 100, -1, 'committed', 1000, 2000)`
        )
        .run()
    );
    assert.throws(() =>
      db
        .prepare(
          `INSERT INTO spend_reservations (run_id, principal, reserved_micros, status, created_at_ms, expires_at_ms)
           VALUES ('r2', 'alice', 100, 'invalid', 1000, 2000)`
        )
        .run()
    );
    assert.throws(() =>
      db
        .prepare(
          `INSERT INTO refund_events (run_id, principal, refunded_micros, reason, recorded_at_ms)
           VALUES ('ref0', 'alice', -5, 'err', 1000)`
        )
        .run()
    );
    assert.throws(() =>
      db
        .prepare(
          `INSERT INTO kill_switches (scope, active, updated_at_ms) VALUES ('*', 2, 1000)`
        )
        .run()
    );

    // UNIQUE(run_id) on refund_events
    db.prepare(
      `INSERT INTO refund_events (run_id, principal, refunded_micros, reason, recorded_at_ms)
       VALUES ('ref-uniq', 'alice', 500000, 'upstream_500', 1000)`
    ).run();
    assert.throws(() =>
      db
        .prepare(
          `INSERT INTO refund_events (run_id, principal, refunded_micros, reason, recorded_at_ms)
           VALUES ('ref-uniq', 'alice', 500000, 'dup', 1001)`
        )
        .run()
    );

    // Idempotent reopen preserves rows
    db.prepare(`INSERT INTO kill_switches (scope, active, reason, actor, updated_at_ms) VALUES ('*', 1, 'test', 'op', 1234)`).run();
    db.close();
    const reopened = openRouterDb(dir);
    t.after(() => {
      if (reopened.open) reopened.close();
    });
    const ksRow = reopened.prepare("SELECT * FROM kill_switches WHERE scope = '*'").get();
    assert.equal(ksRow.active, 1);
    assert.equal(ksRow.reason, 'test');
  });
});

// =========================================================================
// 2. Shared SpendCapStore Contract Suite (SQLite + Redis mock + optional live Redis)
// =========================================================================

async function runSpendCapContractSuite(name, factory) {
  describe(`2. SpendCapStore contract (${name})`, () => {
    const T0 = 1_750_000_000_000;

    test('micro-USD precision (0.1 + 0.2) and fail-closed on NaN, Infinity, <= 0, < 0', async (t) => {
      const { store, usdToMicros, microsToUsd, validateKillSwitchScope } = await factory(t);

      assert.equal(usdToMicros(0.1) + usdToMicros(0.2), usdToMicros(0.3));
      assert.equal(microsToUsd(300_000), 0.3);
      assert.equal(usdToMicros(0, { allowZero: true }), 0);
      assert.throws(() => usdToMicros(0));
      assert.throws(() => usdToMicros(-0.01));
      assert.throws(() => usdToMicros(NaN));
      assert.throws(() => usdToMicros(Infinity));
      assert.throws(() => usdToMicros('1.00'));

      assert.equal(validateKillSwitchScope('*'), '*');
      assert.equal(validateKillSwitchScope('principal:alice'), 'principal:alice');
      assert.equal(validateKillSwitchScope('vk:vk_abc123'), 'vk:vk_abc123');
      for (const bad of ['', ' ', 'all', 'principal:', 'principal: alice', 'vk:', 'vk:402r_abc', 'vk:bad/id', 'other:x']) {
        assert.throws(() => validateKillSwitchScope(bad), `scope "${bad}" must be rejected`);
      }

      // 0.1 + 0.2 == 0.3 fits exactly under 0.3 daily cap; another 0.000001 fails
      await store.reserve({ principal: 'fp', vkId: 'vk_fp', runId: 'fp1', amountUsd: 0.1, maxDailyUsd: 0.3, nowMs: T0 });
      await store.commit({ runId: 'fp1', actualUsd: 0.1, nowMs: T0 + 1 });
      await store.reserve({ principal: 'fp', vkId: 'vk_fp', runId: 'fp2', amountUsd: 0.2, maxDailyUsd: 0.3, nowMs: T0 + 2 });
      await store.commit({ runId: 'fp2', actualUsd: 0.2, nowMs: T0 + 3 });
      await assert.rejects(
        () => store.reserve({ principal: 'fp', vkId: 'vk_fp', runId: 'fp3', amountUsd: 0.000001, maxDailyUsd: 0.3, nowMs: T0 + 4 }),
        (err) => err instanceof GuardError && err.code === 'DAILY_CAP_EXCEEDED'
      );

      // Fail-closed on bad numeric inputs
      for (const badAmt of [NaN, Infinity, -Infinity, 0, -1]) {
        await assert.rejects(() => store.reserve({ principal: 'bad', vkId: null, runId: `bad-${badAmt}`, amountUsd: badAmt, nowMs: T0 }));
      }
      await assert.rejects(() => store.reserve({ principal: 'bad', vkId: null, runId: 'bad-cap', amountUsd: 1, maxPerRunUsd: 0, nowMs: T0 }));
      await assert.rejects(() => store.reserve({ principal: 'bad', vkId: null, runId: 'bad-dcap', amountUsd: 1, maxDailyUsd: NaN, nowMs: T0 }));
      await store.reserve({ principal: 'bad2', vkId: null, runId: 'neg-commit', amountUsd: 1, nowMs: T0 });
      await assert.rejects(() => store.commit({ runId: 'neg-commit', actualUsd: -0.01, nowMs: T0 + 1 }));
      await assert.rejects(() => store.release({ runId: 'neg-commit', refundReason: 'err', refundedUsd: -0.01, nowMs: T0 + 1 }));
    });

    test('atomic concurrent reserve() prevents over-commit and rejects duplicate runId', async (t) => {
      const { store } = await factory(t);
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, (_, i) =>
          store.reserve({
            principal: 'conc',
            vkId: 'vk_conc',
            runId: `conc-${i}`,
            amountUsd: 1.0,
            maxDailyUsd: 3.0,
            nowMs: T0
          })
        )
      );
      const ok = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.equal(ok.length, 3);
      assert.equal(rejected.length, 7);
      for (const r of rejected) {
        assert.ok(r.reason instanceof GuardError && r.reason.code === 'DAILY_CAP_EXCEEDED');
      }

      // Duplicate runId rejected even when cap has plenty of room
      await store.reserve({ principal: 'dup', vkId: null, runId: 'dup-1', amountUsd: 1, nowMs: T0 });
      await assert.rejects(() => store.reserve({ principal: 'dup', vkId: null, runId: 'dup-1', amountUsd: 1, nowMs: T0 + 1 }));
    });

    test('$2,000/day hard principal ceiling overrides $5,000 caveat across multiple vk_ids; per-vk and vkId:null isolation', async (t) => {
      const { store } = await factory(t);

      // Principal 'whale' has two vk_ids each requesting $5,000 daily cap
      await store.reserve({ principal: 'whale', vkId: 'vk_w1', runId: 'w1', amountUsd: 1200, maxDailyUsd: 5000, nowMs: T0 });
      await store.commit({ runId: 'w1', actualUsd: 1200, nowMs: T0 + 1 });

      await store.reserve({ principal: 'whale', vkId: 'vk_w2', runId: 'w2', amountUsd: 800, maxDailyUsd: 5000, nowMs: T0 + 2 });
      await store.commit({ runId: 'w2', actualUsd: 800, nowMs: T0 + 3 });

      // Total for principal 'whale' is now $2,000. Even a third vk_id with maxDailyUsd=5000 must fail!
      await assert.rejects(
        () => store.reserve({ principal: 'whale', vkId: 'vk_w3', runId: 'w3', amountUsd: 0.01, maxDailyUsd: 5000, nowMs: T0 + 4 }),
        (err) => err instanceof GuardError && err.code === 'DAILY_CAP_EXCEEDED'
      );

      // Per-vk isolation under same principal 'iso'
      await store.reserve({ principal: 'iso', vkId: 'vk_a', runId: 'iso1', amountUsd: 5, maxDailyUsd: 5, nowMs: T0 });
      await store.commit({ runId: 'iso1', actualUsd: 5, nowMs: T0 + 1 });
      await assert.rejects(
        () => store.reserve({ principal: 'iso', vkId: 'vk_a', runId: 'iso2', amountUsd: 1, maxDailyUsd: 5, nowMs: T0 + 2 }),
        (err) => err instanceof GuardError && err.code === 'DAILY_CAP_EXCEEDED'
      );
      // vk_b under same principal 'iso' still succeeds
      await store.reserve({ principal: 'iso', vkId: 'vk_b', runId: 'iso3', amountUsd: 5, maxDailyUsd: 5, nowMs: T0 + 3 });
      await store.commit({ runId: 'iso3', actualUsd: 5, nowMs: T0 + 4 });

      // vkId: null isolation: two legacy principals do NOT share a null bucket
      await store.reserve({ principal: 'legacy-a', vkId: null, runId: 'leg-a1', amountUsd: 2000, nowMs: T0 });
      await store.commit({ runId: 'leg-a1', actualUsd: 2000, nowMs: T0 + 1 });
      await assert.rejects(
        () => store.reserve({ principal: 'legacy-a', vkId: null, runId: 'leg-a2', amountUsd: 1, nowMs: T0 + 2 }),
        (err) => err instanceof GuardError && err.code === 'DAILY_CAP_EXCEEDED'
      );
      // legacy-b (also vkId: null) still has full $2,000 budget
      await store.reserve({ principal: 'legacy-b', vkId: null, runId: 'leg-b1', amountUsd: 2000, nowMs: T0 + 3 });
      await store.commit({ runId: 'leg-b1', actualUsd: 2000, nowMs: T0 + 4 });
    });

    test('extendReservation() does not double-count itself and fails closed on expiry, mismatch, or narrowed caps', async (t) => {
      const { store } = await factory(t);

      // Reserve $1.00 against $1.00 daily cap with 60s TTL
      await store.reserve({
        principal: 'ext',
        vkId: 'vk_ext',
        runId: 'ext-1',
        amountUsd: 1.0,
        maxPerRunUsd: 1.0,
        maxDailyUsd: 1.0,
        nowMs: T0,
        ttlMs: 60_000
      });

      // Extending at T0 + 30s succeeds without double-counting ext-1!
      const extended = await store.extendReservation({
        runId: 'ext-1',
        principal: 'ext',
        vkId: 'vk_ext',
        amountUsd: 1.0,
        maxPerRunUsd: 1.0,
        maxDailyUsd: 1.0,
        nowMs: T0 + 30_000,
        ttlMs: 120_000
      });
      assert.equal(extended.expiresAtMs, T0 + 150_000);

      // Narrowed maxPerRunUsd fails closed with RUN_CAP_EXCEEDED
      await assert.rejects(
        () =>
          store.extendReservation({
            runId: 'ext-1',
            principal: 'ext',
            vkId: 'vk_ext',
            amountUsd: 1.0,
            maxPerRunUsd: 0.5,
            maxDailyUsd: 1.0,
            nowMs: T0 + 40_000,
            ttlMs: 120_000
          }),
        (err) => err instanceof GuardError && err.code === 'RUN_CAP_EXCEEDED'
      );

      // Principal / vk mismatch fails closed
      await assert.rejects(
        () =>
          store.extendReservation({
            runId: 'ext-1',
            principal: 'other',
            vkId: 'vk_ext',
            amountUsd: 1.0,
            nowMs: T0 + 40_000,
            ttlMs: 60_000
          }),
        (err) => err instanceof GuardError && err.code === 'DAILY_CAP_EXCEEDED'
      );

      // After expiry (T0 + 150_000), extendReservation fails closed
      await assert.rejects(
        () =>
          store.extendReservation({
            runId: 'ext-1',
            principal: 'ext',
            vkId: 'vk_ext',
            amountUsd: 1.0,
            nowMs: T0 + 150_000,
            ttlMs: 60_000
          }),
        (err) => err instanceof GuardError && err.code === 'DAILY_CAP_EXCEEDED'
      );
    });

    test('commit() and release() transitions, idempotency, stale reaping, and rolling-24h refund abuse', async (t) => {
      const { store } = await factory(t, { maxDailyRefundCount: 10, maxDailyRefundUsd: 25 });

      // Stale reservation reaped after TTL frees capacity
      await store.reserve({ principal: 'reap', vkId: 'vk_r', runId: 'stale-1', amountUsd: 5, maxDailyUsd: 5, nowMs: T0, ttlMs: 10_000 });
      await assert.rejects(
        () => store.reserve({ principal: 'reap', vkId: 'vk_r', runId: 'stale-2', amountUsd: 5, maxDailyUsd: 5, nowMs: T0 + 5_000, ttlMs: 10_000 }),
        (err) => err instanceof GuardError && err.code === 'DAILY_CAP_EXCEEDED'
      );
      // At T0 + 10_000, stale-1 expires and stale-2 succeeds
      await store.reserve({ principal: 'reap', vkId: 'vk_r', runId: 'stale-2', amountUsd: 5, maxDailyUsd: 5, nowMs: T0 + 10_000, ttlMs: 10_000 });

      // Commit on expired reservation still allowed (if capture succeeded right after expiry)
      await store.commit({ runId: 'stale-1', actualUsd: 4.5, nowMs: T0 + 10_001 });
      // Idempotent second commit on same runId
      const c2 = await store.commit({ runId: 'stale-1', actualUsd: 4.5, nowMs: T0 + 10_002 });
      assert.equal(c2.alreadyCommitted, true);
      // Release on committed is no-op
      const relCommitted = await store.release({ runId: 'stale-1', refundReason: 'late', refundedUsd: 4.5, nowMs: T0 + 10_003 });
      assert.equal(relCommitted.released, false);
      assert.equal(relCommitted.refundRecorded, false);

      // Actual > reserved rejected
      await assert.rejects(() => store.commit({ runId: 'stale-2', actualUsd: 5.01, nowMs: T0 + 10_004 }));
      // Missing runId rejected on commit
      await assert.rejects(() => store.commit({ runId: 'does-not-exist', actualUsd: 1, nowMs: T0 + 10_004 }));

      // Release once -> idempotent second release -> commit rejected on released
      const rel1 = await store.release({ runId: 'stale-2', refundReason: 'upstream_500', refundedUsd: 5, nowMs: T0 + 10_005 });
      assert.equal(rel1.released, true);
      assert.equal(rel1.refundRecorded, true);
      const rel2 = await store.release({ runId: 'stale-2', refundReason: 'upstream_500', refundedUsd: 5, nowMs: T0 + 10_006 });
      assert.equal(rel2.released, false);
      assert.equal(rel2.refundRecorded, false);
      await assert.rejects(() => store.commit({ runId: 'stale-2', actualUsd: 5, nowMs: T0 + 10_007 }));

      // Rolling-24h refund abuse: count >= 10 blocks, unblocks after 24h
      for (let i = 0; i < 10; i += 1) {
        await store.reserve({ principal: 'abuser-count', vkId: null, runId: `ac-${i}`, amountUsd: 0.5, nowMs: T0 + i * 10 });
        await store.release({ runId: `ac-${i}`, refundReason: 'upstream_500', refundedUsd: 0.5, nowMs: T0 + i * 10 + 1 });
      }
      const statusBlocked = await store.checkRefundAbuse({ principal: 'abuser-count', vkId: null, nowMs: T0 + 1000 });
      assert.equal(statusBlocked.blocked, true);
      assert.equal(statusBlocked.count24h, 10);
      await assert.rejects(
        () => store.reserve({ principal: 'abuser-count', vkId: null, runId: 'ac-11', amountUsd: 0.5, nowMs: T0 + 1000 }),
        (err) => err instanceof GuardError && err.code === 'REFUND_ABUSE_CAP_EXCEEDED'
      );
      // 24h after the last refund -> unblocked!
      const statusUnblocked = await store.checkRefundAbuse({ principal: 'abuser-count', vkId: null, nowMs: T0 + 86_400_000 + 500 });
      assert.equal(statusUnblocked.blocked, false);
      await store.reserve({ principal: 'abuser-count', vkId: null, runId: 'ac-after', amountUsd: 0.5, nowMs: T0 + 86_400_000 + 500 });

      // Rolling-24h refund abuse: USD >= 25 blocks
      await store.reserve({ principal: 'abuser-usd', vkId: 'vk_au', runId: 'au-1', amountUsd: 25, nowMs: T0 });
      await store.release({ runId: 'au-1', refundReason: 'upstream_500', refundedUsd: 25, nowMs: T0 + 1 });
      const usdBlocked = await store.checkRefundAbuse({ principal: 'abuser-usd', vkId: 'vk_au', nowMs: T0 + 2 });
      assert.equal(usdBlocked.blocked, true);
      assert.equal(usdBlocked.usd24h, 25);
      await assert.rejects(
        () => store.reserve({ principal: 'abuser-usd', vkId: 'vk_au', runId: 'au-2', amountUsd: 0.5, nowMs: T0 + 3 }),
        (err) => err instanceof GuardError && err.code === 'REFUND_ABUSE_CAP_EXCEEDED'
      );
    });

    test('instant kill switches (*, principal:<p>, vk:<id>) and getSpendSummary()', async (t) => {
      const { store } = await factory(t);

      // vk kill switch
      await store.setKillSwitch({ scope: 'vk:vk_bad', active: true, reason: 'compromised key', actor: 'ops', nowMs: T0 });
      const k1 = await store.isKilled({ principal: 'alice', vkId: 'vk_bad' });
      assert.deepEqual(k1, { killed: true, scope: 'vk:vk_bad', reason: 'compromised key' });
      assert.equal((await store.isKilled({ principal: 'alice', vkId: 'vk_good' })).killed, false);
      await assert.rejects(
        () => store.reserve({ principal: 'alice', vkId: 'vk_bad', runId: 'ks-1', amountUsd: 1, nowMs: T0 }),
        (err) => err instanceof GuardError && err.code === 'KILL_SWITCH_ACTIVE'
      );

      // principal kill switch
      await store.setKillSwitch({ scope: 'principal:bob', active: true, reason: 'fraud', actor: 'ops', nowMs: T0 + 1 });
      assert.equal((await store.isKilled({ principal: 'bob', vkId: 'vk_good' })).scope, 'principal:bob');
      assert.equal((await store.isKilled({ principal: 'alice', vkId: 'vk_good' })).killed, false);

      // global kill switch
      await store.setKillSwitch({ scope: '*', active: true, reason: 'incident', actor: 'ops', nowMs: T0 + 2 });
      assert.equal((await store.isKilled({ principal: 'alice', vkId: 'vk_good' })).scope, '*');
      await assert.rejects(
        () => store.preflight({ principal: 'alice', vkId: 'vk_good', amountUsd: 1, nowMs: T0 + 3 }),
        (err) => err instanceof GuardError && err.code === 'KILL_SWITCH_ACTIVE'
      );

      // listKillSwitches active vs includeInactive
      await store.setKillSwitch({ scope: '*', active: false, reason: 'resolved', actor: 'ops', nowMs: T0 + 4 });
      const activeOnly = await store.listKillSwitches({ includeInactive: false });
      assert.equal(activeOnly.some((k) => k.scope === '*'), false);
      assert.equal(activeOnly.some((k) => k.scope === 'principal:bob'), true);
      const withInactive = await store.listKillSwitches({ includeInactive: true });
      assert.equal(withInactive.some((k) => k.scope === '*' && k.active === false), true);

      // Spend summary
      await store.reserve({ principal: 'alice', vkId: 'vk_good', runId: 'sum-1', amountUsd: 12.5, nowMs: T0 + 10 });
      await store.commit({ runId: 'sum-1', actualUsd: 12.5, nowMs: T0 + 11 });
      await store.reserve({ principal: 'alice', vkId: 'vk_good', runId: 'sum-2', amountUsd: 3.25, nowMs: T0 + 12 });

      const pSummary = await store.getSpendSummary({ principal: 'alice', nowMs: T0 + 15 });
      assert.equal(pSummary.principal_summary.committed_24h_usd, 12.5);
      assert.equal(pSummary.principal_summary.pending_usd, 3.25);
      assert.equal(pSummary.principal_summary.remaining_hard_daily_usd, 2000 - 15.75);

      const vkSummary = await store.getSpendSummary({ vkId: 'vk_good', nowMs: T0 + 15 });
      assert.equal(vkSummary.vk_summary.committed_24h_usd, 12.5);
      assert.equal(vkSummary.vk_summary.pending_usd, 3.25);

      const overview = await store.getSpendSummary({ nowMs: T0 + 15, limit: 10 });
      assert.equal(overview.totals.committed_24h_usd, 12.5);
      assert.equal(overview.totals.pending_usd, 3.25);
      assert.ok(overview.principals.some((p) => p.principal === 'alice'));
    });
  });
}

await runSpendCapContractSuite('SqliteSpendCapStore', async (t, opts = {}) => {
  const { db } = freshDb(t);
  const mod = await import('../dist/spend-caps.js');
  const store = new mod.SqliteSpendCapStore(db, opts);
  t.after(() => store.close());
  return { store, ...mod };
});

await runSpendCapContractSuite('RedisSpendCapStore (mock client)', async (t, opts = {}) => {
  const mod = await import('../dist/spend-caps.js');
  const client = createInMemoryRedisClient(mod.LUA_SCRIPTS);
  const store = new mod.RedisSpendCapStore(client, opts);
  t.after(() => store.close());
  return { store, client, ...mod };
});

test('SqliteSpendCapStore persists kill switches across restart & RedisSpendCapStore fails closed with zero in-process kill cache', async (t) => {
  const { db, dir } = freshDb(t);
  const mod = await import('../dist/spend-caps.js');

  // SQLite restart persistence
  const s1 = new mod.SqliteSpendCapStore(db);
  await s1.setKillSwitch({ scope: 'principal:persist', active: true, reason: 'db-persisted', actor: 'ops', nowMs: 1000 });
  await s1.close();
  db.close();

  const db2 = openRouterDb(dir);
  t.after(() => {
    if (db2.open) db2.close();
  });
  const s2 = new mod.SqliteSpendCapStore(db2);
  t.after(() => s2.close());
  const k = await s2.isKilled({ principal: 'persist', vkId: null });
  assert.deepEqual(k, { killed: true, scope: 'principal:persist', reason: 'db-persisted' });

  // Redis zero in-process cache + fail closed on client error
  const client = createInMemoryRedisClient(mod.LUA_SCRIPTS);
  const rStore = new mod.RedisSpendCapStore(client);
  t.after(() => rStore.close());
  assert.equal((await rStore.isKilled({ principal: 'ext', vkId: null })).killed, false);
  // External write directly into Redis without going through rStore.setKillSwitch
  await client.hset('spendcap:{402r}:ks', 'principal:ext', '1');
  assert.equal((await rStore.isKilled({ principal: 'ext', vkId: null })).killed, true);

  // Inject Redis connection error -> fail closed
  client.setError(new Error('ECONNRESET'));
  await assert.rejects(() => rStore.isKilled({ principal: 'ext', vkId: null }));
  await assert.rejects(() => rStore.reserve({ principal: 'ext', vkId: null, runId: 'err-1', amountUsd: 1, nowMs: 1000 }));
});

test('Live Redis SpendCapStore contract (optional)', { skip: !process.env.TEST_REDIS_URL }, async (t) => {
  const { createRedisClient } = await import('../dist/redis-client.js');
  const { RedisSpendCapStore } = await import('../dist/spend-caps.js');
  const client = createRedisClient(process.env.TEST_REDIS_URL);
  const store = new RedisSpendCapStore(client);
  t.after(() => store.close());
  const nowMs = Date.now();
  const runId = `live-${nowMs}`;
  await store.reserve({ principal: `live-p-${nowMs}`, vkId: null, runId, amountUsd: 1, nowMs });
  await store.commit({ runId, actualUsd: 1, nowMs: nowMs + 1 });
});

// =========================================================================
// 3. Static Lua Verification & Localhost TCP RESP2 Client Tests
// =========================================================================

describe('3. Lua Static Checks & Localhost TCP RESP2 Client', () => {
  test('all RedisSpendCapStore Lua scripts are Lua 5.1 safe, no TIME, no cjson, balanced blocks, Cluster hash-tagged', async () => {
    const { LUA_SCRIPTS, REDIS_KEY_PREFIX } = await import('../dist/spend-caps.js');
    assert.equal(REDIS_KEY_PREFIX, 'spendcap:{402r}');

    const names = Object.keys(LUA_SCRIPTS);
    assert.ok(names.length >= 4, 'expected at least 4 Lua scripts');

    for (const name of names) {
      const src = LUA_SCRIPTS[name];
      assert.equal(typeof src, 'string');
      assert.ok(src.trim().length > 0, `${name} should be non-empty`);
      assert.equal(/\bcjson\b/i.test(src), false, `${name} must not use cjson`);
      assert.equal(/redis\.call\s*\(\s*['"]TIME['"]/i.test(src), false, `${name} must not call redis.call('TIME')`);
      assert.equal(/\bgoto\b/.test(src), false, `${name} must not use Lua 5.2+ goto`);

      // Every KEYS[n] and ARGV[n] index must be a positive integer
      for (const m of src.matchAll(/\b(?:KEYS|ARGV)\[(\d+)\]/g)) {
        const idx = Number(m[1]);
        assert.ok(idx >= 1 && idx <= 20, `${name} has suspicious index ${m[0]}`);
      }

      // Rough block balance: count (if ... then | for ... do | while ... do | function) vs end
      const stripped = src.replace(/--[^\n]*/g, '').replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
      const opens = (stripped.match(/\b(?:if|for|while|function)\b/g) ?? []).length;
      const ends = (stripped.match(/\bend\b/g) ?? []).length;
      assert.equal(opens, ends, `${name} has unbalanced Lua blocks (opens=${opens}, ends=${ends})`);
    }

    // Track 2C: Bounded reaping (LIMIT 0 256) and chunked HMGET (<= 256 unpack) + read-only read scripts
    for (const writeReap of ['RESERVE_LUA', 'EXTEND_LUA']) {
      const src = LUA_SCRIPTS[writeReap];
      assert.match(src, /ZRANGEBYSCORE['"],\s*zKey,\s*'-inf',\s*tostring\(maxScore\),\s*'LIMIT',\s*0,\s*256/, `${writeReap} reapLe must bound ZRANGEBYSCORE with LIMIT 0 256`);
      assert.match(src, /redis\.call\('ZREM',\s*zKey,\s*unpack\(expired\)\)/, `${writeReap} reapLe must batch ZREM`);
      assert.match(src, /redis\.call\('HDEL',\s*hKey,\s*unpack\(expired\)\)/, `${writeReap} reapLe must batch HDEL`);
    }
    for (const sumScript of ['PREFLIGHT_LUA', 'RESERVE_LUA', 'EXTEND_LUA', 'REFUND_ABUSE_LUA', 'SCOPE_STATS_LUA']) {
      const src = LUA_SCRIPTS[sumScript];
      assert.match(src, /redis\.call\('HMGET',\s*hKey,\s*unpack\(ids,\s*i,\s*j\)\)/, `${sumScript} must batch HMGET with bounded chunk unpack`);
      assert.match(src, /j\s*=\s*i\s*\+\s*255/, `${sumScript} chunk size must be bounded to <= 256`);
    }
    for (const readScript of ['PREFLIGHT_LUA', 'REFUND_ABUSE_LUA', 'SCOPE_STATS_LUA']) {
      const src = LUA_SCRIPTS[readScript];
      assert.equal(
        /redis\.call\s*\(\s*['"](?:HSET|HDEL|ZADD|ZREM|SADD|SET|DEL|PEXPIRE|EXPIRE)['"]/i.test(src),
        false,
        `${readScript} must remain strictly read-only`
      );
    }
  });

  test('RedisSpendCapStore enforces exact $2,000 FinCEN cap and expiry rollover across > 300 entries', async (t) => {
    const mod = await import('../dist/spend-caps.js');
    const client = createInMemoryRedisClient(mod.LUA_SCRIPTS);
    const store = new mod.RedisSpendCapStore(client);
    t.after(() => store.close());

    const T0 = 1_760_000_000_000;
    // Commit 320 entries of $6.25 each = $2,000.00 exact (320 * 6.25 = 2000)
    for (let i = 0; i < 320; i += 1) {
      const runId = `bulk-${i}`;
      await store.reserve({ principal: 'bulk-p', vkId: 'vk_bulk', runId, amountUsd: 6.25, nowMs: T0 + i });
      await store.commit({ runId, actualUsd: 6.25, nowMs: T0 + i + 1 });
    }

    // $0.01 more must be rejected by exact $2,000 FinCEN cap
    await assert.rejects(
      () => store.reserve({ principal: 'bulk-p', vkId: 'vk_bulk', runId: 'bulk-over', amountUsd: 0.01, nowMs: T0 + 1000 }),
      (err) => err instanceof GuardError && err.code === 'DAILY_CAP_EXCEEDED'
    );

    const summaryBefore = await store.getSpendSummary({ principal: 'bulk-p', nowMs: T0 + 1000 });
    assert.equal(summaryBefore.principal_summary.committed_24h_usd, 2000);
    assert.equal(summaryBefore.principal_summary.remaining_hard_daily_usd, 0);

    // After 24h window rolls past all 320 entries, full $2,000 capacity is available again
    const after24h = T0 + 86_400_000 + 5000;
    await store.reserve({ principal: 'bulk-p', vkId: 'vk_bulk', runId: 'bulk-after', amountUsd: 6.25, nowMs: after24h });
    await store.commit({ runId: 'bulk-after', actualUsd: 6.25, nowMs: after24h + 1 });
    const summaryAfter = await store.getSpendSummary({ principal: 'bulk-p', nowMs: after24h + 2 });
    assert.equal(summaryAfter.principal_summary.committed_24h_usd, 6.25);
  });

  function startFakeRespServer(t, handler) {
    return new Promise((resolve) => {
      const server = net.createServer((socket) => {
        let buf = Buffer.alloc(0);
        socket.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length > 0) {
            const parsed = parseRespArray(buf);
            if (!parsed) break;
            buf = buf.subarray(parsed.nextOffset);
            handler(parsed.args, socket);
          }
        });
      });
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        t.after(() => new Promise((r) => server.close(r)));
        resolve({ port, server });
      });
    });
  }

  function parseRespArray(buf) {
    const firstCrlf = buf.indexOf('\r\n');
    if (firstCrlf === -1) return null;
    if (buf[0] !== 42) throw new Error('expected RESP array');
    const count = Number(buf.subarray(1, firstCrlf).toString('utf8'));
    let offset = firstCrlf + 2;
    const args = [];
    for (let i = 0; i < count; i += 1) {
      const lenEnd = buf.indexOf('\r\n', offset);
      if (lenEnd === -1) return null;
      const len = Number(buf.subarray(offset + 1, lenEnd).toString('utf8'));
      const dataStart = lenEnd + 2;
      const dataEnd = dataStart + len;
      if (buf.length < dataEnd + 2) return null;
      args.push(buf.subarray(dataStart, dataEnd).toString('utf8'));
      offset = dataEnd + 2;
    }
    return { args, nextOffset: offset };
  }

  test('RESP2 client supports ACL AUTH, legacy AUTH, SELECT, chunked frames, EVAL, HGETALL, SMEMBERS, timeout, sanitized errors, and close()', async (t) => {
    const { createRedisClient } = await import('../dist/redis-client.js');

    // 1) ACL AUTH + SELECT + chunked TCP frames + EVAL + HGETALL + SMEMBERS
    const seen = [];
    const srv1 = await startFakeRespServer(t, (args, socket) => {
      seen.push(args);
      const cmd = args[0].toUpperCase();
      if (cmd === 'AUTH' || cmd === 'SELECT') {
        socket.write('+OK\r\n');
        return;
      }
      if (cmd === 'GET') {
        // Send reply split byte-by-byte across TCP chunks
        const payload = Buffer.from('$11\r\nhello-world\r\n', 'utf8');
        let idx = 0;
        const drip = () => {
          if (idx >= payload.length) return;
          socket.write(payload.subarray(idx, idx + 2));
          idx += 2;
          setTimeout(drip, 2);
        };
        drip();
        return;
      }
      if (cmd === 'HGETALL') {
        socket.write('*4\r\n$1\r\na\r\n$1\r\n1\r\n$1\r\nb\r\n$3\r\ntwo\r\n');
        return;
      }
      if (cmd === 'SMEMBERS') {
        socket.write('*2\r\n$5\r\nalice\r\n$3\r\nbob\r\n');
        return;
      }
      if (cmd === 'EVAL') {
        socket.write('*2\r\n$2\r\nOK\r\n$3\r\n123\r\n');
        return;
      }
      if (cmd === 'SET') {
        socket.write('+OK\r\n');
        return;
      }
      if (cmd === 'DEL' || cmd === 'HSET' || cmd === 'HDEL') {
        socket.write(':1\r\n');
        return;
      }
      socket.write('-ERR unknown command\r\n');
    });

    const client1 = createRedisClient(`redis://acluser:test-acl-pass@127.0.0.1:${srv1.port}/2`, { commandTimeoutMs: 2000 });
    t.after(() => client1.close());
    assert.equal(await client1.get('k1'), 'hello-world');
    assert.deepEqual(await client1.hgetall('h1'), { a: '1', b: 'two' });
    assert.deepEqual(await client1.smembers('s1'), ['alice', 'bob']);
    assert.deepEqual(await client1.eval('return 1', ['k'], ['a']), ['OK', '123']);
    assert.equal(await client1.set('k2', 'v2', { px: 5000 }), 'OK');
    assert.equal(await client1.hset('h1', 'c', '3'), 1);
    assert.equal(await client1.hdel('h1', 'c'), 1);
    assert.equal(await client1.del('k2'), 1);
    assert.deepEqual(seen[0], ['AUTH', 'acluser', 'test-acl-pass']);
    assert.deepEqual(seen[1], ['SELECT', '2']);
    await client1.close();
    await assert.rejects(() => client1.get('after-close'));

    // 2) Legacy AUTH (password only) + auth failure must NOT leak password
    const legacySeen = [];
    const srv2 = await startFakeRespServer(t, (args, socket) => {
      legacySeen.push(args);
      if (args[0].toUpperCase() === 'AUTH') {
        socket.write(`-WRONGPASS invalid password ${args[1]}\r\n`);
      }
    });
    const secretPw = 'test-redis-secret-pw-99';
    const client2 = createRedisClient(`redis://:${secretPw}@127.0.0.1:${srv2.port}`, { commandTimeoutMs: 2000 });
    t.after(() => client2.close());
    await assert.rejects(
      () => client2.get('x'),
      (err) => {
        assert.equal(err.message.includes(secretPw), false, 'error must not leak password');
        return true;
      }
    );
    assert.deepEqual(legacySeen[0], ['AUTH', secretPw]);

    // 3) Command timeout fails closed cleanly
    const srv3 = await startFakeRespServer(t, () => {
      // intentionally never reply
    });
    const client3 = createRedisClient(`redis://127.0.0.1:${srv3.port}`, { commandTimeoutMs: 120 });
    t.after(() => client3.close());
    await assert.rejects(() => client3.get('hang'), /timed out/i);
    await client3.close();

    // 4) Concurrent callers during slow AUTH + SELECT never pipeline ahead of handshake
    const raceSeen = [];
    const srv4 = await startFakeRespServer(t, (args, socket) => {
      raceSeen.push(args);
      const cmd = args[0].toUpperCase();
      if (cmd === 'AUTH' || cmd === 'SELECT') {
        setTimeout(() => socket.write('+OK\r\n'), 25);
        return;
      }
      if (cmd === 'GET') {
        socket.write(`$${args[1].length}\r\n${args[1]}\r\n`);
        return;
      }
      socket.write('-ERR unknown command\r\n');
    });
    const client4 = createRedisClient(`redis://acluser:race-pass@127.0.0.1:${srv4.port}/3`, { commandTimeoutMs: 2000 });
    t.after(() => client4.close());
    const pA = client4.get('first');
    // Fire concurrent calls while AUTH/SELECT handshake is in flight
    await new Promise((r) => setTimeout(r, 10));
    const pB = client4.get('second');
    const pC = client4.get('third');
    const [vA, vB, vC] = await Promise.all([pA, pB, pC]);
    assert.deepEqual([vA, vB, vC], ['first', 'second', 'third']);
    assert.deepEqual(raceSeen[0], ['AUTH', 'acluser', 'race-pass']);
    assert.deepEqual(raceSeen[1], ['SELECT', '3']);
    assert.deepEqual(raceSeen.slice(2).map((c) => c[0]), ['GET', 'GET', 'GET']);
    await client4.close();

    // 5) Redis RESERVE_LUA & EXTEND_LUA both attach PEXPIRE to resKey so abandoned reservations never leak
    const spendCapsSrc = readFileSync(join(__dirname, '..', 'src', 'spend-caps.ts'), 'utf8');
    const reserveBlock = spendCapsSrc.slice(spendCapsSrc.indexOf('const RESERVE_LUA ='), spendCapsSrc.indexOf('const EXTEND_LUA ='));
    const extendBlock = spendCapsSrc.slice(spendCapsSrc.indexOf('const EXTEND_LUA ='), spendCapsSrc.indexOf('const COMMIT_LUA ='));
    assert.match(reserveBlock, /redis\.call\('PEXPIRE',\s*resKey,/);
    assert.match(extendBlock, /redis\.call\('PEXPIRE',\s*resKey,/);
  });
});

// =========================================================================
// 4. Config Validation & REDIS_URL Redaction
// =========================================================================

describe('4. Config Validation & REDIS_URL Redaction', () => {
  const baseEnv = { ROUTER_STATE_KEY: STATE_KEY };

  test('loadConfig validates REDIS_URL (generic error, no leak), refund limits, and reservation TTL', () => {
    const def = loadConfig(baseEnv);
    assert.equal(def.redisUrl, '');
    assert.equal(def.maxDailyRefundCount, 10);
    assert.equal(def.maxDailyRefundUsd, 25);
    assert.equal(def.reservationTtlMs, 300_000);

    const ok = loadConfig({
      ...baseEnv,
      REDIS_URL: 'rediss://user:test-pass@redis.internal:6379/1',
      ROUTER_MAX_DAILY_REFUND_COUNT: '15',
      ROUTER_MAX_DAILY_REFUND_USD: '50.5',
      ROUTER_RESERVATION_TTL_MS: '60000'
    });
    assert.equal(ok.redisUrl, 'rediss://user:test-pass@redis.internal:6379/1');
    assert.equal(ok.maxDailyRefundCount, 15);
    assert.equal(ok.maxDailyRefundUsd, 50.5);
    assert.equal(ok.reservationTtlMs, 60_000);

    // Invalid REDIS_URL throws generic error without interpolating raw URL or credentials
    const badSecret = 'test-never-leak-redis-pw';
    for (const badUrl of [
      `http://user:${badSecret}@example.com:6379`,
      `redis://:${badSecret}@`,
      `not-a-url-${badSecret}`
    ]) {
      assert.throws(
        () => loadConfig({ ...baseEnv, REDIS_URL: badUrl }),
        (err) => {
          assert.equal(err.message.includes(badSecret), false, 'config error must not leak REDIS_URL credentials');
          assert.equal(err.message.includes(badUrl), false, 'config error must not interpolate raw REDIS_URL');
          return true;
        }
      );
    }

    for (const bad of ['0', '-5', '1.5', 'abc']) {
      assert.throws(() => loadConfig({ ...baseEnv, ROUTER_MAX_DAILY_REFUND_COUNT: bad }));
      assert.throws(() => loadConfig({ ...baseEnv, ROUTER_RESERVATION_TTL_MS: bad }));
    }
    assert.throws(() => loadConfig({ ...baseEnv, ROUTER_RESERVATION_TTL_MS: String(86_400_001) }));
    for (const bad of ['0', '-1', '2001', 'NaN', 'abc']) {
      assert.throws(() => loadConfig({ ...baseEnv, ROUTER_MAX_DAILY_REFUND_USD: bad }));
    }
  });

  test('sanitizeBackupText redacts REDIS_URL and parsed username/password via secretEnvFromConfig', () => {
    const cfg = loadConfig({
      ...baseEnv,
      REDIS_URL: 'rediss://redis-admin-user:test-redis-pass-42@cache.internal.example:6379/0'
    });
    const env = secretEnvFromConfig(cfg);
    assert.equal(env.REDIS_URL, cfg.redisUrl);

    const dirty =
      'connect failed to rediss://redis-admin-user:test-redis-pass-42@cache.internal.example:6379/0 ' +
      '(user=redis-admin-user, pass=test-redis-pass-42)';
    const clean = sanitizeBackupText(dirty, env);
    assert.equal(clean.includes('test-redis-pass-42'), false);
    assert.equal(clean.includes('redis-admin-user'), false);
    assert.equal(clean.includes('cache.internal.example'), false);
  });
});

// =========================================================================
// 5. Authenticated Outer-Express /internal/* Control Endpoints
// =========================================================================

describe('5. /internal/kill-switch, /internal/spend-caps, /internal/tokens/revoke', () => {
  test('fails closed 503 before 401 when both secrets are unset/whitespace, authenticates with either secret, sets Cache-Control: no-store', async (t) => {
    const rUnset = await startSpendCapRouter(t, { ROUTER_ADMIN_SECRET: '  ', ROUTER_INTERNAL_SECRET: '' });
    for (const [method, path] of [
      ['GET', '/internal/kill-switch'],
      ['POST', '/internal/kill-switch'],
      ['GET', '/internal/spend-caps'],
      ['POST', '/internal/tokens/revoke']
    ]) {
      const res = await fetch(`${rUnset.baseUrl}${path}`, { method });
      assert.equal(res.status, 503, `${method} ${path} must return 503 before 401`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }

    const adminSecret = 'test-admin-ctrl-secret';
    const internalSecret = 'test-internal-ctrl-secret';
    const r = await startSpendCapRouter(t, {
      ROUTER_ADMIN_SECRET: adminSecret,
      ROUTER_INTERNAL_SECRET: internalSecret
    });

    // Missing / wrong bearer -> 401 + no-store
    const unauth = await fetch(`${r.baseUrl}/internal/kill-switch`);
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get('cache-control'), 'no-store');

    const badAuth = await fetch(`${r.baseUrl}/internal/spend-caps`, {
      headers: { Authorization: 'Bearer wrong-token' }
    });
    assert.equal(badAuth.status, 401);
    assert.equal(badAuth.headers.get('cache-control'), 'no-store');

    // Either admin or internal secret succeeds
    const okAdmin = await fetch(`${r.baseUrl}/internal/kill-switch`, {
      headers: { Authorization: `Bearer ${adminSecret}` }
    });
    assert.equal(okAdmin.status, 200);
    assert.equal(okAdmin.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await okAdmin.json(), { ok: true, kill_switches: [] });

    const okInternal = await fetch(`${r.baseUrl}/internal/spend-caps`, {
      headers: { Authorization: `Bearer ${internalSecret}` }
    });
    assert.equal(okInternal.status, 200);
    assert.equal(okInternal.headers.get('cache-control'), 'no-store');
    const scBody = await okInternal.json();
    assert.equal(scBody.ok, true);
    assert.equal(scBody.hard_max_daily_usd, 2000);
    assert.equal(scBody.config.backend, 'sqlite');
  });

  test('bypasses ROUTER_ALLOWED_HOSTS on private mesh Host: router.railway.internal while /mcp stays 403', async (t) => {
    const secret = 'test-mesh-secret';
    const r = await startSpendCapRouter(t, {
      ROUTER_INTERNAL_SECRET: secret,
      ROUTER_ALLOWED_HOSTS: 'router.402index.io'
    });

    const ksMesh = await rawHttpRequest({
      port: r.port,
      method: 'GET',
      path: '/internal/kill-switch',
      headers: { Host: `router.railway.internal:${r.port}`, Authorization: `Bearer ${secret}` }
    });
    assert.equal(ksMesh.status, 200);
    assert.equal(ksMesh.headers['cache-control'], 'no-store');

    const scMesh = await rawHttpRequest({
      port: r.port,
      method: 'GET',
      path: '/internal/spend-caps',
      headers: { Host: `router.railway.internal:${r.port}`, Authorization: `Bearer ${secret}` }
    });
    assert.equal(scMesh.status, 200);

    const mcpMesh = await rawHttpRequest({
      port: r.port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `router.railway.internal:${r.port}`,
        'Content-Type': 'application/json'
      },
      body: '{}'
    });
    assert.equal(mcpMesh.status, 403);
  });

  test('strict 400 validation on kill-switch, spend-caps, and tokens/revoke (including token_hash without double-hashing)', async (t) => {
    const secret = 'test-validation-secret';
    const r = await startSpendCapRouter(t, { ROUTER_INTERNAL_SECRET: secret });
    const { issueToken, issueVerificationKey, resolveToken } = await import('../dist/auth.js');
    const authHeader = { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' };

    // Duplicate & bracketed query params -> 400
    for (const badPath of [
      '/internal/kill-switch?include_inactive=true&include_inactive=false',
      '/internal/kill-switch?include_inactive[0]=true',
      '/internal/kill-switch?include_inactive=maybe',
      '/internal/spend-caps?limit=10&limit=20',
      '/internal/spend-caps?limit[a]=10',
      '/internal/spend-caps?limit=0',
      '/internal/spend-caps?limit=201',
      '/internal/spend-caps?vk_id=402r_bad'
    ]) {
      const res = await fetch(`${r.baseUrl}${badPath}`, { headers: { Authorization: `Bearer ${secret}` } });
      assert.equal(res.status, 400, `${badPath} must return 400`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }

    // Malformed JSON -> 400 JSON + no-store
    const badJson = await fetch(`${r.baseUrl}/internal/kill-switch`, {
      method: 'POST',
      headers: authHeader,
      body: '{invalid json'
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.headers.get('cache-control'), 'no-store');

    // Oversized JSON (> 16kb) -> 413 JSON + no-store
    const bigJson = await fetch(`${r.baseUrl}/internal/kill-switch`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ scope: '*', active: true, reason: 'x'.repeat(20_000) })
    });
    assert.equal(bigJson.status, 413);
    assert.equal(bigJson.headers.get('cache-control'), 'no-store');
    assert.equal((await bigJson.json()).ok, false);

    // Invalid scope or non-boolean active -> 400
    for (const payload of [
      { scope: 'bad-scope', active: true },
      { scope: '*', active: 'true' },
      { scope: 'vk:402r_abc', active: true },
      { scope: 'principal:   ', active: true }
    ]) {
      const res = await fetch(`${r.baseUrl}/internal/kill-switch`, {
        method: 'POST',
        headers: authHeader,
        body: JSON.stringify(payload)
      });
      assert.equal(res.status, 400, `payload ${JSON.stringify(payload)} must return 400`);
    }

    // Valid POST /internal/kill-switch + GET
    const setKs = await fetch(`${r.baseUrl}/internal/kill-switch`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ scope: 'principal:alice', active: true, reason: 'review', actor: 'ryan' })
    });
    assert.equal(setKs.status, 200);
    const setKsBody = await setKs.json();
    assert.equal(setKsBody.ok, true);
    assert.equal(setKsBody.kill_switch.scope, 'principal:alice');
    assert.equal(setKsBody.kill_switch.active, true);
    assert.equal(setKsBody.kill_switch.reason, 'review');

    // POST /internal/tokens/revoke: XOR validation
    for (const payload of [
      {},
      { vk_id: 'vk_1', token_hash: 'a'.repeat(64) },
      { token_hash: 'not-64-hex' },
      { vk_id: '402r_not_a_vk' }
    ]) {
      const res = await fetch(`${r.baseUrl}/internal/tokens/revoke`, {
        method: 'POST',
        headers: authHeader,
        body: JSON.stringify(payload)
      });
      assert.equal(res.status, 400, `revoke ${JSON.stringify(payload)} must return 400`);
    }

    // Revoke legacy token by token_hash (NO double-hashing, full token_hash NOT returned in HTTP response)
    const legacyRaw = issueToken(r.routerDb, 'legacy-alice');
    const tokenHash = createHash('sha256').update(legacyRaw, 'utf8').digest('hex');
    assert.ok(resolveToken(r.routerDb, `Bearer ${legacyRaw}`), 'token initially valid');

    const revLegacy = await fetch(`${r.baseUrl}/internal/tokens/revoke`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ token_hash: tokenHash.toUpperCase() })
    });
    assert.equal(revLegacy.status, 200);
    const revLegacyText = await revLegacy.text();
    assert.equal(revLegacyText.includes(tokenHash), false, 'full token_hash must not be returned in response');
    const revLegacyBody = JSON.parse(revLegacyText);
    assert.equal(revLegacyBody.ok, true);
    assert.equal(revLegacyBody.target, 'token_hash');
    assert.equal(revLegacyBody.revoked, true);
    assert.equal(resolveToken(r.routerDb, `Bearer ${legacyRaw}`), null, 'legacy token must be revoked without double-hashing');

    // Revoke vk_id
    const { vkId, token: vkTok } = issueVerificationKey(r.routerDb, 'vk-alice', { encryptionKeyHex: STATE_KEY });
    const revVk = await fetch(`${r.baseUrl}/internal/tokens/revoke`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ vk_id: vkId })
    });
    assert.equal(revVk.status, 200);
    const revVkBody = await revVk.json();
    assert.deepEqual(revVkBody, { ok: true, target: 'vk_id', id: vkId, revoked: true });
    assert.equal(resolveToken(r.routerDb, `Bearer ${vkTok}`, { encryptionKeyHex: STATE_KEY }), null);
  });
});

// =========================================================================
// 6. End-to-End /mcp Invoke Integration Tests
// =========================================================================

describe('6. End-to-End /mcp Invoke with SpendCapStore, Kill Switches, Revocation, and Refund Abuse', () => {
  test('kill switch at tool entry rejects before quote or ledger lookup', async (t) => {
    const secret = 'test-e2e-ks-entry';
    const r = await startSpendCapRouter(t, { ROUTER_INTERNAL_SECRET: secret });
    const { issueVerificationKey } = await import('../dist/auth.js');
    const { token } = issueVerificationKey(r.routerDb, 'nocard-alice', { encryptionKeyHex: STATE_KEY });

    // Trip principal kill switch via HTTP control endpoint
    const ksRes = await fetch(`${r.baseUrl}/internal/kill-switch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'principal:nocard-alice', active: true, reason: 'entry-block' })
    });
    assert.equal(ksRes.status, 200);

    const res = await callMcp(r.baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 }, { token });
    assert.equal(res.status, 200);
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /KILL_SWITCH_ACTIVE/);
    assert.equal(r.routerDb.prepare('SELECT COUNT(*) AS n FROM billing_reservations').get().n, 0);
  });

  test('kill switch tripped during consent wait releases ledger and spend-cap reservations on retry', async (t) => {
    const secret = 'test-e2e-ks-consent';
    const r = await startSpendCapRouter(t, { ROUTER_INTERNAL_SECRET: secret });
    const { issueVerificationKey } = await import('../dist/auth.js');
    r.billingLedger.creditAccount({
      accountId: 'alice',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 100_000_000,
      refId: 'seed:ks-consent'
    });

    const { vkId, token } = issueVerificationKey(r.routerDb, 'alice', { maxUsdDaily: 0.4, encryptionKeyHex: STATE_KEY });
    const args = { capability: 'ai-llm', input: 'hi', max_price_usd: 2 };

    const cold = await callMcp(r.baseUrl, args, { token });
    assert.equal(cold.body.result.resultType, 'input_required');

    // Reservation is live -> concurrent call hits DAILY_CAP_EXCEEDED
    const concurrent = await callMcp(r.baseUrl, args, { token });
    assert.equal(concurrent.body.result.isError, true);
    assert.match(concurrent.body.result.content[0].text, /DAILY_CAP_EXCEEDED/);

    // Trip vk kill switch during consent wait
    await fetch(`${r.baseUrl}/internal/kill-switch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: `vk:${vkId}`, active: true, reason: 'mid-flight-stop' })
    });

    const retry = await callMcp(r.baseUrl, args, {
      token,
      requestState: cold.body.result.requestState,
      inputResponses: { consent: { action: 'accept', content: { approve: true } } }
    });
    assert.equal(retry.body.result.isError, true);
    assert.match(retry.body.result.content[0].text, /KILL_SWITCH_ACTIVE/);
    assert.equal(r.billingLedger.getBalance('alice').paidMicros, 100_000_000);
    const pendingCount = r.routerDb.prepare("SELECT COUNT(*) AS c FROM spend_reservations WHERE status = 'pending'").get().c;
    assert.equal(pendingCount, 0, 'reservation must be released');
    const refundCount = r.routerDb.prepare('SELECT COUNT(*) AS c FROM refund_events').get().c;
    assert.equal(refundCount, 0, 'pre-settlement kill must not record refund abuse');
  });

  test('kill switch and token revocation tripped right before adapter.pay() release ledger reservation and never pay', async (t) => {
    const secret = 'test-e2e-midflight';
    const { issueVerificationKey, issueToken } = await import('../dist/auth.js');

    // A) Kill switch tripped right after ledger reserve before adapter.pay()
    let payCallsA = 0;
    const rA = await startSpendCapRouter(
      t,
      { ROUTER_INTERNAL_SECRET: secret },
      {
        adapter: {
          ...realFundsMockAdapter,
          payInvoice: async () => {
            payCallsA += 1;
            return realFundsMockAdapter.payInvoice();
          }
        }
      }
    );
    const acctA = 'acct_' + 'c1'.repeat(16);
    const nowA = Date.now();
    rA.routerDb
      .prepare('INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)')
      .run(acctA, nowA, nowA);
    rA.billingLedger.creditAccount({
      accountId: acctA,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 100_000_000,
      refId: 'seed:ks-a',
      nowMs: nowA
    });
    const origResA = rA.billingLedger.reserveFunds.bind(rA.billingLedger);
    rA.billingLedger.reserveFunds = (params) => {
      const out = origResA(params);
      rA.routerDb
        .prepare("INSERT OR REPLACE INTO kill_switches (scope, active, reason, actor, updated_at_ms) VALUES ('*', 1, 'emergency', 'ops', ?)")
        .run(Date.now());
      return out;
    };
    const { token: tokA } = issueVerificationKey(rA.routerDb, acctA, { encryptionKeyHex: STATE_KEY });
    const resA = await callMcp(rA.baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 }, { token: tokA });
    assert.equal(resA.body.result.isError, true);
    assert.match(resA.body.result.content[0].text, /KILL_SWITCH_ACTIVE/);
    assert.equal(payCallsA, 0, 'adapter.pay must not run after kill switch');
    assert.equal(rA.billingLedger.getBalance(acctA).paidMicros, 100_000_000);
    assert.equal(rA.routerDb.prepare("SELECT COUNT(*) AS c FROM spend_reservations WHERE status = 'pending'").get().c, 0);

    // B) Mid-flight revocation via POST /internal/tokens/revoke (vk_id AND legacy token_hash) before adapter.pay()
    for (const kind of ['vk_id', 'token_hash']) {
      let payCallsB = 0;
      const rB = await startSpendCapRouter(
        t,
        { ROUTER_INTERNAL_SECRET: secret },
        {
          adapter: {
            ...realFundsMockAdapter,
            payInvoice: async () => {
              payCallsB += 1;
              return realFundsMockAdapter.payInvoice();
            }
          }
        }
      );
      const bobId = kind === 'vk_id' ? 'acct_' + 'c2'.repeat(16) : 'bob';
      const nowB = Date.now();
      if (kind === 'vk_id') {
        rB.routerDb
          .prepare('INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)')
          .run(bobId, nowB, nowB);
      }
      rB.billingLedger.creditAccount({
        accountId: bobId,
        kind: 'credit_pack',
        bucket: 'paid',
        amountMicros: 100_000_000,
        refId: `seed:bob-${kind}`,
        nowMs: nowB
      });

      let bearer;
      let revokePayload;
      if (kind === 'vk_id') {
        const issued = issueVerificationKey(rB.routerDb, bobId, { encryptionKeyHex: STATE_KEY });
        bearer = issued.token;
        revokePayload = { vk_id: issued.vkId };
        // Revoke synchronously right after ledger reserve (before adapter.pay)
        const origResB = rB.billingLedger.reserveFunds.bind(rB.billingLedger);
        rB.billingLedger.reserveFunds = (params) => {
          const out = origResB(params);
          rB.routerDb.prepare("UPDATE verification_keys SET revoked_at = datetime('now') WHERE vk_id = ?").run(issued.vkId);
          return out;
        };
        const resB = await callMcp(rB.baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 }, { token: bearer });
        assert.equal(resB.body.result.isError, true, `${kind} mid-flight revoke must error`);
        assert.match(resB.body.result.content[0].text, /TOKEN_REVOKED/);
      } else {
        bearer = issueToken(rB.routerDb, bobId);
        revokePayload = { token_hash: createHash('sha256').update(bearer, 'utf8').digest('hex') };
        const coldB = await callMcp(rB.baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 }, { token: bearer });
        assert.equal(coldB.body.result.resultType, 'input_required');
        const revRes = await fetch(`${rB.baseUrl}/internal/tokens/revoke`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(revokePayload)
        });
        assert.equal(revRes.status, 200);
        // Revoked token rejected immediately at /mcp
        const retryB = await callMcp(
          rB.baseUrl,
          { capability: 'ai-llm', input: 'hi', max_price_usd: 2 },
          {
            token: bearer,
            requestState: coldB.body.result.requestState,
            inputResponses: { consent: { action: 'accept', content: { approve: true } } }
          }
        );
        assert.equal(retryB.status, 401);
      }
      assert.equal(payCallsB, 0, `${kind} must not pay after revoke`);

      // Next HTTP /mcp call with revoked token -> 401
      const afterRevoke = await callMcp(rB.baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 }, { token: bearer });
      assert.equal(afterRevoke.status, 401);
    }
  });

  test('UPSTREAM_FAILED (including body read error) releases reservation, increments refund abuse, and blocks at threshold', async (t) => {
    const r = await startSpendCapRouter(
      t,
      {
        ROUTER_MAX_DAILY_REFUND_COUNT: '2',
        ROUTER_MAX_DAILY_REFUND_USD: '25'
      },
      {
        fetchImpl: makeV2Fetch({ redeemBodyError: true })
      }
    );
    const { issueVerificationKey } = await import('../dist/auth.js');
    const acctAlice = 'acct_' + 'c3'.repeat(16);
    const nowMs = Date.now();
    r.routerDb
      .prepare('INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)')
      .run(acctAlice, nowMs, nowMs);
    r.billingLedger.creditAccount({
      accountId: acctAlice,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 100_000_000,
      refId: 'seed:refund-abuse',
      nowMs
    });
    const { token } = issueVerificationKey(r.routerDb, acctAlice, { encryptionKeyHex: STATE_KEY });

    // Failure 1
    const f1 = await callMcp(r.baseUrl, { capability: 'ai-llm', input: '1', max_price_usd: 2 }, { token });
    assert.equal(f1.body.result.isError, true);
    assert.match(f1.body.result.content[0].text, /UPSTREAM_FAILED/);
    r.routerDb.prepare('DELETE FROM degraded_candidates').run();

    // Failure 2
    const f2 = await callMcp(r.baseUrl, { capability: 'ai-llm', input: '2', max_price_usd: 2 }, { token });
    assert.equal(f2.body.result.isError, true);
    assert.match(f2.body.result.content[0].text, /UPSTREAM_FAILED/);
    assert.equal(r.billingLedger.getBalance(acctAlice).paidMicros, 100_000_000);
    assert.equal(r.routerDb.prepare("SELECT COUNT(*) AS c FROM spend_reservations WHERE status = 'pending'").get().c, 0);
    assert.equal(r.routerDb.prepare('SELECT COUNT(*) AS c FROM refund_events').get().c, 2);

    // 3rd call blocked immediately at tool entry by REFUND_ABUSE_CAP_EXCEEDED
    r.routerDb.prepare('DELETE FROM degraded_candidates').run();
    const f3 = await callMcp(r.baseUrl, { capability: 'ai-llm', input: '3', max_price_usd: 2 }, { token });
    assert.equal(f3.body.result.isError, true);
    assert.match(f3.body.result.content[0].text, /REFUND_ABUSE_CAP_EXCEEDED/);
  });

  test('pre-settlement aborts (decline, SETTLEMENT_FAILED) release reservation with zero refund-abuse events', async (t) => {
    let failPay = false;
    const r = await startSpendCapRouter(
      t,
      { ROUTER_MAX_DAILY_REFUND_COUNT: '1' },
      {
        adapter: {
          ...realFundsMockAdapter,
          payInvoice: async () => {
            if (failPay) throw new Error('lightning route failed');
            return realFundsMockAdapter.payInvoice();
          }
        }
      }
    );
    const { issueVerificationKey } = await import('../dist/auth.js');
    r.billingLedger.creditAccount({
      accountId: 'alice',
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 100_000_000,
      refId: 'seed:pre-settle'
    });
    const { token } = issueVerificationKey(r.routerDb, 'alice', { encryptionKeyHex: STATE_KEY });
    const args = { capability: 'ai-llm', input: 'hi', max_price_usd: 2 };

    // 1) Consent declined
    const cold1 = await callMcp(r.baseUrl, args, { token });
    const declined = await callMcp(r.baseUrl, args, {
      token,
      requestState: cold1.body.result.requestState,
      inputResponses: { consent: { action: 'accept', content: { approve: false } } }
    });
    assert.equal(declined.body.result.isError, true);

    // 2) SETTLEMENT_FAILED
    failPay = true;
    const cold3 = await callMcp(r.baseUrl, args, { token });
    const settleFail = await callMcp(r.baseUrl, args, {
      token,
      requestState: cold3.body.result.requestState,
      inputResponses: { consent: { action: 'accept', content: { approve: true } } }
    });
    assert.match(settleFail.body.result.content[0].text, /SETTLEMENT_FAILED/);

    assert.equal(r.billingLedger.getBalance('alice').paidMicros, 100_000_000);
    assert.equal(r.routerDb.prepare("SELECT COUNT(*) AS c FROM spend_reservations WHERE status = 'pending'").get().c, 0);
    assert.equal(r.routerDb.prepare('SELECT COUNT(*) AS c FROM refund_events').get().c, 0, 'zero refund-abuse events for pre-settlement aborts');
  });

  test('e2e $2,000/day hard ceiling enforced across multiple vk_ids even with $5,000 caveats', async (t) => {
    const r = await startSpendCapRouter(t);
    const { issueVerificationKey } = await import('../dist/auth.js');
    const whaleAcct = 'acct_' + 'c4'.repeat(16);
    const nowMs = Date.now();
    r.routerDb
      .prepare('INSERT INTO accounts (account_id, account_token_hash, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?)')
      .run(whaleAcct, nowMs, nowMs);
    r.billingLedger.creditAccount({
      accountId: whaleAcct,
      kind: 'credit_pack',
      bucket: 'paid',
      amountMicros: 2_000_000_000,
      refId: 'seed:whale',
      nowMs
    });

    const { vkId: vk1 } = issueVerificationKey(r.routerDb, whaleAcct, { maxUsdDaily: 5000, encryptionKeyHex: STATE_KEY });
    const { token: tok2 } = issueVerificationKey(r.routerDb, whaleAcct, { maxUsdDaily: 5000, encryptionKeyHex: STATE_KEY });

    // Pre-commit $1,999.80 under vk1 in rolling 24h window
    await r.spendCapStore.reserve({ principal: whaleAcct, vkId: vk1, runId: 'pre-whale', amountUsd: 1999.8, maxDailyUsd: 5000, nowMs });
    await r.spendCapStore.commit({ runId: 'pre-whale', actualUsd: 1999.8, nowMs: nowMs + 1 });

    // Now a $0.3045 call under vk2 pushes principal to $2,000.1045 > $2,000 -> DAILY_CAP_EXCEEDED!
    const denied = await callMcp(r.baseUrl, { capability: 'ai-llm', input: 'hi', max_price_usd: 2 }, { token: tok2 });
    assert.equal(denied.body.result.isError, true);
    assert.match(denied.body.result.content[0].text, /DAILY_CAP_EXCEEDED/);
    assert.equal(r.routerDb.prepare('SELECT COUNT(*) AS n FROM billing_reservations').get().n, 0);
  });
});
