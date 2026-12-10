#!/usr/bin/env node
// Simple search load test: node scripts/load-search.mjs <api-url> <api-key> [concurrency=10] [seconds=20] ["query"]
// Reports throughput, error counts and latency percentiles. Point it at staging, never at production data you cannot
// afford to slow down. Searches count toward usage and are subject to the API's rate limit (120/min per key), so
// raise the limit for the run or expect 429s to show up in the output.
const [apiUrl, key, c = '10', s = '20', query = 'refund policy'] = process.argv.slice(2);
if (!apiUrl || !key) {
  console.error('usage: load-search.mjs <api-url> <api-key> [concurrency] [seconds] [query]');
  process.exit(2);
}
const concurrency = Number(c);
const deadline = Date.now() + Number(s) * 1000;
const latencies = [];
const statuses = new Map();

async function worker() {
  while (Date.now() < deadline) {
    const start = performance.now();
    let status = 'network_error';
    try {
      const res = await fetch(`${apiUrl.replace(/\/$/, '')}/v1/search`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query, top_k: 5 }),
      });
      status = String(res.status);
      await res.arrayBuffer();
    } catch {}
    latencies.push(performance.now() - start);
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
  }
}

const started = performance.now();
await Promise.all(Array.from({ length: concurrency }, worker));
const elapsed = (performance.now() - started) / 1000;
latencies.sort((a, b) => a - b);
const pct = (p) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))]?.toFixed(0);
console.log(`requests: ${latencies.length} in ${elapsed.toFixed(1)}s (${(latencies.length / elapsed).toFixed(1)}/s)`);
console.log(`status counts: ${JSON.stringify(Object.fromEntries(statuses))}`);
console.log(`latency ms  p50=${pct(50)} p95=${pct(95)} p99=${pct(99)} max=${latencies.at(-1)?.toFixed(0)}`);
