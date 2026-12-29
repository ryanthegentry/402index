import { defineStep, z } from "strut";
import {
  asCtx,
  asFiniteNumber,
  classifyPaymentFit,
  emptyToUndefined,
  fetchIndexJson,
  isVerifiedRecord,
  normalizeRelatedProtocols,
  optionalNumberInput,
  truncateText,
  type PaymentFit,
  type QueryParams,
} from "./_client.ts";

interface RawServiceRow {
  id: string;
  name?: string | null;
  description?: string | null;
  url?: string | null;
  protocol?: string | null;
  price_usd?: number | null;
  price_sats?: number | null;
  health_status?: string | null;
  uptime_30d?: number | null;
  latency_p50_ms?: number | null;
  verified?: number | boolean | null;
  x402_payment_valid?: number | boolean | null;
  related_protocols?: unknown;
}

interface RawSearchResponse {
  services?: RawServiceRow[];
  total?: number;
  limit?: number;
  offset?: number;
}

const serviceHitSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  url: z.string(),
  protocol: z.string(),
  price_usd: z.number().nullable(),
  price_sats: z.number().nullable(),
  health_status: z.string(),
  uptime: z.number().nullable(),
  latency_ms: z.number().nullable(),
  verified: z.boolean(),
  related_protocols: z.array(z.string()),
  payment_fit: z.enum(["lightning_ready", "lightning_via_sibling", "needs_bridge"]),
});

export function shapeSearchOutput(raw: RawSearchResponse, limit: number, offset: number) {
  const rows = Array.isArray(raw.services) ? raw.services : [];
  const protocol_counts = { L402: 0, x402: 0, MPP: 0 };
  const payment_fit_counts: Record<PaymentFit, number> = {
    lightning_ready: 0,
    lightning_via_sibling: 0,
    needs_bridge: 0,
  };

  const hits = rows.map((row) => {
    const protocol = typeof row.protocol === "string" && row.protocol ? row.protocol : "unknown";
    const related_protocols = normalizeRelatedProtocols(row.related_protocols);
    const payment_fit = classifyPaymentFit(protocol, { related_protocols });

    if (protocol === "L402" || protocol === "x402" || protocol === "MPP") {
      protocol_counts[protocol]++;
    }
    payment_fit_counts[payment_fit]++;

    return {
      id: String(row.id),
      name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : String(row.url ?? row.id),
      description: truncateText(row.description, 240),
      url: typeof row.url === "string" ? row.url : "",
      protocol,
      price_usd: asFiniteNumber(row.price_usd),
      price_sats: asFiniteNumber(row.price_sats),
      health_status: typeof row.health_status === "string" ? row.health_status : "unknown",
      uptime: asFiniteNumber(row.uptime_30d),
      latency_ms: asFiniteNumber(row.latency_p50_ms),
      verified: isVerifiedRecord(row as unknown as Record<string, unknown>),
      related_protocols,
      payment_fit,
    };
  });

  return {
    total: typeof raw.total === "number" ? raw.total : hits.length,
    returned: hits.length,
    limit: typeof raw.limit === "number" ? raw.limit : limit,
    offset: typeof raw.offset === "number" ? raw.offset : offset,
    protocol_counts,
    payment_fit_counts,
    services: hits,
  };
}

export default defineStep({
  type: "index402/market/search",
  effect: "read",
  description:
    "Search paid APIs on 402index.io across L402, x402, and MPP. " +
    "Defaults to payment-verified, healthy endpoints so dead listings stay out of results (pass verified: false to include unverified endpoints). " +
    "Returns matching services with pricing, uptime, latency, sibling rails, and payment_fit (lightning_ready, lightning_via_sibling, or needs_bridge) plus protocol counts.",
  input: z.object({
    q: z
      .preprocess(emptyToUndefined, z.string().trim().min(1).optional())
      .describe("Search query across service name, description, and URL"),
    protocol: z
      .preprocess(emptyToUndefined, z.enum(["L402", "x402", "MPP"]).optional())
      .describe("Filter by payment protocol"),
    category: z
      .preprocess(emptyToUndefined, z.string().trim().min(1).optional())
      .describe('Filter by category prefix (for example "data", "ai", or "tools/search")'),
    health: z
      .preprocess(emptyToUndefined, z.enum(["healthy", "degraded", "down", "unknown"]).optional())
      .describe("Filter by live health status"),
    verified: z
      .boolean()
      .optional()
      .describe("Only payment-verified, healthy endpoints (defaults to true unless health is degraded, down, or unknown)"),
    max_price_usd: z
      .preprocess(optionalNumberInput, z.number().nonnegative().optional())
      .describe("Maximum price per call in USD"),
    sort: z
      .preprocess(emptyToUndefined, z.enum(["name", "price", "latency", "uptime"]).optional())
      .describe("Sort field"),
    order: z
      .preprocess(emptyToUndefined, z.enum(["asc", "desc"]).optional())
      .describe("Sort direction"),
    limit: z
      .preprocess(optionalNumberInput, z.number().int().min(1).max(50).default(10))
      .describe("Number of services to return (1-50, default 10)"),
    offset: z
      .preprocess(optionalNumberInput, z.number().int().min(0).default(0))
      .describe("Pagination offset (default 0)"),
  }),
  output: z.object({
    total: z.number(),
    returned: z.number(),
    limit: z.number(),
    offset: z.number(),
    protocol_counts: z.object({
      L402: z.number(),
      x402: z.number(),
      MPP: z.number(),
    }),
    payment_fit_counts: z.object({
      lightning_ready: z.number(),
      lightning_via_sibling: z.number(),
      needs_bridge: z.number(),
    }),
    services: z.array(serviceHitSchema),
  }),
  async run(cfg, ctx) {
    const useVerified = cfg.verified ?? (cfg.health === undefined || cfg.health === "healthy");
    const query: QueryParams = {
      q: cfg.q,
      protocol: cfg.protocol,
      category: cfg.category,
      health: cfg.health,
      verified: useVerified ? "true" : undefined,
      max_price_usd: cfg.max_price_usd,
      sort: cfg.sort,
      order: cfg.order,
      limit: cfg.limit,
      offset: cfg.offset > 0 ? cfg.offset : undefined,
    };

    const data = await fetchIndexJson<RawSearchResponse>(asCtx(ctx), "/api/v1/services", { query });
    return shapeSearchOutput(data, cfg.limit, cfg.offset);
  },
});
