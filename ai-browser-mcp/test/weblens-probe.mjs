#!/usr/bin/env node
/**
 * Does WebLens' gated browser surface actually work over MCP?
 *
 * WebLens (`C:\Users\ACER\Downloads\Broswer for ai agnets`) ships a second,
 * independent browser surface behind `WEBLENS_BROWSER_AGENT_ENABLED`. Its own
 * `.mcp.json` turns that on. This proves the claim end to end rather than
 * trusting the flag:
 *
 *   - the `browser_*` tools come back over the real MCP wire;
 *   - a session can navigate to a live page and read its text;
 *   - the desktop window list does not change while it does.
 *
 * The interpreter matters. WebLens' `.venv` is Python 3.14, and subprocess
 * creation from that interpreter is blocked on this machine — `chromium.launch()`
 * never returns. The PATH `python` (3.13) runs Playwright fine, which is what
 * `.mcp.json` already uses.
 *
 *   node test/weblens-probe.mjs
 */
import { execFileSync } from "node:child_process";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import { newWindows, visibleWindows, withProcess } from "./windows-helpers.mjs";

const REPO = "C:\\Users\\ACER\\Downloads\\Broswer for ai agnets";
const PY = "C:\\Users\\ACER\\AppData\\Local\\Programs\\Python\\Python313\\python.exe";

let passed = 0;
let failed = 0;

function check(name, ok, detail = "") {
  if (ok) {
    process.stdout.write(`  PASS  ${name}\n`);
    passed += 1;
  } else {
    process.stdout.write(`  FAIL  ${name}\n        ${detail}\n`);
    failed += 1;
  }
}

/** WebLens answers with a JSON string; some tools also set structuredContent. */
function payload(result) {
  if (result.structuredContent && Object.keys(result.structuredContent).length) {
    return result.structuredContent;
  }
  const text = result.content?.find((c) => c.type === "text")?.text ?? "{}";
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

const settle = (ms) => new Promise((r) => setTimeout(r, ms));

process.stdout.write("\nWebLens browser surface over MCP\n\n");

const before = visibleWindows();

const transport = new StdioClientTransport({
  command: PY,
  args: ["-m", "weblens.cli", "serve", "--profile", "full"],
  cwd: REPO,
  stderr: "pipe",
  env: {
    ...process.env,
    PYTHONPATH: `${REPO}\\weblens\\src`,
    WEBLENS_BROWSER_AGENT_ENABLED: "true",
  },
});

const client = new Client({ name: "weblens-probe", version: "1.0.0" });
await client.connect(transport);

const { tools } = await client.listTools();
const names = tools.map((t) => t.name);
const browserTools = names.filter((n) => n.startsWith("browser_"));
check("the server exposes a tool surface", names.length > 0, `${names.length} tools`);
check(
  "the browser surface is registered",
  browserTools.length >= 11,
  `${browserTools.length}: ${browserTools.join(", ")}`,
);

const created = payload(
  await client.callTool({
    name: "browser_session_create",
    arguments: { allowed_domains: ["example.com"], label: "probe" },
  }),
);
const sessionId = created.session_id ?? created.sessionId;
const lease = created.lease;
check("a browser session is created", Boolean(sessionId && lease), JSON.stringify(created).slice(0, 300));

const nav = payload(
  await client.callTool({
    name: "browser_navigate",
    arguments: { session_id: sessionId, lease, url: "https://example.com" },
  }),
);
const navOk = nav.ok !== false && Boolean(nav.title || nav.url);
check("navigate reaches a live page", navOk, JSON.stringify(nav).slice(0, 400));
check("the page really is example.com", /example domain/i.test(nav.title ?? ""), String(nav.title));

const obs = payload(
  await client.callTool({ name: "browser_observe", arguments: { session_id: sessionId, lease } }),
);
const body = JSON.stringify(obs);
check(
  "observe reads the page text",
  /illustrative examples|example domain|documentation/i.test(body),
  body.slice(0, 400),
);

await settle(4000);
const appeared = withProcess(newWindows(before, visibleWindows()), /chrome|chromium|msedge|firefox/i);
check("no browser window appeared", appeared.length === 0, JSON.stringify(appeared));

const closed = payload(
  await client.callTool({ name: "browser_session_close", arguments: { session_id: sessionId, lease } }),
);
check("the session closes", closed.ok !== false, JSON.stringify(closed).slice(0, 300));

await settle(2500);
const left = newWindows(before, visibleWindows());
check("no leftover window remains", left.length === 0, JSON.stringify(left));

await client.close();
process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
