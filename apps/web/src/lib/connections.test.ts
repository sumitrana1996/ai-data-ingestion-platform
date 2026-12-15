import { describe, expect, it } from 'vitest';
import { type ConnectedSource, canRemoveConnector, connectable, removeConnectorCopy, connectorInfo, healthCounts, healthOf, isManual } from './connections';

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
    expect(healthCounts(list, new Set(['q']))).toEqual({ ok: 1, syncing: 1, reconnect: 1, paused: 1, disconnected: 0 });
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
  it('shows a source the user disconnected as disconnected, not as needing a reconnect', () => {
    const gone = src({ status: 'PAUSED', status_reason: 'Disconnected by a user', has_credential: false, connection: null });
    expect(healthOf(gone)).toBe('disconnected');
    expect(healthOf({ ...gone, has_credential: true })).toBe('paused');
    expect(healthCounts([gone]).disconnected).toBe(1);
  });
  it('offers Remove only when there is a connection to remove', () => {
    expect(canRemoveConnector(src({ has_credential: true }))).toBe(true);
    expect(canRemoveConnector(src({ has_credential: false, connection: null }))).toBe(false);
  });
  it('explains what happens to documents and MCP for each choice', () => {
    const keep = removeConnectorCopy(src({ name: 'Wiki' }), false);
    const wipe = removeConnectorCopy(src({ name: 'Wiki' }), true);
    expect(keep.body).toMatch(/stay searchable/);
    expect(keep.body).toMatch(/MCP address keeps answering/);
    expect(wipe.body).toMatch(/permanently deleted/);
    expect(wipe.body).toMatch(/MCP address stops/);
    expect(removeConnectorCopy(src({ connection: { type: 'manual', account: null } }), false).body).toMatch(/stored key/);
  });
});
