import { Router } from 'express'
import db from '../../db.js'
import {
  discoverServicesV2,
  getCapabilityRoutes,
  scalarParam,
} from '../../queries/graph-search.js'

const v2Routes = Router()

v2Routes.get('/discover', async (req, res) => {
  try {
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
    const result = await getCapabilityRoutes({
      db,
      slug: req.params.slug,
      protocol: scalarParam(req.query.protocol),
      maxPriceUsd: scalarParam(req.query.max_price_usd),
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
