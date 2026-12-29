import { defineStep, z } from "strut";
import {
  asBoolFlag,
  asCtx,
  asFiniteNumber,
  classifyPaymentFit,
  fetchIndexJson,
  isVerifiedRecord,
  parseJsonMaybe,
  truncateText,
} from "./_client.ts";

interface RawHealthCheck {
  status?: string | null;
  error_message?: string | null;
}

interface RawRelatedService {
  id: string;
  protocol?: string | null;
  health_status?: string | null;
  price_usd?: number | null;
  price_sats?: number | null;
  payment_asset?: string | null;
  payment_network?: string | null;
  uptime_30d?: number | null;
  latency_p50_ms?: number | null;
}

interface RawServiceDetail {
  id: string;
  name?: string | null;
  description?: string | null;
  url?: string | null;
  http_method?: string | null;
  protocol?: string | null;
  price_usd?: number | null;
  price_sats?: number | null;
  payment_asset?: string | null;
  payment_network?: string | null;
  category?: string | null;
  provider?: string | null;
  health_status?: string | null;
  uptime_30d?: number | null;
  latency_p50_ms?: number | null;
  reliability_score?: number | null;
  last_checked?: string | null;
  verified?: number | boolean | null;
  domain_verified?: number | boolean | null;
  x402_payment_valid?: number | boolean | null;
  l402_format?: string | null;
  lnget_compatible?: number | boolean | null;
  input_schema?: unknown;
  output_schema?: unknown;
  agent_spec_url?: string | null;
  health_checks?: RawHealthCheck[];
  related_services?: RawRelatedService[];
}

const relatedServiceSchema = z.object({
  id: z.string(),
  protocol: z.string(),
  health_status: z.string(),
  price_usd: z.number().nullable(),
  price_sats: z.number().nullable(),
  payment_asset: z.string().nullable(),
  payment_network: z.string().nullable(),
  uptime: z.number().nullable(),
  latency_ms: z.number().nullable(),
});

export function shapeDetailOutput(raw: RawServiceDetail) {
  const checks = Array.isArray(raw.health_checks) ? raw.health_checks : [];
  const healthyChecks = checks.filter((c) => c?.status === "healthy").length;
  const lastErrorEntry = checks.find((c) => typeof c?.error_message === "string" && c.error_message.trim());

  const relatedServices = (Array.isArray(raw.related_services) ? raw.related_services : []).map((rel) => ({
    id: String(rel.id),
    protocol: typeof rel.protocol === "string" && rel.protocol ? rel.protocol : "unknown",
    health_status: typeof rel.health_status === "string" ? rel.health_status : "unknown",
    price_usd: asFiniteNumber(rel.price_usd),
    price_sats: asFiniteNumber(rel.price_sats),
    payment_asset: typeof rel.payment_asset === "string" ? rel.payment_asset : null,
    payment_network: typeof rel.payment_network === "string" ? rel.payment_network : null,
    uptime: asFiniteNumber(rel.uptime_30d),
    latency_ms: asFiniteNumber(rel.latency_p50_ms),
  }));

  const protocol = typeof raw.protocol === "string" && raw.protocol ? raw.protocol : "unknown";
  const payment_fit = classifyPaymentFit(protocol, { related_services: relatedServices });

  return {
    id: String(raw.id),
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : String(raw.url ?? raw.id),
    description: truncateText(raw.description, 1000),
    url: typeof raw.url === "string" ? raw.url : "",
    http_method: typeof raw.http_method === "string" ? raw.http_method : null,
    protocol,
    price_usd: asFiniteNumber(raw.price_usd),
    price_sats: asFiniteNumber(raw.price_sats),
    payment_asset: typeof raw.payment_asset === "string" ? raw.payment_asset : null,
    payment_network: typeof raw.payment_network === "string" ? raw.payment_network : null,
    category: typeof raw.category === "string" ? raw.category : null,
    provider: typeof raw.provider === "string" ? raw.provider : null,
    health_status: typeof raw.health_status === "string" ? raw.health_status : "unknown",
    uptime: asFiniteNumber(raw.uptime_30d),
    latency_ms: asFiniteNumber(raw.latency_p50_ms),
    reliability_score: asFiniteNumber(raw.reliability_score),
    last_checked: typeof raw.last_checked === "string" ? raw.last_checked : null,
    verified: isVerifiedRecord(raw as unknown as Record<string, unknown>),
    domain_verified: asBoolFlag(raw.domain_verified) === true,
    l402_format: typeof raw.l402_format === "string" ? raw.l402_format : null,
    lnget_compatible: asBoolFlag(raw.lnget_compatible),
    input_schema: parseJsonMaybe(raw.input_schema),
    output_schema: parseJsonMaybe(raw.output_schema),
    agent_spec_url: typeof raw.agent_spec_url === "string" ? raw.agent_spec_url : null,
    health_summary: {
      recent_checks: checks.length,
      healthy_checks: healthyChecks,
      last_error: lastErrorEntry ? truncateText(lastErrorEntry.error_message, 200) : null,
    },
    related_services: relatedServices,
    payment_fit,
  };
}

export default defineStep({
  type: "index402/market/detail",
  effect: "read",
  description:
    "Inspect one paid API service on 402index.io by ID. " +
    "Returns endpoint URL, HTTP method, pricing, input and output schemas, recent health check summary, sibling payment rails (related_services), and payment_fit.",
  input: z.object({
    id: z.string().trim().min(1).describe("Service ID returned by index402/market/search"),
  }),
  output: z.object({
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    url: z.string(),
    http_method: z.string().nullable(),
    protocol: z.string(),
    price_usd: z.number().nullable(),
    price_sats: z.number().nullable(),
    payment_asset: z.string().nullable(),
    payment_network: z.string().nullable(),
    category: z.string().nullable(),
    provider: z.string().nullable(),
    health_status: z.string(),
    uptime: z.number().nullable(),
    latency_ms: z.number().nullable(),
    reliability_score: z.number().nullable(),
    last_checked: z.string().nullable(),
    verified: z.boolean(),
    domain_verified: z.boolean(),
    l402_format: z.string().nullable(),
    lnget_compatible: z.boolean().nullable(),
    input_schema: z.unknown().nullable(),
    output_schema: z.unknown().nullable(),
    agent_spec_url: z.string().nullable(),
    health_summary: z.object({
      recent_checks: z.number(),
      healthy_checks: z.number(),
      last_error: z.string().nullable(),
    }),
    related_services: z.array(relatedServiceSchema),
    payment_fit: z.enum(["lightning_ready", "lightning_via_sibling", "needs_bridge"]),
  }),
  async run(cfg, ctx) {
    const id = cfg.id.trim();
    const data = await fetchIndexJson<RawServiceDetail>(
      asCtx(ctx),
      `/api/v1/services/${encodeURIComponent(id)}`,
      { notFoundLabel: `Service "${id}"` },
    );
    return shapeDetailOutput(data);
  },
});
