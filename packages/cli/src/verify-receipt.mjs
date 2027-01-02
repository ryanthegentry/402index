import { createHash, createPublicKey, verify } from 'node:crypto'

// Offline RFC 6962 binary SHA-256 Merkle + Ed25519 STH receipt verifier.
// Mirrors router/src/receipts.ts byte-for-byte with zero external dependencies.

const HEX64_LOWER_RE = /^[0-9a-f]{64}$/
const LEAF_PREFIX = Buffer.from([0x00])
const NODE_PREFIX = Buffer.from([0x01])

export function canonicalJson(value) {
  if (value === null) return 'null'
  const t = typeof value
  if (t === 'boolean') return value ? 'true' : 'false'
  if (t === 'string') return JSON.stringify(value)
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('canonicalJson cannot serialize NaN or Infinity')
    }
    const normalized = Object.is(value, -0) ? 0 : value
    return JSON.stringify(normalized)
  }
  if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') {
    throw new Error(`canonicalJson cannot serialize ${t}`)
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalJson(item))
    return `[${items.join(',')}]`
  }
  const keys = Object.keys(value).sort()
  const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
  return `{${entries.join(',')}}`
}

export function hashLeaf(canonicalPayloadUtf8) {
  return createHash('sha256')
    .update(LEAF_PREFIX)
    .update(Buffer.from(canonicalPayloadUtf8, 'utf8'))
    .digest()
}

export function hashInternal(left32Bytes, right32Bytes) {
  if (!Buffer.isBuffer(left32Bytes) || !Buffer.isBuffer(right32Bytes) || left32Bytes.length !== 32 || right32Bytes.length !== 32) {
    throw new Error('Merkle internal node inputs must be 32-byte digests')
  }
  return createHash('sha256')
    .update(NODE_PREFIX)
    .update(left32Bytes)
    .update(right32Bytes)
    .digest()
}

function largestPowerOfTwoLessThan(n) {
  let k = 1
  while (k * 2 < n) {
    k *= 2
  }
  return k
}

function expectedProofPositions(leafIndex, treeSize) {
  const topDown = []
  let start = 0
  let end = treeSize
  while (end - start > 1) {
    const k = largestPowerOfTwoLessThan(end - start)
    if (leafIndex < start + k) {
      topDown.push('right')
      end = start + k
    } else {
      topDown.push('left')
      start = start + k
    }
  }
  return topDown.reverse()
}

export function computePublicKeyId(publicKeyPem) {
  const pub = createPublicKey(publicKeyPem)
  if (pub.type !== 'public' || pub.asymmetricKeyType !== 'ed25519') {
    throw new Error('Public key must be an Ed25519 SPKI key')
  }
  const spkiDer = pub.export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(spkiDer).digest('hex')
}

function buildSthEnvelope({ public_key_id, tree_root, tree_size }) {
  return canonicalJson({
    public_key_id,
    tree_root,
    tree_size,
  })
}

function parseEd25519PublicKey(pem) {
  const pub = createPublicKey(pem)
  if (pub.type !== 'public' || pub.asymmetricKeyType !== 'ed25519') {
    throw new Error('public key must be an Ed25519 SPKI key')
  }
  const spkiDer = pub.export({ type: 'spki', format: 'der' })
  const keyId = createHash('sha256').update(spkiDer).digest('hex')
  return { keyObj: pub, keyId }
}

/**
 * Verify a bilateral Merkle delivery receipt proof locally.
 *
 * @param {unknown} input - Proof object from GET /v1/receipts/:seq/proof or file
 * @param {{ publicKeyId?: string, publicKeyPem?: string }} [options] - Optional trust-anchor pins
 */
export function verifyReceiptProof(input, options = {}) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { valid: false, reason: 'proof object must be a non-null object' }
    }

    const {
      payload,
      seq,
      tree_size: treeSize,
      leaf_hash: leafHash,
      tree_root: treeRoot,
      proof,
      signature,
      public_key_pem: publicKeyPem,
      public_key_id: publicKeyId,
    } = input

    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
      return { valid: false, reason: 'seq must be a positive safe integer' }
    }
    if (typeof treeSize !== 'number' || !Number.isSafeInteger(treeSize) || treeSize < seq) {
      return { valid: false, reason: 'tree_size must be a safe integer >= seq' }
    }
    if (typeof leafHash !== 'string' || !HEX64_LOWER_RE.test(leafHash)) {
      return { valid: false, reason: 'leaf_hash must be 64 lowercase hex chars' }
    }
    if (typeof treeRoot !== 'string' || !HEX64_LOWER_RE.test(treeRoot)) {
      return { valid: false, reason: 'tree_root must be 64 lowercase hex chars' }
    }
    if (!Array.isArray(proof)) {
      return { valid: false, reason: 'proof must be an array' }
    }
    if (typeof signature !== 'string' || signature.length === 0) {
      return { valid: false, reason: 'signature must be a non-empty string' }
    }
    const sigBuf = Buffer.from(signature, 'base64')
    if (sigBuf.length !== 64 || sigBuf.toString('base64') !== signature) {
      return { valid: false, reason: 'signature must be a valid 64-byte base64 Ed25519 signature' }
    }
    if (typeof publicKeyId !== 'string' || !HEX64_LOWER_RE.test(publicKeyId)) {
      return { valid: false, reason: 'public_key_id must be 64 lowercase hex chars' }
    }

    // Validate optional --public-key-id pin first
    if (options.publicKeyId !== undefined && options.publicKeyId !== null) {
      if (typeof options.publicKeyId !== 'string' || !HEX64_LOWER_RE.test(options.publicKeyId)) {
        return { valid: false, reason: 'pinned public_key_id must be 64 lowercase hex chars' }
      }
      if (publicKeyId !== options.publicKeyId) {
        return { valid: false, reason: 'proof public_key_id does not match pinned public_key_id' }
      }
    }

    // Validate proof's embedded public_key_pem
    if (typeof publicKeyPem !== 'string' || publicKeyPem.trim().length === 0) {
      return { valid: false, reason: 'public_key_pem must be a non-empty string' }
    }
    let embeddedPub
    try {
      embeddedPub = parseEd25519PublicKey(publicKeyPem)
    } catch {
      return { valid: false, reason: 'invalid public_key_pem' }
    }
    if (embeddedPub.keyId !== publicKeyId) {
      return { valid: false, reason: 'public_key_id does not match public_key_pem fingerprint' }
    }

    // When --pubkey is supplied, verify with the pinned key object directly
    let verifyKeyObj = embeddedPub.keyObj
    if (options.publicKeyPem !== undefined && options.publicKeyPem !== null) {
      if (typeof options.publicKeyPem !== 'string' || options.publicKeyPem.trim().length === 0) {
        return { valid: false, reason: 'pinned pubkey PEM must be a non-empty string' }
      }
      let pinnedPub
      try {
        pinnedPub = parseEd25519PublicKey(options.publicKeyPem)
      } catch {
        return { valid: false, reason: 'invalid pinned Ed25519 pubkey PEM' }
      }
      if (options.publicKeyId && pinnedPub.keyId !== options.publicKeyId) {
        return { valid: false, reason: 'pinned pubkey fingerprint does not match pinned public_key_id' }
      }
      if (pinnedPub.keyId !== publicKeyId) {
        return { valid: false, reason: 'proof public_key_id does not match pinned pubkey fingerprint' }
      }
      verifyKeyObj = pinnedPub.keyObj
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { valid: false, reason: 'payload must be a non-null object' }
    }
    let canonicalPayload
    try {
      canonicalPayload = canonicalJson(payload)
    } catch {
      return { valid: false, reason: 'payload is not canonically serializable' }
    }

    const computedLeafHex = hashLeaf(canonicalPayload).toString('hex')
    if (computedLeafHex !== leafHash) {
      return { valid: false, reason: 'leaf_hash does not match canonical payload' }
    }

    const expectedPositions = expectedProofPositions(seq - 1, treeSize)
    if (proof.length !== expectedPositions.length) {
      return { valid: false, reason: 'proof length does not match (seq, tree_size)' }
    }

    let curBuf = Buffer.from(leafHash, 'hex')
    for (let i = 0; i < proof.length; i++) {
      const step = proof[i]
      if (!step || typeof step !== 'object' || Array.isArray(step)) {
        return { valid: false, reason: `proof step ${i} must be an object` }
      }
      if (step.position !== expectedPositions[i]) {
        return { valid: false, reason: `proof step ${i} direction mismatch` }
      }
      if (typeof step.hash !== 'string' || !HEX64_LOWER_RE.test(step.hash)) {
        return { valid: false, reason: `proof step ${i} hash must be 64 lowercase hex chars` }
      }
      const sibBuf = Buffer.from(step.hash, 'hex')
      curBuf = step.position === 'left' ? hashInternal(sibBuf, curBuf) : hashInternal(curBuf, sibBuf)
    }

    if (curBuf.toString('hex') !== treeRoot) {
      return { valid: false, reason: 'computed Merkle root does not match tree_root' }
    }

    const sthJson = buildSthEnvelope({
      public_key_id: publicKeyId,
      tree_root: treeRoot,
      tree_size: treeSize,
    })
    if (input.verification !== undefined) {
      if (!input.verification || typeof input.verification !== 'object' || Array.isArray(input.verification)) {
        return { valid: false, reason: 'verification must be a non-null object when present' }
      }
      if (
        Object.hasOwn(input.verification, 'signed_message') &&
        input.verification.signed_message !== sthJson
      ) {
        return { valid: false, reason: 'verification.signed_message does not match STH envelope' }
      }
    }
    const sigOk = verify(null, Buffer.from(sthJson, 'utf8'), verifyKeyObj, sigBuf)
    if (!sigOk) {
      return { valid: false, reason: 'Ed25519 signature verification failed' }
    }

    return {
      valid: true,
      seq,
      tree_size: treeSize,
      leaf_hash: leafHash,
      tree_root: treeRoot,
      public_key_id: publicKeyId,
      pinned: Boolean(options.publicKeyId || options.publicKeyPem),
    }
  } catch {
    return { valid: false, reason: 'unexpected verification failure' }
  }
}
