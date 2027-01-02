#!/usr/bin/env node
// Operator smoke & provisioning CLI for the Breez-Spark Lightning adapter.
// Usage:
//   node scripts/smoke-breez-spark.mjs --generate-mnemonic
//   node scripts/smoke-breez-spark.mjs --balance
//   node scripts/smoke-breez-spark.mjs --invoice <sats> [--description <text>]
//   node scripts/smoke-breez-spark.mjs --pay <bolt11> [--max-sats <n>]
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateMnemonic, english } from 'viem/accounts';
import { createBreezSparkSettlement } from '../dist/settlement/breez-spark.js';
import { decodeInvoice, paymentRequestFromInvoice } from '../dist/settlement/index.js';
import { sanitizeBackupText } from '../dist/backup.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_MAX_PAY_SATS = 1000;

function printUsage() {
  console.log(
    [
      'Usage:',
      '  node scripts/smoke-breez-spark.mjs --generate-mnemonic',
      '  node scripts/smoke-breez-spark.mjs --balance',
      '  node scripts/smoke-breez-spark.mjs --invoice <sats> [--description <text>]',
      '  node scripts/smoke-breez-spark.mjs --pay <bolt11> [--max-sats <n>]'
    ].join('\n')
  );
}

function parseArgs(argv) {
  let mode = null;
  let value = null;
  let description;
  let maxSats = DEFAULT_MAX_PAY_SATS;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--generate-mnemonic') {
      mode = 'generate-mnemonic';
    } else if (arg === '--balance') {
      mode = 'balance';
    } else if (arg === '--invoice') {
      mode = 'invoice';
      value = argv[++i];
    } else if (arg === '--pay') {
      mode = 'pay';
      value = argv[++i];
    } else if (arg === '--description') {
      description = argv[++i];
    } else if (arg === '--max-sats') {
      const parsed = Number(argv[++i]);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new Error('--max-sats must be a positive integer');
      }
      maxSats = parsed;
    } else if (arg === '--help' || arg === '-h') {
      mode = 'help';
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { mode, value, description, maxSats };
}

function buildAdapterFromEnv() {
  const apiKey = (process.env.BREEZ_API_KEY ?? '').trim();
  const mnemonic = (process.env.BREEZ_MNEMONIC ?? '').trim();
  if (!apiKey || !mnemonic) {
    throw new Error('BREEZ_API_KEY and BREEZ_MNEMONIC must be set in the environment');
  }
  const dataDir = process.env.ROUTER_DATA_DIR || join(__dirname, '..', 'data');
  const storageDir = (process.env.BREEZ_STORAGE_DIR ?? '').trim() || join(dataDir, 'breez');
  const maxFeeSats = process.env.BREEZ_MAX_FEE_SATS ? Number(process.env.BREEZ_MAX_FEE_SATS) : 15;
  const maxFeeBps = process.env.BREEZ_MAX_FEE_BPS ? Number(process.env.BREEZ_MAX_FEE_BPS) : 500;
  return createBreezSparkSettlement({
    apiKey,
    mnemonic,
    storageDir,
    maxFeeSats,
    maxFeeBps
  });
}

async function main() {
  const { mode, value, description, maxSats } = parseArgs(process.argv.slice(2));

  if (!mode || mode === 'help') {
    printUsage();
    process.exitCode = mode === 'help' ? 0 : 1;
    return;
  }

  if (mode === 'generate-mnemonic') {
    const mnemonic = generateMnemonic(english);
    console.log(mnemonic);
    console.error(
      'IMPORTANT: Save this mnemonic in 1Password and set it via Railway secret BREEZ_MNEMONIC. Never commit it or store it on container disk.'
    );
    return;
  }

  const adapter = buildAdapterFromEnv();
  try {
    if (mode === 'balance') {
      const result = await adapter.getBalance();
      console.log(JSON.stringify({ ok: true, adapter: 'breez-spark', balance_sats: result.balanceSats }));
      return;
    }

    if (mode === 'invoice') {
      const amountSats = Number(value);
      if (!Number.isSafeInteger(amountSats) || amountSats < 1) {
        throw new Error('--invoice requires a positive integer sat amount');
      }
      const inv = await adapter.createInvoice({ amountSats, description });
      console.log(
        JSON.stringify({
          ok: true,
          adapter: 'breez-spark',
          invoice: inv.invoice,
          amount_sats: inv.amountSats,
          payment_hash: inv.paymentHash,
          expires_at: inv.expiresAt,
          fee_sats: inv.feeSats
        })
      );
      return;
    }

    if (mode === 'pay') {
      if (!value || typeof value !== 'string') {
        throw new Error('--pay requires a BOLT11 invoice');
      }
      const decoded = decodeInvoice(value);
      const req = paymentRequestFromInvoice(value, '');
      const quotedFeeSats = await adapter.quoteFeeSats(req);
      const effectiveMaxSats = Math.min(maxSats, decoded.amountSats + quotedFeeSats);
      const settled = await adapter.pay(req, { maxSats: effectiveMaxSats });
      const actualHash = createHash('sha256')
        .update(Buffer.from(settled.preimage, 'hex'))
        .digest('hex');
      if (actualHash !== decoded.paymentHash) {
        throw new Error('Preimage verification failed: sha256(preimage) !== payment_hash');
      }
      console.log(
        JSON.stringify({
          ok: true,
          adapter: 'breez-spark',
          paid_sats: settled.paidSats,
          fee_sats: settled.feeSats,
          quoted_fee_sats: quotedFeeSats,
          preimage: settled.preimage,
          payment_hash: decoded.paymentHash,
          duration_ms: settled.durationMs
        })
      );
    }
  } finally {
    await adapter.disconnect();
  }
}

main().catch((err) => {
  console.error(sanitizeBackupText(err?.message ?? String(err), process.env));
  process.exitCode = 1;
});
