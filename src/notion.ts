import type {
  BridgeConfig,
  FetchFn,
  GitHubItem,
  PropertyNames,
  UpsertResult,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Property payload construction
// ---------------------------------------------------------------------------

function sanitizeSelectName(name: string): string | null {
  const cleaned = name.replace(/,/g, "").trim();
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, 100);
}

function richTextProp(value: string | null): Record<string, unknown> {
  if (value === null || value === "") {
    return { rich_text: [] };
  }
  return { rich_text: [{ text: { content: value } }] };
}

function selectProp(value: string): Record<string, unknown> {
  const name = sanitizeSelectName(value) ?? value;
  return { select: { name } };
}

function multiSelectProp(values: string[]): Record<string, unknown> {
  const names: Array<{ name: string }> = [];
  for (const v of values) {
    const name = sanitizeSelectName(v);
    if (name !== null) names.push({ name });
  }
  return { multi_select: names };
}

export function buildNotionProperties(
  item: GitHubItem,
  properties: PropertyNames,
): Record<string, unknown> {
  const props: Record<string, unknown> = {};

  props[properties.title] = { title: [{ text: { content: item.title } }] };
  props[properties.key] = richTextProp(item.key);
  props[properties.repo] = richTextProp(item.repo);
  props[properties.milestone] = richTextProp(item.milestone);
  props[properties.reviewState] = richTextProp(item.reviewState);
  props[properties.ciState] = richTextProp(item.ciState);

  props[properties.type] = selectProp(item.type);
  props[properties.state] = selectProp(item.state);
  props[properties.number] = { number: item.number };
  props[properties.url] = { url: item.url };
  props[properties.labels] = multiSelectProp(item.labels);
  props[properties.assignees] = multiSelectProp(item.assignees);
  props[properties.updatedAt] = { date: { start: item.updatedAt } };

  // Notion-owned fields (dueDate, priority, project, notes) are intentionally
  // absent — the bridge never writes them.
  return props;
}

// ---------------------------------------------------------------------------
// Notion API helpers
// ---------------------------------------------------------------------------

function notionHeaders(config: BridgeConfig): Record<string, string> {
  return {
    Authorization: `Bearer ${config.notionToken}`,
    "Notion-Version": "2022-06-28",
    "Content-Type": "application/json",
  };
}

async function notionError(res: Response, action: string): Promise<Error> {
  let excerpt = "";
  try {
    const text = await res.text();
    excerpt = text.slice(0, 200);
  } catch {
    // ignore body read failures
  }
  return new Error(`Notion ${action} failed with status ${res.status}: ${excerpt}`);
}

export async function findPageIdByKey(
  config: BridgeConfig,
  key: string,
  fetchFn: FetchFn,
): Promise<string | null> {
  const url = `https://api.notion.com/v1/databases/${config.notionDatabaseId}/query`;
  const body = {
    filter: {
      property: config.properties.key,
      rich_text: { equals: key },
    },
    page_size: 1,
  };
  const res = await fetchFn(url, {
    method: "POST",
    headers: notionHeaders(config),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw notionError(res, "query");
  }
  const data = (await res.json()) as { results?: Array<{ id?: unknown }> };
  const results = Array.isArray(data.results) ? data.results : [];
  for (const r of results) {
    if (r !== null && typeof r === "object" && typeof r.id === "string") {
      return r.id;
    }
  }
  return null;
}

export async function upsertItemToPage(
  config: BridgeConfig,
  item: GitHubItem,
  pageId: string,
  fetchFn: FetchFn,
): Promise<UpsertResult> {
  const properties = buildNotionProperties(item, config.properties);
  const url = `https://api.notion.com/v1/pages/${pageId}`;
  const res = await fetchFn(url, {
    method: "PATCH",
    headers: notionHeaders(config),
    body: JSON.stringify({ properties }),
  });
  if (!res.ok) {
    throw notionError(res, "update");
  }
  return { action: "updated", pageId, key: item.key };
}

export async function upsertItem(
  config: BridgeConfig,
  item: GitHubItem,
  fetchFn: FetchFn,
): Promise<UpsertResult> {
  const existingPageId = await findPageIdByKey(config, item.key, fetchFn);
  if (existingPageId !== null) {
    return upsertItemToPage(config, item, existingPageId, fetchFn);
  }

  const properties = buildNotionProperties(item, config.properties);
  const url = "https://api.notion.com/v1/pages";
  const body = {
    parent: { database_id: config.notionDatabaseId },
    properties,
  };
  const res = await fetchFn(url, {
    method: "POST",
    headers: notionHeaders(config),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw notionError(res, "create");
  }
  const data = (await res.json()) as { id?: unknown };
  const pageId = typeof data.id === "string" ? data.id : "";
  return { action: "created", pageId, key: item.key };
}
