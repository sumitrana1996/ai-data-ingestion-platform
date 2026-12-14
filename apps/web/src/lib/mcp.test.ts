import { describe, expect, it } from 'vitest';
import { clientConfig, mcpUrl, serverName } from './mcp';

describe('mcp helpers', () => {
  it('builds project and connector URLs without doubled slashes', () => {
    expect(mcpUrl('https://api.example.com/')).toBe('https://api.example.com/v1/mcp');
    expect(mcpUrl('https://api.example.com', 'abc')).toBe('https://api.example.com/v1/mcp/sources/abc');
  });

  it('makes a safe server name', () => {
    expect(serverName('Support Docs!')).toBe('ingest-support-docs');
    expect(serverName('')).toBe('ingest-all');
  });

  it('renders a config with a bearer placeholder, never a real key', () => {
    const cfg = JSON.parse(clientConfig('https://x/v1/mcp', 'ingest-all'));
    expect(cfg.mcpServers['ingest-all']).toEqual({ url: 'https://x/v1/mcp', headers: { Authorization: 'Bearer sk_YOUR_API_KEY' } });
  });
});
