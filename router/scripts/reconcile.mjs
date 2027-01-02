#!/usr/bin/env node
// Prints the loss ledger beside the live Breez-Spark wallet (or explicit
// --wallet-sats / WALLET_SATS override) and exits non-zero on any mismatch or
// unresolved in-flight row.
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRouterDb } from '../dist/db.js';
import { createLedger } from '../dist/ledger.js';
import { computeReconciliation } from '../dist/backfill.js';
import { createBreezSparkSettlement } from '../dist/settlement/breez-spark.js';
import { sanitizeBackupText } from '../dist/backup.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.ROUTER_DATA_DIR || join(__dirname, '..', 'data');
const baselineSats = Number(process.env.WALLET_BASELINE_SATS || 49875);

function parseWalletSatsOverride(argv, env) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--wallet-sats' && i + 1 < argv.length) {
      const n = Number(argv[i + 1]);
      if (!Number.isSafeInteger(n) || n < 0) {
        throw new Error('--wallet-sats must be a non-negative integer');
      }
      return n;
    }
    if (arg.startsWith('--wallet-sats=')) {
      const n = Number(arg.slice('--wallet-sats='.length));
      if (!Number.isSafeInteger(n) || n < 0) {
        throw new Error('--wallet-sats must be a non-negative integer');
      }
      return n;
    }
  }
  if (typeof env.WALLET_SATS === 'string' && env.WALLET_SATS.trim().length > 0) {
    const n = Number(env.WALLET_SATS.trim());
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new Error('WALLET_SATS must be a non-negative integer');
    }
    return n;
  }
  return null;
}

async function resolveWalletSats() {
  const override = parseWalletSatsOverride(process.argv.slice(2), process.env);
  if (override !== null) return override;

  const apiKey = (process.env.BREEZ_API_KEY ?? '').trim();
  const mnemonic = (process.env.BREEZ_MNEMONIC ?? '').trim();
  if (!apiKey || !mnemonic) {
    throw new Error('Set --wallet-sats / WALLET_SATS or configure BREEZ_API_KEY and BREEZ_MNEMONIC');
  }
  const storageDir = (process.env.BREEZ_STORAGE_DIR ?? '').trim() || join(dataDir, 'breez');
  const adapter = createBreezSparkSettlement({ apiKey, mnemonic, storageDir });
  try {
    const { balanceSats } = await adapter.getBalance();
    return balanceSats;
  } finally {
    await adapter.disconnect();
  }
}

const db = openRouterDb(dataDir);
try {
  const ledger = createLedger(db);
  const summary = ledger.summary();
  const unresolved = ledger.unresolved(Number(process.env.REDEEM_TIMEOUT_MS || 300_000));
  const walletSats = await resolveWalletSats();
  const rec = computeReconciliation({ ledgerSats: summary.totalSats, baselineSats, walletSats });

  console.log('== 402index loss ledger ==');
  console.log(`ledger outflow:   ${summary.totalSats} sats across ${summary.perRoute.reduce((n, r) => n + r.jobs, 0)} jobs`);
  console.log(`absorbed losses:  ${summary.lossSats} sats (loss rate ${(summary.lossRate * 100).toFixed(1)}%)`);
  for (const r of summary.perRoute) {
    console.log(`  ${r.route.padEnd(12)} jobs=${r.jobs} delivered=${r.delivered} lost=${r.lost} inFlight=${r.inFlight} sats=${r.sats} loss=${r.lossSats}`);
  }
  console.log('== wallet ==');
  console.log(`baseline ${baselineSats} − balance ${walletSats} = delta ${rec.walletDelta} sats`);
  console.log(rec.match ? 'RECONCILED to the sat.' : `MISMATCH: ledger ${rec.ledgerSats} vs wallet delta ${rec.walletDelta} (off by ${rec.discrepancy})`);
  if (unresolved.length > 0) {
    console.log(`UNRESOLVED in-flight rows past the redeem timeout: ${JSON.stringify(unresolved)}`);
  }
  process.exitCode = rec.match && unresolved.length === 0 ? 0 : 1;
} catch (err) {
  console.error(sanitizeBackupText(err?.message ?? String(err), process.env));
  process.exitCode = 1;
} finally {
  if (db.open) db.close();
}
