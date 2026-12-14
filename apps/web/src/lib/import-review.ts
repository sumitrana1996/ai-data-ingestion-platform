/** Review step of importing exports from other AI apps (see apps/api/src/memory/export-parser.ts). */

export interface DraftIssue {
  type: 'invalid' | 'instruction_like' | 'already_saved' | 'conflicts_with_existing' | 'conflicts_with_draft';
  message: string;
  refs?: number[];
}
export interface Draft {
  index: number;
  content: string;
  context: string;
  tags: string[];
  source: string;
  also_in: string[];
  selected: boolean;
  issues: DraftIssue[];
  existing: { id: string; content: string }[];
}
export interface CommitResult {
  index: number;
  status: 'created' | 'duplicate' | 'error';
  id?: string;
  message?: string;
}

export const ISSUE_LABEL: Record<DraftIssue['type'], string> = {
  invalid: 'Does not meet the rules',
  instruction_like: 'Talks to an AI agent',
  already_saved: 'Already saved',
  conflicts_with_existing: 'Clashes with a saved fact',
  conflicts_with_draft: 'Clashes with another import',
};

/** What the server pre-ticked: only drafts with no issue. */
export const initialSelection = (drafts: Draft[]): Set<number> => new Set(drafts.filter((d) => d.selected).map((d) => d.index));

/** Drafts the person ticked, with any edits they made, in the shape the commit endpoint takes. */
export function commitPayload(
  drafts: Draft[],
  selected: Set<number>,
  edits: Record<number, { content?: string; context?: string }>,
): { content: string; context: string; tags: string[] }[] {
  return drafts
    .filter((d) => selected.has(d.index))
    .map((d) => ({
      content: (edits[d.index]?.content ?? d.content).trim(),
      context: (edits[d.index]?.context ?? d.context).trim(),
      tags: d.tags,
    }));
}

/** A sentence for the person after saving. */
export function summarizeResults(results: CommitResult[]): string {
  const count = (s: CommitResult['status']) => results.filter((r) => r.status === s).length;
  const parts = [`Saved ${count('created')} facts`];
  if (count('duplicate')) parts.push(`${count('duplicate')} were already in the bank`);
  if (count('error')) parts.push(`${count('error')} could not be saved`);
  return `${parts.join(', ')}.`;
}

/** Blocking issues need a deliberate tick: the person is warned before saving them. */
export const riskyCount = (drafts: Draft[], selected: Set<number>): number =>
  drafts.filter((d) => selected.has(d.index) && d.issues.length > 0).length;
