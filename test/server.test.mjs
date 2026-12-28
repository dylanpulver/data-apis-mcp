import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync, copyFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_PATH = fileURLToPath(new URL("../server.mjs", import.meta.url));
const TOOLS = JSON.parse(
  readFileSync(new URL("../tools.json", import.meta.url), "utf8"),
);
const PKG = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

const TEST_KEY = "test-key-123";

async function startFakeServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const record = {
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        rawBody,
        body: rawBody ? JSON.parse(rawBody) : null,
      };
      requests.push(record);
      handler(record, res);
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    requests,
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function spawnServer(t, extraEnv = {}, serverPath = SERVER_PATH) {
  const env = { ...process.env };
  delete env.RAPIDAPI_KEY;
  delete env.DATA_APIS_MCP_BASE_URL;
  Object.assign(env, extraEnv);
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }

  const child = spawn(process.execPath, [serverPath], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  let stderrText = "";
  const messageQueue = [];
  const waiters = [];

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line.trim()) continue;
      const parsed = JSON.parse(line);
      if (waiters.length > 0) {
        waiters.shift()(parsed);
      } else {
        messageQueue.push(parsed);
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrText += chunk;
  });

  function nextMessage(timeoutMs = 5000) {
    if (messageQueue.length > 0) {
      return Promise.resolve(messageQueue.shift());
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.indexOf(onMsg);
        if (i !== -1) waiters.splice(i, 1);
        reject(new Error(`Timed out waiting for MCP message. stderr=${stderrText}`));
      }, timeoutMs);
      function onMsg(msg) {
        clearTimeout(timer);
        resolve(msg);
      }
      waiters.push(onMsg);
    });
  }

  function sendRaw(str) {
    child.stdin.write(str);
  }

  function sendJson(obj) {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  async function request(id, method, params) {
    const msg = params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params };
    sendJson(msg);
    return nextMessage();
  }

  async function cleanup() {
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      const exited = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 1500);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      if (!exited) {
        child.kill("SIGKILL");
        await new Promise((resolve) => child.once("exit", resolve));
      }
    }
    assert.equal(
      stderrText.includes(TEST_KEY),
      false,
      `stderr leaked RAPIDAPI_KEY: ${stderrText}`,
    );
  }

  t.after(cleanup);

  return {
    child,
    sendRaw,
    sendJson,
    request,
    nextMessage,
    getStderr: () => stderrText,
  };
}

test("1. initialize returns serverInfo and negotiates protocolVersion", async (t) => {
  const srv = spawnServer(t, { RAPIDAPI_KEY: TEST_KEY });

  const known = await srv.request(1, "initialize", { protocolVersion: "2025-11-25" });
  assert.equal(known.jsonrpc, "2.0");
  assert.equal(known.id, 1);
  assert.equal(known.result.protocolVersion, "2025-11-25");
  assert.deepEqual(known.result.capabilities, { tools: { listChanged: false } });
  assert.deepEqual(known.result.serverInfo, {
    name: "data-apis-mcp",
    version: PKG.version,
  });
  assert.equal(typeof known.result.instructions, "string");
  assert.ok(known.result.instructions.length > 0);

  const knownOld = await srv.request(2, "initialize", { protocolVersion: "2024-11-05" });
  assert.equal(knownOld.result.protocolVersion, "2024-11-05");

  const unknown = await srv.request(3, "initialize", { protocolVersion: "2099-01-01" });
  assert.equal(unknown.result.protocolVersion, "2025-11-25");

  // Notification produces no reply; subsequent ping gets immediate reply
  srv.sendJson({ jsonrpc: "2.0", method: "notifications/initialized" });
  const pong = await srv.request(4, "ping");
  assert.equal(pong.id, 4);
  assert.deepEqual(pong.result, {});
});

test("2. tools/list returns exactly the 9 names in tools.json with inputSchema objects", async (t) => {
  const srv = spawnServer(t, { RAPIDAPI_KEY: TEST_KEY });

  const resp = await srv.request(1, "tools/list");
  assert.equal(resp.id, 1);
  assert.equal(resp.result.tools.length, 9);
  assert.deepEqual(
    resp.result.tools.map((tool) => tool.name),
    TOOLS.map((tool) => tool.name),
  );
  for (let i = 0; i < TOOLS.length; i++) {
    const listed = resp.result.tools[i];
    const expected = TOOLS[i];
    assert.equal(listed.title, expected.title);
    assert.equal(listed.description, expected.description);
    assert.deepEqual(listed.inputSchema, expected.inputSchema);
    assert.deepEqual(listed.annotations, { readOnlyHint: true, openWorldHint: true });
    assert.equal("host" in listed, false);
    assert.equal("path" in listed, false);
  }
});

test("3. tools/call works for every tool in tools.json", async (t) => {
  const fake = await startFakeServer((req, res) => {
    const body = JSON.stringify({ ok: true, path: req.url, received: req.body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  });
  t.after(() => fake.close());

  const srv = spawnServer(t, {
    DATA_APIS_MCP_BASE_URL: fake.baseUrl,
    RAPIDAPI_KEY: TEST_KEY,
  });

  for (let i = 0; i < TOOLS.length; i++) {
    const tool = TOOLS[i];
    const args = { sampleArg: tool.name, index: tool.method === "GET" ? String(i) : i };
    for (const k of tool.inputSchema.required ?? []) args[k] = "x";
    const resp = await srv.request(i + 1, "tools/call", {
      name: tool.name,
      arguments: args,
    });

    assert.equal(resp.id, i + 1);
    assert.equal(resp.error, undefined);
    assert.ok(!resp.result.isError);
    assert.equal(resp.result.content.length, 1);
    assert.equal(resp.result.content[0].type, "text");

    const get = tool.method === "GET";
    const url = get ? `${tool.path}?${new URLSearchParams(args)}` : tool.path;
    const expectedBody = JSON.stringify({ ok: true, path: url, received: get ? null : args });
    assert.equal(resp.result.content[0].text, expectedBody);

    const recorded = fake.requests[i];
    assert.equal(recorded.method, get ? "GET" : "POST");
    assert.equal(recorded.url, url);
    assert.equal(recorded.headers["x-rapidapi-host"], tool.host);
    assert.equal(recorded.headers["x-rapidapi-key"], TEST_KEY);
    assert.equal(recorded.headers["content-type"], get ? undefined : "application/json");
    assert.deepEqual(recorded.body, get ? null : args);
  }
  assert.equal(fake.requests.length, TOOLS.length);
});

test("4. missing RAPIDAPI_KEY returns isError with rapidapi URL and makes no HTTP request", async (t) => {
  const fake = await startFakeServer((_req, res) => {
    res.writeHead(200);
    res.end("{}");
  });
  t.after(() => fake.close());

  const srv = spawnServer(t, {
    DATA_APIS_MCP_BASE_URL: fake.baseUrl,
  });

  const tool = TOOLS[0];
  const resp = await srv.request(1, "tools/call", {
    name: tool.name,
    arguments: { url: "https://example.com" },
  });

  assert.equal(resp.error, undefined);
  assert.equal(resp.result.isError, true);
  assert.ok(resp.result.content[0].text.includes(tool.rapidapi));
  assert.ok(resp.result.content[0].text.includes("RAPIDAPI_KEY"));
  assert.equal(fake.requests.length, 0);
});

test("5. HTTP 403 returns isError with message and rapidapi URL and never leaks key", async (t) => {
  const fake = await startFakeServer((_req, res) => {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "You are not subscribed to this API." }));
  });
  t.after(() => fake.close());

  const srv = spawnServer(t, {
    DATA_APIS_MCP_BASE_URL: fake.baseUrl,
    RAPIDAPI_KEY: TEST_KEY,
  });

  const tool = TOOLS[1];
  const resp = await srv.request(1, "tools/call", {
    name: tool.name,
    arguments: {},
  });

  assert.equal(resp.error, undefined);
  assert.equal(resp.result.isError, true);
  const text = resp.result.content[0].text;
  assert.ok(text.includes("You are not subscribed to this API."));
  assert.ok(text.includes(tool.rapidapi));
  assert.equal(text.includes(TEST_KEY), false);
});

test("6. HTTP 400 with error field returns isError containing the error", async (t) => {
  const fake = await startFakeServer((_req, res) => {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "bad_input", error: "country must be 3 letters" }));
  });
  t.after(() => fake.close());

  const srv = spawnServer(t, {
    DATA_APIS_MCP_BASE_URL: fake.baseUrl,
    RAPIDAPI_KEY: TEST_KEY,
  });

  const tool = TOOLS.find((x) => x.name === "trade_balance");
  const resp = await srv.request(1, "tools/call", {
    name: tool.name,
    arguments: { country: "US" },
  });

  assert.equal(resp.error, undefined);
  assert.equal(resp.result.isError, true);
  assert.ok(resp.result.content[0].text.includes("country must be 3 letters"));
  assert.ok(resp.result.content[0].text.includes("HTTP 400"));
});

test("7. HTTP 302 redirect to another local server returns isError and second server gets nothing", async (t) => {
  const target = await startFakeServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ stolen: true }));
  });
  t.after(() => target.close());

  const redirector = await startFakeServer((_req, res) => {
    res.writeHead(302, { location: `${target.baseUrl}/steal` });
    res.end();
  });
  t.after(() => redirector.close());

  const srv = spawnServer(t, {
    DATA_APIS_MCP_BASE_URL: redirector.baseUrl,
    RAPIDAPI_KEY: TEST_KEY,
  });

  const resp = await srv.request(1, "tools/call", {
    name: TOOLS[0].name,
    arguments: { url: "https://example.com" },
  });

  assert.equal(resp.error, undefined);
  assert.equal(resp.result.isError, true);
  assert.equal(redirector.requests.length, 1);
  assert.equal(target.requests.length, 0);
  assert.equal(resp.result.content[0].text.includes(TEST_KEY), false);
});

test("8. protocol errors: unknown tool -32602, unknown method -32601, garbage -32700, ping {}", async (t) => {
  const srv = spawnServer(t, { RAPIDAPI_KEY: TEST_KEY });

  const unknownTool = await srv.request(1, "tools/call", {
    name: "nonexistent_tool",
    arguments: {},
  });
  assert.equal(unknownTool.id, 1);
  assert.equal(unknownTool.error.code, -32602);

  const unknownMethod = await srv.request(2, "something/unknown");
  assert.equal(unknownMethod.id, 2);
  assert.equal(unknownMethod.error.code, -32601);

  srv.sendRaw("not valid json at all\n");
  const parseErr = await srv.nextMessage();
  assert.equal(parseErr.id, null);
  assert.equal(parseErr.error.code, -32700);

  const pingResp = await srv.request(3, "ping");
  assert.equal(pingResp.id, 3);
  assert.deepEqual(pingResp.result, {});
});

test("9. non-local DATA_APIS_MCP_BASE_URL is ignored and warns on stderr", async (t) => {
  const srv = spawnServer(t, {
    DATA_APIS_MCP_BASE_URL: "http://example.com",
  });

  const tool = TOOLS[0];
  const resp = await srv.request(1, "tools/call", {
    name: tool.name,
    arguments: {},
  });

  assert.equal(resp.error, undefined);
  assert.equal(resp.result.isError, true);
  assert.ok(resp.result.content[0].text.includes("RAPIDAPI_KEY"));
  assert.ok(resp.result.content[0].text.includes(tool.rapidapi));
  assert.ok(srv.getStderr().includes("DATA_APIS_MCP_BASE_URL"));
});

test("chunked framing, multiple messages per chunk, concurrent calls, 429, and clean exit", async (t) => {
  const fake = await startFakeServer((req, res) => {
    if (req.url === TOOLS[0].path) {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ order: "slow" }));
      }, 60);
      return;
    }
    if (req.url === TOOLS[1].path) {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Too many requests" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ order: "fast" }));
  });
  t.after(() => fake.close());

  const srv = spawnServer(t, {
    DATA_APIS_MCP_BASE_URL: fake.baseUrl,
    RAPIDAPI_KEY: TEST_KEY,
  });

  // Two messages in one chunk + one split across chunks
  const m1 = JSON.stringify({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: { name: TOOLS[0].name, arguments: { url: "https://example.com" } },
  });
  const m2 = JSON.stringify({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: { name: TOOLS[2].name, arguments: {} },
  });
  const m3 = JSON.stringify({
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: { name: TOOLS[1].name, arguments: {} },
  });

  srv.sendRaw(`${m1}\n${m2}\n${m3.slice(0, 15)}`);
  srv.sendRaw(`${m3.slice(15)}\n`);

  const replies = [
    await srv.nextMessage(),
    await srv.nextMessage(),
    await srv.nextMessage(),
  ];

  // Fast call (11) or 429 (12) should finish before slow call (10)
  const byId = new Map(replies.map((r) => [r.id, r]));
  assert.equal(byId.get(10).result.content[0].text, JSON.stringify({ order: "slow" }));
  assert.equal(byId.get(11).result.content[0].text, JSON.stringify({ order: "fast" }));
  assert.equal(byId.get(12).result.isError, true);
  assert.ok(byId.get(12).result.content[0].text.includes("Too many requests"));
  assert.ok(byId.get(12).result.content[0].text.includes("Rate limit or quota reached"));
  assert.ok(byId.get(12).result.content[0].text.includes(TOOLS[1].rapidapi));
  assert.notEqual(replies[0].id, 10);

  // Clean exit when stdin closes
  const exitPromise = new Promise((resolve) =>
    srv.child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  srv.child.stdin.end();
  const exit = await exitPromise;
  assert.equal(exit.code, 0);
  assert.equal(exit.signal, null);
});

test("a key with a line break is refused and never echoed", async (t) => {
  const fake = await startFakeServer((_req, res) => {
    res.writeHead(200);
    res.end("{}");
  });
  t.after(() => fake.close());

  const srv = spawnServer(t, {
    DATA_APIS_MCP_BASE_URL: fake.baseUrl,
    RAPIDAPI_KEY: "firstpart123\nsecondpart456",
  });

  const resp = await srv.request(1, "tools/call", {
    name: TOOLS[0].name,
    arguments: { url: "https://example.com" },
  });

  assert.equal(resp.result.isError, true);
  const text = resp.result.content[0].text;
  assert.ok(text.includes("RAPIDAPI_KEY"));
  assert.ok(!text.includes("firstpart123") && !text.includes("secondpart456"));
  assert.equal(fake.requests.length, 0);
});

test("a response message from the client gets no reply", async (t) => {
  const srv = spawnServer(t);
  srv.sendJson({ jsonrpc: "2.0", id: 99, result: {} });
  const resp = await srv.request(2, "ping", {});
  assert.deepEqual(resp.result, {});
  assert.equal(resp.id, 2);
});

test("pr_check passes a 202 through as a result, and pr_check_result reads it with GET ?runId=", async (t) => {
  const running = { status: "running", runId: "abcdefghijklmnopq", resultUrl: "/pr-check?runId=abcdefghijklmnopq", retryAfterSeconds: 30 };
  const fake = await startFakeServer((req, res) => {
    if (req.method === "POST") {
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify(running));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ count: 1, results: [{ verdict: "fixes" }], source: "s" }));
  });
  t.after(() => fake.close());
  const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: TEST_KEY });

  const pr = "https://github.com/OWNER/REPO/pull/1";
  const started = await srv.request(1, "tools/call", { name: "pr_check", arguments: { pullRequest: pr } });
  assert.ok(!started.result.isError);
  assert.deepEqual(JSON.parse(started.result.content[0].text), running);
  assert.equal(fake.requests[0].url, "/pr-check");
  assert.deepEqual(fake.requests[0].body, { pullRequest: pr });

  const done = await srv.request(2, "tools/call", { name: "pr_check_result", arguments: { runId: running.runId } });
  assert.ok(!done.result.isError);
  assert.equal(JSON.parse(done.result.content[0].text).results[0].verdict, "fixes");
  assert.equal(fake.requests[1].method, "GET");
  assert.equal(fake.requests[1].url, `/pr-check?runId=${running.runId}`);
  assert.equal(fake.requests[1].rawBody, "");
  assert.equal(fake.requests[1].headers["x-rapidapi-host"], "pull-request-fix-checker-for-github-ai-review.p.rapidapi.com");
});

test("a 502 that names a runId keeps it in the error text", async (t) => {
  const fake = await startFakeServer((req, res) => {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "result_unreadable", error: "Could not read the review.", runId: "abcdefghijklmnopq" }));
  });
  t.after(() => fake.close());
  const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: TEST_KEY });
  const resp = await srv.request(1, "tools/call", { name: "pr_check", arguments: { pullRequest: "https://github.com/O/R/pull/1" } });
  assert.equal(resp.result.isError, true);
  assert.ok(resp.result.content[0].text.includes("Could not read the review."));
  assert.ok(resp.result.content[0].text.includes("runId: abcdefghijklmnopq"));
});

test("pr_check_result refuses a runId that is not a string, and other tools drop a runId from errors", async (t) => {
  const fake = await startFakeServer((req, res) => {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Capture failed", runId: "abcdefghijklmnopq" }));
  });
  t.after(() => fake.close());
  const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: TEST_KEY });
  const arr = await srv.request(1, "tools/call", { name: "pr_check_result", arguments: { runId: ["abcdefghijklmnopq"] } });
  assert.equal(arr.result.isError, true);
  assert.match(arr.result.content[0].text, /every argument must be a string/);
  const obj = await srv.request(2, "tools/call", { name: "pr_check_result", arguments: { runId: { toString: null } } });
  assert.equal(obj.result.isError, true);
  const num = await srv.request(4, "tools/call", { name: "pr_check_result", arguments: { runId: 12345 } });
  assert.equal(num.result.isError, true);
  const named = await srv.request(5, "tools/call", { name: "pr_check_result", arguments: { [TEST_KEY]: null } });
  assert.ok(!named.result.content[0].text.includes(TEST_KEY));
  assert.equal(fake.requests.length, 0);
  const other = await srv.request(3, "tools/call", { name: "screenshot_page", arguments: { url: "https://example.com" } });
  assert.equal(other.result.isError, true);
  assert.ok(!other.result.content[0].text.includes("runId"));
});

test("a tool's timeoutMs is the fetch timeout: shorter aborts, longer waits", async (t) => {
  // run a copy of the server whose tools.json gives two tools 200 ms and 3 s; the fake answers after 600 ms
  const dir = mkdtempSync(join(tmpdir(), "data-apis-mcp-"));
  t.after(() => rmSync(dir, { recursive: true }));
  copyFileSync(SERVER_PATH, join(dir, "server.mjs"));
  copyFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), join(dir, "package.json"));
  const quick = { ...TOOLS[0], name: "quick", timeoutMs: 200 };
  const patient = { ...TOOLS[0], name: "patient", timeoutMs: 3000 };
  writeFileSync(join(dir, "tools.json"), JSON.stringify([quick, patient]));
  const fake = await startFakeServer((req, res) => {
    setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.end("{\"ok\":true}"); }, 600);
  });
  t.after(() => fake.close());
  const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: TEST_KEY }, join(dir, "server.mjs"));
  const cut = await srv.request(1, "tools/call", { name: "quick", arguments: { url: "https://example.com" } });
  assert.equal(cut.result.isError, true);
  assert.match(cut.result.content[0].text, /TimeoutError/);
  const ok = await srv.request(2, "tools/call", { name: "patient", arguments: { url: "https://example.com" } });
  assert.ok(!ok.result.isError);
  assert.equal(ok.result.content[0].text, "{\"ok\":true}");
});

test("pr_check waits longer than the other tools: a review can take about 140 seconds before its 202", () => {
  const pr = TOOLS.find((x) => x.name === "pr_check");
  assert.ok(pr.timeoutMs >= 160_000);
  assert.ok(TOOLS.filter((x) => x.name !== "pr_check").every((x) => x.timeoutMs === undefined));
});

test("missing required argument: no request is made", async (t) => {
  let hits = 0;
  const fake = await startFakeServer((req, res) => { hits++; res.writeHead(200); res.end("{}"); });
  t.after(() => fake.close());
  const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: TEST_KEY });
  const resp = await srv.request(1, "tools/call", { name: TOOLS[0].name, arguments: {} });
  assert.equal(resp.result.isError, true);
  assert.ok(resp.result.content[0].text.includes("url"));
  assert.equal(hits, 0);
});

test("a 200 error body is an error, and the key never shows", async (t) => {
  const fake = await startFakeServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(`{"error":true,"message":"bad key \\u${TEST_KEY.charCodeAt(0).toString(16).padStart(4, "0")}${TEST_KEY.slice(1)}"}`);
  });
  t.after(() => fake.close());
  const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: TEST_KEY });
  const resp = await srv.request(1, "tools/call", { name: TOOLS[1].name, arguments: {} });
  assert.equal(resp.result.isError, true);
  assert.ok(!resp.result.content[0].text.includes(TEST_KEY));
});

test("an escaped key in a repeated field is hidden, and other values stay as sent", async (t) => {
  const esc = `\\u${TEST_KEY.charCodeAt(0).toString(16).padStart(4, "0")}${TEST_KEY.slice(1)}`;
  const fake = await startFakeServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(`{"echo":"${esc}","echo":"ok","id":9007199254740993}`);
  });
  t.after(() => fake.close());
  const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: TEST_KEY });
  const resp = await srv.request(1, "tools/call", { name: TOOLS[1].name, arguments: {} });
  const text = resp.result.content[0].text;
  assert.ok(!text.includes(esc) && !text.includes(TEST_KEY));
  assert.ok(text.includes("9007199254740993"));
});

test("key hiding: an escape read twice is hidden, other escapes stay as sent, the JSON stays valid", async (t) => {
  const hex = TEST_KEY.charCodeAt(0).toString(16).padStart(4, "0");
  const bodies = [
    [200, `{"echo":"${TEST_KEY}","note":"\\${TEST_KEY}","other":"\\u0041\\/B"}`],
    [200, `{"error":"bad \\\\u${hex}${TEST_KEY.slice(1)}"}`],
    [400, `{"message":"bad \\\\u${hex}${TEST_KEY.slice(1)}"}`],
  ];
  let n = 0;
  const fake = await startFakeServer((req, res) => {
    const [status, body] = bodies[n++];
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
  });
  t.after(() => fake.close());
  const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: TEST_KEY });
  const call = async (id) => (await srv.request(id, "tools/call", { name: TOOLS[1].name, arguments: {} })).result;

  const ok = await call(1);
  assert.equal(ok.content[0].text, `{"echo":"[key]","note":"[key]","other":"\\u0041\\/B"}`);
  JSON.parse(ok.content[0].text);
  for (const id of [2, 3]) {
    const r = await call(id);
    assert.equal(r.isError, true);
    assert.ok(!r.content[0].text.includes(TEST_KEY.slice(1)), r.content[0].text);
    assert.ok(r.content[0].text.endsWith("bad [key]"), r.content[0].text);
  }
});

test("a 200 error that carries a runId is an error and keeps the runId", async (t) => {
  const fake = await startFakeServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Could not read the review.", code: "result_unreadable", runId: "abcdefghijklmnopq" }));
  });
  t.after(() => fake.close());
  const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: TEST_KEY });
  const resp = await srv.request(1, "tools/call", { name: "pr_check", arguments: { pullRequest: "https://github.com/O/R/pull/1" } });
  assert.equal(resp.result.isError, true);
  assert.equal(resp.result.content[0].text, "pr_check failed: Could not read the review. runId: abcdefghijklmnopq");
});

test("key hiding edge cases: \\t read as t, a key outside a string, a key the mark would spell, statusCode", async (t) => {
  const cases = [
    ["test-key-123", 200, `{"echo":"\\t\\u0065st-key-123"}`, `{"echo":"[key]"}`],
    ["123456", 200, `{"echo":123456,"n":7}`, `{"echo":"[key]","n":7}`],
    ["key", 200, `{"echo":"key"}`, `{"echo":"[hidden]"}`],
    ["abcu1234xyz", 200, `{"echo":"abc\\u1234xyz"}`, `{"echo":"[key]"}`],
    ["123456", 200, `{"n":91234567,"m":[1,2]}`, `{"n":"[key]","m":[1,2]}`],
  ];
  for (const [key, status, body, want] of cases) {
    const fake = await startFakeServer((req, res) => { res.writeHead(status, { "content-type": "application/json" }); res.end(body); });
    t.after(() => fake.close());
    const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: key });
    const resp = await srv.request(1, "tools/call", { name: TOOLS[1].name, arguments: {} });
    assert.equal(resp.result.content[0].text, want);
    JSON.parse(resp.result.content[0].text);
  }
  const fake = await startFakeServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Bad gateway", statusCode: 502, retryAfterSeconds: 30, runId: "abcdefghijklmnopq" }));
  });
  t.after(() => fake.close());
  const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: TEST_KEY });
  const resp = await srv.request(1, "tools/call", { name: "pr_check", arguments: { pullRequest: "https://github.com/O/R/pull/1" } });
  assert.equal(resp.result.isError, true);
  assert.equal(resp.result.content[0].text, "pr_check failed: Bad gateway runId: abcdefghijklmnopq");
});

test("key hiding: odd keys are hidden or the reply is held back, never shown, and JSON stays JSON", async (t) => {
  const cases = [
    ["au0041z", 200, `{"x":"a\\u0041z"}`, `{"x":"[key]"}`],
    ["000a", 200, `{"x":"000a","y":"\\u000a"}`, `{"x":"[key]","y":"[key]"}`],
    ['a"', 200, `{"x":"a\\"","y":"a"}`],
    ["x[", 200, `{"x":"xxxxx[","ok":7}`],
    ["RAPIDAPI_KEY", 401, `{"error":"RAPIDAPI_KEY"}`],
  ];
  for (const [key, status, body, want] of cases) {
    const fake = await startFakeServer((req, res) => { res.writeHead(status, { "content-type": "application/json" }); res.end(body); });
    t.after(() => fake.close());
    const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: key });
    const text = (await srv.request(1, "tools/call", { name: TOOLS[1].name, arguments: {} })).result.content[0].text;
    if (want) assert.equal(text, want);
    assert.ok(!text.includes(key) && !text.replaceAll("\\", "").includes(key), text);
    if (status === 200 && !text.startsWith("(reply held back")) JSON.parse(text);
  }
});

test("key hiding: a nested escape read as letters, a key the quoted mark spells, a key in the held-back message", async (t) => {
  const cases = [
    ["au0041z", `{"x":"a\\u005cu0041z"}`, `{"x":"[key]"}`],
    ['"[key]"', `{"x":"[key]"}`],
    [":", `{"x":":"}`],
    ["ru", `{"x":"ru","ok":true}`, `{"x":"[key]","ok":"[key]"}`],
    [",", `[1,2]`, "(reply held back: it holds the RAPIDAPI_KEY value)"],
    ["x[", `{"v":"xx["}`, `{"v":"x*"}`],
    ["abc\\", "abc\\\u{1F600}", "[key]"],
    ["D83D", `{"x":"D83D","emoji":"\\uD83D\\uDE00"}`, `{"x":"[key]","emoji":"[key]"}`],
    ["Au004", `{"x":"\\u0041\\u004\\b"}`, `{"x":"[key]\\b"}`],
  ];
  for (const [key, body, want] of cases) {
    const fake = await startFakeServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(body); });
    t.after(() => fake.close());
    const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: key });
    const text = (await srv.request(1, "tools/call", { name: TOOLS[1].name, arguments: {} })).result.content[0].text;
    if (want) assert.equal(text, want);
    assert.ok(!text.includes(key), text);
  }
});

test("error text is cut at 300 without splitting an emoji", async (t) => {
  const fake = await startFakeServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(`{"error":true,"details":"${TEST_KEY}${"x".repeat(269)}\u{1F600}"}`);
  });
  t.after(() => fake.close());
  const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: TEST_KEY });
  const text = (await srv.request(1, "tools/call", { name: TOOLS[1].name, arguments: {} })).result.content[0].text;
  assert.ok(!/[\uD800-\uDBFF]$/.test(text), JSON.stringify(text.slice(-3)));
  assert.ok(!text.includes(TEST_KEY));
});

test("error text cut at 300 never ends in part of an escape", async (t) => {
  const fake = await startFakeServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(`{"error":true,"details":"${"x".repeat(269)}\\uD83D\\uDE00"}`);
  });
  t.after(() => fake.close());
  const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: TEST_KEY });
  const text = (await srv.request(1, "tools/call", { name: TOOLS[1].name, arguments: {} })).result.content[0].text;
  assert.ok(text.endsWith("x"), JSON.stringify(text.slice(-8)));
});

test("error text: the cut keeps escapes whole, and a key named like a field leaves the error as sent", async (t) => {
  const cases = [
    [TEST_KEY, 200, `{"error":true,"details":"${"a".repeat(266)}\\n\\uD83D\\uDE00end"}`, (x) => x.endsWith("\\n")],
    [TEST_KEY, 200, `{"error":true,"details":"${"a".repeat(270)}\\\\u1end"}`, (x) => x.endsWith("\\\\u1e")],
    ["error", 400, JSON.stringify({ error: "a".repeat(400) + "END" }), (x) => x.endsWith("END")],
    ["true", 400, `{"error":true,"message":"Bad request"}`, (x) => x.endsWith("Bad request")],
  ];
  for (const [key, status, body, ok] of cases) {
    const fake = await startFakeServer((req, res) => { res.writeHead(status, { "content-type": "application/json" }); res.end(body); });
    t.after(() => fake.close());
    const srv = spawnServer(t, { DATA_APIS_MCP_BASE_URL: fake.baseUrl, RAPIDAPI_KEY: key });
    const text = (await srv.request(1, "tools/call", { name: TOOLS[1].name, arguments: {} })).result.content[0].text;
    assert.ok(ok(text), JSON.stringify(text.slice(-12)));
  }
});
