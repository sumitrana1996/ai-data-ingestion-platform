import { describe, expect, it } from 'vitest';
import { layoutMap } from './memory-map';

describe('layoutMap', () => {
  it('puts tags left, facts in the middle and documents right, one row each', () => {
    const { pos, height } = layoutMap({
      nodes: [
        { id: 'm:1', type: 'fact', label: 'a' },
        { id: 'm:2', type: 'fact', label: 'b' },
        { id: 't:x', type: 'tag', label: 'x' },
        { id: 'd:1', type: 'document', label: 'doc' },
      ],
      edges: [],
      documents_total: 1,
      documents_without_facts: 0,
    });
    expect(pos.get('t:x')!.x).toBeLessThan(pos.get('m:1')!.x);
    expect(pos.get('m:1')!.x).toBeLessThan(pos.get('d:1')!.x);
    expect(pos.get('m:2')!.y).toBeGreaterThan(pos.get('m:1')!.y);
    expect(height).toBeGreaterThan(pos.get('m:2')!.y);
  });
  it('handles an empty map', () => {
    expect(layoutMap({ nodes: [], edges: [], documents_total: 0, documents_without_facts: 0 }).height).toBeGreaterThan(0);
  });
});
