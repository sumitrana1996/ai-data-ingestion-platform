export interface Me {
  user: { id: string; email: string | null; name: string | null };
  organization: { id: string; name: string; slug: string };
  role: 'owner' | 'admin' | 'member';
  scopes: string[];
}

export type Tab = 'overview' | 'sources' | 'connections' | 'search' | 'memory' | 'memorymap' | 'import' | 'agents' | 'brain' | 'connect' | 'keys' | 'usage' | 'team' | 'activity' | 'settings';

const TABS: { tab: Exclude<Tab, 'overview'>; label: string; scope: string | null }[] = [
  { tab: 'sources', label: 'Sources & documents', scope: null },
  { tab: 'connections', label: 'Connections', scope: 'sources:write' },
  { tab: 'search', label: 'Search', scope: 'search:query' },
  { tab: 'memory', label: 'Memory', scope: 'memory:read' },
  { tab: 'memorymap', label: 'Memory map', scope: 'memory:read' },
  { tab: 'import', label: 'Import exports', scope: 'memory:write' },
  { tab: 'agents', label: 'Agents & log', scope: 'keys:write' },
  { tab: 'brain', label: 'Brain health', scope: 'memory:read' },
  { tab: 'connect', label: 'Connect agents', scope: 'keys:write' },
  { tab: 'keys', label: 'API keys', scope: 'keys:write' },
  { tab: 'usage', label: 'Usage & limits', scope: 'usage:read' },
  { tab: 'team', label: 'Team', scope: 'members:read' },
  { tab: 'activity', label: 'Activity', scope: 'audit:read' },
  { tab: 'settings', label: 'Project settings', scope: 'projects:write' },
];

export const can = (me: Pick<Me, 'scopes'> | null, scope: string): boolean => Boolean(me?.scopes.includes(scope));

/** The tabs this user may open, in display order. Without a profile (still loading) only the basics show. */
export function visibleTabs(me: Pick<Me, 'scopes'> | null): { tab: Exclude<Tab, 'overview'>; label: string }[] {
  return TABS.filter((t) => t.scope === null || can(me, t.scope)).map(({ tab, label }) => ({ tab, label }));
}

export function describeActor(actor: string, members: { user_id: string; name: string | null; email: string | null }[]): string {
  if (actor.startsWith('api_key:')) return 'API key';
  const id = actor.replace(/^user:/, '');
  const m = members.find((x) => x.user_id === id);
  return m?.name || m?.email || 'A team member';
}

/** "source.update" becomes "Source update". */
export function describeAction(action: string): string {
  const text = action.replace(/[._]/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export interface NavSection {
  id: string;
  label: string;
  /** Pages in this section; the first one opens when the section is clicked. */
  tabs: { tab: Tab; label: string }[];
}

const SECTIONS: { id: string; label: string; tabs: { tab: Tab; label: string }[] }[] = [
  { id: 'home', label: 'Home', tabs: [{ tab: 'overview', label: 'Overview' }] },
  { id: 'sources', label: 'Sources', tabs: [{ tab: 'sources', label: 'Files & databases' }, { tab: 'connections', label: 'Apps & keys' }] },
  { id: 'ask', label: 'Ask', tabs: [{ tab: 'search', label: 'Search' }] },
  { id: 'memory', label: 'Memory', tabs: [{ tab: 'memory', label: 'Facts' }, { tab: 'memorymap', label: 'Map' }, { tab: 'import', label: 'Import' }, { tab: 'brain', label: 'Health' }] },
  { id: 'connect', label: 'Connect', tabs: [{ tab: 'connect', label: 'Set up an AI tool' }, { tab: 'agents', label: 'Agents & log' }, { tab: 'keys', label: 'API keys' }] },
  { id: 'admin', label: 'Admin', tabs: [{ tab: 'usage', label: 'Usage & limits' }, { tab: 'team', label: 'Team' }, { tab: 'activity', label: 'Activity' }, { tab: 'settings', label: 'Project settings' }] },
];

/**
 * Sidebar sections: Home, Sources, Ask, Memory, Connect, then Admin. Every page keeps its address; a section
 * only groups the pages this user may open and is left out when none of them is allowed.
 */
export function navSections(me: Pick<Me, 'scopes'> | null): NavSection[] {
  const allowed = new Set<Tab>(['overview', ...visibleTabs(me).map((t) => t.tab)]);
  return SECTIONS.map((s) => ({ ...s, tabs: s.tabs.filter((t) => allowed.has(t.tab)) })).filter((s) => s.tabs.length > 0);
}
