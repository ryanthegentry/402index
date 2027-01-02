import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseX402Challenge, X402ParseError } from '../dist/challenge-x402.js';
import { buildRegistry, SettlementError } from '../dist/settlement/index.js';

const fx = JSON.parse(readFileSync(new URL('./fixtures/x402-v2-ping.json', import.meta.url), 'utf8'));

test('M8a: a real captured x402 v2 challenge maps onto PaymentRequest', () => {
  const req = parseX402Challenge(fx.paymentRequiredHeader, { networks: ['eip155:8453'] });
  assert.equal(req.rail, 'x402');
  assert.equal(req.network, 'eip155:8453');
  assert.equal(req.asset, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
  assert.equal(req.amount, '10000', 'exact smallest-unit amount, as a string');
  assert.equal(req.amountSats, null, 'not sat-denominated — callers must decide, never coerce');
  assert.equal(req.payTo, '0x85BdB78Ad4C39565F767da6733a071F86BAEDb6b');
  assert.equal(req.extra?.name, 'USD Coin', 'EIP-712 domain name carried through, never hardcoded');
  assert.ok(req.raw.length > 50, 'raw carries the accepts entry');
});

test('M8b: the accepts entry is chosen by settleable network', () => {
  assert.throws(
    () => parseX402Challenge(fx.paymentRequiredHeader, { networks: ['solana:mainnet'] }),
    (err) => err instanceof X402ParseError && err.code === 'NO_SETTLEABLE_NETWORK'
  );
});

test('M8c: malformed base64 or JSON is a typed error', () => {
  assert.throws(
    () => parseX402Challenge('not-base64-json!!!', { networks: ['eip155:8453'] }),
    (err) => err instanceof X402ParseError && err.code === 'MALFORMED'
  );
});

test('M8d: the parsed request selects the x402 stub, which refuses with RAIL_UNAVAILABLE', async () => {
  const req = parseX402Challenge(fx.paymentRequiredHeader, { networks: ['eip155:8453'] });
  const registry = buildRegistry({ settlementAdapter: 'golem', golemCliDir: '/nowhere' });
  const adapter = registry.select(req);
  assert.equal(adapter.name, 'x402-stub');
  await assert.rejects(
    () => adapter.pay(req, { maxSats: 0 }),
    (err) => err instanceof SettlementError && err.code === 'RAIL_UNAVAILABLE'
  );
});

test('M8e: NO_SETTLEABLE_NETWORK preserves sanitized bounded upstream decoded.error on empty and non-matching accepts (#647)', () => {
  const encode = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');

  // 1. Empty accepts with upstream error text
  assert.throws(
    () =>
      parseX402Challenge(
        encode({ x402Version: 2, accepts: [], error: 'Path not configured for x402 payment' }),
        { networks: ['eip155:8453'] }
      ),
    (err) =>
      err instanceof X402ParseError &&
      err.code === 'NO_SETTLEABLE_NETWORK' &&
      err.message.includes('Path not configured for x402 payment')
  );

  // 2. Non-empty non-matching accepts with upstream error text
  assert.throws(
    () =>
      parseX402Challenge(
        encode({
          x402Version: 2,
          accepts: [{ scheme: 'exact', network: 'solana:mainnet', asset: 'USDC', amount: '1000' }],
          error: 'Base disabled'
        }),
        { networks: ['eip155:8453'] }
      ),
    (err) =>
      err instanceof X402ParseError &&
      err.code === 'NO_SETTLEABLE_NETWORK' &&
      err.message.includes('solana:mainnet') &&
      err.message.includes('Base disabled')
  );

  // 3. Sanitization strips ANSI CSI/OSC sequences, \r\n, C1 controls (\u0085, \u009B), \u2028, and BiDi overrides (\u202E)
  const dirtyError =
    '\u001b[31mPath\u001b[0m \u001b]0;evil-title\u0007not\r\nconfigured\u0085for\u009Bx402\u2028\u202Epayment';
  let caughtDirty = null;
  try {
    parseX402Challenge(encode({ x402Version: 2, accepts: [], error: dirtyError }), {
      networks: ['eip155:8453']
    });
  } catch (err) {
    caughtDirty = err;
  }
  assert.ok(caughtDirty instanceof X402ParseError && caughtDirty.code === 'NO_SETTLEABLE_NETWORK');
  assert.equal(
    caughtDirty.message,
    'no accepts entry on a settleable network (offered: none): Path not configured forx402 payment'
  );
  assert.equal(/[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202E]/.test(caughtDirty.message), false);

  // 4. Control-only error omits any trailing ": " suffix
  let caughtControlOnly = null;
  try {
    parseX402Challenge(encode({ x402Version: 2, accepts: [], error: '\u0000\u001b[31m\n' }), {
      networks: ['eip155:8453']
    });
  } catch (err) {
    caughtControlOnly = err;
  }
  assert.ok(caughtControlOnly instanceof X402ParseError && caughtControlOnly.code === 'NO_SETTLEABLE_NETWORK');
  assert.equal(caughtControlOnly.message, 'no accepts entry on a settleable network (offered: none)');

  // 5. > 160 code points containing astral emoji truncates to <= 160 code points without lone UTF-16 surrogates
  const emojiError = '🚀'.repeat(200);
  let caughtEmoji = null;
  try {
    parseX402Challenge(encode({ x402Version: 2, accepts: [], error: emojiError }), {
      networks: ['eip155:8453']
    });
  } catch (err) {
    caughtEmoji = err;
  }
  assert.ok(caughtEmoji instanceof X402ParseError && caughtEmoji.code === 'NO_SETTLEABLE_NETWORK');
  const prefix = 'no accepts entry on a settleable network (offered: none): ';
  assert.ok(caughtEmoji.message.startsWith(prefix));
  const suffix = caughtEmoji.message.slice(prefix.length);
  assert.equal([...suffix].length, 160);
  assert.equal(suffix, '🚀'.repeat(160));
  assert.equal(suffix.isWellFormed(), true, 'truncated string must contain no lone UTF-16 surrogates');
});
