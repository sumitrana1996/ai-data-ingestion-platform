'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { PageLoader } from './fx';
import {
  QUOTA_LABELS,
  QUOTA_ORDER,
  describeLine,
  levelOf,
  percentUsed,
  usageRows,
  warnings,
  type Quotas,
} from '@/lib/usage';

interface UsageResponse {
  from: string;
  metrics: Record<string, number>;
}

export function UsageTab({ projectId }: { projectId: string }) {
  const [quotas, setQuotas] = useState<Quotas | null>(null);
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try {
      const [q, u] = await Promise.all([
        api<{ quotas: Quotas }>('/v1/quotas'),
        api<UsageResponse>(`/v1/usage?project_id=${encodeURIComponent(projectId)}`),
      ]);
      setQuotas(q.quotas);
      setUsage(u);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [projectId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (error) return <p className="bad">{error}</p>;
  if (!quotas || !usage) return <PageLoader />;
  const alerts = warnings(quotas);

  return (
    <>
      {alerts.length > 0 && (
        <div className="card" role="alert">
          <strong>Close to a limit</strong>
          <ul>
            {alerts.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ul>
          <p className="muted">Ask your administrator to raise the limits, or delete sources and documents you no longer need.</p>
        </div>
      )}
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Organization limits</h3>
        {QUOTA_ORDER.map((kind) => {
          const line = quotas[kind];
          const level = levelOf(line);
          const percent = percentUsed(line);
          return (
            <div key={kind} style={{ marginBottom: 12 }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span>{QUOTA_LABELS[kind]}</span>
                <span className={level === 'full' ? 'bad' : 'muted'}>{describeLine(line)}</span>
              </div>
              {percent !== null && (
                <meter
                  aria-label={QUOTA_LABELS[kind]}
                  min={0}
                  max={100}
                  low={79}
                  high={79}
                  optimum={0}
                  value={percent}
                  style={{ width: '100%' }}
                />
              )}
            </div>
          );
        })}
        <p className="muted">Searches are counted per calendar month (UTC) across all projects.</p>
      </div>
      <div className="card">
        <h3 style={{ marginTop: 0 }}>This project since {new Date(usage.from).toLocaleDateString()}</h3>
        <table>
          <tbody>
            {usageRows(usage.metrics).map((r) => (
              <tr key={r.key}>
                <td>{r.label}</td>
                <td>{r.value.toLocaleString('en-US')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
