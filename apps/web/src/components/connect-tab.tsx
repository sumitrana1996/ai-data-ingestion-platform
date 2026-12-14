'use client';

import { useState } from 'react';
import { brainServerName, brainUrl, claudeCodeCommand, cursorConfig, rulesBlock, wrapSkill } from '@/lib/memory-connect';

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'https://YOUR_API_HOST';

export function ConnectTab({ projectId }: { projectId: string }) {
  const [label, setLabel] = useState('brain');
  const [copied, setCopied] = useState('');
  const name = brainServerName(label);
  const url = brainUrl(API_BASE);

  async function copy(id: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopied(id);
    setTimeout(() => setCopied(''), 1500);
  }
  const block = (id: string, title: string, hint: string, text: string) => (
    <div className="card" key={id}>
      <h4 style={{ marginTop: 0 }}>{title}</h4>
      <p className="muted">{hint}</p>
      <pre style={{ whiteSpace: 'pre-wrap' }}>{text}</pre>
      <button onClick={() => void copy(id, text)}>{copied === id ? 'Copied' : 'Copy'}</button>
    </div>
  );

  return (
    <>
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Connect agents</h3>
        <p className="muted">
          One agent key per agent and machine, created under Agents &amp; log (project <code>{projectId.slice(0, 8)}</code>). Claude Code and Cursor are tested; other MCP clients that support HTTP and a bearer header work the same way.
        </p>
        <div className="row">
          <label htmlFor="brain-name">Name of your brain</label>
          <input id="brain-name" value={label} onChange={(e) => setLabel(e.target.value)} />
          <span className="muted">Server name: <code>{name}</code></span>
        </div>
      </div>
      {block('claude', '1. Claude Code', 'Run once on each machine. Replace the key with the one shown when you create the agent.', claudeCodeCommand(name, url))}
      {block('cursor', '2. Cursor', 'Put this in ~/.cursor/mcp.json (or the project .cursor/mcp.json).', cursorConfig(name, url))}
      {block('rules', '3. Rules for every agent', 'Paste into ~/.claude/CLAUDE.md, or into Cursor rules. These are the habits that keep the bank clean.', rulesBlock(name))}
      {block('wrap', '4. The /wrap skill (Claude Code)', 'Save as ~/.claude/skills/wrap/SKILL.md. Saying "wrap up" then saves one status fact.', wrapSkill(name))}
    </>
  );
}
