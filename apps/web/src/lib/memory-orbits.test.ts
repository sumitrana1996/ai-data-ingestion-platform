import { describe, expect, it } from 'vitest';
import { layoutOrbits, litSet, searchNodes } from './memory-orbits';
import type { MapData } from './memory-map';

const data: MapData = {
  nodes: [
    { id: 'm:1', type: 'fact', label: 'Chunk size is 800' },
    { id: 'm:2', type: 'fact', label: 'Nightly sync' },
    { id: 't:a', type: 'tag', label: 'config' },
    { id: 'd:1', type: 'document', label: 'RFC' },
  ],
  edges: [
    { from: 'm:1', to: 't:a', kind: 'tagged' },
    { from: 'm:2', to: 't:a', kind: 'tagged' },
    { from: 'm:1', to: 'd:1', kind: 'links' },
  ],
  documents_total: 1,
  documents_without_facts: 0,
};

describe('layoutOrbits', () => {
  it('puts each type on its own circle, outward in order', () => {
    const l = layoutOrbits(data);
    expect(l.radii.tag).toBeLessThan(l.radii.fact);
    expect(l.radii.fact).toBeLessThan(l.radii.document);
    for (const n of l.nodes) expect(Math.hypot(n.x, n.y)).toBeCloseTo(l.radii[n.type], 5);
  });
  it('counts links and grows busy orbits', () => {
    const l = layoutOrbits(data);
    expect(l.nodes.find((n) => n.id === 't:a')!.degree).toBe(2);
    const many: MapData = { ...data, nodes: Array.from({ length: 200 }, (_, i) => ({ id: `m:${i}`, type: 'fact' as const, label: String(i) })), edges: [] };
    expect(layoutOrbits(many).radii.fact).toBeGreaterThan(1000);
  });
  it('handles an empty map', () => {
    expect(layoutOrbits({ nodes: [], edges: [], documents_total: 0, documents_without_facts: 0 }).nodes).toEqual([]);
  });
});

describe('searchNodes / litSet', () => {
  it('matches labels case-insensitively and ignores blank queries', () => {
    expect([...searchNodes(data.nodes, 'SYNC')]).toEqual(['m:2']);
    expect(searchNodes(data.nodes, '  ').size).toBe(0);
  });
  it('lights a node and its neighbours', () => {
    const l = layoutOrbits(data);
    expect([...litSet('t:a', l.neighbours)!].sort()).toEqual(['m:1', 'm:2', 't:a']);
    expect(litSet(null, l.neighbours)).toBeNull();
  });
});
