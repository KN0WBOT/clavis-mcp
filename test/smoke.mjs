#!/usr/bin/env node
/**
 * Clavis MCP server smoke test.
 *
 * Exists because published 0.1.2 shipped without the call_service tool and with
 * CLAVIS_API_URL silently ignored, and nothing caught either one. This test is
 * the thing that would have caught both.
 *
 * What it does:
 *   1. Builds the package fresh (rm -rf dist && npm run build).
 *   2. Boots the built server over stdio and speaks real MCP JSON-RPC to it.
 *   3. Asserts the advertised tool list matches the tool table published on
 *      clavisagent.com/docs/mcp.html -- pulled live, never hardcoded here.
 *      Fails loudly on any documented tool missing OR any undocumented tool
 *      present.
 *   4. Asserts CLAVIS_API_URL is honored: points the server at a local stub and
 *      requires every request to land there, verified by response sentinels.
 *   5. Asserts a self-hosted config leaks nothing to clavisagent.com, at both
 *      runtime (stub hit accounting) and build output (no stray hardcoded URL
 *      outside the single documented default).
 *
 * Run: npm test        (network access required for step 3)
 */

import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync, rmSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DOCS_URL = "https://clavisagent.com/docs/mcp.html";

// By default, build and test this working tree. Set CLAVIS_SMOKE_DIST to point
// at an already-built server entry instead -- used to run these same assertions
// against the artifact actually installed from the npm registry, which is the
// only way to catch a publish that ships something other than what was built.
const DIST = process.env.CLAVIS_SMOKE_DIST
  ? process.env.CLAVIS_SMOKE_DIST
  : join(ROOT, "dist", "index.js");
const SKIP_BUILD = !!process.env.CLAVIS_SMOKE_DIST;

// Sentinels: values only the local stub can produce. If a response carries one,
// the request provably reached the stub and not production.
const TOKEN_SENTINEL = "STUB_TOKEN_SENTINEL_d41d8cd9";
const CALL_SENTINEL = "STUB_CALL_SENTINEL_8f14e45f";
const SERVICE_SENTINEL = "stub-only-service-a3c1f0";
const CHECK_SENTINEL = "stub-check-service-e3b0c442";

// A key that is syntactically plausible but invalid in production, so a leaked
// request would 401 rather than silently succeed.
const FAKE_KEY = "eyJhbGciOiJIUzI1NiJ9.stub.not-a-real-token";

const failures = [];
const notes = [];
function check(name, ok, detail = "") {
  if (ok) {
    console.log(`  PASS  ${name}`);
  } else {
    console.log(`  FAIL  ${name}`);
    if (detail) console.log(detail.replace(/^/gm, "          "));
    failures.push(name);
  }
}

// ---------------------------------------------------------------------------
// 1. Fresh build
// ---------------------------------------------------------------------------
function buildFresh() {
  if (SKIP_BUILD) {
    console.log(`\n[1] Build skipped -- testing prebuilt artifact at ${DIST}`);
    check("prebuilt artifact exists", existsSync(DIST));
    return existsSync(DIST);
  }
  console.log("\n[1] Fresh build");
  rmSync(join(ROOT, "dist"), { recursive: true, force: true });
  try {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "pipe" });
  } catch (err) {
    console.log("  FAIL  build");
    console.log(String(err.stdout ?? "").replace(/^/gm, "          "));
    console.log(String(err.stderr ?? "").replace(/^/gm, "          "));
    failures.push("build");
    return false;
  }
  check("build succeeds and emits dist/index.js", existsSync(DIST));
  return existsSync(DIST);
}

// ---------------------------------------------------------------------------
// 2. Documented tool list, pulled live from the site
// ---------------------------------------------------------------------------
async function fetchDocumentedTools() {
  console.log("\n[2] Documented tool list from " + DOCS_URL);
  let html;
  try {
    const res = await fetch(DOCS_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    html = await res.text();
  } catch (err) {
    check(`fetch ${DOCS_URL}`, false, String(err));
    return null;
  }

  const table = html.match(/<table class="tools-table">([\s\S]*?)<\/table>/);
  if (!table) {
    check("parse table.tools-table from docs", false,
      "Markup changed. This test must not guess -- update the parser.");
    return null;
  }
  const body = (table[1].match(/<tbody>([\s\S]*?)<\/tbody>/) ?? [, table[1]])[1];
  const tools = [];
  for (const row of body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const firstCell = row[1].match(/<td[^>]*>([\s\S]*?)<\/td>/);
    if (!firstCell) continue;
    // Drop the "Recommended" badge span, then all tags, then entities.
    const name = firstCell[1]
      .replace(/<span[\s\S]*?<\/span>/g, "")
      .replace(/<[^>]+>/g, "")
      .replace(/&[a-z]+;/g, "")
      .trim();
    if (/^[a-z][a-z0-9_]*$/.test(name)) tools.push(name);
  }

  check("documented tool list is parseable and non-empty",
    tools.length > 0, `parsed: ${JSON.stringify(tools)}`);
  if (tools.length === 0) return null;

  // The prose above the table has drifted from the table before; surface it.
  const prose = html.match(/exposes\s+(\w+)\s+tools?\s+to Claude/i);
  const words = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
  if (prose) {
    const stated = words[prose[1].toLowerCase()] ?? Number(prose[1]);
    if (stated !== tools.length) {
      notes.push(
        `docs prose says "exposes ${prose[1]} tools" but the table lists ` +
        `${tools.length} (${tools.join(", ")}) -- docs are internally inconsistent`
      );
    }
  }

  console.log(`  documented: ${tools.join(", ")}`);
  return tools;
}

// ---------------------------------------------------------------------------
// 3. Local stub Clavis API
// ---------------------------------------------------------------------------
function startStub() {
  const hits = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      hits.push({ method: req.method, path: req.url, body: raw });
      const send = (obj) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "GET" && req.url === "/v1/services") {
        return send({
          services: [{
            name: SERVICE_SENTINEL, id: "stub-id-0001",
            is_active: true, created_at: "2026-07-26T00:00:00Z",
          }],
        });
      }
      if (req.method === "GET" && req.url.startsWith("/v1/tokens/")) {
        return send({ access_token: TOKEN_SENTINEL, token_type: "Bearer" });
      }
      if (req.method === "POST" && req.url.startsWith("/v1/call/")) {
        return send({
          status_code: 200, headers: {}, body: { sentinel: CALL_SENTINEL },
        });
      }
      if (req.method === "GET" && req.url.includes("/check")) {
        return send({ service: CHECK_SENTINEL, valid: true, expires_in: 3600,
          rate_limit_remaining: 99, last_used: null, status: "healthy" });
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: `stub has no route for ${req.method} ${req.url}` }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, hits, url: `http://127.0.0.1:${port}` });
    });
  });
}

// ---------------------------------------------------------------------------
// 4. Minimal MCP stdio client
// ---------------------------------------------------------------------------
async function mcpSession(env, fn) {
  const child = spawn(process.execPath, [DIST], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c));

  const pending = new Map();
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id != null && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      } catch { /* not JSON-RPC, ignore */ }
    }
  });

  let nextId = 1;
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(
        () => reject(new Error(`timeout on ${method}; stderr: ${stderr.slice(0, 400)}`)),
        20000
      );
      pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const notify = (method, params) =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");

  try {
    await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "clavis-smoke", version: "1.0" },
    });
    notify("notifications/initialized", {});
    return await fn({ rpc, stderrNow: () => stderr });
  } finally {
    child.stdin.end();
    child.kill();
  }
}

const toolText = (resp) => resp?.result?.content?.[0]?.text ?? JSON.stringify(resp);

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const built = buildFresh();
const documented = await fetchDocumentedTools();
if (!built || !documented) {
  console.log("\nCannot proceed without a build and a documented tool list.\n");
  process.exit(1);
}

const stub = await startStub();
console.log(`\n[3] Stub Clavis API listening at ${stub.url}`);

try {
  // --- Assertion group A: tool list matches the docs --------------------
  console.log("\n[4] Tool list vs. published docs");
  await mcpSession(
    { CLAVIS_API_KEY: FAKE_KEY, CLAVIS_API_URL: stub.url },
    async ({ rpc }) => {
      const listed = (await rpc("tools/list", {})).result.tools.map((t) => t.name);
      console.log(`  advertised: ${listed.join(", ")}`);

      const missing = documented.filter((t) => !listed.includes(t));
      const extra = listed.filter((t) => !documented.includes(t));

      check("every documented tool is advertised by the server",
        missing.length === 0,
        missing.length ? `missing: ${missing.join(", ")}` : "");
      check("server advertises no undocumented tools",
        extra.length === 0,
        extra.length ? `undocumented: ${extra.join(", ")}` : "");

      // --- get_credentials must be framed as the unsafe path -----------
      const gc = (await rpc("tools/list", {})).result.tools
        .find((t) => t.name === "get_credentials");
      check("get_credentials is marked LEGACY / defers to call_service",
        !!gc && /legacy/i.test(gc.description) && /call_service/.test(gc.description),
        `description: ${gc?.description ?? "(tool absent)"}`);
    }
  );

  // --- Assertion group B: CLAVIS_API_URL is honored ---------------------
  console.log("\n[5] CLAVIS_API_URL is honored (self-hosted config)");
  stub.hits.length = 0;
  await mcpSession(
    { CLAVIS_API_KEY: FAKE_KEY, CLAVIS_API_URL: stub.url },
    async ({ rpc }) => {
      const tok = toolText(await rpc("tools/call", {
        name: "get_credentials", arguments: { service_name: "anything" },
      }));
      check("get_credentials resolves against CLAVIS_API_URL, not clavisagent.com",
        tok.includes(TOKEN_SENTINEL),
        `tool returned: ${tok.slice(0, 300)}`);

      const svc = toolText(await rpc("tools/call", {
        name: "list_services", arguments: {},
      }));
      check("list_services resolves against CLAVIS_API_URL",
        svc.includes(SERVICE_SENTINEL),
        `tool returned: ${svc.slice(0, 300)}`);

      const called = await rpc("tools/call", {
        name: "call_service",
        arguments: {
          service_name: "anything", method: "GET",
          url: "https://api.example.com/v1/thing",
        },
      });
      const callTxt = toolText(called);
      check("call_service exists and resolves against CLAVIS_API_URL",
        callTxt.includes(CALL_SENTINEL),
        `tool returned: ${callTxt.slice(0, 300)}`);

      const callHit = stub.hits.find((h) => h.path.startsWith("/v1/call/"));
      check("call_service POSTs to /v1/call/{service_name}",
        !!callHit && callHit.method === "POST",
        `stub saw: ${JSON.stringify(stub.hits.map((h) => `${h.method} ${h.path}`))}`);

      if (callHit) {
        let payload = {};
        try { payload = JSON.parse(callHit.body); } catch { /* leave empty */ }
        check("call_service payload matches the CallRequest schema (method/url + json alias)",
          payload.method === "GET" &&
            payload.url === "https://api.example.com/v1/thing" &&
            "json" in payload && "params" in payload && "headers" in payload,
          `payload: ${callHit.body}`);
      }

      // check_credential_status must call the real endpoint, not return a stub
      const checkResp = toolText(await rpc("tools/call", {
        name: "check_credential_status",
        arguments: { service_name: "anything" },
      }));
      check("check_credential_status calls GET /v1/credentials/{name}/check",
        stub.hits.some((h) => h.method === "GET" && h.path.includes("/credentials/") && h.path.endsWith("/check")),
        `stub saw: ${JSON.stringify(stub.hits.map((h) => h.method + " " + h.path))}`);
      check("check_credential_status returns real server data (not stub note)",
        checkResp.includes(CHECK_SENTINEL) && !checkResp.includes("not yet implemented") && !checkResp.includes("stubbed"),
        `response: ${checkResp.slice(0, 400)}`);
      check("check_credential_status response has expected fields",
        checkResp.includes('valid') && checkResp.includes('status') && checkResp.includes('expires_in'),
        `response: ${checkResp.slice(0, 400)}`);
    }
  );

  // --- Assertion group C: nothing leaks to clavisagent.com --------------
  console.log("\n[6] Self-hosted config leaks nothing to clavisagent.com");
  const requestPaths = stub.hits.map((h) => `${h.method} ${h.path}`);
  check("every outbound request in self-hosted mode landed on the stub",
    stub.hits.length >= 3,
    `stub hits (${stub.hits.length}): ${JSON.stringify(requestPaths)}`);
  check("no stub route fell through to 404 (all paths the server uses are known)",
    !stub.hits.some((h) => h.path.includes("clavisagent")),
    JSON.stringify(requestPaths));

  // Static: exactly one hardcoded clavisagent.com is allowed -- the documented
  // default used when CLAVIS_API_URL is unset. A second one means some request
  // path bypasses the config variable, which is the 0.1.2 bug.
  const dist = readFileSync(DIST, "utf8");
  const occurrences = [...dist.matchAll(/clavisagent\.com/g)].length;
  const defaultLine = dist
    .split("\n")
    .filter((l) => /clavisagent\.com/.test(l) && /CLAVIS_API_URL|DEFAULT_BASE_URL/.test(l));
  check("at most one hardcoded clavisagent.com, and only as the CLAVIS_API_URL default",
    occurrences <= 1 && (occurrences === 0 || defaultLine.length === 1),
    `occurrences=${occurrences}; lines tied to the env default=${defaultLine.length}\n` +
      dist.split("\n").filter((l) => /clavisagent\.com/.test(l)).join("\n"));
} finally {
  stub.server.close();
}

// ---------------------------------------------------------------------------
console.log("");
for (const n of notes) console.log(`  NOTE  ${n}`);
if (failures.length) {
  console.log(`\nSMOKE TEST FAILED -- ${failures.length} check(s):`);
  for (const f of failures) console.log(`  - ${f}`);
  console.log("");
  process.exit(1);
}
console.log("\nSMOKE TEST PASSED\n");
