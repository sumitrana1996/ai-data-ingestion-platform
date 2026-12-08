import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeEmbeddingProvider, OpenAIEmbeddingProvider } from './embedding-provider.js';

describe('FakeEmbeddingProvider', () => {
  const p = new FakeEmbeddingProvider(32);
  it('is deterministic and unit length', async () => {
    const [a, b] = await p.embed(['hello world', 'hello world']);
    expect(a).toEqual(b);
    expect(a).toHaveLength(32);
    expect(Math.hypot(...a!)).toBeCloseTo(1, 5);
  });
  it('places similar text closer than unrelated text', async () => {
    const [q, near, far] = await p.embed(['refund policy', 'refund policy details', 'parking garage hours']);
    const dot = (x: number[], y: number[]) => x.reduce((s, v, i) => s + v * y[i]!, 0);
    expect(dot(q!, near!)).toBeGreaterThan(dot(q!, far!));
  });
});

describe('OpenAIEmbeddingProvider', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('returns vectors in input order', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }] }))));
    const p = new OpenAIEmbeddingProvider('k', 'm', 1);
    expect(await p.embed(['a', 'b'])).toEqual([[1], [2]]);
  });
  it('maps failures to a 503 embedding_unavailable error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('no', { status: 500 })));
    await expect(new OpenAIEmbeddingProvider('k', 'm', 1).embed(['a'])).rejects.toMatchObject({ status: 503, code: 'embedding_unavailable' });
  });
  it('maps network errors the same way', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom')));
    await expect(new OpenAIEmbeddingProvider('k', 'm', 1).embed(['a'])).rejects.toMatchObject({ status: 503 });
  });
});
