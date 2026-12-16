'use client';

import { OrganizationSwitcher, UserButton } from '@clerk/nextjs';
import { useCallback, useEffect, useState } from 'react';
import { api, post } from '@/lib/api';
import { type Me, type Tab, can, navSections } from '@/lib/permissions';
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
import { PageFade, PageLoader } from './fx';
import GradientText from './react-bits/GradientText';
import { PRODUCT_NAME } from '@/lib/brand';

const FIRST_RUN_GOALS: { tab: Tab; title: string; hint: string }[] = [
  { tab: 'sources', title: 'Ask questions about my documents', hint: 'Add a file or app, then get cited answers.' },
  { tab: 'connect', title: 'Give my AI tools a shared memory', hint: 'Copy one command into Claude Code or Cursor.' },
  { tab: 'keys', title: 'Build an app on my data', hint: 'Create a search key and call the API.' },
];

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

  /** First run: create the default project and open the page for the person's goal. */
  async function startWith(projectName: string, goalTab: Tab) {
    try {
      const p = await post<Project>('/v1/projects', { name: projectName });
      setProjectId(p.id);
      await load();
      setTab(goalTab);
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
  if (!projects) return <div className="center"><PageLoader /></div>;
  if (projects.length === 0) {
    return (
      <div className="center">
        <div className="card" style={{ maxWidth: 560 }}>
          {accountControls}
          {me && !can(me, 'projects:write') ? (
            <p>There are no projects yet. Ask an admin of {me.organization.name} to create one.</p>
          ) : (
            <>
              <h3 style={{ marginTop: 0 }}>What do you want to do first?</h3>
              <p className="muted">
                Pick one and we will set up a project for you ("My project", rename it any time). A project is one search index, one memory bank and one set of keys.
              </p>
              <div className="stack-goals">
                {FIRST_RUN_GOALS.map((g) => (
                  <button key={g.tab} className="goal" onClick={() => void startWith('My project', g.tab)}>
                    <b>{g.title}</b>
                    <span className="muted">{g.hint}</span>
                  </button>
                ))}
              </div>
              <details style={{ marginTop: 12 }}>
                <summary className="muted">Or name the project yourself</summary>
                <div className="row" style={{ marginTop: 8 }}>
                  <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Project name" aria-label="Project name" />
                  <button className="primary" disabled={!name.trim()} onClick={createProject}>Create project</button>
                </div>
              </details>
            </>
          )}
        </div>
      </div>
    );
  }

  const sections = navSections(me);
  const allowed = sections.flatMap((x) => x.tabs.map((i) => i.tab));
  // A page the person may not open (for example from a typed address) falls back to the overview.
  const current: Tab = allowed.includes(tab) || (me === null && tab !== 'overview') ? tab : 'overview';
  const section = sections.find((x) => x.tabs.some((i) => i.tab === current)) ?? sections[0]!;
  const title = section.tabs.find((i) => i.tab === current)?.label ?? 'Overview';
  const project = projects.find((p) => p.id === projectId) ?? projects[0]!;

  return (
    <div className="app">
      <aside className="side" aria-label="Main navigation">
        <div className="brand"><span className="logo" aria-hidden="true">≡</span><span className="lbl"><GradientText colors={['#2563eb', '#7c5cff', '#2563eb']} animationSpeed={10}>{PRODUCT_NAME}</GradientText></span></div>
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
          {sections.map((x) => (
            <button key={x.id} className="nav" title={x.label} aria-current={section.id === x.id ? 'page' : undefined} onClick={() => setTab(x.tabs[0]!.tab)}>
              <NavIcon tab={x.tabs[0]!.tab} />
              <span className="lbl">{x.label}</span>
            </button>
          ))}
        </nav>
        {me && <div className="me lbl">Signed in as {me.role === 'admin' ? 'an' : 'a'} {me.role}<small>{me.organization.name}</small></div>}
      </aside>
      <div className="mainwrap">
        <header className="top">
          <h1><span className="crumb">{project.name} / </span>{section.tabs.length > 1 ? `${section.label} / ${title}` : title}</h1>
          {accountControls}
        </header>
        <main className="content">
          {section.tabs.length > 1 && (
            <div className="subtabs" role="tablist" aria-label={section.label}>
              {section.tabs.map((i) => (
                <button key={i.tab} role="tab" aria-selected={current === i.tab} className="subtab" onClick={() => setTab(i.tab)}>{i.label}</button>
              ))}
            </div>
          )}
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
