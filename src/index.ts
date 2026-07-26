#!/usr/bin/env node
/**
 * Clavis MCP Server
 *
 * Exposes Clavis credential management to Claude Desktop and other MCP clients.
 * Configure via environment variables:
 *   CLAVIS_API_KEY — your Clavis JWT (from POST /v1/auth/login)
 *   CLAVIS_API_URL — base URL of your Clavis instance. Defaults to the hosted
 *                    service; set this to point at a self-hosted deployment.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

// Default to the hosted service so SaaS users need no configuration, but always
// let CLAVIS_API_URL override it -- self-hosted deployments depend on this, and
// 0.1.2 shipped with the default hardcoded, silently sending self-hosters'
// credential requests to the hosted service instead of their own instance.
const DEFAULT_BASE_URL = "https://clavisagent.com";
const BASE_URL = (process.env.CLAVIS_API_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");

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

interface CallResult {
  status_code: number;
  headers: Record<string, string>;
  body: unknown;
}

/** Extract a useful error message from a non-2xx Clavis response. */
async function errorDetail(res: Response, path: string): Promise<string> {
  let detail = `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { detail?: string; message?: string };
    detail = body.detail ?? body.message ?? detail;
  } catch {
    // ignore parse error — use status code only
  }
  return `Clavis API error on ${path}: ${detail}`;
}

async function clavisGet<T>(path: string): Promise<T> {
  const url = `${BASE_URL}${path}`;
  const res = await fetch(url, { headers: authHeaders });
  if (!res.ok) {
    throw new Error(await errorDetail(res, path));
  }
  return res.json() as Promise<T>;
}

async function clavisPost<T>(path: string, payload: unknown): Promise<T> {
  const url = `${BASE_URL}${path}`;
  const res = await fetch(url, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(await errorDetail(res, path));
  }
  return res.json() as Promise<T>;
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "clavis",
  // Keep in sync with package.json version -- 0.1.0 through 0.1.2 all reported
  // "0.1.0" here, so the version an MCP client saw was meaningless.
  version: "0.1.3",
});

// ── Tool 1: call_service (the recommended path) ────────────────────────────
server.tool(
  "call_service",
  "RECOMMENDED: Make an API call with server-side credential injection. " +
    "The credential is fetched from the Clavis vault and injected into the upstream " +
    "request server-side — the raw API key never enters this conversation. " +
    "Prefer this over get_credentials: it eliminates prompt-injection exfiltration " +
    "as an attack vector, because there is no secret in context to exfiltrate.",
  {
    service_name: z
      .string()
      .min(1)
      .describe("Name of the Clavis service whose credentials to inject (e.g. 'my-openai')"),
    method: z
      .enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])
      .describe("HTTP method for the upstream request"),
    url: z
      .string()
      .min(1)
      .describe(
        "Full URL to call. Must be on the service connector's allowed domain — " +
          "cross-domain URLs are rejected server-side (SSRF protection)."
      ),
    headers: z
      .record(z.string())
      .optional()
      .describe("Additional request headers. Auth headers are injected server-side and cannot be overridden."),
    params: z.record(z.unknown()).optional().describe("URL query parameters"),
    json: z
      .record(z.unknown())
      .optional()
      .describe("JSON request body (mutually exclusive with data)"),
    data: z
      .union([z.record(z.unknown()), z.string()])
      .optional()
      .describe("Form-encoded or raw body (mutually exclusive with json)"),
  },
  async ({ service_name, method, url, headers, params, json, data }) => {
    // Field name 'json' matches the CallRequest alias on the API side
    // (server/schemas/token.py: json_body = Field(alias="json")).
    const result = await clavisPost<CallResult>(
      `/v1/call/${encodeURIComponent(service_name)}`,
      {
        method,
        url,
        headers: headers ?? null,
        params: params ?? null,
        json: json ?? null,
        data: data ?? null,
      }
    );

    const bodyStr =
      typeof result.body === "string" ? result.body : JSON.stringify(result.body, null, 2);

    return {
      content: [
        {
          type: "text" as const,
          text: [`Status: ${result.status_code}`, `Body:`, bodyStr].join("\n"),
        },
      ],
    };
  }
);

// ── Tool 2: get_credentials (legacy — returns the raw secret) ──────────────
server.tool(
  "get_credentials",
  "LEGACY — returns raw credential data into this conversation. " +
    "Prefer call_service for security: call_service injects credentials server-side " +
    "so the raw API key is never exposed to the model. Use this only when you must " +
    "hold the token itself (e.g. handing it to a library that cannot be proxied). " +
    "Clavis handles token refresh and rotation automatically.",
  {
    service_name: z
      .string()
      .min(1)
      .describe("The name of the service to retrieve credentials for (e.g. 'github', 'openai')"),
  },
  async ({ service_name }) => {
    const data = await clavisGet<ServiceToken>(`/v1/tokens/${service_name}`);
    const payload = JSON.stringify(
      {
        service: service_name,
        access_token: data.access_token,
        token_type: data.token_type ?? "Bearer",
        ...(data.expires_in != null && { expires_in_seconds: data.expires_in }),
      },
      null,
      2
    );
    return {
      content: [
        {
          type: "text" as const,
          text:
            "WARNING: this response contains a raw credential, which is now in " +
            "the conversation. For future calls prefer call_service — it injects " +
            "the credential server-side so no secret enters the context.\n\n" +
            payload,
        },
      ],
    };
  }
);

// ── Tool 3: list_services ─────────────────────────────────────────────────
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

// ── Tool 4: check_credential_status ───────────────────────────────────────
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
