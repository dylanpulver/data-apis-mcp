#!/usr/bin/env node
// End-to-end check of server.mjs as an MCP stdio client, with no RapidAPI key.
// No dependencies; runs on Node 18+.
//
// Usage: node .claude/skills/verify/verify.mjs [repo-root]
// Exits 0 when every check passes, 1 otherwise.

import { spawn } from "node:child_process";
import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const ROOT = resolve(process.argv[2] ?? fileURLToPath(new URL("../../../", import.meta.url)));
const SERVER = resolve(ROOT, "server.mjs");
const REQUEST_TIMEOUT_MS = 10_000;
const CLIENT_PROTOCOL = "2025-06-18";

let failures = 0;
const pass = (msg) => console.log(`PASS ${msg}`);
const fail = (msg) => {
  failures++;
  console.log(`FAIL ${msg}`);
};
const check = (ok, msg, detail) => (ok ? pass(msg) : fail(detail ? `${msg}: ${detail}` : msg));

for (const f of ["server.mjs", "tools.json", "package.json"]) {
  if (!existsSync(resolve(ROOT, f))) {
    console.log(`FAIL ${f} not found in ${ROOT}`);
    process.exit(1);
  }
}
const TOOLS = JSON.parse(readFileSync(resolve(ROOT, "tools.json"), "utf8"));
const PKG = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
console.log(`repo: ${ROOT}`);
console.log(`node: ${process.version}`);

// Minimal arguments that satisfy each tool's required fields, as a client would send.
function sampleFor(schema = {}) {
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (Array.isArray(schema.examples) && schema.examples.length) return schema.examples[0];
  switch (schema.type) {
    case "string":
      return schema.format === "uri" ? "https://example.com" : "example";
    case "integer":
    case "number":
      return schema.minimum ?? 1;
    case "boolean":
      return false;
    case "array":
      return [sampleFor(schema.items)];
    case "object":
      return {};
    default:
      return "example";
  }
}
function sampleArgs(inputSchema) {
  const args = {};
  for (const key of inputSchema.required ?? []) {
    const prop = inputSchema.properties?.[key] ?? {};
    args[key] = key === "url" ? "https://example.com" : sampleFor(prop);
  }
  return args;
}

// A local sentinel HTTP server. The server is pointed at it so any outbound call
// it tried to make without a key would land here instead of on RapidAPI.
const sentinelHits = [];
const sentinel = http.createServer((req, res) => {
  sentinelHits.push(`${req.method} ${req.url}`);
  res.writeHead(500);
  res.end();
});
await new Promise((r) => sentinel.listen(0, "127.0.0.1", r));
const sentinelUrl = `http://127.0.0.1:${sentinel.address().port}`;

// Start the server exactly as an MCP client config would: `node server.mjs` over stdio.
const env = { ...process.env };
delete env.RAPIDAPI_KEY;
env.DATA_APIS_MCP_BASE_URL = sentinelUrl;
const child = spawn(process.execPath, [SERVER], { cwd: ROOT, env, stdio: ["pipe", "pipe", "pipe"] });

let stderr = "";
child.stderr.setEncoding("utf8");
child.stderr.on("data", (c) => (stderr += c));

const pending = new Map();
const strayLines = [];
let buf = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      strayLines.push(line);
      continue;
    }
    const waiter = pending.get(msg.id);
    if (waiter) {
      pending.delete(msg.id);
      waiter(msg);
    } else {
      strayLines.push(line);
    }
  }
});
const exited = new Promise((r) => child.once("exit", (code, signal) => r({ code, signal })));
child.once("error", (e) => fail(`could not start server: ${e.message}`));

let nextId = 1;
function request(method, params) {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return new Promise((res, rej) => {
    const t = setTimeout(() => {
      pending.delete(id);
      rej(new Error(`no reply to ${method} (id ${id}) within ${REQUEST_TIMEOUT_MS} ms; stderr=${stderr}`));
    }, REQUEST_TIMEOUT_MS);
    pending.set(id, (m) => {
      clearTimeout(t);
      res(m);
    });
  });
}
const notify = (method, params) =>
  child.stdin.write(`${JSON.stringify(params ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", method })}\n`);

try {
  // 1. initialize + initialized notification
  const init = await request("initialize", {
    protocolVersion: CLIENT_PROTOCOL,
    capabilities: {},
    clientInfo: { name: "verify-skill", version: "1.0.0" },
  });
  check(!init.error && init.result, "initialize returned a result", JSON.stringify(init.error));
  const r = init.result ?? {};
  check(r.protocolVersion === CLIENT_PROTOCOL, `initialize negotiated protocolVersion ${CLIENT_PROTOCOL}`, `got ${r.protocolVersion}`);
  check(
    r.serverInfo?.name === "data-apis-mcp" && r.serverInfo?.version === PKG.version,
    `serverInfo is data-apis-mcp ${PKG.version}`,
    JSON.stringify(r.serverInfo),
  );
  check(r.capabilities && typeof r.capabilities.tools === "object", "capabilities advertise tools", JSON.stringify(r.capabilities));
  notify("notifications/initialized");

  // 2. tools/list
  const list = await request("tools/list", {});
  const listed = list.result?.tools;
  check(Array.isArray(listed), "tools/list returned a tools array", JSON.stringify(list.error ?? list.result));
  const tools = Array.isArray(listed) ? listed : [];
  check(TOOLS.length === 7, "tools.json defines 7 tools", `found ${TOOLS.length}`);
  check(tools.length === TOOLS.length, `tools/list lists ${TOOLS.length} tools`, `listed ${tools.length}`);
  check(
    isDeepStrictEqual(tools.map((t) => t.name), TOOLS.map((t) => t.name)),
    "tool names and order match tools.json",
    JSON.stringify(tools.map((t) => t.name)),
  );
  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const want of TOOLS) {
    const got = byName.get(want.name);
    if (!got) {
      fail(`${want.name}: not listed`);
      continue;
    }
    const problems = [];
    if (!got.inputSchema || got.inputSchema.type !== "object") problems.push("inputSchema is not an object schema");
    if (!isDeepStrictEqual(got.inputSchema, want.inputSchema)) problems.push("inputSchema differs from tools.json");
    if (got.title !== want.title) problems.push("title differs");
    if (got.description !== want.description) problems.push("description differs");
    for (const k of ["host", "path", "rapidapi"]) if (k in got) problems.push(`leaks internal field ${k}`);
    const props = Object.keys(want.inputSchema?.properties ?? {}).length;
    check(problems.length === 0, `${want.name}: listed with its schema (${props} properties)`, problems.join("; "));
  }

  // 3. tools/call each tool without RAPIDAPI_KEY
  for (const want of TOOLS) {
    const args = sampleArgs(want.inputSchema ?? {});
    const resp = await request("tools/call", { name: want.name, arguments: args });
    const res = resp.result;
    const text = res?.content?.[0]?.type === "text" ? res.content[0].text : "";
    const problems = [];
    if (resp.error) problems.push(`JSON-RPC error ${JSON.stringify(resp.error)}`);
    if (res?.isError !== true) problems.push("isError is not true");
    if (!text) problems.push("no text content");
    if (!text.includes("RAPIDAPI_KEY")) problems.push("message does not mention RAPIDAPI_KEY");
    if (!/subscribe/i.test(text)) problems.push("message does not say to subscribe");
    if (!text.includes(want.rapidapi)) problems.push(`message lacks ${want.rapidapi}`);
    const urls = text.match(/https?:\/\/\S+/g) ?? [];
    if (!(urls.length === 1 && urls[0] === want.rapidapi)) problems.push(`links ${JSON.stringify(urls)}, want only ${want.rapidapi}`);
    // The page must be the one for the API this tool calls: its slug is the host's first label.
    const slug = /^https:\/\/rapidapi\.com\/[^/]+\/api\/([^/?#]+)$/.exec(want.rapidapi ?? "")?.[1];
    const hostSlug = String(want.host ?? "").replace(/\.p\.rapidapi\.com$/, "");
    if (!slug || slug !== hostSlug) problems.push(`page ${want.rapidapi} does not match API host ${want.host}`);
    check(problems.length === 0, `${want.name}: no-key call returns subscribe message for ${want.rapidapi}`, problems.join("; "));
  }

  check(sentinelHits.length === 0, "no HTTP request was made without a key", sentinelHits.join(", "));
  check(strayLines.length === 0, "stdout carried only JSON-RPC replies to our requests", strayLines.join(" | ").slice(0, 300));
} catch (e) {
  fail(e.message);
}

// 4. clean shutdown when the client closes stdin
child.stdin.end();
const exit = await Promise.race([exited, new Promise((r) => setTimeout(() => r(null), 3000))]);
if (!exit) child.kill("SIGKILL");
check(exit && exit.code === 0 && exit.signal === null, "server exits 0 when stdin closes", JSON.stringify(exit));
check(stderr.trim() === "", "server wrote nothing to stderr", stderr.trim().slice(0, 300));
sentinel.close();

console.log(failures === 0 ? "OK: all checks passed" : `FAILED: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
