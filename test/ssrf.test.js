import { describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import dns from 'dns'
import { isPrivateIp, resolveAndCheck } from '../src/health/checker.js'

describe('isPrivateIp', () => {
  // Private ranges that should be blocked
  it('blocks 127.0.0.0/8 (loopback)', () => {
    assert.equal(isPrivateIp('127.0.0.1'), true)
    assert.equal(isPrivateIp('127.255.255.255'), true)
  })

  it('blocks 10.0.0.0/8', () => {
    assert.equal(isPrivateIp('10.0.0.1'), true)
    assert.equal(isPrivateIp('10.255.255.255'), true)
  })

  it('blocks 172.16.0.0/12', () => {
    assert.equal(isPrivateIp('172.16.0.1'), true)
    assert.equal(isPrivateIp('172.31.255.255'), true)
    assert.equal(isPrivateIp('172.15.255.255'), false) // Outside range
    assert.equal(isPrivateIp('172.32.0.0'), false) // Outside range
  })

  it('blocks 192.168.0.0/16', () => {
    assert.equal(isPrivateIp('192.168.0.1'), true)
    assert.equal(isPrivateIp('192.168.255.255'), true)
  })

  it('blocks 169.254.0.0/16 (link-local)', () => {
    assert.equal(isPrivateIp('169.254.169.254'), true)
    assert.equal(isPrivateIp('169.254.0.1'), true)
  })

  it('blocks 0.0.0.0/8', () => {
    assert.equal(isPrivateIp('0.0.0.0'), true)
  })

  it('blocks 100.64.0.0/10 (CGNAT)', () => {
    assert.equal(isPrivateIp('100.64.0.1'), true)
    assert.equal(isPrivateIp('100.127.255.255'), true)
    assert.equal(isPrivateIp('100.63.255.255'), false) // Outside range
    assert.equal(isPrivateIp('100.128.0.0'), false) // Outside range
  })

  it('blocks IPv6 unspecified (::)', () => {
    assert.equal(isPrivateIp('::'), true)
    assert.equal(isPrivateIp('0:0:0:0:0:0:0:0'), true)
  })

  it('blocks IPv6 loopback (::1)', () => {
    assert.equal(isPrivateIp('::1'), true)
  })

  it('blocks IPv6 link-local (fe80::/10)', () => {
    assert.equal(isPrivateIp('fe80::1'), true)
    assert.equal(isPrivateIp('fe90::1'), true)
    assert.equal(isPrivateIp('febf::1'), true)
    assert.equal(isPrivateIp('fe80::1%en0'), true)
  })

  it('blocks IPv6 site-local, multicast, NAT64, and documentation ranges', () => {
    assert.equal(isPrivateIp('fec0::1'), true)
    assert.equal(isPrivateIp('ff02::1'), true)
    assert.equal(isPrivateIp('64:ff9b::7f00:1'), true)
    assert.equal(isPrivateIp('64:ff9b:1::1'), true)
    assert.equal(isPrivateIp('2001:db8::1'), true)
  })

  it('blocks IPv6 ULA (fc00::/7)', () => {
    assert.equal(isPrivateIp('fd00::1'), true)
    assert.equal(isPrivateIp('fc00::1'), true)
  })

  it('blocks IPv4-mapped IPv6 (dotted-quad and hex-normalized)', () => {
    assert.equal(isPrivateIp('::ffff:127.0.0.1'), true)
    assert.equal(isPrivateIp('::ffff:10.0.0.1'), true)
    assert.equal(isPrivateIp('::ffff:169.254.169.254'), true)
    assert.equal(isPrivateIp('::ffff:7f00:1'), true)
    assert.equal(isPrivateIp('::ffff:a9fe:a9fe'), true)
    assert.equal(isPrivateIp('::ffff:0a00:0001'), true)
    assert.equal(isPrivateIp('::ffff:1.1.1.1'), false)
    assert.equal(isPrivateIp('::ffff:0101:0101'), false)
  })

  // Public IPs that should be allowed
  it('allows public IPs', () => {
    assert.equal(isPrivateIp('1.1.1.1'), false)
    assert.equal(isPrivateIp('8.8.8.8'), false)
    assert.equal(isPrivateIp('93.184.216.34'), false)
    assert.equal(isPrivateIp('2606:4700:4700::1111'), false)
  })
})

describe('resolveAndCheck', () => {
  it('blocks localtest.me (resolves to 127.0.0.1)', async () => {
    const result = await resolveAndCheck('http://localtest.me/test')
    assert.ok(result !== null, 'localtest.me should be blocked')
    assert.match(result, /blocked/)
  })

  it('blocks 169.254.169.254 directly', async () => {
    const result = await resolveAndCheck('http://169.254.169.254/latest/meta-data/')
    assert.ok(result !== null, '169.254.169.254 should be blocked')
    assert.match(result, /blocked/)
  })

  it('blocks hex-normalized IPv4-mapped IPv6 URLs directly', async () => {
    const loopback = await resolveAndCheck('http://[::ffff:127.0.0.1]/')
    assert.ok(loopback !== null, '[::ffff:127.0.0.1] should be blocked')
    assert.match(loopback, /blocked/)

    const metadata = await resolveAndCheck('http://[::ffff:169.254.169.254]/latest/meta-data/')
    assert.ok(metadata !== null, '[::ffff:169.254.169.254] should be blocked')
    assert.match(metadata, /blocked/)
  })

  it('allows a normal public IP like 1.1.1.1', async () => {
    const result = await resolveAndCheck('http://1.1.1.1/')
    assert.equal(result, null, '1.1.1.1 should be allowed')
  })

  it('allows a normal public domain', async () => {
    const result = await resolveAndCheck('https://example.com/')
    assert.equal(result, null, 'example.com should be allowed')
  })

  it('inspects all DNS records from lookup({ all: true }) and blocks if any is private', async () => {
    let seenOpts = null
    const lookupMock = mock.method(dns.promises, 'lookup', async (_host, opts) => {
      seenOpts = opts
      return [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ]
    })
    try {
      const result = await resolveAndCheck('https://dual-homed.example.com/')
      assert.deepEqual(seenOpts, { all: true })
      assert.ok(result !== null, 'must block when any DNS record is private')
      assert.match(result, /blocked/)
    } finally {
      lookupMock.mock.restore()
    }
  })

  it('blocks when DNS lookup returns zero records', async () => {
    const lookupMock = mock.method(dns.promises, 'lookup', async () => [])
    try {
      const result = await resolveAndCheck('https://empty-dns.example.com/')
      assert.ok(result !== null, 'must block on empty DNS response')
      assert.match(result, /blocked/)
    } finally {
      lookupMock.mock.restore()
    }
  })

  it('blocks malformed and non-string URLs without throwing', async () => {
    const malformed = await resolveAndCheck('not-a-url')
    assert.ok(malformed !== null, 'malformed URL should be blocked')
    assert.match(malformed, /^blocked:/)

    const nonString = await resolveAndCheck(null)
    assert.ok(nonString !== null, 'non-string URL should be blocked')
    assert.match(nonString, /^blocked:/)
  })

  it('blocks internal hostnames before DNS lookup', async () => {
    let lookupCalls = 0
    const lookupMock = mock.method(dns.promises, 'lookup', async () => {
      lookupCalls++
      return [{ address: '93.184.216.34', family: 4 }]
    })
    try {
      for (const url of [
        'https://router.railway.internal/hook',
        'https://localhost/hook',
        'https://foo.localhost/hook',
        'https://svc.local/hook',
        'https://router:8080/hook',
        'https://metadata.goog/hook',
        'https://sub.metadata.goog/hook',
      ]) {
        const result = await resolveAndCheck(url)
        assert.ok(result !== null, `${url} should be blocked`)
        assert.match(result, /^blocked:/)
      }
      assert.equal(lookupCalls, 0, 'DNS lookup must not be called for blocked hostnames')
    } finally {
      lookupMock.mock.restore()
    }
  })

  it('skips internal setTimeout when timeoutMs is null and signal is provided, and aborts via signal', async () => {
    const origSetTimeout = globalThis.setTimeout
    let createdTimers = 0
    let rejectLate = null
    let unhandled = false
    const onUnhandled = () => { unhandled = true }
    process.on('unhandledRejection', onUnhandled)

    const controller = new AbortController()
    const lookup = () => new Promise((_resolve, reject) => { rejectLate = reject })

    try {
      globalThis.setTimeout = (...args) => {
        createdTimers++
        return origSetTimeout(...args)
      }

      const checkPromise = resolveAndCheck('https://pending.example.com/hook', {
        timeoutMs: null,
        signal: controller.signal,
        lookup,
      })

      assert.equal(createdTimers, 0, 'resolveAndCheck must not allocate an extra setTimeout when timeoutMs is null and signal is provided')

      controller.abort()
      const result = await checkPromise
      assert.ok(result !== null, 'aborted lookup must return a block reason')
      assert.match(result, /^blocked:/)

      // Late rejection from underlying lookup must not cause unhandledRejection
      rejectLate?.(new Error('late lookup failure'))
      await new Promise((resolve) => origSetTimeout(resolve, 15))
      assert.equal(unhandled, false, 'late lookup rejection must be swallowed cleanly')
    } finally {
      globalThis.setTimeout = origSetTimeout
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

describe('isPrivateIp additional IPv4/IPv6 ranges (#633)', () => {
  it('blocks IPv4 multicast (224.0.0.0/4) and reserved/broadcast (240.0.0.0/4)', () => {
    assert.equal(isPrivateIp('224.0.0.1'), true)
    assert.equal(isPrivateIp('239.255.255.255'), true)
    assert.equal(isPrivateIp('240.0.0.1'), true)
    assert.equal(isPrivateIp('255.255.255.255'), true)
    assert.equal(isPrivateIp('223.255.255.255'), false)
  })

  it('blocks IPv6 IPv4-translated prefix (::ffff:0:0:0/96)', () => {
    assert.equal(isPrivateIp('::ffff:0:0:1'), true)
    assert.equal(isPrivateIp('::ffff:0:127.0.0.1'), true)
    assert.equal(isPrivateIp('::ffff:0:1.1.1.1'), true)
  })

  it('handles surrounding whitespace and IPv6 brackets', () => {
    assert.equal(isPrivateIp(' 127.0.0.1 '), true)
    assert.equal(isPrivateIp(' 1.1.1.1 '), false)
    assert.equal(isPrivateIp('[::1]'), true)
    assert.equal(isPrivateIp('[2606:4700:4700::1111]'), false)
  })
})

describe('src/util/ssrf.js direct module and isBlockedHostname (#633)', () => {
  it('exports pure zero-DB SSRF helpers and re-exports them from src/health/checker.js', async () => {
    const ssrf = await import('../src/util/ssrf.js')
    const checker = await import('../src/health/checker.js')

    assert.equal(typeof ssrf.isPrivateIp, 'function')
    assert.equal(typeof ssrf.isBlockedScheme, 'function')
    assert.equal(typeof ssrf.isBlockedHostname, 'function')
    assert.equal(typeof ssrf.resolveAndCheck, 'function')

    assert.equal(checker.isPrivateIp, ssrf.isPrivateIp)
    assert.equal(checker.isBlockedScheme, ssrf.isBlockedScheme)
    assert.equal(checker.isBlockedHostname, ssrf.isBlockedHostname)
    assert.equal(checker.resolveAndCheck, ssrf.resolveAndCheck)

    const src = readFileSync(new URL('../src/util/ssrf.js', import.meta.url), 'utf8')
    assert.equal(/\bfrom\s+['"][^'"]*db\.js['"]/.test(src), false, 'src/util/ssrf.js must not import db.js')
  })

  it('isBlockedHostname blocks internal, single-label, private-IP, and reserved hostnames while allowing public domains and public IPv6 literals', async () => {
    const { isBlockedHostname } = await import('../src/util/ssrf.js')

    // Blocked hostnames
    for (const host of [
      'localhost',
      'localhost.',
      'foo.localhost',
      'foo.localhost.',
      'svc.local',
      'svc.local.',
      'router.railway.internal',
      'router.railway.internal.',
      'router',
      'internal-svc',
      'metadata.goog',
      'metadata.goog.',
      'sub.metadata.goog',
      'sub.metadata.goog.',
      '127.0.0.1',
      '169.254.169.254',
      '224.0.0.1',
      '::1',
      '[::1]',
      'fd12::1',
      '[fd12::1]',
      '',
      '   ',
      '...',
      null,
      undefined,
      123,
    ]) {
      assert.equal(isBlockedHostname(host), true, `expected ${JSON.stringify(host)} to be blocked`)
    }

    // Allowed public hostnames & IPs
    for (const host of [
      'example.com',
      'hooks.example.com',
      'example.com.',
      '1.1.1.1',
      '2606:4700:4700::1111',
      '[2606:4700:4700::1111]',
    ]) {
      assert.equal(isBlockedHostname(host), false, `expected ${JSON.stringify(host)} to be allowed`)
    }
  })
})
