import { defineStep, z } from "strut";
import { asCtx, fetchIndexJson } from "./_client.ts";

interface RawProtocolStats {
  endpoints?: number | null;
  services?: number | null;
  providers?: number | null;
}

interface RawHealthResponse {
  status?: string;
  total_endpoints?: number | null;
  distinct_services?: number | null;
  distinct_providers?: number | null;
  by_protocol?: Record<string, RawProtocolStats>;
  by_health?: Record<string, number | null>;
  stats_computed_at?: string | null;
}

const protocolTotalsSchema = z.object({
  endpoints: z.number(),
  services: z.number(),
  providers: z.number(),
});

const countOf = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

const roundPct = (part: number, whole: number): number =>
  whole > 0 ? Math.round((part / whole) * 10_000) / 100 : 0;

export function shapeStatsOutput(raw: RawHealthResponse) {
  const proto = (key: "L402" | "x402" | "MPP") => {
    const entry = raw.by_protocol?.[key];
    return {
      endpoints: countOf(entry?.endpoints),
      services: countOf(entry?.services),
      providers: countOf(entry?.providers),
    };
  };

  const by_protocol = {
    L402: proto("L402"),
    x402: proto("x402"),
    MPP: proto("MPP"),
  };

  const total_endpoints = countOf(raw.total_endpoints) ||
    by_protocol.L402.endpoints + by_protocol.x402.endpoints + by_protocol.MPP.endpoints;
  const total_services = countOf(raw.distinct_services);
  const total_providers = countOf(raw.distinct_providers);

  const by_health = {
    healthy: countOf(raw.by_health?.["healthy"]),
    degraded: countOf(raw.by_health?.["degraded"]),
    down: countOf(raw.by_health?.["down"]),
    unknown: countOf(raw.by_health?.["unknown"]),
  };

  const lightning_share_pct = roundPct(by_protocol.L402.endpoints, total_endpoints);
  const cross_rail_share_pct = roundPct(
    by_protocol.x402.endpoints + by_protocol.MPP.endpoints,
    total_endpoints,
  );

  return {
    status: typeof raw.status === "string" ? raw.status : "ok",
    total_endpoints,
    total_services,
    total_providers,
    by_protocol,
    by_health,
    lightning_share_pct,
    cross_rail_share_pct,
    stats_computed_at: typeof raw.stats_computed_at === "string" ? raw.stats_computed_at : null,
  };
}

export default defineStep({
  type: "index402/market/stats",
  effect: "read",
  description:
    "Get live 402index.io directory totals: endpoints, distinct services, providers, health counts, and L402 vs x402 vs MPP breakdown with Lightning share percentage.",
  input: z.object({}),
  output: z.object({
    status: z.string(),
    total_endpoints: z.number(),
    total_services: z.number(),
    total_providers: z.number(),
    by_protocol: z.object({
      L402: protocolTotalsSchema,
      x402: protocolTotalsSchema,
      MPP: protocolTotalsSchema,
    }),
    by_health: z.object({
      healthy: z.number(),
      degraded: z.number(),
      down: z.number(),
      unknown: z.number(),
    }),
    lightning_share_pct: z.number(),
    cross_rail_share_pct: z.number(),
    stats_computed_at: z.string().nullable(),
  }),
  async run(_cfg, ctx) {
    const data = await fetchIndexJson<RawHealthResponse>(asCtx(ctx), "/api/v1/health");
    return shapeStatsOutput(data);
  },
});
