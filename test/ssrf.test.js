import { describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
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
})
