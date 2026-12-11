export interface SearchResult {
  chunk_id: string;
  content: string;
  score: number;
  heading_path: string[];
  source: { title: string | null; page: number | null; external_id: string; source_id?: string; source_type?: string };
}

export interface SearchOptions {
  query: string;
  topK: number;
  sourceIds: string[];
}

export function buildSearchRequest(projectId: string, o: SearchOptions) {
  return {
    query: o.query.trim(),
    project_id: projectId,
    top_k: Math.min(20, Math.max(1, Math.round(o.topK) || 5)),
    ...(o.sourceIds.length > 0 ? { filters: { source_ids: o.sourceIds } } : {}),
  };
}

/** A curl command for the same search, with a placeholder key so it is safe to copy anywhere. */
export function curlSnippet(apiBase: string, body: unknown): string {
  const json = JSON.stringify(body).replace(/'/g, "'\\''");
  return `curl -X POST ${apiBase}/v1/search \\\n  -H 'Authorization: Bearer YOUR_API_KEY' \\\n  -H 'Content-Type: application/json' \\\n  -d '${json}'`;
}

/** "Handbook · Pricing › Plans · page 3 · Docs bucket (s3)" */
export function citationLabel(r: SearchResult, sourceNames: Record<string, string>): string {
  const parts = [r.source.title ?? r.source.external_id];
  if (r.heading_path.length > 0) parts.push(r.heading_path.join(' › '));
  if (r.source.page !== null) parts.push(`page ${r.source.page}`);
  const name = r.source.source_id ? sourceNames[r.source.source_id] : undefined;
  if (name) parts.push(r.source.source_type ? `${name} (${r.source.source_type})` : name);
  return parts.join(' · ');
}

export function formatScore(score: number): string {
  return Number.isFinite(score) ? score.toFixed(3) : '–';
}

/** Splits text into plain and matching segments so the page can highlight query words without raw HTML. */
export function highlightParts(text: string, query: string): { text: string; match: boolean }[] {
  const words = [...new Set(query.toLowerCase().split(/\s+/).map((w) => w.replace(/[^\p{L}\p{N}]/gu, '')).filter((w) => w.length >= 3))];
  if (words.length === 0) return [{ text, match: false }];
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'giu');
  return text.split(re).filter((s) => s !== '').map((s) => ({ text: s, match: words.includes(s.toLowerCase()) }));
}

export function resultsAsJson(results: SearchResult[]): string {
  return JSON.stringify(results, null, 2);
}
