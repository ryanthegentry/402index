const EXCLUDED_TIERS = new Set(['quarantined', 'template', 'rejected', 'disabled']);

function isTruthyFlag(val: unknown): boolean {
  return val === true || val === 1;
}

function normalizeSupplyTier(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

export function isExcludedCatalogRow(row: Record<string, unknown>): boolean {
  const tier = normalizeSupplyTier(row.supply_tier);
  if (tier && EXCLUDED_TIERS.has(tier)) return true;
  if (isTruthyFlag(row.is_template) || isTruthyFlag(row.is_demo)) return true;
  if (isTruthyFlag(row.provider_deleted)) return true;
  if (
    typeof row.status === 'string' &&
    row.status.trim().length > 0 &&
    row.status.trim().toLowerCase() !== 'active'
  ) {
    return true;
  }
  return false;
}

export function isHealthyEligibleCatalogRow(row: Record<string, unknown>): boolean {
  return !isExcludedCatalogRow(row) && row.health_status === 'healthy';
}

export function normalizeDiscoverWord(word: string): string {
  if (word.length <= 3 || word === 'news') return word;
  if (word.endsWith('ies')) {
    return word.length > 4 ? `${word.slice(0, -3)}y` : word;
  }
  if (/(?:sses|xes|ches|shes)$/.test(word) && word.length > 4) {
    return word.slice(0, -2);
  }
  if (word.endsWith('s') && !/(?:ss|us|is)$/.test(word)) {
    return word.slice(0, -1);
  }
  return word;
}

export function tokenizeDiscoverWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map(normalizeDiscoverWord);
}

export function tokenizeDiscoverQuery(q: string): string[] {
  return [...new Set(tokenizeDiscoverWords(q))];
}

export interface DiscoverMatchItem {
  slug: string;
  capabilities: readonly string[];
  fields: readonly (string | null | undefined)[];
}

function matchesWordSet(words: ReadonlySet<string>, tok: string): boolean {
  if (words.has(tok)) return true;
  if (tok.length < 3) return false;
  for (const w of words) {
    if (w.startsWith(tok)) return true;
  }
  return false;
}

export function scoreLocalDiscoverMatch(
  qLower: string,
  qSlug: string,
  qSeq: readonly string[],
  qTokens: readonly string[],
  item: DiscoverMatchItem
): number {
  if (qSeq.length === 0) return 1;

  const slugLower = item.slug.toLowerCase();
  const exactMatch =
    slugLower === qLower ||
    (qSlug.length > 0 && slugLower === qSlug) ||
    item.capabilities.some((c) => {
      const cl = c.toLowerCase();
      return cl === qLower || (qSlug.length > 0 && cl === qSlug);
    });

  const allWords = new Set<string>();
  let phraseMatch = false;
  const rawFields: (string | null | undefined)[] = [item.slug, ...item.capabilities, ...item.fields];
  for (const raw of rawFields) {
    if (typeof raw !== 'string' || raw.length === 0) continue;
    const words = tokenizeDiscoverWords(raw);
    for (const w of words) {
      allWords.add(w);
    }
    if (!phraseMatch && qSeq.length >= 2 && words.length >= qSeq.length) {
      const maxStart = words.length - qSeq.length;
      for (let i = 0; i <= maxStart; i++) {
        let match = true;
        for (let j = 0; j < qSeq.length; j++) {
          if (words[i + j] !== qSeq[j]) {
            match = false;
            break;
          }
        }
        if (match) {
          phraseMatch = true;
          break;
        }
      }
    }
  }

  const idCapWords = new Set<string>(tokenizeDiscoverWords(item.slug));
  for (const cap of item.capabilities) {
    for (const w of tokenizeDiscoverWords(cap)) {
      idCapWords.add(w);
    }
  }

  let matchedTokens = 0;
  let idCapHits = 0;
  for (const tok of qTokens) {
    if (matchesWordSet(allWords, tok)) {
      matchedTokens += 1;
      if (matchesWordSet(idCapWords, tok)) {
        idCapHits += 1;
      }
    }
  }

  const threshold = qTokens.length <= 2 ? qTokens.length : Math.ceil(qTokens.length / 2);
  if (!exactMatch && !phraseMatch && matchedTokens < threshold) return 0;
  return (exactMatch ? 100 : 0) + (phraseMatch ? 50 : 0) + matchedTokens * 10 + idCapHits * 5;
}

export interface MergeDiscoverServicesOptions<T> {
  upstream: readonly T[];
  local: readonly { item: T; score: number }[];
  limit: number;
  hasQuery: boolean;
  scoreUpstream: (item: T) => number;
  blendRest: (upstreamRest: readonly T[], localRest: readonly T[], remaining: number) => T[];
}

export function mergeDiscoverServices<T>({
  upstream,
  local,
  limit,
  hasQuery,
  scoreUpstream,
  blendRest
}: MergeDiscoverServicesOptions<T>): T[] {
  if (limit <= 0) return [];
  if (!hasQuery) {
    return blendRest(
      upstream,
      local.map((l) => l.item),
      limit
    );
  }

  const upstreamStrong: T[] = [];
  const upstreamRest: T[] = [];
  for (const item of upstream) {
    if (scoreUpstream(item) >= 50) {
      upstreamStrong.push(item);
    } else {
      upstreamRest.push(item);
    }
  }

  const localStrong: T[] = [];
  const localRest: T[] = [];
  for (const entry of local) {
    if (entry.score >= 50) {
      localStrong.push(entry.item);
    } else {
      localRest.push(entry.item);
    }
  }

  const strong = [...upstreamStrong, ...localStrong];
  if (strong.length >= limit) {
    return strong.slice(0, limit);
  }
  const rest = blendRest(upstreamRest, localRest, limit - strong.length);
  return [...strong, ...rest];
}
