// The hosted server: MCP over Streamable HTTP, stateless, JSON replies (no event stream).
// It reuses server.mjs. A tool call spends only the caller's own RapidAPI key, from the X-RapidAPI-Key header
// or Authorization: Bearer; this server holds no key of its own. Nothing here logs a key, an argument or a result.
import { handleMessage, HEADER_KEY, JOBS } from "../server.mjs";

const VERSIONS = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
const MAX_BODY = 1_000_000;
const MAX_BATCH = 10;   // each tool call in a batch is its own upstream request
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, GET, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, accept, authorization, x-rapidapi-key, mcp-protocol-version, mcp-session-id, last-event-id",
  "access-control-expose-headers": "mcp-session-id",
  "access-control-max-age": "86400",
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } });
const rpcFail = (status, code, message) => json({ jsonrpc: "2.0", id: null, error: { code, message } }, status);

function callerKey(headers) {
  const direct = headers.get("x-rapidapi-key");
  if (direct && direct.trim()) return direct;
  const m = /^Bearer\s+(.+)$/i.exec(headers.get("authorization") ?? "");
  return m ? m[1] : "";
}

// /mcp/<job> (vercel.json rewrites it to ?job=<job>) serves only that job's tools; /mcp serves them all
function jobOf(request) {
  const url = new URL(request.url);
  const job = url.searchParams.get("job") ?? /^\/mcp\/([^/]+)\/?$/.exec(url.pathname)?.[1] ?? null;
  return job === null || job === "" ? { job: null } : JOBS.has(job) ? { job } : { unknown: true };
}

export async function POST(request) {
  const { job, unknown } = jobOf(request);
  if (unknown) return rpcFail(404, -32600, "No such MCP path. See https://github.com/dylanpulver/data-apis-mcp");
  const version = request.headers.get("mcp-protocol-version");
  if (version && !VERSIONS.has(version)) return rpcFail(400, -32600, `Unsupported MCP-Protocol-Version: ${version.slice(0, 40)}`);

  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY) return rpcFail(413, -32600, "Request too large");
  const text = await request.text();
  if (text.length > MAX_BODY) return rpcFail(413, -32600, "Request too large");

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return rpcFail(400, -32700, "Parse error");
  }

  const key = callerKey(request.headers);
  const one = async (msg) => {
    try {
      return await handleMessage(msg, key, HEADER_KEY, job);
    } catch {
      const id = msg && typeof msg === "object" && msg.id !== undefined ? msg.id : null;
      return { jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error" } };
    }
  };

  // a batch (allowed before 2025-06-18) gets an array back; notifications and client responses get 202 and no body
  if (Array.isArray(body)) {
    if (!body.length) return rpcFail(400, -32600, "Invalid Request");
    if (body.length > MAX_BATCH) return rpcFail(400, -32600, `A batch holds at most ${MAX_BATCH} messages`);
    const replies = (await Promise.all(body.map(one))).filter(Boolean);
    return replies.length ? json(replies) : new Response(null, { status: 202, headers: CORS });
  }
  const reply = await one(body);
  return reply ? json(reply) : new Response(null, { status: 202, headers: CORS });
}

// no event stream and no sessions: GET and DELETE are not offered (the spec's 405)
const notAllowed = () =>
  new Response("This MCP server takes POST only (Streamable HTTP, JSON replies). See https://github.com/dylanpulver/data-apis-mcp\n", {
    status: 405,
    headers: { ...CORS, allow: "POST, OPTIONS", "content-type": "text/plain; charset=utf-8" },
  });
export const GET = notAllowed;
export const DELETE = notAllowed;
export const OPTIONS = () => new Response(null, { status: 204, headers: CORS });
