'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import type { MapData } from '@/lib/memory-map';
import { MemoryOrbits } from './memory-orbits';
import { EmptyState, PageLoader } from './fx';

export function MemoryMapTab({ projectId }: { projectId: string }) {
  const [data, setData] = useState<MapData | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api<MapData>(`/v1/projects/${projectId}/memory/map`).then(setData, (e: Error) => setError(e.message));
  }, [projectId]);

  if (error) return <p className="bad" role="alert">{error}</p>;
  if (!data) return <PageLoader />;
  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Memory map</h3>
      <p className="muted">
        Each kind of memory orbits the agent on its own ring: tags, facts and the documents they point to. Hover to light up neighbours, click a memory for its details, and search to find one.
      </p>
      <p>
        <span className="pill ok">{data.nodes.filter((n) => n.type === 'fact').length} facts</span>{' '}
        <span className="pill run">{data.documents_total - data.documents_without_facts} of {data.documents_total} documents are pointed to by a fact</span>{' '}
        {data.documents_without_facts > 0 && <span className="pill warn">{data.documents_without_facts} documents have no fact yet</span>}
      </p>
      {data.nodes.length === 0 ? (
        <EmptyState title="Nothing to draw yet">Facts appear here once agents save them.</EmptyState>
      ) : (
        <MemoryOrbits data={data} />
      )}
    </div>
  );
}
