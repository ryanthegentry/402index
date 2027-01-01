import { Router } from 'express'
import db from '../../db.js'
import {
  discoverServicesV2,
  getCapabilityRoutes,
  parsePrivacyTierFilter,
  scalarParam,
} from '../../queries/graph-search.js'

const v2Routes = Router()

v2Routes.get('/discover', async (req, res) => {
  try {
    const parsedPrivacyTier = parsePrivacyTierFilter(req.query.privacy_tier)
    if (!parsedPrivacyTier.ok) {
      return res.status(400).json({ error: 'Invalid privacy_tier parameter. Must be one of: green, yellow, red.' })
    }
    const rawQ = scalarParam(req.query.q)
    const rawSearch = scalarParam(req.query.search)
    const q = (rawQ !== undefined && rawQ.trim() !== '')
      ? rawQ
      : (rawSearch !== undefined && rawSearch.trim() !== '' ? rawSearch : undefined)
    const result = await discoverServicesV2({
      db,
      q,
      capability: scalarParam(req.query.capability),
      protocol: scalarParam(req.query.protocol),
      maxPriceUsd: scalarParam(req.query.max_price_usd),
      minReliability: scalarParam(req.query.min_reliability),
      includeTemplates: scalarParam(req.query.include_templates),
      privacyTier: parsedPrivacyTier.value,
      limit: scalarParam(req.query.limit),
    })
    if (result.degraded_reason === 'graph-error' || result.degraded_reason === 'graph-rebuilding') {
      res.set('Cache-Control', 'no-store')
    }
    res.json(result)
  } catch (err) {
    console.error('GET /api/v2/discover error:', err)
    res.status(500).json({ error: 'Internal Server Error' })
  }
})

export const capabilityRoutes = Router()

capabilityRoutes.get('/capabilities/:slug/routes', async (req, res) => {
  try {
    const parsedPrivacyTier = parsePrivacyTierFilter(req.query.privacy_tier)
    if (!parsedPrivacyTier.ok) {
      return res.status(400).json({ error: 'Invalid privacy_tier parameter. Must be one of: green, yellow, red.' })
    }
    const result = await getCapabilityRoutes({
      db,
      slug: req.params.slug,
      protocol: scalarParam(req.query.protocol),
      maxPriceUsd: scalarParam(req.query.max_price_usd),
      privacyTier: parsedPrivacyTier.value,
      limit: scalarParam(req.query.limit),
    })
    if (result.degraded_reason === 'graph-error' || result.degraded_reason === 'graph-rebuilding') {
      res.set('Cache-Control', 'no-store')
    }
    res.json(result)
  } catch (err) {
    console.error('GET /api/v1/capabilities/:slug/routes error:', err)
    res.status(500).json({ error: 'Internal Server Error' })
  }
})

export default v2Routes
