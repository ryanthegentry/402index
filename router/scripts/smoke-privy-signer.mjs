#!/usr/bin/env node
// Opt-in live smoke verification for PrivySignerProvider (Base + Tempo).
// NEVER run in CI or npm test. Never broadcasts any on-chain transaction.
// Signs only benign, zero-value, non-replayable smoke typed data and verifies
// every signature locally via viem's verifyTypedData.
import { randomBytes } from 'node:crypto';
import { verifyTypedData } from 'viem';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

async function loadCompiledModules() {
  try {
    const [configMod, signerMod, backupMod] = await Promise.all([
      import('../dist/config.js'),
      import('../dist/settlement/privy-signer.js'),
      import('../dist/backup.js')
    ]);
    return {
      loadPrivyConfig: configMod.loadPrivyConfig,
      createPrivySignerProvider: signerMod.createPrivySignerProvider,
      sanitizeBackupText: backupMod.sanitizeBackupText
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

function buildBenignSmokeTypedData(address, chainId) {
  return {
    domain: {
      name: '402index-smoke',
      version: '1',
      chainId,
      verifyingContract: ZERO_ADDRESS
    },
    types: {
      SmokeAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' }
      ]
    },
    primaryType: 'SmokeAuthorization',
    message: {
      from: address,
      to: ZERO_ADDRESS,
      value: 0n,
      validAfter: 0n,
      validBefore: 0n,
      nonce: `0x${randomBytes(32).toString('hex')}`
    }
  };
}

const { loadPrivyConfig, createPrivySignerProvider, sanitizeBackupText } =
  await loadCompiledModules();

const secretEnv = {
  PRIVY_APP_ID: process.env.PRIVY_APP_ID,
  PRIVY_APP_SECRET: process.env.PRIVY_APP_SECRET,
  PRIVY_AUTHORIZATION_KEY: process.env.PRIVY_AUTHORIZATION_KEY
};

try {
  const privyConfig = loadPrivyConfig(process.env);
  const signer = createPrivySignerProvider(privyConfig);

  if (!signer.isConfigured('base') || !signer.isConfigured('tempo')) {
    console.error(
      'Both Base and Tempo rails must be configured ' +
        '(PRIVY_APP_ID, PRIVY_APP_SECRET, PRIVY_BASE_WALLET_ID, PRIVY_TEMPO_WALLET_ID).'
    );
    process.exit(1);
  }

  // 1. Base rail: resolve address + signTypedData + local verifyTypedData
  const baseAddress = await signer.getAddress('base');
  const basePayload = buildBenignSmokeTypedData(baseAddress, 8453);
  const baseSig = await signer.signTypedData('base', basePayload);
  const baseVerified = await verifyTypedData({
    address: baseAddress,
    ...basePayload,
    signature: baseSig
  });
  if (!baseVerified) {
    throw new Error('Base smoke signature failed local verifyTypedData');
  }
  console.log(`Base smoke OK: address=${baseAddress} verified=true`);

  // 2. Tempo rail: resolve address + getViemAccount + account.signTypedData + local verifyTypedData
  const tempoAddress = await signer.getAddress('tempo');
  const tempoAccount = await signer.getViemAccount('tempo');
  if (tempoAccount.address !== tempoAddress) {
    throw new Error(
      `Tempo LocalAccount address mismatch (${tempoAccount.address} !== ${tempoAddress})`
    );
  }
  const tempoPayload = buildBenignSmokeTypedData(tempoAddress, 4217);
  const tempoSig = await tempoAccount.signTypedData(tempoPayload);
  const tempoVerified = await verifyTypedData({
    address: tempoAddress,
    ...tempoPayload,
    signature: tempoSig
  });
  if (!tempoVerified) {
    throw new Error('Tempo smoke signature failed local verifyTypedData');
  }
  console.log(`Tempo smoke OK: address=${tempoAddress} verified=true`);
} catch (err) {
  const safeMessage = sanitizeBackupText(
    err instanceof Error ? err.message : String(err),
    secretEnv
  );
  console.error(`Privy signer smoke failed: ${safeMessage}`);
  process.exit(1);
}
