'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { type Me, can, describeAction, describeActor } from '@/lib/permissions';
import { describeJob } from '@/lib/source-management';
import { freshnessLabel, jobTone, lastSyncedAt, sourceHealth, statusLabel, timeAgo } from '@/lib/overview';
import { QUOTA_LABELS, QUOTA_ORDER, describeLine, levelOf, percentUsed, type Quotas } from '@/lib/usage';
import type { Tab } from '@/lib/permissions';
import { EmptyState, PageLoader, SkeletonRows, Num, SpotCard } from './fx';

interface Source {
  id: string;
  name: string;
  type: string;
  status: string;
  pipeline: { id: string; schedule_minutes: number | null } | null;
}
interface Job {
  id: string;
  pipeline_id: string;
  trigger: string;
  status: string;
  counters: Record<string, number>;
  error: { code?: string; message?: string } | null;
  created_at: string;
}
interface AuditEntry {
  id: string;
  actor: string;
  action: string;
  target: string;
  created_at: string;
}
interface Member {
  user_id: string;
  name: string | null;
  email: string | null;
}

/** Every section loads on its own, so a failing or forbidden request leaves the rest of the page working. */
export function OverviewTab({ projectId, me, onOpen }: { projectId: string; me: Me | null; onOpen: (tab: Tab) => void }) {
  const [sources, setSources] = useState<Source[] | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [quotas, setQuotas] = useState<Quotas | null>(null);
  const [metrics, setMetrics] = useState<Record<string, number> | null>(null);
  const [audit, setAudit] = useState<AuditEntry[] | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [error, setError] = useState('');

  const canUsage = can(me, 'usage:read');
  const canAudit = can(me, 'audit:read');
  const canMembers = can(me, 'members:read');
  const isAdmin = can(me, 'sources:write');

  useEffect(() => {
    const q = `?project_id=${encodeURIComponent(projectId)}`;
    const refresh = () => {
      Promise.all([api<{ data: Source[] }>(`/v1/sources${q}`), api<{ data: Job[] }>(`/v1/jobs${q}&limit=20`)]).then(
        ([s, j]) => {
          setSources(s.data);
          setJobs(j.data);
          setError('');
        },
        (e: Error) => setError(e.message),
      );
    };
    refresh();
    const timer = setInterval(refresh, 15000);
    if (canUsage) {
      api<{ quotas: Quotas }>('/v1/quotas').then((r) => setQuotas(r.quotas), () => undefined);
      api<{ metrics: Record<string, number> }>(`/v1/usage?project_id=${encodeURIComponent(projectId)}`).then((r) => setMetrics(r.metrics), () => undefined);
    }
    if (canAudit) api<{ data: AuditEntry[] }>('/v1/audit-logs?limit=6').then((r) => setAudit(r.data), () => setAudit([]));
    if (canMembers) api<{ data: Member[] }>('/v1/members').then((r) => setMembers(r.data), () => undefined);
    return () => clearInterval(timer);
  }, [projectId, canUsage, canAudit, canMembers]);

  if (error) return <p className="bad" role="alert">{error}</p>;
  if (!sources) return <PageLoader />;

  const real = jobs.filter((j) => j.trigger !== 'TEST');
  const health = sourceHealth(sources, real);
  const failed = real.filter((j) => j.status === 'FAILED').length;
  const nameOf = (pipelineId: string) => sources.find((s) => s.pipeline?.id === pipelineId);

  return (
    <>
      <div className="kpis">
        <SpotCard className="kpi">
          <small>Sources</small>
          <b><Num value={health.total} /></b>
          <div className={health.attention > 0 ? 'warn' : 'ok'}>
            {health.attention > 0 ? `${health.attention} need attention` : health.syncing > 0 ? `${health.syncing} syncing` : 'All healthy'}
          </div>
        </SpotCard>
        {metrics && (
          <SpotCard className="kpi">
            <small>Documents indexed</small>
            <b><Num value={metrics.documents_indexed ?? 0} /></b>
            <div className="muted">In this project this month</div>
          </SpotCard>
        )}
        {metrics && (
          <SpotCard className="kpi">
            <small>Searches</small>
            <b><Num value={metrics.searches ?? 0} /></b>
            <div className={quotas && levelOf(quotas.searches_per_month) !== 'ok' && levelOf(quotas.searches_per_month) !== 'unlimited' ? 'warn' : 'muted'}>
              {quotas ? `${describeLine(quotas.searches_per_month)} this month` : 'This month'}
            </div>
          </SpotCard>
        )}
        <SpotCard className="kpi">
          <small>Failed jobs</small>
          <b><Num value={failed} /></b>
          <div className={failed > 0 ? 'bad' : 'ok'}>{failed > 0 ? `Among the last ${real.length} jobs` : 'No recent failures'}</div>
        </SpotCard>
      </div>

      <div className="grid2">
        <div className="card">
          <h3>
            Ingestion status
            <button className="link" onClick={() => onOpen('sources')}>{isAdmin ? 'Manage sources' : 'View sources'}</button>
          </h3>
          {health.total === 0 ? (
            <EmptyState title="No sources yet">
              {!isAdmin ? 'Ask an admin to connect one.' : <><button className="link" onClick={() => onOpen('sources')}>Add a file or database</button>, <button className="link" onClick={() => onOpen('connections')}>connect an app</button>, or <button className="link" onClick={() => onOpen('connect')}>connect an AI tool</button> to get started.</>}
            </EmptyState>
          ) : (
            <>
              <div className="stack" role="img" aria-label={`${health.healthy} healthy, ${health.syncing} syncing, ${health.attention} need attention, ${health.paused} paused`}>
                <i className="s-ok" style={{ flex: health.healthy }} />
                <i className="s-run" style={{ flex: health.syncing }} />
                <i className="s-bad" style={{ flex: health.attention }} />
                <i className="s-mut" style={{ flex: health.paused }} />
              </div>
              <div className="legend">
                <span><i className="s-ok" /> Healthy <b>{health.healthy}</b></span>
                <span><i className="s-run" /> Syncing <b>{health.syncing}</b></span>
                <span><i className="s-bad" /> Needs attention <b>{health.attention}</b></span>
                <span><i className="s-mut" /> Paused <b>{health.paused}</b></span>
              </div>
              <table style={{ marginTop: 8 }}>
                <tbody>
                  {sources.slice(0, 8).map((s) => {
                    const bad = s.status === 'ERROR' || sourceHealth([s], real).attention > 0;
                    return (
                      <tr key={s.id}>
                        <td><b>{s.name}</b> <span className="muted">{s.type}</span></td>
                        <td className="muted">{freshnessLabel(lastSyncedAt(s.pipeline?.id, real))}</td>
                        <td style={{ textAlign: 'right' }}>
                          <span className={`pill ${s.status === 'PAUSED' ? 'mut' : bad ? 'bad' : 'ok'}`}>{s.status === 'PAUSED' ? 'Paused' : bad ? 'Needs attention' : 'Healthy'}</span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </>
          )}
        </div>
        <div className="card">
          <h3>
            Plan limits
            {canUsage && <button className="link" onClick={() => onOpen('usage')}>Usage &amp; limits</button>}
          </h3>
          {!canUsage ? (
            <p className="muted" style={{ margin: 0 }}>Limits are visible to people with usage access.</p>
          ) : !quotas ? (
            <SkeletonRows rows={3} />
          ) : (
            QUOTA_ORDER.map((kind) => {
              const line = quotas[kind];
              const pct = percentUsed(line);
              const level = levelOf(line);
              return (
                <div className="q" key={kind}>
                  <div>
                    <span>{QUOTA_LABELS[kind]}</span>
                    <span className={level === 'full' ? 'bad' : level === 'warning' ? 'warn' : 'muted'}>{describeLine(line)}</span>
                  </div>
                  {pct !== null && (
                    <div className="meter" role="meter" aria-label={QUOTA_LABELS[kind]} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
                      <i className={level === 'ok' ? '' : 'w'} style={{ width: `${pct}%` }} />
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      <div className="grid2">
        <div className="card">
          <h3>Recent ingestion jobs</h3>
          {real.length === 0 ? (
            <EmptyState title="Nothing has run yet">Jobs show up here as soon as a source syncs.</EmptyState>
          ) : (
            <div className="tw">
              <table>
                <thead><tr><th>Source</th><th>Status</th><th>Result</th><th>When</th></tr></thead>
                <tbody>
                  {real.slice(0, 6).map((j) => (
                    <tr key={j.id}>
                      <td><b>{nameOf(j.pipeline_id)?.name ?? 'Deleted source'}</b></td>
                      <td><span className={`pill ${jobTone(j.status)}`}>{statusLabel(j.status)}</span></td>
                      <td className={j.error ? 'bad' : 'muted'}>{describeJob(j)}</td>
                      <td className="muted">{timeAgo(j.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <div className="card">
          <h3>
            Recent activity
            {canAudit && <button className="link" onClick={() => onOpen('activity')}>All activity</button>}
          </h3>
          {!canAudit ? (
            <p className="muted" style={{ margin: 0 }}>The activity log is visible to admins.</p>
          ) : audit === null ? (
            <SkeletonRows rows={3} />
          ) : audit.length === 0 ? (
            <EmptyState title="No activity yet">Changes to sources, keys and members appear here.</EmptyState>
          ) : (
            <ul className="feed">
              {audit.map((a) => (
                <li key={a.id}>
                  <span className="dot" />
                  <div>
                    {describeActor(a.actor, members)}: {describeAction(a.action).toLowerCase()}
                    <small>{timeAgo(a.created_at)}</small>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </>
  );
}
