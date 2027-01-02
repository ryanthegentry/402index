import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns'
import { EventEmitter } from 'node:events'
import { mock } from 'node:test'

function normalizeHeaders(headers) {
  const out = {}
  if (!headers || typeof headers !== 'object') return out
  if (typeof headers.entries === 'function') {
    for (const [k, v] of headers.entries()) {
      out[String(k).toLowerCase()] = v
    }
    return out
  }
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined) {
      out[String(k).toLowerCase()] = v
    }
  }
  return out
}

function buildRequestUrl(opts, isHttps) {
  const protocol = opts.protocol || (isHttps ? 'https:' : 'http:')
  const rawHost = opts.hostname || opts.host || 'localhost'
  const host = rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost
  const defaultPort = protocol === 'https:' ? 443 : 80
  const portPart = opts.port && Number(opts.port) !== defaultPort ? `:${opts.port}` : ''
  const path = opts.path || '/'
  return `${protocol}//${host}${portPart}${path}`
}

/**
 * Stub node:http.request and node:https.request for unit tests exercising pinnedRequest().
 * Leaves local 127.0.0.1 requests without a pinned lookup untouched so Express test servers work.
 *
 * Handler receives `(url, { method, headers, body, opts })` and returns:
 *   - `{ status, headers?, body?, chunks?, complete?, bodyError?, hang?, onDestroy? }`
 *   - or throws an Error (emitted as `req` `'error'`).
 */
export function mockPinnedTransport(handler, { mockDns = false, dnsAddress = '93.184.216.34' } = {}) {
  const origHttpRequest = http.request
  const origHttpsRequest = https.request
  const requests = []
  const stats = { destroyCalls: 0, requestCount: 0 }
  const hangTimers = new Set()

  let dnsMock = null
  if (mockDns) {
    dnsMock = mock.method(dns.promises, 'lookup', async () => [{ address: dnsAddress, family: 4 }])
  }

  function makeStub(transport, origRequest, isHttps) {
    return mock.method(transport, 'request', (opts, cb) => {
      if (typeof opts === 'string' || opts instanceof URL) {
        return origRequest.call(transport, opts, cb)
      }
      const host = opts?.hostname || opts?.host || ''
      if (typeof opts?.lookup !== 'function' && (host === '127.0.0.1' || host === 'localhost' || host === '::1')) {
        return origRequest.call(transport, opts, cb)
      }

      const url = buildRequestUrl(opts, isHttps)
      const req = new EventEmitter()
      req.destroyed = false
      const bodyChunks = []

      req.write = (chunk) => {
        if (chunk !== undefined && chunk !== null) {
          bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        }
        return true
      }

      let hangTimer = null
      const clearHang = () => {
        if (hangTimer) {
          clearInterval(hangTimer)
          hangTimers.delete(hangTimer)
          hangTimer = null
        }
      }

      req.destroy = (err) => {
        if (req.destroyed) return req
        req.destroyed = true
        clearHang()
        if (err) {
          process.nextTick(() => req.emit('error', err))
        }
        return req
      }

      req.end = (chunk) => {
        if (chunk !== undefined && chunk !== null) req.write(chunk)
        const body = bodyChunks.length > 0 ? Buffer.concat(bodyChunks).toString('utf8') : undefined
        const reqInfo = {
          url,
          method: opts.method || 'GET',
          headers: opts.headers || {},
          body,
          opts,
        }
        requests.push(reqInfo)
        stats.requestCount++

        Promise.resolve()
          .then(() => handler(url, reqInfo))
          .then(async (result) => {
            if (req.destroyed || !result) return
            if (result.hang) {
              // Keep the event loop ref'd like a live TCP socket until req.destroy() or restore()
              hangTimer = setInterval(() => {}, 1000)
              hangTimers.add(hangTimer)
              return
            }

            let rawBody = result.body
            if (rawBody === undefined && typeof result.text === 'function') {
              rawBody = await result.text()
            } else if (rawBody === undefined && typeof result.json === 'function') {
              rawBody = JSON.stringify(await result.json())
            }

            if (req.destroyed) return

            const res = new EventEmitter()
            res.statusCode = result.status ?? 200
            res.headers = normalizeHeaders(result.headers)
            res.complete = result.complete !== undefined ? result.complete : true
            res.destroyed = false
            res.pause = () => res
            res.resume = () => res
            res.destroy = (err) => {
              if (res.destroyed) return res
              res.destroyed = true
              stats.destroyCalls++
              if (typeof result.onDestroy === 'function') result.onDestroy()
              process.nextTick(() => {
                if (err) res.emit('error', err)
                res.emit('close')
              })
              return res
            }

            if (typeof cb === 'function') cb(res)
            else req.emit('response', res)

            process.nextTick(() => {
              if (res.destroyed || req.destroyed) return
              if (result.bodyError) {
                res.emit('error', result.bodyError)
                res.emit('close')
                return
              }
              const chunks = Array.isArray(result.chunks)
                ? result.chunks
                : (rawBody !== undefined && rawBody !== null && rawBody !== '')
                  ? [Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody))]
                  : []
              for (const c of chunks) {
                if (res.destroyed || req.destroyed) return
                res.emit('data', Buffer.isBuffer(c) ? c : Buffer.from(String(c)))
              }
              if (res.destroyed || req.destroyed) return
              res.emit('end')
              if (!res.destroyed) res.emit('close')
            })
          })
          .catch((err) => {
            if (req.destroyed) return
            process.nextTick(() => {
              if (!req.destroyed) req.emit('error', err)
            })
          })

        return req
      }

      return req
    })
  }

  const httpMock = makeStub(http, origHttpRequest, false)
  const httpsMock = makeStub(https, origHttpsRequest, true)

  return {
    requests,
    stats,
    restore() {
      for (const t of hangTimers) clearInterval(t)
      hangTimers.clear()
      httpMock.mock.restore()
      httpsMock.mock.restore()
      dnsMock?.mock.restore()
    },
  }
}

/**
 * Wrap node:http.request so pinned public TEST-NET IPs remap to 127.0.0.1 (and optional port remap)
 * on real sockets while asserting that pinnedRequest() always supplies a custom lookup function.
 */
export function wrapHttpRequestRemap(remapIps, { portRemap = null, onRequest = null } = {}) {
  const origRequest = http.request
  const seenPinnedIps = []
  const seenOpts = []

  const reqMock = mock.method(http, 'request', (opts, cb) => {
    seenOpts.push(opts)
    if (onRequest) onRequest(opts)
    const origLookup = opts.lookup
    if (typeof origLookup !== 'function') {
      throw new Error('pinnedRequest must supply a custom lookup function')
    }
    let effectivePort = opts.port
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
    if (portRemap && portRemap.has(Number(effectivePort))) {
      wrappedOpts.port = portRemap.get(Number(effectivePort))
    }
    return origRequest.call(http, wrappedOpts, cb)
  })

  return {
    seenPinnedIps,
    seenOpts,
    restore() {
      reqMock.mock.restore()
    },
  }
}
