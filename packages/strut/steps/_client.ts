/**
 * Shared client and payment-fit helpers for index402/market steps.
 *
 * Every network request routes through Strut's `ctx.services.http` capability
 * and is pinned strictly to https://402index.io/api/v1/*.
 */

export const BASE_URL = "https://402index.io";
export const USER_AGENT = "402index-strut/0.1.0";
export const REQUEST_TIMEOUT_MS = 15_000;
export const RETRY_DELAY_MS = 500;
export const MAX_ATTEMPTS = 2;

export type Protocol = "L402" | "x402" | "MPP";
export type PaymentFit = "lightning_ready" | "lightning_via_sibling" | "needs_bridge";
export type PaymentReadiness = "direct_lightning" | "requires_cross_rail_bridge";

export interface HttpResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  body: unknown;
}

export type HttpCapability = (
  url: string,
  opts?: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    query?: Record<string, string | number | boolean>;
    timeout?: number;
  },
) => Promise<HttpResponse>;

export interface StrutStepCtx {
  services?: {
    http?: HttpCapability;
  };
}

export const asCtx = (ctx: unknown): StrutStepCtx => (ctx && typeof ctx === "object" ? (ctx as StrutStepCtx) : {});

export type QueryParams = Record<string, string | number | boolean | undefined>;

/**
 * Build a pinned https://402index.io/api/v1/* URL.
 * Refuses absolute URLs, protocol-relative paths, traversal segments, and any path outside /api/v1/.
 */
export function buildApiUrl(path: string, query?: QueryParams): string {
  const trimmed = typeof path === "string" ? path.trim() : "";
  if (
    !trimmed.startsWith("/api/v1/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("://") ||
    trimmed.includes("\\") ||
    trimmed.includes("..")
  ) {
    throw new Error(`Refused path "${path}": only /api/v1/* paths on ${BASE_URL} are allowed`);
  }

  const url = new URL(trimmed, BASE_URL);
  if (url.origin !== BASE_URL || !url.pathname.startsWith("/api/v1/")) {
    throw new Error(`Refused URL "${url.toString()}": pinned strictly to ${BASE_URL}/api/v1/`);
  }

  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }
  }

  return url.toString();
}

function extractErrorDetail(body: unknown, status: number): string {
  if (body && typeof body === "object") {
    const rec = body as Record<string, unknown>;
    const text = typeof rec["message"] === "string" ? rec["message"] : typeof rec["error"] === "string" ? rec["error"] : undefined;
    if (text && text.trim()) {
      return text.replace(/\s+/g, " ").trim().slice(0, 240);
    }
  }
  return `HTTP ${status}`;
}

export interface FetchIndexOptions {
  query?: QueryParams;
  retryDelayMs?: number;
  notFoundLabel?: string;
}

/**
 * GET JSON from https://402index.io/api/v1/* via ctx.services.http.
 * Retries once on 5xx with 500ms backoff. Never retries 4xx.
 */
export async function fetchIndexJson<T>(
  ctx: StrutStepCtx,
  path: string,
  opts: FetchIndexOptions = {},
): Promise<T> {
  const http = ctx.services?.http;
  if (typeof http !== "function") {
    throw new Error("index402/market requires strut's http capability (ctx.services.http)");
  }

  const url = buildApiUrl(path, opts.query);
  const retryDelayMs = opts.retryDelayMs ?? RETRY_DELAY_MS;
  let lastRes: HttpResponse | undefined;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    let res: HttpResponse;
    try {
      res = await http(url, {
        method: "GET",
        headers: {
          "user-agent": USER_AGENT,
          accept: "application/json",
        },
        timeout: REQUEST_TIMEOUT_MS,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`402index.io request failed: ${msg}`);
    }

    lastRes = res;
    if (res.ok) {
      if (res.body === null || typeof res.body !== "object") {
        throw new Error(`402index.io returned a non-JSON response for ${path}`);
      }
      return res.body as T;
    }

    if (res.status === 404 && opts.notFoundLabel) {
      throw new Error(`${opts.notFoundLabel} not found on 402index.io (HTTP 404)`);
    }

    if (res.status < 500) {
      throw new Error(`402index.io returned HTTP ${res.status}: ${extractErrorDetail(res.body, res.status)}`);
    }

    if (attempt < MAX_ATTEMPTS - 1 && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }

  const status = lastRes?.status ?? 503;
  throw new Error(
    `402index.io unavailable after ${MAX_ATTEMPTS} attempts (HTTP ${status}): ${extractErrorDetail(lastRes?.body, status)}`,
  );
}

/** Normalize `related_protocols` from array or JSON-encoded string. */
export function normalizeRelatedProtocols(raw: unknown): string[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const cleaned = entry.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export interface RelatedPaymentInfo {
  related_protocols?: unknown;
  related_services?: ReadonlyArray<{ protocol?: string | null }> | null;
}

/**
 * Classify how a Strut box with a Lightning wallet can pay an endpoint:
 * - `lightning_ready`: primary protocol is L402
 * - `lightning_via_sibling`: non-L402 primary, with an L402 sibling on the same URL
 * - `needs_bridge`: x402 or MPP only (requires cross-rail clearing)
 */
export function classifyPaymentFit(
  protocol: string | null | undefined,
  related?: RelatedPaymentInfo,
): PaymentFit {
  const primary = String(protocol ?? "").trim().toUpperCase();
  if (primary === "L402") return "lightning_ready";

  const siblings = normalizeRelatedProtocols(related?.related_protocols);
  if (siblings.some((p) => p.toUpperCase() === "L402")) {
    return "lightning_via_sibling";
  }

  if (Array.isArray(related?.related_services)) {
    if (related.related_services.some((s) => String(s?.protocol ?? "").trim().toUpperCase() === "L402")) {
      return "lightning_via_sibling";
    }
  }

  return "needs_bridge";
}

/** Coarse readiness label for a Lightning-native Strut box. */
export function classifyPaymentReadiness(
  protocol: string | null | undefined,
  related?: RelatedPaymentInfo,
): PaymentReadiness {
  return classifyPaymentFit(protocol, related) === "needs_bridge"
    ? "requires_cross_rail_bridge"
    : "direct_lightning";
}

/** Derive payment-verified boolean consistent with 402index.io's `verified=true` filter. */
export function isVerifiedRecord(raw: Record<string, unknown>): boolean {
  if (raw["verified"] === 1 || raw["verified"] === true) return true;
  const proto = String(raw["protocol"] ?? "").trim().toUpperCase();
  if (proto === "X402") {
    return raw["x402_payment_valid"] === 1 || raw["x402_payment_valid"] === true;
  }
  if (proto === "L402" || proto === "MPP") {
    return raw["health_status"] === "healthy";
  }
  return false;
}

export function truncateText(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

export function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function asBoolFlag(value: unknown): boolean | null {
  if (value === 1 || value === true) return true;
  if (value === 0 || value === false) return false;
  return null;
}

export function parseJsonMaybe(value: unknown): unknown | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return value;
}

/** Convert blank strings or nulls from workflow UI forms into undefined for optional fields. */
export function emptyToUndefined(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  return value;
}

/** Convert blank strings/nulls to undefined and numeric strings to numbers for optional numeric fields. */
export function optionalNumberInput(value: unknown): unknown {
  const cleaned = emptyToUndefined(value);
  if (cleaned === undefined) return undefined;
  if (typeof cleaned === "string") {
    const n = Number(cleaned);
    return Number.isNaN(n) ? cleaned : n;
  }
  return cleaned;
}
