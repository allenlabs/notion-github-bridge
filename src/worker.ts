import { loadConfig } from "./config.ts";
import type { Env } from "./config.ts";
import { handleRequest } from "./sync.ts";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const config = loadConfig(env);
      return await handleRequest(request, config, fetch);
    } catch {
      return new Response(
        JSON.stringify({ ok: false, error: "configuration error" }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
  },
};
