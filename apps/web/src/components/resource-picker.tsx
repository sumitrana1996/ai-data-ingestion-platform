'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { describePick, filterChoices, toggle, type Choice } from '@/lib/resource-picker';

/**
 * Lets the user limit a freshly connected account to some folders, repositories or channels. Leaving it empty keeps
 * the old behaviour (everything the account can read). `value` is the list of selected ids.
 */
export function ResourcePicker({
  type, credentialId, value, onChange,
}: {
  type: 'google_drive' | 'github' | 'slack';
  credentialId: string;
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  const [choices, setChoices] = useState<Choice[] | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  // Drive only: the folders opened so far, so the user can go back up.
  const [trail, setTrail] = useState<Choice[]>([]);
  const parent = trail.at(-1)?.id;

  useEffect(() => {
    let live = true;
    setChoices(null);
    setError('');
    const qs = type === 'google_drive' && parent ? `?parent=${encodeURIComponent(parent)}` : '';
    api<{ data: Choice[] }>(`/v1/oauth/credentials/${credentialId}/resources${qs}`).then(
      (r) => live && setChoices(r.data),
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [type, credentialId, parent]);

  const noun = type === 'github' ? 'repositories' : type === 'slack' ? 'channels' : 'folders';
  const drive = type === 'google_drive';
  const shown = choices ? filterChoices(choices, query) : [];

  return (
    <fieldset className="picker">
      <legend>Choose what to index</legend>
      <p className="muted">
        {describePick(type, value, drive ? trail.at(-1)?.name : undefined)}. Everyone in this project can search whatever you pick, so leave out anything private.
      </p>
      {error && <p className="bad" role="alert">{error} You can still add the source and it will index everything.</p>}
      {!choices && !error && <p className="muted" role="status">Loading {noun}…</p>}
      {drive && (
        <p className="row">
          <button className="link" onClick={() => { setTrail([]); onChange([]); }}>My Drive</button>
          {trail.map((t, i) => (
            <span key={t.id}>/ <button className="link" onClick={() => { setTrail(trail.slice(0, i + 1)); onChange([t.id]); }}>{t.name}</button></span>
          ))}
        </p>
      )}
      {choices && !drive && choices.length > 8 && (
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`Filter ${noun}`} aria-label={`Filter ${noun}`} />
      )}
      {choices && shown.length === 0 && <p className="muted">{drive ? 'No subfolders here.' : `No ${noun} found.`}</p>}
      {choices && (
        <ul className="picker-list" style={{ listStyle: 'none', padding: 0, maxHeight: 240, overflow: 'auto' }}>
          {shown.map((c) => (
            <li key={c.id}>
              {drive ? (
                <button className="link" onClick={() => { setTrail([...trail, c]); onChange([c.id]); }}>📁 {c.name}</button>
              ) : (
                <label>
                  <input type="checkbox" checked={value.includes(c.id)} onChange={() => onChange(toggle(value, c.id))} /> {c.name}
                </label>
              )}
            </li>
          ))}
        </ul>
      )}
      {!drive && value.length > 0 && <button className="link" onClick={() => onChange([])}>Clear selection (index everything)</button>}
    </fieldset>
  );
}
