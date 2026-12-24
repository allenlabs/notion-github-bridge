import { DEFAULT_PROPERTIES } from "./types.ts";
import type { BridgeConfig, PropertyNames } from "./types.ts";

export interface Env {
  NOTION_TOKEN?: string;
  NOTION_DATABASE_ID?: string;
  GITHUB_TOKEN?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  RECONCILE_SECRET?: string;
  /** Optional shared secret required in X-Gateway-Secret header. */
  GATEWAY_SECRET?: string;
  /** Comma-separated "owner/name" list for reconciliation. */
  GITHUB_REPOS?: string;
  /** Optional JSON object overriding Notion property names. */
  NOTION_PROPERTIES_JSON?: string;
}

export function loadConfig(env: Env): BridgeConfig {
  const missing: string[] = [];
  if (!env.NOTION_TOKEN) missing.push("NOTION_TOKEN");
  if (!env.NOTION_DATABASE_ID) missing.push("NOTION_DATABASE_ID");
  if (!env.GITHUB_WEBHOOK_SECRET) missing.push("GITHUB_WEBHOOK_SECRET");
  if (missing.length > 0) {
    throw new Error(`Missing required configuration: ${missing.join(", ")}`);
  }
  let properties: PropertyNames = { ...DEFAULT_PROPERTIES };
  if (env.NOTION_PROPERTIES_JSON) {
    const overrides = JSON.parse(env.NOTION_PROPERTIES_JSON) as Partial<PropertyNames>;
    properties = { ...properties, ...overrides };
  }
  return {
    notionToken: env.NOTION_TOKEN as string,
    notionDatabaseId: env.NOTION_DATABASE_ID as string,
    githubToken: env.GITHUB_TOKEN ?? null,
    webhookSecret: env.GITHUB_WEBHOOK_SECRET as string,
    reconcileSecret: env.RECONCILE_SECRET ?? (env.GITHUB_WEBHOOK_SECRET as string),
    gatewaySecret: env.GATEWAY_SECRET ?? null,
    repos: (env.GITHUB_REPOS ?? "")
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean),
    properties,
  };
}
