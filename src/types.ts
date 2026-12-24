// Shared contract for the whole bridge. Fixed first so the Worker core and
// the MCP tools can be built in parallel against the same data shape.
//
// Source-of-truth split:
// - GitHub owns issue/PR fields (everything in GitHubItem). The bridge writes
//   only these fields into Notion.
// - Notion owns personal planning fields (priority, due date, project,
//   personal notes). The bridge never writes or clears them.

export type ItemType = "issue" | "pull_request";
export type ItemState = "open" | "closed" | "merged";

export interface GitHubItem {
  /** Idempotency key: `${repo}#${type}#${number}`, e.g. "allenlabs/x#issue#3". */
  key: string;
  /** "owner/name" */
  repo: string;
  type: ItemType;
  number: number;
  title: string;
  url: string;
  state: ItemState;
  labels: string[];
  assignees: string[];
  milestone: string | null;
  /** PRs only, when known: "approved" | "changes_requested" | "pending" | null */
  reviewState: string | null;
  /** PRs only, when known: "success" | "failure" | "pending" | null */
  ciState: string | null;
  /** ISO 8601, from GitHub `updated_at`. */
  updatedAt: string;
}

export function itemKey(repo: string, type: ItemType, number: number): string {
  return `${repo}#${type}#${number}`;
}

/** Notion database property names. All configurable; these are the defaults. */
export interface PropertyNames {
  title: string;
  key: string;
  repo: string;
  type: string;
  number: string;
  url: string;
  state: string;
  labels: string;
  assignees: string;
  milestone: string;
  reviewState: string;
  ciState: string;
  updatedAt: string;
  /** Notion-owned, read-only for the bridge (used by the `today` MCP tool). */
  dueDate: string;
}

export const DEFAULT_PROPERTIES: PropertyNames = {
  title: "Name",
  key: "GitHub Key",
  repo: "Repo",
  type: "Type",
  number: "Number",
  url: "URL",
  state: "State",
  labels: "Labels",
  assignees: "Assignees",
  milestone: "Milestone",
  reviewState: "Review",
  ciState: "CI",
  updatedAt: "GitHub Updated",
  dueDate: "Due",
};

export interface BridgeConfig {
  notionToken: string;
  notionDatabaseId: string;
  /** Optional; needed for reconciliation, review/CI lookup, and MCP writes. */
  githubToken: string | null;
  webhookSecret: string;
  /** Bearer secret for POST /reconcile. Falls back to webhookSecret. */
  reconcileSecret: string;
  /** Optional; when set, requests must carry X-Gateway-Secret (gateway-only access). */
  gatewaySecret?: string | null;
  /** Repos to reconcile, "owner/name". Webhooks are accepted for any repo. */
  repos: string[];
  properties: PropertyNames;
}

export type FetchFn = typeof fetch;

export interface UpsertResult {
  action: "created" | "updated";
  pageId: string;
  key: string;
}
