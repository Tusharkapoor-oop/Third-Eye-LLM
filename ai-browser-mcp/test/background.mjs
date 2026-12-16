#!/usr/bin/env node
/**
 * Background test: the browser must never put a window in front of the user.
 *
 * The claim "it runs in the background and does not pop up" is the whole point of
 * this project, so it is measured rather than asserted. The check is mechanical:
 *
 *   1. Snapshot every visible top-level window on the desktop.
 *   2. Drive a real navigation + click + extract through MCP.
 *   3. Snapshot the windows again and diff.
 *
 * Any new visible window whose process looks like a browser fails the test. A
 * headless Chromium owns no window, so the diff must be empty. Windows that
 * already existed (the user's own browser, the terminal) are ignored — matched
 * by handle, because a retitled window is not a new window.
 *
 *   node test/background.mjs
 */
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import {
  describe,
  newWindowObjects,
  visibleWindows,
  withProcess,
} from "./windows-helpers.mjs";

const PAGE = `<!doctype html><html><head><title>Background Fixture</title></head>
<body><h1 id="h">Background</h1>
<button id="b" onclick="document.getElementById('h').textContent='Clicked'">Do it</button>
<p id="out"></p></body></html>`;

const server = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(PAGE);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}/`;

const BROWSERISH = /chrome|chromium|msedge|firefox|brave|opera|ego/i;

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("../bin/ai-browser-mcp.mjs", import.meta.url))],
  stderr: "pipe",
  env: { ...process.env, AI_BROWSER_HEADLESS: "1" },
});
const client = new Client({ name: "background", version: "1.0.0" });
await client.connect(transport);

const SPACE = `background-${Date.now()}`;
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

const payload = (r) => r.structuredContent ?? null;

process.stdout.write(`\nai-browser background test (${BASE})\n\n`);

const before = await visibleWindows();
process.stdout.write(`  windows before: ${before.length}\n`);

const open = await client.callTool({
  name: "browser_open",
  arguments: { url: BASE, space: SPACE, max_chars: 2000 },
});
check("navigation succeeds in the background", !open.isError, JSON.stringify(payload(open)));

const click = await client.callTool({
  name: "browser_click",
  arguments: { space: SPACE, target: "#b", allow_mutation: true, include_snapshot: true },
});
const clickData = payload(click);
check("click lands and the DOM changes", !click.isError && /Clicked/.test(String(clickData?.snapshot)),
  JSON.stringify(clickData));

const extract = await client.callTool({
  name: "browser_extract",
  arguments: { space: SPACE, expression: "return [document.title, document.getElementById('h').textContent];" },
});
check("extraction reads the live page", !extract.isError && payload(extract)?.rows?.[1] === "Clicked",
  JSON.stringify(payload(extract)));

await new Promise((r) => setTimeout(r, 1200));
const after = await visibleWindows();

/**
 * Windows that appeared and *stayed*, matched by handle.
 *
 * A single snapshot cannot tell an agent window from a notification, a toast, or
 * any other app that happened to pop up during the run — and this machine has
 * them. A window the agent left behind is still there a moment later; a stray
 * notification is not. So the diff is taken twice and intersected.
 */
await new Promise((r) => setTimeout(r, 1500));
const settled = await visibleWindows();
const firstDiff = newWindowObjects(before, after);
const stayedIds = new Set(newWindowObjects(before, settled).map((w) => w.id));
const appeared = describe(firstDiff.filter((w) => stayedIds.has(w.id)));
const transient = describe(firstDiff.filter((w) => !stayedIds.has(w.id)));
const browserWindows = describe(withProcess(firstDiff, BROWSERISH));

process.stdout.write(`  windows after:  ${after.length}\n`);
if (transient.length) {
  process.stdout.write(`  (ignored ${transient.length} transient window(s): ${JSON.stringify(transient)})\n`);
}
check("no browser window appeared", browserWindows.length === 0,
  `new windows: ${JSON.stringify(appeared)}`);
check("no new visible window was left behind", appeared.length === 0,
  `settled new windows: ${JSON.stringify(appeared)}`);

await client.callTool({ name: "browser_finish", arguments: { space: SPACE, keep: [] } });
await client.close();
server.close();

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
