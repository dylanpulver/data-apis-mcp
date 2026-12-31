#!/usr/bin/env node
// Writes registry/<job>.json: one MCP registry entry per job, each pointing at the hosted server's /mcp/<job> path.
// Names and titles are the words people search for (Bing, Dec 2026). Run after changing a job or the version: node bin/registry-entries.mjs
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const read = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
const main = read("../server.json");
const jobs = new Set(read("../tools.json").map((t) => t.job));

const ENTRIES = {
  "contractor-license-lookup": ["Contractor License Lookup", "Look up contractor licenses in California, Oregon, Washington and Texas by number, business name, trade or city"],
  "full-page-screenshot": ["Full Page Screenshot", "Screenshot a whole web page as one PNG or JPEG, scrolled first so lazy images load"],
  "eu-tenders": ["EU Tenders", "Search EU public tenders from TED by keyword, buyer country, CPV code and date"],
  "domain-rank-checker": ["Domain Rank Checker", "Check the Majestic Million global rank of up to 10 domains at once"],
  "sweden-jobs": ["Sweden Jobs", "Search Swedish job ads from Platsbanken by keyword, place, occupation and remote work"],
  "wikipedia-pageviews": ["Wikipedia Pageviews", "Daily Wikipedia pageviews for up to 10 articles, with 7- and 30-day change and spikes"],
  "trade-balance": ["Trade Balance by Country", "World Bank trade balance (goods and services, current USD) for any country, by year"],
  "pull-request-review": ["AI Pull Request Review", "AI review of a GitHub pull request: does it fix what it claims? fixes, does_not_fix or unsure"],
};

const missing = [...jobs].filter((j) => !ENTRIES[j]);
if (missing.length) throw new Error(`no registry entry for: ${missing.join(", ")}`);

const [remote] = main.remotes;
mkdirSync(new URL("../registry/", import.meta.url), { recursive: true });
for (const job of jobs) {
  const [title, description] = ENTRIES[job];
  if (description.length > 100) throw new Error(`${job}: description over 100 characters`);
  const entry = {
    $schema: main.$schema,
    name: `io.github.dylanpulver/${job}`,
    title,
    description,
    repository: main.repository,
    websiteUrl: main.websiteUrl,
    version: main.version,
    remotes: [{ ...remote, url: `${remote.url}/${job}` }],
  };
  writeFileSync(new URL(`../registry/${job}.json`, import.meta.url), `${JSON.stringify(entry, null, 2)}\n`);
}
console.log(`wrote ${jobs.size} entries to registry/`);
