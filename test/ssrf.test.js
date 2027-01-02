import { describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import dns from 'dns'
import http from 'node:http'
import https from 'node:https'
import { EventEmitter } from 'node:events'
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

// ─── Issue #677: resolveAndPin & pinnedRequest ───────────────────────────────

function createFakeHttpsRequest(statusCode = 200, headers = {}) {
  const seen = []
  const reqMock = mock.method(https, 'request', (opts, cb) => {
    seen.push(opts)
    const req = new EventEmitter()
    req.write = () => true
    req.destroy = () => {}
    req.end = () => {
      const res = new EventEmitter()
      res.statusCode = statusCode
      res.headers = headers
      res.destroy = () => { res.destroyed = true }
      process.nextTick(() => {
        if (typeof cb === 'function') cb(res)
        else req.emit('response', res)
      })
    }
    return req
  })
  return { seen, restore: () => reqMock.mock.restore() }
}

function wrapHttpRequestRemap(remapIps, onRequest) {
  const origRequest = http.request
  const seenPinnedIps = []
  const seenOpts = []
  const reqMock = mock.method(http, 'request', (opts, cb) => {
    seenOpts.push(opts)
    if (onRequest) onRequest(opts)
    const origLookup = opts.lookup
    assert.equal(typeof origLookup, 'function', 'pinnedRequest must supply a custom lookup function')
    const wrappedOpts = {
      ...opts,
      lookup: (host, lOpts, lCb) => {
        const cbFn = typeof lOpts === 'function' ? lOpts : lCb
        const optsArg = typeof lOpts === 'function' ? {} : lOpts
        origLookup(host, optsArg, (err, addrOrList, family) => {
          if (err) return cbFn(err)
          if (Array.isArray(addrOrList)) {
            for (const rec of addrOrList) seenPinnedIps.push(rec.address)
            const mapped = addrOrList.map((rec) =>
              remapIps.has(rec.address) ? { address: remapIps.get(rec.address), family: 4 } : rec
            )
            return cbFn(null, mapped)
          }
          seenPinnedIps.push(addrOrList)
          if (remapIps.has(addrOrList)) {
            return cbFn(null, remapIps.get(addrOrList), 4)
          }
          return cbFn(null, addrOrList, family)
        })
      },
    }
    return origRequest.call(http, wrappedOpts, cb)
  })
  return { seenPinnedIps, seenOpts, restore: () => reqMock.mock.restore() }
}

describe('resolveAndPin (#677)', () => {
  it('normalizes records with missing family, whitespace/brackets, and public IPv6 literals', async () => {
    const { resolveAndPin } = await import('../src/util/ssrf.js')
    assert.equal(typeof resolveAndPin, 'function')

    const res = await resolveAndPin('https://norm.example.com/path', {
      lookup: async () => [
        { address: ' 203.0.113.10 ' },
        ' [2606:4700:4700::1111] ',
      ],
    })
    assert.equal(res.ok, true)
    assert.equal(res.hostname, 'norm.example.com')
    assert.deepEqual(res.addresses, [
      { address: '203.0.113.10', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ])

    const v6Lit = await resolveAndPin('https://[2606:4700:4700::1111]/v6')
    assert.equal(v6Lit.ok, true)
    assert.equal(v6Lit.hostname, '2606:4700:4700::1111')
    assert.deepEqual(v6Lit.addresses, [{ address: '2606:4700:4700::1111', family: 6 }])
  })

  it('rejects private/dual-homed records, non-IP addresses, and disallowed schemes with SSRF_BLOCKED', async () => {
    const { resolveAndPin } = await import('../src/util/ssrf.js')

    const dualHomed = await resolveAndPin('https://dual.example.com/', {
      lookup: async () => [
        { address: '203.0.113.10', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ],
    })
    assert.equal(dualHomed.ok, false)
    assert.equal(dualHomed.code, 'SSRF_BLOCKED')
    assert.match(dualHomed.reason, /^blocked:/)

    const malformedIp = await resolveAndPin('https://bad-ip.example.com/', {
      lookup: async () => [{ address: 'not-an-ip', family: 4 }],
    })
    assert.equal(malformedIp.ok, false)
    assert.equal(malformedIp.code, 'SSRF_BLOCKED')

    const fileScheme = await resolveAndPin('file:///etc/passwd')
    assert.equal(fileScheme.ok, false)
    assert.equal(fileScheme.code, 'SSRF_BLOCKED')

    const httpBlocked = await resolveAndPin('http://203.0.113.10/', { allowedSchemes: ['https:'] })
    assert.equal(httpBlocked.ok, false)
    assert.equal(httpBlocked.code, 'SSRF_BLOCKED')
  })

  it('returns ABORT_ERR on abort and ETIMEDOUT on DNS timeout', async () => {
    const { resolveAndPin } = await import('../src/util/ssrf.js')

    const ac = new AbortController()
    ac.abort()
    const aborted = await resolveAndPin('https://example.com/', { signal: ac.signal })
    assert.equal(aborted.ok, false)
    assert.equal(aborted.code, 'ABORT_ERR')

    const keepAlive = setInterval(() => {}, 25)
    try {
      const timedOut = await resolveAndPin('https://slow.example.com/', {
        timeoutMs: 25,
        lookup: () => new Promise(() => {}),
      })
      assert.equal(timedOut.ok, false)
      assert.equal(timedOut.code, 'ETIMEDOUT')
      assert.match(timedOut.reason, /ETIMEDOUT/)
    } finally {
      clearInterval(keepAlive)
    }
  })
})

describe('pinnedRequest (#677)', () => {
  it('makes exactly one DNS lookup under TTL=0 rebinding (203.0.113.10 -> 10.0.0.1) and pins only the validated public IP on a real socket', async () => {
    const { pinnedRequest } = await import('../src/util/ssrf.js')
    let serverHits = 0
    const server = http.createServer((_req, res) => {
      serverHits++
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('ok')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    let dnsCalls = 0
    const rebindLookup = async () => {
      dnsCalls++
      if (dnsCalls === 1) return [{ address: '203.0.113.10', family: 4 }]
      return [{ address: '10.0.0.1', family: 4 }]
    }

    const wrapped = wrapHttpRequestRemap(new Map([['203.0.113.10', '127.0.0.1']]))
    try {
      const res = await pinnedRequest(`http://rebind.example.test:${port}/check`, {
        method: 'GET',
        lookup: rebindLookup,
      })
      assert.equal(res.status, 200)
      assert.equal(res.ok, true)
      assert.equal(res.redirectCount, 0)
      assert.equal(dnsCalls, 1, 'must perform exactly one DNS lookup')
      assert.equal(serverHits, 1, 'real local server must be reached via remapped pinned IP')
      assert.ok(wrapped.seenPinnedIps.length >= 1)
      assert.ok(wrapped.seenPinnedIps.every((ip) => ip === '203.0.113.10'), `expected only 203.0.113.10, saw ${JSON.stringify(wrapped.seenPinnedIps)}`)
      assert.equal(wrapped.seenOpts[0].agent, false, 'must pass agent: false')
    } finally {
      wrapped.restore()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('uses async process.nextTick lookup supporting (host, cb), family filtering, and { all: true } fresh copies', async () => {
    const { pinnedRequest } = await import('../src/util/ssrf.js')
    const fake = createFakeHttpsRequest(200)
    try {
      await pinnedRequest('https://dualstack.example.com/', {
        lookup: async () => [
          { address: '203.0.113.10', family: 4 },
          { address: '2606:4700:4700::1111', family: 6 },
        ],
      })
      const pinnedLookup = fake.seen[0].lookup
      assert.equal(typeof pinnedLookup, 'function')

      // 1. Must be asynchronous (never synchronous)
      let syncCalled = false
      await new Promise((resolve, reject) => {
        pinnedLookup('dualstack.example.com', (err, addr, fam) => {
          syncCalled = true
          if (err) return reject(err)
          assert.equal(addr, '203.0.113.10')
          assert.equal(fam, 4)
          resolve()
        })
        assert.equal(syncCalled, false, 'pinned lookup callback must be invoked asynchronously via process.nextTick')
      })

      // 2. Supports { all: true } and returns fresh shallow copies
      const all1 = await new Promise((resolve, reject) => {
        pinnedLookup('dualstack.example.com', { all: true }, (err, list) => {
          if (err) return reject(err)
          resolve(list)
        })
      })
      assert.deepEqual(all1, [
        { address: '203.0.113.10', family: 4 },
        { address: '2606:4700:4700::1111', family: 6 },
      ])
      all1[0].address = '127.0.0.1'
      const all2 = await new Promise((resolve, reject) => {
        pinnedLookup('dualstack.example.com', { all: true }, (err, list) => {
          if (err) return reject(err)
          resolve(list)
        })
      })
      assert.equal(all2[0].address, '203.0.113.10', 'must return fresh shallow copies on every lookup call')

      // 3. Family filtering (6 works, missing family returns ENOTFOUND via nextTick)
      const v6 = await new Promise((resolve, reject) => {
        pinnedLookup('dualstack.example.com', { family: 6 }, (err, addr, fam) => {
          if (err) return reject(err)
          resolve({ addr, fam })
        })
      })
      assert.deepEqual(v6, { addr: '2606:4700:4700::1111', fam: 6 })
    } finally {
      fake.restore()
    }

    // V4-only host queried with family: 6 must return ENOTFOUND asynchronously
    const fakeV4 = createFakeHttpsRequest(200)
    try {
      await pinnedRequest('https://v4only.example.com/', {
        lookup: async () => [{ address: '203.0.113.10', family: 4 }],
      })
      const v4Lookup = fakeV4.seen[0].lookup
      let syncErr = false
      const err = await new Promise((resolve) => {
        v4Lookup('v4only.example.com', { family: 6 }, (e) => {
          syncErr = true
          resolve(e)
        })
        assert.equal(syncErr, false, 'ENOTFOUND callback must be asynchronous')
      })
      assert.equal(err?.code, 'ENOTFOUND')
    } finally {
      fakeV4.restore()
    }
  })

  it('sets TLS servername only for HTTPS domains (never for IPv4 or unbracketed IPv6 literals) and uses agent: false', async () => {
    const { pinnedRequest } = await import('../src/util/ssrf.js')
    const fake = createFakeHttpsRequest(200)
    try {
      await pinnedRequest('https://sni.example.com/v1', {
        lookup: async () => [{ address: '203.0.113.10', family: 4 }],
      })
      await pinnedRequest('https://[2606:4700:4700::1111]/v6')
      await pinnedRequest('https://203.0.113.10/v4')

      assert.equal(fake.seen[0].hostname, 'sni.example.com')
      assert.equal(fake.seen[0].servername, 'sni.example.com')
      assert.equal(fake.seen[0].agent, false)
      assert.equal(fake.seen[0].rejectUnauthorized, undefined)

      assert.equal(fake.seen[1].hostname, '2606:4700:4700::1111')
      assert.equal(fake.seen[1].servername, undefined, 'IPv6 literal must not set TLS servername')
      assert.equal(fake.seen[1].agent, false)

      assert.equal(fake.seen[2].hostname, '203.0.113.10')
      assert.equal(fake.seen[2].servername, undefined, 'IPv4 literal must not set TLS servername')
    } finally {
      fake.restore()
    }
  })

  it('computes exact UTF-8 byte-length Content-Length (replacing case variants) and omits Content-Length for bodyless HEAD/GET', async () => {
    const { pinnedRequest } = await import('../src/util/ssrf.js')
    const received = []
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        received.push({
          method: req.method,
          contentLength: req.headers['content-length'],
          body: Buffer.concat(chunks).toString('utf8'),
        })
        res.writeHead(200)
        res.end('ok')
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const wrapped = wrapHttpRequestRemap(new Map([['203.0.113.10', '127.0.0.1']]))
    const lookup = async () => [{ address: '203.0.113.10', family: 4 }]
    try {
      const payload = JSON.stringify({ text: 'café 🚀 日本語' })
      const expectedBytes = Buffer.byteLength(payload, 'utf8')
      assert.ok(expectedBytes > payload.length)

      await pinnedRequest(`http://utf8.example.test:${port}/post`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'content-length': '999999' },
        body: payload,
        lookup,
      })

      await pinnedRequest(`http://utf8.example.test:${port}/head`, {
        method: 'HEAD',
        lookup,
      })

      assert.equal(received[0].method, 'POST')
      assert.equal(received[0].contentLength, String(expectedBytes))
      assert.equal(received[0].body, payload)

      assert.equal(received[1].method, 'HEAD')
      assert.equal(received[1].contentLength, undefined, 'HEAD without body must not send Content-Length')
    } finally {
      wrapped.restore()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('destroys unread large response bodies without emitting uncaught ECONNRESET', async () => {
    const { pinnedRequest } = await import('../src/util/ssrf.js')
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      const chunk = Buffer.alloc(65536, 'A')
      res.write(chunk)
      const timer = setTimeout(() => {
        if (!res.destroyed) {
          res.write(chunk)
          res.end()
        }
      }, 30)
      timer.unref?.()
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const wrapped = wrapHttpRequestRemap(new Map([['203.0.113.10', '127.0.0.1']]))
    try {
      const res = await pinnedRequest(`http://stream.example.test:${port}/big`, {
        method: 'GET',
        lookup: async () => [{ address: '203.0.113.10', family: 4 }],
      })
      assert.equal(res.status, 200)
      assert.equal(res.ok, true)
      await new Promise((r) => setTimeout(r, 50))
    } finally {
      wrapped.restore()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('enforces redirect limits, cross-origin header stripping, relative /@alice redirects, and credential/scheme/location blocks on real sockets', async () => {
    const { pinnedRequest } = await import('../src/util/ssrf.js')
    const seenRequests = []
    const serverA = http.createServer((req, res) => {
      seenRequests.push({ host: 'A', url: req.url, method: req.method, headers: req.headers })
      if (req.url === '/cross-origin') {
        res.writeHead(302, { Location: `http://origin-b.example.test:${portB}/dest` })
        res.end()
        return
      }
      if (req.url === '/rel-at') {
        res.writeHead(302, { Location: '/@alice/verify' })
        res.end()
        return
      }
      if (req.url === '/@alice/verify') {
        res.writeHead(200)
        res.end('ok')
        return
      }
      if (req.url === '/cred-redirect') {
        res.writeHead(302, { Location: 'https://@evil.example/' })
        res.end()
        return
      }
      if (req.url === '/proto-rel-cred') {
        res.writeHead(302, { Location: '//@evil.example/' })
        res.end()
        return
      }
      if (req.url === '/missing-loc') {
        res.writeHead(302)
        res.end()
        return
      }
      if (req.url === '/loop') {
        res.writeHead(302, { Location: '/loop' })
        res.end()
        return
      }
      if (req.url === '/not-modified') {
        res.writeHead(304)
        res.end()
        return
      }
      res.writeHead(200)
      res.end('ok')
    })
    const serverB = http.createServer((req, res) => {
      seenRequests.push({ host: 'B', url: req.url, method: req.method, headers: req.headers })
      res.writeHead(200)
      res.end('b-ok')
    })
    await new Promise((resolve) => serverA.listen(0, '127.0.0.1', resolve))
    await new Promise((resolve) => serverB.listen(0, '127.0.0.1', resolve))
    const portA = serverA.address().port
    const portB = serverB.address().port

    const lookup = async (host) => {
      if (host === 'origin-a.example.test') return [{ address: '203.0.113.10', family: 4 }]
      if (host === 'origin-b.example.test') return [{ address: '203.0.113.20', family: 4 }]
      return [{ address: '203.0.113.30', family: 4 }]
    }
    const wrapped = wrapHttpRequestRemap(new Map([
      ['203.0.113.10', '127.0.0.1'],
      ['203.0.113.20', '127.0.0.1'],
    ]))

    try {
      // 1. maxRedirects: 0 returns 302 without following
      const noFollow = await pinnedRequest(`http://origin-a.example.test:${portA}/cross-origin`, {
        method: 'GET',
        maxRedirects: 0,
        lookup,
      })
      assert.equal(noFollow.status, 302)
      assert.equal(noFollow.ok, false)
      assert.equal(noFollow.redirectCount, 0)

      // 2. Cross-origin redirect strips Authorization, Cookie, Proxy-Authorization, and Host
      seenRequests.length = 0
      const cross = await pinnedRequest(`http://origin-a.example.test:${portA}/cross-origin`, {
        method: 'HEAD',
        maxRedirects: 2,
        headers: {
          Authorization: 'Bearer test-token',
          Cookie: 'sid=test-session',
          'Proxy-Authorization': 'Basic dGVzdDp0ZXN0',
          Host: `origin-a.example.test:${portA}`,
          'X-Keep': 'yes',
        },
        lookup,
      })
      assert.equal(cross.status, 200)
      assert.equal(cross.redirectCount, 1)
      const bReq = seenRequests.find((r) => r.host === 'B')
      assert.ok(bReq)
      assert.equal(bReq.method, 'HEAD', 'HEAD must be preserved across 302')
      assert.equal(bReq.headers.authorization, undefined)
      assert.equal(bReq.headers.cookie, undefined)
      assert.equal(bReq.headers['proxy-authorization'], undefined)
      assert.equal(bReq.headers['x-keep'], 'yes')
      assert.equal(bReq.headers.host, `origin-b.example.test:${portB}`)

      // 3. Relative /@alice/verify redirect is allowed
      const relAt = await pinnedRequest(`http://origin-a.example.test:${portA}/rel-at`, {
        method: 'HEAD',
        maxRedirects: 2,
        lookup,
      })
      assert.equal(relAt.status, 200)
      assert.equal(relAt.url, `http://origin-a.example.test:${portA}/@alice/verify`)

      // 4. 304 non-redirect 3xx is returned unchanged
      const res304 = await pinnedRequest(`http://origin-a.example.test:${portA}/not-modified`, {
        method: 'HEAD',
        maxRedirects: 3,
        lookup,
      })
      assert.equal(res304.status, 304)
      assert.equal(res304.redirectCount, 0)

      // 5. Credentialed redirects, missing Location, and redirect loop fail closed with SSRF_BLOCKED
      for (const path of ['/cred-redirect', '/proto-rel-cred', '/missing-loc', '/loop']) {
        await assert.rejects(
          () => pinnedRequest(`http://origin-a.example.test:${portA}${path}`, {
            method: 'HEAD',
            maxRedirects: 2,
            lookup,
          }),
          (err) => err?.code === 'SSRF_BLOCKED',
          `expected SSRF_BLOCKED for ${path}`
        )
      }

      // 6. Initial credentialed URLs fail closed with SSRF_BLOCKED
      await assert.rejects(
        () => pinnedRequest('https://@evil.example/hook', { lookup }),
        (err) => err?.code === 'SSRF_BLOCKED'
      )
    } finally {
      wrapped.restore()
      await new Promise((resolve) => serverA.close(resolve))
      await new Promise((resolve) => serverB.close(resolve))
    }
  })

  it('allocates zero timers when timeoutMs is null with signal, and honors pre-aborted & mid-flight AbortSignal without calling lookup', async () => {
    const { pinnedRequest } = await import('../src/util/ssrf.js')

    // 1. Pre-aborted signal must not invoke lookup or open socket
    let lookupCalls = 0
    const preAborted = new AbortController()
    preAborted.abort()
    await assert.rejects(
      () => pinnedRequest('https://never.example.com/', {
        signal: preAborted.signal,
        timeoutMs: null,
        lookup: async () => {
          lookupCalls++
          return [{ address: '203.0.113.10', family: 4 }]
        },
      }),
      (err) => err?.code === 'ABORT_ERR'
    )
    assert.equal(lookupCalls, 0, 'pre-aborted signal must not call lookup')

    // 2. timeoutMs: null + signal allocates zero timers and aborts mid-flight cleanly
    const server = http.createServer((_req, _res) => {
      // Intentionally hang response until client aborts
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const wrapped = wrapHttpRequestRemap(new Map([['203.0.113.10', '127.0.0.1']]))
    const origSetTimeout = globalThis.setTimeout
    let createdTimers = 0
    const controller = new AbortController()
    const abortTimer = origSetTimeout(() => controller.abort(), 40)

    try {
      globalThis.setTimeout = (...args) => {
        createdTimers++
        return origSetTimeout(...args)
      }

      await assert.rejects(
        () => pinnedRequest(`http://hang.example.test:${port}/slow`, {
          method: 'GET',
          signal: controller.signal,
          timeoutMs: null,
          lookup: async () => [{ address: '203.0.113.10', family: 4 }],
        }),
        (err) => err?.code === 'ABORT_ERR'
      )
      assert.equal(createdTimers, 0, 'pinnedRequest must allocate zero timers when timeoutMs is null and signal is provided')
    } finally {
      globalThis.setTimeout = origSetTimeout
      clearTimeout(abortTimer)
      wrapped.restore()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('converts POST on 301/302 and PUT on 303 to GET (dropping body/headers), preserves HEAD on 303 and POST on 307/308, and enforces a single overall timeoutMs budget across hops', async () => {
    const { pinnedRequest } = await import('../src/util/ssrf.js')
    const seen = []
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        seen.push({
          url: req.url,
          method: req.method,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
        if (req.url === '/r302') {
          res.writeHead(302, { Location: '/final' })
          res.end()
          return
        }
        if (req.url === '/r303') {
          res.writeHead(303, { Location: '/final' })
          res.end()
          return
        }
        if (req.url === '/r307') {
          res.writeHead(307, { Location: '/final' })
          res.end()
          return
        }
        if (req.url === '/slow-hop-1') {
          const t = setTimeout(() => {
            if (!res.destroyed) {
              res.writeHead(302, { Location: '/slow-hop-2' })
              res.end()
            }
          }, 50)
          t.unref?.()
          return
        }
        if (req.url === '/slow-hop-2') {
          const t = setTimeout(() => {
            if (!res.destroyed) {
              res.writeHead(200)
              res.end('too-late')
            }
          }, 120)
          t.unref?.()
          return
        }
        res.writeHead(200)
        res.end('ok')
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const wrapped = wrapHttpRequestRemap(new Map([['203.0.113.10', '127.0.0.1']]))
    const lookup = async () => [{ address: '203.0.113.10', family: 4 }]

    try {
      // 1. POST on 302 -> GET, drops body, Content-Length, Content-Type
      seen.length = 0
      await pinnedRequest(`http://redir.example.test:${port}/r302`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"hello":"world"}',
        maxRedirects: 2,
        lookup,
      })
      assert.equal(seen[1].method, 'GET')
      assert.equal(seen[1].body, '')
      assert.equal(seen[1].headers['content-length'], undefined)
      assert.equal(seen[1].headers['content-type'], undefined)

      // 2. PUT on 303 -> GET (drops body/headers); HEAD on 303 -> HEAD
      seen.length = 0
      await pinnedRequest(`http://redir.example.test:${port}/r303`, {
        method: 'PUT',
        headers: { 'Content-Type': 'text/plain' },
        body: 'payload',
        maxRedirects: 2,
        lookup,
      })
      assert.equal(seen[1].method, 'GET')
      assert.equal(seen[1].body, '')
      assert.equal(seen[1].headers['content-type'], undefined)

      seen.length = 0
      await pinnedRequest(`http://redir.example.test:${port}/r303`, {
        method: 'HEAD',
        maxRedirects: 2,
        lookup,
      })
      assert.equal(seen[1].method, 'HEAD')

      // 3. POST on 307 preserves POST + body + Content-Type
      seen.length = 0
      await pinnedRequest(`http://redir.example.test:${port}/r307`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"keep":true}',
        maxRedirects: 2,
        lookup,
      })
      assert.equal(seen[1].method, 'POST')
      assert.equal(seen[1].body, '{"keep":true}')
      assert.equal(seen[1].headers['content-type'], 'application/json')

      // 4. Single wall-clock timeoutMs budget across hops throws ETIMEDOUT
      await assert.rejects(
        () => pinnedRequest(`http://redir.example.test:${port}/slow-hop-1`, {
          method: 'GET',
          maxRedirects: 2,
          timeoutMs: 90,
          lookup,
        }),
        (err) => err?.code === 'ETIMEDOUT'
      )
    } finally {
      wrapped.restore()
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

// ─── Issue #679: getHeader & bounded decompression-safe pinnedRequest ────────

describe('getHeader (#679)', () => {
  it('supports Fetch Headers, plain Node header objects (case-insensitive), string[] joining, and missing keys', async () => {
    const { getHeader } = await import('../src/util/ssrf.js')
    assert.equal(typeof getHeader, 'function', 'getHeader must be exported from src/util/ssrf.js')

    const fetchHeaders = new Headers({
      'WWW-Authenticate': 'L402 macaroon="abc"',
      'X-Vercel-Error': 'DEPLOYMENT_DISABLED',
    })
    assert.equal(getHeader(fetchHeaders, 'www-authenticate'), 'L402 macaroon="abc"')
    assert.equal(getHeader(fetchHeaders, 'X-VERCEL-ERROR'), 'DEPLOYMENT_DISABLED')
    assert.equal(getHeader(fetchHeaders, 'missing'), null)

    const plain = {
      'Content-Encoding': 'gzip',
      'set-cookie': ['a=1', 'b=2'],
      'X-Custom-Header': 'val',
    }
    assert.equal(getHeader(plain, 'content-encoding'), 'gzip')
    assert.equal(getHeader(plain, 'CONTENT-ENCODING'), 'gzip')
    assert.equal(getHeader(plain, 'Set-Cookie'), 'a=1, b=2')
    assert.equal(getHeader(plain, 'x-custom-header'), 'val')
    assert.equal(getHeader(plain, 'nonexistent'), null)
    assert.equal(getHeader(null, 'x-test'), null)
    assert.equal(getHeader(undefined, 'x-test'), null)
  })
})

describe('pinnedRequest bounded body reading & decompression (#679)', () => {
  it('reads bodyText within maxBodyBytes, enforces Content-Length pre-check and chunked overflow without buffering full stream, and sends Accept-Encoding: identity by default', async () => {
    const { pinnedRequest } = await import('../src/util/ssrf.js')
    const seenAcceptEncoding = []
    let chunkedChunksSent = 0

    const server = http.createServer((req, res) => {
      seenAcceptEncoding.push({ url: req.url, ae: req.headers['accept-encoding'] })
      if (req.url === '/ok') {
        const payload = JSON.stringify({ ok: true, utf8: 'café 🚀' })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(payload)
        return
      }
      if (req.url === '/cl-too-large') {
        res.writeHead(200, { 'Content-Length': '5000', 'Content-Type': 'text/plain' })
        res.write('A'.repeat(100))
        const t = setTimeout(() => { if (!res.destroyed) res.end('A'.repeat(4900)) }, 20)
        t.unref?.()
        return
      }
      if (req.url === '/chunked-overflow') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        let i = 0
        const sendNext = () => {
          if (res.destroyed || i >= 50) {
            if (!res.destroyed) res.end()
            return
          }
          i++
          chunkedChunksSent++
          res.write('X'.repeat(512))
          const t = setTimeout(sendNext, 5)
          t.unref?.()
        }
        sendNext()
        return
      }
      res.writeHead(200)
      res.end('ok')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const wrapped = wrapHttpRequestRemap(new Map([['203.0.113.10', '127.0.0.1']]))
    const lookup = async () => [{ address: '203.0.113.10', family: 4 }]
    try {
      // 1. Returns bodyText within maxBodyBytes and sends Accept-Encoding: identity
      const ok = await pinnedRequest(`http://body.example.test:${port}/ok`, {
        maxBodyBytes: 1024,
        lookup,
      })
      assert.equal(ok.status, 200)
      assert.equal(ok.bodyTooLarge, false)
      assert.equal(ok.bodyText, JSON.stringify({ ok: true, utf8: 'café 🚀' }))
      assert.equal(seenAcceptEncoding[0].ae, 'identity', 'must inject Accept-Encoding: identity when maxBodyBytes > 0')

      // 2. Preserves caller-supplied Accept-Encoding header (case-insensitive)
      await pinnedRequest(`http://body.example.test:${port}/ok`, {
        maxBodyBytes: 1024,
        headers: { 'accept-encoding': 'gzip' },
        lookup,
      })
      assert.equal(seenAcceptEncoding[1].ae, 'gzip')

      // 3. Content-Length pre-check returns bodyTooLarge: true without reading full body
      const clOver = await pinnedRequest(`http://body.example.test:${port}/cl-too-large`, {
        maxBodyBytes: 1024,
        lookup,
      })
      assert.equal(clOver.status, 200)
      assert.equal(clOver.bodyTooLarge, true)
      assert.equal(clOver.bodyText, null)

      // 4. Chunked streaming overflow aborts stream early with bodyTooLarge: true
      chunkedChunksSent = 0
      const chunkOver = await pinnedRequest(`http://body.example.test:${port}/chunked-overflow`, {
        maxBodyBytes: 1024,
        lookup,
      })
      assert.equal(chunkOver.status, 200)
      assert.equal(chunkOver.bodyTooLarge, true)
      assert.equal(chunkOver.bodyText, null)
      await new Promise((r) => setTimeout(r, 40))
      assert.ok(chunkedChunksSent < 25, `expected early teardown on chunked overflow, sent ${chunkedChunksSent} chunks`)
    } finally {
      wrapped.restore()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('skips body reading and Content-Length check on HEAD, 204, 304, followed redirect hops, and falsy readBodyWhen', async () => {
    const { pinnedRequest } = await import('../src/util/ssrf.js')
    const server = http.createServer((req, res) => {
      if (req.url === '/head') {
        res.writeHead(200, { 'Content-Length': '999999' })
        res.end()
        return
      }
      if (req.url === '/204') {
        res.writeHead(204, { 'Content-Length': '999999' })
        res.end()
        return
      }
      if (req.url === '/304') {
        res.writeHead(304, { 'Content-Length': '999999' })
        res.end()
        return
      }
      if (req.url === '/redir') {
        res.writeHead(302, { Location: '/final', 'Content-Length': '999999' })
        res.end('redirect-body')
        return
      }
      if (req.url === '/final') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('final-ok')
        return
      }
      if (req.url === '/skip-predicate') {
        res.writeHead(200, { 'Content-Length': '999999', 'Content-Type': 'text/plain' })
        res.end('big')
        return
      }
      res.writeHead(200)
      res.end('ok')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const wrapped = wrapHttpRequestRemap(new Map([['203.0.113.10', '127.0.0.1']]))
    const lookup = async () => [{ address: '203.0.113.10', family: 4 }]
    try {
      const headRes = await pinnedRequest(`http://skip.example.test:${port}/head`, { method: 'HEAD', maxBodyBytes: 64, lookup })
      assert.equal(headRes.bodyText, null)
      assert.equal(headRes.bodyTooLarge, false)

      const res204 = await pinnedRequest(`http://skip.example.test:${port}/204`, { maxBodyBytes: 64, lookup })
      assert.equal(res204.status, 204)
      assert.equal(res204.bodyText, null)
      assert.equal(res204.bodyTooLarge, false)

      const res304 = await pinnedRequest(`http://skip.example.test:${port}/304`, { maxBodyBytes: 64, lookup })
      assert.equal(res304.status, 304)
      assert.equal(res304.bodyText, null)
      assert.equal(res304.bodyTooLarge, false)

      const redirRes = await pinnedRequest(`http://skip.example.test:${port}/redir`, { maxRedirects: 2, maxBodyBytes: 64, lookup })
      assert.equal(redirRes.status, 200)
      assert.equal(redirRes.redirectCount, 1)
      assert.equal(redirRes.bodyText, 'final-ok')
      assert.equal(redirRes.bodyTooLarge, false)

      const predRes = await pinnedRequest(`http://skip.example.test:${port}/skip-predicate`, {
        maxBodyBytes: 64,
        readBodyWhen: (status) => status === 402,
        lookup,
      })
      assert.equal(predRes.status, 200)
      assert.equal(predRes.bodyText, null)
      assert.equal(predRes.bodyTooLarge, false)
    } finally {
      wrapped.restore()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('decompresses valid gzip/deflate/br, stops gzip bombs with bodyTooLarge: true, and rejects stacked/unsupported/corrupt encodings and mid-body TCP resets with BODY_READ_ERROR + err.response', async () => {
    const zlib = await import('node:zlib')
    const { pinnedRequest } = await import('../src/util/ssrf.js')
    const sampleJson = JSON.stringify({ protocol: 'x402', note: 'hello '.repeat(50) })
    const gzipped = zlib.gzipSync(Buffer.from(sampleJson))
    const deflated = zlib.deflateSync(Buffer.from(sampleJson))
    const brotlied = zlib.brotliCompressSync(Buffer.from(sampleJson))
    // Gzip bomb: 256 KB of zeros compresses to ~300 bytes (< maxBodyBytes=1024)
    const gzipBomb = zlib.gzipSync(Buffer.alloc(256 * 1024, 0x41))
    assert.ok(gzipBomb.byteLength < 1024, 'gzip bomb wire size must be < 1024 bytes to test decompressed cap')

    const server = http.createServer((req, res) => {
      if (req.url === '/gzip') {
        res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Type': 'application/json' })
        res.end(gzipped)
        return
      }
      if (req.url === '/deflate') {
        res.writeHead(200, { 'Content-Encoding': 'deflate', 'Content-Type': 'application/json' })
        res.end(deflated)
        return
      }
      if (req.url === '/br') {
        res.writeHead(200, { 'Content-Encoding': 'br', 'Content-Type': 'application/json' })
        res.end(brotlied)
        return
      }
      if (req.url === '/bomb') {
        res.writeHead(200, { 'Content-Encoding': 'gzip' })
        res.end(gzipBomb)
        return
      }
      if (req.url === '/stacked') {
        res.writeHead(402, { 'Content-Encoding': 'gzip, br', 'WWW-Authenticate': 'L402 test' })
        res.end(gzipped)
        return
      }
      if (req.url === '/unsupported') {
        res.writeHead(402, { 'Content-Encoding': 'zstd', 'WWW-Authenticate': 'L402 test' })
        res.end(Buffer.from('not-utf8-zstd'))
        return
      }
      if (req.url === '/corrupt-gzip') {
        res.writeHead(402, { 'Content-Encoding': 'gzip' })
        res.end(Buffer.from('not-valid-gzip-bytes'))
        return
      }
      if (req.url === '/mid-reset') {
        res.writeHead(402, { 'Content-Length': '500', 'WWW-Authenticate': 'L402 test' })
        res.write('partial')
        const t = setTimeout(() => { res.socket?.destroy() }, 10)
        t.unref?.()
        return
      }
      res.writeHead(200)
      res.end('ok')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const wrapped = wrapHttpRequestRemap(new Map([['203.0.113.10', '127.0.0.1']]))
    const lookup = async () => [{ address: '203.0.113.10', family: 4 }]
    try {
      for (const path of ['/gzip', '/deflate', '/br']) {
        const res = await pinnedRequest(`http://enc.example.test:${port}${path}`, {
          maxBodyBytes: 4096,
          lookup,
        })
        assert.equal(res.status, 200, `${path} status`)
        assert.equal(res.bodyTooLarge, false, `${path} bodyTooLarge`)
        assert.equal(res.bodyText, sampleJson, `${path} decompressed text`)
      }

      const bombRes = await pinnedRequest(`http://enc.example.test:${port}/bomb`, {
        maxBodyBytes: 1024,
        lookup,
      })
      assert.equal(bombRes.status, 200)
      assert.equal(bombRes.bodyTooLarge, true)
      assert.equal(bombRes.bodyText, null)

      for (const path of ['/stacked', '/unsupported', '/corrupt-gzip', '/mid-reset']) {
        await assert.rejects(
          () => pinnedRequest(`http://enc.example.test:${port}${path}`, {
            maxBodyBytes: 4096,
            lookup,
          }),
          (err) => {
            assert.equal(err?.code, 'BODY_READ_ERROR', `${path} must reject with BODY_READ_ERROR`)
            assert.equal(err?.response?.status, 402, `${path} must attach err.response.status`)
            assert.equal(err?.response?.ok, false)
            assert.equal(typeof err?.response?.url, 'string')
            return true
          }
        )
      }
    } finally {
      wrapped.restore()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('destroys req/res on abort/timeout during slow body stream and survives req EPIPE on POST 402 early-close', async () => {
    const { pinnedRequest } = await import('../src/util/ssrf.js')
    const server = http.createServer((req, res) => {
      if (req.url === '/slow-body') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.write('start')
        // Never finish body
        return
      }
      if (req.url === '/early-402') {
        // Immediately reply 402 and close without reading the full POST body
        res.writeHead(402, {
          'WWW-Authenticate': 'L402 macaroon="test", invoice="lnbc"',
          Connection: 'close',
        })
        res.end('{"x402Version":1,"accepts":[]}')
        return
      }
      res.writeHead(200)
      res.end('ok')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const wrapped = wrapHttpRequestRemap(new Map([['203.0.113.10', '127.0.0.1']]))
    const lookup = async () => [{ address: '203.0.113.10', family: 4 }]
    try {
      // 1. Timeout during slow body stream rejects cleanly with ETIMEDOUT
      await assert.rejects(
        () => pinnedRequest(`http://life.example.test:${port}/slow-body`, {
          maxBodyBytes: 4096,
          timeoutMs: 60,
          lookup,
        }),
        (err) => err?.code === 'ETIMEDOUT'
      )

      // 2. Abort during slow body stream rejects cleanly with ABORT_ERR
      const ac = new AbortController()
      const t = setTimeout(() => ac.abort(), 40)
      t.unref?.()
      await assert.rejects(
        () => pinnedRequest(`http://life.example.test:${port}/slow-body`, {
          maxBodyBytes: 4096,
          signal: ac.signal,
          timeoutMs: 2000,
          lookup,
        }),
        (err) => err?.code === 'ABORT_ERR'
      )

      // 3. POST 402 early-close survives req EPIPE while res delivers 402 body
      const bigPostBody = JSON.stringify({ data: 'Z'.repeat(256 * 1024) })
      const postRes = await pinnedRequest(`http://life.example.test:${port}/early-402`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bigPostBody,
        maxBodyBytes: 4096,
        lookup,
      })
      assert.equal(postRes.status, 402)
      assert.equal(postRes.bodyText, '{"x402Version":1,"accepts":[]}')
    } finally {
      wrapped.restore()
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
