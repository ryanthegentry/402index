// Standalone script: npm run healthcheck
import { runHealthChecks } from '../src/health/checker.js'

async function main() {
  const result = await runHealthChecks()
  process.exit(result?.aborted ? 1 : 0)
}

main().catch(err => {
  console.error('[healthcheck] Fatal error:', err)
  process.exit(1)
})
