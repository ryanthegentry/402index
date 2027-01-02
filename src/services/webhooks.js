import crypto from 'crypto'
import { constantTimeEqual } from '../util/constant-time.js'
import { isBlockedHostname, resolveAndCheck, pinnedRequest } from '../util/ssrf.js'
import { sanitizePublicService } from '../queries/service-params.js'

const VALID_EVENTS = new Set(['service.new', 'service.health_changed', 'service.down'])
const VALID_PROTOCOLS = new Set(['L402', 'x402', 'MPP'])
const MAX_FAILURES = 10

export class WebhookValidationError extends Error {
  constructor(message) {
    super(message)
    this.name = 'WebhookValidationError'
    this.statusCode = 400
  }
}

function validateWebhookUrlStatic(url) {
  if (url === undefined || url === null || url === '') {
    throw new WebhookValidationError('url is required')
  }
  if (typeof url !== 'string') {
    throw new WebhookValidationError('Invalid url: must be a string')
  }
  if (url !== url.trim() || /[\x00-\x1f\x7f]/.test(url)) {
    throw new WebhookValidationError('Webhook URL must be a valid HTTPS URL')
  }

  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new WebhookValidationError('Webhook URL must be a valid HTTPS URL')
  }

  if (parsed.protocol !== 'https:') {
    throw new WebhookValidationError('Webhook URL must be a valid HTTPS URL')
  }

  const authority = url
    .slice(url.indexOf(':') + 1)
    .replace(/^[/\\]+/, '')
    .split(/[/?#\\]/, 1)[0]
  if (parsed.username || parsed.password || authority.includes('@')) {
    throw new WebhookValidationError('Webhook URL must not contain credentials')
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
  if (!hostname || isBlockedHostname(hostname)) {
    throw new WebhookValidationError('Webhook URL target is not allowed')
  }

  return parsed
}

/**
 * Synchronously validate webhook registration inputs (URL syntax/host, secret, events, protocol_filter).
 * @param {{ url?: unknown, secret?: unknown, events?: unknown, protocol_filter?: unknown }} opts
 * @returns {{ normalizedEvents: string, protocolFilter: string|null }}
 */
export function validateWebhookInput({ url, secret, events, protocol_filter } = {}) {
  validateWebhookUrlStatic(url)

  if (secret === undefined || secret === null || secret === '') {
    throw new WebhookValidationError('secret is required')
  }
  if (typeof secret !== 'string') {
    throw new WebhookValidationError('Invalid secret: must be a string')
  }

  if (events !== undefined && events !== null && typeof events !== 'string') {
    throw new WebhookValidationError('Invalid events: must be a string')
  }
  const eventList = events ? events.split(',').map(e => e.trim()) : ['service.new']
  for (const evt of eventList) {
    if (!VALID_EVENTS.has(evt)) {
      throw new WebhookValidationError(`Invalid event: ${evt}. Valid events: ${[...VALID_EVENTS].join(', ')}`)
    }
  }
  const normalizedEvents = eventList.join(',')

  if (protocol_filter !== undefined && protocol_filter !== null && typeof protocol_filter !== 'string') {
    throw new WebhookValidationError('Invalid protocol filter: must be a string')
  }
  if (protocol_filter && !VALID_PROTOCOLS.has(protocol_filter)) {
    throw new WebhookValidationError(`Invalid protocol filter: ${protocol_filter}. Valid: ${[...VALID_PROTOCOLS].join(', ')}`)
  }

  return {
    normalizedEvents,
    protocolFilter: protocol_filter || null,
  }
}

/**
 * Validate a webhook URL statically and via DNS SSRF resolution.
 * Never interpolates resolved IPs, internal hostnames, or raw DNS errors.
 * @param {string} url
 * @param {{ timeoutMs?: number|null, signal?: AbortSignal|null, lookup?: Function|null }} [opts]
 */
export async function validateWebhookUrl(url, opts = {}) {
  validateWebhookUrlStatic(url)
  const blockReason = await resolveAndCheck(url, opts)
  if (blockReason) {
    throw new WebhookValidationError('Webhook URL target is not allowed')
  }
}

/**
 * Create the webhooks table in the given database.
 * Safe to call multiple times (IF NOT EXISTS).
 */
export function createWebhooksTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS webhooks (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      events TEXT NOT NULL DEFAULT 'service.new',
      protocol_filter TEXT,
      is_active INTEGER DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_triggered_at TEXT,
      failure_count INTEGER DEFAULT 0
    )
  `)
}

/**
 * Constant-time secret comparison.
 */
export function verifySecret(a, b) {
  return constantTimeEqual(a, b)
}

/**
 * Register a new webhook.
 * @param {Database} db
 * @param {{ url: string, secret: string, events?: string, protocol_filter?: string }} opts
 * @returns {{ id: string, url: string, events: string, created_at: string }}
 */
export function registerWebhook(db, { url, secret, events, protocol_filter } = {}) {
  const { normalizedEvents, protocolFilter } = validateWebhookInput({ url, secret, events, protocol_filter })

  const id = crypto.randomUUID()
  const now = new Date().toISOString()

  db.prepare(`
    INSERT INTO webhooks (id, url, secret, events, protocol_filter, created_at)
    VALUES (@id, @url, @secret, @events, @protocol_filter, @created_at)
  `).run({ id, url, secret, events: normalizedEvents, protocol_filter: protocolFilter, created_at: now })

  return { id, url, events: normalizedEvents, created_at: now }
}

/**
 * Delete a webhook by id after verifying the secret.
 */
export function deleteWebhook(db, id, secret) {
  const row = db.prepare('SELECT secret FROM webhooks WHERE id = ?').get(id)
  if (!row) throw new Error('Webhook not found')
  if (!verifySecret(row.secret, secret)) throw new Error('Unauthorized: secret mismatch')
  db.prepare('DELETE FROM webhooks WHERE id = ?').run(id)
  return true
}

/**
 * Get webhook status by id after verifying the secret. Does not return the secret.
 */
export function getWebhook(db, id, secret) {
  const row = db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id)
  if (!row) throw new Error('Webhook not found')
  if (!verifySecret(row.secret, secret)) throw new Error('Unauthorized: secret mismatch')
  const { secret: _, ...status } = row
  return status
}

/**
 * Build a webhook delivery payload.
 */
export function buildWebhookPayload(event, service) {
  return {
    event,
    service: sanitizePublicService(service, { extraFields: ['status', 'old_status'] }),
    timestamp: new Date().toISOString(),
  }
}

/**
 * Deliver webhook notifications for an event. Fire-and-forget.
 * @param {Database} db
 * @param {string} event - Event name (service.new, service.health_changed, service.down)
 * @param {object} service - Service data
 */
export async function deliverWebhooks(db, event, service) {
  try {
    const webhooks = db.prepare(
      "SELECT * FROM webhooks WHERE is_active = 1"
    ).all()

    const matching = webhooks.filter(wh => {
      // Check event subscription
      const subscribedEvents = wh.events.split(',').map(e => e.trim())
      if (!subscribedEvents.includes(event)) return false
      // Check protocol filter
      if (wh.protocol_filter && service?.protocol !== wh.protocol_filter) return false
      return true
    })

    if (matching.length === 0) return

    const payload = buildWebhookPayload(event, service)
    const body = JSON.stringify(payload)

    await Promise.allSettled(matching.map(async (wh) => {
      try {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 5000)
        timeout.unref?.()

        let res
        try {
          validateWebhookUrlStatic(wh.url)
          const hmac = crypto.createHmac('sha256', wh.secret).update(body).digest('hex')
          res = await pinnedRequest(wh.url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-402Index-Signature': `sha256=${hmac}`,
              'X-402Index-Event': event,
            },
            body,
            signal: controller.signal,
            timeoutMs: null,
            maxRedirects: 0,
            allowedSchemes: ['https:'],
          })
        } finally {
          clearTimeout(timeout)
        }

        if (res.ok && !(res.status >= 300 && res.status < 400)) {
          db.prepare(
            "UPDATE webhooks SET failure_count = 0, last_triggered_at = datetime('now') WHERE id = ?"
          ).run(wh.id)
        } else {
          incrementFailure(db, wh)
        }
      } catch (err) {
        console.error(`[webhooks] Delivery failed for webhook ${wh.id}: ${formatWebhookDeliveryError(err)}`)
        incrementFailure(db, wh)
      }
    }))
  } catch (err) {
    console.error('[webhooks] deliverWebhooks error:', err.message)
  }
}

function formatWebhookDeliveryError(err) {
  if (err instanceof WebhookValidationError) {
    return err.message
  }
  if (err?.code === 'SSRF_BLOCKED') {
    return 'Webhook URL target is not allowed'
  }
  if (
    err?.code === 'ABORT_ERR' ||
    err?.code === 'ETIMEDOUT' ||
    err?.name === 'AbortError' ||
    err?.name === 'TimeoutError'
  ) {
    return 'timeout'
  }
  if (typeof err?.code === 'string' && /^[A-Z0-9_]+$/.test(err.code)) {
    return err.code
  }
  return 'delivery_error'
}

function incrementFailure(db, wh) {
  const row = db.prepare(`
    UPDATE webhooks
    SET failure_count = COALESCE(failure_count, 0) + 1,
        is_active = CASE WHEN COALESCE(failure_count, 0) + 1 >= ? THEN 0 ELSE is_active END
    WHERE id = ?
    RETURNING failure_count, is_active
  `).get(MAX_FAILURES, wh.id)
  if (row && row.is_active === 0 && row.failure_count === MAX_FAILURES) {
    console.warn(`[webhooks] Deactivated webhook ${wh.id} after ${MAX_FAILURES} consecutive failures`)
  }
}
