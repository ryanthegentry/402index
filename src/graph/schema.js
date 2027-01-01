// Idempotent 6-node / 6-edge LadybugDB schema for 402index (#455).
// No 1536-dim float32 embedding columns are included.

export const GRAPH_NODE_TABLES = Object.freeze([
  'CREATE NODE TABLE IF NOT EXISTS Provider(name STRING, domain STRING, verified BOOL, PRIMARY KEY(name))',
  'CREATE NODE TABLE IF NOT EXISTS Capability(slug STRING, label STRING, PRIMARY KEY(slug))',
  'CREATE NODE TABLE IF NOT EXISTS Endpoint(id STRING, name STRING, description STRING, url STRING, protocol STRING, hostname STRING, category STRING, health_status STRING, price_usd DOUBLE, price_sats INT64, featured BOOL, domain_verified BOOL, is_template BOOL, is_demo BOOL, supply_tier STRING, authority_score DOUBLE, host_fanout_score DOUBLE, updated_at STRING, PRIMARY KEY(id))',
  'CREATE NODE TABLE IF NOT EXISTS Rail(name STRING, PRIMARY KEY(name))',
  'CREATE NODE TABLE IF NOT EXISTS Host(hostname STRING, endpoint_count INT64, template_ratio DOUBLE, fanout_score DOUBLE, quarantined BOOL, PRIMARY KEY(hostname))',
  'CREATE NODE TABLE IF NOT EXISTS Outcome(id INT64, service_id STRING, rail STRING, network STRING, route STRING, delivered BOOL, latency_ms INT64, settled_sats INT64, charged_usd DOUBLE, loss_sats INT64, failure_reason STRING, resolved_at STRING, PRIMARY KEY(id))',
])

export const GRAPH_REL_TABLES = Object.freeze([
  'CREATE REL TABLE IF NOT EXISTS OPERATES(FROM Provider TO Endpoint)',
  'CREATE REL TABLE IF NOT EXISTS IMPLEMENTS(FROM Endpoint TO Capability, confidence DOUBLE, source STRING)',
  'CREATE REL TABLE IF NOT EXISTS ACCEPTS(FROM Endpoint TO Rail, network STRING, asset STRING, price_usd DOUBLE, price_sats INT64)',
  'CREATE REL TABLE IF NOT EXISTS FALLBACK_FOR(FROM Endpoint TO Endpoint, capability STRING, priority INT64, source STRING)',
  'CREATE REL TABLE IF NOT EXISTS HOSTED_ON(FROM Endpoint TO Host)',
  'CREATE REL TABLE IF NOT EXISTS PROVEN_BY(FROM Endpoint TO Outcome)',
])

export const GRAPH_SCHEMA_STATEMENTS = Object.freeze([
  ...GRAPH_NODE_TABLES,
  ...GRAPH_REL_TABLES,
])

function closeQueryResult(res) {
  if (!res) return
  if (Array.isArray(res)) {
    for (const r of res) {
      if (typeof r?.close === 'function') r.close()
    }
  } else if (typeof res.close === 'function') {
    res.close()
  }
}

/**
 * Execute all 12 DDL statements individually in order (6 node tables, then 6 rel tables).
 * Accepts either a LadybugDB Connection or a barrier-scoped tx handle.
 */
export async function applyGraphSchema(conn) {
  if (!conn || (typeof conn.exec !== 'function' && typeof conn.query !== 'function')) {
    throw new Error('applyGraphSchema requires a LadybugDB Connection or barrier tx handle')
  }

  for (const stmt of GRAPH_SCHEMA_STATEMENTS) {
    if (typeof conn.exec === 'function') {
      await conn.exec(stmt)
    } else {
      let res
      try {
        res = await conn.query(stmt)
      } finally {
        closeQueryResult(res)
      }
    }
  }
}
