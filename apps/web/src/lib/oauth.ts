/** Helpers for "Connect your account". The provider sends the browser to /oauth/callback; the page there finishes the flow. */

const KEY = 'ingest.oauth.pending';

/** A connection that is finished but not yet attached to a source. */
export interface PendingConnection {
  credential_id: string;
  source_type: string;
  account: string | null;
}

/** Remembered across the redirect to the provider: which source to reconnect, if any. */
export interface FlowIntent {
  reconnectSourceId?: string;
}

const INTENT_KEY = 'ingest.oauth.intent';

export type CallbackParams = { ok: true; code: string; state: string } | { ok: false; message: string };

export function readCallback(search: string): CallbackParams {
  const p = new URLSearchParams(search);
  const error = p.get('error');
  if (error) {
    return { ok: false, message: error === 'access_denied' ? 'You cancelled the connection.' : `The provider reported an error (${error.slice(0, 60)}).` };
  }
  const code = p.get('code');
  const state = p.get('state');
  return code && state ? { ok: true, code, state } : { ok: false, message: 'This page needs a code from the provider. Start from Connect an app.' };
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function savePending(store: Store, pending: PendingConnection): void {
  store.setItem(KEY, JSON.stringify(pending));
}

/** Looks at a finished connection without using it up, so a page can open the right screen for it. */
export function peekPending(store: Store): PendingConnection | null {
  const pending = takePending(store);
  if (pending) savePending(store, pending);
  return pending;
}

export function takePending(store: Store): PendingConnection | null {
  const raw = store.getItem(KEY);
  if (!raw) return null;
  store.removeItem(KEY);
  try {
    const v = JSON.parse(raw) as Partial<PendingConnection>;
    return typeof v.credential_id === 'string' && typeof v.source_type === 'string'
      ? { credential_id: v.credential_id, source_type: v.source_type, account: typeof v.account === 'string' ? v.account : null }
      : null;
  } catch {
    return null;
  }
}

export function saveIntent(store: Store, intent: FlowIntent): void {
  store.setItem(INTENT_KEY, JSON.stringify(intent));
}

export function takeIntent(store: Store): FlowIntent {
  const raw = store.getItem(INTENT_KEY);
  store.removeItem(INTENT_KEY);
  try {
    const v = JSON.parse(raw ?? '{}') as FlowIntent;
    return typeof v.reconnectSourceId === 'string' ? { reconnectSourceId: v.reconnectSourceId } : {};
  } catch {
    return {};
  }
}
