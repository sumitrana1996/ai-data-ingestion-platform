import { describe, expect, it } from 'vitest';
import { type ConnectedSource, connectable, connectorInfo, healthCounts, healthOf, isManual } from './connections';

const src = (over: Partial<ConnectedSource>): ConnectedSource => ({
  id: 's', name: 'N', type: 'notion', status: 'ACTIVE', status_reason: null, connection: { type: 'oauth', account: 'Acme' }, pipeline: { id: 'p', schedule_minutes: 1440 }, ...over,
});

describe('connection health', () => {
  it('is connected when active and idle, syncing when a job runs', () => {
    expect(healthOf(src({}))).toBe('ok');
    expect(healthOf(src({}), new Set(['p']))).toBe('syncing');
  });
  it('asks to reconnect a paused OAuth source but only pauses a manual one', () => {
    expect(healthOf(src({ status: 'PAUSED' }))).toBe('reconnect');
    expect(healthOf(src({ status: 'PAUSED', connection: { type: 'manual', account: null } }))).toBe('paused');
    expect(healthOf(src({ status: 'PAUSED', connection: null }))).toBe('paused');
  });
  it('counts each state', () => {
    const list = [src({ id: '1' }), src({ id: '2', pipeline: { id: 'q', schedule_minutes: null } }), src({ id: '3', status: 'PAUSED' }), src({ id: '4', status: 'PAUSED', connection: null })];
    expect(healthCounts(list, new Set(['q']))).toEqual({ ok: 1, syncing: 1, reconnect: 1, paused: 1 });
  });
  it('leaves uploads out and tells manual sources apart', () => {
    expect(connectable([src({ type: 'upload' }), src({})])).toHaveLength(1);
    expect(isManual(src({ connection: { type: 'manual', account: null } }))).toBe(true);
    expect(isManual(src({}))).toBe(false);
  });
  it('knows unknown connector types', () => {
    expect(connectorInfo('google_drive').label).toBe('Google Drive');
    expect(connectorInfo('weird').letter).toBe('W');
  });
});
