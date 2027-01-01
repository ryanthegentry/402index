import { Router } from 'express'
import db from '../../db.js'
import {
  WebhookValidationError,
  validateWebhookInput,
  validateWebhookUrl,
  registerWebhook,
  deleteWebhook,
  getWebhook,
} from '../../services/webhooks.js'

export function createWebhooksRouter(dbInstance = db) {
  const router = Router()

  router.post('/webhooks', async (req, res) => {
    try {
      const { url, secret, events, protocol_filter } = req.body || {}
      validateWebhookInput({ url, secret, events, protocol_filter })
      await validateWebhookUrl(url)
      const result = registerWebhook(dbInstance, { url, secret, events, protocol_filter })
      res.status(201).json(result)
    } catch (err) {
      if (err instanceof WebhookValidationError || err?.statusCode === 400) {
        return res.status(400).json({ error: err.message })
      }
      console.error('[webhooks] POST /webhooks error:', err?.message || err)
      res.status(500).json({ error: 'Internal server error' })
    }
  })

  router.get('/webhooks/:id', (req, res) => {
    try {
      const secret = req.headers['x-webhook-secret']
      if (!secret) return res.status(401).json({ error: 'X-Webhook-Secret header required' })
      const result = getWebhook(dbInstance, req.params.id, secret)
      res.json(result)
    } catch (err) {
      if (err.message?.includes('not found')) return res.status(404).json({ error: err.message })
      if (err.message?.includes('Unauthorized')) return res.status(401).json({ error: err.message })
      console.error('[webhooks] GET /webhooks/:id error:', err?.message || err)
      res.status(500).json({ error: 'Internal server error' })
    }
  })

  router.delete('/webhooks/:id', (req, res) => {
    try {
      const secret = req.headers['x-webhook-secret']
      if (!secret) return res.status(401).json({ error: 'X-Webhook-Secret header required' })
      deleteWebhook(dbInstance, req.params.id, secret)
      res.json({ deleted: true })
    } catch (err) {
      if (err.message?.includes('not found')) return res.status(404).json({ error: err.message })
      if (err.message?.includes('Unauthorized')) return res.status(401).json({ error: err.message })
      console.error('[webhooks] DELETE /webhooks/:id error:', err?.message || err)
      res.status(500).json({ error: 'Internal server error' })
    }
  })

  return router
}

export default createWebhooksRouter(db)
