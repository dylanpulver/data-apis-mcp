#!/usr/bin/env node
import { readFileSync } from "node:fs";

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
const sendResult = (id, result) => send({ jsonrpc: "2.0", id, result });
const sendError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
const toolResult = (text, isError = false) =>
  isError ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };

function extractErrorDetail(bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.error === "string" && parsed.error) return parsed.error;
      if (typeof parsed.message === "string" && parsed.message) return parsed.message;
    }
  } catch {
    // non-JSON body
  }
  return bodyText.slice(0, 300);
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
  return `${toolName} failed: ${name}: ${msg}${code}`.split(apiKey).join("[key]").slice(0, 300);
}

async function callTool(tool, args) {
  const apiKey = (process.env.RAPIDAPI_KEY ?? "").trim();
  if (!apiKey) {
    return toolResult(
      `Set RAPIDAPI_KEY to your own RapidAPI key. Calls are billed to your RapidAPI account. Subscribe to this API (free plan available) and copy the key from: ${tool.rapidapi}`,
      true,
    );
  }
  if (!/^[\x21-\x7e]+$/.test(apiKey)) {
    return toolResult("RAPIDAPI_KEY contains spaces, line breaks or other characters a key cannot have. Copy it again as one line.", true);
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

  const mask = (s) => s.split(apiKey).join("[key]");
  // an upstream that echoes the key never shows it to the model, even written as JSON escapes (\u0061...):
  // read the \u escapes once (linear, no parse); only if that shows the key is the read copy sent, masked
  const escKey = JSON.stringify(apiKey).slice(1, -1);
  const hide = (s) => {
    const read = s.replace(/\\(u[0-9a-fA-F]{4}|[\s\S])/g, (m, e) =>   // one escape at a time, so \\ is never read as the start of another
      e[0] === "u" && e.length === 5 ? JSON.stringify(String.fromCharCode(parseInt(e.slice(1), 16))).slice(1, -1) : e === "/" ? "/" : m);
    const shows = read.includes(apiKey) || read.includes(escKey);
    return mask(shows ? read.split(escKey).join("[key]") : s);
  };
  if (res.ok) {
    let only;
    try { only = JSON.parse(bodyText); } catch { /* not JSON: a page or an image link */ }
    const failed = only && typeof only === "object" && !Array.isArray(only) && only.error &&
      Object.keys(only).every((k) => ["error", "message", "status", "code", "requestId", "request_id", "timestamp", "details"].includes(k));   // an error sent as 200
    return failed ? toolResult(`${tool.name} failed: ${mask(extractErrorDetail(hide(bodyText)))}`, true) : toolResult(hide(bodyText));
  }

  const detail = mask(extractErrorDetail(hide(bodyText)));   // hide first: a cut could leave part of the key
  let text = detail
    ? `${tool.name} failed: HTTP ${res.status}. ${detail}`
    : `${tool.name} failed: HTTP ${res.status}.`;
  const runId = tool.keepsRunId ? extractRunId(bodyText) : null;   // a run that may still finish keeps its id
  if (runId) text += mask(` runId: ${runId}`);
  if (res.status === 401 || res.status === 403) {
    text += ` Check RAPIDAPI_KEY and that you are subscribed to this API: ${tool.rapidapi}`;
  } else if (res.status === 429) {
    text += ` Rate limit or quota reached; try again later or check your plan on ${tool.rapidapi}`;
  }
  return toolResult(text, true);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    sendError(null, -32600, "Invalid Request");
    return;
  }
  if (!Object.prototype.hasOwnProperty.call(msg, "id") || msg.id === undefined) return;
  if (!("method" in msg) && ("result" in msg || "error" in msg)) return; // a response from the client: no reply

  const { id, method, params } = msg;
  if (typeof method !== "string") {
    sendError(id, -32600, "Invalid Request");
    return;
  }

  if (method === "initialize") {
    const reqVer = params && typeof params === "object" ? params.protocolVersion : undefined;
    sendResult(id, {
      protocolVersion: VERSIONS.has(reqVer) ? reqVer : DEFAULT_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "data-apis-mcp", version: pkg.version },
      instructions: "Public-data tools served through RapidAPI. Each call uses the RAPIDAPI_KEY set for this server and is billed to that RapidAPI account.",
    });
    return;
  }
  if (method === "ping") return sendResult(id, {});
  if (method === "tools/list") return sendResult(id, { tools: listedTools });
  if (method === "tools/call") {
    const name = params && typeof params === "object" ? params.name : undefined;
    const tool = typeof name === "string" ? toolsByName.get(name) : undefined;
    if (!tool) return sendError(id, -32602, "Unknown tool");
    const args = params && typeof params === "object" ? params.arguments : undefined;
    return sendResult(id, await callTool(tool, args));
  }

  sendError(id, -32601, "Method not found");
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
  handleMessage(msg).catch(() => {
    if (msg && typeof msg === "object" && Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined) {
      sendError(msg.id, -32603, "Internal error");
    }
  });
}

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
