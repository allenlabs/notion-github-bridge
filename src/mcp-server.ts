// Minimal stdio MCP server for the notion-github-bridge.
//
// Protocol: newline-delimited JSON-RPC 2.0 over stdio, no dependencies.
// Reads one JSON request per line from stdin, writes one JSON response per
// line to stdout. Nothing else may ever be written to stdout; diagnostics go
// to stderr. Tool execution errors are returned as result content with
// isError: true, not as JSON-RPC protocol errors.

import { createInterface } from "node:readline";
import { loadConfig } from "./config.ts";
import type { BridgeConfig } from "./types.ts";
import { TOOLS, callTool } from "./mcp.ts";

let config: BridgeConfig;
try {
  config = loadConfig(process.env);
} catch (err) {
  console.error(`Failed to load configuration: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

function send(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id: unknown, result: unknown): void {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id: unknown, code: number, message: string): void {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

// A disconnected client (closed pipe) must not crash the server with EPIPE.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
  throw err;
});

function toolErrorResult(id: unknown, text: string): void {
  sendResult(id, { content: [{ type: "text", text }], isError: true });
}

function isValidId(v: unknown): boolean {
  return v === null || typeof v === "string" || typeof v === "number";
}

async function handleMessage(msg: JsonRpcMessage): Promise<void> {
  // A notification is a Request object WITHOUT an "id" member; an explicit
  // "id": null is a regular request and MUST get a reply with id null.
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
  const id = msg.id;

  if (msg.jsonrpc !== "2.0") {
    sendError(
      hasId && isValidId(id) ? id : null,
      -32600,
      'Invalid Request: "jsonrpc" must be "2.0"',
    );
    return;
  }
  if (typeof msg.method !== "string" || msg.method === "") {
    sendError(hasId && isValidId(id) ? id : null, -32600, "Invalid Request: missing or invalid method");
    return;
  }
  if (hasId && !isValidId(id)) {
    sendError(null, -32600, "Invalid Request: id must be a string, number, or null");
    return;
  }
  // Notifications (e.g. notifications/initialized) never get a reply.
  if (!hasId) return;
  if (
    msg.params !== undefined &&
    (msg.params === null || typeof msg.params !== "object" || Array.isArray(msg.params))
  ) {
    sendError(id, -32602, "Invalid params: expected an object");
    return;
  }

  const method = msg.method as string;
  const params = (msg.params ?? {}) as Record<string, unknown>;

  switch (method) {
    case "initialize": {
      const protocolVersion =
        typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
      sendResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "notion-github-bridge", version: "0.1.0" },
      });
      return;
    }
    case "ping": {
      sendResult(id, {});
      return;
    }
    case "tools/list": {
      sendResult(id, { tools: TOOLS });
      return;
    }
    case "tools/call": {
      const name = params.name;
      if (typeof name !== "string" || name === "") {
        toolErrorResult(id, 'tools/call requires a string "name" parameter');
        return;
      }
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      try {
        const result = await callTool(name, args, config, fetch);
        sendResult(id, {
          content: [{ type: "text", text: JSON.stringify(result) ?? "null" }],
        });
      } catch (err) {
        // Tool errors are result content with isError: true, not protocol errors.
        toolErrorResult(id, err instanceof Error ? err.message : String(err));
      }
      return;
    }
    default: {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  }
}

async function handleLine(line: string): Promise<void> {
  const trimmed = line.trim();
  if (trimmed === "") return;
  let msg: unknown;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, "Parse error: invalid JSON");
    return;
  }
  if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
    sendError(null, -32600, "Invalid Request: expected a single JSON object");
    return;
  }
  await handleMessage(msg as JsonRpcMessage);
}

// Process lines sequentially so responses stay in request order.
let chain: Promise<void> = Promise.resolve();
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  chain = chain.then(() => handleLine(line)).catch((err: unknown) => {
    console.error("mcp-server internal error:", err);
  });
});
