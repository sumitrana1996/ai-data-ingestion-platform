import { describe, expect, it } from 'vitest';
import { APP_SOURCES, buildAppSource, isReady } from './app-sources';

const byType = (t: string) => APP_SOURCES.find((a) => a.type === t)!;

describe('app sources', () => {
  it('builds a Notion source from a token', () => {
    expect(buildAppSource(byType('notion'), 'p1', ' Wiki ', { token: ' secret_abc ' })).toEqual({
      type: 'notion',
      project_id: 'p1',
      name: 'Wiki',
      config: {},
      credential: { token: 'secret_abc' },
      schedule_minutes: 1440,
    });
  });
  it('builds a Confluence source and splits space keys', () => {
    const values = { base_url: ' https://acme.atlassian.net/wiki ', email: 'a@b.co', api_token: 'tok', spaces: 'ENG, HR,, ' };
    expect(buildAppSource(byType('confluence'), 'p1', 'Wiki', values)).toMatchObject({
      type: 'confluence',
      config: { base_url: 'https://acme.atlassian.net/wiki', space_keys: ['ENG', 'HR'] },
      credential: { email: 'a@b.co', api_token: 'tok' },
    });
    const noSpaces = buildAppSource(byType('confluence'), 'p1', 'Wiki', { ...values, spaces: '' });
    expect(noSpaces.config).toEqual({ base_url: 'https://acme.atlassian.net/wiki' });
    expect(isReady(byType('confluence'), { ...values, spaces: '' })).toBe(true);
    expect(isReady(byType('confluence'), { ...values, email: '' })).toBe(false);
  });
  it('is ready only when every required field is filled', () => {
    expect(isReady(byType('notion'), { token: '' })).toBe(false);
    expect(isReady(byType('notion'), { token: '  ' })).toBe(false);
    expect(isReady(byType('notion'), { token: 'secret_abc' })).toBe(true);
  });
  it('every connector has a unique type and at least one field', () => {
    expect(new Set(APP_SOURCES.map((a) => a.type)).size).toBe(APP_SOURCES.length);
    for (const a of APP_SOURCES) expect(a.fields.length).toBeGreaterThan(0);
  });
});
