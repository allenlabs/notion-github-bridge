import type {
  BridgeConfig,
  FetchFn,
  GitHubItem,
  ItemState,
  ItemType,
} from "./types.ts";
import { itemKey } from "./types.ts";

// ---------------------------------------------------------------------------
// Signature verification (HMAC-SHA256, constant-time compare)
// ---------------------------------------------------------------------------

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function hmacSha256(secret: string, data: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return new Uint8Array(sig);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function verifySignature(
  secret: string,
  rawBody: string,
  signatureHeader: string | null,
): Promise<boolean> {
  if (!signatureHeader) return false;
  const match = /^sha256=([0-9a-f]{64})$/.exec(signatureHeader);
  if (!match) return false;
  const expected = await hmacSha256(secret, rawBody);
  const actual = hexToBytes(match[1]);
  return constantTimeEqual(expected, actual);
}

// ---------------------------------------------------------------------------
// Payload parsing helpers
// ---------------------------------------------------------------------------

function asString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function extractLabels(labels: unknown): string[] {
  if (!Array.isArray(labels)) return [];
  const out: string[] = [];
  for (const l of labels) {
    if (typeof l === "string") {
      out.push(l);
    } else if (
      l !== null &&
      typeof l === "object" &&
      typeof (l as Record<string, unknown>).name === "string"
    ) {
      out.push((l as Record<string, string>).name);
    }
  }
  return out;
}

function extractAssignees(assignees: unknown): string[] {
  if (!Array.isArray(assignees)) return [];
  const out: string[] = [];
  for (const a of assignees) {
    if (
      a !== null &&
      typeof a === "object" &&
      typeof (a as Record<string, unknown>).login === "string"
    ) {
      out.push((a as Record<string, string>).login);
    }
  }
  return out;
}

function extractMilestone(milestone: unknown): string | null {
  if (
    milestone !== null &&
    typeof milestone === "object" &&
    typeof (milestone as Record<string, unknown>).title === "string"
  ) {
    return (milestone as Record<string, string>).title;
  }
  return null;
}

function isMerged(raw: Record<string, unknown>): boolean {
  return (
    raw.merged === true ||
    (raw.merged_at !== null && raw.merged_at !== undefined)
  );
}

interface BuildOptions {
  detectMerged: boolean;
  reviewState?: string | null;
}

function buildItem(
  repo: string,
  type: ItemType,
  raw: Record<string, unknown>,
  opts: BuildOptions,
): GitHubItem | null {
  const number = asNumber(raw.number);
  const title = asString(raw.title);
  const url = asString(raw.html_url);
  const updatedAt = asString(raw.updated_at);
  const stateRaw = asString(raw.state);
  if (number === null || !title || !url || !updatedAt || !stateRaw) {
    return null;
  }

  let state: ItemState;
  if (opts.detectMerged && type === "pull_request" && isMerged(raw)) {
    state = "merged";
  } else {
    state = stateRaw === "closed" ? "closed" : "open";
  }

  return {
    key: itemKey(repo, type, number),
    repo,
    type,
    number,
    title,
    url,
    state,
    labels: extractLabels(raw.labels),
    assignees: extractAssignees(raw.assignees),
    milestone: extractMilestone(raw.milestone),
    reviewState: opts.reviewState ?? null,
    ciState: null,
    updatedAt,
  };
}

function repoFromPayload(p: Record<string, unknown>): string | null {
  const repo = p.repository;
  if (repo !== null && typeof repo === "object") {
    return asString((repo as Record<string, unknown>).full_name);
  }
  return null;
}

function mapReviewState(raw: string | null): string {
  if (raw === "approved") return "approved";
  if (raw === "changes_requested") return "changes_requested";
  return "pending";
}

// ---------------------------------------------------------------------------
// parseWebhook
// ---------------------------------------------------------------------------

export function parseWebhook(event: string, payload: unknown): GitHubItem | null {
  if (payload === null || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  const repo = repoFromPayload(p);
  if (!repo) return null;

  if (event === "issues") {
    const issue = p.issue;
    if (issue === null || typeof issue !== "object") return null;
    return buildItem(repo, "issue", issue as Record<string, unknown>, {
      detectMerged: false,
    });
  }

  if (event === "pull_request") {
    const pr = p.pull_request;
    if (pr === null || typeof pr !== "object") return null;
    return buildItem(repo, "pull_request", pr as Record<string, unknown>, {
      detectMerged: true,
    });
  }

  if (event === "pull_request_review") {
    const pr = p.pull_request;
    const review = p.review;
    if (pr === null || typeof pr !== "object") return null;
    if (review === null || typeof review !== "object") return null;
    const reviewState = mapReviewState(
      asString((review as Record<string, unknown>).state),
    );
    return buildItem(repo, "pull_request", pr as Record<string, unknown>, {
      detectMerged: true,
      reviewState,
    });
  }

  return null;
}

// ---------------------------------------------------------------------------
// fetchItem
// ---------------------------------------------------------------------------

function githubHeaders(config: BridgeConfig): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "notion-github-bridge",
  };
  if (config.githubToken) {
    headers.Authorization = `Bearer ${config.githubToken}`;
  }
  return headers;
}

export async function fetchItem(
  config: BridgeConfig,
  repo: string,
  type: ItemType,
  number: number,
  fetchFn: FetchFn,
): Promise<GitHubItem> {
  const kind = type === "pull_request" ? "pulls" : "issues";
  const url = `https://api.github.com/repos/${repo}/${kind}/${number}`;
  const res = await fetchFn(url, { headers: githubHeaders(config) });
  if (!res.ok) {
    throw new Error(
      `GitHub API error ${res.status} fetching ${repo} ${type} #${number}`,
    );
  }
  const raw = (await res.json()) as Record<string, unknown>;
  const item = buildItem(repo, type, raw, {
    detectMerged: type === "pull_request",
  });
  if (!item) {
    throw new Error(`Malformed GitHub response for ${repo} ${type} #${number}`);
  }
  return item;
}

// ---------------------------------------------------------------------------
// listRepoItems
// ---------------------------------------------------------------------------

export async function listRepoItems(
  config: BridgeConfig,
  repo: string,
  fetchFn: FetchFn,
): Promise<GitHubItem[]> {
  const items: GitHubItem[] = [];
  let page = 1;
  while (true) {
    const url = `https://api.github.com/repos/${repo}/issues?state=all&per_page=100&page=${page}`;
    const res = await fetchFn(url, { headers: githubHeaders(config) });
    if (!res.ok) {
      throw new Error(
        `GitHub API error ${res.status} listing ${repo} (page ${page})`,
      );
    }
    const rawList = (await res.json()) as unknown[];
    if (!Array.isArray(rawList)) {
      throw new Error(`Malformed GitHub list response for ${repo} page ${page}`);
    }
    for (const raw of rawList) {
      if (raw === null || typeof raw !== "object") continue;
      const obj = raw as Record<string, unknown>;
      const isPR = obj.pull_request !== undefined && obj.pull_request !== null;
      const type: ItemType = isPR ? "pull_request" : "issue";
      const item = buildItem(repo, type, obj, { detectMerged: false });
      if (item) items.push(item);
    }
    if (rawList.length < 100) break;
    page++;
  }
  return items;
}
