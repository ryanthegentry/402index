import { Router } from 'express'
import { openapiSpec, generateMarkdownDocs } from '../../openapi.js'

const router = Router()

const DOCS_CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=3600'

router.get('/openapi.json', (req, res) => {
  res.set('Cache-Control', DOCS_CACHE_CONTROL)
  res.json(openapiSpec)
})

const markdownDocs = generateMarkdownDocs(openapiSpec)
router.get('/docs.md', (req, res) => {
  res.set('Cache-Control', DOCS_CACHE_CONTROL)
  res.type('text/markdown').send(markdownDocs)
})

export default router
