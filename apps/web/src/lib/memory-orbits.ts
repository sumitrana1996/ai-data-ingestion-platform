import type { MapData, MapNode } from './memory-map';

export const ORBIT_TYPES = [
  { key: 'tag', one: 'Tag', name: 'Tags', color: '#a78bfa' },
  { key: 'fact', one: 'Fact', name: 'Facts', color: '#2dd4bf' },
  { key: 'document', one: 'Document', name: 'Documents', color: '#60a5fa' },
] as const;
export type OrbitType = (typeof ORBIT_TYPES)[number]['key'];
export const EDGE_LABEL = { tagged: 'tagged', links: 'points to' } as const;

const MIN_RADIUS = [150, 270, 390];
const SPACING = 46; // arc length reserved per node on its orbit
const GAP = 110; // minimum gap between two orbits

export interface OrbitNode extends MapNode {
  x: number;
  y: number;
  size: number;
  degree: number;
  color: string;
}

export interface OrbitLayout {
  nodes: OrbitNode[];
  radii: Record<OrbitType, number>;
  neighbours: Map<string, Set<string>>;
  outer: number;
}

/** Each node type gets its own circular orbit; busier nodes sit first on their orbit and are drawn larger. */
export function layoutOrbits(data: MapData): OrbitLayout {
  const neighbours = new Map<string, Set<string>>();
  for (const n of data.nodes) neighbours.set(n.id, new Set());
  for (const e of data.edges) {
    neighbours.get(e.from)?.add(e.to);
    neighbours.get(e.to)?.add(e.from);
  }
  const nodes: OrbitNode[] = [];
  const radii = {} as Record<OrbitType, number>;
  let prev = 0;
  ORBIT_TYPES.forEach((t, ri) => {
    const list = data.nodes
      .filter((n) => n.type === t.key)
      .map((n) => ({ n, degree: neighbours.get(n.id)?.size ?? 0 }))
      .sort((a, b) => b.degree - a.degree);
    const r = Math.max((MIN_RADIUS[ri] ?? 150), (list.length * SPACING) / (2 * Math.PI), prev + GAP);
    radii[t.key] = r;
    prev = r;
    const offset = ri * 0.5;
    list.forEach(({ n, degree }, k) => {
      const a = offset + (k * 2 * Math.PI) / list.length;
      nodes.push({ ...n, degree, color: t.color, size: Math.min(34, 16 + degree * 3), x: r * Math.cos(a), y: r * Math.sin(a) });
    });
  });
  return { nodes, radii, neighbours, outer: prev };
}

/** Ids whose label contains the query (case-insensitive). Empty query matches nothing. */
export function searchNodes(nodes: { id: string; label: string }[], query: string): Set<string> {
  const q = query.trim().toLowerCase();
  const out = new Set<string>();
  if (!q) return out;
  for (const n of nodes) if (n.label.toLowerCase().includes(q)) out.add(n.id);
  return out;
}

/** The node and its direct neighbours, or null when nothing is focused. */
export function litSet(focus: string | null, neighbours: Map<string, Set<string>>): Set<string> | null {
  if (!focus) return null;
  return new Set([focus, ...(neighbours.get(focus) ?? [])]);
}
