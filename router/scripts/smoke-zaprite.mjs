#!/usr/bin/env node
// Opt-in live sandbox smoke verification for Zaprite zero-PII top-up orders.
// NEVER run in CI or npm test.
// Creates a $5.00 USD order via POST /v1/orders, verifies GET /v1/orders/{id},
// optionally probes POST https://pay.zaprite.com/api/public/checkout/create-quote
// using #access= (NEVER sending ZAPRITE_API_KEY), and expires the order via best-effort PATCH.
import { randomBytes } from 'node:crypto';

async function loadCompiledModules() {
  try {
    const [backupMod, zapriteMod] = await Promise.all([
      import('../dist/backup.js'),
      import('../dist/billing/zaprite.js')
    ]);
    return {
      sanitizeBackupText: backupMod.sanitizeBackupText,
      extractCheckoutAccessToken: zapriteMod.extractCheckoutAccessToken,
      DEFAULT_ZAPRITE_API_BASE: zapriteMod.DEFAULT_ZAPRITE_API_BASE
    };
  } catch (err) {
    if (err && err.code === 'ERR_MODULE_NOT_FOUND') {
      console.error(
        'router/dist is missing or incomplete. Build first with: npm --prefix router run build'
      );
      process.exit(1);
    }
    throw err;
  }
}

const { sanitizeBackupText, extractCheckoutAccessToken, DEFAULT_ZAPRITE_API_BASE } =
  await loadCompiledModules();

const apiKey = String(process.env.ZAPRITE_API_KEY || '').trim();
const apiBase = String(process.env.ZAPRITE_API_BASE || DEFAULT_ZAPRITE_API_BASE)
  .trim()
  .replace(/\/+$/, '');
const customCheckoutId = String(process.env.ZAPRITE_CUSTOM_CHECKOUT_ID || '').trim();
const probeQuote = process.env.ZAPRITE_SMOKE_SKIP_QUOTE !== 'true';

const secretEnv = { ZAPRITE_API_KEY: apiKey };

if (!apiKey) {
  console.error('ZAPRITE_API_KEY is required to run smoke-zaprite.mjs');
  process.exit(1);
}

function safeLog(msg) {
  console.log(sanitizeBackupText(msg, secretEnv, 1000));
}

function safeErr(msg) {
  console.error(sanitizeBackupText(msg, secretEnv, 1000));
}

let createdOrderId = null;

try {
  const externalUniqId = `402zpt_smoke_${randomBytes(12).toString('hex')}`;
  const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
  const createBody = {
    amount: 500,
    currency: 'USD',
    externalUniqId,
    label: '402index Sandbox Smoke ($5.00)',
    expiresAt,
    countdownToExpiry: true,
    redirectIfPending: false,
    sendReceiptToCustomer: false,
    allowSavePaymentProfile: false,
    tags: ['402index-smoke'],
    metadata: { smoke: 'true' },
    ...(customCheckoutId ? { customCheckoutId } : {})
  };

  // 1. POST /v1/orders
  const createRes = await fetch(`${apiBase}/v1/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify(createBody),
    redirect: 'manual',
    signal: AbortSignal.timeout(8_000)
  });
  const createText = await createRes.text();
  if (!createRes.ok) {
    throw new Error(`POST /v1/orders failed (${createRes.status}): ${createText}`);
  }
  const created = JSON.parse(createText);
  createdOrderId = created.id;
  safeLog(
    `1. POST /v1/orders OK: id=${created.id} status=${created.status} amount=${created.totalAmount} ${created.currency} checkoutUrl=${created.checkoutUrl}`
  );

  // 2. GET /v1/orders/{id}
  const getRes = await fetch(`${apiBase}/v1/orders/${encodeURIComponent(created.id)}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json'
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(8_000)
  });
  const getText = await getRes.text();
  if (!getRes.ok) {
    throw new Error(`GET /v1/orders/${created.id} failed (${getRes.status}): ${getText}`);
  }
  const fetched = JSON.parse(getText);
  if (fetched.id !== created.id || fetched.externalUniqId !== externalUniqId || fetched.totalAmount !== 500) {
    throw new Error('GET /v1/orders/{id} invariant mismatch');
  }
  safeLog(`2. GET /v1/orders/${created.id} OK: status=${fetched.status} orgId=${fetched.orgId}`);

  // 3. Optional public checkout quote probe (NEVER sends ZAPRITE_API_KEY)
  if (probeQuote && typeof created.checkoutUrl === 'string') {
    const orderAccess = extractCheckoutAccessToken(created.checkoutUrl);
    if (orderAccess) {
      const checkoutOrigin = new URL(created.checkoutUrl).origin;
      const quoteRes = await fetch(`${checkoutOrigin}/api/public/checkout/create-quote`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({
          orderId: created.id,
          orderAccess,
          transactionMethod: 'LIGHTNING'
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(6_000)
      });
      const quoteText = await quoteRes.text();
      if (quoteRes.ok) {
        const quote = JSON.parse(quoteText);
        safeLog(
          `3. Quote probe OK: method=${quote.method || 'LIGHTNING'} btcAmount=${quote.btcAmount ?? 'n/a'} hasPaymentUrl=${Boolean(quote.paymentUrl)}`
        );
      } else {
        safeLog(`3. Quote probe skipped/non-2xx (${quoteRes.status}): ${quoteText.slice(0, 120)}`);
      }
    } else {
      safeLog('3. Quote probe skipped: checkoutUrl has no #access= token');
    }
  }
} catch (err) {
  safeErr(`Zaprite smoke failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  // 4. Best-effort PATCH /v1/orders/{id} to expire smoke order
  if (createdOrderId) {
    try {
      const expireRes = await fetch(`${apiBase}/v1/orders/${encodeURIComponent(createdOrderId)}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({ status: 'EXPIRED' }),
        redirect: 'manual',
        signal: AbortSignal.timeout(6_000)
      });
      safeLog(`4. Best-effort expire PATCH /v1/orders/${createdOrderId}: HTTP ${expireRes.status}`);
    } catch (err) {
      safeLog(
        `4. Best-effort expire failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}
