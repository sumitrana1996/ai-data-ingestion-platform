'use client';

import { useEffect, useRef, useState } from 'react';
import { api, post } from '@/lib/api';
import { readCallback, savePending, takeIntent, type PendingConnection } from '@/lib/oauth';

/** Where providers send the user back after the consent screen. Finishes the connection with the user's own session. */
export default function OAuthCallback() {
  const [error, setError] = useState('');
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; // a code can be used once; React strict mode runs effects twice in development
    started.current = true;
    const params = readCallback(window.location.search);
    if (!params.ok) {
      setError(params.message);
      return;
    }
    const intent = takeIntent(window.sessionStorage);
    void (async () => {
      try {
        const done = await post<PendingConnection>('/v1/oauth/complete', { code: params.code, state: params.state });
        if (intent.reconnectSourceId) {
          await api(`/v1/sources/${intent.reconnectSourceId}`, { method: 'PATCH', body: JSON.stringify({ oauth_credential_id: done.credential_id }) });
        } else {
          savePending(window.sessionStorage, done);
        }
        window.location.replace('/#connections');
      } catch (e) {
        setError((e as Error).message);
      }
    })();
  }, []);

  return (
    <main>
      <div className="card">
        {error ? (
          <>
            <p className="bad" role="alert">{error}</p>
            <a href="/">Back to the dashboard</a>
          </>
        ) : (
          <p className="muted" role="status">Finishing the connection…</p>
        )}
      </div>
    </main>
  );
}
