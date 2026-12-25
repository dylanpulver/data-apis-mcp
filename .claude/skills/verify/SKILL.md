---
name: verify
description: Prove the data-apis-mcp server works end to end with no RapidAPI key. Starts server.mjs over stdio as a real MCP client would, runs initialize and tools/list, checks all seven tools from tools.json are listed with their schemas, calls each tool without RAPIDAPI_KEY and checks it returns the subscribe message with that tool's RapidAPI page, then runs npm test. Use after any change to server.mjs, tools.json or package.json, or when asked to verify, smoke-test or check this MCP server.
---

# Verify data-apis-mcp

Needs only Node 18 or newer. No dependencies to install, no network, and **no RapidAPI key**: never set, ask for or add one for this check. If `RAPIDAPI_KEY` is set in your shell, the script removes it for the server it starts.

Run from the repository root (the folder with `server.mjs`).

## 1. MCP client check

```sh
node --version
node .claude/skills/verify/verify.mjs
```

The script (`verify.mjs`, next to this file) acts as an MCP stdio client:

1. Spawns `node server.mjs` with stdin/stdout pipes and `RAPIDAPI_KEY` removed. It points `DATA_APIS_MCP_BASE_URL` at a local sentinel HTTP server so any outbound call would be caught.
2. Sends `initialize` (protocol `2025-06-18`, with `clientInfo` and `capabilities`), checks the negotiated version, `serverInfo` (name `data-apis-mcp`, version from `package.json`) and the `tools` capability, then sends `notifications/initialized`.
3. Sends `tools/list` and checks there are exactly the seven tools in `tools.json`, in order, each with the same `title`, `description` and `inputSchema` (deep-equal, object schema), and none exposing `host`, `path` or `rapidapi`.
4. Calls `tools/call` on every tool with arguments that fill its required fields, and checks each reply is `isError: true` text that mentions `RAPIDAPI_KEY`, says to subscribe, and links exactly one URL: that tool's `rapidapi` page, whose slug must match the tool's API host.
5. Checks the sentinel got no request, stdout held only JSON-RPC replies, stderr stayed empty, and the server exits 0 when stdin closes.

Each check prints `PASS ...` or `FAIL ...`. The last line is `OK: all checks passed` (exit 0) or `FAILED: N check(s) failed` (exit 1).

To check another checkout, pass its path: `node .claude/skills/verify/verify.mjs /path/to/checkout`.

## 2. Test suite

```sh
npm test
```

Runs `node --test` over `test/`. The tests use a local fake server and make no network calls. Expect `# fail 0`.

## Reporting

Report the Node version, the full output of both commands and their exit codes. Verification passes only if the script ends with `OK: all checks passed` and `npm test` reports `# fail 0`.

If something fails, read the `FAIL` line: it names the tool and what differed. Do not change `server.mjs` behaviour or `tools.json` to make the check pass unless that is the task; report the failure instead. Fix this skill or `verify.mjs` only if the check itself is wrong.
