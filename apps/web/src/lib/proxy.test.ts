import { describe, expect, it } from 'vitest';
import { buildUpstreamUrl, requestHeaders, responseHeaders } from './proxy';

describe('buildUpstreamUrl', () => {
  it('builds the upstream URL and keeps the query string', () => {
    expect(buildUpstreamUrl('http://api:3000/', ['v1', 'documents'], '?limit=5')?.href).toBe('http://api:3000/v1/documents?limit=5');
  });
  it('encodes path segments', () => {
    expect(buildUpstreamUrl('http://api', ['v1', 'sources', 'a b'], '')?.pathname).toBe('/v1/sources/a%20b');
  });
  it.each([[[]], [['health']], [['v1', '..', 'admin']], [['v1', '']], [['v1', 'a/b']], [['v1', 'a\\b']]])(
    'refuses %j',
    (segments) => expect(buildUpstreamUrl('http://api', segments, '')).toBeNull(),
  );
});

describe('header filtering', () => {
  it('forwards only allowed request headers (never cookies or authorization)', () => {
    const h = requestHeaders(new Headers({ cookie: 'a=b', authorization: 'x', 'content-type': 'application/json' }));
    expect([...h.keys()]).toEqual(['content-type']);
  });
  it('forwards only allowed response headers', () => {
    const h = responseHeaders(new Headers({ 'set-cookie': 'a=b', 'x-request-id': 'req_1' }));
    expect([...h.keys()]).toEqual(['x-request-id']);
  });
});
