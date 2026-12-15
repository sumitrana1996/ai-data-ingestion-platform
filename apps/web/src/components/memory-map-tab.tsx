'use client';

import { useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { layoutMap, type MapData } from '@/lib/memory-map';
import { EmptyState, Loading } from './fx';

const COLORS = { fact: 'var(--accent)', document: 'var(--ok)', tag: 'var(--muted)' } as const;

export function MemoryMapTab({ projectId }: { projectId: string }) {
  const [data, setData] = useState<MapData | null>(null);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState('');

  useEffect(() => {
    api<MapData>(`/v1/projects/${projectId}/memory/map`).then(setData, (e: Error) => setError(e.message));
  }, [projectId]);

  const layout = useMemo(() => (data ? layoutMap(data) : null), [data]);
  if (error) return <p className="bad" role="alert">{error}</p>;
  if (!data || !layout) return <Loading />;
  const related = new Set<string>();
  if (selected) {
    related.add(selected);
    for (const e of data.edges) {
      if (e.from === selected) related.add(e.to);
      if (e.to === selected) related.add(e.from);
    }
  }
  const dim = (id: string) => (selected && !related.has(id) ? 0.2 : 1);

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Memory map</h3>
      <p className="muted">
        Facts in the middle, their tags on the left and the documents they point to on the right. Click a node to follow its links.
      </p>
      <p>
        <span className="pill ok">{data.nodes.filter((n) => n.type === 'fact').length} facts</span>{' '}
        <span className="pill run">{data.documents_total - data.documents_without_facts} of {data.documents_total} documents are pointed to by a fact</span>{' '}
        {data.documents_without_facts > 0 && <span className="pill warn">{data.documents_without_facts} documents have no fact yet</span>}
      </p>
      {data.nodes.length === 0 ? (
        <EmptyState title="Nothing to draw yet">Facts appear here once agents save them.</EmptyState>
      ) : (
        <div style={{ overflow: 'auto', maxHeight: 640, border: '1px solid var(--line)', borderRadius: 8 }}>
          <svg width={layout.width} height={layout.height} role="img" aria-label="Map of facts, tags and documents">
            {data.edges.map((e, i) => {
              const a = layout.pos.get(e.from);
              const b = layout.pos.get(e.to);
              if (!a || !b) return null;
              const hot = selected && (e.from === selected || e.to === selected);
              return <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={hot ? 'var(--accent)' : 'var(--line)'} strokeWidth={hot ? 2 : 1} opacity={selected && !hot ? 0.3 : 1} />;
            })}
            {data.nodes.map((n) => {
              const p = layout.pos.get(n.id)!;
              const anchor = n.type === 'tag' ? 'end' : 'start';
              const dx = n.type === 'tag' ? -10 : 10;
              return (
                <g key={n.id} opacity={dim(n.id)} style={{ cursor: 'pointer' }} tabIndex={0} role="button" aria-label={`${n.type}: ${n.label}`}
                  onClick={() => setSelected((cur) => (cur === n.id ? '' : n.id))}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') setSelected((cur) => (cur === n.id ? '' : n.id)); }}>
                  <circle cx={p.x} cy={p.y} r={n.type === 'fact' ? 6 : 5} fill={COLORS[n.type]} />
                  <text x={p.x + dx} y={p.y + 4} textAnchor={anchor} fontSize={12} fill="currentColor">
                    {n.type === 'fact' ? truncate(n.label, 60) : truncate(n.label, 36)}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      )}
    </div>
  );
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
