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
