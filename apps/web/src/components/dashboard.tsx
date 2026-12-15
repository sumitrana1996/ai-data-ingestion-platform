'use client';

import { OrganizationSwitcher, UserButton } from '@clerk/nextjs';
import { useCallback, useEffect, useState } from 'react';
import { api, post } from '@/lib/api';
import { type Me, type Tab, can, sidebarGroups } from '@/lib/permissions';
import { ActivityTab } from './activity-tab';
import { NavIcon } from './icons';
import { OverviewTab } from './overview-tab';
import { ProjectSettings } from './project-settings';
import { TeamTab } from './team-tab';
import { KeysTab } from './keys-tab';
import { SearchTab } from './search-tab';
import { ConnectionsTab } from './connections-tab';
import { SourcesTab } from './sources-tab';
import { UsageTab } from './usage-tab';
import { AgentsTab } from './agents-tab';
import { BrainTab } from './brain-tab';
import { ConnectTab } from './connect-tab';
import { ImportTab } from './import-tab';
import { MemoryMapTab } from './memory-map-tab';
import { MemoryTab } from './memory-tab';
import { Loading, PageFade } from './fx';
import GradientText from './react-bits/GradientText';

export interface Project {
  id: string;
  name: string;
}

const TAB_IDS: Tab[] = ['overview', 'sources', 'connections', 'search', 'memory', 'memorymap', 'import', 'agents', 'brain', 'connect', 'keys', 'usage', 'team', 'activity', 'settings'];

export function Dashboard() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [projectId, setProjectId] = useState('');
  const [tab, setTabState] = useState<Tab>('overview');
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [adding, setAdding] = useState(false);
  const [me, setMe] = useState<Me | null>(null);

  const setTab = useCallback((t: Tab) => {
    setTabState(t);
    if (typeof window !== 'undefined') window.history.replaceState(null, '', `#${t}`);
  }, []);

  // Open the page named in the address (#sources) and follow later changes.
  useEffect(() => {
    const fromHash = () => {
      const h = window.location.hash.slice(1) as Tab;
      if (TAB_IDS.includes(h)) setTabState(h);
    };
    fromHash();
    window.addEventListener('hashchange', fromHash);
    return () => window.removeEventListener('hashchange', fromHash);
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await api<{ data: Project[] }>('/v1/projects');
      setProjects(res.data);
      setProjectId((cur) => (res.data.some((p) => p.id === cur) ? cur : res.data[0]?.id || ''));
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
      setAdding(false);
      setProjectId(p.id);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const accountControls = (
    <div className="account">
      <OrganizationSwitcher hidePersonal />
      <UserButton />
    </div>
  );

  if (error) return <div className="center"><p className="bad">{error}</p></div>;
  if (!projects) return <div className="center"><Loading /></div>;
  if (projects.length === 0) {
    return (
      <div className="center">
        <div className="card" style={{ maxWidth: 460 }}>
          {accountControls}
          {me && !can(me, 'projects:write') ? (
            <p>There are no projects yet. Ask an admin of {me.organization.name} to create one.</p>
          ) : (
            <>
              <p>Create your first project. A project holds sources and has its own search index and API keys.</p>
              <div className="row">
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Project name" aria-label="Project name" />
                <button className="primary" disabled={!name.trim()} onClick={createProject}>Create project</button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  const groups = sidebarGroups(me);
  const allowed = groups.flatMap((g) => g.items.map((i) => i.tab));
  // A page the person may not open (for example from a typed address) falls back to the overview.
  const current: Tab = allowed.includes(tab) || (me === null && tab !== 'overview') ? tab : 'overview';
  const title = groups.flatMap((g) => g.items).find((i) => i.tab === current)?.label ?? 'Overview';
  const project = projects.find((p) => p.id === projectId) ?? projects[0]!;

  return (
    <div className="app">
      <aside className="side" aria-label="Main navigation">
        <div className="brand"><span className="logo" aria-hidden="true">≡</span><span className="lbl"><GradientText colors={['#2563eb', '#7c5cff', '#2563eb']} animationSpeed={10}>Data Ingestion</GradientText></span></div>
        <div className="proj">
          <label htmlFor="project">Project</label>
          <select id="project" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          {can(me, 'projects:write') &&
            (adding ? (
              <div className="row" style={{ marginTop: 6 }}>
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New project name" aria-label="New project name" />
                <button className="primary" disabled={!name.trim()} onClick={createProject}>Add</button>
                <button className="link" onClick={() => { setAdding(false); setName(''); }}>Cancel</button>
              </div>
            ) : (
              <button className="link" style={{ marginTop: 4 }} onClick={() => setAdding(true)}>+ New project</button>
            ))}
        </div>
        <nav>
          {groups.map((g) => (
            <div key={g.heading ?? 'main'}>
              {g.heading && <div className="grp">{g.heading}</div>}
              {g.items.map((i) => (
                <button key={i.tab} className="nav" title={i.label} aria-current={current === i.tab ? 'page' : undefined} onClick={() => setTab(i.tab)}>
                  <NavIcon tab={i.tab} />
                  <span className="lbl">{i.label}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>
        {me && <div className="me lbl">Signed in as {me.role === 'admin' ? 'an' : 'a'} {me.role}<small>{me.organization.name}</small></div>}
      </aside>
      <div className="mainwrap">
        <header className="top">
          <h1><span className="crumb">{project.name} / </span>{title}</h1>
          {accountControls}
        </header>
        <main className="content">
          <PageFade key={`${current}:${projectId}`}>
          {current === 'overview' && <OverviewTab key={projectId} projectId={projectId} me={me} onOpen={setTab} />}
          {current === 'sources' && <SourcesTab key={projectId} projectId={projectId} me={me} />}
          {current === 'connections' && <ConnectionsTab key={projectId} projectId={projectId} me={me} onOpen={setTab} />}
          {current === 'search' && <SearchTab key={projectId} projectId={projectId} />}
          {current === 'memory' && <MemoryTab key={projectId} projectId={projectId} me={me} />}
          {current === 'memorymap' && <MemoryMapTab key={projectId} projectId={projectId} />}
          {current === 'import' && can(me, 'memory:write') && <ImportTab key={projectId} projectId={projectId} />}
          {current === 'agents' && <AgentsTab key={projectId} projectId={projectId} me={me} />}
          {current === 'brain' && <BrainTab key={projectId} projectId={projectId} me={me} />}
          {current === 'connect' && <ConnectTab key={projectId} projectId={projectId} />}
          {current === 'keys' && <KeysTab key={projectId} projectId={projectId} />}
          {current === 'team' && can(me, 'members:read') && <TeamTab />}
          {current === 'activity' && can(me, 'audit:read') && <ActivityTab />}
          {current === 'settings' && can(me, 'projects:write') && (
            <ProjectSettings
              key={projectId}
              project={project}
              onRenamed={load}
              onDeleted={() => {
                setProjectId('');
                setTab('overview');
                void load();
              }}
            />
          )}
          {current === 'usage' && <UsageTab key={projectId} projectId={projectId} />}
          </PageFade>
        </main>
      </div>
    </div>
  );
}
