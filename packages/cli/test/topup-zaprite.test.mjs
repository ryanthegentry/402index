import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Writable } from 'node:stream'
import { redactSecrets } from '../src/api.mjs'
import { runCli } from '../bin/402index.mjs'

const FAKE_TOKEN = '402a_syntheticAccountTokenValueForTopupTest12345'

function makeCaptureStream() {
  let buf = ''
  const stream = new Writable({
    write(chunk, _enc, cb) {
      buf += chunk.toString('utf8')
      cb()
    },
  })
  return { stream, text: () => buf }
}

async function startLocalServer(t, handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

describe('CLI 402index topup & topup status (#614)', () => {
  it('topup --pack pack_25 --method lightning sends POST /v1/billing/topup/zaprite and outputs JSON with intact checkout_url', async (t) => {
    let captured = null
    const baseUrl = await startLocalServer(t, (req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        captured = { method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body) }
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          reservation_id: 'zptres_0123456789abcdef0123456789abcdef',
          zaprite_order_id: 'ord_cli_1',
          status: 'open',
          amount_cents: 2500,
          checkout_url: 'https://pay.zaprite.com/order/ord_cli_1#access=keepIntactInSuccess',
          quote: {
            method: 'LIGHTNING',
            payment_url: 'lightning:lnbc250u1pcli',
            btc_amount_sats: 25000,
          },
        }))
      })
    })

    const out = makeCaptureStream()
    const err = makeCaptureStream()
    const code = await runCli(
      ['topup', '--pack', 'pack_25', '--method', 'lightning', '--idempotency-key', 'cli-idem-1', '--base-url', baseUrl],
      { stdout: out.stream, stderr: err.stream, env: { INDEX402_API_KEY: FAKE_TOKEN } }
    )
    assert.equal(code, 0, err.text())
    assert.equal(captured.method, 'POST')
    assert.equal(captured.url, '/v1/billing/topup/zaprite')
    assert.equal(captured.headers['idempotency-key'], 'cli-idem-1')
    assert.deepEqual(captured.body, { pack_id: 'pack_25', payment_method: 'lightning' })

    const parsed = JSON.parse(out.text())
    assert.equal(parsed.checkout_url, 'https://pay.zaprite.com/order/ord_cli_1#access=keepIntactInSuccess')
    assert.equal(parsed.quote.payment_url, 'lightning:lnbc250u1pcli')
  })

  it('topup --usd 15 and topup status <id> work end-to-end', async (t) => {
    const requests = []
    const baseUrl = await startLocalServer(t, (req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (req.method === 'POST') {
          res.end(JSON.stringify({
            ok: true,
            reservation_id: 'zptres_abcdef0123456789abcdef0123456789',
            status: 'open',
            amount_cents: 1500,
            checkout_url: 'https://pay.zaprite.com/order/ord_cli_2#access=tok2',
          }))
        } else {
          res.end(JSON.stringify({
            ok: true,
            reservation_id: 'zptres_abcdef0123456789abcdef0123456789',
            status: 'credited',
            amount_cents: 1500,
          }))
        }
      })
    })

    const out1 = makeCaptureStream()
    const err1 = makeCaptureStream()
    const code1 = await runCli(
      ['topup', '--usd', '15', '--base-url', baseUrl],
      { stdout: out1.stream, stderr: err1.stream, env: { INDEX402_API_KEY: FAKE_TOKEN } }
    )
    assert.equal(code1, 0, err1.text())
    assert.deepEqual(requests[0].body, { amount_usd: 15 })

    const out2 = makeCaptureStream()
    const err2 = makeCaptureStream()
    const code2 = await runCli(
      ['topup', 'status', 'zptres_abcdef0123456789abcdef0123456789', '--base-url', baseUrl],
      { stdout: out2.stream, stderr: err2.stream, env: { INDEX402_API_KEY: FAKE_TOKEN } }
    )
    assert.equal(code2, 0, err2.text())
    assert.equal(requests[1].method, 'GET')
    assert.equal(requests[1].url, '/v1/billing/topup/zaprite/zptres_abcdef0123456789abcdef0123456789')
    assert.equal(JSON.parse(out2.text()).status, 'credited')
  })

  it('topup --wait emits checkout_url & quote.payment_url to stderr before polling, outputs single JSON on stdout, exits 0 on credited and 1 on expired/timeout', async (t) => {
    let polls = 0
    let mode = 'credit'
    const baseUrl = await startLocalServer(t, (req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (req.method === 'POST') {
          res.end(JSON.stringify({
            ok: true,
            reservation_id: 'zptres_wait0000000000000000000000000000',
            status: 'open',
            checkout_url: 'https://pay.zaprite.com/order/ord_wait_1#access=waitTok1',
            quote: { method: 'LIGHTNING', payment_url: 'lightning:lnbc50u1pwait' },
          }))
          return
        }
        polls += 1
        if (mode === 'credit') {
          res.end(JSON.stringify({
            ok: true,
            reservation_id: 'zptres_wait0000000000000000000000000000',
            status: polls >= 2 ? 'credited' : 'processing',
          }))
        } else if (mode === 'expired') {
          res.end(JSON.stringify({
            ok: true,
            reservation_id: 'zptres_wait0000000000000000000000000000',
            status: 'expired',
          }))
        } else {
          res.end(JSON.stringify({
            ok: true,
            reservation_id: 'zptres_wait0000000000000000000000000000',
            status: 'open',
          }))
        }
      })
    })

    // 1. Credited -> exit 0, stderr has checkout_url & quote.payment_url BEFORE first poll
    let sawStderrBeforeFirstPoll = false
    const out1 = makeCaptureStream()
    const err1 = makeCaptureStream()
    const sleepCalls = []
    const code1 = await runCli(
      ['topup', '--pack', 'pack_5', '--method', 'lightning', '--wait', '--base-url', baseUrl],
      {
        stdout: out1.stream,
        stderr: err1.stream,
        env: { INDEX402_API_KEY: FAKE_TOKEN },
        pollIntervalMs: 5_000,
        sleep: async (ms) => {
          sleepCalls.push(ms)
          if (sleepCalls.length === 1 && err1.text().includes('https://pay.zaprite.com/order/ord_wait_1#access=waitTok1') && err1.text().includes('lightning:lnbc50u1pwait')) {
            sawStderrBeforeFirstPoll = true
          }
        },
      }
    )
    assert.equal(code1, 0)
    assert.equal(sawStderrBeforeFirstPoll, true, 'checkout_url & quote.payment_url must be written to stderr before polling')
    assert.ok(sleepCalls.every((ms) => ms >= 5_000), 'poll interval must be >= 5000ms')
    const parsed1 = JSON.parse(out1.text())
    assert.equal(parsed1.status, 'credited')

    // 2. Expired -> exit 1, single valid JSON doc on stdout
    mode = 'expired'
    polls = 0
    const out2 = makeCaptureStream()
    const err2 = makeCaptureStream()
    const code2 = await runCli(
      ['topup', '--pack', 'pack_5', '--wait', '--base-url', baseUrl],
      {
        stdout: out2.stream,
        stderr: err2.stream,
        env: { INDEX402_API_KEY: FAKE_TOKEN },
        pollIntervalMs: 5_000,
        sleep: async () => {},
      }
    )
    assert.equal(code2, 1)
    assert.equal(JSON.parse(out2.text()).status, 'expired')

    // 3. Timeout -> exit 1
    mode = 'timeout'
    polls = 0
    let fakeNow = 1_000_000
    const out3 = makeCaptureStream()
    const err3 = makeCaptureStream()
    const code3 = await runCli(
      ['topup', '--pack', 'pack_5', '--wait', '--timeout', '10', '--base-url', baseUrl],
      {
        stdout: out3.stream,
        stderr: err3.stream,
        env: { INDEX402_API_KEY: FAKE_TOKEN },
        pollIntervalMs: 5_000,
        nowMs: () => fakeNow,
        sleep: async (ms) => { fakeNow += ms },
      }
    )
    assert.equal(code3, 1)
    assert.equal(JSON.parse(out3.text()).timed_out, true)
  })

  it('redacts #access= and /webhooks/zaprite/<token> in error output', async (t) => {
    const baseUrl = await startLocalServer(t, (_req, res) => {
      res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: false,
        error: 'ZAPRITE_UPSTREAM_ERROR',
        detail: 'Failed for https://pay.zaprite.com/order/1#access=secretAccessXYZ and /webhooks/zaprite/secretHookToken1234',
      }))
    })

    const out = makeCaptureStream()
    const err = makeCaptureStream()
    const code = await runCli(
      ['topup', '--pack', 'pack_10', '--base-url', baseUrl],
      { stdout: out.stream, stderr: err.stream, env: { INDEX402_API_KEY: FAKE_TOKEN } }
    )
    assert.equal(code, 1)
    const errText = err.text()
    assert.ok(!errText.includes('secretAccessXYZ'), '#access= must be redacted in CLI errors')
    assert.ok(!errText.includes('secretHookToken1234'), '/webhooks/zaprite/<token> must be redacted in CLI errors')

    const r = redactSecrets('https://pay.zaprite.com/order/1#access=abc123 /webhooks/zaprite/tok999')
    assert.ok(!r.includes('abc123'))
    assert.ok(!r.includes('tok999'))
    assert.match(r, /#access=\[REDACTED\]/)
    assert.match(r, /\/webhooks\/zaprite\/\[REDACTED\]/)
  })

  it('Issue #663: topup and topup status surface INDEX402_API_KEY="402a_..." hint on 403 FORBIDDEN', async (t) => {
    const baseUrl = await startLocalServer(t, (_req, res) => {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: false,
        error: 'FORBIDDEN',
        detail: 'Zaprite top-up requires a master account token (402a_); delegated vk_ keys are not permitted',
      }))
    })

    for (const args of [
      ['topup', '--pack', 'pack_10', '--base-url', baseUrl],
      ['topup', 'status', 'zptres_0123456789abcdef0123456789abcdef', '--base-url', baseUrl],
    ]) {
      const out = makeCaptureStream()
      const err = makeCaptureStream()
      const code = await runCli(args, {
        stdout: out.stream,
        stderr: err.stream,
        env: { INDEX402_API_KEY: 'vk_subkey1234.syntheticmacaroontoken' },
      })
      assert.equal(code, 1)
      assert.match(err.text(), /INDEX402_API_KEY="402a_\.\.\."/, `expected 402a_ hint for ${args.join(' ')}`)
    }
  })
})
