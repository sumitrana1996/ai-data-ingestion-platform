'use client';

import { useState } from 'react';
import { post } from '@/lib/api';
import { buildRestSource, emptyRestForm as empty } from '@/lib/rest-source';

export function RestSourceForm({ projectId, busy, run, bare }: { projectId: string; busy: boolean; run: (fn: () => Promise<unknown>) => Promise<void>; bare?: boolean }) {
  const [f, setF] = useState(empty);
  const set = (k: keyof typeof empty) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  const ready =
    f.name.trim() && f.url.trim() && f.id_field.trim() && f.text_fields.trim() &&
    (f.pagination !== 'cursor' || f.next_cursor_path.trim()) &&
    (f.auth === 'none' || (f.token && (f.auth !== 'header' || f.header_name.trim())));

  return (
    <div className={bare ? 'wiz-form' : 'card'}>
      {!bare && <h3 style={{ marginTop: 0 }}>Connect a REST API</h3>}
      <p className="muted">Each record in the JSON response becomes one searchable document, refreshed daily. The URL must be https and publicly reachable.</p>
      <div className="row">
        <input value={f.name} onChange={set('name')} placeholder="Source name" aria-label="REST source name" />
        <input style={{ flex: 1 }} value={f.url} onChange={set('url')} placeholder="https://api.example.com/v1/articles" aria-label="API URL" />
      </div>
      <div className="row" style={{ marginTop: 8 }}>
        <input value={f.items_path} onChange={set('items_path')} placeholder="Records path, e.g. data.items" aria-label="Records path" />
        <input value={f.id_field} onChange={set('id_field')} placeholder="ID field" aria-label="REST ID field" />
        <input value={f.text_fields} onChange={set('text_fields')} placeholder="Text fields, comma separated" aria-label="REST text fields" />
        <input value={f.title_field} onChange={set('title_field')} placeholder="Title field (optional)" aria-label="REST title field" />
      </div>
      <div className="row" style={{ marginTop: 8 }}>
        <select value={f.pagination} onChange={set('pagination')} aria-label="Pagination">
          <option value="none">No pagination</option>
          <option value="page">Page numbers (?page=)</option>
          <option value="cursor">Cursor</option>
        </select>
        {f.pagination === 'page' && <input value={f.page_size} onChange={set('page_size')} placeholder="Page size (sent as per_page)" aria-label="Page size" />}
        {f.pagination === 'cursor' && <input value={f.next_cursor_path} onChange={set('next_cursor_path')} placeholder="Next cursor path, e.g. meta.next" aria-label="Next cursor path" />}
        <select value={f.auth} onChange={set('auth')} aria-label="Authentication">
          <option value="none">No authentication</option>
          <option value="bearer">Bearer token</option>
          <option value="header">Custom header</option>
        </select>
        {f.auth === 'header' && <input value={f.header_name} onChange={set('header_name')} placeholder="Header name, e.g. X-Api-Key" aria-label="Header name" />}
        {f.auth !== 'none' && <input type="password" value={f.token} onChange={set('token')} placeholder={f.auth === 'bearer' ? 'Token' : 'Header value'} aria-label="Secret" autoComplete="new-password" />}
        <button className="primary" disabled={busy || !ready} onClick={() => void run(async () => { await post('/v1/sources', buildRestSource(projectId, f)); setF({ ...f, name: '', token: '' }); })}>
          Connect
        </button>
      </div>
    </div>
  );
}
