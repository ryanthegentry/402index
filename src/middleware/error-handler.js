import { layout } from '../views/layout.js'
import { redactSecrets } from '../services/outcomes-sync.js'

const isProduction = process.env.NODE_ENV === 'production'

/**
 * Express middleware that creates a 404 error and passes it to the error handler.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export function notFoundHandler(req, res, next) {
  const err = new Error('Not Found')
  err.status = 404
  next(err)
}

/**
 * Express error-handling middleware. Returns JSON for /api/, /v1, and /mcp routes, HTML otherwise.
 * @param {Error & {status?: number}} err
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} _next
 */
export function errorHandler(err, req, res, _next) {
  if (typeof res.set === 'function') {
    res.set('Cache-Control', 'no-store')
  } else if (typeof res.setHeader === 'function') {
    res.setHeader('Cache-Control', 'no-store')
  }

  const status = err.status || 500
  const message = status === 404 ? 'Not Found' : 'Internal Server Error'
  const internalSecret = process.env.ROUTER_INTERNAL_SECRET || ''

  if (status >= 500) {
    const safeUrl = redactSecrets(req.originalUrl || '', internalSecret)
    console.error(`[error] ${req.method} ${safeUrl}:`, redactSecrets(err.stack || err.message, internalSecret))
  }

  const pathOnly = (req.originalUrl || '').split('?')[0]
  const isV1OrMcp =
    pathOnly === '/v1' ||
    pathOnly.startsWith('/v1/') ||
    pathOnly === '/mcp' ||
    pathOnly.startsWith('/mcp/')
  const isZapriteWebhook =
    pathOnly === '/webhooks/zaprite' ||
    pathOnly.startsWith('/webhooks/zaprite/')

  // JSON for API, /v1/*, /mcp, and /webhooks/zaprite/* routes
  if (pathOnly.startsWith('/api/') || isV1OrMcp || isZapriteWebhook) {
    return res.status(status).json({
      error: message,
      ...(isProduction ? {} : { detail: redactSecrets(err.message, internalSecret) }),
    })
  }

  // HTML for web routes — styled 404/500
  const body = `<div class="container" style="text-align:center;padding:80px 0">
    <h1 style="font-size:72px;margin:0;font-family:var(--mono)">${status}</h1>
    <p style="font-size:18px;color:var(--text-muted);margin:16px 0">${message}</p>
    <a href="/" style="color:var(--blue)">Back to 402 Index</a>
  </div>`
  res.status(status).send(layout(`${status} ${message}`, body))
}
