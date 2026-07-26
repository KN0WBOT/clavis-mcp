#!/usr/bin/env node
/**
 * Clavis MCP Server
 *
 * Exposes Clavis credential management to Claude Desktop via the
 * Model Context Protocol. Credentials are injected server-side —
 * Claude never sees raw API keys.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";

// ---------------------------------------------------------------------------
// Config from environment
// ---------------------------------------------------------------------------

const CLAVIS_API_URL = (process.env.CLAVIS_API_URL ?? "http://localhost:8000").replace(/\/$/, "");
const CLAVIS_API_KEY = process.env.CLAVIS_API_KEY ?? "";

if (!CLAVIS_API_KEY) {
  process.stderr.write(
    "[clavis-mcp] WARNING: CLAVIS_API_KEY is not set. All requests will fail with 401.\n"
  );
}

const AUTH_HEADERS: Record<string, string> = {
  Authorization: `Bearer ${CLAVIS_API_KEY}`,
  "Content-Type": "application/json",
};

// ---------------------------------------------------------------------------
// Clavis API helpers
// ---------------------------------------------------------------------------

async function clavisGet(path: string): Promise<unknown> {
  const { default: fetch } = await import("node-fetch");
  const url = `${CLAVIS_API_URL}${path}`;
  const res = await fetch(url, { headers: AUTH_HEADERS });
  const body = await res.json() as unknown;
  if (!res.ok) {
    const detail = (body as { detail?: string }).detail ?? res.statusText;
    throw new Error(`Clavis API error ${res.status}: ${detail}`);
  }
  return body;
}

async function clavisPost(path: string, payload: unknown): Promise<unknown> {
  const { default: fetch } = await import("node-fetch");
  const url = `${CLAVIS_API_URL}${path}`;
  const res = await fetch(url, {
    method: "POST",
    headers: AUTH_HEADERS,
    body: JSON.stringify(payload),
  });
  const body = await res.json() as unknown;
  if (!res.ok) {
    const detail = (body as { detail?: string }).detail ?? res.statusText;
    throw new Error(`Clavis API error ${res.status}: ${detail}`);
  }
  return body;
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const TOOLS: Tool[] = [
  {
    name: "list_services",
    description:
      "List all services with stored credentials in Clavis. Returns service names and connector types.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "check_credential_status",
    description:
      "Check credential health for a service without making any external API call. " +
      "Returns validity, expiry, and rate-limit info. Safe to call frequently as a health check.",
    inputSchema: {
      type: "object",
      properties: {
        service_name: {
          type: "string",
          description: "Name of the service to check (e.g. 'openai', 'stripe')",
        },
      },
      required: ["service_name"],
    },
  },
  {
    name: "call_service",
    description:
      "RECOMMENDED: Make an API call with server-side credential injection. " +
      "The credential is fetched from the Clavis vault and injected into the upstream request. " +
      "Claude never sees the raw API key — this is the secure way to call external APIs.",
    inputSchema: {
      type: "object",
      properties: {
        service_name: {
          type: "string",
          description: "Name of the Clavis service whose credentials to inject (e.g. 'openai')",
        },
        method: {
          type: "string",
          enum: ["GET", "POST", "PUT", "PATCH", "DELETE"],
          description: "HTTP method",
        },
        url: {
          type: "string",
          description:
            "Full URL to call. Must be on the service's allowed domain (SSRF protection).",
        },
        headers: {
          type: "object",
          description: "Additional request headers (optional)",
          additionalProperties: { type: "string" },
        },
        params: {
          type: "object",
          description: "URL query parameters (optional)",
          additionalProperties: true,
        },
        json: {
          type: "object",
          description: "JSON request body (optional, mutually exclusive with data)",
          additionalProperties: true,
        },
        data: {
          description: "Form-encoded body (optional, mutually exclusive with json)",
        },
      },
      required: ["service_name", "method", "url"],
    },
  },
  {
    name: "get_credentials",
    description:
      "LEGACY — returns raw credential data. Prefer call_service for security: " +
      "call_service injects credentials server-side so Claude never sees raw keys. " +
      "Use this only if you need the credential value directly.",
    inputSchema: {
      type: "object",
      properties: {
        service_name: {
          type: "string",
          description: "Name of the service (e.g. 'openai', 'stripe')",
        },
      },
      required: ["service_name"],
    },
  },
];

// ---------------------------------------------------------------------------
// Tool handlers
// ---------------------------------------------------------------------------

async function handleListServices(): Promise<string> {
  const data = await clavisGet("/v1/services") as { items?: unknown[]; services?: unknown[] } | unknown[];
  const items: unknown[] = Array.isArray(data)
    ? data
    : (data as { items?: unknown[]; services?: unknown[] }).items
      ?? (data as { services?: unknown[] }).services
      ?? [];

  if (items.length === 0) {
    return "No services registered in Clavis yet. Add one via the Clavis API or dashboard.";
  }

  const lines = items.map((s) => {
    const svc = s as { name?: string; service_name?: string; connector_name?: string };
    const name = svc.name ?? svc.service_name ?? "unknown";
    const connector = svc.connector_name ? ` (${svc.connector_name})` : "";
    return `- ${name}${connector}`;
  });

  return `${items.length} service(s) registered:\n${lines.join("\n")}`;
}

async function handleCheckCredentialStatus(serviceName: string): Promise<string> {
  const data = await clavisGet(`/v1/credentials/${encodeURIComponent(serviceName)}/check`) as {
    valid?: boolean;
    status?: string;
    expires_in?: number | null;
    rate_limit_remaining?: number | null;
    last_used?: string | null;
    error?: string;
  };

  const lines: string[] = [
    `Service: ${serviceName}`,
    `Valid: ${data.valid ? "yes" : "no"}`,
    `Status: ${data.status ?? "unknown"}`,
  ];

  if (data.expires_in != null) {
    const mins = Math.floor(data.expires_in / 60);
    lines.push(`Expires in: ${mins > 0 ? `${mins} minutes` : "< 1 minute"}`);
  }
  if (data.rate_limit_remaining != null) {
    lines.push(`Rate limit remaining: ${data.rate_limit_remaining}`);
  }
  if (data.last_used) {
    lines.push(`Last used: ${data.last_used}`);
  }
  if (!data.valid && data.error) {
    lines.push(`Error: ${data.error}`);
  }

  return lines.join("\n");
}

async function handleCallService(args: {
  service_name: string;
  method: string;
  url: string;
  headers?: Record<string, string>;
  params?: Record<string, unknown>;
  json?: Record<string, unknown>;
  data?: unknown;
}): Promise<string> {
  const payload = {
    method: args.method,
    url: args.url,
    headers: args.headers ?? null,
    params: args.params ?? null,
    json: args.json ?? null,
    data: args.data ?? null,
  };

  const result = await clavisPost(
    `/v1/call/${encodeURIComponent(args.service_name)}`,
    payload
  ) as {
    status_code: number;
    headers: Record<string, string>;
    body: unknown;
  };

  const bodyStr =
    typeof result.body === "string"
      ? result.body
      : JSON.stringify(result.body, null, 2);

  return [`Status: ${result.status_code}`, `Body:\n${bodyStr}`].join("\n");
}

async function handleGetCredentials(serviceName: string): Promise<string> {
  const data = await clavisGet(`/v1/credentials/${encodeURIComponent(serviceName)}`);
  return (
    "WARNING: This returned raw credential data. " +
    "For future calls, prefer call_service — it injects credentials server-side " +
    "so this conversation never contains raw API keys.\n\n" +
    JSON.stringify(data, null, 2)
  );
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

const server = new Server(
  { name: "clavis", version: "0.1.1" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const a = (args ?? {}) as Record<string, unknown>;

  try {
    let text: string;

    switch (name) {
      case "list_services":
        text = await handleListServices();
        break;

      case "check_credential_status":
        if (typeof a.service_name !== "string") throw new Error("service_name is required");
        text = await handleCheckCredentialStatus(a.service_name);
        break;

      case "call_service":
        if (typeof a.service_name !== "string") throw new Error("service_name is required");
        if (typeof a.method !== "string") throw new Error("method is required");
        if (typeof a.url !== "string") throw new Error("url is required");
        text = await handleCallService({
          service_name: a.service_name,
          method: a.method,
          url: a.url,
          headers: a.headers as Record<string, string> | undefined,
          params: a.params as Record<string, unknown> | undefined,
          json: a.json as Record<string, unknown> | undefined,
          data: a.data,
        });
        break;

      case "get_credentials":
        if (typeof a.service_name !== "string") throw new Error("service_name is required");
        text = await handleGetCredentials(a.service_name);
        break;

      default:
        throw new Error(`Unknown tool: ${name}`);
    }

    return { content: [{ type: "text", text }] };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text", text: `Error: ${message}` }],
      isError: true,
    };
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`[clavis-mcp] Server started. API: ${CLAVIS_API_URL}\n`);
}

main().catch((err) => {
  process.stderr.write(`[clavis-mcp] Fatal: ${err}\n`);
  process.exit(1);
});
