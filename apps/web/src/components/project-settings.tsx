'use client';

import { useState } from 'react';
import { api } from '@/lib/api';
import type { Project } from './dashboard';

export function ProjectSettings({ project, onRenamed, onDeleted }: { project: Project; onRenamed: () => Promise<void>; onDeleted: () => void }) {
  const [name, setName] = useState(project.name);
  const [confirmText, setConfirmText] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  async function act(fn: () => Promise<unknown>, after: () => void | Promise<void>) {
    setBusy(true);
    setMessage('');
    try {
      await fn();
      await after();
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {message && <p className="bad" role="alert">{message}</p>}
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Rename project</h3>
        <div className="row">
          <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Project name" />
          <button
            className="primary"
            disabled={busy || !name.trim() || name.trim() === project.name}
            onClick={() => void act(() => api(`/v1/projects/${project.id}`, { method: 'PATCH', body: JSON.stringify({ name: name.trim() }) }), onRenamed)}
          >
            Save
          </button>
        </div>
      </div>
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Delete project</h3>
        <p className="muted">
          Permanently deletes this project&apos;s sources, documents, search index, sync history, stored credentials and API keys. Usage records and the audit log are kept. This cannot be undone.
        </p>
        <div className="row">
          <input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} placeholder={`Type “${project.name}” to confirm`} aria-label="Confirm project name" />
          <button
            className="link bad"
            disabled={busy || confirmText !== project.name}
            onClick={() => void act(() => api(`/v1/projects/${project.id}`, { method: 'DELETE' }), onDeleted)}
          >
            Delete project
          </button>
        </div>
      </div>
    </>
  );
}
