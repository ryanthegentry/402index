import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import http from 'node:http'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { canonicalJson, computePublicKeyId, hashLeaf } from '../src/verify-receipt.mjs'

function spawnAsync(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => { stdout += c })
    child.stderr.on('data', (c) => { stderr += c })
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

const CLI_DIR = fileURLToPath(new URL('..', import.meta.url))
const FAKE_TOKEN = 'vk_packtest001.syntheticmacaroontokenvalue'

describe('packages/cli npm pack + isolated symlink smoke test', () => {
  it('packs cleanly matching .tarball-allowlist.txt, runs via symlinked bin with 0755 across all subcommands, and installs bundled SKILL.md offline', async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), 'cli-pack-smoke-'))
    const fakeHome = mkdtempSync(join(tmpdir(), 'cli-pack-home-'))
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true })
      rmSync(fakeHome, { recursive: true, force: true })
    })

    // Pre-create opencode.jsonc to verify opencode prefers .jsonc over .json when present
    const opencodeDir = join(fakeHome, '.config', 'opencode')
    mkdirSync(opencodeDir, { recursive: true })
    const opencodeJsonc = join(opencodeDir, 'opencode.jsonc')
    writeFileSync(opencodeJsonc, '// existing opencode jsonc\n{\n  "model": "claude",\n}\n', 'utf8')

    // 1. Check tarball allowlist via npm pack --dry-run --json
    const dryRaw = execFileSync('npm', ['pack', '--dry-run', '--json'], {
      cwd: CLI_DIR,
      encoding: 'utf8',
    })
    const dryInfo = JSON.parse(dryRaw)
    const actualFiles = dryInfo[0].files.map((f) => f.path.replace(/^package\//, '')).sort()
    const expectedFiles = readFileSync(join(CLI_DIR, '.tarball-allowlist.txt'), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .sort()
    assert.deepEqual(actualFiles, expectedFiles, 'packed files must match .tarball-allowlist.txt exactly')

    // 2. Pack into workDir and extract completely outside the repo
    const packOut = execFileSync('npm', ['pack', '--pack-destination', workDir], {
      cwd: CLI_DIR,
      encoding: 'utf8',
    }).trim().split(/\r?\n/).pop()
    const tgzPath = join(workDir, packOut)
    assert.ok(existsSync(tgzPath), `expected tarball at ${tgzPath}`)

    const installDir = join(workDir, 'isolated-app')
    const pkgDir = join(installDir, 'node_modules', '402index')
    const binDir = join(installDir, 'node_modules', '.bin')
    mkdirSync(pkgDir, { recursive: true })
    mkdirSync(binDir, { recursive: true })

    execFileSync('tar', ['-xzf', tgzPath, '--strip-components=1', '-C', pkgDir])

    // 3. Verify bin/402index.mjs has 0755 executable permissions inside the tarball
    const extractedBin = join(pkgDir, 'bin', '402index.mjs')
    const binMode = statSync(extractedBin).mode & 0o777
    assert.equal(binMode & 0o111, 0o111, `extracted bin must be executable, got 0${binMode.toString(8)}`)

    // 4. Create symlinked node_modules/.bin/402index (tests dual-side realpathSync)
    const symlinkBin = join(binDir, '402index')
    symlinkSync('../402index/bin/402index.mjs', symlinkBin)

    // 5. Run symlinked CLI: init --api-key ... --client all --yes in isolated cwd + fake HOME
    const env = { ...process.env, HOME: fakeHome }
    delete env.INDEX402_API_KEY
    const res = spawnSync(symlinkBin, [
      'init', '--api-key', FAKE_TOKEN, '--client', 'all', '--yes',
    ], {
      cwd: workDir,
      encoding: 'utf8',
      env,
    })

    assert.equal(res.status, 0, `init via symlinked bin failed (status ${res.status}):\nstderr: ${res.stderr}\nstdout: ${res.stdout}`)
    assert.ok(!res.stdout.includes(FAKE_TOKEN), 'stdout must NEVER leak raw token')
    assert.ok(!res.stderr.includes(FAKE_TOKEN), 'stderr must NEVER leak raw token')

    const summary = JSON.parse(res.stdout)
    assert.equal(summary.ok, true)
    assert.equal(summary.clients.length, 6)

    // Verify credentials file permissions
    const credPath = join(fakeHome, '.402index', 'credentials.json')
    assert.equal(statSync(join(fakeHome, '.402index')).mode & 0o777, 0o700)
    assert.equal(statSync(credPath).mode & 0o777, 0o600)

    // Verify all 6 client configs + bundled SKILL.md were installed offline with zero ENOENT
    const bundledSkill = readFileSync(join(pkgDir, 'SKILL.md'), 'utf8')
    const expectedSkillPaths = [
      join(fakeHome, '.claude', 'skills', '402index', 'SKILL.md'),
      join(fakeHome, '.cursor', 'skills', '402index', 'SKILL.md'),
      join(fakeHome, '.codex', 'skills', '402index', 'SKILL.md'),
      join(fakeHome, '.hermes', 'skills', '402index', 'SKILL.md'),
      join(fakeHome, '.config', 'opencode', 'skills', '402index', 'SKILL.md'),
      join(fakeHome, '.openclaw', 'skills', '402index', 'SKILL.md'),
    ]
    for (const sp of expectedSkillPaths) {
      assert.ok(existsSync(sp), `expected installed SKILL.md at ${sp}`)
      assert.equal(readFileSync(sp, 'utf8'), bundledSkill, `installed skill at ${sp} must match bundled SKILL.md`)
    }

    const expectedConfigPaths = [
      join(fakeHome, '.claude.json'),
      join(fakeHome, '.cursor', 'mcp.json'),
      join(fakeHome, '.codex', 'config.toml'),
      join(fakeHome, '.hermes', 'config.yaml'),
      opencodeJsonc,
      join(fakeHome, '.openclaw', 'openclaw.json'),
    ]
    for (const cp of expectedConfigPaths) {
      assert.ok(existsSync(cp), `expected client config at ${cp}`)
      assert.equal(statSync(cp).mode & 0o777, 0o600, `config ${cp} with Bearer token must be 0600`)
      assert.ok(readFileSync(cp, 'utf8').includes('https://402index.io/mcp'))
    }
    assert.ok(readFileSync(opencodeJsonc, 'utf8').includes('// existing opencode jsonc'))
    assert.equal(existsSync(join(opencodeDir, 'opencode.json')), false, 'must prefer opencode.jsonc when present')

    // Verify zero project-local files were created in workDir
    assert.equal(existsSync(join(workDir, '.mcp.json')), false, 'must never write project-local configs')
    assert.equal(existsSync(join(workDir, '.claude.json')), false, 'must never write project-local configs')

    // 6. Verify fail-closed preservation on corrupted client config
    const corruptHome = mkdtempSync(join(tmpdir(), 'cli-corrupt-home-'))
    t.after(() => rmSync(corruptHome, { recursive: true, force: true }))
    const brokenClaude = join(corruptHome, '.claude.json')
    writeFileSync(brokenClaude, '{ broken json', 'utf8')
    const badInit = spawnSync(symlinkBin, [
      'init', '--api-key', FAKE_TOKEN, '--client', 'claude', '--yes',
    ], { cwd: workDir, encoding: 'utf8', env: { ...env, HOME: corruptHome } })
    assert.notEqual(badInit.status, 0, 'corrupted config must exit non-zero')
    assert.equal(readFileSync(brokenClaude, 'utf8'), '{ broken json', 'corrupted config must not be mutated')

    // 7. Exercise search, quote, route, invoke, balance, and verify-receipt via symlinked bin against local mock HTTP server
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const pubKeyId = computePublicKeyId(pubPem)
    const samplePayload = {
      buyer_vk_id: 'vk_packtest001',
      charged_usd: 0.01,
      delivered: true,
      latency_ms: 55,
      ledger_id: 1,
      loss_sats: 0,
      rail: 'l402',
      refund_reason: null,
      resolved_at: '2026-12-30T12:00:00Z',
      service_id: 'svc-1',
      tool_schema_hash: 'aa'.repeat(32),
      upstream: 'https://api.example.com/v1/search',
      upstream_payment_proof: 'bb'.repeat(32),
    }
    const leafHex = hashLeaf(canonicalJson(samplePayload)).toString('hex')
    const sth = canonicalJson({ public_key_id: pubKeyId, tree_root: leafHex, tree_size: 1 })
    const sigB64 = sign(null, Buffer.from(sth, 'utf8'), privateKey).toString('base64')

    const seen = []
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, idem: req.headers['idempotency-key'], body: raw ? JSON.parse(raw) : null })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (req.url.startsWith('/v1/discover')) {
          res.end(JSON.stringify({ ok: true, canonical_routes: [], services: [], total: 0, degraded: false }))
        } else if (req.url === '/v1/quote') {
          res.end(JSON.stringify({ ok: true, quoted_usd: 0.01 }))
        } else if (req.url === '/v1/route/web-search') {
          res.end(JSON.stringify({ ok: true, route: 'web-search', data: { results: [] } }))
        } else if (req.url === '/v1/invoke') {
          res.end(JSON.stringify({ ok: true, capability: 'ai-llm', data: 'hello' }))
        } else if (req.url === '/v1/account/balance') {
          res.end(JSON.stringify({ ok: true, balance: { total_usd: 5.0 } }))
        } else if (req.url === '/v1/receipts/1/proof') {
          res.end(JSON.stringify({
            seq: 1,
            tree_size: 1,
            payload: samplePayload,
            leaf_hash: leafHex,
            tree_root: leafHex,
            proof: [],
            signature: sigB64,
            public_key_id: pubKeyId,
            public_key_pem: pubPem,
          }))
        } else {
          res.writeHead(404)
          res.end(JSON.stringify({ ok: false }))
        }
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise((resolve) => server.close(resolve)))
    const mockBase = `http://127.0.0.1:${server.address().port}`

    // Cross-origin protection: fakeHome has stored base_url=https://402index.io, so overriding
    // --base-url to mockBase MUST fail closed with zero requests received by mockBase.
    const crossOriginRes = await spawnAsync(symlinkBin, ['balance', '--base-url', mockBase], {
      cwd: workDir,
      env,
    })
    assert.notEqual(crossOriginRes.status, 0, 'cross-origin --base-url with stored production credentials must fail closed')
    assert.equal(seen.length, 0, 'mock server must receive zero requests on cross-origin credential mismatch')

    // Initialize a separate mockHome bound to mockBase, then invoke subcommands WITHOUT --base-url
    const mockHome = mkdtempSync(join(tmpdir(), 'cli-pack-mockhome-'))
    t.after(() => rmSync(mockHome, { recursive: true, force: true }))
    const mockEnv = { ...env, HOME: mockHome }
    const mockInit = spawnSync(symlinkBin, [
      'init', '--api-key', FAKE_TOKEN, '--base-url', mockBase, '--yes',
    ], { cwd: workDir, encoding: 'utf8', env: mockEnv })
    assert.equal(mockInit.status, 0, `mockHome init failed: ${mockInit.stderr}`)

    const runSub = (args) => spawnAsync(symlinkBin, args, {
      cwd: workDir,
      env: mockEnv,
    })

    const rSearch = await runSub(['search', 'lightning', '--protocol', 'l402', '--max-usd', '0.05', '--limit', '5'])
    assert.equal(rSearch.status, 0, rSearch.stderr)
    assert.equal(JSON.parse(rSearch.stdout).ok, true)

    const rQuote = await runSub(['quote', 'web-search', '--params', '{"query":"btc"}', '--max-usd', '0.05'])
    assert.equal(rQuote.status, 0, rQuote.stderr)
    assert.equal(JSON.parse(rQuote.stdout).quoted_usd, 0.01)

    const rQuoteInput = await runSub(['quote', 'web-search', '--input', 'latest bitcoin news', '--max-usd', '0.05'])
    assert.equal(rQuoteInput.status, 0, rQuoteInput.stderr)
    assert.equal(JSON.parse(rQuoteInput.stdout).quoted_usd, 0.01)

    const rRoute = await runSub(['route', 'web-search', '--params', '{"query":"btc"}', '--max-usd', '0.05', '--idempotency-key', 'k1'])
    assert.equal(rRoute.status, 0, rRoute.stderr)
    assert.equal(JSON.parse(rRoute.stdout).route, 'web-search')

    const rInvoke = await runSub(['invoke', 'ai-llm', '--input', 'hello', '--max-usd', '0.02', '--idempotency-key', 'k2'])
    assert.equal(rInvoke.status, 0, rInvoke.stderr)
    assert.equal(JSON.parse(rInvoke.stdout).data, 'hello')

    const rBal = await runSub(['balance'])
    assert.equal(rBal.status, 0, rBal.stderr)
    assert.equal(JSON.parse(rBal.stdout).balance.total_usd, 5.0)

    const rVerify = await runSub(['verify-receipt', '1', '--public-key-id', pubKeyId])
    assert.equal(rVerify.status, 0, rVerify.stderr)
    assert.equal(JSON.parse(rVerify.stdout).valid, true)

    assert.equal(seen.length, 7)
    assert.deepEqual(seen[2].body, { capability: 'web-search', input: 'latest bitcoin news', max_price_usd: 0.05 })
    assert.equal(seen[3].idem, 'k1')
    assert.deepEqual(seen[3].body, { query: 'btc', max_price_usd: 0.05 })
    assert.equal(seen[4].idem, 'k2')
    assert.deepEqual(seen[4].body, { capability: 'ai-llm', input: 'hello', max_price_usd: 0.02 })
  })
})
