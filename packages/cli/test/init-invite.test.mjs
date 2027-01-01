import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { redactSecrets } from '../src/api.mjs'
import { saveCredentials } from '../src/config-merge.mjs'
import { runCli } from '../bin/402index.mjs'

const FAKE_INVITE = 'beta_InviteCodeTest1234567890_-'
const FAKE_ACCOUNT_TOKEN = '402a_MasterAccountTokenSecret1234567890-'
const FAKE_VK_ID = 'vk_a1b2c3d4e5f60123456789abcdef0123'
const FAKE_API_KEY = `${FAKE_VK_ID}.macaroonSignaturePart12345`

async function startLocalServer(t, handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const addr = server.address()
  return `http://127.0.0.1:${addr.port}`
}

describe('CLI init --invite & beta_/402a_ secret redaction', () => {
  it('redactSecrets strips beta_* invite codes and 402a_* account tokens', () => {
    const raw = `Error redeeming ${FAKE_INVITE} with ${FAKE_ACCOUNT_TOKEN} and ${FAKE_API_KEY}`
    const safe = redactSecrets(raw)
    assert.ok(!safe.includes(FAKE_INVITE))
    assert.ok(!safe.includes(FAKE_ACCOUNT_TOKEN))
    assert.ok(!safe.includes(FAKE_API_KEY))
  })

  it('rejects --invite combined with --api-key', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'cli-invite-mutex-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    let err = ''
    const code = await runCli(
      ['init', '--invite', FAKE_INVITE, '--api-key', FAKE_API_KEY, '--yes'],
      {
        homeDir: home,
        env: {},
        stdout: { write: () => {} },
        stderr: { write: (s) => { err += s } },
      }
    )
    assert.equal(code, 1)
    assert.match(err, /--invite.*--api-key|--api-key.*--invite/i)
    assert.ok(!err.includes(FAKE_INVITE), 'error output must never echo raw invite code')
    assert.ok(!err.includes(FAKE_API_KEY), 'error output must never echo raw api key')
  })

  it('--invite overrides ambient INDEX402_API_KEY, sends zero Authorization header, writes ONLY <vk>.<macaroon> to credentials & MCP configs, prints 402a_ to stderr only, and omits all secrets from stdout JSON', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'cli-invite-ok-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    mkdirSync(join(home, '.claude'), { recursive: true })
    // Pre-seed stored credentials for a different origin to prove requireAuth: false + token: null ignores both stored creds and ambient INDEX402_API_KEY
    saveCredentials(home, {
      api_key: 'vk_00000000000000000000000000000000.oldstoredtoken',
      base_url: 'https://other.example',
    })

    let capturedReq = null
    const baseUrl = await startLocalServer(t, (req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        capturedReq = {
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: JSON.parse(body),
        }
        res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({
          ok: true,
          account_id: 'acct_11223344556677889900aabbccddeeff',
          account_token: FAKE_ACCOUNT_TOKEN,
          api_key: FAKE_API_KEY,
          vk_id: FAKE_VK_ID,
          balance: { beta_paid_micros: 5_000_000, total_micros: 5_000_000 },
          beta: { grant_method: 'beta_invite', credit_micros: 5_000_000, max_price_micros: 250_000, excluded_host: null },
        }))
      })
    })

    let stdout = ''
    let stderr = ''
    const code = await runCli(
      ['init', '--invite', FAKE_INVITE, '--client', 'claude', '--yes', '--base-url', baseUrl],
      {
        homeDir: home,
        env: { INDEX402_API_KEY: 'vk_ambient999999999999999999999999.ambientsecret' },
        stdout: { write: (s) => { stdout += s } },
        stderr: { write: (s) => { stderr += s } },
      }
    )
    assert.equal(code, 0, stderr)

    // 1. Outgoing request had NO Authorization header and posted { code } to /v1/beta/redeem
    assert.equal(capturedReq.method, 'POST')
    assert.equal(capturedReq.url, '/v1/beta/redeem')
    assert.equal(capturedReq.headers.authorization, undefined, 'must never leak ambient INDEX402_API_KEY on /v1/beta/redeem')
    assert.deepEqual(capturedReq.body, { code: FAKE_INVITE })

    // 2. ~/.402index/credentials.json contains ONLY <vk>.<macaroon>, NEVER 402a_*
    const credRaw = readFileSync(join(home, '.402index', 'credentials.json'), 'utf8')
    const credJson = JSON.parse(credRaw)
    assert.equal(credJson.api_key, FAKE_API_KEY)
    assert.ok(!credRaw.includes(FAKE_ACCOUNT_TOKEN), 'credentials.json must NEVER store 402a_*')
    assert.ok(!credRaw.includes(FAKE_INVITE), 'credentials.json must NEVER store beta_*')

    // 3. Claude MCP config contains ONLY <vk>.<macaroon>, NEVER 402a_*
    const claudeRaw = readFileSync(join(home, '.claude.json'), 'utf8')
    const claudeJson = JSON.parse(claudeRaw)
    assert.equal(claudeJson.mcpServers['402index'].headers.Authorization, `Bearer ${FAKE_API_KEY}`)
    assert.ok(!claudeRaw.includes(FAKE_ACCOUNT_TOKEN), 'MCP config must NEVER store 402a_*')

    // 4. stderr prints one-time 402a_ with non-recoverable warning
    assert.ok(stderr.includes(FAKE_ACCOUNT_TOKEN), 'stderr must display one-time 402a_ account token')
    assert.match(stderr, /non-recoverable/i)

    // 5. stdout JSON omits ALL secrets
    assert.ok(!stdout.includes(FAKE_ACCOUNT_TOKEN), 'stdout JSON must omit 402a_*')
    assert.ok(!stdout.includes(FAKE_API_KEY), 'stdout JSON must omit <vk>.<macaroon>')
    assert.ok(!stdout.includes(FAKE_INVITE), 'stdout JSON must omit beta_*')
    const summary = JSON.parse(stdout)
    assert.equal(summary.ok, true)
    assert.equal(summary.auth_method, 'beta_invite')
    assert.equal(summary.account_id, 'acct_11223344556677889900aabbccddeeff')
  })

  it('redacts echoed beta_* or 402a_* tokens when /v1/beta/redeem returns an error', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'cli-invite-err-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))

    const baseUrl = await startLocalServer(t, (_req, res) => {
      res.writeHead(409, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: false,
        error: 'INVITE_ALREADY_REDEEMED',
        detail: `Invite ${FAKE_INVITE} already used by ${FAKE_ACCOUNT_TOKEN}`,
      }))
    })

    let stderr = ''
    const code = await runCli(
      ['init', '--invite', FAKE_INVITE, '--yes', '--base-url', baseUrl],
      {
        homeDir: home,
        env: {},
        stdout: { write: () => {} },
        stderr: { write: (s) => { stderr += s } },
      }
    )
    assert.equal(code, 1)
    assert.ok(!stderr.includes(FAKE_INVITE))
    assert.ok(!stderr.includes(FAKE_ACCOUNT_TOKEN))
  })
})
