import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import {
  fetchItem,
  listRepoItems,
  parseWebhook,
  verifySignature,
} from "../src/github.ts";
import {
  buildNotionProperties,
  findPageIdByKey,
  upsertItem,
  upsertItemToPage,
} from "../src/notion.ts";
import { handleRequest, handleWebhook, reconcile } from "../src/sync.ts";
import { DEFAULT_PROPERTIES, itemKey } from "../src/types.ts";
import type { BridgeConfig, FetchFn, GitHubItem } from "../src/types.ts";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const WEBHOOK_SECRET = "test-webhook-secret";
const RECONCILE_SECRET = "test-reconcile-secret";

function signPayload(secret: string, body: string): string {
  const digest = createHmac("sha256", secret).update(body, "utf8").digest("hex");
  return `sha256=${digest}`;
}

function makeConfig(overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  return {
    notionToken: "test-notion-token",
    notionDatabaseId: "test-db-id",
    githubToken: "test-github-token",
    webhookSecret: WEBHOOK_SECRET,
    reconcileSecret: RECONCILE_SECRET,
    repos: ["allenlabs/x"],
    properties: { ...DEFAULT_PROPERTIES },
    ...overrides,
  };
}

function makeItem(overrides: Partial<GitHubItem> = {}): GitHubItem {
  return {
    key: itemKey("allenlabs/x", "issue", 3),
    repo: "allenlabs/x",
    type: "issue",
    number: 3,
    title: "Fix the thing",
    url: "https://github.com/allenlabs/x/issues/3",
    state: "open",
    labels: ["bug", "help wanted"],
    assignees: ["octocat"],
    milestone: "v1.0",
    reviewState: null,
    ciState: null,
    updatedAt: "2025-01-15T10:00:00Z",
    ...overrides,
  };
}

interface RecordedCall {
  url: string;
  method: string;
  body: string | null;
  headers: Record<string, string>;
}

type RouteHandler = (
  call: RecordedCall,
) => Response | Promise<Response>;

interface MockRouter {
  fetchFn: FetchFn;
  calls: RecordedCall[];
}

function mockRouter(
  handler: (call: RecordedCall) => Response | Promise<Response>,
): MockRouter {
  const calls: RecordedCall[] = [];
  const fetchFn = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        headers[k] = v;
      });
    }
    const body =
      typeof init?.body === "string" ? init.body : null;
    const call: RecordedCall = { url, method, body, headers };
    calls.push(call);
    return handler(call);
  }) as FetchFn;
  return { fetchFn, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeWebhookRequest(
  event: string,
  payload: unknown,
  secret: string = WEBHOOK_SECRET,
): Request {
  const rawBody = JSON.stringify(payload);
  const signature = signPayload(secret, rawBody);
  return new Request("https://worker.example.com/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-github-event": event,
      "x-hub-signature-256": signature,
    },
    body: rawBody,
  });
}

// ---------------------------------------------------------------------------
// verifySignature
// ---------------------------------------------------------------------------

test("verifySignature accepts a valid signature", async () => {
  const body = JSON.stringify({ hello: "world" });
  const sig = signPayload(WEBHOOK_SECRET, body);
  assert.equal(await verifySignature(WEBHOOK_SECRET, body, sig), true);
});

test("verifySignature rejects an invalid signature", async () => {
  const body = JSON.stringify({ hello: "world" });
  const sig = signPayload("wrong-secret", body);
  assert.equal(await verifySignature(WEBHOOK_SECRET, body, sig), false);
});

test("verifySignature rejects null header", async () => {
  assert.equal(await verifySignature(WEBHOOK_SECRET, "{}", null), false);
});

test("verifySignature rejects malformed header", async () => {
  assert.equal(
    await verifySignature(WEBHOOK_SECRET, "{}", "sha256=xyz"),
    false,
  );
  assert.equal(
    await verifySignature(WEBHOOK_SECRET, "{}", "not-sha256"),
    false,
  );
  assert.equal(
    await verifySignature(WEBHOOK_SECRET, "{}", "sha1=abcdef"),
    false,
  );
});

test("verifySignature rejects tampered body", async () => {
  const body = JSON.stringify({ hello: "world" });
  const sig = signPayload(WEBHOOK_SECRET, body);
  const tampered = JSON.stringify({ hello: "mars" });
  assert.equal(await verifySignature(WEBHOOK_SECRET, tampered, sig), false);
});

// ---------------------------------------------------------------------------
// parseWebhook
// ---------------------------------------------------------------------------

test("parseWebhook parses an issues event", () => {
  const payload = {
    repository: { full_name: "allenlabs/x" },
    issue: {
      number: 3,
      title: "Fix the thing",
      html_url: "https://github.com/allenlabs/x/issues/3",
      state: "open",
      labels: [{ name: "bug" }, "help wanted"],
      assignees: [{ login: "octocat" }],
      milestone: { title: "v1.0" },
      updated_at: "2025-01-15T10:00:00Z",
    },
  };
  const item = parseWebhook("issues", payload);
  assert.notEqual(item, null);
  assert.equal(item!.key, "allenlabs/x#issue#3");
  assert.equal(item!.repo, "allenlabs/x");
  assert.equal(item!.type, "issue");
  assert.equal(item!.number, 3);
  assert.equal(item!.title, "Fix the thing");
  assert.equal(item!.state, "open");
  assert.deepEqual(item!.labels, ["bug", "help wanted"]);
  assert.deepEqual(item!.assignees, ["octocat"]);
  assert.equal(item!.milestone, "v1.0");
  assert.equal(item!.reviewState, null);
  assert.equal(item!.updatedAt, "2025-01-15T10:00:00Z");
});

test("parseWebhook parses a merged pull_request event", () => {
  const payload = {
    repository: { full_name: "allenlabs/x" },
    pull_request: {
      number: 7,
      title: "Add feature",
      html_url: "https://github.com/allenlabs/x/pull/7",
      state: "closed",
      merged: true,
      merged_at: "2025-01-15T12:00:00Z",
      labels: [],
      assignees: [],
      milestone: null,
      updated_at: "2025-01-15T12:00:00Z",
    },
  };
  const item = parseWebhook("pull_request", payload);
  assert.notEqual(item, null);
  assert.equal(item!.type, "pull_request");
  assert.equal(item!.state, "merged");
  assert.equal(item!.key, "allenlabs/x#pull_request#7");
});

test("parseWebhook parses a closed (unmerged) pull_request event", () => {
  const payload = {
    repository: { full_name: "allenlabs/x" },
    pull_request: {
      number: 8,
      title: "WIP",
      html_url: "https://github.com/allenlabs/x/pull/8",
      state: "closed",
      merged: false,
      merged_at: null,
      updated_at: "2025-01-15T12:00:00Z",
    },
  };
  const item = parseWebhook("pull_request", payload);
  assert.notEqual(item, null);
  assert.equal(item!.state, "closed");
});

test("parseWebhook parses a pull_request_review event (approved)", () => {
  const payload = {
    repository: { full_name: "allenlabs/x" },
    pull_request: {
      number: 7,
      title: "Add feature",
      html_url: "https://github.com/allenlabs/x/pull/7",
      state: "open",
      merged: false,
      merged_at: null,
      updated_at: "2025-01-15T12:00:00Z",
    },
    review: { state: "approved" },
  };
  const item = parseWebhook("pull_request_review", payload);
  assert.notEqual(item, null);
  assert.equal(item!.type, "pull_request");
  assert.equal(item!.reviewState, "approved");
});

test("parseWebhook maps changes_requested review state", () => {
  const payload = {
    repository: { full_name: "allenlabs/x" },
    pull_request: {
      number: 7,
      title: "Add feature",
      html_url: "https://github.com/allenlabs/x/pull/7",
      state: "open",
      updated_at: "2025-01-15T12:00:00Z",
    },
    review: { state: "changes_requested" },
  };
  const item = parseWebhook("pull_request_review", payload);
  assert.notEqual(item, null);
  assert.equal(item!.reviewState, "changes_requested");
});

test("parseWebhook maps comment/other review states to pending", () => {
  const payload = {
    repository: { full_name: "allenlabs/x" },
    pull_request: {
      number: 7,
      title: "Add feature",
      html_url: "https://github.com/allenlabs/x/pull/7",
      state: "open",
      updated_at: "2025-01-15T12:00:00Z",
    },
    review: { state: "commented" },
  };
  const item = parseWebhook("pull_request_review", payload);
  assert.notEqual(item, null);
  assert.equal(item!.reviewState, "pending");
});

test("parseWebhook returns null for unknown events", () => {
  assert.equal(parseWebhook("star", { repository: { full_name: "a/b" } }), null);
  assert.equal(parseWebhook("push", {}), null);
  assert.equal(parseWebhook("", null), null);
});

test("parseWebhook returns null for malformed payloads", () => {
  // missing repository
  assert.equal(parseWebhook("issues", { issue: { number: 1 } }), null);
  // missing issue
  assert.equal(
    parseWebhook("issues", { repository: { full_name: "a/b" } }),
    null,
  );
  // missing required fields on issue
  assert.equal(
    parseWebhook("issues", {
      repository: { full_name: "a/b" },
      issue: { number: 1 },
    }),
    null,
  );
});

// ---------------------------------------------------------------------------
// buildNotionProperties
// ---------------------------------------------------------------------------

test("buildNotionProperties produces correct shapes", () => {
  const item = makeItem({
    reviewState: "approved",
    ciState: "success",
  });
  const props = buildNotionProperties(item, DEFAULT_PROPERTIES);
  const p = DEFAULT_PROPERTIES;

  assert.deepEqual(props[p.title], {
    title: [{ text: { content: "Fix the thing" } }],
  });
  assert.deepEqual(props[p.key], {
    rich_text: [{ text: { content: "allenlabs/x#issue#3" } }],
  });
  assert.deepEqual(props[p.repo], {
    rich_text: [{ text: { content: "allenlabs/x" } }],
  });
  assert.deepEqual(props[p.milestone], {
    rich_text: [{ text: { content: "v1.0" } }],
  });
  assert.deepEqual(props[p.reviewState], {
    rich_text: [{ text: { content: "approved" } }],
  });
  assert.deepEqual(props[p.ciState], {
    rich_text: [{ text: { content: "success" } }],
  });
  assert.deepEqual(props[p.type], { select: { name: "issue" } });
  assert.deepEqual(props[p.state], { select: { name: "open" } });
  assert.deepEqual(props[p.number], { number: 3 });
  assert.deepEqual(props[p.url], {
    url: "https://github.com/allenlabs/x/issues/3",
  });
  assert.deepEqual(props[p.labels], {
    multi_select: [{ name: "bug" }, { name: "help wanted" }],
  });
  assert.deepEqual(props[p.assignees], {
    multi_select: [{ name: "octocat" }],
  });
  assert.deepEqual(props[p.updatedAt], {
    date: { start: "2025-01-15T10:00:00Z" },
  });
});

test("buildNotionProperties emits empty rich_text for null fields", () => {
  const item = makeItem({ milestone: null, reviewState: null, ciState: null });
  const props = buildNotionProperties(item, DEFAULT_PROPERTIES);
  const p = DEFAULT_PROPERTIES;
  assert.deepEqual(props[p.milestone], { rich_text: [] });
  assert.deepEqual(props[p.reviewState], { rich_text: [] });
  assert.deepEqual(props[p.ciState], { rich_text: [] });
});

test("buildNotionProperties never includes Notion-owned fields", () => {
  const item = makeItem();
  const props = buildNotionProperties(item, DEFAULT_PROPERTIES);
  const notionOwnedKeys = [
    DEFAULT_PROPERTIES.dueDate,
    "Priority",
    "Project",
    "Notes",
    "priority",
    "due",
    "project",
    "notes",
  ];
  for (const k of notionOwnedKeys) {
    assert.equal(
      k in props,
      false,
      `Notion-owned field "${k}" must not be present`,
    );
  }
  // Also confirm the exact set of keys written
  const expectedKeys = new Set([
    DEFAULT_PROPERTIES.title,
    DEFAULT_PROPERTIES.key,
    DEFAULT_PROPERTIES.repo,
    DEFAULT_PROPERTIES.type,
    DEFAULT_PROPERTIES.number,
    DEFAULT_PROPERTIES.url,
    DEFAULT_PROPERTIES.state,
    DEFAULT_PROPERTIES.labels,
    DEFAULT_PROPERTIES.assignees,
    DEFAULT_PROPERTIES.milestone,
    DEFAULT_PROPERTIES.reviewState,
    DEFAULT_PROPERTIES.ciState,
    DEFAULT_PROPERTIES.updatedAt,
  ]);
  assert.deepEqual(new Set(Object.keys(props)), expectedKeys);
});

test("buildNotionProperties sanitizes select/multi_select names", () => {
  const item = makeItem({
    labels: ["a,b", "  spaced  ", "", "x".repeat(200)],
    assignees: ["ok", ",,"],
  });
  const props = buildNotionProperties(item, DEFAULT_PROPERTIES);
  const p = DEFAULT_PROPERTIES;
  const labels = (props[p.labels] as { multi_select: Array<{ name: string }> })
    .multi_select;
  assert.deepEqual(
    labels.map((l) => l.name),
    ["ab", "spaced", "x".repeat(100)],
  );
  const assignees = (
    props[p.assignees] as { multi_select: Array<{ name: string }> }
  ).multi_select;
  assert.deepEqual(
    assignees.map((a) => a.name),
    ["ok"],
  );
});

// ---------------------------------------------------------------------------
// fetchItem / listRepoItems
// ---------------------------------------------------------------------------

test("fetchItem fetches an issue with correct headers", async () => {
  const config = makeConfig();
  const { fetchFn, calls } = mockRouter((call) => {
    assert.equal(
      call.url,
      "https://api.github.com/repos/allenlabs/x/issues/3",
    );
    return jsonResponse({
      number: 3,
      title: "Fix the thing",
      html_url: "https://github.com/allenlabs/x/issues/3",
      state: "open",
      labels: [{ name: "bug" }],
      assignees: [{ login: "octocat" }],
      milestone: null,
      updated_at: "2025-01-15T10:00:00Z",
    });
  });
  const item = await fetchItem(config, "allenlabs/x", "issue", 3, fetchFn);
  assert.equal(item.key, "allenlabs/x#issue#3");
  assert.equal(item.type, "issue");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers["accept"], "application/vnd.github+json");
  assert.equal(calls[0].headers["user-agent"], "notion-github-bridge");
  assert.equal(
    calls[0].headers["authorization"],
    "Bearer test-github-token",
  );
});

test("fetchItem fetches a PR via /pulls/ and detects merged", async () => {
  const config = makeConfig();
  const { fetchFn, calls } = mockRouter((call) => {
    assert.equal(call.url, "https://api.github.com/repos/allenlabs/x/pulls/7");
    return jsonResponse({
      number: 7,
      title: "Add feature",
      html_url: "https://github.com/allenlabs/x/pull/7",
      state: "closed",
      merged: true,
      merged_at: "2025-01-15T12:00:00Z",
      updated_at: "2025-01-15T12:00:00Z",
    });
  });
  const item = await fetchItem(config, "allenlabs/x", "pull_request", 7, fetchFn);
  assert.equal(item.state, "merged");
  assert.equal(item.type, "pull_request");
  assert.equal(calls.length, 1);
});

test("fetchItem throws on non-2xx with status in message", async () => {
  const config = makeConfig();
  const { fetchFn } = mockRouter(() => jsonResponse({ message: "Not Found" }, 404));
  await assert.rejects(
    () => fetchItem(config, "allenlabs/x", "issue", 999, fetchFn),
    /404/,
  );
});

test("listRepoItems paginates until a short page", async () => {
  const config = makeConfig();
  const pages: Record<number, unknown[]> = {
    1: Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      title: `Issue ${i + 1}`,
      html_url: `https://github.com/allenlabs/x/issues/${i + 1}`,
      state: "open",
      updated_at: "2025-01-15T10:00:00Z",
    })),
    2: [
      {
        number: 101,
        title: "PR 101",
        html_url: "https://github.com/allenlabs/x/pull/101",
        state: "closed",
        pull_request: { url: "https://api.github.com/repos/allenlabs/x/pulls/101" },
        updated_at: "2025-01-15T10:00:00Z",
      },
      {
        number: 102,
        title: "Issue 102",
        html_url: "https://github.com/allenlabs/x/issues/102",
        state: "open",
        updated_at: "2025-01-15T10:00:00Z",
      },
    ],
  };
  const { fetchFn, calls } = mockRouter((call) => {
    const m = /[?&]page=(\d+)/.exec(call.url);
    const page = m ? parseInt(m[1], 10) : 1;
    return jsonResponse(pages[page] ?? []);
  });
  const items = await listRepoItems(config, "allenlabs/x", fetchFn);
  assert.equal(items.length, 102);
  assert.equal(calls.length, 2);
  // The item with pull_request field is typed as PR
  const pr = items.find((i) => i.number === 101);
  assert.equal(pr!.type, "pull_request");
  assert.equal(pr!.state, "closed");
  const issue = items.find((i) => i.number === 102);
  assert.equal(issue!.type, "issue");
});

// ---------------------------------------------------------------------------
// findPageIdByKey / upsertItem
// ---------------------------------------------------------------------------

test("findPageIdByKey returns null when query is empty", async () => {
  const config = makeConfig();
  const { fetchFn, calls } = mockRouter((call) => {
    assert.equal(
      call.url,
      "https://api.notion.com/v1/databases/test-db-id/query",
    );
    assert.equal(call.method, "POST");
    return jsonResponse({ results: [] });
  });
  const id = await findPageIdByKey(config, "allenlabs/x#issue#3", fetchFn);
  assert.equal(id, null);
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].body!);
  assert.equal(body.filter.property, DEFAULT_PROPERTIES.key);
  assert.equal(body.filter.rich_text.equals, "allenlabs/x#issue#3");
  assert.equal(body.page_size, 1);
  assert.equal(calls[0].headers["authorization"], "Bearer test-notion-token");
  assert.equal(calls[0].headers["notion-version"], "2022-06-28");
});

test("findPageIdByKey returns the page id on a hit", async () => {
  const config = makeConfig();
  const { fetchFn } = mockRouter(() =>
    jsonResponse({ results: [{ id: "page-123" }] }),
  );
  const id = await findPageIdByKey(config, "k", fetchFn);
  assert.equal(id, "page-123");
});

test("upsertItem creates a page when no existing page is found", async () => {
  const config = makeConfig();
  const item = makeItem();
  const { fetchFn, calls } = mockRouter((call) => {
    if (call.url.includes("/query")) {
      return jsonResponse({ results: [] });
    }
    if (call.url === "https://api.notion.com/v1/pages" && call.method === "POST") {
      return jsonResponse({ id: "new-page-id" });
    }
    throw new Error(`Unexpected call: ${call.method} ${call.url}`);
  });
  const result = await upsertItem(config, item, fetchFn);
  assert.equal(result.action, "created");
  assert.equal(result.pageId, "new-page-id");
  assert.equal(result.key, item.key);
  assert.equal(calls.length, 2);

  const createCall = calls[1];
  const body = JSON.parse(createCall.body!);
  assert.deepEqual(body.parent, { database_id: "test-db-id" });
  assert.ok(body.properties);
});

test("upsertItem updates (PATCH) when an existing page is found", async () => {
  const config = makeConfig();
  const item = makeItem();
  const { fetchFn, calls } = mockRouter((call) => {
    if (call.url.includes("/query")) {
      return jsonResponse({ results: [{ id: "existing-page-id" }] });
    }
    if (
      call.url === "https://api.notion.com/v1/pages/existing-page-id" &&
      call.method === "PATCH"
    ) {
      return jsonResponse({ id: "existing-page-id" });
    }
    throw new Error(`Unexpected call: ${call.method} ${call.url}`);
  });
  const result = await upsertItem(config, item, fetchFn);
  assert.equal(result.action, "updated");
  assert.equal(result.pageId, "existing-page-id");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, "PATCH");
});

test("upsertItemToPage PATCHes an existing page", async () => {
  const config = makeConfig();
  const item = makeItem();
  const { fetchFn, calls } = mockRouter((call) => {
    assert.equal(call.url, "https://api.notion.com/v1/pages/page-42");
    assert.equal(call.method, "PATCH");
    return jsonResponse({ id: "page-42" });
  });
  const result = await upsertItemToPage(config, item, "page-42", fetchFn);
  assert.equal(result.action, "updated");
  assert.equal(result.pageId, "page-42");
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].body!);
  assert.ok(body.properties);
  assert.equal(body.parent, undefined);
});

test("upsertItem throws on Notion error with status and body excerpt", async () => {
  const config = makeConfig();
  const item = makeItem();
  const { fetchFn } = mockRouter((call) => {
    if (call.url.includes("/query")) {
      return jsonResponse({ results: [] });
    }
    return new Response("bad_request: something went wrong", { status: 400 });
  });
  await assert.rejects(
    () => upsertItem(config, item, fetchFn),
    (err: Error) => {
      assert.match(err.message, /400/);
      assert.match(err.message, /bad_request/);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// handleWebhook
// ---------------------------------------------------------------------------

test("handleWebhook returns 405 for non-POST", async () => {
  const config = makeConfig();
  const { fetchFn } = mockRouter(() => jsonResponse({}));
  const req = new Request("https://x/webhook", { method: "GET" });
  const res = await handleWebhook(req, config, fetchFn);
  assert.equal(res.status, 405);
});

test("handleWebhook returns 401 on bad signature", async () => {
  const config = makeConfig();
  const { fetchFn, calls } = mockRouter(() => jsonResponse({}));
  const req = makeWebhookRequest("issues", { foo: "bar" }, "wrong-secret");
  const res = await handleWebhook(req, config, fetchFn);
  assert.equal(res.status, 401);
  const body = (await res.json()) as Record<string, any>;
  assert.equal(body.ok, false);
  // No Notion/GitHub calls should have been made
  assert.equal(calls.length, 0);
});

test("handleWebhook returns 401 when signature header is missing", async () => {
  const config = makeConfig();
  const { fetchFn } = mockRouter(() => jsonResponse({}));
  const req = new Request("https://x/webhook", {
    method: "POST",
    headers: { "x-github-event": "issues" },
    body: "{}",
  });
  const res = await handleWebhook(req, config, fetchFn);
  assert.equal(res.status, 401);
});

test("handleWebhook returns 400 on invalid JSON", async () => {
  const config = makeConfig();
  const { fetchFn } = mockRouter(() => jsonResponse({}));
  const rawBody = "not json{";
  const sig = signPayload(WEBHOOK_SECRET, rawBody);
  const req = new Request("https://x/webhook", {
    method: "POST",
    headers: {
      "x-github-event": "issues",
      "x-hub-signature-256": sig,
    },
    body: rawBody,
  });
  const res = await handleWebhook(req, config, fetchFn);
  assert.equal(res.status, 400);
});

test("handleWebhook handles ping event", async () => {
  const config = makeConfig();
  const { fetchFn, calls } = mockRouter(() => jsonResponse({}));
  const req = makeWebhookRequest("ping", { zen: "Keep it logically awesome." });
  const res = await handleWebhook(req, config, fetchFn);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, any>;
  assert.deepEqual(body, { ok: true, event: "ping" });
  assert.equal(calls.length, 0);
});

test("handleWebhook returns 200 ignored for unparseable events", async () => {
  const config = makeConfig();
  const { fetchFn, calls } = mockRouter(() => jsonResponse({}));
  const req = makeWebhookRequest("star", {
    repository: { full_name: "a/b" },
  });
  const res = await handleWebhook(req, config, fetchFn);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, any>;
  assert.deepEqual(body, { ok: true, ignored: "star" });
  assert.equal(calls.length, 0);
});

test("handleWebhook happy path creates a Notion page", async () => {
  const config = makeConfig();
  const { fetchFn, calls } = mockRouter((call) => {
    if (call.url.includes("/query")) {
      return jsonResponse({ results: [] });
    }
    if (call.url === "https://api.notion.com/v1/pages") {
      return jsonResponse({ id: "created-page-id" });
    }
    throw new Error(`Unexpected: ${call.url}`);
  });

  const payload = {
    repository: { full_name: "allenlabs/x" },
    issue: {
      number: 3,
      title: "Fix the thing",
      html_url: "https://github.com/allenlabs/x/issues/3",
      state: "open",
      labels: [{ name: "bug" }],
      assignees: [{ login: "octocat" }],
      milestone: null,
      updated_at: "2025-01-15T10:00:00Z",
    },
  };
  const req = makeWebhookRequest("issues", payload);
  const res = await handleWebhook(req, config, fetchFn);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, any>;
  assert.equal(body.ok, true);
  assert.equal(body.action, "created");
  assert.equal(body.key, "allenlabs/x#issue#3");
  assert.equal(calls.length, 2);
});

test("handleWebhook returns 502 when Notion upsert fails", async () => {
  const config = makeConfig();
  const { fetchFn } = mockRouter((call) => {
    if (call.url.includes("/query")) {
      return jsonResponse({ results: [] });
    }
    return new Response("internal error", { status: 500 });
  });
  const payload = {
    repository: { full_name: "allenlabs/x" },
    issue: {
      number: 3,
      title: "T",
      html_url: "https://github.com/allenlabs/x/issues/3",
      state: "open",
      updated_at: "2025-01-15T10:00:00Z",
    },
  };
  const req = makeWebhookRequest("issues", payload);
  const res = await handleWebhook(req, config, fetchFn);
  assert.equal(res.status, 502);
  const body = (await res.json()) as Record<string, any>;
  assert.equal(body.ok, false);
  // Should not leak the webhook secret or notion token
  const bodyStr = JSON.stringify(body);
  assert.equal(bodyStr.includes(WEBHOOK_SECRET), false);
  assert.equal(bodyStr.includes("test-notion-token"), false);
});

// ---------------------------------------------------------------------------
// reconcile
// ---------------------------------------------------------------------------

test("reconcile lists repos and upserts each item, counting results", async () => {
  const config = makeConfig({ repos: ["allenlabs/x", "allenlabs/y"] });

  const githubItems: Record<string, unknown[]> = {
    "allenlabs/x": [
      {
        number: 1,
        title: "X issue 1",
        html_url: "https://github.com/allenlabs/x/issues/1",
        state: "open",
        updated_at: "2025-01-15T10:00:00Z",
      },
      {
        number: 2,
        title: "X PR 2",
        html_url: "https://github.com/allenlabs/x/pull/2",
        state: "closed",
        pull_request: {},
        updated_at: "2025-01-15T10:00:00Z",
      },
    ],
    "allenlabs/y": [
      {
        number: 5,
        title: "Y issue 5",
        html_url: "https://github.com/allenlabs/y/issues/5",
        state: "open",
        updated_at: "2025-01-15T10:00:00Z",
      },
    ],
  };

  // Track which keys already exist in "Notion"
  const existingKeys = new Set(["allenlabs/x#issue#1"]);

  const { fetchFn } = mockRouter((call) => {
    // GitHub list
    const ghMatch = /api\.github\.com\/repos\/([^/]+\/[^/]+)\/issues/.exec(call.url);
    if (ghMatch) {
      const repo = ghMatch[1];
      return jsonResponse(githubItems[repo] ?? []);
    }
    // Notion query
    if (call.url.includes("/query")) {
      const body = JSON.parse(call.body!);
      const key = body.filter.rich_text.equals;
      if (existingKeys.has(key)) {
        return jsonResponse({ results: [{ id: `page-for-${key}` }] });
      }
      return jsonResponse({ results: [] });
    }
    // Notion create
    if (call.url === "https://api.notion.com/v1/pages" && call.method === "POST") {
      return jsonResponse({ id: "new-page" });
    }
    // Notion update
    if (call.method === "PATCH") {
      return jsonResponse({ id: "updated-page" });
    }
    throw new Error(`Unexpected: ${call.method} ${call.url}`);
  });

  const summary = await reconcile(config, fetchFn);
  assert.equal(summary.repos, 2);
  assert.equal(summary.items, 3);
  assert.equal(summary.created, 2); // x#pull_request#2 and y#issue#5
  assert.equal(summary.updated, 1); // x#issue#1 already existed
});

// ---------------------------------------------------------------------------
// handleRequest
// ---------------------------------------------------------------------------

test("handleRequest GET /health returns 200 ok", async () => {
  const config = makeConfig();
  const { fetchFn } = mockRouter(() => jsonResponse({}));
  const req = new Request("https://x/health", { method: "GET" });
  const res = await handleRequest(req, config, fetchFn);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, any>;
  assert.deepEqual(body, { ok: true });
});

test("handleRequest POST /reconcile requires auth", async () => {
  const config = makeConfig();
  const { fetchFn, calls } = mockRouter(() => jsonResponse({}));

  // No auth header
  const reqNoAuth = new Request("https://x/reconcile", { method: "POST" });
  const resNoAuth = await handleRequest(reqNoAuth, config, fetchFn);
  assert.equal(resNoAuth.status, 401);

  // Wrong secret
  const reqWrong = new Request("https://x/reconcile", {
    method: "POST",
    headers: { Authorization: "Bearer wrong" },
  });
  const resWrong = await handleRequest(reqWrong, config, fetchFn);
  assert.equal(resWrong.status, 401);

  assert.equal(calls.length, 0);
});

test("handleRequest POST /reconcile with valid auth runs reconcile", async () => {
  const config = makeConfig({ repos: ["allenlabs/x"] });
  const { fetchFn } = mockRouter((call) => {
    if (/api\.github\.com/.test(call.url)) {
      return jsonResponse([
        {
          number: 1,
          title: "Issue 1",
          html_url: "https://github.com/allenlabs/x/issues/1",
          state: "open",
          updated_at: "2025-01-15T10:00:00Z",
        },
      ]);
    }
    if (call.url.includes("/query")) {
      return jsonResponse({ results: [] });
    }
    if (call.url === "https://api.notion.com/v1/pages") {
      return jsonResponse({ id: "new-page" });
    }
    throw new Error(`Unexpected: ${call.url}`);
  });

  const req = new Request("https://x/reconcile", {
    method: "POST",
    headers: { Authorization: `Bearer ${RECONCILE_SECRET}` },
  });
  const res = await handleRequest(req, config, fetchFn);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, any>;
  assert.equal(body.ok, true);
  assert.equal(body.repos, 1);
  assert.equal(body.items, 1);
  assert.equal(body.created, 1);
  assert.equal(body.updated, 0);
});

test("handleRequest returns 404 for unknown routes", async () => {
  const config = makeConfig();
  const { fetchFn } = mockRouter(() => jsonResponse({}));
  const req = new Request("https://x/nope", { method: "GET" });
  const res = await handleRequest(req, config, fetchFn);
  assert.equal(res.status, 404);
});

test("handleRequest routes POST /webhook to handleWebhook", async () => {
  const config = makeConfig();
  const { fetchFn } = mockRouter((call) => {
    if (call.url.includes("/query")) return jsonResponse({ results: [] });
    if (call.url === "https://api.notion.com/v1/pages") {
      return jsonResponse({ id: "p" });
    }
    throw new Error(`Unexpected: ${call.url}`);
  });
  const payload = {
    repository: { full_name: "allenlabs/x" },
    issue: {
      number: 3,
      title: "T",
      html_url: "https://github.com/allenlabs/x/issues/3",
      state: "open",
      updated_at: "2025-01-15T10:00:00Z",
    },
  };
  const req = makeWebhookRequest("issues", payload);
  // Rewrite URL to match the router
  const routedReq = new Request("https://x/webhook", req);
  const res = await handleRequest(routedReq, config, fetchFn);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, any>;
  assert.equal(body.ok, true);
  assert.equal(body.action, "created");
});
