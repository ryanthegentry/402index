import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT_PATH = path.resolve(__dirname, '..', 'scripts', 'check-assertion-flips.sh')

function createTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assertion-flips-test-'))
  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git(['init', '-b', 'master'])
  git(['config', 'user.name', 'Test User'])
  git(['config', 'user.email', 'test@example.com'])
  return { dir, git }
}

function writeAndCommit(dir, git, relPath, content, message) {
  const abs = path.join(dir, relPath)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content, 'utf8')
  git(['add', relPath])
  git(['commit', '-m', message])
}

function runGate(dir, args = ['--base', 'master', '--head', 'HEAD']) {
  return spawnSync(SCRIPT_PATH, args, {
    cwd: dir,
    encoding: 'utf8',
  })
}

describe('scripts/check-assertion-flips.sh', () => {
  it('exits 2 on invalid/unfetched refs or missing flag values (never fails open)', () => {
    const { dir, git } = createTempRepo()
    try {
      writeAndCommit(dir, git, 'test/sample.test.js', 'assert.equal(1, 1)\n', 'init')

      const badBase = runGate(dir, ['--base', 'nonexistent/ref', '--head', 'HEAD'])
      assert.equal(badBase.status, 2, `expected exit 2 on invalid base, got ${badBase.status}: ${badBase.stderr}`)

      const badHead = runGate(dir, ['--base', 'master', '--head', 'nonexistent-head'])
      assert.equal(badHead.status, 2, `expected exit 2 on invalid head, got ${badHead.status}: ${badHead.stderr}`)

      const missingVal = runGate(dir, ['--base'])
      assert.equal(missingVal.status, 2, `expected exit 2 on missing --base value, got ${missingVal.status}`)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('detects assertion flips across all 4 test directories and extensions (.js, .mjs, .ts)', () => {
    const targets = [
      'test/unit.test.js',
      'test/nested/unit.test.mjs',
      'router/test/unit.test.js',
      'router/test/unit.test.ts',
      'mcp-server/test/unit.test.js',
      'packages/cli/test/unit.test.mjs',
    ]

    for (const relPath of targets) {
      const { dir, git } = createTempRepo()
      try {
        writeAndCommit(dir, git, relPath, 'assert.equal(a, 1)\n', 'init')
        git(['checkout', '-b', 'feat'])
        writeAndCommit(dir, git, relPath, 'assert.equal(a, 2)\n', 'flip assertion without trailer')

        const res = runGate(dir)
        assert.equal(res.status, 1, `expected flip detection (exit 1) for ${relPath}, got ${res.status}`)
        assert.match(res.stderr, /ASSERTION-FLIP DETECTED/)
        assert.ok(res.stderr.includes(relPath), `stderr should mention ${relPath}: ${res.stderr}`)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it('detects flips using assert.rejects, assert.doesNotMatch, and assert.doesNotReject', () => {
    const cases = [
      ['await assert.rejects(fn, /old/)', 'await assert.rejects(fn, /new/)'],
      ['assert.doesNotMatch(str, /old/)', 'assert.doesNotMatch(str, /new/)'],
      ['await assert.doesNotReject(fn1)', 'await assert.doesNotReject(fn2)'],
    ]

    for (const [before, after] of cases) {
      const { dir, git } = createTempRepo()
      try {
        writeAndCommit(dir, git, 'router/test/async.test.js', `${before}\n`, 'init')
        git(['checkout', '-b', 'feat'])
        writeAndCommit(dir, git, 'router/test/async.test.js', `${after}\n`, 'flip async/regex assertion')

        const res = runGate(dir)
        assert.equal(res.status, 1, `expected exit 1 for ${before} -> ${after}, got ${res.status}`)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it('rejects subject-only trailers, bare trailers, and cross-commit bleed', () => {
    // 1. Subject-only trailer
    {
      const { dir, git } = createTempRepo()
      try {
        writeAndCommit(dir, git, 'test/a.test.js', 'assert.equal(x, 1)\n', 'init')
        git(['checkout', '-b', 'feat'])
        writeAndCommit(dir, git, 'test/a.test.js', 'assert.equal(x, 2)\n', 'BEHAVIOR-CHANGE: subject only should fail')

        const res = runGate(dir)
        assert.equal(res.status, 1, 'subject-only BEHAVIOR-CHANGE must be rejected')
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }

    // 2. Bare trailer in body with no justification line
    {
      const { dir, git } = createTempRepo()
      try {
        writeAndCommit(dir, git, 'test/a.test.js', 'assert.equal(x, 1)\n', 'init')
        git(['checkout', '-b', 'feat'])
        writeAndCommit(dir, git, 'test/a.test.js', 'assert.equal(x, 2)\n', 'fix: change\n\nBEHAVIOR-CHANGE:\n')

        const res = runGate(dir)
        assert.equal(res.status, 1, 'bare BEHAVIOR-CHANGE: without justification must be rejected')
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }

    // 3. Bare trailer followed only by another bare trailer
    {
      const { dir, git } = createTempRepo()
      try {
        writeAndCommit(dir, git, 'test/a.test.js', 'assert.equal(x, 1)\n', 'init')
        git(['checkout', '-b', 'feat'])
        writeAndCommit(dir, git, 'test/a.test.js', 'assert.equal(x, 2)\n', 'fix: change\n\nBEHAVIOR-CHANGE:\nASSERTION-REFACTOR:\n')

        const res = runGate(dir)
        assert.equal(res.status, 1, 'bare trailer followed only by another bare trailer must be rejected')
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }

    // 4. Cross-commit bleed: commit 1 has bare trailer, commit 2 has normal body text
    {
      const { dir, git } = createTempRepo()
      try {
        writeAndCommit(dir, git, 'test/a.test.js', 'assert.equal(x, 1)\n', 'init')
        git(['checkout', '-b', 'feat'])
        writeAndCommit(dir, git, 'test/a.test.js', 'assert.equal(x, 2)\n', 'commit 1\n\nBEHAVIOR-CHANGE:')
        writeAndCommit(dir, git, 'README.md', 'docs\n', 'commit 2\n\nNormal body line that must not satisfy commit 1 bare trailer')

        const res = runGate(dir)
        assert.equal(res.status, 1, 'cross-commit bleed from commit 2 body must NOT satisfy commit 1 bare trailer')
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it('accepts valid single-line and multiline BEHAVIOR-CHANGE and ASSERTION-REFACTOR body trailers', () => {
    const validMessages = [
      'fix: update contract\n\nBEHAVIOR-CHANGE: live-smoke now fails CI on error',
      'refactor: tidy assertions\n\nASSERTION-REFACTOR: switched to strictEqual',
      'fix: multi-file update\n\nBEHAVIOR-CHANGE:\n- test/a.test.js: intentional new contract\n- test/b.test.js: aligned check',
      'refactor: multiline\n\nASSERTION-REFACTOR:\n- Renamed local variable in assertion',
    ]

    for (const msg of validMessages) {
      const { dir, git } = createTempRepo()
      try {
        writeAndCommit(dir, git, 'mcp-server/test/wf.test.js', 'assert.ok(block.includes("a"))\n', 'init')
        git(['checkout', '-b', 'feat'])
        writeAndCommit(dir, git, 'mcp-server/test/wf.test.js', 'assert.ok(!block.includes("a"))\n', msg)

        const res = runGate(dir)
        assert.equal(res.status, 0, `expected exit 0 for valid trailer:\n${msg}\nstderr: ${res.stderr}`)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it('uses three-dot diff so unrelated commits on base branch do not trigger false positives', () => {
    const { dir, git } = createTempRepo()
    try {
      writeAndCommit(dir, git, 'test/a.test.js', 'assert.equal(x, 1)\n', 'init')
      git(['checkout', '-b', 'feat'])
      writeAndCommit(dir, git, 'README.md', 'hello\n', 'feat: docs only')

      // Advance master with an assertion flip after feat branched
      git(['checkout', 'master'])
      writeAndCommit(dir, git, 'test/a.test.js', 'assert.equal(x, 2)\n', 'master flip\n\nBEHAVIOR-CHANGE: master change')
      git(['checkout', 'feat'])

      const res = runGate(dir, ['--base', 'master', '--head', 'HEAD'])
      assert.equal(res.status, 0, `three-dot diff must ignore changes only on master: ${res.stderr}`)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
