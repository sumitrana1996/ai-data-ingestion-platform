'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { clientConfig, mcpUrl, serverName } from '@/lib/mcp';

interface Source {
  id: string;
  name: string;
  type: string;
}

/** Public base URL of the API as agents reach it (the dashboard's /api/proxy is not for external clients). */
const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'https://YOUR_API_HOST';

export function McpCard({ projectId }: { projectId: string }) {
  const [sources, setSources] = useState<Source[]>([]);
  const [sourceId, setSourceId] = useState('');
  const [copied, setCopied] = useState('');

  useEffect(() => {
    api<{ data: Source[] }>(`/v1/sources?project_id=${projectId}`)
      .then((r) => setSources(r.data))
      .catch(() => setSources([]));
  }, [projectId]);

  const source = sources.find((s) => s.id === sourceId);
  const url = mcpUrl(API_BASE, source?.id);
  const config = clientConfig(url, serverName(source?.name ?? ''));

  async function copy(label: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopied(label);
    setTimeout(() => setCopied(''), 1500);
  }

  return (
    <div className="card">
      <h3>MCP for AI agents</h3>
      <p className="muted">
        Agents can search and read your indexed content over MCP, authenticated with an API key from this project.
        Pick one connector, or all sources.
      </p>
      <div className="row">
        <select value={sourceId} onChange={(e) => setSourceId(e.target.value)} aria-label="Connector">
          <option value="">All sources in this project</option>
          {sources.map((s) => (
            <option key={s.id} value={s.id}>{s.name} ({s.type})</option>
          ))}
        </select>
      </div>
      <p>
        <code>{url}</code>{' '}
        <button className="link" onClick={() => void copy('url', url)}>{copied === 'url' ? 'Copied' : 'Copy URL'}</button>
      </p>
      <pre>{config}</pre>
      <button onClick={() => void copy('config', config)}>{copied === 'config' ? 'Copied' : 'Copy config'}</button>
    </div>
  );
}
