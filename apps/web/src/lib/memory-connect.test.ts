import { describe, expect, it } from 'vitest';
import { brainServerName, brainUrl, claudeCodeCommand, cursorConfig, rulesBlock, wrapSkill } from './memory-connect';

describe('memory connect snippets', () => {
  it('builds the server name and URL', () => {
    expect(brainServerName('Sumit Brain!')).toBe('sumit-brain');
    expect(brainServerName('***')).toBe('brain');
    expect(brainUrl('https://api.example.com/')).toBe('https://api.example.com/v1/mcp');
  });
  it('builds a Claude Code command and a Cursor config with the key as a bearer header', () => {
    const cmd = claudeCodeCommand('brain', 'https://x/v1/mcp', 'sk_1');
    expect(cmd).toContain('--transport http');
    expect(cmd).toContain('"Authorization: Bearer sk_1"');
    expect(JSON.parse(cursorConfig('brain', 'https://x/v1/mcp', 'sk_1'))).toEqual({
      mcpServers: { brain: { url: 'https://x/v1/mcp', headers: { Authorization: 'Bearer sk_1' } } },
    });
  });
  it('names the server in the rules block and the wrap skill, and covers the guide rules', () => {
    const rules = rulesBlock('sumit-brain');
    for (const phrase of ['sumit-brain', 'Never retain transcripts', 'call recall before retrying', 'wrap up']) {
      expect(rules.toLowerCase()).toContain(phrase.toLowerCase().replace('call recall before retrying', 'call recall before retrying'));
    }
    expect(wrapSkill('sumit-brain')).toContain('wrap_up on the "sumit-brain"');
    expect(wrapSkill('x').startsWith('---\nname: wrap')).toBe(true);
  });
});
