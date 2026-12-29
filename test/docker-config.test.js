import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')

function readRepoFile(relPath) {
  const fullPath = join(ROOT, relPath)
  assert.ok(existsSync(fullPath), `Expected ${relPath} to exist`)
  return readFileSync(fullPath, 'utf8')
}

function splitStages(dockerfile) {
  const lines = dockerfile.split(/\r?\n/)
  const stages = []
  let current = null
  for (const line of lines) {
    if (/^\s*FROM\s+/i.test(line)) {
      current = { from: line.trim(), lines: [line] }
      stages.push(current)
    } else if (current) {
      current.lines.push(line)
    }
  }
  return stages
}

function parseIgnoreEntries(content) {
  return new Set(
    content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
  )
}

describe('Docker configuration contract (#433)', () => {
  it('root Dockerfile, .dockerignore, router/Dockerfile, and router/.dockerignore exist', () => {
    for (const relPath of ['Dockerfile', '.dockerignore', 'router/Dockerfile', 'router/.dockerignore']) {
      assert.ok(existsSync(join(ROOT, relPath)), `Missing required file: ${relPath}`)
    }
  })

  it('root Dockerfile satisfies two-stage node:22-trixie-slim, restic, TLS, root user, and parity constraints', () => {
    const content = readRepoFile('Dockerfile')
    const stages = splitStages(content)

    assert.equal(stages.length, 2, 'Root Dockerfile must have exactly two stages (builder + runtime)')
    const [builder, runtime] = stages
    const builderText = builder.lines.join('\n')
    const runtimeText = runtime.lines.join('\n')

    assert.match(builder.from, /^FROM\s+node:22-trixie-slim\s+AS\s+builder$/i)
    assert.match(runtime.from, /^FROM\s+node:22-trixie-slim$/i)
    assert.doesNotMatch(content, /node:22-slim\b/i, 'Must not use floating node:22-slim')
    assert.doesNotMatch(content, /bookworm/i, 'Must not use Debian bookworm')
    assert.doesNotMatch(content, /^\s*USER\s+/im, 'Must not set a USER directive (Railway /data is root:root)')

    // Builder stage: native build deps + npm ci --omit=dev (preserving optional sqlite-vec)
    assert.match(builderText, /^\s*WORKDIR\s+\/app\b/m)
    assert.match(builderText, /apt-get\s+update[\s\S]*apt-get\s+install\s+-y\s+--no-install-recommends[\s\S]*python3[\s\S]*make[\s\S]*g\+\+[\s\S]*rm\s+-rf\s+\/var\/lib\/apt\/lists\/\*/)
    assert.match(builderText, /npm\s+ci\s+--omit=dev\b/)
    assert.doesNotMatch(builderText, /--omit=optional\b/, 'Must not omit optionalDependencies (sqlite-vec)')

    // Runtime stage: restic + ca-certificates before app COPY, no build tools
    assert.match(runtimeText, /^\s*WORKDIR\s+\/app\b/m)
    assert.match(runtimeText, /apt-get\s+update[\s\S]*apt-get\s+install\s+-y\s+--no-install-recommends[\s\S]*restic[\s\S]*ca-certificates[\s\S]*rm\s+-rf\s+\/var\/lib\/apt\/lists\/\*/)
    assert.doesNotMatch(runtimeText, /\b(python3|g\+\+|make)\b/, 'Runtime stage must not install build tools')

    const aptIdx = runtimeText.indexOf('apt-get install')
    const firstCopyIdx = runtimeText.search(/^\s*COPY\s+/m)
    assert.ok(aptIdx !== -1 && firstCopyIdx !== -1 && aptIdx < firstCopyIdx, 'restic + ca-certificates layer must precede app COPY')

    // Allow-listed COPYs only (no COPY . .)
    assert.doesNotMatch(runtimeText, /^\s*COPY\s+\.\s+\./m, 'Runtime stage must not use COPY . .')
    assert.match(runtimeText, /^\s*COPY\s+--from=builder\s+\/app\/package\.json\s+\.\/package\.json\s*$/m)
    assert.match(runtimeText, /^\s*COPY\s+--from=builder\s+\/app\/node_modules\s+\.\/node_modules\s*$/m)
    for (const asset of ['src', 'listings', 'public', 'SKILL.md', 'scripts']) {
      const escaped = asset.replace('.', '\\.')
      assert.match(
        runtimeText,
        new RegExp(`^\\s*COPY\\s+${escaped}\\b`, 'm'),
        `Runtime stage must explicitly COPY ${asset}`
      )
    }

    assert.match(runtimeText, /^\s*ENV\s+NODE_ENV=production\s*$/m)
    assert.doesNotMatch(content, /^\s*ENV\s+PORT\b/im, 'Root Dockerfile must not hardcode ENV PORT')
    assert.doesNotMatch(content, /^\s*EXPOSE\s+/im, 'Root Dockerfile must not set a conflicting EXPOSE')
    assert.match(runtimeText, /^\s*CMD\s+\["node",\s*"src\/server\.js"\]\s*$/m)
  })

  it('router/Dockerfile satisfies two-stage node:22-trixie-slim, restic, TLS, root user, and parity constraints', () => {
    const content = readRepoFile('router/Dockerfile')
    const stages = splitStages(content)

    assert.equal(stages.length, 2, 'router/Dockerfile must have exactly two stages (builder + runtime)')
    const [builder, runtime] = stages
    const builderText = builder.lines.join('\n')
    const runtimeText = runtime.lines.join('\n')

    assert.match(builder.from, /^FROM\s+node:22-trixie-slim\s+AS\s+builder$/i)
    assert.match(runtime.from, /^FROM\s+node:22-trixie-slim$/i)
    assert.doesNotMatch(content, /node:22-slim\b/i, 'Must not use floating node:22-slim')
    assert.doesNotMatch(content, /bookworm/i, 'Must not use Debian bookworm')
    assert.doesNotMatch(content, /^\s*USER\s+/im, 'Must not set a USER directive (Railway /data is root:root)')

    // Builder stage
    assert.match(builderText, /^\s*WORKDIR\s+\/app\b/m)
    assert.match(builderText, /apt-get\s+update[\s\S]*apt-get\s+install\s+-y\s+--no-install-recommends[\s\S]*python3[\s\S]*make[\s\S]*g\+\+[\s\S]*rm\s+-rf\s+\/var\/lib\/apt\/lists\/\*/)
    assert.match(builderText, /npm\s+ci\b/)
    assert.match(builderText, /npm\s+run\s+build\s+&&\s+npm\s+prune\s+--omit=dev\b/)

    // Runtime stage
    assert.match(runtimeText, /^\s*WORKDIR\s+\/app\b/m)
    assert.match(runtimeText, /apt-get\s+update[\s\S]*apt-get\s+install\s+-y\s+--no-install-recommends[\s\S]*restic[\s\S]*ca-certificates[\s\S]*rm\s+-rf\s+\/var\/lib\/apt\/lists\/\*/)
    assert.doesNotMatch(runtimeText, /\b(python3|g\+\+|make)\b/, 'Runtime stage must not install build tools')

    const aptIdx = runtimeText.indexOf('apt-get install')
    const firstCopyIdx = runtimeText.search(/^\s*COPY\s+/m)
    assert.ok(aptIdx !== -1 && firstCopyIdx !== -1 && aptIdx < firstCopyIdx, 'restic + ca-certificates layer must precede app COPY')

    assert.match(runtimeText, /^\s*COPY\s+--from=builder\s+\/app\/package\.json\s+\.\/package\.json\s*$/m)
    assert.match(runtimeText, /^\s*COPY\s+--from=builder\s+\/app\/node_modules\s+\.\/node_modules\s*$/m)
    assert.match(runtimeText, /^\s*COPY\s+--from=builder\s+\/app\/dist\s+\.\/dist\s*$/m)
    assert.doesNotMatch(runtimeText, /^\s*COPY\b.*\bsrc\b/m, 'Router runtime stage must not copy src/')
    assert.doesNotMatch(runtimeText, /^\s*COPY\b.*tsconfig\.json/m, 'Router runtime stage must not copy tsconfig.json')

    assert.match(runtimeText, /^\s*ENV\s+NODE_ENV=production\s*$/m)
    assert.match(runtimeText, /^\s*EXPOSE\s+8080\s*$/m)
    assert.match(runtimeText, /^\s*CMD\s+\["node",\s*"dist\/index\.js"\]\s*$/m)
  })

  it('root .dockerignore excludes secrets, databases, local artifacts, and non-runtime directories', () => {
    const entries = parseIgnoreEntries(readRepoFile('.dockerignore'))
    const required = [
      '.env',
      '.env.*',
      '*.db',
      '*.db-*',
      'data/',
      'node_modules/',
      '.git/',
      '.github/',
      '.worktrees/',
      '.claude/',
      '.desloppify/',
      'CLAUDE.local.md',
      'dispatch-logs/',
      'test/',
      'test-results/',
      'playwright-report/',
      'router/',
      'mcp-server/',
      'packages/',
      'docs/',
      'reports/',
      'scripts/cc-dispatch.sh',
      'scripts/setup-bot-credentials.sh',
    ]

    for (const pattern of required) {
      assert.ok(entries.has(pattern), `Root .dockerignore missing required exclusion: ${pattern}`)
    }
  })

  it('router/.dockerignore excludes secrets, databases, build outputs, and non-runtime directories', () => {
    const entries = parseIgnoreEntries(readRepoFile('router/.dockerignore'))
    const required = [
      'node_modules/',
      'data/',
      'dist/',
      'demo/',
      'test/',
      '.env',
      '.env.*',
      '*.db',
      '*.db-*',
      '.git/',
    ]

    for (const pattern of required) {
      assert.ok(entries.has(pattern), `router/.dockerignore missing required exclusion: ${pattern}`)
    }
  })

  it('.github/workflows/ci.yml defines docker-smoke job with offline runtime and native addon assertions', () => {
    const ci = readRepoFile('.github/workflows/ci.yml')

    assert.match(ci, /^\s{2}docker-smoke:\s*$/m, 'CI workflow must define top-level docker-smoke job')
    assert.match(ci, /--network\s+none/, 'docker-smoke must run containers with --network none')
    assert.match(ci, /ca-certificates\.crt/, 'docker-smoke must verify /etc/ssl/certs/ca-certificates.crt')
    assert.match(ci, /SQLITE_VEC_AVAILABLE/, 'docker-smoke must verify SQLITE_VEC_AVAILABLE')
    assert.match(ci, /ensureVecIndex/, 'docker-smoke must invoke ensureVecIndex()')
    assert.match(ci, /\/api\/v1\/health/, 'docker-smoke must probe /api/v1/health')
    assert.match(ci, /\/SKILL\.md/, 'docker-smoke must probe /SKILL.md')
    assert.match(ci, /\/og-image\.png/, 'docker-smoke must probe /og-image.png')
    assert.match(ci, /402index-router-smoke/, 'docker-smoke must build and test 402index-router-smoke')
    assert.match(ci, /\/health/, 'docker-smoke must probe router /health')
  })
})
