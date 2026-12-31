#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const VERSIONS = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_VERSION = "2025-11-25";
const LOCAL_BASE_RE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
const TIMEOUT_MS = 120_000;

const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
const pkg = readJson("./package.json");
const rawTools = readJson("./tools.json");
const toolsByName = new Map(rawTools.map((t) => [t.name, t]));
const listedTools = rawTools.map(({ name, title, description, inputSchema }) => ({
  name,
  title,
  description,
  inputSchema,
  annotations: { readOnlyHint: true, openWorldHint: true },
}));
// each tool's job ("contractor-license-lookup"): the hosted server also serves each job alone at /mcp/<job>
export const JOBS = new Set(rawTools.map((t) => t.job));

let baseUrlOverride = null;
const rawBaseUrl = process.env.DATA_APIS_MCP_BASE_URL;
if (rawBaseUrl) {
  if (LOCAL_BASE_RE.test(rawBaseUrl)) {
    baseUrlOverride = rawBaseUrl;
  } else {
    process.stderr.write("Warning: ignoring non-local DATA_APIS_MCP_BASE_URL\n");
  }
}

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const result = (id, res) => ({ jsonrpc: "2.0", id, result: res });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
const sendError = (id, code, message) => send(rpcError(id, code, message));

// Where the key comes from: RAPIDAPI_KEY on the user's machine (stdio), or the caller's own header on the hosted server (api/mcp.mjs)
const ENV_KEY = {
  name: "RAPIDAPI_KEY",
  missing: (url) => `Set RAPIDAPI_KEY to your own RapidAPI key. Calls are billed to your RapidAPI account. Subscribe to this API (free plan available) and copy the key from: ${url}`,
  instructions: "Public-data tools served through RapidAPI. Each call uses the RAPIDAPI_KEY set for this server and is billed to that RapidAPI account.",
};
export const HEADER_KEY = {
  name: "your X-RapidAPI-Key header",
  missing: (url) => `Send your own RapidAPI key in the X-RapidAPI-Key header (or Authorization: Bearer <key>). Calls are billed to your RapidAPI account. Subscribe to this API (free plan available) and copy the key from: ${url}`,
  instructions: "Public-data tools served through RapidAPI. Listing tools needs no key. Each tool call uses the RapidAPI key you send in the X-RapidAPI-Key header (or Authorization: Bearer) and is billed to your RapidAPI account.",
};
const toolResult = (text, isError = false) =>
  isError ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };

// cut where one character or escape ends (readEscapes, below), so never half an emoji or half an escape
function cut(s, n = 300) {
  if (s.length <= n) return s;
  let end = 0;
  for (const [, b] of readEscapes(s.slice(0, n + 12), true).parts) { if (b > n) break; end = b; }
  return s.slice(0, end);
}

// the error string or message as sent, else the start of the body: hide() runs on what is sent, a cut only after it
function extractErrorDetail(bodyText, hide) {
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.error === "string" && parsed.error) return hide(parsed.error);
      if (typeof parsed.message === "string" && parsed.message) return hide(parsed.message);
    }
  } catch {
    // non-JSON body
  }
  return cut(hide(bodyText));
}

// Where the key shows in a reply, as sent or written with escapes (\u0074, \/, even escaped twice), put a mark in its place.
// The text is read one escape at a time, a few rounds deep, two ways: as JSON reads it, and with an escape that reads as a character
// no key holds (\t, \u1234) read as its letters (t, u1234); each reading is also read with every backslash dropped. Only whole escapes and characters that make up
// the key are replaced (outside a string, the whole bare value), so every other byte stays as sent. When that cannot be done
// cleanly (the key still shows after, or a JSON reply would stop being JSON) the whole reply is held back: a lost reply, never a shown key.
const KEY_CHAR = /^[\x21-\x7e]$/;
const JSON_READS = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
function readEscapes(s, letters) {
  const parts = [];   // [start, end, what it reads as]
  let escapes = 0;
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\\" && i + 1 < s.length) {
      escapes++;
      const hex = s.slice(i + 2, i + 6);
      if (s[i + 1] === "u" && /^[0-9a-fA-F]{4}$/.test(hex)) {
        const ch = String.fromCharCode(parseInt(hex, 16));
        const low = /^[dD][89aAbB]/.test(hex) && s.slice(i + 6, i + 8) === "\\u" && /^[dD][c-fC-F][0-9a-fA-F]{2}$/.test(s.slice(i + 8, i + 12)) ? s.slice(i + 8, i + 12) : null;
        if (low) {   // \uD83D\uDE00, one emoji: the two escapes go together or not at all
          parts.push([i, i + 12, letters ? `u${hex}u${low}` : ch + String.fromCharCode(parseInt(low, 16))]);
          i += 12;
          continue;
        }
        parts.push([i, i + 6, letters && !KEY_CHAR.test(ch) ? `u${hex}` : ch]);
        i += 6;
      } else {
        const next = String.fromCodePoint(s.codePointAt(i + 1));   // a whole character, never half an emoji
        parts.push([i, i + 1 + next.length, (!letters && JSON_READS[next]) || next]);
        i += 1 + next.length;
      }
    } else {
      const c = String.fromCodePoint(s.codePointAt(i));   // a whole character
      parts.push([i, i + c.length, c]);
      i += c.length;
    }
  }
  return { parts, escapes };
}

const HOLD = Symbol("hold back");
// null when the key does not show, HOLD when it cannot be masked and keep the JSON
function hideOnce(text, key, mark, json) {
  const shown = new Uint8Array(text.length);   // 1 where a character of the sent text is part of the key
  const look = (s, from, to) => {   // from/to: the sent range each character of s came from (none: s is the sent text)
    for (let at = s.indexOf(key); at !== -1; at = s.indexOf(key, at + 1)) {
      shown.fill(1, from ? from[at] : at, to ? to[at + key.length - 1] : at + key.length);
    }
  };
  const lookBare = (s, from, to) => {   // the same reading with every backslash dropped
    if (!s.includes("\\")) return;
    let bare = "";
    const f = [], t = [];
    for (let i = 0; i < s.length; i++) if (s[i] !== "\\") { bare += s[i]; f.push(from ? from[i] : i); t.push(to ? to[i] : i + 1); }
    look(bare, f, t);
  };
  const raw = readEscapes(text, true).parts;   // the escapes of the sent text: both ways cut it the same
  for (const letters of [false, true]) {
    let s = text, from = null, to = null;
    for (let round = 0; round < 6; round++) {
      look(s, from, to);
      lookBare(s, from, to);
      const { parts, escapes } = readEscapes(s, letters);
      if (!escapes) break;
      let next = "";
      const f = [], t = [];
      for (const [a, b, r] of parts) {
        for (let k = 0; k < r.length; k++) { next += r[k]; f.push(from ? from[a] : a); t.push(to ? to[b - 1] : b); }
      }
      if (next === s) break;
      s = next; from = f; to = t;
    }
  }
  if (!shown.includes(1)) return null;
  const hit = raw.map(([a, b]) => shown.subarray(a, b).includes(1));   // a whole escape goes when any of it is the key
  const inString = [];
  let q = false;
  for (const [a, b] of raw) { inString.push(q); if (b - a === 1 && text[a] === '"') q = !q; }
  if (json) {   // outside a string a key sits in a number or a word, like {"n":91234567}: the whole of it goes, and the mark is quoted
    const bare = (i) => !inString[i] && !/^[\s,:{}[\]"]$/.test(text[raw[i][0]]);
    for (let i = 0; i < raw.length; i++) {
      if (!hit[i] || inString[i]) continue;
      if (!bare(i)) return HOLD;   // the key takes in a comma, a colon, a bracket or a quote
      for (let j = i - 1; j >= 0 && bare(j) && !hit[j]; j--) hit[j] = true;
      for (let j = i + 1; j < raw.length && bare(j) && !hit[j]; j++) hit[j] = true;
    }
  }
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    if (!hit[i]) out += text.slice(raw[i][0], raw[i][1]);
    else if (i === 0 || !hit[i - 1]) out += json && !inString[i] ? `"${mark}"` : mark;
  }
  return out;
}

const parses = (s) => { try { JSON.parse(s); return true; } catch { return false; } };
function hideKey(text, key) {
  if (!text.includes(key) && !text.includes("\\")) return text;   // most replies: nothing to read
  const json = parses(text);
  const withheld = ["(reply held back: it holds the RAPIDAPI_KEY value)", "(reply held back)"].find((m) => !m.includes(key)) ?? "";
  for (const mark of ["[key]", "[hidden]", "*", "#", "~", "|"]) {   // a mark beside what is left can spell the key again: then try the next
    const out = hideOnce(text, key, mark, json);
    if (out === null) return text;
    if (out === HOLD) return withheld;
    if (hideOnce(out, key, mark, json) === null && (!json || parses(out))) return out;
  }
  return withheld;
}

function extractRunId(bodyText) {
  try {
    const id = JSON.parse(bodyText)?.runId;
    return typeof id === "string" && /^[A-Za-z0-9]{17}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

function formatNetworkError(toolName, err, apiKey) {
  const name = err && typeof err.name === "string" ? err.name : "Error";
  const msg = err && typeof err.message === "string" ? err.message : String(err);
  const code = err && err.cause && typeof err.cause.code === "string" ? ` (${err.cause.code})` : "";
  return cut(`${toolName} failed: ${name}: ${msg}${code}`.split(apiKey).join("[key]"));
}

async function callTool(tool, args, rawKey, via) {
  const apiKey = (rawKey ?? "").trim();
  if (!apiKey) return toolResult(via.missing(tool.rapidapi), true);
  if (!/^[\x21-\x7e]+$/.test(apiKey)) {
    return toolResult(`${via.name} contains spaces, line breaks or other characters a key cannot have. Copy it again as one line.`, true);
  }

  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const missing = (tool.inputSchema?.required ?? []).filter((k) => a[k] === undefined || a[k] === null || a[k] === "");
  if (missing.length) return toolResult(`${tool.name} needs ${missing.join(", ")}. Nothing was sent, so nothing was billed.`, true);

  // a GET tool sends its arguments as the query string; every other tool POSTs them as JSON
  const get = tool.method === "GET";
  const entries = get ? Object.entries(a) : [];
  if (entries.some(([, v]) => typeof v !== "string")) {
    return toolResult(`${tool.name}: every argument must be a string. Nothing was sent, so nothing was billed.`, true);
  }
  const query = new URLSearchParams(entries).toString();
  const url = `${baseUrlOverride ?? `https://${tool.host}`}${tool.path}${query ? `?${query}` : ""}`;
  let res;
  let bodyText;
  try {
    res = await fetch(url, {
      method: get ? "GET" : "POST",
      headers: {
        "x-rapidapi-key": apiKey,
        "x-rapidapi-host": tool.host,
        ...(get ? {} : { "content-type": "application/json" }),
      },
      body: get ? undefined : JSON.stringify(a),
      redirect: "error",
      signal: AbortSignal.timeout(tool.timeoutMs ?? TIMEOUT_MS),
    });
    bodyText = await res.text();
  } catch (err) {
    return toolResult(formatNetworkError(tool.name, err, apiKey), true);
  }

  const hide = (s) => hideKey(s, apiKey);
  let failed = !res.ok;
  if (res.ok) {
    let only;
    try { only = JSON.parse(bodyText); } catch { /* not JSON: a page or an image link */ }
    failed = Boolean(only && typeof only === "object" && !Array.isArray(only) && only.error &&
      Object.keys(only).every((k) => ["error", "message", "status", "statusCode", "code", "requestId", "request_id", "runId", "retryAfterSeconds", "timestamp", "details"].includes(k)));   // an error sent as 200
    if (!failed) return toolResult(hide(bodyText));
  }

  const detail = extractErrorDetail(bodyText, hide);
  let text = detail
    ? `${tool.name} failed: ${res.ok ? "" : `HTTP ${res.status}. `}${detail}`
    : `${tool.name} failed: HTTP ${res.status}.`;
  const runId = tool.keepsRunId ? extractRunId(bodyText) : null;   // a run that may still finish keeps its id
  if (runId) text += hide(` runId: ${runId}`);
  if (res.status === 401 || res.status === 403) {
    text += ` Check ${via.name} and that you are subscribed to this API: ${tool.rapidapi}`;
  } else if (res.status === 429) {
    text += ` Rate limit or quota reached; try again later or check your plan on ${tool.rapidapi}`;
  }
  return toolResult(hide(text), true);
}

// One JSON-RPC message in, its reply out (null when it needs none). apiKey and via say whose key a tool call spends;
// job, when given, limits the server to that job's tools.
export async function handleMessage(msg, apiKey, via = ENV_KEY, job = null) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return rpcError(null, -32600, "Invalid Request");
  if (!Object.prototype.hasOwnProperty.call(msg, "id") || msg.id === undefined) return null;
  if (!("method" in msg) && ("result" in msg || "error" in msg)) return null; // a response from the client: no reply

  const { id, method, params } = msg;
  if (typeof method !== "string") return rpcError(id, -32600, "Invalid Request");

  if (method === "initialize") {
    const reqVer = params && typeof params === "object" ? params.protocolVersion : undefined;
    return result(id, {
      protocolVersion: VERSIONS.has(reqVer) ? reqVer : DEFAULT_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: job ?? "data-apis-mcp", version: pkg.version },
      instructions: via.instructions,
    });
  }
  if (method === "ping") return result(id, {});
  if (method === "tools/list") return result(id, { tools: job ? listedTools.filter((t) => toolsByName.get(t.name).job === job) : listedTools });
  if (method === "tools/call") {
    const name = params && typeof params === "object" ? params.name : undefined;
    const tool = typeof name === "string" ? toolsByName.get(name) : undefined;
    if (!tool || (job && tool.job !== job)) return rpcError(id, -32602, "Unknown tool");
    const args = params && typeof params === "object" ? params.arguments : undefined;
    return result(id, await callTool(tool, args, apiKey, via));
  }

  return rpcError(id, -32601, "Method not found");
}

function processLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, "Parse error");
    return;
  }
  handleMessage(msg, process.env.RAPIDAPI_KEY).then((reply) => reply && send(reply), () => {
    if (msg && typeof msg === "object" && Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined) {
      sendError(msg.id, -32603, "Internal error");
    }
  });
}

// stdio only when run as a program (npx, the bundle, node server.mjs); the hosted server imports this file instead
let isMain = false;
try { isMain = realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { /* no script path */ }

if (isMain) {
  process.stdout.on("error", () => {});

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      processLine(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
    }
  });
  process.stdin.on("end", () => {
    if (buffer.length > 0) {
      processLine(buffer);
      buffer = "";
    }
  });
}
