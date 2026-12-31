import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";

const TOOLS = JSON.parse(readFileSync(new URL("../tools.json", import.meta.url), "utf8"));
const CALLER_KEY = "caller-key-456";
const SERVER_ENV_KEY = "server-env-key-must-never-be-used";

// a local stand-in for RapidAPI that records what reaches it
const seen = [];
const fake = http.createServer((req, res) => {
  seen.push({ url: req.url, key: req.headers["x-rapidapi-key"] });
  req.resume();
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ count: 0, results: [], source: "fake" }));
  });
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
process.env.DATA_APIS_MCP_BASE_URL = `http://127.0.0.1:${fake.address().port}`;
process.env.RAPIDAPI_KEY = SERVER_ENV_KEY;   // the host's own key, if it ever had one, must never be spent
const { POST, GET, DELETE, OPTIONS } = await import("../api/mcp.mjs");
test.after(() => new Promise((r) => fake.close(r)));

const post = (body, headers = {}) =>
  POST(new Request("https://example.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
const call = (headers) => post({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "trade_balance", arguments: { country: "CAN" } } }, headers);

test("initialize and tools/list need no key", async () => {
  const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(init.status, 200);
  assert.equal(init.headers.get("access-control-allow-origin"), "*");
  const ib = await init.json();
  assert.equal(ib.result.protocolVersion, "2025-06-18");
  assert.match(ib.result.instructions, /X-RapidAPI-Key/);

  const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const lb = await list.json();
  assert.deepEqual(lb.result.tools.map((t) => t.name), TOOLS.map((t) => t.name));
});

test("a tool call with no key says where to get one, sends nothing, and never uses the host's env key", async () => {
  const before = seen.length;
  const body = await (await call()).json();
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /X-RapidAPI-Key header/);
  assert.match(body.result.content[0].text, /rapidapi\.com/);
  assert.equal(seen.length, before);
});

test("the caller's key goes upstream, from X-RapidAPI-Key or Authorization: Bearer", async () => {
  for (const headers of [{ "x-rapidapi-key": CALLER_KEY }, { authorization: `Bearer ${CALLER_KEY}` }]) {
    const body = await (await call(headers)).json();
    assert.equal(body.result.isError, undefined);
    assert.equal(seen.at(-1).key, CALLER_KEY);
  }
  assert.ok(seen.every((s) => s.key !== SERVER_ENV_KEY));
});

test("notifications get 202, bad JSON 400, a batch an array (at most 10), an unknown protocol version 400", async () => {
  const note = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(note.status, 202);
  assert.equal(await note.text(), "");

  const bad = await post("{not json");
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, -32700);

  const batch = await post([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }]);
  assert.deepEqual(await batch.json(), [{ jsonrpc: "2.0", id: 1, result: {} }]);

  const big = await post(Array.from({ length: 11 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" })));
  assert.equal(big.status, 400);

  const ver = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { "mcp-protocol-version": "1999-01-01" });
  assert.equal(ver.status, 400);
});

test("GET and DELETE are 405, OPTIONS is a CORS preflight", async () => {
  assert.equal(GET().status, 405);
  assert.equal(DELETE().status, 405);
  const pre = OPTIONS();
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get("access-control-allow-headers"), /x-rapidapi-key/);
});

test("the server card and AI catalog match server.json and package.json", () => {
  const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
  const server = read("../server.json"), card = read("../server-card.json"), catalog = read("../.well-known/ai-catalog.json");
  assert.equal(card.version, read("../package.json").version);
  assert.equal(card.name, server.name);
  assert.ok(card.description.length <= 100);
  assert.equal(card.remotes[0].url, server.remotes[0].url);
  assert.equal(catalog.entries[0].url, new URL("server-card", server.remotes[0].url + "/").href);
});

const postTo = (path, body, headers = {}) =>
  POST(new Request(`https://example.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  }));

test("/mcp/<job> lists and calls only that job's tools, by path or by the ?job= rewrite; an unknown job is 404", async () => {
  const jobs = [...new Set(TOOLS.map((t) => t.job))];
  assert.equal(jobs.length, 8);
  for (const job of jobs) {
    const want = TOOLS.filter((t) => t.job === job).map((t) => t.name);
    for (const path of [`/mcp/${job}`, `/api/mcp?job=${job}`]) {
      const init = await (await postTo(path, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} })).json();
      assert.equal(init.result.serverInfo.name, job);
      const list = await (await postTo(path, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
      assert.deepEqual(list.result.tools.map((t) => t.name), want);
    }
  }
  const other = await (await postTo("/mcp/eu-tenders", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "trade_balance", arguments: { country: "CAN" } } }, { "x-rapidapi-key": CALLER_KEY })).json();
  assert.equal(other.error.code, -32602);
  const ok = await (await postTo("/mcp/trade-balance", { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "trade_balance", arguments: { country: "CAN" } } }, { "x-rapidapi-key": CALLER_KEY })).json();
  assert.equal(ok.result.isError, undefined);
  assert.equal(seen.at(-1).key, CALLER_KEY);
  const nokey = await (await postTo("/mcp/trade-balance", { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "trade_balance", arguments: { country: "CAN" } } })).json();
  assert.match(nokey.result.content[0].text, /X-RapidAPI-Key header/);
  assert.equal((await postTo("/mcp/nope", { jsonrpc: "2.0", id: 6, method: "tools/list" })).status, 404);
});

test("registry/ holds one entry per job, each pointing at its own path", () => {
  const main = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"));
  for (const job of new Set(TOOLS.map((t) => t.job))) {
    const e = JSON.parse(readFileSync(new URL(`../registry/${job}.json`, import.meta.url), "utf8"));
    assert.equal(e.name, `io.github.dylanpulver/${job}`);
    assert.equal(e.version, main.version);
    assert.equal(e.remotes[0].url, `${main.remotes[0].url}/${job}`);
    assert.ok(e.description.length <= 100);
  }
});
