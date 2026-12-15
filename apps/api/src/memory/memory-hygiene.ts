/**
 * Memory hygiene: finds facts in a project's bank that repeat or contradict each other, and facts that have gone
 * stale. Detection is deliberately cheap and explainable (word overlap, differing numbers, negation, plus vector
 * distance when embeddings exist). It only suggests; a person decides what to merge, replace or delete.
 */

export type PairKind = 'duplicate' | 'conflict';

export interface HygieneFact {
  id: string;
  content: string;
  tags: string[];
  createdAt: Date;
}

const STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'to', 'of', 'in', 'on', 'at', 'for', 'and', 'or', 'it', 'its',
  'this', 'that', 'with', 'as', 'by', 'from', 'we', 'our', 'i', 'my', 'they', 'their', 'has', 'have', 'had', 'do', 'does',
]);
const NEGATIONS = new Set(['not', 'no', 'never', 'without', 'cannot', "can't", "don't", "doesn't", "isn't", "won't", 'stopped', 'disabled', 'deprecated']);

/** Pairs closer than this (cosine distance) are treated as about the same subject. */
export const RELATED_DISTANCE = 0.35;
const RELATED_OVERLAP = 0.4;
const DUPLICATE_OVERLAP = 0.8;
export const DEFAULT_STALE_DAYS = 180;

export function tokens(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9][a-z0-9'._:/-]*/g) ?? [];
  return new Set(words.map((w) => w.replace(/[.'_:/-]+$/g, '')).filter((w) => w && !STOPWORDS.has(w)));
}

export function overlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared += 1;
  return shared / (a.size + b.size - shared);
}

const numbersIn = (text: string): string[] => text.match(/\d+(?:[.,]\d+)*/g) ?? [];
const hasNegation = (t: Set<string>): boolean => [...t].some((w) => NEGATIONS.has(w));

function sameNumbers(a: string, b: string): boolean {
  const x = numbersIn(a).sort().join(',');
  const y = numbersIn(b).sort().join(',');
  return x === y;
}

export interface PairVerdict {
  kind: PairKind;
  reason: string;
}

/**
 * Decides whether two active facts repeat or contradict each other. `distance` is the cosine distance between
 * their embeddings when both have one.
 */
export function classifyPair(a: string, b: string, distance?: number | null): PairVerdict | null {
  const ta = tokens(a);
  const tb = tokens(b);
  const sim = overlap(ta, tb);
  const related = sim >= RELATED_OVERLAP || (distance != null && distance < RELATED_DISTANCE);
  if (!related) return null;
  const numbersDiffer = !sameNumbers(a, b);
  const negationDiffers = hasNegation(ta) !== hasNegation(tb);
  if (numbersDiffer) return { kind: 'conflict', reason: 'Same subject, different numbers or versions.' };
  if (negationDiffers) return { kind: 'conflict', reason: 'One says it is so, the other says it is not.' };
  if (sim >= DUPLICATE_OVERLAP || (distance != null && distance < 0.1 && sim >= 0.6)) {
    return { kind: 'duplicate', reason: 'Says the same thing in nearly the same words.' };
  }
  // Related but worded differently: could be a rewording or a changed value. Let the person decide.
  return { kind: 'conflict', reason: 'Same subject but the details differ. One may be out of date.' };
}

export interface HygienePair {
  key: string;
  kind: PairKind;
  reason: string;
  a: HygieneFact;
  b: HygieneFact;
}

/** Stable key for an unordered pair, used to remember "keep both" decisions. */
export function pairKey(idA: string, idB: string): string {
  return idA < idB ? `${idA}:${idB}` : `${idB}:${idA}`;
}

/** Finds pairs among active facts. `distances` holds vector distances keyed by pairKey. */
export function findPairs(facts: HygieneFact[], distances: Map<string, number>, dismissed: Set<string>, limit = 50): HygienePair[] {
  const pairs: HygienePair[] = [];
  for (let i = 0; i < facts.length; i += 1) {
    for (let j = i + 1; j < facts.length; j += 1) {
      const a = facts[i]!;
      const b = facts[j]!;
      const key = pairKey(a.id, b.id);
      if (dismissed.has(key)) continue;
      const v = classifyPair(a.content, b.content, distances.get(key) ?? null);
      if (v) pairs.push({ key, kind: v.kind, reason: v.reason, a, b });
    }
  }
  // Conflicts first: they are the ones that can mislead an agent.
  pairs.sort((x, y) => (x.kind === y.kind ? 0 : x.kind === 'conflict' ? -1 : 1));
  return pairs.slice(0, limit);
}

/** Facts not touched for `days` days. Status notes are included: an old status is the classic stale fact. */
export function findStale(facts: HygieneFact[], now: Date, days = DEFAULT_STALE_DAYS): HygieneFact[] {
  const cutoff = now.getTime() - days * 24 * 60 * 60 * 1000;
  return facts.filter((f) => f.createdAt.getTime() < cutoff).sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime());
}
