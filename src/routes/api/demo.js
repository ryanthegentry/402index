import { Router } from 'express'
import db from '../../db.js'
import { buildProbeSample } from '../pages.js'
import { validateProbeUrl, runProbeSteps } from '../../services/probe-live.js'

const router = Router()

router.get('/demo/probe-sample', (req, res) => {
  try {
    const protocol = req.query.protocol || 'L402'
    const sample = buildProbeSample(db, protocol)
    res.json(sample)
  } catch (err) {
    console.error('GET /api/v1/demo/probe-sample error:', err)
    res.status(500).json({ error: 'Internal Server Error' })
  }
})

// SSE live probe — streams health check steps in real time
const PROBE_RATE_LIMIT_MAX = 5
const PROBE_RATE_LIMIT_WINDOW_MS = 60_000
const PROBE_RATE_LIMIT_MAX_BUCKETS = 10_000

export function createProbeLiveRateLimiter({
  maxRequests = PROBE_RATE_LIMIT_MAX,
  windowMs = PROBE_RATE_LIMIT_WINDOW_MS,
  maxBuckets = PROBE_RATE_LIMIT_MAX_BUCKETS,
} = {}) {
  const buckets = new Map()
  return {
    check(key, now = Date.now()) {
      const existing = buckets.get(key)
      const recent = existing ? existing.filter(t => now - t < windowMs) : []
      if (recent.length >= maxRequests) {
        buckets.set(key, recent)
        return { allowed: false }
      }
      if (!existing && buckets.size >= maxBuckets) {
        for (const [k, timestamps] of buckets) {
          if (timestamps.length === 0 || now - timestamps[timestamps.length - 1] >= windowMs) {
            buckets.delete(k)
          }
        }
        if (buckets.size >= maxBuckets) {
          const oldest = buckets.keys().next().value
          if (oldest !== undefined) buckets.delete(oldest)
        }
      }
      recent.push(now)
      buckets.set(key, recent)
      return { allowed: true }
    },
    size() {
      return buckets.size
    },
    reset() {
      buckets.clear()
    },
  }
}

const probeLiveLimiter = createProbeLiveRateLimiter()

export function resetProbeLiveRateLimit() {
  probeLiveLimiter.reset()
}

router.get('/demo/probe-live', async (req, res) => {
  const url = req.query.url
  const validationError = validateProbeUrl(url)
  if (validationError) {
    return res.status(400).json({ error: validationError })
  }

  // Bounded sliding-window rate limit by IP
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 128)
  if (!probeLiveLimiter.check(ip).allowed) {
    return res.status(429).json({ error: 'Rate limit exceeded — max 5 probes per minute' })
  }

  // SSE headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  })

  try {
    for await (const step of runProbeSteps(url, db)) {
      if (res.writableEnded) break
      res.write(`data: ${JSON.stringify(step)}\n\n`)
    }
  } catch (err) {
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ step: 'error', message: err.message })}\n\n`)
    }
  }

  if (!res.writableEnded) {
    res.end()
  }
})

export default router
