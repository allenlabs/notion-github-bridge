// MCP tool definitions and dispatch for the notion-github-bridge.
//
// Writes to Notion and GitHub happen ONLY through explicit tool calls made
// here. There is no background Notion -> GitHub sync: the bridge never
// creates or modifies GitHub issues/PRs unless a tool is called.

import type { BridgeConfig, FetchFn, ItemType } from "./types.ts";
import { fetchItem } from "./github.ts";
import { upsertItem, upsertItemToPage } from "./notion.ts";

const NOTION_API = "https://api.notion.com/v1";
const GITHUB_API = "https://api.github.com";
const NOTION_VERSION = "2022-06-28";
/** Bound outbound API calls so one hung request cannot stall the server. */
const FETCH_TIMEOUT_MS = 30_000;

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const TOOLS: ToolDef[] = [
  {
    name: "sync_github_item",
    description:
      "Fetch a GitHub issue or pull request and create/update its row in the Notion database (one-way GitHub -> Notion sync). Writes to Notion happen only through explicit tool calls like this one; there is no background sync.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repository as \"owner/name\"." },
        type: { type: "string", enum: ["issue", "pull_request"], description: "Item type." },
        number: { type: "number", description: "Issue or pull request number." },
      },
      required: ["repo", "type", "number"],
      additionalProperties: false,
    },
  },
  {
    name: "create_github_issue_from_notion_task",
    description:
      "Create a GitHub issue from a Notion page's title, then link that same Notion page to the new issue so it becomes the synced row. Requires GITHUB_TOKEN. This is an explicit write: the bridge never creates GitHub issues in the background (no Notion -> GitHub sync).",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "string", description: "Notion page ID to read the title from and link to the new issue." },
        repo: { type: "string", description: "Repository as \"owner/name\" where the issue is created." },
      },
      required: ["page_id", "repo"],
      additionalProperties: false,
    },
  },
  {
    name: "link_notion_task_to_github",
    description:
      "Link an existing Notion page to an existing GitHub issue or pull request: fetch the item from GitHub and write its fields onto that specific Notion page. Explicit write, performed only on demand.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "string", description: "Notion page ID to write the GitHub fields onto." },
        repo: { type: "string", description: "Repository as \"owner/name\"." },
        type: { type: "string", enum: ["issue", "pull_request"], description: "Item type." },
        number: { type: "number", description: "Issue or pull request number." },
      },
      required: ["page_id", "repo", "type", "number"],
      additionalProperties: false,
    },
  },
  {
    name: "search_work",
    description:
      "Search the Notion database for synced work items whose title contains the query. Read-only. Returns a list of {page_id, title, url, state, key}.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to match against the title property." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "today",
    description:
      "List synced work items whose Notion-owned Due date equals today (UTC). Read-only. Returns a list of {page_id, title, url, state, key}. Fails with the Notion API error if the Due property does not exist in the database.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

/** One row of the shape returned by the read-only search tools. */
export interface WorkItemSummary {
  page_id: string;
  title: string;
  url: string;
  state: string;
  key: string;
}

function notionHeaders(config: BridgeConfig): Record<string, string> {
  return {
    Authorization: `Bearer ${config.notionToken}`,
    "Notion-Version": NOTION_VERSION,
    "Content-Type": "application/json",
  };
}

function githubHeaders(config: BridgeConfig): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "notion-github-bridge",
    "Content-Type": "application/json",
  };
  if (config.githubToken) {
    headers.Authorization = `Bearer ${config.githubToken}`;
  }
  return headers;
}

async function notionError(res: Response): Promise<Error> {
  const body = await res.text();
  return new Error(`Notion API error ${res.status}: ${body}`);
}

async function githubError(res: Response, context: string): Promise<Error> {
  const body = await res.text();
  return new Error(`GitHub API error ${res.status} ${context}: ${body}`);
}

/** Read a Notion property value defensively as plain text. */
function readProp(prop: unknown): string {
  if (prop === null || typeof prop !== "object") return "";
  const p = prop as Record<string, unknown>;
  if (typeof p.url === "string") return p.url;
  for (const key of ["title", "rich_text"]) {
    const arr = p[key];
    if (Array.isArray(arr)) {
      return arr
        .map((t) =>
          t !== null && typeof t === "object"
            ? String((t as Record<string, unknown>).plain_text ?? "")
            : "",
        )
        .join("");
    }
  }
  for (const key of ["select", "status"]) {
    const opt = p[key];
    if (opt !== null && typeof opt === "object") {
      const name = (opt as Record<string, unknown>).name;
      if (typeof name === "string") return name;
    }
  }
  if (typeof p.name === "string") return p.name;
  if (typeof p.plain_text === "string") return p.plain_text;
  if (typeof p.number === "number") return String(p.number);
  if (p.date !== null && typeof p.date === "object") {
    const start = (p.date as Record<string, unknown>).start;
    if (typeof start === "string") return start;
  }
  return "";
}

function summarizePage(page: unknown, config: BridgeConfig): WorkItemSummary {
  const p = (page ?? {}) as Record<string, unknown>;
  const props = (p.properties ?? {}) as Record<string, unknown>;
  const names = config.properties;
  return {
    page_id: typeof p.id === "string" ? p.id : "",
    title: readProp(props[names.title]),
    url: readProp(props[names.url]),
    state: readProp(props[names.state]),
    key: readProp(props[names.key]),
  };
}

/** Query the Notion database with a filter, following pagination. */
async function queryDatabase(
  config: BridgeConfig,
  fetchFn: FetchFn,
  filter: Record<string, unknown>,
): Promise<unknown[]> {
  const results: unknown[] = [];
  let body: Record<string, unknown> = { filter };
  for (;;) {
    const res = await fetchFn(`${NOTION_API}/databases/${config.notionDatabaseId}/query`, {
      method: "POST",
      headers: notionHeaders(config),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw await notionError(res);
    const data = (await res.json()) as Record<string, unknown>;
    if (Array.isArray(data.results)) results.push(...data.results);
    if (data.has_more === true && typeof data.next_cursor === "string") {
      body = { filter, start_cursor: data.next_cursor };
    } else {
      return results;
    }
  }
}

function requireString(args: Record<string, unknown>, name: string): string {
  const v = args[name];
  if (typeof v !== "string" || v.trim() === "") {
    throw new Error(`Missing or invalid required argument "${name}": expected a non-empty string`);
  }
  return v;
}

function requireRepo(args: Record<string, unknown>): string {
  const repo = requireString(args, "repo");
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    throw new Error(`Invalid argument "repo": expected "owner/name", got "${repo}"`);
  }
  return repo;
}

function requireType(args: Record<string, unknown>): ItemType {
  const v = args.type;
  if (v !== "issue" && v !== "pull_request") {
    throw new Error(`Missing or invalid required argument "type": expected "issue" or "pull_request"`);
  }
  return v;
}

function requireNumber(args: Record<string, unknown>, name: string): number {
  const v = args[name];
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
    throw new Error(`Missing or invalid required argument "${name}": expected a positive integer`);
  }
  return v;
}

async function syncGithubItem(
  args: Record<string, unknown>,
  config: BridgeConfig,
  fetchFn: FetchFn,
): Promise<unknown> {
  const repo = requireRepo(args);
  const type = requireType(args);
  const number = requireNumber(args, "number");
  const item = await fetchItem(config, repo, type, number, fetchFn);
  const result = await upsertItem(config, item, fetchFn);
  return {
    action: result.action,
    page_id: result.pageId,
    key: result.key,
    url: item.url,
    state: item.state,
  };
}

async function linkNotionTaskToGithub(
  args: Record<string, unknown>,
  config: BridgeConfig,
  fetchFn: FetchFn,
): Promise<unknown> {
  const pageId = requireString(args, "page_id");
  const repo = requireRepo(args);
  const type = requireType(args);
  const number = requireNumber(args, "number");
  const item = await fetchItem(config, repo, type, number, fetchFn);
  const result = await upsertItemToPage(config, item, pageId, fetchFn);
  return {
    action: result.action,
    page_id: result.pageId,
    key: result.key,
    url: item.url,
    state: item.state,
  };
}

async function createGithubIssueFromNotionTask(
  args: Record<string, unknown>,
  config: BridgeConfig,
  fetchFn: FetchFn,
): Promise<unknown> {
  const pageId = requireString(args, "page_id");
  const repo = requireRepo(args);
  if (!config.githubToken) {
    throw new Error(
      "create_github_issue_from_notion_task requires a GitHub token (GITHUB_TOKEN / config.githubToken) to create issues",
    );
  }
  // 1. Read the Notion page and extract the title.
  const pageRes = await fetchFn(`${NOTION_API}/pages/${encodeURIComponent(pageId)}`, {
    method: "GET",
    headers: notionHeaders(config),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!pageRes.ok) throw await notionError(pageRes);
  const page = (await pageRes.json()) as Record<string, unknown>;
  const props = (page.properties ?? {}) as Record<string, unknown>;
  const title = readProp(props[config.properties.title]);
  if (title === "") {
    throw new Error(
      `Notion page ${pageId} has no readable title in property "${config.properties.title}"`,
    );
  }
  // 2. Create the GitHub issue.
  const createRes = await fetchFn(`${GITHUB_API}/repos/${repo}/issues`, {
    method: "POST",
    headers: githubHeaders(config),
    body: JSON.stringify({ title }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!createRes.ok) throw await githubError(createRes, `creating issue in ${repo}`);
  const issue = (await createRes.json()) as Record<string, unknown>;
  const number = issue.number;
  if (typeof number !== "number" || !Number.isInteger(number)) {
    throw new Error("GitHub create-issue response did not include a numeric `number`");
  }
  // 3. Fetch the canonical item and write it onto the same Notion page so the
  //    page becomes the synced row for the new issue.
  const item = await fetchItem(config, repo, "issue", number, fetchFn);
  const result = await upsertItemToPage(config, item, pageId, fetchFn);
  return {
    created_issue: number,
    issue_url: item.url,
    notion_page_id: pageId,
    action: result.action,
    key: result.key,
  };
}

async function searchWork(
  args: Record<string, unknown>,
  config: BridgeConfig,
  fetchFn: FetchFn,
): Promise<unknown> {
  const query = requireString(args, "query");
  const filter = {
    property: config.properties.title,
    title: { contains: query },
  };
  const pages = await queryDatabase(config, fetchFn, filter);
  return pages.map((p) => summarizePage(p, config));
}

async function todayWork(config: BridgeConfig, fetchFn: FetchFn): Promise<unknown> {
  const today = new Date().toISOString().slice(0, 10);
  const filter = {
    property: config.properties.dueDate,
    date: { equals: today },
  };
  // If the Due property does not exist, the Notion API rejects the query and
  // that error is surfaced to the caller unchanged.
  const pages = await queryDatabase(config, fetchFn, filter);
  return pages.map((p) => summarizePage(p, config));
}

/**
 * Dispatch a tool call. Throws on unknown tools, missing/invalid arguments,
 * and upstream API errors. Returns a JSON-serializable result.
 */
export async function callTool(
  name: string,
  args: Record<string, unknown> | undefined,
  config: BridgeConfig,
  fetchFn: FetchFn,
): Promise<unknown> {
  const a = args ?? {};
  switch (name) {
    case "sync_github_item":
      return syncGithubItem(a, config, fetchFn);
    case "create_github_issue_from_notion_task":
      return createGithubIssueFromNotionTask(a, config, fetchFn);
    case "link_notion_task_to_github":
      return linkNotionTaskToGithub(a, config, fetchFn);
    case "search_work":
      return searchWork(a, config, fetchFn);
    case "today":
      return todayWork(config, fetchFn);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
