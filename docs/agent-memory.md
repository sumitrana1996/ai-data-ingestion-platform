# Agent memory (phase 1)

A project's memory bank holds short durable facts that every agent using a key of that project shares. Full documents stay in the sources and are found with `search`. One project is one person's brain; use the `project:<name>` tag for facts about one piece of work.

## Connecting an agent

Create an API key with the `memory:read` and `memory:write` scopes (add `documents:read` and `search:query` to use documents too), then point the agent at `POST /v1/mcp` with the key as a bearer token. Claude Code:

```
claude mcp add --transport http --scope user brain https://<host>/v1/mcp --header "Authorization: Bearer sk_..."
```

Cursor (`~/.cursor/mcp.json`):

```json
{ "mcpServers": { "brain": { "url": "https://<host>/v1/mcp", "headers": { "Authorization": "Bearer sk_..." } } } }
```

Memory tools are offered only on the project-wide endpoint, never on `/v1/mcp/sources/:id`.

## Tools

| Tool | Scope | What it does |
| --- | --- | --- |
| `retain` | `memory:write` | Saves one fact (10 to 600 characters) with a required context and up to 10 tags. Saving the same text again returns the existing fact, so a retry after a timeout never duplicates. The reply lists similar existing facts in `similar`; if one contradicts the new fact, `forget` the old one or ask the user. |
| `recall` | `memory:read` | Hybrid search (vector plus full text, rank-fused) over the project's facts, optionally filtered by tags. |
| `forget` | `memory:write` | Soft-deletes a fact by id. A deleted fact can be saved again. |

## Rules the server enforces

- `context` is required and cannot be "general", "misc", "other" and similar.
- Content that looks like a transcript (speaker turns, many lines) is rejected.
- If the embedding provider is down, a fact is still saved and found by keyword.
- Facts are scoped to the key's organization and project; ids from another project answer "not found".

Not in this phase: agent registry, access log, dashboard pages, document links, `supersede`, `wrap_up`, `reflect` (no LLM), backups and the nightly brief.
