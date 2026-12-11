'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, post } from '@/lib/api';
import { ProjectSettings } from './project-settings';
import { KeysTab } from './keys-tab';
import { SearchTab } from './search-tab';
import { SourcesTab } from './sources-tab';
import { UsageTab } from './usage-tab';

export interface Project {
  id: string;
  name: string;
}

type Tab = 'sources' | 'search' | 'keys' | 'usage' | 'settings';

export function Dashboard() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [projectId, setProjectId] = useState('');
  const [tab, setTab] = useState<Tab>('sources');
  const [error, setError] = useState('');
  const [name, setName] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await api<{ data: Project[] }>('/v1/projects');
      setProjects(res.data);
      setProjectId((cur) => cur || res.data[0]?.id || '');
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function createProject() {
    try {
      const p = await post<Project>('/v1/projects', { name });
      setName('');
      setProjectId(p.id);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  if (error) return <p className="bad">{error}</p>;
  if (!projects) return <p className="muted">Loading…</p>;
  if (projects.length === 0) {
    return (
      <div className="card">
        <p>Create your first project. A project holds sources and has its own search index and API keys.</p>
        <div className="row">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Project name" />
          <button className="primary" disabled={!name.trim()} onClick={createProject}>
            Create project
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="row" style={{ marginBottom: 16 }}>
        <label className="muted" htmlFor="project">Project</label>
        <select id="project" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
      </div>
      <nav className="tabs" role="tablist">
        {(['sources', 'search', 'keys', 'usage', 'settings'] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
            {{ sources: 'Sources & documents', search: 'Search', keys: 'API keys', usage: 'Usage & limits', settings: 'Project settings' }[t]}
          </button>
        ))}
      </nav>
      {tab === 'sources' && <SourcesTab key={projectId} projectId={projectId} />}
      {tab === 'search' && <SearchTab key={projectId} projectId={projectId} />}
      {tab === 'keys' && <KeysTab key={projectId} projectId={projectId} />}
      {tab === 'settings' && (
        <ProjectSettings
          key={projectId}
          project={projects.find((p) => p.id === projectId) ?? projects[0]!}
          onRenamed={load}
          onDeleted={() => {
            setProjectId('');
            setTab('sources');
            void load();
          }}
        />
      )}
      {tab === 'usage' && <UsageTab key={projectId} projectId={projectId} />}
    </>
  );
}
