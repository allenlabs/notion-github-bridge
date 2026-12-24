# notion-github-bridge

Real-time, one-way **GitHub → Notion** sync bridge: a Cloudflare Worker that
receives GitHub webhooks and mirrors issues and pull requests into a Notion
database, plus a stdio **MCP server** that exposes the same sync as explicit
tools for AI clients.

GitHub stays the single source of truth for issue/PR data. Notion stays the
single source of truth for your personal planning fields. The bridge only
copies GitHub-owned fields into Notion, and only ever writes when a webhook
arrives or an MCP tool is explicitly called.

## Why

Notion's native GitHub sync integration requires the Notion **Business plan**.
This bridge is self-hosted on Cloudflare's free tier, keeps GitHub as the
source of truth, and gives you MCP tools on top — without paying for a plan.

## Source-of-truth split

| Field | Owner | Bridge behavior |
| --- | --- | --- |
| Title, state (open/closed/merged), labels, assignees, milestone, URL, number, repo, type | **GitHub** | Written into the Notion row on every sync; edits made in Notion are overwritten |
| Review state, CI state, last-updated time | **GitHub** | Written best-effort (depends on token scopes) |
| Priority, due date, project, personal notes | **Notion** | **Never written or cleared** by the bridge |

## Architecture

```text
 GitHub                         Cloudflare Worker                Notion
 ┌──────────┐   webhook       ┌───────────────────┐   API     ┌──────────────────┐
 │ issues,  │ ──────────────▶ │ src/worker.ts     │ ────────▶ │ database         │
 │ PRs,     │  (HMAC-signed)  │ POST /webhook     │           │ (one row per     │
 │ reviews  │ ◀────────────── │ POST /reconcile   │ ◀──────── │  issue/PR)       │
 └──────────┘   list APIs     │ (bearer secret)   │  query    └──────────────────┘
                              └─────────┬─────────┘
                                        │
 MCP client ◀── stdio JSON-RPC ── src/mcp-server.ts ──▶ src/mcp.ts tools
 (Claude, etc.)                            │                    │
                                           ▼                    ▼
                                      GitHub API ◀────────▶ Notion API
                                      (writes ONLY on explicit tool calls)
```

- `src/worker.ts` — webhook receiver + `/reconcile` endpoint (Cloudflare Worker).
- `src/github.ts` / `src/notion.ts` — GitHub and Notion API clients shared by
  the Worker and the MCP tools.
- `src/mcp.ts` / `src/mcp-server.ts` — MCP tool definitions and the stdio server.

## Notion database schema

Create a Notion database with these properties (full details, including which
fields the bridge never touches, in [docs/notion-schema.md](docs/notion-schema.md)):

| Property | Type | Owner |
| --- | --- | --- |
| Name | Title | GitHub |
| GitHub Key | Rich text | GitHub |
| Repo | Rich text | GitHub |
| Type | Select (`issue`, `pull_request`) | GitHub |
| Number | Number | GitHub |
| URL | URL | GitHub |
| State | Select (`open`, `closed`, `merged`) | GitHub |
| Labels | Multi-select | GitHub |
| Assignees | Multi-select | GitHub |
| Milestone | Select | GitHub |
| Review | Select (`approved`, `changes_requested`, `pending`) | GitHub |
| CI | Select (`success`, `failure`, `pending`) | GitHub |
| GitHub Updated | Date | GitHub |
| Due | Date | **Notion** (read by the `today` tool, never written) |
| Priority, Project, Notes | any | **Notion** (never touched) |

Property names are overridable via the `NOTION_PROPERTIES_JSON` env var.

## Setup

1. **Create a Notion integration.** Go to https://www.notion.so/my-integrations,
   create a new internal integration, and copy its token. Open your database,
   share it with the integration (Share → invite your integration), and copy
   the database ID (from the database URL).
2. **Create the database schema** from the table above (or
   [docs/notion-schema.md](docs/notion-schema.md)).
3. **Authenticate Wrangler** (once per machine): `npx wrangler login`, or set
   the `CLOUDFLARE_API_TOKEN` environment variable.
4. **Set Worker secrets** (never commit these):

   ```sh
   wrangler secret put NOTION_TOKEN
   wrangler secret put NOTION_DATABASE_ID
   wrangler secret put GITHUB_WEBHOOK_SECRET   # generate: openssl rand -hex 32
   # optional:
   wrangler secret put GITHUB_TOKEN            # fine-grained PAT, see Security
   wrangler secret put RECONCILE_SECRET        # defaults to GITHUB_WEBHOOK_SECRET
   ```

   Optional non-secret vars go in `wrangler.toml` `[vars]`: `GITHUB_REPOS`
   (comma-separated `owner/name` list used by reconciliation) and
   `NOTION_PROPERTIES_JSON` (property-name overrides).
5. **Deploy:**

   ```sh
   npm install
   npm run deploy
   ```

6. **Create the GitHub webhook.** In the repository: Settings → Webhooks →
   Add webhook:
   - Payload URL: `https://<your-worker>.<subdomain>.workers.dev/webhook`
   - Content type: `application/json`
   - Secret: the same value as `GITHUB_WEBHOOK_SECRET`
   - Events: **Issues**, **Pull requests**, **Pull request reviews**

## Reconciliation

Webhooks can be missed (downtime, deleted hooks). `POST /reconcile` re-lists
everything from the GitHub side and upserts it into Notion:

```sh
curl -X POST https://<your-worker>.<subdomain>.workers.dev/reconcile \
  -H "Authorization: Bearer $RECONCILE_SECRET"
```

It reconciles the repos listed in `GITHUB_REPOS`. Set `GITHUB_TOKEN` to
reconcile private repositories (and to avoid unauthenticated rate limits on
public ones); without it, only public repos can be listed. Run it on a
schedule — for example a [Cloudflare cron trigger](https://developers.cloudflare.com/workers/configuration/crons/)
or any external scheduler (a GitHub Actions `schedule` workflow works well) —
to catch anything webhooks missed.

## MCP server

The repo also ships a stdio [MCP](https://modelcontextprotocol.io) server with
no runtime dependencies:

```sh
NOTION_TOKEN=... NOTION_DATABASE_ID=... GITHUB_WEBHOOK_SECRET=... \
  node src/mcp-server.ts        # or: npm run mcp
```

It reads newline-delimited JSON-RPC 2.0 from stdin and writes responses to
stdout. Point your MCP client at this command. Configuration comes from the
same environment variables as the Worker (see `.dev.vars.example`).

Tools:

| Tool | Args | What it does |
| --- | --- | --- |
| `sync_github_item` | `repo`, `type`, `number` | Fetch a GitHub issue/PR and upsert its Notion row |
| `create_github_issue_from_notion_task` | `page_id`, `repo` | Create a GitHub issue from a Notion page title, then link that page to the new issue (requires `GITHUB_TOKEN`) |
| `link_notion_task_to_github` | `page_id`, `repo`, `type`, `number` | Write a GitHub item's fields onto a specific Notion page |
| `search_work` | `query` | Search synced rows by title (read-only) |
| `today` | — | List rows whose Notion-owned Due date is today, UTC (read-only) |

**Explicit-write rule:** Notion and GitHub writes happen **only** through
explicit tool calls. There is no background Notion → GitHub sync; the bridge
never creates or modifies GitHub issues/PRs on its own.

## Security

- **Webhook verification:** every webhook is verified with HMAC-SHA256
  (`X-Hub-Signature-256`) against `GITHUB_WEBHOOK_SECRET` before any processing.
- **Secrets stay secret:** tokens and secrets live only in Worker secrets
  (`wrangler secret put`) or local env (`.dev.vars`, gitignored). Never commit
  them; `.dev.vars.example` contains placeholders only.
- **Least-privilege tokens:** use a GitHub fine-grained PAT scoped to only the
  repos you bridge, with only the permissions needed (issues read/write where
  the MCP write tools are used; read-only otherwise). The Notion integration
  token must be scoped to **only the shared database** — share no other pages
  with it.
- **`/reconcile`** is protected by a bearer secret (`RECONCILE_SECRET`,
  falling back to `GITHUB_WEBHOOK_SECRET`).

## Limitations

- **One-way by design.** GitHub → Notion only. Notion edits to GitHub-owned
  fields are overwritten on the next sync; the bridge never pushes Notion
  changes back to GitHub (except via the explicit MCP write tools).
- **Merged state** comes from the list endpoint during reconciliation;
  real-time updates arrive via webhooks.
- **Review/CI state is best-effort** — it depends on token scopes and API
  availability and may lag or be absent.
- **Select option creation is automatic in Notion**: new labels, assignees, or
  milestones appear as new select/multi-select options without manual setup.

## Development

```sh
npm install
npm test           # node:test unit tests (mocked fetch, no network)
npm run typecheck  # tsc --noEmit
npm run mcp        # run the MCP server over stdio
npm run dev        # local Worker dev server (wrangler)
npm run deploy     # deploy the Worker
```

For `npm run dev`, first `cp .dev.vars.example .dev.vars` and fill in local
values (`.dev.vars` is gitignored).

Requires Node.js >= 22.18 (tests and the MCP server run TypeScript directly
via unflagged type stripping; source uses erasable syntax only). No runtime
dependencies.

## License

MIT © Allen Labs — see [LICENSE](LICENSE).
