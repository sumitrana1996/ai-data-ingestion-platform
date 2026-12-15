'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { peekPending } from '@/lib/oauth';
import { AppSourceForm } from './app-source-form';
import { S3SourceForm } from './s3-source-form';
import { RestSourceForm } from './rest-source-form';
import { DatabaseSourceForm } from './database-source-form';
import { SpotCard } from './fx';
import type { ManagedSource } from './source-row';
import { describeSchedule } from '@/lib/source-management';

type Kind = 'upload' | 'database' | 'notion' | 'app' | 'bucket' | 'api';

const CHOICES: { kind: Kind; title: string; text: string; mark: string }[] = [
  { kind: 'upload', title: 'File upload', text: 'PDF, Word, Markdown, text and HTML files.', mark: '⬆' },
  { kind: 'database', title: 'PostgreSQL table', text: 'Each row becomes a searchable document. MySQL works too.', mark: '▤' },
  { kind: 'notion', title: 'Notion', text: 'Sign in and index the pages you share.', mark: 'N' },
  { kind: 'bucket', title: 'S3 bucket', text: 'Files under a prefix, refreshed daily.', mark: '◧' },
  { kind: 'api', title: 'REST API', text: 'JSON records from a public https endpoint.', mark: '{ }' },
  { kind: 'app', title: 'More apps', text: 'Confluence, Google Drive, Slack, GitHub and others.', mark: '+' },
];

const STEPS = ['Pick a source', 'Enter details', 'Review and sync'];
const ACTIVE = new Set(['QUEUED', 'RUNNING', 'EXTRACTING', 'NORMALIZING', 'INDEXING']);

interface JobLite { id: string; trigger: string; pipeline_id: string; status: string }

export function Wizard({
  projectId, busy, runTracked, sources, jobs, onSync, uploadPanel,
}: {
  projectId: string;
  busy: boolean;
  runTracked: (fn: () => Promise<unknown>) => Promise<ManagedSource[] | null>;
  sources: ManagedSource[];
  jobs: JobLite[];
  onSync: (id: string) => void;
  /** The upload controls; calls `done` with the source id once files were accepted. */
  uploadPanel: (done: (sourceId: string) => void) => ReactNode;
}) {
  const [step, setStep] = useState(1);
  const [kind, setKind] = useState<Kind | null>(null);
  const [created, setCreated] = useState<string | null>(null);

  // Back from the provider's sign-in page: reopen the app form so it can finish the connection.
  useEffect(() => {
    const pending = peekPending(window.sessionStorage);
    if (pending) {
      setKind(pending.source_type === 'notion' ? 'notion' : 'app');
      setStep(2);
    }
  }, []);

  /** Wraps `run` for a form: a successful create moves on to the review step. */
  const guided = async (fn: () => Promise<unknown>) => {
    const added = await runTracked(fn);
    if (added && added.length > 0) {
      setCreated(added[0]!.id);
      setStep(3);
    }
  };

  // Uploads reuse an existing source, so the review step opens once files are accepted.
  const uploaded = (id: string) => {
    setCreated(id);
    setStep(3);
  };

  const reset = () => {
    setStep(1);
    setKind(null);
    setCreated(null);
  };

  const source = sources.find((s) => s.id === created);
  const job = source?.pipeline ? jobs.find((j) => j.pipeline_id === source.pipeline!.id && j.trigger !== 'TEST') : undefined;

  return (
    <div className="card wiz">
      <ol className="wiz-steps" aria-label="Connect a source">
        {STEPS.map((label, i) => (
          <li key={label} aria-current={step === i + 1 ? 'step' : undefined} className={step > i + 1 ? 'done' : step === i + 1 ? 'on' : ''}>
            <span className="n">{step > i + 1 ? '✓' : i + 1}</span>
            {label}
          </li>
        ))}
      </ol>

      {step === 1 && (
        <div className="gallery wiz-gallery">
          {CHOICES.map((c) => (
            <SpotCard key={c.kind} className="gtile-wrap">
              <button
                className="gtile wiz-tile"
                onClick={() => {
                  setKind(c.kind);
                  setStep(2);
                }}
              >
                <span className="wiz-mark" aria-hidden="true">{c.mark}</span>
                <b>{c.title}</b>
                <span className="muted">{c.text}</span>
              </button>
            </SpotCard>
          ))}
        </div>
      )}

      {step === 2 && kind && (
        <div>
          <button className="link" onClick={() => setStep(1)}>← Change source</button>
          <h3 style={{ margin: '8px 0 6px' }}>{CHOICES.find((c) => c.kind === kind)!.title}</h3>
          {kind === 'upload' && (
            <>
              <p className="muted">Create an upload source, then choose files. They are processed as soon as they arrive.</p>
              {uploadPanel(uploaded)}
            </>
          )}
          {kind === 'database' && <DatabaseSourceForm projectId={projectId} busy={busy} run={guided} />}
          {kind === 'notion' && <AppSourceForm projectId={projectId} busy={busy} run={guided} initialType="notion" bare lockType />}
          {kind === 'app' && <AppSourceForm projectId={projectId} busy={busy} run={guided} bare />}
          {kind === 'bucket' && <S3SourceForm projectId={projectId} busy={busy} run={guided} bare />}
          {kind === 'api' && <RestSourceForm projectId={projectId} busy={busy} run={guided} bare />}
        </div>
      )}

      {step === 3 && (
        <div>
          <h3 style={{ marginTop: 0 }}>Review</h3>
          {source ? (
            <>
              <p><b>{source.name}</b> <span className="muted">· {source.type} · {describeSchedule(source.pipeline?.schedule_minutes)}</span></p>
              {job ? (
                <p role="status">
                  Sync status: <span className={`badge ${job.status === 'FAILED' ? 'bad' : job.status === 'SUCCEEDED' ? 'ok' : ''}`}>{job.status}</span>
                  {ACTIVE.has(job.status) && <span className="muted"> · updates automatically</span>}
                </p>
              ) : (
                <p className="muted">{source.type === 'upload' ? 'Your files are being processed.' : 'The source is saved. Run the first sync to index it.'}</p>
              )}
            </>
          ) : (
            <p className="muted">Source added.</p>
          )}
          <div className="row">
            {source && source.type !== 'upload' && (
              <button className="primary" disabled={busy || source.status === 'PAUSED' || (job ? ACTIVE.has(job.status) : false)} onClick={() => onSync(source.id)}>
                {job ? 'Sync again' : 'Run first sync'}
              </button>
            )}
            <button className="link" onClick={reset}>Add another source</button>
          </div>
        </div>
      )}
    </div>
  );
}
