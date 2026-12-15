# Source permissions

Every source has a visibility:

- `project` (default): everyone in the project can retrieve it.
- `restricted`: only organization owners and admins, plus the members listed for that source.

API keys (MCP agents, applications) are not people, so they only ever see `project` sources.

The rule lives in one place, `apps/api/src/sources/source-access.ts`, and is applied in the query itself (SQL for hybrid search, Prisma filters elsewhere), never after the fact. It covers search, chat answers and their citations, documents, sources, jobs, the memory map and fact links, and every MCP tool, including the per-source endpoints. A source the caller cannot see answers 404, the same as one that does not exist. `SearchService.search` requires a `viewer`, so a new caller cannot skip the check.

## Managing access (owners and admins, dashboard sessions only)

- `GET /v1/sources/:id/access` returns `{ visibility, members }`.
- `PUT /v1/sources/:id/access` with `{ "visibility": "restricted", "member_ids": ["<user id>"] }` replaces the setting. Member ids come from `GET /v1/members`. Switching to `project` clears the list. Each change is audited as `source.access.update`.

## Known limits

- A memory fact keeps its text even if it was written from a source that was restricted later; only its links to restricted documents are hidden.
- Sources are created as `project`; set access right after creating one that must stay private.
