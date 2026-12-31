import { generateKeyPairSync } from 'node:crypto';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateAuthorizationSignature } from '@privy-io/node';
import { verifyTypedData } from 'viem';

import { loadConfig, loadPrivyConfig } from '../dist/config.js';
import { sanitizeBackupText, secretEnvFromConfig } from '../dist/backup.js';
import {
  SignerError,
  createMockSignerProvider
} from '../dist/settlement/signer.js';
import {
  createPrivySignerProvider,
  normalizePrivyAuthorizationKey
} from '../dist/settlement/privy-signer.js';

const MIN_ROUTER_ENV = {
  ROUTER_STATE_KEY: 'ab'.repeat(32),
  SETTLEMENT_ADAPTER: 'mock'
};

function makeSyntheticP256Key() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const derB64 = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  return {
    pem,
    escapedPem: pem.replace(/\n/g, '\\n'),
    derB64,
    walletAuth: `wallet-auth:${derB64}`
  };
}

function makeEip3009TypedData(from, overrides = {}) {
  return {
    domain: {
      name: overrides.domainName ?? 'Test Stablecoin',
      version: overrides.domainVersion ?? '2',
      chainId: overrides.chainId ?? 8453,
      verifyingContract:
        overrides.verifyingContract ?? '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
    },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' }
      ]
    },
    primaryType: 'TransferWithAuthorization',
    message: {
      from,
      to: '0x85BdB78Ad4C39565F767da6733a071F86BAEDb6b',
      value: 10_000n,
      validAfter: 0n,
      validBefore: 1_900_000_000n,
      nonce: `0x${'11'.repeat(32)}`
    }
  };
}

// ─── 1. Config parsing ────────────────────────────────────────────────────────

describe('1. Privy config parsing (loadPrivyConfig / loadConfig)', () => {
  test('is cleanly inert when all PRIVY_* env vars are unset', () => {
    const privy = loadPrivyConfig({});
    assert.deepEqual(privy, {
      appId: '',
      appSecret: '',
      authorizationKey: '',
      baseWalletId: '',
      tempoWalletId: '',
      timeoutMs: 20_000
    });

    const cfg = loadConfig({ ...MIN_ROUTER_ENV });
    assert.deepEqual(cfg.privy, privy);
  });

  test('trims PRIVY_* string values and parses valid PRIVY_SIGNER_TIMEOUT_MS', () => {
    const env = {
      ...MIN_ROUTER_ENV,
      PRIVY_APP_ID: '  test-privy-app-id  ',
      PRIVY_APP_SECRET: '  test-privy-app-secret  ',
      PRIVY_AUTHORIZATION_KEY: '  wallet-auth:test-auth-key-body  ',
      PRIVY_BASE_WALLET_ID: '  wallet-base-123  ',
      PRIVY_TEMPO_WALLET_ID: '  wallet-tempo-456  ',
      PRIVY_SIGNER_TIMEOUT_MS: ' 45000 '
    };
    const privy = loadPrivyConfig(env);
    assert.deepEqual(privy, {
      appId: 'test-privy-app-id',
      appSecret: 'test-privy-app-secret',
      authorizationKey: 'wallet-auth:test-auth-key-body',
      baseWalletId: 'wallet-base-123',
      tempoWalletId: 'wallet-tempo-456',
      timeoutMs: 45_000
    });

    assert.equal(loadPrivyConfig({ PRIVY_SIGNER_TIMEOUT_MS: '120000' }).timeoutMs, 120_000);
    assert.equal(loadPrivyConfig({ PRIVY_SIGNER_TIMEOUT_MS: '   ' }).timeoutMs, 20_000);
    assert.deepEqual(loadConfig(env).privy, privy);
  });

  test('rejects invalid PRIVY_SIGNER_TIMEOUT_MS values', () => {
    for (const bad of ['0', '-1', 'abc', '120001', '15.5', '1000ms']) {
      assert.throws(
        () => loadPrivyConfig({ PRIVY_SIGNER_TIMEOUT_MS: bad }),
        /PRIVY_SIGNER_TIMEOUT_MS/,
        `expected PRIVY_SIGNER_TIMEOUT_MS="${bad}" to throw`
      );
      assert.throws(
        () => loadConfig({ ...MIN_ROUTER_ENV, PRIVY_SIGNER_TIMEOUT_MS: bad }),
        /PRIVY_SIGNER_TIMEOUT_MS/,
        `expected loadConfig with PRIVY_SIGNER_TIMEOUT_MS="${bad}" to throw`
      );
    }
  });
});

// ─── 2. Backup secret redaction ───────────────────────────────────────────────

describe('2. backup.ts Privy secret redaction', () => {
  test('secretEnvFromConfig includes PRIVY_APP_ID, PRIVY_APP_SECRET, PRIVY_AUTHORIZATION_KEY', () => {
    const key = makeSyntheticP256Key();
    const cfg = loadConfig({
      ...MIN_ROUTER_ENV,
      PRIVY_APP_ID: 'test-privy-app-id',
      PRIVY_APP_SECRET: 'test-privy-app-secret-value',
      PRIVY_AUTHORIZATION_KEY: key.walletAuth
    });
    const secretEnv = secretEnvFromConfig(cfg);
    assert.equal(secretEnv.PRIVY_APP_ID, 'test-privy-app-id');
    assert.equal(secretEnv.PRIVY_APP_SECRET, 'test-privy-app-secret-value');
    assert.equal(secretEnv.PRIVY_AUTHORIZATION_KEY, key.walletAuth);
  });

  test('sanitizeBackupText redacts PRIVY_APP_SECRET, Basic auth token, wallet-auth & PEM keys, and privy-authorization-signature', () => {
    const key = makeSyntheticP256Key();
    const appId = 'test-privy-app-id';
    const appSecret = 'test-privy-super-secret-value';
    const basicToken = Buffer.from(`${appId}:${appSecret}`, 'utf8').toString('base64');

    // Case A: wallet-auth: prefixed key
    const walletAuthEnv = {
      PRIVY_APP_ID: appId,
      PRIVY_APP_SECRET: appSecret,
      PRIVY_AUTHORIZATION_KEY: key.walletAuth
    };
    const rawWalletAuthLog = [
      `secret=${appSecret}`,
      `basic=${basicToken}`,
      `fullKey=${key.walletAuth}`,
      `strippedKey=${key.derB64}`,
      'privy-authorization-signature: synthetic-sig-header-val-12345',
      '{"privy-authorization-signature": "synthetic-json-sig-val-67890", "ok": false}'
    ].join('\n');

    const cleanedA = sanitizeBackupText(rawWalletAuthLog, walletAuthEnv, 2000);
    for (const leaked of [
      appSecret,
      basicToken,
      key.walletAuth,
      key.derB64,
      'synthetic-sig-header-val-12345',
      'synthetic-json-sig-val-67890'
    ]) {
      assert.equal(cleanedA.includes(leaked), false, `expected "${leaked.slice(0, 24)}..." to be redacted`);
    }
    assert.ok(cleanedA.includes('[REDACTED]'));

    // Case B: \n-escaped and multiline PEM authorization key
    const bodyLine = key.pem
      .split('\n')
      .find((l) => l.trim().length > 10 && !l.startsWith('-----'));
    assert.ok(bodyLine, 'expected a PEM body line');

    const pemEnv = {
      PRIVY_APP_ID: appId,
      PRIVY_APP_SECRET: appSecret,
      PRIVY_AUTHORIZATION_KEY: key.escapedPem
    };
    const rawPemLog = `escaped=${key.escapedPem} raw=${key.pem} frag=${bodyLine}`;
    const cleanedB = sanitizeBackupText(rawPemLog, pemEnv, 2000);
    assert.equal(cleanedB.includes(key.escapedPem), false);
    assert.equal(cleanedB.includes(key.pem), false);
    assert.equal(cleanedB.includes(bodyLine), false);
    assert.ok(cleanedB.includes('[REDACTED]'));
  });
});

// ─── 3. Deterministic mock signer ─────────────────────────────────────────────

describe('3. createMockSignerProvider', () => {
  test('derives deterministic distinct addresses per rail and signs verifiable EIP-712 typed data with bigint fields', async () => {
    const mockA = createMockSignerProvider({ seed: 'contract-test-seed' });
    const mockB = createMockSignerProvider({ seed: 'contract-test-seed' });
    const mockOther = createMockSignerProvider({ seed: 'different-seed' });

    assert.equal(typeof mockA.name, 'string');
    assert.ok(mockA.name.length > 0);
    assert.equal(mockA.isConfigured('base'), true);
    assert.equal(mockA.isConfigured('tempo'), true);

    const baseAddrA = await mockA.getAddress('base');
    const tempoAddrA = await mockA.getAddress('tempo');
    const baseAddrB = await mockB.getAddress('base');
    const baseAddrOther = await mockOther.getAddress('base');

    assert.match(baseAddrA, /^0x[0-9a-fA-F]{40}$/);
    assert.match(tempoAddrA, /^0x[0-9a-fA-F]{40}$/);
    assert.notEqual(baseAddrA, tempoAddrA, 'base and tempo must derive distinct keys');
    assert.equal(baseAddrA, baseAddrB, 'same seed + rail must be deterministic');
    assert.notEqual(baseAddrA, baseAddrOther, 'different seeds must produce distinct addresses');

    // signTypedData on 'base' with EIP-3009 bigint uint256 values and custom domain
    const baseTypedData = makeEip3009TypedData(baseAddrA, {
      domainName: 'Custom Base Token',
      chainId: 8453
    });
    const baseSig = await mockA.signTypedData('base', baseTypedData);
    assert.match(baseSig, /^0x[0-9a-fA-F]{130}$/);
    const baseValid = await verifyTypedData({
      address: baseAddrA,
      ...baseTypedData,
      signature: baseSig
    });
    assert.equal(baseValid, true, 'verifyTypedData must validate base signature');

    // getViemAccount('tempo').signTypedData with different dynamic domain
    const tempoAccount = await mockA.getViemAccount('tempo');
    assert.equal(tempoAccount.address, tempoAddrA);
    const tempoTypedData = makeEip3009TypedData(tempoAddrA, {
      domainName: 'Tempo Smoke Domain',
      domainVersion: '1',
      chainId: 4217,
      verifyingContract: '0x0000000000000000000000000000000000000000'
    });
    const tempoSig = await tempoAccount.signTypedData(tempoTypedData);
    const tempoValid = await verifyTypedData({
      address: tempoAddrA,
      ...tempoTypedData,
      signature: tempoSig
    });
    assert.equal(tempoValid, true, 'verifyTypedData must validate tempo LocalAccount signature');
  });

  test('fails closed with SIGNER_UNCONFIGURED on unconfigured rails', async () => {
    const baseOnly = createMockSignerProvider({ configuredRails: ['base'] });
    assert.equal(baseOnly.isConfigured('base'), true);
    assert.equal(baseOnly.isConfigured('tempo'), false);

    const baseAddr = await baseOnly.getAddress('base');
    assert.match(baseAddr, /^0x[0-9a-fA-F]{40}$/);

    await assert.rejects(
      () => baseOnly.getAddress('tempo'),
      (err) => err instanceof SignerError && err.code === 'SIGNER_UNCONFIGURED'
    );
    await assert.rejects(
      () => baseOnly.getViemAccount('tempo'),
      (err) => err instanceof SignerError && err.code === 'SIGNER_UNCONFIGURED'
    );
    await assert.rejects(
      () => baseOnly.signTypedData('tempo', makeEip3009TypedData(baseAddr)),
      (err) => err instanceof SignerError && err.code === 'SIGNER_UNCONFIGURED'
    );
  });
});

// ─── 4. PrivySignerProvider fail-closed & rail isolation ──────────────────────

describe('4. PrivySignerProvider fail-closed & rail isolation', () => {
  test('construction is strictly synchronous with zero SDK calls', () => {
    let sdkTouched = false;
    const throwingClient = {
      wallets() {
        sdkTouched = true;
        throw new Error('should not be called during construction');
      }
    };
    const provider = createPrivySignerProvider(
      {
        appId: 'test-app-id',
        appSecret: 'test-app-secret',
        authorizationKey: '',
        baseWalletId: 'wallet-base-1',
        tempoWalletId: 'wallet-tempo-1',
        timeoutMs: 5_000
      },
      {
        client: throwingClient,
        createViemAccountImpl: () => {
          sdkTouched = true;
          throw new Error('should not be called during construction');
        }
      }
    );
    assert.equal(sdkTouched, false);
    assert.equal(provider.name, 'privy');
    assert.equal(provider.isConfigured('base'), true);
    assert.equal(provider.isConfigured('tempo'), true);
  });

  test('fails closed with SIGNER_UNCONFIGURED when appId, appSecret, or rail walletId is missing/whitespace', async () => {
    let walletGetCalls = 0;
    const fakeClient = {
      wallets: () => ({
        get: async () => {
          walletGetCalls++;
          return { id: 'w', address: '0x85bdb78ad4c39565f767da6733a071f86baedb6b', chain_type: 'ethereum' };
        }
      })
    };

    const unconfiguredCases = [
      { appId: '', appSecret: 'sec', baseWalletId: 'wb', tempoWalletId: 'wt' },
      { appId: '   ', appSecret: 'sec', baseWalletId: 'wb', tempoWalletId: 'wt' },
      { appId: 'app', appSecret: '', baseWalletId: 'wb', tempoWalletId: 'wt' },
      { appId: 'app', appSecret: '   ', baseWalletId: 'wb', tempoWalletId: 'wt' },
      { appId: 'app', appSecret: 'sec', baseWalletId: '', tempoWalletId: '' },
      { appId: 'app', appSecret: 'sec', baseWalletId: '   ', tempoWalletId: '   ' }
    ];

    for (const cfg of unconfiguredCases) {
      const provider = createPrivySignerProvider(
        { ...cfg, authorizationKey: '', timeoutMs: 5_000 },
        { client: fakeClient }
      );
      for (const rail of ['base', 'tempo']) {
        assert.equal(provider.isConfigured(rail), false);
        await assert.rejects(
          () => provider.getAddress(rail),
          (err) => err instanceof SignerError && err.code === 'SIGNER_UNCONFIGURED'
        );
        await assert.rejects(
          () => provider.getViemAccount(rail),
          (err) => err instanceof SignerError && err.code === 'SIGNER_UNCONFIGURED'
        );
        await assert.rejects(
          () =>
            provider.signTypedData(
              rail,
              makeEip3009TypedData('0x85BdB78Ad4C39565F767da6733a071F86BAEDb6b')
            ),
          (err) => err instanceof SignerError && err.code === 'SIGNER_UNCONFIGURED'
        );
      }
    }
    assert.equal(walletGetCalls, 0, 'unconfigured rails must never call Privy SDK');
  });

  test('isolates rails: Base-only config works for base and fails closed on tempo with zero fallback', async () => {
    const requestedIds = [];
    const mockAccount = await createMockSignerProvider({ seed: 'base-isolation' }).getViemAccount('base');
    const fakeClient = {
      wallets: () => ({
        get: async (id) => {
          requestedIds.push(id);
          return { id, address: mockAccount.address.toLowerCase(), chain_type: 'ethereum' };
        }
      })
    };

    const provider = createPrivySignerProvider(
      {
        appId: 'test-app-id',
        appSecret: 'test-app-secret',
        authorizationKey: '',
        baseWalletId: 'wallet-base-only',
        tempoWalletId: '',
        timeoutMs: 5_000
      },
      {
        client: fakeClient,
        createViemAccountImpl: () => mockAccount
      }
    );

    assert.equal(provider.isConfigured('base'), true);
    assert.equal(provider.isConfigured('tempo'), false);

    const baseAddr = await provider.getAddress('base');
    assert.equal(baseAddr, mockAccount.address);
    assert.deepEqual(requestedIds, ['wallet-base-only']);

    await assert.rejects(
      () => provider.getAddress('tempo'),
      (err) => err instanceof SignerError && err.code === 'SIGNER_UNCONFIGURED'
    );
    await assert.rejects(
      () => provider.getViemAccount('tempo'),
      (err) => err instanceof SignerError && err.code === 'SIGNER_UNCONFIGURED'
    );
    assert.deepEqual(requestedIds, ['wallet-base-only'], 'tempo must never fall back to base wallet');
  });
});

// ─── 5. Lazy address resolution, deduplication, caching, & validation ─────────

describe('5. PrivySignerProvider lazy address resolution & caching', () => {
  test('deduplicates concurrent getAddress calls and caches resolved checksummed address', async () => {
    let calls = 0;
    const expected = '0x85BdB78Ad4C39565F767da6733a071F86BAEDb6b';
    const fakeClient = {
      wallets: () => ({
        get: async (walletId) => {
          calls++;
          assert.equal(walletId, 'wallet-base-cache');
          await new Promise((r) => setTimeout(r, 20));
          return { id: walletId, address: expected.toLowerCase(), chain_type: 'ethereum' };
        }
      })
    };

    const provider = createPrivySignerProvider(
      {
        appId: 'test-app-id',
        appSecret: 'test-app-secret',
        authorizationKey: '',
        baseWalletId: 'wallet-base-cache',
        tempoWalletId: '',
        timeoutMs: 5_000
      },
      { client: fakeClient }
    );

    const [a1, a2, a3] = await Promise.all([
      provider.getAddress('base'),
      provider.getAddress('base'),
      provider.getAddress('base')
    ]);
    assert.equal(calls, 1, 'concurrent calls must share a single in-flight lookup');
    assert.equal(a1, expected);
    assert.equal(a2, expected);
    assert.equal(a3, expected);

    const a4 = await provider.getAddress('base');
    assert.equal(a4, expected);
    assert.equal(calls, 1, 'subsequent calls must hit the address cache');
  });

  test('does NOT cache rejected wallet lookups so transient failures recover on retry', async () => {
    let calls = 0;
    const expected = '0x85BdB78Ad4C39565F767da6733a071F86BAEDb6b';
    const fakeClient = {
      wallets: () => ({
        get: async () => {
          calls++;
          if (calls === 1) {
            throw new Error('transient 503 from privy');
          }
          return { id: 'wallet-base-retry', address: expected, chain_type: 'ethereum' };
        }
      })
    };

    const provider = createPrivySignerProvider(
      {
        appId: 'test-app-id',
        appSecret: 'test-app-secret',
        authorizationKey: '',
        baseWalletId: 'wallet-base-retry',
        tempoWalletId: '',
        timeoutMs: 5_000
      },
      { client: fakeClient }
    );

    await assert.rejects(
      () => provider.getAddress('base'),
      (err) => err instanceof SignerError && err.code === 'SIGNER_FAILED'
    );
    const recovered = await provider.getAddress('base');
    assert.equal(recovered, expected);
    assert.equal(calls, 2);
  });

  test('rejects non-ethereum chain_type and malformed EVM addresses with INVALID_WALLET (and does not cache)', async () => {
    let calls = 0;
    const responses = [
      { id: 'w1', address: '0x85BdB78Ad4C39565F767da6733a071F86BAEDb6b', chain_type: 'solana' },
      { id: 'w1', address: 'not-an-evm-address', chain_type: 'ethereum' },
      { id: 'w1', address: '0x1234', chain_type: 'ethereum' },
      { id: 'w1', address: '0x85BdB78Ad4C39565F767da6733a071F86BAEDb6b', chain_type: 'ethereum' }
    ];
    const fakeClient = {
      wallets: () => ({
        get: async () => responses[calls++]
      })
    };

    const provider = createPrivySignerProvider(
      {
        appId: 'test-app-id',
        appSecret: 'test-app-secret',
        authorizationKey: '',
        baseWalletId: 'w1',
        tempoWalletId: '',
        timeoutMs: 5_000
      },
      { client: fakeClient }
    );

    for (let i = 0; i < 3; i++) {
      await assert.rejects(
        () => provider.getAddress('base'),
        (err) => err instanceof SignerError && err.code === 'INVALID_WALLET'
      );
    }
    const valid = await provider.getAddress('base');
    assert.equal(valid, '0x85BdB78Ad4C39565F767da6733a071F86BAEDb6b');
    assert.equal(calls, 4);
  });
});

// ─── 6. Signing, authorizationContext, timeouts, & error sanitization ─────────

describe('6. PrivySignerProvider signing, authorizationContext, timeout, & sanitization', () => {
  test('normalizePrivyAuthorizationKey trims, unescapes newlines, strips PEM headers for @privy-io/node, and returns undefined when blank', () => {
    const key = makeSyntheticP256Key();
    assert.equal(normalizePrivyAuthorizationKey(''), undefined);
    assert.equal(normalizePrivyAuthorizationKey('   \t\n  '), undefined);
    assert.equal(
      normalizePrivyAuthorizationKey('  wallet-auth:test-key-body  '),
      'wallet-auth:test-key-body'
    );
    assert.equal(
      normalizePrivyAuthorizationKey('  line1\\nline2\\r\\nline3  '),
      'line1\nline2\nline3'
    );
    assert.equal(normalizePrivyAuthorizationKey(key.pem), key.derB64);
    assert.equal(normalizePrivyAuthorizationKey(key.escapedPem), key.derB64);

    // Real @privy-io/node signature generation accepts normalized output for all key formats
    const samplePayload = new TextEncoder().encode('402index-auth-sig-smoke');
    for (const candidate of [key.walletAuth, key.derB64, key.pem, key.escapedPem]) {
      const normalized = normalizePrivyAuthorizationKey(candidate);
      assert.ok(normalized, 'expected normalized key');
      const sig = generateAuthorizationSignature({
        authorizationPrivateKey: normalized,
        input: samplePayload
      });
      assert.equal(typeof sig, 'string');
      assert.ok(sig.length > 20);
    }
  });

  test('passes normalized authorizationContext when set and omits it completely when blank', async () => {
    const key = makeSyntheticP256Key();
    const mockAccount = await createMockSignerProvider({ seed: 'auth-ctx-test' }).getViemAccount('base');
    const capturedOpts = [];

    const makeProvider = (authorizationKey) =>
      createPrivySignerProvider(
        {
          appId: 'test-app-id',
          appSecret: 'test-app-secret',
          authorizationKey,
          baseWalletId: 'wallet-base-auth',
          tempoWalletId: '',
          timeoutMs: 5_000
        },
        {
          client: {
            wallets: () => ({
              get: async () => ({
                id: 'wallet-base-auth',
                address: mockAccount.address,
                chain_type: 'ethereum'
              })
            })
          },
          createViemAccountImpl: (_client, opts) => {
            capturedOpts.push(opts);
            return mockAccount;
          }
        }
      );

    // Blank/whitespace authorizationKey -> authorizationContext omitted
    const pBlank = makeProvider('   ');
    const acctBlank = await pBlank.getViemAccount('base');
    assert.equal(acctBlank.address, mockAccount.address);
    assert.equal(capturedOpts.length, 1);
    assert.equal('authorizationContext' in capturedOpts[0], false);
    assert.equal(capturedOpts[0].authorizationContext, undefined);

    // Configured authorizationKey -> normalized authorizationContext passed, and cached across signTypedData
    const pWithKey = makeProvider(`  ${key.escapedPem}  `);
    const typedData = makeEip3009TypedData(mockAccount.address, {
      domainName: 'Dynamic EIP712 Token',
      chainId: 8453
    });
    const sig = await pWithKey.signTypedData('base', typedData);
    assert.equal(capturedOpts.length, 2);
    assert.deepEqual(capturedOpts[1].authorizationContext, {
      authorization_private_keys: [key.derB64]
    });

    const verified = await verifyTypedData({
      address: mockAccount.address,
      ...typedData,
      signature: sig
    });
    assert.equal(verified, true);

    // Second call reuses cached LocalAccount (no extra createViemAccountImpl call)
    await pWithKey.signTypedData('base', typedData);
    assert.equal(capturedOpts.length, 2);
  });

  test('integrates with real @privy-io/node/viem createViemAccount for bigint EIP-712 signing and authorization_context', async () => {
    const key = makeSyntheticP256Key();
    const backingAccount = await createMockSignerProvider({ seed: 'real-viem-account-bridge' }).getViemAccount('base');
    const rpcCalls = [];

    const fakeClient = {
      wallets: () => ({
        get: async (walletId) => ({
          id: walletId,
          address: backingAccount.address,
          chain_type: 'ethereum'
        }),
        ethereum: () => ({
          signTypedData: async (walletId, req) => {
            rpcCalls.push({ walletId, req });
            // Re-sign the original typed data via backingAccount to verify end-to-end return plumbing
            const sig = await backingAccount.signTypedData(typedData);
            return { signature: sig };
          }
        })
      })
    };

    const provider = createPrivySignerProvider(
      {
        appId: 'test-app-id',
        appSecret: 'test-app-secret',
        authorizationKey: key.walletAuth,
        baseWalletId: 'wallet-real-viem-1',
        tempoWalletId: '',
        timeoutMs: 5_000
      },
      { client: fakeClient }
    );

    const typedData = makeEip3009TypedData(backingAccount.address, {
      domainName: 'Arbitrary Token',
      chainId: 8453
    });
    const sig = await provider.signTypedData('base', typedData);
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].walletId, 'wallet-real-viem-1');
    assert.deepEqual(rpcCalls[0].req.authorization_context, {
      authorization_private_keys: [key.walletAuth]
    });
    assert.equal(rpcCalls[0].req.params.typed_data.domain.name, 'Arbitrary Token');
    assert.equal(rpcCalls[0].req.params.typed_data.primary_type, 'TransferWithAuthorization');
    // @privy-io/node/viem converts bigint values to hex strings for Privy wire JSON
    assert.equal(rpcCalls[0].req.params.typed_data.message.value, '0x2710');

    const verified = await verifyTypedData({
      address: backingAccount.address,
      ...typedData,
      signature: sig
    });
    assert.equal(verified, true);
  });

  test('rejects hung wallets().get and hung signing calls with SIGNER_TIMEOUT without leaking timers', async () => {
    const expectedAddr = '0x85BdB78Ad4C39565F767da6733a071F86BAEDb6b';

    // Hung wallets().get
    const hungWalletProvider = createPrivySignerProvider(
      {
        appId: 'test-app-id',
        appSecret: 'test-app-secret',
        authorizationKey: '',
        baseWalletId: 'wallet-hung-get',
        tempoWalletId: '',
        timeoutMs: 40
      },
      {
        client: {
          wallets: () => ({
            get: () => new Promise(() => {})
          })
        }
      }
    );

    const t0 = Date.now();
    await assert.rejects(
      () => hungWalletProvider.getAddress('base'),
      (err) => err instanceof SignerError && err.code === 'SIGNER_TIMEOUT'
    );
    assert.ok(Date.now() - t0 < 1000, 'wallet lookup timeout must settle promptly');

    // Hung signTypedData & signMessage
    const hungSignProvider = createPrivySignerProvider(
      {
        appId: 'test-app-id',
        appSecret: 'test-app-secret',
        authorizationKey: '',
        baseWalletId: 'wallet-hung-sign',
        tempoWalletId: '',
        timeoutMs: 40
      },
      {
        client: {
          wallets: () => ({
            get: async () => ({
              id: 'wallet-hung-sign',
              address: expectedAddr,
              chain_type: 'ethereum'
            })
          })
        },
        createViemAccountImpl: () => ({
          address: expectedAddr,
          type: 'local',
          source: 'custom',
          publicKey: `0x${'04'.padEnd(130, '0')}`,
          sign: () => new Promise(() => {}),
          signMessage: () => new Promise(() => {}),
          signTransaction: () => new Promise(() => {}),
          signTypedData: () => new Promise(() => {})
        })
      }
    );

    const t1 = Date.now();
    await assert.rejects(
      () => hungSignProvider.signTypedData('base', makeEip3009TypedData(expectedAddr)),
      (err) => err instanceof SignerError && err.code === 'SIGNER_TIMEOUT'
    );
    assert.ok(Date.now() - t1 < 1000, 'signTypedData timeout must settle promptly');

    const account = await hungSignProvider.getViemAccount('base');
    await assert.rejects(
      () => account.signMessage({ message: 'hello' }),
      (err) => err instanceof SignerError && err.code === 'SIGNER_TIMEOUT'
    );
    await assert.rejects(
      () => account.sign({ hash: `0x${'22'.repeat(32)}` }),
      (err) => err instanceof SignerError && err.code === 'SIGNER_TIMEOUT'
    );
  });

  test('sanitizes upstream SDK errors containing Privy secrets before throwing SIGNER_FAILED', async () => {
    const key = makeSyntheticP256Key();
    const appId = 'test-privy-app-id';
    const appSecret = 'test-privy-secret-never-leak';
    const basicToken = Buffer.from(`${appId}:${appSecret}`, 'utf8').toString('base64');
    const expectedAddr = '0x85BdB78Ad4C39565F767da6733a071F86BAEDb6b';

    const leakMessage =
      `HTTP 401 Authorization: Basic ${basicToken}; ` +
      `appSecret=${appSecret}; ` +
      `authKey=${key.walletAuth}; ` +
      `rawBody=${key.derB64}; ` +
      `privy-authorization-signature: leaked-sig-token-999`;

    const provider = createPrivySignerProvider(
      {
        appId,
        appSecret,
        authorizationKey: key.walletAuth,
        baseWalletId: 'wallet-leak-test',
        tempoWalletId: '',
        timeoutMs: 5_000
      },
      {
        client: {
          wallets: () => ({
            get: async () => ({
              id: 'wallet-leak-test',
              address: expectedAddr,
              chain_type: 'ethereum'
            })
          })
        },
        createViemAccountImpl: () => ({
          address: expectedAddr,
          type: 'local',
          source: 'custom',
          publicKey: `0x${'04'.padEnd(130, '0')}`,
          signMessage: async () => {
            throw new Error(leakMessage);
          },
          signTransaction: async () => {
            throw new Error(leakMessage);
          },
          signTypedData: async () => {
            throw new Error(leakMessage);
          }
        })
      }
    );

    let caught;
    try {
      await provider.signTypedData('base', makeEip3009TypedData(expectedAddr));
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof SignerError, 'expected SignerError');
    assert.equal(caught.code, 'SIGNER_FAILED');
    for (const secret of [
      appSecret,
      basicToken,
      key.walletAuth,
      key.derB64,
      'leaked-sig-token-999'
    ]) {
      assert.equal(
        caught.message.includes(secret),
        false,
        `caught error message must not leak "${secret.slice(0, 20)}..."`
      );
    }
    assert.ok(caught.message.includes('[REDACTED]'));
  });
});
