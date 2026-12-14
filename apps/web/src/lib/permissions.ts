export interface Me {
  user: { id: string; email: string | null; name: string | null };
  organization: { id: string; name: string; slug: string };
  role: 'owner' | 'admin' | 'member';
  scopes: string[];
}

export type Tab = 'overview' | 'sources' | 'connections' | 'search' | 'memory' | 'memorymap' | 'import' | 'agents' | 'brain' | 'connect' | 'keys' | 'usage' | 'team' | 'activity' | 'settings';

const TABS: { tab: Exclude<Tab, 'overview'>; label: string; scope: string | null }[] = [
  { tab: 'sources', label: 'Sources & documents', scope: null },
  { tab: 'connections', label: 'Connections', scope: null },
  { tab: 'search', label: 'Search', scope: 'search:query' },
  { tab: 'memory', label: 'Memory', scope: 'memory:read' },
  { tab: 'memorymap', label: 'Memory map', scope: 'memory:read' },
  { tab: 'import', label: 'Import exports', scope: 'memory:write' },
  { tab: 'agents', label: 'Agents & log', scope: 'memory:read' },
  { tab: 'brain', label: 'Brain health', scope: 'memory:read' },
  { tab: 'connect', label: 'Connect agents', scope: 'memory:read' },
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

export interface NavGroup {
  heading: string | null;
  items: { tab: Tab; label: string }[];
}

/** Sidebar layout: Overview first, then the pages this user may open, with admin pages under Manage. */
export function sidebarGroups(me: Pick<Me, 'scopes'> | null): NavGroup[] {
  const tabs = visibleTabs(me);
  const isMain = (t: Tab) => t === 'sources' || t === 'connections' || t === 'search';
  const isMemory = (t: Tab) => t === 'memory' || t === 'memorymap' || t === 'import' || t === 'agents' || t === 'brain' || t === 'connect';
  const main = tabs.filter((t) => isMain(t.tab));
  const memory = tabs.filter((t) => isMemory(t.tab));
  const manage = tabs.filter((t) => !isMain(t.tab) && !isMemory(t.tab));
  const groups: NavGroup[] = [{ heading: null, items: [{ tab: 'overview', label: 'Overview' }, ...main] }];
  if (memory.length > 0) groups.push({ heading: 'Agent memory', items: memory });
  if (manage.length > 0) groups.push({ heading: 'Manage', items: manage });
  return groups;
}
