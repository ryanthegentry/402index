import { defineStep, z } from "strut";
import { asCtx, fetchIndexJson, optionalNumberInput } from "./_client.ts";

interface RawCategoryCounts {
  L402?: number;
  x402?: number;
  MPP?: number;
  total?: number;
  subcategories?: Record<string, RawCategoryCounts>;
}

interface RawCategoriesResponse {
  categories?: Record<string, RawCategoryCounts>;
  computing?: boolean;
}

const subcategorySchema = z.object({
  name: z.string(),
  total: z.number(),
  L402: z.number(),
  x402: z.number(),
  MPP: z.number(),
});

const categorySchema = z.object({
  name: z.string(),
  total: z.number(),
  L402: z.number(),
  x402: z.number(),
  MPP: z.number(),
  subcategories: z.array(subcategorySchema).optional(),
});

const countOf = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function shapeCategoriesOutput(
  raw: RawCategoriesResponse,
  opts: { includeSubcategories: boolean; limit: number },
) {
  const tree = raw.categories && typeof raw.categories === "object" && !Array.isArray(raw.categories)
    ? raw.categories
    : {};

  const entries = Object.entries(tree)
    .map(([name, val]) => {
      const base = {
        name,
        total: countOf(val?.total),
        L402: countOf(val?.L402),
        x402: countOf(val?.x402),
        MPP: countOf(val?.MPP),
      };
      if (!opts.includeSubcategories) return base;
      const subs = val?.subcategories && typeof val.subcategories === "object"
        ? Object.entries(val.subcategories)
            .map(([subName, subVal]) => ({
              name: subName,
              total: countOf(subVal?.total),
              L402: countOf(subVal?.L402),
              x402: countOf(subVal?.x402),
              MPP: countOf(subVal?.MPP),
            }))
            .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
        : [];
      return { ...base, subcategories: subs };
    })
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));

  return {
    total_categories: entries.length,
    computing: raw.computing === true,
    categories: entries.slice(0, opts.limit),
  };
}

export default defineStep({
  type: "index402/market/categories",
  effect: "read",
  description:
    "List service categories on 402index.io sorted by endpoint count, with L402, x402, and MPP counts per category.",
  input: z.object({
    include_subcategories: z
      .boolean()
      .default(false)
      .describe("Include subcategory counts under each top-level category (default false)"),
    limit: z
      .preprocess(optionalNumberInput, z.number().int().min(1).max(100).default(50))
      .describe("Max top-level categories to return (1-100, default 50)"),
  }),
  output: z.object({
    total_categories: z.number(),
    computing: z.boolean(),
    categories: z.array(categorySchema),
  }),
  async run(cfg, ctx) {
    const data = await fetchIndexJson<RawCategoriesResponse>(asCtx(ctx), "/api/v1/categories");
    return shapeCategoriesOutput(data, {
      includeSubcategories: cfg.include_subcategories,
      limit: cfg.limit,
    });
  },
});
