'use client';

import { useState } from 'react';
import { post } from '@/lib/api';

export function DatabaseSourceForm({ projectId, busy, run }: { projectId: string; busy: boolean; run: (fn: () => Promise<unknown>) => Promise<void> }) {
  const [db, setDb] = useState({ kind: 'postgres', name: '', host: '', port: '5432', database: '', table: '', id_column: 'id', text_columns: '', title_column: '', watermark_column: '', username: '', password: '' });
  const setField = (k: keyof typeof db) => (e: React.ChangeEvent<HTMLInputElement>) => setDb({ ...db, [k]: e.target.value });
  const dbReady = Object.entries(db).every(([k, v]) => k === 'title_column' || k === 'watermark_column' || v.trim());

  const connectDatabase = () =>
    run(async () => {
      await post('/v1/sources', {
        type: db.kind,
        project_id: projectId,
        name: db.name,
        config: {
          host: db.host.trim(),
          port: Number(db.port),
          database: db.database.trim(),
          table: db.table.trim(),
          id_column: db.id_column.trim(),
          text_columns: db.text_columns.split(',').map((c) => c.trim()).filter(Boolean),
          ...(db.title_column.trim() ? { title_column: db.title_column.trim() } : {}),
          ...(db.kind === 'postgres' && db.watermark_column.trim() ? { watermark_column: db.watermark_column.trim(), sync_mode: 'incremental' } : {}),
        },
        credential: { username: db.username, password: db.password },
        schedule_minutes: 1440,
      });
      setDb({ ...db, name: '', password: '' });
    });

  return (
  <div className="wiz-form">
    <p className="muted">Each row becomes one searchable document, refreshed daily. Use a read-only database user; the connection requires TLS.</p>
    <div className="row">
      <select
        value={db.kind}
        onChange={(e) => setDb({ ...db, kind: e.target.value, port: e.target.value === 'mysql' ? '3306' : '5432' })}
        aria-label="Database type"
      >
        <option value="postgres">PostgreSQL</option>
        <option value="mysql">MySQL / MariaDB</option>
      </select>
      <input value={db.name} onChange={setField('name')} placeholder="Source name" aria-label="Source name" />
      <input value={db.host} onChange={setField('host')} placeholder="Host" aria-label="Host" />
      <input value={db.port} onChange={setField('port')} placeholder="Port" aria-label="Port" style={{ minWidth: 70, width: 80 }} />
      <input value={db.database} onChange={setField('database')} placeholder="Database" aria-label="Database" />
    </div>
    <div className="row" style={{ marginTop: 8 }}>
      <input value={db.table} onChange={setField('table')} placeholder="Table" aria-label="Table" />
      <input value={db.id_column} onChange={setField('id_column')} placeholder="ID column" aria-label="ID column" />
      <input value={db.text_columns} onChange={setField('text_columns')} placeholder="Text columns, comma separated" aria-label="Text columns" />
      <input value={db.title_column} onChange={setField('title_column')} placeholder="Title column (optional)" aria-label="Title column" />
      {db.kind === 'postgres' && (
        <input value={db.watermark_column} onChange={setField('watermark_column')} placeholder="Updated-at column (optional, syncs only changes)" aria-label="Watermark column" />
      )}
    </div>
    <div className="row" style={{ marginTop: 8 }}>
      <input value={db.username} onChange={setField('username')} placeholder="Username" aria-label="Username" autoComplete="off" />
      <input type="password" value={db.password} onChange={setField('password')} placeholder="Password" aria-label="Password" autoComplete="new-password" />
      <button className="primary" disabled={busy || !dbReady} onClick={connectDatabase}>Connect</button>
    </div>
  </div>
  );
}
