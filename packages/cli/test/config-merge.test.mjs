import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  lstatSync,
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

import {
  mergeJsonConfig,
  mergeJsoncConfig,
  mergeTomlMcpServer,
  mergeYamlMcpServer,
  saveCredentials,
  readCredentials,
  writeBackupAndAtomic,
} from '../src/config-merge.mjs'

function makeTmpDir(t, prefix = 'cli-merge-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const TEST_URL = 'https://402index.io/mcp'
const TEST_TOKEN = 'vk_test0001.testmacaroonvalue'
const TEST_HEADERS = { Authorization: `Bearer ${TEST_TOKEN}` }

describe('config-merge JSON', () => {
  it('merges into empty and existing JSON non-destructively and idempotently', () => {
    const emptyMerged = mergeJsonConfig('', 'mcpServers', '402index', {
      type: 'http',
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    const parsedEmpty = JSON.parse(emptyMerged)
    assert.deepEqual(parsedEmpty, {
      mcpServers: {
        '402index': { type: 'http', url: TEST_URL, headers: TEST_HEADERS },
      },
    })

    const existing = JSON.stringify({
      theme: 'dark',
      mcpServers: {
        other: { command: 'node', args: ['other.js'] },
      },
    }, null, 2)

    const once = mergeJsonConfig(existing, 'mcpServers', '402index', {
      type: 'http',
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    const parsedOnce = JSON.parse(once)
    assert.equal(parsedOnce.theme, 'dark')
    assert.deepEqual(parsedOnce.mcpServers.other, { command: 'node', args: ['other.js'] })
    assert.equal(parsedOnce.mcpServers['402index'].url, TEST_URL)

    const twice = mergeJsonConfig(once, 'mcpServers', '402index', {
      type: 'http',
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    assert.equal(twice, once, 'repeated JSON merge must be idempotent')
  })

  it('fails closed on malformed JSON or non-object root/section', () => {
    assert.throws(() => mergeJsonConfig('{ bad json', 'mcpServers', '402index', { url: TEST_URL }))
    assert.throws(() => mergeJsonConfig('[]', 'mcpServers', '402index', { url: TEST_URL }))
    assert.throws(() => mergeJsonConfig('{"mcpServers": "not-an-object"}', 'mcpServers', '402index', { url: TEST_URL }))
  })
})

describe('config-merge JSONC', () => {
  it('preserves line comments, block comments, trailing commas, and unrelated keys idempotently', () => {
    const existing = [
      '// Top-level OpenCode config',
      '{',
      '  /* Editor preferences */',
      '  "model": "claude-sonnet",',
      '  "mcp": {',
      '    // Existing MCP server',
      '    "filesystem": {',
      '      "type": "local",',
      '      "enabled": true,',
      '    },',
      '  },',
      '}',
      '',
    ].join('\n')

    const entry = {
      type: 'remote',
      url: TEST_URL,
      headers: TEST_HEADERS,
      enabled: true,
    }

    const once = mergeJsoncConfig(existing, 'mcp', '402index', entry)
    assert.ok(once.includes('// Top-level OpenCode config'), 'must preserve top comment')
    assert.ok(once.includes('/* Editor preferences */'), 'must preserve block comment')
    assert.ok(once.includes('// Existing MCP server'), 'must preserve nested comment')
    assert.ok(once.includes('"filesystem"'), 'must preserve sibling server')
    assert.ok(once.includes('"402index"'), 'must add 402index entry')
    assert.ok(once.includes(TEST_URL), 'must include remote URL')

    const twice = mergeJsoncConfig(once, 'mcp', '402index', {
      ...entry,
      headers: { Authorization: 'Bearer vk_test0002.updatedmacaroon' },
    })
    assert.ok(twice.includes('// Top-level OpenCode config'))
    assert.ok(twice.includes('/* Editor preferences */'))
    assert.ok(twice.includes('vk_test0002.updatedmacaroon'))
    assert.ok(!twice.includes(TEST_TOKEN), 'old token must be replaced, not duplicated')
    const matches = twice.match(/"402index"\s*:/g) || []
    assert.equal(matches.length, 1, 'must not duplicate 402index key')

    const thrice = mergeJsoncConfig(twice, 'mcp', '402index', {
      ...entry,
      headers: { Authorization: 'Bearer vk_test0002.updatedmacaroon' },
    })
    assert.equal(thrice, twice, 'repeated JSONC merge must be idempotent')
  })

  it('adds top-level section when missing in JSONC while keeping comments', () => {
    const existing = '// OpenClaw config\n{\n  "model": "default", // trailing comma\n}\n'
    const merged = mergeJsoncConfig(existing, 'mcpServers', '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    assert.ok(merged.includes('// OpenClaw config'))
    assert.ok(merged.includes('"model": "default"'))
    assert.ok(merged.includes('"mcpServers"'))
    assert.ok(merged.includes('"402index"'))
  })

  it('fails closed on malformed JSONC', () => {
    assert.throws(() => mergeJsoncConfig('{ "a": 1, /* unclosed', 'mcp', '402index', { url: TEST_URL }))
    assert.throws(() => mergeJsoncConfig('{ "mcp": [1, 2, 3] }', 'mcp', '402index', { url: TEST_URL }))
    assert.throws(() => mergeJsoncConfig('{ "a": "unterminated }', 'mcp', '402index', { url: TEST_URL }))
  })
})

describe('config-merge TOML', () => {
  it('merges [mcp_servers.402index] non-destructively and idempotently', () => {
    const existing = [
      '# Codex user config',
      'model = "o3"',
      '',
      '[mcp_servers.github]',
      'url = "https://api.githubcopilot.com/mcp"',
      '',
      '[sandbox]',
      'mode = "workspace-write"',
      '',
    ].join('\n')

    const once = mergeTomlMcpServer(existing, '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    assert.ok(once.includes('# Codex user config'))
    assert.ok(once.includes('model = "o3"'))
    assert.ok(once.includes('[mcp_servers.github]'))
    assert.ok(once.includes('[sandbox]'))
    assert.ok(once.includes('[mcp_servers.402index]'))
    assert.ok(once.includes(`url = "${TEST_URL}"`))
    assert.ok(once.includes(`http_headers = { Authorization = "Bearer ${TEST_TOKEN}" }`))

    const twice = mergeTomlMcpServer(once, '402index', {
      url: TEST_URL,
      headers: { Authorization: 'Bearer vk_test0002.updatedmacaroon' },
    })
    const headersFound = twice.match(/\[mcp_servers\.402index\]/g) || []
    assert.equal(headersFound.length, 1, 'must not duplicate [mcp_servers.402index]')
    assert.ok(twice.includes('vk_test0002.updatedmacaroon'))
    assert.ok(!twice.includes(TEST_TOKEN))
    assert.ok(twice.includes('[sandbox]'))

    const thrice = mergeTomlMcpServer(twice, '402index', {
      url: TEST_URL,
      headers: { Authorization: 'Bearer vk_test0002.updatedmacaroon' },
    })
    assert.equal(thrice, twice, 'repeated TOML merge must be idempotent')
  })

  it('replaces existing nested [mcp_servers.402index.http_headers] cleanly', () => {
    const existing = [
      '[mcp_servers.402index]',
      'url = "https://old.example/mcp"',
      '',
      '[mcp_servers.402index.http_headers]',
      'Authorization = "Bearer old_token"',
      '',
      '[other]',
      'enabled = true',
      '',
    ].join('\n')

    const merged = mergeTomlMcpServer(existing, '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    assert.ok(!merged.includes('[mcp_servers.402index.http_headers]'))
    assert.ok(!merged.includes('old_token'))
    assert.ok(merged.includes('[other]'))
    assert.ok(merged.includes('enabled = true'))
    assert.equal((merged.match(/\[mcp_servers\.402index\]/g) || []).length, 1)
  })

  it('fails closed on malformed TOML', () => {
    assert.throws(() => mergeTomlMcpServer('[unclosed_section\nfoo = "bar"\n', '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    }))
    assert.throws(() => mergeTomlMcpServer('key = "unterminated string\n', '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    }))
    assert.throws(() => mergeTomlMcpServer('not valid toml line\n', '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    }))
  })
})

describe('config-merge YAML', () => {
  it('merges mcp_servers.402index non-destructively and idempotently', () => {
    const existing = [
      '# Hermes agent config',
      'model: claude-sonnet',
      'mcp_servers:',
      '  # existing server',
      '  filesystem:',
      '    command: npx',
      '    args:',
      '      - "-y"',
      'logging:',
      '  level: info',
      '',
    ].join('\n')

    const once = mergeYamlMcpServer(existing, 'mcp_servers', '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    assert.ok(once.includes('# Hermes agent config'))
    assert.ok(once.includes('model: claude-sonnet'))
    assert.ok(once.includes('# existing server'))
    assert.ok(once.includes('filesystem:'))
    assert.ok(once.includes('logging:'))
    assert.ok(once.includes('level: info'))
    assert.ok(once.includes('402index:'))
    assert.ok(once.includes(`url: "${TEST_URL}"`))
    assert.ok(once.includes(`Authorization: "Bearer ${TEST_TOKEN}"`))

    const twice = mergeYamlMcpServer(once, 'mcp_servers', '402index', {
      url: TEST_URL,
      headers: { Authorization: 'Bearer vk_test0002.updatedmacaroon' },
    })
    const matches = twice.match(/^\s{2}["']?402index["']?:/gm) || []
    assert.equal(matches.length, 1, 'must not duplicate 402index YAML key')
    assert.ok(twice.includes('vk_test0002.updatedmacaroon'))
    assert.ok(!twice.includes(TEST_TOKEN))
    assert.ok(twice.includes('logging:'))

    const thrice = mergeYamlMcpServer(twice, 'mcp_servers', '402index', {
      url: TEST_URL,
      headers: { Authorization: 'Bearer vk_test0002.updatedmacaroon' },
    })
    assert.equal(thrice, twice, 'repeated YAML merge must be idempotent')
  })

  it('adds mcp_servers block when absent and upgrades empty mcp_servers: {}', () => {
    const noSection = 'model: default\n'
    const merged1 = mergeYamlMcpServer(noSection, 'mcp_servers', '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    assert.ok(merged1.includes('model: default'))
    assert.ok(merged1.includes('mcp_servers:'))
    assert.ok(merged1.includes('402index:'))

    const emptyMap = 'model: default\nmcp_servers: {}\n'
    const merged2 = mergeYamlMcpServer(emptyMap, 'mcp_servers', '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    assert.ok(!merged2.includes('mcp_servers: {}'))
    assert.ok(merged2.includes('402index:'))
  })

  it('fails closed on malformed YAML', () => {
    assert.throws(() => mergeYamlMcpServer('\tbad_tab: true\n', 'mcp_servers', '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    }))
    assert.throws(() => mergeYamlMcpServer('- top-level-list-item\n', 'mcp_servers', '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    }))
    assert.throws(() => mergeYamlMcpServer('mcp_servers: "scalar-not-map"\n', 'mcp_servers', '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    }))
    assert.throws(() => mergeYamlMcpServer('key: "unterminated\n', 'mcp_servers', '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    }))
  })
})

describe('filesystem security: permissions, backups, and symlink rejection', () => {
  it('creates ~/.402index at 0700 and credentials.json at 0600', (t) => {
    const home = makeTmpDir(t)
    const credPath = saveCredentials(home, {
      api_key: TEST_TOKEN,
      base_url: 'https://402index.io',
      vk_id: 'vk_test0001',
    })
    assert.equal(credPath, join(home, '.402index', 'credentials.json'))

    const dirMode = statSync(join(home, '.402index')).mode & 0o777
    const fileMode = statSync(credPath).mode & 0o777
    assert.equal(dirMode, 0o700, `~/.402index must be 0700, got 0${dirMode.toString(8)}`)
    assert.equal(fileMode, 0o600, `credentials.json must be 0600, got 0${fileMode.toString(8)}`)

    const loaded = readCredentials(home)
    assert.equal(loaded.api_key, TEST_TOKEN)
  })

  it('rejects symlink target on credentials.json on write and read', (t) => {
    const home = makeTmpDir(t)
    const victim = join(home, 'victim.txt')
    writeFileSync(victim, 'original-victim-content', 'utf8')
    const dotDir = join(home, '.402index')
    mkdirSync(dotDir, { mode: 0o700 })
    const credLink = join(dotDir, 'credentials.json')
    symlinkSync(victim, credLink)

    assert.throws(
      () => saveCredentials(home, { api_key: TEST_TOKEN, base_url: 'https://402index.io' }),
      /symlink/i
    )
    assert.equal(readFileSync(victim, 'utf8'), 'original-victim-content', 'victim file must not be touched')
    assert.throws(() => readCredentials(home), /symlink/i)
  })

  it('tightens config and .402index.bak backup to 0600 and rejects symlinks on target or backup', (t) => {
    const dir = makeTmpDir(t)
    const target = join(dir, 'mcp.json')
    writeFileSync(target, '{"mcpServers":{}}\n', { mode: 0o644 })
    chmodSync(target, 0o644)

    writeBackupAndAtomic(target, '{"mcpServers":{"402index":{"url":"https://402index.io/mcp"}}}\n', { mode: 0o600 })

    const targetMode = statSync(target).mode & 0o777
    const bakPath = `${target}.402index.bak`
    assert.ok(existsSync(bakPath), 'backup file must be created')
    const bakMode = statSync(bakPath).mode & 0o777
    assert.equal(targetMode, 0o600, `target config must be 0600, got 0${targetMode.toString(8)}`)
    assert.equal(bakMode, 0o600, `backup must be 0600, got 0${bakMode.toString(8)}`)
    assert.equal(readFileSync(bakPath, 'utf8'), '{"mcpServers":{}}\n')

    // Symlink on backup path must fail closed
    const victim = join(dir, 'bak-victim.txt')
    writeFileSync(victim, 'untouched', 'utf8')
    const target2 = join(dir, 'mcp2.json')
    writeFileSync(target2, '{"a":1}\n', 'utf8')
    symlinkSync(victim, `${target2}.402index.bak`)

    assert.throws(
      () => writeBackupAndAtomic(target2, '{"a":2}\n', { mode: 0o600 }),
      /symlink/i
    )
    assert.equal(readFileSync(victim, 'utf8'), 'untouched')
    assert.equal(readFileSync(target2, 'utf8'), '{"a":1}\n', 'target must remain unmutated on backup symlink rejection')
    assert.ok(lstatSync(`${target2}.402index.bak`).isSymbolicLink())
  })
})
