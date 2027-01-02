import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, custom, keccak256, parseSignature } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { tempo as tempoChain } from 'viem/tempo/chains';
import { Transaction as ViemTempoTransaction } from 'viem/tempo';
import { Credential as MppxCredential } from 'mppx';

import { parseMppChallenges } from '../dist/challenge.js';
import { createMockSignerProvider } from '../dist/settlement/signer.js';
import { createPrivySignerProvider } from '../dist/settlement/privy-signer.js';
import {
  TEMPO_CHAIN_ID,
  TEMPO_USDC_E_ADDRESS,
  createMppTempoSettlement,
  deriveCanonicalTempoPullTxHash
} from '../dist/settlement/mpp-tempo.js';

const VALID_PAY_TO = '0x85BdB78Ad4C39565F767da6733a071F86BAEDb6b';
const TX_HASH_PUSH = `0x${'c3'.repeat(32)}`;
const FUTURE_ISO = '2099-01-01T00:00:00.000Z';

function b64UrlJson(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function makeMppHeader(overrides = {}) {
  const methodDetails = {
    chainId: overrides.chainId ?? TEMPO_CHAIN_ID,
    ...('feePayer' in overrides ? { feePayer: overrides.feePayer } : {}),
    ...(overrides.supportedModes ? { supportedModes: overrides.supportedModes } : {})
  };
  const reqObj = {
    amount: overrides.amount ?? '15000',
    currency: overrides.currency ?? TEMPO_USDC_E_ADDRESS,
    recipient: overrides.recipient ?? VALID_PAY_TO,
    methodDetails
  };
  const requestB64 = b64UrlJson(reqObj);
  const parts = [
    `id="${overrides.id ?? 'chg-tempo-proof-1'}"`,
    `realm="${overrides.realm ?? 'parallelmpp.dev'}"`,
    'method="tempo"',
    'intent="charge"',
    `request="${requestB64}"`,
    `expires="${overrides.expires ?? FUTURE_ISO}"`
  ];
  return `Payment ${parts.join(', ')}`;
}

// Offline mock Tempo viem client (zero network) supporting both pull and push modes.
function createOfflineTempoClient({ pushTxHash = TX_HASH_PUSH } = {}) {
  const rpcCalls = [];
  const client = createClient({
    chain: tempoChain,
    transport: custom({
      async request({ method, params }) {
        rpcCalls.push({ method, params });
        switch (method) {
          case 'eth_chainId':
            return `0x${TEMPO_CHAIN_ID.toString(16)}`;
          case 'eth_blockNumber':
            return '0x100';
          case 'eth_getBlockByNumber':
            return {
              number: '0x100',
              hash: `0x${'11'.repeat(32)}`,
              baseFeePerGas: '0x3b9aca00',
              timestamp: '0x67000000',
              gasLimit: '0x1c9c380',
              transactions: []
            };
          case 'eth_maxPriorityFeePerGas':
            return '0x3b9aca00';
          case 'eth_gasPrice':
            return '0x77359400';
          case 'eth_estimateGas':
            return '0x186a0';
          case 'eth_getTransactionCount':
            return '0x0';
          case 'eth_call':
            return `0x${'00'.repeat(32)}`;
          case 'eth_sendRawTransactionSync':
            return {
              transactionHash: pushTxHash,
              status: '0x1',
              blockNumber: '0x101',
              blockHash: `0x${'22'.repeat(32)}`,
              logs: []
            };
          case 'eth_sendRawTransaction':
            return pushTxHash;
          case 'eth_getTransactionReceipt':
            return {
              transactionHash: pushTxHash,
              status: '0x1',
              blockNumber: '0x101',
              blockHash: `0x${'22'.repeat(32)}`,
              logs: []
            };
          default:
            throw new Error(`Unexpected offline Tempo RPC method: ${method}`);
        }
      }
    })
  });
  return { client, rpcCalls };
}

describe('Issue #697: Tempo MPP pull-mode canonical keccak256(signedTx) upstream_payment_proof', () => {
  test('derives txHash === keccak256(cred.payload.signature) for non-sponsored pull mode (feePayer omitted and feePayer: false)', async () => {
    const signer = createMockSignerProvider({ seed: 'mpp-tempo-pull-proof' });
    const { client: tempoClient } = createOfflineTempoClient();
    const adapter = createMppTempoSettlement({ signer, tempoClient });

    for (const [label, header] of [
      ['feePayer omitted', makeMppHeader({ id: 'chg-omitted', amount: '15000' })],
      ['feePayer: false', makeMppHeader({ id: 'chg-false', amount: '16000', feePayer: false })]
    ]) {
      const [req] = parseMppChallenges(header);
      assert.ok(req, `expected parsed MPP challenge for ${label}`);

      const settled = await adapter.pay(req, { maxSats: 0, maxUsd: 0.1 });
      const cred = MppxCredential.deserialize(settled.proof);
      assert.equal(cred.payload.type, 'transaction', `${label} must execute in pull mode`);
      assert.match(cred.payload.signature, /^0x76(?:[0-9a-fA-F]{2})+$/, `${label} must produce canonical 0x76 envelope`);
      assert.equal(
        settled.txHash,
        keccak256(cred.payload.signature),
        `${label} must derive txHash === keccak256(cred.payload.signature)`
      );
    }
  });

  test('derives txHash === keccak256(cred.payload.signature) with createPrivySignerProvider 0x76 signSecp256k1 bridge on non-sponsored pull', async () => {
    const localKeyAccount = privateKeyToAccount(`0x${'44'.repeat(32)}`);
    const privyCalls = { signSecp256k1: 0, signTransaction: 0 };

    const fakePrivyClient = {
      wallets() {
        return {
          async get(walletId) {
            return { id: walletId, address: localKeyAccount.address, chain_type: 'ethereum' };
          },
          ethereum() {
            return {
              async signSecp256k1(_walletId, body) {
                privyCalls.signSecp256k1 += 1;
                const signature = await localKeyAccount.sign({ hash: body.params.hash });
                return { signature };
              },
              async signTransaction() {
                privyCalls.signTransaction += 1;
                throw new Error('Privy signTransaction must NOT be called for Tempo 0x76 bridge');
              }
            };
          }
        };
      }
    };

    const privySigner = createPrivySignerProvider(
      {
        appId: 'test-privy-app-id',
        appSecret: 'test-privy-app-secret',
        authorizationKey: 'wallet-auth:test-synthetic-auth-key',
        baseWalletId: '',
        tempoWalletId: 'wallet-tempo-pull-proof',
        timeoutMs: 10_000
      },
      { client: fakePrivyClient }
    );

    const { client: tempoClient } = createOfflineTempoClient();
    const adapter = createMppTempoSettlement({ signer: privySigner, tempoClient });

    const [req] = parseMppChallenges(makeMppHeader({ id: 'chg-privy-pull', amount: '12000', feePayer: false }));
    const settled = await adapter.pay(req, { maxSats: 0, maxUsd: 0.1 });

    assert.equal(privyCalls.signSecp256k1, 1);
    assert.equal(privyCalls.signTransaction, 0);

    const cred = MppxCredential.deserialize(settled.proof);
    assert.equal(cred.payload.type, 'transaction');
    assert.match(cred.payload.signature, /^0x76(?:[0-9a-fA-F]{2})+$/);
    assert.equal(settled.txHash, keccak256(cred.payload.signature));
  });

  test('leaves txHash undefined on gas-sponsored pull for any truthy feePayer (true, address string, object)', async () => {
    const signer = createMockSignerProvider({ seed: 'mpp-tempo-sponsored' });
    const { client: tempoClient } = createOfflineTempoClient();
    const adapter = createMppTempoSettlement({ signer, tempoClient });

    const sponsoredCases = [
      ['feePayer: true', true],
      ['feePayer: address string', VALID_PAY_TO],
      ['feePayer: object', { url: 'https://sponsor.example' }]
    ];

    for (const [label, feePayer] of sponsoredCases) {
      const [req] = parseMppChallenges(makeMppHeader({ id: `chg-sp-${label}`, amount: '15000', feePayer }));
      const settled = await adapter.pay(req, { maxSats: 0, maxUsd: 0.1 });
      const cred = MppxCredential.deserialize(settled.proof);
      assert.equal(cred.payload.type, 'transaction', `${label} must execute in pull mode`);
      assert.equal(settled.txHash, undefined, `${label} must leave txHash undefined`);
      assert.equal('txHash' in settled, false, `${label} must omit txHash property`);
    }
  });

  test('preserves push-mode { type: "hash", hash } behavior unchanged', async () => {
    const signer = createMockSignerProvider({ seed: 'mpp-tempo-push-proof' });
    const { client: tempoClient } = createOfflineTempoClient({ pushTxHash: TX_HASH_PUSH });
    const adapter = createMppTempoSettlement({ signer, tempoClient });

    const [req] = parseMppChallenges(
      makeMppHeader({
        id: 'chg-push-1',
        amount: '12000',
        feePayer: false,
        supportedModes: ['push']
      })
    );
    const settled = await adapter.pay(req, { maxSats: 0, maxUsd: 0.1 });
    const cred = MppxCredential.deserialize(settled.proof);
    assert.equal(cred.payload.type, 'hash');
    assert.equal(cred.payload.hash, TX_HASH_PUSH);
    assert.equal(settled.txHash, TX_HASH_PUSH);
  });

  test('deriveCanonicalTempoPullTxHash validates canonical signed 0x76 envelopes and fails closed on malformed or non-canonical inputs', async () => {
    const localAccount = privateKeyToAccount(`0x${'55'.repeat(32)}`);
    const txBase = {
      type: 'tempo',
      chainId: TEMPO_CHAIN_ID,
      calls: [{ to: TEMPO_USDC_E_ADDRESS, value: 0n, data: '0x' }],
      nonce: 0n,
      gas: 100_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n
    };

    const unsigned0x76 = await ViemTempoTransaction.serialize(txBase);
    const senderSig = parseSignature(await localAccount.sign({ hash: keccak256(unsigned0x76) }));
    const validSigned0x76 = await ViemTempoTransaction.serialize(txBase, senderSig);
    const signedWithFeePayerNull = await ViemTempoTransaction.serialize(
      { ...txBase, feePayerSignature: null },
      senderSig
    );

    // Valid canonical 0x76 envelope (including surrounding whitespace) derives exact keccak256
    assert.equal(await deriveCanonicalTempoPullTxHash(validSigned0x76), keccak256(validSigned0x76));
    assert.equal(await deriveCanonicalTempoPullTxHash(`  ${validSigned0x76}  `), keccak256(validSigned0x76));

    // Obtain a real 0x78 fee-payer magic envelope from mppx with feePayer: true
    const signer = createMockSignerProvider({ seed: 'mpp-tempo-0x78-envelope' });
    const { client: tempoClient } = createOfflineTempoClient();
    const adapter = createMppTempoSettlement({ signer, tempoClient });
    const [sponsoredReq] = parseMppChallenges(makeMppHeader({ id: 'chg-0x78', feePayer: true }));
    const sponsoredSettled = await adapter.pay(sponsoredReq, { maxSats: 0, maxUsd: 0.1 });
    const sponsoredCred = MppxCredential.deserialize(sponsoredSettled.proof);
    const envelope0x78 = sponsoredCred.payload.signature;
    assert.match(envelope0x78, /^0x78(?:[0-9a-fA-F]{2})+$/);

    const senderNoPrefix = localAccount.address.slice(2).toLowerCase();
    const invalidInputs = [
      ['null', null],
      ['undefined', undefined],
      ['number', 12345],
      ['object', { hex: validSigned0x76 }],
      ['empty string', ''],
      ['0x', '0x'],
      ['bare 0x76', '0x76'],
      ['odd-length hex', `${validSigned0x76}0`],
      ['non-hex characters', '0x76zzzz'],
      ['0x78 fee-payer magic envelope', envelope0x78],
      ['0x76 with feePayerSignature: null', signedWithFeePayerNull],
      ['unsigned 0x76', unsigned0x76],
      ['0x76 with appended 00 trailing byte', `${validSigned0x76}00`],
      ['0x76 with appended sender || 0xfeefeefeefee', `${validSigned0x76}${senderNoPrefix}feefeefeefee`]
    ];

    for (const [label, badInput] of invalidInputs) {
      assert.equal(
        await deriveCanonicalTempoPullTxHash(badInput),
        undefined,
        `deriveCanonicalTempoPullTxHash must reject ${label}`
      );
    }
  });
});
