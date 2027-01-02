import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject
} from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { toCapabilitySlug } from './quote.js';

// Zero-dependency RFC 6962 binary SHA-256 Merkle tree + Ed25519 Signed Tree Head
// (STH) signer/verifier for bilateral delivery receipts (PRD #439 / Issue #489).

const HEX64_LOWER_RE = /^[0-9a-f]{64}$/;
const HEX64_ANY_RE = /^[0-9a-fA-F]{64}$/;
const SAFE_HEX_TXHASH_RE = /^0x[0-9a-fA-F]{64}$/;
const SAFE_PUBLIC_REF_RE = /^[A-Za-z0-9_.:-]{1,140}$/;
const SECRET_REF_PREFIX_RE =
  /^(?:402r_|sk_live_|sk_test_|rk_live_|rk_test_|whsec_|lnbc|lntb|lnbcrt|preimage[:_-]|secret[:_-]|macaroon[:_-]|bearer[:_-])/i;
const PRESERVED_REASON_RE = /^[a-z0-9_]{1,48}$/;
const HTTP_STATUS_ONLY_RE = /^([45]\d{2})$/;
const HTTP_STATUS_IN_MSG_RE =
  /(?:^|\b(?:upstream(?:\s+returned)?|http|status)\s*[:=_]?\s*)([45]\d{2})\b/i;
const TIMEOUT_MSG_RE = /\b(?:timeout|timed?\s*out|abort(?:ed)?|etimedout)\b/i;
const UNREACHABLE_MSG_RE =
  /\b(?:unreachable|fetch\s+failed|network|econnrefused|econnreset|enotfound|ehostunreach|eai_again|socket|connect(?:ion)?\s+(?:refused|reset|closed|failed|error)|dns)\b/i;

const INVALID_KEY_ERROR =
  'ROUTER_RECEIPT_SIGNING_KEY must be a valid Ed25519 private key (PKCS8 PEM or base64 DER)';
const DEFAULT_RECEIPT_KEYS_URL = 'https://402index.io/.well-known/402index-receipt-keys.json';
const BUYER_COMMITMENT_DOMAIN = '402index-buyer-commitment-v2:';

export interface BilateralReceiptPayloadBase {
  charged_usd: number | null;
  delivered: boolean;
  latency_ms: number | null;
  ledger_id: number;
  loss_sats: number;
  rail: string | null;
  refund_reason: string | null;
  resolved_at: string;
  service_id: string | null;
  tool_schema_hash: string | null;
  upstream: string | null;
  upstream_payment_proof: string | null;
}

export interface BilateralReceiptPayloadV1 extends BilateralReceiptPayloadBase {
  buyer_vk_id: string | null;
}

export interface BilateralReceiptPayloadV2 extends BilateralReceiptPayloadBase {
  buyer_commitment: string | null;
  fee_sats?: number;
}

export type BilateralReceiptPayload = BilateralReceiptPayloadV1 | BilateralReceiptPayloadV2;

export interface BilateralReceiptPayloadInput {
  buyer_vk_id?: string | null;
  charged_usd?: number | null;
  delivered: boolean;
  fee_sats?: number | null;
  latency_ms?: number | null;
  ledger_id: number;
  loss_sats?: number | null;
  rail?: string | null;
  refund_reason?: string | null;
  resolved_at: string;
  service_id?: string | null;
  tool_schema_hash?: string | null;
  upstream?: string | null;
  upstream_payment_proof?: string | null;
}

export interface AppendedReceiptSummary {
  receipt_seq: number;
  buyer_vk_id: string | null;
  tool_schema_hash: string | null;
  leaf_hash: string;
  tree_root: string;
  signature: string;
  public_key_id: string;
}

export interface MerkleProofStep {
  position: 'left' | 'right';
  hash: string;
}

export interface ReceiptProofVerification {
  spec: '402index-merkle-receipt-v1' | '402index-merkle-receipt-v2';
  hash_alg: 'sha256';
  merkle_scheme: 'rfc6962';
  leaf_prefix_hex: '00';
  node_prefix_hex: '01';
  canonicalization: 'sorted-keys-compact-json';
  signature_alg: 'ed25519';
  sth_fields: ['public_key_id', 'tree_root', 'tree_size'];
  signed_message: string;
  public_key_id_alg: 'sha256-spki-der';
  keys_url: string;
}

export interface ReceiptProofResponse {
  seq: number;
  tree_size: number;
  payload: BilateralReceiptPayload;
  leaf_hash: string;
  tree_root: string;
  proof: MerkleProofStep[];
  signature: string;
  public_key_id: string;
  public_key_pem: string;
  verification: ReceiptProofVerification;
}

export interface ReceiptProofWithOwner {
  proof: ReceiptProofResponse;
  buyerVkId: string | null;
}

export interface ReceiptSigningKeyEntry {
  public_key_id: string;
  public_key_pem: string;
  algorithm: 'Ed25519';
  status: 'active' | 'retired';
}

export interface LatestSignedTreeHead {
  tree_size: number;
  tree_root: string;
  signature: string;
  public_key_id: string;
}

export interface ReceiptKeysDocument {
  keys: ReceiptSigningKeyEntry[];
  latest_sth: LatestSignedTreeHead | null;
}

export interface RecentReceiptSummary {
  seq: number;
  ledger_id: number;
  buyer_vk_id: string | null;
  service_id: string | null;
  upstream: string | null;
  rail: string | null;
  charged_usd: number | null;
  delivered: boolean;
  loss_sats: number;
  refund_reason: string | null;
  tool_schema_hash: string | null;
  leaf_hash: string;
  tree_root: string;
  public_key_id: string;
  created_at: string;
}

export interface ReceiptsRootSummary {
  count: number;
  latest_seq: number | null;
  tree_root: string | null;
  public_key_id: string | null;
  recent_receipts: RecentReceiptSummary[];
}

export interface VerifyReceiptProofResult {
  valid: boolean;
  reason?: string;
}

export interface ReceiptStore {
  readonly publicKeyId: string;
  readonly publicKeyPem: string;
  appendInTx(input: BilateralReceiptPayloadInput): AppendedReceiptSummary;
  append(input: BilateralReceiptPayloadInput): AppendedReceiptSummary;
  getProof(seq: number): ReceiptProofResponse | null;
  getProofWithOwner(seq: number): ReceiptProofWithOwner | null;
  getKeysDocument(): ReceiptKeysDocument;
  getPublicKeyPem(keyId: string): string | null;
  getRootSummary(limit?: number): ReceiptsRootSummary;
}

// =========================================================================
// Canonical JSON
// =========================================================================

export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'string') return JSON.stringify(value);
  if (t === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new Error('canonicalJson cannot serialize NaN or Infinity');
    }
    const normalized = Object.is(value, -0) ? 0 : (value as number);
    return JSON.stringify(normalized);
  }
  if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') {
    throw new Error(`canonicalJson cannot serialize ${t}`);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalJson(item));
    return `[${items.join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${entries.join(',')}}`;
}

// =========================================================================
// PII & Secret Scrubbing Helpers
// =========================================================================

export function normalizeReceiptUpstream(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!parsed.origin || parsed.origin === 'null') return null;
  return `${parsed.origin}${parsed.pathname}`;
}

export function normalizeRefundReason(delivered: boolean, rawReason: string | null | undefined): string | null {
  if (delivered) return null;
  if (typeof rawReason !== 'string') return 'upstream_failed';
  const trimmed = rawReason.trim();
  if (!trimmed) return 'upstream_failed';

  // Preserve already-normalized snake_case reason codes (except bare 4xx/5xx digits which normalize to upstream_http_NNN)
  if (PRESERVED_REASON_RE.test(trimmed) && !HTTP_STATUS_ONLY_RE.test(trimmed)) {
    return trimmed;
  }

  // Strip embedded URLs before pattern matching so user query strings cannot spoof status/timeout codes
  const withoutUrls = trimmed.replace(/https?:\/\/\S+/gi, ' ');

  const bareStatus = HTTP_STATUS_ONLY_RE.exec(trimmed);
  if (bareStatus) {
    return `upstream_http_${bareStatus[1]}`;
  }

  const msgStatus = HTTP_STATUS_IN_MSG_RE.exec(withoutUrls);
  if (msgStatus) {
    return `upstream_http_${msgStatus[1]}`;
  }

  if (TIMEOUT_MSG_RE.test(withoutUrls)) {
    return 'upstream_timeout';
  }

  if (UNREACHABLE_MSG_RE.test(withoutUrls)) {
    return 'upstream_unreachable';
  }

  return 'upstream_failed';
}

export function deriveUpstreamPaymentProof(input: {
  proof?: string | null;
  proofKind?: string | null;
}): string | null {
  if (!input || typeof input.proof !== 'string') return null;
  const trimmed = input.proof.trim();
  if (!trimmed) return null;

  const kind = typeof input.proofKind === 'string' ? input.proofKind.trim().toLowerCase() : '';
  if (!kind || kind === 'preimage') {
    if (HEX64_ANY_RE.test(trimmed)) {
      return createHash('sha256').update(Buffer.from(trimmed, 'hex')).digest('hex');
    }
    return createHash('sha256').update(Buffer.from(trimmed, 'utf8')).digest('hex');
  }

  if (SAFE_HEX_TXHASH_RE.test(trimmed)) {
    return trimmed;
  }
  if (SAFE_PUBLIC_REF_RE.test(trimmed) && !SECRET_REF_PREFIX_RE.test(trimmed)) {
    return trimmed;
  }
  return createHash('sha256').update(Buffer.from(trimmed, 'utf8')).digest('hex');
}

export function computeToolSchemaHash(params: {
  serviceId: string;
  upstream: string | null | undefined;
  httpMethod: string | null | undefined;
  route: string | null | undefined;
  capabilities?: string[] | null;
  supplyTier?: string | null;
  inputSchema?: Record<string, unknown> | null;
  requestShape?: string | null;
}): string {
  const upperMethod = String(params.httpMethod || 'GET').trim().toUpperCase();
  const slugSet = new Set<string>();
  if (Array.isArray(params.capabilities)) {
    for (const cap of params.capabilities) {
      if (typeof cap !== 'string') continue;
      const slug = toCapabilitySlug(cap);
      if (slug) slugSet.add(slug);
    }
  }
  const sortedUniqueSlugs = [...slugSet].sort();
  const supplyTier =
    typeof params.supplyTier === 'string' && params.supplyTier.trim().length > 0
      ? params.supplyTier.trim().toLowerCase()
      : null;
  const route =
    typeof params.route === 'string' && params.route.trim().length > 0 ? params.route.trim() : null;
  const requestShape =
    typeof params.requestShape === 'string' && params.requestShape.trim().length > 0
      ? params.requestShape.trim()
      : upperMethod === 'POST'
        ? 'openai_chat_completions_v1'
        : 'query_prompt_v1';

  const schemaDoc: Record<string, unknown> = {
    capabilities: sortedUniqueSlugs,
    http_method: upperMethod,
    request_shape: requestShape,
    route,
    service_id: params.serviceId,
    supply_tier: supplyTier,
    upstream: normalizeReceiptUpstream(params.upstream)
  };
  if (params.inputSchema && typeof params.inputSchema === 'object' && !Array.isArray(params.inputSchema)) {
    try {
      const safeSchema: unknown = JSON.parse(JSON.stringify(params.inputSchema));
      if (safeSchema && typeof safeSchema === 'object' && !Array.isArray(safeSchema)) {
        schemaDoc.input_schema = safeSchema;
      }
    } catch {
      // Omit unserializable inputSchema so computeToolSchemaHash never throws
    }
  }
  return createHash('sha256').update(canonicalJson(schemaDoc), 'utf8').digest('hex');
}

function normalizeOptionalString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeOptionalFiniteNumber(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  return Object.is(val, -0) ? 0 : val;
}

export function computeBuyerCommitment(buyerVkId: string, saltBytes?: Buffer): string {
  if (typeof buyerVkId !== 'string' || buyerVkId.trim().length === 0) {
    throw new Error('buyerVkId must be a non-empty string');
  }
  let salt: Buffer;
  if (saltBytes !== undefined) {
    if (!Buffer.isBuffer(saltBytes) || saltBytes.length !== 32) {
      throw new Error('saltBytes must be a 32-byte Buffer');
    }
    salt = saltBytes;
  } else {
    salt = randomBytes(32);
  }
  return createHash('sha256')
    .update(BUYER_COMMITMENT_DOMAIN, 'utf8')
    .update(salt)
    .update(':', 'utf8')
    .update(buyerVkId, 'utf8')
    .digest('hex');
}

export function buildBilateralReceiptPayload(input: BilateralReceiptPayloadInput): BilateralReceiptPayloadV2 {
  if (!Number.isSafeInteger(input.ledger_id) || input.ledger_id < 1) {
    throw new Error('ledger_id must be a positive safe integer');
  }
  if (typeof input.resolved_at !== 'string' || input.resolved_at.trim().length === 0) {
    throw new Error('resolved_at must be a non-empty string');
  }
  const delivered = Boolean(input.delivered);
  const lossSatsRaw = typeof input.loss_sats === 'number' && Number.isFinite(input.loss_sats) ? input.loss_sats : 0;
  const buyerVkId = normalizeOptionalString(input.buyer_vk_id);
  const buyerCommitment = buyerVkId ? computeBuyerCommitment(buyerVkId) : null;
  const rail = normalizeOptionalString(input.rail);
  const normalizedFeeSats =
    rail === 'l402' &&
    typeof input.fee_sats === 'number' &&
    Number.isSafeInteger(input.fee_sats) &&
    input.fee_sats >= 0
      ? Object.is(input.fee_sats, -0)
        ? 0
        : input.fee_sats
      : undefined;
  return {
    buyer_commitment: buyerCommitment,
    charged_usd: normalizeOptionalFiniteNumber(input.charged_usd),
    delivered,
    ...(normalizedFeeSats !== undefined ? { fee_sats: normalizedFeeSats } : {}),
    latency_ms: normalizeOptionalFiniteNumber(input.latency_ms),
    ledger_id: input.ledger_id,
    loss_sats: Object.is(lossSatsRaw, -0) ? 0 : lossSatsRaw,
    rail,
    refund_reason: normalizeRefundReason(delivered, input.refund_reason),
    resolved_at: input.resolved_at.trim(),
    service_id: normalizeOptionalString(input.service_id),
    tool_schema_hash: normalizeOptionalString(input.tool_schema_hash),
    upstream: normalizeReceiptUpstream(input.upstream),
    upstream_payment_proof: normalizeOptionalString(input.upstream_payment_proof)
  };
}

// =========================================================================
// RFC 6962 Binary SHA-256 Merkle Primitives
// =========================================================================

const LEAF_PREFIX = Buffer.from([0x00]);
const NODE_PREFIX = Buffer.from([0x01]);

export function hashLeaf(canonicalPayloadUtf8: string): Buffer {
  return createHash('sha256')
    .update(LEAF_PREFIX)
    .update(Buffer.from(canonicalPayloadUtf8, 'utf8'))
    .digest();
}

export function hashInternal(left32Bytes: Buffer, right32Bytes: Buffer): Buffer {
  if (left32Bytes.length !== 32 || right32Bytes.length !== 32) {
    throw new Error('Merkle internal node inputs must be 32-byte digests');
  }
  return createHash('sha256')
    .update(NODE_PREFIX)
    .update(left32Bytes)
    .update(right32Bytes)
    .digest();
}

function largestPowerOfTwoLessThan(n: number): number {
  let k = 1;
  while (k * 2 < n) {
    k *= 2;
  }
  return k;
}

function expectedProofPositions(leafIndex: number, treeSize: number): ('left' | 'right')[] {
  const topDown: ('left' | 'right')[] = [];
  let start = 0;
  let end = treeSize;
  while (end - start > 1) {
    const k = largestPowerOfTwoLessThan(end - start);
    if (leafIndex < start + k) {
      topDown.push('right');
      end = start + k;
    } else {
      topDown.push('left');
      start = start + k;
    }
  }
  return topDown.reverse();
}

// =========================================================================
// Ed25519 Key Parsing, Signing & Offline Verification
// =========================================================================

export function parseEd25519PrivateKey(raw: string): KeyObject {
  if (typeof raw !== 'string') {
    throw new Error(INVALID_KEY_ERROR);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(INVALID_KEY_ERROR);
  }

  const normalized = trimmed.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n');

  let keyObject: KeyObject;
  try {
    if (normalized.includes('-----BEGIN')) {
      keyObject = createPrivateKey({ key: normalized, format: 'pem' });
    } else {
      const compact = normalized.replace(/\s+/g, '');
      if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(compact)) {
        throw new Error('invalid base64');
      }
      const der = Buffer.from(compact, 'base64');
      keyObject = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    }
  } catch {
    throw new Error(INVALID_KEY_ERROR);
  }

  if (keyObject.type !== 'private' || keyObject.asymmetricKeyType !== 'ed25519') {
    throw new Error(INVALID_KEY_ERROR);
  }
  return keyObject;
}

export function computePublicKeyId(publicKeyPem: string): string {
  const pub = createPublicKey(publicKeyPem);
  if (pub.type !== 'public' || pub.asymmetricKeyType !== 'ed25519') {
    throw new Error('Public key must be an Ed25519 SPKI key');
  }
  const spkiDer = pub.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(spkiDer).digest('hex');
}

function buildSthEnvelope(params: { public_key_id: string; tree_root: string; tree_size: number }): string {
  return canonicalJson({
    public_key_id: params.public_key_id,
    tree_root: params.tree_root,
    tree_size: params.tree_size
  });
}

export function verifyReceiptProof(input: unknown): VerifyReceiptProofResult {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { valid: false, reason: 'proof object must be a non-null object' };
    }
    const obj = input as Record<string, unknown>;
    const {
      payload,
      seq,
      tree_size: treeSize,
      leaf_hash: leafHash,
      tree_root: treeRoot,
      proof,
      signature,
      public_key_pem: publicKeyPem,
      public_key_id: publicKeyId
    } = obj;

    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
      return { valid: false, reason: 'seq must be a positive safe integer' };
    }
    if (typeof treeSize !== 'number' || !Number.isSafeInteger(treeSize) || treeSize < seq) {
      return { valid: false, reason: 'tree_size must be a safe integer >= seq' };
    }
    if (typeof leafHash !== 'string' || !HEX64_LOWER_RE.test(leafHash)) {
      return { valid: false, reason: 'leaf_hash must be 64 lowercase hex chars' };
    }
    if (typeof treeRoot !== 'string' || !HEX64_LOWER_RE.test(treeRoot)) {
      return { valid: false, reason: 'tree_root must be 64 lowercase hex chars' };
    }
    if (!Array.isArray(proof)) {
      return { valid: false, reason: 'proof must be an array' };
    }
    if (typeof signature !== 'string' || signature.length === 0) {
      return { valid: false, reason: 'signature must be a non-empty string' };
    }
    const sigBuf = Buffer.from(signature, 'base64');
    if (sigBuf.length !== 64 || sigBuf.toString('base64') !== signature) {
      return { valid: false, reason: 'signature must be a valid 64-byte base64 Ed25519 signature' };
    }
    if (typeof publicKeyPem !== 'string' || publicKeyPem.trim().length === 0) {
      return { valid: false, reason: 'public_key_pem must be a non-empty string' };
    }
    if (typeof publicKeyId !== 'string' || !HEX64_LOWER_RE.test(publicKeyId)) {
      return { valid: false, reason: 'public_key_id must be 64 lowercase hex chars' };
    }

    let pubKeyObj: KeyObject;
    let derivedKeyId: string;
    try {
      pubKeyObj = createPublicKey(publicKeyPem);
      if (pubKeyObj.type !== 'public' || pubKeyObj.asymmetricKeyType !== 'ed25519') {
        return { valid: false, reason: 'public_key_pem must be an Ed25519 public key' };
      }
      const spkiDer = pubKeyObj.export({ type: 'spki', format: 'der' });
      derivedKeyId = createHash('sha256').update(spkiDer).digest('hex');
    } catch {
      return { valid: false, reason: 'invalid public_key_pem' };
    }

    if (derivedKeyId !== publicKeyId) {
      return { valid: false, reason: 'public_key_id does not match public_key_pem fingerprint' };
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { valid: false, reason: 'payload must be a non-null object' };
    }
    let canonicalPayload: string;
    try {
      canonicalPayload = canonicalJson(payload);
    } catch {
      return { valid: false, reason: 'payload is not canonically serializable' };
    }

    const computedLeafHex = hashLeaf(canonicalPayload).toString('hex');
    if (computedLeafHex !== leafHash) {
      return { valid: false, reason: 'leaf_hash does not match canonical payload' };
    }

    const expectedPositions = expectedProofPositions(seq - 1, treeSize);
    if (proof.length !== expectedPositions.length) {
      return { valid: false, reason: 'proof length does not match (seq, tree_size)' };
    }

    let curBuf: Buffer = Buffer.from(leafHash, 'hex');
    for (let i = 0; i < proof.length; i++) {
      const step = proof[i] as Record<string, unknown> | null;
      if (!step || typeof step !== 'object' || Array.isArray(step)) {
        return { valid: false, reason: `proof step ${i} must be an object` };
      }
      if (step.position !== expectedPositions[i]) {
        return { valid: false, reason: `proof step ${i} direction mismatch` };
      }
      if (typeof step.hash !== 'string' || !HEX64_LOWER_RE.test(step.hash)) {
        return { valid: false, reason: `proof step ${i} hash must be 64 lowercase hex chars` };
      }
      const sibBuf = Buffer.from(step.hash, 'hex');
      curBuf = step.position === 'left' ? hashInternal(sibBuf, curBuf) : hashInternal(curBuf, sibBuf);
    }

    if (curBuf.toString('hex') !== treeRoot) {
      return { valid: false, reason: 'computed Merkle root does not match tree_root' };
    }

    const sthJson = buildSthEnvelope({
      public_key_id: publicKeyId,
      tree_root: treeRoot,
      tree_size: treeSize
    });
    if (obj.verification !== undefined) {
      if (!obj.verification || typeof obj.verification !== 'object' || Array.isArray(obj.verification)) {
        return { valid: false, reason: 'verification must be a non-null object when present' };
      }
      const verificationObj = obj.verification as Record<string, unknown>;
      if (
        Object.hasOwn(verificationObj, 'signed_message') &&
        verificationObj.signed_message !== sthJson
      ) {
        return { valid: false, reason: 'verification.signed_message does not match STH envelope' };
      }
    }
    const sigOk = verify(null, Buffer.from(sthJson, 'utf8'), pubKeyObj, sigBuf);
    if (!sigOk) {
      return { valid: false, reason: 'Ed25519 signature verification failed' };
    }

    return { valid: true };
  } catch {
    return { valid: false, reason: 'unexpected verification failure' };
  }
}

// =========================================================================
// SQLite-Backed O(log N) Merkle Receipt Store
// =========================================================================

export function createReceiptStore(
  db: Database,
  opts: { signingKey?: string; keysUrl?: string } = {}
): ReceiptStore {
  const rawKey = (opts.signingKey ?? '').trim();
  const keysUrl =
    typeof opts.keysUrl === 'string' && opts.keysUrl.trim().length > 0
      ? opts.keysUrl.trim()
      : DEFAULT_RECEIPT_KEYS_URL;
  const privateKey = rawKey.length > 0 ? parseEd25519PrivateKey(rawKey) : generateKeyPairSync('ed25519').privateKey;
  const publicKey = createPublicKey(privateKey);
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const publicKeyId = computePublicKeyId(publicKeyPem);

  db.prepare(
    'INSERT OR IGNORE INTO receipt_signing_keys (public_key_id, public_key_pem) VALUES (?, ?)'
  ).run(publicKeyId, publicKeyPem);

  const nextSeqStmt = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM merkle_receipts');
  const getNodeStmt = db.prepare('SELECT hash FROM merkle_nodes WHERE level = ? AND node_index = ?');
  const insertNodeStmt = db.prepare('INSERT INTO merkle_nodes (level, node_index, hash) VALUES (?, ?, ?)');
  const insertReceiptStmt = db.prepare(`
    INSERT INTO merkle_receipts
      (seq, ledger_id, buyer_vk_id, service_id, leaf_hash, tree_root, signature, public_key_id, payload_json, created_at)
    VALUES
      (@seq, @ledger_id, @buyer_vk_id, @service_id, @leaf_hash, @tree_root, @signature, @public_key_id, @payload_json, @created_at)
  `);
  const spendLedgerCols = db.prepare('PRAGMA table_info(spend_ledger)').all() as { name: string }[];
  const updateSpendLedgerReceiptSeqStmt = spendLedgerCols.some((c) => c.name === 'receipt_seq')
    ? db.prepare('UPDATE spend_ledger SET receipt_seq = ? WHERE id = ?')
    : null;
  const getReceiptBySeqStmt = db.prepare(
    'SELECT seq, buyer_vk_id, leaf_hash, payload_json FROM merkle_receipts WHERE seq = ?'
  );
  const getLatestReceiptStmt = db.prepare(
    'SELECT seq, tree_root, signature, public_key_id FROM merkle_receipts ORDER BY seq DESC LIMIT 1'
  );
  const getKeyPemStmt = db.prepare(
    'SELECT public_key_pem FROM receipt_signing_keys WHERE public_key_id = ?'
  );
  const listSigningKeysStmt = db.prepare(
    'SELECT public_key_id, public_key_pem, first_seen_at FROM receipt_signing_keys ORDER BY first_seen_at DESC, public_key_id ASC'
  );
  const countReceiptsStmt = db.prepare('SELECT COUNT(*) AS count FROM merkle_receipts');
  const listRecentStmt = db.prepare(`
    SELECT seq, ledger_id, buyer_vk_id, service_id, leaf_hash, tree_root, public_key_id, payload_json, created_at
    FROM merkle_receipts
    ORDER BY seq DESC
    LIMIT ?
  `);

  function readNodeBuf(level: number, nodeIndex: number): Buffer {
    const row = getNodeStmt.get(level, nodeIndex) as { hash: string } | undefined;
    if (!row) {
      throw new Error(`Missing merkle_nodes entry at level=${level}, node_index=${nodeIndex}`);
    }
    return Buffer.from(row.hash, 'hex');
  }

  // Compute RFC 6962 MTH over [start, end) where start is aligned to every power-of-2 chunk in (end - start)
  function computeRangeRoot(start: number, end: number): Buffer {
    const chunks: { level: number; nodeIndex: number }[] = [];
    let cursor = start;
    let remaining = end - start;
    while (remaining > 0) {
      let level = 0;
      let size = 1;
      while (size * 2 <= remaining) {
        size *= 2;
        level += 1;
      }
      chunks.push({ level, nodeIndex: cursor / size });
      cursor += size;
      remaining -= size;
    }
    let acc = readNodeBuf(chunks[chunks.length - 1].level, chunks[chunks.length - 1].nodeIndex);
    for (let i = chunks.length - 2; i >= 0; i--) {
      const left = readNodeBuf(chunks[i].level, chunks[i].nodeIndex);
      acc = hashInternal(left, acc);
    }
    return acc;
  }

  function appendInTx(input: BilateralReceiptPayloadInput): AppendedReceiptSummary {
    const buyerVkId = normalizeOptionalString(input.buyer_vk_id);
    const payload = buildBilateralReceiptPayload(input);
    const payloadJson = canonicalJson(payload);
    const leafHashBuf = hashLeaf(payloadJson);
    const leafHashHex = leafHashBuf.toString('hex');

    const { nextSeq: seq } = nextSeqStmt.get() as { nextSeq: number };
    const leafIndex = seq - 1;

    insertNodeStmt.run(0, leafIndex, leafHashHex);

    let level = 0;
    let curIdx = leafIndex;
    let curBuf = leafHashBuf;
    while (curIdx % 2 === 1) {
      const leftBuf = readNodeBuf(level, curIdx - 1);
      curBuf = hashInternal(leftBuf, curBuf);
      level += 1;
      curIdx = Math.floor(curIdx / 2);
      insertNodeStmt.run(level, curIdx, curBuf.toString('hex'));
    }

    const treeRootHex = computeRangeRoot(0, seq).toString('hex');
    const sthJson = buildSthEnvelope({
      public_key_id: publicKeyId,
      tree_root: treeRootHex,
      tree_size: seq
    });
    const signature = sign(null, Buffer.from(sthJson, 'utf8'), privateKey).toString('base64');

    insertReceiptStmt.run({
      seq,
      ledger_id: payload.ledger_id,
      buyer_vk_id: buyerVkId,
      service_id: payload.service_id,
      leaf_hash: leafHashHex,
      tree_root: treeRootHex,
      signature,
      public_key_id: publicKeyId,
      payload_json: payloadJson,
      created_at: payload.resolved_at
    });
    if (updateSpendLedgerReceiptSeqStmt) {
      updateSpendLedgerReceiptSeqStmt.run(seq, payload.ledger_id);
    }

    return {
      receipt_seq: seq,
      buyer_vk_id: buyerVkId,
      tool_schema_hash: payload.tool_schema_hash,
      leaf_hash: leafHashHex,
      tree_root: treeRootHex,
      signature,
      public_key_id: publicKeyId
    };
  }

  const appendImmediate = db.transaction((input: BilateralReceiptPayloadInput) => appendInTx(input));

  const getProofWithOwnerTx = db.transaction((seq: number): ReceiptProofWithOwner | null => {
    if (!Number.isSafeInteger(seq) || seq < 1) return null;
    const row = getReceiptBySeqStmt.get(seq) as
      | { seq: number; buyer_vk_id: string | null; leaf_hash: string; payload_json: string }
      | undefined;
    if (!row) return null;

    const latest = getLatestReceiptStmt.get() as
      | { seq: number; tree_root: string; signature: string; public_key_id: string }
      | undefined;
    if (!latest) return null;

    const keyRow = getKeyPemStmt.get(latest.public_key_id) as { public_key_pem: string } | undefined;
    const pem =
      keyRow?.public_key_pem ?? (latest.public_key_id === publicKeyId ? publicKeyPem : null);
    if (!pem) {
      throw new Error(`Missing public key PEM for public_key_id=${latest.public_key_id}`);
    }

    const leafIndex = seq - 1;
    const topDown: MerkleProofStep[] = [];
    let start = 0;
    let end = latest.seq;
    while (end - start > 1) {
      const k = largestPowerOfTwoLessThan(end - start);
      if (leafIndex < start + k) {
        const rightRoot = computeRangeRoot(start + k, end).toString('hex');
        topDown.push({ position: 'right', hash: rightRoot });
        end = start + k;
      } else {
        const leftRoot = computeRangeRoot(start, start + k).toString('hex');
        topDown.push({ position: 'left', hash: leftRoot });
        start = start + k;
      }
    }
    const proof = topDown.reverse();
    const payload = JSON.parse(row.payload_json) as BilateralReceiptPayload;
    const isV2 = Object.hasOwn(payload, 'buyer_commitment');
    const buyerVkId =
      normalizeOptionalString(row.buyer_vk_id) ??
      (!isV2 ? normalizeOptionalString((payload as BilateralReceiptPayloadV1).buyer_vk_id) : null);

    const signedMessage = buildSthEnvelope({
      public_key_id: latest.public_key_id,
      tree_root: latest.tree_root,
      tree_size: latest.seq
    });

    const verification: ReceiptProofVerification = {
      spec: isV2 ? '402index-merkle-receipt-v2' : '402index-merkle-receipt-v1',
      hash_alg: 'sha256',
      merkle_scheme: 'rfc6962',
      leaf_prefix_hex: '00',
      node_prefix_hex: '01',
      canonicalization: 'sorted-keys-compact-json',
      signature_alg: 'ed25519',
      sth_fields: ['public_key_id', 'tree_root', 'tree_size'],
      signed_message: signedMessage,
      public_key_id_alg: 'sha256-spki-der',
      keys_url: keysUrl
    };

    return {
      proof: {
        seq: row.seq,
        tree_size: latest.seq,
        payload,
        leaf_hash: row.leaf_hash,
        tree_root: latest.tree_root,
        proof,
        signature: latest.signature,
        public_key_id: latest.public_key_id,
        public_key_pem: pem,
        verification
      },
      buyerVkId
    };
  });

  const getKeysDocumentTx = db.transaction((): ReceiptKeysDocument => {
    const keyRows = listSigningKeysStmt.all() as {
      public_key_id: string;
      public_key_pem: string;
      first_seen_at: string;
    }[];
    const latest = getLatestReceiptStmt.get() as
      | { seq: number; tree_root: string; signature: string; public_key_id: string }
      | undefined;

    const activeKeys: ReceiptSigningKeyEntry[] = [];
    const retiredKeys: ReceiptSigningKeyEntry[] = [];
    for (const row of keyRows) {
      const isActive = row.public_key_id === publicKeyId;
      const entry: ReceiptSigningKeyEntry = {
        public_key_id: row.public_key_id,
        public_key_pem: row.public_key_pem,
        algorithm: 'Ed25519',
        status: isActive ? 'active' : 'retired'
      };
      if (isActive) {
        activeKeys.push(entry);
      } else {
        retiredKeys.push(entry);
      }
    }

    return {
      keys: [...activeKeys, ...retiredKeys],
      latest_sth: latest
        ? {
            tree_size: latest.seq,
            tree_root: latest.tree_root,
            signature: latest.signature,
            public_key_id: latest.public_key_id
          }
        : null
    };
  });

  const getRootSummaryTx = db.transaction((limit: number): ReceiptsRootSummary => {
    const safeLimit = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, 100) : 20;
    const { count } = countReceiptsStmt.get() as { count: number };
    const latest = getLatestReceiptStmt.get() as
      | { seq: number; tree_root: string; signature: string; public_key_id: string }
      | undefined;
    const rows = listRecentStmt.all(safeLimit) as {
      seq: number;
      ledger_id: number;
      buyer_vk_id: string | null;
      service_id: string | null;
      leaf_hash: string;
      tree_root: string;
      public_key_id: string;
      payload_json: string;
      created_at: string;
    }[];

    const recent_receipts: RecentReceiptSummary[] = rows.map((r) => {
      const parsed = JSON.parse(r.payload_json) as BilateralReceiptPayload;
      return {
        seq: r.seq,
        ledger_id: r.ledger_id,
        buyer_vk_id: r.buyer_vk_id ?? null,
        service_id: r.service_id ?? null,
        upstream: parsed.upstream ?? null,
        rail: parsed.rail ?? null,
        charged_usd: parsed.charged_usd ?? null,
        delivered: Boolean(parsed.delivered),
        loss_sats: typeof parsed.loss_sats === 'number' ? parsed.loss_sats : 0,
        refund_reason: parsed.refund_reason ?? null,
        tool_schema_hash: parsed.tool_schema_hash ?? null,
        leaf_hash: r.leaf_hash,
        tree_root: r.tree_root,
        public_key_id: r.public_key_id,
        created_at: r.created_at
      };
    });

    return {
      count,
      latest_seq: latest ? latest.seq : null,
      tree_root: latest ? latest.tree_root : null,
      public_key_id: latest ? latest.public_key_id : publicKeyId,
      recent_receipts
    };
  });

  return {
    publicKeyId,
    publicKeyPem,
    appendInTx,
    append(input: BilateralReceiptPayloadInput): AppendedReceiptSummary {
      return appendImmediate.immediate(input);
    },
    getProof(seq: number): ReceiptProofResponse | null {
      return getProofWithOwnerTx(seq)?.proof ?? null;
    },
    getProofWithOwner(seq: number): ReceiptProofWithOwner | null {
      return getProofWithOwnerTx(seq);
    },
    getKeysDocument(): ReceiptKeysDocument {
      return getKeysDocumentTx();
    },
    getPublicKeyPem(keyId: string): string | null {
      const row = getKeyPemStmt.get(keyId) as { public_key_pem: string } | undefined;
      return row?.public_key_pem ?? null;
    },
    getRootSummary(limit = 20): ReceiptsRootSummary {
      return getRootSummaryTx(limit);
    }
  };
}
