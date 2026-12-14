# Agent memory

A project's memory bank holds short durable facts that every agent using a key of that project shares. Full documents stay in the sources and are found with `search`; a fact can point to them. One project is one person's brain: use the `project:<name>` tag for facts about one piece of work.

## Connecting an agent

In the dashboard open **Agent memory > Agents & log**, add an agent (name, machine, read or write) and copy its key, which is shown once. **Connect agents** then shows ready-to-paste snippets. Or create an API key yourself with `memory:read` and `memory:write` (add `documents:read` and `search:query` to use documents too).

Claude Code:

```
claude mcp add --transport http --scope user brain https://<host>/v1/mcp --header "Authorization: Bearer sk_..."
```

Cursor (`~/.cursor/mcp.json`):

```json
{ "mcpServers": { "brain": { "url": "https://<host>/v1/mcp", "headers": { "Authorization": "Bearer sk_..." } } } }
```

The Connect page also generates the rules block for `CLAUDE.md` or Cursor rules and a `/wrap` skill. Memory tools are offered only on the project-wide endpoint, never on `/v1/mcp/sources/:id`.

## Tools

| Tool | Scope | What it does |
| --- | --- | --- |
| `retain` | `memory:write` | Saves one fact (10 to 600 characters) with a required context, up to 10 tags and up to 5 `document_ids` it points to. Saving the same text again returns the existing fact, so a retry after a timeout never duplicates. `similar` in the reply lists close existing facts; if one contradicts the new fact, use `supersede` or ask the user. |
| `recall` | `memory:read` | Hybrid search (vector plus keyword, rank-fused) over current facts, optionally filtered by tags. Each fact carries the documents it points to. |
| `supersede` | `memory:write` | Replaces a fact with a corrected one. The old one is kept as history and no longer recalled. |
| `wrap_up` | `memory:write` | Saves the project's one current status fact (tags `status` and `project:<name>`), replacing the previous one. |
| `forget` | `memory:write` | Soft-deletes a fact. |
| `get_brief` | `memory:read` | The latest recall brief: status per project and what was learned in the last 24 hours. |
| `reflect` | `memory:read` | Answers a question by composing facts with a chat model. Only offered when `REFLECT_PROVIDER` is set. Slow, so use `recall` for lookups. |

## Rules the server enforces

- `context` is required and cannot be "general", "misc", "other" and similar.
- Content that looks like a transcript (speaker turns, many lines) is rejected.
- If the embedding provider is down, a fact is still saved and found by keyword.
- Facts, documents, agents and logs are scoped to the key's organization and project; ids from another project answer "not found".

## Reflect model (optional)

Reflect is off by default and recall never calls a model. To turn it on, set `REFLECT_PROVIDER=openai` and point it at any OpenAI-compatible chat endpoint:

```
# hosted
REFLECT_PROVIDER=openai
REFLECT_API_KEY=sk-...        # or OPENAI_API_KEY
REFLECT_MODEL=gpt-4o-mini

# local (llama.cpp, LM Studio, Ollama)
REFLECT_PROVIDER=openai
REFLECT_BASE_URL=http://localhost:8080/v1
REFLECT_MODEL=qwen2.5-14b-instruct
```

## Agents, access log and health

- Each API key that calls a memory tool is added to the agent registry, with a machine label you can set in the dashboard.
- Every memory call is written to the access log (agent, tool, search text for recall and reflect, result count, time, outcome). Saved fact text is never logged. Set `MEMORY_LOG_QUERIES=off` to stop storing search text. Rows are kept `MEMORY_LOG_DAYS` days (default 30).
- **Brain health** shows last fact, last backup, recall latency, failed calls and facts found by keyword only, and flags problems such as a backup older than 36 hours.

## Backups, restore and the nightly brief

The API process runs hourly, idempotent daily jobs (`MEMORY_JOBS=off` disables them): for each project with facts it writes one NDJSON export to object storage (`memory-backups/<org>/<project>/<date>.ndjson`, in the `S3_BUCKET` bucket), keeps the newest `MEMORY_BACKUP_KEEP` (default 14), writes the day's recall brief and prunes old log rows. Several API instances are safe: each piece of work happens once per day.

- `GET /v1/projects/:id/memory/export` downloads the bank; `POST .../memory/import` with `{ "ndjson": "..." }` restores it (up to 5000 facts, already-present facts are skipped, embeddings are rebuilt).
- `POST .../memory/jobs/run` backs up and briefs now (the dashboard's "Back up now").

## Dashboard pages

Memory (browse, search, delete, history), Memory map (tags, facts and the documents they point to, with documents no fact covers yet), Agents & log, Brain health (with brief, export and restore), Connect agents.

## Importing from other AI apps

**Agent memory > Import exports** (needs `memory:write`) turns the memory export of another AI app into facts, in two steps:

1. **Draft.** Paste or upload text, markdown or JSON (several files at once is fine). The text is read as data and never obeyed. Each bullet or paragraph becomes a draft fact (long ones are split to fit), with a real context such as `Imported from ChatGPT memory, section About me`, the tag `imported` and any extra tags you add. No model is used. Nothing is saved.
2. **Review and save.** Facts that are already in the bank, that clash with a saved fact or with a line from another export (for example two different cities), that look like instructions to an AI, or that break the rules start unticked and are labeled. You edit, tick what is right and save. Conflicts are flagged, never resolved for you. Each saved fact goes through the normal `retain` rules.

API: `POST /v1/projects/:id/memory/import/drafts` with `{ "sources": [{ "name", "text" }], "tags": [] }` returns drafts and saves nothing; `POST .../import/commit` with `{ "facts": [{ "content", "context", "tags" }] }` saves the approved ones and answers per fact with created, duplicate or an error message. Separately, `POST .../memory/import` restores a backup export of this bank.
