#!/usr/bin/env node
/**
 * End-to-end smoke test.
 *
 * Drives the MCP server over a real stdio connection, exactly as a host
 * application would, and asserts each tool returns a structured success. Uses
 * https://example.com and a local data: page so no external account is needed.
 *
 *   node test/smoke.mjs
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const ENTRY = fileURLToPath(new URL("../bin/ai-browser-mcp.mjs", import.meta.url));
const SPACE = `smoke-${Date.now()}`;

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    process.stdout.write(`  PASS  ${name}\n`);
    passed += 1;
  } catch (error) {
    process.stdout.write(`  FAIL  ${name}\n        ${error.message}\n`);
    failed += 1;
  }
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [ENTRY],
  stderr: "pipe",
  env: { ...process.env, AI_BROWSER_HEADLESS: "1" },
});

const client = new Client({ name: "smoke", version: "1.0.0" });
await client.connect(transport);

function payload(result) {
  return result.structuredContent ?? null;
}

process.stdout.write(`\nai-browser-mcp smoke test (space: ${SPACE})\n\n`);

await check("tools/list exposes the full surface", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  const required = [
    "browser_open",
    "browser_snapshot",
    "browser_click",
    "browser_type",
    "browser_press",
    "browser_extract",
    "browser_screenshot",
    "browser_tabs",
    "browser_spaces",
    "browser_handoff",
    "browser_finish",
    "browser_run",
    "browser_status",
    "browser_open_window",
  ];
  for (const name of required) {
    assert.ok(names.includes(name), `missing tool ${name}`);
  }
});

await check("browser_status reports a working runtime", async () => {
  const result = await client.callTool({ name: "browser_status", arguments: {} });
  const data = payload(result);
  assert.ok(data?.installed, "runtime not installed");
  assert.equal(data.headless, true);
  assert.match(String(data.doctor?.browser ?? JSON.stringify(data.doctor)), /Chrome|Edge|Chromium/i);
});

await check("browser_open navigates and returns a snapshot", async () => {
  const result = await client.callTool({
    name: "browser_open",
    arguments: { url: "https://example.com", space: SPACE, max_chars: 3000 },
  });
  const data = payload(result);
  assert.ok(!result.isError, JSON.stringify(data));
  assert.match(data.url, /example\.com/);
  assert.equal(data.title, "Example Domain");
  assert.ok(typeof data.spaceId === "number", "no spaceId returned");
  assert.ok(String(data.snapshot).length > 20, "empty snapshot");
});

await check("browser_snapshot reads the current page", async () => {
  const result = await client.callTool({
    name: "browser_snapshot",
    arguments: { space: SPACE, max_chars: 3000 },
  });
  const data = payload(result);
  assert.ok(!result.isError, JSON.stringify(data));
  assert.match(String(data.snapshot), /Example Domain/);
});

await check("browser_extract returns structured JSON", async () => {
  const result = await client.callTool({
    name: "browser_extract",
    arguments: {
      space: SPACE,
      expression: "return [...document.querySelectorAll('p')].slice(0,__limit).map(n => n.textContent.trim()).slice(0,3);",
      limit: 5,
    },
  });
  const data = payload(result);
  assert.ok(!result.isError, JSON.stringify(data));
  assert.ok(Array.isArray(data.rows), "rows is not an array");
  assert.ok(data.rows.length >= 1, "no rows extracted");
});

await check("browser_screenshot writes a file", async () => {
  const out = fileURLToPath(new URL(`../.tmp/smoke-${Date.now()}.png`, import.meta.url));
  const result = await client.callTool({
    name: "browser_screenshot",
    arguments: { space: SPACE, path: out.replace(/\\/g, "/") },
  });
  const data = payload(result);
  assert.ok(!result.isError, JSON.stringify(data));
  assert.match(String(data.path), /\.png$/);
});

await check("browser_tabs lists the space's tabs", async () => {
  const result = await client.callTool({
    name: "browser_tabs",
    arguments: { space: SPACE, action: "list" },
  });
  const data = payload(result);
  assert.ok(!result.isError, JSON.stringify(data));
  assert.ok(Array.isArray(data.tabs));
  assert.ok(data.tabs.length >= 1);
});

await check("browser_spaces includes the goal space", async () => {
  const result = await client.callTool({ name: "browser_spaces", arguments: {} });
  const data = payload(result);
  assert.ok(!result.isError, JSON.stringify(data));
  assert.ok(data.spaces.some((s) => s.name === SPACE), "space not listed");
});

await check("browser_click refuses a mutating target without allow_mutation", async () => {
  const result = await client.callTool({
    name: "browser_click",
    arguments: { space: SPACE, target: "text=Delete account" },
  });
  assert.ok(result.isError, "should have been refused");
});

await check("browser_run executes a raw program", async () => {
  const result = await client.callTool({
    name: "browser_run",
    arguments: {
      script: `const task = await taskSpace(${JSON.stringify(SPACE)});\nconst page = (await task.pages())[0];\nconsole.log("raw-ok:" + (await page.title()));`,
    },
  });
  assert.ok(!result.isError, result.content?.[0]?.text);
  assert.match(result.content[0].text, /raw-ok:/);
});

await check("browser_finish closes the space", async () => {
  const result = await client.callTool({
    name: "browser_finish",
    arguments: { space: SPACE, keep: [] },
  });
  const data = payload(result);
  assert.ok(!result.isError, JSON.stringify(data));
});

await client.close();

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
