#!/usr/bin/env node
/**
 * Clavis MCP Server
 *
 * Exposes Clavis credential management to Claude Desktop and other MCP clients.
 * Configure via environment variable:
 *   CLAVIS_API_KEY — your Clavis JWT (from POST /v1/auth/login)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const BASE_URL = "https://clavisagent.com";

const apiKey = process.env.CLAVIS_API_KEY;
if (!apiKey) {
  console.error("[clavis-mcp] Error: CLAVIS_API_KEY environment variable is not set.");
  process.exit(1);
}

const authHeaders: Record<string, string> = {
  Authorization: `Bearer ${apiKey}`,
  "Content-Type": "application/json",
};

interface ServiceToken {
  access_token: string;
  token_type?: string;
  expires_in?: number;
}

interface ServiceSummary {
  name: string;
  id: string;
  is_active: boolean;
  created_at: string;
}

async function clavisGet<T>(path: string): Promise<T> {
  const url = `${BASE_URL}${path}`;
  const res = await fetch(url, { headers: authHeaders });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { detail?: string; message?: string };
      detail = body.detail ?? body.message ?? detail;
    } catch {
      // ignore parse error — use status code only
    }
    throw new Error(`Clavis API error on ${path}: ${detail}`);
  }
  return res.json() as Promise<T>;
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "clavis",
  version: "0.1.0",
});

// ── Tool 1: get_credentials ────────────────────────────────────────────────
server.tool(
  "get_credentials",
  "Retrieve a valid access token or API key for a named service from Clavis. " +
    "Clavis handles token refresh and rotation automatically.",
  {
    service_name: z
      .string()
      .min(1)
      .describe("The name of the service to retrieve credentials for (e.g. 'github', 'openai')"),
  },
  async ({ service_name }) => {
    const data = await clavisGet<ServiceToken>(`/v1/tokens/${service_name}`);
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              service: service_name,
              access_token: data.access_token,
              token_type: data.token_type ?? "Bearer",
              ...(data.expires_in != null && { expires_in_seconds: data.expires_in }),
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

// ── Tool 2: list_services ─────────────────────────────────────────────────
server.tool(
  "list_services",
  "List all services configured in Clavis for the authenticated developer.",
  {},
  async () => {
    const data = await clavisGet<ServiceSummary[] | { services?: ServiceSummary[] }>("/v1/services");
    // Normalise: API may return an array directly or wrapped in { services: [...] }
    const services: ServiceSummary[] = Array.isArray(data)
      ? data
      : data.services ?? [];
    const active = services.filter((s) => s.is_active);
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              total: services.length,
              active: active.length,
              services: services.map((s) => ({
                name: s.name,
                id: s.id,
                is_active: s.is_active,
                created_at: s.created_at,
              })),
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

// ── Tool 3: check_credential_status ───────────────────────────────────────
server.tool(
  "check_credential_status",
  "Check the validity and rate-limit status of credentials for a service. " +
    "NOTE: The /v1/credentials/{service}/check endpoint is not yet implemented — " +
    "returns a stub response until the API endpoint is live.",
  {
    service_name: z
      .string()
      .min(1)
      .describe("The name of the service to check (e.g. 'github', 'openai')"),
  },
  async ({ service_name }) => {
    // Stub — endpoint /v1/credentials/{service_name}/check is not yet implemented.
    // When the endpoint goes live, replace the body below with:
    //   const data = await clavisGet<CredentialStatus>(`/v1/credentials/${service_name}/check`);
    //   return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    const stub = {
      service_name,
      valid: true,
      expires_in: undefined,
      rate_limit_remaining: undefined,
      note: "check_credential_status is stubbed — /v1/credentials/{service}/check not yet implemented.",
    };
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(stub, null, 2),
        },
      ],
    };
  }
);

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[clavis-mcp] Server running on stdio");
}

main().catch((err) => {
  console.error("[clavis-mcp] Fatal error:", err);
  process.exit(1);
});
