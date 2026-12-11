'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, post } from '@/lib/api';
import { type Me, type Tab, can, visibleTabs } from '@/lib/permissions';
import { ActivityTab } from './activity-tab';
import { ProjectSettings } from './project-settings';
import { TeamTab } from './team-tab';
import { KeysTab } from './keys-tab';
import { SearchTab } from './search-tab';
import { SourcesTab } from './sources-tab';
import { UsageTab } from './usage-tab';

export interface Project {
  id: string;
  name: string;
}

export function Dashboard() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [projectId, setProjectId] = useState('');
  const [tab, setTab] = useState<Tab>('sources');
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [me, setMe] = useState<Me | null>(null);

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
    api<Me>('/v1/me').then(setMe, (e: Error) => setError(e.message));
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
  if (projects.length === 0 && me && !can(me, 'projects:write')) {
    return <div className="card"><p>There are no projects yet. Ask an admin of {me.organization.name} to create one.</p></div>;
  }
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
        {can(me, 'projects:write') && (
          <>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New project name" aria-label="New project name" />
            <button disabled={!name.trim()} onClick={createProject}>Add project</button>
          </>
        )}
        {me && <span className="muted">You are {me.role === 'admin' ? 'an' : 'a'} {me.role}</span>}
      </div>
      <nav className="tabs" role="tablist">
        {visibleTabs(me).map(({ tab: t, label }) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>{label}</button>
        ))}
      </nav>
      {tab === 'sources' && <SourcesTab key={projectId} projectId={projectId} me={me} />}
      {tab === 'search' && <SearchTab key={projectId} projectId={projectId} />}
      {tab === 'keys' && <KeysTab key={projectId} projectId={projectId} />}
      {tab === 'team' && can(me, 'members:read') && <TeamTab />}
      {tab === 'activity' && can(me, 'audit:read') && <ActivityTab />}
      {tab === 'settings' && can(me, 'projects:write') && (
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
