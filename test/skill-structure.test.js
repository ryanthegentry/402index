import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const ROOT_SKILL_PATH = join(ROOT, 'SKILL.md')
const STAGED_V2_SKILL_PATH = join(ROOT, 'docs', 'SKILL.v2.md')
const MIRROR_SKILL_PATH = join(ROOT, 'skills', '402index', 'SKILL.md')
const CLI_SKILL_PATH = join(ROOT, 'packages', 'cli', 'SKILL.md')
const MARKETPLACE_PATH = join(ROOT, '.claude-plugin', 'marketplace.json')

const skill = readFileSync(STAGED_V2_SKILL_PATH, 'utf8')
const lines = skill.split('\n')

describe('SKILL.md v2 structure & 3-way parity', () => {
  it('uses agentskills.io frontmatter with name, description, metadata.version "2.0.0", and metadata.homepage', () => {
    const fmStart = lines.indexOf('---')
    const fmEnd = lines.indexOf('---', fmStart + 1)
    assert.equal(fmStart, 0, 'SKILL.md must start with YAML frontmatter ---')
    assert.ok(fmEnd > fmStart, 'SKILL.md frontmatter must be closed with ---')
    const fm = lines.slice(fmStart + 1, fmEnd).join('\n')

    assert.match(fm, /^name:\s*402index\s*$/m, 'frontmatter must declare name: 402index')
    assert.match(fm, /^description:\s*.+/m, 'frontmatter must declare description')
    assert.match(fm, /^metadata:\s*$/m, 'frontmatter must include metadata: block')
    assert.match(fm, /^\s+version:\s*"2\.0\.0"\s*$/m, 'metadata.version must be "2.0.0"')
    assert.match(fm, /^\s+homepage:\s*https:\/\/402index\.io\s*$/m, 'metadata.homepage must be https://402index.io')
  })

  it('leads with npx 402index init and https://402index.io/mcp rather than wallet setup', () => {
    const initIdx = skill.indexOf('npx 402index init')
    const mcpIdx = skill.indexOf('https://402index.io/mcp')
    const fallbackIdx = skill.indexOf('## Self-Custody Fallback')
    assert.ok(initIdx !== -1, 'SKILL.md must document npx 402index init')
    assert.ok(mcpIdx !== -1, 'SKILL.md must document https://402index.io/mcp')
    assert.ok(fallbackIdx !== -1, 'SKILL.md must include ## Self-Custody Fallback appendix')
    assert.ok(initIdx < fallbackIdx, 'npx 402index init must appear before Self-Custody Fallback')
    assert.ok(mcpIdx < fallbackIdx, 'https://402index.io/mcp must appear before Self-Custody Fallback')
  })

  it('documents all CLI commands and the 5 canonical failover routes', () => {
    for (const cmd of [
      '402index search',
      '402index quote',
      '402index route',
      '402index invoke',
      '402index balance',
      '402index verify-receipt',
    ]) {
      assert.ok(skill.includes(cmd), `SKILL.md must document "${cmd}"`)
    }

    for (const slug of [
      'web-search',
      'web-scrape',
      'company-filings',
      'compliance-check',
      'crypto-market',
    ]) {
      assert.ok(skill.includes(slug), `SKILL.md must document canonical route "${slug}"`)
    }
  })

  it('contains zero @402index/mcp-server install snippets and does not reference legacy v1 wording', () => {
    assert.equal(
      skill.includes('@402index/mcp-server'),
      false,
      'SKILL.md v2 must contain zero @402index/mcp-server snippets'
    )
    assert.equal(
      skill.includes('Claude Code (or any agent)'),
      false,
      'SKILL.md must not contain "Claude Code (or any agent)"'
    )
  })

  it('keeps docs/SKILL.v2.md, skills/402index/SKILL.md, and packages/cli/SKILL.md byte-for-byte identical while keeping live SKILL.md intact', () => {
    assert.ok(existsSync(ROOT_SKILL_PATH), 'live root SKILL.md must exist')
    assert.ok(readFileSync(ROOT_SKILL_PATH, 'utf8').trim().length > 0, 'live root SKILL.md must be non-empty')
    assert.ok(existsSync(STAGED_V2_SKILL_PATH), 'docs/SKILL.v2.md must exist')
    assert.ok(existsSync(MIRROR_SKILL_PATH), 'skills/402index/SKILL.md must exist')
    assert.ok(existsSync(CLI_SKILL_PATH), 'packages/cli/SKILL.md must exist')

    const stagedBuf = readFileSync(STAGED_V2_SKILL_PATH)
    const mirrorBuf = readFileSync(MIRROR_SKILL_PATH)
    const cliBuf = readFileSync(CLI_SKILL_PATH)

    assert.ok(stagedBuf.equals(mirrorBuf), 'skills/402index/SKILL.md must be byte-for-byte identical to docs/SKILL.v2.md')
    assert.ok(stagedBuf.equals(cliBuf), 'packages/cli/SKILL.md must be byte-for-byte identical to docs/SKILL.v2.md')
  })

  it('documents account_status (not account_and_receipts) and publish-cli.yml checks docs/SKILL.v2.md parity', () => {
    assert.ok(skill.includes('`account_status`'), 'docs/SKILL.v2.md must document `account_status`')
    assert.equal(skill.includes('account_and_receipts'), false, 'docs/SKILL.v2.md must not reference account_and_receipts')

    const publishCliPath = join(ROOT, '.github', 'workflows', 'publish-cli.yml')
    const workflow = readFileSync(publishCliPath, 'utf8')
    assert.ok(
      workflow.includes('cmp -s docs/SKILL.v2.md skills/402index/SKILL.md'),
      'publish-cli.yml must compare docs/SKILL.v2.md against skills/402index/SKILL.md'
    )
    assert.ok(
      workflow.includes('cmp -s docs/SKILL.v2.md packages/cli/SKILL.md'),
      'publish-cli.yml must compare docs/SKILL.v2.md against packages/cli/SKILL.md'
    )
  })

  it('validates .claude-plugin/marketplace.json referencing ./skills/402index', () => {
    assert.ok(existsSync(MARKETPLACE_PATH), '.claude-plugin/marketplace.json must exist')
    const manifest = JSON.parse(readFileSync(MARKETPLACE_PATH, 'utf8'))
    assert.equal(manifest.name, '402index')
    assert.ok(Array.isArray(manifest.plugins) && manifest.plugins.length >= 1, 'plugins array must be non-empty')

    const plugin = manifest.plugins.find((p) => p.name === '402index')
    assert.ok(plugin, 'marketplace.json must include plugin named "402index"')
    assert.ok(Array.isArray(plugin.skills), 'plugin.skills must be an array')
    assert.ok(plugin.skills.includes('./skills/402index'), 'plugin.skills must reference ./skills/402index')

    for (const skillDir of plugin.skills) {
      const skillFile = resolve(ROOT, skillDir, 'SKILL.md')
      assert.ok(existsSync(skillFile), `Referenced skill file must exist: ${skillFile}`)
    }
  })
})
