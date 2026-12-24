# Notion database schema

The bridge mirrors each GitHub issue/PR into one row of a Notion database.
Create the database with the properties below before deploying.

**Property names are overridable** via the `NOTION_PROPERTIES_JSON`
environment variable (a JSON object mapping contract names to your actual
property names, e.g. `{"dueDate": "Due date", "state": "Status"}`). The table
below lists the default names from `DEFAULT_PROPERTIES` in `src/types.ts`.

## Properties

| Property (default name) | Notion type | Owner | Bridge writes it? |
| --- | --- | --- | --- |
| Name | Title | GitHub | Yes — issue/PR title |
| GitHub Key | Rich text | GitHub | Yes — idempotency key `owner/repo#type#number`; used to find the existing row |
| Repo | Rich text | GitHub | Yes — `owner/name` |
| Type | Select | GitHub | Yes — `issue` or `pull_request` |
| Number | Number | GitHub | Yes — issue/PR number |
| URL | URL | GitHub | Yes — github.com URL |
| State | Select | GitHub | Yes — `open`, `closed`, or `merged` |
| Labels | Multi-select | GitHub | Yes — label names |
| Assignees | Multi-select | GitHub | Yes — GitHub logins |
| Milestone | Select | GitHub | Yes — milestone title, cleared when null |
| Review | Select | GitHub | Yes, best-effort, PRs only — `approved`, `changes_requested`, `pending` |
| CI | Select | GitHub | Yes, best-effort, PRs only — `success`, `failure`, `pending` |
| GitHub Updated | Date | GitHub | Yes — from GitHub `updated_at` |
| Due | Date | **Notion** | **Never.** Read only, by the `today` MCP tool |

## Fields the bridge never touches

Any property not listed above is Notion-owned and is never written or cleared
by the bridge. Typical examples:

| Property | Notion type | Owner |
| --- | --- | --- |
| Due | Date | Notion (personal planning) |
| Priority | Select | Notion |
| Project | Select / Relation | Notion |
| Notes | Rich text | Notion |

Because the bridge only ever writes the GitHub-owned properties listed above,
you can add any personal planning properties you like; sync will not disturb
them. Conversely, editing a GitHub-owned property in Notion has no effect on
GitHub — it will be overwritten on the next sync (one-way sync by design).

## Notes

- Select and multi-select **options are created automatically** by Notion when
  the bridge writes a new value (new label, assignee, or milestone); no manual
  option setup is needed.
- If the `Due` property does not exist, the `today` MCP tool fails with the
  Notion API validation error, surfaced to the caller.
- The `GitHub Key` property must be unique per row in practice; it is what
  makes syncs idempotent (re-delivered webhooks update instead of duplicating).
