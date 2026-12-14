import { describe, expect, it } from 'vitest';
import { readCallback, savePending, saveIntent, takeIntent, takePending } from './oauth';

function memory() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}

describe('oauth callback', () => {
  it('reads the code and state', () => {
    expect(readCallback('?code=abc&state=xyz')).toEqual({ ok: true, code: 'abc', state: 'xyz' });
  });
  it('explains a cancelled or failed connection', () => {
    expect(readCallback('?error=access_denied&state=x')).toEqual({ ok: false, message: 'You cancelled the connection.' });
    expect(readCallback('?error=server_error')).toMatchObject({ ok: false });
    expect(readCallback('')).toMatchObject({ ok: false });
    expect(readCallback('?code=abc')).toMatchObject({ ok: false });
  });
  it('keeps a finished connection until it is used once', () => {
    const store = memory();
    savePending(store, { credential_id: 'c1', source_type: 'notion', account: 'Acme' });
    expect(takePending(store)).toEqual({ credential_id: 'c1', source_type: 'notion', account: 'Acme' });
    expect(takePending(store)).toBeNull();
  });
  it('ignores damaged stored data', () => {
    const store = memory();
    store.setItem('ingest.oauth.pending', '{"nope":1}');
    expect(takePending(store)).toBeNull();
    store.setItem('ingest.oauth.intent', 'not json');
    expect(takeIntent(store)).toEqual({});
  });
  it('remembers which source to reconnect', () => {
    const store = memory();
    saveIntent(store, { reconnectSourceId: 's1' });
    expect(takeIntent(store)).toEqual({ reconnectSourceId: 's1' });
    expect(takeIntent(store)).toEqual({});
  });
});
