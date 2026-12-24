// Tests for the MCP tools (src/mcp.ts). All HTTP goes through an injected
// mock fetchFn; no real network calls are made.
//
// NOTE: sync_github_item / link_notion_task_to_github /
// create_github_issue_from_notion_task delegate to the core modules
// (src/github.ts, src/notion.ts). The mock below routes the standard GitHub
// and Notion REST endpoints those modules are contracted to call; if the
// core modules use different URLs or payload shapes, these tests need to be
// adjusted at integration time.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_PROPERTIES } from "../src/types.ts";
import type { BridgeConfig, FetchFn } from "../src/types.ts";
import { TOOLS, callTool } from "../src/mcp.ts";

const config: BridgeConfig = {
  notionToken: "notion-test-token",
  notionDatabaseId: "db-123",
  githubToken: "gh-test-token",
  webhookSecret: "whsec-test",
  reconcileSecret: "recsec-test",
  repos: ["owner/repo"],
  properties: { ...DEFAULT_PROPERTIES },
};

interface RecordedCall {
  url: string;
  method: string;
  body: unknown;
}

type HandlerResult = { status: number; body: unknown };
type Handler = (call: RecordedCall) => HandlerResult | Promise<HandlerResult>;

function mockFetch(handler: Handler): { fetchFn: FetchFn; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchFn = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown = undefined;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: RecordedCall = { url, method, body };
    calls.push(call);
    const res = await handler(call);
    return new Response(JSON.stringify(res.body), {
      status: res.status,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as FetchFn;
  return { fetchFn, calls };
}

function notFound(call: RecordedCall): HandlerResult {
  return { status: 404, body: { message: `no mock route for ${call.method} ${call.url}` } };
}

// --- Standard payload builders ---------------------------------------------

function githubIssuePayload(number: number) {
  return {
    number,
    title: "Fix login bug",
    html_url: `https://github.com/owner/repo/issues/${number}`,
    state: "open",
    labels: [{ name: "bug" }],
    assignees: [{ login: "alice" }],
    milestone: null,
    updated_at: "2026-01-02T03:04:05Z",
  };
}

function githubPrPayload(number: number) {
  return {
    ...githubIssuePayload(number),
    html_url: `https://github.com/owner/repo/pull/${number}`,
    merged: false,
    head: { sha: "abc123" },
  };
}

function notionPagePayload(id: string, title: string) {
  return {
    id,
    url: `https://www.notion.so/${id}`,
    properties: {
      [config.properties.title]: { title: [{ plain_text: title }] },
      [config.properties.key]: { rich_text: [{ plain_text: "owner/repo#issue#3" }] },
      [config.properties.url]: { url: "https://github.com/owner/repo/issues/3" },
      [config.properties.state]: { select: { name: "open" } },
      [config.properties.dueDate]: { date: { start: "2026-12-24" } },
    },
  };
}

/** Common GitHub GET routes used by fetchItem (best-effort review/CI lookups). */
function githubGetRoutes(call: RecordedCall): HandlerResult | null {
  const { url, method } = call;
  if (method !== "GET") return null;
  let m = url.match(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/);
  if (m) return { status: 200, body: githubIssuePayload(Number(m[1])) };
  m = url.match(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/);
  if (m) return { status: 200, body: githubPrPayload(Number(m[1])) };
  if (/\/pulls\/\d+\/reviews$/.test(url)) return { status: 200, body: [] };
  if (/\/commits\/[^/]+\/check-runs$/.test(url)) {
    return { status: 200, body: { total_count: 0, check_runs: [] } };
  }
  if (/\/commits\/[^/]+\/status$/.test(url)) {
    return { status: 200, body: { state: "pending", statuses: [] } };
  }
  return null;
}

// --- Tests ------------------------------------------------------------------

test("TOOLS exposes the five documented tools with schemas", () => {
  const names = TOOLS.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "create_github_issue_from_notion_task",
    "link_notion_task_to_github",
    "search_work",
    "sync_github_item",
    "today",
  ]);
  for (const t of TOOLS) {
    assert.equal(typeof t.description, "string");
    assert.ok(t.description.length > 0);
    assert.equal(typeof t.inputSchema, "object");
  }
});

test("sync_github_item: GitHub GET + Notion query empty + create", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    const gh = githubGetRoutes(call);
    if (gh) return gh;
    if (
      call.method === "POST" &&
      /^https:\/\/api\.notion\.com\/v1\/databases\/[^/]+\/query$/.test(call.url)
    ) {
      // findPageIdByKey: no existing row for this key.
      return { status: 200, body: { results: [], has_more: false } };
    }
    if (call.method === "POST" && call.url === "https://api.notion.com/v1/pages") {
      return { status: 200, body: { id: "page-new-1", url: "https://www.notion.so/page-new-1" } };
    }
    return notFound(call);
  });

  const result = (await callTool(
    "sync_github_item",
    { repo: "owner/repo", type: "issue", number: 3 },
    config,
    fetchFn,
  )) as Record<string, unknown>;

  assert.equal(result.action, "created");
  assert.equal(result.page_id, "page-new-1");
  assert.equal(result.key, "owner/repo#issue#3");

  const urls = calls.map((c) => `${c.method} ${c.url}`);
  assert.ok(urls.includes("GET https://api.github.com/repos/owner/repo/issues/3"));
  assert.ok(calls.some((c) => c.method === "POST" && c.url.includes("/query")));
  assert.ok(urls.includes("POST https://api.notion.com/v1/pages"));
});

test("link_notion_task_to_github: PATCHes the existing page", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    const gh = githubGetRoutes(call);
    if (gh) return gh;
    if (
      call.method === "PATCH" &&
      call.url === "https://api.notion.com/v1/pages/page-abc"
    ) {
      return { status: 200, body: { id: "page-abc" } };
    }
    return notFound(call);
  });

  const result = (await callTool(
    "link_notion_task_to_github",
    { page_id: "page-abc", repo: "owner/repo", type: "issue", number: 3 },
    config,
    fetchFn,
  )) as Record<string, unknown>;

  assert.equal(result.action, "updated");
  assert.equal(result.page_id, "page-abc");
  assert.equal(result.key, "owner/repo#issue#3");
  assert.ok(
    calls.some((c) => c.method === "PATCH" && c.url === "https://api.notion.com/v1/pages/page-abc"),
    "expected a PATCH to the linked Notion page",
  );
});

test("create_github_issue_from_notion_task: page read -> issue POST -> PATCH page", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.method === "GET" && call.url === "https://api.notion.com/v1/pages/page-xyz") {
      return { status: 200, body: notionPagePayload("page-xyz", "Write the tests") };
    }
    if (call.method === "POST" && call.url === "https://api.github.com/repos/owner/repo/issues") {
      return { status: 201, body: githubIssuePayload(42) };
    }
    const gh = githubGetRoutes(call);
    if (gh) return gh;
    if (call.method === "PATCH" && call.url === "https://api.notion.com/v1/pages/page-xyz") {
      return { status: 200, body: { id: "page-xyz" } };
    }
    return notFound(call);
  });

  const result = (await callTool(
    "create_github_issue_from_notion_task",
    { page_id: "page-xyz", repo: "owner/repo" },
    config,
    fetchFn,
  )) as Record<string, unknown>;

  assert.equal(result.created_issue, 42);
  assert.equal(result.notion_page_id, "page-xyz");
  assert.equal(result.key, "owner/repo#issue#42");

  // Order: Notion page read, GitHub issue create, GitHub item fetch, Notion PATCH.
  const order = calls.map((c) => `${c.method} ${c.url}`);
  const iRead = order.indexOf("GET https://api.notion.com/v1/pages/page-xyz");
  const iCreate = order.indexOf("POST https://api.github.com/repos/owner/repo/issues");
  const iFetch = order.indexOf("GET https://api.github.com/repos/owner/repo/issues/42");
  const iPatch = order.indexOf("PATCH https://api.notion.com/v1/pages/page-xyz");
  assert.ok(iRead !== -1 && iCreate !== -1 && iFetch !== -1 && iPatch !== -1, order.join("\n"));
  assert.ok(iRead < iCreate && iCreate < iFetch && iFetch < iPatch, order.join("\n"));

  // The issue is created with the Notion page title.
  const createCall = calls[iCreate];
  assert.deepEqual(createCall.body, { title: "Write the tests" });
});

test("create_github_issue_from_notion_task requires a GitHub token", async () => {
  const noToken: BridgeConfig = { ...config, githubToken: null };
  const { fetchFn } = mockFetch(notFound);
  await assert.rejects(
    () =>
      callTool(
        "create_github_issue_from_notion_task",
        { page_id: "page-xyz", repo: "owner/repo" },
        noToken,
        fetchFn,
      ),
    /GITHUB_TOKEN/,
  );
});

test("search_work returns the documented shape and filters by title", async () => {
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.method === "POST" && call.url.includes("/query")) {
      return {
        status: 200,
        body: {
          results: [notionPagePayload("page-1", "Fix login bug")],
          has_more: false,
        },
      };
    }
    return notFound(call);
  });

  const result = (await callTool("search_work", { query: "login" }, config, fetchFn)) as Array<
    Record<string, unknown>
  >;

  assert.ok(Array.isArray(result));
  assert.equal(result.length, 1);
  assert.deepEqual(Object.keys(result[0]).sort(), ["key", "page_id", "state", "title", "url"]);
  assert.equal(result[0].page_id, "page-1");
  assert.equal(result[0].title, "Fix login bug");
  assert.equal(result[0].url, "https://github.com/owner/repo/issues/3");
  assert.equal(result[0].state, "open");
  assert.equal(result[0].key, "owner/repo#issue#3");

  const queryCall = calls.find((c) => c.url.includes("/query"));
  assert.ok(queryCall);
  assert.deepEqual(queryCall.body, {
    filter: { property: config.properties.title, title: { contains: "login" } },
  });
});

test("today filters on the Due date equal to today (UTC)", async () => {
  const before = new Date().toISOString().slice(0, 10);
  const { fetchFn, calls } = mockFetch((call) => {
    if (call.method === "POST" && call.url.includes("/query")) {
      return { status: 200, body: { results: [], has_more: false } };
    }
    return notFound(call);
  });

  const result = await callTool("today", {}, config, fetchFn);
  const after = new Date().toISOString().slice(0, 10);
  assert.deepEqual(result, []);

  const queryCall = calls.find((c) => c.url.includes("/query"));
  assert.ok(queryCall);
  const body = queryCall.body as { filter: { property: string; date: { equals: string } } };
  assert.equal(body.filter.property, config.properties.dueDate);
  assert.ok(
    body.filter.date.equals === before || body.filter.date.equals === after,
    `expected today UTC (${before}..${after}), got ${body.filter.date.equals}`,
  );
});

test("today surfaces the Notion error when the Due property does not exist", async () => {
  const { fetchFn } = mockFetch((call) => {
    if (call.method === "POST" && call.url.includes("/query")) {
      return {
        status: 400,
        body: {
          object: "error",
          status: 400,
          code: "validation_error",
          message: "Property 'Due' not found in database",
        },
      };
    }
    return notFound(call);
  });

  await assert.rejects(() => callTool("today", {}, config, fetchFn), /Due/);
});

test("unknown tool throws", async () => {
  const { fetchFn } = mockFetch(notFound);
  await assert.rejects(() => callTool("does_not_exist", {}, config, fetchFn), /Unknown tool/);
});

test("missing required argument throws a clear error", async () => {
  const { fetchFn } = mockFetch(notFound);
  await assert.rejects(
    () => callTool("sync_github_item", { repo: "owner/repo" }, config, fetchFn),
    /required argument "type"/,
  );
  await assert.rejects(
    () =>
      callTool(
        "sync_github_item",
        { repo: "owner/repo", type: "issue" },
        config,
        fetchFn,
      ),
    /required argument "number"/,
  );
  await assert.rejects(
    () => callTool("search_work", {}, config, fetchFn),
    /required argument "query"/,
  );
  await assert.rejects(
    () =>
      callTool(
        "link_notion_task_to_github",
        { repo: "owner/repo", type: "issue", number: 3 },
        config,
        fetchFn,
      ),
    /required argument "page_id"/,
  );
});

test("invalid argument values throw clear errors", async () => {
  const { fetchFn } = mockFetch(notFound);
  await assert.rejects(
    () =>
      callTool(
        "sync_github_item",
        { repo: "not-a-repo", type: "issue", number: 3 },
        config,
        fetchFn,
      ),
    /owner\/name/,
  );
  await assert.rejects(
    () =>
      callTool(
        "sync_github_item",
        { repo: "owner/repo", type: "discussion", number: 3 },
        config,
        fetchFn,
      ),
    /"type"/,
  );
  await assert.rejects(
    () =>
      callTool(
        "sync_github_item",
        { repo: "owner/repo", type: "issue", number: -1 },
        config,
        fetchFn,
      ),
    /"number"/,
  );
});

// --- stdio server (src/mcp-server.ts) ---------------------------------------

interface RpcResponse {
  jsonrpc: unknown;
  id: unknown;
  result?: {
    protocolVersion?: string;
    capabilities?: unknown;
    serverInfo?: { name?: string; version?: string };
    content?: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

test("mcp-server stdio speaks newline-delimited JSON-RPC 2.0", async () => {
  const serverPath = fileURLToPath(new URL("../src/mcp-server.ts", import.meta.url));
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      NOTION_TOKEN: "t",
      NOTION_DATABASE_ID: "d",
      GITHUB_WEBHOOK_SECRET: "s",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const responses: RpcResponse[] = [];
  let buffer = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const idx = buffer.indexOf("\n");
      if (idx === -1) break;
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.trim() !== "") responses.push(JSON.parse(line) as RpcResponse);
    }
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  try {
    const send = (o: unknown) =>
      child.stdin.write((typeof o === "string" ? o : JSON.stringify(o)) + "\n");
    const waitFor = (n: number) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                `timed out waiting for ${n} responses, got ${responses.length}; stderr: ${stderr}`,
              ),
            ),
          15000,
        );
        const check = () => {
          if (responses.length >= n) {
            clearTimeout(timer);
            resolve();
          } else {
            setImmediate(check);
          }
        };
        check();
      });

    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" }); // notification: no reply
    send({ jsonrpc: "2.0", id: "abc", method: "ping" });
    send({ jsonrpc: "2.0", id: null, method: "ping" }); // explicit null id MUST get a reply
    send({ jsonrpc: "2.0", id: 5, method: "bogus/method" });
    send("this is not json");
    send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "nope", arguments: {} } });
    send({ id: 8, method: "ping" }); // missing "jsonrpc" member

    // 8 lines sent, 1 is a notification -> exactly 7 responses.
    await waitFor(7);
    assert.equal(responses.length, 7, "notification must not be answered");

    for (const r of responses) assert.equal(r.jsonrpc, "2.0");

    const init = responses.find((r) => r.id === 1);
    assert.equal(init?.result?.protocolVersion, "2025-03-26");
    assert.deepEqual(init?.result?.capabilities, { tools: {} });
    assert.equal(init?.result?.serverInfo?.name, "notion-github-bridge");
    assert.equal(init?.result?.serverInfo?.version, "0.1.0");

    const pingStringId = responses.find((r) => r.id === "abc");
    assert.deepEqual(pingStringId?.result, {});

    const nullId = responses.filter((r) => r.id === null);
    assert.equal(nullId.length, 2, "ping(id:null) reply + parse error reply");
    assert.ok(nullId.some((r) => r.result !== undefined && r.error === undefined));
    assert.ok(nullId.some((r) => r.error?.code === -32700));

    const unknownMethod = responses.find((r) => r.id === 5);
    assert.equal(unknownMethod?.error?.code, -32601);

    const toolErr = responses.find((r) => r.id === 7);
    assert.equal(toolErr?.error, undefined, "tool errors are not protocol errors");
    assert.equal(toolErr?.result?.isError, true);
    assert.match(toolErr?.result?.content?.[0]?.text ?? "", /Unknown tool/);

    const badJsonrpc = responses.find((r) => r.id === 8);
    assert.equal(badJsonrpc?.error?.code, -32600);
  } finally {
    child.kill();
  }
});
