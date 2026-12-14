import { describe, expect, it } from 'vitest';
import { can, describeAction, describeActor, sidebarGroups, visibleTabs } from './permissions';

const admin = { scopes: ['search:query', 'memory:read', 'memory:write', 'keys:write', 'usage:read', 'members:read', 'audit:read', 'projects:write'] };
const member = { scopes: ['search:query', 'memory:read', 'usage:read', 'sources:read'] };

describe('permissions', () => {
  it('checks scopes and tolerates a missing profile', () => {
    expect(can(admin, 'keys:write')).toBe(true);
    expect(can(member, 'keys:write')).toBe(false);
    expect(can(null, 'keys:write')).toBe(false);
  });
  it('shows every tab to admins and hides admin-only tabs from members', () => {
    expect(visibleTabs(admin).map((t) => t.tab)).toEqual(['sources', 'connections', 'search', 'memory', 'memorymap', 'import', 'agents', 'brain', 'connect', 'keys', 'usage', 'team', 'activity', 'settings']);
    expect(visibleTabs(member).map((t) => t.tab)).toEqual(['sources', 'connections', 'search', 'memory', 'memorymap', 'agents', 'brain', 'connect', 'usage']);
    expect(visibleTabs(null).map((t) => t.tab)).toEqual(['sources', 'connections']);
  });
  it('groups the sidebar with Overview first and hides admin pages from members', () => {
    const names = (g: ReturnType<typeof sidebarGroups>) => g.map((x) => [x.heading, x.items.map((i) => i.tab)]);
    expect(names(sidebarGroups(admin))).toEqual([
      [null, ['overview', 'sources', 'connections', 'search']],
      ['Agent memory', ['memory', 'memorymap', 'import', 'agents', 'brain', 'connect']],
      ['Manage', ['keys', 'usage', 'team', 'activity', 'settings']],
    ]);
    expect(names(sidebarGroups(member))).toEqual([
      [null, ['overview', 'sources', 'connections', 'search']],
      ['Agent memory', ['memory', 'memorymap', 'agents', 'brain', 'connect']],
      ['Manage', ['usage']],
    ]);
    expect(names(sidebarGroups(null))).toEqual([[null, ['overview', 'sources', 'connections']]]);
  });
  it('names actors and actions for people', () => {
    const members = [{ user_id: 'u1', name: 'Dana', email: 'd@x.io' }, { user_id: 'u2', name: null, email: 'e@x.io' }];
    expect(describeActor('user:u1', members)).toBe('Dana');
    expect(describeActor('user:u2', members)).toBe('e@x.io');
    expect(describeActor('user:zzz', members)).toBe('A team member');
    expect(describeActor('api_key:k1', members)).toBe('API key');
    expect(describeAction('source.update')).toBe('Source update');
    expect(describeAction('api_key_create')).toBe('Api key create');
  });
});
