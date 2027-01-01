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
import { configureClient, getClientSpec } from '../src/init.mjs'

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

  it('configureClient rejects symlinked config targets, non-regular files, and dangling opencode.jsonc symlinks before reading', (t) => {
    // 1. Symlinked .claude.json (pointing to a non-existent or unreadable/sensitive target)
    const home1 = makeTmpDir(t)
    const secretFile = join(home1, 'not-json-secret.txt')
    writeFileSync(secretFile, 'THIS IS NOT JSON', 'utf8')
    symlinkSync(secretFile, join(home1, '.claude.json'))
    assert.throws(
      () => configureClient({
        clientName: 'claude',
        homeDir: home1,
        mcpUrl: TEST_URL,
        token: TEST_TOKEN,
        skillContent: '# skill\n',
      }),
      /symlink/i,
      'must fail on symlink BEFORE attempting readFileSync/JSON.parse'
    )

    // 2. Non-regular config target (a directory at configPath)
    const home2 = makeTmpDir(t)
    mkdirSync(join(home2, '.claude.json'))
    assert.throws(
      () => configureClient({
        clientName: 'claude',
        homeDir: home2,
        mcpUrl: TEST_URL,
        token: TEST_TOKEN,
        skillContent: '# skill\n',
      }),
      /non-regular|regular/i
    )

    // 3. Non-regular credentials.json (a directory)
    const home3 = makeTmpDir(t)
    mkdirSync(join(home3, '.402index', 'credentials.json'), { recursive: true })
    assert.throws(() => readCredentials(home3), /non-regular|regular/i)

    // 4. Dangling symlink at opencode.jsonc MUST be selected and rejected (not silently bypassed to opencode.json)
    const home4 = makeTmpDir(t)
    const ocDir = join(home4, '.config', 'opencode')
    mkdirSync(ocDir, { recursive: true })
    const danglingJsonc = join(ocDir, 'opencode.jsonc')
    symlinkSync(join(home4, 'does-not-exist-target'), danglingJsonc)
    assert.equal(getClientSpec('opencode', home4).configPath, danglingJsonc)
    assert.throws(
      () => configureClient({
        clientName: 'opencode',
        homeDir: home4,
        mcpUrl: TEST_URL,
        token: TEST_TOKEN,
        skillContent: '# skill\n',
      }),
      /symlink/i
    )
    assert.equal(existsSync(join(ocDir, 'opencode.json')), false, 'must not silently write opencode.json when opencode.jsonc is a dangling symlink')
  })
})

describe('config-merge TOML hardening (Track 2D)', () => {
  it('preserves comments preceding neighboring sections and trailing EOF comments', () => {
    const existing = [
      '# Top comment',
      'model = "o3"',
      '',
      '[mcp_servers.402index]',
      'url = "https://old.example/mcp"',
      '',
      '# Sandbox configuration comment',
      '[sandbox]',
      'mode = "workspace-write"',
      '',
    ].join('\n')

    const merged = mergeTomlMcpServer(existing, '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    assert.ok(merged.includes('# Sandbox configuration comment'), 'must preserve comment before neighboring [sandbox] section')
    assert.ok(merged.includes('[sandbox]'))
    assert.ok(merged.includes(`url = "${TEST_URL}"`))

    // Trailing EOF comment after [mcp_servers.402index]
    const withEofComment = [
      'model = "o3"',
      '',
      '[mcp_servers.402index]',
      'url = "https://old.example/mcp"',
      '',
      '# Trailing EOF note',
      '',
    ].join('\n')
    const mergedEof = mergeTomlMcpServer(withEofComment, '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    assert.ok(mergedEof.includes('# Trailing EOF note'), 'must preserve trailing EOF comment')
    assert.equal(
      mergeTomlMcpServer(mergedEof, '402index', { url: TEST_URL, headers: TEST_HEADERS }),
      mergedEof,
      'TOML merge with trailing EOF comment must be idempotent'
    )
  })

  it('handles quoted keys containing "="', () => {
    const existing = [
      '"a=b" = "val=1"',
      "'x=y'.z = 42",
      '',
    ].join('\n')
    const merged = mergeTomlMcpServer(existing, '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    assert.ok(merged.includes('"a=b" = "val=1"'))
    assert.ok(merged.includes("'x=y'.z = 42"))
    assert.ok(merged.includes('[mcp_servers.402index]'))
  })

  it('fails closed on quoted or bare root inline mcp_servers table', () => {
    assert.throws(
      () => mergeTomlMcpServer('mcp_servers = { other = { url = "https://a.test" } }\n', '402index', {
        url: TEST_URL,
        headers: TEST_HEADERS,
      }),
      /inline/i
    )
    assert.throws(
      () => mergeTomlMcpServer('"mcp_servers" = { other = { url = "https://a.test" } }\n', '402index', {
        url: TEST_URL,
        headers: TEST_HEADERS,
      }),
      /inline/i
    )
  })

  it('deduplicates root dotted/inline mcp_servers.402index and [mcp_servers] child 402index without stealing sibling keys', () => {
    // 1. Root dotted + inline entries
    const rootDotted = [
      'model = "o3"',
      'mcp_servers.402index.url = "https://old.example/mcp"',
      'mcp_servers.402index.http_headers = { Authorization = "Bearer old_tok" }',
      'mcp_servers.github.url = "https://api.githubcopilot.com/mcp"',
      '',
    ].join('\n')
    const mergedRoot = mergeTomlMcpServer(rootDotted, '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    assert.ok(!mergedRoot.includes('old.example'))
    assert.ok(!mergedRoot.includes('old_tok'))
    assert.ok(mergedRoot.includes('mcp_servers.github.url = "https://api.githubcopilot.com/mcp"'))
    assert.equal((mergedRoot.match(/\[mcp_servers\.402index\]/g) || []).length, 1)

    // 2. [mcp_servers] table with child 402index before sibling github — MUST NOT splice [mcp_servers.402index] ahead of github!
    const tableChild = [
      '[mcp_servers]',
      '402index = { url = "https://old.example/mcp", http_headers = { Authorization = "Bearer old_tok" } }',
      'github = { url = "https://api.githubcopilot.com/mcp" }',
      '',
    ].join('\n')
    const mergedChild = mergeTomlMcpServer(tableChild, '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    assert.ok(!mergedChild.includes('old.example'))
    assert.ok(!mergedChild.includes('old_tok'))
    const githubIdx = mergedChild.indexOf('github = {')
    const headerIdx = mergedChild.indexOf('[mcp_servers.402index]')
    assert.ok(githubIdx !== -1, 'sibling github key must be preserved')
    assert.ok(headerIdx !== -1, '[mcp_servers.402index] must be emitted')
    assert.ok(githubIdx < headerIdx, 'sibling github key must remain under [mcp_servers], before appended [mcp_servers.402index]')
  })
})

describe('config-merge YAML multiline & sequence hardening (Track 2D)', () => {
  it('validates and merges Hermes/PyYAML configs with multiline plain scalars, quoted strings, flow collections, sequence-item block scalars, indent-before-chomping, and indent-0 sequences', () => {
    const existing = [
      'model: claude-sonnet',
      'description: A long plain scalar',
      '  that continues onto line two',
      '  and line three',
      'quoted_double: "hello',
      '  world with fake',
      '  mcp_servers: inside quote"',
      "quoted_single: 'single",
      "  line with ''escaped'' quote'",
      'flow_list: [',
      '  "a",',
      '  "b"',
      ']',
      'flow_map: {',
      '  alpha: 1,',
      '  beta: 2',
      '}',
      'system_prompt: |2-',
      '  You are Hermes.',
      '  mcp_servers: fake inside block scalar',
      'summary_prompt: >2+',
      '  Folded block scalar',
      '  second line',
      'prompts:',
      '  - |',
      '    sequence item block scalar',
      '  - title: greet',
      '    body: |2-',
      '      nested mapping block scalar',
      '    enabled: true',
      'disabled_tools:',
      '- bash',
      '- browser',
      'mcp_servers:',
      '  filesystem:',
      '    command: npx',
      '    args: [',
      '      "-y",',
      '      "@modelcontextprotocol/server-filesystem"',
      '    ]',
      '  402index:',
      '    url: "https://old.example/mcp"',
      '    notes: [',
      '      "old multiline value"',
      '    ]',
      'logging:',
      '  level: info',
      '',
    ].join('\n')

    const merged = mergeYamlMcpServer(existing, 'mcp_servers', '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    assert.ok(merged.includes('that continues onto line two'))
    assert.ok(merged.includes('system_prompt: |2-'))
    assert.ok(merged.includes('summary_prompt: >2+'))
    assert.ok(merged.includes('- bash'))
    assert.ok(merged.includes('filesystem:'))
    assert.ok(merged.includes('logging:'))
    assert.ok(!merged.includes('old.example'))
    assert.ok(!merged.includes('old multiline value'))
    assert.ok(merged.includes(`url: "${TEST_URL}"`))
    assert.equal((merged.match(/^\s{2}402index:/gm) || []).length, 1)

    const mergedTwice = mergeYamlMcpServer(merged, 'mcp_servers', '402index', {
      url: TEST_URL,
      headers: TEST_HEADERS,
    })
    assert.equal(mergedTwice, merged, 'multiline YAML merge must be idempotent')
  })

  it('rejects sequence-typed mcp_servers (indent 0 or indented), indent-0 sequence under non-empty key, and unterminated multiline constructs', () => {
    // Sequence at indent 0 under mcp_servers:
    assert.throws(
      () => mergeYamlMcpServer('mcp_servers:\n- url: https://a.test\n', 'mcp_servers', '402index', {
        url: TEST_URL,
        headers: TEST_HEADERS,
      }),
      /mapping|sequence/i
    )
    // Indented sequence under mcp_servers:
    assert.throws(
      () => mergeYamlMcpServer('mcp_servers:\n  - url: https://a.test\n', 'mcp_servers', '402index', {
        url: TEST_URL,
        headers: TEST_HEADERS,
      }),
      /mapping|sequence/i
    )
    // Indent-0 sequence under non-empty top-level mapping key
    assert.throws(
      () => mergeYamlMcpServer('model: claude\n- stray_item\n', 'mcp_servers', '402index', {
        url: TEST_URL,
        headers: TEST_HEADERS,
      }),
      /sequence|malformed/i
    )
    // Unterminated multiline flow collection at EOF
    assert.throws(
      () => mergeYamlMcpServer('items: [\n  "a",\n  "b"\n', 'mcp_servers', '402index', {
        url: TEST_URL,
        headers: TEST_HEADERS,
      }),
      /flow|unclosed/i
    )
    // Unterminated multiline quoted string at EOF
    assert.throws(
      () => mergeYamlMcpServer('note: "hello\n  world\n', 'mcp_servers', '402index', {
        url: TEST_URL,
        headers: TEST_HEADERS,
      }),
      /unterminated|quote/i
    )
  })
})
