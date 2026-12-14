export interface MapNode {
  id: string;
  type: 'fact' | 'document' | 'tag';
  label: string;
}
export interface MapData {
  nodes: MapNode[];
  edges: { from: string; to: string; kind: 'links' | 'tagged' }[];
  documents_total: number;
  documents_without_facts: number;
}

const ROW = 26;
const PAD = 24;
const COL = { tag: 230, fact: 520, document: 880 } as const;

/** Three columns: tags left, facts in the middle, documents right. Facts keep the order the API sent (newest first). */
export function layoutMap(data: MapData): { pos: Map<string, { x: number; y: number }>; width: number; height: number } {
  const pos = new Map<string, { x: number; y: number }>();
  const counts = { tag: 0, fact: 0, document: 0 };
  for (const type of ['fact', 'tag', 'document'] as const) {
    for (const n of data.nodes) {
      if (n.type !== type) continue;
      pos.set(n.id, { x: COL[type], y: PAD + counts[type] * ROW });
      counts[type] += 1;
    }
  }
  const rows = Math.max(counts.tag, counts.fact, counts.document, 1);
  return { pos, width: 1200, height: PAD * 2 + (rows - 1) * ROW };
}
