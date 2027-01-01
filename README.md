# data-apis-mcp

[![dylanpulver/data-apis-mcp MCP server](https://glama.ai/mcp/servers/dylanpulver/data-apis-mcp/badges/score.svg)](https://glama.ai/mcp/servers/dylanpulver/data-apis-mcp)

An MCP server that gives AI assistants seven public-data tools and an AI review of GitHub pull requests. Each tool calls one API on RapidAPI with **your own RapidAPI key**, so calls are billed to your RapidAPI account. Every data API has a free Basic plan of 20 calls a month; the pull request checker's free plan has 2 checks a month, then US$1 a check.

No dependencies: one file, Node 18 or newer. Or use the [hosted server](#use-the-hosted-server) with no install.

<!-- mcp-name: io.github.dylanpulver/data-apis-mcp -->

## Try it in one paste

Get a free RapidAPI key first (see [Get a key](#get-a-key)). Then paste this into Claude Code, or any coding agent that can run commands:

```text
Add the MCP server data-apis with my RapidAPI key: claude mcp add data-apis -e RAPIDAPI_KEY=<my key> -- npx -y github:dylanpulver/data-apis-mcp
Then use it to: (1) check the Majestic Million rank of github.com and wikipedia.org, (2) show the World Bank trade balance for CAN for the last 3 years, and (3) find 3 recent EU tenders from Germany whose CPV code starts with 72 (IT services).
```

## Tools

| Tool | What it does | Get a key |
|---|---|---|
| `screenshot_page` | A whole web page as one PNG or JPEG, scrolled first so lazy images and late sections load | [Full-Page Screenshot](https://rapidapi.com/dylanryanpulver/api/full-page-screenshot-scrolls-first) |
| `search_eu_tenders` | EU public procurement notices from TED by keyword, buyer country, CPV code, notice type and date | [EU Tender Search](https://rapidapi.com/dylanryanpulver/api/eu-tender-search-ted) |
| `search_contractor_licenses` | Contractor license records in California, Oregon, Washington and Texas by license number, business name, trade, place or expiry | [US Contractor License Lookup](https://rapidapi.com/dylanryanpulver/api/us-contractor-license-lookup-or-wa-tx) |
| `domain_rank` | Majestic Million global and TLD rank for up to 10 domains, with referring subnets and IPs | [Domain Rank Checker](https://rapidapi.com/dylanryanpulver/api/domain-rank-checker-majestic-million) |
| `search_sweden_jobs` | Swedish job ads from Platsbanken by keyword, occupation, municipality, region, remote work and date | [Sweden Job Ads](https://rapidapi.com/dylanryanpulver/api/sweden-job-ads-platsbanken) |
| `wikipedia_pageviews` | Daily Wikipedia pageviews for up to 10 articles, with 7-day and 30-day change, peak day and a spike flag | [Wikipedia Pageview Trends](https://rapidapi.com/dylanryanpulver/api/wikipedia-pageview-trends) |
| `trade_balance` | External balance on goods and services (current USD) by country, newest years first, from the World Bank | [Trade Balance by Country](https://rapidapi.com/dylanryanpulver/api/trade-balance-by-country-world-bank) |
| `pr_check` | An AI reviewer reads a public GitHub pull request and lists points worth a look: reasons tied to files and named inputs the change may still get wrong. Read-only | [Pull Request Fix Checker](https://rapidapi.com/dylanryanpulver/api/pull-request-fix-checker-for-github-ai-review) |
| `pr_check_result` | Reads a review `pr_check` started but did not finish (a 202, or an error that gave a `runId`), by its `runId` | same as `pr_check` |

Most tools return up to 10 rows per call as `{ "count", "results", "source" }`. Keep the `source` credit when you share results.

## Get a key

1. Open the RapidAPI page of each API you want (links above) and subscribe. The Basic plan is free for 20 calls a month (2 checks a month for the pull request checker); the pay-per-use plan is priced per call on each page.
2. Copy your key (`X-RapidAPI-Key`) from the code snippet on any of those pages, or from your RapidAPI apps page under Authorization. One key works for every API you subscribe to.

Run locally without `RAPIDAPI_KEY` set, each tool returns a short message with the page to subscribe on.

## Use the hosted server

No install: point any client that speaks Streamable HTTP at `https://data-apis-mcp.vercel.app/mcp` and send your RapidAPI key in the `X-RapidAPI-Key` header (`Authorization: Bearer <key>` also works). Listing tools needs no key; each tool call uses yours and is billed to your RapidAPI account. The server holds no key of its own and logs no keys, arguments or results.

Claude Code:

```sh
claude mcp add --transport http data-apis https://data-apis-mcp.vercel.app/mcp --header "X-RapidAPI-Key: your-rapidapi-key"
```

Any client that takes a JSON config with remote servers:

```json
{
  "mcpServers": {
    "data-apis": {
      "type": "http",
      "url": "https://data-apis-mcp.vercel.app/mcp",
      "headers": { "X-RapidAPI-Key": "your-rapidapi-key" }
    }
  }
}
```

Without a key, a tool call returns a short message with the page to subscribe on.

### One job per address

Want just one tool? Each job has its own address on the same server, listing only that tool:

| Address | Tool |
|---|---|
| `https://data-apis-mcp.vercel.app/mcp/contractor-license-lookup` | `search_contractor_licenses` |
| `https://data-apis-mcp.vercel.app/mcp/full-page-screenshot` | `screenshot_page` |
| `https://data-apis-mcp.vercel.app/mcp/eu-tenders` | `search_eu_tenders` |
| `https://data-apis-mcp.vercel.app/mcp/domain-rank-checker` | `domain_rank` |
| `https://data-apis-mcp.vercel.app/mcp/sweden-jobs` | `search_sweden_jobs` |
| `https://data-apis-mcp.vercel.app/mcp/wikipedia-pageviews` | `wikipedia_pageviews` |
| `https://data-apis-mcp.vercel.app/mcp/trade-balance` | `trade_balance` |
| `https://data-apis-mcp.vercel.app/mcp/pull-request-review` | `pr_check`, `pr_check_result` |

Same key header, same billing. Each is also its own entry in the MCP registry (`io.github.dylanpulver/<job>`).

## Install

To run it on your own machine instead:

Claude Desktop, Cursor, or any client that takes a JSON config:

```json
{
  "mcpServers": {
    "data-apis": {
      "command": "npx",
      "args": ["-y", "github:dylanpulver/data-apis-mcp"],
      "env": { "RAPIDAPI_KEY": "your-rapidapi-key" }
    }
  }
}
```

Claude Code:

```sh
claude mcp add data-apis -e RAPIDAPI_KEY=your-rapidapi-key -- npx -y github:dylanpulver/data-apis-mcp
```

Claude Desktop also takes the one-click bundle `data-apis-mcp.mcpb` from the [latest release](https://github.com/dylanpulver/data-apis-mcp/releases/latest); it asks for the key on install.

## How your key is handled

Locally or on the hosted server, the key goes only to `https://<api>.p.rapidapi.com` in the `X-RapidAPI-Key` header. Redirects are refused, so it is never sent to another host. The server writes nothing to disk and never logs your key, your arguments or the results. The hosted server (`api/mcp.mjs`, on Vercel) runs the same code and uses only the key sent with each request.

## Develop

```sh
npm test
```

The tests run every tool, over stdio and over HTTP, against a local fake server; they make no network calls. `vercel deploy --prod` publishes the hosted server.

## License

MIT
