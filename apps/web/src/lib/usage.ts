export type QuotaKind = 'projects' | 'sources' | 'documents' | 'searches_per_month';

export interface QuotaLine {
  /** null means unlimited. */
  limit: number | null;
  used: number;
}

export type Quotas = Record<QuotaKind, QuotaLine>;

export const QUOTA_LABELS: Record<QuotaKind, string> = {
  projects: 'Projects',
  sources: 'Sources',
  documents: 'Indexed documents',
  searches_per_month: 'Searches this month',
};

export const QUOTA_ORDER: QuotaKind[] = ['projects', 'sources', 'documents', 'searches_per_month'];

export type Level = 'ok' | 'warning' | 'full' | 'unlimited';

/** How close a line is to its limit, as a whole percentage capped at 100. Unlimited lines have none. */
export function percentUsed(line: QuotaLine): number | null {
  if (line.limit === null) return null;
  if (line.limit === 0) return 100;
  return Math.min(100, Math.round((line.used / line.limit) * 100));
}

/** warning from 80% so people notice before a request is refused; full once the limit is reached. */
export function levelOf(line: QuotaLine): Level {
  if (line.limit === null) return 'unlimited';
  if (line.used >= line.limit) return 'full';
  return line.used >= line.limit * 0.8 ? 'warning' : 'ok';
}

export function describeLine(line: QuotaLine): string {
  const used = line.used.toLocaleString('en-US');
  return line.limit === null ? `${used} used, no limit` : `${used} of ${line.limit.toLocaleString('en-US')}`;
}

/** Lines at or near their limit, worded for a banner. */
export function warnings(quotas: Quotas): string[] {
  return QUOTA_ORDER.flatMap((kind) => {
    const level = levelOf(quotas[kind]);
    if (level === 'full') return [`${QUOTA_LABELS[kind]}: limit reached (${describeLine(quotas[kind])})`];
    if (level === 'warning') return [`${QUOTA_LABELS[kind]}: ${percentUsed(quotas[kind])}% used (${describeLine(quotas[kind])})`];
    return [];
  });
}

export const USAGE_LABELS: Record<string, string> = {
  documents_indexed: 'Documents indexed',
  chunks_indexed: 'Chunks indexed',
  searches: 'Searches',
};

/** Usage metrics in a stable order, with the known ones first and zero for any that are missing. */
export function usageRows(metrics: Record<string, number>): { key: string; label: string; value: number }[] {
  const known = Object.keys(USAGE_LABELS).map((key) => ({ key, label: USAGE_LABELS[key]!, value: metrics[key] ?? 0 }));
  const extra = Object.keys(metrics)
    .filter((key) => !(key in USAGE_LABELS))
    .sort()
    .map((key) => ({ key, label: key.replace(/_/g, ' '), value: metrics[key]! }));
  return [...known, ...extra];
}
