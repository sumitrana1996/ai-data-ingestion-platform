'use client';

import { useState } from 'react';
import { post } from '@/lib/api';
import { buildS3Source, emptyS3Form, s3Ready } from '@/lib/source-management';

export function S3SourceForm({ projectId, busy, run, bare }: { projectId: string; busy: boolean; run: (fn: () => Promise<unknown>) => Promise<void>; bare?: boolean }) {
  const [f, setF] = useState(emptyS3Form);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  return (
    <div className={bare ? 'wiz-form' : 'card'}>
      {!bare && <h3 style={{ marginTop: 0 }}>Connect an S3 bucket</h3>}
      <p className="muted">Text, Markdown, HTML, PDF and Word files under the prefix are indexed daily. Leave the keys empty to use the platform&apos;s own role with a bucket policy.</p>
      <div className="row">
        <input value={f.name} onChange={set('name')} placeholder="Source name" aria-label="S3 source name" />
        <input value={f.bucket} onChange={set('bucket')} placeholder="Bucket" aria-label="Bucket" />
        <input value={f.prefix} onChange={set('prefix')} placeholder="Prefix (optional), e.g. docs/" aria-label="Prefix" />
        <input value={f.region} onChange={set('region')} placeholder="Region, e.g. ap-south-1" aria-label="Region" />
      </div>
      <div className="row" style={{ marginTop: 8 }}>
        <input value={f.endpoint} onChange={set('endpoint')} placeholder="Endpoint (optional, S3-compatible stores)" aria-label="Endpoint" />
        <input value={f.access_key_id} onChange={set('access_key_id')} placeholder="Access key ID (optional)" aria-label="Access key ID" autoComplete="off" />
        <input type="password" value={f.secret_access_key} onChange={set('secret_access_key')} placeholder="Secret access key" aria-label="Secret access key" autoComplete="new-password" />
        <button className="primary" disabled={busy || !s3Ready(f)} onClick={() => void run(async () => { await post('/v1/sources', buildS3Source(projectId, f)); setF({ ...f, name: '', secret_access_key: '' }); })}>
          Connect
        </button>
      </div>
    </div>
  );
}
