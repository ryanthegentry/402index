/**
 * Regression tests for Issue #300:
 * `verifyClaim()` must atomically commit domain verification, set `domain_verified = 1`
 * on both already-active non-deleted rows and retroactively approved pending rows,
 * preserve existing `approval_reason` on already-active rows, advance `updated_at`
 * only on modified rows, exclude soft-deleted/rejected/retired/other-host rows from
 * mutations and `services_count`, and fail closed on mid-flight claim mutations.
 */

import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import dns from 'node:dns'
import db from '../src/db.js'
import { initiateClaim, verifyClaim } from '../src/services/domain-verify.js'

const TEST_PREFIX = 'domain-verified-flag-test'
const STALE_TS = '2025-01-01 00:00:00'

function sha256(str) {
  return createHash('sha256').update(str).digest('hex')
}

function seedPendingClaim(domain, rawToken = `test-verify-token-${randomUUID()}`) {
  const id = randomUUID()
  const hash = sha256(rawToken)
  db.prepare(`
    INSERT INTO domain_claims (id, domain, verification_token, token_hashed, status, expires_at)
    VALUES (?, ?, ?, 1, 'pending', datetime('now', '+72 hours'))
  `).run(id, domain, hash)
  return { id, rawToken, hash }
}

function seedService({
  hostname,
  path,
  status = 'active',
  domain_verified = 0,
  provider_deleted = 0,
  approval_reason = null,
  is_template = 0,
  janitor_flagged_template = 0,
  updated_at = STALE_TS,
}) {
  const id = randomUUID()
  db.prepare(`
    INSERT INTO services (
      id, name, url, protocol, source, status, hostname,
      domain_verified, provider_deleted, approval_reason,
      is_template, janitor_flagged_template, updated_at
    )
    VALUES (?, ?, ?, 'x402', 'manual', ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    `Service ${path}`,
    `https://${hostname}${path}`,
    status,
    hostname,
    domain_verified,
    provider_deleted,
    approval_reason,
    is_template,
    janitor_flagged_template,
    updated_at,
  )
  return id
}

function getService(id) {
  return db.prepare(
    'SELECT status, domain_verified, provider_deleted, approval_reason, is_template, janitor_flagged_template, updated_at FROM services WHERE id = ?'
  ).get(id)
}

function cleanup() {
  db.prepare(`DELETE FROM services WHERE hostname LIKE '${TEST_PREFIX}%'`).run()
  db.prepare(`DELETE FROM domain_claims WHERE domain LIKE '${TEST_PREFIX}%'`).run()
}

describe('verifyClaim() atomic domain_verified updates and race protection (#300)', () => {
  let dnsMock

  beforeEach(() => {
    cleanup()
    dnsMock = mock.method(dns.promises, 'lookup', async () => ({ address: '93.184.216.34', family: 4 }))
  })

  afterEach(() => {
    dnsMock.mock.restore()
    cleanup()
  })

  it('sets domain_verified=1 on active and retroactively approved pending rows while leaving soft-deleted, rejected, retired, and other-host rows untouched', async () => {
    const host = `${TEST_PREFIX}-mixed-${randomUUID().slice(0, 8)}.example.com`
    const otherHost = `${TEST_PREFIX}-other-${randomUUID().slice(0, 8)}.example.com`
    const { hash } = seedPendingClaim(host)

    // (a) already-active non-deleted, domain_verified=0, custom approval_reason, stale updated_at
    const idActiveUnflagged = seedService({
      hostname: host,
      path: '/a-active-unflagged',
      status: 'active',
      domain_verified: 0,
      provider_deleted: 0,
      approval_reason: 'partner-gateway',
    })

    // (b) already-active non-deleted, already domain_verified=1, stale updated_at
    const idActiveAlreadyVerified = seedService({
      hostname: host,
      path: '/b-active-verified',
      status: 'active',
      domain_verified: 1,
      provider_deleted: 0,
      approval_reason: 'manual',
    })

    // (c) pending non-deleted, domain_verified=0
    const idPending = seedService({
      hostname: host,
      path: '/c-pending',
      status: 'pending',
      domain_verified: 0,
      provider_deleted: 0,
      approval_reason: null,
    })

    // (d) soft-deleted active row
    const idSoftDeletedActive = seedService({
      hostname: host,
      path: '/d-deleted-active',
      status: 'active',
      domain_verified: 0,
      provider_deleted: 1,
      approval_reason: 'manual',
    })

    // (e) soft-deleted pending row
    const idSoftDeletedPending = seedService({
      hostname: host,
      path: '/e-deleted-pending',
      status: 'pending',
      domain_verified: 0,
      provider_deleted: 1,
      approval_reason: null,
    })

    // (f) rejected and retired rows
    const idRejected = seedService({
      hostname: host,
      path: '/f-rejected',
      status: 'rejected',
      domain_verified: 0,
      provider_deleted: 0,
      approval_reason: null,
    })
    const idRetired = seedService({
      hostname: host,
      path: '/f-retired',
      status: 'retired',
      domain_verified: 0,
      provider_deleted: 0,
      approval_reason: null,
    })

    // (g) pending row on a different hostname
    const idOtherHostPending = seedService({
      hostname: otherHost,
      path: '/g-other-pending',
      status: 'pending',
      domain_verified: 0,
      provider_deleted: 0,
      approval_reason: null,
    })

    const result = await verifyClaim(host, {
      fetchFn: async () => ({
        status: 200,
        headers: new Map(),
        text: async () => `${hash}\n`,
      }),
    })

    assert.equal(result.status, 200)
    assert.equal(result.data.domain, host)
    assert.equal(result.data.status, 'verified')
    assert.equal(result.data.retroactively_approved, 1)
    assert.equal(result.data.services_count, 3)

    // Row (a): flagged as domain_verified=1, approval_reason preserved, updated_at refreshed
    const rowA = getService(idActiveUnflagged)
    assert.equal(rowA.status, 'active')
    assert.equal(rowA.domain_verified, 1)
    assert.equal(rowA.approval_reason, 'partner-gateway')
    assert.notEqual(rowA.updated_at, STALE_TS, 'updated_at should refresh when flipping domain_verified 0 -> 1')

    // Row (b): stays domain_verified=1 with updated_at unchanged
    const rowB = getService(idActiveAlreadyVerified)
    assert.equal(rowB.status, 'active')
    assert.equal(rowB.domain_verified, 1)
    assert.equal(rowB.approval_reason, 'manual')
    assert.equal(rowB.updated_at, STALE_TS, 'already-verified active row should not be rewritten')

    // Row (c): immediately active + domain-verified + domain_verified=1 without boot backfill
    const rowC = getService(idPending)
    assert.equal(rowC.status, 'active')
    assert.equal(rowC.approval_reason, 'domain-verified')
    assert.equal(rowC.domain_verified, 1, 'retroactively approved pending row must get domain_verified=1 immediately')
    assert.notEqual(rowC.updated_at, STALE_TS)

    // Row (d): soft-deleted active row untouched
    const rowD = getService(idSoftDeletedActive)
    assert.equal(rowD.status, 'active')
    assert.equal(rowD.provider_deleted, 1)
    assert.equal(rowD.domain_verified, 0)
    assert.equal(rowD.updated_at, STALE_TS)

    // Row (e): soft-deleted pending row untouched
    const rowE = getService(idSoftDeletedPending)
    assert.equal(rowE.status, 'pending')
    assert.equal(rowE.provider_deleted, 1)
    assert.equal(rowE.domain_verified, 0)
    assert.equal(rowE.approval_reason, null)
    assert.equal(rowE.updated_at, STALE_TS)

    // Row (f): rejected and retired rows untouched
    const rowRejected = getService(idRejected)
    assert.equal(rowRejected.status, 'rejected')
    assert.equal(rowRejected.domain_verified, 0)
    assert.equal(rowRejected.updated_at, STALE_TS)

    const rowRetired = getService(idRetired)
    assert.equal(rowRetired.status, 'retired')
    assert.equal(rowRetired.domain_verified, 0)
    assert.equal(rowRetired.updated_at, STALE_TS)

    // Row (g): different hostname untouched
    const rowG = getService(idOtherHostPending)
    assert.equal(rowG.status, 'pending')
    assert.equal(rowG.domain_verified, 0)
    assert.equal(rowG.updated_at, STALE_TS)

    // Claim itself is verified
    const claim = db.prepare('SELECT status, verified_at FROM domain_claims WHERE domain = ?').get(host)
    assert.equal(claim.status, 'verified')
    assert.ok(claim.verified_at)
  })

  it('handles NULL status, provider_deleted, and domain_verified on active rows', async () => {
    const host = `${TEST_PREFIX}-nulls-${randomUUID().slice(0, 8)}.example.com`
    const { hash } = seedPendingClaim(host)

    const idNullActive = seedService({
      hostname: host,
      path: '/null-active',
      status: null,
      domain_verified: null,
      provider_deleted: null,
      approval_reason: null,
    })

    const result = await verifyClaim(host, {
      fetchFn: async () => ({
        status: 200,
        headers: new Map(),
        text: async () => hash,
      }),
    })

    assert.equal(result.status, 200)
    assert.equal(result.data.services_count, 1)
    assert.equal(result.data.retroactively_approved, 0)

    const row = getService(idNullActive)
    assert.equal(row.domain_verified, 1)
    assert.notEqual(row.updated_at, STALE_TS)
  })

  describe('mid-flight claim mutation races during fetchFn', () => {
    function setupRace(label) {
      const host = `${TEST_PREFIX}-race-${label}-${randomUUID().slice(0, 8)}.example.com`
      const { id: claimId, hash } = seedPendingClaim(host)
      const activeId = seedService({
        hostname: host,
        path: '/active',
        status: 'active',
        domain_verified: 0,
      })
      const pendingId = seedService({
        hostname: host,
        path: '/pending',
        status: 'pending',
        domain_verified: 0,
      })
      return { host, claimId, hash, activeId, pendingId }
    }

    function assertServicesUntouched(activeId, pendingId) {
      const active = getService(activeId)
      assert.equal(active.status, 'active')
      assert.equal(active.domain_verified, 0, 'active row must remain unflagged on race')
      assert.equal(active.updated_at, STALE_TS)

      const pending = getService(pendingId)
      assert.equal(pending.status, 'pending', 'pending row must remain pending on race')
      assert.equal(pending.domain_verified, 0, 'pending row must remain unflagged on race')
      assert.equal(pending.approval_reason, null)
      assert.equal(pending.updated_at, STALE_TS)
    }

    it('returns 410 and leaves services untouched if claim is revoked mid-flight', async () => {
      const { host, claimId, hash, activeId, pendingId } = setupRace('revoked')

      const result = await verifyClaim(host, {
        fetchFn: async () => {
          db.prepare("UPDATE domain_claims SET status = 'revoked' WHERE id = ?").run(claimId)
          return { status: 200, headers: new Map(), text: async () => hash }
        },
      })

      assert.equal(result.status, 410)
      assert.ok(result.error.toLowerCase().includes('revoked'))
      assertServicesUntouched(activeId, pendingId)

      const claim = db.prepare('SELECT status FROM domain_claims WHERE id = ?').get(claimId)
      assert.equal(claim.status, 'revoked')
    })

    it('returns 410 and leaves services untouched if claim expires mid-flight', async () => {
      const { host, claimId, hash, activeId, pendingId } = setupRace('expired')

      const result = await verifyClaim(host, {
        fetchFn: async () => {
          db.prepare("UPDATE domain_claims SET status = 'expired' WHERE id = ?").run(claimId)
          return { status: 200, headers: new Map(), text: async () => hash }
        },
      })

      assert.equal(result.status, 410)
      assert.ok(result.error.toLowerCase().includes('expired'))
      assertServicesUntouched(activeId, pendingId)

      const claim = db.prepare('SELECT status FROM domain_claims WHERE id = ?').get(claimId)
      assert.equal(claim.status, 'expired')
    })

    it('returns 409 and leaves services untouched if claim is verified mid-flight', async () => {
      const { host, claimId, hash, activeId, pendingId } = setupRace('verified')

      const result = await verifyClaim(host, {
        fetchFn: async () => {
          db.prepare("UPDATE domain_claims SET status = 'verified', verified_at = datetime('now') WHERE id = ?").run(claimId)
          return { status: 200, headers: new Map(), text: async () => hash }
        },
      })

      assert.equal(result.status, 409)
      assert.ok(result.error.toLowerCase().includes('already verified'))
      assertServicesUntouched(activeId, pendingId)

      const claim = db.prepare('SELECT status FROM domain_claims WHERE id = ?').get(claimId)
      assert.equal(claim.status, 'verified')
    })

    it('returns 409 and leaves pending claim + services untouched if verification_token rotates mid-flight', async () => {
      const { host, claimId, hash, activeId, pendingId } = setupRace('rotated')
      let rotatedHash

      const result = await verifyClaim(host, {
        fetchFn: async () => {
          const rotated = initiateClaim(host)
          assert.equal(rotated.status, 200)
          rotatedHash = rotated.data.verification_hash
          return { status: 200, headers: new Map(), text: async () => hash }
        },
      })

      assert.equal(result.status, 409)
      assertServicesUntouched(activeId, pendingId)

      const claim = db.prepare('SELECT status, verification_token FROM domain_claims WHERE id = ?').get(claimId)
      assert.equal(claim.status, 'pending')
      assert.equal(claim.verification_token, rotatedHash)
    })

    it('returns 404 and leaves services untouched if claim is deleted mid-flight', async () => {
      const { host, claimId, hash, activeId, pendingId } = setupRace('deleted')

      const result = await verifyClaim(host, {
        fetchFn: async () => {
          db.prepare('DELETE FROM domain_claims WHERE id = ?').run(claimId)
          return { status: 200, headers: new Map(), text: async () => hash }
        },
      })

      assert.equal(result.status, 404)
      assertServicesUntouched(activeId, pendingId)

      const claim = db.prepare('SELECT * FROM domain_claims WHERE domain = ?').get(host)
      assert.equal(claim, undefined)
    })
  })

  it('clears is_template and janitor_flagged_template on active and retro-approved rows without touching clean verified or inactive/deleted/other-host rows (#562)', async () => {
    const host = `${TEST_PREFIX}-tpl-${randomUUID().slice(0, 8)}.example.com`
    const otherHost = `${TEST_PREFIX}-tpl-other-${randomUUID().slice(0, 8)}.example.com`
    const { hash } = seedPendingClaim(host)

    // Active unverified row with both template flags set
    const idActiveUnverified = seedService({
      hostname: host,
      path: '/active-unverified',
      status: 'active',
      domain_verified: 0,
      is_template: 1,
      janitor_flagged_template: 1,
    })

    // Already-verified active row with is_template=1 only
    const idVerifiedTemplate = seedService({
      hostname: host,
      path: '/verified-template',
      status: 'active',
      domain_verified: 1,
      is_template: 1,
      janitor_flagged_template: 0,
    })

    // Already-verified active row with janitor_flagged_template=1 only
    const idVerifiedJanitor = seedService({
      hostname: host,
      path: '/verified-janitor',
      status: 'active',
      domain_verified: 1,
      is_template: 0,
      janitor_flagged_template: 1,
    })

    // Already-verified clean row — updated_at MUST NOT change
    const idVerifiedClean = seedService({
      hostname: host,
      path: '/verified-clean',
      status: 'active',
      domain_verified: 1,
      is_template: 0,
      janitor_flagged_template: 0,
    })

    // Pending row with both template flags set — retroactively approved + cleared
    const idPendingTemplate = seedService({
      hostname: host,
      path: '/pending-template',
      status: 'pending',
      domain_verified: 0,
      is_template: 1,
      janitor_flagged_template: 1,
    })

    // Rows that MUST remain completely untouched
    const idSoftDeleted = seedService({
      hostname: host,
      path: '/soft-deleted',
      status: 'active',
      provider_deleted: 1,
      domain_verified: 0,
      is_template: 1,
      janitor_flagged_template: 1,
    })
    const idRejected = seedService({
      hostname: host,
      path: '/rejected',
      status: 'rejected',
      domain_verified: 0,
      is_template: 1,
      janitor_flagged_template: 1,
    })
    const idRetired = seedService({
      hostname: host,
      path: '/retired',
      status: 'retired',
      domain_verified: 0,
      is_template: 1,
      janitor_flagged_template: 1,
    })
    const idOtherHost = seedService({
      hostname: otherHost,
      path: '/other-host',
      status: 'active',
      domain_verified: 0,
      is_template: 1,
      janitor_flagged_template: 1,
    })

    const result = await verifyClaim(host, {
      fetchFn: async () => ({
        status: 200,
        headers: new Map(),
        text: async () => `${hash}\n`,
      }),
    })

    assert.equal(result.status, 200)
    assert.equal(result.data.retroactively_approved, 1)
    assert.equal(result.data.services_count, 5)

    for (const [label, id] of [
      ['active unverified', idActiveUnverified],
      ['already verified with is_template=1', idVerifiedTemplate],
      ['already verified with janitor_flagged_template=1', idVerifiedJanitor],
    ]) {
      const row = getService(id)
      assert.equal(row.domain_verified, 1, `${label}: domain_verified=1`)
      assert.equal(row.is_template, 0, `${label}: is_template cleared to 0`)
      assert.equal(row.janitor_flagged_template, 0, `${label}: janitor_flagged_template cleared to 0`)
      assert.notEqual(row.updated_at, STALE_TS, `${label}: updated_at refreshed`)
    }

    const rowClean = getService(idVerifiedClean)
    assert.equal(rowClean.domain_verified, 1)
    assert.equal(rowClean.is_template, 0)
    assert.equal(rowClean.janitor_flagged_template, 0)
    assert.equal(rowClean.updated_at, STALE_TS, 'already-verified clean row must keep updated_at unchanged')

    const rowPending = getService(idPendingTemplate)
    assert.equal(rowPending.status, 'active')
    assert.equal(rowPending.approval_reason, 'domain-verified')
    assert.equal(rowPending.domain_verified, 1)
    assert.equal(rowPending.is_template, 0)
    assert.equal(rowPending.janitor_flagged_template, 0)
    assert.notEqual(rowPending.updated_at, STALE_TS)

    for (const [label, id] of [
      ['soft-deleted', idSoftDeleted],
      ['rejected', idRejected],
      ['retired', idRetired],
      ['other-host', idOtherHost],
    ]) {
      const row = getService(id)
      assert.equal(row.domain_verified, 0, `${label}: domain_verified untouched`)
      assert.equal(row.is_template, 1, `${label}: is_template untouched`)
      assert.equal(row.janitor_flagged_template, 1, `${label}: janitor_flagged_template untouched`)
      assert.equal(row.updated_at, STALE_TS, `${label}: updated_at untouched`)
    }
  })
})
