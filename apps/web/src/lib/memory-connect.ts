/** Text the dashboard hands to people so they can connect agents to the memory bank. */

export interface BrainNames {
  /** What the person calls the brain, used as the MCP server name. */
  brain: string;
  /** Names of the projects the agents work on are tagged project:<name> in the bank. */
  apiBase: string;
}

export function brainServerName(label: string): string {
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'brain';
}

export function brainUrl(apiBase: string): string {
  return `${apiBase.replace(/\/+$/, '')}/v1/mcp`;
}

export function claudeCodeCommand(name: string, url: string, apiKey = 'sk_YOUR_AGENT_KEY'): string {
  return `claude mcp add --transport http --scope user ${name} ${url} --header "Authorization: Bearer ${apiKey}"`;
}

/** The same `mcpServers` shape works for Cursor and Claude Desktop (through mcp-remote). */
export function cursorConfig(name: string, url: string, apiKey = 'sk_YOUR_AGENT_KEY'): string {
  return JSON.stringify({ mcpServers: { [name]: { url, headers: { Authorization: `Bearer ${apiKey}` } } } }, null, 2);
}

/** The rules block for an agent's global instructions file (CLAUDE.md, Cursor rules). */
export function rulesBlock(name: string): string {
  return `# My AI brain
Shared memory is the "${name}" MCP server. Every agent on every machine shares this one bank.
- At the start of a session, call get_brief, then recall what you need. Open only the documents recall points to (get_document). Never load everything.
- Before saying something is unknown, call recall.
- Retain only durable facts, two to four sentences, with a real context (never "general"). Tag project facts project:<name>. Never retain transcripts.
- If a retain times out, call recall before retrying. Saving the same fact twice returns the existing one.
- If recall, your own memory and I disagree, ask me. Use supersede only after I confirm which is right. Never reconcile silently.
- If the ${name} server is unreachable, say so. Do not save to any other memory.
- Use recall for lookups. Use reflect only when you need a composed answer, because it is slow.
- When I say "wrap up", follow the /wrap skill: call wrap_up with one status fact for the project, update the project note if something durable changed, and report in three lines.
`;
}

/** A /wrap skill file for Claude Code (~/.claude/skills/wrap/SKILL.md). */
export function wrapSkill(name: string): string {
  return `---
name: wrap
description: Wrap up a work session by saving one status fact to the shared memory bank. Use when the user says "wrap up".
---

1. Work out the project name (the folder name of the repository, lowercase).
2. Write one status fact of two to four sentences: what is done, what is in progress, what is next, and any gotcha. No transcript.
3. Call wrap_up on the "${name}" MCP server with project and status. It replaces the project's previous status fact.
4. If something durable changed (a decision, a new way to run it), also call retain with a real context and the tag project:<name>.
5. Report in three lines: what was saved, what it replaced, anything still open.
`;
}
