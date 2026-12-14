/** Helpers for the MCP endpoints the API serves (see apps/api/src/mcp). */

export function mcpUrl(apiBase: string, sourceId?: string): string {
  const base = apiBase.replace(/\/+$/, '');
  return sourceId ? `${base}/v1/mcp/sources/${sourceId}` : `${base}/v1/mcp`;
}

/** Slug used as the server name in a client config, e.g. "ingest-support-docs". */
export function serverName(label: string): string {
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `ingest-${slug || 'all'}`;
}

/**
 * A client config snippet in the `mcpServers` shape used by Claude Desktop (via mcp-remote), Cursor and
 * most other clients. The key is a placeholder: the real one is shown only once, when it is created.
 */
export function clientConfig(url: string, name: string, apiKey = 'sk_YOUR_API_KEY'): string {
  return JSON.stringify(
    { mcpServers: { [name]: { url, headers: { Authorization: `Bearer ${apiKey}` } } } },
    null,
    2,
  );
}
