import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  canonicalJson,
  computePublicKeyId,
  hashInternal,
  hashLeaf,
  verifyReceiptProof,
} from '../src/verify-receipt.mjs'

const BIN_PATH = fileURLToPath(new URL('../bin/402index.mjs', import.meta.url))

function makeKeypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const publicKeyId = computePublicKeyId(publicKeyPem)
  return { privateKey, publicKey, publicKeyPem, publicKeyId }
}

function largestPowerOfTwoLessThan(n) {
  let k = 1
  while (k * 2 < n) k *= 2
  return k
}

function computeMth(leaves, start, end) {
  const len = end - start
  if (len === 1) return leaves[start]
  const k = largestPowerOfTwoLessThan(len)
  return hashInternal(computeMth(leaves, start, start + k), computeMth(leaves, start + k, end))
}

function buildAuditProof(leaves, leafIndex) {
  const topDown = []
  let start = 0
  let end = leaves.length
  while (end - start > 1) {
    const k = largestPowerOfTwoLessThan(end - start)
    if (leafIndex < start + k) {
      topDown.push({ position: 'right', hash: computeMth(leaves, start + k, end).toString('hex') })
      end = start + k
    } else {
      topDown.push({ position: 'left', hash: computeMth(leaves, start, start + k).toString('hex') })
      start = start + k
    }
  }
  return topDown.reverse()
}

function buildTreeProofs(treeSize, kp) {
  const payloads = []
  const leaves = []
  for (let i = 1; i <= treeSize; i++) {
    const payload = {
      buyer_vk_id: `vk_test_${i}`,
      charged_usd: 0.01 * i,
      delivered: true,
      latency_ms: 42 + i,
      ledger_id: i,
      loss_sats: 0,
      rail: 'l402',
      refund_reason: null,
      resolved_at: `2026-12-30T12:00:0${i % 10}Z`,
      service_id: `svc-${i}`,
      tool_schema_hash: '22'.repeat(32),
      upstream: 'https://api.example.com/v1/search',
      upstream_payment_proof: '33'.repeat(32),
    }
    payloads.push(payload)
    leaves.push(hashLeaf(canonicalJson(payload)))
  }
  const treeRoot = computeMth(leaves, 0, treeSize).toString('hex')
  const sth = canonicalJson({
    public_key_id: kp.publicKeyId,
    tree_root: treeRoot,
    tree_size: treeSize,
  })
  const signature = sign(null, Buffer.from(sth, 'utf8'), kp.privateKey).toString('base64')

  return payloads.map((payload, idx) => ({
    seq: idx + 1,
    tree_size: treeSize,
    payload,
    leaf_hash: leaves[idx].toString('hex'),
    tree_root: treeRoot,
    proof: buildAuditProof(leaves, idx),
    signature,
    public_key_id: kp.publicKeyId,
    public_key_pem: kp.publicKeyPem,
  }))
}

describe('verify-receipt offline RFC 6962 + Ed25519 STH verification', () => {
  it('verifies every leaf across tree_size = 1, 2, 3, 5, 6, 7', () => {
    const kp = makeKeypair()
    for (const size of [1, 2, 3, 5, 6, 7]) {
      const proofs = buildTreeProofs(size, kp)
      for (const proof of proofs) {
        const res = verifyReceiptProof(proof)
        assert.equal(res.valid, true, `tree_size=${size} seq=${proof.seq} failed: ${res.reason}`)
      }
    }
  })

  it('normalizes -0 to 0 in canonicalJson and sorts keys', () => {
    assert.equal(canonicalJson({ b: -0, a: 1 }), '{"a":1,"b":0}')
  })

  it('rejects tampered payload, swapped proof step, and non-canonical base64 signature', () => {
    const kp = makeKeypair()
    const proofs = buildTreeProofs(5, kp)
    const valid = proofs[2]
    assert.equal(verifyReceiptProof(valid).valid, true)

    // 1. Tampered payload
    const tampered = structuredClone(valid)
    tampered.payload.charged_usd = 999.99
    assert.equal(verifyReceiptProof(tampered).valid, false)

    // 2. Swapped proof step direction
    const swappedDir = structuredClone(valid)
    swappedDir.proof[0].position = swappedDir.proof[0].position === 'left' ? 'right' : 'left'
    assert.equal(verifyReceiptProof(swappedDir).valid, false)

    // 3. Swapped proof step order
    const swappedOrder = structuredClone(valid)
    assert.ok(swappedOrder.proof.length >= 2)
    ;[swappedOrder.proof[0], swappedOrder.proof[1]] = [swappedOrder.proof[1], swappedOrder.proof[0]]
    assert.equal(verifyReceiptProof(swappedOrder).valid, false)

    // 4. Non-canonical base64 signature (extra whitespace or trailing padding manipulation)
    const nonCanonSig = structuredClone(valid)
    nonCanonSig.signature = `${valid.signature}\n`
    assert.equal(verifyReceiptProof(nonCanonSig).valid, false)

    // 5. Wrong signature bytes
    const wrongSig = structuredClone(valid)
    const buf = Buffer.from(valid.signature, 'base64')
    buf[0] ^= 0xff
    wrongSig.signature = buf.toString('base64')
    assert.equal(verifyReceiptProof(wrongSig).valid, false)
  })

  it('enforces trust-anchor pinning via publicKeyId and publicKeyPem', () => {
    const kpA = makeKeypair()
    const kpB = makeKeypair()
    const proofA = buildTreeProofs(3, kpA)[1]

    // Matching publicKeyId
    assert.equal(verifyReceiptProof(proofA, { publicKeyId: kpA.publicKeyId }).valid, true)
    // Mismatched publicKeyId
    const mismatchId = verifyReceiptProof(proofA, { publicKeyId: kpB.publicKeyId })
    assert.equal(mismatchId.valid, false)

    // Matching publicKeyPem
    assert.equal(verifyReceiptProof(proofA, { publicKeyPem: kpA.publicKeyPem }).valid, true)
    // Mismatched publicKeyPem
    const mismatchPem = verifyReceiptProof(proofA, { publicKeyPem: kpB.publicKeyPem })
    assert.equal(mismatchPem.valid, false)

    // Both matching
    assert.equal(
      verifyReceiptProof(proofA, { publicKeyId: kpA.publicKeyId, publicKeyPem: kpA.publicKeyPem }).valid,
      true
    )

    // Conflicting publicKeyId vs publicKeyPem
    assert.equal(
      verifyReceiptProof(proofA, { publicKeyId: kpA.publicKeyId, publicKeyPem: kpB.publicKeyPem }).valid,
      false
    )
  })

  it('supports offline --file and stdin (-) verification via CLI without auth', (t) => {
    const kp = makeKeypair()
    const kpOther = makeKeypair()
    const proof = buildTreeProofs(3, kp)[0]
    const dir = mkdtempSync(join(tmpdir(), 'cli-verify-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const proofFile = join(dir, 'proof.json')
    const pubFile = join(dir, 'pub.pem')
    const otherPubFile = join(dir, 'other.pem')
    writeFileSync(proofFile, JSON.stringify(proof), 'utf8')
    writeFileSync(pubFile, kp.publicKeyPem, 'utf8')
    writeFileSync(otherPubFile, kpOther.publicKeyPem, 'utf8')

    // Offline --file with empty HOME (no credentials!)
    const env = { ...process.env, HOME: dir }
    delete env.INDEX402_API_KEY

    const okFile = spawnSync(process.execPath, [
      BIN_PATH, 'verify-receipt', '--file', proofFile, '--public-key-id', kp.publicKeyId, '--pubkey', pubFile,
    ], { encoding: 'utf8', env })
    assert.equal(okFile.status, 0, `expected exit 0, stderr: ${okFile.stderr}`)
    const out1 = JSON.parse(okFile.stdout)
    assert.equal(out1.valid, true)

    // Offline stdin (-)
    const okStdin = spawnSync(process.execPath, [
      BIN_PATH, 'verify-receipt', '--file', '-',
    ], { input: JSON.stringify(proof), encoding: 'utf8', env })
    assert.equal(okStdin.status, 0, `expected exit 0, stderr: ${okStdin.stderr}`)
    assert.equal(JSON.parse(okStdin.stdout).valid, true)

    // Wrong pinned --pubkey must exit non-zero with valid:false JSON on stdout
    const badPin = spawnSync(process.execPath, [
      BIN_PATH, 'verify-receipt', '--file', proofFile, '--pubkey', otherPubFile,
    ], { encoding: 'utf8', env })
    assert.notEqual(badPin.status, 0, 'mismatched --pubkey must exit non-zero')
    assert.equal(JSON.parse(badPin.stdout).valid, false)
  })
})
