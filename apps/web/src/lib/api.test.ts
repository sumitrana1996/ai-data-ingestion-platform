import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, formatBytes, post } from './api';

afterEach(() => vi.unstubAllGlobals());

describe('api', () => {
  it('returns parsed JSON and calls the proxy path', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: 1 })));
    vi.stubGlobal('fetch', fetchMock);
    expect(await api('/v1/projects')).toEqual({ ok: 1 });
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/proxy/v1/projects');
  });
  it('throws ApiError with the API error code and message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify({ error: { code: 'not_found', message: 'nope' } }), { status: 404 })));
    await expect(api('/v1/x')).rejects.toMatchObject({ status: 404, code: 'not_found', message: 'nope' });
    await expect(api('/v1/x')).rejects.toBeInstanceOf(ApiError);
  });
  it('survives non-JSON error bodies', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>', { status: 502 })));
    await expect(api('/v1/x')).rejects.toMatchObject({ status: 502, code: 'error' });
  });
  it('post sends a JSON body with a content type', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    await post('/v1/search', { query: 'a' });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
  });
});

describe('formatBytes', () => {
  it.each([[500, '500 B'], [2048, '2.0 KB'], [5 * 1024 * 1024, '5.0 MB']])('%d -> %s', (n, s) => expect(formatBytes(n)).toBe(s));
});
