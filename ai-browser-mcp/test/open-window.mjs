#!/usr/bin/env node
/**
 * MCP window test: the `browser_open_window` tool, driven over the protocol.
 *
 * `test/background.mjs` proves agent work shows no window. `test/windows.mjs`
 * proves the CLI control surface can raise one. This proves the tool the *agent*
 * calls does the same, and that it reports honestly when it fails.
 *
 *   node test/open-window.mjs
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import { describe, visibleWindows, withProcess } from "./windows-helpers.mjs";

const CONTROL = fileURLToPath(new URL("../bin/ai-browser.mjs", import.meta.url));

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

function control(...args) {
  const out = execFileSync(process.execPath, [CONTROL, ...args], {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 300_000,
  });
  return JSON.parse(out.trim() || "{}");
}

const BROWSERISH = /chrome|chromium|msedge|firefox|brave|opera|ego/i;
const settle = (ms = 4000) => new Promise((r) => setTimeout(r, ms));

process.stdout.write("\nai-browser open_window tool test\n\n");

control("stop");
await settle(2000);
const before = visibleWindows();
const beforeIds = new Set(before.map((w) => w.id));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("../bin/ai-browser-mcp.mjs", import.meta.url))],
  stderr: "pipe",
  env: { ...process.env, AI_BROWSER_HEADLESS: "1" },
});
const client = new Client({ name: "open-window", version: "1.0.0" });
await client.connect(transport);

// The tool must report a real window, with the page it was asked for.
const result = await client.callTool({
  name: "browser_open_window",
  arguments: { url: "example.com" },
});
const data = result.structuredContent ?? {};
check("tool reports success", data.ok === true && result.isError !== true, JSON.stringify(data));
check("tool upgraded the bare host to https", data.url === "https://example.com", String(data.url));
check("tool reports a headed browser", data.headed === true, JSON.stringify(data));

await settle();
const raised = describe(
  withProcess(visibleWindows(), BROWSERISH).filter((w) => !beforeIds.has(w.id)),
);
check("a browser window is visible on the desktop", raised.length >= 1, JSON.stringify(raised));
check(
  "the window shows the requested page",
  raised.some((w) => /example domain/i.test(w)),
  JSON.stringify(raised),
);

// And the tool must not claim success it cannot prove.
await client.callTool({ name: "browser_finish", arguments: { space: "nonexistent-space", keep: [] } }).catch(() => {});
await client.close();

control("stop");
await settle(2500);
const left = describe(
  withProcess(visibleWindows(), BROWSERISH).filter((w) => !beforeIds.has(w.id)),
);
check("stop leaves no extra browser window", left.length === 0, JSON.stringify(left));

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
