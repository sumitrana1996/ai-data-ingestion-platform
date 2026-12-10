import type { INestApplication } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { startApp } from './helpers.js';

const TOKEN = 'metrics-token-0123456789';
const dir = fileURLToPath(new URL('../../../deploy/monitoring/', import.meta.url));
const read = (name: string) => readFileSync(dir + name, 'utf8');

let app: INestApplication;
let exposed: string;

beforeAll(async () => {
  const started = await startApp({ METRICS_TOKEN: TOKEN });
  app = started.app;
  // Touch the search route so its histogram series exist in the scrape.
  exposed = (await started.http.get('/metrics').set('Authorization', `Bearer ${TOKEN}`)).text;
});
afterAll(async () => {
  await app?.close();
});

/** Metric names a PromQL expression uses, with histogram suffixes folded into the base name. */
function metricsIn(expr: string): string[] {
  const names = expr.match(/\bingest_[a-z_]+/g) ?? [];
  return [...new Set(names.map((n) => n.replace(/_(bucket|count|sum)$/, '')))];
}

function declared(name: string): boolean {
  return exposed.includes(`# TYPE ${name} `);
}

describe('alert rules', () => {
  const doc = parse(read('prometheus-alerts.yml')) as {
    groups: { name: string; rules: { alert: string; expr: string; for: string; labels: { severity: string }; annotations: Record<string, string> }[] }[];
  };
  const rules = doc.groups.flatMap((g) => g.rules);

  it('has well-formed rules with a severity, a duration and human text', () => {
    expect(rules.length).toBeGreaterThanOrEqual(8);
    expect(new Set(rules.map((r) => r.alert)).size).toBe(rules.length);
    for (const r of rules) {
      expect(r.expr.trim(), r.alert).not.toBe('');
      expect(['warning', 'critical'], r.alert).toContain(r.labels.severity);
      expect(r.for, r.alert).toMatch(/^\d+[smh]$/);
      expect(r.annotations['summary'], r.alert).toBeTruthy();
      expect(r.annotations['description'], r.alert).toBeTruthy();
    }
  });

  it('only uses metrics that the API really exposes', () => {
    for (const r of rules) {
      for (const name of metricsIn(r.expr)) expect(declared(name), `${r.alert} uses ${name}`).toBe(true);
    }
  });

  it('covers queue depth, job failures and search latency', () => {
    const text = rules.map((r) => r.expr).join('\n');
    expect(text).toContain('ingest_oldest_queued_job_age_seconds');
    expect(text).toContain('ingest_jobs_finished_last_hour');
    expect(text).toContain('route="/v1/search"');
  });
});

describe('dashboard', () => {
  const dash = JSON.parse(read('grafana-dashboard.json')) as {
    uid: string;
    panels: { id: number; title: string; targets: { expr: string }[] }[];
  };

  it('has unique panels that only query metrics the API exposes', () => {
    expect(dash.uid).toBe('ingest-platform');
    expect(new Set(dash.panels.map((p) => p.id)).size).toBe(dash.panels.length);
    for (const p of dash.panels) {
      expect(p.targets.length, p.title).toBeGreaterThan(0);
      for (const t of p.targets) for (const name of metricsIn(t.expr)) expect(declared(name), `${p.title} uses ${name}`).toBe(true);
    }
  });
});

describe('scrape example', () => {
  it('is valid YAML pointing at the metrics path with a bearer token', () => {
    const doc = parse(read('prometheus-scrape.example.yml')) as {
      scrape_configs: { job_name: string; metrics_path: string; authorization: { type: string } }[];
    };
    expect(doc.scrape_configs[0]).toMatchObject({ job_name: 'ingest-api', metrics_path: '/metrics', authorization: { type: 'Bearer' } });
  });
});
