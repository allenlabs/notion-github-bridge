import type { BridgeConfig, FetchFn } from "./types.ts";
import { listRepoItems, parseWebhook, verifySignature } from "./github.ts";
import { upsertItem } from "./notion.ts";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return "unknown error";
}

export async function handleWebhook(
  request: Request,
  config: BridgeConfig,
  fetchFn: FetchFn,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(405, { ok: false, error: "method not allowed" });
  }

  const rawBody = await request.text();
  const signature = request.headers.get("x-hub-signature-256");
  const valid = await verifySignature(config.webhookSecret, rawBody, signature);
  if (!valid) {
    return jsonResponse(401, { ok: false, error: "invalid signature" });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return jsonResponse(400, { ok: false, error: "invalid JSON body" });
  }

  const event = request.headers.get("x-github-event") ?? "";

  if (event === "ping") {
    return jsonResponse(200, { ok: true, event: "ping" });
  }

  const item = parseWebhook(event, payload);
  if (item === null) {
    return jsonResponse(200, { ok: true, ignored: event });
  }

  try {
    const result = await upsertItem(config, item, fetchFn);
    return jsonResponse(200, {
      ok: true,
      action: result.action,
      key: result.key,
    });
  } catch (err) {
    return jsonResponse(502, { ok: false, error: errorMessage(err) });
  }
}

export interface ReconcileSummary {
  repos: number;
  items: number;
  created: number;
  updated: number;
}

export async function reconcile(
  config: BridgeConfig,
  fetchFn: FetchFn,
): Promise<ReconcileSummary> {
  let items = 0;
  let created = 0;
  let updated = 0;

  for (const repo of config.repos) {
    const repoItems = await listRepoItems(config, repo, fetchFn);
    for (const item of repoItems) {
      items++;
      const result = await upsertItem(config, item, fetchFn);
      if (result.action === "created") created++;
      else updated++;
    }
  }

  return { repos: config.repos.length, items, created, updated };
}

export async function handleRequest(
  request: Request,
  config: BridgeConfig,
  fetchFn: FetchFn,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "GET" && path === "/health") {
    return jsonResponse(200, { ok: true });
  }

  if (request.method === "POST" && path === "/webhook") {
    return handleWebhook(request, config, fetchFn);
  }

  if (request.method === "POST" && path === "/reconcile") {
    const auth = request.headers.get("Authorization");
    if (auth !== `Bearer ${config.reconcileSecret}`) {
      return jsonResponse(401, { ok: false, error: "unauthorized" });
    }
    try {
      const summary = await reconcile(config, fetchFn);
      return jsonResponse(200, { ok: true, ...summary });
    } catch (err) {
      return jsonResponse(502, { ok: false, error: errorMessage(err) });
    }
  }

  return jsonResponse(404, { ok: false, error: "not found" });
}
