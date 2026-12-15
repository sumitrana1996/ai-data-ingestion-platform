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
