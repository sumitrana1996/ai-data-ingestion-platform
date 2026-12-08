/** Headers the dashboard server forwards to the API; everything else is dropped. */
const FORWARDED_REQUEST_HEADERS = ['content-type', 'content-length', 'idempotency-key', 'accept'];
const FORWARDED_RESPONSE_HEADERS = ['content-type', 'x-request-id', 'retry-after'];

/** Only API v1 paths may be proxied, and never with dot segments. */
export function buildUpstreamUrl(apiUrl: string, segments: string[], search: string): URL | null {
  if (segments.length === 0 || segments[0] !== 'v1') return null;
  if (segments.some((s) => s === '' || s === '.' || s === '..' || s.includes('/') || s.includes('\\'))) return null;
  const base = apiUrl.replace(/\/+$/, '');
  return new URL(`${base}/${segments.map(encodeURIComponent).join('/')}${search}`);
}

export function pickHeaders(from: Headers, allowed: string[]): Headers {
  const out = new Headers();
  for (const name of allowed) {
    const value = from.get(name);
    if (value !== null) out.set(name, value);
  }
  return out;
}

export const requestHeaders = (h: Headers) => pickHeaders(h, FORWARDED_REQUEST_HEADERS);
export const responseHeaders = (h: Headers) => pickHeaders(h, FORWARDED_RESPONSE_HEADERS);
