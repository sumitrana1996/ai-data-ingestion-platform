import { auth } from '@clerk/nextjs/server';
import { buildUpstreamUrl, requestHeaders, responseHeaders } from '@/lib/proxy';

export const dynamic = 'force-dynamic';

const API_URL = process.env.API_URL ?? 'http://localhost:3000';

/**
 * Forwards dashboard calls to the API with the signed-in user's Clerk session token, so the browser
 * never needs CORS access to the API and the token never leaves the server's request path.
 */
async function forward(request: Request, { params }: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const { getToken, userId } = await auth();
  const token = userId ? await getToken() : null;
  if (!token) return Response.json({ error: { code: 'unauthorized', message: 'Sign in required' } }, { status: 401 });

  const { path } = await params;
  const url = buildUpstreamUrl(API_URL, path, new URL(request.url).search);
  if (!url) return Response.json({ error: { code: 'not_found', message: 'Unknown path' } }, { status: 404 });

  const headers = requestHeaders(request.headers);
  headers.set('authorization', `Bearer ${token}`);
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const upstream = await fetch(url, {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    // Required by Node's fetch when streaming a request body.
    ...(hasBody ? { duplex: 'half' } : {}),
    redirect: 'manual',
  } as RequestInit).catch(() => null);
  if (!upstream) return Response.json({ error: { code: 'api_unreachable', message: 'API is unreachable' } }, { status: 502 });
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders(upstream.headers) });
}

export { forward as GET, forward as POST, forward as PUT, forward as PATCH, forward as DELETE };
